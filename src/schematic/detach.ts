// Takes one pin off its net on a drawn schematic without disturbing anyone else
// on that net.
//
// On a sheet with a name tag on every pin that is a matter of removing the tag.
// On a wired one the pin may sit at the end of a wire, on a corner that others
// share, or in the middle of a line that passes through it. So the wires are
// taken as a graph: cut everything that touches the pin, drop what is left
// hanging in the air, and if that splits the net or leaves it without its name,
// put the name on the pieces.
import type { Project, Sheet } from '../core/types';
import { buildNetlist, sheetPins } from '../core/netlist';
import { pointOnSeg, ptKey, samePt } from '../core/geom';
import { uid } from '../core/ids';
import { findSymbol } from '../library';
import { tidyWires } from './schgeom';

interface Node { x: number; y: number; pins: number; tags: number }

/** Disconnect the pin at (x, y). Mutates the sheet, which belongs to the draft project `d`. */
export function detachPin(d: Project, sheet: Sheet, x: number, y: number): void {
  const here = ptKey(x, y);
  const before = buildNetlist(d);
  const isPower = (id: string) => !!findSymbol(d, id)?.power;

  // Points where something sits on, ends at or branches off a wire.
  const nodes = new Map<string, Node>();
  const node = (px: number, py: number): Node => {
    const k = ptKey(px, py);
    let n = nodes.get(k);
    if (!n) nodes.set(k, (n = { x: px, y: py, pins: 0, tags: 0 }));
    return n;
  };
  for (const w of sheet.wires) {
    node(w.x1, w.y1);
    node(w.x2, w.y2);
  }
  for (const p of sheetPins(d, sheet)) {
    if (isPower(p.comp.symbolId)) node(p.x, p.y).tags++;
    else node(p.x, p.y).pins++;
  }
  for (const l of sheet.labels) node(l.x, l.y).tags++;
  for (const j of sheet.junctions) node(j.x, j.y);

  // Wires cut up into pieces from one such point to the next.
  interface Piece { a: string; b: string; net: string | undefined }
  const pieces: Piece[] = [];
  const spots = [...nodes.entries()];
  for (const w of sheet.wires) {
    const on = spots
      .filter(([, n]) => pointOnSeg(n.x, n.y, w.x1, w.y1, w.x2, w.y2, 1e-3))
      .sort(([, m], [, n]) => Math.hypot(m.x - w.x1, m.y - w.y1) - Math.hypot(n.x - w.x1, n.y - w.y1));
    for (let i = 1; i < on.length; i++) pieces.push({ a: on[i - 1][0], b: on[i][0], net: before.wireNet[w.id] });
  }
  const around = (k: string, list: Piece[]) => list.filter((p) => p.a === k || p.b === k);
  /** Everything reachable from a point over the given pieces. */
  const reach = (k: string, list: Piece[]): Set<string> => {
    const seen = new Set([k]);
    const todo = [k];
    for (let n = todo.pop(); n !== undefined; n = todo.pop()) {
      for (const p of around(n, list)) {
        const m = p.a === n ? p.b : p.a;
        if (seen.has(m)) continue;
        seen.add(m);
        todo.push(m);
      }
    }
    return seen;
  };
  const whole = reach(here, pieces);
  const net = [...whole].flatMap((k) => around(k, pieces)).find((p) => p.net)?.net;
  const named = net !== undefined && !!before.netlist.nets.find((n) => n.name === net)?.named;

  let kept = pieces.filter((p) => p.a !== here && p.b !== here);
  const own = (p: Piece) => whole.has(p.a);
  // What the cut left hanging: a loose end holds nothing.
  for (;;) {
    const next = kept.filter((p) => !own(p) || [p.a, p.b].every((k) => {
      const n = nodes.get(k)!;
      return n.pins > 0 || n.tags > 0 || around(k, kept).length > 1;
    }));
    if (next.length === kept.length) break;
    kept = next;
  }

  // The parts the rest of the net has fallen into.
  const bits: Set<string>[] = [];
  for (const k of whole) if (k !== here && !bits.some((b) => b.has(k))) bits.push(reach(k, kept));
  const count = (b: Set<string>, what: 'pins' | 'tags') => [...b].reduce((n, k) => n + nodes.get(k)![what], 0);
  const alive = bits.filter((b) => count(b, 'pins') > 0);
  const gone = new Set([here, ...bits.filter((b) => !alive.includes(b)).flatMap((b) => [...b])]);

  // Tags on the pin itself, and those that only served it.
  sheet.labels = sheet.labels.filter((l) => !gone.has(ptKey(l.x, l.y)));
  sheet.components = sheet.components.filter((c) => !(isPower(c.symbolId) && gone.has(ptKey(c.x, c.y))));
  sheet.junctions = sheet.junctions.filter((j) => !gone.has(ptKey(j.x, j.y)));
  sheet.noConnects = sheet.noConnects.filter((n) => !samePt(n.x, n.y, x, y, 1e-3));
  const untouched = sheet.wires.filter((w) => !whole.has(ptKey(w.x1, w.y1)));
  sheet.wires = [
    ...untouched,
    ...kept.filter((p) => own(p) && !gone.has(p.a)).map((p) => {
      const a = nodes.get(p.a)!, b = nodes.get(p.b)!;
      return { id: uid('w'), x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    }),
  ];
  for (const b of alive) {
    if (net === undefined || count(b, 'tags') > 0 || (alive.length === 1 && !named)) continue;
    // Where the cut was, so that the name shows what used to be joined there.
    const at = [...b].map((k) => nodes.get(k)!).reduce((m, n) => (Math.hypot(n.x - x, n.y - y) < Math.hypot(m.x - x, m.y - y) ? n : m));
    sheet.labels.push({ id: uid('l'), x: at.x, y: at.y, name: net, rot: 0 });
  }
  tidyWires(d, sheet);
}
