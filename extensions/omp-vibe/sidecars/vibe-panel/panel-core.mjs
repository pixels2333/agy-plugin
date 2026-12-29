// Unified Backend Core for OMP Vibe Mode Sidecar Panel
// Shared by main.mjs (Antigravity SidecarApp + fallback) and server.mjs (standalone launcher).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  getPrewalk,
  loadStateDetailed,
  normalizePrewalkInto,
  readTranscriptTail,
  saveStateAtomic,
} from '../../lib/vibe-state.mjs';
import { handleAgy2HttpAsset } from './agy2-assets.mjs';

export const DEFAULT_PORT = 51400;
export const BIND_HOST = '127.0.0.1';

const DIRECTOR_MSG_SCAN_LINES = 300;
const DIRECTOR_MSG_LIMIT = 10;
const DIRECTOR_MSG_MAXLEN = 2000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const VALID_TOGGLE_ACTIONS = new Set(['toggle', 'on', 'enable', 'start', 'off', 'disable', 'stop']);
const VALID_PREWALK_ACTIONS = new Set([
  'toggle',
  'arm',
  'on',
  'enable',
  'start',
  'restart',
  'redo',
  'again',
  'off',
  'disable',
  'stop',
  'cancel',
]);

// ---------------------------------------------------------------------------
// Director assistant messages from brain transcript (bounded, path-safe, honest)
// ---------------------------------------------------------------------------
export function readDirectorMessages(convId) {
  const tail = readTranscriptTail(convId, { maxLines: DIRECTOR_MSG_SCAN_LINES });
  if (tail.status !== 'ok') {
    return {
      messages: [],
      total: 0,
      status: tail.status,
      error: tail.error,
      parseErrors: 0,
      truncatedFile: false,
    };
  }

  const msgs = [];
  for (const st of tail.entries) {
    if (!st || st.type !== 'PLANNER_RESPONSE') continue;
    const content = typeof st.content === 'string' ? st.content.trim() : '';
    if (!content) continue;
    msgs.push({
      step: st.step_index ?? null,
      createdAt: st.created_at || null,
      preview: content.slice(0, DIRECTOR_MSG_MAXLEN),
      truncated: content.length > DIRECTOR_MSG_MAXLEN,
      toolCalls: Array.isArray(st.tool_calls) ? st.tool_calls.length : 0,
    });
  }

  return {
    messages: msgs.slice(-DIRECTOR_MSG_LIMIT).reverse(),
    total: msgs.length,
    status: 'ok',
    error: null,
    parseErrors: tail.parseErrors,
    truncatedFile: tail.truncatedFile,
  };
}

// ---------------------------------------------------------------------------
// Static Asset Reading (honest errors, never HTTP 200 blank body on missing file)
// ---------------------------------------------------------------------------
export function readStaticAsset(hereDir, relPath) {
  const fullPath = join(hereDir, relPath);
  if (!existsSync(fullPath)) {
    return { ok: false, status: 404, content: null, error: `Asset not found: ${relPath}` };
  }
  try {
    return { ok: true, status: 200, content: readFileSync(fullPath), error: null };
  } catch (err) {
    console.error(`[omp-vibe-panel] Failed reading asset ${fullPath}:`, err.message);
    return { ok: false, status: 500, content: null, error: err.message };
  }
}

let cachedPreload = null;
export function getStandalonePreloadJs() {
  if (cachedPreload) return cachedPreload;
  const candidatePaths = [
    join(homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  for (const p of candidatePaths) {
    if (existsSync(p)) {
      try {
        cachedPreload = { content: readFileSync(p, 'utf8'), source: 'sidecar_sdk' };
        return cachedPreload;
      } catch (err) {
        console.warn(`[omp-vibe-panel] Failed reading preload.js at ${p}:`, err.message);
      }
    }
  }
  cachedPreload = {
    content: '/* Standalone mode: sidecar_sdk/preload.js not loaded */\n',
    source: 'standalone-noop',
  };
  return cachedPreload;
}

// ---------------------------------------------------------------------------
// Process Termination Helper (for panel Kill / Toggle-Off)
// ---------------------------------------------------------------------------
function terminatePidIfAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
    return true;
  } catch (err) {
    if (err && err.code !== 'ESRCH' && err.status !== 128) {
      console.warn(`[omp-vibe-panel] Failed terminating pid ${pid}:`, err.message);
    }
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// Worker & Status Formatting (NO fake placeholders)
// ---------------------------------------------------------------------------
export function formatWorker(w) {
  const isKilled = Boolean(w.killed || w.state === 'dead');
  const rawState = isKilled ? 'dead' : (typeof w.state === 'string' && w.state.trim() ? w.state.trim() : null);
  const isLive = !isKilled && (rawState === 'running' || rawState === 'starting');
  const now = Date.now();

  let durationMs = null;
  if (isLive && typeof w.turnStartedAt === 'number' && Number.isFinite(w.turnStartedAt)) {
    durationMs = Math.max(0, now - w.turnStartedAt);
  } else if (typeof w.lastDurationMs === 'number' && Number.isFinite(w.lastDurationMs)) {
    durationMs = Math.max(0, w.lastDurationMs);
  } else if (
    typeof w.spawnedAt === 'number' &&
    typeof w.lastActivityAt === 'number' &&
    w.lastActivityAt >= w.spawnedAt
  ) {
    durationMs = w.lastActivityAt - w.spawnedAt;
  }

  const queueLen = Array.isArray(w.queue)
    ? w.queue.length
    : (typeof w.queued === 'number' && w.queued >= 0 ? w.queued : 0);

  return {
    id: w.id || w.conversationId || null,
    key: w.key || w.id || null,
    conversationId: w.conversationId || null,
    parentId: w.parentId || null,
    cli: typeof w.cli === 'string' && w.cli.trim() ? w.cli.trim() : null,
    role: typeof w.role === 'string' && w.role.trim() ? w.role.trim() : null,
    model: typeof w.model === 'string' && w.model.trim() ? w.model.trim() : null,
    state: rawState,
    killed: isKilled,
    killedReason: typeof w.killedReason === 'string' ? w.killedReason : null,
    settledStatus: w.settledStatus || (isKilled ? 'cancelled' : null),
    turns: typeof w.turns === 'number' && w.turns > 0 ? w.turns : null,
    reportedTurn: typeof w.reportedTurn === 'number' ? w.reportedTurn : 0,
    queued: queueLen,
    pid: Number.isInteger(w.pid) ? w.pid : null,
    spawnedAt: typeof w.spawnedAt === 'number' ? w.spawnedAt : null,
    turnStartedAt: typeof w.turnStartedAt === 'number' ? w.turnStartedAt : null,
    lastActivityAt: typeof w.lastActivityAt === 'number' ? w.lastActivityAt : null,
    durationMs,
    currentTool: isLive ? (w.currentTool || null) : null,
    trace: Array.isArray(w.trace) ? w.trace : [],
    outputTail: Array.isArray(w.outputTail) ? w.outputTail : [],
    lastResponse: typeof w.lastResponse === 'string' ? w.lastResponse.slice(0, 1000) : '',
    lastError: typeof w.lastError === 'string' && w.lastError.trim() ? w.lastError.trim() : null,
    turnMessage: typeof w.turnMessage === 'string' ? w.turnMessage.slice(0, 500) : '',
  };
}

function splitAndSortWorkers(workers) {
  const active = workers.filter(
    (w) => !w.killed && (w.state === 'starting' || w.state === 'running' || w.state === 'idle'),
  );
  const settled = workers.filter(
    (w) => w.killed || w.state === 'dead' || (!active.includes(w)),
  );
  const byActivity = (a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
  active.sort(byActivity);
  settled.sort(byActivity);
  return { active, settled };
}

export function buildStatusPayload(loaded, queryConvId) {
  const state = loaded.state;
  const sessionIds = Object.keys(state.sessions || {});
  const convId =
    (typeof queryConvId === 'string' && queryConvId.trim()) ||
    state.lastParentId ||
    sessionIds[0] ||
    'global';

  const rawSession = (state.sessions && state.sessions[convId]) || null;
  const isEnabled = Boolean(rawSession && rawSession.enabled);
  const pw = getPrewalk(rawSession);

  const allFormatted = Object.values(state.workers || {}).map(formatWorker);
  const sessionFormatted =
    convId === 'global'
      ? allFormatted
      : allFormatted.filter((w) => !w.parentId || w.parentId === convId);

  const { active: activeWorkers, settled: settledWorkers } = splitAndSortWorkers(sessionFormatted);
  const { active: allActiveWorkers, settled: allSettledWorkers } = splitAndSortWorkers(allFormatted);

  const disabledTools = isEnabled
    ? ['edit_file', 'write_file', 'run_command', 'manage_task', 'search_web', 'generate_image']
    : [];

  const enabledTools = isEnabled
    ? [
        'read_file',
        'view_file',
        'invoke_subagent (vibe-fast / vibe-good)',
        'send_message',
        'manage_subagents',
        'schedule',
        'vibe_spawn',
        'vibe_send',
        'vibe_wait',
        'vibe_kill',
        'vibe_list',
        'vibe_mode',
        'vibe_prewalk',
      ]
    : [
        'edit_file',
        'write_file',
        'run_command',
        'read_file',
        'view_file',
        'invoke_subagent',
        'send_message',
        'manage_task',
        'search_web',
        'vibe_mode',
        'vibe_prewalk',
      ];

  const director = readDirectorMessages(convId);

  const prewalk = {
    armed: pw.armed,
    into: pw.into,
    todoSeen: pw.todoSeen,
    done: pw.done,
    armedAt: pw.armedAt,
    handedOffAt: pw.handedOffAt,
    needsTodo: Boolean(rawSession && rawSession.prewalkNeedsTodo),
  };

  return {
    ok: loaded.ok,
    stateOk: loaded.ok,
    stateExists: loaded.exists,
    stateError: loaded.error,
    statePath: loaded.path,
    enabled: isEnabled,
    conversationId: convId,
    lastParentId: state.lastParentId,
    session: {
      exists: Boolean(rawSession),
      enabled: isEnabled,
      updatedAt: rawSession && typeof rawSession.updatedAt === 'number' ? rawSession.updatedAt : null,
      promptInjected: Boolean(rawSession && rawSession.promptInjected),
      prewalk,
    },
    sessions: state.sessions || {},
    workspacePaths: state.workspacePaths || [],
    activeCount: activeWorkers.length,
    settledCount: settledWorkers.length,
    activeWorkers,
    settledWorkers,
    allActiveCount: allActiveWorkers.length,
    allSettledCount: allSettledWorkers.length,
    allActiveWorkers,
    allSettledWorkers,
    allWorkers: allFormatted,
    disabledTools,
    enabledTools,
    directorConversationId: convId,
    directorStatus: director.status,
    directorError: director.error,
    directorParseErrors: director.parseErrors,
    directorMessages: director.messages,
    directorTotal: director.total,
    timestamp: Date.now(),
    prewalk,
  };
}

// ---------------------------------------------------------------------------
// API Action Handlers (return { status, body })
// ---------------------------------------------------------------------------
export function handleGetStatus(queryConvId) {
  const loaded = loadStateDetailed();
  const payload = buildStatusPayload(loaded, queryConvId);
  return { status: 200, body: payload };
}

export function handleToggle(data) {
  const loaded = loadStateDetailed();
  if (!loaded.ok) {
    return {
      status: 500,
      body: {
        ok: false,
        error: `状态文件读取失败，已拒绝写入以防覆盖数据: ${loaded.error}`,
        stateError: loaded.error,
      },
    };
  }

  const action = String(data?.action ?? 'toggle').trim().toLowerCase();
  if (!VALID_TOGGLE_ACTIONS.has(action)) {
    return {
      status: 400,
      body: { ok: false, error: `Invalid toggle action "${data?.action}"` },
    };
  }

  const state = loaded.state;
  const convId =
    (typeof data?.conversationId === 'string' && data.conversationId.trim()) ||
    state.lastParentId ||
    'global';
  const session = (state.sessions && state.sessions[convId]) || {
    enabled: false,
    updatedAt: Date.now(),
    promptInjected: false,
  };

  let newEnabled = Boolean(session.enabled);
  if (action === 'toggle') {
    newEnabled = !newEnabled;
  } else if (action === 'on' || action === 'enable' || action === 'start') {
    newEnabled = true;
  } else {
    newEnabled = false;
  }

  session.enabled = newEnabled;
  session.updatedAt = Date.now();
  if (!newEnabled) {
    session.promptInjected = false;
  }
  state.sessions[convId] = session;

  if (!newEnabled) {
    for (const w of Object.values(state.workers || {})) {
      if ((w.parentId === convId || convId === 'global') && !w.killed) {
        if (Number.isInteger(w.pid)) terminatePidIfAlive(w.pid);
        w.state = 'dead';
        w.killed = true;
        w.killedReason = 'panel-toggle-off';
        w.settledStatus = 'cancelled';
        w.queue = [];
        w.queued = 0;
        w.pid = null;
        w.currentTool = null;
        w.lastActivityAt = Date.now();
      }
    }
  }

  const saved = saveStateAtomic(state);
  if (!saved.ok) {
    return {
      status: 500,
      body: { ok: false, error: `保存状态文件失败: ${saved.error}` },
    };
  }

  return {
    status: 200,
    body: buildStatusPayload({ ok: true, exists: true, error: null, path: saved.path, state }, convId),
  };
}

export function handlePrewalkPanel(data) {
  const loaded = loadStateDetailed();
  if (!loaded.ok) {
    return {
      status: 500,
      body: {
        ok: false,
        error: `状态文件读取失败，已拒绝写入以防覆盖数据: ${loaded.error}`,
        stateError: loaded.error,
      },
    };
  }

  const action = String(data?.action ?? 'toggle').trim().toLowerCase();
  if (!VALID_PREWALK_ACTIONS.has(action)) {
    return {
      status: 400,
      body: { ok: false, error: `Invalid prewalk action "${data?.action}"` },
    };
  }

  const state = loaded.state;
  const convId =
    (typeof data?.conversationId === 'string' && data.conversationId.trim()) ||
    state.lastParentId ||
    'global';
  const session = (state.sessions && state.sessions[convId]) || { enabled: false, updatedAt: Date.now() };
  const existing = getPrewalk(session);
  const normInto = normalizePrewalkInto(data?.into || existing.into || 'fast');

  if (
    action === 'off' ||
    action === 'disable' ||
    action === 'stop' ||
    action === 'cancel' ||
    (action === 'toggle' && existing.armed)
  ) {
    session.prewalk = { armed: false, into: 'fast', todoSeen: false, done: false };
    session.prewalkNeedsTodo = false;
  } else {
    session.prewalk = {
      armed: true,
      into: data?.into ? normInto : existing.into,
      todoSeen: false,
      done: false,
      nudgePending: true,
      armedAt: Date.now(),
    };
    session.prewalkNeedsTodo = false;
  }

  session.updatedAt = Date.now();
  state.sessions[convId] = session;

  const saved = saveStateAtomic(state);
  if (!saved.ok) {
    return {
      status: 500,
      body: { ok: false, error: `保存 Prewalk 状态失败: ${saved.error}` },
    };
  }

  return {
    status: 200,
    body: buildStatusPayload({ ok: true, exists: true, error: null, path: saved.path, state }, convId),
  };
}

export function handleKillWorker(data) {
  const workerId = String(data?.workerId || '').trim();
  if (!workerId) {
    return {
      status: 400,
      body: { ok: false, error: 'Missing required parameter: workerId' },
    };
  }

  const loaded = loadStateDetailed();
  if (!loaded.ok) {
    return {
      status: 500,
      body: {
        ok: false,
        error: `状态文件读取失败，已拒绝写入以防覆盖数据: ${loaded.error}`,
        stateError: loaded.error,
      },
    };
  }

  const state = loaded.state;
  const convId = (typeof data?.conversationId === 'string' && data.conversationId.trim()) || null;

  let targetWorker = null;
  for (const w of Object.values(state.workers || {})) {
    if (w.id === workerId || w.key === workerId || w.conversationId === workerId) {
      targetWorker = w;
      break;
    }
  }

  if (!targetWorker) {
    return {
      status: 404,
      body: { ok: false, error: `Worker session not found: ${workerId}` },
    };
  }

  if (Number.isInteger(targetWorker.pid)) {
    terminatePidIfAlive(targetWorker.pid);
  }
  targetWorker.state = 'dead';
  targetWorker.killed = true;
  targetWorker.killedReason = 'panel-kill-worker';
  targetWorker.settledStatus = 'cancelled';
  targetWorker.queue = [];
  targetWorker.queued = 0;
  targetWorker.pid = null;
  targetWorker.currentTool = null;
  targetWorker.lastActivityAt = Date.now();

  const saved = saveStateAtomic(state);
  if (!saved.ok) {
    return {
      status: 500,
      body: { ok: false, error: `终止 Worker 后保存状态失败: ${saved.error}` },
    };
  }

  return {
    status: 200,
    body: buildStatusPayload({ ok: true, exists: true, error: null, path: saved.path, state }, convId),
  };
}

// ---------------------------------------------------------------------------
// Standalone HTTP Helpers (UTF-8 safe, size-bounded, honest error codes)
// ---------------------------------------------------------------------------
function readJsonBodyStrict(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, error: 'Request payload too large' });
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, error: 'JSON request body must be an object' });
          return;
        }
        finish({ ok: true, data: parsed });
      } catch (err) {
        finish({ ok: false, status: 400, error: `Invalid JSON request body: ${err.message}` });
      }
    });

    req.on('error', (err) => {
      finish({ ok: false, status: 400, error: `Request stream error: ${err.message}` });
    });
  });
}

function sendJson(res, statusCode, data) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
  });
  res.end(JSON.stringify(data));
}

function sendStatic(res, hereDir, relPath, contentType) {
  const asset = readStaticAsset(hereDir, relPath);
  if (!asset.ok) {
    res.writeHead(asset.status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(asset.error);
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
  });
  res.end(asset.content);
}

export async function handleStandaloneHttpRequest(req, res, hereDir) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    res.end();
    return;
  }

  let url;
  try {
    const rawHost = typeof req.headers.host === 'string' && req.headers.host.trim() ? req.headers.host.trim() : BIND_HOST;
    url = new URL(req.url || '/', `http://${rawHost}`);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: `Malformed request URL: ${err.message}` });
    return;
  }

  const pathname = url.pathname;

  if (pathname === '/api/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, uptime: process.uptime(), pid: process.pid });
    return;
  }

  if (pathname === '/api/status' && req.method === 'GET') {
    const convId = url.searchParams.get('conversationId') || null;
    const out = handleGetStatus(convId);
    sendJson(res, out.status, out.body);
    return;
  }

  if (pathname === '/api/toggle' && req.method === 'POST') {
    const bodyRes = await readJsonBodyStrict(req);
    if (!bodyRes.ok) {
      sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
      return;
    }
    const out = handleToggle(bodyRes.data);
    sendJson(res, out.status, out.body);
    return;
  }

  if (pathname === '/api/prewalk' && req.method === 'POST') {
    const bodyRes = await readJsonBodyStrict(req);
    if (!bodyRes.ok) {
      sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
      return;
    }
    const out = handlePrewalkPanel(bodyRes.data);
    sendJson(res, out.status, out.body);
    return;
  }

  if (pathname === '/api/kill-worker' && req.method === 'POST') {
    const bodyRes = await readJsonBodyStrict(req);
    if (!bodyRes.ok) {
      sendJson(res, bodyRes.status, { ok: false, error: bodyRes.error });
      return;
    }
    const out = handleKillWorker(bodyRes.data);
    sendJson(res, out.status, out.body);
    return;
  }

  if (req.method === 'GET') {
    if (pathname.startsWith('/agy2/')) {
      try {
        const handled = await handleAgy2HttpAsset(pathname, res, hereDir);
        if (handled) return;
      } catch (err) {
        console.error(`[omp-vibe-panel] Error serving ${pathname}:`, err.message);
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal asset error');
        return;
      }
    }

    if (pathname === '/' || pathname === '/index.html') {
      sendStatic(res, hereDir, 'index.html', 'text/html; charset=utf-8');
      return;
    }
    if (pathname === '/styles.css') {
      sendStatic(res, hereDir, 'styles.css', 'text/css; charset=utf-8');
      return;
    }
    if (pathname === '/app.js') {
      sendStatic(res, hereDir, 'app.js', 'application/javascript; charset=utf-8');
      return;
    }
    if (pathname === '/favicon.ico' || pathname === '/logo.svg') {
      const logo = readStaticAsset(hereDir, join('..', '..', 'assets', 'logo.svg'));
      if (logo.ok) {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'max-age=3600',
        });
        res.end(logo.content);
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (pathname === '/preload.js') {
      const preload = getStandalonePreloadJs();
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'X-Sidecar-Preload': preload.source,
      });
      res.end(preload.content);
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

// ---------------------------------------------------------------------------
// Standalone Server Runner with Stale Port Metadata Cleanup
// ---------------------------------------------------------------------------
function cleanStalePortFiles(hereDir) {
  const metaPath = join(hereDir, 'vibe-panel-port.json');
  const portPath = join(hereDir, '.port');
  if (!existsSync(metaPath)) return;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (parsed && Number.isInteger(parsed.pid) && !isPidAlive(parsed.pid)) {
      unlinkSync(metaPath);
      if (existsSync(portPath)) unlinkSync(portPath);
    }
  } catch (err) {
    console.warn('[omp-vibe-panel] Stale port metadata unreadable, removing:', err.message);
    try {
      if (existsSync(metaPath)) unlinkSync(metaPath);
      if (existsSync(portPath)) unlinkSync(portPath);
    } catch (rmErr) {
      console.warn('[omp-vibe-panel] Failed removing stale port files:', rmErr.message);
    }
  }
}

function registerPortFileCleanup(hereDir, ownerPid) {
  const cleanup = () => {
    const metaPath = join(hereDir, 'vibe-panel-port.json');
    const portPath = join(hereDir, '.port');
    try {
      if (existsSync(metaPath)) {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (parsed && parsed.pid !== ownerPid) return;
        unlinkSync(metaPath);
      }
      if (existsSync(portPath)) {
        unlinkSync(portPath);
      }
    } catch (err) {
      console.warn('[omp-vibe-panel] Port file cleanup warning:', err.message);
    }
  };

  process.once('exit', cleanup);
  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
}

export function startStandaloneServer({
  hereDir,
  preferredPort = DEFAULT_PORT,
  writePortFiles = false,
  maxAttempts = 10,
} = {}) {
  const allowRetry = preferredPort !== 0;
  let currentTryPort = preferredPort;
  let attempts = 0;

  if (writePortFiles) {
    cleanStalePortFiles(hereDir);
  }

  function attemptListen() {
    const server = createServer((req, res) => {
      handleStandaloneHttpRequest(req, res, hereDir).catch((err) => {
        console.error('[omp-vibe-panel] Unhandled HTTP handler error:', err);
        sendJson(res, 500, { ok: false, error: 'Internal server error' });
      });
    });

    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && allowRetry) {
        attempts += 1;
        if (attempts < maxAttempts) {
          console.warn(`[omp-vibe-panel] Port ${currentTryPort} in use, trying ${currentTryPort + 1}...`);
          currentTryPort += 1;
          attemptListen();
          return;
        }
        console.error(`[omp-vibe-panel] Could not bind after ${maxAttempts} attempts.`);
        process.exit(1);
      }
      console.error('[omp-vibe-panel] Server error:', err.message);
      process.exit(1);
    });

    server.once('listening', () => {
      const address = server.address();
      const actualPort = address && typeof address === 'object' ? address.port : currentTryPort;
      console.log(`[omp-vibe-panel] Standalone server listening at http://${BIND_HOST}:${actualPort}/`);

      if (writePortFiles) {
        try {
          writeFileSync(join(hereDir, '.port'), String(actualPort), 'utf8');
          writeFileSync(
            join(hereDir, 'vibe-panel-port.json'),
            JSON.stringify(
              {
                port: actualPort,
                host: BIND_HOST,
                url: `http://${BIND_HOST}:${actualPort}/`,
                pid: process.pid,
                startedAt: Date.now(),
              },
              null,
              2,
            ),
            'utf8',
          );
          registerPortFileCleanup(hereDir, process.pid);
        } catch (err) {
          console.warn('[omp-vibe-panel] Warning writing port metadata:', err.message);
        }
      }
    });

    server.listen(currentTryPort, BIND_HOST);
  }

  attemptListen();
}
