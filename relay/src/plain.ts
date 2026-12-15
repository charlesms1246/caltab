// plain decimal with about 4 significant figures, never e-notation
export function plain(x: number) {
  if (!Number.isFinite(x)) return String(x);
  if (x === 0) return "0";
  const digits = Math.min(20, Math.max(0, 3 - Math.floor(Math.log10(Math.abs(x)))));
  const text = x.toFixed(digits);
  return digits ? text.replace(/\.?0+$/, "") : text;
}
