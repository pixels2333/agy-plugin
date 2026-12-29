// Shared atomic state, transcript tail reader, and Prewalk helpers for omp-vibe.
// Used by hooks/vibe-hook.mjs, mcp/vibe-mcp-server.mjs, and sidecars/vibe-panel/panel-core.mjs.

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const PREWALK_DEFAULT_INTO = 'fast';
export const DEFAULT_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
export const DEFAULT_TRANSCRIPT_MAX_LINES = 400;

const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// In-memory mtime/size cache for tail transcript reads (keyed by `${path}|${maxBytes}|${maxLines}`)
const transcriptCache = new Map();
const MAX_TRANSCRIPT_CACHE_ENTRIES = 32;

export function getStatePath() {
  const override = process.env.OMP_VIBE_STATE_PATH && process.env.OMP_VIBE_STATE_PATH.trim();
  return override || join(homedir(), '.gemini', 'antigravity', 'omp-vibe-state.json');
}

export function getBrainDir() {
  const override = process.env.OMP_VIBE_BRAIN_DIR && process.env.OMP_VIBE_BRAIN_DIR.trim();
  return override || join(homedir(), '.gemini', 'antigravity', 'brain');
}

export function createEmptyState() {
  return {
    lastParentId: null,
    workspacePaths: [],
    sessions: {},
    workers: {},
  };
}

function normalizeStateObject(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('State file root must be a JSON object');
  }
  return {
    lastParentId: typeof parsed.lastParentId === 'string' && parsed.lastParentId.trim() ? parsed.lastParentId : null,
    workspacePaths: Array.isArray(parsed.workspacePaths)
      ? parsed.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
      : [],
    sessions: parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
      ? parsed.sessions
      : {},
    workers: parsed.workers && typeof parsed.workers === 'object' && !Array.isArray(parsed.workers)
      ? parsed.workers
      : {},
  };
}

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const arr = new Int32Array(sab);
    Atomics.wait(arr, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait only if SharedArrayBuffer is unavailable
    }
  }
}

/**
 * Loads omp-vibe state with honest error reporting.
 * Retries briefly on transient EBUSY/EPERM or partial JSON during concurrent writes.
 */
export function loadStateDetailed(statePath = getStatePath()) {
  if (!existsSync(statePath)) {
    return {
      ok: true,
      exists: false,
      error: null,
      path: statePath,
      state: createEmptyState(),
    };
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = readFileSync(statePath, 'utf8');
      if (!raw.trim()) {
        throw new Error('State file is empty');
      }
      const parsed = JSON.parse(raw);
      return {
        ok: true,
        exists: true,
        error: null,
        path: statePath,
        state: normalizeStateObject(parsed),
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) sleepSync(20 * (attempt + 1));
    }
  }

  return {
    ok: false,
    exists: true,
    error: lastErr ? lastErr.message : 'Failed to read state file',
    path: statePath,
    state: createEmptyState(),
  };
}

/**
 * Atomically writes omp-vibe state via temp file + rename, with Windows EPERM/EBUSY retries.
 * Returns { ok: boolean, error: string | null, path: string }.
 */
export function saveStateAtomic(state, statePath = getStatePath()) {
  const dir = dirname(statePath);
  const payload = JSON.stringify(state, null, 2);
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;

  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, payload, 'utf8');

    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmpPath, statePath);
        return { ok: true, error: null, path: statePath };
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        break;
      }
    }

    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch (cleanupErr) {
      console.error(`[omp-vibe] Failed to remove temp state file ${tmpPath}:`, cleanupErr.message);
    }

    const message = lastErr ? lastErr.message : 'Atomic rename failed';
    console.error(`[omp-vibe] Failed to save state at ${statePath}:`, message);
    return { ok: false, error: message, path: statePath };
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch (cleanupErr) {
      console.error(`[omp-vibe] Failed to remove temp state file ${tmpPath}:`, cleanupErr.message);
    }
    console.error(`[omp-vibe] Failed to save state at ${statePath}:`, err.message);
    return { ok: false, error: err.message, path: statePath };
  }
}

export function isValidConversationId(convId) {
  if (typeof convId !== 'string') return false;
  const trimmed = convId.trim();
  if (!trimmed || trimmed === 'global') return false;
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return false;
  }
  return SAFE_CONV_ID_RE.test(trimmed);
}

export function resolveSafeTranscriptPath(convId, brainDir = getBrainDir()) {
  if (!convId || convId === 'global') {
    return { status: 'global_session', path: null, error: null };
  }
  if (!isValidConversationId(convId)) {
    return { status: 'invalid_id', path: null, error: `Invalid conversationId: ${String(convId).slice(0, 80)}` };
  }

  const root = resolve(brainDir);
  const logDir = resolve(root, convId, '.system_generated', 'logs');
  const rel = relative(root, logDir);
  if (!rel || rel === '..' || rel.startsWith('..') || isAbsolute(rel)) {
    return { status: 'invalid_id', path: null, error: 'Conversation path escapes brain directory' };
  }

  const fullPath = join(logDir, 'transcript_full.jsonl');
  if (existsSync(fullPath)) return { status: 'ok', path: fullPath, error: null };
  const compactPath = join(logDir, 'transcript.jsonl');
  if (existsSync(compactPath)) return { status: 'ok', path: compactPath, error: null };
  return { status: 'not_found', path: null, error: null };
}

/**
 * Reads a bounded tail of a conversation's brain transcript JSONL.
 * Avoids full-file reads on multi-MB transcripts and skips any split leading UTF-8/JSON line.
 */
export function readTranscriptTail(
  convId,
  {
    brainDir = getBrainDir(),
    maxBytes = DEFAULT_TRANSCRIPT_TAIL_BYTES,
    maxLines = DEFAULT_TRANSCRIPT_MAX_LINES,
  } = {},
) {
  const resolved = resolveSafeTranscriptPath(convId, brainDir);
  if (resolved.status !== 'ok' || !resolved.path) {
    return {
      ok: resolved.status !== 'invalid_id',
      status: resolved.status,
      path: null,
      entries: [],
      parseErrors: 0,
      truncatedFile: false,
      error: resolved.error,
    };
  }

  const tPath = resolved.path;
  let st;
  try {
    st = statSync(tPath);
  } catch (err) {
    return {
      ok: false,
      status: 'read_error',
      path: tPath,
      entries: [],
      parseErrors: 0,
      truncatedFile: false,
      error: `Unable to stat transcript: ${err.message}`,
    };
  }

  const cacheKey = `${tPath}|${maxBytes}|${maxLines}`;
  const cached = transcriptCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.result;
  }

  let fd = null;
  try {
    const fileSize = st.size;
    if (fileSize === 0) {
      const emptyRes = {
        ok: true,
        status: 'ok',
        path: tPath,
        entries: [],
        parseErrors: 0,
        truncatedFile: false,
        error: null,
      };
      cacheTranscriptResult(cacheKey, st.mtimeMs, st.size, emptyRes);
      return emptyRes;
    }

    const startOffset = Math.max(0, fileSize - maxBytes);
    const bytesToRead = fileSize - startOffset;
    const buf = Buffer.allocUnsafe(bytesToRead);

    fd = openSync(tPath, 'r');
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const n = readSync(fd, buf, totalRead, bytesToRead - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    closeSync(fd);
    fd = null;

    // When starting mid-file, advance past the first newline byte (0x0A) before decoding UTF-8
    // so we never decode a split multi-byte UTF-8 sequence or partial JSON line.
    let sliceStart = 0;
    if (startOffset > 0) {
      const nlIndex = buf.indexOf(0x0a, 0);
      if (nlIndex === -1 || nlIndex + 1 >= totalRead) {
        sliceStart = totalRead;
      } else {
        sliceStart = nlIndex + 1;
      }
    }

    const text = buf.subarray(sliceStart, totalRead).toString('utf8');
    const rawLines = text.split(/\r?\n/);
    const tailLines = rawLines.length > maxLines ? rawLines.slice(rawLines.length - maxLines) : rawLines;

    const entries = [];
    let parseErrors = 0;
    for (const line of tailLines) {
      const s = line.trim();
      if (!s) continue;
      try {
        entries.push(JSON.parse(s));
      } catch {
        parseErrors += 1;
      }
    }

    const result = {
      ok: true,
      status: 'ok',
      path: tPath,
      entries,
      parseErrors,
      truncatedFile: startOffset > 0 || rawLines.length > maxLines,
      error: null,
    };
    cacheTranscriptResult(cacheKey, st.mtimeMs, st.size, result);
    return result;
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (closeErr) {
        console.error(`[omp-vibe] Failed to close transcript fd:`, closeErr.message);
      }
    }
    return {
      ok: false,
      status: 'read_error',
      path: tPath,
      entries: [],
      parseErrors: 0,
      truncatedFile: false,
      error: `Failed to read transcript: ${err.message}`,
    };
  }
}

function cacheTranscriptResult(key, mtimeMs, size, result) {
  if (transcriptCache.size >= MAX_TRANSCRIPT_CACHE_ENTRIES) {
    const oldestKey = transcriptCache.keys().next().value;
    if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
  }
  transcriptCache.set(key, { mtimeMs, size, result });
}

export function normalizePrewalkInto(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (!t) return PREWALK_DEFAULT_INTO;
  if (['fast', 'smol', 'flash', 'cheap', '@smol'].includes(t)) return 'fast';
  if (['good', 'pro', 'task', 'strong', '@task'].includes(t)) return 'good';
  return String(raw).trim().slice(0, 48);
}

export function getPrewalk(session) {
  const pw = (session && session.prewalk && typeof session.prewalk === 'object') ? session.prewalk : {};
  return {
    armed: Boolean(pw.armed),
    into: normalizePrewalkInto(pw.into || PREWALK_DEFAULT_INTO),
    todoSeen: Boolean(pw.todoSeen),
    done: Boolean(pw.done),
    justSwitched: Boolean(pw.justSwitched),
    nudgePending: Boolean(pw.nudgePending),
    armedAt: typeof pw.armedAt === 'number' ? pw.armedAt : null,
    handedOffAt: typeof pw.handedOffAt === 'number' ? pw.handedOffAt : null,
  };
}
