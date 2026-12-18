import { describe, expect, test } from "bun:test";
import { flaregateHook } from "../src/flaregate-hook.ts";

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
});
