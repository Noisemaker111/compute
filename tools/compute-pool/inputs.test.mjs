import "./test-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { parseRunArgs } from "../compute.mjs";
import { premise } from "../premise.mjs";
import { formatWhy } from "./decisions.mjs";
import { inputHost, readInputs, receiver, syncInputs } from "./inputs.mjs";

const sha = data => createHash("sha256").update(data).digest("hex");
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pinned inputs "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const list = path.join(dir, "manifest.json");
  const save = rows => { writeFileSync(list, JSON.stringify(rows)); return readInputs(list); };
  return { dir, save };
}

test("input jobs only use direct SSH routes, even when an elastic machine has capacity", () => {
  const args = parseRunArgs(["--inputs", "manifest.json", "--need", "ram=8", "--", "run"]);
  assert.equal(args.need.os, "linux");
  assert.equal(args.need.ramGb, 8);
  assert.ok(args.noPaid && args.cloud);
  for (const flags of [["--here"],["--node","untrusted"],["--need","os=windows"],["--gpu"],["--until-port","4040"]])
    assert.throws(() => parseRunArgs(["--inputs","map",...flags,"--","test"]), /--inputs/);
  for (const kind of ["boat","gcp","colab","local"]) assert.equal(inputHost({ kind, ssh:"any" }), false);
  assert.equal(inputHost({kind:"fleet"}),false);
  assert.ok(inputHost({kind:"fleet",ssh:"owner"}) && inputHost({kind:"ssh",ssh:"owner"}));
});

test("why reports cached files and upload time without double-counting the transfer", () => {
  const report = formatWhy({ cmd:"test", ms:2500, timing:{runMs:500}, inputs:{files:604,sent:1,bytes:1234,ms:2000} }).join("\n");
  assert.match(report,/603\/604 cached, sent 1234 bytes in 2.0 s/);
  assert.doesNotMatch(report,/other /);
});

test("missing inputs, directories and unpinned files fail before transfer", t => {
  const {save} = fixture(t);
  assert.throws(() => save([]), /non-empty/);
  assert.throws(() => save([{path:"."}]), /SHA-256/);
  assert.throws(() => save([{path:"absent",sha256:sha("abc")}]), /ENOENT/);
  assert.throws(() => save([{path:".",sha256:sha("")}]), /regular files/);
});

premise("cmd:python",import.meta.url).gate(test)("real receiver transfers only misses, detects corruption and rejects a bad pin", async t => {
  const {dir,save} = fixture(t);
  const transport = ["python","-c",'import os,sys; os.environ["HOME"]=os.environ["USERPROFILE"]=sys.argv[1]\n'+receiver,dir];
  const transfer = rows => syncInputs(save(rows), [], new AbortController().signal, () => {}, transport);
  const data = Buffer.alloc(2**20+77, 185);
  const pin = { path:"a b", sha256:sha(data) };
  const zero = { path:"empty", sha256:sha("") };
  writeFileSync(path.join(dir,pin.path),data);
  writeFileSync(path.join(dir,zero.path),"");
  assert.deepEqual(await transfer([pin,pin,zero]), {files:2,sent:2,bytes:data.length});
  const file = path.join(dir,".cache","compute-pool","inputs-v1",pin.sha256);
  assert.deepEqual(readFileSync(file),data);
  assert.equal((await transfer([pin,zero])).sent,0);
  chmodSync(file,0o600);
  writeFileSync(file,Buffer.alloc(data.length));
  assert.equal((await transfer([pin,zero])).sent,1);
  assert.deepEqual(readFileSync(file),data);
  const wrong = sha("other");
  await assert.rejects(transfer([{...pin,sha256:wrong}]),/changed input|does not match/);
  assert.equal(existsSync(path.join(path.dirname(file),wrong)),false);
});
