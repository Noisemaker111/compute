import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { execFileSync } from "node:child_process";

// Direct Vitest runs on fresh workers bypass package lifecycle scripts.
if (process.env.VITEST) {
  // Tests assert local clock text ("3:38 PM"): one zone everywhere, so a UTC runner reads what the owner's PC reads.
  process.env.TZ = "America/New_York";
  execFileSync(process.execPath, ["scripts/bundle-agent.mjs"], { cwd: import.meta.dirname, stdio: "inherit" });
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/ws": {
        target: "ws://127.0.0.1:8787",
        ws: true,
      },
    },
  },
});
