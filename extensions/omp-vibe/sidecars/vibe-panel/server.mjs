// OMP Vibe Mode Panel Standalone HTTP Server (launched via start.cmd or direct `node server.mjs`)

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, startStandaloneServer } from './panel-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const rawPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
const parsedPort = rawPort !== undefined && rawPort !== '' ? Number.parseInt(rawPort, 10) : DEFAULT_PORT;
const preferredPort = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : DEFAULT_PORT;

startStandaloneServer({
  hereDir: HERE,
  preferredPort,
  writePortFiles: process.env.OMP_VIBE_NO_PORT_FILES !== '1',
});
