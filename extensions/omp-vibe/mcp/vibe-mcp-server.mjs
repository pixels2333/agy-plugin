// OMP Vibe Mode MCP Server (`omp-vibe`)
// Exposes the 5 oh-my-pi Vibe worker communication tools + mode/prewalk controls:
// - vibe_spawn({ cli: "fast" | "good", prompt, name? })
// - vibe_send({ session, message })
// - vibe_wait({ sessions?, timeout? })
// - vibe_kill({ session })
// - vibe_list({})
// - vibe_mode({ action: "on" | "off" | "toggle" | "status" })
// - vibe_prewalk({ action?: "arm" | "restart" | "off" | "status", into?: "fast" | "good" })

import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  getPrewalk,
  loadStateDetailed,
  normalizePrewalkInto,
  readTranscriptTail,
  saveStateAtomic,
} from '../lib/vibe-state.mjs';

const FAST_MODEL = (process.env.OMP_VIBE_FAST_MODEL || '').trim() || 'gemini-4-argon-medium';
const GOOD_MODEL = (process.env.OMP_VIBE_GOOD_MODEL || '').trim() || 'gemini-4-argon-medium';

const MAX_ACCUMULATED_TEXT = 200_000;
const MAX_STDERR_TEXT = 16_000;
const MAX_TRACE_ENTRIES = 200;
const TRANSCRIPT_SYNC_THROTTLE_MS = 1000;
const EXTERNAL_KILL_WATCH_MS = 1500;

const WORKER_DIRECTIVES = `
Worker agent: delegated tasks.
Tools: FULL access (edit_file, write_file, run_command, read_file, etc.); MUST use as needed to complete task.
MUST hyperfocus assigned task; NEVER deviate.
<directives>
- MUST finish assigned work only; return minimum useful result (touched files + line ranges, commands run, verification result); do not repeat filesystem writes.
- SHOULD edit files, run commands, create files when task requires.
- MUST be concise; NEVER filler, repetition, or raw tool transcripts.
- AVOID full-file reads unless necessary; use targeted line ranges.
- SHOULD prefer editing existing files over creating new files.
- NEVER create documentation files (*.md) unless explicitly requested.
- Windows & PowerShell Host Rule: Host OS is Windows with PowerShell (pwsh). POSIX aliases (ls, cat, rm, cp, mv, echo, curl, wget, diff, sc) are disabled. Always use native PowerShell Cmdlets (Get-ChildItem, Get-Content, Remove-Item, Copy-Item, Move-Item, Invoke-WebRequest, Set-Content).
</directives>`;

const ADJECTIVES = ['bold', 'swift', 'keen', 'calm', 'bright', 'sharp', 'nimble', 'brisk', 'steady', 'vivid'];
const NOUNS = ['badger', 'falcon', 'otter', 'lynx', 'raven', 'viper', 'fox', 'hawk', 'heron', 'wolf'];

// Active child processes keyed by worker.id -> { child, rl }
const activeProcesses = new Map();
let externalKillTimer = null;

function resolveAgyBinary() {
  const envBin = (process.env.OMP_VIBE_AGY_BIN || '').trim();
  if (envBin) {
    if (existsSync(envBin)) return { ok: true, path: envBin, error: null };
    return { ok: false, path: null, error: `OMP_VIBE_AGY_BIN does not exist: ${envBin}` };
  }

  const defaultWinBin = join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.EXE');
  if (existsSync(defaultWinBin)) {
    return { ok: true, path: defaultWinBin, error: null };
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  const candidates = process.platform === 'win32' ? ['agy.exe', 'agy.EXE'] : ['agy'];
  for (const dir of pathEnv.split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '');
    if (!cleanDir) continue;
    for (const name of candidates) {
      const full = join(cleanDir, name);
      if (existsSync(full)) return { ok: true, path: full, error: null };
    }
  }

  return {
    ok: false,
    path: null,
    error: `Antigravity CLI binary not found (checked OMP_VIBE_AGY_BIN, ${defaultWinBin}, and PATH).`,
  };
}

function loadStateOrThrow() {
  const loaded = loadStateDetailed();
  if (!loaded.ok) {
    throw new Error(`State file unreadable or corrupt (${loaded.path}): ${loaded.error}`);
  }
  return loaded.state;
}

function saveStateOrThrow(state) {
  const res = saveStateAtomic(state);
  if (!res.ok) {
    throw new Error(`Failed to persist state (${res.path}): ${res.error}`);
  }
}

function resolveParentId(state, explicitConvId) {
  return explicitConvId || state.lastParentId || 'global';
}

function generateWorkerName(existingIds) {
  for (let i = 0; i < 50; i++) {
    const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
    const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
    const candidate = `${adj}-${noun}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `worker-${Date.now().toString(36).slice(-4)}`;
}

function sanitizeName(raw, existingIds) {
  if (!raw || !String(raw).trim()) return generateWorkerName(existingIds);
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned) return generateWorkerName(existingIds);
  if (!existingIds.has(cleaned)) return cleaned;
  let suffix = 2;
  while (existingIds.has(`${cleaned}-${suffix}`)) suffix++;
  return `${cleaned}-${suffix}`;
}

function findWorker(state, parentId, sessionKey) {
  const key = String(sessionKey || '').trim();
  if (!key) return null;
  for (const w of Object.values(state.workers)) {
    if (w.parentId === parentId && (w.id === key || w.conversationId === key)) {
      return w;
    }
  }
  for (const w of Object.values(state.workers)) {
    if (w.id === key || w.conversationId === key) {
      return w;
    }
  }
  return null;
}

function summarizeToolCall(tc) {
  const name = tc.name || 'tool';
  const args = tc.args || tc.arguments || {};
  if (name === 'read_file' || name === 'view_file') {
    const p = args.Path || args.AbsolutePath || '';
    const base = p ? basename(p) : '';
    const range = args.StartLine ? `#L${args.StartLine}${args.EndLine ? `-L${args.EndLine}` : ''}` : '';
    return `read_file: ${base}${range}`;
  }
  if (name === 'edit_file' || name === 'write_file') {
    const p = args.Path || args.TargetFile || '';
    return `${name}: ${p ? basename(p) : ''}`;
  }
  if (name === 'run_command') {
    const summary = args.toolSummary || '';
    const cmd = (args.CommandLine || '').replace(/\s+/g, ' ').trim().slice(0, 50);
    return `run_command: ${summary ? `${summary} (${cmd})` : cmd}`;
  }
  return name;
}

function syncWorkerFromBrainTranscript(worker) {
  if (!worker.conversationId || worker.conversationId.startsWith('vibe-')) return;
  const tail = readTranscriptTail(worker.conversationId);
  if (!tail.ok || tail.status !== 'ok' || tail.entries.length === 0) return;

  const trace = [];
  let currentTool = null;
  let latestResponse = '';

  for (const st of tail.entries) {
    if (Array.isArray(st.tool_calls) && st.tool_calls.length > 0) {
      for (const tc of st.tool_calls) {
        const label = summarizeToolCall(tc);
        trace.push(label);
        currentTool = label;
      }
    }
    if (st.type === 'PLANNER_RESPONSE' && typeof st.content === 'string' && st.content.trim()) {
      latestResponse = st.content.trim();
      if (!st.tool_calls || st.tool_calls.length === 0) {
        currentTool = null;
      }
    }
  }

  if (trace.length > 0) {
    worker.trace = trace.slice(-MAX_TRACE_ENTRIES);
  }
  worker.currentTool = worker.state === 'running' ? currentTool : null;
  if (latestResponse) {
    worker.lastResponse = latestResponse.slice(-MAX_ACCUMULATED_TEXT);
    worker.outputTail = worker.lastResponse
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-4);
  }
}

function ensureExternalKillWatcher() {
  if (externalKillTimer || activeProcesses.size === 0) return;
  externalKillTimer = setInterval(() => {
    if (activeProcesses.size === 0) {
      clearInterval(externalKillTimer);
      externalKillTimer = null;
      return;
    }
    const loaded = loadStateDetailed();
    if (!loaded.ok) return;
    for (const workerId of [...activeProcesses.keys()]) {
      const w = Object.values(loaded.state.workers).find((item) => item.id === workerId);
      if (!w || w.killed || w.state === 'dead') {
        killWorkerProcess(workerId);
      }
    }
  }, EXTERNAL_KILL_WATCH_MS);
  if (typeof externalKillTimer.unref === 'function') {
    externalKillTimer.unref();
  }
}

function killWorkerProcess(workerId) {
  const entry = activeProcesses.get(workerId);
  if (!entry) return false;
  activeProcesses.delete(workerId);

  const { child, rl } = entry;
  try {
    if (rl) rl.close();
  } catch (err) {
    console.error(`[omp-vibe-mcp] Failed closing stdout readline for ${workerId}:`, err.message);
  }

  const pid = child && child.pid;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch (err) {
      // taskkill exits 128 if process already terminated; ESRCH on POSIX
      if (err && err.code !== 'ESRCH' && err.status !== 128) {
        console.error(`[omp-vibe-mcp] Failed terminating worker ${workerId} (pid=${pid}):`, err.message);
      }
    }
    return true;
  }
  return false;
}

function cleanupAllWorkers() {
  if (externalKillTimer) {
    clearInterval(externalKillTimer);
    externalKillTimer = null;
  }
  for (const workerId of [...activeProcesses.keys()]) {
    killWorkerProcess(workerId);
  }
}

function appendBounded(current, chunk, maxLen) {
  const combined = current + chunk;
  return combined.length > maxLen ? combined.slice(combined.length - maxLen) : combined;
}

function startWorkerTurn(workerId, promptText, isInitialTurn = false) {
  const binRes = resolveAgyBinary();
  const state = loadStateOrThrow();
  const worker = Object.values(state.workers).find((w) => w.id === workerId);
  if (!worker) return;

  if (!binRes.ok) {
    worker.state = 'idle';
    worker.settledStatus = 'failed';
    worker.lastError = binRes.error;
    worker.currentTool = null;
    worker.pid = null;
    worker.lastActivityAt = Date.now();
    saveStateAtomic(state);
    return;
  }

  const model = worker.cli === 'fast' ? FAST_MODEL : GOOD_MODEL;
  const workspaceDir = (state.workspacePaths && state.workspacePaths[0]) || process.cwd();
  const fullPrompt = isInitialTurn ? `${WORKER_DIRECTIVES}\n\n# Assigned Task\n${promptText}` : promptText;

  const args = [
    '--model',
    model,
    '--mode',
    'auto',
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--output-format',
    'stream-json',
    '--add-dir',
    workspaceDir,
  ];

  if (!isInitialTurn && worker.conversationId && !worker.conversationId.startsWith('vibe-')) {
    args.push('--conversation', worker.conversationId);
  }

  args.push('-p', fullPrompt);

  worker.state = 'running';
  worker.settledStatus = null;
  worker.lastError = null;
  worker.turnStartedAt = Date.now();
  worker.turnMessage = promptText;
  worker.lastActivityAt = Date.now();
  worker.activeJobId = `${worker.id}-t${worker.turns}`;
  saveStateOrThrow(state);

  const isJsWrapper = /\.(m?js|cjs)$/i.test(binRes.path);
  const spawnCmd = isJsWrapper ? process.execPath : binRes.path;
  const spawnArgs = isJsWrapper ? [binRes.path, ...args] : args;

  let child;
  try {
    child = spawn(spawnCmd, spawnArgs, {
      cwd: workspaceDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    console.error(`[omp-vibe-mcp] Synchronous spawn failure for worker ${workerId}:`, err.message);
    const loadedErr = loadStateDetailed();
    if (loadedErr.ok) {
      const wErr = Object.values(loadedErr.state.workers).find((item) => item.id === workerId);
      if (wErr) {
        wErr.state = 'idle';
        wErr.settledStatus = 'failed';
        wErr.lastError = `Failed to launch agy worker: ${err.message}`;
        wErr.currentTool = null;
        wErr.pid = null;
        wErr.lastActivityAt = Date.now();
        saveStateAtomic(loadedErr.state);
      }
    }
    return;
  }

  const rl = createInterface({ input: child.stdout });
  activeProcesses.set(worker.id, { child, rl });
  ensureExternalKillWatcher();

  // Persist child PID
  {
    const loadedPid = loadStateDetailed();
    if (loadedPid.ok) {
      const w = Object.values(loadedPid.state.workers).find((item) => item.id === workerId);
      if (w) {
        w.pid = child.pid || null;
        saveStateAtomic(loadedPid.state);
      }
    }
  }

  let accumulatedText = '';
  let stderrText = '';
  let lastTranscriptSyncAt = 0;
  let finalized = false;

  const finalizeTurn = ({ failedError = null, code = 0, signal = null }) => {
    if (finalized) return;
    finalized = true;

    activeProcesses.delete(workerId);
    try {
      rl.close();
    } catch (err) {
      console.error(`[omp-vibe-mcp] Error closing readline for ${workerId}:`, err.message);
    }

    const loaded = loadStateDetailed();
    if (!loaded.ok) {
      console.error(`[omp-vibe-mcp] Cannot finalize worker ${workerId}: ${loaded.error}`);
      return;
    }
    const st = loaded.state;
    const w = Object.values(st.workers).find((item) => item.id === workerId);
    if (!w) return;

    syncWorkerFromBrainTranscript(w);
    w.currentTool = null;
    w.pid = null;
    w.lastDurationMs = Math.max(0, Date.now() - (w.turnStartedAt || Date.now()));
    w.lastActivityAt = Date.now();

    if (w.killed) {
      w.state = 'dead';
      w.settledStatus = 'cancelled';
      w.queue = [];
      w.queued = 0;
      saveStateAtomic(st);
      return;
    }

    if (failedError) {
      w.state = 'idle';
      w.settledStatus = 'failed';
      w.lastError = String(failedError).trim().slice(0, 1000);
      saveStateAtomic(st);
      return;
    }

    if (code !== 0 || signal) {
      w.state = 'idle';
      w.settledStatus = 'failed';
      const detail = stderrText.trim() || `Worker exited with ${signal ? `signal ${signal}` : `exit code ${code}`}`;
      w.lastError = detail.slice(0, 1000);
    } else {
      w.state = 'idle';
      w.settledStatus = 'completed';
      w.lastError = null;
    }

    // Drain queued messages into the next turn automatically only if previous turn completed cleanly
    if (w.settledStatus === 'completed' && Array.isArray(w.queue) && w.queue.length > 0) {
      const nextDirective = w.queue.join('\n\n');
      w.queue = [];
      w.queued = 0;
      w.turns = (w.turns || 1) + 1;
      saveStateAtomic(st);
      startWorkerTurn(workerId, nextDirective, false);
      return;
    }

    w.queued = Array.isArray(w.queue) ? w.queue.length : 0;
    saveStateAtomic(st);
  };

  child.on('error', (err) => {
    console.error(`[omp-vibe-mcp] Failed to launch worker ${workerId}:`, err.message);
    finalizeTurn({ failedError: `Failed to launch agy worker: ${err.message}` });
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const loaded = loadStateDetailed();
    if (!loaded.ok) return;
    const st = loaded.state;
    const w = Object.values(st.workers).find((item) => item.id === workerId);
    if (!w) return;

    // Respect external kills (from /vibe off hook or sidecar panel) immediately
    if (w.killed || w.state === 'dead') {
      killWorkerProcess(workerId);
      return;
    }

    w.lastActivityAt = Date.now();
    try {
      const evt = JSON.parse(trimmed);
      const cid = evt.conversationId || evt.conversation_id || evt.sessionId;
      if (cid && (!w.conversationId || w.conversationId.startsWith('vibe-'))) {
        delete st.workers[w.key];
        w.conversationId = cid;
        w.key = cid;
        st.workers[cid] = w;
      }
      if (evt.toolCall || evt.tool_call) {
        const tc = evt.toolCall || evt.tool_call;
        const label = summarizeToolCall(tc);
        w.trace = Array.isArray(w.trace) ? w.trace : [];
        w.trace.push(label);
        if (w.trace.length > MAX_TRACE_ENTRIES) {
          w.trace = w.trace.slice(-MAX_TRACE_ENTRIES);
        }
        w.currentTool = label;
      }
      if (typeof evt.text === 'string' || typeof evt.content === 'string' || typeof evt.delta === 'string') {
        const chunk = evt.text ?? evt.content ?? evt.delta;
        accumulatedText = appendBounded(accumulatedText, chunk, MAX_ACCUMULATED_TEXT);
        w.lastResponse = accumulatedText.trim();
        w.outputTail = w.lastResponse
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-4);
      }
      if (typeof evt.result === 'string' && evt.result.trim()) {
        accumulatedText = evt.result.trim().slice(-MAX_ACCUMULATED_TEXT);
        w.lastResponse = accumulatedText;
        w.outputTail = accumulatedText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-4);
      }
    } catch {
      accumulatedText = appendBounded(
        accumulatedText,
        (accumulatedText ? '\n' : '') + trimmed,
        MAX_ACCUMULATED_TEXT,
      );
      w.lastResponse = accumulatedText.trim();
      w.outputTail = w.lastResponse
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-4);
    }

    const now = Date.now();
    if (now - lastTranscriptSyncAt >= TRANSCRIPT_SYNC_THROTTLE_MS) {
      lastTranscriptSyncAt = now;
      syncWorkerFromBrainTranscript(w);
    }
    saveStateAtomic(st);
  });

  child.stderr.on('data', (chunk) => {
    stderrText = appendBounded(stderrText, chunk.toString('utf8'), MAX_STDERR_TEXT);
  });

  child.on('close', (code, signal) => {
    finalizeTurn({ code, signal });
  });
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '0.0s';
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

function renderTvWallText(state, parentId) {
  const allWorkers = Object.values(state.workers).filter((w) => w.parentId === parentId);
  const liveScreens = allWorkers.filter((w) => !w.killed);
  const killedIds = allWorkers.filter((w) => w.killed).map((w) => w.id);

  if (liveScreens.length === 0 && killedIds.length === 0) {
    return 'No active worker sessions. Use `vibe_spawn` to start a `fast` or `good` worker.';
  }

  const blocks = [];
  for (const w of liveScreens) {
    syncWorkerFromBrainTranscript(w);
    const live = w.state === 'running' || w.state === 'starting';
    const icon = live ? '◐' : w.settledStatus === 'failed' ? '!' : w.state === 'idle' ? '✓' : '✕';
    const qLen = Array.isArray(w.queue) ? w.queue.length : 0;
    const qSuffix = qLen > 0 ? `+${qLen}q` : '';
    const dur = live
      ? formatDuration(Date.now() - (w.turnStartedAt || Date.now()))
      : formatDuration(w.lastDurationMs || 0);
    const header = `╭─ ${icon} [${String(w.cli || '').toUpperCase()}] ${w.id} · ${w.settledStatus || w.state} · ${w.turns}t${qSuffix} · ${dur} · ${w.model || 'unrecorded'}`;
    const rows = [header];

    if (w.turnMessage) {
      const oneLinePrompt = w.turnMessage.replace(/\s+/g, ' ').trim().slice(0, 96);
      rows.push(`│ > ${oneLinePrompt}`);
    }
    const traceSlice = (w.trace || []).slice(-4);
    for (const t of traceSlice) {
      rows.push(`│ └─ ${t}`);
    }
    if (live && w.currentTool) {
      rows.push(`│ └─ ${w.currentTool} ▌`);
    }
    if (w.lastError) {
      rows.push(`│ [error] ${w.lastError.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    const outSlice = (w.outputTail || []).slice(-2);
    for (const o of outSlice) {
      rows.push(`│ ${o.slice(0, 105)}`);
    }
    const transcriptLink =
      w.conversationId && !w.conversationId.startsWith('vibe-')
        ? `conversation://${w.conversationId}`
        : `history://${w.id}`;
    rows.push(`╰─ transcript: ${transcriptLink}`);
    blocks.push(rows.join('\n'));
  }

  if (killedIds.length > 0) {
    blocks.push(`Killed: ${killedIds.join(', ')} (${killedIds.length})`);
  }

  return blocks.join('\n\n');
}

function formatSettledVibeTurn(w) {
  syncWorkerFromBrainTranscript(w);
  const trace = w.trace || [];
  const traceLines = trace.slice(-10).map((t) => `- ${t}`);
  const overflow = trace.length > 10 ? `\n- … ${trace.length - 10} earlier tool call(s) not shown` : '';
  const dur = formatDuration(
    typeof w.lastDurationMs === 'number' ? w.lastDurationMs : Date.now() - (w.turnStartedAt || Date.now()),
  );
  const transcriptLink =
    w.conversationId && !w.conversationId.startsWith('vibe-')
      ? `conversation://${w.conversationId}`
      : `history://${w.id}`;

  return `<vibe-turn session="${w.id}" cli="${w.cli}" turn="${w.turns}" status="${w.settledStatus || 'completed'}" duration="${dur}" model="${w.model || ''}">
<activity tool-calls="${trace.length}">
${traceLines.join('\n')}${overflow}
</activity>
<response>
${w.lastResponse || '(No text output returned)'}
</response>${w.lastError ? `\n<error>${w.lastError}</error>` : ''}
Session \`${w.id}\` is idle and retains this conversation — continue it with vibe_send. Transcript: ${transcriptLink}
</vibe-turn>`;
}

// =============================================================================
// Tool Implementations
// =============================================================================

async function handleVibeMode(args) {
  const state = loadStateOrThrow();
  const parentId = resolveParentId(state, args.conversationId);
  const session = state.sessions[parentId] || { enabled: false, updatedAt: Date.now() };
  const action = String(args.action || 'status').trim().toLowerCase();

  if (action === 'on' || action === 'enter' || action === 'enable') {
    session.enabled = true;
    session.updatedAt = Date.now();
    state.sessions[parentId] = session;
    saveStateOrThrow(state);
    return `🟢 Vibe Mode ON for session \`${parentId}\`.\nDirect tools (\`edit_file\`, \`write_file\`, \`run_command\`, \`manage_task\`, \`search_web\`, \`generate_image\`) are now DISABLED on the main session.\nWorker communication tools (\`vibe_spawn\`, \`vibe_send\`, \`vibe_wait\`, \`vibe_kill\`, \`vibe_list\`) are now OPEN.`;
  }

  if (action === 'off' || action === 'exit' || action === 'disable') {
    session.enabled = false;
    session.promptInjected = false;
    session.updatedAt = Date.now();
    state.sessions[parentId] = session;

    for (const w of Object.values(state.workers)) {
      if (w.parentId === parentId && !w.killed) {
        killWorkerProcess(w.id);
        w.state = 'dead';
        w.killed = true;
        w.killedReason = 'vibe-mode-off';
        w.settledStatus = 'cancelled';
        w.queue = [];
        w.queued = 0;
        w.pid = null;
        w.lastActivityAt = Date.now();
      }
    }
    saveStateOrThrow(state);
    return `⚪ Vibe Mode OFF for session \`${parentId}\`. All active worker sessions terminated and normal coding tools restored.`;
  }

  if (action === 'toggle') {
    return handleVibeMode({ action: session.enabled ? 'off' : 'on', conversationId: parentId });
  }

  if (action === 'status') {
    return `Vibe Mode is currently **${session.enabled ? 'ON (Director Mode)' : 'OFF (Normal Mode)'}** for session \`${parentId}\`.\n\n${renderTvWallText(state, parentId)}`;
  }

  throw new Error(`Invalid vibe_mode action "${args.action}". Must be "on", "off", "toggle", or "status".`);
}

async function handleVibeSpawn(args) {
  const cli = String(args.cli || '').toLowerCase();
  if (cli !== 'fast' && cli !== 'good') {
    throw new Error('Invalid `cli` parameter: must be "fast" or "good".');
  }
  const prompt = String(args.prompt || '').trim();
  if (!prompt) {
    throw new Error('`prompt` parameter is required and must be non-empty.');
  }

  const binRes = resolveAgyBinary();
  if (!binRes.ok) {
    throw new Error(binRes.error);
  }

  const state = loadStateOrThrow();
  const parentId = resolveParentId(state, args.conversationId);

  // Preserve existing session fields (prewalk, promptInjected, prewalkNeedsTodo) instead of clobbering!
  const prevSession = state.sessions[parentId] || {};
  state.sessions[parentId] = {
    ...prevSession,
    enabled: true,
    updatedAt: Date.now(),
  };

  const existingIds = new Set(Object.values(state.workers).map((w) => w.id));
  const workerId = sanitizeName(args.name, existingIds);
  const tempKey = `vibe-${workerId}-${Date.now()}`;
  const model = cli === 'fast' ? FAST_MODEL : GOOD_MODEL;
  const jobId = `${workerId}-t1`;
  const now = Date.now();

  state.workers[tempKey] = {
    key: tempKey,
    id: workerId,
    conversationId: tempKey,
    parentId,
    cli,
    role: `[${cli.toUpperCase()}] ${workerId}`,
    model,
    state: 'starting',
    killed: false,
    killedReason: null,
    settledStatus: null,
    turns: 1,
    reportedTurn: 0,
    queued: 0,
    queue: [],
    pid: null,
    spawnedAt: now,
    turnStartedAt: now,
    turnMessage: prompt,
    trace: [],
    outputTail: [],
    lastResponse: '',
    lastError: null,
    lastDurationMs: null,
    lastActivityAt: now,
    activeJobId: jobId,
  };
  saveStateOrThrow(state);

  startWorkerTurn(workerId, prompt, true);

  const previewLine = prompt.replace(/\s+/g, ' ').slice(0, 96);
  return [
    `╭─ vibe_spawn · [${cli.toUpperCase()}] ${workerId} (${model}) · 1t`,
    `│ > ${previewLine}▌`,
    `╰─ Spawned ${cli} session \`${workerId}\` (turn job \`${jobId}\`).`,
    ``,
    `Spawned ${cli} session \`${workerId}\` (turn job \`${jobId}\`). The turn result can be collected with \`vibe_wait\` — keep directing or spawning other sessions meanwhile. Continue this one with \`vibe_send\` \`${workerId}\`.`,
  ].join('\n');
}

async function handleVibeSend(args) {
  const sessionKey = String(args.session || '').trim();
  const message = String(args.message || '').trim();
  if (!sessionKey || !message) {
    throw new Error('Both `session` and `message` parameters are required.');
  }

  const state = loadStateOrThrow();
  const parentId = resolveParentId(state, args.conversationId);
  const worker = findWorker(state, parentId, sessionKey);
  if (!worker) {
    throw new Error(`Unknown worker session "${sessionKey}". Call \`vibe_list\` to inspect active sessions.`);
  }
  if (worker.killed || worker.state === 'dead') {
    throw new Error(`Worker session "${worker.id}" is dead/terminated and cannot receive new messages.`);
  }

  const previewLine = message.replace(/\s+/g, ' ').slice(0, 96);

  if (worker.state === 'running' || worker.state === 'starting') {
    worker.queue = Array.isArray(worker.queue) ? worker.queue : [];
    worker.queue.push(message);
    worker.queued = worker.queue.length;
    worker.lastActivityAt = Date.now();
    saveStateOrThrow(state);

    return [
      `╭─ vibe_send · [${String(worker.cli || '').toUpperCase()}] ${worker.id} · queued (+${worker.queue.length}q)`,
      `│ > ${previewLine}▌`,
      `╰─ Queued for automatic next turn on \`${worker.id}\`.`,
    ].join('\n');
  }

  worker.turns = (worker.turns || 1) + 1;
  saveStateOrThrow(state);
  startWorkerTurn(worker.id, message, false);

  const jobId = `${worker.id}-t${worker.turns}`;
  return [
    `╭─ vibe_send · [${String(worker.cli || '').toUpperCase()}] ${worker.id} · turn ${worker.turns}t`,
    `│ > ${previewLine}▌`,
    `╰─ Started turn \`${jobId}\` on session \`${worker.id}\`.`,
  ].join('\n');
}

async function handleVibeWait(args) {
  const timeoutSec = Math.max(1, Math.min(300, Number(args.timeout) || 30));
  const watchIds = Array.isArray(args.sessions) && args.sessions.length > 0 ? new Set(args.sessions) : null;
  const deadline = Date.now() + timeoutSec * 1000;

  while (Date.now() < deadline) {
    const state = loadStateOrThrow();
    const parentId = resolveParentId(state, args.conversationId);
    const candidates = Object.values(state.workers).filter((w) => {
      if (w.parentId !== parentId || w.killed) return false;
      if (watchIds && !watchIds.has(w.id) && !watchIds.has(w.conversationId)) return false;
      return true;
    });

    if (candidates.length === 0) {
      return `No matching active worker sessions to wait on.\n\n${renderTvWallText(state, parentId)}`;
    }

    const running = candidates.filter((w) => w.state === 'running' || w.state === 'starting');
    const newlySettled = candidates.filter(
      (w) => w.state === 'idle' && w.settledStatus && (w.reportedTurn || 0) < (w.turns || 1),
    );

    if (newlySettled.length > 0) {
      for (const w of newlySettled) {
        w.reportedTurn = w.turns || 1;
      }
      saveStateOrThrow(state);
      const turnBlocks = newlySettled.map((w) => formatSettledVibeTurn(w)).join('\n\n');
      return `${turnBlocks}\n\n# Live TV Wall\n\`\`\`text\n${renderTvWallText(state, parentId)}\n\`\`\``;
    }

    if (running.length === 0) {
      // No worker is in flight and every idle worker's latest turn was already reported.
      // If caller targeted explicit sessions, still include their latest settled turn; otherwise report clearly.
      const settled = candidates.filter((w) => w.state === 'idle' && w.settledStatus);
      if (watchIds && settled.length > 0) {
        const turnBlocks = settled.map((w) => formatSettledVibeTurn(w)).join('\n\n');
        return `${turnBlocks}\n\n# Live TV Wall\n\`\`\`text\n${renderTvWallText(state, parentId)}\n\`\`\``;
      }
      return `All matching worker turns have already settled and been reported. Send a new instruction via \`vibe_send\` or spawn a new worker.\n\n# Live TV Wall\n\`\`\`text\n${renderTvWallText(state, parentId)}\n\`\`\``;
    }

    await new Promise((r) => setTimeout(r, 800));
  }

  const finalState = loadStateOrThrow();
  const parentId = resolveParentId(finalState, args.conversationId);
  return `vibe_wait timed out after ${timeoutSec}s (workers still running). Re-issue \`vibe_wait\` to keep waiting.\n\n# Live TV Wall\n\`\`\`text\n${renderTvWallText(finalState, parentId)}\n\`\`\``;
}

async function handleVibeKill(args) {
  const sessionKey = String(args.session || '').trim();
  if (!sessionKey) {
    throw new Error('`session` parameter is required.');
  }
  const state = loadStateOrThrow();
  const parentId = resolveParentId(state, args.conversationId);
  const worker = findWorker(state, parentId, sessionKey);
  if (!worker) {
    throw new Error(`Unknown worker session "${sessionKey}".`);
  }

  const cancelledTurn = killWorkerProcess(worker.id) || worker.state === 'running' || worker.state === 'starting';
  worker.state = 'dead';
  worker.killed = true;
  worker.killedReason = 'vibe-kill';
  worker.settledStatus = 'cancelled';
  worker.queue = [];
  worker.queued = 0;
  worker.pid = null;
  worker.currentTool = null;
  worker.lastActivityAt = Date.now();
  saveStateOrThrow(state);

  const transcriptLink =
    worker.conversationId && !worker.conversationId.startsWith('vibe-')
      ? `conversation://${worker.conversationId}`
      : `history://${worker.id}`;

  return `Terminated worker session \`${worker.id}\` (cancelledTurn=${cancelledTurn}). Transcript remains readable at ${transcriptLink}.\n\n\`\`\`text\n${renderTvWallText(state, parentId)}\n\`\`\``;
}

async function handleVibeList(args) {
  const state = loadStateOrThrow();
  const parentId = resolveParentId(state, args && args.conversationId);
  return `# Vibe Worker Roster & TV Wall\n\`\`\`text\n${renderTvWallText(state, parentId)}\n\`\`\``;
}

function prewalkStatusText(state, parentId) {
  const session = state.sessions[parentId] || {};
  const pw = getPrewalk(session);
  if (pw.armed) {
    return `Prewalk ARMED for \`${pw.into}\` (session \`${parentId}\`) — todo gate ${pw.todoSeen ? 'OPEN' : 'waiting for `manage_task`'}; handoff fires on the first edit after todos.`;
  }
  if (pw.done) {
    return `Prewalk handed off to \`${pw.into}\` (session \`${parentId}\`); one-shot consumed.`;
  }
  return `Prewalk OFF (session \`${parentId}\`).`;
}

async function handleVibePrewalk(args) {
  const state = loadStateOrThrow();
  const parentId = resolveParentId(state, args.conversationId);
  const session = state.sessions[parentId] || { enabled: false, updatedAt: Date.now() };
  const action = String(args.action || 'status').trim().toLowerCase();
  const existing = getPrewalk(session);
  const into = normalizePrewalkInto(args.into || existing.into || 'fast');

  if (action === 'arm' || action === 'on' || action === 'enable' || action === 'start') {
    if (existing.armed) {
      return `${prewalkStatusText(state, parentId)} Existing one-shot target preserved.`;
    }
    session.prewalk = { armed: true, into, todoSeen: false, done: false, nudgePending: true, armedAt: Date.now() };
    session.prewalkNeedsTodo = false;
    session.updatedAt = Date.now();
    state.sessions[parentId] = session;
    saveStateOrThrow(state);
    return `🟡 Prewalk ARMED for \`${into}\` (session \`${parentId}\`). Investigate, create ordered todos via \`manage_task\`, then make one representative edit — the first edit after todos hands off to implementation mode (one-shot).`;
  }

  if (action === 'restart' || action === 'redo' || action === 'again') {
    session.prewalk = { armed: true, into, todoSeen: false, done: false, nudgePending: true, armedAt: Date.now() };
    session.prewalkNeedsTodo = false;
    session.updatedAt = Date.now();
    state.sessions[parentId] = session;
    saveStateOrThrow(state);
    return `🔁 Prewalk RE-ARMED for \`${into}\` (session \`${parentId}\`).`;
  }

  if (action === 'off' || action === 'disable' || action === 'stop' || action === 'cancel') {
    session.prewalk = { armed: false, into: 'fast', todoSeen: false, done: false };
    session.prewalkNeedsTodo = false;
    session.updatedAt = Date.now();
    state.sessions[parentId] = session;
    saveStateOrThrow(state);
    return `⚪ Prewalk OFF (session \`${parentId}\`). Pending handoff cancelled; session model unchanged.`;
  }

  if (action === 'status') {
    return `${prewalkStatusText(state, parentId)}\n\n${renderTvWallText(state, parentId)}`;
  }

  throw new Error(`Invalid vibe_prewalk action "${args.action}". Must be "arm", "restart", "off", or "status".`);
}

// =============================================================================
// MCP JSON-RPC 2.0 Stdio Server
// =============================================================================

const TOOLS = [
  {
    name: 'vibe_spawn',
    description:
      'Starts a persistent conversational coding-agent worker session (edit, bash/pwsh, grep, read, everything).\n\nCLI flavor by task:\n- `fast`: low-latency model (Flash); mechanical, well-specified work (renames, boilerplate, running tests, data collection).\n- `good`: strong model (Pro); hard work (design, debugging, multi-file changes, judgment calls, reviewing fast output).\n\nReturns session id immediately. Session persists after turn and remembers whole conversation; follow up with `vibe_send` and NEVER spawn a second session for the same workstream.',
    inputSchema: {
      type: 'object',
      properties: {
        cli: {
          type: 'string',
          enum: ['fast', 'good'],
          description: 'Worker tier: "fast" (low-latency Flash model) or "good" (high-intelligence Pro model).',
        },
        prompt: {
          type: 'string',
          description:
            'First session instruction. Worker starts with NO context beyond it; include files, constraints, acceptance criteria.',
        },
        name: {
          type: 'string',
          description: 'Optional session label (<= 48 chars, kebab-case); otherwise generated.',
        },
      },
      required: ['cli', 'prompt'],
    },
  },
  {
    name: 'vibe_send',
    description:
      'Send a worker session message by id from `vibe_spawn`/`vibe_list`. Session retains full conversation history; refer naturally ("now do the same for the other module"). Never re-explain prior context.',
    inputSchema: {
      type: 'object',
      properties: {
        session: {
          type: 'string',
          description: 'Worker session id (or conversationId) from vibe_spawn / vibe_list.',
        },
        message: {
          type: 'string',
          description: 'Follow-up instruction, correction, scope change, or review request.',
        },
      },
      required: ['session', 'message'],
    },
  },
  {
    name: 'vibe_wait',
    description:
      'Blocks until ONE watched session finishes its current turn or the timeout elapses — not until all finish. Re-issue to keep waiting. Returns the settled `<vibe-turn>` activity trace + worker response and the live TV Wall.',
    inputSchema: {
      type: 'object',
      properties: {
        sessions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Worker session ids to watch. Omit to watch every session with a turn in flight.',
        },
        timeout: {
          type: 'number',
          description: 'Seconds to wait (default 30).',
        },
      },
    },
  },
  {
    name: 'vibe_kill',
    description:
      'Terminates worker session: aborts in-flight turn, if any, and discards session from active wall while keeping transcript readable.',
    inputSchema: {
      type: 'object',
      properties: {
        session: {
          type: 'string',
          description: 'Worker session id to terminate.',
        },
      },
      required: ['session'],
    },
  },
  {
    name: 'vibe_list',
    description:
      'Worker-session roster & TV Wall: id, CLI flavor (`fast`/`good`), state (`starting`/`running`/`idle`/`dead`), model, turn count, queued messages, and latest tool-call activity.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'vibe_mode',
    description:
      'Toggle or inspect Vibe Mode state for the current main session ("on" disables direct edit/write/command tools on the main session and unlocks vibe_spawn/vibe_send/vibe_wait/vibe_kill/vibe_list; "off" kills remaining workers and restores normal tools).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['on', 'off', 'toggle', 'status'],
          description: 'Action to perform: "on", "off", "toggle", or "status".',
        },
        conversationId: {
          type: 'string',
          description: 'Optional target conversation ID (defaults to active parent conversation).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'vibe_prewalk',
    description:
      'Arm, restart, cancel, or inspect the Prewalk one-shot planning-to-implementation handoff for the current session ("arm" waits for todos via manage_task plus the first file edit, then steers fast implementation mode; "restart" re-arms after a handoff; "off" cancels; "status" reports). Same lifecycle as the /prewalk slash command.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['arm', 'restart', 'off', 'status'],
          description: 'Action to perform: "arm", "restart", "off", or "status" (default).',
        },
        into: {
          type: 'string',
          description: 'Handoff implementation tier: "fast" (default, @smol equivalent) or "good".',
        },
        conversationId: {
          type: 'string',
          description: 'Optional target conversation ID (defaults to active parent conversation).',
        },
      },
    },
  },
];

function sendJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rlServer = createInterface({ input: process.stdin });

rlServer.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    console.error('[omp-vibe-mcp] Malformed JSON-RPC line:', err.message);
    sendJsonRpc({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${err.message}` },
    });
    return;
  }

  if (!req || typeof req !== 'object') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request: expected JSON object' },
    });
    return;
  }

  const { id, method, params } = req;

  if (method === 'initialize') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'omp-vibe',
          version: '1.0.0',
        },
      },
    });
    return;
  }

  if (method === 'notifications/initialized') {
    return;
  }

  if (method === 'tools/list') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOLS,
      },
    });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};
    try {
      let textResult = '';
      if (toolName === 'vibe_spawn') {
        textResult = await handleVibeSpawn(args);
      } else if (toolName === 'vibe_send') {
        textResult = await handleVibeSend(args);
      } else if (toolName === 'vibe_wait') {
        textResult = await handleVibeWait(args);
      } else if (toolName === 'vibe_kill') {
        textResult = await handleVibeKill(args);
      } else if (toolName === 'vibe_list') {
        textResult = await handleVibeList(args);
      } else if (toolName === 'vibe_mode') {
        textResult = await handleVibeMode(args);
      } else if (toolName === 'vibe_prewalk') {
        textResult = await handleVibePrewalk(args);
      } else {
        throw new Error(`Unknown tool: ${toolName}`);
      }

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: textResult }],
        },
      });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err.message}` }],
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
});

rlServer.on('close', () => {
  cleanupAllWorkers();
});

process.on('SIGINT', () => {
  cleanupAllWorkers();
  process.exit(0);
});

process.on('SIGTERM', () => {
  cleanupAllWorkers();
  process.exit(0);
});
