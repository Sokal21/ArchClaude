/**
 * Minimal static file server shared by the TV display and the Player UI.
 *
 * Only serves regular files inside `publicDir`: no path traversal, query
 * strings ignored, directories map to their index.html, and a read error
 * returns 500 instead of crashing the process.
 */

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, extname, resolve, sep } from "node:path";
import { networkInterfaces } from "node:os";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

/** Maps a request URL to a file path inside root, or null if it escapes. */
export function resolveRequestPath(root, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(url ?? "/", "http://x").pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0")) return null;
  const full = resolve(root, "." + pathname);
  if (full !== root && !full.startsWith(root + sep)) return null;
  return full;
}

export function serveStatic({ publicDir, port, name }) {
  const root = resolve(publicDir);

  const server = createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    let file = resolveRequestPath(root, req.url);
    if (!file) {
      res.writeHead(404).end("Not found");
      return;
    }
    try {
      let info = await stat(file).catch(() => null);
      if (info?.isDirectory()) {
        file = join(file, "index.html");
        info = await stat(file).catch(() => null);
      }
      if (!info?.isFile()) {
        res.writeHead(404).end("Not found");
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(500).end("Server error");
    }
  });

  server.listen(port, () => {
    const lan = lanAddresses().map((ip) => `http://${ip}:${port}`);
    console.log(`${name}: http://localhost:${port}${lan.length ? `  (LAN: ${lan.join(", ")})` : ""}`);
  });
  return server;
}

export function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
}
