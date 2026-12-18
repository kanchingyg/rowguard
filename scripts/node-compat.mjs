#!/usr/bin/env node
/**
 * Node >=22 smoke: breaker trip, node:sqlite open, dist/cli.js syntax + demo run.
 * Run after `bun run build`.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const minPath = join(root, "dist", "breaker.min.js");
const cliPath = join(root, "dist", "cli.js");

if (!existsSync(minPath) || !existsSync(cliPath)) {
  console.error("FAIL: run bun run build first");
  process.exit(1);
}

const raw = readFileSync(minPath);
const gz = gzipSync(raw);
if (gz.length >= 2048) {
  console.error(`FAIL: breaker gzip ${gz.length} >= 2048`);
  process.exit(1);
}

const shebang = readFileSync(cliPath, "utf8").split("\n")[0] ?? "";
if (shebang !== "#!/usr/bin/env node") {
  console.error(`FAIL: cli shebang is ${JSON.stringify(shebang)}`);
  process.exit(1);
}

const check = spawnSync(process.execPath, ["--check", cliPath], { encoding: "utf8" });
if (check.status !== 0) {
  console.error(check.stderr || check.stdout);
  process.exit(1);
}

// The published bin says `node`: run it, not only parse it.
const demo = spawnSync(process.execPath, [cliPath, "demo", "--rows", "2000"], { encoding: "utf8" });
if (demo.status !== 0 || !demo.stdout.includes("OK — index cut measured rows_read by >99%")) {
  console.error("FAIL: node dist/cli.js demo");
  console.error(demo.stderr || demo.stdout);
  process.exit(1);
}

const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY)");
db.prepare("INSERT INTO t DEFAULT VALUES").run();
const row = db.prepare("SELECT COUNT(*) AS c FROM t").get();
if (!row || row.c !== 1) {
  console.error("FAIL: node:sqlite smoke");
  process.exit(1);
}
db.close();

const mod = await import(pathToFileURL(minPath).href);
const { createRowGuard, RowGuardTripError } = mod;

const stmt = {
  bind() {
    return this;
  },
  async run() {
    return { success: true, meta: { rows_read: 50 }, results: [{ id: 1 }] };
  },
  async all() {
    return this.run();
  },
  async first() {
    return { id: 1 };
  },
  async raw() {
    return [[1]];
  },
};

const fakeDb = {
  prepare() {
    return stmt;
  },
  async batch(statements) {
    return Promise.all(statements.map((s) => s.run()));
  },
};

const rg = createRowGuard({ maxRowsPerQuery: 10 });
const wrapped = rg.wrapD1(fakeDb);
let threw = false;
try {
  await wrapped.prepare("SELECT 1").all();
} catch (e) {
  threw = e instanceof RowGuardTripError;
}
if (!threw) {
  console.error("FAIL: expected RowGuardTripError");
  process.exit(1);
}

console.log(
  `node-compat ok (node ${process.versions.node}, breaker gzip ${gz.length} B)`,
);
