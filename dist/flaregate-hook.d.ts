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
export declare const flaregateHook: FlaregateHook;
export default flaregateHook;
//# sourceMappingURL=flaregate-hook.d.ts.map