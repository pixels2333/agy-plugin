// Shared local Antigravity 2 UI asset discovery, caching & route registration
// Supports both Antigravity SidecarApp and standalone HTTP server modes.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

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

const inflightFetch = new Map();

function requestCss(urlStr, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      resolve(null);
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
          resolve(null);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (!text || text.trimStart().startsWith('<')) {
            resolve(null);
            return;
          }
          resolve(text);
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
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

  const portFiles = [
    process.env.ANTIGRAVITY_UI_PORT_FILE,
    join(homedir(), '.gemini', 'antigravity', 'ui_port.txt'),
  ].filter(Boolean);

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
      console.warn(`[agy2-assets] Could not read ui_port file ${p}:`, err.message);
    }
  }

  if (process.platform === 'win32') {
    try {
      const [{ stdout: taskOut }, { stdout: netOut }] = await Promise.all([
        execFileAsync('tasklist', ['/FI', 'IMAGENAME eq language_server.exe', '/FO', 'CSV', '/NH'], {
          timeout: 2500,
          windowsHide: true,
        }),
        execFileAsync('netstat', ['-ano'], { timeout: 2500, windowsHide: true }),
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
      console.warn('[agy2-assets] Host language_server discovery skipped:', err.message);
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
    console.warn(`[agy2-assets] Disk cache read failed for ${key}:`, err.message);
    return null;
  }
}

function writeDiskCache(key, text) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(join(CACHE_DIR, `${key}.css`), text, 'utf8');
  } catch (err) {
    console.warn(`[agy2-assets] Disk cache write failed for ${key}:`, err.message);
  }
}

export async function getAgy2Css(key) {
  const assetPath = ASSET_PATHS[key];
  if (!assetPath) return '/* unknown agy2 asset */\n';

  const now = Date.now();
  if (memCache[key] && now - memCache.fetchedAt[key] < CACHE_TTL_MS) {
    return memCache[key];
  }

  const freshDisk = readDiskCache(key, false);
  if (freshDisk) {
    memCache[key] = freshDisk;
    memCache.fetchedAt[key] = now;
    return freshDisk;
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
          return body;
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
          return winner.body;
        } catch {
          // None of the local origins served this optional host stylesheet; fall through to stale cache or empty CSS
        }
      }

      const staleDisk = readDiskCache(key, true);
      if (staleDisk) {
        memCache[key] = staleDisk;
        memCache.fetchedAt[key] = Date.now();
        return staleDisk;
      }
      return `/* antigravity 2 ${key}.css unavailable offline */\n`;
    } finally {
      inflightFetch.delete(key);
    }
  })();

  inflightFetch.set(key, promise);
  return promise;
}

export function registerAgy2UiRoutes(app, ResponseCtor, hereDir) {
  const readAsset = (name) => readFileSync(join(hereDir, name), 'utf8');

  app.page('/agy2/theme.js', () => new ResponseCtor(readAsset('agy2-theme.js'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: { 'Cache-Control': 'no-cache' },
  }));

  app.api('/agy2/ui.css', () => new ResponseCtor(readAsset('agy2-ui.css'), {
    contentType: 'text/css; charset=utf-8',
    headers: { 'Cache-Control': 'no-cache' },
  }), 'GET');

  app.api('/agy2/compiled_tailwind.css', async () => {
    const css = await getAgy2Css('compiled_tailwind');
    return new ResponseCtor(css, {
      contentType: 'text/css; charset=utf-8',
      headers: { 'Cache-Control': 'max-age=60' },
    });
  }, 'GET');

  app.api('/agy2/jetbox.css', async () => {
    const css = await getAgy2Css('jetbox');
    return new ResponseCtor(css, {
      contentType: 'text/css; charset=utf-8',
      headers: { 'Cache-Control': 'max-age=60' },
    });
  }, 'GET');

  const warmTimer = setTimeout(() => {
    Promise.allSettled([getAgy2Css('compiled_tailwind'), getAgy2Css('jetbox')]);
  }, 150);
  if (typeof warmTimer.unref === 'function') warmTimer.unref();
}

export async function handleAgy2HttpAsset(pathname, res, hereDir) {
  if (pathname === '/agy2/theme.js') {
    const content = readFileSync(join(hereDir, 'agy2-theme.js'), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
    return true;
  }

  if (pathname === '/agy2/ui.css') {
    const content = readFileSync(join(hereDir, 'agy2-ui.css'), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
    return true;
  }

  if (pathname === '/agy2/compiled_tailwind.css') {
    const css = await getAgy2Css('compiled_tailwind');
    res.writeHead(200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'max-age=60',
    });
    res.end(css);
    return true;
  }

  if (pathname === '/agy2/jetbox.css') {
    const css = await getAgy2Css('jetbox');
    res.writeHead(200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'max-age=60',
    });
    res.end(css);
    return true;
  }

  return false;
}
