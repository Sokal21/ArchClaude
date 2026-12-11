/**
 * Serves the Player UI on port 3400 (and HTTPS on 3443 when a certificate
 * exists in .archclaude/tls/, which `pnpm play` creates). Proxies /api to the
 * combat resolver (/api/table to the DM console) and /ws to the event hub so phones use a single origin.
 *
 * Usage: node server.js [--port 3400] [--https-port 3443] [--api-port 3500] [--hub-port 3100] [--table-port 3300]
 */

import { join, dirname } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serveStatic } from "../../scripts/lib/serve-static.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? parseInt(process.argv[i + 1], 10) : fallback;
};

const tlsDir = join(__dirname, "..", "..", ".archclaude", "tls");
const certFile = join(tlsDir, "cert.pem");
const keyFile = join(tlsDir, "key.pem");
const https = existsSync(certFile) && existsSync(keyFile)
  ? { port: arg("--https-port", 3443), cert: readFileSync(certFile), key: readFileSync(keyFile) }
  : undefined;

serveStatic({
  publicDir: join(__dirname, "public"),
  port: arg("--port", 3400),
  apiPort: arg("--api-port", 3500),
  hubPort: arg("--hub-port", 3100),
  tablePort: arg("--table-port", 3300),
  name: "Player UI",
  https,
});
