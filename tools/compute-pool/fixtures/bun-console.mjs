// Run on a private supervisor desktop. Exercise the same detached Bun parent
// and unflagged child launch that can otherwise put a console on the desktop.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { dlopen, ptr } from "bun:ffi";

const { symbols: kernel } = dlopen("kernel32.dll", {
  GetCurrentThreadId: { args: [], returns: "u32" },
  GetConsoleCP: { args: [], returns: "u32" },
  GetConsoleWindow: { args: [], returns: "ptr" },
});
const { symbols: user } = dlopen("user32.dll", {
  GetThreadDesktop: { args: ["u32"], returns: "ptr" },
  GetUserObjectInformationW: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
});
const name = Buffer.alloc(512);
const desk = user.GetThreadDesktop(kernel.GetCurrentThreadId());
assert.ok(user.GetUserObjectInformationW(desk, 2, ptr(name), name.length, ptr(new Uint32Array(1))));
assert.match(name.toString("utf16le"), /^Compute-/);

if (process.argv[2] === "worker") {
  assert.ok(kernel.GetConsoleCP(), "detached worker has no console to share");
  assert.equal(kernel.GetConsoleWindow(), null);
  const ps = `Add-Type 'using System; using System.Runtime.InteropServices; public class Win {
    [DllImport("kernel32")] public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32")] public static extern uint GetConsoleCP();
  }'; if ([Win]::GetConsoleWindow() -ne [IntPtr]::Zero -or ![Win]::GetConsoleCP()) { exit 3 }; git --version`;
  const result = Bun.spawnSync(["cmd.exe", "/d", "/c", "powershell.exe", "-NoProfile", "-EncodedCommand", // spawn-hide: ok - isolated regression probe
    Buffer.from(ps, "utf16le").toString("base64")], { stdout: "pipe", stderr: "pipe" });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  assert.match(result.stdout.toString(), /git version/);
  console.log("windowless");
} else {
  const child = spawn(process.execPath, [import.meta.path, "worker"], {
    detached: true, windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  child.stdout.on("data", chunk => output += chunk);
  const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
  assert.equal(code, 0);
  assert.equal(output.trim(), "windowless");
  console.log(output.trim());
}
