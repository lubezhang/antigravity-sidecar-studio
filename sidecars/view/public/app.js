(function (global) {
  'use strict';

  const {
    renderDocxPreview,
    renderImagePreview,
    renderVideoPreview,
    renderPdfPreview,
    renderPptxPreview,
    renderTextOrImagePreview,
    renderXlsxPreview,
    createTrajectoryController,
  } = global.WSModules || {};

  const $ = (id) => document.getElementById(id);
  const WSIcons = global.WSIcons;
  if (WSIcons?.hydrate) WSIcons.hydrate(document);

  function motionOpen(el) {
    if (global.WSPrismMotion?.openOverlay) global.WSPrismMotion.openOverlay(el);
    else el?.classList.remove('is-hidden');
  }

  function motionClose(el, opts) {
    if (global.WSPrismMotion?.closeOverlay) {
      global.WSPrismMotion.closeOverlay(el, opts);
    } else {
      el?.classList.add('is-hidden');
      opts?.onDone?.();
    }
  }

  function isMotionOverlayOpen(el) {
    return global.WSPrismMotion?.isOverlayOpen
      ? global.WSPrismMotion.isOverlayOpen(el)
      : Boolean(el && !el.classList.contains('is-hidden'));
  }

  function renderFileSvg(item, opts = {}) {
    if (WSIcons?.renderFile) return WSIcons.renderFile(item, opts);
    return '';
  }

  const MAX_STAGED_COMMENTS = 50;
  const STAGED_STORAGE_PREFIX = 'ws-studio-staged-comments:';
  const APPEARANCE_STORAGE_KEY = 'ws-studio-appearance';
  const VALID_SKINS = new Set(['default', 'prism']);
  const VALID_PRISM_VARIANTS = new Set(['auto', 'obsidian-dark', 'warm-charcoal', 'daylight-crystal', 'warm-alabaster']);
  const VALID_MOTIONS = new Set(['full', 'reduced']);
  const DEFAULT_APPEARANCE = { skin: 'default', prismVariant: 'auto', motion: 'full' };

  function normalizeAppearance(raw) {
    return {
      skin: VALID_SKINS.has(raw?.skin) ? raw.skin : DEFAULT_APPEARANCE.skin,
      prismVariant: VALID_PRISM_VARIANTS.has(raw?.prismVariant) ? raw.prismVariant : DEFAULT_APPEARANCE.prismVariant,
      motion: VALID_MOTIONS.has(raw?.motion) ? raw.motion : DEFAULT_APPEARANCE.motion,
    };
  }

  function loadStoredAppearance() {
    try {
      return normalizeAppearance(JSON.parse(global.localStorage.getItem(APPEARANCE_STORAGE_KEY)));
    } catch {
      return { ...DEFAULT_APPEARANCE };
    }
  }

  const state = {
    mode: 'workbench',
    roots: [],
    activeRoot: '',
    workspaceGen: 0,
    workspaceRegSeq: 0,
    lastRegisteredUrisKey: null,
    showIgnored: false,
    searchQuery: '',
    expandedDirs: new Set(),
    dirCache: new Map(),
    treeRenderSeq: 0,
    treeReloadSeq: 0,
    watchRev: 0,
    activeFile: null,
    activeFileSig: '',
    activeController: null,
    activeCleanup: null,
    previewOpenSeq: 0,
    statPollInFlight: false,
    pollTimers: [],
    producedDocs: [],
    producedOnlyDocs: true,
    seenProducedPaths: new Set(),
    openTabs: [],
    previewTabPath: '',
    dismissedPaths: new Map(),
    hasUserClosedAll: false,
    hasInitialFileParam: false,
    capabilities: {},
    conversationId:
      global.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '',
    pendingQuote: null,
    stagedComments: [],
    stagedPopoverOpen: false,
    hostTheme: 'dark',
    appearance: loadStoredAppearance(),
    appearancePopoverOpen: false,
    appearanceDirtyLocal: false,
    stagedStorageKeyLoaded: '',
    stagedSending: false,
    contextTarget: null,
    contextScope: 'file',
    selectedTreeDir: '',
    selectedTreeItem: null,
    inlineRename: null,
    fileOpModalState: null,
    confirmModalResolver: null,
    confirmModalPrevFocus: null,
    confirmModalFocusTimer: null,
    draggedItem: null,
    tabContextTarget: null,
    openTabsFilterQuery: '',
    bootId: '',
    devReload: false,
    devEventSource: null,
    devReconnectTimer: null,
    backendVendorReady: true,
    missingVendorAssets: [],
    vendorBannerDismissed: false,
    vendorRecoveryTimer: null,
    refreshDirtyConfirmUntil: 0,
    vendorForceReloadUntil: 0,
    updateStatus: null,
    updateModalOpen: false,
    updatePollTimer: null,
    updateReconnectTimer: null,
    updateDirtyConfirmUntil: 0,
    updateDirtyConfirmTimer: null,
    updateCheckingNow: false,
  };

  const VENDOR_AUTO_RELOAD_KEY = 'ws-studio-vendor-auto-reload-ts';
  const REQUIRED_VENDOR_GLOBALS = [
    { key: 'JSZip', label: 'JSZip', route: '/vendor/jszip.min.js', ready: () => typeof global.JSZip?.loadAsync === 'function' },
    { key: 'docx', label: 'docx-preview', route: '/vendor/docx-preview.min.js', ready: () => typeof global.docx?.renderAsync === 'function' },
    { key: 'mammoth', label: 'mammoth', route: '/vendor/mammoth.browser.min.js', ready: () => typeof global.mammoth?.convertToHtml === 'function' },
    { key: 'XLSX', label: 'SheetJS (xlsx)', route: '/vendor/xlsx.full.min.js', ready: () => typeof global.XLSX?.read === 'function' && Boolean(global.XLSX?.utils) },
    { key: 'marked', label: 'marked', route: '/vendor/marked.umd.js', ready: () => typeof global.marked?.parse === 'function' },
    { key: 'DOMPurify', label: 'DOMPurify', route: '/vendor/purify.min.js', ready: () => typeof global.DOMPurify?.sanitize === 'function' },
    { key: 'hljs', label: 'highlight.js', route: '/vendor/highlight.min.js', ready: () => Boolean(global.hljs) },
    { key: 'pdfjsLib', label: 'pdf.js', route: '/vendor/pdfjs/pdf.min.js', ready: () => typeof global.pdfjsLib?.getDocument === 'function' },
  ];
  const CATEGORY_VENDOR_KEYS = {
    docx: ['docx', 'JSZip', 'mammoth', 'DOMPurify'],
    xlsx: ['XLSX'],
    pptx: ['JSZip'],
    pdf: ['pdfjsLib'],
    markdown: ['marked', 'DOMPurify'],
  };

  function getMissingFrontendVendors() {
    return REQUIRED_VENDOR_GLOBALS.filter((v) => !v.ready());
  }

  function getMissingVendorsForCategory(category) {
    const keys = CATEGORY_VENDOR_KEYS[category];
    if (!keys?.length) return [];
    const keySet = new Set(keys);
    return REQUIRED_VENDOR_GLOBALS.filter((v) => keySet.has(v.key) && !v.ready());
  }

  function buildVendorRepairCommand() {
    const isWin = /win/i.test(navigator.platform || navigator.userAgent || '');
    if (isWin) {
      return 'cd "$env:USERPROFILE\\.gemini\\config\\plugins\\sidecar-view\\sidecars\\view"; npm ci';
    }
    return 'cd ~/.gemini/config/plugins/sidecar-view/sidecars/view && npm ci';
  }

  function stopVendorRecoveryWatcher() {
    if (state.vendorRecoveryTimer) {
      clearInterval(state.vendorRecoveryTimer);
      state.vendorRecoveryTimer = null;
    }
  }

  function syncVendorHealthUi(health) {
    if (health && typeof health.vendorReady === 'boolean') {
      state.backendVendorReady = health.vendorReady;
      state.missingVendorAssets = Array.isArray(health.missingVendorAssets)
        ? health.missingVendorAssets
        : [];
    }
    const banner = $('wsVendorBanner');
    const bannerText = $('wsVendorBannerText');
    const copyBtn = $('wsVendorCopyCmdBtn');
    const dismissBtn = $('wsVendorDismissBtn');
    if (!banner || !bannerText) return;

    const missingFrontend = getMissingFrontendVendors();
    if (!state.backendVendorReady) {
      banner.classList.remove('is-ready');
      copyBtn?.classList.remove('is-hidden');
      dismissBtn?.classList.remove('is-hidden');
      const missingCount = state.missingVendorAssets.length || missingFrontend.length;
      bannerText.textContent = `检测到缺少 ${missingCount} 项离线预览依赖（sidecars/view/node_modules），请使用官方 Release 离线包覆盖安装或运行 npm ci 修复后再点击「重载面板」。`;
      banner.classList.toggle('is-hidden', state.vendorBannerDismissed);
      return;
    }

    if (missingFrontend.length > 0) {
      state.vendorBannerDismissed = false;
      banner.classList.add('is-ready');
      copyBtn?.classList.add('is-hidden');
      dismissBtn?.classList.add('is-hidden');
      bannerText.textContent = '离线前端依赖已就绪，点击「重载面板」即可恢复文档预览（无需重启 Antigravity）。';
      banner.classList.remove('is-hidden');
      return;
    }

    banner.classList.add('is-hidden');
    banner.classList.remove('is-ready');
    stopVendorRecoveryWatcher();
  }

  function tryAutoReloadForVendorRecovery() {
    if (!state.backendVendorReady || getMissingFrontendVendors().length === 0) return false;
    if (state.activeController?.isDirty?.()) return false;
    try {
      const lastTs = Number(global.sessionStorage?.getItem(VENDOR_AUTO_RELOAD_KEY) || 0);
      if (Number.isFinite(lastTs) && lastTs > 0 && Date.now() - lastTs < 15000) {
        return false;
      }
      global.sessionStorage?.setItem(VENDOR_AUTO_RELOAD_KEY, String(Date.now()));
    } catch {}
    showToast('检测到离线依赖已就绪，正在自动重载工作台...', 1800);
    global.location.reload();
    return true;
  }

  function startVendorRecoveryWatcher() {
    if (getMissingFrontendVendors().length === 0 && state.backendVendorReady) return;
    if (state.vendorRecoveryTimer) return;
    state.vendorRecoveryTimer = setInterval(async () => {
      try {
        const health = await getJson('/api/health');
        if (!health?.success) return;
        syncVendorHealthUi(health);
        if (health.vendorReady === true) {
          stopVendorRecoveryWatcher();
          tryAutoReloadForVendorRecovery();
        }
      } catch {}
    }, 3000);
  }

  async function requestPanelReload({ reason = 'manual', allowWhenMissing = false } = {}) {
    if (state.activeController?.isDirty?.() && Date.now() >= state.refreshDirtyConfirmUntil) {
      state.refreshDirtyConfirmUntil = Date.now() + 4000;
      showToast('当前文档有未保存修改，请在 4 秒内再次点击以重载工作台', 3200);
      return false;
    }
    state.refreshDirtyConfirmUntil = 0;

    if (!allowWhenMissing) {
      try {
        const health = await getJson('/api/health');
        if (health?.success) {
          syncVendorHealthUi(health);
          if (health.vendorReady === false) {
            if (Date.now() >= state.vendorForceReloadUntil) {
              state.vendorForceReloadUntil = Date.now() + 5000;
              startVendorRecoveryWatcher();
              const count = health.missingVendorCount || state.missingVendorAssets.length || getMissingFrontendVendors().length;
              showToast(`仍检测到缺少 ${count} 项离线依赖，请先完成安装（5 秒内再次点击可强制重载）`, 3500);
              return false;
            }
          }
        }
      } catch {}
    }

    state.vendorForceReloadUntil = 0;
    if (reason === 'vendor-ready' || reason === 'boot-changed') {
      showToast('检测到后台或依赖已更新，正在重载工作台...', 1500);
    }
    global.location.reload();
    return true;
  }

  async function reloadIfBackendOrVendorUpdated() {
    try {
      const health = await getJson('/api/health');
      if (health?.success) {
        syncVendorHealthUi(health);
        const bootChanged = Boolean(state.bootId && health.bootId && health.bootId !== state.bootId);
        const vendorNeedsReload = getMissingFrontendVendors().length > 0 && health.vendorReady === true;
        if (bootChanged || vendorNeedsReload) {
          return await requestPanelReload({
            reason: bootChanged ? 'boot-changed' : 'vendor-ready',
            allowWhenMissing: true,
          });
        }
      }
    } catch {}
    return false;
  }

  // ---------- Dev Hot Reload Client ----------
  function stopDevReloadClient() {
    if (state.devReconnectTimer) {
      clearTimeout(state.devReconnectTimer);
      state.devReconnectTimer = null;
    }
    if (state.devEventSource) {
      try {
        state.devEventSource.close();
      } catch {}
      state.devEventSource = null;
    }
  }

  function hotSwapStylesheet(pathname, ts) {
    const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
    let matched = false;
    for (const oldLink of links) {
      let linkPath = '';
      try {
        linkPath = new URL(oldLink.href, global.location.href).pathname;
      } catch {
        continue;
      }
      if (linkPath !== pathname) continue;
      matched = true;
      const nextLink = document.createElement('link');
      nextLink.rel = 'stylesheet';
      if (oldLink.id) nextLink.id = oldLink.id;
      nextLink.href = `${pathname}?_hmr=${ts || Date.now()}`;
      // 先加载新样式表再移除旧节点，避免热替换时出现闪烁
      nextLink.addEventListener('load', () => {
        oldLink.remove();
      }, { once: true });
      nextLink.addEventListener('error', () => {
        nextLink.remove();
      }, { once: true });
      if (oldLink.id) oldLink.removeAttribute('id');
      oldLink.insertAdjacentElement('afterend', nextLink);
    }
    if (matched) {
      showToast(`样式已热更新: ${pathname}`, 1500);
      return true;
    }
    return false;
  }

  function scheduleDevPageReload(filePath) {
    if (state.activeController?.isDirty?.()) {
      showToast(`检测到代码更新 (${filePath || '源码'})，当前有未保存修改，保存后点击刷新生效`, 3600);
      return;
    }
    global.location.reload();
  }

  function waitForBackendRestartAndReload(attempts = 0) {
    if (state.devReconnectTimer) {
      clearTimeout(state.devReconnectTimer);
      state.devReconnectTimer = null;
    }
    if (attempts > 45) return;
    state.devReconnectTimer = setTimeout(async () => {
      state.devReconnectTimer = null;
      try {
        const health = await getJson('/api/health');
        if (health?.success && health.bootId) {
          if (state.bootId && health.bootId !== state.bootId) {
            scheduleDevPageReload('backend');
            return;
          }
          // 后端未换进程但已恢复连接，重新拉起 SSE
          startDevReloadClient();
          return;
        }
      } catch {}
      waitForBackendRestartAndReload(attempts + 1);
    }, attempts === 0 ? 250 : 380);
  }

  function startDevReloadClient() {
    if (!state.devReload || typeof global.EventSource !== 'function') return;
    stopDevReloadClient();
    const es = new global.EventSource('/api/dev/events');
    state.devEventSource = es;

    es.onmessage = (ev) => {
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'connected') {
        if (state.bootId && msg.bootId && msg.bootId !== state.bootId) {
          scheduleDevPageReload('backend');
        }
        return;
      }
      if (msg.type === 'css' && typeof msg.path === 'string') {
        if (!hotSwapStylesheet(msg.path, msg.ts)) {
          scheduleDevPageReload(msg.path);
        }
        return;
      }
      if (msg.type === 'reload') {
        scheduleDevPageReload(msg.path || 'frontend');
        return;
      }
      if (msg.type === 'restarting') {
        stopDevReloadClient();
        showToast('后端代码已变更，正在等待热重启...', 2200);
        waitForBackendRestartAndReload(0);
      }
    };

    es.onerror = () => {
      // 后端重启或连接中断时主动关闭并轮询等待新 bootId 上线
      stopDevReloadClient();
      waitForBackendRestartAndReload(0);
    };
  }

  $('wsVendorCopyCmdBtn')?.addEventListener('click', () => {
    copyText(buildVendorRepairCommand(), '已复制离线依赖修复命令');
  });
  $('wsVendorReloadBtn')?.addEventListener('click', () => {
    requestPanelReload({ reason: 'banner-reload' });
  });
  $('wsVendorDismissBtn')?.addEventListener('click', () => {
    state.vendorBannerDismissed = true;
    $('wsVendorBanner')?.classList.add('is-hidden');
  });

  let toastTimer = null;
  function showToast(msg, duration = 2200) {
    const el = $('wsToast');
    el.textContent = msg;
    motionOpen(el);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => motionClose(el), duration);
  }

  // ---------- Host Theme & Appearance Sync ----------
  function applyAppearanceToDom() {
    const { skin, prismVariant, motion } = state.appearance;
    const docEl = document.documentElement;
    docEl.dataset.skin = skin;
    docEl.dataset.prismVariant = prismVariant;
    docEl.dataset.motion = motion;

    let effectiveTheme = state.hostTheme;
    if (skin === 'prism') {
      const resolved = prismVariant === 'auto'
        ? (state.hostTheme === 'light' ? 'daylight-crystal' : 'obsidian-dark')
        : prismVariant;
      docEl.dataset.prismResolved = resolved;
      effectiveTheme = resolved === 'daylight-crystal' || resolved === 'warm-alabaster' ? 'light' : 'dark';
    } else {
      docEl.removeAttribute('data-prism-resolved');
    }

    if (docEl.dataset.theme !== effectiveTheme) docEl.dataset.theme = effectiveTheme;
    const hljsLink = $('hljs-theme');
    const hljsHref = effectiveTheme === 'light' ? '/vendor/hljs-light.css' : '/vendor/hljs-dark.css';
    if (hljsLink && hljsLink.getAttribute('href') !== hljsHref) hljsLink.href = hljsHref;

    $('appearancePopover')?.querySelectorAll('[data-appearance-skin]').forEach((btn) => {
      const selected = btn.dataset.appearanceSkin === skin
        && (skin === 'default' || btn.dataset.appearanceVariant === prismVariant);
      btn.setAttribute('aria-pressed', String(selected));
    });
    const motionInput = $('appearanceReducedMotionInput');
    if (motionInput) motionInput.checked = motion === 'reduced';
    $('appearanceBtn')?.classList.toggle('is-active', skin === 'prism' || state.appearancePopoverOpen);
    global.WSPrismMotion?.syncAll?.({ snap: true });
  }

  function syncThemeScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #0f1117)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = c.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      state.hostTheme = lum < 0.5 ? 'dark' : 'light';
    }
    applyAppearanceToDom();
  }

  syncThemeScheme();
  new MutationObserver(syncThemeScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Helper HTTP wrappers ----------
  function apiFetch(url, options) {
    const f = global.sidecar && typeof global.sidecar.fetch === 'function'
      ? global.sidecar.fetch.bind(global.sidecar)
      : global.fetch.bind(global);
    return f(url, options);
  }

  async function postJson(url, body) {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  async function getJson(url) {
    const res = await apiFetch(url, { method: 'GET' });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
  }

  // ---------- Appearance Preferences ----------
  let appearanceSave = Promise.resolve();

  function saveStoredAppearance() {
    try {
      global.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(state.appearance));
    } catch {}
  }

  function setAppearance(patch) {
    const previousAppearance = state.appearance;
    const appearance = normalizeAppearance({ ...previousAppearance, ...patch });
    state.appearance = appearance;
    state.appearanceDirtyLocal = true;
    applyAppearanceToDom();
    saveStoredAppearance();

    if (appearance.skin === 'prism'
      && (previousAppearance.skin !== appearance.skin || previousAppearance.prismVariant !== appearance.prismVariant)) {
      global.WSPrismMotion?.triggerPrismShimmer?.($('appearanceBtn'));
    }

    // Preserve selection order when the user makes rapid changes.
    appearanceSave = appearanceSave.then(() => postJson('/api/ui/prefs', appearance)).catch(() => {});
  }

  async function hydrateAppearanceFromServer() {
    try {
      const data = await getJson('/api/ui/prefs');
      if (data?.success !== true || !data.prefs || state.appearanceDirtyLocal) return;
      state.appearance = normalizeAppearance({ ...state.appearance, ...data.prefs });
      applyAppearanceToDom();
      saveStoredAppearance();
    } catch {}
  }

  function openAppearancePopover() {
    if (state.updateModalOpen) return;
    closeOpenTabsPopover();
    closeStagedPopover();
    motionClose($('treeContextMenu'));
    motionClose($('tabContextMenu'));
    state.appearancePopoverOpen = true;
    motionOpen($('appearancePopover'));
    $('appearanceBtn').setAttribute('aria-expanded', 'true');
    applyAppearanceToDom();
    $('appearanceCloseBtn').focus();
  }

  function closeAppearancePopover({ restoreFocus = false } = {}) {
    if (!state.appearancePopoverOpen) return;
    state.appearancePopoverOpen = false;
    motionClose($('appearancePopover'));
    const btn = $('appearanceBtn');
    btn.setAttribute('aria-expanded', 'false');
    applyAppearanceToDom();
    if (restoreFocus) btn.focus();
  }

  function toggleAppearancePopover() {
    if (state.appearancePopoverOpen) closeAppearancePopover({ restoreFocus: true });
    else openAppearancePopover();
  }

  $('appearanceBtn').addEventListener('click', toggleAppearancePopover);
  $('appearanceCloseBtn').addEventListener('click', () => closeAppearancePopover({ restoreFocus: true }));
  $('appearancePopover').querySelectorAll('[data-appearance-skin]').forEach((btn) => {
    btn.addEventListener('click', () => setAppearance({
      skin: btn.dataset.appearanceSkin,
      prismVariant: btn.dataset.appearanceVariant,
    }));
  });
  $('appearanceReducedMotionInput').addEventListener('change', (e) => {
    setAppearance({ motion: e.target.checked ? 'reduced' : 'full' });
  });

  function uint8ToBase64(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const chunkSize = 0x8000;
    const chunks = [];
    for (let i = 0; i < arr.length; i += chunkSize) {
      chunks.push(String.fromCharCode.apply(null, arr.subarray(i, i + chunkSize)));
    }
    return global.btoa(chunks.join(''));
  }

  global.WSModules = global.WSModules || {};
  global.WSModules.uint8ToBase64 = uint8ToBase64;

  function getFileIcon(item, opts = {}) {
    return renderFileSvg(item, opts);
  }

  // ---------- Mode & Responsive Drawer ----------
  const trajectoryCtrl = createTrajectoryController({
    listEl: $('trajList'),
    convLabelEl: $('trajConvLabel'),
    badgeEl: $('trajStepBadge'),
    followToggleEl: $('trajFollowToggle'),
    filterChipsEl: $('trajFilterChips'),
    searchInputEl: $('trajSearchInput'),
    refreshBtnEl: $('trajRefreshBtn'),
    getConversationId: () => state.conversationId,
    onOpenFile: (file) => {
      switchMode('workbench');
      openFilePreview(file, { preview: true });
    },
    showToast,
  });

  const gitCtrl = global.WorkspaceGit?.createGitController
    ? global.WorkspaceGit.createGitController({
        badgeEl: $('gitChangeBadge'),
        getRoots: () => state.roots,
        getActiveRoot: () => state.activeRoot,
        getWorkspaceGen: () => state.workspaceGen,
        onOpenFile: (file) => {
          const parsed = parseDeepLinkFileParam(file?.path || file?.absPath || '');
          if (!parsed) return;
          switchMode('workbench');
          openFilePreview(parsed, { preview: true });
        },
        onWorkspaceMutated: () => {
          reloadExpandedDirs().catch(() => {});
          if (state.activeFile) {
            openFilePreview(state.activeFile, {
              preserveState: true,
              preview: isPreviewTabPath(state.activeFile.path),
            }).catch(() => {});
          }
        },
        showToast,
        showConfirm: showConfirmModal,
        sendToAgent,
        copyText,
      })
    : null;

  const MODE_ORDER = ['workbench', 'trajectory', 'git'];

  function switchMode(mode) {
    if (!MODE_ORDER.includes(mode)) return;
    const prevMode = state.mode;
    state.mode = mode;
    $('tabWorkbench').classList.toggle('is-active', mode === 'workbench');
    $('tabTrajectory').classList.toggle('is-active', mode === 'trajectory');
    $('tabGit')?.classList.toggle('is-active', mode === 'git');
    $('tabWorkbench').setAttribute('aria-selected', String(mode === 'workbench'));
    $('tabTrajectory').setAttribute('aria-selected', String(mode === 'trajectory'));
    $('tabGit')?.setAttribute('aria-selected', String(mode === 'git'));
    $('workbenchPane').classList.toggle('is-hidden', mode !== 'workbench');
    $('trajectoryPane').classList.toggle('is-hidden', mode !== 'trajectory');
    $('gitPane')?.classList.toggle('is-hidden', mode !== 'git');
    global.WSPrismMotion?.syncContainer?.(document.querySelector('.ws-mode-tabs'));
    if (prevMode !== mode) {
      const targetPane =
        mode === 'trajectory'
          ? $('trajectoryPane')
          : mode === 'git'
            ? $('gitPane')
            : $('workbenchPane');
      const dir = MODE_ORDER.indexOf(mode) >= MODE_ORDER.indexOf(prevMode) ? 'right' : 'left';
      global.WSPrismMotion?.animatePaneSwitch?.(targetPane, dir);
    }
    trajectoryCtrl.setVisible(mode === 'trajectory');
    gitCtrl?.setVisible?.(mode === 'git');
  }

  $('tabWorkbench').addEventListener('click', () => switchMode('workbench'));
  $('tabTrajectory').addEventListener('click', () => switchMode('trajectory'));
  $('tabGit')?.addEventListener('click', () => switchMode('git'));

  function setTreeCollapsed(collapsed) {
    $('workbenchPane').classList.toggle('is-tree-collapsed', collapsed);
    $('toggleTreeBtn').classList.toggle('is-active', !collapsed);
    $('toggleTreeBtn')?.setAttribute('aria-expanded', String(!collapsed));
    const treePane = $('treePane');
    if (treePane) {
      treePane.inert = Boolean(collapsed);
      treePane.setAttribute('aria-hidden', String(Boolean(collapsed)));
    }
    $('paneSplitter')?.setAttribute('aria-hidden', String(Boolean(collapsed)));
  }

  setTreeCollapsed(global.innerWidth < 520);

  $('toggleTreeBtn').addEventListener('click', () => {
    if (state.mode !== 'workbench') switchMode('workbench');
    const next = !$('workbenchPane').classList.contains('is-tree-collapsed');
    setTreeCollapsed(next);
  });
  global.addEventListener(
    'keydown',
    (e) => {
      if (!state.confirmModalResolver) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeConfirmModal(false);
        return;
      }
      const inModal = Boolean($('confirmModal')?.contains(e.target));
      if (!inModal || e.ctrlKey || e.metaKey || e.altKey) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );
  global.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.inlineRename) {
      e.preventDefault();
      cancelInlineRename();
      return;
    }
    if (
      e.key === 'F2' &&
      !state.inlineRename &&
      !state.fileOpModalState &&
      !state.confirmModalResolver &&
      !state.updateModalOpen &&
      state.selectedTreeItem &&
      !isEditableElement(document.activeElement)
    ) {
      e.preventDefault();
      startInlineRename(state.selectedTreeItem);
      return;
    }
    if (e.key === 'Escape' && state.fileOpModalState) {
      e.preventDefault();
      closeFileOpModal();
      return;
    }
    if (e.key === 'Escape' && state.updateModalOpen) {
      e.preventDefault();
      closeUpdateModal({ restoreFocus: true });
      return;
    }
    if (e.key === 'Escape' && state.appearancePopoverOpen) {
      e.preventDefault();
      closeAppearancePopover({ restoreFocus: true });
      return;
    }
    if (e.key === 'Escape' && state.stagedPopoverOpen) {
      e.preventDefault();
      closeStagedPopover({ restoreFocus: true });
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
      e.preventDefault();
      if (state.mode !== 'workbench') switchMode('workbench');
      const next = !$('workbenchPane').classList.contains('is-tree-collapsed');
      setTreeCollapsed(next);
    }
  });
  $('drawerBackdrop').addEventListener('click', () => setTreeCollapsed(true));

  (function initSplitter() {
    const splitter = $('paneSplitter');
    const workbench = $('workbenchPane');
    let dragging = false;
    splitter.addEventListener('mousedown', (e) => {
      e.preventDefault();
      dragging = true;
      splitter.classList.add('is-dragging');
      workbench.classList.add('is-tree-resizing');
    });
    global.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const rect = workbench.getBoundingClientRect();
      const w = Math.min(Math.max(e.clientX - rect.left, 150), 460);
      workbench.style.setProperty('--ws-tree-width', `${Math.round(w)}px`);
    });
    function finishDrag() {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('is-dragging');
      workbench.classList.remove('is-tree-resizing');
    }
    global.addEventListener('mouseup', finishDrag);
    global.addEventListener('blur', finishDrag);
  })();

  // ---------- File Tree ----------
  async function fetchDir(dirPath, { writeCache = true } = {}) {
    const rootAtStart = state.activeRoot;
    const showIgnoredAtStart = state.showIgnored;
    if (!rootAtStart) return [];
    const data = await getJson(
      `/api/workspace/tree?root=${encodeURIComponent(rootAtStart)}&dir=${encodeURIComponent(
        dirPath
      )}&showIgnored=${showIgnoredAtStart ? '1' : '0'}`
    );
    const items = data.items || [];
    if (
      writeCache &&
      state.activeRoot === rootAtStart &&
      state.showIgnored === showIgnoredAtStart
    ) {
      state.dirCache.set(dirPath, items);
    }
    return items;
  }

  function makeTreeRow(item, depth, isSearchResult = false) {
    const row = document.createElement('div');
    const activeKey = pathKey(state.activeFile?.path);
    const isMounted = isFileMountedInStaged(item.path);
    row.className = `ws-tree-row ${item.ignored ? 'is-ignored' : ''} ${
      item.gitIgnored ? 'is-gitignored' : ''
    } ${
      Boolean(activeKey) && activeKey === pathKey(item.path) ? 'is-active' : ''
    } ${isMounted ? 'is-ref-mounted' : ''}`;
    row.dataset.path = item.path;
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.title = item.gitIgnored ? `${item.path}（已由 .gitignore 忽略）` : item.path;

    const arrow = document.createElement('span');
    arrow.className = 'ws-tree-arrow';
    if (item.isDir && !isSearchResult) {
      arrow.textContent = state.expandedDirs.has(item.path) ? '▾' : '▸';
    }

    const icon = document.createElement('span');
    icon.className = 'ws-tree-icon';
    const isExpanded = Boolean(item.isDir && !isSearchResult && state.expandedDirs.has(item.path));
    icon.innerHTML = getFileIcon(item, { size: 17, expanded: isExpanded });

    const name = document.createElement('span');
    name.className = 'ws-tree-name';
    name.textContent = item.name;

    row.append(arrow, icon, name);

    if (isSearchResult && item.relPath !== item.name) {
      const sub = document.createElement('span');
      sub.className = 'ws-tree-sub';
      sub.textContent = item.relPath;
      row.appendChild(sub);
    }

    const actions = document.createElement('div');
    actions.className = 'ws-tree-row-actions';

    if (!item.isDir) {
      const btnNative = document.createElement('button');
      btnNative.type = 'button';
      btnNative.className = 'ws-tree-mini-btn';
      btnNative.textContent = '原生';
      btnNative.title = '在 Antigravity 原生标签页打开';
      btnNative.addEventListener('click', (e) => {
        e.stopPropagation();
        openInNativeTab(item);
      });
      actions.appendChild(btnNative);
    }

    const btnRef = document.createElement('button');
    btnRef.type = 'button';
    btnRef.className = `ws-tree-mini-btn ws-tree-ref-btn${isMounted ? ' is-mounted' : ''}`;
    btnRef.textContent = isMounted ? '✓ 已引' : '引用';
    btnRef.title = canMountInputPills()
      ? isMounted
        ? '点击从输入框引用胶囊移除'
        : '一键挂载到输入框引用胶囊'
      : '加入暂存篮并复制 @相对路径（可在输入框粘贴或右上角合并发送）';
    btnRef.addEventListener('click', (e) => {
      e.stopPropagation();
      addFileToInputReference(item);
    });

    actions.appendChild(btnRef);
    row.appendChild(actions);

    row.addEventListener('click', async () => {
      if (row.classList.contains('is-renaming')) return;
      state.selectedTreeItem = item;
      if (item.isDir) {
        state.selectedTreeDir = item.path;
        if (state.expandedDirs.has(item.path)) {
          state.expandedDirs.delete(item.path);
        } else {
          state.expandedDirs.add(item.path);
          if (!state.dirCache.has(item.path)) {
            await fetchDir(item.path);
          }
        }
        renderTree();
      } else {
        state.selectedTreeDir = getParentDirPath(item.path) || state.activeRoot;
        if (pathKey(state.activeFile?.path) !== pathKey(item.path)) {
          await openFilePreview(item, { preview: true });
        } else {
          switchMode('workbench');
        }
        if (global.innerWidth < 520) {
          setTreeCollapsed(true);
        }
      }
    });

    if (!item.isDir) {
      row.addEventListener('dblclick', async (e) => {
        if (row.classList.contains('is-renaming')) return;
        e.stopPropagation();
        state.selectedTreeItem = item;
        state.selectedTreeDir = getParentDirPath(item.path) || state.activeRoot;
        if (pathKey(state.activeFile?.path) === pathKey(item.path) || isPreviewTabPath(item.path)) {
          if (pinPreviewTab(item.path)) {
            showToast(`已固定标签页 ${item.name}`, 1800);
          }
          switchMode('workbench');
          return;
        }
        await openFilePreview(item, { preview: false });
      });
    }

    row.addEventListener('contextmenu', (e) => {
      if (row.classList.contains('is-renaming')) return;
      e.preventDefault();
      e.stopPropagation();
      state.selectedTreeItem = item;
      state.selectedTreeDir = item.isDir
        ? item.path
        : getParentDirPath(item.path) || state.activeRoot;
      showContextMenu(e.clientX, e.clientY, item, item.isDir ? 'dir' : 'file');
    });

    if (!isSearchResult) {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        state.draggedItem = item;
        row.classList.add('is-dragging');
        if (e.dataTransfer) {
          // copyMove 同时支持侧边栏内部移动（move）与拖到宿主对话输入框引用（copy/link）
          e.dataTransfer.effectAllowed = 'copyMove';
          const fileUri = toLocalFileUri(item);
          const relLabel = item.relPath || item.name || item.path;
          try {
            if (fileUri) {
              e.dataTransfer.setData('text/uri-list', fileUri);
              e.dataTransfer.setData('application/vnd.code.uri-list', fileUri);
            }
            if (item.path) {
              e.dataTransfer.setData('codefiles', JSON.stringify([item.path]));
            }
            e.dataTransfer.setData('text/plain', `@${relLabel}`);
          } catch {}
        }
      });
      row.addEventListener('dragend', () => {
        state.draggedItem = null;
        row.classList.remove('is-dragging');
        clearTreeDropHighlights();
      });
      if (item.isDir) {
        row.addEventListener('dragover', (e) => {
          const src = state.draggedItem;
          if (!src || !canMoveIntoDir(src, item.path)) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          clearTreeDropHighlights();
          row.classList.add('is-drop-target');
        });
        row.addEventListener('dragleave', (e) => {
          if (e.relatedTarget && row.contains(e.relatedTarget)) return;
          row.classList.remove('is-drop-target');
        });
        row.addEventListener('drop', async (e) => {
          const src = state.draggedItem;
          if (!src || !canMoveIntoDir(src, item.path)) return;
          e.preventDefault();
          e.stopPropagation();
          clearTreeDropHighlights();
          state.draggedItem = null;
          await executeMoveEntry(src, item.path);
        });
      }
    }

    return row;
  }

  function renderDirNodes(container, dirPath, depth, visited = new Set()) {
    const dirKey = pathKey(dirPath);
    if (!dirKey || visited.has(dirKey)) return;
    visited.add(dirKey);
    const items = state.dirCache.get(dirPath) || [];
    for (const item of items) {
      container.appendChild(makeTreeRow(item, depth, false));
      if (item.isDir && state.expandedDirs.has(item.path)) {
        renderDirNodes(container, item.path, depth + 1, visited);
      }
    }
  }

  async function renderTree() {
    const renderSeq = ++state.treeRenderSeq;
    const container = $('treeContainer');
    if (!container) return;

    const activeRoot = state.activeRoot;
    const searchQuery = state.searchQuery;
    const showIgnored = state.showIgnored;

    if (!activeRoot) {
      $('treeRootMeta').textContent = '未检测到打开的工作区';
      container.innerHTML =
        '<div class="ws-tree-empty">当前对话未绑定工作区目录；有文件打开时将显示在上方标签栏。</div>';
      return;
    }

    const rootObj = state.roots.find((r) => r.path === activeRoot);
    $('treeRootMeta').textContent = `根目录: ${rootObj?.name || activeRoot}`;
    $('treeRootMeta').title = activeRoot;

    if (searchQuery) {
      try {
        const res = await getJson(
          `/api/workspace/search?root=${encodeURIComponent(activeRoot)}&q=${encodeURIComponent(
            searchQuery
          )}&showIgnored=${showIgnored ? '1' : '0'}`
        );
        if (
          renderSeq !== state.treeRenderSeq ||
          activeRoot !== state.activeRoot ||
          searchQuery !== state.searchQuery ||
          showIgnored !== state.showIgnored
        ) {
          return;
        }
        const items = res.items || [];
        if (!items.length) {
          container.innerHTML = '<div class="ws-tree-empty">没有匹配的文件</div>';
          return;
        }
        const frag = document.createDocumentFragment();
        for (const item of items) {
          frag.appendChild(makeTreeRow(item, 0, true));
        }
        if (res.truncated) {
          const note = document.createElement('div');
          note.className = 'ws-tree-empty';
          note.textContent = `已显示前 ${items.length} 条匹配（共扫描 ${res.scanned} 项）`;
          frag.appendChild(note);
        }
        container.replaceChildren(frag);
      } catch (err) {
        if (renderSeq !== state.treeRenderSeq) return;
        container.innerHTML = `<div class="ws-tree-empty">搜索失败: ${err.message}</div>`;
      }
      return;
    }

    if (!state.dirCache.has(activeRoot)) {
      await fetchDir(activeRoot);
    }
    if (
      renderSeq !== state.treeRenderSeq ||
      activeRoot !== state.activeRoot ||
      state.searchQuery ||
      showIgnored !== state.showIgnored
    ) {
      return;
    }
    const rootItems = state.dirCache.get(activeRoot) || [];
    if (!rootItems.length) {
      container.innerHTML = '<div class="ws-tree-empty">目录为空</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    renderDirNodes(frag, activeRoot, 0);
    container.replaceChildren(frag);
    renderWelcomeRecents(rootItems);
  }

  function renderWelcomeRecents(rootItems) {
    const wrap = $('welcomeRecentDocs');
    if (!wrap || state.activeFile) return;
    const docs = rootItems.filter(
      (i) => !i.isDir && ['docx', 'xlsx', 'pptx', 'pdf', 'markdown'].includes(i.category)
    );
    wrap.innerHTML = '';
    for (const doc of docs.slice(0, 6)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ws-doc-pill';
      const ic = document.createElement('span');
      ic.className = 'ws-pill-icon';
      ic.innerHTML = getFileIcon(doc, { size: 15 });
      const lbl = document.createElement('span');
      lbl.className = 'ws-doc-pill-name';
      lbl.textContent = doc.name;
      btn.append(ic, lbl);
      btn.addEventListener('click', () => openFilePreview(doc, { preview: true }));
      btn.addEventListener('dblclick', () => openFilePreview(doc, { preview: false }));
      wrap.appendChild(btn);
    }
  }

  async function reloadExpandedDirs() {
    const rootAtStart = state.activeRoot;
    const showIgnoredAtStart = state.showIgnored;
    if (!rootAtStart) return;
    const reloadSeq = ++state.treeReloadSeq;
    const dirs = [rootAtStart, ...Array.from(state.expandedDirs)];
    const nextCache = new Map();
    const failedDirs = [];
    for (const d of dirs) {
      try {
        const items = await fetchDir(d, { writeCache: false });
        if (
          reloadSeq !== state.treeReloadSeq ||
          state.activeRoot !== rootAtStart ||
          state.showIgnored !== showIgnoredAtStart
        ) {
          return;
        }
        nextCache.set(d, items);
      } catch {
        if (
          reloadSeq !== state.treeReloadSeq ||
          state.activeRoot !== rootAtStart ||
          state.showIgnored !== showIgnoredAtStart
        ) {
          return;
        }
        if (d !== rootAtStart) {
          failedDirs.push(d);
        }
      }
    }
    if (
      reloadSeq !== state.treeReloadSeq ||
      state.activeRoot !== rootAtStart ||
      state.showIgnored !== showIgnoredAtStart
    ) {
      return;
    }
    for (const d of failedDirs) {
      state.expandedDirs.delete(d);
    }
    // 保留并发刷新期间用户新展开且已拉取的目录缓存
    for (const d of state.expandedDirs) {
      if (!nextCache.has(d) && state.dirCache.has(d)) {
        nextCache.set(d, state.dirCache.get(d));
      }
    }
    state.dirCache = nextCache;
    await renderTree();
  }

  let searchDebounce = null;
  $('treeSearchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value.trim();
    $('treeSearchClearBtn').classList.toggle('is-hidden', !state.searchQuery);
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(renderTree, 180);
  });
  $('treeSearchClearBtn').addEventListener('click', () => {
    $('treeSearchInput').value = '';
    state.searchQuery = '';
    $('treeSearchClearBtn').classList.add('is-hidden');
    renderTree();
  });
  $('toggleIgnoredBtn').addEventListener('click', () => {
    state.showIgnored = !state.showIgnored;
    $('toggleIgnoredBtn').classList.toggle('is-active', state.showIgnored);
    reloadExpandedDirs();
  });
  $('refreshTreeBtn').addEventListener('click', async () => {
    global.WSPrismMotion?.triggerRefreshSpin?.($('refreshTreeBtn'));
    if (global.sidecar?.mcp?.isBridge || !state.activeRoot) {
      await pollActiveWorkspace({ force: true });
    }
    await reloadExpandedDirs();
  });
  $('newFileBtn')?.addEventListener('click', () => {
    if (!state.activeRoot) {
      showToast('请先打开或绑定一个工作区目录');
      return;
    }
    openFileOpModal({
      mode: 'create-file',
      parentDir: getEffectiveCreateParentDir(),
    });
  });
  $('newFolderBtn')?.addEventListener('click', () => {
    if (!state.activeRoot) {
      showToast('请先打开或绑定一个工作区目录');
      return;
    }
    openFileOpModal({
      mode: 'create-dir',
      parentDir: getEffectiveCreateParentDir(),
    });
  });

  // 文件树空白处右键新建 & 拖拽回根目录
  $('treeContainer')?.addEventListener('contextmenu', (e) => {
    if (!state.activeRoot) return;
    if (e.target.closest('.ws-tree-row')) return;
    e.preventDefault();
    state.selectedTreeDir = state.activeRoot;
    showContextMenu(
      e.clientX,
      e.clientY,
      { path: state.activeRoot, name: getPathBaseName(state.activeRoot), isDir: true, relPath: '' },
      'root'
    );
  });
  $('treeContainer')?.addEventListener('dragover', (e) => {
    const src = state.draggedItem;
    if (!src || !state.activeRoot || e.target.closest('.ws-tree-row')) return;
    if (!canMoveIntoDir(src, state.activeRoot)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    clearTreeDropHighlights();
    $('treeContainer')?.classList.add('is-drop-root');
  });
  $('treeContainer')?.addEventListener('dragleave', (e) => {
    const container = $('treeContainer');
    if (e.relatedTarget && container?.contains(e.relatedTarget)) return;
    container?.classList.remove('is-drop-root');
  });
  $('treeContainer')?.addEventListener('drop', async (e) => {
    const src = state.draggedItem;
    if (!src || !state.activeRoot || e.target.closest('.ws-tree-row')) return;
    if (!canMoveIntoDir(src, state.activeRoot)) return;
    e.preventDefault();
    clearTreeDropHighlights();
    state.draggedItem = null;
    await executeMoveEntry(src, state.activeRoot);
  });

  // ---------- Context Menu & File Actions ----------
  function showContextMenu(x, y, item, scope = item?.isDir ? 'dir' : 'file') {
    state.contextTarget = item;
    state.contextScope = scope;
    motionClose($('tabContextMenu'));
    closeOpenTabsPopover();
    closeStagedPopover();
    closeAppearancePopover();
    const menu = $('treeContextMenu');
    for (const el of menu.querySelectorAll('[data-scope]')) {
      const scopes = String(el.dataset.scope || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      el.classList.toggle('is-hidden', !scopes.includes(scope));
    }
    const refMenuLabel = menu.querySelector('button[data-action="ref-input"] span:last-child');
    if (refMenuLabel) {
      if (canMountInputPills()) {
        const mounted = isFileMountedInStaged(item?.path || item?.uri);
        refMenuLabel.textContent = mounted ? '取消输入框引用' : '挂载到输入框引用';
      } else {
        refMenuLabel.textContent = '加入引用篮并复制 @路径';
      }
    }
    motionOpen(menu);
    const menuW = Math.max(menu.offsetWidth || 205, 195);
    const menuH = Math.max(menu.offsetHeight || 220, 140);
    const maxX = Math.max(6, global.innerWidth - menuW - 8);
    const maxY = Math.max(6, global.innerHeight - menuH - 8);
    menu.style.left = `${Math.max(6, Math.min(x, maxX))}px`;
    menu.style.top = `${Math.max(6, Math.min(y, maxY))}px`;
  }

  document.addEventListener('click', (e) => {
    motionClose($('treeContextMenu'));
    motionClose($('tabContextMenu'));
    if (!e.target.closest('#openTabsPopover, #openTabsPickerBtn')) {
      closeOpenTabsPopover();
    }
    const path = e.composedPath();
    if (state.stagedPopoverOpen && !path.includes($('stagedCommentsPopover')) && !path.includes($('stagedCommentsBtn'))) {
      closeStagedPopover();
    }
    if (state.appearancePopoverOpen && !path.includes($('appearancePopover')) && !path.includes($('appearanceBtn'))) {
      closeAppearancePopover();
    }
  });

  $('treeContextMenu').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !state.contextTarget) return;
    const item = state.contextTarget;
    const act = btn.dataset.action;
    if (act === 'preview') {
      await openFilePreview(item, { preview: true });
    } else if (act === 'native') {
      openInNativeTab(item);
    } else if (act === 'reveal') {
      await revealInSystemFileManager(item);
    } else if (act === 'new-file') {
      openFileOpModal({ mode: 'create-file', parentDir: item.path });
    } else if (act === 'new-folder') {
      openFileOpModal({ mode: 'create-dir', parentDir: item.path });
    } else if (act === 'rename') {
      startInlineRename(item);
    } else if (act === 'move') {
      openFileOpModal({ mode: 'move', target: item });
    } else if (act === 'delete') {
      openFileOpModal({ mode: 'delete', target: item });
    } else if (act === 'copy-rel') {
      await copyText(item.relPath || item.name, '已复制相对路径');
    } else if (act === 'copy-abs') {
      await copyText(item.path, '已复制绝对路径');
    } else if (act === 'ref-input') {
      await addFileToInputReference(item);
    } else if (act === 'send-path') {
      await sendFilePathToAgent(item);
    }
  });

  // ---------- Workspace File Management (Create / Rename / Move / Delete) ----------
  function isEditableElement(el) {
    if (!el) return false;
    const tag = String(el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(el.isContentEditable);
  }

  function findTreeRowByPath(absPath) {
    const key = pathKey(absPath);
    if (!key) return null;
    for (const row of document.querySelectorAll('#treeContainer .ws-tree-row')) {
      if (pathKey(row.dataset.path) === key) return row;
    }
    return null;
  }

  function cancelInlineRename() {
    const cur = state.inlineRename;
    if (!cur) return;
    cur.cancelled = true;
    state.inlineRename = null;
    try {
      cur.input?.remove();
    } catch {}
    if (cur.nameEl) cur.nameEl.classList.remove('is-hidden');
    if (cur.row) {
      cur.row.classList.remove('is-renaming');
      if (cur.wasDraggable) cur.row.draggable = true;
    }
  }

  function selectRenameStem(inputEl, isDir) {
    const val = inputEl.value || '';
    if (isDir) {
      inputEl.select();
      return;
    }
    const dotIdx = val.lastIndexOf('.');
    // 对 .gitignore / .env 这类点开头且无后续扩展名的文件全选；常规文件选中扩展名前主体
    if (dotIdx > 0) {
      inputEl.setSelectionRange(0, dotIdx);
    } else {
      inputEl.select();
    }
  }

  function startInlineRename(item) {
    if (!item?.path) return;
    cancelInlineRename();
    const row = findTreeRowByPath(item.path);
    if (!row) {
      openFileOpModal({ mode: 'rename', target: item });
      return;
    }
    const nameEl = row.querySelector('.ws-tree-name');
    if (!nameEl) {
      openFileOpModal({ mode: 'rename', target: item });
      return;
    }

    const wasDraggable = Boolean(row.draggable);
    row.draggable = false;
    row.classList.add('is-renaming');
    nameEl.classList.add('is-hidden');

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ws-tree-rename-input';
    input.value = item.name || '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', item.isDir ? '重命名文件夹' : '重命名文件');

    const ctx = {
      item,
      row,
      nameEl,
      input,
      wasDraggable,
      submitting: false,
      cancelled: false,
    };
    state.inlineRename = ctx;

    const stopBubble = (e) => e.stopPropagation();
    input.addEventListener('click', stopBubble);
    input.addEventListener('mousedown', stopBubble);
    input.addEventListener('dblclick', stopBubble);
    input.addEventListener('contextmenu', stopBubble);
    input.addEventListener('input', () => {
      input.classList.remove('is-error');
    });

    const commit = async ({ fromBlur = false } = {}) => {
      if (ctx.cancelled || ctx.submitting || state.inlineRename !== ctx) return;
      const nextName = input.value.trim();
      if (!nextName || nextName === item.name) {
        cancelInlineRename();
        return;
      }
      ctx.submitting = true;
      input.disabled = true;
      try {
        const res = await callFileOpApi('/api/file/rename', {
          path: item.path,
          newName: nextName,
        });
        ctx.cancelled = true;
        state.inlineRename = null;
        if (state.selectedTreeItem && pathKey(state.selectedTreeItem.path) === pathKey(item.path)) {
          state.selectedTreeItem = res.item;
        }
        syncPathsAfterRelocate(res.oldPath, res.newPath, item.isDir, res.item);
        await reloadExpandedDirs();
        showToast(`已重命名为：${res.item.name}`);
      } catch (err) {
        ctx.submitting = false;
        input.disabled = false;
        input.classList.add('is-error');
        showToast(`重命名失败：${err?.message || '操作失败'}`, 3200);
        if (fromBlur) {
          cancelInlineRename();
        } else {
          input.focus();
          selectRenameStem(input, item.isDir);
        }
      }
    };

    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        void commit({ fromBlur: false });
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelInlineRename();
      }
    });

    input.addEventListener('blur', () => {
      if (ctx.cancelled || ctx.submitting || state.inlineRename !== ctx) return;
      void commit({ fromBlur: true });
    });

    nameEl.insertAdjacentElement('afterend', input);
    requestAnimationFrame(() => {
      if (state.inlineRename !== ctx || ctx.cancelled) return;
      input.focus();
      selectRenameStem(input, item.isDir);
    });
  }

  function getPathSep(p) {
    return String(p || '').includes('\\') && !String(p || '').includes('/') ? '\\' : '/';
  }

  function getParentDirPath(filePath) {
    const s = String(filePath || '').replace(/[\\/]+$/, '');
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    if (idx <= 0) return '';
    return s.slice(0, idx);
  }

  function getPathBaseName(filePath) {
    const s = String(filePath || '').replace(/[\\/]+$/, '');
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function formatRelFromRoot(absPath, rootPath = state.activeRoot) {
    if (!absPath) return '';
    if (!rootPath) return absPath;
    const normAbs = String(absPath).replace(/\\/g, '/').replace(/\/+$/, '');
    const normRoot = String(rootPath).replace(/\\/g, '/').replace(/\/+$/, '');
    if (pathKey(normAbs) === pathKey(normRoot)) return '.';
    if (pathKey(normAbs).startsWith(`${pathKey(normRoot)}/`)) {
      return normAbs.slice(normRoot.length + 1);
    }
    return absPath;
  }

  function pathEqualsOrInside(candidatePath, baseDirPath) {
    const c = pathKey(candidatePath).replace(/\/+$/, '');
    const b = pathKey(baseDirPath).replace(/\/+$/, '');
    if (!c || !b) return false;
    return c === b || c.startsWith(`${b}/`);
  }

  function remapPathPrefix(targetPath, oldPrefix, newPrefix) {
    if (!targetPath || !oldPrefix || !newPrefix) return targetPath;
    const normTarget = String(targetPath).replace(/\\/g, '/').replace(/\/+$/, '');
    const normOld = String(oldPrefix).replace(/\\/g, '/').replace(/\/+$/, '');
    const sep = getPathSep(newPrefix);
    const cleanNew = String(newPrefix).replace(/[\\/]+$/, '');
    if (pathKey(normTarget) === pathKey(normOld)) return cleanNew;
    if (pathKey(normTarget).startsWith(`${pathKey(normOld)}/`)) {
      const tail = normTarget.slice(normOld.length + 1);
      return `${cleanNew}${sep}${sep === '\\' ? tail.replace(/\//g, '\\') : tail}`;
    }
    return targetPath;
  }

  function getEffectiveCreateParentDir() {
    if (state.selectedTreeDir && state.activeRoot && pathEqualsOrInside(state.selectedTreeDir, state.activeRoot)) {
      return state.selectedTreeDir;
    }
    return state.activeRoot || '';
  }

  function clearTreeDropHighlights() {
    $('treeContainer')?.classList.remove('is-drop-root');
    for (const el of document.querySelectorAll('.ws-tree-row.is-drop-target')) {
      el.classList.remove('is-drop-target');
    }
  }

  function canMoveIntoDir(srcItem, targetDirPath) {
    if (!srcItem?.path || !targetDirPath) return false;
    const srcParent = getParentDirPath(srcItem.path);
    if (pathKey(srcParent) === pathKey(targetDirPath)) return false;
    if (srcItem.isDir && pathEqualsOrInside(targetDirPath, srcItem.path)) return false;
    return true;
  }

  async function callFileOpApi(url, payload) {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, workspaceGen: state.workspaceGen }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || data?.success === false) {
      throw new Error(data?.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function expandAncestorsForPath(absPath) {
    if (!absPath || !state.activeRoot) return;
    let cur = getParentDirPath(absPath);
    while (cur && pathEqualsOrInside(cur, state.activeRoot) && pathKey(cur) !== pathKey(state.activeRoot)) {
      state.expandedDirs.add(cur);
      cur = getParentDirPath(cur);
    }
  }

  function syncPathsAfterRelocate(oldPath, newPath, isDir, newItem) {
    if (!oldPath || !newPath) return;
    const rootPath = state.activeRoot || '';

    // 1. 同步已展开目录集合
    const nextExpanded = new Set();
    for (const d of state.expandedDirs) {
      if (isDir && pathEqualsOrInside(d, oldPath)) {
        nextExpanded.add(remapPathPrefix(d, oldPath, newPath));
      } else {
        nextExpanded.add(d);
      }
    }
    state.expandedDirs = nextExpanded;
    if (state.selectedTreeDir && pathEqualsOrInside(state.selectedTreeDir, oldPath)) {
      state.selectedTreeDir = isDir
        ? remapPathPrefix(state.selectedTreeDir, oldPath, newPath)
        : getParentDirPath(newPath) || rootPath;
    }

    // 2. 同步已打开标签页
    const updateDocObj = (doc) => {
      if (!doc?.path) return doc;
      if (isDir) {
        if (!pathEqualsOrInside(doc.path, oldPath)) return doc;
        const nextPath = remapPathPrefix(doc.path, oldPath, newPath);
        const nextRel = formatRelFromRoot(nextPath, rootPath);
        const nextName = getPathBaseName(nextPath);
        return {
          ...doc,
          path: nextPath,
          relPath: nextRel === '.' ? nextName : nextRel,
          name: nextName,
        };
      }
      if (pathKey(doc.path) !== pathKey(oldPath)) return doc;
      return {
        ...doc,
        ...(newItem || {}),
        path: newPath,
        name: newItem?.name || getPathBaseName(newPath),
        relPath: newItem?.relPath || formatRelFromRoot(newPath, rootPath),
      };
    };

    state.openTabs = state.openTabs.map(updateDocObj);
    if (state.previewTabPath) {
      const affectedPrev = isDir
        ? pathEqualsOrInside(state.previewTabPath, oldPath)
        : pathKey(state.previewTabPath) === pathKey(oldPath);
      if (affectedPrev) {
        state.previewTabPath = isDir ? replacePathPrefix(state.previewTabPath, oldPath, newPath) : newPath;
      }
    }

    // 3. 同步当前正在预览的文档
    if (state.activeFile?.path) {
      const affected = isDir
        ? pathEqualsOrInside(state.activeFile.path, oldPath)
        : pathKey(state.activeFile.path) === pathKey(oldPath);
      if (affected) {
        state.activeFile = updateDocObj(state.activeFile);
        $('previewFileName').textContent = state.activeFile.name || '';
        $('previewFilePath').textContent = state.activeFile.relPath || state.activeFile.path || '';
        $('previewFilePath').title = state.activeFile.path || '';
      }
    }

    renderProducedStrip();
  }

  function syncPathsAfterDelete(deletedPath, isDir) {
    if (!deletedPath) return;
    const isAffected = (p) => (isDir ? pathEqualsOrInside(p, deletedPath) : pathKey(p) === pathKey(deletedPath));

    for (const d of Array.from(state.expandedDirs)) {
      if (isAffected(d)) state.expandedDirs.delete(d);
    }
    if (state.selectedTreeDir && isAffected(state.selectedTreeDir)) {
      state.selectedTreeDir = getParentDirPath(deletedPath) || state.activeRoot || '';
    }

    state.openTabs = state.openTabs.filter((t) => !isAffected(t.path));
    if (state.previewTabPath && isAffected(state.previewTabPath)) {
      state.previewTabPath = '';
    }
    state.producedDocs = state.producedDocs.filter((t) => !isAffected(t.path));

    if (state.activeFile?.path && isAffected(state.activeFile.path)) {
      const remaining = getVisibleTabDocs();
      if (remaining.length > 0) {
        openFilePreview(remaining[0], { skipDirtyCheck: true });
      } else {
        closePreviewToEmpty();
      }
    } else {
      renderProducedStrip();
    }
  }

  function collectMoveTargetDirs(srcItem) {
    const root = state.activeRoot;
    if (!root) return [];
    const seen = new Set();
    const out = [];
    const pushDir = (absPath, label) => {
      const k = pathKey(absPath);
      if (!k || seen.has(k)) return;
      if (!canMoveIntoDir(srcItem, absPath)) return;
      seen.add(k);
      out.push({ path: absPath, rel: label });
    };

    pushDir(root, '. （工作区根目录）');
    for (const items of state.dirCache.values()) {
      for (const entry of items || []) {
        if (entry.isDir) {
          pushDir(entry.path, entry.relPath || entry.name);
        }
      }
    }
    out.sort((a, b) => {
      if (a.path === root) return -1;
      if (b.path === root) return 1;
      return a.rel.localeCompare(b.rel, 'zh-CN', { numeric: true, sensitivity: 'base' });
    });
    return out;
  }

  function resolveMoveTargetDirInput(rawText) {
    const root = state.activeRoot;
    if (!root) return '';
    const cleaned = String(rawText || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned === '.') return root;
    const sep = getPathSep(root);
    const cleanRoot = root.replace(/[\\/]+$/, '');
    return `${cleanRoot}${sep}${sep === '\\' ? cleaned.replace(/\//g, '\\') : cleaned}`;
  }

  function setFileOpModalError(msg) {
    const errEl = $('fileOpError');
    if (!errEl) return;
    if (!msg) {
      errEl.textContent = '';
      errEl.classList.add('is-hidden');
    } else {
      errEl.textContent = msg;
      errEl.classList.remove('is-hidden');
    }
  }

  function closeFileOpModal() {
    state.fileOpModalState = null;
    setFileOpModalError('');
    motionClose($('fileOpModal'));
  }

  function closeConfirmModal(result = false) {
    if (state.confirmModalFocusTimer) {
      clearTimeout(state.confirmModalFocusTimer);
      state.confirmModalFocusTimer = null;
    }
    const resolver = state.confirmModalResolver;
    const prevFocus = state.confirmModalPrevFocus;
    state.confirmModalResolver = null;
    state.confirmModalPrevFocus = null;
    motionClose($('confirmModal'));
    if (typeof resolver === 'function') {
      resolver(Boolean(result));
    }
    if (prevFocus && typeof prevFocus.focus === 'function') {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {}
    }
  }

  function showConfirmModal({
    title = '请确认',
    message = '',
    detail = '',
    confirmText = '确定',
    cancelText = '取消',
    danger = false,
    icon = 'ui-warn',
  } = {}) {
    if (state.confirmModalResolver) {
      closeConfirmModal(false);
    }
    if (state.confirmModalFocusTimer) {
      clearTimeout(state.confirmModalFocusTimer);
      state.confirmModalFocusTimer = null;
    }

    const iconEl = $('confirmModalIcon');
    if (iconEl && WSIcons?.render) {
      iconEl.innerHTML = WSIcons.render(icon, { size: 15 });
    }
    $('confirmModalTitleText').textContent = title;
    $('confirmModalMessage').textContent = message;

    const detailEl = $('confirmModalDetail');
    if (detail) {
      detailEl.textContent = detail;
      detailEl.classList.remove('is-hidden');
    } else {
      detailEl.textContent = '';
      detailEl.classList.add('is-hidden');
    }

    const cancelBtn = $('confirmModalCancelBtn');
    const okBtn = $('confirmModalOkBtn');
    cancelBtn.textContent = cancelText;
    okBtn.textContent = confirmText;
    okBtn.className = danger ? 'ws-btn-danger' : 'ws-btn-primary';

    state.confirmModalPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    return new Promise((resolve) => {
      state.confirmModalResolver = resolve;
      motionOpen($('confirmModal'));
      state.confirmModalFocusTimer = setTimeout(() => {
        state.confirmModalFocusTimer = null;
        if (!state.confirmModalResolver) return;
        (danger ? cancelBtn : okBtn).focus({ preventScroll: true });
      }, 30);
    });
  }

  $('confirmModalClose')?.addEventListener('click', () => closeConfirmModal(false));
  $('confirmModalCancelBtn')?.addEventListener('click', () => closeConfirmModal(false));
  $('confirmModalOkBtn')?.addEventListener('click', () => closeConfirmModal(true));
  $('confirmModal')?.addEventListener('click', (e) => {
    if (e.target === $('confirmModal')) closeConfirmModal(false);
  });

  function openFileOpModal(config) {
    state.fileOpModalState = config;
    setFileOpModalError('');

    const iconEl = $('fileOpModalIcon');
    const titleEl = $('fileOpModalTitleText');
    const ctxEl = $('fileOpContext');
    const inputWrap = $('fileOpInputWrap');
    const inputLabel = $('fileOpInputLabel');
    const inputEl = $('fileOpInput');
    const hintEl = $('fileOpInputHint');
    const movePicker = $('fileOpMovePicker');
    const dirListEl = $('fileOpDirList');
    const warnEl = $('fileOpDeleteWarn');
    const submitBtn = $('fileOpSubmitBtn');

    inputWrap.classList.remove('is-hidden');
    hintEl.classList.add('is-hidden');
    movePicker.classList.add('is-hidden');
    warnEl.classList.add('is-hidden');
    submitBtn.className = 'ws-btn-primary';
    submitBtn.disabled = false;

    const setIcon = (name) => {
      if (iconEl && WSIcons?.render) iconEl.innerHTML = WSIcons.render(name, { size: 15 });
    };

    if (config.mode === 'create-file' || config.mode === 'create-dir') {
      const isDir = config.mode === 'create-dir';
      setIcon(isDir ? 'ui-folder-plus' : 'ui-file-plus');
      titleEl.textContent = isDir ? '新建文件夹' : '新建文件';
      const relParent = formatRelFromRoot(config.parentDir);
      ctxEl.textContent = `目标目录：${relParent === '.' ? '工作区根目录' : relParent}`;
      inputLabel.textContent = isDir ? '文件夹名称（支持多级路径如 docs/notes）' : '文件名称（支持多级路径如 notes/todo.md）';
      inputEl.value = '';
      inputEl.placeholder = isDir ? '例如：docs 或 notes/2026' : '例如：README.md 或 src/helper.js';
      submitBtn.textContent = '创建';
    } else if (config.mode === 'rename') {
      const item = config.target;
      setIcon('ui-edit');
      titleEl.textContent = item.isDir ? '重命名文件夹' : '重命名文件';
      ctxEl.textContent = `当前路径：${item.relPath || item.name}`;
      inputLabel.textContent = '新名称';
      inputEl.value = item.name || '';
      inputEl.placeholder = '输入新的名称';
      submitBtn.textContent = '确认重命名';
    } else if (config.mode === 'move') {
      const item = config.target;
      setIcon('ui-move');
      titleEl.textContent = item.isDir ? '移动文件夹' : '移动文件';
      ctxEl.textContent = `移动对象：${item.relPath || item.name}`;
      inputLabel.textContent = '目标目录（相对工作区根目录的路径，填 . 表示根目录）';
      inputEl.value = '';
      inputEl.placeholder = '例如：. 或 docs/archive';
      hintEl.textContent = '提示：也可以直接在左侧文件树中将文件拖拽到目标文件夹。';
      hintEl.classList.remove('is-hidden');
      submitBtn.textContent = '确认移动';

      const dirs = collectMoveTargetDirs(item);
      dirListEl.innerHTML = '';
      if (dirs.length > 0) {
        movePicker.classList.remove('is-hidden');
        for (const d of dirs) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ws-fileop-dir-item';
          const ic = WSIcons?.render ? WSIcons.render('dir', { size: 14 }) : '';
          btn.innerHTML = `${ic}<span></span>`;
          btn.querySelector('span').textContent = d.rel;
          btn.addEventListener('click', () => {
            inputEl.value = d.path === state.activeRoot ? '.' : d.rel;
            for (const sib of dirListEl.querySelectorAll('.is-selected')) sib.classList.remove('is-selected');
            btn.classList.add('is-selected');
            inputEl.focus();
          });
          dirListEl.appendChild(btn);
        }
      }
    } else if (config.mode === 'delete') {
      const item = config.target;
      setIcon('ui-trash');
      titleEl.textContent = item.isDir ? '删除文件夹' : '删除文件';
      ctxEl.textContent = `删除路径：${item.relPath || item.name}`;
      inputWrap.classList.add('is-hidden');
      warnEl.textContent = item.isDir
        ? `确定要永久删除文件夹「${item.name}」及其内部的全部子文件与子文件夹吗？此操作无法撤销。`
        : `确定要永久删除文件「${item.name}」吗？此操作无法撤销。`;
      warnEl.classList.remove('is-hidden');
      submitBtn.className = 'ws-btn-danger';
      submitBtn.textContent = '确认删除';
    }

    motionOpen($('fileOpModal'));
    if (config.mode === 'delete') {
      setTimeout(() => submitBtn.focus(), 30);
    } else {
      setTimeout(() => {
        inputEl.focus();
        if (config.mode === 'rename') {
          const val = inputEl.value;
          const dotIdx = !config.target?.isDir ? val.lastIndexOf('.') : -1;
          if (dotIdx > 0) inputEl.setSelectionRange(0, dotIdx);
          else inputEl.select();
        }
      }, 30);
    }
  }

  async function executeMoveEntry(srcItem, targetDirPath) {
    try {
      const res = await callFileOpApi('/api/file/move', {
        sourcePath: srcItem.path,
        targetDir: targetDirPath,
      });
      syncPathsAfterRelocate(res.oldPath, res.newPath, srcItem.isDir, res.item);
      state.expandedDirs.add(targetDirPath);
      await reloadExpandedDirs();
      showToast(`已移动「${srcItem.name}」至 ${formatRelFromRoot(targetDirPath)}`);
      return true;
    } catch (err) {
      showToast(`移动失败：${err.message}`, 3200);
      return false;
    }
  }

  async function submitFileOpModal() {
    const cfg = state.fileOpModalState;
    if (!cfg) return;
    const submitBtn = $('fileOpSubmitBtn');
    const inputVal = $('fileOpInput').value.trim();
    setFileOpModalError('');
    submitBtn.disabled = true;

    try {
      if (cfg.mode === 'create-file' || cfg.mode === 'create-dir') {
        if (!inputVal) {
          setFileOpModalError('请输入名称');
          submitBtn.disabled = false;
          $('fileOpInput').focus();
          return;
        }
        const kind = cfg.mode === 'create-dir' ? 'dir' : 'file';
        const res = await callFileOpApi('/api/file/create', {
          parentDir: cfg.parentDir,
          name: inputVal,
          kind,
        });
        const created = res.item;
        expandAncestorsForPath(created.path);
        if (created.isDir) {
          state.expandedDirs.add(created.path);
          state.selectedTreeDir = created.path;
        } else {
          state.selectedTreeDir = getParentDirPath(created.path) || state.activeRoot;
        }
        closeFileOpModal();
        await reloadExpandedDirs();
        showToast(kind === 'dir' ? `已创建文件夹：${created.name}` : `已创建文件：${created.name}`);
        if (!created.isDir) {
          await openFilePreview(created);
        }
      } else if (cfg.mode === 'rename') {
        if (!inputVal) {
          setFileOpModalError('请输入新名称');
          submitBtn.disabled = false;
          $('fileOpInput').focus();
          return;
        }
        if (inputVal === cfg.target.name) {
          closeFileOpModal();
          return;
        }
        const res = await callFileOpApi('/api/file/rename', {
          path: cfg.target.path,
          newName: inputVal,
        });
        syncPathsAfterRelocate(res.oldPath, res.newPath, cfg.target.isDir, res.item);
        closeFileOpModal();
        await reloadExpandedDirs();
        showToast(`已重命名为：${res.item.name}`);
      } else if (cfg.mode === 'move') {
        const targetDirPath = resolveMoveTargetDirInput(inputVal);
        if (!targetDirPath) {
          setFileOpModalError('请输入目标目录路径');
          submitBtn.disabled = false;
          return;
        }
        const res = await callFileOpApi('/api/file/move', {
          sourcePath: cfg.target.path,
          targetDir: targetDirPath,
        });
        syncPathsAfterRelocate(res.oldPath, res.newPath, cfg.target.isDir, res.item);
        state.expandedDirs.add(targetDirPath);
        closeFileOpModal();
        await reloadExpandedDirs();
        showToast(`已移动至：${formatRelFromRoot(targetDirPath)}`);
      } else if (cfg.mode === 'delete') {
        const res = await callFileOpApi('/api/file/delete', {
          path: cfg.target.path,
          recursive: Boolean(cfg.target.isDir),
        });
        syncPathsAfterDelete(res.deletedPath, res.isDir);
        closeFileOpModal();
        await reloadExpandedDirs();
        showToast(`已删除：${cfg.target.name}`);
      }
    } catch (err) {
      setFileOpModalError(err?.message || '操作失败');
      submitBtn.disabled = false;
    }
  }

  $('fileOpModalClose')?.addEventListener('click', closeFileOpModal);
  $('fileOpCancelBtn')?.addEventListener('click', closeFileOpModal);
  $('fileOpSubmitBtn')?.addEventListener('click', submitFileOpModal);
  $('fileOpModal')?.addEventListener('click', (e) => {
    if (e.target === $('fileOpModal')) closeFileOpModal();
  });
  $('fileOpInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitFileOpModal();
    }
  });

  function execCommandCopy(str) {
    try {
      const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.cssText =
        'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, str.length);
      const ok = Boolean(document.execCommand && document.execCommand('copy'));
      ta.remove();
      if (prevActive && typeof prevActive.focus === 'function') {
        try {
          prevActive.focus({ preventScroll: true });
        } catch {}
      }
      return ok;
    } catch {
      return false;
    }
  }

  async function writeTextToClipboard(txt) {
    const str = String(txt ?? '');
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(str);
        return true;
      } catch {}
    }
    if (execCommandCopy(str)) {
      return true;
    }
    try {
      await postJson('/api/clipboard/write', { text: str });
      return true;
    } catch {}
    return false;
  }

  global.WSClipboard = { writeText: writeTextToClipboard };

  async function copyText(txt, toastLabel) {
    const ok = await writeTextToClipboard(txt);
    if (ok) {
      if (toastLabel) showToast(toastLabel);
      return true;
    }
    showToast('剪贴板写入受限');
    return false;
  }

  const IS_MAC_UI = /mac/i.test(navigator.platform || navigator.userAgent || '');
  const IS_WIN_UI = /win/i.test(navigator.platform || navigator.userAgent || '');
  const SYSTEM_FM_LABEL = IS_MAC_UI
    ? '在 Finder 中显示'
    : IS_WIN_UI
      ? '在资源管理器中显示'
      : '在文件管理器中显示';
  const revealLabelEl = $('treeRevealLabel');
  if (revealLabelEl) revealLabelEl.textContent = SYSTEM_FM_LABEL;

  async function revealInSystemFileManager(item) {
    if (!item?.path) return;
    try {
      await callFileOpApi('/api/file/reveal', { path: item.path });
    } catch (err) {
      showToast(`打开失败：${err?.message || '操作失败'}`, 3000);
    }
  }

  function openInNativeTab(file) {
    if (!file?.uri) return;
    if (global.sidecar?.ui?.toggleAuxPane) {
      global.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: file.uri });
      showToast(`已请求原生打开 ${file.name}`);
    } else {
      showToast('当前独立浏览器模式不支持原生标签页打开');
    }
  }

  async function sendToAgent(message) {
    try {
      let result;
      if (
        global.sidecar?.agent?.sendMessage &&
        (state.conversationId || global.sidecar?.mcp?.canSendMessage?.())
      ) {
        result = await global.sidecar.agent.sendMessage(message, state.conversationId);
      } else {
        result = await postJson('/api/agent/send', {
          message,
          conversationId: state.conversationId,
        });
        if (result?.success === true) result = result.result;
      }
      if (result === false || result?.success === false) {
        throw new Error(result?.error || result?.message || '宿主未确认发送');
      }
      showToast('已发送给当前对话');
      return true;
    } catch (err) {
      showToast(`发送失败: ${err?.message || String(err)}`);
      return false;
    }
  }

  function toLocalFileUri(file) {
    if (file?.uri && /^file:\/\//i.test(file.uri)) return file.uri;
    const raw = String(file?.path || '').trim();
    if (!raw) return '';
    if (/^file:\/\//i.test(raw)) return raw;
    const normalized = raw.replace(/\\/g, '/');
    const encoded = normalized
      .split('/')
      .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('/');
    return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
  }

  function canMountInputPills() {
    return Boolean(global.sidecar?.mcp?.canUpdateModelContext?.());
  }

  function isFileMountedInStaged(filePathOrUri) {
    const targetKey = pathKey(filePathOrUri);
    if (!targetKey) return false;
    return state.stagedComments.some(
      (entry) => entry.kind === 'file-ref' && pathKey(entry.file?.path || entry.file?.uri) === targetKey
    );
  }

  let mcpSyncSeq = 0;
  let mcpCommentDebounce = null;
  async function syncInputContextPills({ silent = false } = {}) {
    if (!canMountInputPills()) return { ok: false, skipped: true };
    const seq = ++mcpSyncSeq;
    try {
      const res = await global.sidecar.mcp.updateModelContext({
        items: state.stagedComments.map((item) => ({
          kind: item.kind,
          locationLabel: item.locationLabel || '',
          text: item.text || '',
          comment: item.comment || '',
          file: item.file || {},
        })),
      });
      if (seq !== mcpSyncSeq) return { ok: true, stale: true };
      return { ok: true, count: res?.count ?? state.stagedComments.length };
    } catch (err) {
      if (!silent) {
        showToast(`输入框引用同步失败: ${err?.message || String(err)}`, 3000);
      }
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function syncRefButtonsUi() {
    const mcpReady = canMountInputPills();
    const mountedKeys = new Set(
      state.stagedComments
        .filter((entry) => entry.kind === 'file-ref')
        .map((entry) => pathKey(entry.file?.path || entry.file?.uri))
        .filter(Boolean)
    );

    for (const row of document.querySelectorAll('#treeContainer .ws-tree-row')) {
      const k = pathKey(row.dataset.path);
      const mounted = Boolean(k && mountedKeys.has(k));
      row.classList.toggle('is-ref-mounted', mounted);
      const btn = row.querySelector('.ws-tree-ref-btn');
      if (btn) {
        btn.classList.toggle('is-mounted', mounted);
        btn.textContent = mounted ? '✓ 已引' : '引用';
        btn.title = mcpReady
          ? mounted
            ? '点击从输入框引用胶囊移除'
            : '一键挂载到输入框引用胶囊'
          : '加入暂存篮并复制 @相对路径（可在输入框粘贴或右上角合并发送）';
      }
    }

    const previewBtn = $('previewSendPathBtn');
    if (previewBtn) {
      const activeMounted = Boolean(state.activeFile && isFileMountedInStaged(state.activeFile.path));
      previewBtn.classList.toggle('is-active', activeMounted);
      previewBtn.textContent = activeMounted ? '✓ 已引用' : '引用';
      previewBtn.title = mcpReady
        ? activeMounted
          ? '点击从输入框引用胶囊移除当前文件'
          : '一键挂载当前文件到输入框引用胶囊'
        : '加入暂存篮并复制 @相对路径（可在输入框直接粘贴，或右上角合并发送）';
    }

    const stagedLabel = document.querySelector('#stagedCommentsBtn .ws-staged-label');
    if (stagedLabel) {
      stagedLabel.textContent = mcpReady ? '输入框引用' : '待发批注';
    }
    const stagedTitleLabel = document.querySelector('#stagedCommentsPopover .ws-staged-title > span:nth-of-type(2)');
    if (stagedTitleLabel) {
      stagedTitleLabel.textContent = mcpReady ? '已挂入输入框引用' : '待发批注';
    }
  }

  async function addFileToInputReference(file) {
    if (!file?.path && !file?.uri) return false;
    const label = file.relPath || file.name || file.path;
    const atRef = `@${label}`;
    const uri = toLocalFileUri(file);
    const mcpReady = canMountInputPills();

    const targetKey = pathKey(file.path || uri);
    const existingIdx = state.stagedComments.findIndex(
      (entry) => entry.kind === 'file-ref' && pathKey(entry.file?.path || entry.file?.uri) === targetKey
    );

    // 原生 MCP 胶囊模式：支持在文件树/预览栏一键挂载或取消挂载
    if (mcpReady) {
      if (existingIdx !== -1) {
        state.stagedComments.splice(existingIdx, 1);
        saveStagedComments();
        renderStagedCommentsUi();
        const synced = await syncInputContextPills();
        if (synced.ok) {
          showToast(`已从输入框引用移除 ${atRef}`, 2200);
        }
        return synced.ok;
      }

      if (state.stagedComments.length >= MAX_STAGED_COMMENTS) {
        showToast(`引用列表已满 ${MAX_STAGED_COMMENTS} 条，请先清理`, 3000);
        return false;
      }

      const entry = normalizeStagedItem({
        kind: 'file-ref',
        file: {
          ...file,
          uri,
          isDir: Boolean(file.isDir),
        },
        locationLabel: file.isDir ? '目录引用' : '文件引用',
        text: file.path && file.path !== label ? `${atRef}\n${file.path}` : atRef,
        comment: '',
      });
      if (!entry) return false;
      state.stagedComments.push(entry);
      saveStagedComments();
      renderStagedCommentsUi();

      const btn = $('stagedCommentsBtn');
      if (btn && !btn.classList.contains('is-hidden')) {
        btn.classList.remove('is-pulse');
        void btn.offsetWidth;
        btn.classList.add('is-pulse');
      }

      const synced = await syncInputContextPills();
      if (synced.ok) {
        showToast(`已挂载 ${atRef} 到输入框引用胶囊（共 ${state.stagedComments.length} 项）`, 2600);
      }
      return synced.ok;
    }

    // 兼容独立 Sidecar 降级模式：复制 @相对路径 + 加入右上角暂存篮
    const copied = await writeTextToClipboard(atRef);

    let stagedAdded = false;
    let stagedFull = false;
    if (existingIdx === -1) {
      if (state.stagedComments.length >= MAX_STAGED_COMMENTS) {
        stagedFull = true;
      } else {
        const entry = normalizeStagedItem({
          kind: 'file-ref',
          file: {
            ...file,
            uri,
            isDir: Boolean(file.isDir),
          },
          locationLabel: file.isDir ? '目录引用' : '文件引用',
          text: file.path && file.path !== label ? `${atRef}\n${file.path}` : atRef,
          comment: '',
        });
        if (entry) {
          state.stagedComments.push(entry);
          saveStagedComments();
          renderStagedCommentsUi();
          stagedAdded = true;
        }
      }
    }

    const btn = $('stagedCommentsBtn');
    if (btn && !btn.classList.contains('is-hidden')) {
      btn.classList.remove('is-pulse');
      void btn.offsetWidth;
      btn.classList.add('is-pulse');
    }

    if (stagedFull) {
      showToast(
        copied
          ? `已复制 ${atRef}（暂存篮已满 ${MAX_STAGED_COMMENTS} 条，请先发送或清理）`
          : `暂存篮已满 ${MAX_STAGED_COMMENTS} 条，请先发送或清理`,
        3200
      );
      return copied;
    }
    if (existingIdx !== -1) {
      showToast(
        copied
          ? `已在暂存篮中，已重新复制 ${atRef}`
          : `该${file.isDir ? '目录' : '文件'}已在右上角暂存篮中`,
        2400
      );
      return true;
    }
    if (stagedAdded) {
      showToast(
        copied
          ? `已加入暂存篮并复制 ${atRef}（可粘贴至输入框或右上角合并发送）`
          : `已加入右上角暂存篮（${state.stagedComments.length} 条）`,
        2800
      );
      return true;
    }
    return copied;
  }

  async function sendFilePathToAgent(file) {
    const loc = file.relPath || file.path;
    await sendToAgent(`请查看文件 \`${loc}\`（路径：\`${file.path}\`）`);
  }

  function pathKey(p) {
    const raw = String(p || '');
    const isWin = /^[a-zA-Z]:[\\/]|^\\\\/.test(raw) || raw.includes('\\');
    const norm = raw.replace(/\\/g, '/');
    return isWin ? norm.toLowerCase() : norm;
  }

  function isPathDismissed(doc) {
    const dismissedMtime = state.dismissedPaths.get(pathKey(doc?.path));
    if (dismissedMtime === undefined) return false;
    return Math.floor(doc?.mtimeMs || 0) <= dismissedMtime;
  }

  function isPreviewTabPath(filePath) {
    return Boolean(state.previewTabPath && filePath && pathKey(state.previewTabPath) === pathKey(filePath));
  }

  function pinPreviewTab(filePath = state.previewTabPath) {
    if (!filePath || !isPreviewTabPath(filePath)) return false;
    state.previewTabPath = '';
    renderProducedStrip();
    if (isOpenTabsPopoverOpen()) renderOpenTabsPopoverList();
    return true;
  }

  function upsertOpenTab(file, { preview = false } = {}) {
    if (!file?.path) return;
    const key = pathKey(file.path);
    const idx = state.openTabs.findIndex((t) => pathKey(t.path) === key);
    if (idx >= 0) {
      state.openTabs[idx] = { ...state.openTabs[idx], ...file };
      if (!preview && isPreviewTabPath(file.path)) {
        state.previewTabPath = '';
      }
      return;
    }

    const visibleProduced = state.producedOnlyDocs
      ? state.producedDocs.filter((d) => d.isDoc)
      : state.producedDocs;
    const alreadyVisibleInProduced = visibleProduced.some(
      (d) => pathKey(d.path) === key && !isPathDismissed(d)
    );
    if (alreadyVisibleInProduced) {
      if (!preview) {
        state.openTabs.push({ ...file });
      }
      return;
    }

    if (preview) {
      if (state.previewTabPath) {
        const prevKey = pathKey(state.previewTabPath);
        state.openTabs = state.openTabs.filter((t) => pathKey(t.path) !== prevKey);
      }
      state.openTabs.push({ ...file });
      state.previewTabPath = file.path;
      return;
    }

    state.openTabs.push({ ...file });
  }

  async function confirmDiscardIfDirty() {
    const ctrl = state.activeController;
    if (!ctrl?.isDirty?.()) return true;
    if (ctrl.flushSave && ctrl.isAutoSave?.()) {
      try {
        await ctrl.flushSave({ silent: true });
      } catch {}
    }
    if (!ctrl.isDirty?.()) return true;
    return await showConfirmModal({
      title: '放弃未保存的修改',
      message: '当前文件有未保存的修改，继续操作将丢失这些更改。',
      detail: '如需保留修改，请先点击「取消」并保存当前文档。',
      confirmText: '放弃修改',
      cancelText: '取消',
      danger: true,
    });
  }

  // ---------- Document Preview Engine ----------
  async function openFilePreview(file, { preserveState = false, skipDirtyCheck = false, preview = false } = {}) {
    if (!file?.path) return;

    if (!skipDirtyCheck && state.activeController?.isDirty?.()) {
      const ok = await confirmDiscardIfDirty();
      if (!ok) return;
    }

    const openSeq = ++state.previewOpenSeq;

    state.dismissedPaths.delete(pathKey(file.path));
    state.hasUserClosedAll = false;
    upsertOpenTab(file, { preview });

    const prevState =
      preserveState && state.activeFile && pathKey(state.activeFile.path) === pathKey(file.path) && state.activeController?.getState
        ? state.activeController.getState()
        : null;

    if (state.activeController?.destroy) {
      try {
        state.activeController.destroy();
      } catch {}
      state.activeController = null;
    }
    if (state.activeCleanup) {
      try {
        state.activeCleanup();
      } catch {}
      state.activeCleanup = null;
    }

    const cleanups = [];
    let cleanedUp = false;
    const runCleanups = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      while (cleanups.length) {
        try {
          cleanups.pop()();
        } catch {}
      }
    };
    state.activeCleanup = runCleanups;

    if (!file.mtimeMs || !file.version) {
      try {
        const stData = await getJson(
          `/api/file/stat?path=${encodeURIComponent(file.path)}&conversationId=${encodeURIComponent(
            state.conversationId || ''
          )}`
        );
        if (openSeq !== state.previewOpenSeq) {
          runCleanups();
          return;
        }
        if (stData?.success && stData.exists) {
          file.mtimeMs = stData.mtimeMs;
          file.size = stData.size;
          file.version = stData.version || '';
          upsertOpenTab(file, { preview: isPreviewTabPath(file.path) });
        }
      } catch {
        if (openSeq !== state.previewOpenSeq) {
          runCleanups();
          return;
        }
      }
    }

    state.activeFile = file;
    state.activeFileSig =
      file.version || (file.mtimeMs ? `${Math.floor(file.mtimeMs)}:${file.size || 0}` : '');

    $('previewHeader').classList.remove('is-hidden');
    $('previewFileIcon').innerHTML = getFileIcon(file, { size: 22 });
    $('previewFileName').textContent = file.name;
    $('previewFilePath').textContent = file.relPath || file.path;
    $('previewFilePath').title = file.path;

    const badge = $('previewEngineBadge');
    badge.classList.add('is-hidden');
    badge.textContent = '';

    const subtoolbar = $('previewSubtoolbar');
    subtoolbar.classList.add('is-hidden');
    subtoolbar.innerHTML = '';

    const stage = $('previewStage');
    stage.innerHTML = '<div class="ws-empty-welcome"><p>正在加载预览...</p></div>';

    const activeTreeKey = pathKey(file.path);
    for (const row of document.querySelectorAll('.ws-tree-row')) {
      row.classList.toggle('is-active', Boolean(activeTreeKey) && pathKey(row.dataset.path) === activeTreeKey);
    }
    syncRefButtonsUi();
    renderProducedStrip();
    // 切换文件后自动把当前激活标签滚动到可视区，避免标签过多时看不到当前项
    const activePill = $('producedList')?.querySelector('.ws-doc-pill.is-active');
    activePill?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });

    const saveFile = async ({
      content,
      encoding = 'utf8',
      baseVersion = null,
      baseMtimeMs = null,
      force = false,
      expectedConflictMtimeMs = null,
      expectedConflictVersion = '',
      silent = false,
    } = {}) => {
      try {
        // 编辑并保存预览标签页时自动固定为常驻标签
        pinPreviewTab(file.path);
        const activeMatches =
          state.activeFile && pathKey(state.activeFile.path) === pathKey(file.path);
        const currentMtime = activeMatches ? state.activeFile.mtimeMs : file.mtimeMs;
        const currentVersion = activeMatches
          ? state.activeFile.version || file.version || ''
          : file.version || '';
        const payload = {
          path: file.path,
          conversationId: state.conversationId,
          workspaceGen: state.workspaceGen,
          content,
          encoding,
          baseMtimeMs: baseMtimeMs ?? currentMtime,
          baseVersion: baseVersion ?? currentVersion,
          force,
        };
        if (force) {
          if (expectedConflictMtimeMs != null) {
            payload.expectedConflictMtimeMs = expectedConflictMtimeMs;
          }
          if (expectedConflictVersion) {
            payload.expectedConflictVersion = expectedConflictVersion;
          }
        }
        const res = await apiFetch('/api/file/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        let resData = null;
        try {
          resData = await res.json();
        } catch {}

        if (res.status === 409 && !force) {
          const conflictMtime = resData?.currentMtimeMs ?? null;
          const conflictVersion = resData?.currentVersion || '';
          const ok = await showConfirmModal({
            title: '文件保存冲突',
            message: '该文件在编辑期间已被外部程序或 AI 更新。',
            detail: '继续覆盖保存将用当前内容替换磁盘上的最新版本。',
            confirmText: '覆盖保存',
            cancelText: '取消',
            danger: true,
          });
          if (ok) {
            return saveFile({
              content,
              encoding,
              baseVersion,
              baseMtimeMs,
              force: true,
              expectedConflictMtimeMs: conflictMtime,
              expectedConflictVersion: conflictVersion,
              silent,
            });
          }
          return { success: false, cancelled: true };
        }

        if (!res.ok || !resData?.success) {
          const errMsg = resData?.error || `HTTP ${res.status}`;
          showToast(`保存失败: ${errMsg}`, 2800);
          return { success: false, error: errMsg };
        }

        file.mtimeMs = resData.mtimeMs;
        file.size = resData.size;
        file.version = resData.version || '';
        if (state.activeFile && pathKey(state.activeFile.path) === pathKey(file.path)) {
          state.activeFile.mtimeMs = resData.mtimeMs;
          state.activeFile.size = resData.size;
          state.activeFile.version = resData.version || '';
          state.activeFileSig =
            resData.version || `${Math.floor(resData.mtimeMs || 0)}:${resData.size || 0}`;
          upsertOpenTab(state.activeFile);
        }
        if (!silent) {
          showToast(`已保存：${file.name}`, 1600);
        }
        return resData;
      } catch (err) {
        const msg = err?.message || String(err);
        showToast(`保存失败: ${msg}`, 2800);
        return { success: false, error: msg };
      }
    };

    const saveAsFile = async ({
      sourcePath = file.path, fileName, content, overwrite = false, autoRename = true,
    } = {}) => {
      try {
        const res = await apiFetch('/api/file/save-as', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourcePath, fileName, content, encoding: 'base64', overwrite, autoRename,
            conversationId: state.conversationId,
            workspaceGen: state.workspaceGen,
          }),
        });
        const result = await res.json().catch(() => null);
        if (!res.ok || !result?.success) {
          const error = result?.error || 'HTTP ' + res.status;
          showToast('另存失败：' + error, 2800);
          return { success: false, error, status: res.status };
        }
        await reloadExpandedDirs().catch(() => {});
        return result;
      } catch (err) {
        const error = err?.message || String(err);
        showToast('另存失败：' + error, 2800);
        return { success: false, error };
      }
    };

    const ctx = {
      file,
      stageEl: stage,
      toolbarEl: subtoolbar,
      capabilities: state.capabilities,
      conversationId: state.conversationId,
      getWorkspaceGen: () => state.workspaceGen,
      prevState,
      showToast,
      isStale: () => openSeq !== state.previewOpenSeq,
      registerCleanup: (fn) => {
        if (typeof fn !== 'function') return;
        if (cleanedUp || openSeq !== state.previewOpenSeq) {
          try {
            fn();
          } catch {}
          return;
        }
        cleanups.push(fn);
      },
      onSaveFile: saveFile,
      onSaveAsFile: saveAsFile,
      onSendToAgent: sendToAgent,
      onConfirm: showConfirmModal,
      onStatusBadge: (label) => {
        if (openSeq !== state.previewOpenSeq) return;
        if (label) {
          badge.textContent = label;
          badge.classList.remove('is-hidden');
        } else {
          badge.classList.add('is-hidden');
        }
      },
      onRenderError: (err) => {
        if (openSeq === state.previewOpenSeq) {
          renderPreviewErrorCard(stage, err, file);
        }
      },
      onQuoteRequest: ({ text, locationLabel }) => {
        openQuoteModal({ text, locationLabel });
      },
    };

    try {
      let ctrl = null;
      if (file.category === 'docx') {
        ctrl = await renderDocxPreview(ctx);
      } else if (file.category === 'xlsx') {
        ctrl = await renderXlsxPreview(ctx);
      } else if (file.category === 'pptx') {
        ctrl = await renderPptxPreview(ctx);
      } else if (file.category === 'pdf') {
        ctrl = await renderPdfPreview(ctx);
      } else if (file.category === 'image' && typeof renderImagePreview === 'function') {
        ctrl = await renderImagePreview(ctx);
      } else if (file.category === 'video' && typeof renderVideoPreview === 'function') {
        ctrl = await renderVideoPreview(ctx);
      } else {
        ctrl = await renderTextOrImagePreview(ctx);
      }

      if (openSeq !== state.previewOpenSeq) {
        try {
          ctrl?.destroy?.();
        } catch {}
        runCleanups();
        return;
      }
      state.activeController = ctrl;
    } catch (err) {
      runCleanups();
      if (openSeq !== state.previewOpenSeq) return;
      renderPreviewErrorCard(stage, err, file);
    }
  }

  function renderPreviewErrorCard(stage, err, file) {
    const msg = String(err?.message || err || '未知错误');
    const missingForCat = getMissingVendorsForCategory(file?.category);
    const missingAny = getMissingFrontendVendors();
    const looksLikeVendorCrash =
      err?.code === 'VENDOR_MISSING' ||
      missingForCat.length > 0 ||
      /reading '(?:renderAsync|convertToHtml|loadAsync|read|parse|sanitize)'/i.test(msg);

    const card = document.createElement('div');
    card.className = 'ws-empty-welcome';

    const hero = document.createElement('div');
    hero.className = 'ws-empty-hero';
    hero.style.color = 'var(--ws-warn)';
    if (WSIcons?.render) hero.innerHTML = WSIcons.render('ui-warn', { size: 36 });

    const title = document.createElement('h3');
    const desc = document.createElement('p');
    card.append(hero, title, desc);

    if (looksLikeVendorCrash) {
      startVendorRecoveryWatcher();
      const missingList = missingForCat.length ? missingForCat : missingAny;
      if (state.backendVendorReady) {
        title.textContent = '需要重载面板以启用文档预览';
        desc.textContent =
          '离线前端库已在磁盘就绪，但当前界面是在依赖补装前打开的。请点击下方「重载面板」或右上角刷新按钮完成加载（无需重启 Antigravity）。';
      } else {
        title.textContent = '缺少离线预览依赖 (node_modules)';
        desc.textContent =
          '检测到插件目录缺少离线前端依赖（常见于通过源码包或第三方市场安装）。请改用官方 Release 离线整合包覆盖安装，或在插件 sidecars/view 目录运行 npm ci 后点击「重载面板」。';
      }

      if (missingList.length > 0) {
        const detail = document.createElement('p');
        detail.className = 'ws-error-detail';
        detail.textContent = `未加载组件：${missingList.map((v) => v.label).join('、')}`;
        card.appendChild(detail);
      }

      const actions = document.createElement('div');
      actions.className = 'ws-error-actions';

      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'ws-btn-primary ws-btn-xs';
      reloadBtn.textContent = '重载面板';
      reloadBtn.addEventListener('click', () => {
        requestPanelReload({ reason: 'error-card' });
      });
      actions.appendChild(reloadBtn);

      if (!state.backendVendorReady) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'ws-btn-ghost ws-btn-xs';
        copyBtn.textContent = '复制修复命令';
        copyBtn.addEventListener('click', () => {
          copyText(buildVendorRepairCommand(), '已复制离线依赖修复命令');
        });
        actions.appendChild(copyBtn);
      }

      if (file?.uri) {
        const nativeBtn = document.createElement('button');
        nativeBtn.type = 'button';
        nativeBtn.className = 'ws-btn-ghost ws-btn-xs';
        nativeBtn.textContent = '原生打开';
        nativeBtn.addEventListener('click', () => openInNativeTab(file));
        actions.appendChild(nativeBtn);
      }

      card.appendChild(actions);
    } else {
      title.textContent = '文档预览失败';
      desc.textContent = msg;
    }

    stage.replaceChildren(card);
  }

  $('previewRefreshBtn').addEventListener('click', async () => {
    global.WSPrismMotion?.triggerRefreshSpin?.($('previewRefreshBtn'));
    if (await reloadIfBackendOrVendorUpdated()) return;
    if (state.activeFile) {
      openFilePreview(state.activeFile, {
        preserveState: true,
        preview: isPreviewTabPath(state.activeFile.path),
      });
    }
  });
  $('previewLocateTreeBtn')?.addEventListener('click', () => {
    if (state.activeFile) revealFileInTree(state.activeFile);
  });
  $('previewOpenNativeBtn').addEventListener('click', () => openInNativeTab(state.activeFile));
  $('previewSendPathBtn').addEventListener('click', () => {
    if (state.activeFile) addFileToInputReference(state.activeFile);
  });

  // ---------- 在工作区文件树中展开并高亮定位目标文件 ----------
  function stripTrailingSlashes(p) {
    return String(p || '').replace(/[\\/]+$/, '');
  }

  function findContainingRoot(filePath) {
    const fk = stripTrailingSlashes(pathKey(filePath));
    if (!fk) return null;
    let best = null;
    for (const r of state.roots) {
      const rk = stripTrailingSlashes(pathKey(r.path));
      if (!rk) continue;
      if (fk === rk || fk.startsWith(`${rk}/`)) {
        if (!best || rk.length > stripTrailingSlashes(pathKey(best.path)).length) {
          best = r;
        }
      }
    }
    return best;
  }

  async function revealFileInTree(file) {
    const targetKey = pathKey(file?.path);
    if (!targetKey) return;

    switchMode('workbench');
    setTreeCollapsed(false);

    const matchedRoot = findContainingRoot(file.path);
    if (!matchedRoot) {
      showToast('该文件不在当前工作区目录树中');
      return;
    }

    if (pathKey(matchedRoot.path) !== pathKey(state.activeRoot)) {
      state.activeRoot = matchedRoot.path;
      state.expandedDirs.clear();
      state.dirCache.clear();
      state.watchRev = 0;
    }

    if (state.searchQuery) {
      $('treeSearchInput').value = '';
      state.searchQuery = '';
      $('treeSearchClearBtn')?.classList.add('is-hidden');
    }

    const rootSlash = stripTrailingSlashes(matchedRoot.path).replace(/\\/g, '/');
    const fileSlash = String(file.path || '').replace(/\\/g, '/');
    const relPart = fileSlash.slice(rootSlash.length).replace(/^\/+/, '');
    const segments = relPart.split('/').filter(Boolean);
    if (!segments.length) return;

    const dirSegments = segments.slice(0, -1);
    const targetFileName = segments[segments.length - 1];
    const isWinPath = /^[a-zA-Z]:[\\/]|^\\\\/.test(matchedRoot.path);
    const segKey = (s) => (isWinPath ? String(s || '').toLowerCase() : String(s || ''));

    // 逐级展开目标文件所在的所有父目录；遇到被忽略目录隐藏时自动放开一次重试
    let retriedWithIgnored = false;
    while (true) {
      let currentDir = state.activeRoot;
      if (!state.dirCache.has(currentDir)) {
        await fetchDir(currentDir);
      }
      let missingPotentiallyIgnored = false;
      for (const seg of dirSegments) {
        const children = state.dirCache.get(currentDir) || [];
        const dirItem = children.find((it) => it.isDir && segKey(it.name) === segKey(seg));
        if (!dirItem) {
          missingPotentiallyIgnored = true;
          break;
        }
        state.expandedDirs.add(dirItem.path);
        currentDir = dirItem.path;
        if (!state.dirCache.has(currentDir)) {
          await fetchDir(currentDir);
        }
      }
      if (!missingPotentiallyIgnored) {
        const finalItems = state.dirCache.get(currentDir) || [];
        const fileFound = finalItems.some(
          (it) => pathKey(it.path) === targetKey || (!it.isDir && segKey(it.name) === segKey(targetFileName))
        );
        if (!fileFound) missingPotentiallyIgnored = true;
      }
      if (missingPotentiallyIgnored && !state.showIgnored && !retriedWithIgnored) {
        retriedWithIgnored = true;
        state.showIgnored = true;
        $('toggleIgnoredBtn')?.classList.add('is-active');
        state.dirCache.clear();
        continue;
      }
      break;
    }

    await renderTree();
    const targetRow = Array.from($('treeContainer').querySelectorAll('.ws-tree-row')).find(
      (r) => pathKey(r.dataset.path) === targetKey
    );
    if (!targetRow) {
      showToast('未在工作区目录树中找到该文件');
      return;
    }
    targetRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
    targetRow.classList.remove('is-located-flash');
    void targetRow.offsetWidth;
    targetRow.classList.add('is-located-flash');
    setTimeout(() => targetRow.classList.remove('is-located-flash'), 1600);
    showToast(`已在文件树中定位：${file.name}`, 1800);
  }

  // ---------- Quote Selection & Composer ----------
  const quoteFab = $('quoteFab');
  let selectedQuoteText = '';

  function hideQuoteFab() {
    if (isMotionOverlayOpen(quoteFab)) motionClose(quoteFab);
  }

  function checkPreviewSelection() {
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.isContentEditable)) {
      hideQuoteFab();
      return;
    }
    const stage = $('previewStage');
    const sel = global.getSelection();
    if (!sel || sel.isCollapsed || !state.activeFile) {
      hideQuoteFab();
      return;
    }
    const text = sel.toString().trim();
    if (!text || !stage.contains(sel.anchorNode)) {
      hideQuoteFab();
      return;
    }
    selectedQuoteText = text.slice(0, 3000);
    try {
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const x = Math.min(Math.max(rect.left + rect.width / 2 - 55, 10), global.innerWidth - 130);
      const y = Math.max(rect.top - 36, 46);
      quoteFab.style.left = `${x}px`;
      quoteFab.style.top = `${y}px`;
      if (!isMotionOverlayOpen(quoteFab)) motionOpen(quoteFab);
    } catch {
      hideQuoteFab();
    }
  }

  document.addEventListener('mouseup', () => setTimeout(checkPreviewSelection, 10));
  document.addEventListener('keyup', () => setTimeout(checkPreviewSelection, 10));

  function openQuoteModal({ text, locationLabel = '' }) {
    if (!state.activeFile || !text) return;
    closeStagedPopover();
    motionClose(quoteFab);
    state.pendingQuote = { file: state.activeFile, text, locationLabel };
    const loc = locationLabel ? ` (${locationLabel})` : '';
    $('quoteSourceMeta').textContent = `来源：${state.activeFile.relPath || state.activeFile.name}${loc}`;
    $('quoteExcerptBox').textContent = text;
    $('quoteCommentInput').value = '';
    motionOpen($('quoteModal'));
    $('quoteCommentInput').focus();
  }

  $('quoteFabBtn').addEventListener('click', () => {
    if (selectedQuoteText) openQuoteModal({ text: selectedQuoteText });
  });

  $('quoteModalClose').addEventListener('click', () => motionClose($('quoteModal')));
  $('quoteModal').addEventListener('click', (e) => {
    if (e.target === $('quoteModal')) motionClose($('quoteModal'));
  });

  $('quoteSendBtn').addEventListener('click', async () => {
    const q = state.pendingQuote;
    if (!q) return;
    const comment = $('quoteCommentInput').value.trim();
    const loc = q.locationLabel ? ` [${q.locationLabel}]` : '';
    const pathLabel = q.file.relPath || q.file.path;
    const quotedBlock = q.text
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
    const message = `引用文档 \`${pathLabel}\`${loc}：\n${quotedBlock}${
      comment ? `\n\n修改/处理意见：${comment}` : '\n\n请针对以上内容提供分析或修改建议。'
    }`;

    motionClose($('quoteModal'));
    await sendToAgent(message);
  });

  // ---------- Staged Document Comments ----------
  function getStagedStorageKey() {
    return `${STAGED_STORAGE_PREFIX}${state.conversationId || 'default'}`;
  }

  function normalizeStagedItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const kind = raw.kind === 'file-ref' ? 'file-ref' : 'quote';
    const rawText = typeof raw.text === 'string' ? raw.text : '';
    if (kind !== 'file-ref' && !rawText.trim()) return null;

    const file = raw.file && typeof raw.file === 'object' ? raw.file : {};
    const asString = (value) => typeof value === 'string' ? value : '';
    const createdAt = Number.isFinite(raw.createdAt) && raw.createdAt > 0 ? raw.createdAt : Date.now();
    const id = asString(raw.id).trim() || global.crypto?.randomUUID?.() ||
      `${createdAt}-${Math.random().toString(36).slice(2)}`;
    const uri = asString(file.uri);
    const fallbackText = `@${asString(file.relPath) || asString(file.name) || asString(file.path)}`;
    return {
      id,
      kind,
      createdAt,
      file: {
        name: asString(file.name),
        path: asString(file.path),
        relPath: asString(file.relPath),
        ext: asString(file.ext),
        category: asString(file.category),
        isDir: Boolean(file.isDir),
        uri: /^file:\/\//i.test(uri) ? uri : '',
      },
      locationLabel: asString(raw.locationLabel),
      text: rawText.trim() ? rawText : fallbackText,
      comment: asString(raw.comment),
    };
  }

  function loadStagedComments() {
    const key = getStagedStorageKey();
    if (key === state.stagedStorageKeyLoaded) return;
    const defaultKey = `${STAGED_STORAGE_PREFIX}default`;
    const fallbackItems = state.stagedStorageKeyLoaded === defaultKey ? state.stagedComments : [];
    let items = [];
    try {
      const stored = JSON.parse(global.localStorage.getItem(key));
      if (Array.isArray(stored)) {
        items = stored.map(normalizeStagedItem).filter(Boolean).slice(0, MAX_STAGED_COMMENTS);
      }
    } catch {}

    state.stagedComments = items;
    state.stagedStorageKeyLoaded = key;
    if (fallbackItems.length) {
      const loadedIds = new Set(items.map((item) => item.id));
      const pending = fallbackItems.filter((item) => !loadedIds.has(item.id));
      const available = MAX_STAGED_COMMENTS - items.length;
      const remaining = pending.slice(available);
      items.push(...pending.slice(0, available));
      // Keep the fallback copy until the conversation queue has been saved.
      if (saveStagedComments() && saveStagedComments(remaining, defaultKey) && remaining.length) {
        showToast(`当前对话已暂存 ${MAX_STAGED_COMMENTS} 条，另有 ${remaining.length} 条保留在默认暂存篮`);
      }
    }
    renderStagedCommentsUi();
  }

  function saveStagedComments(items = state.stagedComments, key = getStagedStorageKey()) {
    try {
      if (items.length) global.localStorage.setItem(key, JSON.stringify(items));
      else global.localStorage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }

  function formatStagedCommentsMessage(items, overallNote = '') {
    const allFileRefs = items.length > 0 && items.every((item) => item.kind === 'file-ref');
    const hasFileRefs = items.some((item) => item.kind === 'file-ref');
    const header = allFileRefs
      ? `请结合以下 ${items.length} 个引用文件处理：`
      : hasFileRefs
        ? `请处理以下 ${items.length} 条文档引用与批注：`
        : `请处理以下 ${items.length} 条文档批注：`;
    const note = overallNote.trim();
    const noteLine = note ? `\n整体要求：${note}` : '';
    const blocks = items.map((item, idx) => {
      const pathLabel = item.file.relPath || item.file.path || item.file.name || '未知文档';
      if (item.kind === 'file-ref') {
        const absHint = item.file.path && item.file.path !== pathLabel ? `（路径：\`${item.file.path}\`）` : '';
        const comment = item.comment.trim();
        const commentLine = comment ? `\n- 说明：${comment}` : '';
        return `### ${idx + 1}. \`@${pathLabel}\`${absHint}${commentLine}`;
      }
      const loc = item.locationLabel ? ` [${item.locationLabel}]` : '';
      const quoted = item.text.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
      const comment = item.comment.trim() || '请参考此引用片段';
      return `### ${idx + 1}. \`${pathLabel}\`${loc}\n${quoted}\n- 批注：${comment}`;
    });
    return `${header}${noteLine}\n\n${blocks.join('\n\n')}`;
  }

  let stagedClearArmed = false;
  let stagedClearConfirmTimer = null;

  function resetStagedClearConfirm() {
    if (stagedClearConfirmTimer) {
      clearTimeout(stagedClearConfirmTimer);
      stagedClearConfirmTimer = null;
    }
    stagedClearArmed = false;
    const clearBtn = $('stagedCommentsClearBtn');
    if (clearBtn) {
      clearBtn.textContent = '清空';
      clearBtn.classList.remove('is-confirming');
    }
  }

  let lastRenderedStagedCount = null;

  function renderStagedCommentsUi() {
    const n = state.stagedComments.length;
    if (n <= 1) resetStagedClearConfirm();
    const btn = $('stagedCommentsBtn');
    btn.classList.toggle('is-hidden', n === 0);
    btn.setAttribute('aria-label', `${canMountInputPills() ? '输入框引用' : '待发批注'}（${n} 条）`);
    $('stagedCommentsCount').textContent = String(n);
    $('stagedCommentsTitleCount').textContent = String(n);
    syncRefButtonsUi();
    if (lastRenderedStagedCount !== null && n !== lastRenderedStagedCount && n > 0) {
      global.WSPrismMotion?.popBadge?.($('stagedCommentsCount'));
      global.WSPrismMotion?.popBadge?.($('stagedCommentsTitleCount'));
    }
    lastRenderedStagedCount = n;
    $('stagedCommentsSendText').textContent = n > 0 ? `合并发给 AI (${n})` : '合并发给 AI';
    $('stagedCommentsClearBtn').disabled = n === 0;
    $('stagedCommentsCopyBtn').disabled = n === 0;
    $('stagedCommentsSendBtn').disabled = n === 0 || state.stagedSending;

    const list = $('stagedCommentsList');
    list.replaceChildren();
    if (n === 0) {
      const empty = document.createElement('p');
      empty.className = 'ws-staged-empty';
      empty.textContent = '暂无待发批注，请在预览区划词或选表后点击「暂存为批注」。';
      list.appendChild(empty);
      return;
    }

    state.stagedComments.forEach((item, index) => {
      const card = document.createElement('div');
      card.className = 'ws-staged-card';
      const head = document.createElement('div');
      head.className = 'ws-staged-card-head';
      const number = document.createElement('span');
      number.className = 'ws-staged-index';
      number.textContent = `#${index + 1}`;

      const source = document.createElement('button');
      source.className = 'ws-staged-source';
      source.type = 'button';
      const location = item.locationLabel ? ` (${item.locationLabel})` : '';
      source.textContent = `${item.file.relPath || item.file.name || '文档'}${location}`;
      source.title = source.textContent;
      source.disabled = !item.file.path;
      source.addEventListener('click', () => {
        closeStagedPopover();
        if (state.mode !== 'workbench') switchMode('workbench');
        if (item.file.isDir) {
          state.expandedDirs.add(item.file.path);
          expandAncestorsForPath(item.file.path);
          setTreeCollapsed(false);
          reloadExpandedDirs();
        } else {
          openFilePreview({ ...item.file });
        }
      });

      const remove = document.createElement('button');
      remove.className = 'ws-staged-delete';
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', '删除此条批注');
      remove.addEventListener('click', () => {
        state.stagedComments = state.stagedComments.filter((entry) => entry.id !== item.id);
        saveStagedComments();
        renderStagedCommentsUi();
        void syncInputContextPills();
        if (!state.stagedComments.length) closeStagedPopover();
      });
      head.append(number, source, remove);

      const excerpt = document.createElement('pre');
      excerpt.className = 'ws-staged-excerpt';
      excerpt.textContent = item.text;
      const input = document.createElement('textarea');
      input.className = 'ws-staged-comment-input';
      input.rows = item.kind === 'file-ref' ? 1 : 2;
      input.value = item.comment;
      input.placeholder = item.kind === 'file-ref' ? '可选：针对此文件/目录的具体说明...' : '修改意见或说明...';
      input.setAttribute('aria-label', `第 ${index + 1} 条批注`);
      input.addEventListener('input', () => {
        item.comment = input.value;
        saveStagedComments();
        if (canMountInputPills()) {
          if (mcpCommentDebounce) clearTimeout(mcpCommentDebounce);
          mcpCommentDebounce = setTimeout(() => {
            void syncInputContextPills({ silent: true });
          }, 260);
        }
      });
      card.append(head, excerpt, input);
      list.appendChild(card);
    });
  }

  function openStagedPopover() {
    if (!state.stagedComments.length) return;
    closeOpenTabsPopover();
    closeAppearancePopover();
    motionClose($('treeContextMenu'));
    motionClose($('tabContextMenu'));
    state.stagedPopoverOpen = true;
    motionOpen($('stagedCommentsPopover'));
    const btn = $('stagedCommentsBtn');
    btn.setAttribute('aria-expanded', 'true');
    btn.classList.add('is-active');
    $('stagedCommentsCloseBtn').focus();
  }

  function closeStagedPopover({ restoreFocus = false } = {}) {
    resetStagedClearConfirm();
    if (!state.stagedPopoverOpen) return;
    state.stagedPopoverOpen = false;
    motionClose($('stagedCommentsPopover'));
    const btn = $('stagedCommentsBtn');
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('is-active');
    if (restoreFocus && !btn.classList.contains('is-hidden')) btn.focus();
  }

  $('quoteCommentBtn').addEventListener('click', () => {
    const q = state.pendingQuote;
    if (!q) return;
    if (state.stagedComments.length >= MAX_STAGED_COMMENTS) {
      showToast(`最多暂存 ${MAX_STAGED_COMMENTS} 条批注，请先发送或清理后再添加`);
      return;
    }
    const comment = $('quoteCommentInput').value.trim() || '请参考此引用片段';
    const item = normalizeStagedItem({ ...q, comment });
    if (!item) {
      showToast('请选择要引用的文档内容');
      return;
    }
    state.stagedComments.push(item);
    saveStagedComments();
    state.pendingQuote = null;
    motionClose($('quoteModal'));
    renderStagedCommentsUi();
    void syncInputContextPills();
    const btn = $('stagedCommentsBtn');
    btn.classList.remove('is-pulse');
    void btn.offsetWidth;
    btn.classList.add('is-pulse');
    btn.focus();
    showToast(
      canMountInputPills()
        ? `已挂载第 ${state.stagedComments.length} 条引用到输入框胶囊`
        : `已暂存第 ${state.stagedComments.length} 条批注（点击右上角「待发批注」查看或合并发送）`
    );
  });

  $('stagedCommentsBtn').addEventListener('click', () => {
    if (state.stagedPopoverOpen) closeStagedPopover({ restoreFocus: true });
    else openStagedPopover();
  });
  $('stagedCommentsCloseBtn').addEventListener('click', () => closeStagedPopover({ restoreFocus: true }));

  $('stagedCommentsClearBtn').addEventListener('click', () => {
    const n = state.stagedComments.length;
    if (!n) return;
    if (n > 1 && !stagedClearArmed) {
      stagedClearArmed = true;
      const clearBtn = $('stagedCommentsClearBtn');
      clearBtn.textContent = '确认清空?';
      clearBtn.classList.add('is-confirming');
      stagedClearConfirmTimer = setTimeout(resetStagedClearConfirm, 3000);
      return;
    }
    resetStagedClearConfirm();
    state.stagedComments = [];
    saveStagedComments();
    renderStagedCommentsUi();
    void syncInputContextPills();
    closeStagedPopover();
    showToast(canMountInputPills() ? '已清空输入框引用胶囊' : '已清空待发批注');
  });

  $('stagedCommentsCopyBtn').addEventListener('click', () => {
    if (!state.stagedComments.length) return;
    const message = formatStagedCommentsMessage(state.stagedComments, $('stagedCommentsNote').value);
    return copyText(message, '已复制全部批注到剪贴板');
  });

  $('stagedCommentsSendBtn').addEventListener('click', async (e) => {
    if (!state.stagedComments.length || state.stagedSending) return;
    const btn = e.currentTarget;
    const noteInput = $('stagedCommentsNote');
    const note = noteInput.value;
    const message = formatStagedCommentsMessage(state.stagedComments, note);
    const sentComments = new Map(state.stagedComments.map((item) => [item.id, item.comment]));
    state.stagedSending = true;
    btn.disabled = true;
    const ok = await sendToAgent(message);
    state.stagedSending = false;
    if (!ok) {
      btn.disabled = state.stagedComments.length === 0;
      return;
    }

    // Preserve comments added or edited while the send was in flight.
    state.stagedComments = state.stagedComments.filter((item) => sentComments.get(item.id) !== item.comment);
    if (noteInput.value === note) noteInput.value = '';
    saveStagedComments();
    renderStagedCommentsUi();
    void syncInputContextPills({ silent: true });
    closeStagedPopover();
  });

  // ---------- Open Documents Tab Strip & Polling ----------
  function getVisibleTabDocs() {
    const filteredProduced = state.producedOnlyDocs
      ? state.producedDocs.filter((d) => d.isDoc)
      : state.producedDocs;
    const producedByKey = new Map();
    for (const d of filteredProduced) {
      producedByKey.set(pathKey(d.path), d);
    }

    const merged = [];
    const seenKeys = new Set();

    for (const tab of state.openTabs) {
      const k = pathKey(tab.path);
      if (seenKeys.has(k) || isPathDismissed(tab)) continue;
      const latestProduced = producedByKey.get(k);
      const item = latestProduced
        ? {
            ...latestProduced,
            ...tab,
            mtimeMs: Math.max(tab.mtimeMs || 0, latestProduced.mtimeMs || 0),
            size: latestProduced.size ?? tab.size,
          }
        : tab;
      seenKeys.add(k);
      merged.push(item);
    }

    for (const doc of filteredProduced) {
      const k = pathKey(doc.path);
      if (seenKeys.has(k) || isPathDismissed(doc)) continue;
      seenKeys.add(k);
      merged.push(doc);
    }

    // 始终将唯一的预览 Tab 排在标签栏最后一位
    if (state.previewTabPath) {
      const previewKey = pathKey(state.previewTabPath);
      const previewIdx = merged.findIndex((d) => pathKey(d.path) === previewKey);
      if (previewIdx >= 0 && previewIdx !== merged.length - 1) {
        const [previewDoc] = merged.splice(previewIdx, 1);
        merged.push(previewDoc);
      }
    }

    return merged;
  }

  function closePreviewToEmpty() {
    ++state.previewOpenSeq;
    if (state.activeController?.destroy) {
      try {
        state.activeController.destroy();
      } catch {}
      state.activeController = null;
    }
    if (state.activeCleanup) {
      try {
        state.activeCleanup();
      } catch {}
      state.activeCleanup = null;
    }
    state.activeFile = null;
    state.activeFileSig = '';
    state.hasUserClosedAll = true;

    $('previewHeader').classList.add('is-hidden');
    $('previewEngineBadge').classList.add('is-hidden');
    $('previewEngineBadge').textContent = '';
    $('previewSubtoolbar').classList.add('is-hidden');
    $('previewSubtoolbar').innerHTML = '';
    motionClose(quoteFab);

    for (const row of document.querySelectorAll('.ws-tree-row')) {
      row.classList.remove('is-active');
    }

    const stage = $('previewStage');
    stage.innerHTML = `
      <div id="previewEmptyState" class="ws-empty-welcome">
        <div class="ws-empty-hero" data-ws-icon="hero-workspace" data-size="52"></div>
        <h3>Sidecar View 三合一工作台</h3>
        <p>从左侧文件树或上方文档标签栏点击任意文件即可实时高保真预览：<br>Word (<code>.docx</code>) · Excel (<code>.xlsx/.xls/.csv</code>) · PPT (<code>.pptx</code>) · PDF · Markdown · 图片 · 视频 (<code>.mp4</code>) · 代码</p>
        <div id="welcomeRecentDocs" class="ws-welcome-recents"></div>
      </div>
    `;
    if (global.WSIcons?.hydrate) {
      global.WSIcons.hydrate($('previewEmptyState'));
    }
    const rootItems = state.activeRoot ? state.dirCache.get(state.activeRoot) || [] : [];
    renderWelcomeRecents(rootItems);
  }

  function getDismissMtime(doc) {
    const key = pathKey(doc?.path);
    const matchingProduced = key
      ? state.producedDocs.find((p) => pathKey(p.path) === key)
      : null;
    const mtime = Math.max(
      Math.floor(doc?.mtimeMs || 0),
      Math.floor(matchingProduced?.mtimeMs || 0)
    );
    return mtime > 0 ? mtime : Math.floor(Date.now());
  }

  async function closeTab(doc) {
    if (!doc?.path) return;
    const key = pathKey(doc.path);
    const visibleBefore = getVisibleTabDocs();
    const closedIdx = visibleBefore.findIndex((d) => pathKey(d.path) === key);
    const wasActive = pathKey(state.activeFile?.path) === key;

    if (wasActive && state.activeController?.isDirty?.()) {
      const ok = await confirmDiscardIfDirty();
      if (!ok) return;
    }

    state.dismissedPaths.set(key, getDismissMtime(doc));
    state.openTabs = state.openTabs.filter((t) => pathKey(t.path) !== key);
    if (isPreviewTabPath(doc.path)) {
      state.previewTabPath = '';
    }

    const remaining = getVisibleTabDocs();
    if (wasActive) {
      if (remaining.length > 0) {
        const nextIdx = Math.min(closedIdx >= 0 ? closedIdx : 0, remaining.length - 1);
        const nextDoc = remaining[nextIdx];
        state.seenProducedPaths.add(nextDoc.path);
        openFilePreview(nextDoc, { skipDirtyCheck: true, preview: isPreviewTabPath(nextDoc.path) });
        return;
      }
      closePreviewToEmpty();
    }
    renderProducedStrip();
  }

  let closeAllInFlight = false;
  async function closeAllTabs({ skipDirtyCheck = false } = {}) {
    if (closeAllInFlight) return;
    const initialDocs = getVisibleTabDocs();
    if (!initialDocs.length && !state.activeFile) return;

    closeAllInFlight = true;
    try {
      if (!skipDirtyCheck && state.activeController?.isDirty?.()) {
        const ok = await confirmDiscardIfDirty();
        if (!ok) return;
      }

      const docsToClose = getVisibleTabDocs();
      const closedKeys = new Set();
      for (const doc of docsToClose) {
        const key = pathKey(doc?.path);
        if (!key) continue;
        state.dismissedPaths.set(key, getDismissMtime(doc));
        closedKeys.add(key);
      }
      if (state.activeFile?.path) {
        const activeKey = pathKey(state.activeFile.path);
        if (activeKey) {
          state.dismissedPaths.set(activeKey, getDismissMtime(state.activeFile));
          closedKeys.add(activeKey);
        }
      }

      state.openTabs = [];
      state.previewTabPath = '';

      if (state.activeFile) {
        closePreviewToEmpty();
      } else {
        state.hasUserClosedAll = true;
      }

      renderProducedStrip();
      if (closedKeys.size > 0) {
        showToast(`已关闭 ${closedKeys.size} 个标签页`, 1800);
      }
    } finally {
      closeAllInFlight = false;
    }
  }

  // 批量关闭除指定标签之外的所有已打开标签
  async function closeOtherTabs(keepDoc) {
    if (closeAllInFlight || !keepDoc?.path) return;
    const keepKey = pathKey(keepDoc.path);
    const docsBefore = getVisibleTabDocs();
    const othersBefore = docsBefore.filter((d) => pathKey(d.path) !== keepKey);
    if (!othersBefore.length) return;

    const activeKey = pathKey(state.activeFile?.path);
    const activeWillClose = Boolean(activeKey) && activeKey !== keepKey;

    closeAllInFlight = true;
    try {
      if (activeWillClose && state.activeController?.isDirty?.()) {
        const ok = await confirmDiscardIfDirty();
        if (!ok) return;
      }

      const docsNow = getVisibleTabDocs();
      const toClose = docsNow.filter((d) => pathKey(d.path) !== keepKey);
      const closedKeys = new Set();
      for (const d of toClose) {
        const k = pathKey(d?.path);
        if (!k) continue;
        state.dismissedPaths.set(k, getDismissMtime(d));
        closedKeys.add(k);
      }

      state.dismissedPaths.delete(keepKey);
      state.openTabs = state.openTabs.filter((t) => pathKey(t.path) === keepKey);
      if (state.previewTabPath && pathKey(state.previewTabPath) !== keepKey) {
        state.previewTabPath = '';
      }

      renderProducedStrip();
      if (activeWillClose || !state.activeFile) {
        state.seenProducedPaths.add(keepDoc.path);
        await openFilePreview(keepDoc, { skipDirtyCheck: true, preview: isPreviewTabPath(keepDoc.path) });
      }
      if (closedKeys.size > 0) {
        showToast(`已关闭其他 ${closedKeys.size} 个标签页`, 1800);
      }
    } finally {
      closeAllInFlight = false;
    }
  }

  // 批量关闭指定标签右侧的所有标签
  async function closeRightTabs(anchorDoc) {
    if (closeAllInFlight || !anchorDoc?.path) return;
    const anchorKey = pathKey(anchorDoc.path);
    const docsBefore = getVisibleTabDocs();
    const anchorIdx = docsBefore.findIndex((d) => pathKey(d.path) === anchorKey);
    if (anchorIdx < 0 || anchorIdx >= docsBefore.length - 1) return;

    const rightKeysBefore = new Set(docsBefore.slice(anchorIdx + 1).map((d) => pathKey(d.path)));
    const activeKey = pathKey(state.activeFile?.path);
    const activeWillClose = Boolean(activeKey) && rightKeysBefore.has(activeKey);

    closeAllInFlight = true;
    try {
      if (activeWillClose && state.activeController?.isDirty?.()) {
        const ok = await confirmDiscardIfDirty();
        if (!ok) return;
      }

      const docsNow = getVisibleTabDocs();
      const anchorIdxNow = docsNow.findIndex((d) => pathKey(d.path) === anchorKey);
      if (anchorIdxNow < 0 || anchorIdxNow >= docsNow.length - 1) return;

      const toClose = docsNow.slice(anchorIdxNow + 1);
      const closedKeys = new Set();
      for (const d of toClose) {
        const k = pathKey(d?.path);
        if (!k) continue;
        state.dismissedPaths.set(k, getDismissMtime(d));
        closedKeys.add(k);
      }

      state.openTabs = state.openTabs.filter((t) => !closedKeys.has(pathKey(t.path)));
      if (state.previewTabPath && closedKeys.has(pathKey(state.previewTabPath))) {
        state.previewTabPath = '';
      }

      renderProducedStrip();
      if (activeWillClose) {
        state.seenProducedPaths.add(anchorDoc.path);
        await openFilePreview(anchorDoc, { skipDirtyCheck: true, preview: isPreviewTabPath(anchorDoc.path) });
      }
      if (closedKeys.size > 0) {
        showToast(`已关闭右侧 ${closedKeys.size} 个标签页`, 1800);
      }
    } finally {
      closeAllInFlight = false;
    }
  }

  // ---------- 已打开标签页速查下拉面板 & 标签右键菜单 ----------
  function isOpenTabsPopoverOpen() {
    return isMotionOverlayOpen($('openTabsPopover'));
  }

  function closeOpenTabsPopover() {
    motionClose($('openTabsPopover'));
    $('openTabsPickerBtn')?.setAttribute('aria-expanded', 'false');
  }

  function renderOpenTabsPopoverList() {
    const listEl = $('openTabsPopoverList');
    if (!listEl) return;
    const docs = getVisibleTabDocs();
    const q = String(state.openTabsFilterQuery || '').trim().toLowerCase();
    const filtered = q
      ? docs.filter((d) => {
          const hay = `${d.name || ''} ${d.relPath || ''} ${d.path || ''}`.toLowerCase();
          return hay.includes(q);
        })
      : docs;

    listEl.innerHTML = '';
    if (!filtered.length) {
      listEl.innerHTML = `<div class="ws-tabs-popover-empty">${
        docs.length ? '没有匹配筛选条件的已打开标签' : '暂无已打开的标签'
      }</div>`;
      return;
    }

    const activeKey = pathKey(state.activeFile?.path);
    const closeSvg = WSIcons?.render ? WSIcons.render('ui-close', { size: 11 }) : '&times;';

    for (const doc of filtered) {
      const isActive = Boolean(activeKey) && activeKey === pathKey(doc.path);
      const isPreview = isPreviewTabPath(doc.path);
      const row = document.createElement('div');
      row.className = `ws-tabs-popover-item ${isActive ? 'is-active' : ''} ${isPreview ? 'is-preview' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', isActive ? 'true' : 'false');
      row.tabIndex = 0;
      row.title = doc.path || doc.relPath || doc.name;

      const ic = document.createElement('span');
      ic.className = 'ws-pill-icon';
      ic.innerHTML = getFileIcon(doc, { size: 16 });

      const meta = document.createElement('div');
      meta.className = 'ws-tabs-popover-meta';
      const nameEl = document.createElement('span');
      nameEl.className = 'ws-tabs-popover-name';
      nameEl.textContent = doc.name;
      const pathEl = document.createElement('span');
      pathEl.className = 'ws-tabs-popover-path';
      pathEl.textContent = doc.relPath || doc.path || '';
      meta.append(nameEl, pathEl);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ws-tabs-popover-close';
      closeBtn.title = `关闭 ${doc.name}`;
      closeBtn.setAttribute('aria-label', `关闭 ${doc.name}`);
      closeBtn.innerHTML = closeSvg;
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(doc);
      });

      const openDoc = () => {
        state.seenProducedPaths.add(doc.path);
        closeOpenTabsPopover();
        switchMode('workbench');
        if (pathKey(state.activeFile?.path) !== pathKey(doc.path)) {
          openFilePreview(doc, { preview: isPreviewTabPath(doc.path) });
        }
      };
      row.addEventListener('click', openDoc);
      row.addEventListener('keydown', (e) => {
        if (e.target.closest('.ws-tabs-popover-close')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDoc();
        }
      });

      row.append(ic, meta, closeBtn);
      listEl.appendChild(row);
    }
  }

  function toggleOpenTabsPopover() {
    const pop = $('openTabsPopover');
    const btn = $('openTabsPickerBtn');
    if (!pop || !btn) return;
    if (isOpenTabsPopoverOpen()) {
      closeOpenTabsPopover();
      return;
    }
    const docs = getVisibleTabDocs();
    if (!docs.length) return;
    closeStagedPopover();
    closeAppearancePopover();
    motionClose($('treeContextMenu'));
    motionClose($('tabContextMenu'));
    state.openTabsFilterQuery = '';
    const inputEl = $('openTabsFilterInput');
    if (inputEl) inputEl.value = '';
    motionOpen(pop);
    btn.setAttribute('aria-expanded', 'true');
    renderOpenTabsPopoverList();
    inputEl?.focus();
  }

  function showTabContextMenu(x, y, doc) {
    if (!doc?.path) return;
    const menu = $('tabContextMenu');
    if (!menu) return;
    motionClose($('treeContextMenu'));
    closeOpenTabsPopover();
    closeStagedPopover();
    closeAppearancePopover();

    state.tabContextTarget = doc;
    const docs = getVisibleTabDocs();
    const docKey = pathKey(doc.path);
    const idx = docs.findIndex((d) => pathKey(d.path) === docKey);

    const btnOthers = menu.querySelector('[data-tab-action="close-others"]');
    const btnRight = menu.querySelector('[data-tab-action="close-right"]');
    const btnAll = menu.querySelector('[data-tab-action="close-all"]');
    if (btnOthers) btnOthers.disabled = docs.length <= 1;
    if (btnRight) btnRight.disabled = idx < 0 || idx >= docs.length - 1;
    if (btnAll) btnAll.disabled = docs.length === 0;

    motionOpen(menu);
    const mw = menu.offsetWidth || 195;
    const mh = menu.offsetHeight || 210;
    const maxX = Math.max(6, global.innerWidth - mw - 6);
    const maxY = Math.max(6, global.innerHeight - mh - 6);
    menu.style.left = `${Math.max(6, Math.min(x, maxX))}px`;
    menu.style.top = `${Math.max(6, Math.min(y, maxY))}px`;
  }

  $('tabContextMenu')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-tab-action]');
    if (!btn || btn.disabled || !state.tabContextTarget) return;
    const doc = state.tabContextTarget;
    const act = btn.dataset.tabAction;
    motionClose($('tabContextMenu'));
    if (act === 'locate-tree') {
      await revealFileInTree(doc);
    } else if (act === 'close-self') {
      await closeTab(doc);
    } else if (act === 'close-others') {
      await closeOtherTabs(doc);
    } else if (act === 'close-right') {
      await closeRightTabs(doc);
    } else if (act === 'close-all') {
      await closeAllTabs();
    }
  });

  function renderProducedStrip() {
    const listEl = $('producedList');
    const docs = getVisibleTabDocs();
    const hasTabs = docs.length > 0;

    const pickerBtn = $('openTabsPickerBtn');
    const countEl = $('openTabsCountText');
    if (pickerBtn) {
      pickerBtn.classList.toggle('is-hidden', !hasTabs);
      if (countEl) countEl.textContent = String(docs.length);
      pickerBtn.title = hasTabs
        ? `速查全部 ${docs.length} 个已打开标签页`
        : '搜索与快速切换已打开的标签页';
      if (!hasTabs) closeOpenTabsPopover();
    }
    if (isOpenTabsPopoverOpen()) {
      renderOpenTabsPopoverList();
    }

    const closeAllWrap = $('closeAllTabsWrap');
    const closeAllBtn = $('closeAllTabsBtn');
    const keepForDone = Boolean(closeAllHoldCtrl?.isDone?.());
    const showCloseAll = hasTabs || keepForDone;
    closeAllWrap?.classList.toggle('is-hidden', !showCloseAll);
    if (closeAllBtn) {
      closeAllBtn.classList.toggle('is-hidden', !showCloseAll);
      closeAllBtn.disabled = !showCloseAll;
      closeAllBtn.title = hasTabs
        ? `长按关闭当前 ${docs.length} 个已打开标签页`
        : '长按关闭所有已打开的标签页';
    }
    if (!showCloseAll) closeAllHoldCtrl?.cancel?.();

    listEl.innerHTML = '';
    if (!docs.length) {
      const hasHiddenNonDocProduced =
        state.producedOnlyDocs &&
        state.producedDocs.some((d) => !d.isDoc && !isPathDismissed(d));
      listEl.innerHTML = `<span class="ws-produced-empty">${
        hasHiddenNonDocProduced ? '当前无文档标签（可点右侧查看全部文件）' : '暂无打开的文档'
      }</span>`;
      return;
    }

    const activeKey = pathKey(state.activeFile?.path);
    const closeSvg = WSIcons?.render ? WSIcons.render('ui-close', { size: 11 }) : '&times;';

    for (const doc of docs) {
      const docKey = pathKey(doc.path);
      const isActive = Boolean(activeKey) && activeKey === docKey;
      const isPreview = isPreviewTabPath(doc.path);
      const isUnseen = !state.seenProducedPaths.has(doc.path) && !isActive;

      const tab = document.createElement('div');
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
      tab.tabIndex = 0;
      tab.className = `ws-doc-pill ${isActive ? 'is-active' : ''} ${isUnseen ? 'is-new' : ''} ${
        isPreview ? 'is-preview' : ''
      }`;
      tab.title = isPreview
        ? `${doc.relPath || doc.path}（预览标签，双击可固定为新标签）`
        : `${doc.relPath || doc.path} (${doc.sourceTool || '打开的文档'})`;

      const ic = document.createElement('span');
      ic.className = 'ws-pill-icon';
      ic.innerHTML = getFileIcon(doc, { size: 15 });

      const lbl = document.createElement('span');
      lbl.className = 'ws-doc-pill-name';
      lbl.textContent = doc.name;

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ws-tab-close';
      closeBtn.title = `关闭 ${doc.name}`;
      closeBtn.setAttribute('aria-label', `关闭 ${doc.name}`);
      closeBtn.innerHTML = closeSvg;
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(doc);
      });

      const activate = () => {
        state.seenProducedPaths.add(doc.path);
        switchMode('workbench');
        if (pathKey(state.activeFile?.path) !== docKey) {
          openFilePreview(doc, { preview: isPreviewTabPath(doc.path) });
        }
      };
      tab.addEventListener('click', activate);
      tab.addEventListener('dblclick', (e) => {
        if (e.target.closest('.ws-tab-close')) return;
        e.stopPropagation();
        if (pinPreviewTab(doc.path)) {
          showToast(`已固定标签页 ${doc.name}`, 1800);
        }
      });
      tab.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showTabContextMenu(e.clientX, e.clientY, doc);
      });
      tab.addEventListener('auxclick', (e) => {
        if (e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
          closeTab(doc);
        }
      });
      tab.addEventListener('keydown', (e) => {
        if (e.target.closest('.ws-tab-close')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate();
        }
      });

      tab.append(ic, lbl, closeBtn);
      listEl.appendChild(tab);
    }
  }

  $('producedFilterBtn').addEventListener('click', () => {
    state.producedOnlyDocs = !state.producedOnlyDocs;
    $('producedFilterBtn').textContent = state.producedOnlyDocs ? '仅看文档' : '全部文件';
    $('producedFilterBtn').classList.toggle('is-active', !state.producedOnlyDocs);
    renderProducedStrip();
  });

  $('openTabsPickerBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleOpenTabsPopover();
  });

  $('openTabsFilterInput')?.addEventListener('input', (e) => {
    state.openTabsFilterQuery = e.target.value;
    renderOpenTabsPopoverList();
  });

  $('openTabsFilterInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeOpenTabsPopover();
      $('openTabsPickerBtn')?.focus();
    } else if (e.key === 'Enter') {
      const firstItem = $('openTabsPopoverList')?.querySelector('.ws-tabs-popover-item');
      if (firstItem) {
        e.preventDefault();
        firstItem.click();
      }
    }
  });

  const bindHoldConfirm = global.WSModules?.bindHoldConfirm;
  const closeAllHoldCtrl = bindHoldConfirm?.({
    button: $('closeAllTabsBtn'),
    hintEl: $('closeAllHoldHint'),
    duration: 1100,
    tapThreshold: 240,
    hintDuration: 1400,
    doneDuration: 720,
    hintText: '长按以关闭全部',
    doneText: '',
    doneAriaLabel: '已关闭全部标签页',
    async onBeforeConfirm() {
      if (state.activeController?.isDirty?.()) return await confirmDiscardIfDirty();
      return true;
    },
    async onConfirm() {
      await closeAllTabs({ skipDirtyCheck: true });
    },
    onDoneEnd: renderProducedStrip,
  });
  if (!bindHoldConfirm) {
    $('closeAllTabsBtn')?.addEventListener('click', () => closeAllTabs());
  }

  async function pollProducedDocs() {
    try {
      const data = await getJson(
        `/api/doc/produced?conversationId=${encodeURIComponent(state.conversationId || '')}`
      );
      if (!data?.success) return;
      if (!state.conversationId && data.conversationId) {
        state.conversationId = data.conversationId;
        if (state.stagedStorageKeyLoaded !== getStagedStorageKey()) loadStagedComments();
      }
      const nextDocs = data.docs || [];
      const wasEmpty = state.producedDocs.length === 0;
      state.producedDocs = nextDocs;

      for (const doc of nextDocs) {
        const key = pathKey(doc.path);
        const dismissedMtime = state.dismissedPaths.get(key);
        if (dismissedMtime !== undefined && Math.floor(doc.mtimeMs || 0) > dismissedMtime) {
          state.dismissedPaths.delete(key);
        }
      }

      const activeProduced = nextDocs.filter((d) => !isPathDismissed(d));
      const qs = new URLSearchParams(location.search);
      const hasInitialFile =
        state.hasInitialFileParam || Boolean(qs.get('file') || qs.get('uri') || qs.get('path'));
      if (!state.activeFile && !state.hasUserClosedAll && !hasInitialFile && activeProduced.length > 0) {
        const target = state.producedOnlyDocs
          ? activeProduced.find((d) => d.isDoc)
          : activeProduced.find((d) => d.isDoc) || activeProduced[0];
        if (target) {
          state.seenProducedPaths.add(target.path);
          await openFilePreview(target, { preview: true });
          return;
        }
      }

      if (wasEmpty && nextDocs.length > 0 && state.activeFile) {
        state.seenProducedPaths.add(state.activeFile.path);
      }
      renderProducedStrip();
    } catch {}
  }

  async function pollActiveFileStat() {
    if (state.statPollInFlight || !state.activeFile?.path) return;
    const targetPath = state.activeFile.path;
    const targetSeq = state.previewOpenSeq;
    state.statPollInFlight = true;
    try {
      const data = await getJson(
        `/api/file/stat?path=${encodeURIComponent(targetPath)}&conversationId=${encodeURIComponent(
          state.conversationId || ''
        )}`
      );
      if (
        state.previewOpenSeq !== targetSeq ||
        !state.activeFile ||
        pathKey(state.activeFile.path) !== pathKey(targetPath)
      ) {
        return;
      }
      if (!data?.success || !data.exists) return;
      const nextSig =
        data.version || `${Math.floor(data.mtimeMs || 0)}:${data.size || 0}`;
      if (!state.activeFileSig) {
        state.activeFileSig = nextSig;
        state.activeFile = {
          ...state.activeFile,
          mtimeMs: data.mtimeMs,
          size: data.size,
          version: data.version || '',
        };
        upsertOpenTab(state.activeFile);
        return;
      }
      if (nextSig !== state.activeFileSig) {
        if (state.activeController?.isDirty?.()) {
          state.activeFileSig = nextSig;
          state.activeFile = {
            ...state.activeFile,
            mtimeMs: data.mtimeMs,
            size: data.size,
            version: data.version || state.activeFile.version || '',
          };
          showToast('检测到文件在外部有更新（当前有未保存修改，可手动保存或刷新）', 3200);
          return;
        }
        state.activeFile = {
          ...state.activeFile,
          mtimeMs: data.mtimeMs,
          size: data.size,
          version: data.version || '',
        };
        await openFilePreview(state.activeFile, {
          preserveState: true,
          skipDirtyCheck: true,
          preview: isPreviewTabPath(state.activeFile.path),
        });
        showToast(`已自动刷新：${state.activeFile.name}`);
      }
    } catch {} finally {
      state.statPollInFlight = false;
    }
  }

  async function pollWatchState() {
    if (!state.activeRoot || state.inlineRename) return;
    try {
      const data = await getJson(
        `/api/workspace/watch-state?root=${encodeURIComponent(state.activeRoot)}`
      );
      if (data?.success && Number.isFinite(data.rev)) {
        if (state.watchRev && data.rev !== state.watchRev) {
          await reloadExpandedDirs();
          gitCtrl?.notifyFileChange?.();
        }
        state.watchRev = data.rev;
      }
    } catch {}
  }

  // ---------- Workspace Synchronization ----------
  async function applyWorkspaceUris(uris) {
    const norm = Array.isArray(uris) ? uris : [];
    const nextKey = JSON.stringify(norm);
    if (nextKey === state.lastRegisteredUrisKey) return;
    state.lastRegisteredUrisKey = nextKey;
    const regSeq = ++state.workspaceRegSeq;

    try {
      let res = await postJson('/api/workspace/register', {
        workspaceUris: norm,
        generation: state.workspaceGen,
      });
      if (Number.isFinite(res?.generation)) {
        state.workspaceGen = Math.max(state.workspaceGen, res.generation);
      }
      if (regSeq !== state.workspaceRegSeq) return;
      if (res?.applied === false) {
        res = await postJson('/api/workspace/register', {
          workspaceUris: norm,
          generation: state.workspaceGen,
        });
        if (Number.isFinite(res?.generation)) {
          state.workspaceGen = Math.max(state.workspaceGen, res.generation);
        }
        if (regSeq !== state.workspaceRegSeq) return;
        if (res?.applied === false) {
          state.lastRegisteredUrisKey = null;
          return;
        }
      }

      state.roots = res.roots || [];

      const nextPrimaryRoot = state.roots[0]?.path || '';
      if (!state.roots.some((r) => r.path === state.activeRoot) || state.activeRoot !== nextPrimaryRoot) {
        const prevRoot = state.activeRoot;
        state.activeRoot = nextPrimaryRoot;
        state.expandedDirs.clear();
        state.dirCache.clear();
        state.treeReloadSeq += 1;
        state.treeRenderSeq += 1;
        state.watchRev = 0;
        const treeEl = $('treeContainer');
        if (treeEl && prevRoot && pathKey(prevRoot) !== pathKey(nextPrimaryRoot)) {
          treeEl.innerHTML = '';
        }
        // 切换到新项目后清理属于旧项目的已打开标签，避免点旧标签触发 403
        if (prevRoot && nextPrimaryRoot && pathKey(prevRoot) !== pathKey(nextPrimaryRoot)) {
          const prevPrefix = `${stripTrailingSlashes(pathKey(prevRoot))}/`;
          state.openTabs = state.openTabs.filter((t) => {
            const tk = pathKey(t.path);
            return !(tk === stripTrailingSlashes(pathKey(prevRoot)) || tk.startsWith(prevPrefix));
          });
          if (state.previewTabPath) {
            const pk = pathKey(state.previewTabPath);
            if (pk === stripTrailingSlashes(pathKey(prevRoot)) || pk.startsWith(prevPrefix)) {
              state.previewTabPath = '';
            }
          }
          if (state.activeFile) {
            const ak = pathKey(state.activeFile.path);
            if (ak === stripTrailingSlashes(pathKey(prevRoot)) || ak.startsWith(prevPrefix)) {
              closePreviewToEmpty();
            }
          }
        }
      }

      await reloadExpandedDirs();
      if (regSeq !== state.workspaceRegSeq) return;
      await pollProducedDocs();
      if (regSeq !== state.workspaceRegSeq) return;
      gitCtrl?.onRootsChanged?.();
    } catch (err) {
      if (regSeq === state.workspaceRegSeq) {
        state.lastRegisteredUrisKey = null;
      }
      console.warn('Workspace sync failed:', err);
    }
  }

  let activeWorkspacePollInFlight = false;
  async function adoptRootsList(nextRoots) {
    if (!Array.isArray(nextRoots) || nextRoots.length === 0) return false;
    const nextPrimary = nextRoots[0]?.path || '';
    if (!nextPrimary) return false;
    if (pathKey(nextPrimary) !== pathKey(state.activeRoot) || !state.dirCache.has(state.activeRoot)) {
      await applyWorkspaceUris(nextRoots.map((r) => r.uri || r.path).filter(Boolean));
      return true;
    }
    return false;
  }

  async function pollActiveWorkspace({ force = false } = {}) {
    if (activeWorkspacePollInFlight) return;
    if (!force && document.visibilityState === 'hidden') return;
    activeWorkspacePollInFlight = true;
    try {
      let res = null;
      try {
        res = await getJson(`/api/workspace/active${force ? '?force=1' : ''}`);
      } catch {
        // 兼容尚未重启的旧后端进程（无 /api/workspace/active 时回退读取 /api/health.roots）
        res = await getJson('/api/health');
      }
      if (Number.isFinite(res?.generation)) {
        state.workspaceGen = Math.max(state.workspaceGen, res.generation);
      }
      const nextRoots = Array.isArray(res?.roots) ? res.roots : [];
      const nextConvId = typeof res?.conversationId === 'string' ? res.conversationId.trim() : '';
      if (nextConvId && nextConvId !== state.conversationId) {
        state.conversationId = nextConvId;
        loadStagedComments();
        if (state.mode === 'trajectory') {
          trajectoryCtrl?.refresh?.({ force: true });
        }
      }
      await adoptRootsList(nextRoots);
    } catch (err) {
      if (force) console.warn('Active workspace poll failed:', err);
    } finally {
      activeWorkspacePollInFlight = false;
    }
  }

  $('globalRefreshBtn').addEventListener('click', async () => {
    global.WSPrismMotion?.triggerRefreshSpin?.($('globalRefreshBtn'));
    if (await reloadIfBackendOrVendorUpdated()) return;
    if (global.sidecar?.mcp?.isBridge) {
      await pollActiveWorkspace({ force: true });
    }
    await reloadExpandedDirs();
    await pollProducedDocs();
    if (state.activeFile) {
      await openFilePreview(state.activeFile, {
        preserveState: true,
        preview: isPreviewTabPath(state.activeFile.path),
      });
    }
    if (state.mode === 'trajectory') await trajectoryCtrl.refresh({ force: true });
    if (state.mode === 'git') await gitCtrl?.refresh?.({ force: true });
    else gitCtrl?.refresh?.({ force: false });
    showToast('已刷新工作台');
  });

  // ---------- Update Center ----------
  const ACTIVE_UPDATE_STATES = new Set([
    'checking',
    'downloading',
    'verifying',
    'extracting',
    'backing-up',
    'applying',
    'verifying-install',
    'restarting',
  ]);

  function parseApiErrorMessage(err) {
    const raw = String(err?.message || err || '请求失败');
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.error === 'string' && parsed.error) {
        return parsed.error;
      }
    } catch {}
    return raw;
  }

  function isUpdateJobBusy() {
    return Boolean(
      (state.updateStatus?.job && ACTIVE_UPDATE_STATES.has(state.updateStatus.job.state)) ||
        state.updateReconnectTimer
    );
  }

  function resetUpdateDirtyConfirm() {
    state.updateDirtyConfirmUntil = 0;
    if (state.updateDirtyConfirmTimer) {
      clearTimeout(state.updateDirtyConfirmTimer);
      state.updateDirtyConfirmTimer = null;
    }
  }

  function renderMarkdownSafe(mdText) {
    const raw = String(mdText || '').trim();
    if (!raw) return '<p>暂无更新说明。</p>';
    let html = '';
    if (global.marked?.parse) {
      html = global.marked.parse(raw, { gfm: true, breaks: true });
    } else {
      html = `<pre>${raw.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`;
    }
    if (global.DOMPurify?.sanitize) {
      html = global.DOMPurify.sanitize(html, {
        FORBID_TAGS: ['img', 'iframe', 'object', 'embed', 'form', 'script', 'style'],
      });
    }
    return html;
  }

  function hardenRenderedLinks(container) {
    if (!container) return;
    for (const a of container.querySelectorAll('a')) {
      const href = a.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      } else {
        a.removeAttribute('href');
      }
    }
  }

  function formatAssetSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }

  function formatCheckTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString([], {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  function buildManualUpdateCommand(status) {
    const isWin = /win/i.test(navigator.platform || navigator.userAgent || '');
    if (status?.installMode === 'git') {
      return isWin
        ? 'git -C "$env:USERPROFILE\\.gemini\\config\\plugins\\sidecar-view" pull --ff-only'
        : 'git -C ~/.gemini/config/plugins/sidecar-view pull --ff-only';
    }
    return isWin
      ? 'node "$env:USERPROFILE\\.gemini\\config\\plugins\\sidecar-view\\sidecars\\view\\scripts\\update.mjs" --apply'
      : 'node ~/.gemini/config/plugins/sidecar-view/sidecars/view/scripts/update.mjs --apply';
  }

  function renderUpdateCenterUi() {
    const st = state.updateStatus;
    const btn = $('updateCenterBtn');
    const dot = $('updateDot');
    if (btn && dot) {
      const hasUpdate = Boolean(st?.updateAvailable);
      const hasUnseen = Boolean(st?.hasUnseenUpdate);
      btn.classList.toggle('has-update', hasUpdate);
      dot.classList.toggle('is-hidden', !hasUnseen);
      btn.title = hasUpdate
        ? `发现新版本 v${st.latest?.version}（点击查看并更新）`
        : st?.currentVersion
          ? `Sidecar View v${st.currentVersion} · 检查更新`
          : '检查 Sidecar View 更新';
    }

    if (!st || !state.updateModalOpen) return;

    $('updateCurrentBadge').textContent = `v${st.currentVersion || '—'}`;
    $('updateInstallModeBadge').textContent = st.installMode === 'git' ? 'Git 源码版' : '离线安装包';

    const statusPill = $('updateStatusPill');
    statusPill.classList.remove('is-available', 'is-latest', 'is-error');
    const versionRow = $('updateVersionRow');

    if (state.updateCheckingNow) {
      statusPill.textContent = '检查中...';
      versionRow.textContent = `当前版本 v${st.currentVersion}`;
    } else if (st.updateAvailable && st.latest) {
      statusPill.textContent = '有新版本';
      statusPill.classList.add('is-available');
      versionRow.textContent = `v${st.currentVersion} → v${st.latest.version}`;
    } else if (st.lastError && !st.latest) {
      statusPill.textContent = '检查失败';
      statusPill.classList.add('is-error');
      versionRow.textContent = `当前版本 v${st.currentVersion}`;
    } else if (st.latest) {
      statusPill.textContent = '已是最新';
      statusPill.classList.add('is-latest');
      versionRow.textContent = `当前已是最新版 v${st.currentVersion}`;
    } else {
      statusPill.textContent = '未检查';
      versionRow.textContent = `当前版本 v${st.currentVersion}`;
    }

    const metaEl = $('updateReleaseMeta');
    const metaParts = [];
    if (st.latest?.publishedAt) {
      metaParts.push(`发布于 ${formatCheckTime(Date.parse(st.latest.publishedAt))}`);
    }
    if (st.latest?.assetSize) {
      metaParts.push(`离线包 ${formatAssetSize(st.latest.assetSize)}`);
    }
    if (st.latest?.sha256) {
      metaParts.push(`SHA-256 已就绪`);
    } else if (st.latest) {
      metaParts.push(`无 SHA-256 摘要`);
    }
    if (st.lastCheckAt) {
      metaParts.push(`上次检查 ${formatCheckTime(st.lastCheckAt)}`);
    }
    metaEl.textContent = metaParts.join(' · ');
    metaEl.classList.toggle('is-hidden', metaParts.length === 0);

    const alertEl = $('updateAlertBox');
    alertEl.classList.remove('is-warn', 'is-danger', 'is-hidden');
    let alertText = '';
    let alertKind = '';
    if (st.job?.state === 'failed' && st.job.message) {
      alertText = st.job.message;
      alertKind = 'is-danger';
    } else if (st.installMode === 'git' && st.gitInfo && !st.gitInfo.canAutoUpdate) {
      alertText = st.gitInfo.blockReason;
      alertKind = 'is-warn';
    } else if (st.lastError && !state.updateCheckingNow) {
      alertText = `最近检查异常：${st.lastError}`;
      alertKind = 'is-danger';
    }
    if (alertText) {
      alertEl.textContent = alertText;
      if (alertKind) alertEl.classList.add(alertKind);
    } else {
      alertEl.classList.add('is-hidden');
    }

    const releaseLink = $('updateReleaseLink');
    if (st.latest?.releaseUrl && /^https?:\/\//i.test(st.latest.releaseUrl)) {
      releaseLink.href = st.latest.releaseUrl;
      releaseLink.classList.remove('is-hidden');
    } else {
      releaseLink.classList.add('is-hidden');
    }

    const changelogEl = $('updateChangelogBody');
    if (st.latest?.changelog) {
      changelogEl.innerHTML = renderMarkdownSafe(st.latest.changelog);
      hardenRenderedLinks(changelogEl);
    } else if (st.latest) {
      changelogEl.innerHTML = `<p>最新版本 <code>${st.latest.tagName || st.latest.version}</code> 已发布，暂无详细更新说明。</p>`;
    } else {
      changelogEl.textContent = '点击下方「检查更新」即可获取 GitHub Releases 最新版本信息。';
    }

    const job = st.job;
    const progressBox = $('updateProgressBox');
    const showProgress = Boolean(
      job && (ACTIVE_UPDATE_STATES.has(job.state) || state.updateReconnectTimer)
    );
    progressBox.classList.toggle('is-hidden', !showProgress);
    if (showProgress && job) {
      $('updateProgressLabel').textContent = job.message || '正在更新...';
      $('updateProgressDetail').textContent = `${Math.min(100, Math.max(0, job.progress || 0))}%`;
      $('updateProgressFill').style.width = `${Math.min(100, Math.max(4, job.progress || 0))}%`;
    }

    const autoCheckInput = $('updateAutoCheckInput');
    if (autoCheckInput) autoCheckInput.checked = st.autoCheck !== false;
    const mirrorInput = $('updateMirrorInput');
    if (mirrorInput && document.activeElement !== mirrorInput) {
      mirrorInput.value = st.customMirror || '';
    }

    const busy = isUpdateJobBusy() || state.updateCheckingNow;
    $('updateModalClose').disabled = isUpdateJobBusy();
    $('updateCheckNowBtn').disabled = busy;
    $('updateCheckNowBtn').textContent = state.updateCheckingNow ? '检查中...' : '检查更新';

    const canDismiss = Boolean(
      st.updateAvailable && st.latest?.version && st.dismissedVersion !== st.latest.version && !busy
    );
    $('updateDismissBtn').classList.toggle('is-hidden', !canDismiss);

    const applyBtn = $('updateApplyBtn');
    const canShowApply = Boolean(st.updateAvailable && st.latest);
    applyBtn.classList.toggle('is-hidden', !canShowApply);
    const gitBlocked = st.installMode === 'git' && st.gitInfo && !st.gitInfo.canAutoUpdate;
    applyBtn.disabled = busy || gitBlocked;
    if (isUpdateJobBusy()) {
      applyBtn.textContent = '更新中...';
    } else if (Date.now() < state.updateDirtyConfirmUntil) {
      applyBtn.textContent = '仍有未保存修改，确认更新?';
    } else {
      applyBtn.textContent = st.installMode === 'git' ? '拉取并更新' : '立即更新';
    }
  }

  async function refreshUpdateStatus() {
    try {
      const data = await getJson('/api/update/status');
      if (data?.success) {
        state.updateStatus = data;
        renderUpdateCenterUi();
      }
      return data;
    } catch {
      return null;
    }
  }

  function stopUpdatePolling() {
    if (state.updatePollTimer) {
      clearInterval(state.updatePollTimer);
      state.updatePollTimer = null;
    }
    if (state.updateReconnectTimer) {
      clearInterval(state.updateReconnectTimer);
      state.updateReconnectTimer = null;
    }
  }

  function startReconnectWatcher(targetVersion) {
    if (state.updatePollTimer) {
      clearInterval(state.updatePollTimer);
      state.updatePollTimer = null;
    }
    if (state.updateReconnectTimer) return;

    const startedAt = Date.now();
    $('updateProgressLabel').textContent = '正在等待 Sidecar View 重启并重新连接...';
    $('updateProgressDetail').textContent = '99%';
    $('updateProgressFill').style.width = '99%';
    $('updateReconnectRow').classList.add('is-hidden');

    const tryReconnect = async () => {
      try {
        const res = await apiFetch('/api/health', { method: 'GET' });
        if (res.ok) {
          const health = await res.json();
          const bootChanged = Boolean(state.bootId && health?.bootId && health.bootId !== state.bootId);
          const versionMatched = Boolean(targetVersion && health?.version === targetVersion);
          if (bootChanged || versionMatched) {
            stopUpdatePolling();
            $('updateProgressLabel').textContent = '重启完成，正在刷新工作台...';
            $('updateProgressFill').style.width = '100%';
            global.location.reload();
            return;
          }
        }
      } catch {}

      if (Date.now() - startedAt > 25000) {
        clearInterval(state.updateReconnectTimer);
        state.updateReconnectTimer = null;
        $('updateProgressLabel').textContent =
          '更新已写入磁盘，等待自动重连超时。请点击「重新连接」或关闭后重新打开 Sidecar View 面板。';
        $('updateReconnectRow').classList.remove('is-hidden');
        renderUpdateCenterUi();
      }
    };

    state.updateReconnectTimer = setInterval(tryReconnect, 600);
    tryReconnect();
  }

  function startUpdateJobPolling(targetVersion) {
    if (state.updatePollTimer) clearInterval(state.updatePollTimer);
    $('updateReconnectRow').classList.add('is-hidden');

    const pollOnce = async () => {
      try {
        const data = await getJson('/api/update/status');
        if (!data?.success) return;
        state.updateStatus = data;
        renderUpdateCenterUi();
        const job = data.job;
        if (!job) return;
        if (job.state === 'restarting' || job.state === 'completed') {
          startReconnectWatcher(targetVersion || job.targetVersion);
        } else if (job.state === 'failed') {
          stopUpdatePolling();
          renderUpdateCenterUi();
        }
      } catch {
        // Server exited during restart
        startReconnectWatcher(targetVersion);
      }
    };

    state.updatePollTimer = setInterval(pollOnce, 500);
    pollOnce();
  }

  async function openUpdateModal() {
    closeStagedPopover();
    closeAppearancePopover();
    state.updateModalOpen = true;
    motionOpen($('updateModal'));
    $('updateCenterBtn').setAttribute('aria-expanded', 'true');
    renderUpdateCenterUi();
    await refreshUpdateStatus();
    if (!state.updateStatus?.lastCheckAt && !state.updateCheckingNow) {
      runManualUpdateCheck({ force: false });
    }
  }

  function closeUpdateModal({ restoreFocus = false } = {}) {
    if (isUpdateJobBusy()) return;
    resetUpdateDirtyConfirm();
    state.updateModalOpen = false;
    motionClose($('updateModal'));
    const btn = $('updateCenterBtn');
    btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) btn.focus();
  }

  async function runManualUpdateCheck({ force = true } = {}) {
    if (state.updateCheckingNow || isUpdateJobBusy()) return;
    state.updateCheckingNow = true;
    renderUpdateCenterUi();
    try {
      const data = await postJson('/api/update/check', { force, background: false });
      if (data?.success) {
        state.updateStatus = data;
        if (data.updateAvailable && data.latest?.version) {
          showToast(`发现新版本 v${data.latest.version}`);
        } else {
          showToast(`当前已是最新版本 v${data.currentVersion}`);
        }
      }
    } catch (err) {
      const msg = parseApiErrorMessage(err);
      showToast(`检查更新失败: ${msg}`, 3200);
      await refreshUpdateStatus();
    } finally {
      state.updateCheckingNow = false;
      renderUpdateCenterUi();
    }
  }

  $('updateCenterBtn').addEventListener('click', () => openUpdateModal());
  $('updateModalClose').addEventListener('click', () => closeUpdateModal({ restoreFocus: true }));
  $('updateModal').addEventListener('click', (e) => {
    if (e.target === $('updateModal')) closeUpdateModal({ restoreFocus: true });
  });
  $('updateCheckNowBtn').addEventListener('click', () => runManualUpdateCheck({ force: true }));

  $('updateApplyBtn').addEventListener('click', async () => {
    if (isUpdateJobBusy() || !state.updateStatus?.updateAvailable) return;
    if (state.activeController?.isDirty?.() && Date.now() >= state.updateDirtyConfirmUntil) {
      state.updateDirtyConfirmUntil = Date.now() + 4000;
      if (state.updateDirtyConfirmTimer) clearTimeout(state.updateDirtyConfirmTimer);
      state.updateDirtyConfirmTimer = setTimeout(() => {
        resetUpdateDirtyConfirm();
        renderUpdateCenterUi();
      }, 4100);
      showToast('当前文档有未保存修改，请在 4 秒内再次点击确认更新', 3200);
      renderUpdateCenterUi();
      return;
    }
    resetUpdateDirtyConfirm();

    const targetVersion = state.updateStatus.latest?.version || '';
    const mirrorVal = $('updateMirrorInput').value.trim();
    try {
      const res = await postJson('/api/update/apply', {
        targetVersion,
        customMirror: mirrorVal,
      });
      if (res?.job) {
        state.updateStatus = { ...state.updateStatus, job: res.job };
        renderUpdateCenterUi();
      }
      startUpdateJobPolling(targetVersion);
    } catch (err) {
      showToast(`启动更新失败: ${parseApiErrorMessage(err)}`, 3400);
      await refreshUpdateStatus();
    }
  });

  $('updateDismissBtn').addEventListener('click', async () => {
    const v = state.updateStatus?.latest?.version;
    if (!v) return;
    try {
      const data = await postJson('/api/update/prefs', { dismissedVersion: v });
      if (data?.success) {
        state.updateStatus = data;
        renderUpdateCenterUi();
        showToast(`已忽略 v${v} 提醒（仍可在更新面板中手动更新）`);
      }
    } catch (err) {
      showToast(parseApiErrorMessage(err));
    }
  });

  $('updateAutoCheckInput').addEventListener('change', async (e) => {
    try {
      const data = await postJson('/api/update/prefs', { autoCheck: Boolean(e.target.checked) });
      if (data?.success) {
        state.updateStatus = data;
        showToast(e.target.checked ? '已开启自动静默检查更新' : '已关闭自动检查更新');
      }
    } catch (err) {
      showToast(parseApiErrorMessage(err));
      renderUpdateCenterUi();
    }
  });

  $('updateMirrorSaveBtn').addEventListener('click', async () => {
    const val = $('updateMirrorInput').value.trim();
    try {
      const data = await postJson('/api/update/prefs', { customMirror: val });
      if (data?.success) {
        state.updateStatus = data;
        renderUpdateCenterUi();
        showToast(val ? '已保存自定义 HTTPS 镜像前缀' : '已清除自定义镜像，恢复官方直连');
      }
    } catch (err) {
      showToast(parseApiErrorMessage(err), 3200);
    }
  });

  $('updateCopyCmdBtn').addEventListener('click', () => {
    copyText(buildManualUpdateCommand(state.updateStatus), '已复制终端更新命令');
  });

  $('updateCopyUrlBtn').addEventListener('click', () => {
    const url =
      state.updateStatus?.latest?.releaseUrl ||
      `https://github.com/${state.updateStatus?.repo?.slug || 'burnerous/sidecar-view'}/releases/latest`;
    copyText(url, '已复制 GitHub Release 链接');
  });

  $('updateAskAiBtn').addEventListener('click', async () => {
    const v = state.updateStatus?.latest?.version;
    const msg = v
      ? `请帮我检查并更新 Sidecar View 插件到最新版本 v${v}。`
      : '请帮我检查并更新 Sidecar View 插件到最新版本。';
    closeUpdateModal();
    await sendToAgent(msg);
  });

  $('updateReconnectBtn').addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/health', { method: 'GET' });
      if (res.ok) {
        global.location.reload();
        return;
      }
    } catch {}
    showToast('Sidecar View 尚未就绪，请稍候再试或重新打开面板');
  });

  function parseDeepLinkFileParam(rawParam) {
    let clean = String(rawParam || '').trim();
    if (!clean) return null;
    clean = clean.replace(/#.*$/, '');
    if (!clean) return null;
    const hadFileScheme = /^file:\/\//i.test(clean);
    clean = clean.replace(/^file:\/\/(?:localhost)?/i, '');
    try {
      clean = decodeURIComponent(clean);
    } catch {}
    clean = clean.replace(/^\/([A-Za-z]:[\\/])/, '$1');
    if (!clean) return null;

    const isAbs = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(clean);
    if (!isAbs && state.activeRoot) {
      const root = state.activeRoot.replace(/[\\/]+$/, '');
      const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
      const relClean = clean.replace(/^\.[\\/]+/, '').replace(/[\\/]+/g, sep);
      clean = `${root}${sep}${relClean}`;
    }

    const name = clean.split(/[\\/]/).filter(Boolean).pop() || clean;
    const extMatch = /\.[^.]+$/.exec(name);
    const ext = extMatch ? extMatch[0].toLowerCase() : '';
    const catMap = {
      '.docx': 'docx',
      '.xlsx': 'xlsx',
      '.xls': 'xlsx',
      '.csv': 'xlsx',
      '.pptx': 'pptx',
      '.pdf': 'pdf',
      '.mp4': 'video',
      '.md': 'markdown',
      '.markdown': 'markdown',
      '.png': 'image',
      '.jpg': 'image',
      '.jpeg': 'image',
      '.webp': 'image',
      '.svg': 'image',
      '.gif': 'image',
      '.bmp': 'image',
      '.ico': 'image',
    };

    let relPath = name;
    if (state.activeRoot) {
      const rootNorm = state.activeRoot.replace(/\\/g, '/').replace(/\/+$/, '');
      const cleanNorm = clean.replace(/\\/g, '/');
      const isWinPath = /^[A-Za-z]:\//.test(rootNorm) || cleanNorm.startsWith('//');
      const rootCmp = isWinPath ? rootNorm.toLowerCase() : rootNorm;
      const cleanCmp = isWinPath ? cleanNorm.toLowerCase() : cleanNorm;
      if (cleanCmp.startsWith(`${rootCmp}/`)) {
        relPath = cleanNorm.slice(rootNorm.length + 1) || name;
      }
    }

    return {
      name,
      path: clean,
      relPath,
      ext,
      category: catMap[ext] || 'code',
      uri: hadFileScheme ? String(rawParam).trim() : '',
    };
  }

  async function openDeepLinkFile(rawParam) {
    const fileObj = parseDeepLinkFileParam(rawParam);
    if (!fileObj) return false;
    await openFilePreview(fileObj);
    try {
      const url = new URL(global.location.href);
      if (url.searchParams.has('file') || url.searchParams.has('uri') || url.searchParams.has('path')) {
        url.searchParams.delete('file');
        url.searchParams.delete('uri');
        url.searchParams.delete('path');
        const nextSearch = url.searchParams.toString();
        const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash || ''}`;
        global.history?.replaceState?.(global.history.state, '', nextUrl);
      }
    } catch {}
    return true;
  }

  // ---------- Bootstrap ----------
  (async function bootstrap() {
    loadStagedComments();
    void hydrateAppearanceFromServer();
    let initialHealthRoots = [];
    try {
      const health = await getJson('/api/health');
      state.capabilities = health.converters || {};
      state.bootId = health.bootId || '';
      state.devReload = Boolean(health?.devReload);
      if (state.devReload) {
        startDevReloadClient();
      }
      if (Number.isFinite(health?.generation)) {
        state.workspaceGen = Math.max(state.workspaceGen, health.generation);
      }
      if (Array.isArray(health?.roots) && health.roots.length > 0) {
        initialHealthRoots = health.roots;
      }
      syncVendorHealthUi(health);
      if (getMissingFrontendVendors().length > 0 || health?.vendorReady === false) {
        if (health?.vendorReady === true && tryAutoReloadForVendorRecovery()) {
          return;
        }
        startVendorRecoveryWatcher();
      }
    } catch {
      if (getMissingFrontendVendors().length > 0) {
        startVendorRecoveryWatcher();
      }
    }

    const initialUpdateStatus = await refreshUpdateStatus();
    if (initialUpdateStatus?.justUpdated && initialUpdateStatus.lastUpdate?.toVersion) {
      showToast(`✅ Sidecar View 已更新至 v${initialUpdateStatus.lastUpdate.toVersion}`, 3800);
      postJson('/api/update/ack-updated', {}).catch(() => {});
    }
    if (initialUpdateStatus?.autoCheck !== false) {
      const stale =
        !initialUpdateStatus?.lastCheckAt ||
        Date.now() - initialUpdateStatus.lastCheckAt >= 6 * 60 * 60 * 1000;
      if (stale) {
        setTimeout(() => {
          postJson('/api/update/check', { force: false, background: true })
            .then((data) => {
              if (data?.success && !data.backgroundError) {
                state.updateStatus = data;
                renderUpdateCenterUi();
              }
            })
            .catch(() => {});
        }, 1500);
      }
    }

    const params = new URLSearchParams(location.search);
    const initialFileParam = params.get('file') || params.get('uri') || params.get('path') || '';
    state.hasInitialFileParam = Boolean(initialFileParam);

    if (global.sidecar?.getWorkspaceUris) {
      global.sidecar.onWorkspaceChange((uris) => {
        applyWorkspaceUris(uris);
      });
    }

    if (global.sidecar?.mcp?.isBridge) {
      // MCP Bridge 模式优先立即拉取当前活跃项目（零等待），兼容旧后端回退 health.roots
      await pollActiveWorkspace({ force: true });
      if (!state.activeRoot && initialHealthRoots.length > 0) {
        await adoptRootsList(initialHealthRoots);
      }
      if (!state.activeRoot) {
        await pollProducedDocs();
        await renderTree();
      }
    } else if (global.sidecar?.getWorkspaceUris) {
      const initialUris = await global.sidecar.getWorkspaceUris();
      if (initialUris?.length) {
        await applyWorkspaceUris(initialUris);
      } else if (initialHealthRoots.length > 0) {
        await adoptRootsList(initialHealthRoots);
      } else {
        await pollProducedDocs();
        await renderTree();
      }
    } else if (initialHealthRoots.length > 0) {
      await adoptRootsList(initialHealthRoots);
    } else {
      await pollProducedDocs();
      await renderTree();
    }

    if (global.sidecar?.mcp?.onStateChange) {
      global.sidecar.mcp.onStateChange(() => {
        syncRefButtonsUi();
      });
    }
    if (global.sidecar?.mcp?.onOpenFile) {
      global.sidecar.mcp.onOpenFile(async (payload) => {
        if (!payload || typeof payload !== 'object') return;
        if (typeof payload.query === 'string' && payload.query.trim()) {
          const searchEl = $('treeSearchInput');
          if (searchEl) {
            searchEl.value = payload.query.trim();
            searchEl.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
        if (typeof payload.path === 'string' && payload.path.trim()) {
          await openDeepLinkFile(payload.path.trim());
        }
      });
    }

    if (initialFileParam) {
      await openDeepLinkFile(initialFileParam);
      state.hasInitialFileParam = false;
    }

    const onPopState = () => {
      const qs = new URLSearchParams(location.search);
      const nextFileParam = qs.get('file') || qs.get('uri') || qs.get('path') || '';
      if (nextFileParam) {
        openDeepLinkFile(nextFileParam);
      }
    };
    global.addEventListener('popstate', onPopState);

    state.pollTimers.push(
      setInterval(pollActiveFileStat, 2000),
      setInterval(pollWatchState, 2500),
      setInterval(pollProducedDocs, 3500)
    );
    if (global.sidecar?.mcp?.isBridge) {
      state.pollTimers.push(setInterval(() => pollActiveWorkspace({ force: false }), 1500));
    }

    global.addEventListener('pagehide', () => {
      global.removeEventListener('popstate', onPopState);
      for (const id of state.pollTimers) clearInterval(id);
      state.pollTimers = [];
      stopVendorRecoveryWatcher();
      stopDevReloadClient();
      stopUpdatePolling();
      resetUpdateDirtyConfirm();
      closeConfirmModal(false);
      try {
        state.activeController?.destroy?.();
      } catch {}
      try {
        state.activeCleanup?.();
      } catch {}
      try {
        trajectoryCtrl?.destroy?.();
      } catch {}
      try {
        gitCtrl?.destroy?.();
      } catch {}
      try {
        closeAllHoldCtrl?.destroy?.();
      } catch {}
    });
  })();
})(window);
