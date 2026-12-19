import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { flaregateHook } from "../src/flaregate-hook.ts";

const ROOT = join(import.meta.dir, "..");

/** Every src/ file a test reaches: direct imports, CLI paths, then transitively. */
function reachedSources(file: string, seen = new Set<string>()): Set<string> {
  const text = readFileSync(join(ROOT, file), "utf8");
  for (const m of text.matchAll(/(?:from |import\()"\.\/([\w-]+\.ts)"|\.\.\/src\/([\w-]+\.ts)/g)) {
    const source = `src/${m[1] ?? m[2]}`;
    if (seen.has(source)) continue;
    seen.add(source);
    reachedSources(source, seen);
  }
  return seen;
}

describe("flaregateHook", () => {
  test("infects breaker tests when breaker.ts changes", () => {
    const infected = flaregateHook.infectedFiles(["src/breaker.ts"]);
    expect(infected).toContain("src/breaker.ts");
    expect(infected).toContain("test/breaker-size.test.ts");
  });

  test("normalizes Windows paths", () => {
    const infected = flaregateHook.infectedFiles(["src\\cli.ts"]);
    expect(infected).toContain("src/cli.ts");
  });

  test("reports the package version", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    const jsr = JSON.parse(readFileSync(join(ROOT, "jsr.json"), "utf8")) as { version: string };
    expect(flaregateHook.version).toBe(pkg.version);
    expect(jsr.version).toBe(pkg.version);
  });

  test("exposes verification commands", () => {
    expect(flaregateHook.testCommands()).toContain("bun run test");
  });

  // #14 / RT#10 / Engineer2 #4 — pricing, sqlite, flaregate-hook, index, jsr, redteam.
  test("infects pricing / sqlite / flaregate / index / tsconfig.build mappings", () => {
    expect(flaregateHook.infectedFiles(["src/pricing.ts"])).toContain("test/pricing.test.ts");
    expect(flaregateHook.infectedFiles(["src/pricing.ts"])).toContain("test/redteam.test.ts");
    expect(flaregateHook.infectedFiles(["src/sqlite.ts"])).toContain("src/sqlite.ts");
    expect(flaregateHook.infectedFiles(["src/flaregate-hook.ts"])).toContain(
      "test/flaregate-hook.test.ts",
    );
    expect(flaregateHook.infectedFiles(["src/index.ts"])).toContain("test/index-synth.test.ts");
    expect(flaregateHook.infectedFiles(["tsconfig.build.json"])).toContain("scripts/build.ts");
    expect(flaregateHook.infectedFiles(["jsr.json"])).toContain("test/breaker-size.test.ts");
  });

  test("every test that reaches a source file is infected by it", () => {
    const tests = readdirSync(join(ROOT, "test")).map((name) => `test/${name}`);
    const missing: string[] = [];
    for (const test of tests) {
      for (const source of reachedSources(test)) {
        if (!flaregateHook.infectedFiles([source]).includes(test)) missing.push(`${source} -> ${test}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

test("testCommands build before the tests that load dist/", () => {
  const cmds = flaregateHook.testCommands();
  expect(cmds.indexOf("bun run build")).toBeLessThan(cmds.indexOf("bun run test"));
});
