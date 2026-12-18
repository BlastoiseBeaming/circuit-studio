// Numbers the way people write them: 3.3 V, 412 mA, 1.5 MHz.
const STEPS: [number, string][] = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];

/** "0.0123", "A" -> "12.3 mA". */
export function si(v: number, unit: string, digits = 3): string {
  if (!Number.isFinite(v)) return `? ${unit}`;
  const size = Math.abs(v);
  if (size < 1e-13) return `0 ${unit}`;
  // Rounding first, or 999.96 mA would come out as "1000 mA".
  const r = Number(size.toPrecision(digits)), [f, name] = STEPS.find(([s]) => r >= s) ?? STEPS[STEPS.length - 1];
  return `${v < 0 ? '-' : ''}${Number((r / f).toPrecision(digits))} ${name}${unit}`;
}

/** Reads "2", "500m", "1.5 ms", "10k", "3V3" with or without a unit; null when it is none. */
export function readSi(text: string): number | null {
  const t = text.trim().replace(',', '.');
  let m = /^(-?\d+)([RVkKMmuµnp])(\d+)$/.exec(t);
  const f: Record<string, number> = { G: 1e9, M: 1e6, k: 1e3, K: 1e3, m: 1e-3, u: 1e-6, µ: 1e-6, μ: 1e-6, n: 1e-9, p: 1e-12 };
  if (m) return Number(`${m[1]}.${m[3]}`) * (f[m[2]] ?? 1);
  m = /^(-?\d*\.?\d+(?:e-?\d+)?)\s*([GMkKmuµμnp]?)(?:s|V|A|Hz|Ω|ohms?|F|H|W)?$/.exec(t);
  return m ? Number(m[1]) * (f[m[2]] ?? 1) : null;
}
