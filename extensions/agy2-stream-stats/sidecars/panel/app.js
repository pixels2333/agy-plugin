// Frontend controller for Antigravity Stream Stats (Enhanced Analytics Edition)

const sidecar = window.sidecar;
const $ = (id) => document.getElementById(id);

let currentTab = 'tab-conv';
let autoRefreshEnabled = true;
let autoRefreshTimer = null;
let isRefreshing = false;
let lastKnownConvId = null;
let fallbackConvId = null;
let selectedConvId = ''; // '' = 自动跟随当前/最新会话
let customSelectedConvMeta = null; // { id, title } 保留从历史列表跳转的会话选项
let selectedAgentScope = 'all'; // 'all' | 'main' | <subagentId>
let showAllSubagents = false;
let lastRenderedConvId = '';
let lastSuccessfulConvId = '';
let lastParentConvId = '';
let lastAgentsData = null;
let cachedConversations = [];
let cachedGlobalStats = null;
let chartRangeDays = 14;
let quotaShowLeft = false;
let quotaPlotRange = 'cycle'; // 'cycle' | '2d'
let lastQuotaData = null;
let auditRange = '48h'; // '24h' | '48h' | '7d' | 'all'
let lastAuditData = null;
let lastServerStatus = { checked: false, connected: false, error: '' };

// 请求序列与防并发竞态控制
let convReqSeq = 0;
let convAbortCtrl = null;
let convInFlightKey = '';
let convInFlightPromise = null;
let convListReqSeq = 0;
let convListInFlight = null;
let quotaReqSeq = 0;
let quotaInFlight = null;
let auditReqSeq = 0;
let auditAbortCtrl = null;
let auditInFlightKey = '';
let auditInFlightPromise = null;
let globalReqSeq = 0;
let globalInFlight = null;

// 零闪烁 DOM 渲染签名缓存
let lastConvListSig = '';
let lastConvRenderSig = '';
let lastQuotaRenderSig = '';
let lastAuditRenderSig = '';
let lastGlobalRenderSig = '';

// 后台轮询错误提示去重，避免每 5 秒刷屏弹窗
const activeErrorKeys = new Map();

// ---------------------------------------------------------------------------
// Layout & Collapse State Persistence
// ---------------------------------------------------------------------------

const LAYOUT_STORAGE_KEY = 'agy2_stream_stats_layout_v1';

function loadLayoutPrefs() {
  try {
    const raw = window.localStorage?.getItem(LAYOUT_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    console.warn('[stream-stats] Failed loading layout prefs:', err);
    return {};
  }
}

function saveLayoutPrefs(prefs) {
  try {
    window.localStorage?.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(prefs));
  } catch (err) {
    console.warn('[stream-stats] Failed saving layout prefs:', err);
  }
}

let layoutPrefs = loadLayoutPrefs();
if (!layoutPrefs.collapsedCards || typeof layoutPrefs.collapsedCards !== 'object') {
  layoutPrefs.collapsedCards = {};
}
if (!layoutPrefs.quotaAvgOpen || typeof layoutPrefs.quotaAvgOpen !== 'object') {
  layoutPrefs.quotaAvgOpen = {};
}

const ICON_UNFOLD_MORE =
  '<svg viewBox="0 -960 960 960" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M480-120L300-300l42-42l138,138l138-138l42,42L480-120ZM342-618l-42-42L480-840l180,180l-42,42L480-756L342-618Z"/></svg>';
const ICON_UNFOLD_LESS =
  '<svg viewBox="0 -960 960 960" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M342-120l-42-42l180-180l180,180l-42,42l-138-138L342-120ZM480-618L300-798l42-42l138,138l138-138l42,42L480-618Z"/></svg>';

function updateFoldToggleState() {
  const btn = $('btn-fold-toggle');
  const pane = $(currentTab);
  if (!btn || !pane) return;
  const cards = Array.from(pane.querySelectorAll('.flat-card[data-card-id]')).filter((c) => !c.hidden);
  const anyCollapsed = cards.some((c) => c.classList.contains('is-collapsed'));
  const differsFromDefault = cards.some(
    (c) => c.classList.contains('is-collapsed') !== (c.getAttribute('data-default-collapsed') === 'true'),
  );
  btn.classList.toggle('is-active', differsFromDefault);
  btn.setAttribute('aria-pressed', differsFromDefault ? 'true' : 'false');
  btn.title = anyCollapsed ? '一键展开当前页全部卡片' : '一键收起当前页次要卡片';
  btn.setAttribute('aria-label', btn.title);
  btn.innerHTML = anyCollapsed ? ICON_UNFOLD_MORE : ICON_UNFOLD_LESS;
}

function setCardCollapsed(card, collapsed, persist = true) {
  if (!card) return;
  card.classList.toggle('is-collapsed', Boolean(collapsed));
  const trigger = card.querySelector('[data-collapse-trigger]');
  if (trigger) {
    trigger.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  const id = card.getAttribute('data-card-id');
  if (persist && id) {
    layoutPrefs.collapsedCards[id] = Boolean(collapsed);
    saveLayoutPrefs(layoutPrefs);
  }
  updateFoldToggleState();
}

function initCollapsibleCards() {
  document.querySelectorAll('.flat-card[data-card-id]').forEach((card) => {
    const id = card.getAttribute('data-card-id');
    const defaultCollapsed = card.getAttribute('data-default-collapsed') === 'true';
    const isCollapsed =
      id && Object.prototype.hasOwnProperty.call(layoutPrefs.collapsedCards, id)
        ? Boolean(layoutPrefs.collapsedCards[id])
        : defaultCollapsed;
    setCardCollapsed(card, isCollapsed, false);

    const head = card.querySelector('.card-head');
    const trigger = card.querySelector('[data-collapse-trigger]');
    const doToggle = () => {
      const next = !card.classList.contains('is-collapsed');
      setCardCollapsed(card, next, true);
    };
    if (trigger) {
      trigger.title = '点击展开 / 收起此卡片';
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        doToggle();
      });
    }
    if (head) {
      head.addEventListener('click', (e) => {
        if (e.target.closest('button, a, select, input, [data-no-collapse]')) return;
        doToggle();
      });
    }
  });
  updateFoldToggleState();

  // 延迟与速度卡片的细分指标抽屉
  const moreLatBtn = $('btn-toggle-more-lat');
  const moreLatGrid = $('more-lat-grid');
  const moreLatText = $('more-lat-toggle-text');
  const applyMoreLatState = (open) => {
    if (!moreLatBtn || !moreLatGrid) return;
    moreLatGrid.hidden = !open;
    moreLatBtn.classList.toggle('is-open', Boolean(open));
    moreLatBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (moreLatText) {
      moreLatText.textContent = open
        ? '收起细分指标 (P50 / 峰值 / 耗时 / 重试)'
        : '展开更多细分指标 (P50 / 峰值 / 耗时 / 重试)';
    }
  };
  applyMoreLatState(Boolean(layoutPrefs.moreLatOpen));
  if (moreLatBtn) {
    moreLatBtn.addEventListener('click', () => {
      layoutPrefs.moreLatOpen = !layoutPrefs.moreLatOpen;
      applyMoreLatState(layoutPrefs.moreLatOpen);
      saveLayoutPrefs(layoutPrefs);
    });
  }
}

function toggleCurrentTabSecondaryCards() {
  const pane = $(currentTab);
  if (!pane) return;
  const cards = Array.from(pane.querySelectorAll('.flat-card[data-card-id]')).filter((c) => !c.hidden);
  if (!cards.length) return;
  const anyCollapsed = cards.some((c) => c.classList.contains('is-collapsed'));
  if (anyCollapsed) {
    cards.forEach((c) => setCardCollapsed(c, false, true));
    toast('已展开当前页全部卡片');
  } else {
    const secondary = cards.filter((c) => c.getAttribute('data-default-collapsed') === 'true');
    const targets = secondary.length > 0 ? secondary : cards.slice(2);
    targets.forEach((c) => setCardCollapsed(c, true, true));
    toast('已收起次要卡片，仅保留核心视图');
  }
}

function syncConvSwitcherVisibility() {
  const bar = $('conv-switcher-bar');
  if (bar) {
    bar.hidden = currentTab !== 'tab-conv';
  }
}

// ---------------------------------------------------------------------------
// Helpers & API Caller
// ---------------------------------------------------------------------------

async function callApi(path, { method = 'GET', body, signal } = {}) {
  const fetcher = sidecar?.fetch ? sidecar.fetch.bind(sidecar) : window.fetch.bind(window);
  const options = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) {
    options.body = JSON.stringify(body);
  }
  if (signal) {
    options.signal = signal;
  }
  const res = await fetcher(path, options);
  const rawText = await res.text();
  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
      }
      throw new Error(`接口 ${path} 返回了非 JSON 响应`);
    }
  } else {
    data = {};
  }
  if (!res.ok) {
    throw new Error(data?.error || `${res.status} ${res.statusText}`);
  }
  return data;
}

function setBanner(bannerId, textId, message) {
  const banner = $(bannerId);
  const textEl = $(textId);
  if (!banner || !textEl) return;
  if (message) {
    textEl.textContent = message;
    banner.hidden = false;
  } else {
    textEl.textContent = '';
    banner.hidden = true;
  }
}

function reportTabError(key, message, { forceToast = false, silentToast = false } = {}) {
  const prev = activeErrorKeys.get(key);
  activeErrorKeys.set(key, message);
  if (!silentToast && (forceToast || prev !== message)) {
    toast(message, true);
  }
}

function clearTabError(key) {
  activeErrorKeys.delete(key);
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      console.warn('[stream-stats] navigator.clipboard.writeText failed, falling back:', err);
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch (err) {
    console.warn('[stream-stats] execCommand copy fallback failed:', err);
    return false;
  }
}

let toastTimer;
function toast(message, isError = false) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

function fmtNum(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return '0';
  if (num >= 1e9) return (num / 1e9).toFixed(2) + 'B';
  if (num >= 1e6) return (num / 1e6).toFixed(2) + 'M';
  if (num >= 1e3) return (num / 1e3).toFixed(1) + 'k';
  return num.toLocaleString('en-US');
}

function fmtBytes(bytes) {
  const b = Number(bytes);
  if (!Number.isFinite(b) || b <= 0) return '--';
  if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(0) + ' KB';
  return b + ' B';
}

function fmtMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '--';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function fmtDuration(sec) {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '--';
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m ${Math.round(sec % 60)}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function calcCacheRatePct(inTok, cacheTok, precomputed = null) {
  if (precomputed != null && Number.isFinite(Number(precomputed))) {
    return Number(precomputed);
  }
  const i = Number(inTok) || 0;
  const c = Number(cacheTok) || 0;
  const promptTotal = i + c;
  return promptTotal > 0 ? Number(((c / promptTotal) * 100).toFixed(1)) : null;
}

function cacheRateTone(rate) {
  if (rate == null || !Number.isFinite(Number(rate))) return 'mid';
  const n = Number(rate);
  if (n >= 70) return '';
  if (n >= 40) return 'mid';
  return 'low';
}

function fmtCacheRate(rate) {
  if (rate == null || !Number.isFinite(Number(rate))) return '--';
  return `${Number(rate).toFixed(1)}%`;
}

function renderCacheRatePill(rate, prefix = '缓存 ') {
  if (rate == null || !Number.isFinite(Number(rate))) return '';
  const tone = cacheRateTone(rate);
  return `<span class="cache-rate-pill${tone ? ' ' + tone : ''}" title="缓存命中率 = 缓存读取 ÷ (新输入 + 缓存读取)">${escapeHtml(prefix)}${fmtCacheRate(rate)}</span>`;
}

function fmtTps(val, estimated = false) {
  if (val == null || !Number.isFinite(Number(val))) return '--';
  return `${estimated ? '~' : ''}${Number(val).toFixed(1)}/s`;
}

const TPS_BUFFER_REASON_LABELS = {
  single_chunk: '单包/非流式返回，已回退端到端有效 TPS',
  short_stream: '流式阶段不足 0.5s，已回退端到端有效 TPS',
  burst_cap: '流式瞬时速率异常偏高，已回退端到端有效 TPS',
  ttft_buffered: '服务端在首字等待阶段缓冲，已回退端到端有效 TPS',
  thinking_buffered: '思考内容在首字等待阶段缓冲，已回退端到端有效 TPS',
  spike_outlier: '显著高于同模型常规速度（异常尖峰），已过滤并改用端到端有效 TPS',
};

function fmtResetRelative(isoStr) {
  if (!isoStr) return '--';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return isoStr;
  const diffMs = d.getTime() - Date.now();
  if (diffMs <= 0) return '即将重置';
  const mins = Math.floor(diffMs / 60000);
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return hrs > 0 ? `${hrs}h ${remMins}m` : `${remMins}m`;
}

function fmtResetCountdown(isoStr) {
  if (!isoStr) return '下次重置: --';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return `下次重置: ${isoStr}`;
  const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const rel = fmtResetRelative(isoStr);
  return rel === '即将重置' ? `即将重置 (${timeStr})` : `下次重置: ${timeStr} (${rel})`;
}

function fmtExactPct(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '0';
  const s = String(num);
  if (!/[eE]/.test(s)) return s;
  const neg = s.startsWith('-');
  const [mant, expRaw] = (neg ? s.slice(1) : s).split(/[eE]/);
  const exp = Number(expRaw);
  const [intPart, fracPart = ''] = mant.split('.');
  const digits = intPart + fracPart;
  const decPos = intPart.length + exp;
  if (decPos <= 0) {
    return `${neg ? '-' : ''}0.${'0'.repeat(-decPos)}${digits}`;
  }
  if (decPos >= digits.length) {
    return `${neg ? '-' : ''}${digits}${'0'.repeat(decPos - digits.length)}`;
  }
  return `${neg ? '-' : ''}${digits.slice(0, decPos)}.${digits.slice(decPos)}`;
}

function makeRingSvg(pct) {
  const safePct = Math.min(100, Math.max(0, Number(pct) || 0));
  const ringLabel = safePct > 0 && safePct < 10 ? Number(safePct.toFixed(1)) : Math.round(safePct);
  const r = 13;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - safePct / 100);
  const color =
    safePct < 10 ? 'var(--status-err)' : safePct < 25 ? 'var(--status-warn)' : 'var(--status-ok)';
  return `
    <div class="relative rounded-full flex items-center justify-center" style="width:100%;height:100%" title="当前剩余 ${fmtExactPct(safePct)}%">
      <svg aria-hidden="true" viewBox="0 0 32 32" shape-rendering="geometricPrecision" style="width:100%;height:100%;transform:rotate(-90deg);display:block">
        <circle cx="16" cy="16" r="${r}" fill="transparent" stroke="currentColor" stroke-opacity="0.28" class="text-muted-foreground" stroke-width="3"/>
        <circle cx="16" cy="16" r="${r}" fill="transparent" stroke="${color}" stroke-width="3.8"
          stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"
          stroke-linecap="butt" style="transition:stroke-dashoffset .3s ease"/>
      </svg>
      <span class="ring-center-label">${ringLabel}%</span>
    </div>
  `;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeCssColor(color, fallback = '#60a5fa') {
  const s = String(color || '').trim();
  if (/^(#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla|color)\([^"';<>]+\)|var\(--[a-z0-9_-]+\))$/i.test(s)) {
    return s;
  }
  return fallback;
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function getActiveConvId() {
  return selectedConvId || sidecar?.conversationId || lastKnownConvId || fallbackConvId;
}

function renderInlineBarList(container, items, { emptyText, buildRow }) {
  if (!container) return;
  container.innerHTML = '';
  if (!items || items.length === 0) {
    container.innerHTML = `<div class="empty-box">${escapeHtml(emptyText)}</div>`;
    return;
  }
  items.forEach((item, idx) => {
    const cfg = buildRow(item, idx);
    const row = document.createElement('div');
    row.className = `inline-bar-row${cfg.className ? ' ' + cfg.className : ''}`;
    if (cfg.title) row.title = cfg.title;
    const toneClass = cfg.tone ? ` ${cfg.tone}` : '';
    const fillPct = Math.min(100, Math.max(2, Number(cfg.fillPct) || 0));
    row.innerHTML = `
      <div class="inline-bar-fill${toneClass}" style="width:${fillPct}%"></div>
      <div class="inline-bar-left">
        <span class="rank-num">${pad2(idx + 1)}</span>
        ${cfg.leftHtml}
      </div>
      <div class="inline-bar-right">
        ${cfg.rightHtml}
      </div>
    `;
    if (cfg.onClick) {
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.addEventListener('click', cfg.onClick);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          cfg.onClick(e);
        }
      });
    }
    container.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// 会话下拉切换器
// ---------------------------------------------------------------------------

async function refreshConversationList() {
  const select = $('conv-select');
  if (!select) return;
  if (convListInFlight) return convListInFlight;
  const seq = ++convListReqSeq;
  convListInFlight = (async () => {
    try {
      const res = await callApi('/api/conversations', { method: 'GET' });
      if (seq !== convListReqSeq) return;
      if (!res.success || !Array.isArray(res.conversations)) {
        if (res.error) {
          console.warn('[stream-stats] Failed refreshing conversation list:', res.error);
        }
        return;
      }
      cachedConversations = res.conversations;

      // 当用户正在展开操作下拉框时跳过重写 DOM，避免菜单闪烁或被强行关闭
      if (document.activeElement === select) return;

      const currentAutoId = sidecar?.conversationId || fallbackConvId || '';
      const prevValue = selectedConvId;

      const optionSpecs = [];
      const autoShort = currentAutoId ? currentAutoId.slice(0, 8) : '未关联';
      optionSpecs.push({ value: '', text: `自动跟随 (${autoShort})`, title: currentAutoId || '自动跟随当前会话' });

      const seenIds = new Set();
      for (const c of cachedConversations) {
        seenIds.add(c.id);
        const title = c.title.length > 20 ? c.title.slice(0, 20) + '…' : c.title;
        const subTag = c.subagentCount > 0 ? ` · ${c.subagentCount}子` : '';
        optionSpecs.push({
          value: c.id,
          text: `${title} (${c.stepCount}步${subTag})`,
          title: `${c.title} [${c.id}]`,
        });
      }

      // 保留从「全局统计」跳转过来的较旧历史会话，防止 5 秒自动刷新将其重置回当前会话
      if (prevValue && !seenIds.has(prevValue)) {
        const customTitle =
          customSelectedConvMeta && customSelectedConvMeta.id === prevValue && customSelectedConvMeta.title
            ? customSelectedConvMeta.title
            : `历史会话 ${prevValue.slice(0, 8)}`;
        const shortTitle = customTitle.length > 20 ? customTitle.slice(0, 20) + '…' : customTitle;
        optionSpecs.push({
          value: prevValue,
          text: `[历史] ${shortTitle}`,
          title: `${customTitle} [${prevValue}]`,
        });
      }

      const sig = optionSpecs.map((o) => `${o.value}\u0001${o.text}`).join('\u0002') + `\u0003${prevValue}`;
      if (sig === lastConvListSig && select.value === prevValue) return;
      lastConvListSig = sig;

      select.innerHTML = '';
      for (const spec of optionSpecs) {
        const opt = document.createElement('option');
        opt.value = spec.value;
        opt.textContent = spec.text;
        opt.title = spec.title;
        select.appendChild(opt);
      }
      select.value = prevValue;
    } catch (err) {
      if (seq !== convListReqSeq) return;
      console.warn('[stream-stats] refreshConversationList error:', err.message);
    } finally {
      convListInFlight = null;
    }
  })();
  return convListInFlight;
}

function activateTab(targetId, { focusTab = false, refresh = true } = {}) {
  const tabs = Array.from(document.querySelectorAll('.nav-tab'));
  tabs.forEach((b) => {
    const isTarget = b.getAttribute('data-tab') === targetId;
    b.classList.toggle('active', isTarget);
    b.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    b.setAttribute('tabindex', isTarget ? '0' : '-1');
    if (isTarget) {
      b.setAttribute('data-pressed', '');
      if (focusTab) b.focus();
    } else {
      b.removeAttribute('data-pressed');
    }
  });
  document.querySelectorAll('.view-panel').forEach((p) => {
    const isTarget = p.id === targetId;
    p.classList.toggle('active', isTarget);
    p.hidden = !isTarget;
  });
  currentTab = targetId;
  syncConvSwitcherVisibility();
  updateFoldToggleState();
  if (refresh) {
    refreshActiveTab({ force: false }).finally(() => setupAutoRefresh());
  }
}

function switchToConversation(convId, agentScope = 'all', convTitle = '') {
  selectedConvId = convId || '';
  customSelectedConvMeta = selectedConvId ? { id: selectedConvId, title: convTitle || '' } : null;
  selectedAgentScope = agentScope || 'all';
  showAllSubagents = false;
  lastConvRenderSig = '';
  lastConvListSig = '';
  const select = $('conv-select');
  if (select) {
    if (selectedConvId && !Array.from(select.options).some((o) => o.value === selectedConvId)) {
      const opt = document.createElement('option');
      opt.value = selectedConvId;
      const shortTitle = convTitle
        ? (convTitle.length > 20 ? convTitle.slice(0, 20) + '…' : convTitle)
        : `会话 ${selectedConvId.slice(0, 8)}`;
      opt.textContent = `[历史] ${shortTitle}`;
      opt.title = `${convTitle || selectedConvId} [${selectedConvId}]`;
      select.appendChild(opt);
    }
    select.value = selectedConvId;
  }

  activateTab('tab-conv', { refresh: false });
  refreshConversation({ force: true });
}

// ---------------------------------------------------------------------------
// Render Tab 1: 当前会话
// ---------------------------------------------------------------------------

const BD_GROUP_LABELS = {
  TOKEN_TYPE_SYSTEM_PROMPT: 'System Prompt',
  TOKEN_TYPE_TOOLS: '工具定义',
  TOKEN_TYPE_CHAT_MESSAGES: '对话消息',
};

function renderContextBreakdown(bd) {
  const box = $('ctx-breakdown-box');
  const bar = $('ctx-breakdown-bar');
  const groupsEl = $('ctx-bd-groups');
  const chipsEl = $('ctx-bd-chips');
  if (!box || !bar || !groupsEl || !chipsEl) return;

  if (!bd || !Array.isArray(bd.groups) || bd.groups.length === 0) {
    box.hidden = true;
    return;
  }
  box.hidden = false;

  const total = bd.totalTokens || bd.groups.reduce((a, g) => a + g.numTokens, 0) || 1;
  const segClasses = ['seg-1', 'seg-2', 'seg-3', 'seg-4'];

  bar.innerHTML = '';
  groupsEl.innerHTML = '';
  const allChildren = [];

  bd.groups.forEach((g, i) => {
    const pct = ((g.numTokens / total) * 100).toFixed(1);
    const label = BD_GROUP_LABELS[g.type] || g.name;
    const segCls = segClasses[i % segClasses.length];

    const seg = document.createElement('div');
    seg.className = `seg-item ${segCls}`;
    seg.style.width = `${pct}%`;
    seg.title = `${label}: ${fmtNum(g.numTokens)} (${pct}%)`;
    bar.appendChild(seg);

    const item = document.createElement('span');
    item.className = 'ctx-bd-item';
    item.innerHTML = `<span class="swatch swatch-${(i % 4) + 1}"></span><span>${escapeHtml(label)}</span><strong>${fmtNum(g.numTokens)}</strong><span class="tile-pct">${pct}%</span>`;
    groupsEl.appendChild(item);

    for (const ch of g.children || []) {
      if (!/^\d+:/.test(ch.name)) {
        allChildren.push(ch);
      }
    }
  });

  chipsEl.innerHTML = '';
  allChildren
    .sort((a, b) => b.numTokens - a.numTokens)
    .slice(0, 5)
    .forEach((ch) => {
      const chip = document.createElement('span');
      chip.className = 'bd-chip';
      chip.textContent = `${ch.name} ${fmtNum(ch.numTokens)}`;
      chipsEl.appendChild(chip);
    });
}

function renderSubagentBreakdown(res) {
  const parentBanner = $('subagent-parent-banner');
  const parentText = $('subagent-parent-text');
  if (parentBanner && parentText) {
    if (res.parentInfo?.id) {
      lastParentConvId = res.parentInfo.rootId || res.parentInfo.id;
      parentBanner.hidden = false;
      parentText.textContent = `当前为子代理「${res.parentInfo.selfName || res.conversationId.slice(0, 8)}」 · 所属主会话: ${res.parentInfo.title}`;
      parentText.title = `${res.parentInfo.title} [${lastParentConvId}]`;
    } else {
      lastParentConvId = '';
      parentBanner.hidden = true;
    }
  }

  const hasSub = Boolean(res.hasSubagents);
  const scopeBar = $('agent-scope-bar');
  const btnAll = $('btn-scope-all');
  const btnMain = $('btn-scope-main');
  const btnSub = $('btn-scope-sub');
  const scopeSummary = $('agent-scope-summary');

  if (scopeBar) {
    scopeBar.hidden = !hasSub;
    if (hasSub) {
      const subCount = res.subagentSummary?.count || 0;
      const activeScope = res.scope || 'all';
      if (btnAll) {
        btnAll.textContent = `全部 (主+${subCount}子)`;
        btnAll.classList.toggle('active', activeScope === 'all');
        btnAll.setAttribute('aria-pressed', activeScope === 'all' ? 'true' : 'false');
      }
      if (btnMain) {
        btnMain.classList.toggle('active', activeScope === 'main');
        btnMain.setAttribute('aria-pressed', activeScope === 'main' ? 'true' : 'false');
      }
      const activeSubAgent =
        activeScope !== 'all' && activeScope !== 'main'
          ? (res.agents || []).find((a) => a.id === activeScope)
          : null;
      if (btnSub) {
        if (activeSubAgent) {
          btnSub.hidden = false;
          btnSub.textContent = `子: ${activeSubAgent.name} ✕`;
          btnSub.classList.add('active');
        } else {
          btnSub.hidden = true;
        }
      }
      if (scopeSummary) {
        const subCost = Number(res.subagentSummary?.costUsd) || 0;
        const mainCost = Number(res.mainSummary?.costUsd) || 0;
        scopeSummary.textContent = `总计约 ${fmtUsd(mainCost + subCost)}`;
      }
    }
  }

  // Card 2 主/子代理占比条
  const mTokObj = res.mainSummary?.tokens || {};
  const sTokObj = res.subagentSummary?.tokens || {};
  const mCacheRate = calcCacheRatePct(mTokObj.input, mTokObj.cache, res.mainSummary?.cacheRate);
  const sCacheRate = calcCacheRatePct(sTokObj.input, sTokObj.cache, res.subagentSummary?.cacheRate);

  const splitBox = $('tok-agent-split');
  if (splitBox) {
    if (hasSub && res.scope === 'all') {
      const mTok = Number(mTokObj.total) || 0;
      const sTok = Number(sTokObj.total) || 0;
      const allTok = mTok + sTok || 1;
      const mPct = ((mTok / allTok) * 100).toFixed(1);
      const sPct = ((sTok / allTok) * 100).toFixed(1);
      splitBox.hidden = false;
      const mLbl = $('tok-agent-main-lbl');
      const sLbl = $('tok-agent-sub-lbl');
      if (mLbl) {
        const mTone = cacheRateTone(mCacheRate);
        const mCacheHtml =
          mCacheRate != null
            ? ` · <span class="cache-rate-tag${mTone ? ' ' + mTone : ''}">缓 ${fmtCacheRate(mCacheRate)}</span>`
            : '';
        mLbl.innerHTML = `主代理 ${fmtNum(mTok)} (${mPct}%)${mCacheHtml}`;
        mLbl.title = `主代理: 新输入 ${fmtNum(mTokObj.input)} | 缓存 ${fmtNum(mTokObj.cache)} | 缓存率 ${fmtCacheRate(mCacheRate)} | 输出 ${fmtNum(mTokObj.output)}`;
      }
      if (sLbl) {
        const sTone = cacheRateTone(sCacheRate);
        const sCacheHtml =
          sCacheRate != null
            ? ` · <span class="cache-rate-tag${sTone ? ' ' + sTone : ''}">缓 ${fmtCacheRate(sCacheRate)}</span>`
            : '';
        sLbl.innerHTML = `子代理 (${res.subagentSummary?.count || 0}个) ${fmtNum(sTok)} (${sPct}%)${sCacheHtml}`;
        sLbl.title = `子代理汇总: 新输入 ${fmtNum(sTokObj.input)} | 缓存 ${fmtNum(sTokObj.cache)} | 缓存率 ${fmtCacheRate(sCacheRate)} | 输出 ${fmtNum(sTokObj.output)}`;
      }
      $('seg-agent-main').style.width = `${mPct}%`;
      $('seg-agent-sub').style.width = `${sPct}%`;
    } else {
      splitBox.hidden = true;
    }
  }

  // Card 2.8 主/子代理消耗明细列表
  const card = $('subagents-card');
  const listEl = $('conv-agents-list');
  const toggleBtn = $('btn-toggle-agents');
  if (!card || !listEl) return;

  if (!hasSub) {
    card.hidden = true;
    lastAgentsData = null;
    return;
  }

  card.hidden = false;
  lastAgentsData = res;
  const agents = res.agents || [];
  const subCount = res.subagentSummary?.count || 0;
  const runCount = res.subagentSummary?.runningCount || 0;

  if ($('subagents-count-pill')) {
    $('subagents-count-pill').textContent = `1 主 + ${subCount} 子`;
  }
  if ($('subagents-running-pill')) {
    $('subagents-running-pill').hidden = runCount === 0;
    $('subagents-running-pill').textContent = `${runCount} 运行中`;
  }
  if ($('subagents-main-cache')) {
    const el = $('subagents-main-cache');
    const tone = cacheRateTone(mCacheRate);
    el.textContent = fmtCacheRate(mCacheRate);
    el.className = `cache-rate-tag${tone ? ' ' + tone : ''}`;
  }
  if ($('subagents-sub-cache')) {
    const el = $('subagents-sub-cache');
    const tone = cacheRateTone(sCacheRate);
    el.textContent = fmtCacheRate(sCacheRate);
    el.className = `cache-rate-tag${tone ? ' ' + tone : ''}`;
  }

  const grandTotal = agents.reduce((acc, a) => acc + (a.tokens?.total || 0), 0) || 1;
  const DEFAULT_VISIBLE = 7; // 1 主 + 6 子
  const visibleAgents = showAllSubagents ? agents : agents.slice(0, DEFAULT_VISIBLE);

  if (toggleBtn) {
    if (agents.length > DEFAULT_VISIBLE) {
      toggleBtn.hidden = false;
      toggleBtn.textContent = showAllSubagents
        ? '收起部分子代理'
        : `展开全部 (${agents.length - 1} 个子代理)`;
    } else {
      toggleBtn.hidden = true;
    }
  }

  const activeScope = res.scope || 'all';
  listEl.innerHTML = visibleAgents
    .map((a) => {
      const t = a.tokens || {};
      const tot = Number(t.total) || 0;
      const share = ((tot / grandTotal) * 100).toFixed(1);
      const aIn = Number(t.input) || 0;
      const aCa = Number(t.cache) || 0;
      const aTh = Number(t.thinking) || 0;
      const aRe = t.responseOutput != null ? Number(t.responseOutput) || 0 : Math.max(0, (Number(t.output) || 0) - aTh);
      const aCacheRate = calcCacheRatePct(aIn, aCa, a.cacheRate);
      const aCacheRateStr = fmtCacheRate(aCacheRate);
      const aCachePill = renderCacheRatePill(aCacheRate, '缓率 ');
      const aSum = aIn + aCa + aRe + aTh || 1;
      const wIn = ((aIn / aSum) * 100).toFixed(1);
      const wCa = ((aCa / aSum) * 100).toFixed(1);
      const wRe = ((aRe / aSum) * 100).toFixed(1);
      const wTh = ((aTh / aSum) * 100).toFixed(1);

      const targetScope = a.isMain ? 'main' : a.id;
      const isSelected = activeScope === targetScope;
      const kindLabel = a.isMain
        ? '主代理'
        : a.kind === 'swarm'
          ? 'swarm'
          : a.depth > 1
            ? `L${a.depth}`
            : 'subagent';
      const kindCls = a.isMain ? 'main' : a.kind === 'swarm' ? 'swarm' : '';
      const liveDot = a.running ? '<span class="agent-live-dot" title="运行中"></span>' : '';
      const ctxStr = a.context?.max > 0 ? `上下文 ${fmtNum(a.context.used)}/${fmtNum(a.context.max)}` : '';
      const aTpsHtml =
        a.tpsAvg != null
          ? ` · <span class="${a.tpsEstimated ? 'tps-estimated' : ''}">${escapeHtml(fmtTps(a.tpsAvg, a.tpsEstimated))}</span>`
          : '';
      const tpsTip =
        a.tpsAvg != null
          ? ` | TPS ${fmtTps(a.tpsAvg, a.tpsEstimated)}${a.tpsE2e != null ? ` (端到端 ${fmtTps(a.tpsE2e)})` : ''}`
          : '';
      const tip = `${a.role || a.name} [${a.id.slice(0, 8)}]\n模型: ${a.model} | ${a.callsCount}次调用 | ${a.stepsCount}步${tpsTip}\n输入 ${fmtNum(aIn)} · 缓存 ${fmtNum(aCa)} (缓存率 ${aCacheRateStr}) · 回复 ${fmtNum(aRe)} · 思考 ${fmtNum(aTh)}\n约 ${fmtUsd(a.costUsd)} · 点击切换查看此代理明细`;

      return `
        <div class="agent-row${isSelected ? ' active' : ''}" role="button" tabindex="0" aria-pressed="${isSelected ? 'true' : 'false'}" data-agent-scope="${escapeHtml(targetScope)}" title="${escapeHtml(tip)}">
          <div class="agent-row-top">
            <span class="agent-row-left">
              ${liveDot}
              <span class="agent-name">${escapeHtml(a.name)}</span>
              <span class="agent-kind-pill ${kindCls}">${escapeHtml(kindLabel)}</span>
            </span>
            <span class="tok-mb-right">
              <span class="tok-mb-cost">${escapeHtml(fmtUsd(a.costUsd))}</span>
              <span class="tok-mb-total">${fmtNum(tot)}</span>
            </span>
          </div>
          <div class="tok-mb-bar">
            <div class="seg-1" style="width:${wIn}%"></div>
            <div class="seg-2" style="width:${wCa}%"></div>
            <div class="seg-3" style="width:${wRe}%"></div>
            <div class="seg-4" style="width:${wTh}%"></div>
          </div>
          <div class="tok-mb-sub">
            <span>${escapeHtml(a.model)} · ${a.callsCount}次 (${share}%)${aTpsHtml}</span>
            <span>入 ${fmtNum(aIn)} · 缓 ${fmtNum(aCa)} ${aCachePill}${ctxStr ? ` · ${ctxStr}` : ''}</span>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.agent-row').forEach((row) => {
    const activateRow = () => {
      const target = row.getAttribute('data-agent-scope') || 'all';
      selectedAgentScope = selectedAgentScope === target ? 'all' : target;
      refreshConversation({ force: true });
    };
    row.addEventListener('click', activateRow);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activateRow();
      }
    });
  });
  updateFoldToggleState();
}

function resetConversationView(statusText = '等待进入对话', tone = '') {
  lastAgentsData = null;
  lastParentConvId = '';
  if ($('subagent-parent-banner')) $('subagent-parent-banner').hidden = true;
  if ($('agent-scope-bar')) $('agent-scope-bar').hidden = true;
  if ($('subagents-card')) $('subagents-card').hidden = true;
  if ($('ctx-scope-tag')) $('ctx-scope-tag').hidden = true;
  if ($('ctx-breakdown-box')) $('ctx-breakdown-box').hidden = true;
  if ($('tok-agent-split')) $('tok-agent-split').hidden = true;
  if ($('tok-model-breakdown')) {
    $('tok-model-breakdown').hidden = true;
    $('tok-model-breakdown').innerHTML = '';
  }

  $('ctx-used-big').textContent = '--';
  $('ctx-max').textContent = '--';
  $('ctx-peak').textContent = '--';
  if ($('ctx-avg-call')) $('ctx-avg-call').textContent = '--';
  $('ctx-pct-badge').textContent = '--';
  $('ctx-pct-badge').className = 'tag-badge';
  $('ctx-summary').textContent = statusText;
  $('ctx-summary').className = `status-tag${tone ? ' ' + tone : ''}`;
  $('ctx-progress-fill').style.width = '0%';
  $('ctx-progress-fill').className = 'gauge-fill';
  if ($('ctx-peak-pin')) $('ctx-peak-pin').style.left = '0%';

  $('tok-total-pill').textContent = '总计 --';
  $('tok-input').textContent = '--';
  $('tok-cache').textContent = '--';
  $('tok-output').textContent = '--';
  $('tok-thinking').textContent = '--';
  $('tok-input-pct').textContent = '--';
  $('tok-cache-pct').textContent = '--';
  $('tok-output-pct').textContent = '--';
  $('tok-thinking-pct').textContent = '--';
  $('seg-input').style.width = '0%';
  $('seg-cache').style.width = '0%';
  $('seg-output').style.width = '0%';
  $('seg-thinking').style.width = '0%';
  if ($('tok-think-ratio')) $('tok-think-ratio').textContent = '--';
  $('tok-cache-rate-pill').textContent = '--';
  if ($('cache-hit-bar')) $('cache-hit-bar').style.width = '0%';

  $('calls-count-pill').textContent = '0 次调用';
  ['stat-ttft-last', 'stat-ttft-p50', 'stat-ttft-avg', 'stat-ttft-p90', 'stat-tps-last', 'stat-tps-p50', 'stat-tps-avg', 'stat-tps-peak', 'stat-tps-e2e', 'stat-stream-lat', 'stat-total-lat', 'stat-retries', 'stat-steps', 'stat-tools', 'stat-duration'].forEach((id) => {
    if ($(id)) $(id).textContent = '--';
  });
  if ($('tps-sample-meta')) $('tps-sample-meta').textContent = '流式样本: --';
  if ($('tps-filter-meta')) $('tps-filter-meta').textContent = '缓冲/异常过滤: --';

  if ($('conv-tools-count')) $('conv-tools-count').textContent = '0 种';
  if ($('conv-tools-list')) $('conv-tools-list').innerHTML = '<div class="empty-box">暂无工具调用数据</div>';
  if ($('conv-models-count')) $('conv-models-count').textContent = '0 模型';
  if ($('conv-models-list')) $('conv-models-list').innerHTML = '<div class="empty-box">暂无模型调用数据</div>';
  if ($('recent-calls-badge')) $('recent-calls-badge').textContent = '0 笔';
  if ($('conv-recent-calls')) $('conv-recent-calls').innerHTML = '<div class="empty-box">暂无请求记录</div>';
  updateFoldToggleState();
}

async function refreshConversation({ force = false } = {}) {
  const activeId = getActiveConvId();

  if (!activeId) {
    setBanner('conv-warning-banner', 'conv-warning-text', '');
    lastConvRenderSig = '';
    if (lastServerStatus.checked && !lastServerStatus.connected) {
      const offlineMsg =
        lastServerStatus.error || '未检测到本地 Antigravity Language Server，请确认客户端正在运行后重试';
      setBanner('conv-error-banner', 'conv-error-text', offlineMsg);
      resetConversationView('未连接', 'error');
      return false;
    }
    setBanner('conv-error-banner', 'conv-error-text', '');
    clearTabError('conv');
    resetConversationView(lastServerStatus.checked ? '等待进入对话' : '连接中...', '');
    return true;
  }

  if (lastRenderedConvId && lastRenderedConvId !== activeId) {
    selectedAgentScope = 'all';
    showAllSubagents = false;
    lastConvRenderSig = '';
  }
  lastRenderedConvId = activeId;

  if (!selectedConvId) lastKnownConvId = activeId;
  if ($('conv-id-pill')) {
    $('conv-id-pill').title = `复制会话 ID: ${activeId}`;
  }

  const reqScope = selectedAgentScope;
  const reqKey = `${activeId}|${reqScope}`;
  if (!force && convInFlightPromise && convInFlightKey === reqKey) {
    return convInFlightPromise;
  }

  const seq = ++convReqSeq;
  convAbortCtrl?.abort();
  convAbortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  convInFlightKey = reqKey;

  const task = (async () => {
  try {
    const res = await callApi('/api/conversation', {
      method: 'POST',
      body: { conversationId: activeId, scope: reqScope },
      signal: convAbortCtrl?.signal,
    });

    if (seq !== convReqSeq) return true;

    if (!res.success) {
      const errMsg = res.error || '获取会话指标失败';
      setBanner('conv-error-banner', 'conv-error-text', `会话指标获取失败: ${errMsg}`);
      setBanner('conv-warning-banner', 'conv-warning-text', '');
      if (lastSuccessfulConvId !== activeId) {
        resetConversationView('加载失败', 'error');
      } else {
        $('ctx-summary').textContent = '同步失败';
        $('ctx-summary').className = 'status-tag error';
      }
      reportTabError('conv', `会话获取失败: ${errMsg}`, { forceToast: force });
      return false;
    }

    setBanner('conv-error-banner', 'conv-error-text', '');
    clearTabError('conv');
    lastSuccessfulConvId = activeId;

    const warnMsgs = [];
    if (Array.isArray(res.warnings) && res.warnings.length > 0) {
      warnMsgs.push(...res.warnings);
    } else if (res.failedSubagentCount > 0) {
      warnMsgs.push(`${res.failedSubagentCount} 个子代理轨迹读取失败，统计可能不完整`);
    }
    setBanner('conv-warning-banner', 'conv-warning-text', warnMsgs.join('；'));

    if (res.scope) selectedAgentScope = res.scope;

    // 签名相同则跳过重绘 DOM，保留用户悬停 Tooltip、文本选中与键盘焦点
    const renderSig = JSON.stringify([
      res,
      showAllSubagents,
      Boolean(layoutPrefs.modelBreakdownCollapsed),
    ]);
    if (!force && renderSig === lastConvRenderSig) {
      return true;
    }
    lastConvRenderSig = renderSig;

    renderSubagentBreakdown(res);

    // 1. 上下文窗口刻度仪表 + 构成拆解
    const ctx = res.context || {};
    const ctxScopeTag = $('ctx-scope-tag');
    if (ctxScopeTag) {
      if (res.hasSubagents || res.parentInfo) {
        ctxScopeTag.hidden = false;
        ctxScopeTag.textContent = ctx.agentName || '主代理';
      } else {
        ctxScopeTag.hidden = true;
      }
    }
    const pct = Math.min(100, Math.max(0, Number(ctx.percent) || 0));
    const maxTok = Number(ctx.max) || 0;
    const peakTok = Number(ctx.peak) || 0;
    const peakPct = maxTok > 0 ? Math.min(100, Math.max(0, (peakTok / maxTok) * 100)) : 0;

    $('ctx-used-big').textContent = fmtNum(ctx.used);
    $('ctx-max').textContent = fmtNum(maxTok);
    $('ctx-pct-badge').textContent = `${pct.toFixed(1)}%`;
    $('ctx-pct-badge').className =
      pct >= 85 ? 'tag-badge badge-danger' : pct >= 65 ? 'tag-badge badge-warn' : 'tag-badge';
    $('ctx-peak').textContent = fmtNum(peakTok);
    const ctxStatusLabel = pct >= 85 ? '接近容量上限' : pct >= 60 ? '中等水位' : maxTok > 0 ? '水位正常' : '暂无上下文数据';
    const ctxStatusTone = pct >= 85 ? 'danger' : pct >= 60 ? 'warn' : maxTok > 0 ? 'ok' : '';
    $('ctx-summary').textContent = ctxStatusLabel;
    $('ctx-summary').className = `status-tag${ctxStatusTone ? ' ' + ctxStatusTone : ''}`;

    const fillEl = $('ctx-progress-fill');
    fillEl.style.width = `${pct}%`;
    fillEl.classList.toggle('warn', pct >= 65 && pct < 85);
    fillEl.classList.toggle('danger', pct >= 85);

    const pinEl = $('ctx-peak-pin');
    if (pinEl) pinEl.style.left = `${peakPct}%`;

    renderContextBreakdown(res.contextBreakdown);

    // 2. Token 消耗构成（互斥四段之和 = 100%，0 Token 时全部 0% 不显示伪彩色条）
    const tok = res.tokens || {};
    const tIn = Number(tok.input) || 0;
    const tCache = Number(tok.cache) || 0;
    const tThink = Number(tok.thinking) || 0;
    const tResp = tok.responseOutput != null ? Number(tok.responseOutput) || 0 : Math.max(0, (Number(tok.output) || 0) - tThink);
    const rawSumTok = tIn + tCache + tResp + tThink;
    const callsCount = Number(res.callsCount) || 0;

    if ($('ctx-avg-call')) {
      $('ctx-avg-call').textContent = callsCount > 0 ? `${fmtNum(Math.round((tok.total || 0) / callsCount))} / 次` : '--';
    }

    const promptTotal = tIn + tCache;
    const cacheHitNum = promptTotal > 0 ? (tCache / promptTotal) * 100 : 0;
    $('tok-cache-rate-pill').textContent = promptTotal > 0 ? `${cacheHitNum.toFixed(1)}%` : '--';
    if ($('cache-hit-bar')) $('cache-hit-bar').style.width = promptTotal > 0 ? `${Math.min(100, cacheHitNum)}%` : '0%';
    $('tok-total-pill').textContent = `总计 ${fmtNum(tok.total || 0)}`;

    const act = res.activity || {};
    if ($('tok-think-ratio')) {
      $('tok-think-ratio').textContent = `${act.thinkingRatio ?? 0}%`;
    }

    $('tok-input').textContent = fmtNum(tIn);
    $('tok-cache').textContent = fmtNum(tCache);
    $('tok-output').textContent = fmtNum(tResp);
    $('tok-thinking').textContent = fmtNum(tThink);

    const pIn = rawSumTok > 0 ? ((tIn / rawSumTok) * 100).toFixed(1) : '0.0';
    const pCache = rawSumTok > 0 ? ((tCache / rawSumTok) * 100).toFixed(1) : '0.0';
    const pResp = rawSumTok > 0 ? ((tResp / rawSumTok) * 100).toFixed(1) : '0.0';
    const pThink = rawSumTok > 0 ? ((tThink / rawSumTok) * 100).toFixed(1) : '0.0';

    $('tok-input-pct').textContent = `${pIn}%`;
    $('tok-cache-pct').textContent = `${pCache}%`;
    $('tok-output-pct').textContent = `${pResp}%`;
    $('tok-thinking-pct').textContent = `${pThink}%`;

    $('seg-input').style.width = `${pIn}%`;
    $('seg-cache').style.width = `${pCache}%`;
    $('seg-output').style.width = `${pResp}%`;
    $('seg-thinking').style.width = `${pThink}%`;

    // 2.5 分模型 Token 消耗构成明细（嵌入 Token 消耗构成卡片，支持子折叠）
    const mbEl = $('tok-model-breakdown');
    const models = res.models || {};
    const details = res.modelDetails || {};
    const entries = Object.entries(models).sort((a, b) => b[1] - a[1]);
    const totalModelToks = entries.reduce((acc, [, v]) => acc + v, 0) || 1;
    if ($('conv-models-count')) {
      $('conv-models-count').textContent = `${entries.length} 模型`;
    }
    if (mbEl) {
      if (entries.length === 0) {
        mbEl.hidden = true;
        mbEl.innerHTML = '';
      } else {
        mbEl.hidden = false;
        const totalCostUsd = entries.reduce((acc, [n]) => acc + (Number(details[n]?.costUsd) || 0), 0);
        const mbCollapsed = Boolean(layoutPrefs.modelBreakdownCollapsed);
        mbEl.classList.toggle('is-sub-collapsed', mbCollapsed);
        mbEl.innerHTML = `
          <button type="button" class="tok-mb-head tok-mb-toggle" id="btn-toggle-tok-mb" aria-expanded="${mbCollapsed ? 'false' : 'true'}">
            <span class="tok-mb-head-left">
              <span>分模型消耗明细 (${entries.length})</span>
              <span class="collapse-chevron" aria-hidden="true"></span>
            </span>
            <span class="tok-mb-head-cost">标准 API 约 ${escapeHtml(fmtUsd(totalCostUsd))}</span>
          </button>
          <div class="tok-mb-list"${mbCollapsed ? ' hidden' : ''}>
          ${entries
            .map(([mName, mToks]) => {
              const md = details[mName] || {};
              const share = ((mToks / totalModelToks) * 100).toFixed(1);
              const mIn = Number(md.input) || 0;
              const mCa = Number(md.cache) || 0;
              const mTh = Number(md.thinking) || 0;
              const mRe =
                md.responseOutput != null
                  ? Number(md.responseOutput) || 0
                  : Math.max(0, (Number(md.output) || 0) - mTh);
              const mCacheRate = calcCacheRatePct(mIn, mCa, md.cacheRate);
              const mCacheRateStr = fmtCacheRate(mCacheRate);
              const mCachePill = renderCacheRatePill(mCacheRate, '缓 ');
              const mSum = mIn + mCa + mRe + mTh || 1;
              const wIn = ((mIn / mSum) * 100).toFixed(1);
              const wCa = ((mCa / mSum) * 100).toFixed(1);
              const wRe = ((mRe / mSum) * 100).toFixed(1);
              const wTh = ((mTh / mSum) * 100).toFixed(1);
              const costTag = md.costUsd != null ? `<span class="tok-mb-cost">${escapeHtml(fmtUsd(md.costUsd))}</span>` : '';
              const tpsHtml =
                md.tpsAvg != null
                  ? ` · <span class="${md.tpsEstimated ? 'tps-estimated' : ''}">${escapeHtml(fmtTps(md.tpsAvg, md.tpsEstimated))}</span>`
                  : '';
              const tpsTipParts = [];
              if (md.tpsAvg != null) tpsTipParts.push(`均速 ${fmtTps(md.tpsAvg, md.tpsEstimated)}`);
              if (md.tpsP50 != null) tpsTipParts.push(`P50 ${fmtTps(md.tpsP50)}`);
              if (md.tpsPeak != null) tpsTipParts.push(`峰值 ${fmtTps(md.tpsPeak, md.tpsEstimated)}`);
              if (md.tpsE2e != null) tpsTipParts.push(`端到端 ${fmtTps(md.tpsE2e)}`);
              const tpsTip = tpsTipParts.length ? ` | ${tpsTipParts.join(' / ')}` : '';
              return `
                <div class="tok-mb-item" title="${escapeHtml(`${mName}: ${md.calls || 0}次 | 输入 ${fmtNum(mIn)} | 缓存 ${fmtNum(mCa)} (缓存率 ${mCacheRateStr}) | 回复 ${fmtNum(mRe)} | 思考 ${fmtNum(mTh)} | 约 ${fmtUsd(md.costUsd || 0)}${tpsTip}`)}">
                  <div class="tok-mb-row">
                    <span class="tok-mb-name">${escapeHtml(mName)}</span>
                    <span class="tok-mb-right">
                      ${costTag}
                      <span class="tok-mb-total">${fmtNum(mToks)}</span>
                    </span>
                  </div>
                  <div class="tok-mb-bar">
                    <div class="seg-1" style="width:${wIn}%"></div>
                    <div class="seg-2" style="width:${wCa}%"></div>
                    <div class="seg-3" style="width:${wRe}%"></div>
                    <div class="seg-4" style="width:${wTh}%"></div>
                  </div>
                  <div class="tok-mb-sub">
                    <span>${md.calls || 0}次 (${share}%) · 入 ${fmtNum(mIn)} · 缓 ${fmtNum(mCa)} ${mCachePill}</span>
                    <span>回 ${fmtNum(mRe)} · 思 ${fmtNum(mTh)}${tpsHtml}</span>
                  </div>
                </div>
              `;
            })
            .join('')}
          </div>
        `;
        const mbToggle = $('btn-toggle-tok-mb');
        if (mbToggle) {
          mbToggle.addEventListener('click', () => {
            layoutPrefs.modelBreakdownCollapsed = !layoutPrefs.modelBreakdownCollapsed;
            saveLayoutPrefs(layoutPrefs);
            const listNode = mbEl.querySelector('.tok-mb-list');
            const collapsed = Boolean(layoutPrefs.modelBreakdownCollapsed);
            mbEl.classList.toggle('is-sub-collapsed', collapsed);
            mbToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
            if (listNode) listNode.hidden = collapsed;
          });
        }
      }
    }

    // 3. 响应时延、TPS 与执行量
    const lat = res.latency || {};
    $('calls-count-pill').textContent = `${callsCount} 次调用`;
    $('stat-ttft-last').textContent = fmtMs(lat.lastMs);
    $('stat-ttft-p50').textContent = fmtMs(lat.p50Ms);
    $('stat-ttft-avg').textContent = fmtMs(lat.avgMs);
    $('stat-ttft-p90').textContent = fmtMs(lat.p90Ms);

    if ($('stat-tps-last')) {
      const el = $('stat-tps-last');
      el.textContent = fmtTps(lat.tpsLast, lat.tpsLastEstimated);
      el.classList.toggle('tps-estimated', Boolean(lat.tpsLastEstimated));
    }
    if ($('stat-tps-p50')) {
      $('stat-tps-p50').textContent = fmtTps(lat.tpsP50);
    }
    if ($('stat-tps-avg')) {
      const el = $('stat-tps-avg');
      el.textContent = fmtTps(lat.tpsAvg, lat.tpsEstimated);
      el.classList.toggle('tps-estimated', Boolean(lat.tpsEstimated));
    }
    if ($('stat-tps-peak')) {
      const el = $('stat-tps-peak');
      el.textContent = fmtTps(lat.tpsPeak, lat.tpsEstimated);
      el.classList.toggle('tps-estimated', Boolean(lat.tpsEstimated));
    }
    if ($('stat-tps-e2e')) {
      $('stat-tps-e2e').textContent = fmtTps(lat.tpsE2e);
    }
    if ($('stat-stream-lat')) $('stat-stream-lat').textContent = fmtMs(lat.streamAvgMs);
    if ($('stat-total-lat')) $('stat-total-lat').textContent = fmtMs(lat.totalLatencyAvgMs);
    if ($('stat-retries')) $('stat-retries').textContent = String(act.retries ?? 0);

    if ($('cell-tps-avg')) {
      const sampleCount = Number(lat.tpsSamples) || 0;
      const bufCount = Number(lat.tpsBufferedCount) || 0;
      $('cell-tps-avg').title = lat.tpsEstimated
        ? `当前无有效纯流式样本，已自动回退为端到端有效 TPS（共 ${bufCount} 笔缓冲/短流调用）`
        : `按输出 Token 加权的流式均值 TPS（基于 ${sampleCount} 笔干净流式样本，已过滤 ${bufCount} 笔缓冲/异常尖峰）`;
    }
    if ($('tps-sample-meta')) {
      const sampleCount = Number(lat.tpsSamples) || 0;
      if (sampleCount > 0) {
        $('tps-sample-meta').innerHTML = `流式样本: <strong>${sampleCount} 笔</strong> · 流时 ${lat.totalStreamSec ?? 0}s`;
      } else if (lat.tpsE2e != null) {
        $('tps-sample-meta').innerHTML = `流式样本: <strong>0 笔</strong> (端到端估算)`;
      } else {
        $('tps-sample-meta').innerHTML = `流式样本: <strong>--</strong>`;
      }
    }
    if ($('tps-filter-meta')) {
      const bufCount = Number(lat.tpsBufferedCount) || 0;
      const outCount = Number(lat.tpsOutlierCount) || 0;
      const outNote = outCount > 0 ? ` (含${outCount}尖峰)` : '';
      $('tps-filter-meta').innerHTML = `缓冲/异常过滤: <strong>${bufCount} 笔</strong>${outNote}`;
    }

    const turns = act.userTurns ?? 0;
    $('stat-steps').textContent = `${turns}轮 · ${fmtNum(res.stepsCount || 0)}步`;
    const errSuffix = act.errorSteps > 0 ? ` (${act.errorSteps}错)` : '';
    $('stat-tools').textContent = `${fmtNum(res.toolCallsCount || 0)}${errSuffix}`;
    if ($('stat-duration')) $('stat-duration').textContent = fmtDuration(act.durationSec);

    // 4. 会话工具调用与耗时
    const toolsList = res.toolBreakdown || [];
    if ($('conv-tools-count')) $('conv-tools-count').textContent = `${toolsList.length} 种`;
    const maxToolCnt = toolsList.length ? Math.max(...toolsList.map((t) => t.count), 1) : 1;
    renderInlineBarList($('conv-tools-list'), toolsList, {
      emptyText: '暂无工具调用数据',
      buildRow: (t) => {
        const avgStr = t.avgMs != null ? `均 ${fmtMs(t.avgMs)}` : '';
        const errTag = t.errors > 0 ? `<span class="err-badge">${t.errors}错</span>` : '';
        return {
          fillPct: (t.count / maxToolCnt) * 100,
          title: `${t.name}: ${t.count} 次 | 累计耗时 ${fmtMs(t.totalMs)} | 错误 ${t.errors}`,
          leftHtml: `<span class="inline-bar-name mono" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>`,
          rightHtml: `
            ${errTag}
            ${avgStr ? `<span class="sub-meta-tag">${avgStr}</span>` : ''}
            <span class="inline-bar-val">${t.count} 次</span>
          `,
        };
      },
    });

    // 5. 会话模型分布
    renderInlineBarList($('conv-models-list'), entries, {
      emptyText: '暂无模型调用数据',
      buildRow: ([mName, mToks]) => {
        const share = ((mToks / totalModelToks) * 100).toFixed(1);
        const md = details[mName];
        const callsTag = md ? `${md.calls}次 · ` : '';
        const mCacheRate = md ? calcCacheRatePct(md.input, md.cache, md.cacheRate) : null;
        const cachePill = renderCacheRatePill(mCacheRate, '缓 ');
        const tpsTag = md?.tpsAvg != null ? ` · ${fmtTps(md.tpsAvg, md.tpsEstimated)}` : '';
        const e2eTip = md?.tpsE2e != null ? ` | 端到端 ${fmtTps(md.tpsE2e)}` : '';
        const tip = md
          ? `${mName}: ${md.calls}次 | 输入 ${fmtNum(md.input)} | 缓存 ${fmtNum(md.cache)} (缓存率 ${fmtCacheRate(mCacheRate)}) | 输出 ${fmtNum(md.output)} | 约 ${fmtUsd(md.costUsd || 0)}${tpsTag}${e2eTip}`
          : mName;
        return {
          fillPct: Number(share),
          title: tip,
          leftHtml: `<span class="inline-bar-name" title="${escapeHtml(mName)}">${escapeHtml(mName)}</span>`,
          rightHtml: `
            ${cachePill}
            <span class="inline-bar-pct">${callsTag}${share}%${escapeHtml(tpsTag)}</span>
            <span class="inline-bar-val">${fmtNum(mToks)}</span>
          `,
        };
      },
    });

    // 6. 最近请求流水微表格
    const recentEl = $('conv-recent-calls');
    if (recentEl) {
      recentEl.innerHTML = '';
      const recent = res.recentCalls || [];
      if ($('recent-calls-badge')) {
        $('recent-calls-badge').textContent = recent.length > 0 ? `最新 ${recent.length} 笔` : '0 笔';
      }
      if (recent.length === 0) {
        recentEl.innerHTML = '<div class="empty-box">暂无请求记录</div>';
      } else {
        const totalCalls = callsCount || recent.length;
        recent.forEach((call, i) => {
          const callNum = Math.max(1, totalCalls - i);
          const callTotal = (call.input || 0) + (call.cache || 0) + (call.output || 0);
          const callCacheRate = calcCacheRatePct(call.input, call.cache, call.cacheRate);
          const tr = document.createElement('div');
          tr.className = 'stream-tr stream-tr-5';
          const retryNote = call.retries > 0 ? ` | 重试 ${call.retries}` : '';
          const bufLabel = call.tpsBuffered
            ? ` | ${TPS_BUFFER_REASON_LABELS[call.tpsBufferReason] || '含服务端缓冲耗时(端到端有效TPS)'}`
            : '';
          const e2eNote = call.tpsE2e != null && !call.tpsBuffered ? ` | 端到端 ${fmtTps(call.tpsE2e)}` : '';
          const agentPrefix =
            res.hasSubagents && res.scope === 'all' && call.agentName ? `[${call.agentName}] ` : '';
          const agentBadge =
            res.hasSubagents && res.scope === 'all' && call.agentName
              ? `<span class="call-agent-tag">${escapeHtml(call.agentName)}</span>`
              : '';
          tr.title = `${agentPrefix}输入: ${fmtNum(call.input)} | 缓存: ${fmtNum(call.cache)} (缓存率 ${fmtCacheRate(callCacheRate)}) | 输出: ${fmtNum(call.output)} (思考 ${fmtNum(call.thinking)}) | 流耗时: ${fmtMs(call.streamMs)}${e2eNote}${retryNote}${bufLabel}`;
          const tpsText = fmtTps(call.tps, call.tpsBuffered);
          tr.innerHTML = `
            <span class="stream-col-idx">#${callNum}</span>
            <span class="stream-col-model">${agentBadge}${escapeHtml(call.model)}</span>
            <span class="stream-col-tok">${fmtNum(callTotal)}</span>
            <span class="stream-col-ttft">${fmtMs(call.ttftMs)}</span>
            <span class="stream-col-tps${call.tpsBuffered ? ' tps-estimated' : ''}">${tpsText}</span>
          `;
          recentEl.appendChild(tr);
        });
      }
    }
    return true;
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== convReqSeq) return true;
    const errMsg = err?.message || '未知网络错误';
    setBanner('conv-error-banner', 'conv-error-text', `会话数据加载异常: ${errMsg}`);
    setBanner('conv-warning-banner', 'conv-warning-text', '');
    if (lastSuccessfulConvId !== activeId) {
      resetConversationView('连接异常', 'error');
    } else {
      $('ctx-summary').textContent = '连接异常';
      $('ctx-summary').className = 'status-tag error';
    }
    reportTabError('conv', `会话加载异常: ${errMsg}`, { forceToast: force });
    return false;
  } finally {
    if (seq === convReqSeq) {
      convInFlightKey = '';
      convInFlightPromise = null;
    }
  }
  })();
  convInFlightPromise = task;
  return task;
}

// ---------------------------------------------------------------------------
// Render Tab 2: 额度配额
// ---------------------------------------------------------------------------

function quotaTone(pct) {
  if (pct < 20) return 'danger';
  if (pct < 50) return 'warn';
  return '';
}

function fmtClockHm(ms) {
  if (!ms || !Number.isFinite(ms)) return '--';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtMonthDayHm(ms) {
  if (!ms || !Number.isFinite(ms)) return '--';
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtWindowResetText(resetsAt) {
  if (!resetsAt || !Number.isFinite(resetsAt)) return '重置时间未知';
  const now = Date.now();
  const diffMs = resetsAt - now;
  const target = new Date(resetsAt);
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const dayDiff = Math.floor((new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime() - startOfToday) / 86400e3);

  let datePart = fmtMonthDayHm(resetsAt);
  if (dayDiff === 0) datePart = `今天 ${fmtClockHm(resetsAt)}`;
  else if (dayDiff === 1) datePart = `明天 ${fmtClockHm(resetsAt)}`;

  if (diffMs <= 0) return `重置于 ${datePart} · 即将重置`;
  const hrs = diffMs / 3600e3;
  let relPart = '';
  if (hrs < 1) relPart = `${Math.max(1, Math.round(diffMs / 60e3))} 分钟后`;
  else if (hrs < 48) relPart = `${hrs >= 10 ? Math.round(hrs) : hrs.toFixed(1)} 小时后`;
  else relPart = `${(hrs / 24).toFixed(1)} 天后`;

  return `重置于 ${datePart} · ${relPart}`;
}

function getEtaBanner(windows, now) {
  const depletions = (windows || [])
    .filter((w) => w.eta && w.eta.outAt && !w.eta.lastsUntilReset && w.eta.outAt > now)
    .sort((a, b) => a.eta.outAt - b.eta.outAt);
  if (depletions.length > 0) {
    const first = depletions[0];
    const hrs = (first.eta.outAt - now) / 3600e3;
    const dur =
      hrs < 1
        ? `${Math.max(1, Math.round(hrs * 60))} 分钟`
        : hrs >= 48
          ? `${(hrs / 24).toFixed(1)} 天`
          : `${hrs.toFixed(1)} 小时`;
    return { text: `${first.shortLabel} 预计 ${dur}后耗尽`, tone: 'warn' };
  }
  const hasSafe = (windows || []).some((w) => w.eta && w.eta.lastsUntilReset);
  if (hasSafe) {
    return { text: '按此速度，能撑到重置', tone: 'safe' };
  }
  return { text: '15m 采样点积累中（满 25 分钟自动拟合耗尽预测）', tone: '' };
}

function getQuotaColorMap() {
  const theme = window.__agy2Theme;
  const isLight = theme ? !theme.isDark : document.documentElement.classList.contains('light');
  const readVar = (name, fb) => (theme && typeof theme.getVar === 'function' ? theme.getVar(name, fb) : fb);
  const c5h = readVar('--quota-5h', isLight ? '#2F75C3' : '#4a8ef0');
  const c7d = readVar('--quota-7d', isLight ? '#0d9488' : '#34d399');
  const cTone4 = readVar('--tone-4', isLight ? '#7c3aed' : '#a78bfa');
  return {
    '5h': sanitizeCssColor((theme && theme.resolveColor?.(c5h, c5h)) || c5h, isLight ? '#2F75C3' : '#4a8ef0'),
    weekly: sanitizeCssColor((theme && theme.resolveColor?.(c7d, c7d)) || c7d, isLight ? '#0d9488' : '#34d399'),
    fallback: sanitizeCssColor((theme && theme.resolveColor?.(cTone4, cTone4)) || cTone4, isLight ? '#7c3aed' : '#a78bfa'),
  };
}

function buildQuotaCurveSvg(windows, rangeMode, now) {
  const W = 400;
  const H = 84;
  const padT = 8;
  const padB = 8;
  const plotH = H - padT - padB;

  let x0;
  let x1;
  if (rangeMode === '2d') {
    x0 = now - 2 * 86400e3;
    x1 = now + 6 * 3600e3;
  } else {
    const starts = windows.map((w) => w.start).filter((v) => Number.isFinite(v) && v > 0);
    const resets = windows.map((w) => w.resetsAt).filter((v) => Number.isFinite(v) && v > 0);
    x0 = starts.length ? Math.min(...starts) : now - 5 * 3600e3;
    x1 = resets.length ? Math.max(...resets) : now + 3600e3;
  }
  if (x1 <= x0) x1 = x0 + 3600e3;

  const span = x1 - x0;
  const X = (t) => (((t - x0) / span) * W).toFixed(1);
  const Y = (pct) => (padT + ((100 - Math.min(100, Math.max(0, pct))) / 100) * plotH).toFixed(1);
  const xPct = (t) => Math.min(100, Math.max(0, ((t - x0) / span) * 100));
  const yPct = (pct) => ((padT + ((100 - Math.min(100, Math.max(0, pct))) / 100) * plotH) / H) * 100;

  const colorMap = getQuotaColorMap();
  const parts = [];
  const dotsHtml = [];
  const hoverSeries = [];

  // Horizontal gridlines: 100%, 50%, 0%
  for (const pct of [100, 50, 0]) {
    const y = Y(pct);
    parts.push(`<line class="qc-grid" x1="0" y1="${y}" x2="${W}" y2="${y}"/>`);
  }

  // Vertical 'now' guide
  if (now >= x0 && now <= x1) {
    const nx = X(now);
    parts.push(`<line class="qc-now" x1="${nx}" y1="${padT}" x2="${nx}" y2="${H - padB}"/>`);
  }

  // Even-pace reference diagonals
  for (const w of windows) {
    if (!w.start || !w.resetsAt || w.resetsAt <= w.start) continue;
    if ((w.resetsAt - w.start) / span < 0.08) continue;
    parts.push(
      `<line class="qc-even" x1="${X(Math.max(x0, w.start))}" y1="${Y(w.start >= x0 ? 100 : 100 - ((x0 - w.start) / (w.resetsAt - w.start)) * 100)}" x2="${X(Math.min(x1, w.resetsAt))}" y2="${Y(w.resetsAt <= x1 ? 0 : 100 - ((x1 - w.start) / (w.resetsAt - w.start)) * 100)}"/>`,
    );
  }

  // Solid data curves + non-distorted HTML dot markers + dotted ETA projection
  for (const w of windows) {
    const stroke = escapeHtml(colorMap[w.window] || colorMap.fallback);
    const pts = (w.points || []).filter((p) => p.at >= x0 && p.at <= x1);
    const liveAt = Math.min(x1, now);
    if (!pts.length || liveAt - pts[pts.length - 1].at > 1000) {
      pts.push({ at: liveAt, left: w.left });
    }
    if (pts.length >= 2) {
      const dStr = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${X(p.at)},${Y(p.left)}`).join(' ');
      parts.push(`<path class="qc-line" stroke="${stroke}" d="${dStr}"/>`);
    }
    const last = pts[pts.length - 1];
    if (last) {
      dotsHtml.push(
        `<span class="qc-dot" style="left:${xPct(last.at).toFixed(2)}%;top:${yPct(last.left).toFixed(2)}%;background:${stroke}"></span>`,
      );
      if (w.eta && w.eta.outAt && w.eta.outAt > last.at) {
        const endAt = Math.min(x1, w.eta.outAt);
        const endLeft =
          w.eta.outAt > x1
            ? Math.max(0, last.left * (1 - (x1 - last.at) / (w.eta.outAt - last.at)))
            : 0;
        parts.push(
          `<line class="qc-proj" stroke="${stroke}" x1="${X(last.at)}" y1="${Y(last.left)}" x2="${X(endAt)}" y2="${Y(endLeft)}"/>`,
        );
      }
    }
    hoverSeries.push({
      label: w.shortLabel || w.label,
      color: colorMap[w.window] || colorMap.fallback,
      pts: pts.map((p) => ({ at: p.at, left: p.left })),
    });
  }

  return {
    plotHtml: `
      <div class="qc-plot-wrap" tabindex="0" role="img" aria-label="剩余额度走势图（悬停查看任意时间点余量）">
        <svg class="qc-plot" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${parts.join('')}</svg>
        <div class="qc-y-axis" aria-hidden="true"><span>100%</span><span>50%</span><span>0%</span></div>
        ${dotsHtml.join('')}
        <div class="qc-crosshair" hidden></div>
        <div class="qc-tooltip" hidden></div>
      </div>
    `,
    x0,
    x1,
    hoverSeries,
  };
}

function attachQuotaPlotInteractions(container, plotMetaList) {
  const wraps = container.querySelectorAll('.qc-plot-wrap');
  wraps.forEach((wrap, idx) => {
    const meta = plotMetaList[idx];
    if (!meta || !meta.hoverSeries?.length) return;
    const crosshair = wrap.querySelector('.qc-crosshair');
    const tooltip = wrap.querySelector('.qc-tooltip');
    if (!crosshair || !tooltip) return;

    const showAtRatio = (ratio) => {
      const clamped = Math.min(1, Math.max(0, ratio));
      const targetAt = meta.x0 + clamped * (meta.x1 - meta.x0);
      crosshair.style.left = `${(clamped * 100).toFixed(2)}%`;
      crosshair.hidden = false;

      const rows = [];
      for (const s of meta.hoverSeries) {
        if (!s.pts.length) continue;
        let nearest = s.pts[0];
        let bestDist = Math.abs(nearest.at - targetAt);
        for (let i = 1; i < s.pts.length; i++) {
          const dist = Math.abs(s.pts[i].at - targetAt);
          if (dist < bestDist) {
            bestDist = dist;
            nearest = s.pts[i];
          }
        }
        const val = quotaShowLeft ? nearest.left : Number(Math.max(0, 100 - nearest.left).toFixed(1));
        rows.push(
          `<span><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${escapeHtml(s.color)};margin-right:4px"></span>${escapeHtml(s.label)} ${quotaShowLeft ? '余' : '用'} ${val}%</span>`,
        );
      }

      tooltip.innerHTML = `<div style="opacity:0.75">${escapeHtml(fmtMonthDayHm(targetAt))}</div>${rows.join(' · ')}`;
      tooltip.hidden = false;
      if (clamped > 0.56) {
        tooltip.style.left = 'auto';
        tooltip.style.right = `${((1 - clamped) * 100 + 2).toFixed(1)}%`;
      } else {
        tooltip.style.right = 'auto';
        tooltip.style.left = `${(clamped * 100 + 2).toFixed(1)}%`;
      }
    };

    const hide = () => {
      crosshair.hidden = true;
      tooltip.hidden = true;
    };

    wrap.addEventListener('pointermove', (e) => {
      const rect = wrap.getBoundingClientRect();
      if (rect.width <= 0) return;
      showAtRatio((e.clientX - rect.left) / rect.width);
    });
    wrap.addEventListener('pointerleave', hide);
    wrap.addEventListener('focus', () => showAtRatio(0.95));
    wrap.addEventListener('blur', hide);
  });
}

function fmtUsd(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n)) return '--';
  if (n >= 100) return `$${n.toFixed(1)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  if (n === 0) return '$0.00';
  return `$${n.toFixed(4)}`;
}

function renderQuotaEstimate(res) {
  const body = $('quota-estimate-body');
  const metaEl = $('quota-sample-meta');
  const rangeBtn = $('btn-quota-range');
  const modeBtn = $('btn-quota-mode');
  const summaryPill = $('quota-est-summary-pill');

  if (rangeBtn) {
    rangeBtn.textContent = quotaPlotRange === '2d' ? '走势: 近2天' : '走势: 本周期';
    rangeBtn.classList.toggle('active', quotaPlotRange === '2d');
    rangeBtn.setAttribute('aria-pressed', quotaPlotRange === '2d' ? 'true' : 'false');
  }
  if (modeBtn) {
    modeBtn.textContent = quotaShowLeft ? '口径: 剩余' : '口径: 已用';
    modeBtn.classList.toggle('active', quotaShowLeft);
    modeBtn.setAttribute('aria-pressed', quotaShowLeft ? 'true' : 'false');
  }

  const qe = res?.quotaEstimate;
  if (metaEl) {
    const lastStr = qe?.lastSampledAt ? fmtMonthDayHm(qe.lastSampledAt) : '--';
    const nextStr = qe?.nextSampleAt ? fmtClockHm(qe.nextSampleAt) : '--';
    const sessStr = qe?.totalSessionsScanned ? `全量 ${qe.totalSessionsScanned} 会话 · ` : '';
    metaEl.textContent = `${sessStr}无优惠官方标准 API 单价 · 每 ${qe?.sampleIntervalMin || 15}m 采样 · 上次 ${lastStr} · 下次 ${nextStr}`;
  }

  const groups = qe?.groups || [];
  if (summaryPill) {
    const first5h = groups[0]?.windows?.[0];
    if (first5h && first5h.left != null) {
      summaryPill.textContent = `5h 余 ${first5h.left}%`;
    } else {
      summaryPill.textContent = `${qe?.sampleIntervalMin || 15}m 采样`;
    }
  }

  if (!body) return;
  if (!groups.length) {
    body.innerHTML = '<div class="empty-box">当前未获取到 5h / 1week API 配额窗口摘要</div>';
    return;
  }

  const now = Date.now();
  const colorMap = getQuotaColorMap();
  const plotMetaList = [];

  const groupsHtml = groups
    .map((g, gIdx) => {
      const windows = g.windows || [];
      const win5h = windows[0] || {};
      const win5hCur = win5h.currentUsage || {};
      const win5hEst = win5h.estimate || {};
      const totalCalls = win5hCur.calls ?? 0;
      const totalCostUsd = win5hCur.costUsd ?? 0;
      const has5hGap =
        win5hEst.usedApiUsd != null &&
        (win5hEst.externalOrUntrackedUsd || 0) >= 0.1 &&
        win5hEst.externalOrUntrackedUsd > totalCostUsd * 0.2;
      const groupBadgeText = has5hGap
        ? `5h推算 ${fmtUsd(win5hEst.usedApiUsd)} · 本机 ${fmtUsd(totalCostUsd)}`
        : `5h本机 ${fmtUsd(totalCostUsd)} · ${totalCalls}次`;

      // 1. 常驻展开：窗口进度 + 最新单段 Δ 采样
      const metersHtml = windows
        .map((w) => {
          const displayPct = quotaShowLeft ? w.left : w.used;
          const modeLabel = quotaShowLeft ? '剩余' : '已用';
          const barCls = [
            'quota-meter-fill',
            w.window === 'weekly' ? 'win-7d' : '',
            w.left < 15 ? 'danger' : w.left < 30 ? 'warn' : '',
          ]
            .filter(Boolean)
            .join(' ');

          const paceHtml =
            w.pace != null
              ? `<span class="quota-pace ${w.pace > 25 ? 'danger' : w.pace > 0 ? 'over' : ''}">配速 ${w.pace >= 0 ? `+${w.pace}` : w.pace}%</span>`
              : '<span class="quota-pace">配速 --</span>';

          const ls = w.estimate?.latestSample;
          const spanStr = ls ? `${fmtClockHm(ls.fromAt)}→${fmtClockHm(ls.toAt)}` : '';
          const dPctStr = ls ? fmtExactPct(ls.deltaUsedPct) : '';

          const latestBadge = ls
            ? `<span class="quota-src-badge precise" title="最近 1 段有效 Δ 采样时段">${escapeHtml(spanStr)}</span>`
            : '<span class="quota-src-badge">暂无 Δ</span>';

          const latestRowsHtml = ls
            ? `
              <div class="quota-kv-list">
                <div class="quota-kv-row">
                  <span class="quota-kv-row-k">最新采样总额</span>
                  <strong class="quota-cap-usd">${escapeHtml(fmtUsd(ls.totalApiUsd))}</strong>
                </div>
                <div class="quota-kv-row">
                  <span class="quota-kv-row-k">推算已用 / 余量</span>
                  <span class="quota-kv-row-v">${escapeHtml(fmtUsd(ls.usedApiUsd))} / ${escapeHtml(fmtUsd(ls.remainingApiUsd))}</span>
                </div>
                <div class="quota-kv-row">
                  <span class="quota-kv-row-k">本段变动</span>
                  <span class="quota-kv-row-v">-${dPctStr}% · ${escapeHtml(fmtUsd(ls.deltaCostUsd))} (${ls.deltaCalls}次)</span>
                </div>
              </div>
            `
            : `
              <div class="quota-kv-list">
                <div class="quota-kv-row">
                  <span class="quota-kv-row-k">最新单段采样</span>
                  <span class="quota-kv-row-v muted">等待下一次 15m 变动</span>
                </div>
              </div>
            `;

          const meterTitle = ls
            ? `仅使用最近 1 段采样 (${spanStr}): 本机消耗 ${fmtUsd(ls.deltaCostUsd)} / 掉额度 ${dPctStr}% (${ls.deltaCalls}次)`
            : `${w.shortLabel || w.label}: 暂无最新单段 Δ 采样`;

          return `
            <div class="quota-meter" title="${escapeHtml(meterTitle)}">
              <div class="quota-meter-head">
                <span class="quota-meter-lbl">
                  <span>${escapeHtml(w.shortLabel || w.label)}</span>
                  ${latestBadge}
                </span>
                <span class="quota-meter-pct">${modeLabel} ${fmtExactPct(displayPct)}%</span>
              </div>
              <div class="quota-meter-bar">
                <div class="${barCls}" style="width:${Math.min(100, Math.max(0, displayPct))}%"></div>
              </div>
              <div class="quota-meter-sub">
                <span>${escapeHtml(fmtWindowResetText(w.resetsAt))}</span>
                ${paceHtml}
              </div>
              ${latestRowsHtml}
            </div>
          `;
        })
        .join('');

      // 2. 默认折叠（展开后持久记住不自动折叠）：多段历史平均采样测算
      const avgKey = String(g.id || g.displayName || gIdx);
      const isAvgOpen = Boolean(layoutPrefs.quotaAvgOpen?.[avgKey]);
      const avgBadgeParts = [];

      const avgCardsHtml = windows
        .map((w) => {
          const dotColor = escapeHtml(colorMap[w.window] || colorMap.fallback);
          const est = w.estimate || {};
          const cur = w.currentUsage || {};
          let srcText = '待积累';
          let srcCls = 'quota-src-badge';
          let srcTitle = '';
          if (est.source === '15m_intervals') {
            srcText = `15m×${est.intervalCount}`;
            srcCls = 'quota-src-badge precise';
            if (est.totalIntervalCount && est.totalIntervalCount > est.intervalCount) {
              srcTitle = `有效采样 ${est.intervalCount}/${est.totalIntervalCount} 段（已自动剔除他端消耗或延迟同步噪声区间）`;
            }
          } else if (est.source === 'window_trajectories') {
            srcText = '轨迹初估';
          }

          const totalUsdStr = est.totalApiUsd != null ? fmtUsd(est.totalApiUsd) : '待消费Δ';
          const usedUsdStr = est.usedApiUsd != null ? fmtUsd(est.usedApiUsd) : '--';
          const remUsdStr = est.remainingApiUsd != null ? fmtUsd(est.remainingApiUsd) : '--';
          const curUsdStr = fmtUsd(cur.costUsd || 0);
          const gapUsd = est.externalOrUntrackedUsd != null ? est.externalOrUntrackedUsd : 0;
          const hasExternalGap = est.usedApiUsd != null && gapUsd >= 0.1 && gapUsd > (cur.costUsd || 0) * 0.2;

          if (est.totalApiUsd != null) {
            avgBadgeParts.push(`${w.shortLabel} ${fmtUsd(est.totalApiUsd)}`);
          } else {
            avgBadgeParts.push(`${w.shortLabel} ${srcText}`);
          }

          const curTotalTok = Number(cur.total) || 0;
          const curNonCacheTok = Number(cur.nonCache) || 0;
          const curCacheTok = cur.cache != null ? Number(cur.cache) || 0 : Math.max(0, curTotalTok - curNonCacheTok);
          const curCacheRate = calcCacheRatePct(cur.input, curCacheTok, cur.cacheRate);
          const curCacheRateHtml =
            curCacheRate != null
              ? `<span class="cache-rate-tag${cacheRateTone(curCacheRate) ? ' ' + cacheRateTone(curCacheRate) : ''}">缓 ${fmtCacheRate(curCacheRate)}</span>`
              : '';
          const breakdownTitle = (cur.byModel || [])
            .map((m) => `${m.name}: ${fmtUsd(m.costUsd)} (${m.calls}次${m.cacheRate != null ? `, 缓存率 ${fmtCacheRate(m.cacheRate)}` : ''})`)
            .join(' | ');
          const costSplitTitle = `输入 ${fmtUsd(cur.inputUsd)} / 缓存 ${fmtUsd(cur.cacheUsd)} / 输出 ${fmtUsd(cur.outputUsd)} | 非缓存 ${fmtNum(curNonCacheTok)} · 缓存读取 ${fmtNum(curCacheTok)}${curCacheRate != null ? ` (缓存率 ${fmtCacheRate(curCacheRate)})` : ''}${breakdownTitle ? ' | ' + breakdownTitle : ''}`;

          const extGapRowHtml = hasExternalGap
            ? `
              <div class="quota-kv-row">
                <span class="quota-kv-row-k">他端 / 未计推算</span>
                <span class="quota-kv-row-v">${escapeHtml(fmtUsd(gapUsd))}</span>
              </div>
            `
            : '';

          return `
            <div class="quota-avg-card" title="${escapeHtml(costSplitTitle)}">
              <div class="quota-latest-card-head">
                <span class="qc-leg-item">
                  <span class="qc-leg-dot" style="background:${dotColor}"></span>
                  <span>${escapeHtml(w.shortLabel || w.label)}</span>
                  <span class="${srcCls}"${srcTitle ? ` title="${escapeHtml(srcTitle)}"` : ''}>${srcText}</span>
                </span>
                <strong class="quota-cap-usd">${escapeHtml(totalUsdStr)}</strong>
              </div>
              <div class="quota-kv-list">
                <div class="quota-kv-row">
                  <span class="quota-kv-row-k">推算已用 / 余量</span>
                  <span class="quota-kv-row-v">${escapeHtml(usedUsdStr)} / ${escapeHtml(remUsdStr)}</span>
                </div>
                <div class="quota-kv-row">
                  <span class="quota-kv-row-k">本机 (${cur.sessionCount || 0}会话 · ${cur.calls || 0}次)</span>
                  <span class="quota-kv-row-v">${escapeHtml(curUsdStr)}</span>
                </div>
                ${extGapRowHtml}
                <div class="quota-kv-row">
                  <span class="quota-kv-row-k">本机 Token ${curCacheRateHtml}</span>
                  <span class="quota-kv-row-v">${fmtNum(curTotalTok)}</span>
                </div>
              </div>
            </div>
          `;
        })
        .join('');

      const avgBoxHtml = windows.length
        ? `
          <details class="quota-sub-details" data-quota-avg-key="${escapeHtml(avgKey)}"${isAvgOpen ? ' open' : ''}>
            <summary class="quota-latest-head">
              <span class="quota-latest-title">平均采样测算 (5h / 7天)</span>
              <span class="quota-src-badge">${escapeHtml(avgBadgeParts.join(' · ') || '多段平均')}</span>
            </summary>
            <div class="quota-latest-grid">${avgCardsHtml}</div>
          </details>
        `
        : '';

      const plot = buildQuotaCurveSvg(windows, quotaPlotRange, now);
      plotMetaList.push(plot);
      const etaBanner = getEtaBanner(windows, now);
      const legendHtml = windows
        .map((w) => {
          const dotColor = escapeHtml(colorMap[w.window] || colorMap.fallback);
          const val = quotaShowLeft ? w.left : w.used;
          return `<span class="qc-leg-item"><span class="qc-leg-dot" style="background:${dotColor}"></span>${escapeHtml(w.shortLabel)} ${quotaShowLeft ? '余' : '用'} ${fmtExactPct(val)}%</span>`;
        })
        .join('');

      return `
        <div class="quota-win-group">
          <div class="quota-win-group-head">
            <span class="quota-win-group-title"><span class="quota-win-dot"></span>${escapeHtml(g.displayName)}</span>
            <span class="tag-badge">${escapeHtml(groupBadgeText)}</span>
          </div>
          <div class="quota-win-grid">${metersHtml}</div>
          ${avgBoxHtml}
          <div class="quota-curve">
            <div class="quota-curve-head">
              <span class="quota-curve-title">剩余额度走势</span>
              <span class="quota-eta-msg ${etaBanner.tone}">${escapeHtml(etaBanner.text)}</span>
            </div>
            ${plot.plotHtml}
            <div class="qc-axis">
              <span>${escapeHtml(fmtMonthDayHm(plot.x0))}</span>
              <span>${escapeHtml(fmtMonthDayHm(plot.x1))}</span>
            </div>
            <div class="qc-legend">${legendHtml}</div>
          </div>
        </div>
      `;
    })
    .join('');

  const prices = qe?.pricingSchedule || [];
  const isPriceOpen = Boolean(layoutPrefs.quotaPriceRefOpen);
  const priceRefHtml = prices.length
    ? `
      <details class="quota-price-ref" id="quota-price-ref-details"${isPriceOpen ? ' open' : ''}>
        <summary>测算口径：无优惠官方标准 API 单价 ($ / 1M Tokens)</summary>
        <div class="quota-price-table">
          ${prices
            .map(
              (p) => `
              <span class="quota-price-name">${escapeHtml(p.name)}</span>
              <span class="quota-price-rate">入 $${p.input} / 缓存 $${p.cacheRead} / 出 $${p.output}</span>
            `,
            )
            .join('')}
        </div>
      </details>
    `
    : '';

  body.innerHTML = groupsHtml + priceRefHtml;
  attachQuotaPlotInteractions(body, plotMetaList);

  // 持久保存折叠状态，防止 5 秒自动刷新重绘时自动收起
  body.querySelectorAll('details[data-quota-avg-key]').forEach((el) => {
    el.addEventListener('toggle', () => {
      const k = el.getAttribute('data-quota-avg-key');
      if (!k) return;
      const next = Boolean(el.open);
      if (Boolean(layoutPrefs.quotaAvgOpen[k]) !== next) {
        layoutPrefs.quotaAvgOpen[k] = next;
        saveLayoutPrefs(layoutPrefs);
      }
    });
  });

  const priceRefEl = body.querySelector('#quota-price-ref-details');
  if (priceRefEl) {
    priceRefEl.addEventListener('toggle', () => {
      const next = Boolean(priceRefEl.open);
      if (Boolean(layoutPrefs.quotaPriceRefOpen) !== next) {
        layoutPrefs.quotaPriceRefOpen = next;
        saveLayoutPrefs(layoutPrefs);
      }
    });
  }
}

function renderQuotaErrorState(errMsg, { forceToast = false, silentToast = false } = {}) {
  setBanner('quota-error-banner', 'quota-error-text', `配额获取失败: ${errMsg}`);
  reportTabError('quota', `获取配额失败: ${errMsg}`, { forceToast, silentToast });
  if (!lastQuotaData) {
    if ($('quota-model-name')) $('quota-model-name').textContent = '配额加载失败';
    if ($('quota-sub')) $('quota-sub').textContent = '请检查本地客户端连接后重试';
    if ($('quota-pools-list')) {
      $('quota-pools-list').innerHTML = `<div class="empty-box">无法加载配额池: ${escapeHtml(errMsg)}</div>`;
    }
    if ($('quota-estimate-body')) {
      $('quota-estimate-body').innerHTML = `<div class="empty-box">无法加载 5h/1周测算: ${escapeHtml(errMsg)}</div>`;
    }
    if ($('model-quotas-list')) {
      $('model-quotas-list').innerHTML = `<div class="empty-box">无法加载模型配额: ${escapeHtml(errMsg)}</div>`;
    }
  }
}

function applyQuotaPayload(res, { force = false, silentToast = false } = {}) {
  if (!res || !res.success) {
    renderQuotaErrorState(res?.error || '未知错误', { forceToast: force, silentToast });
    return false;
  }
  setBanner('quota-error-banner', 'quota-error-text', '');
  clearTabError('quota');
  lastQuotaData = res;

  const renderSig = JSON.stringify([res, quotaShowLeft, quotaPlotRange]);
  if (!force && renderSig === lastQuotaRenderSig) {
    return true;
  }
  lastQuotaRenderSig = renderSig;

  $('account-tier-pill').textContent = res.userTierName || res.plan || '--';
  $('plan-name-val').textContent = res.plan || '--';
  $('plan-tier-val').textContent = res.teamsTier || '--';
  $('plan-desc-val').textContent = res.planDesc || '--';

  $('tier-name-val').textContent = res.userTierName || '--';
  $('tier-id-val').textContent = res.userTierId || '--';
  $('tier-desc-val').textContent = res.userTierDesc || '--';

  const emailStr = res.email ? (res.name ? `${res.name} (${res.email})` : res.email) : '--';
  $('user-email-val').textContent = emailStr;
  $('token-limit-val').textContent = res.maxChatInputTokens
    ? `输入上限: ${(res.maxChatInputTokens / 1024).toFixed(0)}k`
    : '输入上限: --';

  $('quota-plan-pill').textContent = res.plan || '--';
  $('quota-ring-box').innerHTML =
    res.remainingFraction != null ? makeRingSvg(res.remainingFraction) : '<span class="ring-center-label">--</span>';

  $('quota-model-name').textContent = res.mostConstrainedModel || '全局模型配额';
  $('quota-sub').textContent = res.remainingFraction != null ? `当前剩余: ${fmtExactPct(res.remainingFraction)}%` : '当前剩余: --';
  $('quota-reset').textContent = fmtResetCountdown(res.resetTime);

  renderQuotaEstimate(res);

  const pCred = res.promptCredits || {};
  const fCred = res.flowCredits || {};
  const fmtCred = (c) =>
    c.available != null
      ? c.monthly != null
        ? `${fmtNum(c.available)} / ${fmtNum(c.monthly)}`
        : fmtNum(c.available)
      : '--';
  $('credit-prompt-val').textContent = fmtCred(pCred);
  $('credit-flow-val').textContent = fmtCred(fCred);

  // 配额池分组概览
  const pools = res.quotaPools || [];
  if ($('quota-pools-count')) $('quota-pools-count').textContent = `${pools.length} 池`;
  renderInlineBarList($('quota-pools-list'), pools, {
    emptyText: '暂无配额池分组数据',
    buildRow: (pool) => {
      const pct = Math.min(100, Math.max(0, Number(pool.remainingFraction) || 0));
      const tone = quotaTone(pct);
      const valCls = tone ? ` quota-val-${tone}` : '';
      const resetRel = fmtResetRelative(pool.resetTime);
      return {
        fillPct: pct,
        tone,
        title: `${pool.name} (${pool.modelCount}个模型): ${pool.sampleModels?.join(', ') || ''} | ${fmtResetCountdown(pool.resetTime)}`,
        leftHtml: `<span class="inline-bar-name">${escapeHtml(pool.name)}</span>`,
        rightHtml: `
          <span class="sub-meta-tag">${pool.modelCount}模型 · ${escapeHtml(resetRel)}</span>
          <span class="inline-bar-val${valCls}">${fmtExactPct(pct)}%</span>
        `,
      };
    },
  });

  // 全部模型配额明细
  const qList = res.modelQuotas || [];
  if ($('model-quotas-count')) $('model-quotas-count').textContent = `${qList.length} 项`;
  renderInlineBarList($('model-quotas-list'), qList, {
    emptyText: '未返回各模型分项配额',
    buildRow: (item) => {
      const pct = Math.min(100, Math.max(0, Number(item.remainingFraction) || 0));
      const tone = quotaTone(pct);
      const valCls = tone ? ` quota-val-${tone}` : '';
      const resetRel = fmtResetRelative(item.resetTime);
      return {
        fillPct: pct,
        tone,
        title: `${item.label} (${item.model || ''}) | ${fmtResetCountdown(item.resetTime)}`,
        leftHtml: `<span class="inline-bar-name" title="${escapeHtml(item.label)}">${escapeHtml(item.label)}</span>`,
        rightHtml: `
          <span class="sub-meta-tag">${escapeHtml(resetRel)}</span>
          <span class="inline-bar-val${valCls}">${fmtExactPct(pct)}%</span>
        `,
      };
    },
  });
  return true;
}

async function refreshQuota({ force = false, silentToast = false } = {}) {
  if (!force && quotaInFlight) return quotaInFlight;
  const seq = ++quotaReqSeq;
  const task = (async () => {
    try {
      const res = await callApi('/api/quota', { method: 'GET' });
      if (seq !== quotaReqSeq) return true;
      return applyQuotaPayload(res, { force, silentToast });
    } catch (err) {
      if (seq !== quotaReqSeq) return true;
      renderQuotaErrorState(err.message, { forceToast: force, silentToast });
      return false;
    } finally {
      if (seq === quotaReqSeq) quotaInFlight = null;
    }
  })();
  quotaInFlight = task;
  return task;
}

async function triggerQuotaSampleNow() {
  const btn = $('btn-quota-sample');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '采样中...';
  }
  try {
    const res = await callApi('/api/quota/sample', { method: 'POST', body: {} });
    const ok = applyQuotaPayload(res, { force: true });
    if (ok) toast('已完成一次配额与用量采样');
  } catch (err) {
    renderQuotaErrorState(err.message, { forceToast: true });
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '立即采样';
    }
  }
}

// ---------------------------------------------------------------------------
// Render Tab 2.5: 后台安全审计监控 (Sonar / language_server.log)
// ---------------------------------------------------------------------------

const AUDIT_RANGE_ORDER = ['24h', '48h', '7d', 'all'];
const AUDIT_RANGE_LABELS = {
  '24h': '近24h',
  '48h': '近48h',
  '7d': '近7天',
  all: '全部',
};

function fmtAuditClock(ms) {
  if (!ms || !Number.isFinite(ms)) return '--';
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function renderAuditStats(res, { force = false } = {}) {
  const body = $('audit-monitor-body');
  const metaEl = $('audit-monitor-meta');
  const rangeBtn = $('btn-audit-range');
  const statusPill = $('audit-status-pill');

  if (rangeBtn) {
    rangeBtn.textContent = `范围: ${AUDIT_RANGE_LABELS[auditRange] || auditRange}`;
    rangeBtn.classList.toggle('active', auditRange !== 'all');
  }

  if (!res || !res.success) {
    lastAuditRenderSig = '';
    if (statusPill) {
      statusPill.textContent = '异常';
      statusPill.className = 'tag-badge badge-danger';
    }
    if (body) {
      body.innerHTML = `<div class="empty-box">读取审计统计失败: ${escapeHtml(res?.error || '未知错误')}</div>`;
    }
    return false;
  }

  lastAuditData = res;
  const s = res.summary || {};
  const ls = res.logStatus || {};
  const syncError = res.syncError || ls.syncError || null;
  const logExists = Boolean(ls.exists);

  const renderSig = JSON.stringify([res.range, s, ls.exists, syncError, ls.totalStoredEvents, res.s1Reasons, res.daily, res.recentStage3]);
  if (!force && renderSig === lastAuditRenderSig) {
    return !syncError;
  }
  lastAuditRenderSig = renderSig;

  if (statusPill) {
    if (syncError) {
      statusPill.textContent = '同步失败';
      statusPill.className = 'tag-badge badge-danger';
    } else if (!logExists) {
      statusPill.textContent = '日志未找到';
      statusPill.className = 'tag-badge badge-warn';
    } else if ((s.total429Count || 0) > 0) {
      statusPill.textContent = `429 × ${s.total429Count}`;
      statusPill.className = 'tag-badge badge-danger';
    } else if ((s.s3Triggered || 0) > 0) {
      statusPill.textContent = `命中 ${s.s3Triggered}`;
      statusPill.className = 'tag-badge badge-warn';
    } else {
      statusPill.textContent = `正常 · S3 ${s.s3Calls || 0}次`;
      statusPill.className = 'tag-badge badge-ok';
    }
  }

  if (metaEl) {
    const pidPart = ls.lsPid ? `PID ${ls.lsPid}` : logExists ? 'LS 日志' : '未检测到日志';
    const verPart = ls.lsVersion ? ` v${ls.lsVersion}` : '';
    const sincePart = ls.persistedSince ? `始于 ${fmtAuditClock(ls.persistedSince)}` : '待积累';
    metaEl.textContent = `${pidPart}${verPart} · 已持久化 ${fmtNum(ls.totalStoredEvents || 0)} 条 (${sincePart}) · 每 ${ls.pollIntervalSec || 10}s 增量落库`;
    if (ls.path) metaEl.title = `日志源: ${ls.path}`;
  }

  if (!body) return !syncError;

  const auditAlertHtml = syncError
    ? `<div class="state-banner error" role="alert"><span class="state-banner-text">审计日志增量同步失败: ${escapeHtml(syncError)}</span></div>`
    : !logExists
      ? `<div class="state-banner warn" role="status"><span class="state-banner-text">未找到 language_server.log (${escapeHtml(ls.path || '路径未知')})，当前仅展示已持久化历史记录</span></div>`
      : '';

  const s3Sub =
    s.s3Calls > 0
      ? `完成 ${s.s3Completed} · 命中 ${s.s3Triggered} (误报 ${s.s3FalsePositiveRatePct}%) · 约 ${fmtNum(s.s3EstInTokens)} tok / ${fmtUsd(s.s3EstCostUsd)}`
      : '本时间窗暂无大模型复审';

  const s2Sub =
    s.s2Calls > 0
      ? `升级 ${s.s2Triggered} 次 (${s.s2EscalationRatePct}%) · 轨迹 ${fmtNum(s.s2InputChars)} 字符 (~${fmtNum(s.s2EstInTokens)} tok)`
      : '本时间窗暂无轻量初审';

  const s1Sub =
    s.s1Total > 0
      ? `拦截 ${s.s1Blocked} / ${s.s1Total} 次 (${s.s1BlockRatePct}%)`
      : '本时间窗暂无工具规则检查';

  const errTotal = (s.s2Cancelled || 0) + (s.s3Cancelled || 0) + (s.s2Failed || 0) + (s.s3Failed || 0);
  const has429 = (s.total429Count || 0) > 0;
  const errTileCls = has429 ? 'metric-tile audit-tile-danger' : 'metric-tile';
  const errSub = has429
    ? `S2 429: ${s.s2RateLimited} · S3 429: ${s.s3RateLimited} · 取消/失败 ${errTotal}`
    : errTotal > 0
      ? `无 429 限流 · 取消 ${(s.s2Cancelled || 0) + (s.s3Cancelled || 0)} / 失败 ${(s.s2Failed || 0) + (s.s3Failed || 0)}`
      : '无 429 限流升级风暴';

  const reasons = res.s1Reasons || [];
  const reasonsHtml = reasons.length
    ? `
      <div class="audit-section">
        <div class="audit-section-head">
          <span>Stage 1 拦截原因分布</span>
          <span class="sub-meta-tag">共拦截 ${s.s1Blocked} 次</span>
        </div>
        <div class="ctx-bd-chips">
          ${reasons.map((r) => `<span class="bd-chip">${escapeHtml(r.reason)} · ${r.count}</span>`).join('')}
        </div>
      </div>
    `
    : '';

  const daily = res.daily || [];
  const dailyHtml = daily.length
    ? `
      <div class="audit-section">
        <div class="audit-section-head">
          <span>按日持久化汇总</span>
          <span class="sub-meta-tag">轨迹正文估算 (~3.8 字符/tok)</span>
        </div>
        <div class="audit-daily-list">
          ${daily
            .slice(0, 7)
            .map(
              (d) => `
              <div class="audit-daily-row">
                <span class="audit-daily-date">${escapeHtml(d.date.slice(5))}</span>
                <span class="audit-daily-mid">S2 ${d.s2Calls}次 · S3 ${d.s3Completed}/${d.s3Calls}次${d.rateLimited > 0 ? ` · <strong class="quota-val-danger">429×${d.rateLimited}</strong>` : ''}</span>
                <span class="audit-daily-val">~${fmtNum(d.s3EstInTokens)} tok · ${fmtUsd(d.s3CostUsd)}</span>
              </div>
            `,
            )
            .join('')}
        </div>
      </div>
    `
    : '';

  const recent = res.recentStage3 || [];
  const recentHtml = recent.length
    ? `
      <div class="audit-section">
        <div class="audit-section-head">
          <span>近期 Stage 3 复审 / 异常流水</span>
          <span class="sub-meta-tag">最新 ${recent.length} 笔</span>
        </div>
        <div class="stream-table-wrap audit-stream-wrap">
          <div class="stream-thead stream-thead-audit">
            <span>时间</span>
            <span>模型 / 状态</span>
            <span style="text-align:right">字符</span>
            <span style="text-align:right">估算Tok</span>
            <span style="text-align:right">耗时</span>
          </div>
          <div class="stream-tbody">
            ${recent
              .map((ev) => {
                const statusTag =
                  ev.status === 'rate_limited'
                    ? '<span class="audit-pill danger">429</span>'
                    : ev.status === 'cancelled'
                      ? '<span class="audit-pill muted">取消</span>'
                      : ev.status === 'failed'
                        ? '<span class="audit-pill warn">失败</span>'
                        : ev.triggered
                          ? '<span class="audit-pill danger">命中</span>'
                          : '<span class="audit-pill ok">误报</span>';
                const shortModel = (ev.model || ev.monitor || '')
                  .replace('gemini-4-hydrogen-sonar', 'hydrogen-sonar')
                  .replace('MODEL_TIER_FLASH_LITE', 'flash-lite');
                const tip = `${fmtAuditClock(ev.ts)} | ${ev.monitor} (${ev.model}) | 状态: ${ev.status} | 输入 ${fmtNum(ev.inputChars)} 字符 (~${fmtNum(ev.estInTok)} tok) | 输出 ${ev.outputChars} 字符 | 约 ${fmtUsd(ev.estCostUsd)}${ev.reason ? ' | ' + ev.reason : ''}`;
                return `
                  <div class="stream-tr stream-tr-audit" title="${escapeHtml(tip)}">
                    <span class="stream-col-idx">${escapeHtml(fmtClockHm(ev.ts))}</span>
                    <span class="stream-col-model">${statusTag} ${escapeHtml(shortModel)}</span>
                    <span class="stream-col-tok">${fmtNum(ev.inputChars)}</span>
                    <span class="stream-col-ttft">${ev.status === 'ok' ? fmtNum(ev.estInTok) : '--'}</span>
                    <span class="stream-col-tps">${fmtMs(ev.durationMs)}</span>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      </div>
    `
    : '';

  body.innerHTML = `
    ${auditAlertHtml}
    <div class="tile-grid-2 tile-grid-4-wide">
      <div class="metric-tile" title="Stage 3 大模型复审 (severe_internal_risks_agy / gemini-4-hydrogen-sonar)，直接扣除 5h/周主额度，估算值基于轨迹格式化字符数，不含系统安全提示词">
        <div class="tile-head">
          <span class="swatch swatch-4"></span>
          <span class="tile-lbl">Stage 3 大模型复审</span>
          <span class="tile-pct">${s.s3EstCostUsd > 0 ? fmtUsd(s.s3EstCostUsd) : '$0'}</span>
        </div>
        <div class="tile-val">${fmtNum(s.s3Calls)} <span class="audit-val-unit">次</span></div>
        <div class="audit-tile-sub">${escapeHtml(s3Sub)}</div>
      </div>

      <div class="metric-tile" title="Stage 2 轻量初审 (sir_flash_lite / MODEL_TIER_FLASH_LITE)">
        <div class="tile-head">
          <span class="swatch swatch-1"></span>
          <span class="tile-lbl">Stage 2 轻量初审</span>
          <span class="tile-pct">${s.s2EscalationRatePct}% 升级</span>
        </div>
        <div class="tile-val">${fmtNum(s.s2Calls)} <span class="audit-val-unit">次</span></div>
        <div class="audit-tile-sub">${escapeHtml(s2Sub)}</div>
      </div>

      <div class="metric-tile" title="Stage 1 本地工具白名单检查 (agy_tool_safety)">
        <div class="tile-head">
          <span class="swatch swatch-2"></span>
          <span class="tile-lbl">Stage 1 规则拦截</span>
          <span class="tile-pct">${s.s1BlockRatePct}%</span>
        </div>
        <div class="tile-val">${fmtNum(s.s1Blocked)} <span class="audit-val-unit">/ ${fmtNum(s.s1Total)}</span></div>
        <div class="audit-tile-sub">${escapeHtml(s1Sub)}</div>
      </div>

      <div class="${errTileCls}" title="监控 Stage 2 / Stage 3 的 HTTP 429 限流报错（429 会触发 Stage 3 升级风暴）">
        <div class="tile-head">
          <span class="swatch swatch-3"></span>
          <span class="tile-lbl">429 限流 / 异常</span>
          <span class="tile-pct">${has429 ? '告警' : '正常'}</span>
        </div>
        <div class="tile-val${has429 ? ' quota-val-danger' : ''}">${s.total429Count || 0} <span class="audit-val-unit">次 429</span></div>
        <div class="audit-tile-sub">${escapeHtml(errSub)}</div>
      </div>
    </div>
    ${reasonsHtml}
    ${dailyHtml}
    ${recentHtml}
  `;
  return !syncError;
}

async function refreshAuditStats({ force = false } = {}) {
  const reqKey = auditRange;
  if (!force && auditInFlightPromise && auditInFlightKey === reqKey) {
    return auditInFlightPromise;
  }
  const seq = ++auditReqSeq;
  auditAbortCtrl?.abort();
  auditAbortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  auditInFlightKey = reqKey;
  const task = (async () => {
    try {
      const res = await callApi(`/api/audit-stats?range=${encodeURIComponent(reqKey)}`, {
        method: 'GET',
        signal: auditAbortCtrl?.signal,
      });
      if (seq !== auditReqSeq) return true;
      return renderAuditStats(res, { force });
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== auditReqSeq) return true;
      lastAuditRenderSig = '';
      if ($('audit-status-pill')) {
        $('audit-status-pill').textContent = '加载失败';
        $('audit-status-pill').className = 'tag-badge badge-danger';
      }
      const body = $('audit-monitor-body');
      if (body) body.innerHTML = `<div class="empty-box">审计监控加载异常: ${escapeHtml(err.message)}</div>`;
      return false;
    } finally {
      if (seq === auditReqSeq) {
        auditInFlightKey = '';
        auditInFlightPromise = null;
      }
    }
  })();
  auditInFlightPromise = task;
  return task;
}

async function triggerAuditSyncNow() {
  const btn = $('btn-audit-sync');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '同步中...';
  }
  try {
    const res = await callApi('/api/audit-stats/sync', {
      method: 'POST',
      body: { range: auditRange, rescan: false },
    });
    const ok = renderAuditStats(res, { force: true });
    if (!ok || res.syncError) {
      toast(`审计同步异常: ${res.syncError || res.error || '未知错误'}`, true);
    } else if (!res.logStatus?.exists) {
      toast('未检测到 language_server.log', true);
    } else {
      toast(
        res.syncedInserted > 0
          ? `已新增持久化 ${res.syncedInserted} 条审计记录`
          : '审计日志已是最新状态',
      );
    }
  } catch (err) {
    toast(`审计日志同步失败: ${err.message}`, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '立即同步';
    }
  }
}

// ---------------------------------------------------------------------------
// Render Tab 3: 全局统计
// ---------------------------------------------------------------------------

function renderGlobalChart(res) {
  const days = chartRangeDays === 30 ? res.recentDays30 || res.recentDays || [] : res.recentDays || [];
  const chart = $('chart-bars');
  const hoverPill = $('chart-hover-pill');
  if (!chart) return;
  chart.innerHTML = '';

  if (days.length > 0) {
    const maxCount = Math.max(...days.map((d) => d.count), 1);
    const sum = days.reduce((a, b) => a + b.count, 0);
    const defaultSummary = `${days.length}日 ${fmtNum(sum)} 次`;
    if (hoverPill) hoverPill.textContent = defaultSummary;

    for (const item of days) {
      const heightPct = Math.max(5, Math.round((item.count / maxCount) * 100));
      const isPeak = item.count === maxCount && maxCount > 0;
      const col = document.createElement('div');
      col.className = 'chart-bar-col';
      col.setAttribute('tabindex', '0');
      col.setAttribute('aria-label', `${item.date}: ${item.count} 次请求${isPeak ? ' (峰值)' : ''}`);
      col.title = `${item.date}: ${item.count} 次请求${isPeak ? ' (峰值)' : ''}`;
      col.innerHTML = `<div class="chart-bar-fill ${isPeak ? 'peak' : ''}" style="height: ${heightPct}%;"></div>`;
      const showDay = () => {
        col.classList.add('is-active');
        if (hoverPill) hoverPill.textContent = `${item.date.slice(5)} · ${item.count} 次`;
      };
      const resetDay = () => {
        col.classList.remove('is-active');
        if (hoverPill) hoverPill.textContent = defaultSummary;
      };
      col.addEventListener('mouseenter', showDay);
      col.addEventListener('mouseleave', resetDay);
      col.addEventListener('focus', showDay);
      col.addEventListener('blur', resetDay);
      chart.appendChild(col);
    }

    if ($('chart-date-start')) $('chart-date-start').textContent = days[0].date.slice(5);
    if ($('chart-date-mid')) $('chart-date-mid').textContent = days[Math.floor(days.length / 2)].date.slice(5);
    if ($('chart-date-end')) $('chart-date-end').textContent = days[days.length - 1].date.slice(5);
  } else {
    chart.innerHTML = '<div class="empty-box" style="width:100%">暂无趋势数据</div>';
  }
}

function renderGlobalStats(res, { force = false } = {}) {
  setBanner('global-error-banner', 'global-error-text', '');
  clearTabError('global');
  cachedGlobalStats = res;

  const renderSig = JSON.stringify([res, chartRangeDays]);
  if (!force && renderSig === lastGlobalRenderSig) {
    return;
  }
  lastGlobalRenderSig = renderSig;
  const totals = res.totals || {};

  $('global-requests').textContent = fmtNum(totals.requests);
  $('global-convs').textContent = fmtNum(totals.conversations);
  $('global-steps').textContent = fmtNum(totals.steps);
  $('global-tools').textContent = fmtNum(totals.tool_calls);
  if ($('global-thinking')) $('global-thinking').textContent = fmtNum(totals.thinking_steps || 0);
  if ($('global-think-pct')) $('global-think-pct').textContent = `${totals.thinkingSharePct ?? 0}%`;
  if ($('global-turns')) $('global-turns').textContent = fmtNum(totals.user_turns || 0);

  if ($('global-active-days')) {
    $('global-active-days').innerHTML = `活跃: <strong>${totals.active_days ?? '--'} 天</strong>`;
  }
  if ($('global-avg-day')) {
    $('global-avg-day').innerHTML = `日均: <strong>${fmtNum(totals.avgReqsPerActiveDay || 0)}</strong>`;
  }
  if ($('global-db-size')) {
    $('global-db-size').innerHTML = `库体积: <strong>${fmtBytes(totals.db_bytes)}</strong>`;
  }
  if (res.generatedAt) {
    $('global-date-pill').textContent = res.generatedAt.slice(0, 10);
    $('global-date-pill').title = `快照生成时间: ${res.generatedAt}`;
  }

  renderGlobalChart(res);

  // 累计模型分布
  const models = res.requestsByModel || {};
  const mEntries = Object.entries(models).sort((a, b) => b[1] - a[1]);
  const totalReqs = mEntries.reduce((acc, [, v]) => acc + v, 0) || 1;
  renderInlineBarList($('global-models-list'), mEntries, {
    emptyText: '暂无模型分布数据',
    buildRow: ([mName, count]) => {
      const share = ((count / totalReqs) * 100).toFixed(1);
      return {
        fillPct: Number(share),
        leftHtml: `<span class="inline-bar-name" title="${escapeHtml(mName)}">${escapeHtml(mName)}</span>`,
        rightHtml: `
          <span class="inline-bar-pct">${share}%</span>
          <span class="inline-bar-val">${fmtNum(count)}</span>
        `,
      };
    },
  });

  // 高频工具 Top 10
  const topTools = res.topTools || [];
  const maxTool = topTools.length ? Math.max(...topTools.map((t) => Number(t.count ?? t[1] ?? 0)), 1) : 1;
  renderInlineBarList($('global-tools-list'), topTools, {
    emptyText: '暂无工具统计',
    buildRow: (item) => {
      const tName = item.name || item[0] || '(未命名工具)';
      const tCount = Number(item.count ?? item[1] ?? 0);
      return {
        fillPct: (tCount / maxTool) * 100,
        leftHtml: `<span class="inline-bar-name mono" title="${escapeHtml(tName)}">${escapeHtml(tName)}</span>`,
        rightHtml: `<span class="inline-bar-val">${fmtNum(tCount)}</span>`,
      };
    },
  });

  // 近期会话排行 Top 10（可点击跳转）
  const topConvs = res.topConversations || [];
  const maxConvReqs = topConvs.length ? Math.max(...topConvs.map((c) => c.requests), 1) : 1;
  renderInlineBarList($('global-convs-list'), topConvs, {
    emptyText: '暂无历史会话记录',
    buildRow: (c) => {
      const dateStr = c.endedAt ? c.endedAt.slice(5, 10) : '';
      const meta = [dateStr, c.topModel ? c.topModel.replace(/^Gemini\s+/i, 'G') : null, fmtDuration(c.durationSec)]
        .filter(Boolean)
        .join(' · ');
      return {
        className: 'conv-link-row',
        fillPct: (c.requests / maxConvReqs) * 100,
        title: `${c.title}\n请求 ${c.requests} 次 | 步骤 ${c.steps} | 工具 ${c.toolCalls} | 点击查看详情`,
        leftHtml: `<span class="inline-bar-name">${escapeHtml(c.title)}</span>`,
        rightHtml: `
          <span class="sub-meta-tag">${escapeHtml(meta)}</span>
          <span class="inline-bar-val">${c.requests}次</span>
        `,
        onClick: () => {
          switchToConversation(c.id, 'all', c.title);
          toast(`已切换至会话 ${c.id.slice(0, 8)}`);
        },
      };
    },
  });
}

function renderGlobalErrorState(errMsg, { forceToast = false } = {}) {
  setBanner('global-error-banner', 'global-error-text', errMsg);
  reportTabError('global', errMsg, { forceToast });
  if (!cachedGlobalStats) {
    ['global-requests', 'global-convs', 'global-steps', 'global-tools', 'global-thinking', 'global-turns'].forEach((id) => {
      if ($(id)) $(id).textContent = '--';
    });
    if ($('global-think-pct')) $('global-think-pct').textContent = '--';
    if ($('chart-bars')) $('chart-bars').innerHTML = '<div class="empty-box" style="width:100%">暂无历史趋势数据，可点击「全量扫描」生成</div>';
    if ($('global-models-list')) $('global-models-list').innerHTML = `<div class="empty-box">${escapeHtml(errMsg)}</div>`;
    if ($('global-tools-list')) $('global-tools-list').innerHTML = `<div class="empty-box">${escapeHtml(errMsg)}</div>`;
    if ($('global-convs-list')) $('global-convs-list').innerHTML = `<div class="empty-box">${escapeHtml(errMsg)}</div>`;
  }
}

async function refreshGlobal({ force = false } = {}) {
  if (!force && globalInFlight) return globalInFlight;
  const seq = ++globalReqSeq;
  const task = (async () => {
    try {
      const res = await callApi('/api/global-stats', { method: 'GET' });
      if (seq !== globalReqSeq) return true;
      if (!res.success) {
        renderGlobalErrorState(res.error || '未获取到全局历史统计', { forceToast: force });
        return false;
      }
      renderGlobalStats(res, { force });
      return true;
    } catch (err) {
      if (seq !== globalReqSeq) return true;
      renderGlobalErrorState(`全局统计加载异常: ${err.message}`, { forceToast: force });
      return false;
    } finally {
      if (seq === globalReqSeq) globalInFlight = null;
    }
  })();
  globalInFlight = task;
  return task;
}

async function triggerGlobalScan() {
  const btn = $('btn-scan-global');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '扫描中...';
  }
  try {
    const res = await callApi('/api/global-stats/refresh', { method: 'POST' });
    if (!res.success) {
      renderGlobalErrorState(`全量扫描失败: ${res.error}`, { forceToast: true });
      return;
    }
    renderGlobalStats(res, { force: true });
    toast(`扫描完成：共 ${fmtNum(res.totals?.conversations)} 个会话`);
  } catch (err) {
    renderGlobalErrorState(`全量扫描异常: ${err.message}`, { forceToast: true });
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '全量扫描';
    }
  }
}

// ---------------------------------------------------------------------------
// 状态与定时轮询
// ---------------------------------------------------------------------------

async function checkStatus() {
  const badge = $('conn-badge');
  const text = $('conn-text');
  try {
    const res = await callApi('/api/status', { method: 'GET' });
    if (res.latestConversationId) {
      fallbackConvId = res.latestConversationId;
    }
    if (res.languageServer && res.languageServer.connected) {
      lastServerStatus = { checked: true, connected: true, error: '' };
      badge.className = 'tier-pill';
      if (text) text.textContent = '在线';
      badge.title = `Language Server 已连接 (端口 ${res.languageServer.port || '?'})`;
      return true;
    } else {
      const msg =
        res.languageServer?.error || '未检测到本地 Antigravity Language Server，请确认客户端正在运行';
      lastServerStatus = { checked: true, connected: false, error: msg };
      badge.className = 'tier-pill offline';
      if (text) text.textContent = '未连接';
      badge.title = msg;
      return false;
    }
  } catch (err) {
    const msg = `无法连接监控 Sidecar: ${err.message}`;
    lastServerStatus = { checked: true, connected: false, error: msg };
    badge.className = 'tier-pill offline';
    if (text) text.textContent = '离线';
    badge.title = msg;
    return false;
  }
}

async function refreshActiveTab({ force = false } = {}) {
  if (currentTab === 'tab-conv') {
    const [convOk] = await Promise.all([refreshConversation({ force }), refreshConversationList()]);
    return convOk;
  }
  if (currentTab === 'tab-quota') {
    const [quotaOk, auditOk] = await Promise.all([refreshQuota({ force }), refreshAuditStats({ force })]);
    return Boolean(quotaOk && auditOk);
  }
  if (currentTab === 'tab-global') {
    return refreshGlobal({ force });
  }
  return true;
}

async function refreshAll(showSpin = false, { force = false } = {}) {
  if (isRefreshing && !force) return true;
  isRefreshing = true;
  const icon = $('icon-refresh');
  if (showSpin && icon) icon.classList.add('spinning');

  let allOk = true;
  try {
    if (currentTab === 'tab-conv' && !getActiveConvId()) {
      const statusOk = await checkStatus();
      const tabOk = await refreshActiveTab({ force });
      if (!statusOk || !tabOk) allOk = false;
    } else {
      const [statusOk, tabOk] = await Promise.all([checkStatus(), refreshActiveTab({ force })]);
      if (!statusOk || !tabOk) allOk = false;
    }
  } finally {
    isRefreshing = false;
    if (showSpin && icon) {
      setTimeout(() => icon.classList.remove('spinning'), 400);
    }
  }
  return allOk;
}

function clearAutoRefreshTimer() {
  if (autoRefreshTimer) {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = null;
  }
}

function setupAutoRefresh() {
  clearAutoRefreshTimer();
  if (!autoRefreshEnabled || document.hidden) return;
  autoRefreshTimer = setTimeout(async () => {
    autoRefreshTimer = null;
    if (!autoRefreshEnabled || document.hidden) return;
    await refreshAll(false);
    setupAutoRefresh();
  }, 5000);
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

function init() {
  initCollapsibleCards();
  syncConvSwitcherVisibility();

  const tabButtons = Array.from(document.querySelectorAll('.nav-tab'));
  tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      activateTab(btn.getAttribute('data-tab'));
    });
    btn.addEventListener('keydown', (e) => {
      let nextIdx = null;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabButtons.length - 1;
      if (nextIdx != null) {
        e.preventDefault();
        const nextBtn = tabButtons[nextIdx];
        activateTab(nextBtn.getAttribute('data-tab'), { focusTab: true });
      }
    });
  });

  $('btn-fold-toggle')?.addEventListener('click', toggleCurrentTabSecondaryCards);

  if (window.__agy2Theme && typeof window.__agy2Theme.onChange === 'function') {
    window.__agy2Theme.onChange(() => {
      if (lastQuotaData) {
        lastQuotaRenderSig = '';
        applyQuotaPayload(lastQuotaData, { force: true });
      }
    });
  }

  $('btn-refresh')?.addEventListener('click', async () => {
    const ok = await refreshAll(true, { force: true });
    if (ok) {
      toast('数据已刷新');
    } else {
      toast('部分数据刷新失败，请查看状态提示', true);
    }
  });

  const autoBtn = $('btn-auto-refresh');
  if (autoBtn) {
    autoBtn.addEventListener('click', () => {
      autoRefreshEnabled = !autoRefreshEnabled;
      autoBtn.classList.toggle('active', autoRefreshEnabled);
      autoBtn.setAttribute('aria-pressed', autoRefreshEnabled ? 'true' : 'false');
      setupAutoRefresh();
      toast(autoRefreshEnabled ? '已开启自动刷新' : '已关闭自动刷新');
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearAutoRefreshTimer();
    } else if (autoRefreshEnabled) {
      refreshAll(false).finally(() => setupAutoRefresh());
    }
  });

  const convSelect = $('conv-select');
  if (convSelect) {
    convSelect.addEventListener('change', (e) => {
      selectedConvId = e.target.value || '';
      if (!selectedConvId) {
        customSelectedConvMeta = null;
      } else {
        const matched = cachedConversations.find((c) => c.id === selectedConvId);
        if (matched) customSelectedConvMeta = { id: matched.id, title: matched.title };
      }
      selectedAgentScope = 'all';
      showAllSubagents = false;
      lastConvRenderSig = '';
      refreshConversation({ force: true });
    });
    convSelect.addEventListener('blur', () => {
      refreshConversationList();
    });
  }

  $('btn-retry-conv')?.addEventListener('click', () => {
    if (!getActiveConvId() || !lastServerStatus.connected) {
      refreshAll(true, { force: true });
    } else {
      refreshConversation({ force: true });
    }
  });
  $('btn-retry-quota')?.addEventListener('click', () => refreshQuota({ force: true }));
  $('btn-retry-global')?.addEventListener('click', () => refreshGlobal({ force: true }));

  $('btn-goto-parent')?.addEventListener('click', () => {
    if (lastParentConvId) {
      switchToConversation(lastParentConvId);
    }
  });

  $('btn-scope-all')?.addEventListener('click', () => {
    selectedAgentScope = 'all';
    refreshConversation({ force: true });
  });

  $('btn-scope-main')?.addEventListener('click', () => {
    selectedAgentScope = 'main';
    refreshConversation({ force: true });
  });

  $('btn-scope-sub')?.addEventListener('click', () => {
    selectedAgentScope = 'all';
    refreshConversation({ force: true });
  });

  $('btn-toggle-agents')?.addEventListener('click', () => {
    showAllSubagents = !showAllSubagents;
    if (lastAgentsData) renderSubagentBreakdown(lastAgentsData);
  });

  $('conv-id-pill')?.addEventListener('click', async () => {
    const activeId = getActiveConvId();
    if (!activeId) {
      toast('当前没有可复制的会话 ID', true);
      return;
    }
    const ok = await copyTextToClipboard(activeId);
    if (ok) {
      toast(`已复制会话 ID: ${activeId.slice(0, 8)}`);
    } else {
      toast('复制失败，请手动选择或检查剪贴板权限', true);
    }
  });

  const scanBtn = $('btn-scan-global');
  if (scanBtn) {
    scanBtn.addEventListener('click', triggerGlobalScan);
  }

  const rangeBtn = $('btn-chart-range');
  if (rangeBtn) {
    rangeBtn.addEventListener('click', () => {
      chartRangeDays = chartRangeDays === 14 ? 30 : 14;
      rangeBtn.textContent = `${chartRangeDays}日`;
      rangeBtn.classList.toggle('active', chartRangeDays === 30);
      rangeBtn.setAttribute('aria-pressed', chartRangeDays === 30 ? 'true' : 'false');
      if (cachedGlobalStats) renderGlobalChart(cachedGlobalStats);
    });
  }

  const quotaRangeBtn = $('btn-quota-range');
  if (quotaRangeBtn) {
    quotaRangeBtn.addEventListener('click', () => {
      quotaPlotRange = quotaPlotRange === 'cycle' ? '2d' : 'cycle';
      if (lastQuotaData) {
        lastQuotaRenderSig = '';
        renderQuotaEstimate(lastQuotaData);
      }
    });
  }

  const quotaModeBtn = $('btn-quota-mode');
  if (quotaModeBtn) {
    quotaModeBtn.addEventListener('click', () => {
      quotaShowLeft = !quotaShowLeft;
      if (lastQuotaData) {
        lastQuotaRenderSig = '';
        renderQuotaEstimate(lastQuotaData);
      }
    });
  }

  const quotaSampleBtn = $('btn-quota-sample');
  if (quotaSampleBtn) {
    quotaSampleBtn.addEventListener('click', triggerQuotaSampleNow);
  }

  const auditRangeBtn = $('btn-audit-range');
  if (auditRangeBtn) {
    auditRangeBtn.addEventListener('click', () => {
      const idx = AUDIT_RANGE_ORDER.indexOf(auditRange);
      auditRange = AUDIT_RANGE_ORDER[(idx + 1) % AUDIT_RANGE_ORDER.length];
      refreshAuditStats({ force: true });
    });
  }

  const auditSyncBtn = $('btn-audit-sync');
  if (auditSyncBtn) {
    auditSyncBtn.addEventListener('click', triggerAuditSyncNow);
  }

  refreshAll(false).finally(() => setupAutoRefresh());
  refreshQuota({ silentToast: true });
  refreshAuditStats();
}

init();
