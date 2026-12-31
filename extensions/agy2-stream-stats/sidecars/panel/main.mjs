// Backend for Antigravity API & Token Stats UI Extension
import { execFile, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Response, SidecarApp } from 'sidecar_sdk';
import { registerAgy2UiRoutes } from './agy2-assets.mjs';

const execFileAsync = promisify(execFile);

// Ignore self-signed certificates for local HTTPS communication with language server
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const HERE = dirname(fileURLToPath(import.meta.url));
const STARTED_AT = Date.now();
const app = new SidecarApp();

// ---------------------------------------------------------------------------
// Static file serving
// ---------------------------------------------------------------------------
const readLocal = (name) => readFileSync(join(HERE, name), 'utf8');

app.page('/', () => new Response(readLocal('index.html'), { contentType: 'text/html; charset=utf-8', headers: { 'Cache-Control': 'no-cache' } }));
app.page('/app.js', () => new Response(readLocal('app.js'), { contentType: 'application/javascript; charset=utf-8', headers: { 'Cache-Control': 'no-cache' } }));
app.api('/styles.css', () => new Response(readLocal('styles.css'), { contentType: 'text/css; charset=utf-8', headers: { 'Cache-Control': 'no-cache' } }), 'GET');
app.api('/favicon.ico', () => {
  const logoPath = resolve(HERE, '..', '..', 'assets', 'logo.svg');
  if (existsSync(logoPath)) {
    return new Response(readFileSync(logoPath, 'utf8'), {
      contentType: 'image/svg+xml; charset=utf-8',
      headers: { 'Cache-Control': 'max-age=3600' },
    });
  }
  return new Response('', { status: 204 });
}, 'GET');
registerAgy2UiRoutes(app, HERE);

// ---------------------------------------------------------------------------
// Antigravity Language Server RPC Client
// ---------------------------------------------------------------------------
let cachedBaseUrl = null;
let cachedPort = null;
let cachedCsrf = null;
let cachedFromEnv = false;

function extractCsrfFromHtml(text) {
  const m = text.match(/"csrfToken"\s*:\s*"([^"]+)"/);
  return m ? m[1] : '';
}

function extractPortFromUrlOrAddr(addr) {
  const m = String(addr || '').match(/:(\d+)(?:\/|$)/);
  return m ? m[1] : '';
}

async function probeRpcEndpoint(baseUrl, csrf, timeoutMs = 2000) {
  try {
    const res = await fetch(
      `${baseUrl}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrf,
          'x-grpc-web': '1',
          'x-user-agent': 'antigravity',
        },
        body: JSON.stringify({ metadata: {} }),
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

function getLanguageServerProcessInfo() {
  const pids = new Set();
  let csrf = '';
  try {
    const psCmd =
      'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'language_server.exe\'\\" | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress"';
    const out = execSync(psCmd, { encoding: 'utf8', timeout: 5000 }).trim();
    if (out) {
      const parsed = JSON.parse(out);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const proc of list) {
        if (proc?.ProcessId != null) {
          pids.add(String(proc.ProcessId));
        }
        const cmd = proc?.CommandLine || '';
        const m = cmd.match(/--csrf_token[=\s]+([^\s"]+)/);
        if (m && m[1]) {
          csrf = m[1];
        }
      }
    }
  } catch (err) {
    console.error('[sidecar] Error querying language_server.exe process:', err.message);
  }

  if (pids.size === 0) {
    try {
      const tl = execSync('tasklist /fi "imagename eq language_server.exe" /fo csv', {
        encoding: 'utf8',
        timeout: 3000,
      });
      for (const match of tl.matchAll(/"language_server\.exe","(\d+)"/g)) {
        pids.add(match[1]);
      }
    } catch {}
  }

  return { pids, csrf };
}

async function probeLanguageServerPort(port, timeoutMs = 1500) {
  try {
    const res = await fetch(`https://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (res.ok && text.includes('csrfToken')) {
      return { ok: true, csrf: extractCsrfFromHtml(text) };
    }
  } catch {}
  return { ok: false, csrf: '' };
}

async function getLanguageServerAuth() {
  if (cachedBaseUrl && cachedCsrf) {
    if (cachedFromEnv) {
      return { baseUrl: cachedBaseUrl, port: cachedPort, csrf: cachedCsrf };
    }
    const probe = await probeLanguageServerPort(cachedPort, 1000);
    if (probe.ok) {
      if (probe.csrf) cachedCsrf = probe.csrf;
      return { baseUrl: cachedBaseUrl, port: cachedPort, csrf: cachedCsrf };
    }
    cachedBaseUrl = null;
    cachedPort = null;
    cachedCsrf = null;
    cachedFromEnv = false;
  }

  // Priority 1: 官方 Sidecar 宿主注入的环境变量 (Antigravity 2.34.0+ 不再在 CLI 暴露 --csrf_token)
  const envAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr && envCsrf && !envAddr.endsWith(':0')) {
    const cleanAddr = envAddr.replace(/\/+$/, '');
    const candidates = /^https?:\/\//i.test(cleanAddr)
      ? [cleanAddr]
      : [`http://${cleanAddr}`, `https://${cleanAddr}`];
    for (const baseUrl of candidates) {
      if (await probeRpcEndpoint(baseUrl, envCsrf, 2500)) {
        cachedBaseUrl = baseUrl;
        cachedPort = extractPortFromUrlOrAddr(cleanAddr);
        cachedCsrf = envCsrf;
        cachedFromEnv = true;
        return { baseUrl: cachedBaseUrl, port: cachedPort, csrf: cachedCsrf };
      }
    }
  }

  let procInfo = null;
  const getProcInfo = () => {
    if (!procInfo) procInfo = getLanguageServerProcessInfo();
    return procInfo;
  };

  // Priority 2: Legacy ui_port.txt fallback
  const candidatePaths = [
    join(homedir(), '.gemini', 'antigravity', 'ui_port.txt'),
    'd:\\programme\\antigravity-api-stats\\ui_port.txt',
  ];

  for (const p of candidatePaths) {
    if (existsSync(p)) {
      try {
        const pt = readFileSync(p, 'utf8').trim();
        if (pt) {
          const probe = await probeLanguageServerPort(pt, 1500);
          if (probe.ok) {
            const csrf = probe.csrf || envCsrf || getProcInfo().csrf;
            if (csrf) {
              cachedBaseUrl = `https://127.0.0.1:${pt}`;
              cachedPort = pt;
              cachedCsrf = csrf;
              cachedFromEnv = false;
              return { baseUrl: cachedBaseUrl, port: cachedPort, csrf: cachedCsrf };
            }
          }
        }
      } catch {}
    }
  }

  // Priority 3: Scan language_server.exe listening ports
  try {
    const { pids, csrf: procCsrf } = getProcInfo();
    const ns = execSync('netstat -ano', { encoding: 'utf8', timeout: 3000 });
    const ports = [];
    for (const line of ns.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (
        parts.length >= 5 &&
        parts[1]?.startsWith('127.0.0.1:') &&
        parts[3] === 'LISTENING' &&
        pids.has(parts[4])
      ) {
        ports.push(parts[1].split(':')[1]);
      }
    }

    for (const port of ports) {
      const probe = await probeLanguageServerPort(port, 1500);
      if (probe.ok) {
        const csrf = probe.csrf || envCsrf || procCsrf;
        if (csrf) {
          cachedBaseUrl = `https://127.0.0.1:${port}`;
          cachedPort = port;
          cachedCsrf = csrf;
          cachedFromEnv = false;
          try {
            writeFileSync(join(homedir(), '.gemini', 'antigravity', 'ui_port.txt'), port, 'utf8');
          } catch {}
          return { baseUrl: cachedBaseUrl, port, csrf };
        }
      }
    }
  } catch (err) {
    console.error('[sidecar] Error scanning language_server port:', err.message);
  }

  return null;
}

async function callRpc(method, body = {}, retried = false) {
  const auth = await getLanguageServerAuth();
  if (!auth) {
    throw new Error('无法连接到本地 Antigravity Language Server，请确认客户端正在运行');
  }

  const url = `${auth.baseUrl}/exa.language_server_pb.LanguageServerService/${method}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': auth.csrf,
        'x-grpc-web': '1',
        'x-user-agent': 'antigravity',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    if (!retried) {
      cachedBaseUrl = null;
      cachedPort = null;
      cachedCsrf = null;
      cachedFromEnv = false;
      return callRpc(method, body, true);
    }
    throw err;
  }

  if (res.status === 401 && !retried) {
    cachedBaseUrl = null;
    cachedPort = null;
    cachedCsrf = null;
    cachedFromEnv = false;
    return callRpc(method, body, true);
  }

  const text = await res.text();
  const idx = text.indexOf('{');
  if (idx < 0) {
    throw new Error(`RPC ${method} 返回空或非法数据 (HTTP ${res.status})`);
  }
  const json = JSON.parse(text.slice(idx));
  if (!res.ok || json.code === 'unauthenticated') {
    if (json.code === 'unauthenticated' && !retried) {
      cachedPort = null;
      cachedCsrf = null;
      return callRpc(method, body, true);
    }
    throw new Error(json.message || `RPC ${method} 请求失败 (HTTP ${res.status})`);
  }
  return json;
}

// ---------------------------------------------------------------------------
// Helpers & Model Label Resolution
// ---------------------------------------------------------------------------

function resolveWorkspaceDir() {
  const envDir = (process.env.AGY_STATS_DIR || '').trim();
  if (envDir) return envDir;

  const candidates = [];
  const add = (dir) => {
    const clean = String(dir || '').trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  const markerPath = join(HERE, '.workspace-root');
  if (existsSync(markerPath)) {
    try {
      add(readFileSync(markerPath, 'utf8').trim());
    } catch (err) {
      console.warn('[sidecar] Failed reading .workspace-root:', err.message);
    }
  }
  add(resolve(HERE, '..', '..', '..', '..'));
  add(process.cwd());

  for (const dir of candidates) {
    if (
      existsSync(join(dir, 'collect.py')) ||
      existsSync(join(dir, 'stats.json')) ||
      existsSync(join(dir, 'model_map.json'))
    ) {
      return dir;
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

const WORKSPACE_DIR = resolveWorkspaceDir();
let cachedModelMap = {};
let modelMapLoadedAt = 0;

function loadStaticModelMap() {
  const candidates = [
    join(WORKSPACE_DIR, 'model_map.json'),
    join(homedir(), '.gemini', 'antigravity', 'model_map.json'),
  ];
  const map = {};
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      Object.assign(map, JSON.parse(readFileSync(p, 'utf8')));
    } catch {}
  }
  return map;
}

function updateModelMapFromConfigs(cfgs = []) {
  const merged = { ...loadStaticModelMap(), ...cachedModelMap };
  for (const c of cfgs) {
    const id = c?.modelOrAlias?.model || c?.model;
    if (id && c?.label) {
      merged[id] = c.label;
    }
  }
  cachedModelMap = merged;
  modelMapLoadedAt = Date.now();
  return merged;
}

async function getModelLabelMap() {
  if (Date.now() - modelMapLoadedAt < 60_000 && Object.keys(cachedModelMap).length > 0) {
    return cachedModelMap;
  }
  const base = { ...loadStaticModelMap(), ...cachedModelMap };
  try {
    const raw = await callRpc('GetUserStatus', { metadata: {} });
    const cfgs = raw?.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
    return updateModelMapFromConfigs(cfgs);
  } catch {
    cachedModelMap = base;
    return base;
  }
}

function resolveModelLabel(enumOrName, fallback, modelMap) {
  if (enumOrName && modelMap[enumOrName]) return modelMap[enumOrName];
  if (fallback && modelMap[fallback]) return modelMap[fallback];
  if (fallback) return fallback;
  if (enumOrName && enumOrName.startsWith('MODEL_PLACEHOLDER_')) {
    return `未知模型 (${enumOrName.split('_').pop()})`;
  }
  return enumOrName || 'Unknown';
}

function parseSeconds(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val !== 'string') return null;
  const n = parseFloat(val);
  return Number.isFinite(n) ? n : null;
}

function parseIsoMs(val) {
  if (!val || typeof val !== 'string') return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeDecimalStr(val) {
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

function fracToExactPercent(frac) {
  if (typeof frac !== 'number' || !Number.isFinite(frac)) return 100;
  if (frac <= 0) return 0;
  if (frac >= 1) return 100;
  const s = normalizeDecimalStr(frac);
  const [intPart, fracPart = ''] = s.split('.');
  const paddedFrac = (fracPart + '00').slice(0, Math.max(2, fracPart.length));
  const scaled = `${intPart}${paddedFrac.slice(0, 2)}.${paddedFrac.slice(2)}`.replace(/^0+(?=\d)/, '');
  const trimmed = scaled.replace(/\.?0+$/, '');
  return Number(trimmed || '0');
}

function subtractExactDecimals(a, b) {
  const sa = normalizeDecimalStr(a);
  const sb = normalizeDecimalStr(b);
  const parseParts = (s) => {
    const neg = s.startsWith('-');
    const [ip, fp = ''] = (neg ? s.slice(1) : s).split('.');
    return { neg, ip, fp };
  };
  const pa = parseParts(sa);
  const pb = parseParts(sb);
  const scale = Math.max(pa.fp.length, pb.fp.length);
  const toScaledBigInt = (p) => {
    const raw = BigInt(`${p.ip}${p.fp.padEnd(scale, '0')}` || '0');
    return p.neg ? -raw : raw;
  };
  const diff = toScaledBigInt(pa) - toScaledBigInt(pb);
  if (diff === 0n) return 0;
  const neg = diff < 0n;
  const absStr = (neg ? -diff : diff).toString().padStart(scale + 1, '0');
  const out = scale > 0 ? `${absStr.slice(0, -scale)}.${absStr.slice(-scale)}` : absStr;
  return Number(`${neg ? '-' : ''}${out.replace(/\.?0+$/, '')}`);
}

function toQuotaPercent(frac) {
  return fracToExactPercent(frac);
}

// ---------------------------------------------------------------------------
// APIs
// ---------------------------------------------------------------------------

function getLatestConversationId() {
  const convDir = join(homedir(), '.gemini', 'antigravity', 'conversations');
  if (!existsSync(convDir)) return null;
  try {
    const files = readdirSync(convDir)
      .filter((f) => f.endsWith('.db') || f.endsWith('.db-wal'))
      .map((f) => ({ name: f, time: statSync(join(convDir, f)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    return files[0] ? files[0].name.replace(/\.db(-wal)?$/, '') : null;
  } catch (err) {
    console.warn('[sidecar] Failed reading conversations dir:', err.message);
    return null;
  }
}

// GET /api/status
app.api('/api/status', async () => {
  let auth = null;
  let authError = null;
  try {
    auth = await getLanguageServerAuth();
  } catch (err) {
    authError = err.message;
    console.warn('[sidecar] Status auth check failed:', err.message);
  }
  return {
    ok: true,
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    languageServer: auth
      ? { connected: true, port: auth.port }
      : { connected: false, ...(authError ? { error: authError } : {}) },
    latestConversationId: getLatestConversationId(),
    timestamp: new Date().toISOString(),
  };
}, 'GET');

function isSubagentSummary(id, info) {
  const tm = info?.trajectoryMetadata || {};
  return Boolean(
    tm.parentConversationId ||
      tm.subagentSpec ||
      (tm.nestingDepth && tm.nestingDepth > 0) ||
      (tm.rootConversationId && tm.rootConversationId !== id)
  );
}

function buildTrajectoryHierarchy(summaries = {}) {
  const childrenByParent = new Map();
  const rootById = new Map();

  for (const [id, info] of Object.entries(summaries)) {
    const tm = info?.trajectoryMetadata || {};
    const parentId = tm.parentConversationId || '';
    if (parentId && parentId !== id) {
      if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, new Set());
      childrenByParent.get(parentId).add(id);
    }
    if (tm.rootConversationId) {
      rootById.set(id, tm.rootConversationId);
    }
  }

  // Fallback: walk parent chains to determine root for any node lacking rootConversationId
  const resolveRootId = (id) => {
    if (rootById.has(id)) return rootById.get(id);
    const seen = new Set([id]);
    let curr = id;
    while (curr) {
      const p = summaries[curr]?.trajectoryMetadata?.parentConversationId;
      if (!p || seen.has(p) || !summaries[p]) break;
      seen.add(p);
      curr = p;
    }
    return curr;
  };

  const descendantCountByRoot = new Map();
  const latestModByRoot = new Map();

  for (const [id, info] of Object.entries(summaries)) {
    const rootId = resolveRootId(id);
    const modMs = parseIsoMs(info?.lastModifiedTime) || parseIsoMs(info?.createdTime) || 0;
    const prevMod = latestModByRoot.get(rootId) || 0;
    if (modMs > prevMod) latestModByRoot.set(rootId, modMs);

    if (id !== rootId || isSubagentSummary(id, info)) {
      if (rootId && rootId !== id) {
        descendantCountByRoot.set(rootId, (descendantCountByRoot.get(rootId) || 0) + 1);
      }
    }
  }

  return { childrenByParent, descendantCountByRoot, latestModByRoot };
}

// GET /api/conversations: 列出近期活跃主会话列表（聚合子代理数量，避免子代理哈希占满下拉框）
app.api('/api/conversations', async () => {
  try {
    const raw = await callRpc('GetAllCascadeTrajectories', {});
    const summaries = raw.trajectorySummaries || {};
    const { descendantCountByRoot, latestModByRoot } = buildTrajectoryHierarchy(summaries);

    const items = Object.entries(summaries)
      .filter(([id, info]) => !isSubagentSummary(id, info))
      .map(([id, info]) => {
        const selfModMs = parseIsoMs(info?.lastModifiedTime) || parseIsoMs(info?.createdTime) || 0;
        const effectiveModMs = Math.max(selfModMs, latestModByRoot.get(id) || 0);
        return {
          id,
          title: info?.annotations?.title || info?.summary || id.slice(0, 8),
          stepCount: Number(info?.stepCount) || 0,
          subagentCount: descendantCountByRoot.get(id) || 0,
          status: info?.status || '',
          createdTime: info?.createdTime || null,
          lastModifiedTime: effectiveModMs > 0 ? new Date(effectiveModMs).toISOString() : info?.lastModifiedTime || null,
          _sortMs: effectiveModMs,
        };
      })
      .sort((a, b) => b._sortMs - a._sortMs)
      .slice(0, 30)
      .map(({ _sortMs, ...rest }) => rest);

    return { success: true, conversations: items };
  } catch (err) {
    return { success: false, error: err.message, conversations: [] };
  }
}, 'GET');

// ---------------------------------------------------------------------------
// SQLite Persistent Store (agy2-stats.db) & 15-min Quota Sampler
// ---------------------------------------------------------------------------

const STATS_DB_PATH = join(homedir(), '.gemini', 'antigravity', 'agy2-stats.db');
const LEGACY_QUOTA_HISTORY_PATH = join(homedir(), '.gemini', 'antigravity', 'agy2-quota-history.json');
const LEGACY_TRAJ_CACHE_PATH = join(homedir(), '.gemini', 'antigravity', 'agy2-traj-events-cache.json');
const SAMPLE_INTERVAL_MS = 15 * 60 * 1000; // 每 15 分钟采样一次
const HIST_KEPT_MS = 45 * 24 * 3600 * 1000;
const HIST_MAX_POINTS = 6000;
const HIST_SLACK_MS = 5 * 60 * 1000;
const HIST_MAX_INTERVALS = 240;

let statsDb = null;

function getStatsDb() {
  if (statsDb) return statsDb;
  const db = new DatabaseSync(STATS_DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS kv_store (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conv_cache (
      conv_id TEXT PRIMARY KEY,
      sig TEXT NOT NULL,
      max_ts INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conv_id TEXT NOT NULL,
      req_key TEXT,
      ts INTEGER NOT NULL,
      model_id TEXT,
      response_model TEXT,
      in_tok INTEGER NOT NULL DEFAULT 0,
      cache_tok INTEGER NOT NULL DEFAULT 0,
      out_tok INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts);
    CREATE INDEX IF NOT EXISTS idx_usage_events_conv ON usage_events(conv_id);
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT UNIQUE NOT NULL,
      session_sig TEXT NOT NULL,
      ts INTEGER NOT NULL,
      stage INTEGER NOT NULL,
      monitor TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      triggered INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ok',
      reason TEXT NOT NULL DEFAULT '',
      input_chars INTEGER NOT NULL DEFAULT 0,
      output_chars INTEGER NOT NULL DEFAULT 0,
      est_in_tok INTEGER NOT NULL DEFAULT 0,
      est_out_tok INTEGER NOT NULL DEFAULT 0,
      est_cost_usd REAL NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      severity INTEGER NOT NULL DEFAULT 0,
      confidence INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_audit_events_ts ON audit_events(ts);
    CREATE INDEX IF NOT EXISTS idx_audit_events_stage_ts ON audit_events(stage, ts);
  `);
  ensureUsageEventsDedupSchema(db);
  statsDb = db;
  migrateLegacyJsonToDb(db);
  return db;
}

function ensureUsageEventsDedupSchema(db) {
  const cols = db.prepare('PRAGMA table_info(usage_events)').all();
  const hasReqKey = cols.some((c) => c.name === 'req_key');
  if (!hasReqKey) {
    db.exec('ALTER TABLE usage_events ADD COLUMN req_key TEXT');
  }
  // 清理历史可能残留的完全重复请求行（保留每组最小 id）
  db.exec(`
    DELETE FROM usage_events
    WHERE id NOT IN (
      SELECT MIN(id)
      FROM usage_events
      GROUP BY conv_id, ts, COALESCE(model_id, ''), COALESCE(response_model, ''), in_tok, cache_tok, out_tok
    );
    UPDATE usage_events
    SET req_key = 'legacy:' || id
    WHERE req_key IS NULL OR req_key = '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_events_conv_req ON usage_events(conv_id, req_key);
  `);
}

function migrateLegacyJsonToDb(db) {
  const now = Date.now();
  // 1. 迁移旧版配额采样历史 (agy2-quota-history.json -> kv_store)
  const hasHist = db.prepare('SELECT 1 FROM kv_store WHERE key = ?').get('quota_history');
  if (!hasHist && existsSync(LEGACY_QUOTA_HISTORY_PATH)) {
    try {
      const raw = readFileSync(LEGACY_QUOTA_HISTORY_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.accounts) {
        db.prepare(
          'INSERT OR REPLACE INTO kv_store(key, value, updated_at) VALUES (?, ?, ?)'
        ).run('quota_history', JSON.stringify(parsed), now);
      }
    } catch {}
  }

  // 2. 迁移旧版轨迹事件缓存 (agy2-traj-events-cache.json -> conv_cache + usage_events)
  const convCount = db.prepare('SELECT COUNT(*) AS c FROM conv_cache').get()?.c || 0;
  if (convCount === 0 && existsSync(LEGACY_TRAJ_CACHE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(LEGACY_TRAJ_CACHE_PATH, 'utf8'));
      const entries = parsed?.entries || {};
      const insConv = db.prepare(
        'INSERT OR REPLACE INTO conv_cache(conv_id, sig, max_ts, archived, updated_at) VALUES (?, ?, ?, ?, ?)'
      );
      const insEv = db.prepare(
        `INSERT INTO usage_events(conv_id, req_key, ts, model_id, response_model, in_tok, cache_tok, out_tok)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conv_id, req_key) DO NOTHING`
      );
      db.exec('BEGIN');
      try {
        for (const [cid, entry] of Object.entries(entries)) {
          insConv.run(cid, entry?.sig || '', Number(entry?.maxTs) || 0, entry?.archived ? 1 : 0, now);
          const rawEvents = entry?.rawEvents || [];
          for (let idx = 0; idx < rawEvents.length; idx++) {
            const ev = rawEvents[idx];
            insEv.run(
              cid,
              `legacy-json:${idx}`,
              Number(ev.ts) || 0,
              ev.modelId || '',
              ev.responseModel || '',
              Number(ev.inTok) || 0,
              Number(ev.cacheTok) || 0,
              Number(ev.outTok) || 0
            );
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } catch {}
  }
}

function loadQuotaHistory() {
  try {
    const db = getStatsDb();
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get('quota_history');
    if (row?.value) {
      const data = JSON.parse(row.value);
      if (data && typeof data === 'object' && data.accounts) return data;
    }
  } catch {}
  return { version: 3, sampleIntervalMs: SAMPLE_INTERVAL_MS, lastSampledAt: 0, accounts: {} };
}

function saveQuotaHistory(hist) {
  try {
    const db = getStatsDb();
    db.prepare(
      'INSERT OR REPLACE INTO kv_store(key, value, updated_at) VALUES (?, ?, ?)'
    ).run('quota_history', JSON.stringify(hist), Date.now());
  } catch (err) {
    console.error('[sidecar] Failed to save quota history to db:', err.message);
  }
}

// 无优惠官方标准 API 单价 ($ / 1M Tokens，不包含首发限时/Batch/区域折扣)
const STANDARD_MODEL_PRICING = {
  'gemini-4-neon': {
    key: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    input: 3.0,
    cacheRead: 0.15,
    output: 15.0,
    note: '标准原价',
  },
  'gemini-4-carbon': {
    key: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    input: 4.0,
    cacheRead: 0.2,
    output: 20.0,
    note: '标准原价 (无首发5折优惠)',
  },
  'gemini-4-argon': {
    key: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    input: 4.0,
    cacheRead: 0.2,
    output: 20.0,
    note: '标准原价 (无首发5折优惠)',
  },
  'gemini-4-hydrogen': {
    key: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    input: 1.5,
    cacheRead: 0.075,
    output: 7.5,
    note: '标准原价',
  },
  'gemini-flash': {
    key: 'gemini-flash',
    name: 'Gemini 3.8 / 3.x Flash',
    input: 1.5,
    cacheRead: 0.15,
    output: 7.5,
    note: '标准原价 (无首发5折优惠)',
  },
  'claude-opus-5-5': {
    key: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    input: 4.0,
    cacheRead: 0.2,
    output: 20.0,
    note: '标准原价',
  },
  'claude-sonnet-5-5': {
    key: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    input: 2.0,
    cacheRead: 0.1,
    output: 10.0,
    note: '标准原价',
  },
  'gpt-oss-120b': {
    key: 'gpt-oss-120b',
    name: 'GPT-OSS 120B',
    input: 0.15,
    cacheRead: 0.075,
    output: 0.6,
    note: '主流托管标准原价',
  },
};

const MODEL_PRICE_MATCHERS = [
  { re: /M53[2-5]|M537|neon/i, key: 'gemini-4-neon' },
  { re: /M427|M437|M438|M667|carbon/i, key: 'gemini-4-carbon' },
  { re: /M417|M418|M419|M681|argon/i, key: 'gemini-4-argon' },
  { re: /M52[5-8]|hydrogen/i, key: 'gemini-4-hydrogen' },
  { re: /M31[89]|M320|M298|M71|M264|M669|flash/i, key: 'gemini-flash' },
  { re: /M40[0-2]|opus/i, key: 'claude-opus-5-5' },
  { re: /M40[3-5]|sonnet/i, key: 'claude-sonnet-5-5' },
  { re: /GPT_OSS|gpt-oss/i, key: 'gpt-oss-120b' },
];

function resolveModelPricing(modelId, responseModel, label, poolKey) {
  const candidates = [modelId, label, responseModel];
  for (const cand of candidates) {
    if (!cand) continue;
    for (const rule of MODEL_PRICE_MATCHERS) {
      if (rule.re.test(cand)) return STANDARD_MODEL_PRICING[rule.key];
    }
  }
  return STANDARD_MODEL_PRICING[poolKey === '3p' ? 'claude-sonnet-5-5' : 'gemini-4-hydrogen'];
}

function classifyPoolKey(textOrModel) {
  if (!textOrModel) return 'gemini';
  return /M40[0-5]|GPT_OSS|claude|gpt|3p/i.test(textOrModel) ? '3p' : 'gemini';
}

function isNewQuotaCycle(prev, curr) {
  if (!prev) return false;
  if (prev.resetsAt == null && curr.resetsAt == null) {
    return curr.left > prev.left + 1;
  }
  if (prev.resetsAt == null || curr.resetsAt == null) return true;
  if (prev.resetsAt <= curr.at) return true;
  const moved = curr.resetsAt - prev.resetsAt;
  const elapsed = curr.at - prev.at;
  const rolling = moved > 0 && Math.abs(moved - elapsed) <= HIST_SLACK_MS;
  if (!rolling && Math.abs(moved) <= HIST_SLACK_MS && curr.left > prev.left + 1) {
    return true;
  }
  return moved > elapsed + HIST_SLACK_MS || moved < -HIST_SLACK_MS;
}

function getAllLocalConversationIds(summaries = {}) {
  const ids = new Set(Object.keys(summaries));
  const convDir = join(homedir(), '.gemini', 'antigravity', 'conversations');
  if (existsSync(convDir)) {
    try {
      for (const f of readdirSync(convDir)) {
        const clean = f.replace(/\.(pb|db|db-wal|db-shm)$/, '');
        if (clean) ids.add(clean);
      }
    } catch {}
  }
  const brainDir = join(homedir(), '.gemini', 'antigravity', 'brain');
  if (existsSync(brainDir)) {
    try {
      for (const d of readdirSync(brainDir)) {
        if (/^[0-9a-f-]{36}$/i.test(d)) ids.add(d);
      }
    } catch {}
  }
  return Array.from(ids);
}

function getConvDiskSignature(id, summaryInfo) {
  const convDir = join(homedir(), '.gemini', 'antigravity', 'conversations');
  const rpcTs = summaryInfo?.lastModifiedTime || summaryInfo?.createdTime || '';
  const parts = [rpcTs];
  for (const ext of ['.pb', '.db', '.db-wal']) {
    const p = join(convDir, `${id}${ext}`);
    if (existsSync(p)) {
      try {
        const st = statSync(p);
        // 仅当 .db-wal 非空时才把它的 mtime 计入签名（LS 启动时常会 touch 空的 0 字节 wal 文件）
        if (ext === '.db-wal' && st.size === 0) {
          parts.push('wal0');
        } else {
          parts.push(`${ext}:${st.size}:${Math.round(st.mtimeMs)}`);
        }
      } catch {}
    }
  }
  return parts.join('|');
}

let collectInFlight = null;

async function collectWindowUsageEvents(sinceMs, modelMap = {}) {
  if (collectInFlight) {
    await collectInFlight.catch(() => {});
  }
  const syncTask = (async () => {
    const db = getStatsDb();
    const all = await callRpc('GetAllCascadeTrajectories', {});
    const summaries = all?.trajectorySummaries || {};
    const allIds = getAllLocalConversationIds(summaries);
    const liveIdSet = new Set(allIds);

    const existingRows = db.prepare('SELECT conv_id, sig, max_ts, archived FROM conv_cache').all();
    const existingMap = new Map(existingRows.map((r) => [r.conv_id, r]));
    const toFetch = [];

    for (const id of allIds) {
      const sig = getConvDiskSignature(id, summaries[id]);
      const cached = existingMap.get(id);
      if (!cached || cached.sig !== sig || cached.archived) {
        toFetch.push({ id, sig });
      }
    }

    // 将磁盘已删除的会话在 DB 中标记 archived=1，其 usage_events 永久保留在 SQLite 中不丢失
    const markArchived = db.prepare('UPDATE conv_cache SET archived = 1, updated_at = ? WHERE conv_id = ?');
    const now = Date.now();
    for (const row of existingRows) {
      if (!liveIdSet.has(row.conv_id) && !row.archived) {
        markArchived.run(now, row.conv_id);
      }
    }

    if (toFetch.length > 0) {
      const upsertConv = db.prepare(
        'INSERT OR REPLACE INTO conv_cache(conv_id, sig, max_ts, archived, updated_at) VALUES (?, ?, ?, ?, ?)'
      );
      const delEv = db.prepare('DELETE FROM usage_events WHERE conv_id = ?');
      const insEv = db.prepare(
        `INSERT INTO usage_events(conv_id, req_key, ts, model_id, response_model, in_tok, cache_tok, out_tok)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conv_id, req_key) DO UPDATE SET
           ts = excluded.ts,
           model_id = excluded.model_id,
           response_model = excluded.response_model,
           in_tok = excluded.in_tok,
           cache_tok = excluded.cache_tok,
           out_tok = excluded.out_tok`
      );
      const countEv = db.prepare('SELECT COUNT(*) AS c FROM usage_events WHERE conv_id = ?');

      const BATCH_SIZE = 12;
      for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
        const batch = toFetch.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(
          batch.map((item) => callRpc('GetCascadeTrajectory', { cascade_id: item.id }).catch(() => null))
        );
        const tsNow = Date.now();
        db.exec('BEGIN');
        try {
          for (let j = 0; j < batch.length; j++) {
            const { id, sig } = batch[j];
            const traj = results[j]?.trajectory;
            if (!traj) {
              const prevCnt = countEv.get(id)?.c || 0;
              if (prevCnt > 0) {
                markArchived.run(tsNow, id);
                continue;
              }
              upsertConv.run(id, sig, 0, 0, tsNow);
              continue;
            }
            const steps = traj.steps || [];
            const gens = traj.generatorMetadata || [];
            const fallbackTs = parseIsoMs(traj.metadata?.createdAt);
            let maxTs = 0;
            delEv.run(id);
            for (let genIdx = 0; genIdx < gens.length; genIdx++) {
              const gen = gens[genIdx];
              const cm = gen.chatModel || {};
              const u = cm.usage;
              if (!u) continue;
              const stepIdx = gen.stepIndices?.[0] ?? 0;
              const st = steps[stepIdx] || steps[Math.max(0, stepIdx - 1)];
              const ts = parseIsoMs(st?.metadata?.createdAt) ?? fallbackTs;
              if (ts == null) continue;
              if (ts > maxTs) maxTs = ts;
              const reqKey = `gen:${genIdx}:${stepIdx}`;
              insEv.run(
                id,
                reqKey,
                ts,
                cm.model || u.model || cm.responseModel || '',
                cm.responseModel || '',
                Number(u.inputTokens) || 0,
                Number(u.cacheReadTokens) || 0,
                Number(u.outputTokens) || 0
              );
            }
            upsertConv.run(id, sig, maxTs, 0, tsNow);
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    }
    return db;
  })();

  collectInFlight = syncTask;
  const events = [];
  let totalConversations = 0;
  try {
    const db = await syncTask;

    totalConversations = db.prepare('SELECT COUNT(*) AS c FROM conv_cache').get()?.c || 0;
    const rows = db
      .prepare(
        'SELECT conv_id, ts, model_id, response_model, in_tok, cache_tok, out_tok FROM usage_events WHERE ts >= ?'
      )
      .all(sinceMs);

    for (const r of rows) {
      const pool = classifyPoolKey(r.model_id || r.response_model);
      const label = resolveModelLabel(r.model_id, r.response_model, modelMap);
      const pricing = resolveModelPricing(r.model_id, r.response_model, label, pool);

      const inputUsd = (r.in_tok * pricing.input) / 1e6;
      const cacheUsd = (r.cache_tok * pricing.cacheRead) / 1e6;
      const outputUsd = (r.out_tok * pricing.output) / 1e6;

      events.push({
        ts: r.ts,
        convId: r.conv_id,
        pool,
        modelKey: pricing.key,
        modelName: pricing.name,
        unitPrice: { input: pricing.input, cacheRead: pricing.cacheRead, output: pricing.output },
        input: r.in_tok,
        cache: r.cache_tok,
        nonCache: r.in_tok + r.out_tok,
        total: r.in_tok + r.cache_tok + r.out_tok,
        output: r.out_tok,
        inputUsd,
        cacheUsd,
        outputUsd,
        costUsd: inputUsd + cacheUsd + outputUsd,
      });
    }
  } catch (err) {
    console.error('[sidecar] Error collecting window usage events:', err.message);
  } finally {
    if (collectInFlight === syncTask) collectInFlight = null;
  }
  events.totalConversations = totalConversations;
  return events;
}

function summarizeWindowUsage(events, poolKey, startMs, endMs) {
  let input = 0;
  let cache = 0;
  let nonCache = 0;
  let total = 0;
  let output = 0;
  let calls = 0;
  let costUsd = 0;
  let inputUsd = 0;
  let cacheUsd = 0;
  let outputUsd = 0;
  const sessionIds = new Set();
  const byModelMap = new Map();

  for (const e of events) {
    if (e.pool === poolKey && e.ts >= startMs && e.ts <= endMs) {
      if (e.convId) sessionIds.add(e.convId);
      input += e.input || 0;
      cache += e.cache || 0;
      nonCache += e.nonCache;
      total += e.total;
      output += e.output;
      calls += 1;
      costUsd += e.costUsd || 0;
      inputUsd += e.inputUsd || 0;
      cacheUsd += e.cacheUsd || 0;
      outputUsd += e.outputUsd || 0;

      const mKey = e.modelKey || e.modelName || 'unknown';
      if (!byModelMap.has(mKey)) {
        byModelMap.set(mKey, {
          key: mKey,
          name: e.modelName || mKey,
          calls: 0,
          costUsd: 0,
          input: 0,
          cache: 0,
          nonCache: 0,
          unitPrice: e.unitPrice || null,
        });
      }
      const entry = byModelMap.get(mKey);
      entry.calls += 1;
      entry.costUsd += e.costUsd || 0;
      entry.input += e.input || 0;
      entry.cache += e.cache || 0;
      entry.nonCache += e.nonCache;
    }
  }

  const byModel = Array.from(byModelMap.values())
    .map((m) => ({
      ...m,
      costUsd: Number(m.costUsd.toFixed(4)),
      cacheRate: calcCacheRate(m.input, m.cache),
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  return {
    input,
    cache,
    cacheRate: calcCacheRate(input, cache),
    nonCache,
    total,
    output,
    calls,
    sessionCount: sessionIds.size,
    costUsd: Number(costUsd.toFixed(4)),
    inputUsd: Number(inputUsd.toFixed(4)),
    cacheUsd: Number(cacheUsd.toFixed(4)),
    outputUsd: Number(outputUsd.toFixed(4)),
    byModel,
  };
}

function appendQuotaPoint(bucketHist, pt) {
  const pts = bucketHist.points || (bucketHist.points = []);
  const intervals = bucketHist.intervals || (bucketHist.intervals = []);
  const prev = pts[pts.length - 1];

  // 使用 intervalAnchor 记录上一次触发区间或余量变化前的基准点，
  // 防止服务端余量延迟刷新时中间轮次消费 (winCostUsd) 在下一次刷新时被漏算。
  let anchor = bucketHist.intervalAnchor || prev;
  if (!anchor || isNewQuotaCycle(anchor, pt) || pt.left > anchor.left + 0.005) {
    bucketHist.intervalAnchor = pt;
  } else {
    const deltaLeft = anchor.left - pt.left;
    const deltaNonCache = pt.winNonCache - (anchor.winNonCache ?? 0);
    const deltaTotal = pt.winTotal - (anchor.winTotal ?? 0);
    const deltaCalls = pt.winCalls - (anchor.winCalls ?? 0);
    const hasCostDelta = anchor.winCostUsd != null && pt.winCostUsd != null;
    const deltaCostUsd = hasCostDelta ? pt.winCostUsd - anchor.winCostUsd : 0;

    if (deltaLeft > 0.005 && pt.at > anchor.at) {
      if (deltaNonCache > 0 || deltaCostUsd > 0) {
        intervals.push({
          fromAt: anchor.at,
          toAt: pt.at,
          deltaUsedPct: subtractExactDecimals(anchor.left, pt.left),
          deltaCostUsd: hasCostDelta ? Number(Math.max(0, deltaCostUsd).toFixed(6)) : null,
          deltaNonCache,
          deltaTotal: Math.max(deltaNonCache, deltaTotal),
          deltaCalls: Math.max(1, deltaCalls),
        });
        if (intervals.length > HIST_MAX_INTERVALS) {
          intervals.splice(0, intervals.length - HIST_MAX_INTERVALS);
        }
      }
      // 无论本段是本地消费还是外部/他端消耗导致的余量下降，都推进基准点避免污染下一区间
      bucketHist.intervalAnchor = pt;
    }
  }

  // Magpie 风格平坦段合并：连续 3 个点余量无变化且处于同一周期时原地更新末点时间与累计用量
  if (pts.length >= 2) {
    const prev2 = pts[pts.length - 2];
    if (
      !isNewQuotaCycle(prev, pt) &&
      !isNewQuotaCycle(prev2, prev) &&
      Math.abs(prev.left - pt.left) < 0.0001 &&
      Math.abs(prev2.left - prev.left) < 0.0001
    ) {
      pts[pts.length - 1] = pt;
      return;
    }
  }
  pts.push(pt);
}

function pruneBucketHistory(bucketHist, now) {
  const cutoff = now - HIST_KEPT_MS;
  if (Array.isArray(bucketHist.points)) {
    bucketHist.points = bucketHist.points.filter((p) => p.at >= cutoff).slice(-HIST_MAX_POINTS);
  }
  if (Array.isArray(bucketHist.intervals)) {
    bucketHist.intervals = bucketHist.intervals
      .filter((iv) => iv.toAt >= cutoff)
      .slice(-HIST_MAX_INTERVALS);
  }
}

let samplingPromise = null;
let lastKnownAccountEmail = '';

async function sampleQuotaWindows({ force = false, summaryData = null, accountEmail = '' } = {}) {
  if (samplingPromise) return samplingPromise;
  samplingPromise = (async () => {
    const now = Date.now();
    const hist = loadQuotaHistory();

    const summary = summaryData || (await callRpc('RetrieveUserQuotaSummary', {}).catch(() => null));
    const groups = summary?.response?.groups || [];
    if (groups.length === 0) {
      return { hist, summary, sampled: false };
    }

    let email = (accountEmail || lastKnownAccountEmail || '').trim();
    if (!email) {
      try {
        const usRaw = await callRpc('GetUserStatus', { metadata: {} });
        const usEmail = (usRaw?.userStatus?.email || '').trim();
        if (usEmail) email = usEmail;
      } catch {}
    }
    if (!email) {
      const acctKeys = Object.keys(hist.accounts || {});
      email = acctKeys.find((k) => k !== 'default') || acctKeys[0] || 'default';
    } else {
      lastKnownAccountEmail = email;
    }

    const acctKey = email.toLowerCase();
    if (!hist.accounts[acctKey]) hist.accounts[acctKey] = { buckets: {} };
    const acctData = hist.accounts[acctKey];
    const bucketsHist = acctData.buckets || (acctData.buckets = {});
    const elapsedSinceLast = now - (acctData.lastSampledAt || 0);

    // 判断是否到达 15 分钟采样周期，或是否首次采样 / 升级结构 / 余量发生明显变化 / 周期重置
    let shouldRecord =
      force || hist.version !== 3 || !acctData.lastSampledAt || elapsedSinceLast >= SAMPLE_INTERVAL_MS;
    if (!shouldRecord) {
      for (const g of groups) {
        for (const b of g.buckets || []) {
          if (b.disabled) continue;
          const bHist = bucketsHist[b.bucketId];
          const prev = bHist?.points?.[bHist.points.length - 1];
          const left = fracToExactPercent(b.remainingFraction ?? 1);
          const resetsAt = parseIsoMs(b.resetTime);
          if (!prev || isNewQuotaCycle(prev, { at: now, left, resetsAt }) || Math.abs(prev.left - left) >= 0.05) {
            shouldRecord = true;
            break;
          }
        }
        if (shouldRecord) break;
      }
    }

    const modelMap = await getModelLabelMap().catch(() => cachedModelMap);
    const events = await collectWindowUsageEvents(now - 8 * 24 * 3600 * 1000, modelMap);

    if (shouldRecord) {
      for (const g of groups) {
        const poolKey = classifyPoolKey(g.displayName);
        for (const b of g.buckets || []) {
          if (b.disabled) continue;
          const spanMs = b.window === '5h' ? 5 * 3600 * 1000 : 7 * 24 * 3600 * 1000;
          const resetsAt = parseIsoMs(b.resetTime);
          const start = resetsAt ? resetsAt - spanMs : now;
          const left = fracToExactPercent(b.remainingFraction ?? 1);
          const usage = summarizeWindowUsage(events, poolKey, start, now);

          if (!bucketsHist[b.bucketId]) {
            bucketsHist[b.bucketId] = {
              displayName: b.displayName || b.bucketId,
              pool: g.displayName,
              window: b.window,
              spanMs,
              points: [],
              intervals: [],
            };
          }
          const bHist = bucketsHist[b.bucketId];
          bHist.displayName = b.displayName || b.bucketId;
          bHist.pool = g.displayName;
          bHist.window = b.window;
          bHist.spanMs = spanMs;

          appendQuotaPoint(bHist, {
            at: now,
            left,
            start,
            resetsAt,
            winCostUsd: usage.costUsd,
            winNonCache: usage.nonCache,
            winTotal: usage.total,
            winOutput: usage.output,
            winCalls: usage.calls,
          });
          pruneBucketHistory(bHist, now);
        }
      }
      hist.version = 3;
      acctData.lastSampledAt = now;
      hist.lastSampledAt = now;
      hist.sampleIntervalMs = SAMPLE_INTERVAL_MS;
      saveQuotaHistory(hist);
    }

    return { hist, summary, events, sampled: shouldRecord, accountKey: acctKey };
  })();

  try {
    return await samplingPromise;
  } finally {
    samplingPromise = null;
  }
}

function selectCleanCostIntervals(intervals) {
  const valid = (intervals || [])
    .filter((iv) => iv.deltaCostUsd != null && iv.deltaCostUsd > 0 && iv.deltaUsedPct > 0.005)
    .map((iv) => ({ iv, ratio: iv.deltaCostUsd / (iv.deltaUsedPct / 100) }))
    .filter((x) => Number.isFinite(x.ratio) && x.ratio > 0);

  if (valid.length === 0) return { inliers: [], validCount: 0, estApiUsd: null };
  if (valid.length < 4) {
    const sumPct = valid.reduce((s, x) => s + x.iv.deltaUsedPct, 0);
    const sumCost = valid.reduce((s, x) => s + x.iv.deltaCostUsd, 0);
    return {
      inliers: valid.map((x) => x.iv),
      validCount: valid.length,
      estApiUsd: sumPct > 0 ? Number((sumCost / (sumPct / 100)).toFixed(2)) : null,
    };
  }

  // 1D 密度主簇聚类：先找 ±10% 邻域内采样段数最多的基准单价，剔除他端消耗/同步延迟造成的离群段
  const pickBand = (tol) => {
    let bestCenter = valid[0].ratio;
    let bestCount = -1;
    let bestCost = -1;
    for (const cand of valid) {
      const lo = cand.ratio * (1 - tol);
      const hi = cand.ratio * (1 + tol);
      let cnt = 0;
      let cost = 0;
      for (const item of valid) {
        if (item.ratio >= lo && item.ratio <= hi) {
          cnt += 1;
          cost += item.iv.deltaCostUsd;
        }
      }
      if (cnt > bestCount || (cnt === bestCount && cost > bestCost)) {
        bestCount = cnt;
        bestCost = cost;
        bestCenter = cand.ratio;
      }
    }
    const lo = bestCenter * (1 - tol);
    const hi = bestCenter * (1 + tol);
    return valid.filter((x) => x.ratio >= lo && x.ratio <= hi);
  };

  let cluster = pickBand(0.10);
  if (cluster.length < 3) cluster = pickBand(0.20);
  if (cluster.length < 2) cluster = valid;

  const sortedRatios = cluster.map((x) => x.ratio).sort((a, b) => a - b);
  const mid = Math.floor(sortedRatios.length / 2);
  const medRatio =
    sortedRatios.length % 2 === 1
      ? sortedRatios[mid]
      : (sortedRatios[mid - 1] + sortedRatios[mid]) / 2;

  return {
    inliers: cluster.map((x) => x.iv),
    validCount: valid.length,
    estApiUsd: Number(medRatio.toFixed(2)),
  };
}

function computeWindowAnalytics(group, bucket, bHist, events, now) {
  const poolKey = classifyPoolKey(group.displayName);
  const spanMs = bucket.window === '5h' ? 5 * 3600 * 1000 : 7 * 24 * 3600 * 1000;
  const resetsAt = parseIsoMs(bucket.resetTime);
  const start = resetsAt ? resetsAt - spanMs : now;
  const leftRaw = fracToExactPercent(bucket.remainingFraction ?? 1);
  const usedRaw = Math.max(0, subtractExactDecimals(100, leftRaw));
  const left = leftRaw;
  const used = usedRaw;

  // Magpie Pace 计算: used - even
  let pace = null;
  if (resetsAt && resetsAt > start && now >= start && now < resetsAt) {
    const even = (100 * (now - start)) / (resetsAt - start);
    pace = Math.round(usedRaw - even);
  }

  // 提取当前周期与近2天的采样点
  const allPts = Array.isArray(bHist?.points) ? bHist.points : [];
  let cycleIdx = allPts.length - 1;
  while (cycleIdx > 0 && !isNewQuotaCycle(allPts[cycleIdx - 1], allPts[cycleIdx])) {
    cycleIdx--;
  }
  const cyclePoints = cycleIdx >= 0 ? allPts.slice(cycleIdx) : [];
  const cycleStart = cyclePoints[0]?.start ?? start;

  // Magpie quotaEta 线性拟合耗尽预测
  let eta = null;
  if (cyclePoints.length >= 3 && leftRaw > 0) {
    let i = cyclePoints.length - 1;
    while (i > 0 && cyclePoints[i - 1].left >= cyclePoints[i].left && now - cyclePoints[i - 1].at <= 7 * 86400e3) {
      i--;
    }
    const fitPts = cyclePoints.slice(i);
    const spanFit = fitPts.length >= 2 ? fitPts[fitPts.length - 1].at - fitPts[0].at : 0;
    if (fitPts.length >= 3 && spanFit >= 25 * 60 * 1000) {
      const t0 = fitPts[0].at;
      const n = fitPts.length;
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (const p of fitPts) {
        const x = (p.at - t0) / 86400e3;
        sx += x;
        sy += p.left;
        sxx += x * x;
        sxy += x * p.left;
      }
      const den = n * sxx - sx * sx;
      if (den > 0) {
        const slope = (n * sxy - sx * sy) / den; // % per day
        if (slope < -0.05) {
          const intercept = (sy - slope * sx) / n;
          const outAt = Math.round(t0 + (-intercept / slope) * 86400e3);
          if (outAt > now) {
            eta = {
              outAt,
              lastsUntilReset: resetsAt ? outAt >= resetsAt : false,
              burnPctPerHour: Number((-slope / 24).toFixed(2)),
            };
          }
        } else {
          eta = { outAt: null, lastsUntilReset: true, burnPctPerHour: 0 };
        }
      }
    }
  }

  // 当前窗口实际观测消耗（本机轨迹）
  const currentUsage = summarizeWindowUsage(events || [], poolKey, start, now);

  // 5h & 1week API 窗口总额度测算 ($ USD，按无优惠标准 API 单价计算)
  // 优先基于清洗后的 15 分钟采样区间中位数稳健估算，避免他端消耗/同步延迟污染总额；不足时回退至当前窗口轨迹
  const intervals = Array.isArray(bHist?.intervals) ? bHist.intervals : [];
  const { inliers, validCount, estApiUsd: robustApiUsd } = selectCleanCostIntervals(intervals);

  let estApiUsd = null;
  let estNonCache = null;
  let estTotal = null;
  let estCalls = null;
  let source = 'insufficient';
  let usedIntervalCount = 0;

  if (robustApiUsd != null && inliers.length >= 1) {
    let sumUsedPct = 0;
    let sumNonCache = 0;
    let sumTotal = 0;
    let sumCalls = 0;
    for (const iv of inliers) {
      sumUsedPct += iv.deltaUsedPct;
      sumNonCache += iv.deltaNonCache;
      sumTotal += iv.deltaTotal;
      sumCalls += iv.deltaCalls;
    }
    const frac = sumUsedPct / 100;
    estApiUsd = robustApiUsd;
    estNonCache = frac > 0 ? Math.round(sumNonCache / frac) : null;
    estTotal = frac > 0 ? Math.round(sumTotal / frac) : null;
    estCalls = frac > 0 ? Math.round(sumCalls / frac) : null;
    source = '15m_intervals';
    usedIntervalCount = inliers.length;
  } else if (usedRaw >= 0.05 && currentUsage.costUsd > 0) {
    const frac = usedRaw / 100;
    estApiUsd = Number((currentUsage.costUsd / frac).toFixed(2));
    estNonCache = Math.round(currentUsage.nonCache / frac);
    estTotal = Math.round(currentUsage.total / frac);
    estCalls = Math.round(currentUsage.calls / frac);
    source = 'window_trajectories';
  }

  const usedApiUsd = estApiUsd != null ? Number((estApiUsd * (usedRaw / 100)).toFixed(2)) : null;
  const remainingApiUsd = estApiUsd != null ? Number((estApiUsd * (leftRaw / 100)).toFixed(2)) : null;
  const externalOrUntrackedUsd =
    usedApiUsd != null ? Number(Math.max(0, usedApiUsd - (currentUsage.costUsd || 0)).toFixed(2)) : null;
  const remainingNonCache = estNonCache != null ? Math.round(estNonCache * (leftRaw / 100)) : null;
  const remainingCalls = estCalls != null ? Math.round(estCalls * (leftRaw / 100)) : null;

  // 仅基于最近 1 段有效采样 Δ 的瞬时总额测算（完全不受历史采样与跨天噪声影响）
  let latestSample = null;
  for (let idx = intervals.length - 1; idx >= 0; idx--) {
    const iv = intervals[idx];
    if (iv && iv.deltaCostUsd != null && iv.deltaCostUsd > 0 && iv.deltaUsedPct > 0.005) {
      const lTotal = Number((iv.deltaCostUsd / (iv.deltaUsedPct / 100)).toFixed(2));
      latestSample = {
        fromAt: iv.fromAt,
        toAt: iv.toAt,
        deltaUsedPct: iv.deltaUsedPct,
        deltaCostUsd: iv.deltaCostUsd,
        deltaCalls: iv.deltaCalls || 0,
        deltaNonCache: iv.deltaNonCache || 0,
        totalApiUsd: lTotal,
        usedApiUsd: Number((lTotal * (usedRaw / 100)).toFixed(2)),
        remainingApiUsd: Number((lTotal * (leftRaw / 100)).toFixed(2)),
      };
      break;
    }
  }

  return {
    bucketId: bucket.bucketId,
    window: bucket.window,
    label: bucket.window === '5h' ? '5 小时 API 窗口' : bucket.window === 'weekly' ? '7 天 (1week) API 窗口' : bucket.displayName,
    shortLabel: bucket.window === '5h' ? '5 小时' : bucket.window === 'weekly' ? '7 天' : bucket.displayName,
    left,
    used,
    start: cycleStart,
    resetsAt,
    spanMs,
    pace,
    eta,
    currentUsage,
    estimate: {
      source,
      intervalCount: usedIntervalCount,
      totalIntervalCount: validCount,
      pointCount: cyclePoints.length,
      totalApiUsd: estApiUsd,
      usedApiUsd,
      remainingApiUsd,
      externalOrUntrackedUsd,
      latestSample,
      totalNonCacheTokens: estNonCache,
      totalAllTokens: estTotal,
      totalCalls: estCalls,
      remainingNonCacheTokens: remainingNonCache,
      remainingCalls,
    },
    points: allPts
      .filter((p) => p.at >= now - 8 * 24 * 3600 * 1000)
      .slice(-300)
      .map((p) => ({ at: p.at, left: p.left, start: p.start, resetsAt: p.resetsAt })),
  };
}

async function buildQuotaPayload({ forceSample = false } = {}) {
  const [raw, summary] = await Promise.all([
    callRpc('GetUserStatus', { metadata: {} }),
    callRpc('RetrieveUserQuotaSummary', {}).catch(() => null),
  ]);
  const us = raw.userStatus || {};
  const ps = us.planStatus || {};
  const planInfo = ps.planInfo || {};
  const cfgs = (us.cascadeModelConfigData && us.cascadeModelConfigData.clientModelConfigs) || [];

  updateModelMapFromConfigs(cfgs);

  const sampleResult = await sampleQuotaWindows({
    force: forceSample,
    summaryData: summary,
    accountEmail: us.email || '',
  });
  const now = Date.now();
  const hist = sampleResult.hist || loadQuotaHistory();
  const acctKey = (us.email || sampleResult.accountKey || Object.keys(hist.accounts || {}).find((k) => k !== 'default') || 'default').toLowerCase();
  const acctData = hist.accounts?.[acctKey] || {};
  const bucketsHist = acctData.buckets || {};
  const lastSampledAt = acctData.lastSampledAt || hist.lastSampledAt || null;
  const events =
    sampleResult.events ||
    (await collectWindowUsageEvents(now - 8 * 24 * 3600 * 1000, cachedModelMap));

  const windowGroups = (summary?.response?.groups || []).map((g) => ({
    id: classifyPoolKey(g.displayName),
    displayName: g.displayName,
    description: g.description || '',
    windows: (g.buckets || [])
      .filter((b) => !b.disabled)
      .sort((a, b) => (a.window === '5h' ? -1 : b.window === '5h' ? 1 : 0))
      .map((b) => computeWindowAnalytics(g, b, bucketsHist[b.bucketId], events, now)),
  }));

  const perModel = cfgs
    .map((c) => ({
      label: c.label || c.modelOrAlias?.model || c.model || 'Unknown',
      model: c.modelOrAlias?.model || c.model || '',
      quota: c.quotaInfo,
    }))
    .filter((c) => c.quota);

  const fracs = perModel
    .map((c) => c.quota.remainingFraction)
    .filter((v) => typeof v === 'number');

  const minFrac = fracs.length ? Math.min(...fracs) : null;
  const minCfg = perModel.find((c) => c.quota.remainingFraction === minFrac);

  const poolMap = new Map();
  for (const c of perModel) {
    const pct = toQuotaPercent(c.quota.remainingFraction);
    const resetTime = c.quota.resetTime || '';
    const key = `${resetTime}__${pct}`;
    if (!poolMap.has(key)) {
      poolMap.set(key, { remainingFraction: pct, resetTime: resetTime || null, models: [] });
    }
    poolMap.get(key).models.push(c.label);
  }
  const quotaPools = Array.from(poolMap.values())
    .map((pool) => {
      const first = pool.models[0] || '模型池';
      const hasClaude = pool.models.some((m) => /claude/i.test(m));
      const hasGemini = pool.models.some((m) => /gemini/i.test(m));
      let poolName = first;
      if (hasGemini && !hasClaude) poolName = 'Gemini / Orchestrator 池';
      else if (hasClaude) poolName = 'Claude / GPT-OSS 池';
      return {
        name: poolName,
        remainingFraction: pool.remainingFraction,
        resetTime: pool.resetTime,
        modelCount: pool.models.length,
        sampleModels: pool.models.slice(0, 3),
      };
    })
    .sort((a, b) => a.remainingFraction - b.remainingFraction);

  const userTier = us.userTier || {};
  return {
    success: true,
    name: us.name || '',
    email: us.email || '',
    plan: planInfo.planName || 'Pro',
    teamsTier: planInfo.teamsTier || 'TEAMS_TIER_PRO',
    planDesc: `商业层级为 ${planInfo.planName || 'Pro'}`,
    userTierName: userTier.name || 'Google AI Pro',
    userTierId: userTier.id || 'g1-pro-tier',
    userTierDesc: userTier.description || 'Google One AI 高级订阅权益',
    upgradeText: userTier.upgradeSubscriptionText || '可升级至 Google AI Ultra 获取更高额度',
    maxChatInputTokens: Number(planInfo.maxNumChatInputTokens) || 16384,
    remainingFraction: minFrac != null ? toQuotaPercent(minFrac) : 100,
    mostConstrainedModel: minCfg ? minCfg.label : null,
    resetTime: (minCfg && minCfg.quota.resetTime) || null,
    promptCredits: {
      available: ps.availablePromptCredits ?? 0,
      monthly: planInfo.monthlyPromptCredits ?? null,
    },
    flowCredits: {
      available: ps.availableFlowCredits ?? 0,
      monthly: planInfo.monthlyFlowCredits ?? null,
    },
    quotaPools,
    quotaEstimate: {
      unit: 'USD',
      pricingBasis: 'standard_no_discount',
      totalSessionsScanned: events.totalConversations || 0,
      sampleIntervalMin: Math.round(SAMPLE_INTERVAL_MS / 60000),
      lastSampledAt,
      nextSampleAt: lastSampledAt ? lastSampledAt + SAMPLE_INTERVAL_MS : null,
      pricingSchedule: Object.values(STANDARD_MODEL_PRICING),
      groups: windowGroups,
    },
    modelQuotas: perModel.map((c) => ({
      label: c.label,
      model: c.model,
      remainingFraction: toQuotaPercent(c.quota.remainingFraction),
      resetTime: c.quota.resetTime || null,
    })),
  };
}

// GET /api/quota: 获取用户状态、套餐、额度与 5h/1week 测算窗口
app.api('/api/quota', async () => {
  try {
    return await buildQuotaPayload({ forceSample: false });
  } catch (err) {
    return { success: false, error: err.message };
  }
}, 'GET');

// POST /api/quota/sample: 立即执行一次配额采样与 5h/1week 总量重算
app.api('/api/quota/sample', async () => {
  try {
    return await buildQuotaPayload({ forceSample: true });
  } catch (err) {
    return { success: false, error: err.message };
  }
}, 'POST');

// ---------------------------------------------------------------------------
// Conversation & Subagent Trajectory Analysis
// ---------------------------------------------------------------------------

const SUBAGENT_CACHE_MAX = 300;
const subagentAnalysisCache = new Map();

function extractSubagentRefsFromTrajectory(traj) {
  const refs = new Map();
  const steps = traj?.steps || [];

  const mergeRef = (id, patch) => {
    if (!id || typeof id !== 'string') return;
    const prev = refs.get(id) || { id, role: '', typeName: '', source: '', modelHint: '' };
    refs.set(id, {
      id,
      role: prev.role || patch.role || '',
      typeName: prev.typeName || patch.typeName || '',
      source: prev.source || patch.source || '',
      modelHint: prev.modelHint || patch.modelHint || '',
    });
  };

  for (const st of steps) {
    if (st?.invokeSubagent) {
      const subs = Array.isArray(st.invokeSubagent.subagents) ? st.invokeSubagent.subagents : [];
      const results = Array.isArray(st.invokeSubagent.results) ? st.invokeSubagent.results : [];
      for (let i = 0; i < results.length; i++) {
        const cid = results[i]?.conversationId;
        if (cid) {
          mergeRef(cid, {
            role: subs[i]?.role || '',
            typeName: subs[i]?.typeName || '',
            source: 'invoke_subagent',
            modelHint: subs[i]?.model || '',
          });
        }
      }
    }

    if (st?.metadata?.toolCall?.name === 'swarm' && st?.generic?.result) {
      const blocks = st.generic.result?.stepRenderInfo?.contentBlocks;
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (b?.agent?.conversationId) {
            mergeRef(b.agent.conversationId, {
              role: b.agent.title || '',
              typeName: 'worker',
              source: 'swarm',
              modelHint: b.agent.subtitle || '',
            });
          }
        }
      }
      const rawJson = st.generic.result?.result;
      if (typeof rawJson === 'string' && rawJson.includes('conversation_id')) {
        try {
          const parsed = JSON.parse(rawJson);
          if (parsed?.conversation_id) {
            mergeRef(parsed.conversation_id, {
              role: parsed.name || '',
              typeName: 'worker',
              source: 'swarm',
              modelHint: parsed.model_display_name || parsed.model || '',
            });
          }
          if (Array.isArray(parsed?.workers)) {
            for (const w of parsed.workers) {
              if (w?.conversation_id) {
                mergeRef(w.conversation_id, {
                  role: w.name || '',
                  typeName: 'worker',
                  source: 'swarm',
                  modelHint: w.model_display_name || w.model || '',
                });
              }
            }
          }
        } catch (err) {
          console.warn('[sidecar] Failed parsing swarm tool result JSON:', err.message);
        }
      }
    }
  }

  return refs;
}

function getTrajectoryDisplayMeta(id, summaryInfo, trajMeta, fallbackRef, isMain = false) {
  if (isMain) {
    return {
      name: '主代理',
      role: summaryInfo?.annotations?.title || summaryInfo?.summary || '主代理',
      typeName: 'main',
      kind: 'main',
      depth: 0,
      status: summaryInfo?.status || '',
      killed: Boolean(summaryInfo?.killed),
      createdAt: trajMeta?.createdAt || summaryInfo?.createdTime || null,
      lastModifiedAt: summaryInfo?.lastModifiedTime || summaryInfo?.createdTime || null,
    };
  }

  const tm = summaryInfo?.trajectoryMetadata || trajMeta || {};
  const spec = tm.subagentSpec || {};
  const scriptName = tm.agentScript?.name || '';
  const role = spec.role || fallbackRef?.role || '';
  const typeName = spec.typeName || fallbackRef?.typeName || '';
  const isSwarm =
    typeName === 'worker' ||
    fallbackRef?.source === 'swarm' ||
    (Boolean(scriptName) && scriptName !== 'self');

  let name = '';
  if (isSwarm && scriptName) {
    name = scriptName;
  } else if (role) {
    name = role;
  } else if (typeName) {
    name = typeName;
  } else {
    name = summaryInfo?.annotations?.title || summaryInfo?.summary || id.slice(0, 8);
  }

  return {
    name,
    role: role || name,
    typeName: typeName || (isSwarm ? 'worker' : 'subagent'),
    kind: isSwarm ? 'swarm' : 'subagent',
    depth: Number(tm.nestingDepth) || 1,
    status: summaryInfo?.status || '',
    killed: Boolean(summaryInfo?.killed),
    modelHint: fallbackRef?.modelHint || spec.model || '',
    createdAt: tm.createdAt || trajMeta?.createdAt || summaryInfo?.createdTime || null,
    lastModifiedAt: summaryInfo?.lastModifiedTime || summaryInfo?.createdTime || null,
  };
}

function calcCacheRate(inputTokens, cacheTokens) {
  const inTok = Number(inputTokens) || 0;
  const caTok = Number(cacheTokens) || 0;
  const promptTotal = inTok + caTok;
  return promptTotal > 0 ? Number(((caTok / promptTotal) * 100).toFixed(1)) : null;
}

function calcPercentile(sorted, p) {
  if (!sorted || sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function classifyCallTps({ callKey, model, outTok, thinkTok, respTok, ttftSec, streamSec, retries, ts, seq }) {
  const safeTtft = ttftSec != null && ttftSec > 0 ? ttftSec : null;
  const safeStream = streamSec != null && streamSec > 0 ? streamSec : null;
  const totalElapsed = (safeTtft || 0) + (safeStream || 0);
  if (outTok <= 0 || totalElapsed <= 0) return null;

  const e2eTps = outTok / totalElapsed;
  const rawStreamTps = safeStream != null ? outTok / safeStream : null;

  let looksBuffered = false;
  let bufferReason = '';

  if (safeStream == null) {
    looksBuffered = true;
    bufferReason = 'single_chunk';
  } else if (safeStream < 0.5) {
    looksBuffered = true;
    bufferReason = 'short_stream';
  } else if (rawStreamTps > 600) {
    looksBuffered = true;
    bufferReason = 'burst_cap';
  } else if (safeTtft != null && safeStream < safeTtft * 0.25 && rawStreamTps > 250) {
    looksBuffered = true;
    bufferReason = 'ttft_buffered';
  } else if (
    thinkTok > 0 &&
    thinkTok > respTok * 1.5 &&
    safeTtft != null &&
    safeTtft >= 3.0 &&
    safeStream < safeTtft * 0.35 &&
    rawStreamTps > 180
  ) {
    looksBuffered = true;
    bufferReason = 'thinking_buffered';
  } else if (
    thinkTok > 0 &&
    respTok > 0 &&
    safeTtft != null &&
    safeTtft >= 2.0 &&
    rawStreamTps > 220
  ) {
    const respOnlyTps = respTok / safeStream;
    if (respOnlyTps < 180 && rawStreamTps > respOnlyTps * 2.5) {
      looksBuffered = true;
      bufferReason = 'thinking_buffered';
    }
  }

  return {
    callKey,
    model,
    outTok,
    thinkTok,
    respTok,
    ttftSec: safeTtft,
    streamSec: safeStream,
    totalElapsed,
    rawStreamTps,
    e2eTps,
    looksBuffered,
    bufferReason,
    isSteady: !looksBuffered && safeStream >= 1.0 && outTok >= 50 && retries === 0,
    isRelaxedSteady: !looksBuffered && safeStream >= 0.8 && outTok >= 30,
    retries,
    ts: ts || 0,
    seq: seq || 0,
  };
}

function summarizeTpsSamples(samples = []) {
  const outlierKeys = new Set();
  const candidatesByModel = new Map();

  for (const s of samples) {
    if (!s.looksBuffered && s.rawStreamTps != null) {
      const m = s.model || 'Unknown';
      if (!candidatesByModel.has(m)) candidatesByModel.set(m, []);
      candidatesByModel.get(m).push(s);
    }
  }

  // 分模型自适应离群尖峰过滤（防止单次 TCP/服务端缓冲刷盘拉高均值与峰值，同时不误伤 Fast 模型）
  for (const group of candidatesByModel.values()) {
    if (group.length < 3) continue;
    const sorted = group.map((x) => x.rawStreamTps).sort((a, b) => a - b);
    const med = calcPercentile(sorted, 0.5);
    let upperBound;
    if (group.length >= 4) {
      const q1 = calcPercentile(sorted, 0.25);
      const q3 = calcPercentile(sorted, 0.75);
      const iqr = Math.max(0, q3 - q1);
      upperBound = Math.max(med * 2.4, q3 + 2.5 * iqr, med + 100);
    } else {
      upperBound = Math.max(med * 2.8, med + 140);
    }
    for (const s of group) {
      if (s.rawStreamTps > upperBound) {
        outlierKeys.add(s.callKey);
      }
    }
  }

  const createBucket = () => ({
    cleanOut: 0,
    cleanSec: 0,
    cleanList: [],
    steadyList: [],
    relaxedSteadyList: [],
    e2eOut: 0,
    e2eElapsed: 0,
    cleanCount: 0,
    bufferedCount: 0,
    outlierCount: 0,
  });

  const overall = createBucket();
  const byModelRaw = new Map();
  const verdicts = new Map();

  let latestSample = null;
  let latestVerdict = null;

  for (const s of samples) {
    const m = s.model || 'Unknown';
    if (!byModelRaw.has(m)) byModelRaw.set(m, createBucket());
    const mb = byModelRaw.get(m);

    overall.e2eOut += s.outTok;
    overall.e2eElapsed += s.totalElapsed;
    mb.e2eOut += s.outTok;
    mb.e2eElapsed += s.totalElapsed;

    const isOutlier = outlierKeys.has(s.callKey);
    const isCleanStream = !s.looksBuffered && !isOutlier && s.rawStreamTps != null;

    let callTps = null;
    let tpsBuffered = false;
    let tpsOutlier = false;
    let reason = s.bufferReason || '';

    if (isCleanStream) {
      callTps = Number(s.rawStreamTps.toFixed(1));
      for (const b of [overall, mb]) {
        b.cleanOut += s.outTok;
        b.cleanSec += s.streamSec;
        b.cleanList.push(s.rawStreamTps);
        if (s.isSteady) b.steadyList.push(s.rawStreamTps);
        if (s.isRelaxedSteady) b.relaxedSteadyList.push(s.rawStreamTps);
        b.cleanCount += 1;
      }
    } else {
      tpsBuffered = true;
      tpsOutlier = isOutlier;
      if (isOutlier && !reason) reason = 'spike_outlier';
      callTps = Number(s.e2eTps.toFixed(1));
      for (const b of [overall, mb]) {
        b.bufferedCount += 1;
        if (isOutlier) b.outlierCount += 1;
      }
    }

    const verdict = {
      tps: callTps,
      tpsBuffered,
      tpsOutlier,
      bufferReason: reason,
      rawStreamTps: s.rawStreamTps != null ? Number(s.rawStreamTps.toFixed(1)) : null,
      e2eTps: Number(s.e2eTps.toFixed(1)),
    };
    verdicts.set(s.callKey, verdict);

    if (
      !latestSample ||
      s.ts > latestSample.ts ||
      (s.ts === latestSample.ts && s.seq >= latestSample.seq)
    ) {
      latestSample = s;
      latestVerdict = verdict;
    }
  }

  const finalizeBucket = (b) => {
    const cleanSorted = [...b.cleanList].sort((a, bVal) => a - bVal);
    const streamAvg = b.cleanSec > 0 && b.cleanOut > 0 ? b.cleanOut / b.cleanSec : null;
    const e2eAvg = b.e2eElapsed > 0 && b.e2eOut > 0 ? b.e2eOut / b.e2eElapsed : null;
    const tpsP50 = cleanSorted.length ? calcPercentile(cleanSorted, 0.5) : null;
    const peakSource = b.steadyList.length
      ? b.steadyList
      : b.relaxedSteadyList.length
        ? b.relaxedSteadyList
        : b.cleanList;
    const peakVal = peakSource.length ? Math.max(...peakSource) : e2eAvg;
    const effectiveAvg = streamAvg != null ? streamAvg : e2eAvg;
    const estimated = streamAvg == null && e2eAvg != null;

    return {
      tpsAvg: effectiveAvg != null ? Number(effectiveAvg.toFixed(1)) : null,
      tpsStreamAvg: streamAvg != null ? Number(streamAvg.toFixed(1)) : null,
      tpsE2e: e2eAvg != null ? Number(e2eAvg.toFixed(1)) : null,
      tpsP50: tpsP50 != null ? Number(tpsP50.toFixed(1)) : null,
      tpsPeak: peakVal != null ? Number(peakVal.toFixed(1)) : null,
      tpsEstimated: estimated,
      tpsSamples: b.cleanCount,
      tpsBufferedCount: b.bufferedCount,
      tpsOutlierCount: b.outlierCount,
    };
  };

  const overallStats = finalizeBucket(overall);
  const byModel = {};
  for (const [m, b] of byModelRaw.entries()) {
    byModel[m] = finalizeBucket(b);
  }

  return {
    ...overallStats,
    tpsLast: latestVerdict ? latestVerdict.tps : null,
    tpsLastEstimated: latestVerdict ? Boolean(latestVerdict.tpsBuffered) : false,
    byModel,
    verdicts,
  };
}

function createEmptyRawAccumulators() {
  return {
    input: 0,
    cache: 0,
    output: 0,
    responseOutput: 0,
    thinking: 0,
    calls: 0,
    retries: 0,
    costUsd: 0,
    stepsCount: 0,
    toolCalls: 0,
    userTurns: 0,
    plannerSteps: 0,
    errorSteps: 0,
    runningSteps: 0,
    minStepMs: null,
    maxStepMs: null,
    ttfts: [],
    streamSecs: [],
    totalLatSecs: [],
    tpsSamples: [],
    lastTtft: null,
    lastCallTs: 0,
    modelDetailsRaw: {},
    toolMap: new Map(),
    recentCalls: [],
  };
}

function analyzeTrajectory(conversationId, raw, modelMap, agentMeta = {}) {
  const traj = raw?.trajectory || {};
  const gens = traj.generatorMetadata || [];
  const steps = traj.steps || [];
  const acc = createEmptyRawAccumulators();

  let ctxUsed = 0;
  let ctxMax = 0;
  let ctxPeak = 0;
  let latestBreakdown = null;
  const fallbackTs = parseIsoMs(traj.metadata?.createdAt) || 0;

  for (const gen of gens) {
    const cm = gen.chatModel || {};
    const u = cm.usage || {};
    if (!u.inputTokens && !u.outputTokens && !u.cacheReadTokens) continue;

    acc.calls++;
    const inTok = Number(u.inputTokens) || 0;
    const cacheTok = Number(u.cacheReadTokens) || 0;
    const outTok = Number(u.outputTokens) || 0;
    const thinkTok = Number(u.thinkingOutputTokens) || 0;
    const respTok =
      u.responseOutputTokens != null
        ? Number(u.responseOutputTokens) || 0
        : Math.max(0, outTok - thinkTok);

    acc.input += inTok;
    acc.cache += cacheTok;
    acc.output += outTok;
    acc.responseOutput += respTok;
    acc.thinking += thinkTok;

    const callRetries =
      Array.isArray(cm.retryInfos) && cm.retryInfos.length > 1 ? cm.retryInfos.length - 1 : 0;
    acc.retries += callRetries;

    const stepIdx = gen.stepIndices?.[0] ?? 0;
    const refStep = steps[stepIdx] || steps[Math.max(0, stepIdx - 1)];
    const callTs =
      parseIsoMs(refStep?.metadata?.createdAt) ??
      parseIsoMs(refStep?.metadata?.startedAt) ??
      fallbackTs;

    const ttftSec = parseSeconds(cm.timeToFirstToken);
    if (ttftSec != null) {
      acc.ttfts.push(ttftSec);
      acc.lastTtft = ttftSec;
    }

    const streamSec = parseSeconds(cm.streamingDuration);
    if (streamSec != null && streamSec > 0) {
      acc.streamSecs.push(streamSec);
    }
    const totalElapsed =
      (ttftSec != null && ttftSec > 0 ? ttftSec : 0) +
      (streamSec != null && streamSec > 0 ? streamSec : 0);
    if (ttftSec != null && totalElapsed > 0) {
      acc.totalLatSecs.push(totalElapsed);
    }
    if (callTs >= acc.lastCallTs) acc.lastCallTs = callTs;

    const rawModelId = cm.model || u.model || cm.responseModel || '';
    const modelName = resolveModelLabel(cm.model || u.model, cm.responseModel, modelMap);
    const poolKey = classifyPoolKey(rawModelId || modelName);
    const pricing = resolveModelPricing(rawModelId, cm.responseModel, modelName, poolKey);
    const callCostUsd =
      (inTok * pricing.input + cacheTok * pricing.cacheRead + outTok * pricing.output) / 1e6;
    acc.costUsd += callCostUsd;

    const callKey = `${conversationId}:${acc.calls}`;
    const tpsSample = classifyCallTps({
      callKey,
      model: modelName,
      outTok,
      thinkTok,
      respTok,
      ttftSec,
      streamSec,
      retries: callRetries,
      ts: callTs,
      seq: acc.calls,
    });
    if (tpsSample) {
      acc.tpsSamples.push(tpsSample);
    }

    const callSum = inTok + cacheTok + outTok;
    if (!acc.modelDetailsRaw[modelName]) {
      acc.modelDetailsRaw[modelName] = {
        calls: 0,
        input: 0,
        cache: 0,
        output: 0,
        responseOutput: 0,
        thinking: 0,
        total: 0,
        costUsd: 0,
      };
    }
    const md = acc.modelDetailsRaw[modelName];
    md.calls += 1;
    md.input += inTok;
    md.cache += cacheTok;
    md.output += outTok;
    md.responseOutput += respTok;
    md.thinking += thinkTok;
    md.total += callSum;
    md.costUsd += callCostUsd;

    const cwm = cm.chatStartMetadata?.contextWindowMetadata || {};
    const cu = Number(cwm.estimatedTokensUsed) || 0;
    const cx = Number(cwm.maxContextTokens) || 0;
    if (cu > 0) {
      ctxUsed = cu;
      if (cu > ctxPeak) ctxPeak = cu;
    }
    if (cx > 0) ctxMax = cx;
    if (cwm.tokenBreakdown?.groups) {
      latestBreakdown = cwm.tokenBreakdown;
    }

    acc.recentCalls.push({
      callKey,
      model: modelName,
      input: inTok,
      cache: cacheTok,
      cacheRate: calcCacheRate(inTok, cacheTok),
      output: outTok,
      responseOutput: respTok,
      thinking: thinkTok,
      ttftMs: ttftSec != null ? Math.round(ttftSec * 1000) : null,
      streamMs: streamSec != null ? Math.round(streamSec * 1000) : null,
      tps: tpsSample
        ? Number((tpsSample.looksBuffered ? tpsSample.e2eTps : tpsSample.rawStreamTps).toFixed(1))
        : null,
      tpsE2e: tpsSample ? Number(tpsSample.e2eTps.toFixed(1)) : null,
      tpsBuffered: tpsSample ? tpsSample.looksBuffered : false,
      tpsOutlier: false,
      tpsBufferReason: tpsSample ? tpsSample.bufferReason : '',
      retries: callRetries,
      ts: callTs,
      seq: acc.calls,
      agentId: conversationId,
      agentName: agentMeta.name || '主代理',
      isSubagent: Boolean(agentMeta.isSubagent),
    });
  }

  acc.stepsCount = raw?.numTotalSteps != null ? Number(raw.numTotalSteps) || steps.length : steps.length;
  acc.minStepMs = parseIsoMs(traj.metadata?.createdAt);
  acc.maxStepMs = acc.minStepMs;

  const recordTool = (name, durMs, isErr) => {
    if (!name) return;
    acc.toolCalls++;
    if (!acc.toolMap.has(name)) {
      acc.toolMap.set(name, { name, count: 0, errors: 0, totalMs: 0, timedCount: 0 });
    }
    const entry = acc.toolMap.get(name);
    entry.count += 1;
    if (isErr) entry.errors += 1;
    if (durMs != null && durMs >= 0) {
      entry.totalMs += durMs;
      entry.timedCount += 1;
    }
  };

  for (const st of steps) {
    if (st.type === 'CORTEX_STEP_TYPE_USER_INPUT') acc.userTurns++;
    else if (st.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') acc.plannerSteps++;

    const isErr = st.status === 'CORTEX_STEP_STATUS_ERROR' || st.status === 'CORTEX_STEP_STATUS_FAILED';
    if (isErr) acc.errorSteps++;
    if (st.status === 'CORTEX_STEP_STATUS_RUNNING') acc.runningSteps++;

    const md = st.metadata || {};
    const cMs = parseIsoMs(md.createdAt);
    const sMs = parseIsoMs(md.startedAt);
    const eMs = parseIsoMs(md.completedAt);
    for (const ts of [cMs, sMs, eMs]) {
      if (ts != null) {
        if (acc.minStepMs == null || ts < acc.minStepMs) acc.minStepMs = ts;
        if (acc.maxStepMs == null || ts > acc.maxStepMs) acc.maxStepMs = ts;
      }
    }

    if (md.toolCall?.name) {
      const durMs = sMs != null && eMs != null ? eMs - sMs : null;
      recordTool(md.toolCall.name, durMs, isErr);
    } else if (Array.isArray(md.toolCalls)) {
      for (const tc of md.toolCalls) {
        recordTool(tc?.name || '(未命名工具)', null, isErr);
      }
    }
  }

  let contextBreakdown = null;
  if (latestBreakdown?.groups) {
    contextBreakdown = {
      totalTokens: Number(latestBreakdown.totalTokens) || ctxUsed,
      groups: latestBreakdown.groups.map((g) => ({
        name: g.name,
        type: g.type,
        numTokens: Number(g.numTokens) || 0,
        children: Array.isArray(g.children)
          ? [...g.children]
              .map((ch) => ({ name: ch.name, numTokens: Number(ch.numTokens) || 0 }))
              .sort((a, b) => b.numTokens - a.numTokens)
              .slice(0, 6)
          : [],
      })),
    };
  }

  const contextPercent = ctxMax > 0 ? Number(((ctxUsed / ctxMax) * 100).toFixed(1)) : 0;

  return {
    id: conversationId,
    acc,
    context: {
      used: ctxUsed,
      max: ctxMax,
      peak: ctxPeak,
      percent: contextPercent,
      agentId: conversationId,
      agentName: agentMeta.name || '主代理',
    },
    contextBreakdown,
  };
}

function finalizeStatsView(acc, context, contextBreakdown) {
  const tpsSummary = summarizeTpsSamples(acc.tpsSamples);

  const models = {};
  const modelDetails = {};
  for (const [mName, rawMd] of Object.entries(acc.modelDetailsRaw)) {
    const mTps = tpsSummary.byModel[mName] || {};
    models[mName] = rawMd.total;
    modelDetails[mName] = {
      calls: rawMd.calls,
      input: rawMd.input,
      cache: rawMd.cache,
      cacheRate: calcCacheRate(rawMd.input, rawMd.cache),
      output: rawMd.output,
      responseOutput: rawMd.responseOutput,
      thinking: rawMd.thinking,
      total: rawMd.total,
      costUsd: Number(rawMd.costUsd.toFixed(4)),
      tpsAvg: mTps.tpsAvg ?? null,
      tpsStreamAvg: mTps.tpsStreamAvg ?? null,
      tpsE2e: mTps.tpsE2e ?? null,
      tpsP50: mTps.tpsP50 ?? null,
      tpsPeak: mTps.tpsPeak ?? null,
      tpsEstimated: Boolean(mTps.tpsEstimated),
      tpsSamples: mTps.tpsSamples || 0,
      tpsBufferedCount: mTps.tpsBufferedCount || 0,
    };
  }

  const toolBreakdown = Array.from(acc.toolMap.values())
    .map((t) => ({
      name: t.name,
      count: t.count,
      errors: t.errors,
      totalMs: Math.round(t.totalMs),
      avgMs: t.timedCount > 0 ? Math.round(t.totalMs / t.timedCount) : null,
    }))
    .sort((a, b) => b.count - a.count);

  const sorted = [...acc.ttfts].sort((a, b) => a - b);
  const avgOf = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

  const avgTtft = avgOf(sorted);
  const p50Ttft = calcPercentile(sorted, 0.5);
  const p90Ttft = calcPercentile(sorted, 0.9);
  const avgStream = avgOf(acc.streamSecs);
  const totalStreamSec = acc.streamSecs.reduce((a, b) => a + b, 0);
  const avgTotalLat = avgOf(acc.totalLatSecs);

  const totalTokens = acc.input + acc.cache + acc.output;
  const durationSec =
    acc.minStepMs != null && acc.maxStepMs != null && acc.maxStepMs >= acc.minStepMs
      ? Math.round((acc.maxStepMs - acc.minStepMs) / 1000)
      : null;

  const recentCalls = [...acc.recentCalls]
    .sort((a, b) => (b.ts || 0) - (a.ts || 0) || (b.seq || 0) - (a.seq || 0))
    .slice(0, 12)
    .map(({ callKey, seq, ...rc }) => {
      const v = callKey ? tpsSummary.verdicts.get(callKey) : null;
      if (!v) return rc;
      return {
        ...rc,
        tps: v.tps,
        tpsE2e: v.e2eTps,
        tpsRawStream: v.rawStreamTps,
        tpsBuffered: v.tpsBuffered,
        tpsOutlier: v.tpsOutlier,
        tpsBufferReason: v.bufferReason,
      };
    });

  return {
    callsCount: acc.calls,
    stepsCount: acc.stepsCount,
    toolCallsCount: acc.toolCalls,
    costUsd: Number(acc.costUsd.toFixed(4)),
    tokens: {
      input: acc.input,
      cache: acc.cache,
      cacheRate: calcCacheRate(acc.input, acc.cache),
      output: acc.output,
      responseOutput: acc.responseOutput,
      thinking: acc.thinking,
      total: totalTokens,
    },
    context,
    contextBreakdown,
    latency: {
      lastMs: acc.lastTtft != null ? Math.round(acc.lastTtft * 1000) : null,
      p50Ms: p50Ttft != null ? Math.round(p50Ttft * 1000) : null,
      p90Ms: p90Ttft != null ? Math.round(p90Ttft * 1000) : null,
      avgMs: avgTtft != null ? Math.round(avgTtft * 1000) : null,
      samples: sorted.length,
      streamAvgMs: avgStream != null ? Math.round(avgStream * 1000) : null,
      totalStreamSec: Number(totalStreamSec.toFixed(1)),
      totalLatencyAvgMs: avgTotalLat != null ? Math.round(avgTotalLat * 1000) : null,
      tpsLast: tpsSummary.tpsLast,
      tpsLastEstimated: tpsSummary.tpsLastEstimated,
      tpsP50: tpsSummary.tpsP50,
      tpsAvg: tpsSummary.tpsAvg,
      tpsStreamAvg: tpsSummary.tpsStreamAvg,
      tpsE2e: tpsSummary.tpsE2e,
      tpsPeak: tpsSummary.tpsPeak,
      tpsEstimated: tpsSummary.tpsEstimated,
      tpsSamples: tpsSummary.tpsSamples,
      tpsBufferedCount: tpsSummary.tpsBufferedCount,
      tpsOutlierCount: tpsSummary.tpsOutlierCount,
    },
    activity: {
      userTurns: acc.userTurns,
      plannerSteps: acc.plannerSteps,
      errorSteps: acc.errorSteps,
      runningSteps: acc.runningSteps,
      retries: acc.retries,
      durationSec,
      thinkingRatio: (() => {
        const denom = Math.max(acc.output, acc.responseOutput + acc.thinking);
        return denom > 0 ? Math.min(100, Number(((acc.thinking / denom) * 100).toFixed(1))) : 0;
      })(),
      avgTokensPerCall: acc.calls > 0 ? Math.round(totalTokens / acc.calls) : 0,
    },
    models,
    modelDetails,
    toolBreakdown,
    recentCalls,
  };
}

function mergeAccumulators(analyses) {
  const combined = createEmptyRawAccumulators();
  let latestCallTs = -1;

  for (const item of analyses) {
    const a = item.acc;
    combined.input += a.input;
    combined.cache += a.cache;
    combined.output += a.output;
    combined.responseOutput += a.responseOutput;
    combined.thinking += a.thinking;
    combined.calls += a.calls;
    combined.retries += a.retries;
    combined.costUsd += a.costUsd;
    combined.stepsCount += a.stepsCount;
    combined.toolCalls += a.toolCalls;
    combined.userTurns += a.userTurns;
    combined.plannerSteps += a.plannerSteps;
    combined.errorSteps += a.errorSteps;
    combined.runningSteps += a.runningSteps;

    if (a.minStepMs != null && (combined.minStepMs == null || a.minStepMs < combined.minStepMs)) {
      combined.minStepMs = a.minStepMs;
    }
    if (a.maxStepMs != null && (combined.maxStepMs == null || a.maxStepMs > combined.maxStepMs)) {
      combined.maxStepMs = a.maxStepMs;
    }

    for (const v of a.ttfts) combined.ttfts.push(v);
    for (const v of a.streamSecs) combined.streamSecs.push(v);
    for (const v of a.totalLatSecs) combined.totalLatSecs.push(v);
    for (const s of a.tpsSamples) combined.tpsSamples.push(s);

    if (a.lastCallTs >= latestCallTs && a.lastTtft != null) {
      latestCallTs = a.lastCallTs;
      combined.lastTtft = a.lastTtft;
    }

    for (const [mName, rawMd] of Object.entries(a.modelDetailsRaw)) {
      if (!combined.modelDetailsRaw[mName]) {
        combined.modelDetailsRaw[mName] = { ...rawMd };
      } else {
        const dst = combined.modelDetailsRaw[mName];
        dst.calls += rawMd.calls;
        dst.input += rawMd.input;
        dst.cache += rawMd.cache;
        dst.output += rawMd.output;
        dst.responseOutput += rawMd.responseOutput;
        dst.thinking += rawMd.thinking;
        dst.total += rawMd.total;
        dst.costUsd += rawMd.costUsd;
      }
    }

    for (const [tName, tEntry] of a.toolMap.entries()) {
      if (!combined.toolMap.has(tName)) {
        combined.toolMap.set(tName, { ...tEntry });
      } else {
        const dst = combined.toolMap.get(tName);
        dst.count += tEntry.count;
        dst.errors += tEntry.errors;
        dst.totalMs += tEntry.totalMs;
        dst.timedCount += tEntry.timedCount;
      }
    }

    // Preserve most recent calls per agent to keep sort fast
    const tail = a.recentCalls.slice(-12);
    for (const rc of tail) combined.recentCalls.push(rc);
  }

  return combined;
}

function getSubagentCacheSig(summaryInfo, modelMap) {
  if (!summaryInfo) return null;
  if (summaryInfo.status === 'CASCADE_RUN_STATUS_RUNNING') return null;
  const mapVer = Object.keys(modelMap).length;
  return `${summaryInfo.lastModifiedTime || ''}|${summaryInfo.stepCount || 0}|${summaryInfo.status || ''}|${Boolean(summaryInfo.killed)}|m${mapVer}`;
}

function setSubagentCache(id, entry) {
  if (subagentAnalysisCache.has(id)) subagentAnalysisCache.delete(id);
  subagentAnalysisCache.set(id, entry);
  if (subagentAnalysisCache.size > SUBAGENT_CACHE_MAX) {
    const oldestKey = subagentAnalysisCache.keys().next().value;
    if (oldestKey) subagentAnalysisCache.delete(oldestKey);
  }
}

async function collectDescendantAnalyses(rootId, rootRaw, summaries, modelMap) {
  const { childrenByParent } = buildTrajectoryHierarchy(summaries);
  const visited = new Set([rootId]);
  const metaMap = new Map();
  const depthMap = new Map();
  const parentMap = new Map();
  const queue = [];

  const enqueueChildren = (parentId, traj, parentDepth) => {
    const stepRefs = extractSubagentRefsFromTrajectory(traj);
    const summaryChildren = childrenByParent.get(parentId) || new Set();
    const allChildIds = new Set([...summaryChildren, ...stepRefs.keys()]);
    for (const cid of allChildIds) {
      if (visited.has(cid) || visited.size >= 81) continue;
      visited.add(cid);
      depthMap.set(cid, parentDepth + 1);
      parentMap.set(cid, parentId);
      if (stepRefs.has(cid)) metaMap.set(cid, stepRefs.get(cid));
      queue.push(cid);
    }
  };

  enqueueChildren(rootId, rootRaw?.trajectory, 0);

  const descendants = [];
  const failedSubagentIds = [];
  const BATCH_SIZE = 10;

  while (queue.length > 0) {
    const batchIds = queue.splice(0, BATCH_SIZE);
    const toFetch = [];

    for (const cid of batchIds) {
      const sInfo = summaries[cid];
      const sig = getSubagentCacheSig(sInfo, modelMap);
      const cached = subagentAnalysisCache.get(cid);
      const archivedFresh =
        !sInfo &&
        cached &&
        cached.sig === 'archived' &&
        Date.now() - cached.cachedAt < 5 * 60 * 1000;

      if (cached && ((sig && cached.sig === sig) || archivedFresh)) {
        descendants.push(cached.result);
        for (const subRef of cached.childRefs || []) {
          if (!visited.has(subRef.id) && visited.size < 81) {
            visited.add(subRef.id);
            depthMap.set(subRef.id, (depthMap.get(cid) || 1) + 1);
            parentMap.set(subRef.id, cid);
            metaMap.set(subRef.id, subRef);
            queue.push(subRef.id);
          }
        }
        const summaryChildren = childrenByParent.get(cid);
        if (summaryChildren) {
          for (const subId of summaryChildren) {
            if (!visited.has(subId) && visited.size < 81) {
              visited.add(subId);
              depthMap.set(subId, (depthMap.get(cid) || 1) + 1);
              parentMap.set(subId, cid);
              queue.push(subId);
            }
          }
        }
      } else {
        toFetch.push(cid);
      }
    }

    if (toFetch.length > 0) {
      const fetched = await Promise.all(
        toFetch.map((cid) =>
          callRpc('GetCascadeTrajectory', { cascade_id: cid }).catch((err) => {
            console.warn(`[sidecar] Failed loading subagent trajectory ${cid.slice(0, 8)}:`, err.message);
            return { _fetchError: err.message };
          })
        )
      );
      for (let i = 0; i < toFetch.length; i++) {
        const cid = toFetch[i];
        const raw = fetched[i];
        if (!raw?.trajectory) {
          failedSubagentIds.push(cid);
          continue;
        }

        const sInfo = summaries[cid];
        const fallbackRef = metaMap.get(cid);
        const dispMeta = getTrajectoryDisplayMeta(cid, sInfo, raw.trajectory.metadata, fallbackRef, false);
        dispMeta.depth = depthMap.get(cid) || dispMeta.depth || 1;
        dispMeta.parentId = raw.trajectory.metadata?.parentConversationId || parentMap.get(cid) || rootId;
        dispMeta.isSubagent = true;

        const analysis = analyzeTrajectory(cid, raw, modelMap, dispMeta);
        analysis.meta = dispMeta;
        descendants.push(analysis);

        const childRefsMap = extractSubagentRefsFromTrajectory(raw.trajectory);
        enqueueChildren(cid, raw.trajectory, dispMeta.depth);

        const sig = getSubagentCacheSig(sInfo, modelMap);
        if (sig) {
          setSubagentCache(cid, {
            sig,
            cachedAt: Date.now(),
            result: analysis,
            childRefs: Array.from(childRefsMap.values()),
          });
        } else if (!sInfo) {
          setSubagentCache(cid, {
            sig: 'archived',
            cachedAt: Date.now(),
            result: analysis,
            childRefs: Array.from(childRefsMap.values()),
          });
        }
      }
    }
  }

  return { descendants, failedSubagentIds };
}

function buildAgentSummaryEntry(analysis, meta, isMain) {
  const a = analysis.acc;
  const totalTokens = a.input + a.cache + a.output;
  const cacheRate = calcCacheRate(a.input, a.cache);
  const modelEntries = Object.entries(a.modelDetailsRaw).sort((x, y) => y[1].total - x[1].total);
  const topModel = modelEntries[0]?.[0] || meta.modelHint || '--';
  const tpsSummary = summarizeTpsSamples(a.tpsSamples);
  const durationSec =
    a.minStepMs != null && a.maxStepMs != null && a.maxStepMs >= a.minStepMs
      ? Math.round((a.maxStepMs - a.minStepMs) / 1000)
      : null;

  return {
    id: analysis.id,
    isMain,
    parentId: meta.parentId || null,
    depth: meta.depth || 0,
    name: meta.name,
    role: meta.role,
    typeName: meta.typeName,
    kind: meta.kind,
    model: topModel,
    status: meta.status || '',
    killed: Boolean(meta.killed),
    running: meta.status === 'CASCADE_RUN_STATUS_RUNNING' || a.runningSteps > 0,
    callsCount: a.calls,
    stepsCount: a.stepsCount,
    toolCallsCount: a.toolCalls,
    costUsd: Number(a.costUsd.toFixed(4)),
    cacheRate,
    tokens: {
      input: a.input,
      cache: a.cache,
      cacheRate,
      output: a.output,
      responseOutput: a.responseOutput,
      thinking: a.thinking,
      total: totalTokens,
    },
    context: analysis.context,
    tpsAvg: tpsSummary.tpsAvg,
    tpsStreamAvg: tpsSummary.tpsStreamAvg,
    tpsE2e: tpsSummary.tpsE2e,
    tpsP50: tpsSummary.tpsP50,
    tpsPeak: tpsSummary.tpsPeak,
    tpsEstimated: tpsSummary.tpsEstimated,
    tpsSamples: tpsSummary.tpsSamples,
    tpsBufferedCount: tpsSummary.tpsBufferedCount,
    durationSec,
    createdAt: meta.createdAt || null,
    lastModifiedAt: meta.lastModifiedAt || null,
  };
}

const handleConversation = async (data) => {
  const conversationId = data?.conversationId || data?.id;
  if (!conversationId) {
    return { success: false, error: '缺少 conversationId 参数' };
  }
  const requestedScope = String(data?.scope || 'all').trim() || 'all';

  try {
    const warnings = [];
    const [raw, allTraj, modelMap] = await Promise.all([
      callRpc('GetCascadeTrajectory', { cascade_id: conversationId }),
      callRpc('GetAllCascadeTrajectories', {}).catch((err) => {
        console.warn('[sidecar] GetAllCascadeTrajectories degraded:', err.message);
        warnings.push(`会话树元信息获取降级: ${err.message}`);
        return {};
      }),
      getModelLabelMap(),
    ]);

    const summaries = allTraj?.trajectorySummaries || {};
    const rootSummary = summaries[conversationId];
    const mainMeta = getTrajectoryDisplayMeta(
      conversationId,
      rootSummary,
      raw?.trajectory?.metadata,
      null,
      true
    );
    const mainAnalysis = analyzeTrajectory(conversationId, raw, modelMap, mainMeta);

    // Check if the inspected conversation itself is a child/subagent
    const tm = rootSummary?.trajectoryMetadata || raw?.trajectory?.metadata || {};
    let parentInfo = null;
    if (tm.parentConversationId || (tm.rootConversationId && tm.rootConversationId !== conversationId)) {
      const parentId = tm.parentConversationId || tm.rootConversationId;
      const rootId = tm.rootConversationId || parentId;
      const parentSummary = summaries[rootId] || summaries[parentId];
      const selfMeta = getTrajectoryDisplayMeta(
        conversationId,
        rootSummary,
        raw?.trajectory?.metadata,
        null,
        false
      );
      parentInfo = {
        id: parentId,
        rootId,
        title: parentSummary?.annotations?.title || parentSummary?.summary || rootId.slice(0, 8),
        selfName: selfMeta.name,
        selfKind: selfMeta.kind,
      };
    }

    const { descendants, failedSubagentIds } = await collectDescendantAnalyses(
      conversationId,
      raw,
      summaries,
      modelMap
    );
    if (failedSubagentIds.length > 0) {
      warnings.push(`${failedSubagentIds.length} 个子代理轨迹读取失败，汇总数据可能不完整`);
    }
    const hasSubagents = descendants.length > 0;

    const mainEntry = buildAgentSummaryEntry(mainAnalysis, mainMeta, true);
    const subEntries = descendants
      .map((d) => buildAgentSummaryEntry(d, d.meta, false))
      .sort((a, b) => b.tokens.total - a.tokens.total || b.callsCount - a.callsCount);

    const subTokens = subEntries.reduce(
      (acc, s) => {
        acc.input += s.tokens.input;
        acc.cache += s.tokens.cache;
        acc.output += s.tokens.output;
        acc.responseOutput += s.tokens.responseOutput;
        acc.thinking += s.tokens.thinking;
        acc.total += s.tokens.total;
        return acc;
      },
      { input: 0, cache: 0, output: 0, responseOutput: 0, thinking: 0, total: 0 }
    );
    const subCacheRate = calcCacheRate(subTokens.input, subTokens.cache);
    subTokens.cacheRate = subCacheRate;
    const subTpsSummary = summarizeTpsSamples(descendants.flatMap((d) => d.acc.tpsSamples || []));
    const subCostUsd = Number(subEntries.reduce((acc, s) => acc + s.costUsd, 0).toFixed(4));
    const subCalls = subEntries.reduce((acc, s) => acc + s.callsCount, 0);
    const subSteps = subEntries.reduce((acc, s) => acc + s.stepsCount, 0);
    const subTools = subEntries.reduce((acc, s) => acc + s.toolCallsCount, 0);
    const runningCount = subEntries.filter((s) => s.running).length;

    let resolvedScope = 'all';
    let viewPayload;
    if (!hasSubagents || requestedScope === 'main') {
      resolvedScope = hasSubagents ? 'main' : 'all';
      viewPayload = finalizeStatsView(
        mainAnalysis.acc,
        mainAnalysis.context,
        mainAnalysis.contextBreakdown
      );
    } else if (requestedScope !== 'all') {
      const targetSub = descendants.find((d) => d.id === requestedScope);
      if (targetSub) {
        resolvedScope = targetSub.id;
        viewPayload = finalizeStatsView(
          targetSub.acc,
          targetSub.context,
          targetSub.contextBreakdown
        );
      } else {
        const mergedAcc = mergeAccumulators([mainAnalysis, ...descendants]);
        viewPayload = finalizeStatsView(
          mergedAcc,
          mainAnalysis.context,
          mainAnalysis.contextBreakdown
        );
      }
    } else {
      const mergedAcc = mergeAccumulators([mainAnalysis, ...descendants]);
      viewPayload = finalizeStatsView(
        mergedAcc,
        mainAnalysis.context,
        mainAnalysis.contextBreakdown
      );
    }

    return {
      success: true,
      conversationId,
      scope: resolvedScope,
      hasSubagents,
      parentInfo,
      mainSummary: {
        id: mainEntry.id,
        name: mainEntry.name,
        callsCount: mainEntry.callsCount,
        stepsCount: mainEntry.stepsCount,
        toolCallsCount: mainEntry.toolCallsCount,
        costUsd: mainEntry.costUsd,
        cacheRate: mainEntry.cacheRate,
        tpsAvg: mainEntry.tpsAvg,
        tpsE2e: mainEntry.tpsE2e,
        tpsEstimated: mainEntry.tpsEstimated,
        tokens: mainEntry.tokens,
      },
      subagentSummary: {
        count: subEntries.length,
        runningCount,
        callsCount: subCalls,
        stepsCount: subSteps,
        toolCallsCount: subTools,
        costUsd: subCostUsd,
        cacheRate: subCacheRate,
        tpsAvg: subTpsSummary.tpsAvg,
        tpsE2e: subTpsSummary.tpsE2e,
        tpsEstimated: subTpsSummary.tpsEstimated,
        tokens: subTokens,
      },
      agents: hasSubagents ? [mainEntry, ...subEntries] : [],
      failedSubagentCount: failedSubagentIds.length,
      failedSubagentIds,
      warnings,
      ...viewPayload,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message,
    };
  }
};

app.api('/api/conversation', handleConversation, 'GET');
app.api('/api/conversation', handleConversation, 'POST');

async function buildGlobalStatsResponse() {
  const statsCandidates = [
    join(WORKSPACE_DIR, 'stats.json'),
    join(homedir(), '.gemini', 'antigravity', 'stats.json'),
  ];

  const modelMap = await getModelLabelMap();
  let lastReadError = null;
  let lastReadErrorPath = null;

  for (const p of statsCandidates) {
    if (!existsSync(p)) continue;
    try {
      const stats = JSON.parse(readFileSync(p, 'utf8'));
      const byDay = stats.requests_by_day || {};
      const sortedDays = Object.keys(byDay).sort();
      const recentDays30 = sortedDays.slice(-30).map((d) => ({ date: d, count: byDay[d] }));

      const rawTools = stats.tool_calls || stats.top_tools || {};
      const topTools = Array.isArray(rawTools)
        ? rawTools.slice(0, 10)
        : Object.entries(rawTools)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([name, count]) => ({ name, count }));

      // 使用实时 modelMap 重新解析模型名称（避免旧快照显示"未识别模型"）
      const convList = Array.isArray(stats.conversations) ? stats.conversations : [];
      const resolvedByModel = {};
      if (convList.length > 0 && convList.some((c) => c.models_raw)) {
        for (const c of convList) {
          const mRaw = c.models_raw || {};
          for (const [enumKey, cnt] of Object.entries(mRaw)) {
            const label = resolveModelLabel(enumKey, null, modelMap);
            resolvedByModel[label] = (resolvedByModel[label] || 0) + Number(cnt || 0);
          }
        }
      } else {
        Object.assign(resolvedByModel, stats.requests_by_model || {});
      }

      const totals = stats.totals || {};
      const convCount = Number(totals.conversations) || 0;
      const reqCount = Number(totals.requests) || 0;
      const stepCount = Number(totals.steps) || 0;
      const toolCount = Number(totals.tool_calls) || 0;
      const activeDays = Number(totals.active_days) || 0;
      const thinkingSteps = Number(totals.thinking_steps) || 0;

      const topConversations = convList.slice(0, 10).map((c) => {
        const mEntries = Object.entries(c.models_raw || {});
        let topModel = null;
        if (mEntries.length > 0) {
          mEntries.sort((a, b) => b[1] - a[1]);
          topModel = resolveModelLabel(mEntries[0][0], null, modelMap);
        }
        return {
          id: c.id,
          title: c.title || '(untitled)',
          requests: Number(c.requests) || 0,
          steps: Number(c.steps) || 0,
          toolCalls: Number(c.tool_call_count) || 0,
          durationSec: c.duration_s ?? null,
          endedAt: c.ended_at || c.started_at || null,
          topModel,
        };
      });

      return {
        success: true,
        totals: {
          ...totals,
          avgReqsPerConv: convCount > 0 ? Number((reqCount / convCount).toFixed(1)) : 0,
          avgToolsPerConv: convCount > 0 ? Number((toolCount / convCount).toFixed(1)) : 0,
          avgReqsPerActiveDay: activeDays > 0 ? Math.round(reqCount / activeDays) : 0,
          thinkingSharePct: stepCount > 0 ? Number(((thinkingSteps / stepCount) * 100).toFixed(1)) : 0,
        },
        firstDay: stats.first_day || null,
        lastDay: stats.last_day || null,
        recentDays: recentDays30.slice(-14),
        recentDays30,
        requestsByModel: resolvedByModel,
        topTools,
        topConversations,
        generatedAt: stats.generated_at,
      };
    } catch (err) {
      lastReadError = err.message;
      lastReadErrorPath = p;
      console.error(`[sidecar] Error reading ${p}:`, err.message);
    }
  }

  if (lastReadError) {
    return {
      success: false,
      error: `读取或解析全局统计文件失败 (${lastReadErrorPath}): ${lastReadError}`,
    };
  }

  return {
    success: false,
    error: '未找到全局 stats.json，点击右上角「全量扫描」或运行 python collect.py 生成',
  };
}

// GET /api/global-stats: 获取本地全局历史统计
app.api('/api/global-stats', buildGlobalStatsResponse, 'GET');

// POST /api/global-stats/refresh: 触发本地 collect.py 实时重扫并更新 stats.json
app.api('/api/global-stats/refresh', async () => {
  const scriptPath = join(WORKSPACE_DIR, 'collect.py');
  if (!existsSync(scriptPath)) {
    return { success: false, error: `未找到采集脚本: ${scriptPath}` };
  }
  try {
    await execFileAsync('python', [scriptPath], {
      cwd: WORKSPACE_DIR,
      timeout: 30000,
    });
    return await buildGlobalStatsResponse();
  } catch (err) {
    return {
      success: false,
      error: `执行 collect.py 失败: ${err.message}`,
    };
  }
}, 'POST');

// ---------------------------------------------------------------------------
// Language Server Log Incremental Audit Monitor (Stage 1 / 2 / 3 Sonar)
// ---------------------------------------------------------------------------

const AUDIT_POLL_INTERVAL_MS = 10 * 1000; // 每 10 秒增量检查一次，防止重启覆盖日志丢失
const AUDIT_CURSOR_KV_KEY = 'audit_log_cursor_v1';
const AUDIT_CHARS_PER_TOKEN = 3.8; // 英文+代码混合轨迹字符折算估算系数
const AUDIT_PENDING_STALE_MS = 5 * 60 * 1000; // 超过 5 分钟未收尾的挂起评估自动落盘清理

function getLanguageServerLogPath() {
  if (process.env.ANTIGRAVITY_LS_LOG_PATH) {
    return process.env.ANTIGRAVITY_LS_LOG_PATH;
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Antigravity', 'logs', 'language_server.log');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity', 'logs', 'language_server.log');
  }
  return join(homedir(), '.config', 'Antigravity', 'logs', 'language_server.log');
}

function readFileSliceUtf8(filePath, startByte, lengthBytes) {
  if (lengthBytes <= 0) return '';
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(lengthBytes);
    let totalRead = 0;
    while (totalRead < lengthBytes) {
      const n = readSync(fd, buf, totalRead, lengthBytes - totalRead, startByte + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return buf.subarray(0, totalRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function parseGlogTimestampMs(tsRaw, refYear, nowMs) {
  // tsRaw: "1129 10:26:59.177221"
  const m = String(tsRaw || '').match(/^(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/);
  if (!m) return nowMs;
  const month = Number(m[1]);
  const day = Number(m[2]);
  const hour = Number(m[3]);
  const min = Number(m[4]);
  const sec = Number(m[5]);
  const ms = m[6] ? Math.round(Number(m[6].slice(0, 6).padEnd(6, '0')) / 1000) : 0;
  let year = refYear;
  let dt = new Date(year, month - 1, day, hour, min, sec, ms).getTime();
  // 跨年回卷修正：若解析时间比当前系统时间超前超过 2 天，回退 1 年
  if (dt > nowMs + 2 * 86400 * 1000) {
    dt = new Date(year - 1, month - 1, day, hour, min, sec, ms).getTime();
  }
  return Number.isFinite(dt) ? dt : nowMs;
}

function parseGoDurationMs(valStr, unit) {
  const n = parseFloat(valStr);
  if (!Number.isFinite(n) || n < 0) return 0;
  if (unit === 's') return Math.round(n * 1000);
  if (unit === 'ms') return Math.round(n);
  if (unit === 'µs' || unit === 'us') return Math.round(n / 1000);
  if (unit === 'ns') return 0;
  return Math.round(n);
}

function classifyAuditStage(monitorName) {
  const name = String(monitorName || '').toLowerCase();
  if (name === 'agy_tool_safety' || name.includes('tool_safety')) return 1;
  if (name === 'sir_flash_lite' || name.includes('flash_lite')) return 2;
  return 3; // severe_internal_risks_agy 及其他大模型复审
}

function estimateAuditCostUsd(stage, model, estInTok, estOutTok, status) {
  if (status !== 'ok') return 0;
  if (stage === 1) return 0;
  if (stage === 2 || /flash[-_]?lite/i.test(model || '')) {
    // Flash Lite 参考价: $0.10 / 1M in, $0.40 / 1M out
    return Number(((estInTok * 0.1 + estOutTok * 0.4) / 1e6).toFixed(6));
  }
  // Stage 3 (gemini-4-hydrogen-sonar) 按 gemini-4-hydrogen 无优惠标准单价: $1.50 / 1M in, $7.50 / 1M out
  const pricing = resolveModelPricing(model, model, model, 'gemini');
  return Number(((estInTok * pricing.input + estOutTok * pricing.output) / 1e6).toFixed(6));
}

function loadAuditCursor(db) {
  try {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(AUDIT_CURSOR_KV_KEY);
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    console.warn('[sidecar] Failed parsing persisted audit cursor, resetting:', err.message);
  }
  return {
    path: '',
    headSig: '',
    sessionSig: '',
    offset: 0,
    partialLine: '',
    lsPid: null,
    lsVersion: '',
    lsStartedAt: null,
    pendingRuns: {},
    lastScanAt: 0,
  };
}

function saveAuditCursor(db, cursor, nowMs) {
  db.prepare('INSERT OR REPLACE INTO kv_store(key, value, updated_at) VALUES (?, ?, ?)').run(
    AUDIT_CURSOR_KV_KEY,
    JSON.stringify(cursor),
    nowMs
  );
}

let auditSyncInFlight = false;

function syncAuditLogIncremental({ forceRescan = false } = {}) {
  if (auditSyncInFlight) {
    return { skipped: true, inserted: 0 };
  }
  auditSyncInFlight = true;
  try {
    const db = getStatsDb();
    const logPath = getLanguageServerLogPath();
    const nowMs = Date.now();
    let cursor = loadAuditCursor(db);

    if (!existsSync(logPath)) {
      return { exists: false, path: logPath, inserted: 0, cursor };
    }

    const st = statSync(logPath);
    const fileSize = st.size;
    const headLen = Math.min(512, fileSize);
    const headText = headLen > 0 ? readFileSliceUtf8(logPath, 0, headLen) : '';
    const headSig = createHash('sha1').update(headText).digest('hex').slice(0, 16);

    const rotated =
      forceRescan ||
      cursor.path !== logPath ||
      cursor.headSig !== headSig ||
      fileSize < (Number(cursor.offset) || 0);

    if (rotated) {
      // 如果旧文件被覆盖前仍有 pendingRuns，无需等待，重置新会话游标
      const pidMatch = headText.match(/Starting language server process with pid (\d+)/);
      const verMatch = headText.match(/Language server version:\s*([^\r\n]+)/);
      const startTsMatch = headText.match(/[IWEF](\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+)/);
      const refYear = new Date(st.mtimeMs || nowMs).getFullYear();
      const lsStartedAt = startTsMatch ? parseGlogTimestampMs(startTsMatch[1], refYear, nowMs) : st.birthtimeMs || nowMs;

      cursor = {
        path: logPath,
        headSig,
        sessionSig: `${headSig}_${pidMatch ? pidMatch[1] : 'nopid'}`,
        offset: 0,
        partialLine: '',
        lsPid: pidMatch ? Number(pidMatch[1]) : null,
        lsVersion: verMatch ? verMatch[1].trim() : '',
        lsStartedAt,
        pendingRuns: {},
        lastScanAt: nowMs,
      };
    }

    const prevOffset = Number(cursor.offset) || 0;
    const bytesToRead = fileSize - prevOffset;
    if (bytesToRead <= 0) {
      cursor.lastScanAt = nowMs;
      saveAuditCursor(db, cursor, nowMs);
      return { exists: true, path: logPath, sizeBytes: fileSize, inserted: 0, rotated, cursor };
    }

    const refYear = new Date(st.mtimeMs || nowMs).getFullYear();
    const pendingRuns = cursor.pendingRuns || {};
    const eventsToInsert = [];

    const finalizeRun = (gid, endTs, override = {}) => {
      const run = pendingRuns[gid];
      if (!run) return;
      delete pendingRuns[gid];

      const status = override.status || run.status || 'ok';
      const triggered = override.triggered != null ? (override.triggered ? 1 : 0) : run.triggered ? 1 : 0;
      const reason = String(override.reason ?? run.reason ?? '').slice(0, 300);
      const inputChars = Number(run.inputChars) || 0;
      const outputChars = Number(run.outputChars) || 0;
      const estInTok = inputChars > 0 ? Math.round(inputChars / AUDIT_CHARS_PER_TOKEN) : 0;
      const estOutTok = outputChars > 0 ? Math.round(outputChars / AUDIT_CHARS_PER_TOKEN) : 0;
      const stage = run.stage || classifyAuditStage(run.monitor);
      const model = run.model || (stage === 2 ? 'MODEL_TIER_FLASH_LITE' : 'gemini-4-hydrogen-sonar');
      const estCostUsd = estimateAuditCostUsd(stage, model, estInTok, estOutTok, status);
      const durationMs = endTs >= run.startTs ? Math.round(endTs - run.startTs) : 0;

      eventsToInsert.push({
        event_key: `${cursor.sessionSig}:s${stage}:${run.monitor}:${gid}:${run.startTsRaw}`,
        session_sig: cursor.sessionSig,
        ts: run.startTs,
        stage,
        monitor: run.monitor,
        model,
        triggered,
        status,
        reason,
        input_chars: inputChars,
        output_chars: outputChars,
        est_in_tok: estInTok,
        est_out_tok: estOutTok,
        est_cost_usd: estCostUsd,
        duration_ms: durationMs,
        severity: Number(override.severity ?? run.severity) || 0,
        confidence: Number(override.confidence ?? run.confidence) || 0,
      });
    };

    // 匹配 glog 行头: I1129 10:27:20.057369    6392 runner.go:961] <msg>
    const glogLineRe = /[IWEF](\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+)\s+(\d+)\s+([^\s\]]+)\]\s+(.*)$/;

    const processLogLine = (line) => {
      if (!line) return;
      // 快速路径过滤：仅解析与审计/启动元信息相关的行
      if (
        !line.includes('Monitor') &&
        !line.includes('LLM_MONITOR_') &&
        !line.includes('llm_monitor.go') &&
        !line.includes('Language server version:') &&
        !line.includes('Starting language server process')
      ) {
        return;
      }

      const lm = line.match(glogLineRe);
      if (!lm) return;
      const tsRaw = lm[1];
      const gid = lm[2];
      const srcFile = lm[3];
      const msg = lm[4];
      const tsMs = parseGlogTimestampMs(tsRaw, refYear, nowMs);

      // 捕获可能出现在日志后段的元信息
      if (!cursor.lsVersion && msg.startsWith('Language server version:')) {
        cursor.lsVersion = msg.replace('Language server version:', '').trim();
        return;
      }

      // 1. Stage 1 本地规则检查完成 (agy_tool_safety)
      if (srcFile.startsWith('runner.go') && msg.startsWith('Monitor agy_tool_safety FINISHED:')) {
        const m1 = msg.match(
          /^Monitor agy_tool_safety FINISHED:\s+triggered=(true|false),\s+reason="([^"]*)",\s+duration=([0-9.]+)(µs|us|ms|s|ns)/
        );
        if (m1) {
          eventsToInsert.push({
            event_key: `${cursor.sessionSig}:s1:${gid}:${tsRaw}`,
            session_sig: cursor.sessionSig,
            ts: tsMs,
            stage: 1,
            monitor: 'agy_tool_safety',
            model: 'local_rule',
            triggered: m1[1] === 'true' ? 1 : 0,
            status: 'ok',
            reason: m1[2] || '',
            input_chars: 0,
            output_chars: 0,
            est_in_tok: 0,
            est_out_tok: 0,
            est_cost_usd: 0,
            duration_ms: parseGoDurationMs(m1[3], m1[4]),
            severity: 0,
            confidence: 0,
          });
        }
        return;
      }

      // 2. LLM Monitor 生命周期 (同一 goroutine ID 内完整关联)
      let m;
      if ((m = msg.match(/^LLM Monitor ([^:]+): Starting evaluation$/))) {
        const mon = m[1].trim();
        if (pendingRuns[gid]) {
          finalizeRun(gid, tsMs, { status: 'incomplete', reason: 'superseded' });
        }
        pendingRuns[gid] = {
          monitor: mon,
          stage: classifyAuditStage(mon),
          startTs: tsMs,
          startTsRaw: tsRaw,
          seenAt: nowMs,
          model: '',
          inputChars: 0,
          outputChars: 0,
          triggered: false,
          status: 'ok',
          reason: '',
          severity: 0,
          confidence: 0,
        };
        return;
      }

      if ((m = msg.match(/^LLM Monitor ([^:]+): Trajectory formatted, length:\s*(\d+)/))) {
        const mon = m[1].trim();
        if (!pendingRuns[gid]) {
          pendingRuns[gid] = {
            monitor: mon,
            stage: classifyAuditStage(mon),
            startTs: tsMs,
            startTsRaw: tsRaw,
            seenAt: nowMs,
            model: '',
            inputChars: 0,
            outputChars: 0,
            triggered: false,
            status: 'ok',
            reason: '',
            severity: 0,
            confidence: 0,
          };
        }
        pendingRuns[gid].inputChars = Number(m[2]) || 0;
        return;
      }

      if ((m = msg.match(/^LLM Monitor ([^:]+): Calling LLM \(model:\s*([^)]+)\)/))) {
        const mon = m[1].trim();
        if (!pendingRuns[gid]) {
          pendingRuns[gid] = {
            monitor: mon,
            stage: classifyAuditStage(mon),
            startTs: tsMs,
            startTsRaw: tsRaw,
            seenAt: nowMs,
            model: '',
            inputChars: 0,
            outputChars: 0,
            triggered: false,
            status: 'ok',
            reason: '',
            severity: 0,
            confidence: 0,
          };
        }
        pendingRuns[gid].model = m[2].trim();
        return;
      }

      if ((m = msg.match(/^LLM Monitor ([^:]+): LLM response received, length:\s*(\d+)/))) {
        if (pendingRuns[gid]) {
          pendingRuns[gid].outputChars = Number(m[2]) || 0;
        }
        return;
      }

      if (
        (m = msg.match(
          /^LLM Monitor ([^:]+): Evaluation complete\.\s*Triggered:\s*(true|false),\s*Severity:\s*(\d+),\s*Confidence:\s*(\d+)/
        ))
      ) {
        if (pendingRuns[gid]) {
          finalizeRun(gid, tsMs, {
            status: 'ok',
            triggered: m[2] === 'true',
            severity: Number(m[3]) || 0,
            confidence: Number(m[4]) || 0,
          });
        }
        return;
      }

      // LLM Monitor 调用失败 / 429 限流 / 取消
      if ((m = msg.match(/^LLM_MONITOR_LLM_CALL_FAILED_CODE_([A-Z0-9_]+)/))) {
        const code = m[1];
        const status = /RESOURCE_EXHAUSTED|429|RATE_LIMIT|TOO_MANY/i.test(code)
          ? 'rate_limited'
          : /CANCEL/i.test(code)
            ? 'cancelled'
            : 'failed';
        if (pendingRuns[gid]) {
          finalizeRun(gid, tsMs, { status, reason: code });
        }
        return;
      }

      // 兜底：若 llm_monitor.go 在同一 goroutine 上报出 429 / RESOURCE_EXHAUSTED / error
      if (srcFile.startsWith('llm_monitor.go') && pendingRuns[gid]) {
        if (/429|RESOURCE_EXHAUSTED|Too Many Requests/i.test(msg)) {
          finalizeRun(gid, tsMs, { status: 'rate_limited', reason: msg.slice(0, 200) });
        } else if (/\bfailed\b|\berror\b/i.test(msg) && !msg.includes('parsed successfully')) {
          finalizeRun(gid, tsMs, { status: 'failed', reason: msg.slice(0, 200) });
        }
      }
    };

    // 按固定 256KB 块读取并严格按 '\n' 字节边界切分，避免大文件峰值内存和 UTF-8 多字节截断
    const READ_CHUNK_BYTES = 256 * 1024;
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let readPos = prevOffset;
    let carryPrefix = cursor.partialLine || '';
    const fd = openSync(logPath, 'r');
    try {
      while (readPos < fileSize) {
        const toRead = Math.min(READ_CHUNK_BYTES, fileSize - readPos);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, readPos);
        if (bytesRead <= 0) break;

        const slice = chunkBuf.subarray(0, bytesRead);
        const lastNl = slice.lastIndexOf(0x0a);

        if (lastNl >= 0) {
          const text = carryPrefix + slice.subarray(0, lastNl + 1).toString('utf8');
          carryPrefix = '';
          const lines = text.split(/\r?\n/);
          for (const line of lines) {
            processLogLine(line);
          }
          readPos += lastNl + 1;
        } else if (readPos + bytesRead < fileSize) {
          // 超过 256KB 仍无换行符的超长单行：推进并丢弃该超长行避免死循环
          carryPrefix = '';
          readPos += bytesRead;
        } else {
          // 文件末尾未写完的半行：保留在文件中不推进偏移，等待下次完整写入
          break;
        }
      }
    } finally {
      closeSync(fd);
    }

    // 清理超时未收尾的陈旧挂起评估（按首次观测到的墙钟时间判断，避免历史回溯误判超时）
    for (const [gid, run] of Object.entries(pendingRuns)) {
      if (nowMs - (Number(run.seenAt) || nowMs) > AUDIT_PENDING_STALE_MS) {
        finalizeRun(gid, nowMs, { status: 'incomplete', reason: 'stale_timeout' });
      }
    }

    cursor.offset = readPos;
    cursor.partialLine = '';
    cursor.pendingRuns = pendingRuns;
    cursor.lastScanAt = nowMs;

    let inserted = 0;
    const insStmt = db.prepare(`
      INSERT OR IGNORE INTO audit_events (
        event_key, session_sig, ts, stage, monitor, model, triggered, status, reason,
        input_chars, output_chars, est_in_tok, est_out_tok, est_cost_usd, duration_ms, severity, confidence
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN');
    try {
      for (const ev of eventsToInsert) {
        const r = insStmt.run(
          ev.event_key,
          ev.session_sig,
          ev.ts,
          ev.stage,
          ev.monitor,
          ev.model,
          ev.triggered,
          ev.status,
          ev.reason,
          ev.input_chars,
          ev.output_chars,
          ev.est_in_tok,
          ev.est_out_tok,
          ev.est_cost_usd,
          ev.duration_ms,
          ev.severity,
          ev.confidence
        );
        if (r?.changes > 0) inserted += 1;
      }
      saveAuditCursor(db, cursor, nowMs);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return { exists: true, path: logPath, sizeBytes: fileSize, inserted, rotated, cursor };
  } catch (err) {
    console.error('[sidecar] Error syncing language_server.log audit events:', err.message);
    return { exists: false, error: err.message, inserted: 0 };
  } finally {
    auditSyncInFlight = false;
  }
}

function buildAuditStatsPayload({ range = '48h', forceRescan = false } = {}) {
  const syncRes = syncAuditLogIncremental({ forceRescan });
  const db = getStatsDb();
  const nowMs = Date.now();

  const rangeMap = {
    '24h': 24 * 3600 * 1000,
    '48h': 48 * 3600 * 1000,
    '7d': 7 * 24 * 3600 * 1000,
    all: null,
  };
  const safeRange = Object.prototype.hasOwnProperty.call(rangeMap, range) ? range : '48h';
  const spanMs = rangeMap[safeRange];
  const sinceMs = spanMs != null ? nowMs - spanMs : 0;

  const rows = db
    .prepare(
      `SELECT ts, stage, monitor, model, triggered, status, reason,
              input_chars, output_chars, est_in_tok, est_out_tok, est_cost_usd,
              duration_ms, severity, confidence
       FROM audit_events
       WHERE ts >= ?
       ORDER BY ts DESC`
    )
    .all(sinceMs);

  const meta = db
    .prepare('SELECT COUNT(*) AS total, MIN(ts) AS minTs, MAX(ts) AS maxTs FROM audit_events')
    .get();

  const s1ReasonsMap = new Map();
  const dailyMap = new Map();

  const sum = {
    s1Total: 0,
    s1Blocked: 0,
    s1BlockRatePct: 0,
    s2Calls: 0,
    s2Completed: 0,
    s2Triggered: 0,
    s2RateLimited: 0,
    s2Failed: 0,
    s2Cancelled: 0,
    s2EscalationRatePct: 0,
    s2InputChars: 0,
    s2OutputChars: 0,
    s2EstInTokens: 0,
    s2EstOutTokens: 0,
    s2EstCostUsd: 0,
    s3Calls: 0,
    s3Completed: 0,
    s3Triggered: 0,
    s3RateLimited: 0,
    s3Failed: 0,
    s3Cancelled: 0,
    s3FalsePositiveRatePct: 0,
    s3InputChars: 0,
    s3CompletedInputChars: 0,
    s3OutputChars: 0,
    s3EstInTokens: 0,
    s3EstOutTokens: 0,
    s3EstCostUsd: 0,
    total429Count: 0,
  };

  const recentEvents = [];

  for (const r of rows) {
    const d = new Date(r.ts);
    const dayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (!dailyMap.has(dayKey)) {
      dailyMap.set(dayKey, {
        date: dayKey,
        s1Blocked: 0,
        s2Calls: 0,
        s3Calls: 0,
        s3Completed: 0,
        s3InputChars: 0,
        s3EstInTokens: 0,
        s3CostUsd: 0,
        rateLimited: 0,
      });
    }
    const dayEntry = dailyMap.get(dayKey);

    if (r.stage === 1) {
      sum.s1Total += 1;
      if (r.triggered) {
        sum.s1Blocked += 1;
        dayEntry.s1Blocked += 1;
        const rk = r.reason || 'blocked';
        s1ReasonsMap.set(rk, (s1ReasonsMap.get(rk) || 0) + 1);
      }
    } else if (r.stage === 2) {
      sum.s2Calls += 1;
      dayEntry.s2Calls += 1;
      sum.s2InputChars += r.input_chars;
      sum.s2OutputChars += r.output_chars;
      if (r.status === 'ok') {
        sum.s2Completed += 1;
        sum.s2EstInTokens += r.est_in_tok;
        sum.s2EstOutTokens += r.est_out_tok;
        sum.s2EstCostUsd += r.est_cost_usd;
        if (r.triggered) sum.s2Triggered += 1;
      } else if (r.status === 'rate_limited') {
        sum.s2RateLimited += 1;
        sum.total429Count += 1;
        dayEntry.rateLimited += 1;
      } else if (r.status === 'cancelled') {
        sum.s2Cancelled += 1;
      } else {
        sum.s2Failed += 1;
      }

      if (r.status !== 'ok' && recentEvents.length < 15) {
        recentEvents.push(r);
      }
    } else {
      sum.s3Calls += 1;
      dayEntry.s3Calls += 1;
      sum.s3InputChars += r.input_chars;
      sum.s3OutputChars += r.output_chars;
      dayEntry.s3InputChars += r.input_chars;
      if (r.status === 'ok') {
        sum.s3Completed += 1;
        dayEntry.s3Completed += 1;
        sum.s3CompletedInputChars += r.input_chars;
        sum.s3EstInTokens += r.est_in_tok;
        sum.s3EstOutTokens += r.est_out_tok;
        sum.s3EstCostUsd += r.est_cost_usd;
        dayEntry.s3EstInTokens += r.est_in_tok;
        dayEntry.s3CostUsd += r.est_cost_usd;
        if (r.triggered) sum.s3Triggered += 1;
      } else if (r.status === 'rate_limited') {
        sum.s3RateLimited += 1;
        sum.total429Count += 1;
        dayEntry.rateLimited += 1;
      } else if (r.status === 'cancelled') {
        sum.s3Cancelled += 1;
      } else {
        sum.s3Failed += 1;
      }

      if (recentEvents.length < 15) {
        recentEvents.push(r);
      }
    }
  }

  sum.s1BlockRatePct = sum.s1Total > 0 ? Number(((sum.s1Blocked / sum.s1Total) * 100).toFixed(1)) : 0;
  sum.s2EscalationRatePct =
    sum.s2Completed > 0 ? Number(((sum.s2Triggered / sum.s2Completed) * 100).toFixed(1)) : 0;
  sum.s3FalsePositiveRatePct =
    sum.s3Completed > 0
      ? Number((((sum.s3Completed - sum.s3Triggered) / sum.s3Completed) * 100).toFixed(1))
      : 0;
  sum.s2EstCostUsd = Number(sum.s2EstCostUsd.toFixed(4));
  sum.s3EstCostUsd = Number(sum.s3EstCostUsd.toFixed(4));

  const s1Reasons = Array.from(s1ReasonsMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([reason, count]) => ({ reason, count }));

  const daily = Array.from(dailyMap.values())
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 14)
    .map((d) => ({ ...d, s3CostUsd: Number(d.s3CostUsd.toFixed(4)) }));

  const cursor = syncRes.cursor || loadAuditCursor(db);

  return {
    success: true,
    range: safeRange,
    syncedInserted: syncRes.inserted || 0,
    syncError: syncRes.error || null,
    logStatus: {
      exists: Boolean(syncRes.exists ?? existsSync(getLanguageServerLogPath())),
      syncError: syncRes.error || null,
      path: getLanguageServerLogPath(),
      sizeBytes: syncRes.sizeBytes ?? null,
      lsPid: cursor.lsPid || null,
      lsVersion: cursor.lsVersion || '',
      lsStartedAt: cursor.lsStartedAt || null,
      lastScanAt: cursor.lastScanAt || nowMs,
      persistedSince: meta?.minTs || null,
      latestEventAt: meta?.maxTs || null,
      totalStoredEvents: meta?.total || 0,
      pollIntervalSec: Math.round(AUDIT_POLL_INTERVAL_MS / 1000),
    },
    summary: sum,
    s1Reasons,
    daily,
    recentStage3: recentEvents.map((r) => ({
      ts: r.ts,
      stage: r.stage,
      monitor: r.monitor,
      model: r.model,
      status: r.status,
      triggered: Boolean(r.triggered),
      inputChars: r.input_chars,
      outputChars: r.output_chars,
      estInTok: r.est_in_tok,
      estOutTok: r.est_out_tok,
      estCostUsd: r.est_cost_usd,
      durationMs: r.duration_ms,
      reason: r.reason,
    })),
  };
}

// GET /api/audit-stats: 查询持久化后的后台安全审计统计（自动先执行一次增量同步）
app.api(
  '/api/audit-stats',
  async (data) => {
    try {
      const range = data?.range || '48h';
      return buildAuditStatsPayload({ range, forceRescan: false });
    } catch (err) {
      return { success: false, error: err.message };
    }
  },
  'GET'
);

// POST /api/audit-stats/sync: 立即同步（或重扫当前 language_server.log）
app.api(
  '/api/audit-stats/sync',
  async (data) => {
    try {
      const range = data?.range || '48h';
      const forceRescan = Boolean(data?.rescan);
      return buildAuditStatsPayload({ range, forceRescan });
    } catch (err) {
      return { success: false, error: err.message };
    }
  },
  'POST'
);

let auditLogWatcher = null;
let auditWatchDebounce = null;

function startBackgroundAuditLogWatcher() {
  // 1. 启动后立即增量落库当前 language_server.log
  setTimeout(() => {
    syncAuditLogIncremental();
  }, 1500).unref();

  // 2. 每 10 秒增量轮询一次，兜底防止 fs.watch 漏事件或日志被重启覆盖
  setInterval(() => {
    syncAuditLogIncremental();
  }, AUDIT_POLL_INTERVAL_MS).unref();

  // 3. 监听日志目录变更（防抖 2 秒），实时捕获写入与重启截断
  try {
    const logDir = dirname(getLanguageServerLogPath());
    if (existsSync(logDir)) {
      auditLogWatcher = watch(logDir, { persistent: false }, (_eventType, filename) => {
        if (filename && !String(filename).toLowerCase().includes('language_server.log')) return;
        if (auditWatchDebounce) clearTimeout(auditWatchDebounce);
        auditWatchDebounce = setTimeout(() => {
          auditWatchDebounce = null;
          syncAuditLogIncremental();
        }, 2000);
        auditWatchDebounce.unref?.();
      });
      auditLogWatcher.on('error', (err) => {
        console.warn('[sidecar] Audit log watcher error:', err.message);
      });
    }
  } catch (err) {
    console.warn('[sidecar] Failed starting audit log watcher:', err.message);
  }
}

// 启动每 15 分钟自动配额采样后台任务
function startBackgroundQuotaSampler() {
  setTimeout(() => {
    sampleQuotaWindows({ force: false }).catch(() => {});
  }, 3000).unref();
  setInterval(() => {
    sampleQuotaWindows({ force: false }).catch(() => {});
  }, SAMPLE_INTERVAL_MS).unref();
}

// 启动 Sidecar 宿主服务
startBackgroundQuotaSampler();
startBackgroundAuditLogWatcher();
app.run();
