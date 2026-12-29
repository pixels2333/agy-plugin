// Shared local Antigravity 2 UI asset discovery, caching & route registration
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Response } from 'sidecar_sdk';

const execFileAsync = promisify(execFile);

const CACHE_DIR = join(homedir(), '.gemini', 'antigravity', 'agy2-ui-cache');
const CACHE_TTL_MS = 10 * 60 * 1000;
const ASSET_PATHS = {
  compiled_tailwind: '/compiled_tailwind.css',
  jetbox: '/jetbox.css',
};

const memCache = {
  origin: null,
  compiled_tailwind: null,
  jetbox: null,
  fetchedAt: { compiled_tailwind: 0, jetbox: 0 },
};

const loggedWarnings = new Set();
function logOnce(key, msg, err) {
  if (loggedWarnings.has(key)) return;
  loggedWarnings.add(key);
  console.warn(`[agy2-assets] ${msg}`, err?.message || err || '');
}

function requestCss(urlStr, timeoutMs = 1200) {
  return new Promise((resolveResult) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (err) {
      logOnce(`bad-url:${urlStr}`, `Invalid candidate CSS URL "${urlStr}":`, err);
      resolveResult(null);
      return;
    }
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        method: 'GET',
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const ct = String(res.headers['content-type'] || '').toLowerCase();
        if (res.statusCode !== 200 || (ct && !ct.includes('css') && !ct.includes('text/'))) {
          res.resume();
          resolveResult(null);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (!text || text.trimStart().startsWith('<')) {
            resolveResult(null);
            return;
          }
          resolveResult(text);
        });
      },
    );
    req.on('error', () => resolveResult(null));
    req.on('timeout', () => {
      req.destroy();
      resolveResult(null);
    });
    req.end();
  });
}

async function discoverCandidateOrigins(hereDir = '') {
  const origins = [];
  const seen = new Set();
  const addOrigin = (o) => {
    if (!o || seen.has(o)) return;
    seen.add(o);
    origins.push(o);
  };

  if (memCache.origin) addOrigin(memCache.origin);

  const envAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim().replace(/\/+$/, '');
  if (envAddr && !envAddr.endsWith(':0')) {
    if (/^https?:\/\//i.test(envAddr)) {
      addOrigin(envAddr);
    } else {
      addOrigin(`http://${envAddr}`);
      addOrigin(`https://${envAddr}`);
    }
  }

  const portFiles = [];
  if (process.env.ANTIGRAVITY_UI_PORT_FILE) {
    portFiles.push(process.env.ANTIGRAVITY_UI_PORT_FILE);
  }
  portFiles.push(join(homedir(), '.gemini', 'antigravity', 'ui_port.txt'));
  if (hereDir) {
    portFiles.push(resolve(hereDir, '..', '..', '..', '..', 'ui_port.txt'));
  }

  for (const p of portFiles) {
    try {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, 'utf8').trim();
      const portNum = Number.parseInt(raw, 10);
      if (Number.isFinite(portNum) && portNum > 0) {
        addOrigin(`http://127.0.0.1:${portNum}`);
        addOrigin(`https://127.0.0.1:${portNum}`);
        addOrigin(`http://127.0.0.1:${portNum + 1}`);
      }
    } catch (err) {
      logOnce(`port-file:${p}`, `Failed reading ui_port file "${p}":`, err);
    }
  }

  if (process.platform === 'win32') {
    try {
      const [{ stdout: taskOut }, { stdout: netOut }] = await Promise.all([
        execFileAsync('tasklist', ['/FI', 'IMAGENAME eq language_server.exe', '/FO', 'CSV', '/NH'], { timeout: 2500 }),
        execFileAsync('netstat', ['-ano'], { timeout: 2500 }),
      ]);
      const pids = new Set();
      for (const line of taskOut.split(/\r?\n/)) {
        const m = line.match(/"language_server\.exe","(\d+)"/i);
        if (m) pids.add(m[1]);
      }
      if (pids.size > 0) {
        for (const line of netOut.split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (
            parts.length >= 5 &&
            parts[1]?.startsWith('127.0.0.1:') &&
            parts[3] === 'LISTENING' &&
            pids.has(parts[4])
          ) {
            const port = parts[1].split(':')[1];
            addOrigin(`http://127.0.0.1:${port}`);
            addOrigin(`https://127.0.0.1:${port}`);
          }
        }
      }
    } catch (err) {
      logOnce('win-probe', 'Failed probing local language_server ports:', err);
    }
  }

  return origins;
}

function readDiskCache(key, ignoreAge = false) {
  const file = join(CACHE_DIR, `${key}.css`);
  try {
    if (!existsSync(file)) return null;
    if (!ignoreAge) {
      const st = statSync(file);
      if (Date.now() - st.mtimeMs > CACHE_TTL_MS) return null;
    }
    const text = readFileSync(file, 'utf8');
    return text || null;
  } catch (err) {
    logOnce(`read-cache:${key}`, `Failed reading CSS cache "${file}":`, err);
    return null;
  }
}

function writeDiskCache(key, text) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(join(CACHE_DIR, `${key}.css`), text, 'utf8');
  } catch (err) {
    logOnce(`write-cache:${key}`, `Failed writing CSS cache for "${key}":`, err);
  }
}

const inflightFetch = new Map();

export async function getAgy2Css(key, hereDir = '') {
  const assetPath = ASSET_PATHS[key];
  if (!assetPath) {
    return { css: '', status: 'not-found' };
  }

  const now = Date.now();
  if (memCache[key] && now - memCache.fetchedAt[key] < CACHE_TTL_MS) {
    return { css: memCache[key], status: 'mem-cache' };
  }

  const freshDisk = readDiskCache(key, false);
  if (freshDisk) {
    memCache[key] = freshDisk;
    memCache.fetchedAt[key] = now;
    return { css: freshDisk, status: 'disk-cache' };
  }

  if (inflightFetch.has(key)) {
    return inflightFetch.get(key);
  }

  const promise = (async () => {
    try {
      if (memCache.origin) {
        const body = await requestCss(`${memCache.origin}${assetPath}`, 1200);
        if (body) {
          memCache[key] = body;
          memCache.fetchedAt[key] = Date.now();
          writeDiskCache(key, body);
          return { css: body, status: 'live' };
        }
        memCache.origin = null;
      }

      const origins = await discoverCandidateOrigins(hereDir);
      if (origins.length > 0) {
        const probes = origins.map(async (origin) => {
          const body = await requestCss(`${origin}${assetPath}`, 900);
          if (!body) throw new Error('miss');
          return { origin, body };
        });

        try {
          const winner = await Promise.any(probes);
          memCache.origin = winner.origin;
          memCache[key] = winner.body;
          memCache.fetchedAt[key] = Date.now();
          writeDiskCache(key, winner.body);
          return { css: winner.body, status: 'live' };
        } catch (err) {
          logOnce(`probe-miss:${key}`, `Host CSS "${key}" unreachable across ${origins.length} candidate origins:`, err);
        }
      }

      const staleDisk = readDiskCache(key, true);
      if (staleDisk) {
        memCache[key] = staleDisk;
        memCache.fetchedAt[key] = Date.now();
        return { css: staleDisk, status: 'stale-cache' };
      }

      logOnce(`offline:${key}`, `Host CSS "${key}" unavailable; serving standalone minimal stylesheet.`);
      return { css: `/* agy2 host asset "${key}" unavailable (standalone mode) */\n`, status: 'unavailable' };
    } finally {
      inflightFetch.delete(key);
    }
  })();

  inflightFetch.set(key, promise);
  return promise;
}

export function registerAgy2UiRoutes(app, hereDir) {
  const readAsset = (name) => readFileSync(join(hereDir, name), 'utf8');

  app.page('/agy2/theme.js', () => new Response(readAsset('agy2-theme.js'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: { 'Cache-Control': 'no-cache' },
  }));

  app.api('/agy2/ui.css', () => new Response(readAsset('agy2-ui.css'), {
    contentType: 'text/css; charset=utf-8',
    headers: { 'Cache-Control': 'no-cache' },
  }), 'GET');

  app.api('/agy2/compiled_tailwind.css', async () => {
    const { css, status } = await getAgy2Css('compiled_tailwind', hereDir);
    return new Response(css, {
      contentType: 'text/css; charset=utf-8',
      headers: {
        'Cache-Control': status === 'unavailable' ? 'no-store' : 'max-age=60',
        'X-Agy2-Asset-Status': status,
      },
    });
  }, 'GET');

  app.api('/agy2/jetbox.css', async () => {
    const { css, status } = await getAgy2Css('jetbox', hereDir);
    return new Response(css, {
      contentType: 'text/css; charset=utf-8',
      headers: {
        'Cache-Control': status === 'unavailable' ? 'no-store' : 'max-age=60',
        'X-Agy2-Asset-Status': status,
      },
    });
  }, 'GET');

  const warmupTimer = setTimeout(() => {
    Promise.allSettled([getAgy2Css('compiled_tailwind', hereDir), getAgy2Css('jetbox', hereDir)]);
  }, 150);
  if (typeof warmupTimer.unref === 'function') {
    warmupTimer.unref();
  }
}
