// OMP Vibe Mode Panel Client App — Flagship Antigravity 2 Controller
(function () {
  'use strict';

  const POLL_MS = 1500;
  const DURATION_TICK_MS = 1000;
  const CONFIRM_KILL_TTL_MS = 4500;
  const DIRECTOR_COLLAPSE_LEN = 420;

  let currentStatus = null;
  let selectedSessionId = (window.sidecar && typeof window.sidecar.conversationId === 'string')
    ? window.sidecar.conversationId
    : '';
  let autoRefreshEnabled = true;
  let pollTimer = null;
  let durationTimer = null;
  let activeFetchController = null;
  let fetchSeq = 0;

  let isTogglingMode = false;
  let isTogglingPrewalk = false;
  const killingWorkers = new Set();
  const confirmKillMap = new Map(); // workerId -> expiresAt

  let selectedPrewalkInto = 'fast';
  let userPickedPrewalkTier = false;
  let workerFilter = 'active'; // 'active' | 'settled' | 'all'
  let workerScopeAll = false;

  // Preserve DOM state across polls (zero flicker / scroll / focus loss)
  let lastSessionSelectSig = '';
  let lastDirectorSig = '';
  let lastWorkerSig = '';
  let lastGateSig = '';
  const openTraceWorkerIds = new Set();
  const expandedDirectorKeys = new Set();

  const el = {
    connBadge: document.getElementById('conn-badge'),
    connText: document.getElementById('conn-text'),
    btnAutoRefresh: document.getElementById('btn-auto-refresh'),
    autoRefreshLabel: document.getElementById('auto-refresh-label'),
    btnRefresh: document.getElementById('btn-manual-refresh'),

    sessionSelect: document.getElementById('session-select'),
    btnCopySession: document.getElementById('btn-copy-session'),

    alertBanner: document.getElementById('alert-banner'),
    alertBannerTitle: document.getElementById('alert-banner-title'),
    alertBannerMsg: document.getElementById('alert-banner-msg'),
    btnAlertRetry: document.getElementById('btn-alert-retry'),

    heroCard: document.getElementById('hero-card'),
    statusPill: document.getElementById('status-pill'),
    statusText: document.getElementById('status-text'),
    heroTitle: document.getElementById('hero-title'),
    heroDescription: document.getElementById('hero-description'),
    modeToggleCheckbox: document.getElementById('mode-toggle-checkbox'),
    btnQuickOn: document.getElementById('btn-quick-on'),
    btnQuickOff: document.getElementById('btn-quick-off'),

    prewalkBox: document.getElementById('prewalk-box'),
    prewalkPill: document.getElementById('prewalk-pill'),
    prewalkSteps: document.getElementById('prewalk-steps'),
    pwStepTodo: document.getElementById('pw-step-todo'),
    pwStepEdit: document.getElementById('pw-step-edit'),
    pwStepEditLabel: document.getElementById('pw-step-edit-label'),
    prewalkHint: document.getElementById('prewalk-hint'),
    btnPrewalk: document.getElementById('btn-prewalk'),
    btnPrewalkCancel: document.getElementById('btn-prewalk-cancel'),
    tierButtons: Array.from(document.querySelectorAll('.tier-opt')),

    workersSummary: document.getElementById('workers-summary'),
    countActive: document.getElementById('count-active'),
    countSettled: document.getElementById('count-settled'),
    countAll: document.getElementById('count-all'),
    workerTabButtons: Array.from(document.querySelectorAll('.worker-tab')),
    btnWorkerScope: document.getElementById('btn-worker-scope'),
    workerList: document.getElementById('worker-list'),
    workersEmpty: document.getElementById('workers-empty'),
    workersEmptyTitle: document.getElementById('workers-empty-title'),
    workersEmptyText: document.getElementById('workers-empty-text'),
    btnShowAllWorkers: document.getElementById('btn-show-all-workers'),

    gateBadge: document.getElementById('gate-badge'),
    chipsDisabled: document.getElementById('chips-disabled'),
    chipsAllowed: document.getElementById('chips-allowed'),

    directorCount: document.getElementById('director-count'),
    directorWarn: document.getElementById('director-warn'),
    directorList: document.getElementById('director-list'),
    directorEmpty: document.getElementById('director-empty'),
    directorEmptyTitle: document.getElementById('director-empty-title'),
    directorEmptyText: document.getElementById('director-empty-text'),

    footerHost: document.getElementById('footer-host'),
    footerSync: document.getElementById('footer-sync'),
    toastStack: document.getElementById('toast-stack'),
  };

  function apiFetch(url, options = {}) {
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      return window.sidecar.fetch(url, options);
    }
    return fetch(url, options);
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function formatTime(timestamp) {
    if (!timestamp) return '';
    const d = new Date(timestamp);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-CN', { hour12: false });
  }

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const mins = Math.floor(sec / 60);
    const remSec = Math.round(sec % 60);
    if (mins < 60) return `${mins}m${remSec}s`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h${mins % 60}m`;
  }

  function showToast(message, tone = 'info') {
    if (!el.toastStack) return;
    const item = document.createElement('div');
    item.className = `toast-item${tone === 'ok' ? ' tone-ok' : tone === 'err' ? ' tone-err' : ''}`;
    item.textContent = message;
    el.toastStack.appendChild(item);
    while (el.toastStack.children.length > 3) {
      el.toastStack.removeChild(el.toastStack.firstChild);
    }
    setTimeout(() => {
      item.remove();
    }, tone === 'err' ? 4200 : 2400);
  }

  async function copyToClipboard(text, label) {
    if (!text) {
      showToast('没有可复制的内容', 'err');
      return;
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        showToast(`已复制${label ? ` ${label}` : ''}`, 'ok');
        return;
      }
    } catch {
      // Fall through to execCommand fallback for non-HTTPS local webviews
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      if (copied) {
        showToast(`已复制${label ? ` ${label}` : ''}`, 'ok');
      } else {
        showToast('剪贴板不可用，请手动选中复制', 'err');
      }
    } catch (err) {
      showToast(`复制失败: ${err.message}`, 'err');
    }
  }

  function setAlertBanner(title, message) {
    if (!el.alertBanner) return;
    if (!message) {
      el.alertBanner.hidden = true;
      return;
    }
    el.alertBanner.hidden = false;
    if (el.alertBannerTitle) el.alertBannerTitle.textContent = title || '异常';
    if (el.alertBannerMsg) el.alertBannerMsg.textContent = message;
  }

  function updateConnectionUi({ state, detail }) {
    if (el.connBadge) {
      el.connBadge.classList.remove('is-loading', 'is-ok', 'is-err', 'is-warn');
      if (state === 'ok') el.connBadge.classList.add('is-ok');
      else if (state === 'warn') el.connBadge.classList.add('is-warn');
      else if (state === 'err') el.connBadge.classList.add('is-err');
      else el.connBadge.classList.add('is-loading');
    }
    if (el.connText) {
      el.connText.textContent =
        state === 'ok' ? '已同步' : state === 'warn' ? '状态异常' : state === 'err' ? '离线' : '连接中';
    }
    if (el.footerSync) {
      if (state === 'ok') {
        el.footerSync.textContent = autoRefreshEnabled
          ? `已同步 (${formatTime(Date.now())})`
          : `已同步 · 自动暂停 (${formatTime(Date.now())})`;
      } else if (state === 'warn') {
        el.footerSync.textContent = `状态文件异常 (${formatTime(Date.now())})`;
      } else if (state === 'err') {
        el.footerSync.textContent = `离线 · ${detail || '无法连接服务'}`;
      } else {
        el.footerSync.textContent = '连接中...';
      }
    }
  }

  async function fetchStatus({ manual = false } = {}) {
    const seq = ++fetchSeq;
    if (activeFetchController) {
      activeFetchController.abort();
    }
    const controller = new AbortController();
    activeFetchController = controller;

    try {
      const query = selectedSessionId ? `?conversationId=${encodeURIComponent(selectedSessionId)}` : '';
      const res = await apiFetch(`/api/status${query}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) {
        let errText = `HTTP ${res.status}`;
        try {
          const errJson = await res.json();
          if (errJson && errJson.error) errText = errJson.error;
        } catch {
          // keep HTTP status text
        }
        throw new Error(errText);
      }
      const data = await res.json();
      if (seq !== fetchSeq) return; // stale response guard

      currentStatus = data;
      renderUI(data);

      if (data.stateOk === false) {
        updateConnectionUi({ state: 'warn' });
        setAlertBanner('状态文件读取异常', data.stateError || 'omp-vibe-state.json 格式损坏或不可读，写入已保护性禁用。');
      } else {
        updateConnectionUi({ state: 'ok' });
        setAlertBanner('', '');
      }

      if (manual) {
        showToast(data.stateOk === false ? '刷新完成（状态文件存在异常）' : '状态已刷新', data.stateOk === false ? 'err' : 'ok');
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (seq !== fetchSeq) return;
      const msg = err && err.message ? err.message : '网络请求失败';
      updateConnectionUi({ state: 'err', detail: msg });
      setAlertBanner('无法连接到 Vibe 面板后端', msg);
      if (manual) {
        showToast(`刷新失败: ${msg}`, 'err');
      }
    } finally {
      if (activeFetchController === controller) {
        activeFetchController = null;
      }
    }
  }

  function scheduleNextPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (!autoRefreshEnabled || document.hidden) return;
    pollTimer = setTimeout(async () => {
      await fetchStatus();
      scheduleNextPoll();
    }, POLL_MS);
  }

  async function postJsonAction(endpoint, payload) {
    const res = await apiFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      // handled below
    }
    if (!res.ok || (data && data.ok === false)) {
      const msg = (data && data.error) || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return data;
  }

  async function toggleMode(action) {
    if (isTogglingMode) return;
    isTogglingMode = true;
    const prevEnabled = Boolean(currentStatus && currentStatus.enabled);
    setModeBusy(true);

    try {
      const targetConvId = selectedSessionId || (currentStatus && currentStatus.conversationId) || 'global';
      const data = await postJsonAction('/api/toggle', {
        action,
        conversationId: targetConvId,
      });
      currentStatus = data;
      renderUI(data);
      updateConnectionUi({ state: 'ok' });
      setAlertBanner('', '');
      showToast(data.enabled ? '已切换至 Director 编排模式' : '已退出 Vibe Mode 并清理活跃 Worker', 'ok');
    } catch (err) {
      // Revert switch visual state honestly on failure
      if (el.modeToggleCheckbox) el.modeToggleCheckbox.checked = prevEnabled;
      showToast(`模式切换失败: ${err.message}`, 'err');
    } finally {
      isTogglingMode = false;
      setModeBusy(false);
    }
  }

  async function togglePrewalk(action, intoOverride) {
    if (isTogglingPrewalk) return;
    isTogglingPrewalk = true;
    setPrewalkBusy(true);

    try {
      const targetConvId = selectedSessionId || (currentStatus && currentStatus.conversationId) || 'global';
      const pw = getSessionPrewalk(currentStatus);
      const finalAction = action || (pw.armed ? 'off' : (pw.done ? 'restart' : 'arm'));
      const into = intoOverride || selectedPrewalkInto || pw.into || 'fast';
      const data = await postJsonAction('/api/prewalk', {
        action: finalAction,
        into,
        conversationId: targetConvId,
      });
      userPickedPrewalkTier = false;
      currentStatus = data;
      renderUI(data);
      const nextPw = getSessionPrewalk(data);
      showToast(
        nextPw.armed ? `Prewalk 已武装 → ${String(nextPw.into || 'fast').toUpperCase()}` : 'Prewalk 交接已取消',
        'ok',
      );
    } catch (err) {
      showToast(`Prewalk 切换失败: ${err.message}`, 'err');
    } finally {
      isTogglingPrewalk = false;
      setPrewalkBusy(false);
    }
  }

  async function killWorker(workerId) {
    if (!workerId || killingWorkers.has(workerId)) return;
    killingWorkers.add(workerId);
    confirmKillMap.delete(workerId);
    renderWorkers(currentStatus, true);

    try {
      const targetConvId = selectedSessionId || (currentStatus && currentStatus.conversationId) || null;
      const data = await postJsonAction('/api/kill-worker', {
        workerId,
        conversationId: targetConvId,
      });
      currentStatus = data;
      renderUI(data);
      showToast(`已终止 Worker: ${workerId}`, 'ok');
    } catch (err) {
      showToast(`终止 Worker 失败: ${err.message}`, 'err');
    } finally {
      killingWorkers.delete(workerId);
      renderWorkers(currentStatus, true);
    }
  }

  function setModeBusy(busy) {
    const sw = el.modeToggleCheckbox?.closest('.agy-switch');
    if (sw) sw.classList.toggle('loading', busy);
    const stateBlocked = Boolean(currentStatus && currentStatus.stateOk === false);
    if (el.modeToggleCheckbox) el.modeToggleCheckbox.disabled = busy || stateBlocked;
    if (el.btnQuickOn) el.btnQuickOn.disabled = busy || stateBlocked || Boolean(currentStatus && currentStatus.enabled);
    if (el.btnQuickOff) el.btnQuickOff.disabled = busy || stateBlocked || !Boolean(currentStatus && currentStatus.enabled);
  }

  function setPrewalkBusy(busy) {
    const stateBlocked = Boolean(currentStatus && currentStatus.stateOk === false);
    const lock = busy || stateBlocked;
    if (el.btnPrewalk) el.btnPrewalk.disabled = lock;
    if (el.btnPrewalkCancel) el.btnPrewalkCancel.disabled = lock;
    for (const btn of el.tierButtons) {
      btn.disabled = lock;
    }
  }

  function getSessionPrewalk(data) {
    return (data && data.session && data.session.prewalk) || (data && data.prewalk) || {
      armed: false,
      into: 'fast',
      todoSeen: false,
      done: false,
      needsTodo: false,
    };
  }

  // =========================================================================
  // Rendering (Diff-Guarded to Prevent Focus/Scroll/Dropdown Clobbering)
  // =========================================================================
  function renderUI(data) {
    if (!data) return;
    const isEnabled = Boolean(data.enabled);
    const stateBlocked = data.stateOk === false;

    renderSessionSelect(data);

    // 1. Hero Mode Card
    if (el.heroCard) {
      el.heroCard.classList.toggle('is-on', isEnabled);
      el.heroCard.classList.toggle('is-off', !isEnabled);
    }
    if (el.statusPill) {
      el.statusPill.classList.remove('is-loading');
      el.statusPill.classList.toggle('on', isEnabled);
      el.statusPill.classList.toggle('off', !isEnabled);
    }
    if (el.statusText) {
      el.statusText.textContent = isEnabled ? 'Vibe Mode: ON' : 'Normal Mode: OFF';
    }
    if (el.heroTitle) {
      el.heroTitle.textContent = isEnabled ? 'Director 编排模式已激活' : '常规直写模式 (Normal Mode)';
    }
    if (el.heroDescription) {
      el.heroDescription.textContent = isEnabled
        ? '主会话直接编辑与终端工具已由 PreToolUse 钩子隔离，仅保留只读抽检与 Worker 并发编排。'
        : '主会话全部常规开发工具已放行，可随时开启 Director 模式将任务拆分给 fast / good 工作机。';
    }
    if (el.modeToggleCheckbox && !isTogglingMode) {
      el.modeToggleCheckbox.checked = isEnabled;
      el.modeToggleCheckbox.disabled = stateBlocked;
    }

    const sessionActiveCount = typeof data.activeCount === 'number' ? data.activeCount : 0;
    if (el.btnQuickOn && !isTogglingMode) {
      el.btnQuickOn.disabled = stateBlocked || isEnabled;
    }
    if (el.btnQuickOff && !isTogglingMode) {
      el.btnQuickOff.disabled = stateBlocked || !isEnabled;
      el.btnQuickOff.textContent = sessionActiveCount > 0 ? `退出并清理 (${sessionActiveCount})` : '退出并清理';
      el.btnQuickOff.classList.toggle('agy-btn-danger-outline', isEnabled);
      el.btnQuickOff.classList.toggle('agy-btn-outline', !isEnabled);
    }

    // 2. Prewalk Sub-Panel
    renderPrewalk(data);

    // 3. Worker TV Wall
    renderWorkers(data, false);

    // 4. Tool Gate Policy (driven by backend payload)
    renderToolGate(data);

    // 5. Director Messages
    renderDirectorMessages(data);

    // 6. Footer Host
    if (el.footerHost) {
      el.footerHost.textContent = window.location.host || 'localhost';
    }
  }

  function renderSessionSelect(data) {
    if (!el.sessionSelect) return;
    const sessions = data.sessions || {};
    const sessionKeys = Object.keys(sessions);
    const activeVal = selectedSessionId || data.conversationId || data.lastParentId || '';

    const entries = [];
    if (sessionKeys.length === 0) {
      entries.push({ value: '', label: '暂无历史会话（默认全局）' });
    } else {
      for (const sid of sessionKeys) {
        const sess = sessions[sid] || {};
        const badge = sess.enabled ? '● ON' : '○ OFF';
        const pwTag = sess.prewalk && sess.prewalk.armed ? ' · PW' : '';
        const shortId = sid.length > 18 ? `${sid.slice(0, 8)}…${sid.slice(-6)}` : sid;
        entries.push({ value: sid, label: `${badge}${pwTag}  ${shortId}` });
      }
      if (activeVal && activeVal !== 'global' && !sessions[activeVal]) {
        const shortId = activeVal.length > 18 ? `${activeVal.slice(0, 8)}…${activeVal.slice(-6)}` : activeVal;
        entries.unshift({ value: activeVal, label: `○ 当前  ${shortId}` });
      }
    }

    const sig = JSON.stringify({ activeVal, entries });
    if (sig === lastSessionSelectSig) return;
    // Do not clobber the native <select> popup while user has focus on it unless option list changed
    const listSig = JSON.stringify(entries);
    if (document.activeElement === el.sessionSelect && lastSessionSelectSig.includes(listSig)) {
      return;
    }
    lastSessionSelectSig = sig;

    let html = '';
    for (const opt of entries) {
      const isSelected = opt.value === activeVal || (opt.value === '' && activeVal === 'global');
      const selectedAttr = isSelected ? ' selected' : '';
      html += `<option value="${escapeHtml(opt.value)}"${selectedAttr}>${escapeHtml(opt.label)}</option>`;
    }
    el.sessionSelect.innerHTML = html;
  }

  function renderPrewalk(data) {
    const pw = getSessionPrewalk(data);
    const stateBlocked = data.stateOk === false;
    const serverTier = pw.into || 'fast';
    if (!userPickedPrewalkTier && (pw.armed || pw.done)) {
      selectedPrewalkInto = serverTier;
    }
    const displayTier = pw.armed || pw.done ? serverTier : selectedPrewalkInto;

    for (const btn of el.tierButtons) {
      const isAct = btn.dataset.into === selectedPrewalkInto;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
      btn.disabled = isTogglingPrewalk || stateBlocked;
    }

    if (el.prewalkBox) {
      el.prewalkBox.classList.toggle('is-armed', Boolean(pw.armed));
      el.prewalkBox.classList.toggle('is-done', Boolean(!pw.armed && pw.done));
    }

    if (el.prewalkPill) {
      el.prewalkPill.classList.remove('is-off', 'is-armed', 'is-done');
      if (pw.armed) {
        el.prewalkPill.classList.add('is-armed');
        el.prewalkPill.textContent = pw.todoSeen ? `待首改 → ${displayTier.toUpperCase()}` : `已武装 → ${displayTier.toUpperCase()}`;
      } else if (pw.done) {
        el.prewalkPill.classList.add('is-done');
        el.prewalkPill.textContent = `已交接 → ${displayTier.toUpperCase()}`;
      } else {
        el.prewalkPill.classList.add('is-off');
        el.prewalkPill.textContent = '未武装';
      }
    }

    if (el.prewalkSteps) {
      el.prewalkSteps.hidden = !(pw.armed || pw.done);
    }
    if (el.pwStepTodo) {
      el.pwStepTodo.classList.toggle('is-complete', Boolean(pw.todoSeen || pw.done));
      el.pwStepTodo.classList.toggle('is-current', Boolean(pw.armed && !pw.todoSeen));
    }
    if (el.pwStepEdit) {
      el.pwStepEdit.classList.toggle('is-complete', Boolean(pw.done && !pw.armed));
      el.pwStepEdit.classList.toggle('is-current', Boolean(pw.armed && pw.todoSeen));
    }
    if (el.pwStepEditLabel) {
      el.pwStepEditLabel.textContent = `2. 首改交接 → ${String(displayTier).toUpperCase()}`;
    }

    if (el.prewalkHint) {
      if (pw.armed && data.enabled) {
        el.prewalkHint.textContent = 'Vibe Mode 开启期间主会话直写受限，已武装的 Prewalk 将静候退出 Vibe 后生效。';
      } else if (pw.armed && pw.needsTodo) {
        el.prewalkHint.textContent = '检测到未建清单前的编辑：请先用 manage_task 建立有序 todos，首次 edit 后才会触发交接。';
      } else if (pw.armed && pw.todoSeen) {
        el.prewalkHint.textContent = `Todo 门禁已开启：下一次 edit_file / write_file 落地后自动切换为 ${displayTier.toUpperCase()} 实现风格。`;
      } else if (pw.armed) {
        el.prewalkHint.textContent = `等待 manage_task 建立有序清单与首次改动（只读调查不会消耗一次性交接）。`;
      } else if (pw.done) {
        el.prewalkHint.textContent = `一次性交接已消耗（→ ${displayTier.toUpperCase()}），可点“重新武装”开启新一轮规划。`;
      } else {
        el.prewalkHint.textContent = '同一常规会话内先用强模型调查与建 todos，首次改动后切快实现风格收尾。';
      }
    }

    if (el.btnPrewalk && !isTogglingPrewalk) {
      el.btnPrewalk.disabled = stateBlocked;
      if (pw.armed) {
        el.btnPrewalk.textContent = `重新武装 (${selectedPrewalkInto.toUpperCase()})`;
      } else if (pw.done) {
        el.btnPrewalk.textContent = `重新武装 (${selectedPrewalkInto.toUpperCase()})`;
      } else {
        el.btnPrewalk.textContent = `武装 Prewalk (${selectedPrewalkInto.toUpperCase()})`;
      }
    }

    if (el.btnPrewalkCancel && !isTogglingPrewalk) {
      el.btnPrewalkCancel.hidden = !pw.armed;
      el.btnPrewalkCancel.disabled = stateBlocked;
    }
  }

  function renderToolGate(data) {
    const isEnabled = Boolean(data.enabled);
    const disabledTools = Array.isArray(data.disabledTools) ? data.disabledTools : [];
    const enabledTools = Array.isArray(data.enabledTools) ? data.enabledTools : [];

    const sig = JSON.stringify({ isEnabled, disabledTools, enabledTools });
    if (sig === lastGateSig) return;
    lastGateSig = sig;

    if (el.gateBadge) {
      el.gateBadge.textContent = isEnabled ? 'PreToolUse 拦截生效' : '常规全量放行';
      el.gateBadge.classList.toggle('tone-active', isEnabled);
      el.gateBadge.classList.toggle('tone-primary', !isEnabled);
    }

    if (el.chipsDisabled) {
      if (disabledTools.length > 0) {
        el.chipsDisabled.innerHTML = disabledTools
          .map((t) => `<span class="tool-chip chip-err">${escapeHtml(t)}</span>`)
          .join('');
      } else {
        el.chipsDisabled.innerHTML = '<span class="tool-chip chip-neutral">当前无被拦截工具（全部常规工具可用）</span>';
      }
    }

    if (el.chipsAllowed) {
      if (enabledTools.length > 0) {
        el.chipsAllowed.innerHTML = enabledTools
          .map((t) => {
            const lower = String(t).toLowerCase();
            let cls = 'chip-ok';
            if (lower.includes('vibe-fast') || lower.includes('vibe-good') || lower.includes('subagent')) {
              cls = 'chip-purple';
            } else if (lower.startsWith('vibe_')) {
              cls = 'chip-primary';
            }
            return `<span class="tool-chip ${cls}">${escapeHtml(t)}</span>`;
          })
          .join('');
      } else {
        el.chipsAllowed.innerHTML = '<span class="tool-chip chip-neutral">未上报开放工具列表</span>';
      }
    }
  }

  function getWorkerStatusMeta(w) {
    if (w.killed || w.state === 'dead') {
      return {
        cls: 'state-dead',
        pillCls: '',
        label: '已终止',
        title: 'Worker 会话已终止，仅保留历史记录',
        live: false,
      };
    }
    if (w.state === 'starting') {
      return {
        cls: 'state-starting',
        pillCls: 'is-live',
        label: '启动中',
        title: '正在启动 Worker 进程',
        live: true,
      };
    }
    if (w.state === 'running') {
      return {
        cls: 'state-running',
        pillCls: 'is-live',
        label: '运行中',
        title: '正在执行当前轮次任务',
        live: true,
      };
    }
    if (w.settledStatus === 'failed' || w.lastError) {
      return {
        cls: 'state-failed',
        pillCls: 'is-err',
        label: '上次失败 · 待命',
        title: '持久会话仍在，可通过 vibe_send 重试，或点击「终止」销毁',
        live: false,
      };
    }
    if (w.state === 'idle') {
      return {
        cls: 'state-idle',
        pillCls: 'is-ok',
        label: '待命',
        title: '持久会话待命中，可通过 vibe_send 继续发送指令',
        live: false,
      };
    }
    return {
      cls: '',
      pillCls: '',
      label: w.state || '状态未知',
      title: 'Worker 当前状态',
      live: false,
    };
  }

  function renderWorkers(data, force) {
    if (!data || !el.workerList) return;

    // Clean expired kill confirmations
    const now = Date.now();
    for (const [wid, exp] of confirmKillMap.entries()) {
      if (exp <= now) confirmKillMap.delete(wid);
    }

    const activePool = workerScopeAll
      ? (Array.isArray(data.allActiveWorkers) ? data.allActiveWorkers : [])
      : (Array.isArray(data.activeWorkers) ? data.activeWorkers : []);
    const settledPool = workerScopeAll
      ? (Array.isArray(data.allSettledWorkers) ? data.allSettledWorkers : [])
      : (Array.isArray(data.settledWorkers) ? data.settledWorkers : []);
    const totalPool = [...activePool, ...settledPool];

    const hiddenOtherCount = Math.max(
      0,
      ((data.allActiveCount || 0) + (data.allSettledCount || 0)) -
      ((data.activeCount || 0) + (data.settledCount || 0)),
    );

    if (el.countActive) el.countActive.textContent = String(activePool.length);
    if (el.countSettled) el.countSettled.textContent = String(settledPool.length);
    if (el.countAll) el.countAll.textContent = String(totalPool.length);

    if (el.workersSummary) {
      el.workersSummary.textContent =
        settledPool.length > 0
          ? `${activePool.length} 活跃 · ${settledPool.length} 历史`
          : `${activePool.length} 活跃`;
      el.workersSummary.classList.toggle('tone-primary', activePool.length > 0);
    }

    if (el.btnWorkerScope) {
      el.btnWorkerScope.classList.toggle('is-all', workerScopeAll);
      el.btnWorkerScope.setAttribute('aria-pressed', String(workerScopeAll));
      el.btnWorkerScope.textContent = workerScopeAll
        ? '全部会话'
        : (hiddenOtherCount > 0 ? `当前会话 (+${hiddenOtherCount})` : '当前会话');
    }

    const list = workerFilter === 'active' ? activePool : workerFilter === 'settled' ? settledPool : totalPool;

    const sigObj = {
      stateOk: data.stateOk !== false,
      workerFilter,
      workerScopeAll,
      killing: [...killingWorkers],
      confirming: [...confirmKillMap.keys()],
      list: list.map((w) => ({
        id: w.id,
        key: w.key,
        state: w.state,
        killed: w.killed,
        settledStatus: w.settledStatus,
        turns: w.turns,
        queued: w.queued,
        currentTool: w.currentTool,
        traceLen: Array.isArray(w.trace) ? w.trace.length : 0,
        lastTrace: Array.isArray(w.trace) && w.trace.length ? w.trace[w.trace.length - 1] : '',
        outputTail: w.outputTail,
        lastError: w.lastError,
        lastActivityAt: w.lastActivityAt,
        turnStartedAt: w.turnStartedAt,
        durationBucket: w.state === 'running' || w.state === 'starting' ? null : w.durationMs,
        conversationId: w.conversationId,
      })),
    };
    const sig = JSON.stringify(sigObj);
    if (!force && sig === lastWorkerSig) {
      refreshLiveWorkerDurations();
      return;
    }
    lastWorkerSig = sig;

    if (list.length === 0) {
      el.workerList.innerHTML = '';
      el.workerList.hidden = true;
      if (el.workersEmpty) el.workersEmpty.hidden = false;
      if (el.workersEmptyTitle) {
        el.workersEmptyTitle.textContent =
          workerFilter === 'settled' ? '暂无历史 Worker 记录' : '暂无活跃 Worker';
      }
      if (el.workersEmptyText) {
        if (workerFilter === 'active' && settledPool.length > 0) {
          el.workersEmptyText.innerHTML = `当前无活跃 Worker；切换到「历史」可查看 <code>${settledPool.length}</code> 条已结束记录。`;
        } else if (!workerScopeAll && hiddenOtherCount > 0) {
          el.workersEmptyText.innerHTML = `当前会话下暂无匹配的 Worker，但其他会话共有 <code>${hiddenOtherCount}</code> 个 Worker 记录。`;
        } else {
          el.workersEmptyText.innerHTML =
            '开启 Vibe Mode 后，通过 <code>/vibe &lt;任务&gt;</code> 或 <code>vibe_spawn</code> 派发 <code>fast</code> / <code>good</code> 工作机，将在此实时展示工具链与输出。';
        }
      }
      if (el.btnShowAllWorkers) {
        el.btnShowAllWorkers.hidden = !(!workerScopeAll && hiddenOtherCount > 0);
        if (!el.btnShowAllWorkers.hidden) {
          el.btnShowAllWorkers.textContent = `切换查看全部会话 (${(data.allActiveCount || 0) + (data.allSettledCount || 0)})`;
        }
      }
      return;
    }

    el.workerList.hidden = false;
    if (el.workersEmpty) el.workersEmpty.hidden = true;

    const canOpenConv = Boolean(window.sidecar && window.sidecar.ui && typeof window.sidecar.ui.toggleConversation === 'function');
    let html = '';

    for (const w of list) {
      const wid = w.id || w.key || '';
      const meta = getWorkerStatusMeta(w);
      const cliLower = String(w.cli || '').toLowerCase();
      const tierCls = cliLower === 'fast' ? 'tier-fast' : cliLower === 'good' ? 'tier-good' : 'tier-missing';
      const tierLabel = cliLower ? cliLower.toUpperCase() : '未标注';
      const isKilling = killingWorkers.has(wid);
      const isConfirming = confirmKillMap.has(wid);
      const trace = Array.isArray(w.trace) ? w.trace : [];
      const traceOpenAttr = openTraceWorkerIds.has(wid) ? ' open' : '';
      const hasRealConvId = Boolean(w.conversationId && !String(w.conversationId).startsWith('vibe-'));
      const durText = formatDuration(w.durationMs);

      const metaChips = [];
      if (w.model) metaChips.push(`<span class="worker-meta-chip">${escapeHtml(w.model)}</span>`);
      else metaChips.push('<span class="worker-meta-chip">模型未记录</span>');
      if (w.turns) metaChips.push(`<span class="worker-meta-chip">${escapeHtml(w.turns)}t</span>`);
      if (w.queued > 0) metaChips.push(`<span class="worker-meta-chip is-queue">+${escapeHtml(w.queued)}q 排队</span>`);
      const liveAttr = meta.live && typeof w.turnStartedAt === 'number'
        ? ` data-live-start="${escapeHtml(w.turnStartedAt)}"`
        : '';
      metaChips.push(`<span class="worker-meta-chip"${liveAttr}>${escapeHtml(durText)}</span>`);
      if (w.killed && w.killedReason) {
        metaChips.push(`<span class="worker-meta-chip">${escapeHtml(w.killedReason)}</span>`);
      }

      const outputText = Array.isArray(w.outputTail) && w.outputTail.length > 0
        ? w.outputTail.join('\n')
        : '';

      html += `
        <article class="worker-card ${meta.cls}" data-worker-id="${escapeHtml(wid)}">
          <div class="worker-head">
            <div class="worker-ident">
              <span class="tier-tag ${tierCls}">${escapeHtml(tierLabel)}</span>
              <span class="worker-name">${escapeHtml(wid || '(无 ID)')}</span>
            </div>
            <div class="worker-head-right">
              <span class="worker-state-pill ${meta.pillCls}" title="${escapeHtml(meta.title)}">
                ${meta.live ? '<span class="live-pulse"></span>' : ''}
                <span>${escapeHtml(meta.label)}</span>
              </span>
              ${!w.killed && wid ? `
                <button
                  type="button"
                  class="btn-kill-worker${isConfirming ? ' is-confirm' : ''}"
                  data-kill-worker="${escapeHtml(wid)}"
                  ${isKilling || data.stateOk === false ? 'disabled' : ''}
                >${isKilling ? '终止中...' : (isConfirming ? '确认终止' : '终止')}</button>
              ` : ''}
            </div>
          </div>

          <div class="worker-meta">${metaChips.join('')}</div>

          ${w.turnMessage ? `<div class="worker-prompt">&gt; ${escapeHtml(w.turnMessage)}</div>` : ''}

          ${w.lastError ? `<div class="worker-error-box">错误: ${escapeHtml(w.lastError)}</div>` : ''}

          ${(trace.length > 0 || (meta.live && w.currentTool)) ? `
            <details class="worker-trace-details" data-trace-worker="${escapeHtml(wid)}"${traceOpenAttr}>
              <summary class="worker-trace-summary">
                <span class="worker-trace-label">
                  <svg class="trace-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="9 6 15 12 9 18"/>
                  </svg>
                  <span>工具调用 (${trace.length})</span>
                </span>
                ${meta.live && w.currentTool ? `
                  <span class="worker-trace-active" title="${escapeHtml(w.currentTool)}">
                    <span class="trace-live-dot" aria-hidden="true"></span>
                    <span class="worker-trace-active-text">${escapeHtml(w.currentTool)}</span>
                  </span>
                ` : ''}
              </summary>
              <div class="worker-trace-list" data-native-scrollbar="true">
                ${trace.slice(-16).map((t) => `<div class="worker-trace-line">└─ ${escapeHtml(t)}</div>`).join('')}
              </div>
            </details>
          ` : ''}

          ${outputText ? `<div class="worker-output-tail" data-native-scrollbar="true">${escapeHtml(outputText)}</div>` : ''}

          <div class="worker-foot">
            <div class="worker-foot-actions">
              ${hasRealConvId && canOpenConv ? `
                <button type="button" class="link-btn" data-open-conv="${escapeHtml(w.conversationId)}">打开会话</button>
              ` : ''}
              ${hasRealConvId ? `
                <button type="button" class="link-btn" data-copy-conv="conversation://${escapeHtml(w.conversationId)}">复制链接</button>
              ` : ''}
            </div>
            <span>${w.lastActivityAt ? `活跃 ${escapeHtml(formatTime(w.lastActivityAt))}` : ''}</span>
          </div>
        </article>
      `;
    }

    el.workerList.innerHTML = html;
  }

  function refreshLiveWorkerDurations() {
    if (!el.workerList) return;
    const nodes = el.workerList.querySelectorAll('[data-live-start]');
    const now = Date.now();
    for (const node of nodes) {
      const start = Number(node.getAttribute('data-live-start'));
      if (Number.isFinite(start) && start > 0) {
        node.textContent = formatDuration(Math.max(0, now - start));
      }
    }
  }

  function renderDirectorMessages(data) {
    const msgs = Array.isArray(data.directorMessages) ? data.directorMessages : [];
    const total = typeof data.directorTotal === 'number' ? data.directorTotal : msgs.length;
    const status = data.directorStatus || 'ok';
    const dirError = data.directorError || null;
    const parseErrors = typeof data.directorParseErrors === 'number' ? data.directorParseErrors : 0;

    if (el.directorCount) {
      el.directorCount.textContent = total > 0 ? `近 ${msgs.length} / 共 ${total} 条` : '0 条';
    }

    if (el.directorWarn) {
      if (status === 'read_error' || status === 'invalid_id') {
        el.directorWarn.hidden = false;
        el.directorWarn.textContent = `Transcript 读取失败: ${dirError || status}`;
      } else if (parseErrors > 0) {
        el.directorWarn.hidden = false;
        el.directorWarn.textContent = `提示: Transcript 尾部包含 ${parseErrors} 行无法解析的记录（已跳过）。`;
      } else {
        el.directorWarn.hidden = true;
      }
    }

    if (!el.directorList) return;

    const sig = JSON.stringify({
      status,
      dirError,
      expanded: [...expandedDirectorKeys],
      msgs: msgs.map((m) => [m.step, m.createdAt, m.toolCalls, m.truncated, (m.preview || '').length, (m.preview || '').slice(0, 64)]),
    });
    if (sig === lastDirectorSig) return;
    lastDirectorSig = sig;

    if (msgs.length === 0) {
      el.directorList.innerHTML = '';
      el.directorList.hidden = true;
      if (el.directorEmpty) el.directorEmpty.hidden = false;

      if (el.directorEmptyTitle && el.directorEmptyText) {
        if (status === 'global_session') {
          el.directorEmptyTitle.textContent = '尚未选定具体会话';
          el.directorEmptyText.textContent = '当前处于全局默认视图，请先在顶部下拉框选择一个具体会话以查看主代理回复。';
        } else if (status === 'read_error' || status === 'invalid_id') {
          el.directorEmptyTitle.textContent = '无法读取主代理消息';
          el.directorEmptyText.textContent = dirError || 'Transcript 文件不可读或会话 ID 非法。';
        } else if (status === 'not_found') {
          el.directorEmptyTitle.textContent = '尚未生成 Transcript';
          el.directorEmptyText.textContent = '该会话目录下尚未找到 brain transcript 日志文件。';
        } else {
          el.directorEmptyTitle.textContent = '暂无主代理消息';
          el.directorEmptyText.textContent = '当前会话尚无带文本内容的 assistant 回复记录。';
        }
      }
      return;
    }

    el.directorList.hidden = false;
    if (el.directorEmpty) el.directorEmpty.hidden = true;

    let html = '';
    msgs.forEach((m, idx) => {
      const msgKey = `${m.step ?? idx}:${m.createdAt ?? ''}`;
      const fullText = m.preview || '';
      const isLong = fullText.length > DIRECTOR_COLLAPSE_LEN;
      const isExpanded = expandedDirectorKeys.has(msgKey);
      const shownText = isLong && !isExpanded ? `${fullText.slice(0, DIRECTOR_COLLAPSE_LEN)}…` : fullText;

      const meta = [];
      if (m.step !== null && m.step !== undefined) meta.push(`#${m.step}`);
      if (m.createdAt) meta.push(formatTime(m.createdAt));
      if (m.toolCalls) meta.push(`${m.toolCalls} 工具`);

      html += `
        <article class="director-msg">
          <div class="director-msg-head">
            <div class="director-msg-meta">
              <span class="director-badge">主代理</span>
              ${meta.length ? `<span class="director-meta-text">${escapeHtml(meta.join(' · '))}</span>` : ''}
              ${m.truncated ? '<span class="director-meta-text">已截断</span>' : ''}
            </div>
            <div class="director-msg-actions">
              ${isLong ? `
                <button type="button" class="text-action-btn" data-toggle-director="${escapeHtml(msgKey)}">
                  ${isExpanded ? '收起' : '展开'}
                </button>
              ` : ''}
              <button type="button" class="text-action-btn" data-copy-director="${idx}">复制</button>
            </div>
          </div>
          <div class="director-msg-body${isExpanded ? ' is-expanded' : ''}" data-native-scrollbar="true">${escapeHtml(shownText)}</div>
        </article>
      `;
    });

    el.directorList.innerHTML = html;
  }

  // =========================================================================
  // Event Binding
  // =========================================================================
  function initEvents() {
    if (el.sessionSelect) {
      el.sessionSelect.addEventListener('change', (e) => {
        selectedSessionId = e.target.value;
        userPickedPrewalkTier = false;
        lastDirectorSig = '';
        lastWorkerSig = '';
        fetchStatus();
      });
    }

    if (el.btnCopySession) {
      el.btnCopySession.addEventListener('click', () => {
        const cid = selectedSessionId || (currentStatus && currentStatus.conversationId) || '';
        if (!cid || cid === 'global') {
          showToast('当前未选中具体会话 ID', 'err');
          return;
        }
        copyToClipboard(cid, '会话 ID');
      });
    }

    if (el.btnAutoRefresh) {
      el.btnAutoRefresh.addEventListener('click', () => {
        autoRefreshEnabled = !autoRefreshEnabled;
        el.btnAutoRefresh.classList.toggle('active', autoRefreshEnabled);
        el.btnAutoRefresh.setAttribute('aria-pressed', String(autoRefreshEnabled));
        if (el.autoRefreshLabel) {
          el.autoRefreshLabel.textContent = autoRefreshEnabled ? '自动' : '暂停';
        }
        if (autoRefreshEnabled) {
          fetchStatus().finally(scheduleNextPoll);
        } else if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
          updateConnectionUi({ state: currentStatus?.stateOk === false ? 'warn' : 'ok' });
        }
      });
    }

    if (el.btnRefresh) {
      el.btnRefresh.addEventListener('click', () => {
        el.btnRefresh.classList.add('rotating');
        fetchStatus({ manual: true }).finally(() => {
          setTimeout(() => el.btnRefresh.classList.remove('rotating'), 450);
          scheduleNextPoll();
        });
      });
    }

    if (el.btnAlertRetry) {
      el.btnAlertRetry.addEventListener('click', () => {
        fetchStatus({ manual: true }).finally(scheduleNextPoll);
      });
    }

    if (el.modeToggleCheckbox) {
      el.modeToggleCheckbox.addEventListener('change', (e) => {
        toggleMode(e.target.checked ? 'on' : 'off');
      });
    }

    if (el.btnQuickOn) {
      el.btnQuickOn.addEventListener('click', () => toggleMode('on'));
    }

    if (el.btnQuickOff) {
      el.btnQuickOff.addEventListener('click', () => toggleMode('off'));
    }

    for (const btn of el.tierButtons) {
      btn.addEventListener('click', () => {
        if (btn.disabled || isTogglingPrewalk || (currentStatus && currentStatus.stateOk === false)) return;
        const into = btn.dataset.into === 'good' ? 'good' : 'fast';
        selectedPrewalkInto = into;
        userPickedPrewalkTier = true;
        if (currentStatus) renderPrewalk(currentStatus);
      });
    }

    if (el.btnPrewalk) {
      el.btnPrewalk.addEventListener('click', () => {
        const pw = getSessionPrewalk(currentStatus);
        const action = pw.armed || pw.done ? 'restart' : 'arm';
        togglePrewalk(action, selectedPrewalkInto);
      });
    }

    if (el.btnPrewalkCancel) {
      el.btnPrewalkCancel.addEventListener('click', () => togglePrewalk('off'));
    }

    for (const tab of el.workerTabButtons) {
      tab.addEventListener('click', () => {
        const next = tab.dataset.filter || 'active';
        if (next === workerFilter) return;
        workerFilter = next;
        for (const t of el.workerTabButtons) {
          const isAct = t.dataset.filter === workerFilter;
          t.classList.toggle('active', isAct);
          t.setAttribute('aria-selected', String(isAct));
          if (isAct) t.setAttribute('data-pressed', '');
          else t.removeAttribute('data-pressed');
        }
        renderWorkers(currentStatus, true);
      });
    }

    if (el.btnWorkerScope) {
      el.btnWorkerScope.addEventListener('click', () => {
        workerScopeAll = !workerScopeAll;
        renderWorkers(currentStatus, true);
      });
    }

    if (el.btnShowAllWorkers) {
      el.btnShowAllWorkers.addEventListener('click', () => {
        workerScopeAll = true;
        workerFilter = 'all';
        for (const t of el.workerTabButtons) {
          const isAct = t.dataset.filter === 'all';
          t.classList.toggle('active', isAct);
          t.setAttribute('aria-selected', String(isAct));
          if (isAct) t.setAttribute('data-pressed', '');
          else t.removeAttribute('data-pressed');
        }
        renderWorkers(currentStatus, true);
      });
    }

    // Delegated Worker TV Wall interactions
    if (el.workerList) {
      el.workerList.addEventListener('click', (e) => {
        const killBtn = e.target.closest('[data-kill-worker]');
        if (killBtn) {
          const wid = killBtn.getAttribute('data-kill-worker');
          if (!wid) return;
          const now = Date.now();
          if (confirmKillMap.has(wid) && confirmKillMap.get(wid) > now) {
            killWorker(wid);
          } else {
            confirmKillMap.set(wid, now + CONFIRM_KILL_TTL_MS);
            renderWorkers(currentStatus, true);
            setTimeout(() => {
              if (confirmKillMap.has(wid) && confirmKillMap.get(wid) <= Date.now()) {
                confirmKillMap.delete(wid);
                renderWorkers(currentStatus, true);
              }
            }, CONFIRM_KILL_TTL_MS + 50);
          }
          return;
        }

        const openBtn = e.target.closest('[data-open-conv]');
        if (openBtn) {
          const cid = openBtn.getAttribute('data-open-conv');
          if (cid && window.sidecar && window.sidecar.ui && typeof window.sidecar.ui.toggleConversation === 'function') {
            window.sidecar.ui.toggleConversation(cid);
          }
          return;
        }

        const copyBtn = e.target.closest('[data-copy-conv]');
        if (copyBtn) {
          const link = copyBtn.getAttribute('data-copy-conv');
          copyToClipboard(link, '会话链接');
        }
      });

      el.workerList.addEventListener(
        'toggle',
        (e) => {
          const details = e.target;
          if (!details || details.tagName !== 'DETAILS') return;
          const wid = details.getAttribute('data-trace-worker');
          if (!wid) return;
          if (details.open) openTraceWorkerIds.add(wid);
          else openTraceWorkerIds.delete(wid);
        },
        true,
      );
    }

    // Delegated Director Messages actions
    if (el.directorList) {
      el.directorList.addEventListener('click', (e) => {
        const toggleBtn = e.target.closest('[data-toggle-director]');
        if (toggleBtn) {
          const key = toggleBtn.getAttribute('data-toggle-director');
          if (!key) return;
          if (expandedDirectorKeys.has(key)) expandedDirectorKeys.delete(key);
          else expandedDirectorKeys.add(key);
          if (currentStatus) renderDirectorMessages(currentStatus);
          return;
        }

        const copyBtn = e.target.closest('[data-copy-director]');
        if (copyBtn && currentStatus && Array.isArray(currentStatus.directorMessages)) {
          const idx = Number(copyBtn.getAttribute('data-copy-director'));
          const msg = currentStatus.directorMessages[idx];
          if (msg && msg.preview) {
            copyToClipboard(msg.preview, '主代理回复');
          }
        }
      });
    }

    // Delegated Quick Reference copy buttons
    document.addEventListener('click', (e) => {
      const cmdBtn = e.target.closest('[data-copy-cmd]');
      if (cmdBtn) {
        const cmd = cmdBtn.getAttribute('data-copy-cmd');
        copyToClipboard(cmd, cmd);
      }
    });

    // Pause polling when tab/webview is hidden; refresh immediately on focus return
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
      } else if (autoRefreshEnabled) {
        fetchStatus().finally(scheduleNextPoll);
      }
    });

    window.addEventListener('beforeunload', () => {
      if (pollTimer) clearTimeout(pollTimer);
      if (durationTimer) clearInterval(durationTimer);
      if (activeFetchController) activeFetchController.abort();
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (el.footerHost) {
      el.footerHost.textContent = window.location.host || 'localhost';
    }
    initEvents();
    fetchStatus().finally(scheduleNextPoll);
    durationTimer = setInterval(refreshLiveWorkerDurations, DURATION_TICK_MS);
  });
})();
