// One long test file split across processes, so `node --test --test-concurrency` runs its parts side by side: the body
// lives in <name>.tests.mjs and takes `test` from here; each stub <name>-<k>of<n>.test.mjs only imports the body, and
// keeps every n-th top-level test (k-th of n, in registration order). The body run on its own runs every test.
// 2026-12-21: compute.test.mjs ran 27 s of tests one after another, remote.test.mjs 22 s and live.test.mjs 16 s, on a
// door seat where the whole node suite took 36 s (and the door's worst case 58.1 s of its 60 s budget).
import path from "node:path";
import nodeTest from "node:test";

const m = /-(\d+)of(\d+)\.test\.mjs$/.exec(path.basename(process.argv[1] ?? ""));
const [k, n] = m ? [Number(m[1]), Number(m[2])] : [1, 1];
let i = 0;
/** True when the next top-level test is this part's (and counts it). */
const mine = () => i++ % n === k - 1;

function partTest(...args) {
  return mine() ? nodeTest(...args) : undefined;
}
Object.assign(partTest, nodeTest); // hooks (before, after, ...), mock, describe: shared by every part
for (const key of ["skip", "todo", "only"]) partTest[key] = (...args) => (mine() ? nodeTest[key](...args) : undefined);
/** For premise gates (premise.mjs): claim the next test before reporting it not run, then skip it uncounted. */
partTest.mine = mine;
partTest.unsplit = nodeTest;
export default partTest;
export const part = { k, n };
