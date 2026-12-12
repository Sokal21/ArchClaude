/**
 * Serves public/ for the TV Display on port 3200.
 *
 * Usage: node server.js [--port 3200]
 */

import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "../../scripts/lib/serve-static.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const portIdx = process.argv.indexOf("--port");
const port = portIdx !== -1 && process.argv[portIdx + 1] ? parseInt(process.argv[portIdx + 1], 10) : 3200;

const hubIdx = process.argv.indexOf("--hub-port");
const hubPort = hubIdx !== -1 ? parseInt(process.argv[hubIdx + 1], 10) : 3100;

serveStatic({ publicDir: join(__dirname, "public"), port, hubPort, name: "TV Display", tts: true });
