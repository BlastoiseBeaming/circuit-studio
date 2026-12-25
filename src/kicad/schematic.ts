// KiCad schematic files (.kicad_sch) as sheets of this program.
//
// What differs:
//  - A placed symbol: KiCad turns it by its angle and then mirrors what is on
//    the page (`mirror y` left to right, `mirror x` top to bottom). This
//    program mirrors left to right first and turns afterwards. The same
//    picture comes out with: mirror y -> mirror, turned by minus the angle;
//    mirror x -> mirror, turned by 180 minus the angle.
//  - Names: here every label of one name is one net on all sheets. In KiCad
//    that holds for global labels and power symbols only; a plain label names
//    a net within its sheet, and a hierarchical label is joined to the pin of
//    that name on the sheet's box in the sheet above. So plain labels on
//    sheets below the top one and hierarchical labels get their sheet's name
//    in front, the way KiCad itself names such nets.
//  - A sheet used in several places is one file in KiCad. Here it becomes one
//    sheet for every place, each with its own references.
import type { NetLabel, PartInfo, Rot, SchComponent, Sheet, SymbolDef } from '../core/types';
import { pointInsideSeg, schToWorld } from '../core/geom';
import { uid } from '../core/ids';
import { newSheet } from '../core/project';
import { partOf } from './board';
import type { Notes } from './footprint';
import { flag, kid, kids, num, points, prop, str, type SxList } from './sexpr';
import { tidy } from './shapes';
import { readSymbols } from './symbol';
import { type DrawnBox, drawnBoxes, framesFromBoxes } from './frames';
import { unescapeName } from './netNames';

export interface SchFile {
  /** File name, with or without folders. */
  name: string;
  root: SxList;
}

export interface ReadSchematic {
  sheets: Sheet[];
  symbols: Record<string, SymbolDef>;
  /** Component id -> the footprint KiCad names for it ("Lib:Name"). */
  footprintOf: Map<string, string>;
  /** Labels that stand for the joint between a sheet and the one above: the pins of its box, and its own hierarchical labels. */
  joints: Set<string>;
  title: string;
}

const base = (name: string): string => name.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
const stem = (name: string): string => base(name).replace(/\.kicad_sch$/, '');
/** A file's name as a sheet's name: as it is written, without folders and ending. */
const shown = (name: string): string => name.replace(/\\/g, '/').split('/').pop()!.replace(/\.kicad_sch$/i, '');
const quarter = (deg: number): Rot => ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as Rot;

/**
 * Read the sheets of a design. `top` is the name of the project (the top sheet's file name
 * without its ending); without it the top sheet is the one no other sheet refers to.
 */
export function readSchematics(files: SchFile[], top: string | undefined, notes: Notes): ReadSchematic {
  for (const f of files) if (f.root[0] !== 'kicad_sch') throw new Error(`${f.name} is not a KiCad schematic file`);
  const byName = new Map(files.map((f) => [base(f.name), f]));
  const sheetFile = (s: SxList): string => prop(s, 'Sheetfile') ?? prop(s, 'Sheet file') ?? '';
  const used = new Set(files.flatMap((f) => kids(f.root, 'sheet').map((s) => base(sheetFile(s)))));
  let roots = files.filter((f) => !used.has(base(f.name)));
  const named = top ? files.find((f) => stem(f.name) === top.toLowerCase()) : undefined;
  if (named) roots = [named, ...roots.filter((f) => f !== named && !used.has(base(f.name)))];
  if (!roots.length) roots = [files[0]];

  const symbols: Record<string, SymbolDef> = {};
  const defsOf = new Map<SchFile, Map<string, SymbolDef>>();
  const defs = (f: SchFile): Map<string, SymbolDef> => {
    let d = defsOf.get(f);
    if (!d) {
      d = readSymbols(kids(kid(f.root, 'lib_symbols'), 'symbol'), notes);
      defsOf.set(f, d);
    }
    return d;
  };

  const sheets: Sheet[] = [];
  /** The boxes drawn on each sheet; they become frames once every symbol is known. */
  const boxesOf = new Map<Sheet, DrawnBox[]>();
  const footprintOf = new Map<string, string>();
  const joints = new Set<string>();
  const refs = new Map<string, number>();
  const names = new Set<string>();
  const unique = (want: string): string => {
    let name = want.trim() || 'Sheet', i = 2;
    while (names.has(name)) name = `${want} (${i++})`;
    names.add(name);
    return name;
  };
  let title = '';

  /**
   * One sheet as it is used in one place. `path` is how KiCad names that place: the ids of
   * the sheet boxes that lead to it.
   */
  const place = (f: SchFile, path: string, name: string, old: Map<string, { ref?: string; unit?: number }>, depth: number): void => {
    if (depth > 12) {
      notes.add('sheets nested deeper than twelve levels, left out');
      return;
    }
    const sheet = newSheet(unique(name));
    sheets.push(sheet);
    const lib = defs(f);
    // Below the top sheet a plain label names a net of its own sheet only.
    const scoped = (label: string): string => (depth > 0 ? `${sheet.name}/${label}` : label);
    const label = (node: SxList, written: string, kind: 'plain' | 'global' | 'joint' = 'plain'): void => {
      // KiCad writes a stroke inside a name as {slash}.
      const text = unescapeName(written);
      // Names of whole groups of wires are not nets.
      if (/[[{]/.test(text.replace(/~\{[^}]*\}/g, ''))) {
        notes.add('names of buses (groups of wires), left out');
        return;
      }
      const at = kid(node, 'at');
      const l: NetLabel = { id: uid('l'), x: tidy(num(at, 1)), y: tidy(num(at, 2)), name: text, rot: quarter(num(at, 3)) };
      // KiCad writes a plain label above the wire it names; the other kinds are flags at the wire's level.
      if (kind === 'plain' && l.rot === 0) l.over = true;
      sheet.labels.push(l);
      if (kind === 'joint') joints.add(l.id);
    };

    /** Where pins are, and where the flags stood that are left out. */
    const pinSpots: { x: number; y: number }[] = [], flags: { x: number; y: number }[] = [];
    for (const s of kids(f.root, 'symbol')) {
      const libName = str(kid(s, 'lib_name'), 1) ?? str(kid(s, 'lib_id'), 1) ?? '';
      const def = lib.get(libName) ?? lib.get(str(kid(s, 'lib_id'), 1) ?? '');
      if (!def) {
        notes.add('parts whose symbol is not in the file, left out', prop(s, 'Reference') ?? libName);
        continue;
      }
      const value = prop(s, 'Value') ?? def.defaultValue ?? def.name;
      // Only there to quiet KiCad's own check; as a power symbol it would join every net it sits on.
      if (def.power && (/(^|:)PWR_FLAG$/.test(libName) || value === 'PWR_FLAG')) {
        const at = kid(s, 'at'), pin = def.pins[0];
        flags.push(schToWorld({ x: num(at, 1), y: num(at, 2), rot: quarter(num(at, 3)) }, pin?.x ?? 0, pin?.y ?? 0));
        notes.add('power flags, left out: they only serve KiCad\'s own check');
        continue;
      }
      const id = str(kid(s, 'uuid'), 1) ?? '';
      // Where this very place of the sheet says which reference the part has.
      let ref = prop(s, 'Reference') ?? `${def.refPrefix}?`;
      let unit = num(kid(s, 'unit'), 1, 1);
      const here = kids(kid(s, 'instances'), 'project').flatMap((p) => kids(p, 'path'));
      const mine = here.find((p) => str(p, 1) === path) ?? (here.length === 1 ? here[0] : undefined) ?? undefined;
      const was = old.get(`${path.split('/').slice(2).map((k) => `/${k}`).join('')}/${id}`);
      const r = str(kid(mine, 'reference'), 1) ?? was?.ref;
      if (r) ref = r;
      unit = num(kid(mine, 'unit'), 1, was?.unit ?? unit);
      if (!def.power && /\?$/.test(ref)) {
        const prefix = ref.replace(/\?+$/, '') || def.refPrefix;
        const n = (refs.get(prefix) ?? 900) + 1;
        refs.set(prefix, n);
        ref = `${prefix}${n}`;
        notes.add('parts without a number in KiCad, numbered from 901');
      }
      const at = kid(s, 'at');
      const angle = num(at, 3), mirror = str(kid(s, 'mirror'), 1);
      const c: SchComponent = {
        id: uid('c'), symbolId: def.id, ref, value,
        x: tidy(num(at, 1)), y: tidy(num(at, 2)),
        rot: quarter(mirror === 'y' ? -angle : mirror === 'x' ? 180 - angle : angle),
      };
      if (mirror === 'x' || mirror === 'y') c.mirror = true;
      if ((def.units ?? 1) > 1 || unit > 1) c.unit = unit;
      if (flag(s, 'dnp')) c.dnp = true;
      const fields: Record<string, string> = {};
      for (const p of kids(s, 'property')) {
        const k = str(p, 1) ?? '', v = str(p, 2) ?? '';
        if (v && v !== '~' && !['Reference', 'Value', 'Footprint'].includes(k) && !k.startsWith('ki_')) fields[k] = v;
      }
      const part: PartInfo | undefined = partOf(fields);
      const datasheet = fields.Datasheet;
      if (part || (datasheet && /^https?:/i.test(datasheet))) c.part = { ...(part ?? {}), ...(datasheet && /^https?:/i.test(datasheet) ? { datasheet } : {}) };
      if (Object.keys(fields).length) c.props = fields;
      const fp = prop(s, 'Footprint');
      // A part KiCad keeps off the board has no footprint here, which is how this program says the same.
      if (!def.power && fp && fp !== '~' && str(kid(s, 'on_board'), 1) !== 'no') footprintOf.set(c.id, fp);
      sheet.components.push(c);
      for (const pin of def.pins) if (pin.unit === undefined || pin.unit === (c.unit ?? 1)) pinSpots.push(schToWorld(c, pin.x, pin.y));
      // A hidden supply pin is joined by KiCad to the net of its own name without a wire.
      if (!def.power) {
        for (const pin of def.pins) {
          if (!pin.hidden || pin.type !== 'power_in' || !pin.name || pin.name === '~') continue;
          if (pin.unit !== undefined && pin.unit !== (c.unit ?? 1)) continue;
          const p = schToWorld(c, pin.x, pin.y);
          sheet.labels.push({ id: uid('l'), x: p.x, y: p.y, name: pin.name, rot: 0 });
          notes.add('hidden supply pins, now named where they are so that they stay connected');
        }
      }
    }

    for (const w of kids(f.root, 'wire')) {
      const p = points(w).map(tidy);
      for (let i = 0; i + 3 < p.length; i += 2) {
        if (Math.abs(p[i] - p[i + 2]) < 1e-6 && Math.abs(p[i + 1] - p[i + 3]) < 1e-6) continue;
        sheet.wires.push({ id: uid('w'), x1: p[i], y1: p[i + 1], x2: p[i + 2], y2: p[i + 3] });
      }
    }
    if (kids(f.root, 'bus').length || kids(f.root, 'bus_entry').length) notes.add('buses (groups of wires drawn as one line), left out: their wires are joined by their names');
    for (const j of kids(f.root, 'junction')) sheet.junctions.push({ id: uid('j'), x: tidy(num(kid(j, 'at'), 1)), y: tidy(num(kid(j, 'at'), 2)) });
    for (const n of kids(f.root, 'no_connect')) sheet.noConnects.push({ id: uid('n'), x: tidy(num(kid(n, 'at'), 1)), y: tidy(num(kid(n, 'at'), 2)) });
    for (const l of kids(f.root, 'label')) label(l, scoped(str(l, 1) ?? ''));
    for (const l of kids(f.root, 'global_label')) label(l, str(l, 1) ?? '', 'global');
    for (const l of kids(f.root, 'hierarchical_label')) label(l, `${sheet.name}/${str(l, 1) ?? ''}`, 'joint');
    for (const t of kids(f.root, 'text')) {
      const at = kid(t, 'at'), text = str(t, 1) ?? '';
      if (text.trim()) sheet.texts.push({ id: uid('x'), x: tidy(num(at, 1)), y: tidy(num(at, 2)), text, size: num(kid(kid(kid(t, 'effects'), 'font'), 'size'), 1, 1.27) || 1.27 });
    }
    boxesOf.set(sheet, drawnBoxes(f.root, notes));

    // A short wire that led to a flag and to nothing else would now hang in the air: it goes with the flag.
    const at = (a: { x: number; y: number }, x: number, y: number): boolean => Math.abs(a.x - x) < 1e-3 && Math.abs(a.y - y) < 1e-3;
    for (const flag of flags) {
      const ends = sheet.wires.filter((w) => at(flag, w.x1, w.y1) || at(flag, w.x2, w.y2));
      if (ends.length !== 1) continue;
      const held = pinSpots.some((k) => at(flag, k.x, k.y)) || [...sheet.labels, ...sheet.junctions].some((k) => at(flag, k.x, k.y))
        || sheet.wires.some((w) => pointInsideSeg(flag.x, flag.y, w.x1, w.y1, w.x2, w.y2, 1e-3));
      if (!held) sheet.wires = sheet.wires.filter((w) => w !== ends[0]);
    }

    // The boxes that stand for the sheets below: a note where the box was, a name at each of its pins.
    for (const box of kids(f.root, 'sheet')) {
      const file = sheetFile(box);
      const child = byName.get(base(file));
      const wanted = prop(box, 'Sheetname') ?? prop(box, 'Sheet name') ?? stem(file);
      const at = kid(box, 'at');
      if (!child) {
        notes.add('sheets whose file was not opened along with the others', file || wanted);
        sheet.texts.push({ id: uid('x'), x: tidy(num(at, 1)), y: tidy(num(at, 2)), text: `Sheet "${wanted}" (${file}) was not opened`, size: 1.5 });
        continue;
      }
      const before = sheets.length;
      place(child, `${path}/${str(kid(box, 'uuid'), 1) ?? ''}`, wanted, old, depth + 1);
      const made = sheets[before];
      if (!made) continue;
      sheet.texts.push({ id: uid('x'), x: tidy(num(at, 1)), y: tidy(num(at, 2) - 1), text: `Sheet: ${made.name}`, size: 1.5 });
      for (const pin of kids(box, 'pin')) {
        const p = kid(pin, 'at');
        const l: NetLabel = { id: uid('l'), x: tidy(num(p, 1)), y: tidy(num(p, 2)), name: `${made.name}/${str(pin, 1) ?? ''}`, rot: quarter(num(p, 3)) };
        sheet.labels.push(l);
        joints.add(l.id);
      }
    }
  };

  for (const f of roots) {
    // KiCad 6 kept the references of all sheets in a list on the top sheet.
    const old = new Map<string, { ref?: string; unit?: number }>();
    for (const p of kids(kid(f.root, 'symbol_instances'), 'path')) old.set(str(p, 1) ?? '', { ref: str(kid(p, 'reference'), 1), unit: kid(p, 'unit') ? num(kid(p, 'unit'), 1, 1) : undefined });
    title ||= str(kid(kid(f.root, 'title_block'), 'title'), 1) ?? '';
    place(f, `/${str(kid(f.root, 'uuid'), 1) ?? ''}`, roots.length > 1 || files.length > 1 ? shown(f.name) : 'Sheet 1', old, 0);
  }
  for (const d of defsOf.values()) for (const def of d.values()) symbols[def.id] ??= def;
  for (const [sheet, boxes] of boxesOf) framesFromBoxes(symbols, sheet, boxes);
  return { sheets, symbols: keepUsed(symbols, sheets), footprintOf, joints, title };
}

/** Only the symbols that are placed: a KiCad file carries each one it uses, and nothing else is wanted. */
function keepUsed(symbols: Record<string, SymbolDef>, sheets: Sheet[]): Record<string, SymbolDef> {
  const ids = new Set(sheets.flatMap((s) => s.components.map((c) => c.symbolId)));
  return Object.fromEntries(Object.entries(symbols).filter(([id]) => ids.has(id)));
}
