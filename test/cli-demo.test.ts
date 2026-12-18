import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const cli = `${import.meta.dir}/../src/cli.ts`;

describe("cli demo", () => {
  test("demo proves >99% rows_read drop on 20k rows", async () => {
    const result = await $`bun run ${cli} demo --rows 20000`.quiet();
    const text = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode).toBe(0);
    expect(text).toContain("SCAN");
    expect(text).toContain("CREATE INDEX");
    expect(text).toContain("measured rows_read");
    expect(text).toContain("est_usd");
    expect(text).toMatch(/rows_read reduction: (?:9\d|100)\.\d+%/);
    expect(text).toMatch(/result_rows:\s+[1-9]/);
    expect(text).toContain("OK — index cut measured rows_read by >99%");
  }, 60_000);

  // #12 — invalid --rows exits non-zero; --key=value works.
  test("demo --rows abc exits non-zero", async () => {
    const result = await $`bun run ${cli} demo --rows abc`.nothrow().quiet();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString() + result.stdout.toString()).toMatch(/positive integer/);
  });

  test("demo --rows=5000 --user-id=7 works", async () => {
    const result = await $`bun run ${cli} demo --rows=5000 --user-id=7`.quiet();
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("OK — index cut measured rows_read by >99%");
  }, 60_000);

  // #6 / #7 / #8-adjacent — xray opens readonly and rejects mutating SQL.
  test("xray rejects mutating SQL on readonly db", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rowguard-"));
    const dbPath = join(dir, "t.sqlite");
    try {
      const seed = new Database(dbPath);
      seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t DEFAULT VALUES;");
      seed.close();
      const result =
        await $`bun run ${cli} xray --db ${dbPath} --sql ${"DELETE FROM t"}`.nothrow().quiet();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString() + result.stdout.toString()).toMatch(/SELECT\/WITH\/VALUES/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("unknown flags and stray arguments exit 1 instead of skipping a gate", async () => {
    for (const args of [["--fail-on-scna"], ["--fail-on-scan=false"], ["--max-rows="], ["extra"]]) {
      const result = await $`bun run ${cli} xray --db x.sqlite --sql ${"SELECT 1"} ${args}`.nothrow().quiet();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toMatch(/unknown flag|does not take a value|missing value|unexpected argument/);
    }
  });
});
