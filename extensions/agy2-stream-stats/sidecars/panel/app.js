// Frontend controller for Antigravity Stream Stats (Enhanced Analytics Edition)

const sidecar = window.sidecar;
const $ = (id) => document.getElementById(id);

let currentTab = 'tab-conv';
let autoRefreshEnabled = true;
let autoRefreshTimer = null;
let lastKnownConvId = null;
let fallbackConvId = null;
let selectedConvId = ''; // '' = 自动跟随当前/最新会话
let selectedAgentScope = 'all'; // 'all' | 'main' | <subagentId>
let showAllSubagents = false;
let lastRenderedConvId = '';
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

// ---------------------------------------------------------------------------
// Helpers & API Caller
// ---------------------------------------------------------------------------

async function callApi(path, { method = 'GET', body } = {}) {
  const fetcher = sidecar?.fetch ? sidecar.fetch.bind(sidecar) : window.fetch.bind(window);
  const options = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) {
    options.body = JSON.stringify(body);
  }
  const res = await fetcher(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `${res.status} ${res.statusText}`);
  }
  return data;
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

function makeRingSvg(pct) {
  const safePct = Math.min(100, Math.max(0, Number(pct) || 0));
  const r = 13;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - safePct / 100);
  const color =
    safePct < 10 ? 'var(--status-err)' : safePct < 25 ? 'var(--status-warn)' : 'var(--status-ok)';
  return `
    <div class="relative rounded-full flex items-center justify-center" style="width:100%;height:100%">
      <svg aria-hidden="true" viewBox="0 0 32 32" shape-rendering="geometricPrecision" style="width:100%;height:100%;transform:rotate(-90deg);display:block">
        <circle cx="16" cy="16" r="${r}" fill="transparent" stroke="currentColor" stroke-opacity="0.28" class="text-muted-foreground" stroke-width="3"/>
        <circle cx="16" cy="16" r="${r}" fill="transparent" stroke="${color}" stroke-width="3.8"
          stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"
          stroke-linecap="butt" style="transition:stroke-dashoffset .3s ease"/>
      </svg>
      <span class="ring-center-label">${safePct}%</span>
    </div>
  `;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
    if (cfg.onClick) row.addEventListener('click', cfg.onClick);
    container.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// 会话下拉切换器
// ---------------------------------------------------------------------------

async function refreshConversationList() {
  const select = $('conv-select');
  if (!select) return;
  try {
    const res = await callApi('/api/conversations', { method: 'GET' });
    if (!res.success || !Array.isArray(res.conversations)) return;
    cachedConversations = res.conversations;

    const currentAutoId = sidecar?.conversationId || fallbackConvId || '';
    const prevValue = selectedConvId;

    select.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    const autoShort = currentAutoId ? currentAutoId.slice(0, 8) : '未关联';
    autoOpt.textContent = `自动跟随 (${autoShort})`;
    select.appendChild(autoOpt);

    for (const c of cachedConversations) {
      const opt = document.createElement('option');
      opt.value = c.id;
      const title = c.title.length > 20 ? c.title.slice(0, 20) + '…' : c.title;
      const subTag = c.subagentCount > 0 ? ` · ${c.subagentCount}子` : '';
      opt.textContent = `${title} (${c.stepCount}步${subTag})`;
      opt.title = `${c.title} [${c.id}]`;
      select.appendChild(opt);
    }

    select.value = prevValue;
    if (select.value !== prevValue) {
      selectedConvId = '';
      select.value = '';
    }
  } catch {}
}

function switchToConversation(convId, agentScope = 'all') {
  selectedConvId = convId || '';
  selectedAgentScope = agentScope || 'all';
  showAllSubagents = false;
  const select = $('conv-select');
  if (select) {
    if (selectedConvId && !Array.from(select.options).some((o) => o.value === selectedConvId)) {
      const opt = document.createElement('option');
      opt.value = selectedConvId;
      opt.textContent = `会话 ${selectedConvId.slice(0, 8)}`;
      select.appendChild(opt);
    }
    select.value = selectedConvId;
  }

  document.querySelectorAll('.nav-tab').forEach((b) => {
    b.classList.remove('active');
    b.removeAttribute('data-pressed');
    b.setAttribute('aria-selected', 'false');
  });
  document.querySelectorAll('.view-panel').forEach((p) => {
    p.classList.remove('active');
    p.hidden = true;
  });
  const convTabBtn = document.querySelector('.nav-tab[data-tab="tab-conv"]');
  const convPane = $('tab-conv');
  if (convTabBtn) {
    convTabBtn.classList.add('active');
    convTabBtn.setAttribute('data-pressed', '');
    convTabBtn.setAttribute('aria-selected', 'true');
  }
  if (convPane) {
    convPane.hidden = false;
    convPane.classList.add('active');
  }
  currentTab = 'tab-conv';
  refreshConversation();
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
      }
      if (btnMain) {
        btnMain.classList.toggle('active', activeScope === 'main');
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
  const splitBox = $('tok-agent-split');
  if (splitBox) {
    if (hasSub && res.scope === 'all') {
      const mTok = Number(res.mainSummary?.tokens?.total) || 0;
      const sTok = Number(res.subagentSummary?.tokens?.total) || 0;
      const allTok = mTok + sTok || 1;
      const mPct = ((mTok / allTok) * 100).toFixed(1);
      const sPct = ((sTok / allTok) * 100).toFixed(1);
      splitBox.hidden = false;
      $('tok-agent-main-lbl').textContent = `主代理 ${fmtNum(mTok)} (${mPct}%)`;
      $('tok-agent-sub-lbl').textContent = `子代理 (${res.subagentSummary?.count || 0}个) ${fmtNum(sTok)} (${sPct}%)`;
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
      const tip = `${a.role || a.name} [${a.id.slice(0, 8)}]\n模型: ${a.model} | ${a.callsCount}次调用 | ${a.stepsCount}步\n输入 ${fmtNum(aIn)} · 缓存 ${fmtNum(aCa)} · 回复 ${fmtNum(aRe)} · 思考 ${fmtNum(aTh)}\n约 ${fmtUsd(a.costUsd)} · 点击切换查看此代理明细`;

      return `
        <div class="agent-row${isSelected ? ' active' : ''}" data-agent-scope="${escapeHtml(targetScope)}" title="${escapeHtml(tip)}">
          <div class="agent-row-top">
            <span class="agent-row-left">
              ${liveDot}
              <span class="agent-name">${escapeHtml(a.name)}</span>
              <span class="agent-kind-pill ${kindCls}">${escapeHtml(kindLabel)}</span>
            </span>
            <span class="tok-mb-right">
              <span class="sub-meta-tag">${a.callsCount}次 · ${share}%</span>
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
            <span>${escapeHtml(a.model)}</span>
            <span>入 ${fmtNum(aIn)} · 缓 ${fmtNum(aCa)} · 思 ${fmtNum(aTh)}${ctxStr ? ` · ${ctxStr}` : ''}</span>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.agent-row').forEach((row) => {
    row.addEventListener('click', () => {
      const target = row.getAttribute('data-agent-scope') || 'all';
      selectedAgentScope = selectedAgentScope === target ? 'all' : target;
      refreshConversation();
    });
  });
}

async function refreshConversation() {
  const activeId = getActiveConvId();

  if (!activeId) {
    $('ctx-summary').textContent = '等待进入对话';
    return;
  }

  if (lastRenderedConvId && lastRenderedConvId !== activeId) {
    selectedAgentScope = 'all';
    showAllSubagents = false;
  }
  lastRenderedConvId = activeId;

  if (!selectedConvId) lastKnownConvId = activeId;
  if ($('conv-id-pill')) {
    $('conv-id-pill').title = `复制会话 ID: ${activeId}`;
  }

  try {
    const res = await callApi('/api/conversation', {
      method: 'POST',
      body: { conversationId: activeId, scope: selectedAgentScope },
    });

    if (!res.success) {
      $('ctx-summary').textContent = `获取失败: ${res.error}`;
      return;
    }
    if (res.scope) selectedAgentScope = res.scope;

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
    $('ctx-peak').textContent = fmtNum(peakTok);
    $('ctx-summary').textContent = pct >= 85 ? '接近容量上限' : pct >= 60 ? '中等水位' : '水位正常';

    const fillEl = $('ctx-progress-fill');
    fillEl.style.width = `${pct}%`;
    fillEl.classList.toggle('warn', pct >= 65 && pct < 85);
    fillEl.classList.toggle('danger', pct >= 85);

    const pinEl = $('ctx-peak-pin');
    if (pinEl) pinEl.style.left = `${peakPct}%`;

    renderContextBreakdown(res.contextBreakdown);

    // 2. Token 消耗构成（互斥四段之和 = 100%）
    const tok = res.tokens || {};
    const tIn = Number(tok.input) || 0;
    const tCache = Number(tok.cache) || 0;
    const tThink = Number(tok.thinking) || 0;
    const tResp = tok.responseOutput != null ? Number(tok.responseOutput) || 0 : Math.max(0, (Number(tok.output) || 0) - tThink);
    const sumTok = tIn + tCache + tResp + tThink || 1;
    const callsCount = Number(res.callsCount) || 0;

    if ($('ctx-avg-call')) {
      $('ctx-avg-call').textContent = callsCount > 0 ? `${fmtNum(Math.round((tok.total || 0) / callsCount))} / 次` : '--';
    }

    const promptTotal = tIn + tCache;
    const cacheHitNum = promptTotal > 0 ? (tCache / promptTotal) * 100 : 0;
    $('tok-cache-rate-pill').textContent = `${cacheHitNum.toFixed(1)}%`;
    if ($('cache-hit-bar')) $('cache-hit-bar').style.width = `${Math.min(100, cacheHitNum)}%`;
    $('tok-total-pill').textContent = `总计 ${fmtNum(tok.total)}`;

    const act = res.activity || {};
    if ($('tok-think-ratio')) {
      $('tok-think-ratio').textContent = `${act.thinkingRatio ?? 0}%`;
    }

    $('tok-input').textContent = fmtNum(tIn);
    $('tok-cache').textContent = fmtNum(tCache);
    $('tok-output').textContent = fmtNum(tResp);
    $('tok-thinking').textContent = fmtNum(tThink);

    const pIn = ((tIn / sumTok) * 100).toFixed(1);
    const pCache = ((tCache / sumTok) * 100).toFixed(1);
    const pResp = ((tResp / sumTok) * 100).toFixed(1);
    const pThink = ((tThink / sumTok) * 100).toFixed(1);

    $('tok-input-pct').textContent = `${pIn}%`;
    $('tok-cache-pct').textContent = `${pCache}%`;
    $('tok-output-pct').textContent = `${pResp}%`;
    $('tok-thinking-pct').textContent = `${pThink}%`;

    $('seg-input').style.width = `${pIn}%`;
    $('seg-cache').style.width = `${pCache}%`;
    $('seg-output').style.width = `${pResp}%`;
    $('seg-thinking').style.width = `${pThink}%`;

    // 2.5 分模型 Token 消耗构成明细（嵌入 Token 消耗构成卡片）
    const mbEl = $('tok-model-breakdown');
    const models = res.models || {};
    const details = res.modelDetails || {};
    const entries = Object.entries(models).sort((a, b) => b[1] - a[1]);
    const totalModelToks = entries.reduce((acc, [, v]) => acc + v, 0) || 1;
    if (mbEl) {
      if (entries.length === 0) {
        mbEl.hidden = true;
        mbEl.innerHTML = '';
      } else {
        mbEl.hidden = false;
        const totalCostUsd = entries.reduce((acc, [n]) => acc + (Number(details[n]?.costUsd) || 0), 0);
        mbEl.innerHTML = `
          <div class="tok-mb-head">
            <span>分模型消耗构成 (${entries.length} 个模型)</span>
            <span>标准 API 约 ${escapeHtml(fmtUsd(totalCostUsd))}</span>
          </div>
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
              const mSum = mIn + mCa + mRe + mTh || 1;
              const wIn = ((mIn / mSum) * 100).toFixed(1);
              const wCa = ((mCa / mSum) * 100).toFixed(1);
              const wRe = ((mRe / mSum) * 100).toFixed(1);
              const wTh = ((mTh / mSum) * 100).toFixed(1);
              const costTag = md.costUsd != null ? `<span class="tok-mb-cost">${escapeHtml(fmtUsd(md.costUsd))}</span>` : '';
              const tpsTag = md.tpsAvg != null ? ` · ${md.tpsAvg}/s` : '';
              return `
                <div class="tok-mb-item" title="${escapeHtml(mName)}: ${md.calls || 0}次 | 输入 ${fmtNum(mIn)} | 缓存 ${fmtNum(mCa)} | 回复 ${fmtNum(mRe)} | 思考 ${fmtNum(mTh)} | 约 ${fmtUsd(md.costUsd || 0)}">
                  <div class="tok-mb-row">
                    <span class="tok-mb-name">${escapeHtml(mName)}</span>
                    <span class="tok-mb-right">
                      <span class="sub-meta-tag">${md.calls || 0}次 · ${share}%</span>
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
                    <span>入 ${fmtNum(mIn)} · 缓 ${fmtNum(mCa)}</span>
                    <span>回 ${fmtNum(mRe)} · 思 ${fmtNum(mTh)}${escapeHtml(tpsTag)}</span>
                  </div>
                </div>
              `;
            })
            .join('')}
        `;
      }
    }

    // 3. 响应时延、TPS 与执行量
    const lat = res.latency || {};
    $('calls-count-pill').textContent = `${callsCount} 次调用`;
    $('stat-ttft-last').textContent = fmtMs(lat.lastMs);
    $('stat-ttft-p50').textContent = fmtMs(lat.p50Ms);
    $('stat-ttft-avg').textContent = fmtMs(lat.avgMs);
    $('stat-ttft-p90').textContent = fmtMs(lat.p90Ms);

    if ($('stat-tps-avg')) $('stat-tps-avg').textContent = lat.tpsAvg != null ? `${lat.tpsAvg}/s` : '--';
    if ($('stat-tps-peak')) $('stat-tps-peak').textContent = lat.tpsPeak != null ? `${lat.tpsPeak}/s` : '--';
    if ($('stat-total-lat')) $('stat-total-lat').textContent = fmtMs(lat.totalLatencyAvgMs);
    if ($('stat-retries')) $('stat-retries').textContent = String(act.retries ?? 0);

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
        const tpsTag = md?.tpsAvg != null ? ` · ${md.tpsAvg}/s` : '';
        const tip = md
          ? `${mName}: ${md.calls}次 | 输入 ${fmtNum(md.input)} | 缓存 ${fmtNum(md.cache)} | 输出 ${fmtNum(md.output)} | 约 ${fmtUsd(md.costUsd || 0)}${tpsTag}`
          : mName;
        return {
          fillPct: Number(share),
          title: tip,
          leftHtml: `<span class="inline-bar-name" title="${escapeHtml(mName)}">${escapeHtml(mName)}</span>`,
          rightHtml: `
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
        $('recent-calls-badge').textContent = `最新 ${recent.length} 笔`;
      }
      if (recent.length === 0) {
        recentEl.innerHTML = '<div class="empty-box">暂无请求记录</div>';
      } else {
        const totalCalls = callsCount || recent.length;
        recent.forEach((call, i) => {
          const callNum = Math.max(1, totalCalls - i);
          const callTotal = (call.input || 0) + (call.cache || 0) + (call.output || 0);
          const tr = document.createElement('div');
          tr.className = 'stream-tr stream-tr-5';
          const retryNote = call.retries > 0 ? ` | 重试 ${call.retries}` : '';
          const bufNote = call.tpsBuffered ? ' | 含服务端缓冲耗时(端到端有效TPS)' : '';
          const agentPrefix =
            res.hasSubagents && res.scope === 'all' && call.agentName ? `[${call.agentName}] ` : '';
          const agentBadge =
            res.hasSubagents && res.scope === 'all' && call.agentName
              ? `<span class="call-agent-tag">${escapeHtml(call.agentName)}</span>`
              : '';
          tr.title = `${agentPrefix}输入: ${fmtNum(call.input)} | 缓存: ${fmtNum(call.cache)} | 输出: ${fmtNum(call.output)} (思考 ${fmtNum(call.thinking)}) | 流耗时: ${fmtMs(call.streamMs)}${retryNote}${bufNote}`;
          const tpsText =
            call.tps != null ? `${call.tpsBuffered ? '~' : ''}${call.tps}/s` : '--';
          tr.innerHTML = `
            <span class="stream-col-idx">#${callNum}</span>
            <span class="stream-col-model">${agentBadge}${escapeHtml(call.model)}</span>
            <span class="stream-col-tok">${fmtNum(callTotal)}</span>
            <span class="stream-col-ttft">${fmtMs(call.ttftMs)}</span>
            <span class="stream-col-tps">${tpsText}</span>
          `;
          recentEl.appendChild(tr);
        });
      }
    }
  } catch (err) {
    $('ctx-summary').textContent = err.message;
  }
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
  const cPrimary = readVar('--primary-color', isLight ? '#2F75C3' : '#60a5fa');
  const cTone4 = readVar('--tone-4', isLight ? '#7c3aed' : '#a78bfa');
  const cOk = readVar('--status-ok', isLight ? '#58983f' : '#7aae66');
  return {
    '5h': (theme && theme.resolveColor?.(cTone4, cTone4)) || cTone4,
    weekly: (theme && theme.resolveColor?.(cPrimary, cPrimary)) || cPrimary,
    fallback: (theme && theme.resolveColor?.(cOk, cOk)) || cOk,
  };
}

function buildQuotaCurveSvg(windows, rangeMode, now) {
  const W = 400;
  const H = 76;
  const padT = 6;
  const padB = 6;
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

  const X = (t) => (((t - x0) / (x1 - x0)) * W).toFixed(1);
  const Y = (pct) => (padT + ((100 - Math.min(100, Math.max(0, pct))) / 100) * plotH).toFixed(1);

  const colorMap = getQuotaColorMap();
  const parts = [];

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
    if ((w.resetsAt - w.start) / (x1 - x0) < 0.08) continue;
    parts.push(
      `<line class="qc-even" x1="${X(Math.max(x0, w.start))}" y1="${Y(w.start >= x0 ? 100 : 100 - ((x0 - w.start) / (w.resetsAt - w.start)) * 100)}" x2="${X(Math.min(x1, w.resetsAt))}" y2="${Y(w.resetsAt <= x1 ? 0 : 100 - ((x1 - w.start) / (w.resetsAt - w.start)) * 100)}"/>`,
    );
  }

  // Solid data curves + latest dot + dotted ETA projection
  for (const w of windows) {
    const stroke = colorMap[w.window] || colorMap.fallback;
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
      parts.push(`<circle cx="${X(last.at)}" cy="${Y(last.left)}" r="2.6" fill="${stroke}"/>`);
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
  }

  return {
    svgHtml: `<svg class="qc-plot" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${parts.join('')}</svg>`,
    x0,
    x1,
  };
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

  if (rangeBtn) {
    rangeBtn.textContent = quotaPlotRange === '2d' ? '近2天' : '本周期';
    rangeBtn.classList.toggle('active', quotaPlotRange === '2d');
  }
  if (modeBtn) {
    modeBtn.textContent = quotaShowLeft ? '剩余' : '已用';
    modeBtn.classList.toggle('active', quotaShowLeft);
  }

  const qe = res?.quotaEstimate;
  if (metaEl) {
    const lastStr = qe?.lastSampledAt ? fmtMonthDayHm(qe.lastSampledAt) : '--';
    const nextStr = qe?.nextSampleAt ? fmtClockHm(qe.nextSampleAt) : '--';
    const sessStr = qe?.totalSessionsScanned ? `全量 ${qe.totalSessionsScanned} 会话 · ` : '';
    metaEl.textContent = `${sessStr}无优惠官方标准 API 单价 · 每 ${qe?.sampleIntervalMin || 15}m 采样 · 上次 ${lastStr} · 下次 ${nextStr}`;
  }

  if (!body) return;
  const groups = qe?.groups || [];
  if (!groups.length) {
    body.innerHTML = '<div class="empty-box">当前未获取到 5h / 1week API 配额窗口摘要</div>';
    return;
  }

  const now = Date.now();
  const colorMap = getQuotaColorMap();

  const groupsHtml = groups
    .map((g) => {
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
        ? `5h推算 ${fmtUsd(win5hEst.usedApiUsd)} · 本机 ${fmtUsd(totalCostUsd)} / ${totalCalls}次`
        : `5h已耗 ${fmtUsd(totalCostUsd)} / ${totalCalls}次`;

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

          const est = w.estimate || {};
          const cur = w.currentUsage || {};
          let srcText = '待积累';
          let srcCls = 'quota-src-badge';
          let srcTitle = '';
          if (est.source === '15m_intervals') {
            srcText = `15m采样×${est.intervalCount}`;
            srcCls = 'quota-src-badge precise';
            if (est.totalIntervalCount && est.totalIntervalCount > est.intervalCount) {
              srcTitle = `有效采样 ${est.intervalCount}/${est.totalIntervalCount} 段（已自动剔除他端消耗或延迟同步噪声区间）`;
            }
          } else if (est.source === 'window_trajectories') {
            srcText = '轨迹初估';
          }

          const totalUsdStr = est.totalApiUsd != null ? fmtUsd(est.totalApiUsd) : '等待消费Δ';
          const usedUsdStr = est.usedApiUsd != null ? fmtUsd(est.usedApiUsd) : '--';
          const remUsdStr = est.remainingApiUsd != null ? fmtUsd(est.remainingApiUsd) : '--';
          const curUsdStr = fmtUsd(cur.costUsd || 0);
          const gapUsd = est.externalOrUntrackedUsd != null ? est.externalOrUntrackedUsd : 0;
          const hasExternalGap = est.usedApiUsd != null && gapUsd >= 0.1 && gapUsd > (cur.costUsd || 0) * 0.2;
          const localLabel = hasExternalGap
            ? `本机 (${cur.sessionCount || 0}会话·${cur.calls || 0}次) · 他端/未计约 ${fmtUsd(gapUsd)}`
            : `本机轨迹 (${cur.sessionCount || 0}会话 · ${cur.calls || 0}次)`;

          const curTotalTok = Number(cur.total) || 0;
          const curNonCacheTok = Number(cur.nonCache) || 0;
          const curCacheTok = Math.max(0, curTotalTok - curNonCacheTok);
          const breakdownTitle = (cur.byModel || [])
            .map((m) => `${m.name}: ${fmtUsd(m.costUsd)} (${m.calls}次)`)
            .join(' | ');
          const costSplitTitle = `输入 ${fmtUsd(cur.inputUsd)} / 缓存 ${fmtUsd(cur.cacheUsd)} / 输出 ${fmtUsd(cur.outputUsd)}${breakdownTitle ? ' | ' + breakdownTitle : ''}`;

          return `
            <div class="quota-meter" title="${escapeHtml(costSplitTitle)}">
              <div class="quota-meter-head">
                <span class="quota-meter-lbl">${escapeHtml(w.shortLabel || w.label)}</span>
                <span class="quota-meter-pct">${modeLabel} ${displayPct}%</span>
              </div>
              <div class="quota-meter-bar">
                <div class="${barCls}" style="width:${Math.min(100, Math.max(0, displayPct))}%"></div>
              </div>
              <div class="quota-meter-sub">
                ${escapeHtml(fmtWindowResetText(w.resetsAt))} · ${paceHtml}
              </div>
              <div class="quota-cap-box">
                <div class="quota-cap-row">
                  <span class="quota-cap-k">测算${escapeHtml(w.shortLabel)}API总额 <span class="${srcCls}"${srcTitle ? ` title="${escapeHtml(srcTitle)}"` : ''}>${srcText}</span></span>
                  <span class="quota-cap-usd">${escapeHtml(totalUsdStr)}</span>
                </div>
                <div class="quota-cap-row">
                  <span class="quota-cap-k">推算已用 ${escapeHtml(usedUsdStr)} · 推算余量</span>
                  <span class="quota-cap-v">${escapeHtml(remUsdStr)}</span>
                </div>
                <div class="quota-cap-row">
                  <span class="quota-cap-k">${escapeHtml(localLabel)}</span>
                  <span class="quota-cap-v">${escapeHtml(curUsdStr)}</span>
                </div>
                <div class="quota-cap-row">
                  <span class="quota-cap-k">本机Token 非缓 ${fmtNum(curNonCacheTok)} · 缓读 ${fmtNum(curCacheTok)}</span>
                  <span class="quota-cap-v">总 ${fmtNum(curTotalTok)}</span>
                </div>
              </div>
            </div>
          `;
        })
        .join('');

      const latestCardsHtml = windows
        .map((w) => {
          const dotColor = colorMap[w.window] || colorMap.fallback;
          const ls = w.estimate?.latestSample;
          if (!ls) {
            return `
              <div class="quota-latest-card">
                <div class="quota-latest-card-head">
                  <span class="qc-leg-item"><span class="qc-leg-dot" style="background:${dotColor}"></span>${escapeHtml(w.shortLabel)}</span>
                  <span class="quota-latest-empty">暂无 Δ 采样</span>
                </div>
              </div>
            `;
          }
          const spanStr = `${fmtClockHm(ls.fromAt)}→${fmtClockHm(ls.toAt)}`;
          const dPctStr = ls.deltaUsedPct >= 1 ? ls.deltaUsedPct.toFixed(2) : ls.deltaUsedPct.toFixed(3);
          return `
            <div class="quota-latest-card" title="仅使用最近 1 段采样 (${spanStr}): 本机消耗 ${fmtUsd(ls.deltaCostUsd)} / 掉额度 ${ls.deltaUsedPct}%">
              <div class="quota-latest-card-head">
                <span class="qc-leg-item"><span class="qc-leg-dot" style="background:${dotColor}"></span>${escapeHtml(w.shortLabel)} <span class="quota-latest-time">${escapeHtml(spanStr)}</span></span>
                <span class="quota-latest-usd">${escapeHtml(fmtUsd(ls.totalApiUsd))}</span>
              </div>
              <div class="quota-latest-sub">
                <span>本段 -${dPctStr}% · 耗 ${escapeHtml(fmtUsd(ls.deltaCostUsd))} (${ls.deltaCalls}次)</span>
              </div>
              <div class="quota-latest-sub">
                <span>推算已用 ${escapeHtml(fmtUsd(ls.usedApiUsd))} · 余量 ${escapeHtml(fmtUsd(ls.remainingApiUsd))}</span>
              </div>
            </div>
          `;
        })
        .join('');

      const latestBoxHtml = windows.length
        ? `
          <div class="quota-latest-box">
            <div class="quota-latest-head">
              <span class="quota-latest-title">最新单次采样测算 (5h / 7天)</span>
              <span class="quota-src-badge">仅最近 1 段 Δ</span>
            </div>
            <div class="quota-latest-grid">${latestCardsHtml}</div>
          </div>
        `
        : '';

      const plot = buildQuotaCurveSvg(windows, quotaPlotRange, now);
      const etaBanner = getEtaBanner(windows, now);
      const legendHtml = windows
        .map((w) => {
          const dotColor = colorMap[w.window] || colorMap.fallback;
          const val = quotaShowLeft ? w.left : w.used;
          return `<span class="qc-leg-item"><span class="qc-leg-dot" style="background:${dotColor}"></span>${escapeHtml(w.shortLabel)} ${quotaShowLeft ? '余' : '用'} ${val}%</span>`;
        })
        .join('');

      return `
        <div class="quota-win-group">
          <div class="quota-win-group-head">
            <span class="quota-win-group-title"><span class="quota-win-dot"></span>${escapeHtml(g.displayName)}</span>
            <span class="tag-badge">${escapeHtml(groupBadgeText)}</span>
          </div>
          <div class="quota-win-grid">${metersHtml}</div>
          ${latestBoxHtml}
          <div class="quota-curve">
            <div class="quota-curve-head">
              <span class="quota-curve-title">剩余额度走势</span>
              <span class="quota-eta-msg ${etaBanner.tone}">${escapeHtml(etaBanner.text)}</span>
            </div>
            ${plot.svgHtml}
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
  const priceRefHtml = prices.length
    ? `
      <details class="quota-price-ref">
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
}

function applyQuotaPayload(res) {
  if (!res || !res.success) {
    toast(`获取配额失败: ${res?.error || '未知错误'}`, true);
    return;
  }
  lastQuotaData = res;

  $('account-tier-pill').textContent = res.userTierName || res.plan || 'Pro';
  $('plan-name-val').textContent = res.plan || 'Pro';
  $('plan-tier-val').textContent = res.teamsTier || 'TEAMS_TIER_PRO';
  $('plan-desc-val').textContent = res.planDesc || '商业层级为 Pro';

  $('tier-name-val').textContent = res.userTierName || 'Google AI Pro';
  $('tier-id-val').textContent = res.userTierId || 'g1-pro-tier';
  $('tier-desc-val').textContent = res.userTierDesc || 'Google One AI 高级订阅权益';

  const emailStr = res.email ? (res.name ? `${res.name} (${res.email})` : res.email) : '--';
  $('user-email-val').textContent = emailStr;
  if (res.maxChatInputTokens) {
    $('token-limit-val').textContent = `输入上限: ${(res.maxChatInputTokens / 1024).toFixed(0)}k`;
  }

  $('quota-plan-pill').textContent = res.plan || 'Pro';
  $('quota-ring-box').innerHTML = makeRingSvg(res.remainingFraction);

  $('quota-model-name').textContent = res.mostConstrainedModel || '全局模型配额';
  $('quota-sub').textContent = `当前剩余: ${res.remainingFraction}%`;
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
          <span class="inline-bar-val${valCls}">${pct}%</span>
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
          <span class="inline-bar-val${valCls}">${pct}%</span>
        `,
      };
    },
  });
}

async function refreshQuota() {
  try {
    const res = await callApi('/api/quota', { method: 'GET' });
    applyQuotaPayload(res);
  } catch (err) {
    toast(`配额加载异常: ${err.message}`, true);
  }
}

async function triggerQuotaSampleNow() {
  const btn = $('btn-quota-sample');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '采样中...';
  }
  try {
    const res = await callApi('/api/quota/sample', { method: 'POST', body: {} });
    applyQuotaPayload(res);
    toast('已完成一次配额与用量采样');
  } catch (err) {
    toast(`手动采样失败: ${err.message}`, true);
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

function renderAuditStats(res) {
  const body = $('audit-monitor-body');
  const metaEl = $('audit-monitor-meta');
  const rangeBtn = $('btn-audit-range');

  if (rangeBtn) {
    rangeBtn.textContent = AUDIT_RANGE_LABELS[auditRange] || auditRange;
    rangeBtn.classList.toggle('active', auditRange !== 'all');
  }

  if (!res || !res.success) {
    if (body) {
      body.innerHTML = `<div class="empty-box">读取审计统计失败: ${escapeHtml(res?.error || '未知错误')}</div>`;
    }
    return;
  }

  lastAuditData = res;
  const s = res.summary || {};
  const ls = res.logStatus || {};

  if (metaEl) {
    const pidPart = ls.lsPid ? `PID ${ls.lsPid}` : 'LS 日志';
    const verPart = ls.lsVersion ? ` v${ls.lsVersion}` : '';
    const sincePart = ls.persistedSince ? `始于 ${fmtAuditClock(ls.persistedSince)}` : '待积累';
    metaEl.textContent = `${pidPart}${verPart} · 已持久化 ${fmtNum(ls.totalStoredEvents || 0)} 条 (${sincePart}) · 每 ${ls.pollIntervalSec || 10}s 增量落库`;
    if (ls.path) metaEl.title = `日志源: ${ls.path}`;
  }

  if (!body) return;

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
    <div class="tile-grid-2">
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
}

async function refreshAuditStats() {
  try {
    const res = await callApi(`/api/audit-stats?range=${encodeURIComponent(auditRange)}`, { method: 'GET' });
    renderAuditStats(res);
  } catch (err) {
    const body = $('audit-monitor-body');
    if (body) body.innerHTML = `<div class="empty-box">审计监控加载异常: ${escapeHtml(err.message)}</div>`;
  }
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
    renderAuditStats(res);
    toast(
      res.syncedInserted > 0
        ? `已新增持久化 ${res.syncedInserted} 条审计记录`
        : '审计日志已是最新状态',
    );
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
      col.title = `${item.date}: ${item.count} 次请求`;
      col.innerHTML = `<div class="chart-bar-fill ${isPeak ? 'peak' : ''}" style="height: ${heightPct}%;"></div>`;
      col.addEventListener('mouseenter', () => {
        if (hoverPill) hoverPill.textContent = `${item.date.slice(5)} · ${item.count} 次`;
      });
      col.addEventListener('mouseleave', () => {
        if (hoverPill) hoverPill.textContent = defaultSummary;
      });
      chart.appendChild(col);
    }

    if ($('chart-date-start')) $('chart-date-start').textContent = days[0].date.slice(5);
    if ($('chart-date-mid')) $('chart-date-mid').textContent = days[Math.floor(days.length / 2)].date.slice(5);
    if ($('chart-date-end')) $('chart-date-end').textContent = days[days.length - 1].date.slice(5);
  } else {
    chart.innerHTML = '<div class="empty-box" style="width:100%">暂无趋势数据</div>';
  }
}

function renderGlobalStats(res) {
  cachedGlobalStats = res;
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
      const tName = item.name || item[0] || 'unknown';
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
          switchToConversation(c.id);
          toast(`已切换至会话 ${c.id.slice(0, 8)}`);
        },
      };
    },
  });
}

async function refreshGlobal() {
  try {
    const res = await callApi('/api/global-stats', { method: 'GET' });
    if (!res.success) {
      $('global-requests').textContent = '--';
      if (res.error) toast(res.error, true);
      return;
    }
    renderGlobalStats(res);
  } catch (err) {
    toast(`全局统计加载异常: ${err.message}`, true);
  }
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
      toast(`全量扫描失败: ${res.error}`, true);
      return;
    }
    renderGlobalStats(res);
    toast(`扫描完成：共 ${fmtNum(res.totals?.conversations)} 个会话`);
  } catch (err) {
    toast(`全量扫描异常: ${err.message}`, true);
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
      badge.className = 'tier-pill';
      if (text) text.textContent = '在线';
      badge.title = `Language Server 已连接 (端口 ${res.languageServer.port})`;
    } else {
      badge.className = 'tier-pill offline';
      if (text) text.textContent = '未连接';
    }
  } catch {
    badge.className = 'tier-pill offline';
    if (text) text.textContent = '离线';
  }
}

async function refreshAll(showSpin = false) {
  const icon = $('icon-refresh');
  if (showSpin && icon) icon.classList.add('spinning');

  try {
    await checkStatus();
    if (currentTab === 'tab-conv') {
      await Promise.all([refreshConversation(), refreshConversationList()]);
    } else if (currentTab === 'tab-quota') {
      await Promise.all([refreshQuota(), refreshAuditStats()]);
    } else if (currentTab === 'tab-global') {
      await refreshGlobal();
    }
  } finally {
    if (showSpin && icon) {
      setTimeout(() => icon.classList.remove('spinning'), 400);
    }
  }
}

function setupAutoRefresh() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  if (autoRefreshEnabled) {
    autoRefreshTimer = setInterval(() => {
      refreshAll(false);
    }, 5000);
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

function init() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-tab').forEach((b) => {
        b.classList.remove('active');
        b.removeAttribute('data-pressed');
        b.setAttribute('aria-selected', 'false');
      });
      document.querySelectorAll('.view-panel').forEach((p) => {
        p.classList.remove('active');
        p.hidden = true;
      });

      btn.classList.add('active');
      btn.setAttribute('data-pressed', '');
      btn.setAttribute('aria-selected', 'true');
      const targetId = btn.getAttribute('data-tab');
      currentTab = targetId;
      const pane = $(targetId);
      pane.hidden = false;
      pane.classList.add('active');

      refreshAll(false);
    });
  });

  if (window.__agy2Theme && typeof window.__agy2Theme.onChange === 'function') {
    window.__agy2Theme.onChange(() => {
      if (lastQuotaData) applyQuotaPayload(lastQuotaData);
    });
  }

  $('btn-refresh').addEventListener('click', () => {
    refreshAll(true);
    toast('数据已刷新');
  });

  const autoBtn = $('btn-auto-refresh');
  if (autoBtn) {
    autoBtn.addEventListener('click', () => {
      autoRefreshEnabled = !autoRefreshEnabled;
      autoBtn.classList.toggle('active', autoRefreshEnabled);
      setupAutoRefresh();
      toast(autoRefreshEnabled ? '已开启自动刷新' : '已关闭自动刷新');
    });
  }

  const convSelect = $('conv-select');
  if (convSelect) {
    convSelect.addEventListener('change', (e) => {
      selectedConvId = e.target.value || '';
      selectedAgentScope = 'all';
      showAllSubagents = false;
      refreshConversation();
    });
  }

  $('btn-goto-parent')?.addEventListener('click', () => {
    if (lastParentConvId) {
      switchToConversation(lastParentConvId);
    }
  });

  $('btn-scope-all')?.addEventListener('click', () => {
    selectedAgentScope = 'all';
    refreshConversation();
  });

  $('btn-scope-main')?.addEventListener('click', () => {
    selectedAgentScope = 'main';
    refreshConversation();
  });

  $('btn-scope-sub')?.addEventListener('click', () => {
    selectedAgentScope = 'all';
    refreshConversation();
  });

  $('btn-toggle-agents')?.addEventListener('click', () => {
    showAllSubagents = !showAllSubagents;
    if (lastAgentsData) renderSubagentBreakdown(lastAgentsData);
  });

  $('conv-id-pill').addEventListener('click', () => {
    const activeId = getActiveConvId();
    if (activeId && navigator.clipboard) {
      navigator.clipboard
        .writeText(activeId)
        .then(() => {
          toast(`已复制会话 ID: ${activeId.slice(0, 8)}`);
        })
        .catch(() => {});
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
      if (cachedGlobalStats) renderGlobalChart(cachedGlobalStats);
    });
  }

  const quotaRangeBtn = $('btn-quota-range');
  if (quotaRangeBtn) {
    quotaRangeBtn.addEventListener('click', () => {
      quotaPlotRange = quotaPlotRange === 'cycle' ? '2d' : 'cycle';
      if (lastQuotaData) renderQuotaEstimate(lastQuotaData);
    });
  }

  const quotaModeBtn = $('btn-quota-mode');
  if (quotaModeBtn) {
    quotaModeBtn.addEventListener('click', () => {
      quotaShowLeft = !quotaShowLeft;
      if (lastQuotaData) renderQuotaEstimate(lastQuotaData);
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
      refreshAuditStats();
    });
  }

  const auditSyncBtn = $('btn-audit-sync');
  if (auditSyncBtn) {
    auditSyncBtn.addEventListener('click', triggerAuditSyncNow);
  }

  refreshAll(false);
  refreshQuota();
  refreshAuditStats();
  setupAutoRefresh();
}

init();
