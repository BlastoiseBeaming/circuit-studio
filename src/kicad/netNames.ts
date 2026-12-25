// What KiCad calls every net of a design that is written for it. A board has to carry these
// names for KiCad to find it in agreement with its schematic ("Update PCB from schematic"
// then has nothing to change).
//
// Taken from what KiCad 10 itself named the nets of ten designs written by this program (see
// checks/kicad_export.py, which compares them all again), and from KiCad's source
// (SCH_PIN::GetDefaultNetName, CONNECTION_SUBGRAPH::ResolveDrivers):
//  - A net with a name keeps it. One named by a plain label on the top sheet has a stroke in
//    front ("/NAME"). A stroke inside a name is written {slash}.
//  - A net without a name is called after one of its pins: "Net-(U1-OUT)" after a pin with a
//    name, "Net-(R1-Pad2)" after one without. A pin with a name is preferred; among equals the
//    name that comes first as a text ("R10" before "R9") wins. A part of several units gets
//    the unit's letter behind its reference when the pin has a name ("U2B").
//  - A pin joined to nothing has a net of its own, "unconnected-(U1-EN-Pad5)".
import type { Project, SchComponent, SymbolDef, SymPin } from '../core/types';
import { buildNetlist } from '../core/netlist';
import { findSymbol } from '../library';

/** A name as KiCad keeps it inside a net's name. */
export const escapeName = (s: string): string => s.replace(/[\r\n]/g, '').replace(/\//g, '{slash}');
/** A name KiCad wrote, as it is meant. */
export const unescapeName = (s: string): string => s.replace(/\{slash\}/g, '/');

const shown = (name: string): string => (name === '~' ? '' : name);
const unitsOf = (def: SymbolDef): number => Math.max(1, def.units ?? 1, ...def.pins.map((p) => p.unit ?? 1));
/** KiCad's letter for a unit: A, B ... Z, AA. */
const letter = (unit: number): string => {
  let s = '';
  for (let n = unit; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

/** What KiCad calls a net after this pin: with `lone`, the net of a pin that is joined to nothing. */
function afterPin(ref: string, c: SchComponent, def: SymbolDef, pin: SymPin, lone: boolean): string {
  const unit = c.unit ?? 1, name = shown(pin.name);
  const prefix = lone ? 'unconnected-(' : 'Net-(';
  if (!name || name === pin.number) return `${prefix}${ref}-Pad${escapeName(pin.number)})`;
  // Several pins of one name on the part: the number says which. A pin the symbol marks as not
  // connected does not count as another of the name (KiCad counts only pins of the same kind).
  const twice = def.pins.some((q) => (q.unit === undefined || q.unit === unit) && q.number !== pin.number && shown(q.name) === name && q.type !== 'no_connect');
  return `${prefix}${ref}${unitsOf(def) > 1 ? letter(unit) : ''}-${escapeName(name)}${lone || twice ? `-Pad${escapeName(pin.number)}` : ''})`;
}

export interface KicadNets {
  /** KiCad's name for a net, given the name it has here. A net the schematic does not have keeps its name. */
  name: (here: string) => string;
  /** The net KiCad gives a pin that is joined to nothing, by reference and pin number. */
  lone: (ref: string, pin: string) => string | undefined;
}

/**
 * KiCad's name for every net of the schematic. `plain` are the names written as plain labels
 * on the top sheet (writeSchematic.ts says which those are).
 */
export function kicadNetNames(project: Project, plain: Set<string>): KicadNets {
  const parts = new Map<string, SchComponent>();
  for (const s of project.sheets) for (const c of s.components) parts.set(c.id, c);
  const names = new Map<string, string>(), alone = new Map<string, string>();
  for (const net of buildNetlist(project).netlist.nets) {
    if (net.named) {
      names.set(net.name, `${plain.has(net.name) ? '/' : ''}${escapeName(net.name)}`);
      continue;
    }
    const lone = net.pins.length === 1;
    const made: string[] = [];
    for (const p of net.pins) {
      const c = parts.get(p.compId), def = c && findSymbol(project, c.symbolId);
      const pin = def?.pins.find((q) => q.number === p.pin && (q.unit === undefined || q.unit === (c!.unit ?? 1)));
      if (c && def && pin) made.push(afterPin(p.ref, c, def, pin, lone));
    }
    if (!made.length) continue;
    // A name made from a pad's number is the last choice; else the first as a text.
    const poor = (n: string): boolean => n.includes('-Pad');
    made.sort((a, b) => Number(poor(a)) - Number(poor(b)) || (a < b ? -1 : a > b ? 1 : 0));
    names.set(net.name, made[0]);
    if (lone) alone.set(`${net.pins[0].ref}.${net.pins[0].pin}`, made[0]);
  }
  return { name: (here) => names.get(here) ?? escapeName(here), lone: (ref, pin) => alone.get(`${ref}.${pin}`) };
}
