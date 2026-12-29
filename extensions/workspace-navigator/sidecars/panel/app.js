// Frontend logic for Workspace Navigator UI Extension

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let currentWorkspaceUri = localStorage.getItem('agy_workspace_uri') || null;
let availableWorkspaceUris = [];
let currentWorkspacePath = '';
let currentTab = 'files';
let workspaceEpoch = 0;

let fileTreeData = [];
let fileTreeTruncated = false;
let expandedDirs = new Set();
let filteredCollapsedDirs = new Set();
let loadingDirs = new Set();
let activeFilePath = null;
let focusedTreePath = null;
let filterText = '';
let gitOnlyFilter = false;
let showIgnoredFiles = localStorage.getItem('agy_nav_show_ignored') === 'true';

let remoteSearchTree = null;
let remoteSearchQuery = '';
let remoteSearchSeq = 0;
let remoteSearchMeta = { totalMatches: 0, truncated: false, skippedHeavyDirs: [], error: '' };

let lastWatchVersion = 0;
let lastGitStatusVersion = 0;
let lastGitRefVersion = 0;
let watchActive = false;
let watchPollTimer = null;
let watchPollInFlight = false;
let watchPollFailures = 0;
const WATCH_POLL_INTERVAL_MS = 1500;

let gitInfo = {
  isGit: false,
  branch: '',
  detached: false,
  isUnborn: false,
  upstream: '',
  ahead: 0,
  behind: 0,
  stashCount: 0,
  remotes: [],
  gitRoot: '',
  wsPrefix: '',
  lastCommitMessage: '',
};
let gitChanges = { conflicts: [], staged: [], unstaged: [], untracked: [], totalChanges: 0 };
// Maps workspace-relative path -> { status, staged, unstaged, untracked, conflict, repoPath }
let gitFileStatusMap = new Map();
let gitCommits = [];
let commitsHasMore = false;
let commitsTotalMatched = null;
let commitFilterText = '';
let commitsReqSeq = 0;
let stashDrawerOpen = false;
let gitStashes = [];

let gitBranchesData = { current: '', detached: false, branches: [], localBranches: [], remoteBranches: [], remotes: [] };
let branchFilterTab = 'all'; // 'all' | 'local' | 'remote'
let branchSearchText = '';
let currentMergeSource = '';
let currentRebaseUpstream = '';
let repoState = { isRebasing: false, isMerging: false, isCherryPicking: false, isInProgress: false };

let activePreviewFile = null;
let activePreviewPathBase = 'workspace';
let activePreviewContent = '';
let activePreviewUnreadable = false;
let previewWrapLines = false;
let filePreviewSeq = 0;

let activeDiffTarget = null; // { type, path, pathBase, staged, status, commitHash, targetBranch, baseBranch, diffText }
let diffWrapLines = false;
let diffReqSeq = 0;
let diffHunkElements = [];
let diffCurrentHunkIdx = -1;

let refreshInFlight = false;
let refreshQueued = false;

const DIFF_INITIAL_MAX_LINES = 2500;
const COMMITS_PAGE_SIZE = 40;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function debounce(fn, delay = 140) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

let toastTimer = null;
function showToast(msg, type = 'info', duration = 2600) {
  const toast = $('#toast');
  if (!toast) return;
  toast.textContent = msg;
  toast.className = `toast${type === 'error' ? ' error' : type === 'success' ? ' success' : ''}`;
  toast.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.style.display = 'none';
  }, type === 'error' ? Math.max(duration, 4200) : duration);
}

async function copyText(text, successMsg = '已复制到剪贴板') {
  if (text == null) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      if (successMsg) showToast(successMsg, 'success');
      return true;
    }
  } catch (err) {
    console.warn('[workspace-nav] Clipboard API unavailable, trying execCommand fallback:', err?.message || err);
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok && successMsg) showToast(successMsg, 'success');
    if (!ok) showToast('复制失败，请手动复制', 'error');
    return ok;
  } catch (err) {
    console.warn('[workspace-nav] Copy fallback failed:', err?.message || err);
    showToast('复制失败，请手动复制', 'error');
    return false;
  }
}

async function withBusy(btn, fn) {
  if (btn) btn.classList.add('is-busy');
  try {
    return await fn();
  } finally {
    if (btn) btn.classList.remove('is-busy');
  }
}

function getExpandedStorageKey() {
  return `agy_nav_expanded_${currentWorkspaceUri || 'active'}`;
}

function loadExpandedDirsFromStorage() {
  try {
    const raw = localStorage.getItem(getExpandedStorageKey());
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        expandedDirs = new Set(arr);
        return;
      }
    }
  } catch (err) {
    console.warn('[workspace-nav] Failed reading expanded dirs from localStorage:', err?.message || err);
  }
  expandedDirs = new Set();
}

function saveExpandedDirsToStorage() {
  try {
    const arr = Array.from(expandedDirs).slice(0, 300);
    localStorage.setItem(getExpandedStorageKey(), JSON.stringify(arr));
  } catch (err) {
    console.warn('[workspace-nav] Failed saving expanded dirs to localStorage:', err?.message || err);
  }
}

let lastServerStartedAt = null;

async function api(path, body = {}) {
  try {
    const res = await window.sidecar.fetch(path, {
      method: 'POST',
      body: JSON.stringify({
        workspaceUri: currentWorkspaceUri,
        ...body,
      }),
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status} (${path})` };
    }
    const data = await res.json();
    if (data && data.startedAt) {
      if (lastServerStartedAt && data.startedAt !== lastServerStartedAt) {
        window.location.reload();
        return data;
      }
      lastServerStartedAt = data.startedAt;
    }
    return data;
  } catch (err) {
    console.error(`[workspace-nav] API Error on ${path}:`, err);
    return { ok: false, error: err?.message || '网络请求失败' };
  }
}

function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightMatch(text, query) {
  if (!query) return escapeHtml(text);
  const str = String(text || '');
  const lowerText = str.toLowerCase();
  const lowerQ = query.toLowerCase();
  const idx = lowerText.indexOf(lowerQ);
  if (idx === -1) return escapeHtml(str);
  const before = escapeHtml(str.slice(0, idx));
  const match = escapeHtml(str.slice(idx, idx + query.length));
  const after = escapeHtml(str.slice(idx + query.length));
  return `${before}<mark class="match-hl">${match}</mark>${after}`;
}

function formatSize(bytes) {
  if (bytes == null || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// ---------------------------------------------------------------------------
// SVG Icon System (distinct, crisp vector glyphs)
// ---------------------------------------------------------------------------
function makeBadgeIcon(bg, fg, text, fontSize = 10) {
  return `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect width="24" height="24" rx="4" fill="${bg}"/><text x="12" y="16.2" fill="${fg}" font-size="${fontSize}" font-weight="900" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif">${text}</text></svg>`;
}

function agyIcon(pathD, size = 14) {
  return `<svg viewBox="0 -960 960 960" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="${pathD}"/></svg>`;
}

const ICONS = {
  folder: `<svg viewBox="0 -960 960 960" width="15" height="15" fill="var(--git-modified, #e0af68)" aria-hidden="true"><path d="M172.31-180Q142-180 121-201t-21-51.31V-707.69Q100-738 121-759t51.31-21H362q14.46,0 27.81,5.62T413-758.92L471.92-700H787.69Q818-700 839-679t21,51.31v375.38Q860-222 839-201t-51.31,21H172.31Zm0-60H787.69q5.39,0 8.85-3.46t3.46-8.85V-627.69q0-5.39-3.46-8.85T787.69-640H447.38l-76.54-76.54q-1.92-1.92-4.04-2.69T362.38-720H172.31q-5.39,0-8.85,3.46T160-707.69v455.38q0,5.39 3.46,8.85t8.85,3.46Z"/></svg>`,
  folderOpen: `<svg viewBox="0 -960 960 960" width="15" height="15" fill="var(--git-modified, #e0af68)" aria-hidden="true"><path d="M170-180q-29.15,0-49.58-20.42T100-250V-707.69q0-29.15 21.58-50.73T172.31-780H362q14.46,0 27.81,5.62T413-758.92L471.92-700H826.54q12.77,0 21.38,8.62T856.54-670t-8.62,21.38T826.54-640H447.38l-80-80H172.31q-5.39,0-8.85,3.46T160-707.69V-240q0-5.39 2.12-4.04t5.58,3.27l77.85-259.92q7.23-23.31 26.62-37.46t43.08-14.15H829.69q36.77,0 58.35,29.23t11.35,63.77L830.46-229.69q-6.85,22.54-25.65,36.11T763.08-180H170Zm60.54-60h531q4.23,0 7.5-2.31t4.42-6.54l68.15-227.69q1.92-6.15-1.92-10.96t-10-4.81H315.23q-4.23,0-7.5,2.31t-4.42,6.54L230.54-240Z"/></svg>`,

  file: agyIcon('M330-250H630v-60H330v60Zm0-160H630v-60H330v60ZM252.31-100Q222-100 201-121t-21-51.31V-787.69Q180-818 201-839t51.31-21H570L780-650v477.69Q780-142 759-121t-51.31,21H252.31ZM540-620V-800H252.31q-4.62,0-8.46,3.85T240-787.69v615.38q0,4.62 3.85,8.46t8.46,3.85H707.69q4.62,0 8.46-3.85t3.85-8.46V-620H540Z', 15),
  js: makeBadgeIcon('#f7df1e', '#111', 'JS', 11),
  ts: makeBadgeIcon('#3178c6', '#fff', 'TS', 11),
  jsx: makeBadgeIcon('#06b6d4', '#0b1120', 'RX', 10),
  vue: makeBadgeIcon('#41b883', '#0b1120', 'V', 12),
  py: makeBadgeIcon('#3572A5', '#fff', 'PY', 10.5),
  go: makeBadgeIcon('#00add8', '#fff', 'GO', 10.5),
  rs: makeBadgeIcon('#dea584', '#111', 'RS', 10.5),
  java: makeBadgeIcon('#b07219', '#fff', 'JV', 10.5),
  c: makeBadgeIcon('#555555', '#fff', 'C', 12),
  cpp: makeBadgeIcon('#f34b7d', '#fff', 'C+', 10),
  cs: makeBadgeIcon('#178600', '#fff', 'C#', 10),
  json: makeBadgeIcon('#eab308', '#111', '{}', 11.5),
  yaml: makeBadgeIcon('#cb171e', '#fff', 'YM', 9.5),
  xml: makeBadgeIcon('#f97316', '#fff', 'XM', 9.5),
  sql: makeBadgeIcon('#0ea5e9', '#fff', 'SQ', 10),
  html: makeBadgeIcon('#e34c26', '#fff', '&lt;&gt;', 10.5),
  css: makeBadgeIcon('#7952b3', '#fff', '#', 13),
  md: makeBadgeIcon('#0284c7', '#fff', 'M↓', 10),
  docker: makeBadgeIcon('#2496ed', '#fff', 'DK', 10),
  env: makeBadgeIcon('#64748b', '#fff', 'EV', 10),
  archive: makeBadgeIcon('#9333ea', '#fff', 'ZP', 10),
  pdf: makeBadgeIcon('#dc2626', '#fff', 'PF', 10),
  image: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="var(--status-ok, #22c55e)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
  shell: `<svg viewBox="0 -960 960 960" width="15" height="15" fill="var(--primary, #2F71E3)" aria-hidden="true"><path d="M172.31-180Q142-180 121-201t-21-51.31V-707.69Q100-738 121-759t51.31-21H787.69Q818-780 839-759t21,51.31v455.38Q860-222 839-201t-51.31,21H172.31Zm0-60H787.69q4.62,0 8.46-3.85t3.85-8.46V-640H160v387.69q0,4.62 3.85,8.46t8.46,3.85ZM300-294.23L258.23-336l103-104l-104-104L300-585.77L445.77-440L300-294.23ZM490-290v-60H710v60H490Z"/></svg>`,
  git: `<svg viewBox="0 -960 960 960" width="15" height="15" fill="#f05032" aria-hidden="true"><path d="M450-180V-467.85l-210-210V-560H180V-780H400v60H282.15L510-492.15V-180H450ZM580.15-536.77l-43.38-43.38L677.85-720H560v-60H780v220H720V-677.85L580.15-536.77Z"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="var(--warning, #eab308)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,

  view: agyIcon('M595.58-384.51q47.5-47.59 47.5-115.58T595.49-615.58t-115.58-47.5T364.42-615.49t-47.5,115.58t47.59,115.49t115.58,47.5t115.49-47.59ZM403.5-423.5Q372-455 372-500t31.5-76.5T480-608t76.5,31.5T588-500t-31.5,76.5T480-392t-76.5-31.5ZM228.62-296.12Q115.16-372.23 61.54-500q53.62-127.77 167.02-203.88T479.95-780t251.44,76.11T898.46-500Q844.84-372.23 731.44-296.12T480.05-220T228.62-296.12ZM687.5-339.5Q782-399 832-500Q782-601 687.5-660.5T480-720T272.5-660.5T128-500q50,101 144.5,160.5T480-280t207.5-59.5Z', 14),
  openExternal: agyIcon('M212.31-140Q182-140 161-161t-21-51.31V-747.69Q140-778 161-799t51.31-21H464.61v60H212.31q-4.62,0-8.46,3.85T200-747.69v535.38q0,4.62 3.85,8.46t8.46,3.85H747.69q4.62,0 8.46-3.85t3.85-8.46V-464.61h60v252.31Q820-182 799-161t-51.31,21H212.31ZM388.77-346.62l-42.15-42.15L717.85-760H560v-60H820v260H760V-717.85L388.77-346.62Z', 14),
  newFile: agyIcon('M440-240h80v-120h120v-80H520v-120h-80v120H320v80h120v120ZM240-80q-33 0-56.5-23.5T160-160v-640q0-33 23.5-56.5T240-880h320l240 240v480q0 33-23.5 56.5T720-80H240Zm280-520v-200H240v640h480v-440H520Z', 14),
  newFolder: agyIcon('M172.31-180Q142-180 121-201t-21-51.31V-707.69Q100-738 121-759t51.31-21H362q14.46,0 27.81,5.62T413-758.92L471.92-700H787.69Q818-700 839-679t21,51.31v375.38Q860-222 839-201t-51.31,21H172.31Zm0-60H787.69q5.39,0 8.85-3.46t3.46-8.85V-627.69q0-5.39-3.46-8.85T787.69-640H447.38l-76.54-76.54q-1.92-1.92-4.04-2.69T362.38-720H172.31q-5.39,0-8.85,3.46T160-707.69v455.38q0,5.39 3.46,8.85t8.85,3.46ZM570-410v50q0,12.77 8.62,21.38T600-330t21.38-8.62T630-360v-50h50q12.77,0 21.38-8.62T710-440t-8.62-21.38T680-470H630v-50q0-12.77-8.62-21.38T600-550t-21.38,8.62T570-520v50H520q-12.77,0-21.38,8.62T490-440t8.62,21.38T520-410h50Z', 14),
  reveal: agyIcon('M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640H447l-80-80H160v480l96-320h684L837-217q-8 26-29.5 41.5T760-160H160Zm84-80h516l72-240H316l-72 240Z', 14),
  copy: agyIcon('M362.31-260Q332-260 311-281t-21-51.31V-787.69Q290-818 311-839t51.31-21H697.69Q728-860 749-839t21,51.31v455.38Q770-302 749-281t-51.31,21H362.31Zm0-60H697.69q4.62,0 8.46-3.85t3.85-8.46V-787.69q0-4.62-3.85-8.46T697.69-800H362.31q-4.62,0-8.46,3.85T350-787.69v455.38q0,4.62 3.85,8.46t8.46,3.85Zm-140,200Q192-120 171-141t-21-51.31V-677.69q0-12.77 8.62-21.38T180-707.69t21.38,8.62T210-677.69v485.38q0,4.62 3.85,8.46t8.46,3.85H587.69q12.77,0 21.38,8.62T617.69-150t-8.62,21.38T587.69-120H222.31Z', 14),
  link: agyIcon('M432.31-298.46H281.54q-75.34,0-128.44-53.09T100-479.98t53.1-128.44t128.44-53.11H432.31v60H281.54q-50.38,0-85.96,35.58T160-480t35.58,85.96t85.96,35.58H432.31v60ZM330-450v-60H630v60H330ZM527.69-298.46v-60H678.46q50.38,0 85.96-35.58T800-480t-35.58-85.96t-85.96-35.58H527.69v-60H678.46q75.34,0 128.44,53.09T860-480.02T806.9-351.58T678.46-298.46H527.69Z', 14),
  rename: agyIcon('M200-200h50.46L659.92-609.46l-50.46-50.46L200-250.46V-200Zm-60,60V-275.38L667.62-802.77q9.07-8.24 20.04-12.74T710.65-820t23.31,4.27t19.97,13.58l48.85,49.46q9.31,8.69 13.27,20T820-710.07q0,12.07-4.12,23.03T802.77-667L275.38-140H140Z', 14),
  trash: agyIcon('M292.31-140q-29.92,0-51.11-21.19T220-212.31V-720H180v-60H360v-35.38H600V-780H780v60H740v507.69Q740-182 719-161t-51.31,21H292.31ZM680-720H280v507.69q0,5.39 3.46,8.85t8.85,3.46H667.69q4.62,0 8.46-3.85t3.85-8.46V-720ZM376.16-280h60V-640h-60v360Zm147.69,0h60V-640h-60v360Z', 14),
  agent: agyIcon('M740-616.16L697.69-710l-93.84-42.31l93.84-42.31L740-888.46l42.31,93.84l93.84,42.31L782.31-710L740-616.16Zm0,544.61l-42.31-93.84l-93.84-42.31L697.69-250L740-343.84L782.31-250l93.84,42.31l-93.84,42.31L740-71.54ZM355.38-208.47L270.77-395.39L83.85-480l186.92-84.61l84.61-186.92L440-564.61L626.92-480L440-395.39L355.38-208.47Zm0-145.53l40-86l86-40l-86-40l-40-86l-40,86l-86,40l86,40l40,86Z', 14),
  plus: agyIcon('M450-450H250q-12.75,0-21.37-8.63T220-480.01t8.62-21.37T250-510H450V-710q0-12.75 8.63-21.37T480.01-740t21.37,8.62T510-710v200H710q12.75,0 21.37,8.63T740-479.99t-8.62,21.37T710-450H510v200q0,12.75-8.63,21.37T479.99-220t-21.37-8.62T450-250V-450Z', 14),
  minus: agyIcon('M250-450q-12.75,0-21.37-8.63T220-480.01t8.62-21.37T250-510H710q12.75,0 21.37,8.63T740-479.99t-8.62,21.37T710-450H250Z', 14),
  check: agyIcon('M382-339.38L727.54-684.92q8.92-8.92 20.88-9.12t21.27,9.12T779-663.54t-9.31,21.38l-362.38,363Q396.46-268.31 382-268.31t-25.31-10.85l-167-167q-8.92-8.92-8.81-21.19t9.42-21.58t21.38-9.31t21.38,9.31L382-339.38Z', 14),
  undo: agyIcon('M288.08-220v-60H575.15q62.62,0 107.77-41.35t45.15-102.12T682.92-525.39T575.15-566.54H294.31L405.61-455.23l-42.15,42.15L180-596.54L363.46-780l42.15,42.15L294.31-626.54H575.15q87.77,0 150.34,58.58t62.58,144.5T725.5-278.77T575.15-220H288.08Z', 14),
  refresh: agyIcon('M481.54-180q-125.62,0-212.81-87.17T181.54-479.94t87.19-212.83T481.54-780q70.15,0 132.77,31.19t104.15,88.04V-780h60v244.61H533.85v-60h158q-31.62-57.92-87.69-91.27T481.54-720q-100,0-170,70t-70,170t70,170t170,70q77,0 139-44t87-116h63.23Q743.54-302.08 663.5-241.04T481.54-180Z', 14),
  hash: agyIcon('M356.54-335.5q-52-45.5-64.46-114.5H100v-60H292.08q12.46-69 64.46-114.5T480-670t123.65,45.5T667.92-510H860v60H667.92q-12.08,69-64.27,114.5T480-290T356.54-335.5ZM480-350q53.85,0 91.92-38.08T610-480t-38.08-91.92T480-610t-91.92,38.08T350-480t38.08,91.92T480-350Z', 14),
  chevron: agyIcon('M517.85-480L354.92-642.92q-8.31-8.31-8.5-20.88t8.5-21.27T376-693.77t21.08,8.69L576.85-505.31q5.62,5.62 7.92,11.85T587.08-480t-2.31,13.46t-7.92,11.85L397.08-274.92q-8.31,8.31-20.88,8.5t-21.27-8.5T346.23-296t8.69-21.08L517.85-480Z', 12),
  branch: agyIcon('M450-180V-467.85l-210-210V-560H180V-780H400v60H282.15L510-492.15V-180H450ZM580.15-536.77l-43.38-43.38L677.85-720H560v-60H780v220H720V-677.85L580.15-536.77Z', 14),
  remote: `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`,
  merge: agyIcon('M240-160v-80l200-200v-207l-64 64-56-57 160-160 160 160-56 57-64-64v207l200 200v80H240Zm114-80h252L480-366 354-240Z', 14),
  rebase: agyIcon('M160-200v-80h640v80H160Zm0-160v-80h640v80H160Zm280-160v-184l-64 64-56-56 160-160 160 160-56 56-64-64v184h-80Z', 14),
  pull: agyIcon('M450-780v485.08L222.15-522.77L180-480L480-180L780-480l-42.15-42.77L510-294.92V-780H450Z', 14),
  push: agyIcon('M450-180V-665.08L222.15-437.23L180-480L480-780L780-480l-42.15,42.77L510-665.08V-180H450Z', 14),
  diff: agyIcon('M510-530h60v-80h80v-60H570v-80H510v80H430v60h80v80ZM430-370H650v-60H430v60ZM332.31-220Q302-220 281-241t-21-51.31V-827.69Q260-858 281-879t51.31-21H610L820-690v397.69Q820-262 799-241t-51.31,21H332.31Zm0-60H747.69q4.62,0 8.46-3.85t3.85-8.46V-660L580-840H332.31q-4.62,0-8.46,3.85T320-827.69v535.38q0,4.62 3.85,8.46t8.46,3.85Zm-160,220Q142-60 121-81t-21-51.31V-660h60v527.69q0,4.62 3.85,8.46t8.46,3.85H580v60H172.31Z', 14),
  tag: agyIcon('M856-390 570-104q-12 12-27 18t-30 6q-15 0-30-6t-27-18L103-457q-11-11-17-25.5T80-513v-287q0-33 23.5-56.5T160-880h287q16 0 31 6.5t26 17.5l352 353q12 12 17.5 27t5.5 30q0 15-5.5 29.5T856-390ZM260-640q25 0 42.5-17.5T320-700q0-25-17.5-42.5T260-760q-25 0-42.5 17.5T200-700q0 25 17.5 42.5T260-640Z', 11),
  more: agyIcon('M249.23-420q-24.75,0-42.37-17.62T189.23-480t17.62-42.37T249.23-540t42.37,17.62T309.23-480t-17.62,42.37T249.23-420ZM480-420q-24.75,0-42.37-17.62T420-480t17.62-42.37T480-540t42.37,17.62T540-480t-17.62,42.37T480-420Zm230.77,0q-24.75,0-42.37-17.62T650.77-480t17.62-42.37T710.77-540t42.37,17.62T770.77-480t-17.62,42.37T710.77-420Z', 14),
};

function getFileIcon(fileName) {
  const base = String(fileName || '').split('/').pop().toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base === 'docker-compose.yml' || base === 'docker-compose.yaml') {
    return { icon: ICONS.docker, label: 'DOCKER' };
  }
  if (base === '.env' || base.startsWith('.env.')) {
    return { icon: ICONS.env, label: 'ENV' };
  }
  if (base === '.gitignore' || base === '.gitattributes' || base === '.gitmodules') {
    return { icon: ICONS.git, label: 'GIT' };
  }
  const ext = base.includes('.') ? base.split('.').pop() : '';
  switch (ext) {
    case 'js':
    case 'mjs':
    case 'cjs':
      return { icon: ICONS.js, label: 'JS' };
    case 'jsx':
    case 'tsx':
      return { icon: ICONS.jsx, label: 'JSX' };
    case 'ts':
      return { icon: ICONS.ts, label: 'TS' };
    case 'vue':
    case 'svelte':
      return { icon: ICONS.vue, label: 'VUE' };
    case 'py':
    case 'pyw':
      return { icon: ICONS.py, label: 'PY' };
    case 'go':
      return { icon: ICONS.go, label: 'GO' };
    case 'rs':
      return { icon: ICONS.rs, label: 'RS' };
    case 'java':
    case 'kt':
      return { icon: ICONS.java, label: 'JAVA' };
    case 'c':
    case 'h':
      return { icon: ICONS.c, label: 'C' };
    case 'cpp':
    case 'cc':
    case 'cxx':
    case 'hpp':
      return { icon: ICONS.cpp, label: 'CPP' };
    case 'cs':
      return { icon: ICONS.cs, label: 'CS' };
    case 'json':
    case 'jsonc':
      return { icon: ICONS.json, label: 'JSON' };
    case 'yml':
    case 'yaml':
    case 'toml':
      return { icon: ICONS.yaml, label: 'YAML' };
    case 'xml':
      return { icon: ICONS.xml, label: 'XML' };
    case 'sql':
      return { icon: ICONS.sql, label: 'SQL' };
    case 'html':
    case 'htm':
      return { icon: ICONS.html, label: 'HTML' };
    case 'css':
    case 'scss':
    case 'less':
      return { icon: ICONS.css, label: 'CSS' };
    case 'md':
    case 'markdown':
      return { icon: ICONS.md, label: 'MD' };
    case 'svg':
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
    case 'ico':
    case 'bmp':
      return { icon: ICONS.image, label: 'IMG' };
    case 'bat':
    case 'cmd':
    case 'ps1':
    case 'sh':
    case 'bash':
    case 'zsh':
      return { icon: ICONS.shell, label: 'SHELL' };
    case 'lock':
      return { icon: ICONS.lock, label: 'LOCK' };
    case 'zip':
    case 'tar':
    case 'gz':
    case '7z':
    case 'rar':
      return { icon: ICONS.archive, label: 'ZIP' };
    case 'pdf':
      return { icon: ICONS.pdf, label: 'PDF' };
    default:
      return { icon: ICONS.file, label: 'FILE' };
  }
}

// ---------------------------------------------------------------------------
// Context Menu, Input Prompt & Custom Confirm System
// ---------------------------------------------------------------------------
let activeContextMenuItems = [];
let promptResolver = null;
let promptAllowEmpty = false;
let confirmResolver = null;

function hideContextMenu() {
  const menu = $('#context-menu');
  if (menu) {
    menu.style.display = 'none';
    menu.innerHTML = '';
  }
  $$('.context-selected').forEach((el) => el.classList.remove('context-selected'));
  activeContextMenuItems = [];
}

function showContextMenu(x, y, items) {
  const menu = $('#context-menu');
  if (!menu) return;

  activeContextMenuItems = items;
  menu.innerHTML = items
    .map((item) => {
      if (item.type === 'divider') {
        return '<div class="menu-divider" role="separator"></div>';
      }
      return `
        <button type="button" class="menu-item ${item.danger ? 'danger' : ''}" role="menuitem" data-action="${escapeHtml(item.id)}">
          <span class="menu-icon">${item.icon || ''}</span>
          <span class="menu-label">${escapeHtml(item.label)}</span>
          ${item.hint ? `<span class="menu-hint">${escapeHtml(item.hint)}</span>` : ''}
        </button>
      `;
    })
    .join('');

  menu.style.display = 'flex';
  menu.scrollTop = 0;

  const rect = menu.getBoundingClientRect();
  const winW = window.innerWidth;
  const winH = window.innerHeight;
  const left = x + rect.width > winW - 8 ? Math.max(8, winW - rect.width - 8) : Math.max(8, x);
  const top = y + rect.height > winH - 8 ? Math.max(8, winH - rect.height - 8) : Math.max(8, y);

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function showPromptModal({ title, desc, defaultValue = '', placeholder = '', allowEmpty = false }) {
  if (promptResolver) {
    closePromptModal(null);
  }
  return new Promise((resolve) => {
    const modal = $('#modal-prompt');
    $('#prompt-title').textContent = title || '输入名称';
    $('#prompt-desc').textContent = desc || '请输入新名称：';
    const inputEl = $('#prompt-input');
    inputEl.value = defaultValue;
    inputEl.placeholder = placeholder;
    promptAllowEmpty = allowEmpty;

    modal.style.display = 'flex';
    setTimeout(() => {
      inputEl.focus();
      inputEl.select();
    }, 30);

    promptResolver = resolve;
  });
}

function closePromptModal(result = null) {
  const modal = $('#modal-prompt');
  if (modal) modal.style.display = 'none';
  promptAllowEmpty = false;
  if (promptResolver) {
    const fn = promptResolver;
    promptResolver = null;
    fn(result);
  }
}

function showConfirmModal({ title = '确认操作', message = '', confirmText = '确定', cancelText = '取消', danger = false }) {
  if (confirmResolver) {
    closeConfirmModal(false);
  }
  return new Promise((resolve) => {
    const modal = $('#modal-confirm');
    $('#confirm-title').textContent = title;
    $('#confirm-message').textContent = message;
    const okBtn = $('#btn-confirm-ok');
    const cancelBtn = $('#btn-confirm-cancel');
    okBtn.textContent = confirmText;
    cancelBtn.textContent = cancelText;
    okBtn.className = `btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'}`;

    modal.style.display = 'flex';
    setTimeout(() => okBtn.focus(), 30);
    confirmResolver = resolve;
  });
}

function closeConfirmModal(confirmed = false) {
  const modal = $('#modal-confirm');
  if (modal) modal.style.display = 'none';
  if (confirmResolver) {
    const fn = confirmResolver;
    confirmResolver = null;
    fn(confirmed);
  }
}

function isVisibleModal(sel) {
  const el = $(sel);
  return Boolean(el && el.style.display !== 'none');
}

// ---------------------------------------------------------------------------
// Basic File Operations
// ---------------------------------------------------------------------------
function expandAncestorsForPath(relPath) {
  if (!relPath) return;
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const segs = clean.split('/').filter(Boolean);
  for (let i = 1; i < segs.length; i++) {
    expandedDirs.add(segs.slice(0, i).join('/'));
  }
}

async function revealInExplorer(relPath, pathBase = 'workspace') {
  const res = await api('/api/files/reveal', { relativePath: relPath, pathBase });
  if (!res.ok) {
    showToast(`打开系统资源管理器失败: ${res.error || '未知错误'}`, 'error');
  }
}

async function handleCreateFile(parentDir = '') {
  const name = await showPromptModal({
    title: '新建文件',
    desc: `在 ${parentDir ? `"${parentDir}"` : '工作区根目录'} 下新建文件：`,
    placeholder: '例如: index.js 或 utils/helper.ts',
  });
  if (!name) return;
  const res = await api('/api/files/create', { parentPath: parentDir, name, type: 'file' });
  if (res.ok) {
    showToast(`已创建文件: ${name}`, 'success');
    const createdRel = res.relativePath || (parentDir ? `${parentDir}/${name}` : name);
    if (parentDir) expandedDirs.add(parentDir);
    expandAncestorsForPath(createdRel);
    saveExpandedDirsToStorage();
    await Promise.all([loadFileTree(true), loadGitStatus()]);
    openFileViewer(createdRel);
  } else {
    showToast(`创建失败: ${res.error}`, 'error');
  }
}

async function handleCreateFolder(parentDir = '') {
  const name = await showPromptModal({
    title: '新建文件夹',
    desc: `在 ${parentDir ? `"${parentDir}"` : '工作区根目录'} 下新建文件夹：`,
    placeholder: '例如: src 或 components/ui',
  });
  if (!name) return;
  const res = await api('/api/files/create', { parentPath: parentDir, name, type: 'directory' });
  if (res.ok) {
    showToast(`已创建文件夹: ${name}`, 'success');
    const createdRel = res.relativePath || (parentDir ? `${parentDir}/${name}` : name);
    if (parentDir) expandedDirs.add(parentDir);
    expandAncestorsForPath(createdRel);
    expandedDirs.add(createdRel);
    saveExpandedDirsToStorage();
    await Promise.all([loadFileTree(true), loadGitStatus()]);
  } else {
    showToast(`创建失败: ${res.error}`, 'error');
  }
}

function remapPathPrefix(path, oldPrefix, newPrefix) {
  if (!path) return path;
  if (path === oldPrefix) return newPrefix;
  if (path.startsWith(`${oldPrefix}/`)) {
    return `${newPrefix}${path.slice(oldPrefix.length)}`;
  }
  return path;
}

async function handleRenameItem(oldRelPath) {
  const oldName = oldRelPath.split('/').pop();
  const newName = await showPromptModal({
    title: '重命名',
    desc: `重命名 "${oldName}" 为：`,
    defaultValue: oldName,
  });
  if (!newName || newName === oldName) return;
  const res = await api('/api/files/rename', { oldRelPath, newName });
  if (res.ok) {
    showToast(`已重命名为: ${newName}`, 'success');
    const newRelPath = res.newRelPath;
    if (newRelPath) {
      const nextExpanded = new Set();
      for (const p of expandedDirs) {
        nextExpanded.add(remapPathPrefix(p, oldRelPath, newRelPath));
      }
      expandedDirs = nextExpanded;
      saveExpandedDirsToStorage();

      if (activeFilePath) {
        const remapped = remapPathPrefix(activeFilePath, oldRelPath, newRelPath);
        if (remapped !== activeFilePath) {
          activeFilePath = remapped;
          updateActivePathBar();
        }
      }
      if (focusedTreePath) {
        focusedTreePath = remapPathPrefix(focusedTreePath, oldRelPath, newRelPath);
      }
    }
    await refreshAll();
  } else {
    showToast(`重命名失败: ${res.error}`, 'error');
  }
}

async function handleDeleteItem(relPath) {
  const confirmed = await showConfirmModal({
    title: '确认删除',
    message: `确定要彻底删除 "${relPath}" 吗？\n此操作无法撤销。`,
    confirmText: '彻底删除',
    danger: true,
  });
  if (!confirmed) return;

  const res = await api('/api/files/delete', { relativePath: relPath });
  if (res.ok) {
    showToast(`已删除: ${relPath}`, 'success');
    const prefix = `${relPath}/`;
    for (const p of Array.from(expandedDirs)) {
      if (p === relPath || p.startsWith(prefix)) {
        expandedDirs.delete(p);
      }
    }
    saveExpandedDirsToStorage();
    if (activeFilePath && (activeFilePath === relPath || activeFilePath.startsWith(prefix))) {
      activeFilePath = null;
      updateActivePathBar();
    }
    if (focusedTreePath && (focusedTreePath === relPath || focusedTreePath.startsWith(prefix))) {
      focusedTreePath = null;
    }
    await refreshAll();
  } else {
    showToast(`删除失败: ${res.error}`, 'error');
  }
}

async function sendFileToAgentDirect(relPath, pathBase = 'workspace') {
  const res = await api('/api/files/read', { relativePath: relPath, pathBase });
  if (!res.ok) {
    showToast(`读取文件失败: ${res.error}`, 'error');
    return;
  }
  if (res.isImage && !res.isSvg) {
    showToast('图片文件请直接在对话中引用路径', 'info');
    return;
  }
  if (res.isBinary || res.tooLarge || res.content == null) {
    showToast(res.reason || '该文件不可作为文本发送给 Agent', 'error');
    return;
  }
  const content = res.content;
  const truncated = content.length > 5000 ? `${content.slice(0, 5000)}\n\n...[已截断过长内容]...` : content;
  const prompt = `请帮我查看并分析工作区文件 \`${relPath}\`：\n\`\`\`\n${truncated}\n\`\`\``;
  if (window.sidecar && window.sidecar.agent) {
    window.sidecar.agent.sendMessage(prompt);
    showToast('已将文件发送给 Agent', 'success');
  } else {
    await copyText(prompt, '已复制文件提示词到剪贴板');
  }
}

async function sendChangeDiffToAgent(path, staged) {
  const res = await api('/api/git/diff', { relativePath: path, staged, pathBase: 'repo' });
  if (!res.ok || !res.diff) {
    showToast(res.reason || res.error || '无可用 Diff', 'error');
    return;
  }
  const diff = res.diff;
  const truncated = diff.length > 6000 ? `${diff.slice(0, 6000)}\n\n...[已截断过长 Diff]...` : diff;
  const prompt = `请帮我 Review 文件 \`${path}\` 的代码改动 (${staged ? '暂存区' : '工作区'} Diff)：\n\`\`\`diff\n${truncated}\n\`\`\``;
  if (window.sidecar && window.sidecar.agent) {
    window.sidecar.agent.sendMessage(prompt);
    showToast('已将 Diff 发送给 Agent Review', 'success');
  } else {
    await copyText(prompt, '已复制 Diff 提示词到剪贴板');
  }
}

async function sendCommitToAgentDirect(hash, subject) {
  const res = await api('/api/git/diff', { commitHash: hash });
  if (!res.ok) {
    showToast(`读取 Commit Diff 失败: ${res.error}`, 'error');
    return;
  }
  const diff = res.diff || '';
  const truncated = diff.length > 6000 ? `${diff.slice(0, 6000)}\n\n...[已截断过长 Diff]...` : diff;
  const prompt = `请帮我分析 Commit [${hash.slice(0, 7)}] "${subject}" 的改动：\n\`\`\`diff\n${truncated}\n\`\`\``;
  if (window.sidecar && window.sidecar.agent) {
    window.sidecar.agent.sendMessage(prompt);
    showToast('已将 Commit 发送给 Agent', 'success');
  } else {
    await copyText(prompt, '已复制提示词到剪贴板');
  }
}

// ---------------------------------------------------------------------------
// File Tree Rendering, Search & Lazy-Loading Logic
// ---------------------------------------------------------------------------
function findTreeNode(entries, targetPath) {
  for (const ent of entries) {
    if (ent.path === targetPath) return ent;
    if (ent.type === 'directory' && ent.children && targetPath.startsWith(`${ent.path}/`)) {
      const found = findTreeNode(ent.children, targetPath);
      if (found) return found;
    }
  }
  return null;
}

function updateSyncIndicator() {
  const dot = $('#foot-sync-dot');
  if (!dot) return;
  if (watchPollFailures >= 2) {
    dot.className = 'foot-dot is-error';
    dot.title = `工作区监控连接异常（已连续失败 ${watchPollFailures} 次），点击右上角刷新重试`;
  } else if (!watchActive) {
    dot.className = 'foot-dot is-fallback';
    dot.title = '实时文件监听不可用，已自动降级为轮询检测';
  } else {
    dot.className = 'foot-dot';
    dot.title = '实时文件监听运行中';
  }
}

function updateTreeSearchBanner() {
  const banner = $('#tree-search-banner');
  if (!banner) return;

  if (remoteSearchMeta.error && filterText) {
    banner.className = 'tree-search-banner is-error';
    banner.style.display = 'flex';
    banner.innerHTML = `<span>搜索失败: ${escapeHtml(remoteSearchMeta.error)}</span><button type="button" class="tiny-btn" id="btn-retry-search">重试</button>`;
    $('#btn-retry-search')?.addEventListener('click', () => runRemoteFileSearch(filterText));
    return;
  }

  if (filterText && !gitOnlyFilter && remoteSearchQuery === filterText) {
    const parts = [`匹配 ${remoteSearchMeta.totalMatches} 项`];
    if (remoteSearchMeta.truncated) parts.push('已达上限，请输入更精确关键字');
    if (remoteSearchMeta.skippedHeavyDirs?.length > 0 && !showIgnoredFiles) {
      parts.push(`已跳过重型目录 (${remoteSearchMeta.skippedHeavyDirs.slice(0, 3).join(', ')})`);
    }
    banner.className = 'tree-search-banner';
    banner.style.display = 'flex';
    banner.innerHTML = `<span>${escapeHtml(parts.join(' · '))}</span><button type="button" class="tiny-btn" id="btn-banner-clear-search">清除</button>`;
    $('#btn-banner-clear-search')?.addEventListener('click', clearFileFilter);
    return;
  }

  banner.style.display = 'none';
  banner.innerHTML = '';
}

function clearFileFilter() {
  const filterInput = $('#file-filter-input');
  const clearBtn = $('#btn-clear-filter');
  if (filterInput) filterInput.value = '';
  filterText = '';
  remoteSearchTree = null;
  remoteSearchQuery = '';
  remoteSearchMeta = { totalMatches: 0, truncated: false, skippedHeavyDirs: [], error: '' };
  filteredCollapsedDirs.clear();
  remoteSearchSeq += 1;
  if (clearBtn) clearBtn.style.display = 'none';
  updateTreeSearchBanner();
  updateTreeCounts(fileTreeData);
  renderFileTree();
}

async function loadFileTree(silent = false) {
  const epoch = workspaceEpoch;
  const container = $('#file-tree-container');
  const prevScroll = container ? container.scrollTop : 0;

  if (!silent && fileTreeData.length === 0 && container) {
    container.innerHTML = `
      <div class="loading-state">
        <div class="spinner"></div>
        <span>正在扫描工作区文件...</span>
      </div>
    `;
  }

  const res = await api('/api/files/tree', {
    maxDepth: 2,
    expandedPaths: Array.from(expandedDirs),
    showIgnored: showIgnoredFiles,
  });
  if (epoch !== workspaceEpoch) return;

  if (!res.ok) {
    if (container) {
      container.innerHTML = `
        <div class="empty-state">
          <p>扫描工作区失败: ${escapeHtml(res.error || '未知错误')}</p>
          <div class="empty-state-actions">
            <button type="button" class="mini-btn mini-btn-accent" id="btn-retry-tree">重新扫描</button>
          </div>
        </div>
      `;
      $('#btn-retry-tree')?.addEventListener('click', () => loadFileTree(false));
    }
    return;
  }

  fileTreeData = res.tree || [];
  fileTreeTruncated = !!res.truncated;
  currentWorkspacePath = res.workspace || '';
  if (typeof res.watchVersion === 'number' && lastWatchVersion === 0) {
    lastWatchVersion = res.watchVersion;
  }
  if (typeof res.gitStatusWatchVersion === 'number' && lastGitStatusVersion === 0) {
    lastGitStatusVersion = res.gitStatusWatchVersion;
  }
  if (typeof res.gitRefWatchVersion === 'number' && lastGitRefVersion === 0) {
    lastGitRefVersion = res.gitRefWatchVersion;
  }
  if (typeof res.watchActive === 'boolean') {
    watchActive = res.watchActive;
    updateSyncIndicator();
  }

  updateWorkspaceBadge(res.workspace);
  updateTreeCounts(fileTreeData);
  renderFileTree();

  if (container && prevScroll > 0) {
    container.scrollTop = prevScroll;
  }

  if (filterText && !gitOnlyFilter) {
    runRemoteFileSearch(filterText);
  }
}

async function runRemoteFileSearch(query) {
  const epoch = workspaceEpoch;
  const q = (query || '').trim();
  if (!q) {
    remoteSearchTree = null;
    remoteSearchQuery = '';
    remoteSearchMeta = { totalMatches: 0, truncated: false, skippedHeavyDirs: [], error: '' };
    updateTreeSearchBanner();
    renderFileTree();
    return;
  }

  const seq = ++remoteSearchSeq;
  const res = await api('/api/files/search', {
    query: q,
    showIgnored: showIgnoredFiles,
    limit: 250,
  });
  if (epoch !== workspaceEpoch || seq !== remoteSearchSeq || q !== filterText) return;
  if (res.ok) {
    remoteSearchTree = res.tree || [];
    remoteSearchQuery = q;
    remoteSearchMeta = {
      totalMatches: res.totalMatches || 0,
      truncated: !!res.truncated,
      skippedHeavyDirs: res.skippedHeavyDirs || [],
      error: '',
    };
    updateTreeSearchBanner();
    updateTreeCounts(fileTreeData);
    renderFileTree();
  } else {
    remoteSearchMeta = {
      totalMatches: 0,
      truncated: false,
      skippedHeavyDirs: [],
      error: res.error || '搜索服务无响应',
    };
    updateTreeSearchBanner();
  }
}

async function loadSubdirectory(dirPath, { silent = false } = {}) {
  if (loadingDirs.has(dirPath)) return;
  const epoch = workspaceEpoch;
  if (!silent) {
    loadingDirs.add(dirPath);
    renderFileTree();
  }

  try {
    const res = await api('/api/files/tree', {
      subPath: dirPath,
      maxDepth: 1,
      expandedPaths: Array.from(expandedDirs),
      showIgnored: showIgnoredFiles,
    });
    if (epoch !== workspaceEpoch) return;
    if (res.ok) {
      const node = findTreeNode(fileTreeData, dirPath);
      if (node && node.type === 'directory') {
        node.children = res.tree || [];
        node.hasChildren = node.children.length > 0;
        updateTreeCounts(fileTreeData);
      }
      if (remoteSearchTree) {
        const searchNode = findTreeNode(remoteSearchTree, dirPath);
        if (searchNode && searchNode.type === 'directory') {
          searchNode.children = res.tree || [];
          searchNode.hasChildren = searchNode.children.length > 0;
        }
      }
    } else if (!silent) {
      showToast(`加载目录失败: ${res.error}`, 'error');
    }
  } finally {
    if (!silent) loadingDirs.delete(dirPath);
    if (epoch === workspaceEpoch) renderFileTree();
  }
}

function countTreeNodes(entries) {
  let files = 0;
  let dirs = 0;
  for (const ent of entries) {
    if (ent.type === 'directory') {
      dirs += 1;
      if (ent.children) {
        const sub = countTreeNodes(ent.children);
        files += sub.files;
        dirs += sub.dirs;
      }
    } else {
      files += 1;
    }
  }
  return { files, dirs };
}

function updateTreeCounts(entries) {
  const { files, dirs } = countTreeNodes(entries);
  const filesEl = $('#stat-files-count');
  const dirsEl = $('#stat-dirs-count');
  const notGitFilesEl = $('#not-git-files-val');
  const footHint = $('#tree-foot-hint');
  if (filesEl) filesEl.textContent = files;
  if (dirsEl) dirsEl.textContent = dirs;
  if (notGitFilesEl) notGitFilesEl.textContent = `${files} 项`;
  if (footHint) {
    if (watchPollFailures >= 2) {
      footHint.textContent = '实时同步暂不可用 · 请手动刷新';
    } else if (filterText && remoteSearchMeta.truncated) {
      footHint.textContent = '搜索结果已截断 · 请缩小范围';
    } else if (gitOnlyFilter) {
      footHint.textContent = '当前仅显示 Git 变更文件';
    } else if (showIgnoredFiles) {
      footHint.textContent = '已显示隐藏/忽略目录';
    } else if (fileTreeTruncated) {
      footHint.textContent = '深层目录按需懒加载';
    } else {
      footHint.textContent = '右键或方向键操作';
    }
  }
}

function updateWorkspaceBadge(fullPath) {
  const badge = $('#ws-badge');
  const textEl = $('#ws-badge-text') || badge;
  const chevron = $('#ws-badge-chevron');
  const notGitWsEl = $('#not-git-ws-name');
  if (!fullPath) {
    if (textEl) textEl.textContent = '无工作区';
    if (chevron) chevron.style.display = 'none';
    if (badge) badge.title = '';
    return;
  }
  const folderName = fullPath.split(/[/\\]/).filter(Boolean).pop() || fullPath;
  const multi = availableWorkspaceUris.length > 1;
  const multiHint = multi ? ` (${availableWorkspaceUris.length})` : '';
  if (textEl) textEl.textContent = folderName + multiHint;
  if (chevron) chevron.style.display = multi ? 'inline-block' : 'none';
  if (badge) {
    badge.title = multi ? `${fullPath} (点击切换工作区或复制路径)` : `${fullPath} (点击复制路径)`;
  }
  if (notGitWsEl) notGitWsEl.textContent = `工作区 "${folderName}" 尚未初始化 Git`;
}

function buildGitChangedTree(baseTree, statusMap) {
  const rootMap = new Map();

  function ensureDir(dirPath) {
    const segs = dirPath.split('/').filter(Boolean);
    let curMap = rootMap;
    let acc = '';
    let node = null;
    for (const seg of segs) {
      acc = acc ? `${acc}/${seg}` : seg;
      node = curMap.get(acc);
      if (!node) {
        node = {
          name: seg,
          path: acc,
          type: 'directory',
          hasChildren: true,
          children: [],
          _childMap: new Map(),
        };
        curMap.set(acc, node);
      }
      curMap = node._childMap;
    }
    return node;
  }

  for (const wsFilePath of statusMap.keys()) {
    const clean = wsFilePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    const existing = findTreeNode(baseTree, clean);
    const fileName = clean.split('/').pop();
    const fileNode =
      existing && existing.type === 'file'
        ? { ...existing }
        : { name: fileName, path: clean, type: 'file', size: 0 };

    const idx = clean.lastIndexOf('/');
    if (idx === -1) {
      rootMap.set(clean, fileNode);
    } else {
      const parent = ensureDir(clean.slice(0, idx));
      parent._childMap.set(clean, fileNode);
    }
  }

  function finalize(map) {
    const arr = Array.from(map.values());
    arr.sort((a, b) => {
      const aDir = a.type === 'directory';
      const bDir = b.type === 'directory';
      if (aDir === bDir) {
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      }
      return aDir ? -1 : 1;
    });
    for (const item of arr) {
      if (item.type === 'directory' && item._childMap) {
        item.children = finalize(item._childMap);
        item.hasChildren = item.children.length > 0;
        delete item._childMap;
      }
    }
    return arr;
  }

  return finalize(rootMap);
}

function filterTree(entries, query, onlyGit) {
  if (!query && !onlyGit) return entries;
  const q = query.toLowerCase();

  const filtered = [];
  for (const ent of entries) {
    if (ent.type === 'directory') {
      const matchedChildren = ent.children ? filterTree(ent.children, q, onlyGit) : [];
      const nameMatches = q ? ent.name.toLowerCase().includes(q) || ent.path.toLowerCase().includes(q) : false;
      const gitMatches = onlyGit ? dirHasGitChanges(ent.path) : true;
      if (matchedChildren.length > 0 || (nameMatches && gitMatches)) {
        filtered.push({
          ...ent,
          ...(matchedChildren.length > 0 ? { children: matchedChildren } : {}),
        });
      }
    } else {
      const matchesQuery = !q || ent.name.toLowerCase().includes(q) || ent.path.toLowerCase().includes(q);
      const matchesGit = !onlyGit || gitFileStatusMap.has(ent.path);
      if (matchesQuery && matchesGit) {
        filtered.push(ent);
      }
    }
  }
  return filtered;
}

function renderFileTree() {
  const container = $('#file-tree-container');
  if (!container) return;

  const prevScroll = container.scrollTop;
  const isFiltering = Boolean(filterText || gitOnlyFilter);
  let sourceTree = fileTreeData;
  if (gitOnlyFilter) {
    sourceTree = buildGitChangedTree(fileTreeData, gitFileStatusMap);
  } else if (filterText && remoteSearchTree && remoteSearchQuery === filterText) {
    sourceTree = remoteSearchTree;
  }
  const filtered =
    !gitOnlyFilter && filterText && remoteSearchTree && remoteSearchQuery === filterText
      ? sourceTree
      : filterTree(sourceTree, filterText, gitOnlyFilter);

  if (filtered.length === 0) {
    let emptyMsg = '当前工作区为空';
    let actionsHtml = `<button type="button" class="mini-btn mini-btn-accent" id="btn-empty-new-file">+ 新建文件</button>`;
    if (gitOnlyFilter && filterText) {
      emptyMsg = '未找到匹配的 Git 变更文件';
      actionsHtml = `<button type="button" class="mini-btn" id="btn-empty-clear-all">清除全部筛选</button>`;
    } else if (gitOnlyFilter) {
      emptyMsg = '当前工作区内没有未提交的 Git 变更文件';
      actionsHtml = `<button type="button" class="mini-btn" id="btn-empty-clear-git">显示全部文件</button>`;
    } else if (filterText) {
      emptyMsg = `未找到匹配 "${escapeHtml(filterText)}" 的文件或目录`;
      actionsHtml = `<button type="button" class="mini-btn" id="btn-empty-clear-search">清除搜索</button>`;
    }
    container.innerHTML = `<div class="empty-state"><p>${emptyMsg}</p><div class="empty-state-actions">${actionsHtml}</div></div>`;
    $('#btn-empty-new-file')?.addEventListener('click', () => handleCreateFile(''));
    $('#btn-empty-clear-search')?.addEventListener('click', clearFileFilter);
    $('#btn-empty-clear-git')?.addEventListener('click', () => {
      gitOnlyFilter = false;
      $('#btn-filter-git-only')?.classList.remove('active');
      $('#btn-filter-git-only')?.setAttribute('aria-pressed', 'false');
      updateTreeCounts(fileTreeData);
      renderFileTree();
    });
    $('#btn-empty-clear-all')?.addEventListener('click', () => {
      gitOnlyFilter = false;
      $('#btn-filter-git-only')?.classList.remove('active');
      $('#btn-filter-git-only')?.setAttribute('aria-pressed', 'false');
      clearFileFilter();
    });
    return;
  }

  const html = [];
  buildTreeHtml(filtered, 0, html, isFiltering);
  container.innerHTML = html.join('');
  container.scrollTop = prevScroll;
}

function rebuildGitFileStatusMap() {
  gitFileStatusMap.clear();
  if (!gitChanges) return;

  const upsert = (item, patch) => {
    // Only decorate files inside the currently opened workspace folder
    const wsPath = item.wsPath !== undefined ? item.wsPath : item.path;
    if (!wsPath) return;
    const prev = gitFileStatusMap.get(wsPath) || {
      status: item.status,
      staged: false,
      unstaged: false,
      untracked: false,
      conflict: false,
      repoPath: item.path,
    };
    gitFileStatusMap.set(wsPath, { ...prev, ...patch, repoPath: item.path });
  };

  for (const item of gitChanges.untracked || []) {
    upsert(item, { status: 'U', untracked: true });
  }
  for (const item of gitChanges.unstaged || []) {
    upsert(item, { status: item.status || 'M', unstaged: true });
  }
  for (const item of gitChanges.staged || []) {
    upsert(item, { status: item.status || 'A', staged: true });
  }
  for (const item of gitChanges.conflicts || []) {
    upsert(item, { status: 'C', conflict: true });
  }
}

function dirHasGitChanges(dirPath) {
  if (!dirPath || gitFileStatusMap.size === 0) return false;
  const prefix = `${dirPath}/`;
  for (const filePath of gitFileStatusMap.keys()) {
    if (filePath.startsWith(prefix)) return true;
  }
  return false;
}

function isDirEffectivelyExpanded(ent, forceExpand) {
  if (forceExpand) {
    if (filteredCollapsedDirs.has(ent.path)) return false;
    const hasRenderableChildren = Array.isArray(ent.children) && ent.children.length > 0;
    return hasRenderableChildren || expandedDirs.has(ent.path);
  }
  return expandedDirs.has(ent.path);
}

function buildTreeHtml(entries, depth, html, forceExpand = false) {
  const indents = '<span class="tree-indent"></span>'.repeat(depth);

  for (const ent of entries) {
    const isDir = ent.type === 'directory';
    const isLoading = loadingDirs.has(ent.path);
    const isFocused = focusedTreePath === ent.path;

    if (isDir) {
      const hasChanges = dirHasGitChanges(ent.path);
      const effectiveExpanded = isDirEffectivelyExpanded(ent, forceExpand);
      const chevronHtml = isLoading
        ? '<span class="tree-chevron"><span class="tree-spinner"></span></span>'
        : `<span class="tree-chevron ${effectiveExpanded ? 'expanded' : ''}" ${!ent.hasChildren && (!ent.children || ent.children.length === 0) ? 'style="opacity:0.3;"' : ''}>${ICONS.chevron}</span>`;
      const symlinkBadge = ent.isSymlink
        ? `<span class="tree-symlink-badge" title="符号链接目录">↗</span>`
        : '';

      html.push(`
        <div class="tree-row tree-dir ${isFocused ? 'is-focused' : ''}" role="treeitem" aria-expanded="${effectiveExpanded}" data-path="${escapeHtml(ent.path)}" data-depth="${depth}">
          ${indents}
          ${chevronHtml}
          <span class="tree-icon">${effectiveExpanded ? ICONS.folderOpen : ICONS.folder}</span>
          <span class="tree-label">${highlightMatch(ent.name, filterText)}</span>
          ${symlinkBadge}
          ${hasChanges ? `<span class="tree-git-dot" title="目录内含 Git 未提交更改"></span>` : ''}
          <div class="tree-actions">
            <button type="button" class="mini-icon-btn" data-tree-act="new-file" data-path="${escapeHtml(ent.path)}" title="在此目录新建文件">${ICONS.newFile}</button>
            <button type="button" class="mini-icon-btn" data-tree-act="new-folder" data-path="${escapeHtml(ent.path)}" title="在此目录新建文件夹">${ICONS.newFolder}</button>
          </div>
        </div>
      `);
      if (effectiveExpanded && ent.children) {
        buildTreeHtml(ent.children, depth + 1, html, forceExpand);
      }
    } else {
      const fileIcon = getFileIcon(ent.name);
      const sizeStr = formatSize(ent.size);
      const gitEntry = gitFileStatusMap.get(ent.path);
      const gitSt = gitEntry ? gitEntry.status : '';
      const isActive = activeFilePath === ent.path;
      const symlinkBadge = ent.isSymlink
        ? `<span class="tree-symlink-badge ${ent.brokenSymlink ? 'is-broken' : ''}" title="${ent.brokenSymlink ? '失效符号链接' : '符号链接'}">↗</span>`
        : '';
      const gitCls = gitSt ? `has-git-${escapeHtml(gitSt)}` : '';
      html.push(`
        <div class="tree-row tree-file ${isActive ? 'active' : ''} ${isFocused ? 'is-focused' : ''} ${ent.brokenSymlink ? 'is-broken' : ''} ${gitCls}" role="treeitem" aria-selected="${isActive}" data-path="${escapeHtml(ent.path)}" data-depth="${depth}" title="${escapeHtml(ent.path)} (${sizeStr})">
          ${indents}
          <span class="tree-chevron" style="visibility: hidden;">${ICONS.chevron}</span>
          <span class="tree-icon">${fileIcon.icon}</span>
          <span class="tree-label">${highlightMatch(ent.name, filterText)}</span>
          ${symlinkBadge}
          ${gitSt ? `<span class="tree-git-badge git-${escapeHtml(gitSt)}" title="Git 状态: ${escapeHtml(gitSt)}">${escapeHtml(gitSt)}</span>` : ''}
          <div class="tree-actions">
            <button type="button" class="mini-icon-btn" data-tree-act="open-agy" data-path="${escapeHtml(ent.path)}" title="在 Antigravity 中打开">${ICONS.openExternal}</button>
            <button type="button" class="mini-icon-btn" data-tree-act="view" data-path="${escapeHtml(ent.path)}" title="在面板内预览">${ICONS.view}</button>
            <button type="button" class="mini-icon-btn" data-tree-act="copy-path" data-path="${escapeHtml(ent.path)}" title="复制相对路径">${ICONS.copy}</button>
          </div>
        </div>
      `);
    }
  }
}

function updateActivePathBar() {
  const bar = $('#active-path-bar');
  const crumbsEl = $('#active-path-crumbs');
  if (!bar || !crumbsEl) return;
  if (!activeFilePath) {
    bar.style.display = 'none';
    crumbsEl.innerHTML = '';
    return;
  }

  const segs = activeFilePath.split('/').filter(Boolean);
  let acc = '';
  const html = [];
  segs.forEach((seg, idx) => {
    acc = acc ? `${acc}/${seg}` : seg;
    const isLast = idx === segs.length - 1;
    if (idx > 0) html.push('<span class="crumb-sep">/</span>');
    html.push(
      `<button type="button" class="crumb-btn ${isLast ? 'is-current' : ''}" data-crumb-path="${escapeHtml(acc)}" data-crumb-dir="${!isLast}" title="${escapeHtml(acc)}">${escapeHtml(seg)}</button>`
    );
  });
  crumbsEl.innerHTML = html.join('');
  crumbsEl.scrollLeft = crumbsEl.scrollWidth;
  bar.style.display = 'flex';
}

function toggleDirectoryNode(path) {
  const isFiltering = Boolean(filterText || gitOnlyFilter);
  const node =
    (remoteSearchTree && remoteSearchQuery === filterText ? findTreeNode(remoteSearchTree, path) : null) ||
    findTreeNode(fileTreeData, path);
  const currentlyExpanded = node ? isDirEffectivelyExpanded(node, isFiltering) : expandedDirs.has(path);

  if (currentlyExpanded) {
    expandedDirs.delete(path);
    if (isFiltering) filteredCollapsedDirs.add(path);
    saveExpandedDirsToStorage();
    renderFileTree();
  } else {
    expandedDirs.add(path);
    filteredCollapsedDirs.delete(path);
    saveExpandedDirsToStorage();
    if (node && node.children === undefined && node.hasChildren) {
      loadSubdirectory(path);
    } else {
      renderFileTree();
      if (node && !watchActive) {
        loadSubdirectory(path, { silent: true });
      }
    }
  }
}

function focusTreeRowElement(path) {
  focusedTreePath = path;
  renderFileTree();
  const container = $('#file-tree-container');
  if (!container) return;
  const rows = Array.from(container.querySelectorAll('.tree-row'));
  const target = rows.find((r) => r.getAttribute('data-path') === path);
  if (target) {
    target.scrollIntoView({ block: 'nearest' });
  }
}

function setupFileTreeDelegation() {
  const container = $('#file-tree-container');
  if (!container) return;

  container.addEventListener('click', (e) => {
    const actBtn = e.target.closest('[data-tree-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.getAttribute('data-tree-act');
      const path = actBtn.getAttribute('data-path');
      if (act === 'open-agy') {
        activeFilePath = path;
        focusedTreePath = path;
        updateActivePathBar();
        renderFileTree();
        openInAgyHost(path);
      } else if (act === 'view') {
        activeFilePath = path;
        focusedTreePath = path;
        updateActivePathBar();
        renderFileTree();
        openFileViewer(path);
      } else if (act === 'copy-path') {
        copyText(path, `已复制路径: ${path}`);
      } else if (act === 'new-file') {
        handleCreateFile(path);
      } else if (act === 'new-folder') {
        handleCreateFolder(path);
      }
      return;
    }

    const row = e.target.closest('.tree-row');
    if (!row) return;
    const path = row.getAttribute('data-path');
    focusedTreePath = path;

    if (row.classList.contains('tree-dir')) {
      toggleDirectoryNode(path);
    } else if (row.classList.contains('tree-file')) {
      activeFilePath = path;
      updateActivePathBar();
      renderFileTree();
      openInAgyHost(path);
    }
  });

  // VS Code-grade keyboard navigation on file tree
  container.addEventListener('keydown', (e) => {
    const rows = Array.from(container.querySelectorAll('.tree-row'));
    if (rows.length === 0) return;

    const currentIdx = rows.findIndex((r) => r.getAttribute('data-path') === (focusedTreePath || activeFilePath));

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = currentIdx < 0 ? 0 : Math.min(rows.length - 1, currentIdx + 1);
      focusTreeRowElement(rows[nextIdx].getAttribute('data-path'));
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
      focusTreeRowElement(rows[prevIdx].getAttribute('data-path'));
      return;
    }

    if (currentIdx < 0) return;
    const curRow = rows[currentIdx];
    const curPath = curRow.getAttribute('data-path');
    const isDir = curRow.classList.contains('tree-dir');

    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (isDir) {
        const expanded = curRow.getAttribute('aria-expanded') === 'true';
        if (!expanded) {
          toggleDirectoryNode(curPath);
        } else if (currentIdx + 1 < rows.length) {
          focusTreeRowElement(rows[currentIdx + 1].getAttribute('data-path'));
        }
      }
      return;
    }

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (isDir && curRow.getAttribute('aria-expanded') === 'true') {
        toggleDirectoryNode(curPath);
      } else if (curPath.includes('/')) {
        const parentPath = curPath.slice(0, curPath.lastIndexOf('/'));
        focusTreeRowElement(parentPath);
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      if (isDir) {
        toggleDirectoryNode(curPath);
      } else if (e.shiftKey) {
        activeFilePath = curPath;
        updateActivePathBar();
        openFileViewer(curPath);
      } else {
        activeFilePath = curPath;
        updateActivePathBar();
        renderFileTree();
        openInAgyHost(curPath);
      }
      return;
    }

    if (e.key === 'F2') {
      e.preventDefault();
      handleRenameItem(curPath);
      return;
    }

    if (e.key === 'Delete') {
      e.preventDefault();
      handleDeleteItem(curPath);
    }
  });

  // Clickable breadcrumbs in #active-path-bar
  $('#active-path-crumbs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-crumb-path]');
    if (!btn) return;
    const path = btn.getAttribute('data-crumb-path');
    const isDir = btn.getAttribute('data-crumb-dir') === 'true';
    if (!path) return;
    expandAncestorsForPath(path);
    if (isDir) expandedDirs.add(path);
    saveExpandedDirsToStorage();
    focusTreeRowElement(path);
  });

  container.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    hideContextMenu();

    const row = e.target.closest('.tree-row');
    if (!row) {
      showContextMenu(e.clientX, e.clientY, [
        { id: 'new-file-root', icon: ICONS.newFile, label: '新建文件...', handler: () => handleCreateFile('') },
        { id: 'new-folder-root', icon: ICONS.newFolder, label: '新建文件夹...', handler: () => handleCreateFolder('') },
        { type: 'divider' },
        { id: 'refresh', icon: ICONS.refresh, label: '刷新目录树', handler: () => loadFileTree(true) },
        { id: 'reveal-root', icon: ICONS.reveal, label: '在系统资源管理器中显示', handler: () => revealInExplorer('') },
      ]);
      return;
    }

    row.classList.add('context-selected');
    const path = row.getAttribute('data-path');
    const absPath = (currentWorkspacePath ? `${currentWorkspacePath}/${path}` : path).replace(/\\/g, '/');

    if (row.classList.contains('tree-dir')) {
      showContextMenu(e.clientX, e.clientY, [
        { id: 'new-file', icon: ICONS.newFile, label: '新建文件...', handler: () => handleCreateFile(path) },
        { id: 'new-folder', icon: ICONS.newFolder, label: '新建文件夹...', handler: () => handleCreateFolder(path) },
        { id: 'reveal', icon: ICONS.reveal, label: '在系统资源管理器中显示', handler: () => revealInExplorer(path) },
        { type: 'divider' },
        { id: 'copy-rel', icon: ICONS.copy, label: '复制相对路径', handler: () => copyText(path, `已复制: ${path}`) },
        { id: 'copy-abs', icon: ICONS.link, label: '复制完整路径', handler: () => copyText(absPath, '已复制完整路径') },
        { type: 'divider' },
        { id: 'rename', icon: ICONS.rename, label: '重命名...', hint: 'F2', handler: () => handleRenameItem(path) },
        { id: 'delete', icon: ICONS.trash, label: '删除文件夹', hint: 'Del', danger: true, handler: () => handleDeleteItem(path) },
      ]);
      return;
    }

    const parentDir = path.includes('/') ? path.split('/').slice(0, -1).join('/') : '';
    const gitEntry = gitFileStatusMap.get(path);
    const items = [
      { id: 'open-agy', icon: ICONS.openExternal, label: '在 Antigravity 中打开', handler: () => openInAgyHost(path) },
      { id: 'open-preview', icon: ICONS.view, label: '在面板内预览', handler: () => openFileViewer(path) },
    ];
    if (gitEntry) {
      if (gitEntry.unstaged || gitEntry.untracked || gitEntry.conflict) {
        items.push({
          id: 'open-diff-working',
          icon: ICONS.diff,
          label: gitEntry.staged ? '查看工作区变更 Diff' : '查看 Git 变更 Diff',
          handler: () => openDiffViewer({ path: gitEntry.repoPath || path, pathBase: 'repo', staged: false }),
        });
      }
      if (gitEntry.staged) {
        items.push({
          id: 'open-diff-staged',
          icon: ICONS.diff,
          label: gitEntry.unstaged ? '查看暂存区变更 Diff' : '查看 Git 变更 Diff (已暂存)',
          handler: () => openDiffViewer({ path: gitEntry.repoPath || path, pathBase: 'repo', staged: true }),
        });
      }
    }
    items.push(
      { id: 'reveal', icon: ICONS.reveal, label: '在系统资源管理器中显示', handler: () => revealInExplorer(path) },
      { type: 'divider' },
      { id: 'new-file', icon: ICONS.newFile, label: '新建同级文件...', handler: () => handleCreateFile(parentDir) },
      { id: 'new-folder', icon: ICONS.newFolder, label: '新建同级文件夹...', handler: () => handleCreateFolder(parentDir) },
      { type: 'divider' },
      { id: 'copy-rel', icon: ICONS.copy, label: '复制相对路径', handler: () => copyText(path, `已复制: ${path}`) },
      { id: 'copy-abs', icon: ICONS.link, label: '复制完整路径', handler: () => copyText(absPath, '已复制完整路径') },
      { type: 'divider' },
      { id: 'rename', icon: ICONS.rename, label: '重命名...', hint: 'F2', handler: () => handleRenameItem(path) },
      { id: 'delete', icon: ICONS.trash, label: '删除文件', hint: 'Del', danger: true, handler: () => handleDeleteItem(path) },
      { type: 'divider' },
      { id: 'send-agent', icon: ICONS.agent, label: '发送给 Agent 分析', handler: () => sendFileToAgentDirect(path) }
    );
    showContextMenu(e.clientX, e.clientY, items);
  });
}

// ---------------------------------------------------------------------------
// Open in Antigravity Host Editor (per-segment URI encoding)
// ---------------------------------------------------------------------------
function encodeRelSegments(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function localPathToFileUri(absPath) {
  const posix = String(absPath || '').replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(posix)) {
    const drive = posix.slice(0, 2);
    const rest = encodeRelSegments(posix.slice(2));
    return `file:///${drive}/${rest}`;
  }
  const rest = encodeRelSegments(posix);
  return `file:///${rest}`;
}

function openInAgyHost(relPath, { pathBase = 'workspace' } = {}) {
  if (!relPath) return;
  let uri = '';
  if (relPath.startsWith('file://')) {
    uri = relPath;
  } else if (pathBase === 'repo' && gitInfo.gitRoot) {
    uri = localPathToFileUri(`${gitInfo.gitRoot}/${relPath}`);
  } else if (currentWorkspaceUri) {
    const baseUri = currentWorkspaceUri.replace(/\/+$/, '');
    const encodedRel = encodeRelSegments(relPath);
    uri = `${baseUri}/${encodedRel}`;
  } else if (currentWorkspacePath) {
    uri = localPathToFileUri(`${currentWorkspacePath}/${relPath}`);
  } else {
    openFileViewer(relPath, { pathBase });
    return;
  }

  if (window.parent && window.parent !== window) {
    window.parent.postMessage(
      {
        type: 'toggle-aux-pane',
        payload: {
          tabType: 'fileView',
          uri,
        },
      },
      '*'
    );
    showToast(`已在编辑器中打开: ${relPath.split('/').pop()}`);
  } else {
    openFileViewer(relPath, { pathBase });
  }
}

// ---------------------------------------------------------------------------
// File Viewer Modal (Line-Numbered Code, Image & Honest Binary/Large Preview)
// ---------------------------------------------------------------------------
function renderCodeWithLineNumbers(content, container) {
  const lines = content.split('\n');
  const maxRender = 4000;
  const capped = lines.length > maxRender;
  const slice = capped ? lines.slice(0, maxRender) : lines;

  const html = slice.map(
    (line, idx) =>
      `<div class="code-line"><span class="code-ln">${idx + 1}</span><span class="code-text">${escapeHtml(line) || ' '}</span></div>`
  );
  if (capped) {
    html.push(
      `<div class="diff-truncate-bar"><span>文件共 ${lines.length} 行，已渲染前 ${maxRender} 行以保证流畅。</span></div>`
    );
  }
  container.innerHTML = html.join('');
}

function setFileViewerActionAvailability({ readableText, isImage }) {
  const copyBtn = $('#btn-copy-file-content');
  const wrapBtn = $('#btn-preview-wrap');
  const agentBtn = $('#btn-send-file-agent');
  if (copyBtn) {
    copyBtn.style.display = isImage ? 'none' : 'inline-flex';
    copyBtn.disabled = !readableText;
  }
  if (wrapBtn) {
    wrapBtn.style.display = isImage ? 'none' : 'inline-flex';
    wrapBtn.disabled = !readableText;
  }
  if (agentBtn) {
    agentBtn.disabled = !readableText;
  }
}

async function openFileViewer(relPath, { pathBase = 'workspace' } = {}) {
  const reqId = ++filePreviewSeq;
  activePreviewFile = relPath;
  activePreviewPathBase = pathBase;
  activePreviewContent = '';
  activePreviewUnreadable = false;

  const modal = $('#modal-file-viewer');
  const titleEl = $('#preview-file-path');
  const iconEl = $('#preview-file-icon');
  const metaEl = $('#preview-file-meta');
  const noticeEl = $('#preview-notice-banner');
  const codeWrap = $('#preview-code-container');
  const codeEl = $('#preview-code-content');
  const imgWrap = $('#preview-image-wrap');

  const fileIcon = getFileIcon(relPath);
  iconEl.innerHTML = fileIcon.icon;
  titleEl.textContent = relPath;
  metaEl.textContent = '加载中...';
  if (noticeEl) {
    noticeEl.style.display = 'none';
    noticeEl.innerHTML = '';
  }
  if (imgWrap) {
    imgWrap.style.display = 'none';
    imgWrap.innerHTML = '';
  }
  if (codeWrap) codeWrap.style.display = 'block';
  setFileViewerActionAvailability({ readableText: false, isImage: false });
  codeEl.innerHTML = '<div class="loading-state"><div class="spinner"></div><span>正在读取文件内容...</span></div>';
  modal.style.display = 'flex';

  const res = await api('/api/files/read', { relativePath: relPath, pathBase });
  if (reqId !== filePreviewSeq || activePreviewFile !== relPath || modal.style.display === 'none') return;

  if (!res.ok) {
    activePreviewUnreadable = true;
    codeEl.innerHTML = `<div class="empty-state"><p>读取失败: ${escapeHtml(res.error || '未知错误')}</p></div>`;
    metaEl.textContent = '读取错误';
    setFileViewerActionAvailability({ readableText: false, isImage: false });
    return;
  }

  if (res.isImage && res.dataUrl) {
    metaEl.textContent = `IMAGE · ${formatSize(res.size)}`;
    if (codeWrap) codeWrap.style.display = 'none';
    setFileViewerActionAvailability({ readableText: false, isImage: true });
    if (imgWrap) {
      imgWrap.style.display = 'flex';
      imgWrap.innerHTML = `<img src="${escapeHtml(res.dataUrl)}" alt="${escapeHtml(relPath)}" /><span class="code-pill">${escapeHtml(res.mimeType || 'image')} · ${formatSize(res.size)}</span>`;
    }
    return;
  }

  if (res.isBinary || res.tooLarge || res.content == null) {
    activePreviewUnreadable = true;
    const label = res.isBinary ? '二进制文件' : res.isImage ? '图片过大' : '文件过大';
    metaEl.textContent = `${label} · ${formatSize(res.size)}`;
    if (codeWrap) codeWrap.style.display = 'none';
    setFileViewerActionAvailability({ readableText: false, isImage: false });
    if (noticeEl) {
      const detail = res.reason || '无法直接以纯文本形式预览';
      noticeEl.style.display = 'flex';
      noticeEl.innerHTML = `<span class="notice-badge">${escapeHtml(label)}</span><span class="notice-text">${escapeHtml(detail)}</span>`;
    }
    return;
  }

  setFileViewerActionAvailability({ readableText: true, isImage: false });

  if (res.isSvg && res.dataUrl && imgWrap) {
    imgWrap.style.display = 'flex';
    imgWrap.innerHTML = `<img src="${escapeHtml(res.dataUrl)}" alt="${escapeHtml(relPath)}" style="max-height:140px;" />`;
  }

  activePreviewContent = res.content;
  metaEl.textContent = `${res.lines ?? 0} 行 · ${formatSize(res.size)}`;
  renderCodeWithLineNumbers(activePreviewContent, codeEl);
}

function closeFileViewer() {
  filePreviewSeq += 1;
  const modal = $('#modal-file-viewer');
  if (modal) modal.style.display = 'none';
  activePreviewFile = null;
  activePreviewPathBase = 'workspace';
  activePreviewContent = '';
  activePreviewUnreadable = false;
}

async function refreshActiveFilePreviewSilent() {
  const modal = $('#modal-file-viewer');
  if (!activePreviewFile || !modal || modal.style.display === 'none') return;
  const relPath = activePreviewFile;
  const pathBase = activePreviewPathBase;
  const reqId = filePreviewSeq;
  const codeWrap = $('#preview-code-container');
  const codeEl = $('#preview-code-content');
  const metaEl = $('#preview-file-meta');
  const imgWrap = $('#preview-image-wrap');
  const prevScroll = codeWrap ? codeWrap.scrollTop : 0;

  const res = await api('/api/files/read', { relativePath: relPath, pathBase });
  if (reqId !== filePreviewSeq || activePreviewFile !== relPath || modal.style.display === 'none') return;
  if (!res.ok) return;

  if (res.isImage && res.dataUrl) {
    if (metaEl) metaEl.textContent = `IMAGE · ${formatSize(res.size)}`;
    if (imgWrap) {
      imgWrap.innerHTML = `<img src="${escapeHtml(res.dataUrl)}" alt="${escapeHtml(relPath)}" /><span class="code-pill">${escapeHtml(res.mimeType || 'image')} · ${formatSize(res.size)}</span>`;
    }
    return;
  }

  if (res.isBinary || res.tooLarge || res.content == null) return;
  if (res.content === activePreviewContent) return;

  activePreviewContent = res.content;
  if (metaEl) metaEl.textContent = `${res.lines ?? 0} 行 · ${formatSize(res.size)}`;
  if (res.isSvg && res.dataUrl && imgWrap) {
    imgWrap.innerHTML = `<img src="${escapeHtml(res.dataUrl)}" alt="${escapeHtml(relPath)}" style="max-height:140px;" />`;
  }
  if (codeEl) renderCodeWithLineNumbers(activePreviewContent, codeEl);
  if (codeWrap) codeWrap.scrollTop = prevScroll;
}

// ---------------------------------------------------------------------------
// Git Operations & UI Updates
// ---------------------------------------------------------------------------
function updateHeaderBranchPill() {
  const pill = $('#header-branch-pill');
  const textEl = $('#header-branch-text');
  const dotEl = $('#header-branch-dot');
  if (!pill || !textEl) return;

  if (!gitInfo.isGit) {
    pill.style.display = 'none';
    return;
  }

  pill.style.display = 'inline-flex';
  textEl.textContent = gitInfo.branch || 'HEAD';
  const conflictCount = gitChanges.conflicts?.length || 0;
  const totalChanges = gitChanges.totalChanges || 0;
  if (dotEl) {
    dotEl.className = `status-dot${conflictCount > 0 ? ' conflict' : totalChanges > 0 ? ' dirty' : ''}`;
  }
  pill.title = `当前分支: ${gitInfo.branch}${totalChanges > 0 ? ` (${totalChanges} 项未提交变更)` : ' (工作区干净)'} — 点击切换至源代码管理`;
}

function updateCommitCharCounter() {
  const counter = $('#commit-char-counter');
  const input = $('#commit-msg-input');
  if (!counter || !input) return;
  const firstLine = (input.value || '').split(/\r?\n/)[0] || '';
  const len = firstLine.length;
  counter.textContent = `${len}/72`;
  counter.className = `commit-char-counter${len > 72 ? ' is-over' : len > 50 ? ' is-warn' : ''}`;
}

function updateCommitButtonLabel() {
  const lbl = $('#btn-git-commit-label');
  if (!lbl) return;
  const amend = !!$('#chk-commit-amend')?.checked;
  const stagedCount = gitChanges.staged?.length || 0;
  const workingCount = (gitChanges.unstaged?.length || 0) + (gitChanges.untracked?.length || 0);

  if (amend) {
    lbl.textContent = '修正提交';
  } else if (stagedCount > 0) {
    lbl.textContent = `提交暂存 (${stagedCount})`;
  } else if (workingCount > 0) {
    lbl.textContent = `全部提交 (${workingCount})`;
  } else {
    lbl.textContent = '提交更改';
  }
}

async function loadGitData() {
  const epoch = workspaceEpoch;
  const infoRes = await api('/api/git/info');
  if (epoch !== workspaceEpoch) return;

  const errorCard = $('#git-error-card');
  const errorMsgEl = $('#git-error-msg');
  const notRepoCard = $('#git-not-repo');
  const gitContent = $('#git-content');

  // Strictly separate real API / Git environment failures from "Not a Git repo"
  if (!infoRes.ok) {
    gitInfo = {
      isGit: false, branch: '', detached: false, isUnborn: false,
      upstream: '', ahead: 0, behind: 0, stashCount: 0, remotes: [], gitRoot: '', wsPrefix: '', lastCommitMessage: '',
    };
    gitChanges = { conflicts: [], staged: [], unstaged: [], untracked: [], totalChanges: 0 };
    rebuildGitFileStatusMap();
    updateHeaderBranchPill();
    if (errorCard) errorCard.style.display = 'flex';
    if (errorMsgEl) errorMsgEl.textContent = infoRes.error || '无法连接 Git 服务，请检查 Git 安装与目录权限。';
    if (notRepoCard) notRepoCard.style.display = 'none';
    if (gitContent) gitContent.style.display = 'none';
    $('#git-change-count').style.display = 'none';
    return;
  }

  if (errorCard) errorCard.style.display = 'none';

  if (!infoRes.isGit) {
    gitInfo = {
      isGit: false, branch: '', detached: false, isUnborn: false,
      upstream: '', ahead: 0, behind: 0, stashCount: 0, remotes: [], gitRoot: '', wsPrefix: '', lastCommitMessage: '',
    };
    gitChanges = { conflicts: [], staged: [], unstaged: [], untracked: [], totalChanges: 0 };
    rebuildGitFileStatusMap();
    updateHeaderBranchPill();
    if (notRepoCard) notRepoCard.style.display = 'flex';
    if (gitContent) gitContent.style.display = 'none';
    $('#git-change-count').style.display = 'none';
    return;
  }

  gitInfo = {
    isGit: true,
    branch: infoRes.branch,
    detached: !!infoRes.detached,
    isUnborn: !!infoRes.isUnborn,
    upstream: infoRes.upstream || '',
    ahead: infoRes.ahead || 0,
    behind: infoRes.behind || 0,
    stashCount: infoRes.stashCount || 0,
    remotes: infoRes.remotes || [],
    gitRoot: infoRes.gitRoot || '',
    wsPrefix: infoRes.wsPrefix || '',
    lastCommitMessage: infoRes.lastCommitMessage || '',
  };

  if (infoRes.repoState) {
    repoState = infoRes.repoState;
    updateRepoStateBanners();
  }

  const pullBadge = $('#pull-count-badge');
  if (pullBadge) {
    pullBadge.textContent = `↓${gitInfo.behind}`;
    pullBadge.style.display = gitInfo.behind > 0 ? 'inline-block' : 'none';
  }
  const pushBadge = $('#push-count-badge');
  if (pushBadge) {
    pushBadge.textContent = `↑${gitInfo.ahead}`;
    pushBadge.style.display = gitInfo.ahead > 0 ? 'inline-block' : 'none';
  }
  const stashBadge = $('#stash-count-badge');
  if (stashBadge) {
    stashBadge.textContent = gitInfo.stashCount;
    stashBadge.style.display = gitInfo.stashCount > 0 ? 'inline-block' : 'none';
  }

  if (notRepoCard) notRepoCard.style.display = 'none';
  if (gitContent) gitContent.style.display = '';
  updateHeaderBranchPill();

  const tasks = [loadGitBranches(), loadGitStatus(), loadGitCommits(true)];
  if (stashDrawerOpen) tasks.push(loadGitStashes());
  await Promise.all(tasks);
}

async function loadGitBranches() {
  const epoch = workspaceEpoch;
  const res = await api('/api/git/branches');
  if (epoch !== workspaceEpoch) return;

  if (!res.ok) {
    const listEl = $('#branch-list');
    if (listEl) listEl.innerHTML = `<div class="empty-box">获取分支失败: ${escapeHtml(res.error || '未知错误')}</div>`;
    return;
  }

  if (res.repoState) {
    repoState = res.repoState;
    updateRepoStateBanners();
  }

  gitBranchesData = {
    current: res.current || 'HEAD',
    detached: !!res.detached,
    branches: res.branches || [],
    localBranches: res.localBranches || [],
    remoteBranches: res.remoteBranches || [],
    remotes: res.remotes || [],
  };

  const totalCount = gitBranchesData.branches.length;
  const localCount = gitBranchesData.localBranches.length;
  const remoteCount = gitBranchesData.remoteBranches.length;

  if ($('#badge-branch-counts')) {
    $('#badge-branch-counts').textContent = `本地 ${localCount} · 远端 ${remoteCount}`;
  }
  if ($('#count-branch-all')) $('#count-branch-all').textContent = totalCount;
  if ($('#count-branch-local')) $('#count-branch-local').textContent = localCount;
  if ($('#count-branch-remote')) $('#count-branch-remote').textContent = remoteCount;

  if ($('#current-branch-display')) {
    $('#current-branch-display').textContent = gitBranchesData.current;
  }
  if ($('#foot-branch-name')) {
    $('#foot-branch-name').textContent = gitBranchesData.current;
  }

  const activeBranch = gitBranchesData.branches.find((b) => b.isCurrent || b.name === gitBranchesData.current);
  const syncPill = $('#git-sync-pill');
  const subEl = $('#current-branch-commit-info');

  if (activeBranch) {
    if (syncPill) {
      if (activeBranch.upstream) {
        if (activeBranch.gone) {
          syncPill.textContent = '上游已删';
          syncPill.className = 'tag-badge badge-gone';
        } else if (activeBranch.ahead === 0 && activeBranch.behind === 0) {
          syncPill.textContent = '✓ 已同步';
          syncPill.className = 'tag-badge status-badge-curr';
        } else {
          syncPill.textContent = `↑${activeBranch.ahead} ↓${activeBranch.behind}`;
          syncPill.className = activeBranch.behind > 0 ? 'tag-badge badge-behind' : 'tag-badge badge-ahead';
        }
        syncPill.title = `跟踪上游: ${activeBranch.upstream} (领先 ${activeBranch.ahead} / 落后 ${activeBranch.behind})`;
      } else {
        syncPill.textContent = '本地分支';
        syncPill.className = 'tag-badge status-badge-curr';
        syncPill.title = '未关联远端上游分支';
      }
    }

    if (subEl) {
      if (activeBranch.lastCommit && activeBranch.lastCommit.shortHash) {
        subEl.innerHTML = `<span class="branch-commit-hash">${escapeHtml(activeBranch.lastCommit.shortHash)}</span> ${escapeHtml(activeBranch.lastCommit.subject || '')} · <span class="branch-commit-time">${escapeHtml(activeBranch.lastCommit.relativeDate || '')}</span>`;
      } else {
        subEl.textContent = '暂无提交信息';
      }
    }
  } else {
    if (syncPill) {
      syncPill.textContent = gitBranchesData.detached || gitInfo.detached ? 'Detached HEAD' : gitInfo.isUnborn ? '未提交' : '本地分支';
      syncPill.className = gitBranchesData.detached || gitInfo.detached ? 'tag-badge badge-behind' : 'tag-badge status-badge-curr';
      syncPill.title = gitBranchesData.detached || gitInfo.detached ? '当前处于游离 HEAD 状态' : '尚未进行首次提交';
    }
    if (subEl) {
      subEl.textContent = gitBranchesData.detached || gitInfo.detached
        ? '处于游离 HEAD，建议检出分支或基于此新建分支'
        : '暂无提交记录 (尚未进行首次提交)';
    }
  }

  const select = $('#branch-select');
  if (select) {
    select.innerHTML = '';
    const hasCurrentLocal = gitBranchesData.localBranches.some((b) => b.isCurrent);
    if (!hasCurrentLocal) {
      const placeholderOpt = document.createElement('option');
      placeholderOpt.value = '';
      placeholderOpt.disabled = true;
      placeholderOpt.selected = true;
      placeholderOpt.textContent = gitBranchesData.detached || gitInfo.detached
        ? `● ${gitBranchesData.current} (游离 HEAD)`
        : `● ${gitBranchesData.current} (无提交)`;
      select.appendChild(placeholderOpt);
    }
    for (const b of gitBranchesData.localBranches) {
      const opt = document.createElement('option');
      opt.value = b.name;
      opt.textContent = (b.isCurrent ? '● ' : '  ') + b.name;
      if (b.isCurrent) opt.selected = true;
      select.appendChild(opt);
    }
    if (gitBranchesData.remoteBranches.length > 0) {
      const grp = document.createElement('optgroup');
      grp.label = '── 远端分支 ──';
      for (const b of gitBranchesData.remoteBranches) {
        const opt = document.createElement('option');
        opt.value = b.name;
        opt.textContent = `  ${b.name}`;
        opt.setAttribute('data-remote', 'true');
        grp.appendChild(opt);
      }
      select.appendChild(grp);
    }
  }

  renderBranchList();
}

function renderBranchList() {
  const listEl = $('#branch-list');
  if (!listEl) return;

  let list = gitBranchesData.branches;
  if (branchFilterTab === 'local') {
    list = gitBranchesData.localBranches;
  } else if (branchFilterTab === 'remote') {
    list = gitBranchesData.remoteBranches;
  }

  const q = branchSearchText.toLowerCase();
  if (q) {
    list = list.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.lastCommit?.subject?.toLowerCase().includes(q) ||
        b.lastCommit?.author?.toLowerCase().includes(q)
    );
  }

  if (list.length === 0) {
    listEl.innerHTML = `<div class="empty-box">${q ? '未找到匹配的分支' : '暂无分支记录'}</div>`;
    return;
  }

  listEl.innerHTML = list
    .map((b) => {
      const isCurrent = b.isCurrent || b.name === gitBranchesData.current;
      const isRemote = b.isRemote;
      const icon = isRemote ? ICONS.remote : ICONS.branch;
      const iconClass = isRemote ? 'branch-icon-box is-remote' : 'branch-icon-box';

      let badgesHtml = '';
      if (isCurrent) badgesHtml += `<span class="tag-badge status-badge-curr">● HEAD</span>`;
      if (isRemote) badgesHtml += `<span class="badge-remote-tag">REMOTE</span>`;
      if (b.gone) badgesHtml += `<span class="badge-gone" title="远程跟踪分支已被删除">GONE</span>`;
      if (b.upstream) badgesHtml += `<span class="code-pill" title="上游: ${escapeHtml(b.upstream)}">↳ ${escapeHtml(b.upstream)}</span>`;
      if (b.ahead > 0) badgesHtml += `<span class="badge-ahead" title="领先上游 ${b.ahead} 个提交">↑${b.ahead}</span>`;
      if (b.behind > 0) badgesHtml += `<span class="badge-behind" title="落后上游 ${b.behind} 个提交">↓${b.behind}</span>`;

      let subHtml = '';
      if (b.lastCommit && b.lastCommit.shortHash) {
        subHtml = `
          <div class="branch-item-sub">
            <span class="branch-commit-hash">${escapeHtml(b.lastCommit.shortHash)}</span>
            <span class="branch-commit-msg" title="${escapeHtml(b.lastCommit.subject || '')}">${highlightMatch(b.lastCommit.subject || '', branchSearchText)}</span>
            <span class="branch-commit-time">${escapeHtml(b.lastCommit.relativeDate || '')}</span>
          </div>
        `;
      }

      const actionsHtml = `
        <div class="branch-item-actions">
          ${
            !isCurrent
              ? `
                <button type="button" class="mini-btn branch-act-btn branch-act-checkout" data-branch-act="checkout" data-branch="${escapeHtml(b.name)}" data-remote="${isRemote}" title="检出切换到此分支">检出</button>
                <button type="button" class="mini-btn branch-act-btn" data-branch-act="merge" data-branch="${escapeHtml(b.name)}" title="合并此分支到当前 ${escapeHtml(gitBranchesData.current)}">合并</button>
                <button type="button" class="mini-btn branch-act-btn" data-branch-act="rebase" data-branch="${escapeHtml(b.name)}" title="将当前分支变基到此分支">变基</button>
                <button type="button" class="mini-btn branch-act-btn" data-branch-act="diff" data-branch="${escapeHtml(b.name)}" title="对比此分支与 HEAD 差异">对比</button>
              `
              : `<span class="code-pill">当前所在分支</span>`
          }
          <button type="button" class="mini-icon-btn" data-branch-act="more" data-branch="${escapeHtml(b.name)}" data-remote="${isRemote}" title="更多操作" aria-label="分支更多操作">
            ${ICONS.more}
          </button>
        </div>
      `;

      return `
        <div class="branch-card-item ${isCurrent ? 'is-current' : ''}" data-branch="${escapeHtml(b.name)}" data-remote="${isRemote}">
          <div class="branch-item-top">
            <div class="branch-item-left">
              <span class="${iconClass}">${icon}</span>
              <strong class="branch-name" title="${escapeHtml(b.name)}">${highlightMatch(b.name, branchSearchText)}</strong>
              <div class="branch-item-badges">${badgesHtml}</div>
            </div>
          </div>
          ${subHtml}
          ${actionsHtml}
        </div>
      `;
    })
    .join('');
}

function setupBranchListDelegation() {
  const listEl = $('#branch-list');
  if (!listEl) return;

  listEl.addEventListener('click', (e) => {
    const actBtn = e.target.closest('[data-branch-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.getAttribute('data-branch-act');
      const branch = actBtn.getAttribute('data-branch');
      const isRemote = actBtn.getAttribute('data-remote') === 'true';
      if (act === 'checkout') handleCheckoutBranch(branch, isRemote);
      else if (act === 'merge') openMergeBranchModal(branch);
      else if (act === 'rebase') openRebaseBranchModal(branch);
      else if (act === 'diff') openBranchDiffViewer(branch);
      else if (act === 'more') {
        const rect = actBtn.getBoundingClientRect();
        showBranchContextMenu(rect.left, rect.bottom + 4, branch, isRemote);
      }
      return;
    }

    const card = e.target.closest('.branch-card-item');
    if (!card) return;
    const branchName = card.getAttribute('data-branch');
    if (branchName && branchName !== gitBranchesData.current) {
      openBranchDiffViewer(branchName);
    }
  });

  listEl.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.branch-card-item');
    if (!card) return;
    e.preventDefault();
    e.stopPropagation();
    hideContextMenu();
    card.classList.add('context-selected');
    const branchName = card.getAttribute('data-branch');
    const isRemote = card.getAttribute('data-remote') === 'true';
    showBranchContextMenu(e.clientX, e.clientY, branchName, isRemote);
  });
}

function showBranchContextMenu(x, y, branchName, isRemote) {
  const isCurrent = branchName === gitBranchesData.current;
  const items = [];

  if (!isCurrent) {
    items.push(
      { id: 'co', icon: ICONS.branch, label: `检出并切换至 "${branchName}"`, handler: () => handleCheckoutBranch(branchName, isRemote) },
      { id: 'diff', icon: ICONS.diff, label: `与当前分支 (${gitBranchesData.current}) 对比差异`, handler: () => openBranchDiffViewer(branchName) },
      { id: 'merge', icon: ICONS.merge, label: `合并 "${branchName}" 到当前分支`, handler: () => openMergeBranchModal(branchName) },
      { id: 'rebase', icon: ICONS.rebase, label: `将当前分支变基到 "${branchName}"`, handler: () => openRebaseBranchModal(branchName) },
      { type: 'divider' }
    );
  }

  items.push({ id: 'new-from', icon: ICONS.plus, label: `基于 "${branchName}" 新建分支...`, handler: () => openCreateBranchModal(branchName) });

  if (!isRemote) {
    items.push(
      { id: 'rename', icon: ICONS.rename, label: `重命名分支 "${branchName}"...`, handler: () => handleRenameBranch(branchName) },
      { id: 'push', icon: ICONS.push, label: '推送分支到远端 (push -u)', handler: () => handlePushBranch(branchName) },
      {
        id: 'pull',
        icon: ICONS.pull,
        label: isCurrent ? '拉取此分支更新 (pull)' : '快进更新此分支 (fetch ff)',
        handler: () => handlePullBranch(branchName),
      }
    );
  }

  items.push(
    { type: 'divider' },
    { id: 'copy-name', icon: ICONS.copy, label: '复制分支名称', handler: () => copyText(branchName, `已复制分支名: ${branchName}`) }
  );

  if (!isCurrent) {
    items.push({
      id: 'del',
      icon: ICONS.trash,
      danger: true,
      label: isRemote ? `删除远程分支 "${branchName}"...` : `删除本地分支 "${branchName}"...`,
      handler: () => handleDeleteBranchWithConfirm(branchName, isRemote),
    });
  }

  showContextMenu(x, y, items);
}

async function handleCheckoutBranch(branch, isRemote = false) {
  if (!branch || branch === gitBranchesData.current) return;
  showToast(`正在切换至分支: ${branch}...`);
  const res = await api('/api/git/checkout', { branch, isRemote });
  if (res.ok) {
    const label = res.branch || branch;
    showToast(`✓ 已切换至分支: ${label}`, 'success');
    await refreshAll(true);
  } else {
    showToast(`切换分支失败: ${res.error}`, 'error');
    await loadGitBranches();
  }
}

// ---------------------------------------------------------------------------
// Stash Drawer
// ---------------------------------------------------------------------------
async function loadGitStashes() {
  const epoch = workspaceEpoch;
  const listEl = $('#stash-list');
  if (!listEl) return;
  const res = await api('/api/git/stash', { action: 'list' });
  if (epoch !== workspaceEpoch) return;
  if (!res.ok) {
    listEl.innerHTML = `<div class="empty-box">获取储藏列表失败: ${escapeHtml(res.error || '未知错误')}</div>`;
    return;
  }
  gitStashes = res.stashes || [];
  if (gitStashes.length === 0) {
    listEl.innerHTML = `<div class="empty-box">当前没有已储藏的记录 (Stash 为空)</div>`;
    return;
  }
  listEl.innerHTML = gitStashes
    .map(
      (s) => `
      <div class="stash-item" data-ref="${escapeHtml(s.ref)}">
        <span class="stash-ref">${escapeHtml(s.ref)}</span>
        <span class="stash-subject" title="${escapeHtml(s.subject)}">${escapeHtml(s.subject)}</span>
        <span class="stash-date">${escapeHtml(s.date)}</span>
        <div class="stash-actions">
          <button type="button" class="mini-icon-btn" data-stash-act="apply" data-ref="${escapeHtml(s.ref)}" title="应用储藏 (保留记录)">${ICONS.check}</button>
          <button type="button" class="mini-icon-btn" data-stash-act="pop" data-ref="${escapeHtml(s.ref)}" title="弹出储藏 (应用并删除)">${ICONS.undo}</button>
          <button type="button" class="mini-icon-btn danger-hover" data-stash-act="drop" data-ref="${escapeHtml(s.ref)}" title="删除此储藏">${ICONS.trash}</button>
        </div>
      </div>
    `
    )
    .join('');
}

function setupStashListDelegation() {
  const listEl = $('#stash-list');
  if (!listEl) return;

  listEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-stash-act]');
    if (!btn) return;
    const action = btn.getAttribute('data-stash-act');
    const ref = btn.getAttribute('data-ref');
    if (!ref) return;

    if (action === 'drop') {
      const ok = await showConfirmModal({
        title: '删除储藏',
        message: `确定要丢弃储藏 ${ref} 吗？此操作无法撤销。`,
        confirmText: '丢弃',
        danger: true,
      });
      if (!ok) return;
    }

    await withBusy(btn, async () => {
      const res = await api('/api/git/stash', { action, ref });
      if (res.ok) {
        const label = action === 'apply' ? '已应用储藏' : action === 'pop' ? '已弹出储藏' : '已删除储藏';
        showToast(`${label}: ${ref}`, 'success');
        await refreshAll(true);
      } else {
        showToast(`Stash ${action} 失败: ${res.error}`, 'error');
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Git Changes & Status
// ---------------------------------------------------------------------------
async function loadGitStatus() {
  const epoch = workspaceEpoch;
  const errBanner = $('#changes-error-banner');
  const res = await api('/api/git/status');
  if (epoch !== workspaceEpoch) return;

  if (!res.ok) {
    if (res.isGit === false) return;
    if (errBanner) {
      errBanner.style.display = 'flex';
      errBanner.innerHTML = `<span>读取更改失败: ${escapeHtml(res.error || '未知错误')}</span><button type="button" class="tiny-btn" id="btn-retry-status">重试</button>`;
      $('#btn-retry-status')?.addEventListener('click', () => loadGitStatus());
    }
    return;
  }

  if (errBanner) {
    errBanner.style.display = 'none';
    errBanner.innerHTML = '';
  }

  if (res.repoState) {
    repoState = res.repoState;
    updateRepoStateBanners();
  }

  gitChanges = {
    conflicts: res.conflicts || [],
    staged: res.staged || [],
    unstaged: res.unstaged || [],
    untracked: res.untracked || [],
    totalChanges: res.totalChanges || 0,
  };

  const totalCount = gitChanges.totalChanges;
  const tabBadge = $('#git-change-count');
  if (tabBadge) {
    tabBadge.textContent = totalCount;
    tabBadge.style.display = totalCount > 0 ? 'inline-block' : 'none';
  }
  if ($('#badge-total-changes')) $('#badge-total-changes').textContent = totalCount;

  const conflictGroup = $('#subgroup-conflicts');
  const conflictList = $('#list-conflicts');
  if (conflictGroup && conflictList) {
    if (gitChanges.conflicts.length > 0) {
      conflictGroup.style.display = 'flex';
      $('#count-conflicts').textContent = gitChanges.conflicts.length;
      conflictList.innerHTML = renderChangeItems(gitChanges.conflicts, 'conflict');
    } else {
      conflictGroup.style.display = 'none';
      conflictList.innerHTML = '';
    }
  }

  const stagedGroup = $('#subgroup-staged');
  const stagedList = $('#list-staged');
  if ($('#stat-staged-val')) $('#stat-staged-val').textContent = gitChanges.staged.length;

  if (gitChanges.staged.length > 0) {
    stagedGroup.style.display = 'flex';
    $('#count-staged').textContent = gitChanges.staged.length;
    stagedList.innerHTML = renderChangeItems(gitChanges.staged, 'staged');
  } else {
    stagedGroup.style.display = 'none';
    stagedList.innerHTML = '';
  }

  const unstagedList = $('#list-unstaged');
  const workingChanges = [...gitChanges.unstaged, ...gitChanges.untracked];
  $('#count-unstaged').textContent = workingChanges.length;
  if ($('#stat-unstaged-val')) $('#stat-unstaged-val').textContent = workingChanges.length;

  if (workingChanges.length > 0) {
    unstagedList.innerHTML = renderChangeItems(workingChanges, 'unstaged');
  } else {
    unstagedList.innerHTML = `<div class="empty-box">工作树无未暂存更改 (Working tree clean)</div>`;
  }

  rebuildGitFileStatusMap();
  updateHeaderBranchPill();
  updateCommitButtonLabel();
  if (fileTreeData.length > 0) {
    renderFileTree();
  }
}

function renderChangeItems(items, groupType) {
  const isStaged = groupType === 'staged';
  const isConflict = groupType === 'conflict';

  return items
    .map((item) => {
      const parts = item.path.split('/');
      const fileName = parts.pop();
      const dirName = parts.length > 0 ? `${parts.join('/')}/` : '';
      const isUntracked = item.status === 'U';
      const isDeleted = item.status === 'D';
      const fileIcon = getFileIcon(fileName);
      const hasStats = (item.additions != null && item.additions > 0) || (item.deletions != null && item.deletions > 0);
      const statsHtml = hasStats
        ? `<span class="diff-stat-group">
            ${item.additions ? `<span class="diff-stat-add">+${item.additions}</span>` : ''}
            ${item.deletions ? `<span class="diff-stat-del">-${item.deletions}</span>` : ''}
           </span>`
        : '';

      const actionButtons = isConflict
        ? `<button type="button" class="mini-icon-btn" data-change-act="stage" data-path="${escapeHtml(item.path)}" title="标记冲突已解决并暂存 (git add)">${ICONS.check}</button>`
        : isStaged
          ? `<button type="button" class="mini-icon-btn" data-change-act="unstage" data-path="${escapeHtml(item.path)}" title="取消暂存 (-)">${ICONS.minus}</button>`
          : `<button type="button" class="mini-icon-btn" data-change-act="stage" data-path="${escapeHtml(item.path)}" title="暂存更改 (+)">${ICONS.plus}</button>
             <button type="button" class="mini-icon-btn danger-hover" data-change-act="discard" data-path="${escapeHtml(item.path)}" data-untracked="${isUntracked}" title="放弃更改 (Discard)">${ICONS.undo}</button>`;

      return `
        <div class="change-item ${isConflict ? 'is-conflict' : ''}" data-path="${escapeHtml(item.path)}" data-status="${escapeHtml(item.status)}" data-staged="${isStaged}" data-untracked="${isUntracked}" data-conflict="${isConflict}">
          <span class="status-badge status-${escapeHtml(item.status)}" title="${isConflict ? `冲突 (${escapeHtml(item.code || 'UU')})` : escapeHtml(item.status)}">${escapeHtml(item.status)}</span>
          <span class="change-file-icon">${fileIcon.icon}</span>
          <span class="change-path" title="${escapeHtml(item.path)}">
            <span class="change-filename">${escapeHtml(fileName)}</span>
            ${dirName ? `<span class="change-dir">${escapeHtml(dirName)}</span>` : ''}
          </span>
          ${statsHtml}
          <div class="change-actions">
            ${actionButtons}
            ${!isDeleted ? `<button type="button" class="mini-icon-btn" data-change-act="open-agy" data-path="${escapeHtml(item.path)}" title="在 Antigravity 中打开">${ICONS.openExternal}</button>` : ''}
            <button type="button" class="mini-icon-btn" data-change-act="diff" data-path="${escapeHtml(item.path)}" data-status="${escapeHtml(item.status)}" data-staged="${isStaged}" title="查看对比 (Diff)">${ICONS.view}</button>
          </div>
        </div>
      `;
    })
    .join('');
}

async function stageFile(path) {
  const res = await api('/api/git/stage', { relativePath: path, pathBase: 'repo' });
  if (!res.ok) showToast(`暂存失败: ${res.error}`, 'error');
  await loadGitStatus();
}

async function unstageFile(path) {
  const res = await api('/api/git/unstage', { relativePath: path, pathBase: 'repo' });
  if (!res.ok) showToast(`取消暂存失败: ${res.error}`, 'error');
  await loadGitStatus();
}

async function discardFile(path, untracked) {
  const ok = await showConfirmModal({
    title: '放弃更改',
    message: `确定要放弃对 "${path}" 的修改吗？\n此操作无法撤销。`,
    confirmText: '放弃修改',
    danger: true,
  });
  if (!ok) return;
  const res = await api('/api/git/discard', { relativePath: path, pathBase: 'repo', untracked });
  if (!res.ok) {
    showToast(`放弃更改失败: ${res.error}`, 'error');
    return;
  }
  showToast(`已放弃更改: ${path.split('/').pop()}`, 'success');
  await Promise.all([loadGitStatus(), loadFileTree(true)]);
}

function setupChangesDelegation() {
  const body = $('#body-changes');
  if (!body) return;

  body.addEventListener('click', (e) => {
    const actBtn = e.target.closest('[data-change-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.getAttribute('data-change-act');
      const path = actBtn.getAttribute('data-path');
      const status = actBtn.getAttribute('data-status') || '';
      const isStaged = actBtn.getAttribute('data-staged') === 'true';
      const isUntracked = actBtn.getAttribute('data-untracked') === 'true';
      if (act === 'stage') withBusy(actBtn, () => stageFile(path));
      else if (act === 'unstage') withBusy(actBtn, () => unstageFile(path));
      else if (act === 'discard') discardFile(path, isUntracked);
      else if (act === 'open-agy') openInAgyHost(path, { pathBase: 'repo' });
      else if (act === 'diff') openDiffViewer({ path, pathBase: 'repo', staged: isStaged, status });
      return;
    }

    const item = e.target.closest('.change-item');
    if (!item) return;
    const path = item.getAttribute('data-path');
    const status = item.getAttribute('data-status') || '';
    const isStaged = item.getAttribute('data-staged') === 'true';
    openDiffViewer({ path, pathBase: 'repo', staged: isStaged, status });
  });

  body.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('.change-item');
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    hideContextMenu();
    item.classList.add('context-selected');

    const path = item.getAttribute('data-path');
    const status = item.getAttribute('data-status') || '';
    const isDeleted = status === 'D';
    const isStaged = item.getAttribute('data-staged') === 'true';
    const isUntracked = item.getAttribute('data-untracked') === 'true';
    const isConflict = item.getAttribute('data-conflict') === 'true';

    const items = [
      { id: 'open-diff', icon: ICONS.view, label: '打开差异对比 (Diff)', handler: () => openDiffViewer({ path, pathBase: 'repo', staged: isStaged, status }) },
    ];
    if (!isDeleted) {
      items.push(
        { id: 'open-agy', icon: ICONS.openExternal, label: '在 Antigravity 中打开原文件', handler: () => openInAgyHost(path, { pathBase: 'repo' }) },
        { id: 'open-file', icon: ICONS.view, label: '在面板内预览原文件', handler: () => openFileViewer(path, { pathBase: 'repo' }) }
      );
    }
    items.push({ type: 'divider' });

    if (isConflict) {
      items.push({ id: 'git-resolve', icon: ICONS.check, label: '标记冲突已解决并暂存', handler: () => stageFile(path) });
    } else if (isStaged) {
      items.push({ id: 'git-unstage', icon: ICONS.minus, label: '取消暂存更改 (-)', handler: () => unstageFile(path) });
    } else {
      items.push(
        { id: 'git-stage', icon: ICONS.plus, label: '暂存更改 (+)', handler: () => stageFile(path) },
        { id: 'git-discard', icon: ICONS.undo, label: '放弃更改 (Discard)', danger: true, handler: () => discardFile(path, isUntracked) }
      );
    }

    if (isUntracked) {
      items.push({
        id: 'git-ignore',
        icon: ICONS.git,
        label: '添加到 .gitignore',
        handler: async () => {
          const res = await api('/api/git/ignore', { relativePath: path, pathBase: 'repo' });
          if (res.ok) {
            showToast(res.alreadyExists ? `已在 .gitignore 中: ${path}` : `已添加到 .gitignore: ${path}`, 'success');
            await Promise.all([loadFileTree(true), loadGitStatus()]);
          } else {
            showToast(`写入 .gitignore 失败: ${res.error}`, 'error');
          }
        },
      });
    }

    items.push(
      { type: 'divider' },
      ...(!isDeleted
        ? [{ id: 'reveal', icon: ICONS.reveal, label: '在系统资源管理器中显示', handler: () => revealInExplorer(path, 'repo') }]
        : []),
      { id: 'copy-rel', icon: ICONS.copy, label: '复制相对路径', handler: () => copyText(path, `已复制: ${path}`) },
      { type: 'divider' },
      { id: 'send-diff-agent', icon: ICONS.agent, label: '发送 Diff 给 Agent Review', handler: () => sendChangeDiffToAgent(path, isStaged) }
    );

    showContextMenu(e.clientX, e.clientY, items);
  });
}

// ---------------------------------------------------------------------------
// Advanced Git Actions
// ---------------------------------------------------------------------------
async function handleGitCommit() {
  const input = $('#commit-msg-input');
  const amendChk = $('#chk-commit-amend');
  const commitBtn = $('#btn-git-commit');
  const message = input?.value.trim() || '';
  const amend = !!amendChk?.checked;

  if (!message) {
    showToast('请先输入 Commit 提交说明', 'error');
    input?.focus();
    return;
  }

  if ((gitChanges.conflicts?.length || 0) > 0) {
    showToast(`仍有 ${gitChanges.conflicts.length} 个未解决的合并冲突文件，请先解决并暂存`, 'error');
    return;
  }

  const stagedCount = gitChanges.staged?.length || 0;
  const unstagedCount = (gitChanges.unstaged?.length || 0) + (gitChanges.untracked?.length || 0);
  let stageAll = false;

  if (stagedCount === 0 && !amend) {
    if (unstagedCount === 0) {
      showToast('当前工作区没有可提交的更改');
      return;
    }
    const ok = await showConfirmModal({
      title: '自动暂存并提交',
      message: `当前暂存区为空，是否自动暂存全部 ${unstagedCount} 项更改并直接提交？`,
      confirmText: '全部暂存并提交',
    });
    if (!ok) return;
    stageAll = true;
  }

  await withBusy(commitBtn, async () => {
    const res = await api('/api/git/commit', { message, amend, stageAll });
    if (res.ok) {
      if (input) input.value = '';
      if (amendChk) amendChk.checked = false;
      updateCommitCharCounter();
      showToast('✓ 已成功提交代码更改', 'success');
      await refreshAll(true);
    } else {
      showToast(`提交失败: ${res.error}`, 'error');
    }
  });
}

async function handleAiGenerateCommitMsg() {
  const btn = $('#btn-ai-commit');
  const staged = gitChanges.staged || [];
  const working = [...(gitChanges.unstaged || []), ...(gitChanges.untracked || [])];
  const targetList = staged.length > 0 ? staged : working;

  if (targetList.length === 0) {
    showToast('当前没有代码改动可供生成说明');
    return;
  }

  const fileNames = targetList.map((it) => it.path.split('/').pop());
  const hasAdded = targetList.some((it) => it.status === 'A' || it.status === 'U');
  const onlyDocs = targetList.every((it) => /\.(md|txt)$/i.test(it.path));
  const onlyStyles = targetList.every((it) => /\.(css|scss|less)$/i.test(it.path));
  const prefix = onlyDocs ? 'docs' : onlyStyles ? 'style' : hasAdded ? 'feat' : 'refactor';

  const summaryFiles =
    fileNames.length <= 2 ? fileNames.join(', ') : `${fileNames.slice(0, 2).join(', ')} 等 ${fileNames.length} 个文件`;

  const draft = `${prefix}: 更新 ${summaryFiles}`;
  const input = $('#commit-msg-input');
  if (input && !input.value.trim()) {
    input.value = draft;
    updateCommitCharCounter();
    input.focus();
  }

  await withBusy(btn, async () => {
    const diffRes = await api('/api/git/diff', { staged: staged.length > 0 });
    const diffText = diffRes.ok && diffRes.diff ? diffRes.diff : '';
    if (diffText && window.sidecar && window.sidecar.agent) {
      const truncated = diffText.length > 5000 ? `${diffText.slice(0, 5000)}\n...[已截断]` : diffText;
      const prompt = `请根据以下 Git Diff 为我生成一条简洁规范的 Conventional Commits 提交说明（中文）：\n\`\`\`diff\n${truncated}\n\`\`\``;
      window.sidecar.agent.sendMessage(prompt);
      showToast('已填入草稿并请求 Agent 生成详细 Commit Message', 'success');
    } else {
      showToast('已根据改动文件自动生成提交说明草稿', 'success');
    }
  });
}

function openCreateBranchModal(defaultBase = '') {
  const modal = $('#modal-branch-create');
  const input = $('#input-new-branch-name');
  const select = $('#select-branch-base');
  const chk = $('#chk-branch-checkout');

  if (input) input.value = '';
  if (chk) chk.checked = true;

  if (select) {
    select.innerHTML = '';
    const headOpt = document.createElement('option');
    const safeHeadValue = gitBranchesData.detached || gitInfo.detached ? 'HEAD' : gitBranchesData.current;
    headOpt.value = safeHeadValue;
    headOpt.textContent = `当前检出: ${gitBranchesData.current} (HEAD)`;
    select.appendChild(headOpt);

    let matchedBase = !defaultBase || defaultBase === gitBranchesData.current || defaultBase === 'HEAD';

    if (gitBranchesData.localBranches.length > 0) {
      const localGrp = document.createElement('optgroup');
      localGrp.label = '── 本地分支 ──';
      for (const b of gitBranchesData.localBranches) {
        if (b.name === gitBranchesData.current) continue;
        const opt = document.createElement('option');
        opt.value = b.name;
        opt.textContent = b.name;
        if (defaultBase && defaultBase === b.name) {
          opt.selected = true;
          matchedBase = true;
        }
        localGrp.appendChild(opt);
      }
      if (localGrp.children.length > 0) select.appendChild(localGrp);
    }

    if (gitBranchesData.remoteBranches.length > 0) {
      const remoteGrp = document.createElement('optgroup');
      remoteGrp.label = '── 远端分支 ──';
      for (const b of gitBranchesData.remoteBranches) {
        const opt = document.createElement('option');
        opt.value = b.name;
        opt.textContent = b.name;
        if (defaultBase && defaultBase === b.name) {
          opt.selected = true;
          matchedBase = true;
        }
        remoteGrp.appendChild(opt);
      }
      if (remoteGrp.children.length > 0) select.appendChild(remoteGrp);
    }

    if (defaultBase && !matchedBase) {
      const customOpt = document.createElement('option');
      customOpt.value = defaultBase;
      customOpt.textContent = `提交起点: ${defaultBase.slice(0, 10)}`;
      customOpt.selected = true;
      select.insertBefore(customOpt, select.firstChild);
    }
  }

  if (modal) {
    modal.style.display = 'flex';
    setTimeout(() => input?.focus(), 40);
  }
}

function closeCreateBranchModal() {
  const modal = $('#modal-branch-create');
  if (modal) modal.style.display = 'none';
}

async function submitCreateBranch() {
  const name = $('#input-new-branch-name')?.value.trim();
  const startPoint = $('#select-branch-base')?.value.trim();
  const checkout = !!$('#chk-branch-checkout')?.checked;

  if (!name) {
    showToast('请输入新分支名称', 'error');
    $('#input-new-branch-name')?.focus();
    return;
  }

  closeCreateBranchModal();
  showToast(`正在创建分支 "${name}"...`);

  const res = await api('/api/git/branch-create', { name, startPoint, checkout });
  if (res.ok) {
    showToast(`✓ 已成功创建分支: ${name}`, 'success');
    await refreshAll(true);
  } else {
    showToast(`创建分支失败: ${res.error}`, 'error');
  }
}

function updateRepoStateBanners() {
  const rebaseBanner = $('#banner-rebase-active');
  const mergeBanner = $('#banner-merge-active');
  const cpBanner = $('#banner-cherrypick-active');
  if (rebaseBanner) rebaseBanner.style.display = repoState.isRebasing ? 'flex' : 'none';
  if (mergeBanner) mergeBanner.style.display = !repoState.isRebasing && repoState.isMerging ? 'flex' : 'none';
  if (cpBanner) cpBanner.style.display = !repoState.isRebasing && !repoState.isMerging && repoState.isCherryPicking ? 'flex' : 'none';
}

function openMergeBranchModal(sourceBranch) {
  currentMergeSource = sourceBranch;
  const modal = $('#modal-branch-merge');
  if ($('#merge-source-name')) $('#merge-source-name').textContent = sourceBranch;
  if ($('#merge-target-name')) $('#merge-target-name').textContent = gitBranchesData.current || 'HEAD';
  if ($('#input-merge-msg')) $('#input-merge-msg').value = '';
  if ($('#chk-merge-no-ff')) $('#chk-merge-no-ff').checked = false;
  if (modal) {
    modal.style.display = 'flex';
    setTimeout(() => $('#btn-confirm-branch-merge')?.focus(), 40);
  }
}

function closeMergeBranchModal() {
  const modal = $('#modal-branch-merge');
  if (modal) modal.style.display = 'none';
  currentMergeSource = '';
}

async function submitMergeBranch() {
  if (!currentMergeSource) return;
  const source = currentMergeSource;
  const noFf = !!$('#chk-merge-no-ff')?.checked;
  const message = $('#input-merge-msg')?.value.trim();

  closeMergeBranchModal();
  showToast(`正在合并分支 "${source}" 到 "${gitBranchesData.current}"...`);

  const res = await api('/api/git/branch-merge', { branch: source, noFf, message });
  if (res.ok) {
    showToast(`✓ 已成功合并分支: ${source}`, 'success');
  } else if (res.conflict) {
    showToast('合并产生冲突！请解决冲突文件并提交，或点击“中止合并”。', 'error', 6000);
  } else {
    showToast(`合并失败: ${res.error}`, 'error');
  }
  await refreshAll(true);
}

function openRebaseBranchModal(upstreamBranch) {
  currentRebaseUpstream = upstreamBranch;
  const modal = $('#modal-branch-rebase');
  if ($('#rebase-current-name')) $('#rebase-current-name').textContent = gitBranchesData.current || 'HEAD';
  if ($('#rebase-upstream-name')) $('#rebase-upstream-name').textContent = upstreamBranch;
  if ($('#chk-rebase-autostash')) $('#chk-rebase-autostash').checked = true;
  if (modal) {
    modal.style.display = 'flex';
    setTimeout(() => $('#btn-confirm-branch-rebase')?.focus(), 40);
  }
}

function closeRebaseBranchModal() {
  const modal = $('#modal-branch-rebase');
  if (modal) modal.style.display = 'none';
  currentRebaseUpstream = '';
}

async function submitRebaseBranch() {
  if (!currentRebaseUpstream) return;
  const upstream = currentRebaseUpstream;
  const autostash = !!$('#chk-rebase-autostash')?.checked;

  closeRebaseBranchModal();
  showToast(`正在将 "${gitBranchesData.current}" 变基到 "${upstream}"...`);

  const res = await api('/api/git/branch-rebase', { upstream, autostash });
  if (res.ok) {
    showToast(`✓ 已成功变基到分支: ${upstream}`, 'success');
  } else if (res.conflict) {
    showToast('变基产生冲突！解决并暂存后点击“继续”，或选择“跳过 / 中止”。', 'error', 6000);
  } else {
    showToast(`变基失败: ${res.error}`, 'error');
  }
  await refreshAll(true);
}

async function handleRebaseContinue() {
  await withBusy($('#btn-rebase-continue'), async () => {
    showToast('正在继续执行变基...');
    const res = await api('/api/git/rebase-continue');
    if (res.ok) showToast('✓ 变基已成功完成！', 'success');
    else showToast(res.conflict ? '仍存在未解决冲突，请暂存已解决文件后再试' : `继续变基失败: ${res.error}`, 'error');
    await refreshAll(true);
  });
}

async function handleRebaseSkip() {
  const ok = await showConfirmModal({
    title: '跳过冲突提交',
    message: '确定要跳过当前存在冲突的提交吗 (git rebase --skip)？\n跳过将丢弃当前冲突提交中的修改！',
    confirmText: '跳过提交',
    danger: true,
  });
  if (!ok) return;

  await withBusy($('#btn-rebase-skip'), async () => {
    const res = await api('/api/git/rebase-skip');
    if (res.ok) showToast('✓ 已跳过冲突提交并继续变基', 'success');
    else showToast(`跳过失败: ${res.error}`, 'error');
    await refreshAll(true);
  });
}

async function handleRebaseAbort() {
  const ok = await showConfirmModal({
    title: '中止变基',
    message: '确定要中止当前变基并恢复原状态吗 (git rebase --abort)？',
    confirmText: '中止变基',
    danger: true,
  });
  if (!ok) return;

  await withBusy($('#btn-rebase-abort'), async () => {
    const res = await api('/api/git/rebase-abort');
    if (res.ok) showToast('✓ 已中止变基并恢复原状态', 'success');
    else showToast(`中止变基失败: ${res.error}`, 'error');
    await refreshAll(true);
  });
}

async function handleMergeAbort() {
  const ok = await showConfirmModal({
    title: '中止合并',
    message: '确定要中止当前合并并恢复原分支状态吗 (git merge --abort)？',
    confirmText: '中止合并',
    danger: true,
  });
  if (!ok) return;

  await withBusy($('#btn-merge-abort'), async () => {
    const res = await api('/api/git/merge-abort');
    if (res.ok) showToast('✓ 已中止合并并恢复原状态', 'success');
    else showToast(`中止合并失败: ${res.error}`, 'error');
    await refreshAll(true);
  });
}

async function handleCherryPickAction(action, commitHash = '') {
  if (action === 'abort') {
    const ok = await showConfirmModal({
      title: '中止 Cherry-pick',
      message: '确定要中止当前 Cherry-pick 并恢复原状态吗？',
      confirmText: '中止',
      danger: true,
    });
    if (!ok) return;
  }
  const res = await api('/api/git/cherry-pick', { action, commitHash });
  if (res.ok) {
    showToast(action === 'abort' ? '✓ 已中止 Cherry-pick' : '✓ Cherry-pick 完成', 'success');
  } else if (res.conflict) {
    showToast('Cherry-pick 产生冲突，请解决并暂存后继续或中止', 'error', 5500);
  } else {
    showToast(`Cherry-pick 失败: ${res.error}`, 'error');
  }
  await refreshAll(true);
}

async function handlePullBranch(branch) {
  showToast(`正在同步分支 "${branch}" 最新更新...`);
  const res = await api('/api/git/branch-pull', { branch });
  if (res.ok) {
    showToast(res.fastForwarded ? `✓ 分支 "${branch}" 已快进更新` : `✓ 分支 "${branch}" 拉取完成`, 'success');
    await refreshAll(true);
  } else if (res.conflict) {
    showToast('拉取产生代码冲突！请在工作区解决冲突文件。', 'error', 5500);
    await refreshAll(true);
  } else {
    showToast(`更新分支失败: ${res.error}`, 'error');
  }
}

async function handleRenameBranch(oldName) {
  const newName = await showPromptModal({
    title: '重命名分支',
    desc: `请输入分支 "${oldName}" 的新名称：`,
    defaultValue: oldName,
  });
  if (!newName || newName === oldName) return;
  const res = await api('/api/git/branch-rename', { oldName, newName });
  if (res.ok) {
    showToast(`✓ 分支已重命名为: ${newName}`, 'success');
    await refreshAll(true);
  } else {
    showToast(`重命名失败: ${res.error}`, 'error');
  }
}

async function handleDeleteBranchWithConfirm(name, isRemote = false) {
  if (isRemote) {
    const ok = await showConfirmModal({
      title: '删除远程分支',
      message: `【警告】确定要删除远程分支 "${name}" 吗？\n此操作将直接从远程仓库中永久删除该分支！`,
      confirmText: '永久删除',
      danger: true,
    });
    if (!ok) return;
    showToast(`正在删除远程分支 "${name}"...`);
    const res = await api('/api/git/branch-delete', { name, isRemote: true });
    if (res.ok) {
      showToast(`✓ 已删除远程分支: ${name}`, 'success');
      await refreshAll(true);
    } else {
      showToast(`删除远程分支失败: ${res.error}`, 'error');
    }
    return;
  }

  if (name === gitBranchesData.current) {
    showToast('无法删除当前处于检出状态的分支，请先切换到其他分支。', 'error');
    return;
  }

  const ok = await showConfirmModal({
    title: '删除本地分支',
    message: `确定要删除本地分支 "${name}" 吗？`,
    confirmText: '删除分支',
    danger: true,
  });
  if (!ok) return;

  const res = await api('/api/git/branch-delete', { name, force: false });
  if (res.ok) {
    showToast(`✓ 已删除本地分支: ${name}`, 'success');
    await loadGitBranches();
  } else {
    const forceOk = await showConfirmModal({
      title: '强制删除分支',
      message: `${res.error}\n\n是否强制删除该分支 (git branch -D ${name})？`,
      confirmText: '强制删除 (-D)',
      danger: true,
    });
    if (!forceOk) return;
    const forceRes = await api('/api/git/branch-delete', { name, force: true });
    if (forceRes.ok) {
      showToast(`✓ 已强制删除本地分支: ${name}`, 'success');
      await loadGitBranches();
    } else {
      showToast(`强制删除失败: ${forceRes.error}`, 'error');
    }
  }
}

async function handlePushBranch(branch) {
  showToast(`正在推送分支 "${branch}" 至远端...`);
  const res = await api('/api/git/branch-push', { branch, setUpstream: true });
  if (res.ok) {
    showToast(`✓ 已推送分支 "${branch}" 并同步上游跟踪`, 'success');
    await refreshAll(true);
  } else {
    showToast(`推送分支失败: ${res.error}`, 'error');
  }
}

async function handleDiscardAll() {
  const unstagedCount = (gitChanges.unstaged?.length || 0) + (gitChanges.untracked?.length || 0);
  if (unstagedCount === 0) {
    showToast('当前没有未暂存的更改');
    return;
  }
  const ok = await showConfirmModal({
    title: '放弃全部未暂存更改',
    message: `确定要放弃全部 ${unstagedCount} 项未暂存更改及未跟踪文件吗？\n此操作无法撤销！`,
    confirmText: '放弃全部',
    danger: true,
  });
  if (!ok) return;

  await withBusy($('#btn-discard-all'), async () => {
    const res = await api('/api/git/discard-all');
    if (res.ok) {
      showToast('✓ 已放弃全部未暂存更改', 'success');
      await refreshAll(true);
    } else {
      showToast(`操作失败: ${res.error}`, 'error');
    }
  });
}

async function handleGitRemoteOp(opName, endpoint, btn) {
  await withBusy(btn, async () => {
    showToast(`正在执行 Git ${opName}...`);
    const res = await api(endpoint);
    if (res.ok) {
      showToast(`✓ Git ${opName} 完成`, 'success');
      await refreshAll(true);
    } else {
      showToast(`Git ${opName} 失败: ${res.error}`, 'error');
    }
  });
}

async function handleGitStashPush() {
  const totalChanges = gitChanges.totalChanges || 0;
  if (totalChanges === 0) {
    showToast('当前工作区没有可储藏的更改');
    return;
  }
  const message = await showPromptModal({
    title: '储藏工作区更改 (git stash)',
    desc: '输入储藏备注说明（留空将自动使用默认时间戳说明）：',
    defaultValue: `WIP on ${gitInfo.branch || 'HEAD'}`,
    allowEmpty: true,
  });
  if (message === null) return;

  await withBusy($('#btn-git-stash'), async () => {
    const res = await api('/api/git/stash', { action: 'push', message });
    if (res.ok) {
      showToast('✓ 已将当前更改存入 Stash', 'success');
      await refreshAll(true);
    } else {
      showToast(`Stash 失败: ${res.error}`, 'error');
    }
  });
}

async function handleGitStashPop() {
  if (!gitInfo.stashCount) {
    showToast('当前没有已储藏的记录 (Stash 为空)');
    return;
  }
  await withBusy($('#btn-git-stash-pop'), async () => {
    const res = await api('/api/git/stash', { action: 'pop' });
    if (res.ok) {
      showToast('✓ 已弹出最近一次 Stash 储藏', 'success');
      await refreshAll(true);
    } else {
      showToast(`Stash Pop 失败: ${res.error}`, 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// Commits Timeline (Backend Full-History Search + Exact Pagination)
// ---------------------------------------------------------------------------
async function loadGitCommits(reset = true) {
  const epoch = workspaceEpoch;
  const reqId = ++commitsReqSeq;
  const skip = reset ? 0 : gitCommits.length;
  const search = commitFilterText;

  const res = await api('/api/git/commits', {
    limit: COMMITS_PAGE_SIZE,
    skip,
    search: search || undefined,
  });
  if (epoch !== workspaceEpoch || reqId !== commitsReqSeq) return;

  if (!res.ok) {
    const listEl = $('#list-commits');
    if (listEl) {
      listEl.innerHTML = `<div class="empty-box">读取提交历史失败: ${escapeHtml(res.error || '未知错误')}</div>`;
    }
    return;
  }

  if (reset) {
    gitCommits = res.commits || [];
  } else {
    gitCommits = [...gitCommits, ...(res.commits || [])];
  }
  commitsHasMore = !!res.hasMore;
  commitsTotalMatched = typeof res.totalMatched === 'number' ? res.totalMatched : null;
  renderCommitsList();
}

function getCommitRefClass(refText) {
  if (refText.includes('HEAD')) return 'ref-head';
  if (refText.startsWith('tag:')) return 'ref-tag';
  if (refText.includes('/')) return 'ref-remote';
  return '';
}

function renderCommitsList() {
  const q = commitFilterText;
  const list = gitCommits;

  if ($('#badge-commits-count')) {
    $('#badge-commits-count').textContent =
      q && commitsTotalMatched != null ? `${list.length}/${commitsTotalMatched}` : list.length;
  }

  const listEl = $('#list-commits');
  const moreBtn = $('#btn-load-more-commits');
  if (moreBtn) {
    moreBtn.style.display = commitsHasMore ? 'inline-flex' : 'none';
  }

  if (list.length === 0) {
    listEl.innerHTML = `<div class="empty-box">${q ? `未找到匹配 "${escapeHtml(q)}" 的提交记录` : '暂无提交记录'}</div>`;
    return;
  }

  listEl.innerHTML = list
    .map((c) => {
      const refBadges = (c.refs || [])
        .slice(0, 3)
        .map((r) => {
          const cls = getCommitRefClass(r);
          const isTag = r.startsWith('tag:');
          const clean = r.replace('HEAD -> ', '').replace(/^tag:\s*/, '');
          return `<span class="commit-ref-pill ${cls}" title="${escapeHtml(r)}">${isTag ? ICONS.tag : ''}${escapeHtml(clean)}</span>`;
        })
        .join('');
      return `
        <div class="commit-item" data-hash="${escapeHtml(c.hash)}">
          <div class="commit-header">
            <span class="commit-hash">${highlightMatch(c.shortHash, commitFilterText)}</span>
            ${refBadges}
            <span class="commit-author">${highlightMatch(c.author, commitFilterText)}</span>
            <span class="commit-date" title="${escapeHtml(c.fullDate || '')}">${escapeHtml(c.relativeDate)}</span>
          </div>
          <div class="commit-subject" title="${escapeHtml(c.subject)}">${highlightMatch(c.subject, commitFilterText)}</div>
        </div>
      `;
    })
    .join('');
}

function setupCommitsDelegation() {
  const listEl = $('#list-commits');
  if (!listEl) return;

  listEl.addEventListener('click', (e) => {
    const item = e.target.closest('.commit-item');
    if (!item) return;
    openCommitDiffViewer(item.getAttribute('data-hash'));
  });

  listEl.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('.commit-item');
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    hideContextMenu();
    item.classList.add('context-selected');
    const hash = item.getAttribute('data-hash');
    const commit = gitCommits.find((c) => c.hash === hash);
    const subject = commit ? commit.subject : hash;

    showContextMenu(e.clientX, e.clientY, [
      { id: 'view-diff', icon: ICONS.view, label: '查看此提交 Diff 与改动文件', handler: () => openCommitDiffViewer(hash) },
      { type: 'divider' },
      { id: 'branch-from', icon: ICONS.branch, label: '基于此提交创建新分支...', handler: () => openCreateBranchModal(hash) },
      { id: 'cherry-pick', icon: ICONS.merge, label: 'Cherry-pick 到当前分支', handler: () => handleCherryPickAction('pick', hash) },
      { type: 'divider' },
      { id: 'copy-hash', icon: ICONS.hash, label: '复制 Commit Hash', handler: () => copyText(hash, `已复制 Hash: ${hash.slice(0, 7)}`) },
      { id: 'copy-msg', icon: ICONS.copy, label: '复制提交说明', handler: () => copyText(subject, '已复制提交说明') },
      { type: 'divider' },
      { id: 'send-agent', icon: ICONS.agent, label: '让 Agent 分析此提交', handler: () => sendCommitToAgentDirect(hash, subject) },
    ]);
  });
}

// ---------------------------------------------------------------------------
// Diff Viewer Modal (Request-Sequenced, Commit Metadata, Hunk Nav)
// ---------------------------------------------------------------------------
function updateDiffHunkNav(container) {
  const nav = $('#diff-hunk-nav');
  const counter = $('#diff-hunk-counter');
  diffHunkElements = container ? Array.from(container.querySelectorAll('.diff-line.diff-hunk')) : [];
  diffCurrentHunkIdx = -1;
  if (!nav || !counter) return;
  if (diffHunkElements.length > 0) {
    nav.style.display = 'inline-flex';
    counter.textContent = `0/${diffHunkElements.length}`;
  } else {
    nav.style.display = 'none';
    counter.textContent = '0/0';
  }
}

function jumpDiffHunk(delta) {
  if (diffHunkElements.length === 0) return;
  if (diffCurrentHunkIdx >= 0 && diffHunkElements[diffCurrentHunkIdx]) {
    diffHunkElements[diffCurrentHunkIdx].classList.remove('is-active-hunk');
  }
  if (diffCurrentHunkIdx < 0) {
    diffCurrentHunkIdx = delta > 0 ? 0 : diffHunkElements.length - 1;
  } else {
    diffCurrentHunkIdx = (diffCurrentHunkIdx + delta + diffHunkElements.length) % diffHunkElements.length;
  }
  const el = diffHunkElements[diffCurrentHunkIdx];
  if (el) {
    el.classList.add('is-active-hunk');
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  const counter = $('#diff-hunk-counter');
  if (counter) counter.textContent = `${diffCurrentHunkIdx + 1}/${diffHunkElements.length}`;
}

function resetDiffModalState() {
  const metaBar = $('#diff-commit-meta-bar');
  const filesBar = $('#diff-commit-files-bar');
  const branchBar = $('#diff-branch-summary-bar');
  const noticeBar = $('#diff-notice-banner');
  const mergeBtn = $('#btn-diff-merge-branch');
  const rebaseBtn = $('#btn-diff-rebase-branch');
  const openAgyBtn = $('#btn-diff-open-agy');
  const statsPill = $('#diff-stats-pill');

  if (metaBar) {
    metaBar.style.display = 'none';
    metaBar.innerHTML = '';
  }
  if (filesBar) {
    filesBar.style.display = 'none';
    filesBar.innerHTML = '';
    filesBar.onclick = null;
  }
  if (branchBar) {
    branchBar.style.display = 'none';
    branchBar.innerHTML = '';
  }
  if (noticeBar) {
    noticeBar.style.display = 'none';
    noticeBar.innerHTML = '';
  }
  if (mergeBtn) {
    mergeBtn.style.display = 'none';
    mergeBtn.onclick = null;
  }
  if (rebaseBtn) {
    rebaseBtn.style.display = 'none';
    rebaseBtn.onclick = null;
  }
  if (openAgyBtn) openAgyBtn.style.display = 'none';
  if (statsPill) {
    statsPill.style.display = 'none';
    statsPill.innerHTML = '';
  }
  updateDiffHunkNav(null);
}

async function openDiffViewer({ path, pathBase = 'repo', staged = false, status = '' }) {
  const reqId = ++diffReqSeq;
  resetDiffModalState();
  const modal = $('#modal-diff-viewer');
  const titleEl = $('#diff-file-path');
  const tagEl = $('#diff-status-tag');
  const openAgyBtn = $('#btn-diff-open-agy');
  const noticeBar = $('#diff-notice-banner');
  const container = $('#diff-code-container');

  tagEl.textContent = staged ? 'STAGED DIFF' : 'WORKING DIFF';
  titleEl.textContent = path;
  if (openAgyBtn) openAgyBtn.style.display = status === 'D' ? 'none' : 'inline-flex';
  container.innerHTML = '<div class="loading-state"><div class="spinner"></div><span>计算代码差异...</span></div>';
  modal.style.display = 'flex';

  const res = await api('/api/git/diff', { relativePath: path, pathBase, staged });
  if (reqId !== diffReqSeq || modal.style.display === 'none') return;

  if (!res.ok) {
    container.innerHTML = `<div class="empty-state"><p>无法生成 Diff: ${escapeHtml(res.error || '未知错误')}</p></div>`;
    return;
  }

  activeDiffTarget = {
    type: 'file',
    path,
    pathBase,
    staged,
    status,
    diffText: res.diff || '',
  };

  if (res.tooLarge && noticeBar) {
    noticeBar.style.display = 'flex';
    noticeBar.innerHTML = `<strong>文件过大</strong><span>${escapeHtml(res.reason || '未展开全文 Diff')}</span>`;
    container.innerHTML = '';
    updateDiffHunkNav(null);
    return;
  }

  renderUnifiedDiff(res.diff, container);
}

async function openCommitDiffViewer(commitHash, filterRelPath = '') {
  const reqId = ++diffReqSeq;
  resetDiffModalState();
  const modal = $('#modal-diff-viewer');
  const titleEl = $('#diff-file-path');
  const tagEl = $('#diff-status-tag');
  const metaBar = $('#diff-commit-meta-bar');
  const filesBar = $('#diff-commit-files-bar');
  const openAgyBtn = $('#btn-diff-open-agy');
  const container = $('#diff-code-container');

  const commit = gitCommits.find((c) => c.hash === commitHash);
  tagEl.textContent = `COMMIT ${commit ? commit.shortHash : commitHash.slice(0, 7)}`;
  titleEl.textContent = filterRelPath
    ? `${commit ? commit.subject : commitHash.slice(0, 7)} — ${filterRelPath}`
    : commit
      ? commit.subject
      : commitHash;
  if (openAgyBtn) openAgyBtn.style.display = filterRelPath ? 'inline-flex' : 'none';
  container.innerHTML = '<div class="loading-state"><div class="spinner"></div><span>获取提交 Diff...</span></div>';
  modal.style.display = 'flex';

  const [diffRes, detailRes] = await Promise.all([
    api('/api/git/diff', { commitHash, relativePath: filterRelPath || undefined }),
    !filterRelPath ? api('/api/git/commit-detail', { commitHash }) : Promise.resolve(null),
  ]);
  if (reqId !== diffReqSeq || modal.style.display === 'none') return;

  if (detailRes && detailRes.ok && detailRes.commit) {
    const c = detailRes.commit;
    if (metaBar) {
      metaBar.style.display = 'flex';
      metaBar.innerHTML = `
        <div class="commit-meta-row">
          <span class="code-pill" title="${escapeHtml(c.hash)}">${escapeHtml((c.hash || commitHash).slice(0, 10))}</span>
          <button type="button" class="tiny-btn" id="btn-diff-copy-hash">复制 Hash</button>
          <span><strong>${escapeHtml(c.author || '')}</strong>${c.email ? ` &lt;${escapeHtml(c.email)}&gt;` : ''}</span>
          <span title="${escapeHtml(c.fullDate || '')}">${escapeHtml(c.date || '')}</span>
        </div>
        ${c.body ? `<div class="commit-meta-body">${escapeHtml(c.body)}</div>` : ''}
      `;
      $('#btn-diff-copy-hash')?.addEventListener('click', () => copyText(c.hash || commitHash, '已复制 Commit Hash'));
    }

    if (c.files?.length > 0 && filesBar) {
      const files = c.files;
      filesBar.style.display = 'flex';
      const chips = [
        `<button type="button" class="commit-file-chip active" data-file="" data-status="">全部文件 (${files.length})</button>`,
        ...files.map((f) => {
          const shortName = f.path.split('/').pop();
          const stChar = (f.status || 'M')[0];
          return `<button type="button" class="commit-file-chip" data-file="${escapeHtml(f.path)}" data-status="${escapeHtml(stChar)}" title="${escapeHtml(f.path)}">
            <span class="tree-git-badge git-${escapeHtml(stChar)}">${escapeHtml(stChar)}</span>
            <span>${escapeHtml(shortName)}</span>
          </button>`;
        }),
      ];
      filesBar.innerHTML = chips.join('');
      filesBar.onclick = (e) => {
        const chip = e.target.closest('.commit-file-chip');
        if (!chip) return;
        filesBar.querySelectorAll('.commit-file-chip').forEach((ch) => ch.classList.remove('active'));
        chip.classList.add('active');
        const targetFile = chip.getAttribute('data-file') || '';
        const targetStatus = chip.getAttribute('data-status') || '';
        loadCommitFileDiffOnly(commitHash, targetFile, commit || c, targetStatus);
      };
    }
  }

  if (!diffRes.ok) {
    container.innerHTML = `<div class="empty-state"><p>获取失败: ${escapeHtml(diffRes.error || '未知错误')}</p></div>`;
    return;
  }

  activeDiffTarget = {
    type: 'commit',
    commitHash,
    path: filterRelPath || null,
    pathBase: 'repo',
    commitSubject: detailRes?.commit?.subject || commit?.subject || '',
    diffText: diffRes.diff || '',
  };

  renderUnifiedDiff(diffRes.diff, container);
}

async function loadCommitFileDiffOnly(commitHash, relPath, commit, status = '') {
  const reqId = ++diffReqSeq;
  const modal = $('#modal-diff-viewer');
  const titleEl = $('#diff-file-path');
  const openAgyBtn = $('#btn-diff-open-agy');
  const container = $('#diff-code-container');
  titleEl.textContent = relPath
    ? `${commit ? commit.subject : commitHash.slice(0, 7)} — ${relPath}`
    : commit
      ? commit.subject
      : commitHash;
  if (openAgyBtn) openAgyBtn.style.display = relPath && status !== 'D' ? 'inline-flex' : 'none';
  container.innerHTML = '<div class="loading-state"><div class="spinner"></div><span>加载文件 Diff...</span></div>';
  updateDiffHunkNav(null);

  const res = await api('/api/git/diff', { commitHash, relativePath: relPath || undefined });
  if (reqId !== diffReqSeq || modal.style.display === 'none') return;

  if (!res.ok) {
    container.innerHTML = `<div class="empty-state"><p>获取失败: ${escapeHtml(res.error || '未知错误')}</p></div>`;
    return;
  }
  activeDiffTarget = {
    type: 'commit',
    commitHash,
    path: relPath || null,
    pathBase: 'repo',
    commitSubject: commit?.subject || '',
    diffText: res.diff || '',
  };
  renderUnifiedDiff(res.diff, container);
}

async function openBranchDiffViewer(targetBranch, baseBranch = '') {
  const reqId = ++diffReqSeq;
  resetDiffModalState();
  const base = baseBranch || (gitBranchesData.detached || gitInfo.detached ? 'HEAD' : gitBranchesData.current) || 'HEAD';
  const modal = $('#modal-diff-viewer');
  const titleEl = $('#diff-file-path');
  const tagEl = $('#diff-status-tag');
  const branchBar = $('#diff-branch-summary-bar');
  const mergeBtn = $('#btn-diff-merge-branch');
  const rebaseBtn = $('#btn-diff-rebase-branch');
  const container = $('#diff-code-container');

  if (branchBar) {
    branchBar.style.display = 'flex';
    branchBar.innerHTML = '<div class="loading-state" style="padding:4px;"><div class="spinner"></div><span>获取分支差异与提交对比...</span></div>';
  }

  tagEl.textContent = 'BRANCH DIFF';
  titleEl.textContent = `${base} ⟷ ${targetBranch}`;

  if (mergeBtn && targetBranch !== base) {
    mergeBtn.style.display = 'inline-flex';
    mergeBtn.onclick = () => {
      closeDiffViewer();
      openMergeBranchModal(targetBranch);
    };
  }
  if (rebaseBtn && targetBranch !== base) {
    rebaseBtn.style.display = 'inline-flex';
    rebaseBtn.onclick = () => {
      closeDiffViewer();
      openRebaseBranchModal(targetBranch);
    };
  }

  container.innerHTML = '<div class="loading-state"><div class="spinner"></div><span>计算代码差异 (git diff)...</span></div>';
  modal.style.display = 'flex';

  const res = await api('/api/git/branch-diff', { targetBranch, baseBranch: base });
  if (reqId !== diffReqSeq || modal.style.display === 'none') return;

  if (!res.ok) {
    container.innerHTML = `<div class="empty-state"><p>对比失败: ${escapeHtml(res.error || '未知错误')}</p></div>`;
    if (branchBar) branchBar.style.display = 'none';
    return;
  }

  const ahead = res.aheadCount || 0;
  const behind = res.behindCount || 0;
  const aheadTip = (res.commitsTargetNotBase || []).map((c) => `${c.shortHash} ${c.subject}`).join('\n');
  const behindTip = (res.commitsBaseNotTarget || []).map((c) => `${c.shortHash} ${c.subject}`).join('\n');

  if (branchBar) {
    branchBar.innerHTML = `
      <div class="branch-diff-meta">
        <span>基准: <strong class="code-pill">${escapeHtml(res.base)}</strong></span>
        <span>对比: <strong class="code-pill">${escapeHtml(res.target)}</strong></span>
      </div>
      <div class="branch-diff-commits">
        ${ahead > 0 ? `<span class="badge-ahead" title="${escapeHtml(aheadTip || '目标分支新增提交')}">新提交 +${ahead}</span>` : '<span class="code-pill">无新提交</span>'}
        ${behind > 0 ? `<span class="badge-behind" title="${escapeHtml(behindTip || '落后基准分支提交')}">落后 -${behind}</span>` : ''}
      </div>
    `;
  }

  activeDiffTarget = {
    type: 'branch',
    targetBranch,
    baseBranch: base,
    diffText: res.diff || '',
  };

  if (!res.diff || !res.diff.trim()) {
    if (ahead > 0 || behind > 0) {
      const commitsHtml = (res.commitsTargetNotBase || [])
        .map(
          (c) => `
          <div class="commit-item">
            <div class="commit-header">
              <span class="commit-hash">${escapeHtml(c.shortHash)}</span>
              <span class="commit-author">${escapeHtml(c.author || '')}</span>
              <span class="commit-date">${escapeHtml(c.relativeDate || '')}</span>
            </div>
            <div class="commit-subject">${escapeHtml(c.subject || '')}</div>
          </div>`
        )
        .join('');

      container.innerHTML = `
        <div class="empty-state">
          <p style="font-weight: 600;">两分支间无代码内容差异（可能已快进或已合并）</p>
          <div style="text-align: left; width: 100%; max-width: 540px; margin-top: 6px;">
            <div style="font-size: 11.5px; font-weight: 700; margin-bottom: 6px; color: var(--text-secondary);">目标分支独有提交 (${ahead})：</div>
            <div class="commits-list">${commitsHtml || '<div class="code-pill">无</div>'}</div>
          </div>
        </div>
      `;
      updateDiffHunkNav(null);
      return;
    }
  }

  renderUnifiedDiff(res.diff, container);
}

function extractDiffHeaderFilename(line) {
  const rest = line.slice(11).trim();
  const quoted = rest.match(/^"a\/.+?"\s+"b\/(.+)"$/);
  if (quoted) return quoted[1];
  const idx = rest.lastIndexOf(' b/');
  if (idx !== -1) return rest.slice(idx + 3);
  return rest;
}

function renderUnifiedDiff(diffText, container, showAll = false) {
  const statsPill = $('#diff-stats-pill');

  if (!diffText || !diffText.trim()) {
    if (statsPill) statsPill.style.display = 'none';
    container.innerHTML = `<div class="empty-state"><p>该文件或提交没有代码差异内容</p></div>`;
    updateDiffHunkNav(null);
    return;
  }

  const lines = diffText.replace(/\r\n/g, '\n').split('\n');

  // Count +/- strictly inside diff hunks (never counting commit message bullet lines!)
  let totalAdd = 0;
  let totalDel = 0;
  let countInHunk = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      countInHunk = false;
    } else if (line.startsWith('@@')) {
      countInHunk = true;
    } else if (countInHunk) {
      if (line.startsWith('+') && !line.startsWith('+++')) totalAdd++;
      else if (line.startsWith('-') && !line.startsWith('---')) totalDel++;
    }
  }

  if (statsPill) {
    if (totalAdd > 0 || totalDel > 0) {
      statsPill.innerHTML = `<span class="diff-stat-add">+${totalAdd}</span><span class="diff-stat-del">-${totalDel}</span>`;
      statsPill.style.display = 'inline-flex';
    } else {
      statsPill.style.display = 'none';
    }
  }

  const truncated = !showAll && lines.length > DIFF_INITIAL_MAX_LINES;
  const renderLines = truncated ? lines.slice(0, DIFF_INITIAL_MAX_LINES) : lines;

  const html = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of renderLines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      const displayFile = extractDiffHeaderFilename(line);
      html.push(`<div class="diff-file-header">${getFileIcon(displayFile).icon}<span>${escapeHtml(displayFile)}</span></div>`);
      continue;
    }

    if (
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('Binary files')
    ) {
      html.push(`
        <div class="diff-line diff-meta">
          <span class="diff-ln"></span>
          <span class="diff-ln"></span>
          <span class="diff-gutter"></span>
          <span class="diff-content">${escapeHtml(line)}</span>
        </div>
      `);
      continue;
    }

    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldLine = parseInt(m[1], 10);
        newLine = parseInt(m[2], 10);
        inHunk = true;
      }
      html.push(`
        <div class="diff-line diff-hunk">
          <span class="diff-ln">⋯</span>
          <span class="diff-ln">⋯</span>
          <span class="diff-gutter" aria-hidden="true">⋮</span>
          <span class="diff-content">${escapeHtml(line)}</span>
        </div>
      `);
      continue;
    }

    if (inHunk && line.startsWith('+')) {
      html.push(`
        <div class="diff-line diff-add">
          <span class="diff-ln"></span>
          <span class="diff-ln">${newLine++}</span>
          <span class="diff-gutter">+</span>
          <span class="diff-content">${escapeHtml(line.slice(1))}</span>
        </div>
      `);
    } else if (inHunk && line.startsWith('-')) {
      html.push(`
        <div class="diff-line diff-del">
          <span class="diff-ln">${oldLine++}</span>
          <span class="diff-ln"></span>
          <span class="diff-gutter">-</span>
          <span class="diff-content">${escapeHtml(line.slice(1))}</span>
        </div>
      `);
    } else if (inHunk && (line.startsWith(' ') || line === '')) {
      const content = line.startsWith(' ') ? line.slice(1) : '';
      html.push(`
        <div class="diff-line">
          <span class="diff-ln">${oldLine++}</span>
          <span class="diff-ln">${newLine++}</span>
          <span class="diff-gutter"> </span>
          <span class="diff-content">${escapeHtml(content)}</span>
        </div>
      `);
    } else {
      html.push(`
        <div class="diff-line diff-meta">
          <span class="diff-ln"></span>
          <span class="diff-ln"></span>
          <span class="diff-gutter"></span>
          <span class="diff-content">${escapeHtml(line)}</span>
        </div>
      `);
    }
  }

  if (truncated) {
    html.push(`
      <div class="diff-truncate-bar">
        <span>Diff 共 ${lines.length} 行，已渲染前 ${DIFF_INITIAL_MAX_LINES} 行。</span>
        <button type="button" class="mini-btn" id="btn-diff-show-all">展开全部</button>
      </div>
    `);
  }

  container.innerHTML = html.join('');
  updateDiffHunkNav(container);

  if (truncated) {
    $('#btn-diff-show-all')?.addEventListener('click', () => renderUnifiedDiff(diffText, container, true));
  }
}

function closeDiffViewer() {
  diffReqSeq += 1;
  const modal = $('#modal-diff-viewer');
  if (modal) modal.style.display = 'none';
  activeDiffTarget = null;
  updateDiffHunkNav(null);
}

async function refreshActiveDiffSilent() {
  const modal = $('#modal-diff-viewer');
  if (!activeDiffTarget || activeDiffTarget.type !== 'file' || !modal || modal.style.display === 'none') return;
  const { path, pathBase, staged } = activeDiffTarget;
  const reqId = diffReqSeq;
  const container = $('#diff-code-container');
  if (!container) return;
  const prevScroll = container.scrollTop;

  const res = await api('/api/git/diff', { relativePath: path, pathBase, staged });
  if (reqId !== diffReqSeq || !activeDiffTarget || activeDiffTarget.type !== 'file' || activeDiffTarget.path !== path || modal.style.display === 'none') {
    return;
  }
  if (!res.ok || res.tooLarge) return;
  if (res.diff === activeDiffTarget.diffText) return;
  activeDiffTarget.diffText = res.diff || '';
  renderUnifiedDiff(res.diff, container);
  container.scrollTop = prevScroll;
}

// ---------------------------------------------------------------------------
// Agent Collaboration Interop
// ---------------------------------------------------------------------------
function sendFileToAgent() {
  if (!activePreviewFile || activePreviewUnreadable) {
    showToast('该文件不可作为文本发送给 Agent', 'error');
    return;
  }
  const content = activePreviewContent;
  const truncated = content.length > 5000 ? `${content.slice(0, 5000)}\n\n...[已截断过长内容]...` : content;
  const prompt = `请帮我查看并分析工作区文件 \`${activePreviewFile}\`：\n\`\`\`\n${truncated}\n\`\`\``;

  if (window.sidecar && window.sidecar.agent) {
    window.sidecar.agent.sendMessage(prompt);
    showToast('已将文件上下文发送给 Agent', 'success');
    closeFileViewer();
  } else {
    copyText(prompt, '已复制文件提示词到剪贴板');
  }
}

function sendDiffToAgent() {
  if (!activeDiffTarget || !activeDiffTarget.diffText) {
    showToast('没有可发送的 Diff 内容', 'error');
    return;
  }
  const diff = activeDiffTarget.diffText;
  const truncated = diff.length > 6000 ? `${diff.slice(0, 6000)}\n\n...[已截断过长 Diff]...` : diff;

  let prompt = '';
  if (activeDiffTarget.type === 'branch') {
    prompt = `请帮我 Review 分支 [${activeDiffTarget.targetBranch}] 与基准分支 [${activeDiffTarget.baseBranch}] 的代码差异对比：\n\`\`\`diff\n${truncated}\n\`\`\``;
  } else if (activeDiffTarget.type === 'commit') {
    prompt = `请帮我 Review Commit [${activeDiffTarget.commitHash.slice(0, 7)}] "${activeDiffTarget.commitSubject}" 的代码变更：\n\`\`\`diff\n${truncated}\n\`\`\``;
  } else {
    prompt = `请帮我 Review 文件 \`${activeDiffTarget.path}\` 的代码改动 (${activeDiffTarget.staged ? '暂存区' : '工作区'} Diff)：\n\`\`\`diff\n${truncated}\n\`\`\``;
  }

  if (window.sidecar && window.sidecar.agent) {
    window.sidecar.agent.sendMessage(prompt);
    showToast('已将 Diff 发送给 Agent 进行 Review', 'success');
    closeDiffViewer();
  } else {
    copyText(prompt, '已复制 Diff 提示词到剪贴板');
  }
}

// ---------------------------------------------------------------------------
// Global Event Binding & Initial Setup
// ---------------------------------------------------------------------------
function setupAccordion(headerSel, bodySel) {
  const header = $(headerSel);
  if (!header) return;
  header.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    const body = $(bodySel);
    const chevron = header.querySelector('.chevron');
    if (!body) return;
    const isHidden = body.style.display === 'none';
    body.style.display = isHidden ? 'flex' : 'none';
    if (chevron) chevron.classList.toggle('expanded', isHidden);
  });
}

function setupModalBackdropClose(modalSel, closeFn) {
  const modal = $(modalSel);
  if (!modal) return;
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeFn();
  });
}

function setupEvents() {
  setupFileTreeDelegation();
  setupBranchListDelegation();
  setupChangesDelegation();
  setupCommitsDelegation();
  setupStashListDelegation();

  // Delegated context menu clicks
  $('#context-menu')?.addEventListener('click', (e) => {
    const el = e.target.closest('.menu-item');
    if (!el) return;
    e.stopPropagation();
    const actionId = el.getAttribute('data-action');
    const targetItem = activeContextMenuItems.find((it) => it.id === actionId);
    hideContextMenu();
    if (targetItem && typeof targetItem.handler === 'function') {
      targetItem.handler();
    }
  });

  // Tabs switcher
  $$('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.getAttribute('data-target')));
  });

  // Header branch pill shortcut
  $('#header-branch-pill')?.addEventListener('click', () => switchTab('git'));

  // Refresh
  $('#btn-refresh')?.addEventListener('click', async () => {
    await refreshAll(true);
    showToast('已刷新数据', 'success', 1500);
  });

  // Git error retry
  $('#btn-git-retry')?.addEventListener('click', async (e) => {
    await withBusy(e.currentTarget, () => loadGitData());
  });

  // Workspace badge click copy or switch (multi-root)
  $('#ws-badge')?.addEventListener('click', (e) => {
    if (availableWorkspaceUris.length > 1) {
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      const items = availableWorkspaceUris.map((uri, idx) => {
        let clean = uri.replace(/^file:\/\/\/?/, '');
        try {
          clean = decodeURIComponent(clean);
        } catch (err) {
          console.warn('[workspace-nav] Failed decoding workspace URI label:', err?.message || err);
        }
        const name = clean.split(/[/\\]/).filter(Boolean).pop() || clean;
        const active = uri === currentWorkspaceUri;
        return {
          id: `ws-${idx}`,
          icon: active ? ICONS.check : ICONS.folder,
          label: name,
          hint: active ? '当前' : '',
          handler: () => {
            if (uri !== currentWorkspaceUri) {
              currentWorkspaceUri = uri;
              localStorage.setItem('agy_workspace_uri', currentWorkspaceUri);
              resetWorkspaceState();
              refreshAll(true);
            }
          },
        };
      });
      if (currentWorkspacePath) {
        items.push(
          { type: 'divider' },
          {
            id: 'ws-copy',
            icon: ICONS.copy,
            label: '复制当前工作区路径',
            handler: () => copyText(currentWorkspacePath, '已复制工作区路径'),
          }
        );
      }
      showContextMenu(rect.left, rect.bottom + 4, items);
      return;
    }
    if (currentWorkspacePath) copyText(currentWorkspacePath, '已复制工作区路径');
  });

  // Quick create file / folder
  $('#btn-new-file-top')?.addEventListener('click', () => handleCreateFile(''));
  $('#btn-new-folder-top')?.addEventListener('click', () => handleCreateFolder(''));

  // File filter input (immediate local filter + debounced full-workspace backend search)
  const filterInput = $('#file-filter-input');
  const clearBtn = $('#btn-clear-filter');
  const applyLocalFilter = debounce(() => renderFileTree(), 80);
  const applyRemoteSearch = debounce((q) => runRemoteFileSearch(q), 220);

  filterInput?.addEventListener('input', (e) => {
    filterText = e.target.value.trim();
    filteredCollapsedDirs.clear();
    if (clearBtn) clearBtn.style.display = filterText ? 'block' : 'none';
    if (!filterText) {
      remoteSearchTree = null;
      remoteSearchQuery = '';
      remoteSearchMeta = { totalMatches: 0, truncated: false, skippedHeavyDirs: [], error: '' };
      remoteSearchSeq += 1;
      updateTreeSearchBanner();
      updateTreeCounts(fileTreeData);
      renderFileTree();
      return;
    }
    applyLocalFilter();
    if (!gitOnlyFilter) {
      applyRemoteSearch(filterText);
    }
  });

  clearBtn?.addEventListener('click', clearFileFilter);

  // Git-only file filter toggle
  $('#btn-filter-git-only')?.addEventListener('click', (e) => {
    gitOnlyFilter = !gitOnlyFilter;
    filteredCollapsedDirs.clear();
    e.currentTarget.classList.toggle('active', gitOnlyFilter);
    e.currentTarget.setAttribute('aria-pressed', String(gitOnlyFilter));
    updateTreeSearchBanner();
    updateTreeCounts(fileTreeData);
    renderFileTree();
    if (!gitOnlyFilter && filterText) {
      runRemoteFileSearch(filterText);
    }
  });

  // Show/hide ignored files toggle
  const ignoredBtn = $('#btn-toggle-ignored');
  if (ignoredBtn) {
    ignoredBtn.classList.toggle('active', showIgnoredFiles);
    ignoredBtn.setAttribute('aria-pressed', String(showIgnoredFiles));
    ignoredBtn.addEventListener('click', (e) => {
      showIgnoredFiles = !showIgnoredFiles;
      localStorage.setItem('agy_nav_show_ignored', String(showIgnoredFiles));
      e.currentTarget.classList.toggle('active', showIgnoredFiles);
      e.currentTarget.setAttribute('aria-pressed', String(showIgnoredFiles));
      loadFileTree(true);
      showToast(showIgnoredFiles ? '已显示被忽略的目录与文件' : '已隐藏默认忽略目录 (.git / node_modules 等)', 'info', 1800);
    });
  }

  // Collapse all
  $('#btn-collapse-all')?.addEventListener('click', () => {
    expandedDirs.clear();
    filteredCollapsedDirs.clear();
    saveExpandedDirsToStorage();
    renderFileTree();
  });

  // Git Init
  $('#btn-git-init')?.addEventListener('click', async (e) => {
    await withBusy(e.currentTarget, async () => {
      const res = await api('/api/git/init');
      if (res.ok) {
        showToast('✓ 已成功初始化 Git 仓库！', 'success');
        await refreshAll(true);
      } else {
        showToast(`初始化失败: ${res.error || res.message}`, 'error');
      }
    });
  });

  // Branch switcher dropdown
  $('#branch-select')?.addEventListener('change', (e) => {
    const branch = e.target.value;
    if (!branch) return;
    const selectedOpt = e.target.selectedOptions?.[0];
    const isRemote = selectedOpt?.getAttribute('data-remote') === 'true';
    handleCheckoutBranch(branch, isRemote);
  });

  // Branch filter tabs
  $$('.branch-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('.branch-tab').forEach((t) => {
        t.classList.remove('active');
        t.removeAttribute('data-pressed');
        t.setAttribute('aria-selected', 'false');
      });
      tab.classList.add('active');
      tab.setAttribute('data-pressed', '');
      tab.setAttribute('aria-selected', 'true');
      branchFilterTab = tab.getAttribute('data-filter') || 'all';
      renderBranchList();
    });
  });

  // Branch search (debounced)
  const branchFilterInput = $('#branch-filter-input');
  const clearBranchFilterBtn = $('#btn-clear-branch-filter');
  const applyBranchFilter = debounce(() => renderBranchList(), 120);

  branchFilterInput?.addEventListener('input', (e) => {
    branchSearchText = e.target.value.trim();
    if (clearBranchFilterBtn) clearBranchFilterBtn.style.display = branchSearchText ? 'block' : 'none';
    applyBranchFilter();
  });
  clearBranchFilterBtn?.addEventListener('click', () => {
    if (branchFilterInput) branchFilterInput.value = '';
    branchSearchText = '';
    clearBranchFilterBtn.style.display = 'none';
    renderBranchList();
  });

  // Stage All, Unstage All, Discard All
  $('#btn-stage-all')?.addEventListener('click', (e) =>
    withBusy(e.currentTarget, async () => {
      const res = await api('/api/git/stage', { relativePath: '.' });
      if (!res.ok) showToast(`暂存失败: ${res.error}`, 'error');
      await loadGitStatus();
    })
  );

  $('#btn-unstage-all')?.addEventListener('click', (e) =>
    withBusy(e.currentTarget, async () => {
      const res = await api('/api/git/unstage', { relativePath: '.' });
      if (!res.ok) showToast(`取消暂存失败: ${res.error}`, 'error');
      await loadGitStatus();
    })
  );

  $('#btn-discard-all')?.addEventListener('click', handleDiscardAll);

  // Commit & AI Commit & Quick Prefix Chips
  $('#commit-prefix-bar')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.prefix-chip');
    if (!chip) return;
    const prefix = chip.getAttribute('data-prefix') || '';
    const input = $('#commit-msg-input');
    if (!input) return;
    const stripped = input.value.replace(/^(feat|fix|refactor|style|docs|chore|perf|test|build|ci)(\([^)]*\))?:\s*/i, '');
    input.value = prefix + stripped;
    updateCommitCharCounter();
    input.focus();
  });

  $('#btn-active-path-copy')?.addEventListener('click', () => {
    if (activeFilePath) copyText(activeFilePath, `已复制: ${activeFilePath}`);
  });

  $('#btn-git-commit')?.addEventListener('click', handleGitCommit);
  $('#btn-ai-commit')?.addEventListener('click', handleAiGenerateCommitMsg);
  $('#chk-commit-amend')?.addEventListener('change', (e) => {
    if (e.target.checked) {
      const input = $('#commit-msg-input');
      if (input && !input.value.trim() && gitInfo.lastCommitMessage) {
        input.value = gitInfo.lastCommitMessage;
        updateCommitCharCounter();
      }
    }
    updateCommitButtonLabel();
  });
  $('#commit-msg-input')?.addEventListener('input', updateCommitCharCounter);
  $('#commit-msg-input')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      handleGitCommit();
    }
  });

  // Branch modals
  $('#btn-new-branch')?.addEventListener('click', () => openCreateBranchModal());
  $('#btn-close-branch-create')?.addEventListener('click', closeCreateBranchModal);
  $('#btn-cancel-branch-create')?.addEventListener('click', closeCreateBranchModal);
  $('#btn-confirm-branch-create')?.addEventListener('click', submitCreateBranch);
  $('#input-new-branch-name')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitCreateBranch();
    }
  });

  $('#btn-close-branch-merge')?.addEventListener('click', closeMergeBranchModal);
  $('#btn-cancel-branch-merge')?.addEventListener('click', closeMergeBranchModal);
  $('#btn-confirm-branch-merge')?.addEventListener('click', submitMergeBranch);
  $('#input-merge-msg')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitMergeBranch();
    }
  });

  $('#btn-close-branch-rebase')?.addEventListener('click', closeRebaseBranchModal);
  $('#btn-cancel-branch-rebase')?.addEventListener('click', closeRebaseBranchModal);
  $('#btn-confirm-branch-rebase')?.addEventListener('click', submitRebaseBranch);
  $('#modal-branch-rebase')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') {
      e.preventDefault();
      submitRebaseBranch();
    }
  });

  // In-progress State Banner buttons
  $('#btn-rebase-continue')?.addEventListener('click', handleRebaseContinue);
  $('#btn-rebase-skip')?.addEventListener('click', handleRebaseSkip);
  $('#btn-rebase-abort')?.addEventListener('click', handleRebaseAbort);
  $('#btn-merge-abort')?.addEventListener('click', handleMergeAbort);
  $('#btn-cherrypick-continue')?.addEventListener('click', () => handleCherryPickAction('continue'));
  $('#btn-cherrypick-abort')?.addEventListener('click', () => handleCherryPickAction('abort'));

  // Remote ops & Stash
  $('#btn-git-fetch')?.addEventListener('click', (e) => handleGitRemoteOp('Fetch', '/api/git/fetch', e.currentTarget));
  $('#btn-git-pull')?.addEventListener('click', (e) => handleGitRemoteOp('Pull', '/api/git/pull', e.currentTarget));
  $('#btn-git-push')?.addEventListener('click', (e) => handleGitRemoteOp('Push', '/api/git/push', e.currentTarget));
  $('#btn-git-stash')?.addEventListener('click', handleGitStashPush);
  $('#btn-git-stash-pop')?.addEventListener('click', handleGitStashPop);
  $('#btn-git-stash-toggle')?.addEventListener('click', (e) => {
    stashDrawerOpen = !stashDrawerOpen;
    e.currentTarget.classList.toggle('active', stashDrawerOpen);
    e.currentTarget.setAttribute('aria-expanded', String(stashDrawerOpen));
    const drawer = $('#stash-drawer');
    if (drawer) drawer.style.display = stashDrawerOpen ? 'flex' : 'none';
    if (stashDrawerOpen) loadGitStashes();
  });

  // Commit history backend search & pagination
  const commitFilterInput = $('#commit-filter-input');
  const clearCommitFilterBtn = $('#btn-clear-commit-filter');
  const applyCommitSearch = debounce(() => loadGitCommits(true), 200);

  commitFilterInput?.addEventListener('input', (e) => {
    commitFilterText = e.target.value.trim();
    if (clearCommitFilterBtn) clearCommitFilterBtn.style.display = commitFilterText ? 'block' : 'none';
    applyCommitSearch();
  });
  clearCommitFilterBtn?.addEventListener('click', () => {
    if (commitFilterInput) commitFilterInput.value = '';
    commitFilterText = '';
    clearCommitFilterBtn.style.display = 'none';
    loadGitCommits(true);
  });
  $('#btn-load-more-commits')?.addEventListener('click', (e) =>
    withBusy(e.currentTarget, () => loadGitCommits(false))
  );

  // Accordions
  setupAccordion('#header-branches', '#body-branches');
  setupAccordion('#header-changes', '#body-changes');
  setupAccordion('#header-commits', '#body-commits');

  // File & Diff Modal actions
  $('#btn-close-file-modal')?.addEventListener('click', closeFileViewer);
  $('#btn-close-diff-modal')?.addEventListener('click', closeDiffViewer);
  $('#btn-diff-prev-hunk')?.addEventListener('click', () => jumpDiffHunk(-1));
  $('#btn-diff-next-hunk')?.addEventListener('click', () => jumpDiffHunk(1));

  $('#btn-preview-wrap')?.addEventListener('click', (e) => {
    previewWrapLines = !previewWrapLines;
    e.currentTarget.classList.toggle('active', previewWrapLines);
    $('#preview-code-container')?.classList.toggle('wrap-lines', previewWrapLines);
  });

  $('#btn-diff-wrap')?.addEventListener('click', (e) => {
    diffWrapLines = !diffWrapLines;
    e.currentTarget.classList.toggle('active', diffWrapLines);
    $('#diff-code-container')?.classList.toggle('wrap-lines', diffWrapLines);
  });

  $('#btn-copy-file-content')?.addEventListener('click', () => {
    if (activePreviewUnreadable) {
      showToast('该文件为二进制或过大文件，无法复制文本内容', 'error');
      return;
    }
    copyText(activePreviewContent, '已复制文件内容');
  });

  $('#btn-copy-diff')?.addEventListener('click', () => {
    if (activeDiffTarget?.diffText) copyText(activeDiffTarget.diffText, '已复制完整 Diff');
    else showToast('无 Diff 内容可复制');
  });

  $('#btn-open-agy')?.addEventListener('click', () => {
    if (activePreviewFile) {
      openInAgyHost(activePreviewFile, { pathBase: activePreviewPathBase });
      closeFileViewer();
    }
  });

  $('#btn-diff-open-agy')?.addEventListener('click', () => {
    if (activeDiffTarget?.path) {
      openInAgyHost(activeDiffTarget.path, { pathBase: activeDiffTarget.pathBase || 'repo' });
    }
  });

  $('#btn-copy-path')?.addEventListener('click', () => {
    if (activePreviewFile) copyText(activePreviewFile, `已复制路径: ${activePreviewFile}`);
  });

  $('#btn-send-file-agent')?.addEventListener('click', sendFileToAgent);
  $('#btn-send-diff-agent')?.addEventListener('click', sendDiffToAgent);

  // Prompt Modal (supports allowEmpty without confusing empty string with cancel)
  const submitPrompt = () => {
    const val = $('#prompt-input').value.trim();
    if (!val && !promptAllowEmpty) {
      showToast('输入不能为空', 'error');
      $('#prompt-input').focus();
      return;
    }
    closePromptModal(val);
  };
  $('#btn-close-prompt-modal')?.addEventListener('click', () => closePromptModal(null));
  $('#btn-prompt-cancel')?.addEventListener('click', () => closePromptModal(null));
  $('#btn-prompt-confirm')?.addEventListener('click', submitPrompt);
  $('#prompt-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitPrompt();
    }
  });

  // Confirm Modal
  $('#btn-close-confirm-modal')?.addEventListener('click', () => closeConfirmModal(false));
  $('#btn-confirm-cancel')?.addEventListener('click', () => closeConfirmModal(false));
  $('#btn-confirm-ok')?.addEventListener('click', () => closeConfirmModal(true));

  // Backdrop clicks to close modals
  setupModalBackdropClose('#modal-file-viewer', closeFileViewer);
  setupModalBackdropClose('#modal-diff-viewer', closeDiffViewer);
  setupModalBackdropClose('#modal-branch-create', closeCreateBranchModal);
  setupModalBackdropClose('#modal-branch-merge', closeMergeBranchModal);
  setupModalBackdropClose('#modal-branch-rebase', closeRebaseBranchModal);
  setupModalBackdropClose('#modal-prompt', () => closePromptModal(null));
  setupModalBackdropClose('#modal-confirm', () => closeConfirmModal(false));

  // Global dismiss context menu (allow scrolling inside tall context menus without self-closing!)
  window.addEventListener('click', (e) => {
    if (!e.target.closest('#context-menu')) hideContextMenu();
  });
  window.addEventListener(
    'scroll',
    (e) => {
      if (e.target && typeof e.target.closest === 'function' && e.target.closest('#context-menu')) return;
      hideContextMenu();
    },
    true
  );

  // Keyboard shortcuts (topmost-only Escape dismissal)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (isVisibleModal('#context-menu')) {
        hideContextMenu();
        return;
      }
      if (isVisibleModal('#modal-confirm')) {
        closeConfirmModal(false);
        return;
      }
      if (isVisibleModal('#modal-prompt')) {
        closePromptModal(null);
        return;
      }
      if (isVisibleModal('#modal-branch-create')) {
        closeCreateBranchModal();
        return;
      }
      if (isVisibleModal('#modal-branch-merge')) {
        closeMergeBranchModal();
        return;
      }
      if (isVisibleModal('#modal-branch-rebase')) {
        closeRebaseBranchModal();
        return;
      }
      if (isVisibleModal('#modal-file-viewer')) {
        closeFileViewer();
        return;
      }
      if (isVisibleModal('#modal-diff-viewer')) {
        closeDiffViewer();
        return;
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      const targetInput = currentTab === 'files' ? $('#file-filter-input') : $('#branch-filter-input');
      if (targetInput) {
        e.preventDefault();
        targetInput.focus();
        targetInput.select();
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      refreshAll(true);
    }
  });

  // Auto-sync when panel regains focus or becomes visible
  const triggerFocusSync = debounce(() => {
    if (document.visibilityState === 'visible') {
      pollWorkspaceChanges(true);
    }
  }, 150);
  window.addEventListener('focus', triggerFocusSync);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      triggerFocusSync();
    }
  });
}

function switchTab(tab) {
  currentTab = tab;
  $$('.nav-tab').forEach((t) => {
    const active = t.getAttribute('data-target') === tab;
    t.classList.toggle('active', active);
    if (active) t.setAttribute('data-pressed', '');
    else t.removeAttribute('data-pressed');
    t.setAttribute('aria-selected', String(active));
  });
  $$('.view-panel').forEach((p) => p.classList.toggle('active', p.id === `view-${tab}`));

  if (tab === 'git') {
    loadGitData();
  } else if (tab === 'files') {
    pollWorkspaceChanges(true);
  }
}

async function pollWorkspaceChanges(forceGitCheck = false) {
  if (watchPollInFlight || refreshInFlight) return;
  if (document.visibilityState !== 'visible') return;
  const epoch = workspaceEpoch;
  watchPollInFlight = true;
  try {
    const res = await api('/api/watch/poll');
    if (epoch !== workspaceEpoch) return;
    if (!res || !res.ok) {
      watchPollFailures += 1;
      updateSyncIndicator();
      updateTreeCounts(fileTreeData);
      return;
    }

    if (watchPollFailures > 0) {
      watchPollFailures = 0;
    }
    watchActive = !!res.watchActive;
    updateSyncIndicator();

    const nextTreeVer = typeof res.version === 'number' ? res.version : 0;
    const nextGitStatusVer = typeof res.gitStatusVersion === 'number' ? res.gitStatusVersion : 0;
    const nextGitRefVer = typeof res.gitRefVersion === 'number' ? res.gitRefVersion : 0;

    if (lastWatchVersion === 0 && lastGitStatusVersion === 0 && lastGitRefVersion === 0) {
      lastWatchVersion = nextTreeVer;
      lastGitStatusVersion = nextGitStatusVer;
      lastGitRefVersion = nextGitRefVer;
      return;
    }

    const treeChanged = nextTreeVer !== lastWatchVersion;
    const gitStatusChanged = nextGitStatusVer !== lastGitStatusVersion;
    const gitRefChanged = nextGitRefVer !== lastGitRefVersion;

    if (treeChanged) lastWatchVersion = nextTreeVer;
    if (gitStatusChanged) lastGitStatusVersion = nextGitStatusVer;
    if (gitRefChanged) lastGitRefVersion = nextGitRefVer;

    const tasks = [];
    if (treeChanged) {
      tasks.push(loadFileTree(true));
      tasks.push(refreshActiveFilePreviewSilent());
    }
    // Lightweight split refresh: file edits only run `loadGitStatus` instead of full 15-process `loadGitData`!
    if (gitRefChanged || (forceGitCheck && !watchActive)) {
      tasks.push(loadGitData());
      tasks.push(refreshActiveDiffSilent());
    } else if (gitStatusChanged && gitInfo.isGit) {
      tasks.push(loadGitStatus());
      tasks.push(refreshActiveDiffSilent());
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  } catch (err) {
    watchPollFailures += 1;
    console.warn('[workspace-nav] Watch poll error:', err?.message || err);
    updateSyncIndicator();
    updateTreeCounts(fileTreeData);
  } finally {
    watchPollInFlight = false;
  }
}

function startWorkspaceWatchLoop() {
  if (watchPollTimer) clearInterval(watchPollTimer);
  watchPollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      pollWorkspaceChanges(false);
    }
  }, WATCH_POLL_INTERVAL_MS);
}

async function refreshAll(showSpin = false) {
  if (refreshInFlight) {
    refreshQueued = true;
    return;
  }
  const epoch = workspaceEpoch;
  refreshInFlight = true;
  const icon = $('#icon-refresh');
  if (showSpin && icon) icon.classList.add('spinning');
  try {
    await Promise.all([
      loadFileTree(true),
      loadGitData(),
      refreshActiveFilePreviewSilent(),
      refreshActiveDiffSilent(),
    ]);
    if (epoch !== workspaceEpoch) return;
    const pollRes = await api('/api/watch/poll');
    if (epoch === workspaceEpoch && pollRes && pollRes.ok) {
      watchPollFailures = 0;
      watchActive = !!pollRes.watchActive;
      updateSyncIndicator();
      if (typeof pollRes.version === 'number') lastWatchVersion = pollRes.version;
      if (typeof pollRes.gitStatusVersion === 'number') lastGitStatusVersion = pollRes.gitStatusVersion;
      if (typeof pollRes.gitRefVersion === 'number') lastGitRefVersion = pollRes.gitRefVersion;
    }
  } finally {
    refreshInFlight = false;
    if (showSpin && icon) {
      setTimeout(() => icon.classList.remove('spinning'), 350);
    }
    if (refreshQueued) {
      refreshQueued = false;
      refreshAll(false);
    }
  }
}

function resetWorkspaceState() {
  workspaceEpoch += 1;
  fileTreeData = [];
  remoteSearchTree = null;
  remoteSearchQuery = '';
  remoteSearchMeta = { totalMatches: 0, truncated: false, skippedHeavyDirs: [], error: '' };
  filteredCollapsedDirs.clear();
  lastWatchVersion = 0;
  lastGitStatusVersion = 0;
  lastGitRefVersion = 0;
  watchPollFailures = 0;
  loadingDirs.clear();
  activeFilePath = null;
  focusedTreePath = null;
  updateActivePathBar();
  updateTreeSearchBanner();
  gitCommits = [];
  commitsHasMore = false;
  commitsTotalMatched = null;
  stashDrawerOpen = false;
  const drawer = $('#stash-drawer');
  if (drawer) drawer.style.display = 'none';
  const stashToggle = $('#btn-git-stash-toggle');
  if (stashToggle) {
    stashToggle.classList.remove('active');
    stashToggle.setAttribute('aria-expanded', 'false');
  }
  loadExpandedDirsFromStorage();
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
function applyWorkspaceUris(uris, triggerRefreshIfChanged = false) {
  if (!Array.isArray(uris) || uris.length === 0) return;
  availableWorkspaceUris = uris;
  const nextUri = uris.includes(currentWorkspaceUri) ? currentWorkspaceUri : uris[0];
  const changed = nextUri && nextUri !== currentWorkspaceUri;
  if (changed) {
    currentWorkspaceUri = nextUri;
    localStorage.setItem('agy_workspace_uri', currentWorkspaceUri);
    resetWorkspaceState();
    if (triggerRefreshIfChanged) {
      refreshAll(true);
    }
  } else {
    updateWorkspaceBadge(currentWorkspacePath);
  }
}

async function init() {
  loadExpandedDirsFromStorage();
  setupEvents();
  updateCommitCharCounter();

  if (window.sidecar && typeof window.sidecar.getWorkspaceUris === 'function') {
    let initialResolved = false;
    const urisPromise = Promise.resolve(window.sidecar.getWorkspaceUris())
      .then((uris) => {
        if (uris && uris.length > 0) {
          applyWorkspaceUris(uris, initialResolved);
        }
        return uris || [];
      })
      .catch((e) => {
        console.warn('[workspace-nav] Failed to get workspace URIs:', e);
        return [];
      });

    try {
      const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve([]), 1200));
      await Promise.race([urisPromise, timeoutPromise]);
    } catch (err) {
      console.warn('[workspace-nav] Workspace URI init race error:', err?.message || err);
    }
    initialResolved = true;

    window.sidecar.onWorkspaceChange?.((uris) => {
      if (uris && uris.length > 0) {
        applyWorkspaceUris(uris, true);
      }
    });
  }

  await refreshAll(false);
  startWorkspaceWatchLoop();
}

// Start
init();
