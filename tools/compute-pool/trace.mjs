// COMPUTE_TRACE=1: named phase times for one CLI run, printed as one stderr line at exit, plus what still holds the
// event loop then (process.getActiveResourcesInfo()). Times are ms since the process started (performance.now()), so
// the first mark shows how long loading the modules took. Off, mark() is one boolean check.
export const traceOn = Boolean(process.env.COMPUTE_TRACE);
const marks = [];

/** Record that the named phase ended now. */
export function mark(name) {
  if (traceOn) marks.push([name, performance.now()]);
}

/** The trace line: `trace: main 112 | receipt 731 (+619) | ... | holds: TTYWrap x2`, or null when tracing is off. */
export function traceLine({ marks: ms = marks, resources = process.getActiveResourcesInfo?.() ?? [] } = {}) {
  if (!traceOn && ms === marks) return null;
  let prev = 0;
  const parts = ms.map(([name, t]) => {
    const s = `${name} ${Math.round(t)}${prev ? ` (+${Math.round(t - prev)})` : ""}`;
    prev = t;
    return s;
  });
  const counts = new Map();
  for (const r of resources) counts.set(r, (counts.get(r) ?? 0) + 1);
  const holds = [...counts].map(([r, n]) => (n > 1 ? `${r} x${n}` : r)).join(", ") || "nothing";
  return `trace: ${parts.join(" | ")} | holds: ${holds}`;
}
