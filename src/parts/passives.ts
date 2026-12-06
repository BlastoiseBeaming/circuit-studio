// Understands queries such as "47k 0603 1%" or "100n 0603 50V" so that
// resistors and capacitors can be looked up by value in the catalogue's
// parametric tables instead of by text. The text index only lists parts whose
// stock was verified recently, which leaves out many of the most common basic
// resistors; the parametric tables have them all.

export type PassiveKind = 'resistor' | 'capacitor';

export interface PassiveQuery {
  kind: PassiveKind;
  /** Ohms or farads. */
  value: number;
  /** Package named in the query, e.g. "0603". */
  package?: string;
  /** Tolerance as a fraction, e.g. 0.01 for 1%. */
  tolerance?: number;
  /** Minimum voltage rating asked for (capacitors). */
  voltage?: number;
}

// Lower-case "m" is milli, so only "M" means mega.
const R_MULT: Record<string, number> = { r: 1, R: 1, k: 1e3, K: 1e3, M: 1e6, g: 1e9, G: 1e9 };
const C_MULT: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6, m: 1e-3 };
const PACKAGES = /^(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)$/;

function parseResistance(tok: string): number | null {
  const t = tok.replace(/ohms?$/i, 'R').replace(/Ω$/, 'R');
  // "4k7", "2R2", "1M5": the multiplier letter stands in for the decimal point.
  // No more than two digits after it, so part numbers like "2N7002" are left alone.
  let m = /^(\d+)([rRkKMG])(\d{1,2})$/.exec(t);
  if (m) return Number(`${m[1]}.${m[3]}`) * R_MULT[m[2]];
  // "47k", "4.7k", "100R", "1M", "330Ω", "2.2kR".
  m = /^(\d+(?:\.\d+)?)([rRkKMgG])R?$/.exec(t);
  if (m) return Number(m[1]) * R_MULT[m[2]];
  return null;
}

function parseCapacitance(tok: string): number | null {
  // "100n", "100nF", "0.1uF", "4.7µF", "22p", "4u7".
  // The infix form is lower case with at most two digits after, so "2N7002" and "1N4148" are left alone.
  let m = /^(\d+)([pnuµμ])(\d{1,2})F?$/.exec(tok);
  if (m) return Number(`${m[1]}.${m[3]}`) * C_MULT[m[2]];
  m = /^(\d+(?:\.\d+)?)([pnuµμ])F?$/i.exec(tok);
  if (m) return Number(m[1]) * C_MULT[m[2].toLowerCase()];
  return null;
}

/**
 * Read a free-text query as a resistor or capacitor request. Returns null when
 * it is anything else (a part number, an IC, a description with other words).
 * `hint` settles bare numbers: "100" is 100 ohms when a resistor is selected.
 */
export function parsePassiveQuery(query: string, hint?: PassiveKind): PassiveQuery | null {
  const tokens = query.trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length || tokens.length > 6) return null;
  let kind: PassiveKind | undefined;
  let value: number | undefined;
  const out: Partial<PassiveQuery> = {};
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (PACKAGES.test(tok)) {
      out.package = tok;
      continue;
    }
    let m = /^[±]?(\d+(?:\.\d+)?)%$/.exec(tok);
    if (m) {
      out.tolerance = Number(m[1]) / 100;
      continue;
    }
    m = /^(\d+(?:\.\d+)?)v$/i.exec(tok);
    if (m) {
      out.voltage = Number(m[1]);
      continue;
    }
    if (/^(resistors?|res|chip)$/.test(low)) {
      kind ??= 'resistor';
      continue;
    }
    if (/^(capacitors?|cap|mlcc|ceramic)$/.test(low)) {
      kind ??= 'capacitor';
      continue;
    }
    if (/^(x7r|x5r|c0g|np0|y5v)$/.test(low)) continue;
    if (value !== undefined) return null; // a second value-like word: not a simple passive query
    const r = parseResistance(tok);
    const c = r === null ? parseCapacitance(tok) : null;
    if (r !== null) {
      value = r;
      kind = 'resistor';
    } else if (c !== null) {
      value = c;
      kind = 'capacitor';
    } else if (/^\d+(?:\.\d+)?$/.test(tok) && (hint ?? kind) === 'resistor') {
      value = Number(tok);
      kind = 'resistor';
    } else return null; // an unrecognised word: leave it to the text search
  }
  if (value === undefined || !kind || !(value >= 0) || !Number.isFinite(value)) return null;
  if (hint && hint !== kind) return null;
  return { kind, value, ...out };
}
