import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_GZIP = 2048;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIN_PATH = join(ROOT, "dist", "breaker.min.js");
const SRC_BREAKER = join(ROOT, "src", "breaker.ts");

describe("breaker size budget", () => {
  test("minified+gzipped breaker stays strictly under 2 KB", async () => {
    // #8 — fileURLToPath + join (not URL.pathname) for Windows-safe paths.
    if (!existsSync(MIN_PATH)) {
      const build = await Bun.build({
        entrypoints: [SRC_BREAKER],
        minify: true,
        target: "browser",
        format: "esm",
      });
      expect(build.success).toBe(true);
      const artifact = build.outputs[0];
      expect(artifact).toBeDefined();
      const bytes = await artifact!.arrayBuffer();
      const gz = gzipSync(Buffer.from(bytes));
      expect(gz.length).toBeLessThan(MAX_GZIP);
      return;
    }

    const bytes = await Bun.file(MIN_PATH).arrayBuffer();
    const gz = gzipSync(Buffer.from(bytes));
    expect(gz.length).toBeLessThan(MAX_GZIP);
  });

  test("breaker source has zero imports", async () => {
    const src = await Bun.file(SRC_BREAKER).text();
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/from\s+["']/);
  });
});
