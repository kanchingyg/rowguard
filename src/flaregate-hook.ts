/**
 * Clean plugin hook for flaregate (infected-file test gate).
 *
 * flaregate calls this to learn which rowguard files, when changed, must
 * re-run which verification commands — no MCP, no agent wrapper.
 */

export interface FlaregateInfectedRule {
  /** Path regex relative to repo root (always `/`-normalized). */
  match: RegExp;
  /** Extra files pulled into the infected set when `match` hits. */
  infects: string[];
}

export interface FlaregateHook {
  name: "rowguard";
  version: string;
  /** Map changed paths → infected test targets. */
  infectedFiles(changedPaths: string[]): string[];
  /** Commands the gate should run for this package. */
  testCommands(): string[];
  rules: FlaregateInfectedRule[];
}

const RULES: FlaregateInfectedRule[] = [
  {
    match: /^src\/breaker\.ts$/,
    infects: [
      "src/breaker.ts",
      "test/breaker.test.ts",
      "test/breaker-size.test.ts",
      "test/engineer2.test.ts",
      "test/miniflare.test.ts",
      "test/pass2.test.ts",
      "test/redteam.test.ts",
    ],
  },
  {
    match: /^src\/(xray|index-synth|pricing)\.ts$/,
    infects: [
      "src/xray.ts",
      "src/index-synth.ts",
      "src/pricing.ts",
      "test/cli-demo.test.ts",
      "test/engineer2.test.ts",
      "test/index-synth.test.ts",
      "test/lower-bound.test.ts",
      "test/pass2.test.ts",
      "test/pass3.test.ts",
      "test/pass3b.test.ts",
      "test/pricing.test.ts",
      "test/redteam.test.ts",
      "test/watch.test.ts",
      "test/xray.test.ts",
      "test/watch-xray.test.ts",
    ],
  },
  {
    match: /^src\/watch\.ts$/,
    infects: [
      "src/watch.ts",
      "test/cli-demo.test.ts",
      "test/engineer2.test.ts",
      "test/lower-bound.test.ts",
      "test/pass2.test.ts",
      "test/pass3.test.ts",
      "test/redteam.test.ts",
      "test/watch.test.ts",
      "test/watch-xray.test.ts",
    ],
  },
  {
    match: /^src\/watch-xray\.ts$/,
    infects: [
      "src/watch-xray.ts",
      "test/cli-demo.test.ts",
      "test/engineer2.test.ts",
      "test/lower-bound.test.ts",
      "test/pass2.test.ts",
      "test/pass3.test.ts",
      "test/redteam.test.ts",
      "test/watch-xray.test.ts",
      "test/watch.test.ts",
    ],
  },
  {
    match: /^src\/sqlite\.ts$/,
    infects: [
      "src/sqlite.ts",
      "test/cli-demo.test.ts",
      "test/engineer2.test.ts",
      "test/index-synth.test.ts",
      "test/lower-bound.test.ts",
      "test/pass2.test.ts",
      "test/pass3.test.ts",
      "test/pass3b.test.ts",
      "test/redteam.test.ts",
      "test/watch.test.ts",
      "test/xray.test.ts",
      "test/watch-xray.test.ts",
    ],
  },
  {
    match: /^src\/cli\.ts$/,
    infects: [
      "src/cli.ts",
      "test/cli-demo.test.ts",
      "test/lower-bound.test.ts",
      "test/pass2.test.ts",
      "test/pass3.test.ts",
      "test/redteam.test.ts",
      "test/watch.test.ts",
      "test/watch-xray.test.ts",
    ],
  },
  {
    match: /^src\/flaregate-hook\.ts$/,
    infects: [
      "src/flaregate-hook.ts",
      "test/engineer2.test.ts",
      "test/flaregate-hook.test.ts",
      "test/redteam.test.ts",
    ],
  },
  {
    match: /^src\/index\.ts$/,
    infects: [
      "src/index.ts",
      "test/breaker.test.ts",
      "test/breaker-size.test.ts",
      "test/cli-demo.test.ts",
      "test/engineer2.test.ts",
      "test/flaregate-hook.test.ts",
      "test/index-synth.test.ts",
      "test/pass2.test.ts",
      "test/pricing.test.ts",
      "test/redteam.test.ts",
      "test/xray.test.ts",
    ],
  },
  {
    match:
      /^(package\.json|tsconfig\.json|tsconfig\.build\.json|jsr\.json|scripts\/build\.ts)$/,
    infects: ["scripts/build.ts", "test/breaker-size.test.ts", "test/redteam.test.ts"],
  },
];

export const flaregateHook: FlaregateHook = {
  name: "rowguard",
  version: "0.1.0",
  rules: RULES,
  infectedFiles(changedPaths: string[]): string[] {
    const out = new Set<string>();
    for (const path of changedPaths) {
      const normalized = path.replace(/\\/g, "/");
      for (const rule of RULES) {
        if (rule.match.test(normalized)) {
          for (const f of rule.infects) out.add(f);
        }
      }
    }
    return [...out].sort();
  },
  testCommands(): string[] {
    return ["bun run typecheck", "bun run test", "bun run build"];
  },
};

export default flaregateHook;
