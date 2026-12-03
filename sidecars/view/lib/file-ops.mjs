import { spawn } from 'node:child_process';
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createGitignoreMatcher } from './gitignore.mjs';
import {
  isUnderRoot,
  localPathToUri,
  makeHttpError,
  normalizeCase,
  uriToLocalPath,
} from './security.mjs';
import { classifyFile, isIgnoredName } from './workspace.mjs';

const IS_WIN = process.platform === 'win32';
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const WIN_INVALID_CHARS_RE = /[<>"|?*\u0000-\u001f]/;

/**
 * 校验单个文件名片段（不含路径分隔符）
 */
export function validateEntryName(rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name || name.length > 180) {
    throw makeHttpError(400, '名称不能为空且不能超过 180 个字符');
  }
  if (/[\0/\\:]/.test(name) || name === '.' || name === '..' || basename(name) !== name) {
    throw makeHttpError(400, '名称包含非法路径字符');
  }
  if (/[\u0000-\u001f]/.test(name)) {
    throw makeHttpError(400, '名称包含非法控制字符');
  }
  if (IS_WIN && (WIN_INVALID_CHARS_RE.test(name) || WIN_RESERVED_RE.test(name) || /[ .]$/.test(name))) {
    throw makeHttpError(400, '名称包含 Windows 保留名或非法字符');
  }
  return name;
}

/**
 * 校验用于创建的相对路径片段数组（允许如 "docs/note.md" 嵌套创建）
 */
export function validateRelativeSegments(rawInput) {
  const cleaned = typeof rawInput === 'string' ? rawInput.trim().replace(/\\/g, '/') : '';
  if (!cleaned) {
    throw makeHttpError(400, '请输入文件或文件夹名称');
  }
  if (cleaned.startsWith('/') || cleaned.endsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw makeHttpError(400, '请使用相对名称，不要以路径分隔符开头或结尾');
  }
  const parts = cleaned.split('/');
  if (parts.length > 16) {
    throw makeHttpError(400, '嵌套目录层级过深（最多 16 层）');
  }
  return parts.map((seg) => validateEntryName(seg));
}

function findOwningRoot(security, absPath) {
  const roots = security.getRootPaths();
  // 最长前缀匹配，兼容嵌套多根工作区
  const sorted = [...roots].sort((a, b) => b.length - a.length);
  return sorted.find((r) => isUnderRoot(absPath, r)) || '';
}

function assertNotWorkspaceRoot(security, absPath, actionLabel) {
  const norm = normalizeCase(absPath);
  for (const r of security.getRootPaths()) {
    if (normalizeCase(r) === norm) {
      throw makeHttpError(403, `禁止${actionLabel}工作区根目录本身`);
    }
  }
}

/**
 * 校验并解析路径的最后一段（不跟随符号链接本身）：
 * 先确保父目录位于已注册工作区内，再对 join(parentReal, basename) 执行 lstatSync。
 */
function resolveEntryWithoutFollow(
  security,
  rawPath,
  { appDataDir = '', convId = '', actionLabel = '操作' } = {}
) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw makeHttpError(400, 'Missing path parameter');
  }
  if (rawPath.includes('\0') || rawPath.length > 4096) {
    throw makeHttpError(403, 'Invalid path characters or length');
  }
  const local = uriToLocalPath(rawPath);
  if (!local || !isAbsolute(local)) {
    throw makeHttpError(403, 'Path must be an absolute local path or file URI');
  }
  const parentLocal = dirname(local);
  if (parentLocal === local) {
    throw makeHttpError(403, `禁止${actionLabel}文件系统根目录`);
  }

  // 若传入路径即为工作区根目录本身（非符号链接），优先给出明确 403 提示
  const directLst = lstatSync(local, { throwIfNoEntry: false });
  if (directLst && !directLst.isSymbolicLink()) {
    try {
      assertNotWorkspaceRoot(security, realpathSync(local), actionLabel);
    } catch (err) {
      if (err?.status === 403) throw err;
    }
  }

  const parentReal = security.assertAllowedPath(parentLocal, {
    appDataDir,
    convId,
    mustExist: true,
    expectDir: true,
    allowBrain: false,
  });
  const entryPath = join(parentReal, basename(local));
  assertNotWorkspaceRoot(security, entryPath, actionLabel);

  const lstat = lstatSync(entryPath, { throwIfNoEntry: false });
  if (!lstat) {
    throw makeHttpError(404, 'File or directory not found');
  }
  return { entryPath, parentReal, lstat };
}

function buildTreeItem(rootPath, absPath) {
  const lst = lstatSync(absPath);
  const isSymlink = lst.isSymbolicLink();
  const st = isSymlink ? statSync(absPath) : lst;
  const isDir = st.isDirectory();
  const name = basename(absPath);
  const relPath = rootPath ? relative(rootPath, absPath).replace(/\\/g, '/') : name;
  const ext = isDir ? '' : extname(name).toLowerCase();
  const gitignore = rootPath ? createGitignoreMatcher(rootPath) : null;
  return {
    name,
    path: absPath,
    relPath: relPath || name,
    isDir,
    ext,
    category: isDir ? 'dir' : classifyFile(name),
    size: st.size,
    mtimeMs: st.mtimeMs,
    uri: localPathToUri(absPath),
    ignored: isIgnoredName(name),
    gitIgnored: gitignore ? gitignore.isIgnored(relPath, isDir) : false,
  };
}

function mapFsLockError(err, fallbackMsg) {
  const code = err?.code || '';
  if (['EPERM', 'EBUSY', 'EACCES'].includes(code)) {
    throw makeHttpError(423, fallbackMsg || '目标文件或目录正被其他程序占用，操作失败');
  }
  if (code === 'EEXIST') {
    throw makeHttpError(409, '目标位置已存在同名文件或文件夹');
  }
  if (code === 'ENAMETOOLONG' || code === 'EINVAL') {
    throw makeHttpError(400, '文件名过长或包含当前系统不支持的字符');
  }
  throw err;
}

/**
 * 在工作区指定父目录下创建文件或文件夹（支持多级相对路径）
 */
export function createWorkspaceEntry(
  security,
  { parentDir, name, kind = 'file', content = '', appDataDir = '', convId = '' }
) {
  if (kind !== 'file' && kind !== 'dir') {
    throw makeHttpError(400, 'Invalid kind (expected file or dir)');
  }
  const realParent = security.assertAllowedPath(parentDir || '', {
    appDataDir,
    convId,
    mustExist: true,
    expectDir: true,
    allowBrain: false,
  });
  const rootPath = findOwningRoot(security, realParent);
  if (!rootPath) {
    throw makeHttpError(403, 'Parent directory is outside registered workspace roots');
  }

  const segments = validateRelativeSegments(name);
  let curDir = realParent;

  // 若包含中间嵌套目录，逐级安全校验并创建，禁止穿越符号链接
  for (let i = 0; i < segments.length - 1; i++) {
    const nextDir = join(curDir, segments[i]);
    security.assertAllowedPath(nextDir, {
      appDataDir,
      convId,
      mustExist: false,
      allowBrain: false,
    });
    const existing = lstatSync(nextDir, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw makeHttpError(409, `路径段 "${segments[i]}" 已存在且不是有效目录`);
      }
      if (!isUnderRoot(realpathSync(nextDir), rootPath)) {
        throw makeHttpError(403, 'Access denied: parent path escapes workspace');
      }
    } else {
      try {
        mkdirSync(nextDir);
      } catch (err) {
        mapFsLockError(err, '无法创建父级目录');
      }
    }
    curDir = nextDir;
  }

  const leafName = segments[segments.length - 1];
  const targetPath = join(curDir, leafName);
  security.assertAllowedPath(targetPath, {
    appDataDir,
    convId,
    mustExist: false,
    allowBrain: false,
  });

  if (lstatSync(targetPath, { throwIfNoEntry: false })) {
    throw makeHttpError(409, `已存在同名项：${leafName}`);
  }

  try {
    if (kind === 'dir') {
      mkdirSync(targetPath);
    } else {
      const text = typeof content === 'string' ? content : '';
      const fd = openSync(targetPath, 'wx');
      try {
        if (text.length > 0) writeFileSync(fd, text, 'utf8');
      } finally {
        closeSync(fd);
      }
    }
  } catch (err) {
    mapFsLockError(err, '创建文件或文件夹失败');
  }

  return {
    item: buildTreeItem(rootPath, targetPath),
    parentDir: curDir,
    rootPath,
  };
}

/**
 * 重命名工作区内的文件或文件夹（支持大小写不敏感系统上的纯大小写改名）
 */
export function renameWorkspaceEntry(
  security,
  { path: rawPath, newName, appDataDir = '', convId = '' }
) {
  const { entryPath, lstat } = resolveEntryWithoutFollow(security, rawPath, {
    appDataDir,
    convId,
    actionLabel: '重命名',
  });
  if (lstat.isSymbolicLink()) {
    throw makeHttpError(403, '不支持直接重命名符号链接');
  }

  const sourcePath = security.assertAllowedPath(entryPath, {
    appDataDir,
    convId,
    mustExist: true,
    allowBrain: false,
  });
  assertNotWorkspaceRoot(security, sourcePath, '重命名');

  const rootPath = findOwningRoot(security, sourcePath);
  if (!rootPath) {
    throw makeHttpError(403, 'Path is outside registered workspace roots');
  }

  const validName = validateEntryName(newName);
  const parentDir = dirname(sourcePath);
  const targetPath = join(parentDir, validName);

  security.assertAllowedPath(targetPath, {
    appDataDir,
    convId,
    mustExist: false,
    allowBrain: false,
  });

  if (sourcePath === targetPath) {
    return {
      oldPath: sourcePath,
      newPath: targetPath,
      changed: false,
      item: buildTreeItem(rootPath, sourcePath),
    };
  }

  const sameCaseInsensitive = sourcePath.toLowerCase() === targetPath.toLowerCase();
  const targetExists = Boolean(lstatSync(targetPath, { throwIfNoEntry: false }));
  if (targetExists && !sameCaseInsensitive) {
    throw makeHttpError(409, `目标名称已存在：${validName}`);
  }

  try {
    if (targetExists && sameCaseInsensitive) {
      // macOS / Windows 大小写不敏感文件系统：先中转一次临时名确保纯大小写重命名生效
      const tmpName = `${sourcePath}.ws-rename-${process.pid}-${Date.now()}`;
      renameSync(sourcePath, tmpName);
      try {
        renameSync(tmpName, targetPath);
      } catch (err) {
        try {
          renameSync(tmpName, sourcePath);
        } catch {}
        throw err;
      }
    } else {
      renameSync(sourcePath, targetPath);
    }
  } catch (err) {
    mapFsLockError(err, '目标文件或文件夹正被占用，无法重命名');
  }

  return {
    oldPath: sourcePath,
    newPath: targetPath,
    changed: true,
    item: buildTreeItem(rootPath, targetPath),
  };
}

/**
 * 删除工作区内的文件或文件夹（符号链接仅解链自身；非空目录需显式传 recursive: true）
 */
export function deleteWorkspaceEntry(
  security,
  { path: rawPath, recursive = false, appDataDir = '', convId = '' }
) {
  const { entryPath, lstat: lstRaw } = resolveEntryWithoutFollow(security, rawPath, {
    appDataDir,
    convId,
    actionLabel: '删除',
  });

  // 特殊处理符号链接：只允许删位于工作区内的链接本身，绝不跟随链接目标
  if (lstRaw.isSymbolicLink()) {
    try {
      unlinkSync(entryPath);
    } catch (err) {
      mapFsLockError(err, '无法删除符号链接');
    }
    return {
      deletedPath: entryPath,
      isDir: false,
    };
  }

  const targetPath = security.assertAllowedPath(entryPath, {
    appDataDir,
    convId,
    mustExist: true,
    allowBrain: false,
  });
  assertNotWorkspaceRoot(security, targetPath, '删除');

  const st = lstatSync(targetPath);
  const isDir = st.isDirectory();

  if (isDir) {
    const children = readdirSync(targetPath);
    if (children.length > 0 && recursive !== true) {
      throw makeHttpError(400, '文件夹非空，请确认递归删除');
    }
    try {
      rmSync(targetPath, { recursive: true, force: false });
    } catch (err) {
      mapFsLockError(err, '文件夹内有文件正被占用，无法删除');
    }
  } else {
    try {
      unlinkSync(targetPath);
    } catch (err) {
      mapFsLockError(err, '文件正被占用，无法删除');
    }
  }

  return {
    deletedPath: targetPath,
    isDir,
  };
}

/**
 * 将工作区内的文件或文件夹移动到目标目录
 */
export function moveWorkspaceEntry(
  security,
  { sourcePath: rawSource, targetDir: rawTargetDir, appDataDir = '', convId = '' }
) {
  const { entryPath: sourceEntry, lstat: sourceLst } = resolveEntryWithoutFollow(security, rawSource, {
    appDataDir,
    convId,
    actionLabel: '移动',
  });
  if (sourceLst.isSymbolicLink()) {
    throw makeHttpError(403, '不支持直接移动符号链接');
  }

  const sourcePath = security.assertAllowedPath(sourceEntry, {
    appDataDir,
    convId,
    mustExist: true,
    allowBrain: false,
  });
  assertNotWorkspaceRoot(security, sourcePath, '移动');

  if (typeof rawTargetDir !== 'string' || !rawTargetDir.trim()) {
    throw makeHttpError(400, 'Missing path parameter');
  }
  if (rawTargetDir.includes('\0') || rawTargetDir.length > 4096) {
    throw makeHttpError(403, 'Invalid path characters or length');
  }
  const targetLocal = uriToLocalPath(rawTargetDir);
  if (!targetLocal || !isAbsolute(targetLocal)) {
    throw makeHttpError(403, 'Path must be an absolute local path or file URI');
  }
  const targetDirectLst = lstatSync(targetLocal, { throwIfNoEntry: false });
  const isRegisteredRoot = (() => {
    if (!targetDirectLst || targetDirectLst.isSymbolicLink()) return false;
    try {
      const real = normalizeCase(realpathSync(targetLocal));
      return security.getRootPaths().some((r) => normalizeCase(r) === real);
    } catch {
      return false;
    }
  })();

  let targetCheckPath = targetLocal;
  if (!isRegisteredRoot) {
    const targetParentLocal = dirname(targetLocal);
    if (targetParentLocal === targetLocal) {
      throw makeHttpError(403, 'Access denied: path outside allowed workspace');
    }
    const targetParentReal = security.assertAllowedPath(targetParentLocal, {
      appDataDir,
      convId,
      mustExist: true,
      expectDir: true,
      allowBrain: false,
    });
    targetCheckPath = join(targetParentReal, basename(targetLocal));
    const targetLst = lstatSync(targetCheckPath, { throwIfNoEntry: false });
    if (targetLst?.isSymbolicLink()) {
      throw makeHttpError(403, '目标目录不能是符号链接');
    }
  }

  const targetDir = security.assertAllowedPath(targetCheckPath, {
    appDataDir,
    convId,
    mustExist: true,
    expectDir: true,
    allowBrain: false,
  });

  const rootPath = findOwningRoot(security, targetDir);
  if (!rootPath) {
    throw makeHttpError(403, 'Target directory is outside registered workspace roots');
  }

  if (normalizeCase(dirname(sourcePath)) === normalizeCase(targetDir)) {
    throw makeHttpError(400, '文件已在目标目录中，无需移动');
  }

  if (sourceLst.isDirectory() && isUnderRoot(targetDir, sourcePath)) {
    throw makeHttpError(400, '不能将文件夹移动到自身或其子目录内');
  }

  const name = basename(sourcePath);
  const destPath = join(targetDir, name);
  security.assertAllowedPath(destPath, {
    appDataDir,
    convId,
    mustExist: false,
    allowBrain: false,
  });

  if (lstatSync(destPath, { throwIfNoEntry: false })) {
    throw makeHttpError(409, `目标目录已存在同名项：${name}`);
  }

  try {
    renameSync(sourcePath, destPath);
  } catch (err) {
    if (err?.code === 'EXDEV') {
      // 跨分区回退：安全复制后再删除源
      try {
        cpSync(sourcePath, destPath, { recursive: true, errorOnExist: true, force: false });
        rmSync(sourcePath, { recursive: true, force: false });
      } catch (copyErr) {
        try {
          if (existsSync(destPath)) rmSync(destPath, { recursive: true, force: true });
        } catch {}
        mapFsLockError(copyErr, '跨磁盘移动失败');
      }
    } else {
      mapFsLockError(err, '目标文件或文件夹正被占用，无法移动');
    }
  }

  return {
    oldPath: sourcePath,
    newPath: destPath,
    targetDir,
    item: buildTreeItem(rootPath, destPath),
  };
}

/**
 * 在系统文件管理器（macOS Finder / Windows Explorer / Linux 文件管理器）中显示并选中目标文件或文件夹
 */
export function revealWorkspaceEntry(
  security,
  { path: rawPath, appDataDir = '', convId = '', revealLauncher = null }
) {
  const targetPath = security.assertAllowedPath(rawPath || '', {
    appDataDir,
    convId,
    mustExist: true,
    allowBrain: true,
  });
  const isDir = statSync(targetPath).isDirectory();

  if (typeof revealLauncher === 'function') {
    revealLauncher({ path: targetPath, isDir, platform: process.platform });
    return { path: targetPath, isDir, platform: process.platform };
  }

  let cmd;
  let args;
  if (process.platform === 'darwin') {
    cmd = 'open';
    args = ['-R', targetPath];
  } else if (process.platform === 'win32') {
    cmd = 'explorer.exe';
    args = [`/select,${targetPath}`];
  } else {
    cmd = 'xdg-open';
    args = [isDir ? targetPath : dirname(targetPath)];
  }

  const child = spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();

  return {
    path: targetPath,
    isDir,
    platform: process.platform,
  };
}
