// One long Bun test file split across files, so `bun test --parallel` runs its parts side by side (fixtures/part-test.mjs
// is the same for node --test). The body lives in <name>.tests.ts and takes `test` from partTest(import.meta.url); each
// stub <name>-<k>of<n>.test.ts only imports "./<name>.tests.ts?part=<k>of<n>" and keeps every n-th test (k-th of n, in
// registration order). The query makes each stub its own instance of the body, with or without --parallel/--isolate,
// so no part's tests vanish into another's module cache. The body run on its own (no query) runs every test.
// 2026-12-21: supervise.test.ts ran 9.7 s of tests one after another; with the door's Bun files run side by side it
// set the suite's floor (11.2 s of 11.2 s on a door runner seat).
import { test as bunTest } from "bun:test";

type PartTest = typeof bunTest & { mine: () => boolean; unsplit: typeof bunTest };

export function partTest(url: string): PartTest {
  const m = /^(\d+)of(\d+)$/.exec(new URL(url).searchParams.get("part") ?? "");
  const [k, n] = m ? [Number(m[1]), Number(m[2])] : [1, 1];
  let i = 0;
  /** True when the next test is this part's (and counts it). */
  const mine = () => i++ % n === k - 1;
  const t: any = (...args: any[]) => (mine() ? (bunTest as any)(...args) : undefined);
  for (const key of ["skip", "todo", "only"]) t[key] = (...args: any[]) => (mine() ? (bunTest as any)[key](...args) : undefined);
  // For premise gates (premise.mjs): claim the next test before reporting it not run, then skip it uncounted.
  t.mine = mine;
  t.unsplit = bunTest;
  return t;
}
