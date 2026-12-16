// Chooses real, orderable parts for generic values: "5.1k" in an 0402
// footprint becomes a particular resistor with an LCSC number, so the bill of
// materials can be ordered.
//
// It only decides what it can decide from the design: chip resistors, ceramic
// capacitors and single-colour chip LEDs, whose value and size say all that
// matters. Chips, connectors, inductors, crystals and electrolytics are left to
// the person, and listed. So is anything whose value it cannot read.
//
// Capacitor voltage rating: the one written in the value ("10u 25V") if there is
// one, otherwise at least twice the voltage its net name states (a ceramic
// capacitor loses much of its capacitance near its rating). When the voltage is
// not known from the name, 25 V or more is taken and the choice is marked for
// checking.
import type { PartInfo, Project } from '../core/types';
import { buildNetlist } from '../core/netlist';
import { isGroundNetName } from '../core/build';
import { parsePassiveQuery } from './passives';
import type { PartResult, SearchOpts } from './types';

export interface PartWish {
  kind: 'resistor' | 'capacitor' | 'led';
  refs: string[];
  /** The value as written on the schematic. */
  value: string;
  /** Package, e.g. "0603". */
  package: string;
  /** Ohms or farads. */
  amount?: number;
  /** Least voltage rating to accept. */
  volts?: number;
  /** True when `volts` is a guess because the net name does not say. */
  voltsGuessed?: boolean;
  color?: string;
}

export interface PartPick {
  wish: PartWish;
  part: PartInfo;
  /** What to look at before ordering. */
  note?: string;
}

export interface PickReport {
  picked: PartPick[];
  /** Parts left for the person, with the reason. */
  skipped: { refs: string[]; value: string; reason: string }[];
}

export type PartSearch = (query: string, opts?: SearchOpts) => Promise<PartResult[]>;

const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'white'];

/** Voltage a net name states: "+3V3" 3.3, "-12V" -12, "VBUS" 5, "5V0" 5. Null when it says nothing. */
export function voltsFromNet(name: string): number | null {
  if (isGroundNetName(name)) return 0;
  let m = /(?:^|[^A-Z0-9])(\d{1,2})V(\d{1,2})?(?![A-Z0-9])/i.exec(name);
  if (m) return Number(`${m[1]}.${m[2] ?? 0}`) * (name.startsWith('-') ? -1 : 1);
  m = /^V(?:BUS|USB)\d*$/i.exec(name);
  return m ? 5 : null;
}

/** What each part without a supplier number needs. `only` limits it to some references. */
export function partWishes(project: Project, only?: string[]): { wishes: PartWish[]; skipped: PickReport['skipped'] } {
  const { netlist } = buildNetlist(project);
  const groups = new Map<string, PartWish>();
  const skipped = new Map<string, PickReport['skipped'][number]>();
  const skip = (ref: string, value: string, reason: string): void => {
    const key = `${value}|${reason}`;
    const hit = skipped.get(key);
    if (hit) hit.refs.push(ref);
    else skipped.set(key, { refs: [ref], value, reason });
  };
  for (const c of netlist.components) {
    if (only ? !only.includes(c.ref) : c.part?.sku || c.part?.mpn) continue;
    if (c.dnp) continue;
    const fp = c.footprintId ?? '';
    if (/^MountingHole/.test(fp)) continue; // nothing to buy
    const m = /^(R|C|LED)_(0201|0402|0603|0805|1206|1210|2512)$/.exec(fp);
    if (!m) {
      skip(c.ref, c.value, fp ? 'not a chip resistor, capacitor or LED: choose it yourself' : 'no footprint yet');
      continue;
    }
    const pkg = m[2];
    let wish: PartWish;
    if (m[1] === 'LED') {
      const color = COLORS.find((k) => new RegExp(`\\b${k}\\b`, 'i').test(c.value));
      if (!color) {
        skip(c.ref, c.value, 'no colour in the value');
        continue;
      }
      wish = { kind: 'led', refs: [], value: c.value, package: pkg, color };
    } else {
      const kind = m[1] === 'R' ? 'resistor' as const : 'capacitor' as const;
      const q = parsePassiveQuery(c.value, kind);
      if (!q || (kind === 'capacitor' && !(q.value > 0))) {
        skip(c.ref, c.value, `"${c.value}" is not a ${kind} value it can read`);
        continue;
      }
      wish = { kind, refs: [], value: c.value, package: pkg, amount: q.value };
      if (kind === 'capacitor') {
        const nets = [1, 2].map((n) => netlist.pinNet[`${c.ref}.${n}`]).filter(Boolean).map(voltsFromNet);
        // Both ends known: what is between them, or either one alone while the other is still off.
        const [a, b] = nets;
        const working = nets.length === 2 && a !== null && b !== null ? Math.max(Math.abs(a), Math.abs(b), Math.abs(a - b)) : null;
        if (q.voltage) wish.volts = q.voltage;
        else if (working !== null) wish.volts = Math.max(6.3, working * 2);
        else Object.assign(wish, { volts: 25, voltsGuessed: true });
      }
    }
    const key = [wish.kind, wish.amount ?? wish.color, pkg, wish.volts, wish.voltsGuessed].join('|');
    const group = groups.get(key) ?? wish;
    group.refs.push(c.ref);
    groups.set(key, group);
  }
  return { wishes: [...groups.values()], skipped: [...skipped.values()] };
}

const LOW_STOCK = 1000;
const attr = (r: PartResult, name: string): string => r.attributes?.[name] ?? '';

/** True when this catalogue part does what the wish asks. */
export function suits(wish: PartWish, r: PartResult): boolean {
  if (r.stock !== undefined && r.stock < LOW_STOCK) return false;
  if ((r.package ?? '').toUpperCase() !== wish.package) return false;
  if (wish.kind === 'resistor') {
    const tol = Number.parseFloat(attr(r, 'Tolerance').replace('±', ''));
    // A zero-ohm link has no tolerance worth asking about.
    return wish.amount === 0 || tol <= 1;
  }
  if (wish.kind === 'capacitor') {
    if (!(Number.parseFloat(attr(r, 'Voltage rating')) >= (wish.volts ?? 0) - 1e-9)) return false;
    const d = attr(r, 'Dielectric').toUpperCase();
    // Below a nanofarad the stable class 1 types exist at no extra cost; above it, the decent class 2 types.
    return (wish.amount ?? 0) < 0.9e-9 ? /^(C0G|NP0|CG|COG)/.test(d) : /^(X7R|X5R|X6S|X7S|X7T|C0G|NP0)/.test(d);
  }
  const text = `${r.description ?? ''} ${r.category ?? ''}`;
  if (!/\bLED\b|light emitting/i.test(text) || /RGB|bi-?colou?r|infrared|driver/i.test(text)) return false;
  const named = COLORS.filter((k) => new RegExp(`\\b${k}\\b`, 'i').test(text.replace(/yellow[- ]green/gi, 'green')));
  return named.length === 1 && named[0] === wish.color;
}

/**
 * Best first. A basic part carries no assembly surcharge and is always kept, so
 * it wins even when its stock figure is missing; among the others a part known
 * to be in stock comes first. Then plenty in stock, then cheap.
 */
function better(a: PartResult, b: PartResult): number {
  const preferred = (r: PartResult): number => Number(/preferred/i.test(attr(r, 'JLCPCB class')));
  const plenty = (r: PartResult): number => Math.min(5, Math.floor(Math.log10(Math.max(1, r.stock ?? 1))));
  return Number(!!b.basic) - Number(!!a.basic) || Number(b.stock !== undefined) - Number(a.stock !== undefined) || preferred(b) - preferred(a) || plenty(b) - plenty(a) || (a.price ?? Infinity) - (b.price ?? Infinity);
}

/** Look up a real part for every generic value. Nothing is changed in the project: see applyPicks. */
export async function pickParts(project: Project, search: PartSearch, only?: string[]): Promise<PickReport> {
  const { wishes, skipped } = partWishes(project, only);
  const report: PickReport = { picked: [], skipped };
  const one = async (wish: PartWish): Promise<void> => {
    const queries: [string, SearchOpts][] =
      wish.kind === 'led'
        ? [[`${wish.color} LED`, { package: wish.package, limit: 100, basicOnly: true }], [`${wish.color} LED`, { package: wish.package, limit: 100 }]]
        : // With a unit, so that "27" ohms is not read as part number C27.
          [[wish.kind === 'resistor' ? `${wish.amount}R` : wish.value.split(/\s+/)[0], { package: wish.package, limit: 100, kind: wish.kind }]];
    let failure = '';
    for (const [q, opts] of queries) {
      let found: PartResult[] = [];
      try {
        found = await search(q, opts);
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        continue;
      }
      const best = found.filter((r) => suits(wish, r)).sort(better)[0];
      if (!best) continue;
      const { mpn, manufacturer, supplier, sku, description, package: pkg, datasheet, url, price, stock, basic } = best;
      const notes = [
        ...(wish.voltsGuessed ? [`the net name does not give a voltage, so ${attr(best, 'Voltage rating')} was taken: check that it is enough`] : []),
        ...(stock === undefined ? ['stock not confirmed lately'] : []),
        ...(wish.kind === 'led' ? ['check its forward voltage against the series resistor'] : []),
      ];
      report.picked.push({ wish, part: { mpn, manufacturer, supplier, sku, description, package: pkg, datasheet, url, price, stock, basic }, ...(notes.length ? { note: notes.join('; ') } : {}) });
      return;
    }
    const spec = wish.kind === 'capacitor' ? `${wish.value} ${wish.package}, ${wish.volts} V or more` : `${wish.value} ${wish.package}`;
    report.skipped.push({ refs: wish.refs, value: wish.value, reason: failure ? `the search failed (${failure})` : `nothing suitable in stock for ${spec}` });
  };
  for (let i = 0; i < wishes.length; i += 4) await Promise.all(wishes.slice(i, i + 4).map(one));
  const order = (refs: string[]): string => refs[0] ?? '';
  report.picked.sort((a, b) => order(a.wish.refs).localeCompare(order(b.wish.refs), undefined, { numeric: true }));
  return report;
}

/** Write the choices into the schematic and the board. Call inside `doc.update`. */
export function applyPicks(draft: Project, picks: PartPick[]): number {
  const byRef = new Map(picks.flatMap((p) => p.wish.refs.map((r) => [r, p.part] as const)));
  let n = 0;
  for (const sheet of draft.sheets) {
    for (const c of sheet.components) {
      const part = byRef.get(c.ref);
      if (!part) continue;
      c.part = { ...part };
      n++;
    }
  }
  for (const c of draft.board.components) {
    const part = byRef.get(c.ref);
    if (part) c.part = { ...part };
  }
  return n;
}
