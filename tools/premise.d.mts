// Types for premise.mjs, so TypeScript tests (compute-fleet, tools/*.test.ts) import it checked.
export declare const GIT_BASH: string;
export interface Premise {
  text: string;
  file: string;
  holds: boolean;
  missing: string[];
  /** The test (or describe) function itself where the premise holds; elsewhere a stand-in that skips and reports "not run". */
  gate<F extends (name: string, ...rest: any[]) => any>(fn: F & { skip: F }): F;
}
export declare function parsePremise(text: string): string[];
export declare function needFor(words: string[], accepts?: (w: string) => boolean): unknown;
export declare function premise(text: string, where: string): Premise;
export declare function reportNotRun(r: { file: string; name: string; premise: string; missing: string[] }): void;
export declare function parseNotRun(text: string): unknown[];
