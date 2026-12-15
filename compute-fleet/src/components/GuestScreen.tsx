// Guest access to the Windows app, shared fleet view and installer codes.
import { useEffect, useState } from "react";

export const GIVE_DOWNLOAD_URL = "/download/compute-give.exe";
import { CodeInput } from "./CodeInput";

type GiveOs = "win" | "linux" | "mac";

function guessOs(): GiveOs {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Windows/i.test(ua)) return "win";
  if (/Mac OS X|Macintosh/i.test(ua)) return "mac";
  return /Linux|X11/i.test(ua) ? "linux" : "win";
}

async function redeem(path: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

async function errorText(res: Response): Promise<string> {
  if (res.status === 429) {
    const wait = Number(res.headers.get("Retry-After")) || 60;
    return `Too many wrong codes. Try again in ${Math.max(1, Math.ceil(wait / 60))} min.`;
  }
  try {
    const body = (await res.json()) as { error?: string };
    if (body.error) return body.error;
  } catch {}
  return `Something went wrong (HTTP ${res.status}).`;
}

export function GuestScreen({ onViewerReady }: { onViewerReady: () => void }) {
  const [mode, setMode] = useState<"give" | "view" | null>(null);
  const [download, setDownload] = useState<"checking" | "ready" | "missing" | "error">("checking");
  useEffect(() => {
    const controller = new AbortController();
    fetch(GIVE_DOWNLOAD_URL, { method: "HEAD", signal: controller.signal })
      .then(res => setDownload(res.status === 404 ? "missing" : res.ok && res.headers.get("content-type")?.includes("application/octet-stream") ? "ready" : "error"))
      .catch(() => { if (!controller.signal.aborted) setDownload("error"); });
    return () => controller.abort();
  }, []);

  return (
    <main className="max-w-md mx-auto px-4 py-8 sm:py-12 min-h-screen flex flex-col">
      <div className="flex items-center gap-2">
        <span className="inline-block w-2 h-2 bg-[#d9480f] shrink-0" aria-hidden="true" />
        <h1 className="font-display text-xl font-bold text-[#14161a]">Compute Pool</h1>
      </div>

      {mode === null && (
        <div className="mt-5">
          <div className="grid gap-2.5">
            {download === "ready" && <a
              href={GIVE_DOWNLOAD_URL}
              download="compute-give.exe"
              className="block w-full p-4 text-left bg-[#d9480f] text-white border border-[#d9480f] rounded-none hover:bg-[#b63a0a]"
            >
              <span className="block font-display text-base font-bold">Download Compute Give</span>
              <span className="block mt-1 text-xs text-white">Windows · Connect this PC to the pool</span>
            </a>}
            {download === "ready" && <p className="mb-3 text-sm text-slate-700">
              Open the app, select <strong>Allow resource usage</strong> and enter a pairing code from the pool owner. It expires in two minutes. You can revoke access in the app.
            </p>}
            <button
              type="button"
              onClick={() => setMode("view")}
              className="w-full p-4 text-left bg-white border border-[#14161a] rounded-none hover:bg-[#f6f7f9] cursor-pointer"
            >
              <span className="block font-display text-base font-bold text-[#14161a]">View live fleet</span>
              <span className="block mt-1 text-xs text-[#585e6c]">Use a six-digit viewing code from the pool owner</span>
            </button>
          </div>
          {download === "missing" && <p className="mt-4 text-sm text-slate-700">The pool owner hasn’t published the Windows app yet.</p>}
          {download === "error" && <p className="mt-4 text-sm text-slate-700">Couldn’t check the Windows download. Reload to try again.</p>}
          <p className="mt-4 text-sm text-slate-700">
            Linux or macOS?{" "}
            <button type="button" onClick={() => setMode("give")} className="underline hover:text-slate-900 cursor-pointer">
              Use a Give code instead
            </button>
          </p>
        </div>
      )}

      {mode === "give" && <GiveForm onBack={() => setMode(null)} />}
      {mode === "view" && <ViewForm onBack={() => setMode(null)} onReady={onViewerReady} />}

      <p className="mt-auto pt-12 text-xs text-slate-400">
        Pool owner?{" "}
        <a href="/admin" className="underline hover:text-slate-700">
          Sign in
        </a>
      </p>
    </main>
  );
}

function BackLink({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" onClick={onBack} className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer">
      ← Back
    </button>
  );
}

function GiveForm({ onBack }: { onBack: () => void }) {
  const [code, setCode] = useState("");
  const [os, setOs] = useState<GiveOs>(guessOs);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ filename: string; label: string } | null>(null);

  const submit = async () => {
    if (code.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await redeem("/api/give/redeem", { code, os, ...(name.trim() ? { label: name.trim() } : {}) });
      if (!res.ok) {
        setError(await errorText(res));
        return;
      }
      const body = (await res.json()) as { downloadUrl: string; filename: string; label: string };
      // The download is an attachment, so the page stays put.
      window.location.assign(body.downloadUrl);
      setDone({ filename: body.filename, label: body.label });
    } catch {
      setError("Could not reach the hub. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <section className="mt-6" aria-labelledby="give-done">
        <h2 id="give-done" className="text-lg font-semibold text-slate-900">
          Downloading {done.filename}
        </h2>
        <ol className="mt-3 space-y-2 text-sm text-slate-700 list-decimal pl-5">
          {os === "win" ? (
            <>
              <li>Open {done.filename} from your Downloads folder.</li>
              <li>If Windows asks, choose More info, then Run anyway.</li>
              <li>The Give app opens. Pick how much of this computer to lend.</li>
            </>
          ) : (
            <>
              <li>
                In a terminal, run <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded">bash ~/Downloads/{done.filename}</code>
              </li>
              <li>Leave it running while you lend this computer. Ctrl-C stops it.</li>
            </>
          )}
        </ol>
        <p className="mt-4 text-sm text-slate-500">
          This computer appears as "{done.label}" in the pool. The download link works once. Ask the pool owner for a new code to download again.
        </p>
      </section>
    );
  }

  return (
    <form
      className="mt-6 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <BackLink onBack={onBack} />
      <div>
        <label htmlFor="give-code" className="block text-sm font-medium text-slate-900">
          Give code from the pool owner
        </label>
        <div className="mt-2">
          <CodeInput id="give-code" value={code} onChange={setCode} disabled={busy} autoFocus />
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="give-os" className="block text-xs font-medium text-slate-700">
            This computer runs
          </label>
          <select
            id="give-os"
            value={os}
            onChange={(e) => setOs(e.target.value as GiveOs)}
            className="mt-1 w-full px-2 py-2 text-sm bg-white border border-slate-300 rounded-md"
          >
            <option value="win">Windows</option>
            <option value="linux">Linux</option>
            <option value="mac">macOS</option>
          </select>
        </div>
        <div>
          <label htmlFor="give-name" className="block text-xs font-medium text-slate-700">
            Name (optional)
          </label>
          <input
            id="give-name"
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 40))}
            placeholder="Sam's laptop"
            className="mt-1 w-full px-2 py-2 text-sm bg-white border border-slate-300 rounded-md"
          />
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={code.length !== 6 || busy}
        className="w-full px-4 py-2.5 text-sm font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
      >
        {busy ? "Checking…" : "Get the Give app"}
      </button>
    </form>
  );
}

function ViewForm({ onBack, onReady }: { onBack: () => void; onReady: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (code.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await redeem("/api/view/redeem", { code });
      if (!res.ok) {
        setError(await errorText(res));
        return;
      }
      onReady();
    } catch {
      setError("Could not reach the hub. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="mt-6 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <BackLink onBack={onBack} />
      <div>
        <label htmlFor="view-code" className="block text-sm font-medium text-slate-900">
          Viewing code from the pool owner
        </label>
        <div className="mt-2">
          <CodeInput id="view-code" value={code} onChange={setCode} disabled={busy} autoFocus />
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={code.length !== 6 || busy}
        className="w-full px-4 py-2.5 text-sm font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
      >
        {busy ? "Checking…" : "Open view"}
      </button>
    </form>
  );
}
