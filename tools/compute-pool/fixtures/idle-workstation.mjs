// Only imported by the task CLI test process. Keep the real router and job runner.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const run = childProcess.execFile;
childProcess.execFile = function (file, ...args) {
  if (path.basename(file).toLowerCase() === "pc-probe.exe") {
    return run(process.execPath, ["-e", 'console.log(JSON.stringify({games:[],heavy:[]}))'], ...args.slice(1));
  }
  return run(file, ...args);
};
syncBuiltinESMExports();
