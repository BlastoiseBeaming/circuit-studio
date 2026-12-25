// Opens a KiCad design as a project of this program: the schematic sheets
// (.kicad_sch), the board (.kicad_pcb) and the rules of the project file
// (.kicad_pro), whichever of them are given. Symbol and footprint files
// (.kicad_sym, .kicad_mod) are read as parts to place.
//
// A KiCad design is several files. They are read together, and joined the way
// this program joins schematic and board: by the reference of each part.
import type { FootprintDef, PinType, Project, SymbolDef } from '../core/types';
import { addComponent, connectPinToNet } from '../core/build';
import { buildNetlist, componentPins } from '../core/netlist';
import { newBoard, newProject, newSheet } from '../core/project';
import { uid } from '../core/ids';
import { builtinFootprints, getBuiltinFootprint, getBuiltinSymbol } from '../library';
import { boxSymbol, type BoxPin } from '../library/symbols';
import { type ReadBoard, readBoard, rulesFromPro } from './board';
import { type Notes, readFootprint } from './footprint';
import { footprintName, LIB } from './ids';
import { readSchematics, type ReadSchematic } from './schematic';
import { kids, readSx, type SxList } from './sexpr';
import { readSymbols } from './symbol';

export interface KicadFile {
  name: string;
  text: string;
}

export interface OpenedKicad {
  project: Project;
  /** What was read, in a few words. */
  read: string;
  /** What was left out or taken differently, a sentence each. */
  notes: string[];
}

export interface KicadParts {
  symbols: SymbolDef[];
  footprints: FootprintDef[];
  notes: string[];
}

const ending = (name: string): string => /\.([a-z_0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? '';
const stem = (name: string): string => name.replace(/\\/g, '/').split('/').pop()!.replace(/\.[a-z_0-9]+$/i, '');

export const isKicadFile = (name: string): boolean => /\.kicad_(pro|sch|pcb|mod|sym)$/i.test(name);
/** A file that holds parts to place, not a design. */
export const isKicadPartFile = (name: string): boolean => /\.kicad_(mod|sym)$/i.test(name);

/** Collects what was left out, counted, so that a thing that happens a hundred times is said once. */
class NoteBook implements Notes {
  private seen = new Map<string, { times: number; who: string[] }>();
  add(what: string, who?: string): void {
    const n = this.seen.get(what) ?? { times: 0, who: [] };
    n.times++;
    if (who && !n.who.includes(who)) n.who.push(who);
    this.seen.set(what, n);
  }
  list(): string[] {
    return [...this.seen].map(([what, n]) => {
      const names = n.who.length ? `: ${n.who.slice(0, 4).join(', ')}${n.who.length > 4 ? ` and ${n.who.length - 4} more` : ''}` : '';
      return `${what[0].toUpperCase()}${what.slice(1)}${n.times > 1 && n.who.length !== n.times ? ` (${n.times} times)` : ''}${names}.`;
    });
  }
}

const parse = (f: KicadFile): SxList => {
  try {
    return readSx(f.text);
  } catch (err) {
    throw new Error(`${f.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

let ownFootprints: Map<string, string> | undefined;

/** A footprint of this program's own library that is the same package as a KiCad one, going by KiCad's naming. */
export function builtinFootprintFor(kicadName: string): string | undefined {
  const n = kicadName.includes(':') ? kicadName.slice(kicadName.indexOf(':') + 1) : kicadName;
  // A design written by this program (kicad/writeSchematic.ts) names this program's own footprints.
  if (kicadName.startsWith(`${LIB}:`)) {
    ownFootprints ??= new Map(Object.values(builtinFootprints()).map((f) => [footprintName(f), f.id]));
    const own = ownFootprints.get(n);
    if (own) return own;
  }
  let m: RegExpExecArray | null;
  let id: string | undefined;
  if ((m = /^(R|C|L|LED)_(0201|0402|0603|0805|1206|1210|2512)_\d+Metric/.exec(n))) id = `${m[1]}_${m[2]}`;
  else if ((m = /^(SOIC|TSSOP|DIP|MSOP)-(\d+)[_-]/.exec(n))) id = `${m[1]}-${m[2]}`;
  else if ((m = /^SOT-23-(\d)/.exec(n))) id = `SOT-23-${m[1]}`;
  else if (/^SOT-23($|_)/.exec(n)) id = 'SOT-23';
  else if (/^SOT-223/.exec(n)) id = 'SOT-223';
  else if ((m = /^D_(SOD-123|SOD-323|SMA|SMB)($|_)/.exec(n))) id = `D_${m[1]}`;
  else if ((m = /^PinHeader_(\d)x(\d\d)_P2\.54mm_Vertical$/.exec(n))) id = `PinHeader_${m[1]}x${m[2]}_P2.54`;
  else if (/^TO-220-3_Vertical/.exec(n)) id = 'TO-220-3';
  return id && getBuiltinFootprint(id) ? id : undefined;
}

/**
 * Open the files of one KiCad design. Throws, in words meant for the person, when the files
 * are not a design this can read.
 */
export function openKicad(files: KicadFile[]): OpenedKicad {
  const notes = new NoteBook();
  const of = (ext: string): KicadFile[] => files.filter((f) => ending(f.name) === ext);
  const boards = of('kicad_pcb'), sheets = of('kicad_sch'), pros = of('kicad_pro');
  if (!boards.length && !sheets.length) throw new Error('none of these files is a KiCad schematic (.kicad_sch) or board (.kicad_pcb)');
  if (boards.length > 1) throw new Error(`these are ${boards.length} boards: open the files of one design at a time`);
  let pro: unknown;
  if (pros[0]) {
    try {
      pro = JSON.parse(pros[0].text);
    } catch {
      notes.add('the project file could not be read, so the design rules are this program\'s usual ones');
    }
  }
  const name = stem((pros[0] ?? boards[0] ?? sheets[0]).name);

  const board: ReadBoard | null = boards[0] ? readBoard(parse(boards[0]), notes, pro) : null;
  const sch: ReadSchematic | null = sheets.length ? readSchematics(sheets.map((f) => ({ name: f.name, root: parse(f) })), stem((pros[0] ?? boards[0] ?? sheets[0]).name), notes) : null;

  // Footprints given as files of their own serve parts whose footprint the board does not bring.
  const loose = new Map<string, FootprintDef>();
  for (const f of of('kicad_mod')) {
    const r = readFootprint(parse(f), null, notes);
    const id = `kicad:${stem(f.name)}`;
    loose.set(stem(f.name).toLowerCase(), { ...r.def, id, graphics: withLabel(r) });
  }

  const project: Project = { ...newProject(name), symbols: sch?.symbols ?? {}, footprints: board?.footprints ?? {} };
  if (board) project.board = board.board;
  else {
    project.board = newBoard();
    if (pro) project.board.rules = rulesFromPro(pro, project.board.rules);
  }

  if (sch) {
    project.sheets = sch.sheets.length ? sch.sheets : [newSheet()];
    settleNames(project, sch.joints);
    const onBoard = new Map((board?.board.components ?? []).map((c) => [c.ref, c]));
    for (const sheet of project.sheets) {
      for (const c of sheet.components) {
        const wanted = sch.footprintOf.get(c.id);
        if (!wanted) continue;
        // The board's own copy of the part is the footprint that is really used.
        const placed = onBoard.get(c.ref);
        const entry = (wanted.includes(':') ? wanted.slice(wanted.indexOf(':') + 1) : wanted).toLowerCase();
        const file = loose.get(entry);
        const own = builtinFootprintFor(wanted);
        if (placed) c.footprintId = placed.footprintId;
        else if (board?.libIds.get(wanted)?.length) c.footprintId = board.libIds.get(wanted)![0];
        else if (file) {
          project.footprints[file.id] = file;
          c.footprintId = file.id;
        } else if (own && fits(project, c.symbolId, own)) {
          c.footprintId = own;
          project.footprints[own] = getBuiltinFootprint(own)!;
          notes.add('footprints taken from this program\'s own library, because KiCad\'s were not among the files', `${own} for ${wanted}`);
        } else notes.add('parts left without a footprint, because it is in a KiCad library that was not among the files', `${c.ref} (${wanted})`);
      }
    }
    // A symbol's usual footprint is a name in KiCad's libraries, which means nothing here.
    for (const s of Object.values(project.symbols)) {
      if (!s.defaultFootprint) continue;
      const known = board?.libIds.get(s.defaultFootprint)?.[0] ?? builtinFootprintFor(s.defaultFootprint);
      if (known) s.defaultFootprint = known;
      else delete s.defaultFootprint;
    }
  }

  if (board && sch) matchNets(project, notes);
  else if (board) sheetFromBoard(project, board);

  const parts = project.sheets.reduce((n, s) => n + s.components.filter((c) => !c.ref.startsWith('#')).length, 0);
  const said: string[] = [];
  if (sch) said.push(`the schematic (${project.sheets.length} sheet${project.sheets.length === 1 ? '' : 's'}, ${parts} part${parts === 1 ? '' : 's'})`);
  if (board) {
    const b = project.board;
    said.push(`the board (${b.components.length} part${b.components.length === 1 ? '' : 's'}, ${b.tracks.length} track piece${b.tracks.length === 1 ? '' : 's'}, ${b.vias.length} via${b.vias.length === 1 ? '' : 's'}${b.zones.length ? `, ${b.zones.length} pour${b.zones.length === 1 ? '' : 's'}` : ''})`);
  }
  if (board && !sch) notes.add('no schematic was among the files: one was made from the board\'s connections, a box for every part. "Arrange and wire" draws it properly');
  if (sch && !board) notes.add('no board was among the files: "Update from schematic" on the PCB page puts the parts on a new one');
  if (!pro && board) notes.add('no project file (.kicad_pro) was among the files, so clearances are checked against this program\'s usual rules, not the design\'s own');
  return { project, read: said.join(' and '), notes: notes.list() };
}

/**
 * A net that runs from one sheet into another is named on both sides of the joint: "Driver/IN"
 * at the pin of the sheet's box and at the label inside. Where such a net has a name of its own
 * as well ("SIG"), it would carry two names. The joint then takes the net's own name, on both
 * sides, which joins the same wires and leaves the net with one name.
 */
function settleNames(project: Project, joints: Set<string>): void {
  if (!joints.size) return;
  for (let round = 0; round < 12; round++) {
    const { nameConflicts } = buildNetlist(project);
    const labels = project.sheets.flatMap((s) => s.labels);
    // Names that only joints carry: they can change without anyone missing them.
    const own = new Set(labels.filter((l) => !joints.has(l.id)).map((l) => l.name));
    const made = new Set(labels.filter((l) => joints.has(l.id)).map((l) => l.name).filter((n) => !own.has(n)));
    const rename = new Map<string, string>();
    for (const c of nameConflicts) {
      const real = c.names.filter((n) => !made.has(n));
      const to = real.includes(c.chosen) ? c.chosen : real[0] ?? c.chosen;
      for (const n of c.names) if (made.has(n) && n !== to) rename.set(n, to);
    }
    if (!rename.size) return;
    for (const l of labels) if (joints.has(l.id) && rename.has(l.name)) l.name = rename.get(l.name)!;
  }
}

/** A footprint's drawings with its reference label, for a footprint that is not on a board. */
function withLabel(r: ReturnType<typeof readFootprint>): FootprintDef['graphics'] {
  const t = r.refText;
  return t && !t.hidden ? [...r.def.graphics, { kind: 'text', layer: 'silk', text: '%R', x: t.x, y: t.y, size: t.size, ...(t.rot ? { rot: t.rot } : {}) }] : r.def.graphics;
}

/** Every pin of the symbol has a pad of its number on the footprint. */
function fits(project: Project, symbolId: string, footprintId: string): boolean {
  const sym = project.symbols[symbolId], fp = getBuiltinFootprint(footprintId);
  if (!sym || !fp) return false;
  const pads = new Set(fp.pads.map((p) => p.number));
  return sym.pins.every((p) => pads.has(p.number));
}

/**
 * The board names its nets as KiCad did ("/SDA", "Net-(R1-Pad1)"); the schematic read here names
 * them its own way. Where a net of the board holds the same pins as one of the schematic, the
 * board takes the schematic's name, so that the two agree like a design made here.
 */
function matchNets(project: Project, notes: Notes): void {
  const { netlist } = buildNetlist(project);
  const board = project.board;
  // Which nets of the one hold pins of which nets of the other.
  const inSch = new Map<string, Set<string>>(), onBoard = new Map<string, Set<string>>();
  const link = (m: Map<string, Set<string>>, k: string, v: string): void => void (m.get(k) ?? m.set(k, new Set()).get(k)!).add(v);
  for (const c of board.components) {
    for (const [pad, net] of Object.entries(c.padNets)) {
      const s = netlist.pinNet[`${c.ref}.${pad}`];
      if (!s) continue;
      link(inSch, net, s);
      link(onBoard, s, net);
    }
  }
  // A name is carried over only where the two nets are the same net: each holds pins of the other and of no third.
  // Where they differ the board keeps KiCad's name, and the board check shows the difference.
  const taken = new Set(board.components.flatMap((c) => Object.values(c.padNets)));
  const rename = new Map<string, string>();
  for (const [net, s] of inSch) {
    const [to] = [...s];
    if (s.size !== 1 || to === net || onBoard.get(to)?.size !== 1 || taken.has(to)) continue;
    rename.set(net, to);
  }
  const now = (n: string): string => rename.get(n) ?? n;
  for (const c of board.components) for (const pad of Object.keys(c.padNets)) c.padNets[pad] = now(c.padNets[pad]);
  for (const t of board.tracks) t.net = now(t.net);
  for (const v of board.vias) v.net = now(v.net);
  for (const z of board.zones) z.net = now(z.net);
  if (board.rules.netWidths) board.rules.netWidths = Object.fromEntries(Object.entries(board.rules.netWidths).map(([k, v]) => [now(k), v]));

  const refs = new Set(netlist.components.map((c) => c.ref));
  const lone = board.components.filter((c) => !refs.has(c.ref)).map((c) => c.ref);
  if (lone.length) notes.add('parts that are on the board but not in the schematic (the board check lists them)', lone.slice(0, 6).join(', ') + (lone.length > 6 ? ` and ${lone.length - 6} more` : ''));
}

const TYPES: Record<string, PinType> = {
  input: 'input', output: 'output', bidirectional: 'bidirectional', tri_state: 'tristate', passive: 'passive', free: 'passive', unspecified: 'passive',
  power_in: 'power_in', power_out: 'power_out', open_collector: 'open_collector', open_emitter: 'open_emitter', no_connect: 'no_connect',
};

/**
 * A board without its schematic: draw one from the board's own connections, so that the design
 * can be worked on like any other (and "Update from schematic" does not clear the board).
 */
function sheetFromBoard(project: Project, read: ReadBoard): void {
  const sheet = project.sheets[0];
  const natural = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });
  const shapes = new Map<string, string>();
  let x = 40, y = 30;
  for (const c of [...project.board.components].sort((a, b) => natural(a.ref, b.ref))) {
    const fp = project.footprints[c.footprintId];
    const numbers = [...new Set((fp?.pads ?? []).filter((p) => p.type !== 'npth' && p.number).map((p) => p.number))].sort(natural);
    const prefix = c.ref.replace(/\d+$/, '') || 'U';
    const info = read.pins.get(c.ref);
    const two = numbers.length === 2 && numbers[0] === '1' && numbers[1] === '2';
    const plain = two ? ({ R: 'R', C: 'C', L: 'L', D: /led/i.test(`${fp?.name} ${c.value}`) ? 'LED' : 'D', LED: 'LED', FB: 'FB' } as Record<string, string>)[prefix] : undefined;
    let symbolId: string;
    if (plain && getBuiltinSymbol(plain)) symbolId = plain;
    // A part with nothing to connect (a hole, a logo) is on the schematic all the same, or the board would lose it.
    else if (!numbers.length) symbolId = 'MountingHole';
    else {
      const pin = (n: string): BoxPin => [n, info?.names[n] && info.names[n] !== n ? info.names[n] : '~', TYPES[info?.types[n] ?? ''] ?? 'passive'];
      const half = Math.ceil(numbers.length / 2);
      const left = numbers.slice(0, half).map(pin), right = numbers.slice(half).reverse().map(pin);
      const shape = JSON.stringify([left, right, prefix]);
      symbolId = shapes.get(shape) ?? `kicad:box:${fp?.name ?? c.footprintId}${shapes.size ? `#${shapes.size + 1}` : ''}`;
      if (!shapes.has(shape)) {
        shapes.set(shape, symbolId);
        project.symbols[symbolId] = boxSymbol({ id: symbolId, name: fp?.name ?? c.value, refPrefix: prefix, value: c.value, left, right, source: 'kicad' });
      }
    }
    const rows = Math.max(1, Math.ceil(numbers.length / 2));
    const height = rows * 2.54 + 12.7;
    if (y + height > 190) {
      y = 30;
      x += 76.2;
    }
    const comp = addComponent(project, sheet.id, { symbolId, x, y: y + height / 2, ref: c.ref, value: c.value, footprintId: c.footprintId, ...(c.part ? { part: c.part } : {}) });
    if (c.dnp) comp.dnp = true;
    for (const p of componentPins(project, comp)) {
      const net = c.padNets[p.pin.number];
      if (net) connectPinToNet(project, sheet.id, comp.id, p.pin.number, net);
      else sheet.noConnects.push({ id: uid('n'), x: p.x, y: p.y });
    }
    y += height;
  }
}

/** Parts in symbol and footprint files: every symbol of a library, and the one footprint of each footprint file. */
export function readKicadParts(files: KicadFile[]): KicadParts {
  const notes = new NoteBook();
  const symbols: SymbolDef[] = [];
  const footprints: FootprintDef[] = [];
  for (const f of files) {
    const root = parse(f);
    if (root[0] === 'kicad_symbol_lib') {
      const lib = stem(f.name);
      // In a library file symbols go by their bare name; with the library's name they can be told apart here.
      for (const [name, def] of readSymbols(kids(root, 'symbol'), notes)) symbols.push({ ...def, id: `kicad:${lib}:${name}` });
    } else if (root[0] === 'footprint' || root[0] === 'module') {
      const r = readFootprint(root, null, notes);
      footprints.push({ ...r.def, id: `kicad:${stem(f.name)}`, graphics: withLabel(r) });
    } else throw new Error(`${f.name} holds neither symbols nor a footprint`);
  }
  // A symbol's usual footprint, where it is among the files or in this program's own library.
  const byName = new Map(footprints.map((fp) => [fp.name.toLowerCase(), fp.id]));
  for (const s of symbols) {
    if (!s.defaultFootprint) continue;
    const want = s.defaultFootprint, entry = (want.includes(':') ? want.slice(want.indexOf(':') + 1) : want).toLowerCase();
    const known = byName.get(entry) ?? builtinFootprintFor(want);
    if (known) s.defaultFootprint = known;
    else delete s.defaultFootprint;
  }
  return { symbols, footprints, notes: notes.list() };
}
