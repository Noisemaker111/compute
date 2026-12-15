// Compact collapsible drawer below the fold for joining or cleanly removing a Windows/Linux machine.

import { useState } from "react";

interface PlugInBoxProps {
  hubUrl: string;
  joinToken: string;
}

export function PlugInBox({ hubUrl, joinToken }: PlugInBoxProps) {
  const [open, setOpen] = useState(false);
  const [osTab, setOsTab] = useState<"windows" | "linux">("windows");
  const [copiedWhich, setCopiedWhich] = useState<"join" | "uninstall" | null>(null);

  const fallbackOrigin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "https://compute.example.com";
  const origin = (hubUrl || fallbackOrigin).replace(/\/$/, "");
  const joinCmd =
    osTab === "windows"
      ? `$env:COMPUTE_TOKEN="${joinToken}"; irm ${origin}/install.ps1 | iex`
      : `curl -fsSL ${origin}/install.sh | COMPUTE_TOKEN="${joinToken}" bash`;

  const uninstallCmd =
    osTab === "windows"
      ? `irm ${origin}/uninstall.ps1 | iex`
      : `curl -fsSL ${origin}/uninstall.sh | bash`;

  const copy = (which: "join" | "uninstall", text: string) => {
    navigator.clipboard?.writeText(text);
    setCopiedWhich(which);
    window.setTimeout(() => setCopiedWhich((cur) => (cur === which ? null : cur)), 1800);
  };

  return (
    <section className="border-t border-[#e1e4eb] pt-2.5" aria-labelledby="plugin-heading">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-3 py-0.5 text-left cursor-pointer group"
      >
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <h2 id="plugin-heading" className="font-display text-sm font-bold text-[#14161a] group-hover:text-[#d9480f]">
            Plug in a machine
          </h2>
          <p className="text-[11px] text-[#585e6c]">
            Windows / Linux one-liner and clean uninstall
          </p>
        </div>
        <span className="text-xs font-semibold text-[#353942] group-hover:text-[#d9480f] shrink-0">
          {open ? "Hide" : "Show commands"}
        </span>
      </button>

      {open && (
        <div className="mt-2.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-[#585e6c]">
              Enforces CPU, RAM, disk, and GPU temperature sliders at the OS level.
            </span>
            <div className="flex border border-[#c8cdd8] rounded-none overflow-hidden text-xs shrink-0">
              <button
                type="button"
                onClick={() => setOsTab("windows")}
                className={`px-2.5 py-0.5 cursor-pointer ${
                  osTab === "windows" ? "bg-[#d9480f] text-white font-semibold" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"
                }`}
              >
                Windows
              </button>
              <button
                type="button"
                onClick={() => setOsTab("linux")}
                className={`px-2.5 py-0.5 cursor-pointer border-l border-[#c8cdd8] ${
                  osTab === "linux" ? "bg-[#d9480f] text-white font-semibold" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"
                }`}
              >
                Linux
              </button>
            </div>
          </div>

          <div>
            <div className="text-[11px] font-semibold text-[#353942] mb-1">Join pool</div>
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5">
              <code className="flex-1 min-w-0 text-xs font-mono bg-[#f6f7f9] border border-[#e1e4eb] rounded-none px-2.5 py-1.5 break-all select-all text-[#14161a]">
                {joinCmd}
              </code>
              <button
                type="button"
                onClick={() => copy("join", joinCmd)}
                className="shrink-0 px-3 py-1.5 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] cursor-pointer"
              >
                {copiedWhich === "join" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>

          <div>
            <div className="text-[11px] font-semibold text-[#353942] mb-1">Remove cleanly</div>
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5">
              <code className="flex-1 min-w-0 text-xs font-mono bg-[#f6f7f9] border border-[#e1e4eb] rounded-none px-2.5 py-1.5 break-all select-all text-[#353942]">
                {uninstallCmd}
              </code>
              <button
                type="button"
                onClick={() => copy("uninstall", uninstallCmd)}
                className="shrink-0 px-3 py-1.5 text-xs font-medium border border-[#c8cdd8] text-[#14161a] bg-white rounded-none hover:border-[#14161a] hover:bg-[#f6f7f9] cursor-pointer"
              >
                {copiedWhich === "uninstall" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
