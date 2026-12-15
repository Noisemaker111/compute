// A compute client killed with no handler running (orphan.test.mjs): one job over a local bash standing in for ssh,
// with an endHost that leaves a file behind, and nothing of its own that ever ends it. Prints "started" once the job runs.
// argv: <bash> <dir> (dir: "/"-separated, as that bash sees it)
import { remoteScript, runOverSsh } from "../remote.mjs";

const [bash, dir] = process.argv.slice(2);
const id = `cj-orphan${process.pid}`;
const script = remoteScript({
  id,
  nonce: "n1",
  tarBytes: 0,
  // Finishes on its own a moment after its client is killed: the job outlives its connection, then the place ends.
  cmd: `echo $$ > ${dir}/job.pid; mkfifo ${dir}/go; echo started; read -r _ < ${dir}/go; echo finished > ${dir}/finished`,
  // Written whole, then renamed: the test reads it the moment it appears (2026-12-14: read empty under load).
  endHost: `echo ended > ${dir}/ended.tmp && mv ${dir}/ended.tmp ${dir}/ended`,
  base: `${dir}/jobs`,
  cache: `${dir}/cache`,
});
await runOverSsh({
  id,
  sshArgs: [],
  script: `command -v setsid >/dev/null || setsid() { exec "$@"; }\n${script}`,
  transport: [bash, "-c"],
  out: (l) => l === "started" && process.stdout.write("started\n"),
  err: () => {},
});
