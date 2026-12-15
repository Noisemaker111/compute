// A compute run that owns one remote job (owner-watch.test.mjs): it holds the job on a compute-daemon (port, or "-"
// for none), then runs it over a local bash standing in for ssh, and never ends on its own. Prints "id <id>", then
// "started" once the job runs. The job writes o.txt and, with a go fifo, finishes once the test writes to it.
// argv: <bash> <dir ("/"-separated, as that bash sees it)> <port|-> [<upload url> <upload token>] [go]
import { holdOwnership } from "../owner-watch.mjs";
import { remoteScript, runOverSsh } from "../remote.mjs";

const [bash, dir, port, upUrl, upTok, mode] = process.argv.slice(2);
const id = `cj-own${process.pid}`;
const nonce = "0123abcd";
const cache = `${dir}/cache`;
const wait = mode === "go" ? `mkfifo ${dir}/go; read -r _ < ${dir}/go; echo finished` : "exec tail -f /dev/null";
const script = remoteScript({
  id,
  nonce,
  tarBytes: 0,
  cmd: `echo $$ > ${dir}/job.pid; echo started; echo e1 >&2; echo o > o.txt; ${wait}`,
  outs: ["o.txt"],
  base: `${dir}/jobs`,
  cache,
  ...(mode === "go" && { endHost: `echo ended > ${dir}/ended.tmp && mv ${dir}/ended.tmp ${dir}/ended` }),
  // The test can't know the id up front: PLACEHOLDER in the url is this job's id.
  ...(upUrl && upUrl !== "-" && { upload: { url: upUrl.replace("PLACEHOLDER", id), token: upTok } }),
});
if (port !== "-") {
  const h = await holdOwnership({ id, nonce, cache, place: { kind: "test" }, label: "owner-client" }, { port: Number(port) });
  if (!h.held) {
    process.stdout.write(`nohold ${h.why}\n`);
    process.exit(3);
  }
}
process.stdout.write(`id ${id}\n`);
await runOverSsh({
  id,
  sshArgs: [],
  script: `command -v setsid >/dev/null || setsid() { exec "$@"; }\n${script}`,
  transport: [bash, "-c"],
  mux: false,
  out: (l) => l === "started" && process.stdout.write("started\n"),
  err: () => {},
});
