// @bun
// src/flaregate-hook.ts
var RULES = [
  {
    match: /^src\/breaker\.ts$/,
    infects: [
      "src/breaker.ts",
      "test/breaker.test.ts",
      "test/breaker-size.test.ts",
      "test/engineer2.test.ts",
      "test/miniflare.test.ts",
      "test/pass2.test.ts",
      "test/redteam.test.ts"
    ]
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
      "test/watch-xray.test.ts"
    ]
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
      "test/watch-xray.test.ts"
    ]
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
      "test/watch.test.ts"
    ]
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
      "test/watch-xray.test.ts"
    ]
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
      "test/watch-xray.test.ts"
    ]
  },
  {
    match: /^src\/flaregate-hook\.ts$/,
    infects: [
      "src/flaregate-hook.ts",
      "test/engineer2.test.ts",
      "test/flaregate-hook.test.ts",
      "test/redteam.test.ts"
    ]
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
      "test/xray.test.ts"
    ]
  },
  {
    match: /^(package\.json|tsconfig\.json|tsconfig\.build\.json|jsr\.json|scripts\/build\.ts)$/,
    infects: ["scripts/build.ts", "test/breaker-size.test.ts", "test/redteam.test.ts"]
  }
];
var flaregateHook = {
  name: "rowguard",
  version: "0.1.0",
  rules: RULES,
  infectedFiles(changedPaths) {
    const out = new Set;
    for (const path of changedPaths) {
      const normalized = path.replace(/\\/g, "/");
      for (const rule of RULES) {
        if (rule.match.test(normalized)) {
          for (const f of rule.infects)
            out.add(f);
        }
      }
    }
    return [...out].sort();
  },
  testCommands() {
    return ["bun run typecheck", "bun run test", "bun run build"];
  }
};
var flaregate_hook_default = flaregateHook;
export {
  flaregate_hook_default as default,
  flaregateHook
};

//# debugId=AD8968ABF1201F1864756E2164756E21
