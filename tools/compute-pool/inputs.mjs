// Explicit, hash-pinned job inputs. Only the two ends know filesystem paths.
// The remote sees digests and sizes, never the local paths or manifest.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { assertCloudAllowed } from "./state-dir.mjs";
import { shQuote } from "./remote.mjs";

export function readInputs(file) {
  const rows = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(rows) || !rows.length) throw Error("--inputs needs a non-empty JSON array of {path, sha256}");
  const files = new Map();
  for (const row of rows) {
    if (!row || typeof row.path !== "string" || !row.path || typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256))
      throw Error("--inputs: invalid file path or SHA-256");
    const src = path.resolve(path.dirname(file), row.path);
    const stat = lstatSync(src);
    if (!stat.isFile()) throw Error("--inputs: only regular files are supported");
    files.set(row.sha256, { src, size: stat.size, sha256: row.sha256 });
  }
  return files;
}

export function inputHost(c) {
  return Boolean(c.ssh) && (c.kind === "ssh" || c.kind === "fleet");
}

// Use a single handshake even with hundreds of files. Commit a file only
// after the complete stream matches its key. Concurrent writers are equivalent.
export const receiver = String.raw`
import hashlib,json,os,pathlib,shutil,sys,tempfile,time
os.umask(0o077)
root=pathlib.Path.home()/".cache"/"compute-pool"/"inputs-v1"
root.mkdir(parents=True,exist_ok=True)
def valid(f, size):
    if f.is_symlink() or not f.is_file() or f.stat().st_size!=size: return False
    h=hashlib.sha256()
    with f.open("rb") as r:
        for b in iter(lambda:r.read(1048576),b""): h.update(b)
    return h.hexdigest()==f.name
stream=sys.stdin.buffer
items=json.loads(stream.readline())
missing={}
for digest,size in items.items():
    if len(digest)!=64 or any(c not in "0123456789abcdef" for c in digest): raise ValueError("invalid input key")
    dest=root/digest
    if valid(dest,size): os.utime(dest, None)
    else: missing[digest]=size
cutoff=time.time()-14*86400
for old in root.iterdir():
    if old.name in items or len(old.name)!=64 or any(c not in "0123456789abcdef" for c in old.name): continue
    try:
        if old.is_file() and not old.is_symlink() and old.stat().st_mtime < cutoff: old.unlink()
    except FileNotFoundError: pass
if sum(missing.values()) > shutil.disk_usage(root).free - 2*1024**3: raise OSError("insufficient free input storage")
print(json.dumps(list(missing)),flush=True)
for digest,left in missing.items():
    h=hashlib.sha256()
    with tempfile.NamedTemporaryFile(dir=root,delete=False) as out:
        try:
            while left:
                data=stream.read(min(1048576,left))
                if not data: raise EOFError("incomplete job input")
                out.write(data); h.update(data); left-=len(data)
            if h.hexdigest()!=digest: raise ValueError("job input does not match SHA-256: "+digest)
            out.close()
            os.chmod(out.name,0o400)
            os.replace(out.name,root/digest)
        finally:
            if os.path.exists(out.name): os.unlink(out.name)
print("ready",flush=True)
`;

export async function syncInputs(files, sshArgs, signal, log, transport) {
  if (!transport) assertCloudAllowed("ssh", sshArgs.join(" "));
  const [bin, ...args] = transport ?? ["ssh", ...sshArgs, "nice -n 10 python3 -c " + shQuote(receiver)];
  const child = spawn(bin, args, { windowsHide: true, signal, stdio: ["pipe", "pipe", "pipe"] });
  const done = once(child, "close").then(([code]) => code, () => -1);
  let errors = "";
  child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-500); });
  child.stdin.on("error", () => {}); // pipeline or the SSH exit reports the error
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    child.stdin.write(JSON.stringify(Object.fromEntries([...files].map(([key, f]) => [key, f.size]))) + "\n");
    const first = await lines.next();
    if (first.done) throw Error("input receiver exited before handshake");
    const missing = JSON.parse(first.value);
    if (!Array.isArray(missing) || new Set(missing).size !== missing.length || missing.some(k => !files.has(k)))
      throw Error("invalid input request");
    const bytes = missing.reduce((n, k) => n + files.get(k).size, 0);
    log('inputs: ' + (files.size - missing.length) + '/' + files.size + ' cached, sending ' + bytes + ' bytes');
    async function* chunks() {
      for (const key of missing) {
        const { src, size } = files.get(key);
        const hash = createHash("sha256");
        let n = 0;
        for await (const chunk of createReadStream(src, { signal })) {
          n += chunk.length;
          hash.update(chunk);
          yield chunk;
        }
        if (n !== size || hash.digest("hex") !== key) throw Error("changed input " + key);
      }
    }
    await pipeline(chunks(), child.stdin, { signal });
    if ((await lines.next()).value !== "ready" || await done !== 0) throw Error("input sync failed");
    return { files: files.size, sent: missing.length, bytes };
  } catch (error) {
    child.kill();
    await done;
    throw Error(error.message + (errors ? ": " + errors.trim() : ""));
  }
}
