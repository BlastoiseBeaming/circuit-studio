// Writes the schematic as KiCad schematic files (.kicad_sch, in the format of
// KiCad 7, which KiCad 7, 8 and 9 open).
//
// schematic.ts and symbol.ts say where KiCad differs from this program. This is
// the same the other way round, and what only matters when writing:
//  - A symbol is drawn with Y up: every Y inside a symbol is negated.
//  - A placed symbol: this program mirrors left to right and then turns; KiCad
//    turns and then mirrors what is on the page. Mirrored and turned by r here
//    is `mirror y` turned by minus r there.
//  - Names. Here a name joins wires on every sheet, and with the supply symbols
//    of that name. In KiCad only a global label does that, so that is what a
//    name tag becomes. A name written above a wire (NetLabel.over) is KiCad's
//    plain label, which names a net of its own sheet. It is written as one
//    where that is the same thing: on the top sheet, when no other kind of tag
//    and no supply symbol carries the name. (Below the top sheet KiCad puts the
//    sheet's name in front of such a net's name.) Everywhere else it becomes a
//    global label on a short stub above the wire, so that the wire does not
//    run through its text. Plain and global labels of one name are never
//    mixed: KiCad's versions do not agree on whether those are one net.
//  - Connections. Here whatever lies on a wire is joined to it. KiCad joins
//    what ends at one point, and where three or more meet it wants a dot. So
//    wires are cut where something stands on them, and dots are put where
//    KiCad's own rule asks for them.
//  - Supply symbols. KiCad 7 takes the net's name from the name of the
//    symbol's pin, KiCad 8 and 9 from its value. So there is one symbol for
//    every name, with the name in both places.
//  - Sheets. Here they lie side by side; a KiCad design has one top sheet and
//    the others below it. The first sheet is the top one; every other sheet is
//    a file of its own with a box for it on the first.
//  - The texts of a part. KiCad keeps a text's angle relative to its part: one
//    that reads level on a part turned a quarter is written with 90. The side
//    a text starts from flips with the part as well; a text held by its middle
//    stays, so that is how they are written on a turned or mirrored part.
//  - Letters. KiCad's are about half as wide again as the ones drawn here at
//    the same size, so texts whose size this program chooses (references,
//    values, pin names, labels) are written smaller, to take the room they
//    were given.
import type { NetLabel, PinType, Project, SchComponent, Sheet, SymbolDef, SymFill, SymPin, SymShape } from '../core/types';
import { type BBox, normDeg, pointInsideSeg, pointOnSeg, ptKey, rotatePt, segsIntersect, snap } from '../core/geom';
import { sheetPins } from '../core/netlist';
import { findFootprint, findSymbol } from '../library';
import { type FieldPos, fieldPositions } from '../schematic/schgeom';
import { frameLook, noteChars, NOTE_SIZE, sheetExtent, TITLE_SIZE, wrap } from '../schematic/frames';
import { partOf } from './board';
import { footprintName, kicadId, LIB, rootId, sheetBoxId, symbolUuid } from './ids';
import type { KicadFile } from './open';

const VERSION = 20230121, LIB_VERSION = 20220914, GENERATOR = 'circuit_studio';
/** A text of a size chosen here is written this much smaller. */
const TEXT = 0.7;
const size = (here: number): number => Math.round(here * TEXT * 100) / 100;
const SIZE = { ref: size(1.3), value: size(1.2), label: size(1.3), pinName: size(1.1), pinNumber: size(0.9), title: size(TITLE_SIZE), note: size(NOTE_SIZE) };
/** KiCad's own size for what is not shown, and for the pins of symbols that were drawn for it. */
const KICAD_TEXT = 1.27;

const n = (v: number): string => String(Math.round(v * 1e4) / 1e4 + 0);
const q = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`;
const font = (s: number): string => `(font (size ${n(s)} ${n(s)}))`;
const effects = (s: number, justify = '', hide = false): string => `(effects ${font(s)}${justify ? ` (justify ${justify})` : ''}${hide ? ' hide' : ''})`;
const hidden = (name: string, text: string, x = 0, y = 0): string => `(property ${q(name)} ${q(text)} (at ${n(x)} ${n(y)} 0) ${effects(KICAD_TEXT, '', true)})`;
const inset = (lines: string[], by = '  '): string[] => lines.map((l) => by + l);

/** A name KiCad takes for a symbol or a file. */
const plain = (s: string): string => s.trim().replace(/[^A-Za-z0-9_.+-]+/g, '_').replace(/^_+|_+$/g, '');

const PIN_TYPES: Record<PinType, string> = {
  input: 'input', output: 'output', bidirectional: 'bidirectional', tristate: 'tri_state', passive: 'passive', power_in: 'power_in', power_out: 'power_out',
  open_collector: 'open_collector', open_emitter: 'open_emitter', unspecified: 'unspecified', no_connect: 'no_connect',
};

// ------------------------------------------------------------------ symbols

/** A symbol as KiCad's library holds it. A supply symbol is one for every name it is used with. */
interface Entry {
  name: string;
  def: SymbolDef;
  /** A supply symbol: the net it joins. */
  net?: string;
}

/** The net a supply symbol joins. */
const supplyNet = (c: SchComponent, def: SymbolDef): string => c.value || def.name;

function symbolEntries(project: Project): { of: (c: SchComponent) => Entry | undefined; all: () => Entry[] } {
  const byKey = new Map<string, Entry>(), taken = new Set<string>();
  const of = (c: SchComponent): Entry | undefined => {
    const def = findSymbol(project, c.symbolId);
    if (!def) return undefined;
    const net = def.power ? supplyNet(c, def) : undefined;
    const key = net === undefined ? def.id : `${def.id}\u0001${net}`;
    let e = byKey.get(key);
    if (!e) {
      // This program's own symbols go by their short id ("R", "NE555"), others by their name.
      const want = plain(net ?? (!def.source || def.source === 'builtin' ? def.id : def.name || def.id)) || 'Symbol';
      let name = want;
      for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${want}_${i}`;
      taken.add(name.toLowerCase());
      e = { name, def, ...(net === undefined ? {} : { net }) };
      byKey.set(key, e);
    }
    return e;
  };
  // Named in the order of the sheets, so that the same design gives the same names.
  for (const s of project.sheets) for (const c of s.components) of(c);
  return { of, all: () => [...byKey.values()] };
}

function shapeText(s: SymShape): string[] {
  const stroke = `(stroke (width ${n(s.width ?? 0)}) (type default))`;
  const fill = (f?: SymFill): string => `(fill (type ${f === 'solid' ? 'outline' : f === 'body' ? 'background' : 'none'}))`;
  switch (s.kind) {
    case 'line': {
      if (s.pts.length < 4) return [];
      const xy: string[] = [];
      for (let i = 0; i + 1 < s.pts.length; i += 2) xy.push(`(xy ${n(s.pts[i])} ${n(-s.pts[i + 1])})`);
      return [`(polyline (pts ${xy.join(' ')}) ${stroke} ${fill(s.fill)})`];
    }
    case 'rect':
      return [`(rectangle (start ${n(s.x)} ${n(-s.y)}) (end ${n(s.x + s.w)} ${n(-(s.y + s.h))}) ${stroke} ${fill(s.fill)})`];
    case 'circle':
      return [`(circle (center ${n(s.cx)} ${n(-s.cy)}) (radius ${n(s.r)}) ${stroke} ${fill(s.fill)})`];
    case 'arc': {
      const sweep = normDeg(s.a1 - s.a0) || 360;
      // An arc all the way round has no start and end to tell KiCad where it is.
      if (sweep > 359.99) return [`(circle (center ${n(s.cx)} ${n(-s.cy)}) (radius ${n(s.r)}) ${stroke} (fill (type none)))`];
      const at = (a: number): string => {
        const p = rotatePt(s.r, 0, normDeg(a));
        return `${n(s.cx + p.x)} ${n(-(s.cy + p.y))}`;
      };
      return [`(arc (start ${at(s.a0)}) (mid ${at(s.a0 + sweep / 2)}) (end ${at(s.a0 + sweep)}) ${stroke} (fill (type none)))`];
    }
    case 'text':
      return s.text.trim() ? [`(text ${q(s.text)} (at ${n(s.x)} ${n(-s.y)} 0) ${effects(s.size, s.anchor === 'start' ? 'left' : s.anchor === 'end' ? 'right' : '')})`] : [];
  }
}

/** Hidden pins that are written as pins that show: see pinText. */
const shown = (def: SymbolDef): SymPin[] => (def.power ? [] : def.pins.filter((p) => p.hidden && p.type === 'power_in'));

function pinText(p: SymPin, e: Entry): string {
  const supply = e.net !== undefined;
  // KiCad joins a hidden supply pin to the net of its own name without a wire. Here nothing is
  // joined without one, so such a pin is written as one that shows.
  const hide = supply || (!!p.hidden && p.type !== 'power_in');
  const [name, number] = e.def.source === 'kicad' ? [KICAD_TEXT, KICAD_TEXT] : [SIZE.pinName, SIZE.pinNumber];
  return `(pin ${supply ? 'power_in' : PIN_TYPES[p.type] ?? 'unspecified'} line (at ${n(p.x)} ${n(-p.y)} ${p.dir}) (length ${n(p.length)})${hide ? ' hide' : ''}`
    + ` (name ${q(e.net ?? (p.name || '~'))} ${effects(name)}) (number ${q(p.number)} ${effects(number)}))`;
}

const justifyOf = (p: FieldPos): string => (p.anchor === 'start' ? 'left' : p.anchor === 'end' ? 'right' : '');

/** One symbol as KiCad's library holds it. `prefix` is the library's name with a colon inside a schematic, nothing in a library file. */
function libSymbol(e: Entry, prefix: string): string[] {
  const { def, name } = e;
  const supply = e.net !== undefined;
  const units = Math.max(1, def.units ?? 1, ...def.pins.map((p) => p.unit ?? 1), ...def.shapes.map((s) => s.unit ?? 1));
  const f = fieldPositions({ x: 0, y: 0, rot: 0 }, def);
  const out = [
    `(symbol ${q(prefix + name)}${supply ? ' (power)' : ''}${def.hidePinNumbers || supply ? ' (pin_numbers hide)' : ''} (pin_names (offset ${supply ? 0 : 0.508})${def.hidePinNames || supply ? ' hide' : ''}) (in_bom yes) (on_board yes)`,
    `  (property "Reference" ${q(def.refPrefix || 'U')} (at ${n(f.ref.x)} ${n(-f.ref.y)} 0) ${effects(SIZE.ref, justifyOf(f.ref), supply)})`,
    `  (property "Value" ${q(e.net ?? def.defaultValue ?? def.name)} (at ${n(f.value.x)} ${n(-f.value.y)} 0) ${effects(SIZE.value, justifyOf(f.value))})`,
    `  ${hidden('Footprint', '')}`,
    `  ${hidden('Datasheet', '')}`,
  ];
  if (def.keywords?.length) out.push(`  ${hidden('ki_keywords', def.keywords.join(' '))}`);
  if (def.description) out.push(`  ${hidden('ki_description', def.description)}`);
  // "Name_2_1" is what unit 2 is drawn with; unit 0 is what every unit shares.
  const part = (unit: number, items: string[]): void => void out.push(`  (symbol ${q(`${name}_${unit}_1`)}`, ...inset(items, '    '), '  )');
  const shapes = (unit?: number): string[] => def.shapes.filter((s) => s.unit === unit).flatMap(shapeText);
  const pins = (unit?: number): string[] => def.pins.filter((p) => p.unit === unit).map((p) => pinText(p, e));
  if (units === 1) {
    const drawn = [...shapes(), ...shapes(1)];
    if (drawn.length) part(0, drawn);
    part(1, [...pins(), ...pins(1)]);
  } else {
    const shared = [...shapes(), ...pins()];
    if (shared.length) part(0, shared);
    // Every unit is written, also one with nothing of its own: KiCad counts the units by these.
    for (let u = 1; u <= units; u++) part(u, [...shapes(u), ...pins(u)]);
  }
  out.push(')');
  return out;
}

// -------------------------------------------------------------- connections

interface Seg { x1: number; y1: number; x2: number; y2: number }

/**
 * The wires of a sheet the way KiCad joins them: cut wherever a wire end, a pin or a dot stands
 * on them, and the points where KiCad wants a dot. A name tag where wires cross joins them here,
 * so it cuts them too; a name tag on one wire needs nothing.
 */
export function joinedWires(project: Pick<Project, 'symbols'>, sheet: Sheet): { wires: (Seg & { of: string; piece: number })[]; dots: { x: number; y: number }[] } {
  const pins = sheetPins(project, sheet);
  const hard = new Map<string, { x: number; y: number }>();
  const put = (x: number, y: number): void => void (hard.has(ptKey(x, y)) || hard.set(ptKey(x, y), { x, y }));
  for (const w of sheet.wires) {
    put(w.x1, w.y1);
    put(w.x2, w.y2);
  }
  for (const p of pins) put(p.x, p.y);
  for (const j of sheet.junctions) put(j.x, j.y);
  for (const l of sheet.labels) {
    if (hard.has(ptKey(l.x, l.y))) continue;
    let on = 0;
    for (const w of sheet.wires) if (pointOnSeg(l.x, l.y, w.x1, w.y1, w.x2, w.y2, 1e-3) && ++on > 1) break;
    if (on > 1) put(l.x, l.y);
  }
  const points = [...hard.values()];

  const wires: (Seg & { of: string; piece: number })[] = [];
  const seen = new Set<string>();
  for (const w of sheet.wires) {
    const minX = Math.min(w.x1, w.x2) - 1e-3, maxX = Math.max(w.x1, w.x2) + 1e-3, minY = Math.min(w.y1, w.y2) - 1e-3, maxY = Math.max(w.y1, w.y2) + 1e-3;
    const cuts = points
      .filter((p) => p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY && pointInsideSeg(p.x, p.y, w.x1, w.y1, w.x2, w.y2, 1e-3))
      .sort((a, b) => Math.hypot(a.x - w.x1, a.y - w.y1) - Math.hypot(b.x - w.x1, b.y - w.y1));
    const stops = [{ x: w.x1, y: w.y1 }, ...cuts, { x: w.x2, y: w.y2 }];
    for (let i = 0; i + 1 < stops.length; i++) {
      const a = stops[i], b = stops[i + 1];
      const ka = ptKey(a.x, a.y), kb = ptKey(b.x, b.y);
      // Nothing of no length, and nothing twice: two wires drawn over each other are one in KiCad.
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (ka === kb || seen.has(key)) continue;
      seen.add(key);
      wires.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, of: w.id, piece: i });
    }
  }

  // KiCad's rule for a dot: three or more ways lead away from the point. Every pin is a way of
  // its own; wires that leave in the same direction are one.
  const ways = new Map<string, { x: number; y: number; dirs: Set<number>; pins: number }>();
  const way = (x: number, y: number) => {
    const k = ptKey(x, y);
    let e = ways.get(k);
    if (!e) ways.set(k, (e = { x, y, dirs: new Set(), pins: 0 }));
    return e;
  };
  for (const w of wires) {
    const a = Math.round((Math.atan2(w.y2 - w.y1, w.x2 - w.x1) * 180) / Math.PI * 10);
    way(w.x1, w.y1).dirs.add(((a % 3600) + 3600) % 3600);
    way(w.x2, w.y2).dirs.add((((a + 1800) % 3600) + 3600) % 3600);
  }
  for (const p of pins) way(p.x, p.y).pins++;
  const dots = [...ways.values()].filter((e) => e.dirs.size + e.pins >= 3).map(({ x, y }) => ({ x, y }));
  return { wires, dots };
}

/** A name written above the wire it names. */
const above = (l: NetLabel): boolean => !!l.over && l.rot === 0;

/**
 * The names written as plain KiCad labels: names above a wire on the top sheet, where every tag
 * of the name is such a one on that sheet and no supply symbol carries the name. KiCad calls
 * their nets "/NAME".
 */
export function plainNames(project: Project): Set<string> {
  const out = new Set<string>(project.sheets[0]?.labels.filter(above).map((l) => l.name));
  project.sheets.forEach((sheet, i) => {
    for (const l of sheet.labels) if (i > 0 || !above(l)) out.delete(l.name);
    for (const c of sheet.components) {
      const def = findSymbol(project, c.symbolId);
      if (def?.power) out.delete(supplyNet(c, def));
    }
  });
  return out;
}

/** Where a part's datasheet is, when that is known. */
export const datasheetOf = (c: SchComponent): string => c.part?.datasheet ?? c.props?.Datasheet ?? '';

/**
 * What else is known about a part besides reference, value, footprint and datasheet, under the
 * names KiCad's own tools and JLCPCB's look for. The schematic and the board carry the same,
 * or KiCad finds them at odds.
 */
export function partFields(c: SchComponent): Map<string, string> {
  const more = new Map<string, string>();
  for (const [k, v] of Object.entries(c.props ?? {})) if (v && !['Reference', 'Value', 'Footprint', 'Datasheet'].includes(k)) more.set(k, v);
  const told = partOf(Object.fromEntries(more));
  if (c.part?.sku && c.part.supplier === 'LCSC' && !told?.sku) more.set('LCSC', c.part.sku);
  if (c.part?.mpn && !told?.mpn) more.set('MPN', c.part.mpn);
  if (c.part?.manufacturer && !told?.manufacturer) more.set('Manufacturer', c.part.manufacturer);
  return more;
}

/** How far above its wire a global label stands that takes the place of a name written above the wire: one grid step. */
const STUB = 1.27;

interface Tag { l: NetLabel; x: number; y: number; plain: boolean }

/**
 * The name tags of a sheet as KiCad gets them, and the stubs some of them stand on. A name above
 * a wire that has to be a global label is lifted off the wire onto a stub, where nothing is in
 * the way; where something is, it stays on the wire, which joins the same and only reads worse.
 */
function tagsOf(project: Project, sheet: Sheet, top: boolean, plain: Set<string>): { tags: Tag[]; stubs: Sheet['wires'] } {
  const stubs: Sheet['wires'] = [];
  const pins = sheetPins(project, sheet);
  const tags = sheet.labels.filter((l) => l.name).map((l): Tag => {
    if (!above(l)) return { l, x: l.x, y: l.y, plain: false };
    if (top && plain.has(l.name)) return { l, x: l.x, y: l.y, plain: true };
    const y = l.y - STUB;
    // The stub may touch nothing but the wire it starts from.
    const hit = (px: number, py: number): boolean => Math.abs(px - l.x) < 1e-3 && py < l.y - 1e-3 && py > y - 1e-3;
    const taken = sheet.wires.some((w) => segsIntersect(l.x, l.y - 0.01, l.x, y, w.x1, w.y1, w.x2, w.y2))
      || pins.some((p) => hit(p.x, p.y)) || sheet.labels.some((o) => o !== l && hit(o.x, o.y - (above(o) ? STUB : 0)))
      || [...sheet.junctions, ...sheet.noConnects].some((o) => hit(o.x, o.y));
    if (taken) return { l, x: l.x, y: l.y, plain: false };
    stubs.push({ id: `stub of ${l.id}`, x1: l.x, y1: l.y, x2: l.x, y2: y });
    return { l, x: l.x, y, plain: false };
  });
  return { tags, stubs };
}

// ------------------------------------------------------------------- sheets

const PAPERS: [string, number, number][] = [['A4', 297, 210], ['A3', 420, 297], ['A2', 594, 420], ['A1', 841, 594], ['A0', 1189, 841]];
/** Room kept free at the sides and the top of a page, and at its bottom where KiCad prints the title block. */
const MARGIN = 15, FOOT = 45;

/** The page a drawing goes on, and how far it has to be moved to lie on it (by whole grid steps). */
export function pageFor(ext: BBox): { paper: string; dx: number; dy: number } {
  const w = ext.x2 - ext.x1, h = ext.y2 - ext.y1;
  const fit = PAPERS.find(([, W, H]) => w <= W - 2 * MARGIN && h <= H - MARGIN - FOOT);
  const [name, W, H] = fit ?? ['User', Math.ceil(w + 2 * MARGIN), Math.ceil(h + MARGIN + FOOT)];
  const paper = fit ? `"${name}"` : `"User" ${W} ${H}`;
  // A drawing that lies on the page as it is stays where it is.
  if (ext.x1 >= MARGIN && ext.x2 <= W - MARGIN && ext.y1 >= MARGIN && ext.y2 <= H - FOOT) return { paper, dx: 0, dy: 0 };
  return { paper, dx: snap((W - w) / 2 - ext.x1, 2.54) + 0, dy: snap(MARGIN + (H - MARGIN - FOOT - h) / 2 - ext.y1, 2.54) + 0 };
}

const BOX = { w: 40.64, h: 10.16, gap: 7.62, row: 22.86 };

/** Where the boxes for the other sheets stand on the first one: in rows below what is drawn there. */
function boxPlaces(project: Project, ext: BBox, bare: boolean): { x: number; y: number }[] {
  const x0 = bare ? 25.4 : snap(ext.x1, 2.54), y0 = bare ? 25.4 : snap(ext.y2 + 12.7, 2.54);
  const perRow = Math.max(1, Math.floor((Math.max(ext.x2 - ext.x1, 180) + BOX.gap) / (BOX.w + BOX.gap)));
  return project.sheets.slice(1).map((_, i) => ({ x: x0 + (i % perRow) * (BOX.w + BOX.gap), y: y0 + Math.floor(i / perRow) * BOX.row }));
}

/** How wide a text comes out as it is drawn here, about. */
const widthHere = (text: string, at: number): number => [...text].reduce((w, ch) => w + ('iIl1.,:;!|\' '.includes(ch) ? 0.32 : 'mwMW@'.includes(ch) ? 0.85 : 0.58), 0) * at;

/** Where KiCad has to be told a text of a part is, for it to stand where it does here. */
function fieldAt(c: SchComponent, pos: FieldPos, text: string, drawnAt: number): { x: number; y: number; angle: number; justify: string } {
  const angle = c.rot === 90 || c.rot === 270 ? 90 : 0;
  if (!c.mirror && c.rot === 0) return { x: pos.x, y: pos.y, angle, justify: justifyOf(pos) };
  const half = widthHere(text, drawnAt) / 2;
  return { x: pos.x + (pos.anchor === 'start' ? half : pos.anchor === 'end' ? -half : 0), y: pos.y, angle, justify: '' };
}

export interface WrittenSchematic {
  /** The top sheet first, then a file for every other sheet. */
  files: KicadFile[];
  /** The symbols of the design as a KiCad symbol library (.kicad_sym). */
  library: string;
  /** What could not be written as it is here, a sentence each. */
  warnings: string[];
}

/**
 * The schematic as KiCad files. `base` is the name of the KiCad project, which is also the name
 * of its files: KiCad keeps the references of the parts under it.
 */
export function writeKicadSchematic(project: Project, base: string): WrittenSchematic {
  const warnings: string[] = [];
  const entries = symbolEntries(project);
  const plainOnTop = plainNames(project);
  const root = rootId(project);
  const missing = new Set<string>(), bared = new Set<string>();

  // The files of the other sheets, and the names their boxes show.
  const fileNames = new Set<string>([`${base}.kicad_sch`.toLowerCase()]), boxNames = new Set<string>();
  const unique = (taken: Set<string>, want: string, make: (w: string, i: number) => string): string => {
    let name = make(want, 1);
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = make(want, i);
    taken.add(name.toLowerCase());
    return name;
  };
  const others = project.sheets.slice(1).map((sheet, i) => ({
    sheet,
    file: unique(fileNames, plain(sheet.name) || `sheet${i + 2}`, (w, k) => `${base}-${w}${k > 1 ? `_${k}` : ''}.kicad_sch`),
    name: unique(boxNames, sheet.name.trim() || `Sheet ${i + 2}`, (w, k) => (k > 1 ? `${w} (${k})` : w)),
  }));

  const write = (sheet: Sheet, index: number): string => {
    const top = index === 0;
    const bare = !sheet.components.length && !sheet.wires.length && !sheet.labels.length && !sheet.texts.length && !sheet.frames.length;
    // A sheet with nothing on it takes up no room: only the boxes count, where there are any.
    const ext = bare ? { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity } : { ...sheetExtent(project, sheet) };
    const boxes = top ? boxPlaces(project, ext, bare) : [];
    if (bare && !boxes.length) Object.assign(ext, { x1: MARGIN, y1: MARGIN, x2: MARGIN, y2: MARGIN });
    for (const b of boxes) {
      ext.x1 = Math.min(ext.x1, b.x);
      ext.y1 = Math.min(ext.y1, b.y - 3);
      ext.x2 = Math.max(ext.x2, b.x + BOX.w);
      ext.y2 = Math.max(ext.y2, b.y + BOX.h + 3);
    }
    const { paper, dx, dy } = pageFor(ext);
    const at = (x: number, y: number): string => `${n(x + dx)} ${n(y + dy)}`;
    const path = top ? `/${root}` : `/${root}/${sheetBoxId(sheet)}`;
    const body: string[] = [];

    const { tags, stubs } = tagsOf(project, sheet, top, plainOnTop);
    const { wires, dots } = joinedWires(project, { ...sheet, wires: [...sheet.wires, ...stubs], labels: tags.map((t) => ({ ...t.l, x: t.x, y: t.y })) });
    for (const d of dots) body.push(`(junction (at ${at(d.x, d.y)}) (diameter 0) (color 0 0 0 0) (uuid ${kicadId('dot', sheet.id, ptKey(d.x, d.y))}))`);
    for (const m of sheet.noConnects) body.push(`(no_connect (at ${at(m.x, m.y)}) (uuid ${kicadId('unused', m.id)}))`);
    for (const w of wires) body.push(`(wire (pts (xy ${at(w.x1, w.y1)}) (xy ${at(w.x2, w.y2)})) (stroke (width 0) (type default)) (uuid ${kicadId('wire', w.of, String(w.piece))}))`);

    for (const f of sheet.frames) {
      const look = frameLook(project, sheet, f), b = look.box;
      body.push(`(rectangle (start ${at(b.x1, b.y1)}) (end ${at(b.x2, b.y2)}) (stroke (width 0) (type dash)) (fill (type none)) (uuid ${kicadId('frame', f.id)}))`);
      if (f.title.trim()) body.push(`(text ${q(f.title)} (at ${at(look.title.x, look.title.y)} 0) ${effects(SIZE.title, 'left bottom')} (uuid ${kicadId('frame title', f.id)}))`);
      // All of what it does: KiCad has no other place for what does not fit below the frame here.
      const lines = f.note ? wrap(f.note, noteChars(b.x2 - b.x1), 99) : [];
      if (lines.length) body.push(`(text ${q(lines.join('\n'))} (at ${at(look.note.x, b.y2 + 0.6)} 0) ${effects(SIZE.note, 'left top')} (uuid ${kicadId('frame note', f.id)}))`);
    }
    for (const t of sheet.texts) if (t.text.trim()) body.push(`(text ${q(t.text)} (at ${at(t.x, t.y)} 0) ${effects(t.size, 'left bottom')} (uuid ${kicadId('text', t.id)}))`);

    for (const { l, x, y, plain: local } of tags) {
      const back = l.rot === 180 || l.rot === 270;
      if (local) body.push(`(label ${q(l.name)} (at ${at(x, y)} ${l.rot}) ${effects(SIZE.label, back ? 'right bottom' : 'left bottom')} (uuid ${kicadId('label', l.id)}))`);
      else body.push(`(global_label ${q(l.name)} (shape passive) (at ${at(x, y)} ${l.rot}) ${effects(SIZE.label, back ? 'right' : 'left')} (uuid ${kicadId('label', l.id)}))`);
    }

    const used = new Map<string, Entry>();
    for (const c of sheet.components) {
      const e = entries.of(c);
      if (!e) {
        missing.add(c.ref);
        continue;
      }
      used.set(e.name, e);
      const { def } = e, supply = e.net !== undefined;
      if (shown(def).length) bared.add(c.ref);
      const unit = c.unit ?? 1;
      // Mirrored and then turned by r here is turned by minus r and then mirrored there.
      const angle = c.mirror ? (360 - c.rot) % 360 : c.rot;
      body.push(`(symbol (lib_id ${q(`${LIB}:${e.name}`)}) (at ${at(c.x, c.y)} ${angle})${c.mirror ? ' (mirror y)' : ''} (unit ${unit}) (in_bom yes) (on_board yes) (dnp ${c.dnp ? 'yes' : 'no'}) (uuid ${symbolUuid(c.id)})`);
      const f = fieldPositions(c, def);
      const field = (name: string, text: string, pos: FieldPos, drawnAt: number, hide = false): void => {
        const p = fieldAt(c, pos, text, drawnAt);
        body.push(`  (property ${q(name)} ${q(text)} (at ${at(p.x, p.y)} ${p.angle}) ${effects(size(drawnAt), p.justify, hide)})`);
      };
      field('Reference', c.ref, f.ref, 1.3, supply);
      field('Value', supply ? e.net! : c.value, f.value, 1.2);
      const fp = supply ? undefined : findFootprint(project, c.footprintId);
      body.push(`  ${hidden('Footprint', fp ? `${LIB}:${footprintName(fp)}` : supply ? '' : c.footprintId ?? '', c.x + dx, c.y + dy)}`);
      body.push(`  ${hidden('Datasheet', datasheetOf(c), c.x + dx, c.y + dy)}`);
      for (const [k, v] of partFields(c)) body.push(`  ${hidden(k, v, c.x + dx, c.y + dy)}`);
      body.push(`  (instances (project ${q(base)} (path ${q(path)} (reference ${q(c.ref)}) (unit ${unit}))))`, ')');
    }

    others.forEach((o, i) => {
      const b = boxes[i];
      if (!b) return;
      body.push(
        `(sheet (at ${at(b.x, b.y)}) (size ${n(BOX.w)} ${n(BOX.h)}) (stroke (width 0.1524) (type solid)) (fill (color 0 0 0 0.0000)) (uuid ${sheetBoxId(o.sheet)})`,
        `  (property "Sheetname" ${q(o.name)} (at ${at(b.x, b.y - 0.7)} 0) ${effects(KICAD_TEXT, 'left bottom')})`,
        `  (property "Sheetfile" ${q(o.file)} (at ${at(b.x, b.y + BOX.h + 0.6)} 0) ${effects(KICAD_TEXT, 'left top')})`,
        `  (instances (project ${q(base)} (path ${q(`/${root}`)} (page ${q(String(i + 2))}))))`,
        ')',
      );
    });

    const out = [
      `(kicad_sch (version ${VERSION}) (generator ${GENERATOR})`,
      `  (uuid ${top ? root : kicadId('file', sheet.id)})`,
      `  (paper ${paper})`,
      `  (title_block (title ${q(project.name)}) (comment 1 ${q(sheet.name)}))`,
      '  (lib_symbols',
      ...[...used.values()].flatMap((e) => inset(libSymbol(e, `${LIB}:`), '    ')),
      '  )',
      ...inset(body),
    ];
    if (top) out.push('  (sheet_instances (path "/" (page "1")))');
    out.push(')');
    return `${out.join('\n')}\n`;
  };

  const files: KicadFile[] = project.sheets.length
    ? [{ name: `${base}.kicad_sch`, text: write(project.sheets[0], 0) }, ...others.map((o, i) => ({ name: o.file, text: write(o.sheet, i + 1) }))]
    : [];
  const library = `${[`(kicad_symbol_lib (version ${LIB_VERSION}) (generator ${GENERATOR})`, ...entries.all().flatMap((e) => inset(libSymbol(e, ''))), ')'].join('\n')}\n`;

  const some = (refs: Set<string>): string => {
    const l = [...refs];
    return l.length > 6 ? `${l.slice(0, 6).join(', ')} and ${l.length - 6} more` : l.join(', ');
  };
  if (missing.size) warnings.push(`Left out, because their symbol is not in the project: ${some(missing)}.`);
  if (bared.size) warnings.push(`Hidden supply pins are written as pins that show, since KiCad would join hidden ones by their names alone: ${some(bared)}.`);
  return { files, library, warnings };
}
