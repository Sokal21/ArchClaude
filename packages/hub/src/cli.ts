#!/usr/bin/env node
/** Standalone event hub: `node packages/hub/dist/cli.js [--port 3100]`. */

import { findRepoRoot } from "@archclaude/shared";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHub, getOrCreateHubToken, DEFAULT_HUB_PORT } from "./index.js";

const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const port = portIdx !== -1 ? parseInt(args[portIdx + 1], 10) : DEFAULT_HUB_PORT;
const root = findRepoRoot(dirname(fileURLToPath(import.meta.url))) ?? process.cwd();
const token = getOrCreateHubToken(root);

createHub({ port, token })
  .then((hub) => {
    console.error(`[hub] event hub listening on port ${port}`);
    const stop = () => hub.close().then(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  })
  .catch((err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`[hub] port ${port} already in use (probably the map MCP is hosting the hub). Using that one.`);
      process.exit(0);
    }
    console.error("[hub] fatal:", err);
    process.exit(1);
  });
