// The person's own shelf of parts. It is shared by all projects and kept in this
// browser; a project takes a copy of what it uses, so its file stands alone.
import { current, isDraft, produce } from 'immer';
import type { Project, SchComponent, SymbolDef } from '../core/types';
import { Store } from '../core/store';
import type { TextStorage } from '../core/vault';
import { connectPinToNet, SCH_GRID } from '../core/build';
import { buildNetlist, componentPins } from '../core/netlist';
import { detachPin } from '../schematic/detach';
import { samePt, snap } from '../core/geom';
import { uid } from '../core/ids';
import { findSymbol, getBuiltinSymbol } from './index';
import { OWN, type OwnPart, partFootprint, partSymbol } from './custom';

const KEY = 'circuit-studio.own-parts';
export const PARTS_FORMAT = 'circuit-studio-parts';

export interface Shelf {
  format: typeof PARTS_FORMAT;
  version: 1;
  savedAt: number;
  parts: OwnPart[];
}

/** A shelf read from text, or null when the text is something else. Parts that are not usable are left out. */
export function readShelf(json: string | null | undefined): Shelf | null {
  if (!json) return null;
  try {
    const s = JSON.parse(json) as Partial<Shelf>;
    if (s.format !== PARTS_FORMAT || !Array.isArray(s.parts)) return null;
    const parts = s.parts.filter((p) => p && typeof p.id === 'string' && p.id.startsWith(OWN) && typeof p.name === 'string' && Array.isArray(p.pins) && Array.isArray(p.pads) && !!p.body);
    return { format: PARTS_FORMAT, version: 1, savedAt: Number(s.savedAt) || 0, parts };
  } catch {
    return null;
  }
}

const byName = (a: OwnPart, b: OwnPart): number => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

export class OwnParts {
  readonly state: Store<Shelf>;
  /** Told after every change, with the text to keep a copy of. */
  onSave: ((shelf: Shelf, json: string) => void) | null = null;

  constructor(private storage: TextStorage | null, private now: () => number = () => Date.now()) {
    let json: string | null = null;
    try {
      json = storage?.getItem(KEY) ?? null;
    } catch {
      // No storage: the shelf lasts as long as the page.
    }
    this.state = new Store<Shelf>(readShelf(json) ?? { format: PARTS_FORMAT, version: 1, savedAt: 0, parts: [] });
  }

  list(): OwnPart[] {
    return this.state.get().parts;
  }
  get(id: string | undefined): OwnPart | undefined {
    return this.list().find((p) => p.id === id);
  }
  json(): string {
    return JSON.stringify(this.state.get());
  }

  /** An id for a new part that nothing on the shelf or in the project has. */
  freshId(name: string, project?: Project): string {
    const base = OWN + (name.trim().replace(/[^\w.+-]+/g, '_').slice(0, 40) || 'part');
    const used = (id: string): boolean => !!this.get(id) || !!project?.symbols[id] || !!project?.footprints[id];
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}_${n}`;
      if (!used(id)) return id;
    }
  }

  /** Throws, with the reason in words, when the browser does not store it. */
  save(part: OwnPart): void {
    const p = { ...part, changedAt: this.now() };
    const rest = this.list().filter((k) => k.id !== p.id);
    this.put([...rest, p].sort(byName));
  }
  remove(id: string): void {
    this.put(this.list().filter((p) => p.id !== id));
  }
  /** Put parts from a backup copy back as they were in it. The others stay. Returns how many that changed. */
  restore(parts: OwnPart[]): number {
    const here = new Map(this.list().map((p) => [p.id, p]));
    const news = parts.filter((p) => JSON.stringify(p) !== JSON.stringify(here.get(p.id)));
    if (!news.length) return 0;
    for (const p of news) here.set(p.id, p);
    this.put([...here.values()].sort(byName));
    return news.length;
  }

  private put(parts: OwnPart[]): void {
    const shelf: Shelf = { format: PARTS_FORMAT, version: 1, savedAt: this.now(), parts };
    const json = JSON.stringify(shelf);
    try {
      this.storage?.setItem(KEY, json);
    } catch (err) {
      const full = err && typeof err === 'object' && 'name' in err && err.name === 'QuotaExceededError';
      throw new Error(full ? 'the browser storage is full' : 'this browser window does not allow storage');
    }
    this.state.set(shelf);
    this.onSave?.(shelf, json);
  }

  /** Another tab changed the shelf. */
  reread(key: string | null, json: string | null): void {
    if (key !== KEY) return;
    const s = readShelf(json);
    if (s) this.state.set(s);
  }
}

const storage = (): TextStorage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export const ownParts = new OwnParts(storage());
if (typeof window !== 'undefined') window.addEventListener('storage', (e) => ownParts.reread(e.key, e.newValue));

export const symbolOf = (p: OwnPart): SymbolDef => partSymbol(p, getBuiltinSymbol(p.drawnAs ?? ''));

/** Put a part's symbol and footprint into a project, ready to be placed. Parts already placed change with it. */
export function usePart(draft: Project, p: OwnPart): void {
  // Left untouched when it is there already: placing a part is not a change of its own.
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const fp = partFootprint(p), sym = symbolOf(p);
  if (p.pads.length && !same(draft.footprints[p.id], fp)) draft.footprints[p.id] = fp;
  const old = draft.symbols[p.id];
  if (old && same(old, sym) && !draft.sheets.some((s) => s.components.some((c) => c.symbolId === p.id && !c.footprintId))) return;
  const placed = old ? draft.sheets.flatMap((s) => s.components.filter((c) => c.symbolId === p.id).map((c) => c.id)) : [];
  if (placed.length) swapSymbol(draft, new Set(placed), sym);
  else draft.symbols[p.id] = sym;
  if (!p.pads.length) return;
  // Parts placed while it had no footprint yet get it now.
  for (const s of draft.sheets) for (const c of s.components) if (c.symbolId === p.id && !c.footprintId) c.footprintId = p.id;
}

/**
 * Give placed components another symbol without changing the circuit: every pin stays on its net, also
 * where the pin now sits somewhere else. Pins are matched by number; a pin that is gone lets go of its net.
 */
export function swapSymbol(d: Project, ids: ReadonlySet<string>, sym: SymbolDef): void {
  const before = isDraft(d) ? current(d) : d;
  const has = new Set(sym.pins.map((p) => p.number));
  const refs = new Set(before.sheets.flatMap((s) => s.components).filter((c) => ids.has(c.id)).map((c) => c.ref));
  /** Who is joined to whom, whatever the nets are called. */
  const joined = (p: Project): string => JSON.stringify(buildNetlist(p).netlist.nets
    .map((n) => n.pins.filter((k) => !refs.has(k.ref) || has.has(k.pin)).map((k) => `${k.ref}.${k.pin}`).sort()).filter((l) => l.length > 1).sort());
  const want = joined(before);
  let after = produce(before, (p) => change(p, ids, sym, false));
  // In a crowded drawing a pin can come to lie on somebody else's wire. Then the part goes where there is room.
  if (joined(after) !== want) after = produce(before, (p) => change(p, ids, sym, true));
  if (joined(after) !== want) throw new Error(`${[...refs].join(', ')} could not be changed without changing the circuit, so nothing was done`);
  d.symbols = after.symbols;
  d.sheets = after.sheets;
}

function change(d: Project, ids: ReadonlySet<string>, sym: SymbolDef, aside: boolean): void {
  const pinsOf = (c: SchComponent) => componentPins(d, c);
  const comps = d.sheets.flatMap((sheet) => sheet.components.filter((c) => ids.has(c.id)).map((c) => ({ sheet, id: c.id })));
  const find = (k: (typeof comps)[number]): SchComponent => k.sheet.components.find((c) => c.id === k.id)!;
  const moved = comps.some((k) => {
    const c = find(k), was = findSymbol(d, c.symbolId);
    if (!was) return true;
    return was.pins.length !== sym.pins.length || was.pins.some((p) => !sym.pins.some((q) => q.number === p.number && q.x === p.x && q.y === p.y && q.dir === p.dir));
  });
  if (!moved) {
    d.symbols[sym.id] = sym;
    for (const k of comps) find(k).symbolId = sym.id;
    return;
  }
  // Names first: a net without one is known by its pins, and those are about to move.
  const { netlist } = buildNetlist(d);
  const links: { k: (typeof comps)[number]; pin: string; net: string }[] = [];
  const open: { k: (typeof comps)[number]; pin: string }[] = [];
  for (const k of comps) {
    const c = find(k);
    for (const p of pinsOf(c)) {
      if (k.sheet.noConnects.some((n) => samePt(n.x, n.y, p.x, p.y, 1e-3))) open.push({ k, pin: p.pin.number });
      const name = netlist.pinNet[`${c.ref}.${p.pin.number}`];
      const net = name ? netlist.nets.find((n) => n.name === name) : undefined;
      if (net && (net.pins.length > 1 || net.named)) links.push({ k, pin: p.pin.number, net: net.name });
    }
  }
  const names = new Set(netlist.nets.map((n) => n.name));
  for (const name of new Set(links.map((l) => l.net))) {
    const net = netlist.nets.find((n) => n.name === name)!;
    if (net.named) continue;
    let fresh = '';
    for (let i = 1; !fresh || names.has(fresh); i++) fresh = `${net.pins[0].ref}_${net.pins[0].pin}${i > 1 ? `_${i}` : ''}`;
    names.add(fresh);
    // Written on a pin that stays, if there is one. Between pins that all move the names below do it.
    const other = net.pins.find((p) => !ids.has(p.compId));
    const sheet = other && d.sheets.find((s) => s.components.some((c) => c.id === other.compId));
    const at = sheet && pinsOf(sheet.components.find((c) => c.id === other!.compId)!).find((p) => p.pin.number === other!.pin);
    if (sheet && at) sheet.labels.push({ id: uid('l'), x: at.x, y: at.y, name: fresh, rot: 0 });
    for (const l of links) if (l.net === name) l.net = fresh;
  }
  for (const k of comps) for (const p of pinsOf(find(k))) detachPin(d, k.sheet, p.x, p.y);
  if (aside) {
    for (const sheet of new Set(comps.map((k) => k.sheet))) {
      const xs = [...sheet.wires.flatMap((w) => [w.x1, w.x2]), ...sheet.components.map((c) => c.x), ...sheet.labels.map((l) => l.x)];
      let y = Math.min(...sheet.components.map((c) => c.y));
      for (const k of comps.filter((c) => c.sheet === sheet)) {
        const tall = Math.max(0, ...sym.pins.map((p) => Math.hypot(p.x, p.y)));
        Object.assign(find(k), { x: snap(Math.max(...xs) + 25 + tall, SCH_GRID), y: snap(y + tall, SCH_GRID) });
        y += tall * 2 + 20;
      }
    }
  }
  d.symbols[sym.id] = sym;
  for (const k of comps) find(k).symbolId = sym.id;
  const has = new Set(sym.pins.map((p) => p.number));
  for (const l of links) if (has.has(l.pin)) connectPinToNet(d, l.k.sheet.id, l.k.id, l.pin, l.net);
  for (const o of open) {
    const p = pinsOf(find(o.k)).find((q) => q.pin.number === o.pin);
    if (p && !links.some((l) => l.k === o.k && l.pin === o.pin)) o.k.sheet.noConnects.push({ id: uid('n'), x: p.x, y: p.y });
  }
}
