// Board-side logic: syncing from the schematic, copper connectivity,
// the ratsnest (connections still to route) and the design rule check.
import type { Board, BoardComponent, CopperLayer, FootprintDef, Project, Violation } from './types';
import {
  type BBox, bboxOverlap, fpToWorld, outlineBBox, outlineToPoly, pointInPoly, pointSegDist,
} from './geom';
import { type Prim, copperLayers, footprintBBox, placedPads, primBBox, primGap, primSegGap, trackPrim, viaPrim } from './shapes';
import { buildNetlist } from './netlist';
import { pointInFill, zoneFills } from './zones';
import { findFootprint } from '../library';
import { uid } from './ids';

// ------------------------------------------------------- schematic -> board

export interface SyncReport {
  added: string[];
  updated: string[];
  removed: string[];
  warnings: string[];
}

/** Bring the board in line with the schematic. Mutates the draft project. */
export function syncBoard(draft: Project): SyncReport {
  const report: SyncReport = { added: [], updated: [], removed: [], warnings: [] };
  const { netlist } = buildNetlist(draft);
  const board = draft.board;
  const byRef = new Map(board.components.map((c) => [c.ref, c]));
  const wanted = new Set<string>();
  const oldToNew = new Map<string, Set<string>>();

  // New parts are parked in rows to the right of the board outline.
  const ob = outlineBBox(board.outline);
  let parkX = ob.x2 + 6;
  let parkY = ob.y1;
  let rowH = 0;
  for (const c of board.components) {
    const fp = findFootprint(draft, c.footprintId);
    const b = footprintBBox(c, fp);
    if (b.x1 >= ob.x2) parkY = Math.max(parkY, b.y2 + 2);
  }

  for (const nc of netlist.components) {
    if (!nc.footprintId) {
      report.warnings.push(`${nc.ref} has no footprint and was skipped`);
      continue;
    }
    const fp = findFootprint(draft, nc.footprintId);
    if (!fp) {
      report.warnings.push(`${nc.ref}: footprint "${nc.footprintId}" not found`);
      continue;
    }
    if (!draft.footprints[fp.id]) draft.footprints[fp.id] = fp;
    wanted.add(nc.ref);
    const padNets: Record<string, string> = {};
    for (const pad of fp.pads) {
      if (!pad.number) continue;
      const net = netlist.pinNet[`${nc.ref}.${pad.number}`];
      const full = net ? netlist.nets.find((n) => n.name === net) : undefined;
      // A net with a single pin has nothing to route to.
      if (net && full && (full.pins.length > 1 || full.named)) padNets[pad.number] = net;
    }
    const existing = byRef.get(nc.ref);
    if (existing) {
      for (const [pad, oldNet] of Object.entries(existing.padNets)) {
        const now = padNets[pad];
        if (oldNet && now && oldNet !== now) {
          const s = oldToNew.get(oldNet) ?? new Set<string>();
          s.add(now);
          oldToNew.set(oldNet, s);
        }
      }
      const changed = existing.value !== nc.value || existing.footprintId !== fp.id || JSON.stringify(existing.padNets) !== JSON.stringify(padNets) || !!existing.dnp !== !!nc.dnp;
      existing.value = nc.value;
      existing.footprintId = fp.id;
      existing.padNets = padNets;
      existing.part = nc.part;
      existing.dnp = nc.dnp;
      if (changed) report.updated.push(nc.ref);
    } else {
      const probe: BoardComponent = { id: uid('bc'), ref: nc.ref, value: nc.value, footprintId: fp.id, x: 0, y: 0, rot: 0, side: 'top', padNets, part: nc.part, dnp: nc.dnp };
      const b = footprintBBox(probe, fp);
      const w = b.x2 - b.x1;
      const h = b.y2 - b.y1;
      if (parkX + w > ob.x2 + 6 + 60) {
        parkX = ob.x2 + 6;
        parkY += rowH + 2;
        rowH = 0;
      }
      probe.x = Math.round((parkX - b.x1) * 20) / 20;
      probe.y = Math.round((parkY - b.y1) * 20) / 20;
      parkX += w + 2;
      rowH = Math.max(rowH, h);
      board.components.push(probe);
      report.added.push(nc.ref);
    }
  }

  const before = board.components.length;
  board.components = board.components.filter((c) => {
    if (wanted.has(c.ref)) return true;
    report.removed.push(c.ref);
    return false;
  });
  void before;

  // A net that was only renamed keeps its copper: follow the rename.
  const liveNets = new Set(netlist.nets.map((n) => n.name));
  for (const [oldNet, news] of oldToNew) {
    if (liveNets.has(oldNet) || news.size !== 1) continue;
    const to = [...news][0];
    for (const t of board.tracks) if (t.net === oldNet) t.net = to;
    for (const v of board.vias) if (v.net === oldNet) v.net = to;
    for (const z of board.zones) if (z.net === oldNet) z.net = to;
  }
  return report;
}

// ------------------------------------------------------------ connectivity

export interface CopperItem {
  kind: 'pad' | 'track' | 'via';
  /** Object id (component id for pads). */
  id: string;
  /** Unique key: pads add the pad number and index. */
  key: string;
  net: string;
  layers: CopperLayer[];
  prim: Prim;
  bbox: BBox;
  /** Representative point (pad centre, via centre, track midpoint). */
  x: number;
  y: number;
  label: string;
  /** Drill diameter when the item has a hole. */
  drill?: number;
}

export function copperItems(project: Project): CopperItem[] {
  const board = project.board;
  const items: CopperItem[] = [];
  const all = copperLayers(board.copperLayers);
  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    placedPads(c, fp, board.copperLayers).forEach((pp, i) => {
      if (pp.layers.length === 0) return;
      items.push({
        kind: 'pad', id: c.id, key: `${c.id}:${pp.pad.number}:${i}`, net: pp.net, layers: pp.layers, prim: pp.prim, bbox: primBBox(pp.prim),
        x: pp.x, y: pp.y, label: `${c.ref}.${pp.pad.number}`, drill: pp.pad.drill,
      });
    });
  }
  for (const t of board.tracks) {
    const prim = trackPrim(t);
    items.push({ kind: 'track', id: t.id, key: t.id, net: t.net, layers: [t.layer], prim, bbox: primBBox(prim), x: (t.x1 + t.x2) / 2, y: (t.y1 + t.y2) / 2, label: `track on ${t.layer}` });
  }
  for (const v of board.vias) {
    const prim = viaPrim(v);
    items.push({ kind: 'via', id: v.id, key: v.id, net: v.net, layers: all, prim, bbox: primBBox(prim), x: v.x, y: v.y, label: 'via', drill: v.drill });
  }
  return items;
}

const sharesLayer = (a: CopperItem, b: CopperItem): boolean => a.layers.some((l) => b.layers.includes(l));

/** Uniform grid over item bounding boxes, to find nearby pairs quickly. */
function candidatePairs(items: CopperItem[], pad: number, visit: (a: CopperItem, b: CopperItem) => void): void {
  if (items.length < 2) return;
  const cell = 2.5;
  const grid = new Map<string, number[]>();
  items.forEach((it, i) => {
    const x1 = Math.floor((it.bbox.x1 - pad) / cell), x2 = Math.floor((it.bbox.x2 + pad) / cell);
    const y1 = Math.floor((it.bbox.y1 - pad) / cell), y2 = Math.floor((it.bbox.y2 + pad) / cell);
    for (let gx = x1; gx <= x2; gx++) {
      for (let gy = y1; gy <= y2; gy++) {
        const k = `${gx},${gy}`;
        const list = grid.get(k);
        if (list) list.push(i);
        else grid.set(k, [i]);
      }
    }
  });
  const seen = new Set<number>();
  const n = items.length;
  for (const list of grid.values()) {
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const i = list[a], j = list[b];
        const key = i < j ? i * n + j : j * n + i;
        if (seen.has(key)) continue;
        seen.add(key);
        if (bboxOverlap(items[i].bbox, items[j].bbox, pad)) visit(items[i], items[j]);
      }
    }
  }
}

export interface RatLine {
  net: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  from: string;
  to: string;
}

export interface Connectivity {
  items: CopperItem[];
  /** Connections that still need copper. */
  ratsnest: RatLine[];
  /** Item key -> cluster index (items joined by copper share a cluster). */
  cluster: Map<string, number>;
}

export function analyzeConnectivity(project: Project, prebuilt?: CopperItem[]): Connectivity {
  const items = prebuilt ?? copperItems(project);
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const index = new Map(items.map((it, i) => [it.key, i]));
  candidatePairs(items, 0.01, (a, b) => {
    if (!a.net || a.net !== b.net || !sharesLayer(a, b)) return;
    if (primGap(a.prim, b.prim) <= 0.005) parent[find(index.get(a.key)!)] = find(index.get(b.key)!);
  });
  // Copper pours join everything of their net that sits in the same island of fill.
  if (project.board.zones.length) {
    const fills = zoneFills(project);
    for (const z of project.board.zones) {
      const fill = fills.get(z.id);
      if (!fill?.length) continue;
      const firstIn = new Map<number, number>();
      items.forEach((it, i) => {
        if (it.net !== z.net || !it.layers.includes(z.layer)) return;
        // A track counts when its middle or either end is in the copper.
        const probes = it.kind === 'track' ? [it.x, it.y, it.prim.pts[0], it.prim.pts[1], it.prim.pts[2], it.prim.pts[3]] : [it.x, it.y];
        let region = -1;
        for (let k = 0; k < probes.length && region < 0; k += 2) region = pointInFill(fill, probes[k], probes[k + 1]);
        if (region < 0) return;
        const first = firstIn.get(region);
        if (first === undefined) firstIn.set(region, i);
        else parent[find(i)] = find(first);
      });
    }
  }
  // Pads of one component that share a pad number are joined inside the part.
  const samePad = new Map<string, number>();
  items.forEach((it, i) => {
    if (it.kind !== 'pad') return;
    const k = it.key.split(':').slice(0, 2).join(':');
    const first = samePad.get(k);
    if (first === undefined) samePad.set(k, i);
    else parent[find(i)] = find(first);
  });

  const cluster = new Map<string, number>();
  items.forEach((it, i) => cluster.set(it.key, find(i)));

  // Per net, link the clusters with a minimum spanning tree of shortest hops.
  const byNet = new Map<string, number[]>();
  items.forEach((it, i) => {
    if (!it.net) return;
    const l = byNet.get(it.net);
    if (l) l.push(i);
    else byNet.set(it.net, [i]);
  });
  const ratsnest: RatLine[] = [];
  for (const [net, idxs] of byNet) {
    const groups = new Map<number, number[]>();
    for (const i of idxs) {
      const r = find(i);
      const g = groups.get(r);
      if (g) g.push(i);
      else groups.set(r, [i]);
    }
    // Clusters with no pad (loose copper) do not need connecting.
    const clusters = [...groups.values()].filter((g) => g.some((i) => items[i].kind === 'pad'));
    if (clusters.length < 2) continue;
    const linked = [clusters[0]];
    const rest = clusters.slice(1);
    while (rest.length) {
      let best = { d: Infinity, ri: 0, a: 0, b: 0 };
      for (let ri = 0; ri < rest.length; ri++) {
        for (const g of linked) {
          for (const a of g) {
            for (const b of rest[ri]) {
              const d = Math.hypot(items[a].x - items[b].x, items[a].y - items[b].y);
              if (d < best.d) best = { d, ri, a, b };
            }
          }
        }
      }
      const A = items[best.a], B = items[best.b];
      ratsnest.push({ net, x1: A.x, y1: A.y, x2: B.x, y2: B.y, from: A.label, to: B.label });
      linked.push(rest[best.ri]);
      rest.splice(best.ri, 1);
    }
  }
  return { items, ratsnest, cluster };
}

// --------------------------------------------------------------------- DRC

/** Board outline and cutouts as polygons. */
export function boardPolygons(board: Board): { outline: number[]; cutouts: number[][] } {
  return { outline: outlineToPoly(board.outline, 0.02), cutouts: board.cutouts.map((c) => outlineToPoly(c, 0.02)) };
}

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

export function runDrc(project: Project): Violation[] {
  const out: Violation[] = [];
  const board = project.board;
  const rules = board.rules;
  const items = copperItems(project);
  const mm = (v: number) => `${Math.max(0, v).toFixed(3)} mm`;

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
      const long = Math.max(pad.w, pad.h), short = Math.min(pad.w, pad.h);
      const ring = Math.min((short - pad.drill) / 2, (long - (pad.slotLength && pad.slotLength > pad.drill ? pad.slotLength : pad.drill)) / 2);
      if (ring < rules.minAnnular - TOL) {
        const p = fpToWorld(c, pad.x, pad.y);
        out.push({ severity: 'error', code: 'annular', message: `${c.ref} pad ${pad.number} has a ${mm(ring)} copper ring around its hole, below the ${mm(rules.minAnnular)} minimum`, x: p.x, y: p.y, ids: [c.id] });
      }
    }
  }

  // A via on a solder pad drains the solder away down its hole. Large heat pads are the
  // exception: vias belong there. The 0.05 mm lets a via touch the rim of its own pad.
  const smdPads = items.filter((it) => it.kind === 'pad' && it.layers.length === 1 && Math.min(it.bbox.x2 - it.bbox.x1, it.bbox.y2 - it.bbox.y1) < 1.8);
  for (const v of items) {
    if (v.kind !== 'via') continue;
    const pad = smdPads.find((it) => bboxOverlap(it.bbox, v.bbox, 0) && primGap(it.prim, { ...v.prim, r: (v.drill ?? 0) / 2 }) < -0.05);
    if (pad) out.push({ severity: 'warning', code: 'via-in-pad', message: `Via in pad ${pad.label}: solder can run down the hole and leave a weak joint. Move it off the pad, or have the via filled`, x: v.x, y: v.y, ids: [v.id, pad.id] });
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
      if ((fills.get(z.id) ?? []).length) continue;
      out.push({
        severity: 'warning', code: 'zone-empty',
        message: `Copper zone on ${z.layer} for net ${z.net || '(none)'} has no copper: nothing on that net lies inside it`,
        x: z.pts[0], y: z.pts[1], layer: z.layer, ids: [z.id],
      });
    }
  }

  // Copper whose net no longer exists on any pad.
  const padNets = new Set(items.filter((i) => i.kind === 'pad' && i.net).map((i) => i.net));
  for (const t of board.tracks) {
    if (t.net && !padNets.has(t.net)) out.push({ severity: 'warning', code: 'stale-net', message: `Track belongs to net ${t.net}, which no longer has any pads`, x: (t.x1 + t.x2) / 2, y: (t.y1 + t.y2) / 2, layer: t.layer, ids: [t.id] });
  }
  return out;
}

/** Courtyard extent of a placed part; falls back to pads + drawings. */
export function courtyardBBox(c: BoardComponent, fp: FootprintDef | undefined): BBox {
  if (!fp) return footprintBBox(c, fp);
  const only: FootprintDef = { ...fp, pads: [], graphics: fp.graphics.filter((g) => g.layer === 'courtyard') };
  if (only.graphics.length === 0) return footprintBBox(c, fp);
  return footprintBBox(c, only);
}

export { pointSegDist };
