import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export class LocalResponse {
  constructor(body, { contentType = 'text/plain', status = 200, headers } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers;
  }
}

export function buildMcpBridgePreloadJs() {
  return `(function () {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';
  const conversationId = params.get('conversationId') || '';

  let currentWorkspaceUris = [];
  let hasInitialWorkspace = false;
  const workspaceListeners = new Set();
  let resolveInitialWorkspace;
  const initialWorkspacePromise = new Promise((resolve) => {
    resolveInitialWorkspace = resolve;
  });

  const mcpState = {
    connected: false,
    canUpdateModelContext: false,
    canSendMessage: false,
  };
  const mcpStateListeners = new Set();
  const openFileListeners = new Set();
  let pendingOpenFile = null;

  let nextReqId = 1;
  const pendingAcks = new Map();

  function areUriArraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function notifyWorkspaceListener(listener) {
    try {
      listener([...currentWorkspaceUris]);
    } catch (err) {
      console.error('workspace-change listener failed:', err);
    }
  }

  function notifyMcpStateListeners() {
    const snap = { ...mcpState };
    for (const listener of mcpStateListeners) {
      try {
        listener(snap);
      } catch (err) {
        console.error('mcp state listener failed:', err);
      }
    }
  }

  function sendBridgeRequest(type, payload, timeoutMs = 8000) {
    if (!window.parent || window.parent === window) {
      return Promise.reject(new Error('MCP bridge parent frame is unavailable'));
    }
    const requestId = 'sb-' + Date.now() + '-' + nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAcks.delete(requestId);
        reject(new Error('MCP bridge request timeout'));
      }, timeoutMs);
      pendingAcks.set(requestId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      window.parent.postMessage({ type, requestId, payload }, '*');
    });
  }

  window.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'theme-change') {
      const vars = data.payload?.cssVariables;
      if (vars && typeof vars === 'object') {
        for (const [key, value] of Object.entries(vars)) {
          if (typeof value === 'string') {
            document.documentElement.style.setProperty(key, value);
          }
        }
      }
    } else if (data.type === 'workspace-change') {
      const payload = data.payload || {};
      const nextUris = Array.isArray(payload.workspaceUris) ? [...payload.workspaceUris] : [];
      const isFirst = !hasInitialWorkspace;
      const changed = isFirst || !areUriArraysEqual(currentWorkspaceUris, nextUris);
      currentWorkspaceUris = nextUris;
      hasInitialWorkspace = true;
      resolveInitialWorkspace();
      if (changed) {
        for (const listener of workspaceListeners) {
          notifyWorkspaceListener(listener);
        }
      }
    } else if (data.type === 'sidecar-mcp-bridge-state') {
      const payload = data.payload || {};
      mcpState.connected = Boolean(payload.connected);
      mcpState.canUpdateModelContext = Boolean(payload.canUpdateModelContext);
      mcpState.canSendMessage = Boolean(payload.canSendMessage);
      notifyMcpStateListeners();
    } else if (data.type === 'sidecar-mcp-open-file') {
      const payload = data.payload || {};
      if (openFileListeners.size === 0) {
        pendingOpenFile = payload;
      } else {
        for (const listener of openFileListeners) {
          try {
            listener(payload);
          } catch {}
        }
      }
    } else if (data.type === 'sidecar-mcp-ack') {
      const reqId = data.requestId;
      if (!reqId || !pendingAcks.has(reqId)) return;
      const waiter = pendingAcks.get(reqId);
      pendingAcks.delete(reqId);
      if (data.ok) {
        waiter.resolve(data.result || { ok: true });
      } else {
        waiter.reject(new Error(data.error || 'MCP bridge error'));
      }
    }
  });

  function applyBodyStyles() {
    if (!document.body) return;
    document.body.style.margin = '0';
    document.body.style.padding = '0';
    document.body.style.background = 'var(--background, #0f1117)';
    document.body.style.color = 'var(--foreground, #e6edf3)';
    document.body.style.fontFamily =
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  }

  function postBridgeHello() {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'sidecar-bridge-hello' }, '*');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      applyBodyStyles();
      if (!mcpState.connected) postBridgeHello();
    });
  } else {
    applyBodyStyles();
  }
  postBridgeHello();

  function secureFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (!headers.has('Content-Type') && typeof options.body === 'string') {
      headers.set('Content-Type', 'application/json');
    }
    if (token) {
      headers.set('X-Sidecar-Token', token);
    }
    return fetch(url, { ...options, headers });
  }

  async function getWorkspaceUris() {
    if (window.parent === window) return [];
    await Promise.race([
      initialWorkspacePromise,
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
    return [...currentWorkspaceUris];
  }

  window.sidecar = {
    conversationId,
    fetch: secureFetch,
    getWorkspaceUris,
    onWorkspaceChange(listener) {
      if (typeof listener !== 'function') return () => {};
      workspaceListeners.add(listener);
      if (hasInitialWorkspace) {
        queueMicrotask(() => {
          if (workspaceListeners.has(listener)) notifyWorkspaceListener(listener);
        });
      }
      return () => {
        workspaceListeners.delete(listener);
      };
    },
    agent: {
      async sendMessage(message, convId) {
        if (mcpState.canSendMessage) {
          return sendBridgeRequest('sidecar-mcp-send-message', {
            message,
            conversationId: convId || conversationId,
          });
        }
        throw new Error('MCP message capability unavailable');
      },
      async startConversation() {
        throw new Error('startConversation is not available in MCP bridge mode');
      },
      async getConversationMetadata() {
        return {};
      },
    },
    ui: {
      toggleAuxPane(request) {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'toggle-aux-pane', payload: request }, '*');
        }
      },
      toggleConversation(convId, options) {
        if (window.parent && window.parent !== window) {
          const payload =
            options && typeof options === 'object'
              ? { conversationId: convId, ...options }
              : { conversationId: convId };
          window.parent.postMessage({ type: 'toggle-conversation', payload }, '*');
        }
      },
    },
    mcp: {
      isBridge: true,
      getState() {
        return { ...mcpState };
      },
      canUpdateModelContext() {
        return Boolean(mcpState.canUpdateModelContext);
      },
      canSendMessage() {
        return Boolean(mcpState.canSendMessage);
      },
      onStateChange(listener) {
        if (typeof listener !== 'function') return () => {};
        mcpStateListeners.add(listener);
        queueMicrotask(() => {
          if (mcpStateListeners.has(listener)) listener({ ...mcpState });
        });
        return () => {
          mcpStateListeners.delete(listener);
        };
      },
      onOpenFile(listener) {
        if (typeof listener !== 'function') return () => {};
        openFileListeners.add(listener);
        if (pendingOpenFile) {
          const payload = pendingOpenFile;
          pendingOpenFile = null;
          queueMicrotask(() => {
            if (openFileListeners.has(listener)) listener(payload);
          });
        }
        return () => {
          openFileListeners.delete(listener);
        };
      },
      updateModelContext(payload) {
        return sendBridgeRequest('sidecar-mcp-update-context', payload);
      },
    },
  };
})();
`;
}

export function createLocalSidecarAppClass({
  token = randomBytes(24).toString('hex'),
  preloadJs = buildMcpBridgePreloadJs(),
  port = 0,
  conversationId = '',
  projectId = '',
} = {}) {
  return class LocalSidecarApp {
    #token = token;
    #port = port;
    #boundPort = 0;
    #server = null;
    #pages = new Map();
    #apis = new Map();

    get config() {
      return {
        projectId,
        conversationId,
      };
    }

    getToken() {
      return this.#token;
    }

    getPort() {
      return this.#boundPort;
    }

    getOrigin() {
      return this.#boundPort ? `http://127.0.0.1:${this.#boundPort}` : '';
    }

    sendMessage() {
      throw new Error('LocalSidecarApp delegates sendMessage to MCP bridge');
    }

    startConversation() {
      throw new Error('LocalSidecarApp does not support startConversation');
    }

    getConversationMetadata() {
      return {};
    }

    page(path, handler) {
      this.#pages.set(path, handler);
    }

    api(path, handler, method = 'POST') {
      if (!this.#apis.has(path)) {
        this.#apis.set(path, new Map());
      }
      this.#apis.get(path).set(method.toUpperCase(), handler);
    }

    run() {
      this.#pages.set(
        '/preload.js',
        () =>
          new LocalResponse(preloadJs, {
            contentType: 'application/javascript; charset=utf-8',
            headers: { 'Cache-Control': 'no-store' },
          })
      );

      const server = createServer(async (req, res) => {
        const url = new URL(req.url || '/', `http://127.0.0.1:${this.#boundPort || 80}`);

        if (req.method !== 'GET' && req.method !== 'HEAD' && !this.#validateToken(req, url)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        if (req.method === 'GET' && this.#pages.has(url.pathname)) {
          try {
            const content = await this.#pages.get(url.pathname)();
            if (content instanceof LocalResponse || (content && typeof content === 'object' && content.contentType && content.body !== undefined)) {
              const respBody = typeof content.body === 'string' ? content.body : Buffer.from(content.body);
              res.writeHead(content.status || 200, {
                'Content-Type': content.contentType,
                ...(content.headers || {}),
              });
              res.end(respBody);
              return;
            }
            const isJS = url.pathname.endsWith('.js');
            res.writeHead(200, {
              'Content-Type': isJS ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8',
            });
            res.end(content);
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
          }
          return;
        }

        if (this.#apis.has(url.pathname)) {
          const methodMap = this.#apis.get(url.pathname);
          if (methodMap.has(req.method)) {
            const handler = methodMap.get(req.method);
            let body = '';
            req.on('data', (chunk) => {
              body += chunk;
            });
            req.on('end', async () => {
              try {
                const data = {};
                if (req.method === 'GET' || url.searchParams.size > 0) {
                  for (const [key, value] of url.searchParams.entries()) {
                    if (key.toLowerCase() !== 'token') {
                      data[key] = value;
                    }
                  }
                }
                if (body) {
                  Object.assign(data, JSON.parse(body));
                }
                const result = await handler(data);
                if (
                  result instanceof LocalResponse ||
                  (result && typeof result === 'object' && result.contentType && result.body !== undefined)
                ) {
                  const status = result.status || 200;
                  const respBody = typeof result.body === 'string' ? result.body : Buffer.from(result.body);
                  res.writeHead(status, {
                    'Content-Type': result.contentType,
                    ...(result.headers || {}),
                  });
                  res.end(respBody);
                  return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
              } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
              }
            });
            return;
          }
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method Not Allowed' }));
          return;
        }

        res.writeHead(404);
        res.end('Not found');
      });

      return new Promise((resolveRun, rejectRun) => {
        server.once('error', rejectRun);
        this.#server = server.listen(this.#port, '127.0.0.1', () => {
          server.removeListener('error', rejectRun);
          this.#boundPort = server.address().port;
          resolveRun(server);
        });
      });
    }

    close() {
      return new Promise((resolveClose) => {
        if (!this.#server) {
          resolveClose();
          return;
        }
        try {
          this.#server.closeIdleConnections?.();
          this.#server.closeAllConnections?.();
        } catch {}
        this.#server.close(() => resolveClose());
      });
    }

    #validateToken(req, url) {
      if (url.pathname === '/preload.js') return true;
      if (!this.#token) return true;
      const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token');
      return provided === this.#token;
    }
  };
}
