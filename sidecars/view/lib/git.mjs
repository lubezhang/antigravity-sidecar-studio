import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { isUnderRoot, makeHttpError } from './security.mjs';

const LOCAL_TIMEOUT_MS = 15000;
const NETWORK_TIMEOUT_MS = 60000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_DIFF_CHARS = 350_000;
const MAX_UNTRACKED_DIFF_BYTES = 256 * 1024;
const MAX_STATUS_ENTRIES = 1000;
const DEFAULT_SCAN_MAX_DEPTH = 4;
const DEFAULT_SCAN_MAX_REPOS = 60;
const DEFAULT_SCAN_MAX_DIRS = 4000;
const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  'vendor',
  'Pods',
  'DerivedData',
  '.gradle',
  '.idea',
  '.vscode',
  'coverage',
  '.pnpm-store',
  '.yarn',
  '.npm',
]);

function runGit(cwd, args, { timeoutMs = LOCAL_TIMEOUT_MS, readOnly = false, allowNonZero = false } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };
    if (readOnly) {
      env.GIT_OPTIONAL_LOCKS = '0';
    }
    execFile(
      'git',
      args,
      {
        cwd,
        env,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({ code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
          return;
        }
        if (err.code === 'ENOENT') {
          rejectPromise(makeHttpError(503, '未检测到系统 Git 命令，请先安装 Git'));
          return;
        }
        if (err.killed || err.signal === 'SIGTERM') {
          rejectPromise(makeHttpError(504, 'Git 命令执行超时，请稍后重试'));
          return;
        }
        const exitCode = typeof err.code === 'number' ? err.code : 1;
        if (allowNonZero) {
          resolvePromise({
            code: exitCode,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
          });
          return;
        }
        const detail = String(stderr || stdout || err.message || 'Git 命令执行失败').trim();
        rejectPromise(makeHttpError(400, detail.slice(0, 1200)));
      }
    );
  });
}

function toPosixPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function normalizePrefix(rawPrefix) {
  const clean = toPosixPath(String(rawPrefix || '').trim()).replace(/^\/+/, '');
  if (!clean || clean === './') return '';
  return clean.endsWith('/') ? clean : `${clean}/`;
}

/**
 * Resolve and validate a relative path within the selected workspace root.
 * Prevents path traversal, NUL bytes, option injection, and targeting `.git` internals.
 */
export function validateGitRelPath(rootPath, rawRelPath) {
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
    throw makeHttpError(400, '缺少有效的文件路径');
  }
  const normalized = toPosixPath(rawRelPath.trim()).replace(/^\.\//, '');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) {
    throw makeHttpError(400, '非法的文件路径');
  }
  if (isAbsolute(rawRelPath.trim())) {
    throw makeHttpError(400, '文件路径必须为工作区相对路径');
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw makeHttpError(403, '路径不允许越界或包含非法段');
    }
    if (seg === '.git') {
      throw makeHttpError(403, '禁止直接操作 .git 内部目录');
    }
  }
  const absPath = resolve(rootPath, ...segments);
  if (!isUnderRoot(absPath, rootPath) || absPath === resolve(rootPath)) {
    throw makeHttpError(403, '路径超出当前工作区根目录范围');
  }
  return {
    relPath: segments.join('/'),
    absPath,
  };
}

export function validateBranchName(rawBranch) {
  const branch = String(rawBranch || '').trim();
  if (!branch || branch.length > 200) {
    throw makeHttpError(400, '分支名称不能为空且不能超过 200 个字符');
  }
  if (
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.includes('\\') ||
    /[\x00-\x1f\x7f ~^:?*[\]]/.test(branch)
  ) {
    throw makeHttpError(400, `非法分支名称: ${branch}`);
  }
  return branch;
}

export function validateCommitHash(rawHash) {
  const hash = String(rawHash || '').trim();
  if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) {
    throw makeHttpError(400, '非法的提交哈希');
  }
  return hash;
}

export function validateStashRef(rawRef) {
  const ref = String(rawRef || '').trim();
  if (!/^stash@\{\d+\}$/.test(ref)) {
    throw makeHttpError(400, '非法的 Stash 引用');
  }
  return ref;
}

export function validateRemoteName(rawRemote) {
  const remote = String(rawRemote || '').trim();
  if (!remote) return '';
  if (remote.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(remote)) {
    throw makeHttpError(400, `非法的远程仓库名称: ${remote}`);
  }
  return remote;
}

async function resolveRepoContext(rootPath) {
  try {
    const res = await runGit(
      rootPath,
      ['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--show-prefix', '--git-dir'],
      { readOnly: true, allowNonZero: true }
    );
    if (res.code !== 0) {
      return { isRepo: false, gitAvailable: true, root: rootPath };
    }
    const lines = res.stdout.replace(/\r\n/g, '\n').split('\n');
    const inside = (lines[0] || '').trim() === 'true';
    const repoRoot = (lines[1] || '').trim();
    const prefix = normalizePrefix(lines[2] || '');
    const rawGitDir = (lines[3] || '').trim();
    if (!inside || !repoRoot) {
      return { isRepo: false, gitAvailable: true, root: rootPath };
    }
    const gitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(rootPath, rawGitDir);
    return {
      isRepo: true,
      gitAvailable: true,
      root: rootPath,
      repoRoot: resolve(repoRoot),
      prefix,
      gitDir,
    };
  } catch (err) {
    if (err?.statusCode === 503) {
      return { isRepo: false, gitAvailable: false, root: rootPath, error: err.message };
    }
    throw err;
  }
}

async function assertRepoContext(rootPath) {
  const ctx = await resolveRepoContext(rootPath);
  if (!ctx.gitAvailable) {
    throw makeHttpError(503, ctx.error || '未检测到系统 Git 命令');
  }
  if (!ctx.isRepo) {
    throw makeHttpError(400, '当前工作区不是 Git 仓库');
  }
  return ctx;
}

function stripPrefixToWorkspaceRel(repoRelPath, prefix, repoRoot, rootPath) {
  const clean = toPosixPath(repoRelPath);
  if (!prefix) {
    const abs = resolve(repoRoot, clean);
    if (!isUnderRoot(abs, rootPath)) return null;
    return { relPath: clean, absPath: abs };
  }
  if (!clean.startsWith(prefix)) return null;
  const rel = clean.slice(prefix.length);
  if (!rel) return null;
  const abs = resolve(rootPath, rel);
  if (!isUnderRoot(abs, rootPath)) return null;
  return { relPath: rel, absPath: abs };
}

function countDiffStats(diffText) {
  let additions = 0;
  let deletions = 0;
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

function buildUntrackedDiff(relPath, absPath) {
  if (!existsSync(absPath)) {
    return { diff: '', additions: 0, deletions: 0, isBinary: false, truncated: false, isUntracked: true };
  }
  const st = lstatSync(absPath);
  if (st.isDirectory()) {
    return { diff: '', additions: 0, deletions: 0, isBinary: false, truncated: false, isUntracked: true, isDir: true };
  }
  const size = st.size || 0;
  const readLimit = Math.min(size, MAX_UNTRACKED_DIFF_BYTES);
  const fullBuf = readFileSync(absPath);
  const sliceBuf = fullBuf.subarray(0, readLimit);
  // Check first 8KB for NUL bytes -> binary
  const probe = sliceBuf.subarray(0, Math.min(sliceBuf.length, 8192));
  if (probe.includes(0)) {
    return {
      diff: '',
      additions: 0,
      deletions: 0,
      isBinary: true,
      truncated: false,
      isUntracked: true,
      fileSize: size,
    };
  }
  const text = sliceBuf.toString('utf8').replace(/\r\n/g, '\n');
  const lines = text === '' ? [] : text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const body = lines.map((l) => `+${l}`).join('\n');
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ].join('\n');
  let diff = body ? `${header}\n${body}` : header;
  let truncated = size > MAX_UNTRACKED_DIFF_BYTES;
  if (diff.length > MAX_DIFF_CHARS) {
    diff = diff.slice(0, MAX_DIFF_CHARS);
    truncated = true;
  }
  return {
    diff,
    additions: lines.length,
    deletions: 0,
    isBinary: false,
    truncated,
    isUntracked: true,
    fileSize: size,
  };
}

function parsePorcelainV2Z(rawStdout, ctx) {
  const tokens = rawStdout.split('\0');
  let headOid = '';
  let branch = '';
  let detached = false;
  let unborn = false;
  let upstream = '';
  let ahead = 0;
  let behind = 0;

  const staged = [];
  const unstaged = [];
  const conflicts = [];
  let truncated = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;

    if (entry.startsWith('# ')) {
      if (entry.startsWith('# branch.oid ')) {
        const oid = entry.slice('# branch.oid '.length).trim();
        if (oid === '(initial)') {
          unborn = true;
          headOid = '';
        } else {
          headOid = oid;
        }
      } else if (entry.startsWith('# branch.head ')) {
        const head = entry.slice('# branch.head '.length).trim();
        if (head === '(detached)') {
          detached = true;
          branch = headOid ? headOid.slice(0, 7) : 'HEAD';
        } else {
          branch = head;
        }
      } else if (entry.startsWith('# branch.upstream ')) {
        upstream = entry.slice('# branch.upstream '.length).trim();
      } else if (entry.startsWith('# branch.ab ')) {
        const m = entry.slice('# branch.ab '.length).trim().match(/^\+(\d+)\s+-(\d+)$/);
        if (m) {
          ahead = Number(m[1]) || 0;
          behind = Number(m[2]) || 0;
        }
      }
      continue;
    }

    if (staged.length + unstaged.length + conflicts.length >= MAX_STATUS_ENTRIES) {
      truncated = true;
      break;
    }

    const code = entry[0];
    if (code === '?') {
      const repoPath = entry.slice(2);
      const mapped = stripPrefixToWorkspaceRel(repoPath, ctx.prefix, ctx.repoRoot, ctx.root);
      if (mapped) {
        unstaged.push({
          path: mapped.relPath,
          absPath: mapped.absPath,
          status: '?',
          untracked: true,
        });
      }
      continue;
    }

    if (code === '1') {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = entry.split(' ');
      if (parts.length < 9) continue;
      const xy = parts[1];
      const repoPath = parts.slice(8).join(' ');
      const mapped = stripPrefixToWorkspaceRel(repoPath, ctx.prefix, ctx.repoRoot, ctx.root);
      if (!mapped) continue;
      const x = xy[0] || '.';
      const y = xy[1] || '.';
      if (x !== '.') {
        staged.push({
          path: mapped.relPath,
          absPath: mapped.absPath,
          status: x,
        });
      }
      if (y !== '.') {
        unstaged.push({
          path: mapped.relPath,
          absPath: mapped.absPath,
          status: y,
          untracked: false,
        });
      }
      continue;
    }

    if (code === '2') {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const parts = entry.split(' ');
      const origRepoPath = tokens[i + 1] || '';
      i += 1;
      if (parts.length < 10) continue;
      const xy = parts[1];
      const repoPath = parts.slice(9).join(' ');
      const mapped = stripPrefixToWorkspaceRel(repoPath, ctx.prefix, ctx.repoRoot, ctx.root);
      if (!mapped) continue;
      const origMapped = origRepoPath
        ? stripPrefixToWorkspaceRel(origRepoPath, ctx.prefix, ctx.repoRoot, ctx.root)
        : null;
      const x = xy[0] || '.';
      const y = xy[1] || '.';
      if (x !== '.') {
        staged.push({
          path: mapped.relPath,
          absPath: mapped.absPath,
          origPath: origMapped ? origMapped.relPath : origRepoPath || undefined,
          status: x,
        });
      }
      if (y !== '.') {
        unstaged.push({
          path: mapped.relPath,
          absPath: mapped.absPath,
          origPath: origMapped ? origMapped.relPath : origRepoPath || undefined,
          status: y,
          untracked: false,
        });
      }
      continue;
    }

    if (code === 'u') {
      // u <xy> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = entry.split(' ');
      if (parts.length < 11) continue;
      const xy = parts[1];
      const repoPath = parts.slice(10).join(' ');
      const mapped = stripPrefixToWorkspaceRel(repoPath, ctx.prefix, ctx.repoRoot, ctx.root);
      if (!mapped) continue;
      conflicts.push({
        path: mapped.relPath,
        absPath: mapped.absPath,
        status: xy,
      });
    }
  }

  return {
    headOid,
    shortOid: headOid ? headOid.slice(0, 7) : '',
    branch,
    detached,
    unborn,
    upstream,
    ahead,
    behind,
    staged,
    unstaged,
    conflicts,
    truncated,
  };
}

export async function getGitStatus(rootPath) {
  const ctx = await resolveRepoContext(rootPath);
  if (!ctx.isRepo) {
    return ctx;
  }

  const [statusRes, remotesRes, stashRes] = await Promise.all([
    runGit(rootPath, ['status', '--porcelain=v2', '--branch', '-z', '-uall', '--', '.'], {
      readOnly: true,
    }),
    runGit(rootPath, ['remote'], { readOnly: true, allowNonZero: true }),
    runGit(rootPath, ['stash', 'list', '--format=%gd'], { readOnly: true, allowNonZero: true }),
  ]);

  const parsed = parsePorcelainV2Z(statusRes.stdout, ctx);
  const remotes = remotesRes.code === 0
    ? remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const stashCount = stashRes.code === 0
    ? stashRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).length
    : 0;

  const merging = existsSync(join(ctx.gitDir, 'MERGE_HEAD'));
  const rebasing =
    existsSync(join(ctx.gitDir, 'rebase-merge')) || existsSync(join(ctx.gitDir, 'rebase-apply'));
  const cherryPicking = existsSync(join(ctx.gitDir, 'CHERRY_PICK_HEAD'));

  const uniqueChanged = new Set([
    ...parsed.conflicts.map((f) => f.path),
    ...parsed.staged.map((f) => f.path),
    ...parsed.unstaged.map((f) => f.path),
  ]);

  return {
    isRepo: true,
    gitAvailable: true,
    root: ctx.root,
    repoRoot: ctx.repoRoot,
    prefix: ctx.prefix,
    branch: parsed.branch,
    headOid: parsed.headOid,
    shortOid: parsed.shortOid,
    detached: parsed.detached,
    unborn: parsed.unborn,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    merging,
    rebasing,
    cherryPicking,
    remotes,
    stashCount,
    conflicts: parsed.conflicts,
    staged: parsed.staged,
    unstaged: parsed.unstaged,
    totalChanges: uniqueChanged.size,
    truncated: parsed.truncated,
  };
}

export async function getGitDiff(rootPath, { path: rawPath, staged = false, commit = '', untracked = false } = {}) {
  const ctx = await assertRepoContext(rootPath);

  if (commit) {
    const hash = validateCommitHash(commit);
    const args = ['show', '--format=', '--patch', '--no-color', '--unified=3', hash];
    let targetRel = '';
    if (rawPath) {
      const v = validateGitRelPath(rootPath, rawPath);
      targetRel = v.relPath;
      args.push('--', v.relPath);
    }
    const res = await runGit(rootPath, args, { readOnly: true });
    let diff = res.stdout || '';
    let truncated = false;
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS);
      truncated = true;
    }
    const isBinary = /^Binary files .* differ$/m.test(diff) || /^GIT binary patch$/m.test(diff);
    const stats = isBinary ? { additions: 0, deletions: 0 } : countDiffStats(diff);
    return {
      path: targetRel,
      commit: hash,
      staged: false,
      diff,
      ...stats,
      isBinary,
      truncated,
    };
  }

  const { relPath, absPath } = validateGitRelPath(rootPath, rawPath);

  if (!staged) {
    let treatAsUntracked = Boolean(untracked);
    if (!treatAsUntracked) {
      const checkRes = await runGit(
        rootPath,
        ['ls-files', '--error-unmatch', '--', relPath],
        { readOnly: true, allowNonZero: true }
      );
      if (checkRes.code !== 0) {
        treatAsUntracked = true;
      }
    }
    if (treatAsUntracked) {
      const synthetic = buildUntrackedDiff(relPath, absPath);
      return {
        path: relPath,
        absPath,
        staged: false,
        ...synthetic,
      };
    }
  }

  const args = ['diff', '--no-color', '--unified=3'];
  if (staged) args.push('--cached');
  args.push('--', relPath);

  const res = await runGit(rootPath, args, { readOnly: true });
  let diff = res.stdout || '';
  let truncated = false;
  if (diff.length > MAX_DIFF_CHARS) {
    diff = diff.slice(0, MAX_DIFF_CHARS);
    truncated = true;
  }
  const isBinary = /^Binary files .* differ$/m.test(diff) || /^GIT binary patch$/m.test(diff);
  const stats = isBinary ? { additions: 0, deletions: 0 } : countDiffStats(diff);

  return {
    path: relPath,
    absPath,
    staged: Boolean(staged),
    diff,
    ...stats,
    isBinary,
    truncated,
  };
}

export async function stagePaths(rootPath, { paths = [], all = false } = {}) {
  await assertRepoContext(rootPath);
  if (all) {
    await runGit(rootPath, ['add', '-A', '--', '.']);
    return { stagedAll: true };
  }
  if (!Array.isArray(paths) || paths.length === 0) {
    throw makeHttpError(400, '请指定需要暂存的文件');
  }
  const validated = paths.map((p) => validateGitRelPath(rootPath, p).relPath);
  await runGit(rootPath, ['add', '-A', '--', ...validated]);
  return { paths: validated };
}

async function hasHeadCommit(rootPath) {
  const res = await runGit(rootPath, ['rev-parse', '--verify', 'HEAD'], {
    readOnly: true,
    allowNonZero: true,
  });
  return res.code === 0;
}

export async function unstagePaths(rootPath, { paths = [], all = false } = {}) {
  await assertRepoContext(rootPath);
  const hasHead = await hasHeadCommit(rootPath);

  if (all) {
    if (hasHead) {
      await runGit(rootPath, ['reset', 'HEAD', '--', '.']);
    } else {
      await runGit(rootPath, ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', '.']);
    }
    return { unstagedAll: true };
  }

  if (!Array.isArray(paths) || paths.length === 0) {
    throw makeHttpError(400, '请指定需要取消暂存的文件');
  }
  const validated = paths.map((p) => validateGitRelPath(rootPath, p).relPath);
  if (hasHead) {
    await runGit(rootPath, ['reset', 'HEAD', '--', ...validated]);
  } else {
    await runGit(rootPath, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...validated]);
  }
  return { paths: validated };
}

export async function discardPaths(rootPath, { paths = [], all = false } = {}) {
  const ctx = await assertRepoContext(rootPath);

  let targetPaths = [];
  if (all) {
    const status = await getGitStatus(rootPath);
    targetPaths = status.unstaged.map((item) => item.path);
    if (targetPaths.length === 0) {
      return { discarded: [] };
    }
  } else {
    if (!Array.isArray(paths) || paths.length === 0) {
      throw makeHttpError(400, '请指定需要放弃更改的文件');
    }
    targetPaths = paths.map((p) => validateGitRelPath(rootPath, p).relPath);
  }

  const tracked = [];
  const untracked = [];

  for (const relPath of targetPaths) {
    const check = await runGit(
      rootPath,
      ['ls-files', '--error-unmatch', '--', relPath],
      { readOnly: true, allowNonZero: true }
    );
    if (check.code === 0) {
      tracked.push(relPath);
    } else {
      untracked.push(relPath);
    }
  }

  if (tracked.length > 0) {
    await runGit(rootPath, ['checkout', '--', ...tracked]);
  }

  for (const relPath of untracked) {
    const { absPath } = validateGitRelPath(ctx.root, relPath);
    if (existsSync(absPath)) {
      rmSync(absPath, { recursive: true, force: true });
    }
  }

  return { discarded: targetPaths, trackedCount: tracked.length, untrackedCount: untracked.length };
}

export async function commitChanges(rootPath, { message = '', amend = false } = {}) {
  await assertRepoContext(rootPath);
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg && !amend) {
    throw makeHttpError(400, '请输入提交说明（Commit Message）');
  }
  if (cleanMsg.length > 20000) {
    throw makeHttpError(400, '提交说明过长（上限 20000 字符）');
  }

  const args = ['commit'];
  if (amend) args.push('--amend');
  if (cleanMsg) {
    args.push('-m', cleanMsg);
  } else if (amend) {
    args.push('--no-edit');
  }

  const res = await runGit(rootPath, args);
  const headRes = await runGit(rootPath, ['rev-parse', '--short', 'HEAD'], {
    readOnly: true,
    allowNonZero: true,
  });

  return {
    hash: headRes.code === 0 ? headRes.stdout.trim() : '',
    output: (res.stdout || res.stderr || '').trim(),
  };
}

export async function listBranches(rootPath) {
  await assertRepoContext(rootPath);
  const fmt = '%(HEAD)%1f%(refname:short)%1f%(refname)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(committerdate:relative)%1f%(subject)';
  const res = await runGit(
    rootPath,
    ['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads', 'refs/remotes'],
    { readOnly: true }
  );

  const local = [];
  const remote = [];

  for (const line of res.stdout.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\x1f');
    const [headMark, shortName, fullRef, shortOid, upstream, track, relDate, subject] = parts;
    if (!shortName || fullRef.endsWith('/HEAD')) continue;

    const item = {
      name: shortName,
      fullRef,
      current: headMark === '*',
      shortOid: shortOid || '',
      upstream: upstream || '',
      track: track || '',
      relativeDate: relDate || '',
      subject: subject || '',
    };

    if (fullRef.startsWith('refs/heads/')) {
      local.push(item);
    } else if (fullRef.startsWith('refs/remotes/')) {
      remote.push(item);
    }
  }

  // Keep current branch first in local list
  local.sort((a, b) => (a.current === b.current ? 0 : a.current ? -1 : 1));

  return { local, remote };
}

export async function checkoutBranch(rootPath, { branch = '', create = false, startPoint = '', isRemote = false } = {}) {
  await assertRepoContext(rootPath);
  const cleanBranch = validateBranchName(branch);

  if (create) {
    const args = ['checkout', '-b', cleanBranch];
    if (startPoint) {
      args.push(validateBranchName(startPoint));
    }
    const res = await runGit(rootPath, args);
    return { branch: cleanBranch, created: true, output: (res.stdout || res.stderr || '').trim() };
  }

  if (isRemote) {
    // e.g. origin/feature-x -> create/checkout local tracking branch
    const res = await runGit(rootPath, ['checkout', '--track', cleanBranch]);
    return { branch: cleanBranch, tracked: true, output: (res.stdout || res.stderr || '').trim() };
  }

  const res = await runGit(rootPath, ['checkout', cleanBranch]);
  return { branch: cleanBranch, output: (res.stdout || res.stderr || '').trim() };
}

export async function deleteBranch(rootPath, { branch = '', force = false } = {}) {
  await assertRepoContext(rootPath);
  const cleanBranch = validateBranchName(branch);
  const status = await getGitStatus(rootPath);
  if (!status.detached && status.branch === cleanBranch) {
    throw makeHttpError(400, '不能删除当前所在分支，请先切换到其他分支');
  }
  const flag = force ? '-D' : '-d';
  const res = await runGit(rootPath, ['branch', flag, cleanBranch]);
  return { branch: cleanBranch, force: Boolean(force), output: (res.stdout || res.stderr || '').trim() };
}

function parseRefs(rawRefs) {
  if (!rawRefs || !rawRefs.trim()) return [];
  const out = [];
  for (const part of rawRefs.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith('HEAD -> ')) {
      out.push({ type: 'head', name: token.slice('HEAD -> '.length).trim() });
    } else if (token === 'HEAD') {
      out.push({ type: 'head', name: 'HEAD' });
    } else if (token.startsWith('tag: ')) {
      out.push({ type: 'tag', name: token.slice('tag: '.length).trim() });
    } else if (token.includes('/')) {
      out.push({ type: 'remote', name: token });
    } else {
      out.push({ type: 'branch', name: token });
    }
  }
  return out;
}

export async function getGitLog(rootPath, { limit = 40, skip = 0, search = '' } = {}) {
  await assertRepoContext(rootPath);
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
  const safeSkip = Math.max(0, Number(skip) || 0);
  const cleanSearch = String(search || '').trim();

  const args = [
    'log',
    `-n`,
    String(safeLimit + 1),
    `--skip=${safeSkip}`,
    '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%s%x1f%D%x1e',
  ];
  if (cleanSearch) {
    args.push('--regexp-ignore-case', `--grep=${cleanSearch}`);
  }

  const res = await runGit(rootPath, args, { readOnly: true, allowNonZero: true });
  if (res.code !== 0) {
    // Unborn repository with no commits yet
    if (/does not have any commits yet|your current branch .* does not have any commits/i.test(res.stderr)) {
      return { commits: [], hasMore: false };
    }
    throw makeHttpError(400, res.stderr.trim() || '读取提交历史失败');
  }

  const records = res.stdout.split('\x1e').map((r) => r.trim()).filter(Boolean);
  const hasMore = records.length > safeLimit;
  const sliced = hasMore ? records.slice(0, safeLimit) : records;

  const commits = sliced.map((rec) => {
    const [hash, shortHash, author, email, dateIso, relativeDate, subject, rawRefs] = rec.split('\x1f');
    return {
      hash: hash || '',
      shortHash: shortHash || '',
      author: author || '',
      email: email || '',
      dateIso: dateIso || '',
      relativeDate: relativeDate || '',
      subject: subject || '',
      refs: parseRefs(rawRefs || ''),
    };
  });

  return { commits, hasMore };
}

export async function getCommitDetail(rootPath, { hash: rawHash } = {}) {
  const ctx = await assertRepoContext(rootPath);
  const hash = validateCommitHash(rawHash);

  const [metaRes, numstatRes, nameStatusRes] = await Promise.all([
    runGit(
      rootPath,
      ['show', '-s', '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%P%x1f%s%x1f%b', hash],
      { readOnly: true }
    ),
    runGit(rootPath, ['show', '--format=', '--numstat', '-z', hash, '--', '.'], {
      readOnly: true,
    }),
    runGit(rootPath, ['show', '--format=', '--name-status', '-z', hash, '--', '.'], {
      readOnly: true,
    }),
  ]);

  const [fullHash, shortHash, author, email, dateIso, relativeDate, parentsRaw, subject, body] =
    metaRes.stdout.split('\x1f');

  // Parse numstat (-z format: "<add>\t<del>\t<path>\0" or for renames "<add>\t<del>\t\0<old>\0<new>\0")
  const statMap = new Map();
  const numTokens = numstatRes.stdout.split('\0');
  for (let i = 0; i < numTokens.length; i += 1) {
    const tok = numTokens[i];
    if (!tok) continue;
    const match = tok.match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
    if (!match) continue;
    const add = match[1] === '-' ? null : Number(match[1]);
    const del = match[2] === '-' ? null : Number(match[2]);
    let targetPath = match[3];
    if (!targetPath) {
      // Rename entry: next two tokens are old and new path
      targetPath = numTokens[i + 2] || '';
      i += 2;
    }
    if (targetPath) {
      statMap.set(toPosixPath(targetPath), { additions: add, deletions: del });
    }
  }

  // Parse name-status (-z format: "<status>\0<path>\0" or for R/C "<status>\0<old>\0<new>\0")
  const files = [];
  const nsTokens = nameStatusRes.stdout.split('\0');
  for (let i = 0; i < nsTokens.length; i += 1) {
    const statusTok = (nsTokens[i] || '').trim();
    if (!statusTok) continue;
    const code = statusTok[0];
    let repoPath = '';
    let origRepoPath = '';
    if (code === 'R' || code === 'C') {
      origRepoPath = nsTokens[i + 1] || '';
      repoPath = nsTokens[i + 2] || '';
      i += 2;
    } else {
      repoPath = nsTokens[i + 1] || '';
      i += 1;
    }
    if (!repoPath) continue;
    const mapped = stripPrefixToWorkspaceRel(repoPath, ctx.prefix, ctx.repoRoot, ctx.root);
    if (!mapped) continue;
    const origMapped = origRepoPath
      ? stripPrefixToWorkspaceRel(origRepoPath, ctx.prefix, ctx.repoRoot, ctx.root)
      : null;
    const st = statMap.get(toPosixPath(repoPath)) || { additions: null, deletions: null };
    files.push({
      status: code,
      path: mapped.relPath,
      absPath: mapped.absPath,
      origPath: origMapped ? origMapped.relPath : undefined,
      additions: st.additions,
      deletions: st.deletions,
      isBinary: st.additions === null && st.deletions === null,
    });
  }

  return {
    hash: (fullHash || hash).trim(),
    shortHash: (shortHash || hash.slice(0, 7)).trim(),
    author: (author || '').trim(),
    email: (email || '').trim(),
    dateIso: (dateIso || '').trim(),
    relativeDate: (relativeDate || '').trim(),
    parents: (parentsRaw || '').trim().split(/\s+/).filter(Boolean),
    subject: (subject || '').trim(),
    body: (body || '').trim(),
    files,
  };
}

export async function fetchRemote(rootPath, { remote = '', prune = true } = {}) {
  await assertRepoContext(rootPath);
  const args = ['fetch'];
  if (prune) args.push('--prune');
  const cleanRemote = validateRemoteName(remote);
  if (cleanRemote) {
    args.push(cleanRemote);
  } else {
    args.push('--all');
  }
  const res = await runGit(rootPath, args, { timeoutMs: NETWORK_TIMEOUT_MS });
  return { output: (res.stdout || res.stderr || '已完成 Fetch').trim() };
}

export async function pullRemote(rootPath, { rebase = false, merge = false } = {}) {
  await assertRepoContext(rootPath);
  const args = ['pull'];
  if (rebase) {
    args.push('--rebase');
  } else if (merge) {
    args.push('--no-rebase', '--ff', '--no-edit');
  }
  const res = await runGit(rootPath, args, { timeoutMs: NETWORK_TIMEOUT_MS });
  return { output: (res.stdout || res.stderr || '已完成 Pull').trim() };
}

export async function pushRemote(
  rootPath,
  { setUpstream = false, remote = '', forceWithLease = false } = {}
) {
  const status = await getGitStatus(rootPath);
  if (!status.isRepo) {
    throw makeHttpError(400, '当前工作区不是 Git 仓库');
  }
  if (status.detached) {
    throw makeHttpError(400, '当前处于分离头指针（Detached HEAD）状态，请先切换到分支后再推送');
  }
  const args = ['push'];
  if (forceWithLease) args.push('--force-with-lease');
  if (setUpstream || !status.upstream) {
    const targetRemote = validateRemoteName(remote) || status.remotes[0];
    if (!targetRemote) {
      throw makeHttpError(400, '当前仓库未配置任何远程仓库（remote）');
    }
    args.push('-u', targetRemote, status.branch);
  }
  const res = await runGit(rootPath, args, { timeoutMs: NETWORK_TIMEOUT_MS });
  return { output: (res.stdout || res.stderr || '已完成 Push').trim() };
}

export async function listStashes(rootPath) {
  await assertRepoContext(rootPath);
  const res = await runGit(
    rootPath,
    ['stash', 'list', '--format=%gd%x1f%h%x1f%ar%x1f%gs%x1e'],
    { readOnly: true, allowNonZero: true }
  );
  if (res.code !== 0) return { stashes: [] };
  const stashes = res.stdout
    .split('\x1e')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((rec) => {
      const [ref, shortHash, relativeDate, message] = rec.split('\x1f');
      return {
        ref: ref || '',
        shortHash: shortHash || '',
        relativeDate: relativeDate || '',
        message: message || '',
      };
    });
  return { stashes };
}

export async function runStashAction(rootPath, { action = '', message = '', ref = '', includeUntracked = false } = {}) {
  await assertRepoContext(rootPath);
  if (action === 'push') {
    const args = ['stash', 'push'];
    if (includeUntracked) args.push('-u');
    const cleanMsg = String(message || '').trim();
    if (cleanMsg) {
      if (cleanMsg.length > 500) {
        throw makeHttpError(400, 'Stash 备注过长（上限 500 字符）');
      }
      args.push('-m', cleanMsg);
    }
    const res = await runGit(rootPath, args);
    return { action, output: (res.stdout || res.stderr || '').trim() };
  }
  if (action === 'apply' || action === 'pop' || action === 'drop') {
    const safeRef = validateStashRef(ref);
    const res = await runGit(rootPath, ['stash', action, safeRef]);
    return { action, ref: safeRef, output: (res.stdout || res.stderr || '').trim() };
  }
  throw makeHttpError(400, `不支持的 Stash 操作: ${action}`);
}

export async function initRepository(rootPath) {
  const ctx = await resolveRepoContext(rootPath);
  if (!ctx.gitAvailable) {
    throw makeHttpError(503, ctx.error || '未检测到系统 Git 命令');
  }
  if (ctx.isRepo) {
    throw makeHttpError(400, '当前工作区已经是 Git 仓库');
  }
  const res = await runGit(rootPath, ['init']);
  return { output: (res.stdout || res.stderr || '').trim() };
}

function repoDedupKey(absPath) {
  let real = resolve(absPath);
  try {
    real = realpathSync(real);
  } catch {}
  return process.platform === 'win32' || process.platform === 'darwin'
    ? real.toLowerCase()
    : real;
}

async function mapConcurrent(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

/**
 * Discover all Git repositories inside the given allowed workspace root paths.
 * Scans up to `maxDepth` levels (supporting multi-repo parent folders, nested repos,
 * submodules, and git worktrees where `.git` is a file) without crossing symlinks.
 */
export async function discoverGitRepos(
  rootPaths,
  {
    maxDepth = DEFAULT_SCAN_MAX_DEPTH,
    maxRepos = DEFAULT_SCAN_MAX_REPOS,
    maxDirs = DEFAULT_SCAN_MAX_DIRS,
  } = {}
) {
  const roots = (Array.isArray(rootPaths) ? rootPaths : [rootPaths]).filter(
    (p) => typeof p === 'string' && p.trim()
  );
  const seenKeys = new Set();
  const candidates = [];
  let dirsVisited = 0;
  let truncated = false;

  const addCandidate = (repoPath, workspaceRoot) => {
    const key = repoDedupKey(repoPath);
    if (seenKeys.has(key)) return;
    if (candidates.length >= maxRepos) {
      truncated = true;
      return;
    }
    seenKeys.add(key);
    const rel = toPosixPath(relative(workspaceRoot, repoPath));
    candidates.push({
      path: resolve(repoPath),
      workspaceRoot: resolve(workspaceRoot),
      name: basename(repoPath) || repoPath,
      relPath: rel || '.',
    });
  };

  for (const rawRoot of roots) {
    const rootPath = resolve(rawRoot);
    if (!existsSync(rootPath)) continue;
    const beforeCount = candidates.length;

    // BFS so shallower repos are always discovered before deeply nested ones
    const queue = [{ dir: rootPath, depth: 0 }];
    while (queue.length > 0) {
      if (candidates.length >= maxRepos || dirsVisited >= maxDirs) {
        truncated = true;
        break;
      }
      const { dir, depth } = queue.shift();
      dirsVisited += 1;

      if (existsSync(join(dir, '.git'))) {
        addCandidate(dir, rootPath);
      }

      if (depth >= maxDepth) continue;

      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (SKIP_SCAN_DIRS.has(entry.name)) continue;
        queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
      }
    }

    // Fallback: workspace root itself may be a subdirectory of a parent git repository
    if (candidates.length === beforeCount) {
      const probe = await resolveRepoContext(rootPath);
      if (!probe.gitAvailable) {
        return {
          gitAvailable: false,
          error: probe.error || '未检测到系统 Git 命令',
          repos: [],
          totalChanges: 0,
          dirtyRepos: 0,
          truncated: false,
        };
      }
      if (probe.isRepo) {
        addCandidate(rootPath, rootPath);
      }
    }
  }

  if (candidates.length === 0) {
    const firstRoot = roots[0];
    if (firstRoot && existsSync(firstRoot)) {
      const probe = await resolveRepoContext(resolve(firstRoot));
      if (!probe.gitAvailable) {
        return {
          gitAvailable: false,
          error: probe.error || '未检测到系统 Git 命令',
          repos: [],
          totalChanges: 0,
          dirtyRepos: 0,
          truncated: false,
        };
      }
    }
    return {
      gitAvailable: true,
      repos: [],
      totalChanges: 0,
      dirtyRepos: 0,
      truncated,
    };
  }

  let gitAvailable = true;
  let gitError = '';

  const summaries = await mapConcurrent(candidates, 6, async (cand) => {
    try {
      const st = await getGitStatus(cand.path);
      if (st.gitAvailable === false) {
        gitAvailable = false;
        gitError = st.error || gitError;
        return null;
      }
      if (!st.isRepo) return null;
      return {
        path: cand.path,
        workspaceRoot: cand.workspaceRoot,
        name: cand.name,
        relPath: cand.relPath,
        branch: st.branch,
        shortOid: st.shortOid,
        detached: st.detached,
        unborn: st.unborn,
        upstream: st.upstream,
        ahead: st.ahead,
        behind: st.behind,
        merging: st.merging,
        rebasing: st.rebasing,
        cherryPicking: st.cherryPicking,
        hasRemotes: Array.isArray(st.remotes) && st.remotes.length > 0,
        remotes: st.remotes || [],
        stagedCount: (st.staged || []).length,
        unstagedCount: (st.unstaged || []).length,
        conflictsCount: (st.conflicts || []).length,
        totalChanges: st.totalChanges || 0,
        stashCount: st.stashCount || 0,
      };
    } catch {
      return null;
    }
  });

  if (!gitAvailable) {
    return {
      gitAvailable: false,
      error: gitError || '未检测到系统 Git 命令',
      repos: [],
      totalChanges: 0,
      dirtyRepos: 0,
      truncated: false,
    };
  }

  const repos = summaries.filter(Boolean);

  // Disambiguate duplicate repo basenames cleanly
  const nameFreq = new Map();
  for (const r of repos) {
    nameFreq.set(r.name, (nameFreq.get(r.name) || 0) + 1);
  }
  for (const r of repos) {
    r.displayName =
      (nameFreq.get(r.name) || 0) > 1 && r.relPath !== '.' ? r.relPath : r.name;
  }

  // Stable order: root repo first, then alphabetical by relPath
  repos.sort((a, b) => {
    if (a.relPath === '.' && b.relPath !== '.') return -1;
    if (b.relPath === '.' && a.relPath !== '.') return 1;
    return a.relPath.localeCompare(b.relPath);
  });

  let totalChanges = 0;
  let dirtyRepos = 0;
  for (const r of repos) {
    totalChanges += r.totalChanges;
    if (r.totalChanges > 0) dirtyRepos += 1;
  }

  return {
    gitAvailable: true,
    repos,
    totalChanges,
    dirtyRepos,
    truncated,
  };
}
