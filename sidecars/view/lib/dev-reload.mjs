import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';

const IGNORED_FILE_RE = /(?:^~|^\.#|\.sw[px]$|\.tmp$|\.ws-tmp$|~$|^\.DS_Store$|^Thumbs\.db$)/i;
const FRONTEND_EXTS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.png', '.jpg', '.jpeg', '.webp']);
const BACKEND_EXTS = new Set(['.mjs', '.js', '.json', '.ps1']);

/**
 * 判断是否启用开发热更新：
 * 1. 显式传入布尔值时优先使用；
 * 2. 环境变量 SIDECAR_DEV_RELOAD=0/false 显式关闭，=1/true 显式开启；
 * 3. 默认当插件根目录存在 .git（含 git worktree 文件）时自动开启。
 */
export function shouldEnableDevReload({ pluginRoot = '', env = process.env, explicit } = {}) {
  if (typeof explicit === 'boolean') return explicit;
  const raw = typeof env?.SIDECAR_DEV_RELOAD === 'string' ? env.SIDECAR_DEV_RELOAD.trim().toLowerCase() : '';
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  if (!pluginRoot) return false;
  return existsSync(join(pluginRoot, '.git'));
}

function toPosixRel(baseDir, targetPath) {
  return relative(baseDir, targetPath).replace(/\\/g, '/');
}

function isIgnoredFilename(name) {
  if (!name) return true;
  const base = basename(name);
  return IGNORED_FILE_RE.test(base);
}

function collectSubdirs(rootDir) {
  const dirs = [];
  if (!existsSync(rootDir)) return dirs;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    dirs.push(cur);
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        stack.push(join(cur, entry.name));
      }
    }
  }
  return dirs;
}

/**
 * Sidecar View 开发热更新控制器：
 * - 监听 public/ 前端资源：CSS 推送无刷新热替换事件，JS/HTML 推送自动重载事件；
 * - 监听后端 server.mjs / lib/ / scripts/：推送重启通知并触发优雅退出，交由宿主自动拉起；
 * - 通过同源 SSE (/api/dev/events) 推送事件，零额外依赖且完全符合离线 CSP。
 */
export class DevReloader {
  #studioDir;
  #pluginRoot;
  #bootId;
  #enabled;
  #debounceMs;
  #onBackendChange;
  #clients = new Set();
  #watchers = new Map();
  #frontendPending = new Map();
  #frontendTimer = null;
  #backendTimer = null;
  #backendPendingFile = '';
  #heartbeatTimer = null;
  #started = false;
  #restarting = false;
  #closed = false;

  constructor({
    studioDir,
    pluginRoot = '',
    bootId = '',
    enabled = false,
    debounceMs = 120,
    onBackendChange = null,
  } = {}) {
    this.#studioDir = studioDir;
    this.#pluginRoot = pluginRoot;
    this.#bootId = bootId;
    this.#enabled = Boolean(enabled);
    this.#debounceMs = Math.max(40, Number(debounceMs) || 120);
    this.#onBackendChange = typeof onBackendChange === 'function' ? onBackendChange : null;
  }

  isEnabled() {
    return this.#enabled;
  }

  getClientCount() {
    return this.#clients.size;
  }

  start() {
    if (!this.#enabled || this.#started || this.#closed || !this.#studioDir) return;
    this.#started = true;

    const publicDir = join(this.#studioDir, 'public');
    this.#watchDirTree(publicDir, (absPath) => this.#onFrontendFileEvent(publicDir, absPath));

    // 监听后端入口与核心目录
    const serverFile = join(this.#studioDir, 'server.mjs');
    const sidecarJson = join(this.#studioDir, 'sidecar.json');
    const libDir = join(this.#studioDir, 'lib');
    const scriptsDir = join(this.#studioDir, 'scripts');

    this.#watchSingleFile(serverFile, () => this.#onBackendFileEvent('server.mjs'));
    this.#watchSingleFile(sidecarJson, () => this.#onBackendFileEvent('sidecar.json'));
    this.#watchDirTree(libDir, (absPath) => {
      const rel = toPosixRel(this.#studioDir, absPath);
      if (BACKEND_EXTS.has(extname(rel).toLowerCase())) {
        this.#onBackendFileEvent(rel);
      }
    });
    this.#watchDirTree(scriptsDir, (absPath) => {
      const rel = toPosixRel(this.#studioDir, absPath);
      if (BACKEND_EXTS.has(extname(rel).toLowerCase())) {
        this.#onBackendFileEvent(rel);
      }
    });

    this.#heartbeatTimer = setInterval(() => {
      for (const res of this.#clients) {
        try {
          res.write(': ping\n\n');
        } catch {
          this.#clients.delete(res);
        }
      }
    }, 25000);
    this.#heartbeatTimer.unref?.();
  }

  #watchSingleFile(filePath, onChange) {
    if (!existsSync(filePath)) return;
    const dir = join(filePath, '..');
    const targetName = basename(filePath);
    const key = `file:${filePath}`;
    if (this.#watchers.has(key)) return;
    try {
      const watcher = watch(dir, (_eventType, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (name === targetName) onChange();
      });
      watcher.on('error', () => {});
      this.#watchers.set(key, watcher);
    } catch {
      // 忽略单文件监听异常
    }
  }

  #watchDirTree(rootDir, onChange) {
    if (!existsSync(rootDir)) return;
    const useRecursive = process.platform === 'darwin' || process.platform === 'win32';
    if (useRecursive) {
      const key = `rec:${rootDir}`;
      if (this.#watchers.has(key)) return;
      try {
        const watcher = watch(rootDir, { recursive: true }, (_eventType, filename) => {
          if (!filename) return;
          const rel = String(filename).replace(/\\/g, '/');
          if (isIgnoredFilename(rel)) return;
          onChange(join(rootDir, rel));
        });
        watcher.on('error', () => {});
        this.#watchers.set(key, watcher);
        return;
      } catch {
        // 降级到逐目录监听
      }
    }

    for (const dir of collectSubdirs(rootDir)) {
      this.#watchFlatDir(dir, onChange);
    }
  }

  #watchFlatDir(dir, onChange) {
    const key = `dir:${dir}`;
    if (this.#watchers.has(key) || !existsSync(dir)) return;
    try {
      const watcher = watch(dir, (_eventType, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (isIgnoredFilename(name)) return;
        const absPath = join(dir, name);
        try {
          if (existsSync(absPath) && statSync(absPath).isDirectory()) {
            this.#watchDirTree(absPath, onChange);
            return;
          }
        } catch {}
        onChange(absPath);
      });
      watcher.on('error', () => {});
      this.#watchers.set(key, watcher);
    } catch {
      // 忽略目录监听异常
    }
  }

  #onFrontendFileEvent(publicDir, absPath) {
    if (this.#closed || this.#restarting) return;
    const rel = toPosixRel(publicDir, absPath);
    if (!rel || rel.startsWith('..') || isIgnoredFilename(rel)) return;
    const ext = extname(rel).toLowerCase();
    if (!FRONTEND_EXTS.has(ext)) return;

    const webPath = `/${rel}`;
    this.#frontendPending.set(webPath, ext);
    if (this.#frontendTimer) clearTimeout(this.#frontendTimer);
    this.#frontendTimer = setTimeout(() => {
      this.#frontendTimer = null;
      this.#flushFrontendEvents();
    }, this.#debounceMs);
  }

  #flushFrontendEvents() {
    if (this.#closed || this.#restarting || this.#frontendPending.size === 0) return;
    const entries = Array.from(this.#frontendPending.entries());
    this.#frontendPending.clear();

    const ts = Date.now();
    const allCss = entries.every(([, ext]) => ext === '.css');
    if (allCss) {
      for (const [webPath] of entries) {
        this.broadcast({
          type: 'css',
          path: webPath,
          bootId: this.#bootId,
          ts,
        });
      }
      return;
    }

    this.broadcast({
      type: 'reload',
      reason: 'frontend',
      path: entries[0][0],
      paths: entries.map(([p]) => p),
      bootId: this.#bootId,
      ts,
    });
  }

  #onBackendFileEvent(relPath) {
    if (this.#closed || this.#restarting) return;
    this.#backendPendingFile = relPath;
    if (this.#backendTimer) clearTimeout(this.#backendTimer);
    this.#backendTimer = setTimeout(() => {
      this.#backendTimer = null;
      this.#triggerBackendRestart(this.#backendPendingFile);
    }, this.#debounceMs + 60);
  }

  #triggerBackendRestart(relPath) {
    if (this.#closed || this.#restarting) return;
    this.#restarting = true;
    const ts = Date.now();
    this.broadcast({
      type: 'restarting',
      reason: 'backend',
      path: relPath,
      bootId: this.#bootId,
      ts,
    });

    // 留出极短窗口让 SSE 帧刷出，随后清理连接并回调宿主重启
    setTimeout(() => {
      this.close();
      this.#onBackendChange?.(relPath);
    }, 40).unref?.();
  }

  broadcast(payload) {
    if (this.#clients.size === 0) return;
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(this.#clients)) {
      try {
        res.write(frame);
      } catch {
        this.#clients.delete(res);
      }
    }
  }

  handleSseRequest(req, res) {
    if (!this.#enabled) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    this.#clients.add(res);

    const connectedPayload = {
      type: 'connected',
      bootId: this.#bootId,
      devReload: true,
      ts: Date.now(),
    };
    try {
      res.write(`data: ${JSON.stringify(connectedPayload)}\n\n`);
    } catch {
      this.#clients.delete(res);
      return true;
    }

    const cleanup = () => {
      this.#clients.delete(res);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    return true;
  }

  close() {
    this.#closed = true;
    if (this.#frontendTimer) {
      clearTimeout(this.#frontendTimer);
      this.#frontendTimer = null;
    }
    if (this.#backendTimer) {
      clearTimeout(this.#backendTimer);
      this.#backendTimer = null;
    }
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    for (const watcher of this.#watchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    this.#watchers.clear();
    for (const res of Array.from(this.#clients)) {
      try {
        res.end();
      } catch {}
    }
    this.#clients.clear();
  }
}
