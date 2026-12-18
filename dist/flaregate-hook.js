// @bun
// src/flaregate-hook.ts
var RULES = [
  {
    match: /^src\/breaker\.ts$/,
    infects: [
      "src/breaker.ts",
      "test/breaker.test.ts",
      "test/breaker-size.test.ts",
      "test/redteam.test.ts",
      "test/pass2.test.ts"
    ]
  },
  {
    match: /^src\/(xray|index-synth|pricing)\.ts$/,
    infects: [
      "src/xray.ts",
      "src/index-synth.ts",
      "src/pricing.ts",
      "test/xray.test.ts",
      "test/index-synth.test.ts",
      "test/pricing.test.ts",
      "test/redteam.test.ts",
      "test/pass2.test.ts"
    ]
  },
  {
    match: /^src\/sqlite\.ts$/,
    infects: [
      "src/sqlite.ts",
      "test/xray.test.ts",
      "test/index-synth.test.ts",
      "test/cli-demo.test.ts",
      "test/redteam.test.ts"
    ]
  },
  {
    match: /^src\/cli\.ts$/,
    infects: ["src/cli.ts", "test/cli-demo.test.ts", "test/redteam.test.ts", "test/pass2.test.ts"]
  },
  {
    match: /^src\/flaregate-hook\.ts$/,
    infects: ["src/flaregate-hook.ts", "test/flaregate-hook.test.ts", "test/redteam.test.ts"]
  },
  {
    match: /^src\/index\.ts$/,
    infects: [
      "src/index.ts",
      "test/breaker.test.ts",
      "test/breaker-size.test.ts",
      "test/xray.test.ts",
      "test/index-synth.test.ts",
      "test/pricing.test.ts",
      "test/cli-demo.test.ts",
      "test/redteam.test.ts",
      "test/pass2.test.ts",
      "test/flaregate-hook.test.ts"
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

//# debugId=FBD18B56843001CF64756E2164756E21
