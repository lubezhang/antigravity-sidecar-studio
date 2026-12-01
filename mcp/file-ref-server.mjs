#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveActiveWorkspace } from '../sidecars/view/lib/active-workspace.mjs';
import { shouldEnableDevReload } from '../sidecars/view/lib/dev-reload.mjs';
import { createLocalSidecarAppClass, LocalResponse } from '../sidecars/view/lib/local-app.mjs';
import {
  isUnderRoot,
  localPathToUri,
  normalizeCase,
  resolveAppDataDir,
  SecurityManager,
  uriToLocalPath,
} from '../sidecars/view/lib/security.mjs';
import { listDirectory, searchWorkspace } from '../sidecars/view/lib/workspace.mjs';
import { createStudioServer } from '../sidecars/view/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '..');
const STUDIO_DIR = join(PLUGIN_ROOT, 'sidecars', 'view');

export const APP_RESOURCE_URI = 'ui://sidecar-view/file-refs.html';
export const FILE_RESOURCE_PREFIX = 'sidecar-file:///';
const MAX_RESOURCE_READ_BYTES = 512 * 1024; // 512 KiB 安全文本读取上限
const SERVER_INFO = { name: 'sidecar-view-files', version: '1.5.2' };

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip', '.tar', '.gz',
  '.7z', '.rar', '.mp4', '.mov', '.avi', '.mkv', '.mp3', '.wav', '.woff', '.woff2', '.ttf',
  '.otf', '.wasm', '.exe', '.dll', '.so', '.dylib', '.node', '.docx', '.xlsx', '.xls', '.pptx',
]);

const TEXT_MIME_MAP = {
  '.md': 'text/markdown',
  '.mdx': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.html': 'text/html',
  '.css': 'text/css',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.csv': 'text/csv',
};

function parseCliArgs(argv) {
  let dataDir = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--data-dir=')) {
      dataDir = a.slice('--data-dir='.length);
    } else if (a === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    }
  }
  return { dataDir };
}

function getSharedRootsFile(dataDir = '') {
  if (dataDir) return join(resolve(dataDir), 'workspace-roots.json');
  const appDataDir = resolveAppDataDir();
  return join(appDataDir, 'plugin_data', 'sidecar-view', 'workspace-roots.json');
}

function readSharedWorkspaceUris(dataDir = '') {
  const fp = getSharedRootsFile(dataDir);
  if (!existsSync(fp)) return [];
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf8'));
    const roots = Array.isArray(parsed?.roots) ? parsed.roots : [];
    return roots
      .map((r) => (typeof r === 'string' ? r : r?.uri || r?.path || ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function encodeSidecarFileUri(absPath) {
  const normalized = String(absPath || '').replace(/\\/g, '/');
  const stripped = normalized.startsWith('/') ? normalized.slice(1) : normalized;
  const encoded = stripped
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${FILE_RESOURCE_PREFIX}${encoded}`;
}

export function decodeSidecarFileUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(FILE_RESOURCE_PREFIX)) return '';
  const body = uri.slice(FILE_RESOURCE_PREFIX.length);
  if (!body) return '';
  let decoded;
  try {
    decoded = body
      .split('/')
      .map((seg) => decodeURIComponent(seg))
      .join('/');
  } catch {
    return '';
  }
  if (/^[A-Za-z]:\//.test(decoded)) {
    return resolve(decoded);
  }
  return resolve(`/${decoded}`);
}

function enrichTreeItem(item) {
  const ext = String(item.ext || '').toLowerCase();
  return {
    ...item,
    resourceUri: encodeSidecarFileUri(item.path),
    mimeType: item.isDir ? 'text/plain' : TEXT_MIME_MAP[ext] || 'text/plain',
  };
}

/**
 * 组装自包含 MCP App HTML 文档：内联官方 @modelcontextprotocol/ext-apps 浏览器单文件与运行时引导配置。
 */
export function buildSelfContainedAppHtml({
  appHtmlPath = join(__dirname, 'file-refs-app.html'),
  sdkBundlePath = join(
    STUDIO_DIR,
    'node_modules',
    '@modelcontextprotocol',
    'ext-apps',
    'dist',
    'src',
    'app-with-deps.js'
  ),
  bootstrap = null,
} = {}) {
  const template = readFileSync(appHtmlPath, 'utf8');
  if (!existsSync(sdkBundlePath)) {
    throw new Error(
      `Missing @modelcontextprotocol/ext-apps bundle (${sdkBundlePath}). Run "npm --prefix sidecars/view ci".`
    );
  }
  let sdkCode = readFileSync(sdkBundlePath, 'utf8');
  const exportMatch = sdkCode.match(/export\s*\{([\s\S]*?)\}\s*;?\s*$/);
  if (!exportMatch) {
    throw new Error('Unexpected @modelcontextprotocol/ext-apps bundle format: missing export block');
  }

  // 将 ESM export{foo as bar, ...} 转为同模块内 const __MCP_EXT_APPS__ = { bar: foo, ... }
  const mappings = exportMatch[1]
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)$/);
      return m ? `${m[2]}:${m[1]}` : `${part}:${part}`;
    });

  sdkCode =
    sdkCode.slice(0, exportMatch.index) +
    `\nconst __MCP_EXT_APPS__ = {${mappings.join(',')}};\n`;
  sdkCode = sdkCode.replace(/<\/script/gi, '<\\/script');

  const sdkMarker = '/*__INLINE_MCP_EXT_APPS_SDK__*/';
  if (!template.includes(sdkMarker)) {
    throw new Error(`Template missing SDK placeholder ${sdkMarker}`);
  }

  let html = template.replace(sdkMarker, () => sdkCode);
  const bootstrapMarker = '/*__SIDECAR_BOOTSTRAP__*/';
  if (html.includes(bootstrapMarker)) {
    const safeBootstrapJson = JSON.stringify(bootstrap || {}).replace(/</g, '\\u003c');
    html = html.replace(bootstrapMarker, () => safeBootstrapJson);
  }
  return html;
}

export function createFileRefMcpServer({
  appDataDir: customAppDataDir = '',
  dataDir = '',
  hostWorkspaceUris = null,
  requestClientRoots = null,
  enableEmbeddedStudio = false,
  devReload = false,
  allowConversationDiscovery = true,
  allowTempTranscriptPaths = false,
} = {}) {
  const security = new SecurityManager(
    Array.isArray(hostWorkspaceUris) ? { hostWorkspaceUris } : {}
  );
  const resolvedAppDataDir = customAppDataDir ? resolve(customAppDataDir) : resolveAppDataDir();
  let clientSupportsRoots = false;
  let lastRootsSyncAt = 0;
  let lastRootSource = 'none';
  let lastActiveConvId = '';

  let embeddedStudio = null;
  let studioOrigin = '';
  let studioToken = '';
  let iframeUrl = '';
  let studioStartPromise = null;

  async function ensureEmbeddedStudio() {
    if (!enableEmbeddedStudio) return null;
    if (embeddedStudio) return embeddedStudio;
    if (studioStartPromise) return studioStartPromise;

    studioStartPromise = (async () => {
      const resolvedDataDir = dataDir
        ? resolve(dataDir)
        : join(resolvedAppDataDir, 'plugin_data', 'sidecar-view');
      const cacheDir = join(resolvedDataDir, 'cache', 'office-pdf');
      try {
        mkdirSync(cacheDir, { recursive: true });
      } catch {}

      const LocalSidecarApp = createLocalSidecarAppClass();
      const studio = createStudioServer({
        SidecarApp: LocalSidecarApp,
        Response: LocalResponse,
        appDataDir: resolvedAppDataDir,
        cacheDir,
        studioDir: STUDIO_DIR,
        pluginRoot: PLUGIN_ROOT,
        dataDir: resolvedDataDir,
        devReload: Boolean(devReload),
        security,
        activeWorkspaceResolver: async () => {
          // 纯只读探测当前活跃项目，不在此处篡改 security.#roots 或递增 generation；
          // 统一由前端检测到变化后经 POST /api/workspace/register 原子切换树与白名单，避免 403/409 竞态。
          let mcpRoots = null;
          if (clientSupportsRoots && typeof requestClientRoots === 'function') {
            try {
              const res = await requestClientRoots();
              if (Array.isArray(res?.roots) && res.roots.length > 0) {
                mcpRoots = res.roots;
              }
            } catch {}
          }
          const resolved = resolveActiveWorkspace({
            appDataDir: resolvedAppDataDir,
            dataDir,
            mcpRoots,
            allowConversationDiscovery,
            allowTempTranscriptPaths,
          });
          return {
            roots: resolved.roots.length > 0 ? resolved.roots : security.getRoots(),
            conversationId: resolved.conversationId || lastActiveConvId,
            source: resolved.roots.length > 0 ? resolved.source : lastRootSource,
          };
        },
      });
      await studio.app.run();
      embeddedStudio = studio;
      studioOrigin = studio.app.getOrigin();
      studioToken = studio.app.getToken();
      iframeUrl = `${studioOrigin}/?token=${encodeURIComponent(studioToken)}&mcpBridge=1`;
      return studio;
    })().catch((err) => {
      studioStartPromise = null;
      throw err;
    });

    return studioStartPromise;
  }

  function getAppResourceMeta() {
    const ui = { prefersBorder: false };
    if (studioOrigin) {
      ui.csp = {
        frameDomains: [studioOrigin],
      };
    }
    return { ui };
  }

  function applyWorkspaceUris(uris) {
    const clean = (Array.isArray(uris) ? uris : [])
      .map((u) => {
        if (!u) return '';
        if (typeof u === 'string') return u;
        return u.uri || u.path || '';
      })
      .filter(Boolean);
    if (clean.length === 0) return false;

    const currentKeys = security
      .getRootPaths()
      .map((p) => normalizeCase(p))
      .sort();
    const nextKeys = Array.from(
      new Set(
        clean
          .map((u) => {
            const local = uriToLocalPath(u);
            if (!local) return '';
            try {
              return normalizeCase(realpathSync(resolve(local)));
            } catch {
              return normalizeCase(resolve(local));
            }
          })
          .filter(Boolean)
      )
    ).sort();

    if (
      currentKeys.length > 0 &&
      currentKeys.length === nextKeys.length &&
      currentKeys.every((k, idx) => k === nextKeys[idx])
    ) {
      return true;
    }

    const reg = security.registerWorkspaceUris(clean);
    if (reg.applied && embeddedStudio?.watcher) {
      embeddedStudio.watcher.syncRoots(reg.roots.map((r) => r.path));
    }
    return reg.applied && reg.roots.length > 0;
  }

  async function refreshRoots({ force = false, preferredRoot = '' } = {}) {
    if (!force && !preferredRoot && security.getRoots().length > 0 && Date.now() - lastRootsSyncAt < 1200) {
      return security.getRoots();
    }
    lastRootsSyncAt = Date.now();

    let mcpRoots = null;
    if (!preferredRoot && clientSupportsRoots && typeof requestClientRoots === 'function') {
      try {
        const res = await requestClientRoots();
        if (Array.isArray(res?.roots) && res.roots.length > 0) {
          mcpRoots = res.roots;
        }
      } catch {}
    }

    const resolved = resolveActiveWorkspace({
      appDataDir: resolvedAppDataDir,
      dataDir,
      preferredRoot,
      mcpRoots,
      allowConversationDiscovery,
      allowTempTranscriptPaths,
    });

    if (resolved.roots.length > 0) {
      applyWorkspaceUris(resolved.roots);
      lastRootSource = resolved.source;
      lastActiveConvId = resolved.conversationId || '';
      return security.getRoots();
    }

    return security.getRoots();
  }

  function findOwningRoot(absPath) {
    const roots = security.getRootPaths().sort((a, b) => b.length - a.length);
    return roots.find((r) => isUnderRoot(absPath, r)) || '';
  }

  function readFileResource(uri) {
    const localPath = decodeSidecarFileUri(uri);
    if (!localPath) {
      throw Object.assign(new Error('Invalid sidecar-file URI'), { code: -32602 });
    }
    const target = security.assertAllowedPath(localPath, {
      mustExist: true,
      allowBrain: false,
    });
    const rootPath = findOwningRoot(target);
    const relPath = rootPath ? relative(rootPath, target).replace(/\\/g, '/') : basename(target);
    const st = statSync(target);

    if (st.isDirectory()) {
      const entries = listDirectory(rootPath || target, target, { showIgnored: false });
      const lines = [
        `# Directory: ${relPath || basename(target)}`,
        `Path: ${target}`,
        `Entries (${entries.length}):`,
        ...entries.map((e) => `- ${e.isDir ? '[dir] ' : ''}${e.name}${e.gitIgnored ? ' (gitignored)' : ''}`),
      ];
      return {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: lines.join('\n'),
          },
        ],
      };
    }

    const ext = extname(target).toLowerCase();
    const mimeType = TEXT_MIME_MAP[ext] || 'text/plain';
    if (BINARY_EXTS.has(ext)) {
      return {
        contents: [
          {
            uri,
            mimeType: 'text/plain',
            text: `[Binary file] ${relPath}\nPath: ${target}\nSize: ${st.size} bytes\nExtension: ${ext}`,
          },
        ],
      };
    }

    const raw = readFileSync(target);
    const truncated = raw.length > MAX_RESOURCE_READ_BYTES;
    const text = (truncated ? raw.subarray(0, MAX_RESOURCE_READ_BYTES) : raw).toString('utf8');
    const finalText = truncated
      ? `${text}\n\n... [truncated at ${MAX_RESOURCE_READ_BYTES} bytes, total ${raw.length} bytes]`
      : text;

    return {
      contents: [
        {
          uri,
          mimeType,
          text: finalText,
        },
      ],
    };
  }

  const toolsDefinition = [
    {
      name: 'open_file_refs',
      title: 'Sidecar View',
      description:
        '打开 Sidecar View 统一侧边工作台（文件树、Office/PDF/Markdown/图片/视频/代码实时预览、对话轨迹），并支持一键把工作区文件或划词片段挂载为 Antigravity 输入框原生引用胶囊。',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '可选：指定工作区根目录路径' },
          file: { type: 'string', description: '可选：直接打开并预览的绝对文件路径' },
          query: { type: 'string', description: '可选：初始文件树搜索关键词' },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: APP_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Sidecar View' }],
        },
      },
    },
    {
      name: 'list_workspace_dir',
      title: 'List Workspace Directory',
      description: 'App-only: list files and folders in a workspace directory.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string' },
          dir: { type: 'string' },
          showIgnored: { type: 'boolean' },
        },
        required: ['root'],
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    {
      name: 'search_workspace_files',
      title: 'Search Workspace Files',
      description: 'App-only: fuzzy search files and folders in a workspace root.',
      inputSchema: {
        type: 'object',
        properties: {
          root: { type: 'string' },
          query: { type: 'string' },
          showIgnored: { type: 'boolean' },
          limit: { type: 'number' },
        },
        required: ['root', 'query'],
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    {
      name: 'sync_workspace_roots',
      title: 'Sync Workspace Roots',
      description: 'App-only: refresh available workspace roots.',
      inputSchema: {
        type: 'object',
        properties: {
          customRoot: { type: 'string' },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
  ];

  async function handleToolCall(name, args = {}) {
    if (name === 'open_file_refs') {
      await ensureEmbeddedStudio();
      const preferredRoot = typeof args?.root === 'string' ? args.root.trim() : '';
      const roots = await refreshRoots({ force: true, preferredRoot });
      let activeRoot = '';
      if (preferredRoot) {
        try {
          activeRoot = security.assertAllowedRoot(preferredRoot);
        } catch {}
      }
      if (!activeRoot && roots.length > 0) {
        activeRoot = roots[0].path;
      }

      let items = [];
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      const file = typeof args?.file === 'string' ? args.file.trim() : '';
      if (activeRoot) {
        if (query) {
          const searchRes = searchWorkspace(activeRoot, query, { showIgnored: false, limit: 100 });
          items = searchRes.items.map(enrichTreeItem);
        } else {
          items = listDirectory(activeRoot, activeRoot, { showIgnored: false }).map(enrichTreeItem);
        }
      }

      const structuredContent = {
        roots,
        activeRoot,
        file,
        query,
        items,
        iframeUrl,
        studioOrigin,
        rootSource: lastRootSource,
        clientSupportsRoots,
      };
      return {
        content: [
          {
            type: 'text',
            text: activeRoot
              ? `已打开 Sidecar View 统一工作台（工作区：${basename(activeRoot)}，来源：${lastRootSource}，共 ${items.length} 项）。可在文件树或预览栏一键点击「引用」挂载为输入框原生胶囊。`
              : '已打开 Sidecar View 统一工作台（暂未检测到活跃工作区，请确认当前项目根目录）。',
          },
        ],
        structuredContent,
      };
    }

    if (name === 'list_workspace_dir') {
      await refreshRoots();
      const rootPath = security.assertAllowedRoot(args?.root || '');
      const dirInput = typeof args?.dir === 'string' && args.dir.trim() ? args.dir.trim() : rootPath;
      const dirPath = security.assertAllowedPath(dirInput, {
        mustExist: true,
        expectDir: true,
        allowBrain: false,
      });
      if (!isUnderRoot(dirPath, rootPath)) {
        throw new Error('Directory is outside the selected workspace root');
      }
      const items = listDirectory(rootPath, dirPath, { showIgnored: Boolean(args?.showIgnored) }).map(
        enrichTreeItem
      );
      return {
        content: [{ type: 'text', text: `Listed ${items.length} entries` }],
        structuredContent: { root: rootPath, dir: dirPath, items },
      };
    }

    if (name === 'search_workspace_files') {
      await refreshRoots();
      const rootPath = security.assertAllowedRoot(args?.root || '');
      const q = typeof args?.query === 'string' ? args.query : '';
      const limitRaw = Number(args?.limit);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 100;
      const res = searchWorkspace(rootPath, q, {
        showIgnored: Boolean(args?.showIgnored),
        limit,
      });
      const items = res.items.map(enrichTreeItem);
      return {
        content: [{ type: 'text', text: `Found ${items.length} matches` }],
        structuredContent: {
          root: rootPath,
          query: q,
          items,
          totalMatches: res.totalMatches,
          truncated: res.truncated,
          scanned: res.scanned,
        },
      };
    }

    if (name === 'sync_workspace_roots') {
      await ensureEmbeddedStudio();
      if (typeof args?.customRoot === 'string' && args.customRoot.trim()) {
        const local = uriToLocalPath(args.customRoot);
        if (local && existsSync(local) && statSync(local).isDirectory()) {
          const existing = security.getRootPaths();
          applyWorkspaceUris([...existing, localPathToUri(local)]);
        }
      }
      const roots = await refreshRoots({ force: true });
      const activeRoot = roots[0]?.path || '';
      const items = activeRoot
        ? listDirectory(activeRoot, activeRoot, { showIgnored: false }).map(enrichTreeItem)
        : [];
      return {
        content: [{ type: 'text', text: `Synced ${roots.length} workspace root(s)` }],
        structuredContent: { roots, activeRoot, items, iframeUrl, studioOrigin },
      };
    }

    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    // Notification (no id)
    if (id === undefined || id === null) {
      if (method === 'notifications/initialized' || method === 'notifications/roots/list_changed') {
        void refreshRoots({ force: true }).catch(() => {});
      }
      return null;
    }

    try {
      if (method === 'initialize') {
        await ensureEmbeddedStudio();
        clientSupportsRoots = Boolean(params?.capabilities?.roots);
        const protocolVersion =
          typeof params?.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion
            : '2025-03-26';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: toolsDefinition } };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          return { jsonrpc: '2.0', id, result };
        } catch (err) {
          if (err?.code === -32601) throw err;
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err?.message || 'Tool execution failed' }],
            },
          };
        }
      }

      if (method === 'resources/list') {
        await ensureEmbeddedStudio();
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: APP_RESOURCE_URI,
                name: 'Sidecar View 工作台',
                description: 'Sidecar View 统一侧边工作台与输入框原生引用胶囊（MCP App）',
                mimeType: 'text/html;profile=mcp-app',
                _meta: getAppResourceMeta(),
              },
            ],
          },
        };
      }

      if (method === 'resources/templates/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resourceTemplates: [
              {
                uriTemplate: `${FILE_RESOURCE_PREFIX}{path}`,
                name: 'Workspace File Reference',
                description: '安全读取已授权工作区内的文件或目录清单',
                mimeType: 'text/plain',
              },
            ],
          },
        };
      }

      if (method === 'resources/read') {
        const uri = typeof params?.uri === 'string' ? params.uri : '';
        if (uri === APP_RESOURCE_URI) {
          await ensureEmbeddedStudio();
          const html = buildSelfContainedAppHtml({
            bootstrap: {
              iframeUrl,
              studioOrigin,
            },
          });
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: APP_RESOURCE_URI,
                  mimeType: 'text/html;profile=mcp-app',
                  text: html,
                  _meta: getAppResourceMeta(),
                },
              ],
            },
          };
        }
        if (uri.startsWith(FILE_RESOURCE_PREFIX)) {
          await refreshRoots();
          const result = readFileResource(uri);
          return { jsonrpc: '2.0', id, result };
        }
        throw Object.assign(new Error(`Resource not found: ${uri}`), { code: -32002 });
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: Number.isInteger(err?.code) ? err.code : -32603,
          message: err?.message || 'Internal error',
        },
      };
    }
  }

  return {
    security,
    refreshRoots,
    handleMessage,
    start: ensureEmbeddedStudio,
    getStudioInfo: () => ({ studioOrigin, iframeUrl }),
    close: async () => {
      if (embeddedStudio) {
        const s = embeddedStudio;
        embeddedStudio = null;
        studioOrigin = '';
        studioToken = '';
        iframeUrl = '';
        studioStartPromise = null;
        await s.close().catch(() => {});
      }
    },
  };
}

function startStdioServer() {
  const { dataDir } = parseCliArgs(process.argv.slice(2));
  let nextOutboundId = 1;
  const pendingOutbound = new Map();

  const writeJsonLine = (obj) => {
    try {
      process.stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {}
  };

  const requestClientRoots = () =>
    new Promise((resolveReq, rejectReq) => {
      const reqId = `srv-roots-${nextOutboundId++}`;
      const timer = setTimeout(() => {
        pendingOutbound.delete(reqId);
        rejectReq(new Error('roots/list timeout'));
      }, 2500);
      timer.unref?.();
      pendingOutbound.set(reqId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolveReq(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      writeJsonLine({ jsonrpc: '2.0', id: reqId, method: 'roots/list', params: {} });
    });

  const devReload = shouldEnableDevReload({ pluginRoot: PLUGIN_ROOT });
  const server = createFileRefMcpServer({
    dataDir,
    requestClientRoots,
    enableEmbeddedStudio: true,
    devReload,
  });

  // 立即启动内嵌 Studio HTTP 服务，不阻塞 stdin 注册，所有消息均会 await ensureEmbeddedStudio()
  void server.start().catch((err) => {
    process.stderr.write(`[sidecar-view-mcp] embedded studio start failed: ${err?.message || err}\n`);
  });

  const shutdown = async () => {
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      if (msg.id !== undefined && msg.method === undefined && pendingOutbound.has(msg.id)) {
        const waiter = pendingOutbound.get(msg.id);
        pendingOutbound.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message || 'Client RPC error'));
        else waiter.resolve(msg.result);
        continue;
      }

      void server
        .handleMessage(msg)
        .then((resp) => {
          if (resp) writeJsonLine(resp);
        })
        .catch((err) => {
          if (msg.id !== undefined && msg.id !== null) {
            writeJsonLine({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: err?.message || 'Internal error' },
            });
          }
        });
    }
  });
  process.stdin.on('end', () => {
    void shutdown();
  });
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])).toLowerCase() === realpathSync(__filename).toLowerCase();
  } catch {
    return resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase();
  }
})();

if (isMain) {
  startStdioServer();
}
