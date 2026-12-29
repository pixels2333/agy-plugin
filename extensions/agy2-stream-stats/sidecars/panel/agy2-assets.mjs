// Shared local Antigravity 2 UI asset discovery, caching & route registration
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Response } from 'sidecar_sdk';

const execFileAsync = promisify(execFile);

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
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

function requestCss(urlStr, timeoutMs = 1200) {
  return new Promise((resolvePromise) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      resolvePromise(null);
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
          resolvePromise(null);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (!text || text.trimStart().startsWith('<')) {
            resolvePromise(null);
            return;
          }
          resolvePromise(text);
        });
      },
    );
    req.on('error', () => resolvePromise(null));
    req.on('timeout', () => {
      req.destroy();
      resolvePromise(null);
    });
    req.end();
  });
}

function getUiPortCandidatePaths() {
  const paths = [];
  const add = (p) => {
    if (p && !paths.includes(p)) paths.push(p);
  };
  add(join(homedir(), '.gemini', 'antigravity', 'ui_port.txt'));
  const envDir = (process.env.AGY_STATS_DIR || '').trim();
  if (envDir) add(join(envDir, 'ui_port.txt'));
  const markerPath = join(MODULE_DIR, '.workspace-root');
  if (existsSync(markerPath)) {
    try {
      const rootDir = readFileSync(markerPath, 'utf8').trim();
      if (rootDir) add(join(rootDir, 'ui_port.txt'));
    } catch (err) {
      console.warn('[agy2-assets] Failed reading .workspace-root:', err.message);
    }
  }
  add(resolve(MODULE_DIR, '..', '..', '..', '..', 'ui_port.txt'));
  return paths;
}

async function discoverCandidateOrigins() {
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

  for (const p of getUiPortCandidatePaths()) {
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
      console.warn(`[agy2-assets] Failed reading ${p}:`, err.message);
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
          if (parts.length < 5 || parts[3] !== 'LISTENING' || !pids.has(parts[4])) continue;
          const localAddr = parts[1] || '';
          const mPort = localAddr.match(/^(?:127\.0\.0\.1|\[::1\]):(\d+)$/);
          if (mPort) {
            const port = mPort[1];
            addOrigin(`http://127.0.0.1:${port}`);
            addOrigin(`https://127.0.0.1:${port}`);
          }
        }
      }
    } catch (err) {
      console.warn('[agy2-assets] Process port discovery failed:', err.message);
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
    console.warn(`[agy2-assets] Failed reading disk cache ${key}.css:`, err.message);
    return null;
  }
}

function writeDiskCache(key, text) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(join(CACHE_DIR, `${key}.css`), text, 'utf8');
  } catch (err) {
    console.warn(`[agy2-assets] Failed writing disk cache ${key}.css:`, err.message);
  }
}

const inflightFetch = new Map();

export async function getAgy2Css(key) {
  const assetPath = ASSET_PATHS[key];
  if (!assetPath) {
    throw new Error(`Unknown agy2 CSS asset key: ${key}`);
  }

  const now = Date.now();
  if (memCache[key] && now - memCache.fetchedAt[key] < CACHE_TTL_MS) {
    return { css: memCache[key], status: 200, source: 'memory' };
  }

  const freshDisk = readDiskCache(key, false);
  if (freshDisk) {
    memCache[key] = freshDisk;
    memCache.fetchedAt[key] = now;
    return { css: freshDisk, status: 200, source: 'disk' };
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
          return { css: body, status: 200, source: 'host' };
        }
        memCache.origin = null;
      }

      const origins = await discoverCandidateOrigins();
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
          return { css: winner.body, status: 200, source: 'host' };
        } catch {
          console.warn(`[agy2-assets] Host CSS ${key}.css unavailable across ${origins.length} candidate origin(s)`);
        }
      }

      const staleDisk = readDiskCache(key, true);
      if (staleDisk) {
        memCache[key] = staleDisk;
        memCache.fetchedAt[key] = Date.now();
        return { css: staleDisk, status: 200, source: 'stale-disk' };
      }

      return { css: `/* agy2 host ${key}.css unavailable; using local agy2-ui.css tokens */\n`, status: 200, source: 'offline' };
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
    const res = await getAgy2Css('compiled_tailwind');
    return new Response(res.css, {
      status: res.status,
      contentType: 'text/css; charset=utf-8',
      headers: {
        'Cache-Control': res.source === 'offline' ? 'no-cache' : 'max-age=60',
        'X-Agy2-Asset-Source': res.source,
      },
    });
  }, 'GET');

  app.api('/agy2/jetbox.css', async () => {
    const res = await getAgy2Css('jetbox');
    return new Response(res.css, {
      status: res.status,
      contentType: 'text/css; charset=utf-8',
      headers: {
        'Cache-Control': res.source === 'offline' ? 'no-cache' : 'max-age=60',
        'X-Agy2-Asset-Source': res.source,
      },
    });
  }, 'GET');

  setTimeout(() => {
    Promise.allSettled([getAgy2Css('compiled_tailwind'), getAgy2Css('jetbox')]);
  }, 150).unref?.();
}
