// Windows 11 24H2+. DETACHED_PROCESS drops the console, even if the launcher
// used windowsHide. Give a detached Bun worker a console with no HWND before
// its first import. Ordinary children (including native grandchildren) share
// it. Never detach from, hide or change an existing console.
if (process.platform === "win32" && process.env.COMPUTE_BUN_CONSOLE !== "off") {
  let kernel;
  try {
    const { dlopen, ptr } = require("bun:ffi");
    kernel = dlopen("kernel32.dll", {
      GetConsoleCP: { args: [], returns: "u32" },
      AllocConsoleWithOptions: { args: ["ptr", "ptr"], returns: "i32" },
    });
    if (!kernel.symbols.GetConsoleCP()) {
      // ALLOC_CONSOLE_OPTIONS = { ALLOC_CONSOLE_MODE_NO_WINDOW, TRUE, SW_HIDE }.
      const options = new Uint32Array([2, 1, 0]);
      const hr = kernel.symbols.AllocConsoleWithOptions(ptr(options), null);
      if (hr !== 0) throw new Error("Windowless console allocation failed (" + hr + ")");
    }
  } catch (error) {
    // An optional user preload must not break Bun on an older OS or with FFI disabled.
    if (process.env.COMPUTE_BUN_CONSOLE === "verify") throw error;
  } finally {
    kernel?.close();
  }
}
