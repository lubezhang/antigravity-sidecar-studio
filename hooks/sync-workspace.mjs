#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { CONV_ID_RE, normalizeCase, resolveAppDataDir } from '../sidecars/view/lib/security.mjs';

const MAX_TRACKED_CONVERSATIONS = 200;

function readStdinSafe(timeoutMs = 1500) {
  return new Promise((resolveInput) => {
    let buf = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolveInput(buf);
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      done();
    });
  });
}

function normalizeValidDir(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return null;
  try {
    const resolved = realpathSync(resolve(s));
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) return null;
    if (resolved === dirname(resolved)) return null;
    const home = realpathSync(homedir());
    if (normalizeCase(resolved) === normalizeCase(home)) return null;
    return {
      path: resolved,
      uri: pathToFileURL(resolved).href,
      name: basename(resolved) || resolved,
    };
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

export function recordHookWorkspace(payload, { dataDir = '', projectId = '' } = {}) {
  if (!payload || typeof payload !== 'object') return false;
  const rawPaths = [];
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) rawPaths.push(p);
  }
  if (rawPaths.length === 0 && typeof payload.cwd === 'string' && payload.cwd.trim()) {
    rawPaths.push(payload.cwd.trim());
  }

  const seen = new Set();
  const roots = [];
  for (const p of rawPaths) {
    const item = normalizeValidDir(p);
    if (!item) continue;
    const k = normalizeCase(item.path);
    if (seen.has(k)) continue;
    seen.add(k);
    roots.push(item);
  }
  if (roots.length === 0) return false;

  const targetDir = dataDir
    ? resolve(dataDir)
    : join(resolveAppDataDir(), 'plugin_data', 'sidecar-view');
  const now = Date.now();
  const convId =
    typeof payload.conversationId === 'string' && CONV_ID_RE.test(payload.conversationId.trim())
      ? payload.conversationId.trim()
      : '';
  const pid = String(projectId || '').trim();

  // 1. 更新全局最近活跃工作区
  atomicWriteJson(join(targetDir, 'workspace-roots.json'), {
    roots,
    conversationId: convId,
    projectId: pid,
    updatedAt: now,
  });

  // 2. 按 conversationId 持久化映射（切换不同项目会话时直接精确命中）
  if (convId) {
    const convFile = join(targetDir, 'conv-roots.json');
    let convMap = {};
    if (existsSync(convFile)) {
      try {
        const parsed = JSON.parse(readFileSync(convFile, 'utf8'));
        if (parsed && typeof parsed.conversations === 'object' && parsed.conversations) {
          convMap = parsed.conversations;
        }
      } catch {}
    }
    convMap[convId] = {
      roots,
      projectId: pid,
      updatedAt: now,
    };
    const entries = Object.entries(convMap)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, MAX_TRACKED_CONVERSATIONS);
    atomicWriteJson(convFile, {
      conversations: Object.fromEntries(entries),
      updatedAt: now,
    });
  }

  // 3. 按 projectId 持久化映射
  if (pid) {
    const projFile = join(targetDir, 'project-roots.json');
    let projMap = {};
    if (existsSync(projFile)) {
      try {
        const parsed = JSON.parse(readFileSync(projFile, 'utf8'));
        if (parsed && typeof parsed.projects === 'object' && parsed.projects) {
          projMap = parsed.projects;
        }
      } catch {}
    }
    projMap[pid] = {
      roots,
      conversationId: convId,
      updatedAt: now,
    };
    const entries = Object.entries(projMap)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, MAX_TRACKED_CONVERSATIONS);
    atomicWriteJson(projFile, {
      projects: Object.fromEntries(entries),
      updatedAt: now,
    });
  }

  return true;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])).toLowerCase() === realpathSync(new URL(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
})();

if (isMain) {
  try {
    const raw = await readStdinSafe();
    if (raw.trim()) {
      const payload = JSON.parse(raw);
      recordHookWorkspace(payload, {
        dataDir: process.env.PLUGIN_DATA || '',
        projectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
      });
    }
  } catch {
    // Hook 必须静默容错，绝不阻塞主流程
  }
  process.stdout.write('{}\n');
}
