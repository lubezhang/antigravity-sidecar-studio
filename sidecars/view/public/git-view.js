(function (global) {
  'use strict';

  function apiFetch(url, options) {
    const f =
      global.sidecar && typeof global.sidecar.fetch === 'function'
        ? global.sidecar.fetch.bind(global.sidecar)
        : global.fetch.bind(global);
    return f(url, options);
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function iconHtml(name, size = 13) {
    return global.WSIcons?.render ? global.WSIcons.render(name, { size }) : '';
  }

  function fileIconHtml(filePath, size = 15) {
    if (!global.WSIcons?.renderFile) return '';
    const name = String(filePath || '').split('/').pop() || '';
    const dotIdx = name.lastIndexOf('.');
    const ext = dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : '';
    return global.WSIcons.renderFile({ name, ext, isDir: false }, { size });
  }

  function splitPathParts(relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/');
    const idx = clean.lastIndexOf('/');
    if (idx === -1) return { name: clean, dir: '' };
    return { name: clean.slice(idx + 1), dir: clean.slice(0, idx) };
  }

  function parseErrorMessage(err) {
    const raw = String(err?.message || err || '操作失败');
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.error === 'string' && parsed.error) {
        return parsed.error;
      }
    } catch {}
    return raw;
  }

  function statusMeta(status, untracked = false) {
    if (untracked || status === '?') {
      return { letter: 'U', cls: 'st-U-untracked', title: '未跟踪文件' };
    }
    const code = String(status || 'M')[0];
    if (code === 'A') return { letter: 'A', cls: 'st-A', title: '新增' };
    if (code === 'D') return { letter: 'D', cls: 'st-D', title: '删除' };
    if (code === 'R') return { letter: 'R', cls: 'st-R', title: '重命名' };
    if (code === 'C') return { letter: 'C', cls: 'st-C', title: '复制' };
    if (code === 'M') return { letter: 'M', cls: 'st-M', title: '已修改' };
    return { letter: code || 'M', cls: 'st-M', title: status || '已修改' };
  }

  function parseUnifiedDiff(rawDiff) {
    const lines = String(rawDiff || '').replace(/\r\n/g, '\n').split('\n');
    const rows = [];
    let oldLn = 0;
    let newLn = 0;
    let inHunk = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (i === lines.length - 1 && line === '') continue;

      if (line.startsWith('@@')) {
        const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
        if (m) {
          oldLn = Number(m[1]) || 0;
          newLn = Number(m[2]) || 0;
        }
        inHunk = true;
        rows.push({ type: 'hunk', oldNum: '', newNum: '', sign: '@@', text: line });
        continue;
      }

      if (!inHunk) {
        // Skip raw git headers (diff --git, index, ---, +++)
        continue;
      }

      if (line.startsWith('+')) {
        rows.push({ type: 'add', oldNum: '', newNum: newLn, sign: '+', text: line.slice(1) });
        newLn += 1;
      } else if (line.startsWith('-')) {
        rows.push({ type: 'del', oldNum: oldLn, newNum: '', sign: '-', text: line.slice(1) });
        oldLn += 1;
      } else if (line.startsWith('\\')) {
        rows.push({ type: 'meta', oldNum: '', newNum: '', sign: '', text: line });
      } else {
        const text = line.startsWith(' ') ? line.slice(1) : line;
        rows.push({ type: 'ctx', oldNum: oldLn, newNum: newLn, sign: ' ', text });
        oldLn += 1;
        newLn += 1;
      }
    }
    return rows;
  }

  function createGitController({
    badgeEl,
    getRoots,
    getActiveRoot,
    getWorkspaceGen,
    onOpenFile,
    onWorkspaceMutated,
    showToast,
    showConfirm,
    sendToAgent,
    copyText,
  }) {
    const $ = (id) => global.document.getElementById(id);

    const els = {
      rootSelect: $('gitRootSelect'),
      branchBtn: $('gitBranchBtn'),
      branchName: $('gitBranchName'),
      aheadBehind: $('gitAheadBehind'),
      stateTag: $('gitStateTag'),
      fetchBtn: $('gitFetchBtn'),
      pullBtn: $('gitPullBtn'),
      pushBtn: $('gitPushBtn'),
      refreshBtn: $('gitRefreshBtn'),
      subtabs: $('gitSubtabs'),
      changesCount: $('gitChangesCount'),
      branchesCount: $('gitBranchesCount'),
      stashesCount: $('gitStashesCount'),
      aiReviewBtn: $('gitAiReviewBtn'),
      emptyState: $('gitEmptyState'),
      emptyTitle: $('gitEmptyTitle'),
      emptyDesc: $('gitEmptyDesc'),
      retryBtn: $('gitRetryBtn'),
      initBtn: $('gitInitBtn'),
      workspace: $('gitWorkspace'),
      changesView: $('gitChangesView'),
      historyView: $('gitHistoryView'),
      branchesView: $('gitBranchesView'),
      stashesView: $('gitStashesView'),
      commitMsg: $('gitCommitMsg'),
      amendCheck: $('gitAmendCheck'),
      aiCommitBtn: $('gitAiCommitBtn'),
      commitBtn: $('gitCommitBtn'),
      changesSearch: $('gitChangesSearch'),
      changesList: $('gitChangesList'),
      logSearch: $('gitLogSearch'),
      historyList: $('gitHistoryList'),
      commitDetailBox: $('gitCommitDetailBox'),
      newBranchInput: $('gitNewBranchInput'),
      createBranchBtn: $('gitCreateBranchBtn'),
      branchesList: $('gitBranchesList'),
      stashMsgInput: $('gitStashMsgInput'),
      stashUntrackedCheck: $('gitStashUntrackedCheck'),
      stashPushBtn: $('gitStashPushBtn'),
      stashesList: $('gitStashesList'),
      diffCol: $('gitDiffCol'),
      diffHeader: $('gitDiffHeader'),
      diffModeTag: $('gitDiffModeTag'),
      diffFilePath: $('gitDiffFilePath'),
      diffStats: $('gitDiffStats'),
      diffToggleStageBtn: $('gitDiffToggleStageBtn'),
      diffOpenFileBtn: $('gitDiffOpenFileBtn'),
      diffCopyBtn: $('gitDiffCopyBtn'),
      diffAskAiBtn: $('gitDiffAskAiBtn'),
      diffCloseBtn: $('gitDiffCloseBtn'),
      diffBody: $('gitDiffBody'),
    };

    let visible = false;
    let selectedRoot = '';
    let activeSubtab = 'changes'; // 'changes' | 'history' | 'branches' | 'stashes'
    let statusData = null;
    let statusError = null; // { status: number, message: string } | null
    let branchesData = null;
    let logCommits = [];
    let logHasMore = false;
    let logSearchQuery = '';
    let selectedCommitHash = '';
    let selectedCommitDetail = null;
    let stashesData = [];
    let activeDiff = null; // { kind: 'staged'|'unstaged'|'conflict'|'commit', path, absPath, untracked, commit, data }
    let changesFilter = '';
    let lastBadgeCount = null;
    let busyOp = false;
    let pollTimer = null;
    let fileChangeTimer = null;
    let logSearchTimer = null;
    let statusSeq = 0;
    let diffSeq = 0;

    function buildQuery(params) {
      const usp = new URLSearchParams();
      const gen = getWorkspaceGen?.();
      if (gen != null && gen !== '') usp.set('workspaceGen', String(gen));
      for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null && v !== '') {
          usp.set(k, String(v));
        }
      }
      return usp.toString();
    }

    async function getJson(path, params) {
      const qs = buildQuery(params);
      const res = await apiFetch(qs ? `${path}?${qs}` : path, { method: 'GET' });
      const text = await res.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {}
      if (!res.ok) {
        const err = new Error(payload?.error || text || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return payload;
    }

    async function postJson(path, body) {
      const payloadBody = { ...(body || {}) };
      const gen = getWorkspaceGen?.();
      if (gen != null && gen !== '') payloadBody.workspaceGen = gen;
      const res = await apiFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadBody),
      });
      const text = await res.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {}
      if (!res.ok) {
        const err = new Error(payload?.error || text || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return payload;
    }

    function currentRoot() {
      const roots = getRoots?.() || [];
      if (selectedRoot && roots.some((r) => r.path === selectedRoot)) {
        return selectedRoot;
      }
      const active = getActiveRoot?.() || '';
      if (active && roots.some((r) => r.path === active)) {
        selectedRoot = active;
        return selectedRoot;
      }
      selectedRoot = roots[0]?.path || '';
      return selectedRoot;
    }

    function syncRootSelector() {
      const roots = getRoots?.() || [];
      const cur = currentRoot();
      if (!els.rootSelect) return;
      if (roots.length > 1) {
        els.rootSelect.innerHTML = roots
          .map((r) => `<option value="${escapeHtml(r.path)}">${escapeHtml(r.name || r.path)}</option>`)
          .join('');
        els.rootSelect.value = cur;
        els.rootSelect.classList.remove('is-hidden');
      } else {
        els.rootSelect.classList.add('is-hidden');
      }
    }

    function updateTopBadge(count) {
      if (!badgeEl) return;
      const n = Number(count) || 0;
      if (n > 0) {
        badgeEl.textContent = String(n);
        badgeEl.classList.remove('is-hidden');
      } else {
        badgeEl.classList.add('is-hidden');
      }
      if (lastBadgeCount !== null && n !== lastBadgeCount && n > 0) {
        global.WSPrismMotion?.popBadge?.(badgeEl);
      }
      lastBadgeCount = n;
    }

    function setSubBadge(el, count) {
      if (!el) return;
      const n = Number(count) || 0;
      if (n > 0) {
        el.textContent = String(n);
        el.classList.remove('is-hidden');
      } else {
        el.classList.add('is-hidden');
      }
    }

    function setRemoteButtonsState() {
      const isRepo = Boolean(statusData?.isRepo);
      const hasRemotes = isRepo && Array.isArray(statusData?.remotes) && statusData.remotes.length > 0;
      const disabled = busyOp || !hasRemotes;
      const tip = !isRepo
        ? '当前目录不是 Git 仓库'
        : !hasRemotes
          ? '未配置远程仓库 (remote)'
          : '';
      for (const [btn, defTip] of [
        [els.fetchBtn, '从远程仓库拉取最新引用 (git fetch --prune)'],
        [els.pullBtn, '拉取远程更新 (git pull)'],
        [els.pushBtn, '推送本地提交到远程 (git push)'],
      ]) {
        if (!btn) continue;
        btn.disabled = disabled;
        btn.title = tip || defTip;
      }
      if (els.aiReviewBtn) els.aiReviewBtn.disabled = !isRepo;
      if (els.branchBtn) els.branchBtn.disabled = !isRepo;
    }

    function renderHeader() {
      syncRootSelector();
      if (statusError && !statusData) {
        els.branchName.textContent = statusError.status === 404 ? '需重启后端' : '加载失败';
        els.aheadBehind.classList.add('is-hidden');
        els.stateTag.classList.add('is-hidden');
        setSubBadge(els.changesCount, 0);
        setSubBadge(els.stashesCount, 0);
        setRemoteButtonsState();
        return;
      }
      if (!statusData) {
        els.branchName.textContent = currentRoot() ? '加载中...' : '等待工作区';
        els.aheadBehind.classList.add('is-hidden');
        els.stateTag.classList.add('is-hidden');
        setRemoteButtonsState();
        return;
      }
      if (!statusData.isRepo) {
        els.branchName.textContent = statusData.gitAvailable === false ? '未安装 Git' : '非 Git 仓库';
        els.aheadBehind.classList.add('is-hidden');
        els.stateTag.classList.add('is-hidden');
        setSubBadge(els.changesCount, 0);
        setSubBadge(els.stashesCount, 0);
        setRemoteButtonsState();
        return;
      }

      const label = statusData.detached
        ? `HEAD (${statusData.shortOid || 'detached'})`
        : statusData.branch || 'HEAD';
      els.branchName.textContent = statusData.unborn ? `${label} (初始)` : label;

      const abParts = [];
      if (statusData.ahead > 0) abParts.push(`↑${statusData.ahead}`);
      if (statusData.behind > 0) abParts.push(`↓${statusData.behind}`);
      if (abParts.length > 0) {
        els.aheadBehind.textContent = abParts.join(' ');
        els.aheadBehind.classList.remove('is-hidden');
      } else {
        els.aheadBehind.classList.add('is-hidden');
      }

      let stateText = '';
      if (statusData.merging) stateText = '合并中';
      else if (statusData.rebasing) stateText = '变基中';
      else if (statusData.cherryPicking) stateText = '拣选中';
      if (stateText) {
        els.stateTag.textContent = stateText;
        els.stateTag.classList.remove('is-hidden');
      } else {
        els.stateTag.classList.add('is-hidden');
      }

      setSubBadge(els.changesCount, statusData.totalChanges);
      setSubBadge(els.stashesCount, statusData.stashCount);
      setRemoteButtonsState();
    }

    function renderEmptyOrWorkspace() {
      const root = currentRoot();
      if (!root) {
        els.emptyTitle.textContent = '正在等待工作区同步';
        els.emptyDesc.textContent = '请先在 Antigravity 中打开一个项目文件夹。';
        els.retryBtn?.classList.add('is-hidden');
        els.initBtn.classList.add('is-hidden');
        els.emptyState.classList.remove('is-hidden');
        els.workspace.classList.add('is-hidden');
        return false;
      }
      if (statusError && !statusData) {
        if (statusError.status === 404) {
          els.emptyTitle.textContent = '后端服务尚未加载 Git 接口';
          els.emptyDesc.textContent =
            '前端界面已热更新，但当前运行中的 Sidecar View MCP 后端仍为旧进程（/api/git/status 返回 404）。请重新加载窗口或重启 sidecar-view MCP 服务后再点击重试。';
        } else {
          els.emptyTitle.textContent = '无法获取 Git 状态';
          els.emptyDesc.textContent = statusError.message || '请求失败，请稍后重试。';
        }
        els.retryBtn?.classList.remove('is-hidden');
        els.initBtn.classList.add('is-hidden');
        els.emptyState.classList.remove('is-hidden');
        els.workspace.classList.add('is-hidden');
        return false;
      }
      if (!statusData) {
        els.emptyTitle.textContent = '正在读取 Git 仓库状态...';
        els.emptyDesc.textContent = root;
        els.retryBtn?.classList.add('is-hidden');
        els.initBtn.classList.add('is-hidden');
        els.emptyState.classList.remove('is-hidden');
        els.workspace.classList.add('is-hidden');
        return false;
      }
      if (!statusData.isRepo) {
        if (statusData.gitAvailable === false) {
          els.emptyTitle.textContent = '未检测到系统 Git';
          els.emptyDesc.textContent = statusData.error || '请安装 Git 并确保 git 命令位于系统 PATH 中。';
          els.retryBtn?.classList.remove('is-hidden');
          els.initBtn.classList.add('is-hidden');
        } else {
          els.emptyTitle.textContent = '当前工作区不是 Git 仓库';
          els.emptyDesc.textContent = '可以在当前目录初始化一个新的 Git 仓库，以便跟踪更改与提交历史。';
          els.retryBtn?.classList.add('is-hidden');
          els.initBtn.classList.remove('is-hidden');
        }
        els.emptyState.classList.remove('is-hidden');
        els.workspace.classList.add('is-hidden');
        return false;
      }
      els.retryBtn?.classList.add('is-hidden');
      els.emptyState.classList.add('is-hidden');
      els.workspace.classList.remove('is-hidden');
      return true;
    }

    function updateCommitButton() {
      if (!els.commitBtn || !statusData?.isRepo) return;
      const stagedCount = statusData.staged?.length || 0;
      const amend = Boolean(els.amendCheck?.checked);
      if (amend) {
        els.commitBtn.textContent = stagedCount > 0 ? `修订提交 (${stagedCount})` : '修订提交';
      } else {
        els.commitBtn.textContent = stagedCount > 0 ? `提交 (${stagedCount})` : '提交';
      }
      els.commitBtn.disabled = busyOp;
    }

    function renderFileSection({ title, items, kind, headerActionsHtml }) {
      if (!items.length) return '';
      const rowsHtml = items
        .map((item) => {
          const { name, dir } = splitPathParts(item.path);
          const meta =
            kind === 'conflict'
              ? { letter: '!', cls: 'st-conflict', title: `合并冲突 (${item.status})` }
              : statusMeta(item.status, item.untracked);
          const isSelected =
            activeDiff && activeDiff.kind === kind && activeDiff.path === item.path;
          const canOpen = item.status !== 'D';
          const origHint = item.origPath ? ` ← ${item.origPath}` : '';

          let actionsHtml = '';
          if (canOpen) {
            actionsHtml += `<button type="button" class="ws-git-mini-btn" data-git-act="open" title="在工作台打开">${iconHtml('ui-eye', 12)}</button>`;
          }
          if (kind === 'staged') {
            actionsHtml += `<button type="button" class="ws-git-mini-btn" data-git-act="unstage" title="取消暂存">${iconHtml('git-minus', 12)}</button>`;
          } else if (kind === 'unstaged') {
            actionsHtml += `<button type="button" class="ws-git-mini-btn is-danger" data-git-act="discard" title="放弃更改">${iconHtml('git-undo', 12)}</button>`;
            actionsHtml += `<button type="button" class="ws-git-mini-btn" data-git-act="stage" title="暂存更改">${iconHtml('git-plus', 12)}</button>`;
          } else if (kind === 'conflict') {
            actionsHtml += `<button type="button" class="ws-git-mini-btn" data-git-act="stage" title="标记为已解决并暂存">${iconHtml('git-plus', 12)}</button>`;
          }

          return `
            <div class="ws-git-file-row${isSelected ? ' is-selected' : ''}" data-kind="${kind}" data-path="${escapeHtml(item.path)}" data-abs="${escapeHtml(item.absPath || '')}" data-untracked="${item.untracked ? '1' : '0'}" title="${escapeHtml(item.path + origHint)}">
              ${fileIconHtml(item.path, 15)}
              <div class="ws-git-file-meta">
                <span class="ws-git-file-name">${escapeHtml(name)}</span>
                ${dir ? `<span class="ws-git-file-dir">${escapeHtml(dir)}</span>` : ''}
              </div>
              <div class="ws-git-file-actions">${actionsHtml}</div>
              <span class="ws-git-status-letter ${meta.cls}" title="${escapeHtml(meta.title)}">${escapeHtml(meta.letter)}</span>
            </div>
          `;
        })
        .join('');

      return `
        <div class="ws-git-section">
          <div class="ws-git-section-head">
            <span class="ws-git-section-title">
              <span>${escapeHtml(title)}</span>
              <span class="ws-git-section-count">${items.length}</span>
            </span>
            <span class="ws-git-section-actions">${headerActionsHtml || ''}</span>
          </div>
          ${rowsHtml}
        </div>
      `;
    }

    function renderChangesList() {
      if (!els.changesList || !statusData?.isRepo) return;
      updateCommitButton();

      const q = changesFilter.trim().toLowerCase();
      const filterFn = (item) => !q || item.path.toLowerCase().includes(q);

      const conflicts = (statusData.conflicts || []).filter(filterFn);
      const staged = (statusData.staged || []).filter(filterFn);
      const unstaged = (statusData.unstaged || []).filter(filterFn);

      if (!conflicts.length && !staged.length && !unstaged.length) {
        els.changesList.innerHTML = q
          ? '<div class="ws-git-clean-msg">没有匹配筛选条件的变更文件</div>'
          : '<div class="ws-git-clean-msg">工作区干净，暂无未提交的更改</div>';
        return;
      }

      const htmlParts = [];
      if (conflicts.length) {
        htmlParts.push(
          renderFileSection({
            title: '合并冲突',
            items: conflicts,
            kind: 'conflict',
            headerActionsHtml: '',
          })
        );
      }
      if (staged.length) {
        htmlParts.push(
          renderFileSection({
            title: '已暂存的更改',
            items: staged,
            kind: 'staged',
            headerActionsHtml: `<button type="button" class="ws-git-mini-btn" data-git-section-act="unstage-all" title="全部取消暂存">${iconHtml('git-minus', 12)}</button>`,
          })
        );
      }
      if (unstaged.length) {
        htmlParts.push(
          renderFileSection({
            title: '更改',
            items: unstaged,
            kind: 'unstaged',
            headerActionsHtml: `
              <button type="button" class="ws-git-mini-btn is-danger" data-git-section-act="discard-all" title="放弃全部未暂存更改">${iconHtml('git-undo', 12)}</button>
              <button type="button" class="ws-git-mini-btn" data-git-section-act="stage-all" title="暂存全部更改">${iconHtml('git-plus', 12)}</button>
            `,
          })
        );
      }
      if (statusData.truncated) {
        htmlParts.push(
          '<div class="ws-git-clean-msg">变更文件较多，已截断显示前 1000 条</div>'
        );
      }
      els.changesList.innerHTML = htmlParts.join('');
    }

    function closeDiffView() {
      activeDiff = null;
      els.diffCol.classList.add('is-empty');
      els.diffHeader.classList.add('is-hidden');
      els.diffBody.innerHTML =
        '<div class="ws-git-diff-placeholder">点击左侧变更文件或历史提交中的文件查看差异</div>';
      renderChangesList();
      renderCommitDetail();
    }

    function renderDiffView(diffState) {
      if (!diffState) {
        closeDiffView();
        return;
      }
      els.diffCol.classList.remove('is-empty');
      els.diffHeader.classList.remove('is-hidden');

      const tagLabel =
        diffState.kind === 'staged'
          ? '已暂存'
          : diffState.kind === 'commit'
            ? `提交 ${String(diffState.commit || '').slice(0, 7)}`
            : diffState.untracked
              ? '新文件'
              : '工作区';
      els.diffModeTag.textContent = tagLabel;
      els.diffFilePath.textContent = diffState.path || '';
      els.diffFilePath.title = diffState.path || '';

      if (diffState.loading) {
        els.diffStats.innerHTML = '';
        els.diffToggleStageBtn.classList.add('is-hidden');
        els.diffOpenFileBtn.classList.add('is-hidden');
        els.diffBody.innerHTML = '<div class="ws-git-diff-placeholder">正在加载差异...</div>';
        return;
      }

      const d = diffState.data || {};
      if (d.isBinary) {
        els.diffStats.innerHTML = '<span style="color:var(--ws-muted)">Binary</span>';
      } else {
        els.diffStats.innerHTML = `<span class="ws-git-stat-add">+${d.additions || 0}</span><span class="ws-git-stat-del">-${d.deletions || 0}</span>`;
      }

      if (diffState.kind === 'staged') {
        els.diffToggleStageBtn.textContent = '取消暂存';
        els.diffToggleStageBtn.classList.remove('is-hidden');
      } else if (diffState.kind === 'unstaged' || diffState.kind === 'conflict') {
        els.diffToggleStageBtn.textContent = '暂存';
        els.diffToggleStageBtn.classList.remove('is-hidden');
      } else {
        els.diffToggleStageBtn.classList.add('is-hidden');
      }

      if (diffState.absPath && diffState.status !== 'D') {
        els.diffOpenFileBtn.classList.remove('is-hidden');
      } else {
        els.diffOpenFileBtn.classList.add('is-hidden');
      }

      if (d.error) {
        els.diffBody.innerHTML = `<div class="ws-git-diff-placeholder">${escapeHtml(d.error)}</div>`;
        return;
      }
      if (d.isBinary) {
        els.diffBody.innerHTML =
          '<div class="ws-git-diff-placeholder">二进制文件，无法以文本差异预览（可点击右上角「打开」在工作台预览）。</div>';
        return;
      }

      const rows = parseUnifiedDiff(d.diff || '');
      if (rows.length === 0) {
        els.diffBody.innerHTML =
          '<div class="ws-git-diff-placeholder">无文本内容差异（可能是空文件、权限变更或纯重命名）</div>';
        return;
      }

      const noticeHtml = d.truncated
        ? '<div class="ws-git-diff-notice">文件差异较大，已截断显示前部分内容。</div>'
        : '';

      const trs = rows
        .map((r) => {
          if (r.type === 'hunk') {
            return `<tr class="ws-git-diff-line is-hunk"><td class="ws-git-diff-ln">…</td><td class="ws-git-diff-ln">…</td><td class="ws-git-diff-sign"></td><td class="ws-git-diff-code">${escapeHtml(r.text)}</td></tr>`;
          }
          const cls = r.type === 'add' ? ' is-add' : r.type === 'del' ? ' is-del' : '';
          return `<tr class="ws-git-diff-line${cls}"><td class="ws-git-diff-ln">${r.oldNum}</td><td class="ws-git-diff-ln">${r.newNum}</td><td class="ws-git-diff-sign">${escapeHtml(r.sign)}</td><td class="ws-git-diff-code">${escapeHtml(r.text)}</td></tr>`;
        })
        .join('');

      els.diffBody.innerHTML = `${noticeHtml}<table class="ws-git-diff-table"><tbody>${trs}</tbody></table>`;
    }

    async function openDiff({ kind, path, absPath = '', untracked = false, commit = '', status = '' }) {
      const root = currentRoot();
      if (!root || !path) return;
      const seq = ++diffSeq;
      activeDiff = { kind, path, absPath, untracked, commit, status, loading: true, data: null };
      renderChangesList();
      renderCommitDetail();
      renderDiffView(activeDiff);

      try {
        const res = await getJson('/api/git/diff', {
          root,
          path,
          staged: kind === 'staged' ? '1' : '0',
          untracked: untracked ? '1' : '0',
          commit: commit || '',
        });
        if (seq !== diffSeq) return;
        activeDiff = {
          kind,
          path,
          absPath: res.absPath || absPath,
          untracked: Boolean(res.isUntracked || untracked),
          commit,
          status,
          loading: false,
          data: res,
        };
        renderDiffView(activeDiff);
      } catch (err) {
        if (seq !== diffSeq) return;
        activeDiff = {
          ...activeDiff,
          loading: false,
          data: { error: `加载差异失败：${parseErrorMessage(err)}` },
        };
        renderDiffView(activeDiff);
      }
    }

    function renderHistoryList() {
      if (!els.historyList) return;
      if (!logCommits.length) {
        els.historyList.innerHTML = logSearchQuery
          ? '<div class="ws-git-clean-msg">没有匹配的提交记录</div>'
          : '<div class="ws-git-clean-msg">暂无提交记录</div>';
        return;
      }
      const rows = logCommits
        .map((c) => {
          const isSelected = selectedCommitHash === c.hash;
          const refsHtml = (c.refs || [])
            .map((r) => {
              const cls = r.type === 'head' ? ' ref-head' : r.type === 'tag' ? ' ref-tag' : '';
              return `<span class="ws-git-ref-pill${cls}">${escapeHtml(r.name)}</span>`;
            })
            .join('');
          return `
            <div class="ws-git-commit-row${isSelected ? ' is-selected' : ''}" data-hash="${escapeHtml(c.hash)}">
              <div class="ws-git-commit-subj">${escapeHtml(c.subject || '(无提交说明)')}</div>
              ${refsHtml ? `<div class="ws-git-commit-refs">${refsHtml}</div>` : ''}
              <div class="ws-git-commit-sub">
                <span class="ws-git-hash">${escapeHtml(c.shortHash)}</span>
                <span>${escapeHtml(c.author)}</span>
                <span>${escapeHtml(c.relativeDate)}</span>
              </div>
            </div>
          `;
        })
        .join('');

      const moreBtn = logHasMore
        ? '<button type="button" id="gitLogMoreBtn" class="ws-btn-ghost ws-btn-xs ws-git-load-more">加载更多提交</button>'
        : '';
      els.historyList.innerHTML = rows + moreBtn;
    }

    function renderCommitDetail() {
      if (!els.commitDetailBox) return;
      if (!selectedCommitDetail) {
        els.commitDetailBox.classList.add('is-hidden');
        return;
      }
      const c = selectedCommitDetail;
      const filesHtml = (c.files || [])
        .map((f) => {
          const { name, dir } = splitPathParts(f.path);
          const meta = statusMeta(f.status, false);
          const isSelected =
            activeDiff && activeDiff.kind === 'commit' && activeDiff.commit === c.hash && activeDiff.path === f.path;
          const statText = f.isBinary
            ? '<span style="color:var(--ws-muted);font-size:10px">bin</span>'
            : `<span class="ws-git-stat-add">+${f.additions ?? 0}</span> <span class="ws-git-stat-del">-${f.deletions ?? 0}</span>`;
          return `
            <div class="ws-git-file-row${isSelected ? ' is-selected' : ''}" data-commit-file="${escapeHtml(f.path)}" data-abs="${escapeHtml(f.absPath || '')}" data-status="${escapeHtml(f.status || '')}" title="${escapeHtml(f.path)}">
              ${fileIconHtml(f.path, 14)}
              <div class="ws-git-file-meta">
                <span class="ws-git-file-name">${escapeHtml(name)}</span>
                ${dir ? `<span class="ws-git-file-dir">${escapeHtml(dir)}</span>` : ''}
              </div>
              <span style="font-family:var(--ws-font-mono);font-size:10.5px;flex-shrink:0">${statText}</span>
              <span class="ws-git-status-letter ${meta.cls}">${escapeHtml(meta.letter)}</span>
            </div>
          `;
        })
        .join('');

      els.commitDetailBox.innerHTML = `
        <div class="ws-git-commit-detail-head">
          <div style="min-width:0;flex:1">
            <div class="ws-git-commit-subj">${escapeHtml(c.subject)}</div>
            <div class="ws-git-commit-sub">
              <span class="ws-git-hash">${escapeHtml(c.shortHash)}</span>
              <span>${escapeHtml(c.author)}</span>
              <span>${escapeHtml(c.relativeDate)}</span>
              <span>${(c.files || []).length} 个文件</span>
            </div>
          </div>
          <div class="ws-git-row-actions">
            <button type="button" class="ws-git-mini-btn" data-commit-act="copy-hash" title="复制 Commit Hash">${iconHtml('ui-copy', 12)}</button>
            <button type="button" class="ws-git-mini-btn" data-commit-act="close" title="收起详情">&times;</button>
          </div>
        </div>
        <div class="ws-git-commit-detail-body">
          ${c.body ? `<pre class="ws-git-commit-fullmsg">${escapeHtml(c.body)}</pre>` : ''}
          ${filesHtml || '<div class="ws-git-clean-msg">该提交在当前工作区下无变更文件</div>'}
        </div>
      `;
      els.commitDetailBox.classList.remove('is-hidden');
    }

    function renderBranchesList() {
      if (!els.branchesList || !branchesData) return;
      const local = branchesData.local || [];
      const remote = branchesData.remote || [];
      setSubBadge(els.branchesCount, local.length);

      const renderBranchRow = (b, isRemote) => {
        const actions = b.current
          ? '<span class="ws-git-ref-pill ref-head">当前</span>'
          : isRemote
            ? `<button type="button" class="ws-btn-ghost ws-btn-xs" data-branch-act="checkout-remote" data-branch="${escapeHtml(b.name)}">检出</button>`
            : `
              <button type="button" class="ws-btn-ghost ws-btn-xs" data-branch-act="checkout" data-branch="${escapeHtml(b.name)}">切换</button>
              <button type="button" class="ws-git-mini-btn is-danger" data-branch-act="delete" data-branch="${escapeHtml(b.name)}" title="删除分支">${iconHtml('ui-trash', 12)}</button>
            `;
        const subParts = [b.shortOid, b.track, b.relativeDate, b.subject].filter(Boolean);
        return `
          <div class="ws-git-branch-row${b.current ? ' is-current' : ''}">
            <div class="ws-git-branch-info">
              <div class="ws-git-branch-title">
                ${iconHtml('git-branch', 12)}
                <span title="${escapeHtml(b.name)}">${escapeHtml(b.name)}</span>
              </div>
              <div class="ws-git-branch-sub" title="${escapeHtml(subParts.join(' · '))}">${escapeHtml(subParts.join(' · '))}</div>
            </div>
            <div class="ws-git-row-actions">${actions}</div>
          </div>
        `;
      };

      const parts = [];
      parts.push(`
        <div class="ws-git-section">
          <div class="ws-git-section-head">
            <span class="ws-git-section-title"><span>本地分支</span><span class="ws-git-section-count">${local.length}</span></span>
          </div>
          ${local.length ? local.map((b) => renderBranchRow(b, false)).join('') : '<div class="ws-git-clean-msg">暂无本地分支</div>'}
        </div>
      `);
      if (remote.length) {
        parts.push(`
          <div class="ws-git-section">
            <div class="ws-git-section-head">
              <span class="ws-git-section-title"><span>远程分支</span><span class="ws-git-section-count">${remote.length}</span></span>
            </div>
            ${remote.map((b) => renderBranchRow(b, true)).join('')}
          </div>
        `);
      }
      els.branchesList.innerHTML = parts.join('');
    }

    function renderStashesList() {
      if (!els.stashesList) return;
      setSubBadge(els.stashesCount, stashesData.length);
      if (!stashesData.length) {
        els.stashesList.innerHTML = '<div class="ws-git-clean-msg">暂无贮藏（Stash）记录</div>';
        return;
      }
      els.stashesList.innerHTML = stashesData
        .map(
          (s) => `
          <div class="ws-git-stash-row">
            <div class="ws-git-stash-info">
              <div class="ws-git-branch-title">
                ${iconHtml('git-stash', 12)}
                <span title="${escapeHtml(s.message)}">${escapeHtml(s.message || s.ref)}</span>
              </div>
              <div class="ws-git-stash-sub">
                <span class="ws-git-hash">${escapeHtml(s.ref)}</span> · ${escapeHtml(s.shortHash)} · ${escapeHtml(s.relativeDate)}
              </div>
            </div>
            <div class="ws-git-row-actions">
              <button type="button" class="ws-btn-ghost ws-btn-xs" data-stash-act="apply" data-ref="${escapeHtml(s.ref)}" title="应用贮藏（保留记录）">应用</button>
              <button type="button" class="ws-btn-ghost ws-btn-xs" data-stash-act="pop" data-ref="${escapeHtml(s.ref)}" title="应用并删除该贮藏">弹出</button>
              <button type="button" class="ws-git-mini-btn is-danger" data-stash-act="drop" data-ref="${escapeHtml(s.ref)}" title="删除该贮藏">${iconHtml('ui-trash', 12)}</button>
            </div>
          </div>
        `
        )
        .join('');
    }

    async function refreshLog({ append = false } = {}) {
      const root = currentRoot();
      if (!root || !statusData?.isRepo) return;
      const skip = append ? logCommits.length : 0;
      const res = await getJson('/api/git/log', {
        root,
        limit: 35,
        skip,
        search: logSearchQuery,
      });
      const list = Array.isArray(res?.commits) ? res.commits : [];
      logCommits = append ? [...logCommits, ...list] : list;
      logHasMore = Boolean(res?.hasMore);
      renderHistoryList();
    }

    async function loadCommitDetail(hash) {
      const root = currentRoot();
      if (!root || !hash) return;
      selectedCommitHash = hash;
      renderHistoryList();
      try {
        const res = await getJson('/api/git/commit', { root, hash });
        if (selectedCommitHash !== hash) return;
        selectedCommitDetail = res?.commit || null;
        renderCommitDetail();
      } catch (err) {
        showToast?.(`读取提交详情失败：${parseErrorMessage(err)}`);
      }
    }

    async function refreshBranches() {
      const root = currentRoot();
      if (!root || !statusData?.isRepo) return;
      const res = await getJson('/api/git/branches', { root });
      branchesData = res;
      renderBranchesList();
    }

    async function refreshStashes() {
      const root = currentRoot();
      if (!root || !statusData?.isRepo) return;
      const res = await getJson('/api/git/stashes', { root });
      stashesData = Array.isArray(res?.stashes) ? res.stashes : [];
      renderStashesList();
    }

    async function refreshStatus({ quiet = false, includeSubtab = true } = {}) {
      const root = currentRoot();
      if (!root) {
        statusData = null;
        statusError = null;
        updateTopBadge(0);
        renderHeader();
        renderEmptyOrWorkspace();
        return;
      }

      const seq = ++statusSeq;
      try {
        const res = await getJson('/api/git/status', { root });
        if (seq !== statusSeq) return;
        statusData = res;
        statusError = null;
        updateTopBadge(res.isRepo ? res.totalChanges : 0);
        renderHeader();
        const ready = renderEmptyOrWorkspace();
        if (!ready) {
          closeDiffView();
          return;
        }
        renderChangesList();

        // Keep open working-tree diff in sync or close if file is no longer changed
        if (activeDiff && activeDiff.kind !== 'commit') {
          const list =
            activeDiff.kind === 'staged'
              ? res.staged || []
              : activeDiff.kind === 'conflict'
                ? res.conflicts || []
                : res.unstaged || [];
          const stillThere = list.find((f) => f.path === activeDiff.path);
          if (stillThere) {
            if (visible && !quiet) {
              openDiff({
                kind: activeDiff.kind,
                path: stillThere.path,
                absPath: stillThere.absPath,
                untracked: Boolean(stillThere.untracked),
                status: stillThere.status,
              });
            }
          } else {
            closeDiffView();
          }
        }

        if (visible && includeSubtab) {
          if (activeSubtab === 'history') await refreshLog({ append: false });
          else if (activeSubtab === 'branches') await refreshBranches();
          else if (activeSubtab === 'stashes') await refreshStashes();
        }
      } catch (err) {
        if (seq !== statusSeq) return;
        statusError = {
          status: Number(err?.status) || 0,
          message: parseErrorMessage(err),
        };
        if (!statusData) {
          renderHeader();
          renderEmptyOrWorkspace();
        }
        if (!quiet) {
          const msg =
            statusError.status === 404
              ? '后端尚未加载 Git 接口，请重启 Sidecar View MCP 服务或重载窗口'
              : `读取 Git 状态失败：${statusError.message}`;
          showToast?.(msg, 3600);
        }
      }
    }

    async function withBusy(fn) {
      if (busyOp) return;
      busyOp = true;
      setRemoteButtonsState();
      updateCommitButton();
      try {
        await fn();
      } finally {
        busyOp = false;
        setRemoteButtonsState();
        updateCommitButton();
      }
    }

    function setSubtab(tab) {
      if (!['changes', 'history', 'branches', 'stashes'].includes(tab)) return;
      activeSubtab = tab;
      for (const btn of els.subtabs.querySelectorAll('button[data-subtab]')) {
        const isActive = btn.dataset.subtab === tab;
        btn.classList.toggle('is-active', isActive);
        btn.setAttribute('aria-selected', String(isActive));
      }
      els.changesView.classList.toggle('is-hidden', tab !== 'changes');
      els.historyView.classList.toggle('is-hidden', tab !== 'history');
      els.branchesView.classList.toggle('is-hidden', tab !== 'branches');
      els.stashesView.classList.toggle('is-hidden', tab !== 'stashes');
      global.WSPrismMotion?.syncContainer?.(els.subtabs);

      if (statusData?.isRepo) {
        if (tab === 'history') refreshLog({ append: false }).catch(() => {});
        else if (tab === 'branches') refreshBranches().catch(() => {});
        else if (tab === 'stashes') refreshStashes().catch(() => {});
      }
    }

    function startPolling() {
      stopPolling();
      const interval = visible ? 5000 : 15000;
      pollTimer = global.setInterval(() => {
        if (global.document?.visibilityState === 'hidden') return;
        if (!currentRoot()) return;
        refreshStatus({ quiet: true, includeSubtab: false });
      }, interval);
    }

    function stopPolling() {
      if (pollTimer) {
        global.clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    // ---------- Event Bindings ----------
    els.rootSelect?.addEventListener('change', () => {
      selectedRoot = els.rootSelect.value;
      statusData = null;
      statusError = null;
      selectedCommitHash = '';
      selectedCommitDetail = null;
      closeDiffView();
      renderHeader();
      renderEmptyOrWorkspace();
      refreshStatus({ includeSubtab: true });
    });

    els.branchBtn?.addEventListener('click', () => {
      setSubtab('branches');
      els.newBranchInput?.focus();
    });

    els.subtabs?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-subtab]');
      if (!btn) return;
      setSubtab(btn.dataset.subtab);
    });

    els.refreshBtn?.addEventListener('click', async () => {
      global.WSPrismMotion?.triggerRefreshSpin?.(els.refreshBtn);
      await refreshStatus({ includeSubtab: true });
      if (!statusError) showToast?.('已刷新 Git 状态');
    });

    els.retryBtn?.addEventListener('click', async () => {
      statusError = null;
      renderHeader();
      renderEmptyOrWorkspace();
      await refreshStatus({ quiet: false, includeSubtab: true });
    });

    els.initBtn?.addEventListener('click', async () => {
      const root = currentRoot();
      if (!root) return;
      const ok = await showConfirm?.({
        title: '初始化 Git 仓库',
        message: '确定在当前工作区目录执行 git init 吗？',
        detail: root,
        confirmText: '初始化',
        icon: 'nav-git',
      });
      if (!ok) return;
      await withBusy(async () => {
        try {
          await postJson('/api/git/init', { root });
          showToast?.('已初始化 Git 仓库');
          await refreshStatus({ includeSubtab: true });
          onWorkspaceMutated?.();
        } catch (err) {
          showToast?.(`初始化失败：${parseErrorMessage(err)}`);
        }
      });
    });

    const btnFlashTimers = new WeakMap();
    function setRemoteBtnLoading(btn, loading) {
      if (!btn) return;
      const prevTimer = btnFlashTimers.get(btn);
      if (prevTimer) {
        global.clearTimeout(prevTimer);
        btnFlashTimers.delete(btn);
      }
      btn.classList.remove('is-success', 'is-error');
      btn.classList.toggle('is-loading', Boolean(loading));
      btn.setAttribute('aria-busy', String(Boolean(loading)));
    }

    function flashRemoteBtn(btn, kind) {
      if (!btn) return;
      const prevTimer = btnFlashTimers.get(btn);
      if (prevTimer) global.clearTimeout(prevTimer);
      btn.classList.remove('is-loading', 'is-success', 'is-error');
      btn.setAttribute('aria-busy', 'false');
      if (!kind) return;
      void btn.offsetWidth;
      btn.classList.add(kind === 'success' ? 'is-success' : 'is-error');
      const timer = global.setTimeout(() => {
        btn.classList.remove('is-success', 'is-error');
        btnFlashTimers.delete(btn);
      }, 950);
      btnFlashTimers.set(btn, timer);
    }

    // Remote Sync
    els.fetchBtn?.addEventListener('click', () =>
      withBusy(async () => {
        setRemoteBtnLoading(els.fetchBtn, true);
        let outcome = 'error';
        try {
          const res = await postJson('/api/git/fetch', { root: currentRoot(), prune: true });
          showToast?.(res.output ? `Fetch 完成：${res.output.split('\n')[0]}` : 'Fetch 完成');
          await refreshStatus({ includeSubtab: true });
          outcome = 'success';
        } catch (err) {
          showToast?.(`Fetch 失败：${parseErrorMessage(err)}`, 4500);
        } finally {
          flashRemoteBtn(els.fetchBtn, outcome);
        }
      })
    );

    els.pullBtn?.addEventListener('click', async () => {
      const root = currentRoot();
      if (!root) return;
      let divergentErr = '';
      await withBusy(async () => {
        setRemoteBtnLoading(els.pullBtn, true);
        let outcome = 'error';
        try {
          const res = await postJson('/api/git/pull', { root });
          showToast?.(res.output ? `Pull 完成：${res.output.split('\n')[0]}` : 'Pull 完成');
          await refreshStatus({ includeSubtab: true });
          onWorkspaceMutated?.();
          outcome = 'success';
        } catch (err) {
          const msg = parseErrorMessage(err);
          if (
            /diverg(ent|ing) branches|reconcile divergent|can't be fast-forwarded|not possible to fast-forward/i.test(
              msg
            )
          ) {
            divergentErr = msg;
            outcome = '';
          } else {
            showToast?.(`Pull 失败：${msg}`, 4500);
          }
        } finally {
          flashRemoteBtn(els.pullBtn, outcome);
        }
      });
      if (divergentErr) {
        const useMerge = await showConfirm?.({
          title: '本地与远程分支已分叉',
          message:
            '当前分支无法快进（fast-forward）。是否使用 Merge 方式拉取并合并远程更新（git pull --no-rebase --ff --no-edit）？',
          detail: divergentErr,
          confirmText: '拉取并合并 (Merge)',
          icon: 'git-pull',
        });
        if (!useMerge) return;
        await withBusy(async () => {
          setRemoteBtnLoading(els.pullBtn, true);
          let outcome = 'error';
          try {
            const res = await postJson('/api/git/pull', { root, merge: true });
            showToast?.(res.output ? `Pull (Merge) 完成：${res.output.split('\n')[0]}` : 'Pull (Merge) 完成');
            await refreshStatus({ includeSubtab: true });
            onWorkspaceMutated?.();
            outcome = 'success';
          } catch (err) {
            showToast?.(`Pull (Merge) 失败：${parseErrorMessage(err)}`, 4500);
            await refreshStatus({ quiet: true, includeSubtab: true });
          } finally {
            flashRemoteBtn(els.pullBtn, outcome);
          }
        });
      }
    });

    els.pushBtn?.addEventListener('click', async () => {
      const root = currentRoot();
      if (!root) return;
      const needUpstream = !statusData?.upstream;
      let nonFastForwardErr = '';
      await withBusy(async () => {
        setRemoteBtnLoading(els.pushBtn, true);
        let outcome = 'error';
        try {
          const res = await postJson('/api/git/push', {
            root,
            setUpstream: needUpstream,
          });
          showToast?.(res.output ? `Push 完成：${res.output.split('\n')[0]}` : 'Push 完成');
          await refreshStatus({ includeSubtab: true });
          outcome = 'success';
        } catch (err) {
          const msg = parseErrorMessage(err);
          if (/non-fast-forward|fetch first|\[rejected\]/i.test(msg)) {
            nonFastForwardErr = msg;
            outcome = '';
            await refreshStatus({ quiet: true, includeSubtab: false });
          } else {
            showToast?.(`Push 失败：${msg}`, 4500);
          }
        } finally {
          flashRemoteBtn(els.pushBtn, outcome);
        }
      });

      if (nonFastForwardErr) {
        const doMergeAndPush = await showConfirm?.({
          title: '推送被拒绝（远程与本地存在分叉）',
          message:
            '远程分支包含本地尚未同步的提交（或本地改写了已推送的提交）。是否先使用 Merge 合并远程记录（git pull --no-rebase --ff --no-edit）后再重新推送？',
          detail: nonFastForwardErr,
          confirmText: '合并并推送 (Merge)',
          icon: 'git-push',
        });
        if (!doMergeAndPush) return;
        await withBusy(async () => {
          setRemoteBtnLoading(els.pullBtn, true);
          let pullOk = false;
          try {
            await postJson('/api/git/pull', { root, merge: true });
            onWorkspaceMutated?.();
            pullOk = true;
          } catch (err) {
            flashRemoteBtn(els.pullBtn, 'error');
            showToast?.(`合并失败：${parseErrorMessage(err)}`, 4500);
            await refreshStatus({ quiet: true, includeSubtab: true });
            return;
          }
          if (pullOk) flashRemoteBtn(els.pullBtn, 'success');

          setRemoteBtnLoading(els.pushBtn, true);
          let pushOutcome = 'error';
          try {
            const res = await postJson('/api/git/push', {
              root,
              setUpstream: needUpstream,
            });
            showToast?.(res.output ? `已合并并 Push：${res.output.split('\n')[0]}` : '已合并并完成 Push');
            await refreshStatus({ includeSubtab: true });
            pushOutcome = 'success';
          } catch (err) {
            showToast?.(`推送失败：${parseErrorMessage(err)}`, 4500);
            await refreshStatus({ quiet: true, includeSubtab: true });
          } finally {
            flashRemoteBtn(els.pushBtn, pushOutcome);
          }
        });
      }
    });

    // Commit
    async function handleCommit() {
      const root = currentRoot();
      if (!root || !statusData?.isRepo) return;
      const msg = (els.commitMsg?.value || '').trim();
      const amend = Boolean(els.amendCheck?.checked);
      if (!msg && !amend) {
        showToast?.('请先输入提交说明（Commit Message）');
        els.commitMsg?.focus();
        return;
      }

      const stagedCount = statusData.staged?.length || 0;
      const unstagedCount = statusData.unstaged?.length || 0;

      if (stagedCount === 0 && !amend) {
        if (unstagedCount === 0) {
          showToast?.('当前没有可提交的更改');
          return;
        }
        const stageAllAndCommit = await showConfirm?.({
          title: '暂无已暂存更改',
          message: `暂存区为空，但有 ${unstagedCount} 个未暂存文件。是否暂存全部更改并直接提交？`,
          confirmText: '全部暂存并提交',
          icon: 'nav-git',
        });
        if (!stageAllAndCommit) return;
        await withBusy(async () => {
          try {
            await postJson('/api/git/stage', { root, all: true });
            const res = await postJson('/api/git/commit', { root, message: msg, amend: false });
            els.commitMsg.value = '';
            els.amendCheck.checked = false;
            showToast?.(`提交成功 ${res.hash || ''}`.trim());
            await refreshStatus({ includeSubtab: true });
          } catch (err) {
            showToast?.(`提交失败：${parseErrorMessage(err)}`);
          }
        });
        return;
      }

      await withBusy(async () => {
        try {
          const res = await postJson('/api/git/commit', { root, message: msg, amend });
          els.commitMsg.value = '';
          els.amendCheck.checked = false;
          showToast?.(amend ? `已修订提交 ${res.hash || ''}`.trim() : `提交成功 ${res.hash || ''}`.trim());
          await refreshStatus({ includeSubtab: true });
        } catch (err) {
          showToast?.(`提交失败：${parseErrorMessage(err)}`);
        }
      });
    }

    els.commitBtn?.addEventListener('click', handleCommit);
    els.amendCheck?.addEventListener('change', updateCommitButton);
    els.commitMsg?.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        handleCommit();
      }
    });

    // AI Helpers
    els.aiCommitBtn?.addEventListener('click', async () => {
      if (!statusData?.isRepo) return;
      const staged = statusData.staged || [];
      const unstaged = statusData.unstaged || [];
      const list = staged.length ? staged : unstaged;
      const scope = staged.length ? '已暂存（staged）' : '工作区未暂存';
      const fileList = list.slice(0, 25).map((f) => `- [${f.status}] ${f.path}`).join('\n');
      const prompt = list.length
        ? `请查看当前 Git 仓库（分支 \`${statusData.branch}\`）的${scope}变更，并帮我起草一条简洁规范的 Conventional Commit 提交说明：\n${fileList}`
        : `当前 Git 仓库（分支 \`${statusData.branch}\`）暂无未提交变更，请帮我检查最近一次提交说明是否可以优化。`;
      await sendToAgent?.(prompt);
    });

    els.aiReviewBtn?.addEventListener('click', async () => {
      if (!statusData?.isRepo) return;
      const files = [
        ...(statusData.conflicts || []).map((f) => `- [冲突] ${f.path}`),
        ...(statusData.staged || []).map((f) => `- [已暂存 ${f.status}] ${f.path}`),
        ...(statusData.unstaged || []).map((f) => `- [未暂存 ${f.status}] ${f.path}`),
      ];
      const prompt = files.length
        ? `请对当前 Git 分支 \`${statusData.branch}\` 的以下变更做一次简明的代码审查（重点关注潜在 Bug、安全隐患与边界情况）：\n${files.slice(0, 30).join('\n')}`
        : `请检查当前 Git 分支 \`${statusData.branch}\` 的最近几次提交，评估代码质量与潜在风险。`;
      await sendToAgent?.(prompt);
    });

    // Changes Filter & List Delegation
    els.changesSearch?.addEventListener('input', () => {
      changesFilter = els.changesSearch.value || '';
      renderChangesList();
    });

    els.changesList?.addEventListener('click', async (e) => {
      const root = currentRoot();
      if (!root) return;

      const secBtn = e.target.closest('[data-git-section-act]');
      if (secBtn) {
        e.stopPropagation();
        const act = secBtn.dataset.gitSectionAct;
        if (act === 'stage-all') {
          await withBusy(async () => {
            try {
              await postJson('/api/git/stage', { root, all: true });
              await refreshStatus({ includeSubtab: false });
            } catch (err) {
              showToast?.(`暂存失败：${parseErrorMessage(err)}`);
            }
          });
        } else if (act === 'unstage-all') {
          await withBusy(async () => {
            try {
              await postJson('/api/git/unstage', { root, all: true });
              await refreshStatus({ includeSubtab: false });
            } catch (err) {
              showToast?.(`取消暂存失败：${parseErrorMessage(err)}`);
            }
          });
        } else if (act === 'discard-all') {
          const count = statusData?.unstaged?.length || 0;
          const ok = await showConfirm?.({
            title: '放弃全部未暂存更改',
            message: `确定放弃全部 ${count} 个未暂存文件的修改吗？未跟踪的新文件将被永久删除，此操作无法撤销。`,
            confirmText: '确认放弃',
            danger: true,
          });
          if (!ok) return;
          await withBusy(async () => {
            try {
              await postJson('/api/git/discard', { root, all: true });
              showToast?.('已放弃全部未暂存更改');
              await refreshStatus({ includeSubtab: false });
              onWorkspaceMutated?.();
            } catch (err) {
              showToast?.(`放弃更改失败：${parseErrorMessage(err)}`);
            }
          });
        }
        return;
      }

      const row = e.target.closest('.ws-git-file-row');
      if (!row) return;
      const relPath = row.dataset.path;
      const absPath = row.dataset.abs || '';
      const kind = row.dataset.kind;
      const untracked = row.dataset.untracked === '1';

      const actBtn = e.target.closest('[data-git-act]');
      if (actBtn) {
        e.stopPropagation();
        const act = actBtn.dataset.gitAct;
        if (act === 'open') {
          if (absPath) onOpenFile?.({ path: absPath, relPath });
        } else if (act === 'stage') {
          await withBusy(async () => {
            try {
              await postJson('/api/git/stage', { root, paths: [relPath] });
              await refreshStatus({ includeSubtab: false });
            } catch (err) {
              showToast?.(`暂存失败：${parseErrorMessage(err)}`);
            }
          });
        } else if (act === 'unstage') {
          await withBusy(async () => {
            try {
              await postJson('/api/git/unstage', { root, paths: [relPath] });
              await refreshStatus({ includeSubtab: false });
            } catch (err) {
              showToast?.(`取消暂存失败：${parseErrorMessage(err)}`);
            }
          });
        } else if (act === 'discard') {
          const ok = await showConfirm?.({
            title: untracked ? '删除未跟踪文件' : '放弃文件更改',
            message: untracked
              ? `确定永久删除未跟踪文件「${relPath}」吗？此操作无法撤销。`
              : `确定丢弃「${relPath}」的工作区修改并恢复到暂存区/HEAD 状态吗？`,
            confirmText: untracked ? '确认删除' : '确认放弃',
            danger: true,
          });
          if (!ok) return;
          await withBusy(async () => {
            try {
              await postJson('/api/git/discard', { root, paths: [relPath] });
              showToast?.(untracked ? `已删除 ${relPath}` : `已恢复 ${relPath}`);
              await refreshStatus({ includeSubtab: false });
              onWorkspaceMutated?.();
            } catch (err) {
              showToast?.(`操作失败：${parseErrorMessage(err)}`);
            }
          });
        }
        return;
      }

      // Click row -> open diff
      openDiff({ kind, path: relPath, absPath, untracked });
    });

    // History Search & Selection
    els.logSearch?.addEventListener('input', () => {
      logSearchQuery = els.logSearch.value || '';
      if (logSearchTimer) global.clearTimeout(logSearchTimer);
      logSearchTimer = global.setTimeout(() => {
        refreshLog({ append: false }).catch(() => {});
      }, 280);
    });

    els.historyList?.addEventListener('click', (e) => {
      if (e.target.closest('#gitLogMoreBtn')) {
        refreshLog({ append: true }).catch((err) =>
          showToast?.(`加载更多失败：${parseErrorMessage(err)}`)
        );
        return;
      }
      const row = e.target.closest('.ws-git-commit-row');
      if (!row) return;
      loadCommitDetail(row.dataset.hash);
    });

    els.commitDetailBox?.addEventListener('click', (e) => {
      const actBtn = e.target.closest('[data-commit-act]');
      if (actBtn) {
        const act = actBtn.dataset.commitAct;
        if (act === 'close') {
          selectedCommitHash = '';
          selectedCommitDetail = null;
          renderHistoryList();
          renderCommitDetail();
        } else if (act === 'copy-hash' && selectedCommitDetail?.hash) {
          copyText?.(selectedCommitDetail.hash, '已复制 Commit Hash');
        }
        return;
      }
      const fRow = e.target.closest('[data-commit-file]');
      if (!fRow || !selectedCommitDetail?.hash) return;
      openDiff({
        kind: 'commit',
        commit: selectedCommitDetail.hash,
        path: fRow.dataset.commitFile,
        absPath: fRow.dataset.abs || '',
        status: fRow.dataset.status || '',
      });
    });

    // Branches Actions
    async function handleCreateBranch() {
      const root = currentRoot();
      const name = (els.newBranchInput?.value || '').trim();
      if (!root || !name) {
        showToast?.('请输入新分支名称');
        els.newBranchInput?.focus();
        return;
      }
      await withBusy(async () => {
        try {
          await postJson('/api/git/checkout', { root, branch: name, create: true });
          els.newBranchInput.value = '';
          showToast?.(`已创建并切换到分支 ${name}`);
          await refreshStatus({ includeSubtab: true });
          onWorkspaceMutated?.();
        } catch (err) {
          showToast?.(`创建分支失败：${parseErrorMessage(err)}`);
        }
      });
    }

    els.createBranchBtn?.addEventListener('click', handleCreateBranch);
    els.newBranchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleCreateBranch();
      }
    });

    els.branchesList?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-branch-act]');
      if (!btn) return;
      const root = currentRoot();
      const act = btn.dataset.branchAct;
      const branch = btn.dataset.branch;
      if (!root || !branch) return;

      if (act === 'checkout' || act === 'checkout-remote') {
        await withBusy(async () => {
          try {
            await postJson('/api/git/checkout', {
              root,
              branch,
              isRemote: act === 'checkout-remote',
            });
            showToast?.(`已切换到分支 ${branch}`);
            await refreshStatus({ includeSubtab: true });
            onWorkspaceMutated?.();
          } catch (err) {
            showToast?.(`切换分支失败：${parseErrorMessage(err)}`);
          }
        });
      } else if (act === 'delete') {
        const ok = await showConfirm?.({
          title: '删除本地分支',
          message: `确定删除本地分支「${branch}」吗？`,
          confirmText: '删除分支',
          danger: true,
        });
        if (!ok) return;
        let needForce = false;
        let firstErr = '';
        await withBusy(async () => {
          try {
            await postJson('/api/git/branch/delete', { root, branch, force: false });
            showToast?.(`已删除分支 ${branch}`);
            await refreshBranches();
          } catch (err) {
            firstErr = parseErrorMessage(err);
            if (/not fully merged/i.test(firstErr)) {
              needForce = true;
            } else {
              showToast?.(`删除分支失败：${firstErr}`);
            }
          }
        });
        if (needForce) {
          const forceOk = await showConfirm?.({
            title: '强制删除未合并分支',
            message: `分支「${branch}」包含尚未合并的提交，是否强制删除（git branch -D）？`,
            detail: firstErr,
            confirmText: '强制删除',
            danger: true,
          });
          if (!forceOk) return;
          await withBusy(async () => {
            try {
              await postJson('/api/git/branch/delete', { root, branch, force: true });
              showToast?.(`已强制删除分支 ${branch}`);
              await refreshBranches();
            } catch (err) {
              showToast?.(`强制删除失败：${parseErrorMessage(err)}`);
            }
          });
        }
      }
    });

    // Stashes Actions
    async function handleStashPush() {
      const root = currentRoot();
      if (!root) return;
      const message = (els.stashMsgInput?.value || '').trim();
      const includeUntracked = Boolean(els.stashUntrackedCheck?.checked);
      await withBusy(async () => {
        try {
          const res = await postJson('/api/git/stash', {
            root,
            action: 'push',
            message,
            includeUntracked,
          });
          els.stashMsgInput.value = '';
          showToast?.(res.output || '已贮藏当前更改');
          await refreshStatus({ includeSubtab: true });
          onWorkspaceMutated?.();
        } catch (err) {
          showToast?.(`贮藏失败：${parseErrorMessage(err)}`);
        }
      });
    }

    els.stashPushBtn?.addEventListener('click', handleStashPush);
    els.stashMsgInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleStashPush();
      }
    });

    els.stashesList?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-stash-act]');
      if (!btn) return;
      const root = currentRoot();
      const action = btn.dataset.stashAct;
      const ref = btn.dataset.ref;
      if (!root || !action || !ref) return;

      if (action === 'drop') {
        const ok = await showConfirm?.({
          title: '删除贮藏记录',
          message: `确定永久删除 ${ref} 吗？此操作无法撤销。`,
          confirmText: '确认删除',
          danger: true,
        });
        if (!ok) return;
      }

      await withBusy(async () => {
        try {
          await postJson('/api/git/stash', { root, action, ref });
          const labels = { apply: '已应用贮藏', pop: '已弹出贮藏', drop: '已删除贮藏' };
          showToast?.(`${labels[action] || '操作成功'} (${ref})`);
          await refreshStatus({ includeSubtab: true });
          if (action !== 'drop') onWorkspaceMutated?.();
        } catch (err) {
          showToast?.(`Stash 操作失败：${parseErrorMessage(err)}`);
        }
      });
    });

    // Diff Header Actions
    els.diffCloseBtn?.addEventListener('click', closeDiffView);

    els.diffOpenFileBtn?.addEventListener('click', () => {
      if (!activeDiff?.absPath) return;
      onOpenFile?.({ path: activeDiff.absPath, relPath: activeDiff.path });
    });

    els.diffToggleStageBtn?.addEventListener('click', async () => {
      const root = currentRoot();
      if (!root || !activeDiff?.path) return;
      const targetPath = activeDiff.path;
      const targetAbsPath = activeDiff.absPath || '';
      const wasStaged = activeDiff.kind === 'staged';
      await withBusy(async () => {
        try {
          await postJson(wasStaged ? '/api/git/unstage' : '/api/git/stage', {
            root,
            paths: [targetPath],
          });
          await refreshStatus({ includeSubtab: false });
          openDiff({
            kind: wasStaged ? 'unstaged' : 'staged',
            path: targetPath,
            absPath: targetAbsPath,
          });
        } catch (err) {
          showToast?.(`操作失败：${parseErrorMessage(err)}`);
        }
      });
    });

    els.diffCopyBtn?.addEventListener('click', () => {
      const txt = activeDiff?.data?.diff || '';
      if (!txt) {
        showToast?.('当前无可复制的差异内容');
        return;
      }
      copyText?.(txt, '已复制 Diff 到剪贴板');
    });

    els.diffAskAiBtn?.addEventListener('click', async () => {
      if (!activeDiff?.path) return;
      const raw = String(activeDiff.data?.diff || '').slice(0, 6000);
      const header = activeDiff.commit
        ? `提交 \`${activeDiff.commit.slice(0, 7)}\` 中的 \`${activeDiff.path}\``
        : `文件 \`${activeDiff.path}\`（${activeDiff.kind === 'staged' ? '已暂存' : '工作区'}）`;
      const prompt = raw
        ? `请帮我分析以下 ${header} 的 Git Diff，指出潜在问题或优化建议：\n\`\`\`diff\n${raw}\n\`\`\``
        : `请帮我检查 ${header} 的变更情况。`;
      await sendToAgent?.(prompt);
    });

    // Initial background status poll
    startPolling();

    return {
      setVisible(isVisible) {
        visible = Boolean(isVisible);
        startPolling();
        if (visible) {
          global.WSPrismMotion?.syncContainer?.(els.subtabs);
          refreshStatus({ quiet: false, includeSubtab: true });
        }
      },
      async refresh({ force = false } = {}) {
        await refreshStatus({ quiet: !force && !visible, includeSubtab: visible });
      },
      onRootsChanged() {
        const prevRoot = selectedRoot;
        syncRootSelector();
        if (prevRoot !== selectedRoot) {
          statusData = null;
          statusError = null;
        }
        selectedCommitHash = '';
        selectedCommitDetail = null;
        closeDiffView();
        refreshStatus({ quiet: true, includeSubtab: visible });
      },
      notifyFileChange() {
        if (fileChangeTimer) global.clearTimeout(fileChangeTimer);
        fileChangeTimer = global.setTimeout(() => {
          fileChangeTimer = null;
          refreshStatus({ quiet: true, includeSubtab: visible && activeSubtab === 'changes' });
        }, 500);
      },
      destroy() {
        stopPolling();
        if (fileChangeTimer) global.clearTimeout(fileChangeTimer);
        if (logSearchTimer) global.clearTimeout(logSearchTimer);
      },
    };
  }

  global.WorkspaceGit = { createGitController };
})(window);
