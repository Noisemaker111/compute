// The 6-digit code box guests type the owner's spoken code into, and the big "123 456" display the owner reads it from.

export function formatCode(code: string): string {
  const d = code.replace(/\D/g, "").slice(0, 6);
  return d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d;
}

interface CodeInputProps {
  id: string;
  value: string;
  onChange: (digits: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}

export function CodeInput({ id, value, onChange, disabled, autoFocus }: CodeInputProps) {
  return (
    <input
      id={id}
      value={formatCode(value)}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9 ]*"
      maxLength={7}
      placeholder="000 000"
      disabled={disabled}
      autoFocus={autoFocus}
      className="w-full px-3 py-2.5 text-center font-mono text-4xl sm:text-5xl tabular-nums tracking-[0.15em] text-[#14161a] placeholder:text-[#c8cdd8] bg-white border border-[#c8cdd8] rounded-none focus:outline-none focus:border-[#d9480f] disabled:opacity-50"
    />
  );
}

export function BigCode({ code }: { code: string }) {
  return (
    <p className="font-mono text-5xl sm:text-6xl font-semibold tabular-nums tracking-[0.1em] text-slate-900 text-center select-all" aria-label={`Code ${code.split("").join(" ")}`}>
      {formatCode(code)}
    </p>
  );
}
