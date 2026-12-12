/**
 * Minimal static file server shared by the TV display and the Player UI.
 *
 * - Only serves regular files inside `publicDir`: no path traversal, query
 *   strings ignored, directories map to their index.html, read errors give
 *   500 instead of crashing the process.
 * - Proxies `/api/*` to the combat resolver and `/ws` (WebSocket) to the event
 *   hub, so pages talk to a single origin. That matters on phones: with HTTPS
 *   (needed for voice input) the player accepts one certificate, not three.
 * - Optional HTTPS listener when a cert/key pair is given.
 */

import { createServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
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
  ".woff2": "font/woff2",
  ".webp": "image/webp",
};

/** Shared medieval theme (CSS + fonts), served at /theme/ by every UI. */
const THEME_DIR = resolve(new URL("../../packages/ui-theme", import.meta.url).pathname);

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

function proxyHttp(req, res, port, downMessage = "Combat resolver is not running (start it with pnpm play)") {
  const upstream = httpRequest(
    { host: "127.0.0.1", port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${port}` } },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: downMessage }));
  });
  req.pipe(upstream);
}

/** Pipes a WebSocket upgrade on /ws to the hub (raw TCP, so ws/wss both work). */
function proxyUpgrade(req, socket, head, port) {
  const upstream = connect(port, "127.0.0.1", () => {
    const path = req.url.replace(/^\/ws/, "") || "/";
    const headers = Object.entries(req.headers)
      .filter(([k]) => k !== "host")
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n");
    upstream.write(`GET ${path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n${headers}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

export function serveStatic({ publicDir, port, name, apiPort = 3500, hubPort = 3100, tablePort, https, tts = false }) {
  const root = resolve(publicDir);

  const handler = async (req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    // The table (seats) and new-character drafts live in the DM console; only these routes are exposed from it.
    if (tablePort && (["/api/table", "/api/table/claim", "/api/table/release"].includes(pathname) || pathname.startsWith("/api/create/") || pathname.startsWith("/api/levelup"))) {
      return proxyHttp(req, res, tablePort, "The DM console is not running");
    }
    if (tts && (pathname === "/tts" || pathname === "/tts/voices")) {
      const { handleTts } = await import("./tts.mjs");
      if (await handleTts(req, res, pathname)) return;
    }
    if (pathname.startsWith("/api/")) return proxyHttp(req, res, apiPort);

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    const fromTheme = pathname.startsWith("/theme/");
    let file = fromTheme
      ? resolveRequestPath(THEME_DIR, req.url.replace(/^\/theme/, ""))
      : resolveRequestPath(root, req.url);
    if (fromTheme && file && !/\.(css|woff2|webp)$/.test(file)) file = null;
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
        "Cache-Control": [".woff2", ".webp"].includes(extname(file)) ? "public, max-age=604800" : "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(500).end("Server error");
    }
  };

  const onUpgrade = (req, socket, head) => {
    if ((req.url ?? "").startsWith("/ws")) proxyUpgrade(req, socket, head, hubPort);
    else socket.destroy();
  };

  const lan = lanAddresses();
  const server = createServer(handler);
  server.on("upgrade", onUpgrade);
  server.listen(port, () => {
    const urls = lan.map((ip) => `http://${ip}:${port}`);
    console.log(`${name}: http://localhost:${port}${urls.length ? `  (LAN: ${urls.join(", ")})` : ""}`);
  });

  if (https) {
    const secure = createHttpsServer({ cert: https.cert, key: https.key }, handler);
    secure.on("upgrade", onUpgrade);
    secure.listen(https.port, () => {
      const urls = lan.map((ip) => `https://${ip}:${https.port}`);
      console.log(`${name} (HTTPS, for voice on phones): ${urls.join(", ") || `https://localhost:${https.port}`}`);
    });
  }
  return server;
}

export function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
}
