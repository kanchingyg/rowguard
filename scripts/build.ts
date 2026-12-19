#!/usr/bin/env bun
/**
 * Build dist/: type declarations via tsc, JS via bun, minified breaker for size budget.
 */

import { gzipSync } from "node:zlib";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { $ } from "bun";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(ROOT, "dist");
const MAX_BREAKER_GZIP = 2048;

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

console.log("tsc (declarations)…");
await $`bunx tsc -p ${join(ROOT, "tsconfig.build.json")}`;

console.log("bun build (library + cli + flaregate)…");
const libBuild = await Bun.build({
  entrypoints: [
    join(ROOT, "src/index.ts"),
    join(ROOT, "src/cli.ts"),
    join(ROOT, "src/flaregate-hook.ts"),
  ],
  outdir: DIST,
  target: "bun",
  format: "esm",
  sourcemap: "external",
  splitting: false,
  minify: false,
});

if (!libBuild.success) {
  console.error(libBuild.logs);
  process.exit(1);
}

console.log("bun build (Workers-safe watch)…");
const watchBuild = await Bun.build({
  entrypoints: [join(ROOT, "src/watch.ts")],
  outdir: DIST,
  target: "browser",
  format: "esm",
  naming: "watch.js",
});

if (!watchBuild.success) {
  console.error(watchBuild.logs);
  process.exit(1);
}

console.log("bun build (breaker minify)…");
const breakerBuild = await Bun.build({
  entrypoints: [join(ROOT, "src/breaker.ts")],
  outdir: DIST,
  target: "browser",
  format: "esm",
  minify: true,
  naming: "breaker.min.js",
});

if (!breakerBuild.success) {
  console.error(breakerBuild.logs);
  process.exit(1);
}

const minFile = Bun.file(join(DIST, "breaker.min.js"));
const minBytes = await minFile.arrayBuffer();
const gz = gzipSync(Buffer.from(minBytes));
console.log(
  `breaker.min.js: ${minBytes.byteLength} bytes raw, ${gz.length} bytes gzip (budget < ${MAX_BREAKER_GZIP})`,
);

if (gz.length >= MAX_BREAKER_GZIP) {
  console.error(`FAIL: breaker gzip ${gz.length} >= ${MAX_BREAKER_GZIP}`);
  process.exit(1);
}

const cliPath = join(DIST, "cli.js");
const cli = await Bun.file(cliPath).text();
const body = cli.replace(/^#!.*\r?\n/, "");
await Bun.write(cliPath, `#!/usr/bin/env node\n${body}`);

console.log("build ok");
