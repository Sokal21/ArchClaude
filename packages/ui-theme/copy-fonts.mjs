// Copies the Latin subsets of the theme fonts next to theme.css, so the
// screens work on a LAN without internet (phones at the table).
import { cpSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const out = join(here, "fonts");
mkdirSync(out, { recursive: true });

const files = {
  "@fontsource-variable/alegreya": [
    "alegreya-latin-wght-normal.woff2", "alegreya-latin-ext-wght-normal.woff2",
    "alegreya-latin-wght-italic.woff2", "alegreya-latin-ext-wght-italic.woff2",
  ],
  "@fontsource-variable/grenze-gotisch": [
    "grenze-gotisch-latin-wght-normal.woff2", "grenze-gotisch-latin-ext-wght-normal.woff2",
  ],
};
for (const [pkg, names] of Object.entries(files)) {
  const dir = join(dirname(require.resolve(`${pkg}/package.json`)), "files");
  for (const n of names) cpSync(join(dir, n), join(out, n));
}
console.log(`fonts → ${out}`);
