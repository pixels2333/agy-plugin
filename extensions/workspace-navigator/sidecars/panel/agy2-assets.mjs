// Shared local Antigravity 2 UI asset discovery, caching & route registration
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

  for (const p of [
    join(homedir(), '.gemini', 'antigravity', 'ui_port.txt'),
    'd:\\programme\\antigravity-api-stats\\ui_port.txt',
  ]) {
    try {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, 'utf8').trim();
      const portNum = Number.parseInt(raw, 10);
      if (Number.isFinite(portNum) && portNum > 0) {
        addOrigin(`http://127.0.0.1:${portNum}`);
        addOrigin(`https://127.0.0.1:${portNum}`);
        addOrigin(`http://127.0.0.1:${portNum + 1}`);
      }
    } catch {}
  }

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
  } catch {}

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
  } catch {
    return null;
  }
}

function writeDiskCache(key, text) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(join(CACHE_DIR, `${key}.css`), text, 'utf8');
  } catch {}
}

const inflightFetch = new Map();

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
      } catch {}

      const staleDisk = readDiskCache(key, true);
      if (staleDisk) {
        memCache[key] = staleDisk;
        memCache.fetchedAt[key] = Date.now();
        return staleDisk;
      }
      return `/* antigravity 2 ${key}.css offline fallback */\n`;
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
    contentType: 'application/javascript',
    headers: { 'Cache-Control': 'no-cache' },
  }));

  app.api('/agy2/ui.css', () => new Response(readAsset('agy2-ui.css'), {
    contentType: 'text/css',
    headers: { 'Cache-Control': 'no-cache' },
  }), 'GET');

  app.api('/agy2/compiled_tailwind.css', async () => {
    const css = await getAgy2Css('compiled_tailwind');
    return new Response(css, {
      contentType: 'text/css; charset=utf-8',
      headers: { 'Cache-Control': 'max-age=60' },
    });
  }, 'GET');

  app.api('/agy2/jetbox.css', async () => {
    const css = await getAgy2Css('jetbox');
    return new Response(css, {
      contentType: 'text/css; charset=utf-8',
      headers: { 'Cache-Control': 'max-age=60' },
    });
  }, 'GET');

  setTimeout(() => {
    Promise.allSettled([getAgy2Css('compiled_tailwind'), getAgy2Css('jetbox')]);
  }, 150);
}
