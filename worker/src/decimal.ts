/** A price as a plain decimal with about 4 significant figures, never in e-notation: 2.328e-7 reads 0.0000002328. */
export function decimal(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  if (x === 0) return "0";
  const digits = Math.min(20, Math.max(0, 3 - Math.floor(Math.log10(Math.abs(x)))));
  const text = x.toFixed(digits);
  return digits ? text.replace(/\.?0+$/, "") : text;
}
