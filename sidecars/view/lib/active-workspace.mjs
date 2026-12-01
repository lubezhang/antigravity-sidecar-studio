import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CONV_ID_RE,
  isUnderRoot,
  normalizeCase,
  resolveAppDataDir,
  uriToLocalPath,
} from './security.mjs';
import { resolveConversationId } from './transcript.mjs';

const VIEW_TIME_RE = /last_user_view_time\s*:\s*\{\s*seconds\s*:\s*(\d+)(?:\s+nanos\s*:\s*(\d+))?/;
const WORKSPACE_LINE_RE = /Workspace:\s*([^\r\n\\"]+)/g;
const JSON_PATH_FIELD_RE = /"(?:Path|path|cwd|Cwd|root|dir|DirectoryPath|TargetFile|AbsolutePath)"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
const FILE_URI_RE = /file:\/\/\/[^\s"'`<>\\)]+/gi;
const PROJECT_MARKERS = [
  '.git',
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  '.agents',
  '.vscode',
];

const transcriptRootCache = new Map();

function safeRealpath(p) {
  try {
    return realpathSync(resolve(p));
  } catch {
    return '';
  }
}

function isIgnoredSystemDir(dirPath, appDataDir, { allowTemp = false } = {}) {
  const real = safeRealpath(dirPath);
  if (!real) return true;
  if (real === dirname(real)) return true;

  const norm = normalizeCase(real);
  const home = safeRealpath(homedir());
  if (home && norm === normalizeCase(home)) return true;

  const geminiDir = home ? safeRealpath(join(home, '.gemini')) : '';
  if (geminiDir && isUnderRoot(real, geminiDir)) return true;
  if (appDataDir) {
    const appReal = safeRealpath(appDataDir);
    if (appReal && isUnderRoot(real, appReal)) return true;
  }

  const lowerSlash = real.replace(/\\/g, '/').toLowerCase();
  const blockedPrefixes = allowTemp
    ? ['/usr', '/bin', '/sbin', '/etc', '/system', '/library', '/applications', 'c:/windows', 'c:/program files']
    : [
        '/tmp',
        '/private/tmp',
        '/var',
        '/private/var',
        '/usr',
        '/bin',
        '/sbin',
        '/etc',
        '/system',
        '/library',
        '/applications',
        'c:/windows',
        'c:/program files',
      ];
  for (const prefix of blockedPrefixes) {
    if (lowerSlash === prefix || lowerSlash.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function toRootEntry(rawPath, appDataDir = '', { allowTemp = true } = {}) {
  const local = uriToLocalPath(rawPath);
  if (!local) return null;
  const real = safeRealpath(local);
  if (!real || isIgnoredSystemDir(real, appDataDir, { allowTemp })) return null;
  try {
    if (!statSync(real).isDirectory()) return null;
  } catch {
    return null;
  }
  return {
    path: real,
    uri: pathToFileURL(real).href,
    name: basename(real) || real,
  };
}

function findProjectRootForPath(absPath, appDataDir, { allowTemp = false } = {}) {
  const real = safeRealpath(absPath);
  if (!real) return '';
  let cur = real;
  try {
    if (!statSync(cur).isDirectory()) cur = dirname(cur);
  } catch {
    return '';
  }
  if (isIgnoredSystemDir(cur, appDataDir, { allowTemp })) return '';

  const home = safeRealpath(homedir());
  const homeNorm = home ? normalizeCase(home) : '';
  let firstMarkerDir = '';
  let gitDir = '';
  let depth = 0;

  while (cur && depth < 12) {
    if (isIgnoredSystemDir(cur, appDataDir, { allowTemp })) break;
    if (existsSync(join(cur, '.git'))) {
      gitDir = cur;
      break;
    }
    if (!firstMarkerDir) {
      for (const marker of PROJECT_MARKERS) {
        if (marker === '.git') continue;
        if (existsSync(join(cur, marker))) {
          firstMarkerDir = cur;
          break;
        }
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    if (homeNorm && normalizeCase(parent) === homeNorm) break;
    cur = parent;
    depth++;
  }

  return gitDir || firstMarkerDir || cur;
}

function readHeadAndTail(filePath, chunkBytes = 48 * 1024) {
  const st = statSync(filePath);
  if (st.size <= chunkBytes * 2) {
    return readFileSync(filePath, 'utf8');
  }
  const fd = openSync(filePath, 'r');
  try {
    const head = Buffer.allocUnsafe(chunkBytes);
    const tail = Buffer.allocUnsafe(chunkBytes);
    const hRead = readSync(fd, head, 0, chunkBytes, 0);
    const tRead = readSync(fd, tail, 0, chunkBytes, Math.max(0, st.size - chunkBytes));
    return `${head.subarray(0, hRead).toString('utf8')}\n${tail.subarray(0, tRead).toString('utf8')}`;
  } finally {
    closeSync(fd);
  }
}

/**
 * 优先按 annotations/*.pbtxt 的 last_user_view_time 找到用户当前正在查看的会话 ID。
 */
export function findActiveViewedConversationId(appDataDir) {
  if (!appDataDir || process.env.ANTIGRAVITY_DISABLE_CONV_DISCOVERY === '1') {
    return '';
  }

  const annDir = join(appDataDir, 'annotations');
  if (existsSync(annDir)) {
    try {
      const files = [];
      for (const entry of readdirSync(annDir)) {
        if (!entry.endsWith('.pbtxt')) continue;
        const id = entry.slice(0, -6);
        if (!CONV_ID_RE.test(id)) continue;
        try {
          const fp = join(annDir, entry);
          const st = statSync(fp);
          files.push({ id, fp, mtimeMs: st.mtimeMs });
        } catch {}
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const top = files.slice(0, 12);
      let bestId = '';
      let bestScore = -1;
      for (const item of top) {
        let score = item.mtimeMs;
        try {
          const txt = readFileSync(item.fp, 'utf8');
          const m = VIEW_TIME_RE.exec(txt);
          if (m) {
            const sec = Number(m[1]);
            const nanos = m[2] ? Number(m[2]) : 0;
            if (Number.isFinite(sec) && sec > 0) {
              score = sec * 1000 + Math.floor(nanos / 1e6);
            }
          }
        } catch {}
        if (score > bestScore) {
          bestScore = score;
          bestId = item.id;
        }
      }
      if (bestId) return bestId;
    } catch {}
  }

  return resolveConversationId(appDataDir, '').conversationId || '';
}

/**
 * 从会话的 transcript.jsonl 头部/尾部快速推导其对应的本地项目根目录（按 mtime+size 缓存）。
 */
export function inferWorkspaceFromTranscript(appDataDir, convId, { allowTemp = false } = {}) {
  if (!appDataDir || !CONV_ID_RE.test(String(convId || ''))) return null;
  const tPath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(tPath)) return null;

  let st;
  try {
    st = statSync(tPath);
  } catch {
    return null;
  }

  const cacheKey = `${convId}:${st.size}:${Math.floor(st.mtimeMs)}:${allowTemp ? '1' : '0'}`;
  if (transcriptRootCache.has(cacheKey)) {
    return transcriptRootCache.get(cacheKey);
  }

  let result = null;
  try {
    const sample = readHeadAndTail(tPath);

    // 1. 优先匹配 SessionStart 注入的显式 Workspace 行
    WORKSPACE_LINE_RE.lastIndex = 0;
    let wm;
    while ((wm = WORKSPACE_LINE_RE.exec(sample)) !== null) {
      const candidate = wm[1].trim().replace(/[`'",;]+$/, '');
      const entry = toRootEntry(candidate, appDataDir, { allowTemp });
      if (entry) {
        result = entry;
        break;
      }
    }

    // 2. 否则从工具参数路径与 file:/// URI 投票推导项目根目录
    if (!result) {
      const votes = new Map();
      const addVote = (rawPath, weight = 1) => {
        const local = uriToLocalPath(rawPath);
        if (!local) return;
        const root = findProjectRootForPath(local, appDataDir, { allowTemp });
        if (!root) return;
        const k = normalizeCase(root);
        const cur = votes.get(k) || { path: root, score: 0, order: votes.size };
        cur.score += weight;
        votes.set(k, cur);
      };

      JSON_PATH_FIELD_RE.lastIndex = 0;
      let jm;
      while ((jm = JSON_PATH_FIELD_RE.exec(sample)) !== null) {
        try {
          const decoded = JSON.parse(`"${jm[1]}"`);
          addVote(decoded, 2);
        } catch {
          addVote(jm[1], 1);
        }
      }

      FILE_URI_RE.lastIndex = 0;
      let um;
      while ((um = FILE_URI_RE.exec(sample)) !== null) {
        addVote(um[0], 1);
      }

      if (votes.size > 0) {
        const ranked = Array.from(votes.values()).sort(
          (a, b) => b.score - a.score || a.order - b.order
        );
        result = toRootEntry(ranked[0].path, appDataDir);
      }
    }
  } catch {
    result = null;
  }

  if (transcriptRootCache.size > 120) {
    transcriptRootCache.clear();
  }
  transcriptRootCache.set(cacheKey, result);
  return result;
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeRootList(rawRoots, appDataDir) {
  const list = Array.isArray(rawRoots) ? rawRoots : [];
  const seen = new Set();
  const out = [];
  for (const r of list) {
    const raw = typeof r === 'string' ? r : r?.path || r?.uri || '';
    const entry = toRootEntry(raw, appDataDir);
    if (!entry) continue;
    const k = normalizeCase(entry.path);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(entry);
  }
  return out;
}

/**
 * 综合解析当前活跃项目根目录：
 * 0. 显式 preferredRoot
 * 1. MCP roots/list
 * 2. 当前正在查看的会话（annotations last_user_view_time）-> conv-roots.json -> transcript 推导
 * 3. 当前进程 ANTIGRAVITY_PROJECT_ID -> project-roots.json
 * 4. workspace-roots.json 最新记录
 * 5. 安全 CWD 兜底
 */
export function resolveActiveWorkspace({
  appDataDir = resolveAppDataDir(),
  dataDir = '',
  preferredRoot = '',
  mcpRoots = null,
  projectId = process.env.ANTIGRAVITY_PROJECT_ID || '',
  allowCwdFallback = true,
  allowConversationDiscovery = true,
  allowTempTranscriptPaths = false,
} = {}) {
  const resolvedDataDir = dataDir
    ? resolve(dataDir)
    : join(appDataDir, 'plugin_data', 'sidecar-view');

  if (preferredRoot) {
    const entry = toRootEntry(preferredRoot, appDataDir);
    if (entry) {
      return { roots: [entry], conversationId: '', source: 'arg-root' };
    }
  }

  if (Array.isArray(mcpRoots) && mcpRoots.length > 0) {
    const roots = normalizeRootList(mcpRoots, appDataDir);
    if (roots.length > 0) {
      return { roots, conversationId: '', source: 'mcp-roots' };
    }
  }

  if (allowConversationDiscovery) {
    const activeConvId = findActiveViewedConversationId(appDataDir);
    if (activeConvId) {
      const convData = readJsonSafe(join(resolvedDataDir, 'conv-roots.json'));
      const mapped = convData?.conversations?.[activeConvId];
      if (mapped?.roots?.length) {
        const roots = normalizeRootList(mapped.roots, appDataDir);
        if (roots.length > 0) {
          return { roots, conversationId: activeConvId, source: 'hook-conv' };
        }
      }

      const inferred = inferWorkspaceFromTranscript(appDataDir, activeConvId, {
        allowTemp: allowTempTranscriptPaths,
      });
      if (inferred) {
        return { roots: [inferred], conversationId: activeConvId, source: 'transcript' };
      }
    }
  }

  const pid = String(projectId || '').trim();
  if (pid) {
    const projData = readJsonSafe(join(resolvedDataDir, 'project-roots.json'));
    const mapped = projData?.projects?.[pid];
    if (mapped?.roots?.length) {
      const roots = normalizeRootList(mapped.roots, appDataDir);
      if (roots.length > 0) {
        return { roots, conversationId: mapped.conversationId || '', source: 'hook-project' };
      }
    }
  }

  const shared = readJsonSafe(join(resolvedDataDir, 'workspace-roots.json'));
  if (shared?.roots?.length) {
    const roots = normalizeRootList([shared.roots[0]], appDataDir);
    if (roots.length > 0) {
      return { roots, conversationId: shared.conversationId || '', source: 'shared-file' };
    }
  }

  if (allowCwdFallback) {
    const cwdEntry = toRootEntry(process.cwd(), appDataDir);
    if (cwdEntry) {
      return { roots: [cwdEntry], conversationId: '', source: 'cwd' };
    }
  }

  return { roots: [], conversationId: '', source: 'none' };
}
