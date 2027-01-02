// The design rule check: everything that would make the finished board fail,
// be refused by the manufacturer, or differ from the schematic it came from.
import { produce } from 'immer';
import type { BoardComponent, CopperLayer, Project, Side, Violation } from './types';
import { type BBox, bboxOverlap, fpRot, fpToWorld, pointInPoly, polyArea } from './geom';
import { type Prim, padHole, placedPads, primBBox, primGap, primSegGap } from './shapes';
import { markAccepted } from './accept';
import { analyzeConnectivity, boardPolygons, candidatePairs, copperItems, type CopperItem, courtyardBBox, sharesLayer, syncBoard } from './board';
import { boardHeat } from './heat';
import { keepoutAreas, reachesInto } from './keepout';
import { placedGraphics } from './labels';
import { strokeWidth, textStrokes } from './strokeFont';
import { senseProblems } from './sense';
import { switcherProblems } from './switcherCheck';
import { planeLayers, pointInFill, zoneFills } from './zones';
import { findFootprint } from '../library';

function gapToPolyEdges(prim: Prim, poly: number[]): number {
  let best = Infinity;
  const n = poly.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    best = Math.min(best, primSegGap(prim, poly[i], poly[i + 1], poly[j], poly[j + 1]));
  }
  return best;
}

/**
 * Slack allowed before a rule counts as broken: half a micron. Imported
 * footprints carry coordinates rounded to 0.1 um, so an exact "0.200 mm gap"
 * can measure a hair under, and no fabricator works to that precision.
 */
const TOL = 5e-4;

const mm = (v: number): string => `${Math.max(0, v).toFixed(3)} mm`;

export function runDrc(project: Project): Violation[] {
  const out: Violation[] = [];
  const board = project.board;
  const rules = board.rules;
  const items = copperItems(project);

  // Copper to copper clearance, and shorts.
  candidatePairs(items, rules.clearance, (a, b) => {
    if (!sharesLayer(a, b)) return;
    if (a.net && a.net === b.net) return;
    if (a.kind === 'pad' && b.kind === 'pad' && a.id === b.id && a.key.split(':')[1] === b.key.split(':')[1]) return;
    const gap = primGap(a.prim, b.prim);
    if (gap >= rules.clearance - TOL) return;
    const layer = a.layers.find((l) => b.layers.includes(l));
    const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
    if (gap <= 0.001) {
      out.push({ severity: 'error', code: 'short', message: `Short: ${a.label} (${a.net || 'no net'}) touches ${b.label} (${b.net || 'no net'})`, x, y, layer, ids: [a.id, b.id] });
    } else {
      out.push({ severity: 'error', code: 'clearance', message: `Clearance ${mm(gap)} between ${a.label} and ${b.label} is below ${mm(rules.clearance)}`, x, y, layer, ids: [a.id, b.id] });
    }
  });

  // Sizes.
  for (const t of board.tracks) {
    if (t.width < rules.minTrackWidth - TOL) {
      out.push({ severity: 'error', code: 'track-width', message: `Track width ${mm(t.width)} on ${t.net || 'no net'} is below the ${mm(rules.minTrackWidth)} minimum`, x: (t.x1 + t.x2) / 2, y: (t.y1 + t.y2) / 2, layer: t.layer, ids: [t.id] });
    }
  }
  for (const v of board.vias) {
    if (v.drill < rules.minDrill - TOL) out.push({ severity: 'error', code: 'drill', message: `Via drill ${mm(v.drill)} is below the ${mm(rules.minDrill)} minimum`, x: v.x, y: v.y, ids: [v.id] });
    const ring = (v.dia - v.drill) / 2;
    if (ring < rules.minAnnular - TOL) out.push({ severity: 'error', code: 'annular', message: `Via annular ring ${mm(ring)} is below the ${mm(rules.minAnnular)} minimum`, x: v.x, y: v.y, ids: [v.id] });
  }
  for (const it of items) {
    if (it.kind === 'pad' && it.drill !== undefined && it.drill < rules.minDrill - TOL) {
      out.push({ severity: 'error', code: 'drill', message: `${it.label} drill ${mm(it.drill)} is below the ${mm(rules.minDrill)} minimum`, x: it.x, y: it.y, ids: [it.id] });
    }
  }
  // Copper ring left around each plated pad hole (slots are checked along both axes).
  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    for (const pad of fp?.pads ?? []) {
      if (pad.type !== 'thru' || !pad.drill) continue;
      // Across and along the pad; a slot runs along the longer side, and a hole may sit off the middle.
      const slot = pad.slotLength && pad.slotLength > pad.drill ? pad.slotLength : pad.drill;
      const tall = pad.h >= pad.w;
      const ring = Math.min(pad.w / 2 - Math.abs(pad.holeX ?? 0) - (tall ? pad.drill : slot) / 2, pad.h / 2 - Math.abs(pad.holeY ?? 0) - (tall ? slot : pad.drill) / 2);
      if (ring < rules.minAnnular - TOL) {
        const p = fpToWorld(c, pad.x, pad.y);
        out.push({ severity: 'error', code: 'annular', message: `${c.ref} pad ${pad.number} has a ${mm(ring)} copper ring around its hole, below the ${mm(rules.minAnnular)} minimum`, x: p.x, y: p.y, ids: [c.id] });
      }
    }
  }

  // A via on a solder pad drains the solder away down its hole.
  for (const { via: v, pad } of viasInPads(items)) {
    out.push({ severity: 'warning', code: 'via-in-pad', message: `Via in pad ${pad.label}: solder can run down the hole and leave a weak joint. Move it until its hole is clear of the pad (its ring may still touch), or have the via filled`, x: v.x, y: v.y, ids: [v.id, pad.id] });
  }

  // Board edge.
  const { outline, cutouts } = boardPolygons(board);
  if (outline.length >= 6) {
    for (const it of items) {
      const inside = pointInPoly(it.x, it.y, outline) && !cutouts.some((c) => pointInPoly(it.x, it.y, c));
      if (!inside) {
        out.push({ severity: 'error', code: 'outside-board', message: `${it.label} is outside the board outline`, x: it.x, y: it.y, layer: it.layers[0], ids: [it.id] });
        continue;
      }
      let gap = gapToPolyEdges(it.prim, outline);
      for (const c of cutouts) gap = Math.min(gap, gapToPolyEdges(it.prim, c));
      if (gap < rules.edgeClearance - TOL) {
        out.push({ severity: 'error', code: 'edge-clearance', message: `${it.label} is ${mm(gap)} from the board edge, below ${mm(rules.edgeClearance)}`, x: it.x, y: it.y, layer: it.layers[0], ids: [it.id] });
      }
    }
  }

  // Copper where there must be none.
  for (const area of keepoutAreas(project)) {
    const what = area.ref ? `the copper-free area of ${area.ref}` : 'a copper-free area';
    for (const it of items) {
      if (it.id === area.id || !reachesInto(it.prim, area.pts)) continue;
      out.push({ severity: 'error', code: 'keepout', message: `${it.kind === 'pad' ? it.label : it.kind === 'via' ? `A via (${it.net || 'no net'})` : `A track of ${it.net || 'no net'}`} is in ${what}`, x: it.x, y: it.y, layer: it.layers[0], ids: [it.id, area.id] });
    }
  }

  // Overlapping parts on the same side.
  const boxes = board.components.map((c) => ({ c, b: courtyardBBox(c, findFootprint(project, c.footprintId)) }));
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const A = boxes[i], B = boxes[j];
      if (A.c.side !== B.c.side) continue;
      const ox = Math.min(A.b.x2, B.b.x2) - Math.max(A.b.x1, B.b.x1);
      const oy = Math.min(A.b.y2, B.b.y2) - Math.max(A.b.y1, B.b.y1);
      if (ox > 0.01 && oy > 0.01) {
        out.push({ severity: 'warning', code: 'courtyard', message: `${A.c.ref} and ${B.c.ref} overlap`, x: (Math.max(A.b.x1, B.b.x1) + Math.min(A.b.x2, B.b.x2)) / 2, y: (Math.max(A.b.y1, B.b.y1) + Math.min(A.b.y2, B.b.y2)) / 2, ids: [A.c.id, B.c.id] });
      }
    }
  }

  // Unrouted connections.
  const conn = analyzeConnectivity(project, items);
  for (const r of conn.ratsnest) {
    out.push({ severity: 'error', code: 'unrouted', message: `Unrouted: ${r.net} between ${r.from} and ${r.to}`, x: (r.x1 + r.x2) / 2, y: (r.y1 + r.y2) / 2 });
  }

  // Pours that ended up with no copper at all.
  if (board.zones.length) {
    const fills = zoneFills(project);
    for (const z of board.zones) {
      if (z.keepout || (fills.get(z.id) ?? []).length) continue;
      out.push({
        severity: 'warning', code: 'zone-empty',
        message: `Copper zone on ${z.layer} for net ${z.net || '(none)'} has no copper: nothing on that net lies inside it`,
        x: z.pts[0], y: z.pts[1], layer: z.layer, ids: [z.id],
      });
    }
  }

  // Tracks of other nets on a plane: each one cuts it, and with it the way back of every signal that runs above.
  for (const [layer, net] of planeLayers(board)) {
    const cuts = board.tracks.filter((t) => t.layer === layer && t.net !== net);
    if (!cuts.length) continue;
    const nets = [...new Set(cuts.map((t) => t.net || 'no net'))];
    out.push({
      severity: 'warning', code: 'plane-cut',
      message: `${cuts.length} piece${cuts.length === 1 ? '' : 's'} of track of ${nets.length === 1 ? nets[0] : `${nets.length} other nets (${nets.slice(0, 4).join(', ')}${nets.length > 4 ? ', ...' : ''})`} ${cuts.length === 1 ? 'runs' : 'run'} on ${layer}, which is poured as the ${net} plane, and cut${cuts.length === 1 ? 's' : ''} it up. A plane does its work only while it is whole: route them on the outer layers`,
      x: (cuts[0].x1 + cuts[0].x2) / 2, y: (cuts[0].y1 + cuts[0].y2) / 2, layer, ids: cuts.slice(0, 200).map((t) => t.id),
    });
  }

  // Copper whose net no longer exists on any pad.
  const padNets = new Set(items.filter((i) => i.kind === 'pad' && i.net).map((i) => i.net));
  for (const t of board.tracks) {
    if (t.net && !padNets.has(t.net)) out.push({ severity: 'warning', code: 'stale-net', message: `Track belongs to net ${t.net}, which no longer has any pads`, x: (t.x1 + t.x2) / 2, y: (t.y1 + t.y2) / 2, layer: t.layer, ids: [t.id] });
  }

  out.push(...holeProblems(project, items), ...looseCopper(project, items), ...silkProblems(project), ...switcherProblems(project, items), ...boardHeat(project, items), ...senseProblems(project, items), ...boardDrift(project));
  return markAccepted(out, board.accepted);
}

// ------------------------------------------------------------------ holes

export interface BoardHole {
  prim: Prim;
  bbox: BBox;
  plated: boolean;
  /** Via or component id. */
  id: string;
  /** How to name it in a sentence. */
  label: string;
}

/** Every hole that will be drilled, in board coordinates. */
export function boardHoles(project: Project): BoardHole[] {
  const out: BoardHole[] = [];
  for (const c of project.board.components) {
    for (const pad of findFootprint(project, c.footprintId)?.pads ?? []) {
      const prim = padHole(c, pad);
      if (prim) out.push({ prim, bbox: primBBox(prim), plated: pad.type === 'thru', id: c.id, label: pad.number ? `the hole of ${c.ref}.${pad.number}` : `a hole of ${c.ref}` });
    }
  }
  for (const v of project.board.vias) {
    const prim: Prim = { pts: [v.x, v.y], r: v.drill / 2 };
    out.push({ prim, bbox: primBBox(prim), plated: true, id: v.id, label: `a via${v.net ? ` (${v.net})` : ''}` });
  }
  return out;
}

/**
 * The vias whose hole is in a solder pad, each with the pad. Large heat pads are the exception: vias belong
 * there. The 0.05 mm lets the hole of a via touch the rim of its own pad.
 */
export function viasInPads(items: CopperItem[]): { via: CopperItem; pad: CopperItem }[] {
  const smdPads = items.filter((it) => it.kind === 'pad' && it.layers.length === 1 && Math.min(it.bbox.x2 - it.bbox.x1, it.bbox.y2 - it.bbox.y1) < 1.8);
  const out: { via: CopperItem; pad: CopperItem }[] = [];
  for (const v of items) {
    if (v.kind !== 'via') continue;
    const pad = smdPads.find((it) => bboxOverlap(it.bbox, v.bbox, 0) && primGap(it.prim, { ...v.prim, r: (v.drill ?? 0) / 2 }) < -0.05);
    if (pad) out.push({ via: v, pad });
  }
  return out;
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Holes drilled into each other, and copper that an unplated hole would cut through. */
function holeProblems(project: Project, items: CopperItem[]): Violation[] {
  const out: Violation[] = [];
  const rules = project.board.rules;
  const holes = boardHoles(project);
  // Two holes of one part are the manufacturer's own drawing and cannot be moved apart here.
  candidatePairs(holes, rules.minHoleGap, (a, b) => {
    if (a.id === b.id) return;
    const gap = primGap(a.prim, b.prim);
    if (gap >= rules.minHoleGap - TOL) return;
    out.push({
      severity: 'error', code: 'hole-gap',
      message: gap <= 0 ? `${capital(a.label)} and ${b.label} run into each other` : `${capital(a.label)} and ${b.label} are ${mm(gap)} apart, below the ${mm(rules.minHoleGap)} a drill needs`,
      x: (a.prim.pts[0] + b.prim.pts[0]) / 2, y: (a.prim.pts[1] + b.prim.pts[1]) / 2, ids: [a.id, b.id],
    });
  });
  // An unplated hole is milled or drilled last, like the board edge, and needs the same room.
  for (const h of holes) {
    if (h.plated) continue;
    for (const it of items) {
      if (it.id === h.id || !bboxOverlap(it.bbox, h.bbox, rules.edgeClearance)) continue;
      const gap = primGap(it.prim, h.prim);
      if (gap >= rules.edgeClearance - TOL) continue;
      out.push({
        severity: 'error', code: 'hole-clearance',
        message: gap <= 0 ? `${capital(h.label)} cuts through ${it.label} (${it.net || 'no net'})` : `${capital(it.label)} (${it.net || 'no net'}) is ${mm(gap)} from ${h.label}, below ${mm(rules.edgeClearance)}`,
        x: h.prim.pts[0], y: h.prim.pts[1], layer: it.layers[0], ids: [it.id, h.id],
      });
    }
  }
  return out;
}

// ----------------------------------------------------------- loose copper

/** Tracks that stop in the middle of nowhere and vias that join nothing. */
export function looseCopper(project: Project, items: CopperItem[]): Violation[] {
  const { tracks, vias, zones } = project.board;
  if (!tracks.length && !vias.length) return [];
  const touch = 0.005;
  const ends = new Map(tracks.map((t) => [t.id, [{ x: t.x1, y: t.y1, ok: false }, { x: t.x2, y: t.y2, ok: false }].map((e) => ({ ...e, prim: { pts: [e.x, e.y], r: t.width / 2 } as Prim }))]));
  const joined = new Map(vias.map((v) => [v.id, new Set<CopperLayer>()]));
  const meet = (a: CopperItem, b: CopperItem): void => {
    if (a.kind === 'track') for (const e of ends.get(a.id) ?? []) if (!e.ok && primGap(e.prim, b.prim) <= touch) e.ok = true;
    if (a.kind === 'via' && primGap(a.prim, b.prim) <= touch) for (const l of b.layers) joined.get(a.id)?.add(l);
  };
  candidatePairs(items, 0.01, (a, b) => {
    if (a.net !== b.net || !sharesLayer(a, b)) return;
    meet(a, b);
    meet(b, a);
  });
  const fills = zones.length ? zoneFills(project) : null;
  for (const z of zones) {
    const fill = fills?.get(z.id);
    if (!fill?.length) continue;
    for (const t of tracks) {
      if (t.net !== z.net || t.layer !== z.layer) continue;
      for (const e of ends.get(t.id)!) if (!e.ok && pointInFill(fill, e.x, e.y) >= 0) e.ok = true;
    }
    for (const v of vias) {
      const k = v.net === z.net ? pointInFill(fill, v.x, v.y) : -1;
      // Amid another net's pour a via has a scrap of its own pour round it, no larger than itself.
      if (k >= 0 && Math.abs(polyArea(fill[k][0])) > 2 * v.dia * v.dia) joined.get(v.id)!.add(z.layer);
    }
  }
  const out: Violation[] = [];
  for (const t of tracks) {
    const [a, b] = ends.get(t.id)!;
    if (a.ok && b.ok) continue;
    const at = a.ok ? b : a;
    out.push({
      severity: 'warning', code: 'loose-track',
      message: !a.ok && !b.ok ? `A track of ${t.net || 'no net'} on ${t.layer} is connected to nothing` : `A track of ${t.net || 'no net'} on ${t.layer} ends without reaching anything`,
      x: at.x, y: at.y, layer: t.layer, ids: [t.id],
    });
  }
  for (const v of vias) {
    const n = joined.get(v.id)!.size;
    if (n < 2) out.push({ severity: 'warning', code: 'loose-via', message: n ? `A via of ${v.net || 'no net'} has copper on one layer only, so it joins nothing` : `A via of ${v.net || 'no net'} is connected to nothing`, x: v.x, y: v.y, ids: [v.id] });
  }
  return out;
}

// ------------------------------------------------------------- silkscreen

/** Printing that lands on bare metal (it is cut away there) or that a part will cover. */
function silkProblems(project: Project): Violation[] {
  const out: Violation[] = [];
  const { board } = project;
  const parts = board.components.map((c) => ({ c, fp: findFootprint(project, c.footprintId) }));
  for (const side of ['top', 'bottom'] as Side[]) {
    const layer = side === 'top' ? 'F.SilkS' : 'B.SilkS';
    const metal = parts.flatMap(({ c, fp }) => placedPads(c, fp).filter((p) => p.pad.type !== 'smd' || c.side === side).map((p) => ({ prim: p.prim, bbox: primBBox(p.prim), name: p.pad.number ? `pad ${c.ref}.${p.pad.number}` : `a hole of ${c.ref}` })));
    /** Name of the first pad or hole that some stroke of a drawing crosses. */
    const onMetal = (strokes: number[][], width: number): string | null => {
      for (const s of strokes) {
        for (let i = 0; i + 1 < s.length; i += 2) {
          const last = i + 3 >= s.length;
          if (last && i > 0) break;
          const seg: Prim = { pts: last ? [s[i], s[i + 1]] : [s[i], s[i + 1], s[i + 2], s[i + 3]], r: width / 2 };
          const bb = primBBox(seg);
          const hit = metal.find((m) => bboxOverlap(m.bbox, bb, 0) && primGap(m.prim, seg) < -0.01);
          if (hit) return hit.name;
        }
      }
      return null;
    };
    for (const { c, fp } of parts) {
      if (!fp || c.side !== side) continue;
      for (const g of placedGraphics(c, fp)) {
        if (g.kind !== 'text' || g.layer !== 'silk') continue;
        const text = g.text.replace(/%R/g, () => c.ref).replace(/%V/g, () => c.value);
        const p = fpToWorld(c, g.x, g.y);
        const hit = onMetal(textStrokes(text, p.x, p.y, { size: g.size, rot: fpRot(c, g.rot ?? 0), mirror: side === 'bottom' }), strokeWidth(g.size));
        if (hit) out.push({ severity: 'warning', code: 'silk-on-pad', message: `The printed label "${text}" runs over ${hit} and will come out incomplete. Move it, or use Tidy labels`, x: p.x, y: p.y, layer, ids: [c.id] });
      }
    }
    // A mounting hole has no body: text beside its screw head is still readable.
    const bodies = parts.filter(({ c, fp }) => fp && c.side === side && fp.pads.some((p) => p.type !== 'npth')).map(({ c, fp }) => ({ ref: c.ref, box: courtyardBBox(c, fp) }));
    for (const g of board.graphics) {
      if (g.kind !== 'text' || g.layer !== layer) continue;
      const hit = onMetal(textStrokes(g.text, g.x, g.y, { size: g.size, rot: g.rot ?? 0, mirror: side === 'bottom' }), strokeWidth(g.size));
      const under = bodies.find((b) => g.x > b.box.x1 && g.x < b.box.x2 && g.y > b.box.y1 && g.y < b.box.y2);
      if (hit) out.push({ severity: 'warning', code: 'silk-on-pad', message: `The text "${g.text}" runs over ${hit} and will come out incomplete`, x: g.x, y: g.y, layer, ids: [g.id] });
      else if (under) out.push({ severity: 'warning', code: 'silk-hidden', message: `The text "${g.text}" is printed under ${under.ref} and cannot be read once the part is fitted`, x: g.x, y: g.y, layer, ids: [g.id] });
    }
  }
  return out;
}

// ----------------------------------------------------- board vs. schematic

/** Codes that mean the board was not made from the schematic as it is now. */
export const DRIFT_CODES: ReadonlySet<string> = new Set(['not-on-board', 'not-on-schematic', 'out-of-date']);

/**
 * Differences between the board and the schematic it came from. The board keeps
 * its own copy of every connection, so an edit to the schematic changes nothing
 * on it until it is updated. This does that update on a copy and compares.
 */
export function boardDrift(project: Project): Violation[] {
  const { board } = project;
  // Nothing to compare: no board yet, or a board drawn without a schematic.
  if (!board.components.length || !project.sheets.some((s) => s.components.length)) return [];
  const out: Violation[] = [];
  const next = produce(project, (d) => {
    syncBoard(d);
  }).board.components;
  const nextByRef = new Map(next.map((c) => [c.ref, c]));
  const have = new Set(board.components.map((c) => c.ref));
  const at = (c: BoardComponent) => ({ x: c.x, y: c.y, ids: [c.id] });

  for (const c of next) if (!have.has(c.ref)) out.push({ severity: 'error', code: 'not-on-board', message: `${c.ref} is on the schematic but not on the board. Use Update from schematic` });

  // A net is the set of pins it joins; its name may change without any copper being wrong.
  const netsOf = (parts: readonly BoardComponent[]): Map<string, string[]> => {
    const nets = new Map<string, string[]>();
    for (const c of parts) for (const [pad, net] of Object.entries(c.padNets)) if (net) nets.set(net, [...(nets.get(net) ?? []), `${c.ref}.${pad}`]);
    return nets;
  };
  const before = netsOf(board.components), after = netsOf(next);
  const pinsOf = (nets: Map<string, string[]>, net: string | undefined, pin: string): string => (net ? [...(nets.get(net) ?? [pin])].sort().join(' ') : pin);

  for (const c of board.components) {
    const n = nextByRef.get(c.ref);
    if (!n) {
      out.push({ severity: 'error', code: 'not-on-schematic', message: `${c.ref} is on the board but no longer on the schematic. Use Update from schematic`, ...at(c) });
      continue;
    }
    if (n.footprintId !== c.footprintId) {
      out.push({ severity: 'error', code: 'out-of-date', message: `${c.ref} has another footprint on the schematic (${n.footprintId}) than on the board (${c.footprintId}). Use Update from schematic`, ...at(c) });
      continue;
    }
    const wrong = [...new Set([...Object.keys(c.padNets), ...Object.keys(n.padNets)])].filter((pad) => {
      const was = c.padNets[pad], now = n.padNets[pad], pin = `${c.ref}.${pad}`;
      return (was ?? '') !== (now ?? '') && pinsOf(before, was, pin) !== pinsOf(after, now, pin);
    });
    if (wrong.length) {
      const say = wrong.slice(0, 3).map((pad) => `pin ${pad} goes to ${n.padNets[pad] || 'nothing'} on the schematic and to ${c.padNets[pad] || 'nothing'} on the board`);
      out.push({ severity: 'error', code: 'out-of-date', message: `${c.ref}: ${say.join('; ')}${wrong.length > 3 ? `; and ${wrong.length - 3} more` : ''}. Use Update from schematic`, ...at(c) });
    } else if (n.value !== c.value || !!n.dnp !== !!c.dnp) {
      out.push({ severity: 'warning', code: 'out-of-date', message: n.value !== c.value ? `${c.ref} is ${n.value || '(no value)'} on the schematic and ${c.value || '(no value)'} on the board. Use Update from schematic` : `${c.ref} is ${n.dnp ? 'left unfitted' : 'fitted'} on the schematic but not on the board. Use Update from schematic`, ...at(c) });
    }
  }
  return out;
}
