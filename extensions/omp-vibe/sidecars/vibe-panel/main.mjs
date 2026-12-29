// OMP Vibe Mode Panel Backend (Antigravity Sidecar Native + Standalone Fallback)

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerAgy2UiRoutes } from './agy2-assets.mjs';
import {
  DEFAULT_PORT,
  handleGetStatus,
  handleKillWorker,
  handlePrewalkPanel,
  handleToggle,
  readStaticAsset,
  startStandaloneServer,
} from './panel-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const inSupervisor = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);

let startedViaSdk = false;

if (inSupervisor) {
  try {
    const { Response, SidecarApp } = await import('sidecar_sdk');
    const app = new SidecarApp();

    const serveStaticPage = (relPath, contentType) => () => {
      const asset = readStaticAsset(HERE, relPath);
      if (!asset.ok) {
        return new Response(asset.error, {
          status: asset.status,
          contentType: 'text/plain; charset=utf-8',
        });
      }
      return new Response(asset.content, {
        status: 200,
        contentType,
        headers: { 'Cache-Control': 'no-cache' },
      });
    };

    const jsonResponse = ({ status, body }) =>
      new Response(JSON.stringify(body), {
        status,
        contentType: 'application/json; charset=utf-8',
        headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate' },
      });

    app.page('/', serveStaticPage('index.html', 'text/html; charset=utf-8'));
    app.page('/index.html', serveStaticPage('index.html', 'text/html; charset=utf-8'));
    app.page('/app.js', serveStaticPage('app.js', 'application/javascript; charset=utf-8'));
    app.api('/styles.css', serveStaticPage('styles.css', 'text/css; charset=utf-8'), 'GET');

    const serveLogo = () => {
      const asset = readStaticAsset(HERE, join('..', '..', 'assets', 'logo.svg'));
      if (!asset.ok) {
        return new Response('', { status: 204, contentType: 'image/svg+xml' });
      }
      return new Response(asset.content, {
        status: 200,
        contentType: 'image/svg+xml; charset=utf-8',
        headers: { 'Cache-Control': 'max-age=3600' },
      });
    };
    app.page('/favicon.ico', serveLogo);
    app.page('/logo.svg', serveLogo);

    registerAgy2UiRoutes(app, Response, HERE);

    app.api('/api/health', () => jsonResponse({ status: 200, body: { ok: true, uptime: process.uptime(), pid: process.pid } }), 'GET');
    app.api('/api/status', (data) => jsonResponse(handleGetStatus(data?.conversationId || null)), 'GET');
    app.api('/api/toggle', (data) => jsonResponse(handleToggle(data || {})), 'POST');
    app.api('/api/prewalk', (data) => jsonResponse(handlePrewalkPanel(data || {})), 'POST');
    app.api('/api/kill-worker', (data) => jsonResponse(handleKillWorker(data || {})), 'POST');

    app.run();
    startedViaSdk = true;
    console.log('[omp-vibe-panel] SidecarApp running inside Antigravity Supervisor.');
  } catch (err) {
    console.error('[omp-vibe-panel] Failed starting SidecarApp inside Supervisor, falling back to standalone HTTP:', err);
  }
}

if (!startedViaSdk) {
  const rawPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const parsedPort = rawPort !== undefined && rawPort !== '' ? Number.parseInt(rawPort, 10) : DEFAULT_PORT;
  const preferredPort = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : DEFAULT_PORT;

  startStandaloneServer({
    hereDir: HERE,
    preferredPort,
    writePortFiles: process.env.OMP_VIBE_WRITE_PORT_FILES === '1',
  });
}
