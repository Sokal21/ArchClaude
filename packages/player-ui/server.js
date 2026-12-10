/**
 * Serves public/ for the Player UI on port 3400.
 *
 * Usage: node server.js [--port 3400]
 */

import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "../../scripts/lib/serve-static.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const portIdx = process.argv.indexOf("--port");
const port = portIdx !== -1 && process.argv[portIdx + 1] ? parseInt(process.argv[portIdx + 1], 10) : 3400;

serveStatic({ publicDir: join(__dirname, "public"), port, name: "Player UI" });
