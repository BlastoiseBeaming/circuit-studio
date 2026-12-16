// Geometry for the schematic editor: bounding boxes, hit-testing, and the
// plan for what moves along when the selection is dragged.
import type { NetLabel, Project, Rot, SchComponent, Sheet, SymbolDef, SymShape } from '../core/types';
import { type BBox, bboxValid, emptyBBox, growBBox, pointOnSeg, pointSegDist, ptKey, rotatePt, samePt, schDir, schToWorld } from '../core/geom';
import { componentPins } from '../core/netlist';
import { findSymbol } from '../library';

export const dirVec = (dir: number): { x: number; y: number } => rotatePt(1, 0, dir);

function growShape(b: BBox, s: SymShape): void {
  if (s.kind === 'line') for (let i = 0; i < s.pts.length; i += 2) growBBox(b, s.pts[i], s.pts[i + 1]);
  else if (s.kind === 'rect') {
    growBBox(b, s.x, s.y);
    growBBox(b, s.x + s.w, s.y + s.h);
  } else if (s.kind === 'circle' || s.kind === 'arc') growBBox(b, s.cx, s.cy, s.r);
  else if (s.kind === 'text') growBBox(b, s.x, s.y, s.size);
}

/** Symbol body extent in symbol space (shapes only, or shapes + pins). */
export function symbolBBox(sym: SymbolDef, unit = 1, withPins = false): BBox {
  const b = emptyBBox();
  for (const s of sym.shapes) if (s.unit === undefined || s.unit === unit) growShape(b, s);
  for (const p of sym.pins) {
    if (p.unit !== undefined && p.unit !== unit) continue;
    const d = dirVec(p.dir);
    // The inner end of a pin always belongs to the body.
    growBBox(b, p.x + d.x * p.length, p.y + d.y * p.length);
    if (withPins) growBBox(b, p.x, p.y);
  }
  if (!bboxValid(b)) growBBox(b, 0, 0, 1.27);
  return b;
}

export function toWorldBBox(c: SchComponent, b: BBox): BBox {
  const out = emptyBBox();
  for (const [x, y] of [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]] as const) {
    const p = schToWorld(c, x, y);
    growBBox(out, p.x, p.y);
  }
  return out;
}

export function componentBBox(project: Pick<Project, 'symbols'>, c: SchComponent, withPins = true): BBox {
  const sym = findSymbol(project, c.symbolId);
  if (!sym) return { x1: c.x - 2.54, y1: c.y - 2.54, x2: c.x + 2.54, y2: c.y + 2.54 };
  return toWorldBBox(c, symbolBBox(sym, c.unit ?? 1, withPins));
}

export interface FieldPos {
  x: number;
  y: number;
  anchor: 'start' | 'middle' | 'end';
}

/** Where the reference and value go: on a side of the body that has no pins. */
export function fieldPositions(c: Pick<SchComponent, 'x' | 'y' | 'rot' | 'mirror' | 'unit'>, sym: SymbolDef): { ref: FieldPos; value: FieldPos } {
  const lb = symbolBBox(sym, c.unit ?? 1, false);
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const [x, y] of [[lb.x1, lb.y1], [lb.x2, lb.y1], [lb.x2, lb.y2], [lb.x1, lb.y2]] as const) {
    const p = schToWorld(c, x, y);
    x1 = Math.min(x1, p.x);
    y1 = Math.min(y1, p.y);
    x2 = Math.max(x2, p.x);
    y2 = Math.max(y2, p.y);
  }
  const sides = { top: false, bottom: false, left: false, right: false };
  for (const p of sym.pins) {
    const dir = schDir(c, p.dir);
    // A pin pointing down toward the body sits on the top side, and so on.
    if (dir === 270) sides.top = true;
    else if (dir === 90) sides.bottom = true;
    else if (dir === 0) sides.left = true;
    else sides.right = true;
  }
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  if (sym.power) {
    // Power ports show only their net name, beyond the far end of the symbol.
    const far = Math.abs(cy - c.y) >= Math.abs(cx - c.x);
    if (far) {
      const below = cy > c.y;
      const pos: FieldPos = { x: c.x, y: below ? y2 + 1.1 : y1 - 1.0, anchor: 'middle' };
      return { ref: pos, value: pos };
    }
    const right = cx > c.x;
    const pos: FieldPos = { x: right ? x2 + 0.6 : x1 - 0.6, y: cy, anchor: right ? 'start' : 'end' };
    return { ref: pos, value: pos };
  }
  if (!sides.top && !sides.bottom) {
    return { ref: { x: cx, y: y1 - 1.0, anchor: 'middle' }, value: { x: cx, y: y2 + 1.2, anchor: 'middle' } };
  }
  if (!sides.right) {
    return { ref: { x: x2 + 0.9, y: cy - 0.9, anchor: 'start' }, value: { x: x2 + 0.9, y: cy + 0.9, anchor: 'start' } };
  }
  if (!sides.left) {
    return { ref: { x: x1 - 0.9, y: cy - 0.9, anchor: 'end' }, value: { x: x1 - 0.9, y: cy + 0.9, anchor: 'end' } };
  }
  // Pins all round: tuck the fields outside the top-left and bottom-left corners.
  return { ref: { x: x1, y: y1 - 1.0, anchor: 'start' }, value: { x: x1, y: y2 + 1.2, anchor: 'start' } };
}

/** The room the reference and value take up (approximate: the font is the browser's). */
export function fieldBoxes(c: SchComponent, sym: SymbolDef): BBox[] {
  const f = fieldPositions(c, sym);
  const box = (p: FieldPos, text: string, size: number): BBox => {
    const w = text.length * size * 0.62, h = size * 0.55;
    const x1 = p.anchor === 'start' ? p.x : p.anchor === 'end' ? p.x - w : p.x - w / 2;
    return { x1, y1: p.y - h, x2: x1 + w, y2: p.y + h };
  };
  return sym.power ? [box(f.value, c.value, 1.2)] : [box(f.ref, c.ref, 1.3), box(f.value, c.value, 1.2)];
}

const LABEL_CHAR = 0.82;
/** A label written above a horizontal wire, relative to its point (NetLabel.over). */
export const overLabelBox = (name: string): BBox => ({ x1: 0, y1: -1.75, x2: Math.max(1, name.length * LABEL_CHAR) + 0.4, y2: -0.15 });

export function labelBBox(l: NetLabel): BBox {
  if (l.over && l.rot === 0) {
    const b = overLabelBox(l.name);
    return { x1: l.x, y1: l.y + b.y1, x2: l.x + b.x2, y2: l.y };
  }
  const w = Math.max(1, l.name.length * LABEL_CHAR) + 1.0;
  const h = 0.9;
  switch (l.rot) {
    case 0: return { x1: l.x, y1: l.y - h, x2: l.x + w, y2: l.y + h };
    case 180: return { x1: l.x - w, y1: l.y - h, x2: l.x, y2: l.y + h };
    case 90: return { x1: l.x - h, y1: l.y - w, x2: l.x + h, y2: l.y };
    default: return { x1: l.x - h, y1: l.y, x2: l.x + h, y2: l.y + w };
  }
}

export function sheetBBox(project: Pick<Project, 'symbols'>, sheet: Sheet): BBox {
  const b = emptyBBox();
  for (const c of sheet.components) {
    const cb = componentBBox(project, c);
    growBBox(b, cb.x1, cb.y1);
    growBBox(b, cb.x2, cb.y2);
    const sym = findSymbol(project, c.symbolId);
    for (const t of sym ? fieldBoxes(c, sym) : []) {
      growBBox(b, t.x1, t.y1);
      growBBox(b, t.x2, t.y2);
    }
  }
  for (const w of sheet.wires) {
    growBBox(b, w.x1, w.y1);
    growBBox(b, w.x2, w.y2);
  }
  for (const l of sheet.labels) {
    const lb = labelBBox(l);
    growBBox(b, lb.x1, lb.y1);
    growBBox(b, lb.x2, lb.y2);
  }
  for (const t of sheet.texts) growBBox(b, t.x, t.y, t.size * 2);
  if (!bboxValid(b)) return { x1: 0, y1: 0, x2: 150, y2: 100 };
  return b;
}

export type SchItemKind = 'component' | 'wire' | 'label' | 'junction' | 'noconnect' | 'text';
export interface SchHit {
  kind: SchItemKind;
  id: string;
}

const inBox = (b: BBox, x: number, y: number, pad = 0): boolean => x >= b.x1 - pad && x <= b.x2 + pad && y >= b.y1 - pad && y <= b.y2 + pad;

/** Topmost item under a point. Small things win over large ones. */
export function hitTest(project: Pick<Project, 'symbols'>, sheet: Sheet, x: number, y: number, tol: number): SchHit | null {
  for (const n of sheet.noConnects) if (Math.hypot(n.x - x, n.y - y) <= Math.max(tol, 0.8)) return { kind: 'noconnect', id: n.id };
  for (const j of sheet.junctions) if (Math.hypot(j.x - x, j.y - y) <= Math.max(tol, 0.6)) return { kind: 'junction', id: j.id };
  for (const l of sheet.labels) if (inBox(labelBBox(l), x, y, tol * 0.5)) return { kind: 'label', id: l.id };
  let best: { id: string; d: number } | null = null;
  for (const w of sheet.wires) {
    const d = pointSegDist(x, y, w.x1, w.y1, w.x2, w.y2);
    if (d <= tol && (!best || d < best.d)) best = { id: w.id, d };
  }
  if (best) return { kind: 'wire', id: best.id };
  let comp: { id: string; area: number } | null = null;
  for (const c of sheet.components) {
    const b = componentBBox(project, c);
    if (!inBox(b, x, y, tol * 0.5)) continue;
    const area = (b.x2 - b.x1) * (b.y2 - b.y1);
    if (!comp || area < comp.area) comp = { id: c.id, area };
  }
  if (comp) return { kind: 'component', id: comp.id };
  for (const t of sheet.texts) {
    const w = t.text.length * t.size * 0.6;
    if (x >= t.x - tol && x <= t.x + w + tol && y >= t.y - t.size && y <= t.y + t.size * 0.4) return { kind: 'text', id: t.id };
  }
  return null;
}

/** Ids of everything fully inside a selection rectangle. */
export function itemsInBox(project: Pick<Project, 'symbols'>, sheet: Sheet, box: BBox): string[] {
  const inside = (b: BBox) => b.x1 >= box.x1 && b.x2 <= box.x2 && b.y1 >= box.y1 && b.y2 <= box.y2;
  const pt = (x: number, y: number) => x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2;
  const ids: string[] = [];
  for (const c of sheet.components) if (inside(componentBBox(project, c, false))) ids.push(c.id);
  for (const w of sheet.wires) if (pt(w.x1, w.y1) && pt(w.x2, w.y2)) ids.push(w.id);
  for (const l of sheet.labels) if (pt(l.x, l.y)) ids.push(l.id);
  for (const j of sheet.junctions) if (pt(j.x, j.y)) ids.push(j.id);
  for (const n of sheet.noConnects) if (pt(n.x, n.y)) ids.push(n.id);
  for (const t of sheet.texts) if (pt(t.x, t.y)) ids.push(t.id);
  return ids;
}

// ------------------------------------------------------------------ moving

export interface MovePlan {
  comps: Set<string>;
  /** Wires that move as a whole. */
  wires: Set<string>;
  /** Wires with one end attached to something that moves: which end follows (1 or 2). */
  stretch: Map<string, 1 | 2>;
  labels: Set<string>;
  junctions: Set<string>;
  noConnects: Set<string>;
  texts: Set<string>;
}

/**
 * Work out what follows the selection. Wires attached to a moved pin stretch;
 * a short stub that leads only to a label or power port travels along whole,
 * together with that label or port.
 */
export function planMove(project: Pick<Project, 'symbols'>, sheet: Sheet, selected: Iterable<string>): MovePlan {
  const sel = new Set(selected);
  const plan: MovePlan = { comps: new Set(), wires: new Set(), stretch: new Map(), labels: new Set(), junctions: new Set(), noConnects: new Set(), texts: new Set() };
  const moved = new Set<string>(); // point keys that move
  const pinsOf = new Map<string, { x: number; y: number }[]>();
  const powerComp = new Map<string, boolean>();
  for (const c of sheet.components) {
    pinsOf.set(c.id, componentPins(project, c).map((p) => ({ x: p.x, y: p.y })));
    powerComp.set(c.id, !!findSymbol(project, c.symbolId)?.power);
  }
  // How many "real" things meet at each point (wire ends and pins of ordinary parts).
  const usage = new Map<string, number>();
  const use = (x: number, y: number) => usage.set(ptKey(x, y), (usage.get(ptKey(x, y)) ?? 0) + 1);
  for (const w of sheet.wires) {
    use(w.x1, w.y1);
    use(w.x2, w.y2);
  }
  for (const c of sheet.components) if (!powerComp.get(c.id)) for (const p of pinsOf.get(c.id)!) use(p.x, p.y);

  // A wire that ends partway along another one is held there as firmly as by a pin.
  for (const w of sheet.wires) {
    for (const [x, y] of [[w.x1, w.y1], [w.x2, w.y2]]) {
      if (sheet.wires.some((o) => o !== w && !samePt(o.x1, o.y1, x, y) && !samePt(o.x2, o.y2, x, y) && pointOnSeg(x, y, o.x1, o.y1, o.x2, o.y2, 1e-3))) use(x, y);
    }
  }

  const addComp = (id: string) => {
    if (plan.comps.has(id)) return;
    plan.comps.add(id);
    for (const p of pinsOf.get(id) ?? []) moved.add(ptKey(p.x, p.y));
  };
  for (const c of sheet.components) if (sel.has(c.id)) addComp(c.id);
  for (const w of sheet.wires) {
    if (!sel.has(w.id)) continue;
    plan.wires.add(w.id);
    moved.add(ptKey(w.x1, w.y1));
    moved.add(ptKey(w.x2, w.y2));
  }
  for (const l of sheet.labels) if (sel.has(l.id)) plan.labels.add(l.id);
  for (const j of sheet.junctions) if (sel.has(j.id)) plan.junctions.add(j.id);
  for (const n of sheet.noConnects) if (sel.has(n.id)) plan.noConnects.add(n.id);
  for (const t of sheet.texts) if (sel.has(t.id)) plan.texts.add(t.id);

  // Only components drag their wiring along; a lone selected wire or label just moves.
  if (plan.comps.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const w of sheet.wires) {
        if (plan.wires.has(w.id)) continue;
        const k1 = ptKey(w.x1, w.y1), k2 = ptKey(w.x2, w.y2);
        const m1 = moved.has(k1), m2 = moved.has(k2);
        if (m1 && m2) {
          plan.wires.add(w.id);
          plan.stretch.delete(w.id);
          changed = true;
        } else if (m1 || m2) {
          const farKey = m1 ? k2 : k1;
          // A far end that touches nothing else real is a stub: take it along whole.
          if ((usage.get(farKey) ?? 0) <= 1) {
            plan.wires.add(w.id);
            plan.stretch.delete(w.id);
            moved.add(farKey);
            changed = true;
          } else if (!plan.stretch.has(w.id)) {
            plan.stretch.set(w.id, m1 ? 1 : 2);
          }
        }
      }
      for (const c of sheet.components) {
        if (plan.comps.has(c.id) || !powerComp.get(c.id)) continue;
        if ((pinsOf.get(c.id) ?? []).some((p) => moved.has(ptKey(p.x, p.y)))) {
          addComp(c.id);
          changed = true;
        }
      }
    }
    for (const l of sheet.labels) if (moved.has(ptKey(l.x, l.y))) plan.labels.add(l.id);
    for (const n of sheet.noConnects) if (moved.has(ptKey(n.x, n.y))) plan.noConnects.add(n.id);
    for (const j of sheet.junctions) if (moved.has(ptKey(j.x, j.y))) plan.junctions.add(j.id);
  }
  return plan;
}

/** Apply a move of (dx, dy) to `sheet`, positions taken from the untouched `base`. */
export function applyMove(sheet: Sheet, base: Sheet, plan: MovePlan, dx: number, dy: number): void {
  const baseComp = new Map(base.components.map((c) => [c.id, c]));
  const baseWire = new Map(base.wires.map((w) => [w.id, w]));
  for (const c of sheet.components) {
    const b = baseComp.get(c.id);
    if (b && plan.comps.has(c.id)) {
      c.x = b.x + dx;
      c.y = b.y + dy;
    }
  }
  // Rebuild the wire list so jogs added on the previous step do not pile up.
  const wires: Sheet['wires'] = [];
  for (const b of base.wires) {
    if (plan.wires.has(b.id)) {
      wires.push({ id: b.id, x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy });
      continue;
    }
    const end = plan.stretch.get(b.id);
    if (!end) {
      wires.push({ ...b });
      continue;
    }
    // Fixed end F stays, moving end M follows; keep the wire's direction at F and add a jog.
    const fx = end === 1 ? b.x2 : b.x1, fy = end === 1 ? b.y2 : b.y1;
    const mx = (end === 1 ? b.x1 : b.x2) + dx, my = (end === 1 ? b.y1 : b.y2) + dy;
    const horizontal = Math.abs(b.y1 - b.y2) < 1e-6;
    const vertical = Math.abs(b.x1 - b.x2) < 1e-6;
    if ((horizontal && Math.abs(my - fy) < 1e-6) || (vertical && Math.abs(mx - fx) < 1e-6) || (!horizontal && !vertical)) {
      wires.push({ id: b.id, x1: fx, y1: fy, x2: mx, y2: my });
    } else {
      const cx = horizontal ? mx : fx;
      const cy = horizontal ? fy : my;
      wires.push({ id: b.id, x1: fx, y1: fy, x2: cx, y2: cy });
      wires.push({ id: `${b.id}~j`, x1: cx, y1: cy, x2: mx, y2: my });
    }
  }
  void baseWire;
  // Wires created after the drag began (there are none in practice) are kept.
  for (const w of sheet.wires) if (!base.wires.some((b) => b.id === w.id) && !w.id.endsWith('~j')) wires.push(w);
  sheet.wires = wires;
  const shift = <T extends { id: string; x: number; y: number }>(list: T[], baseList: T[], ids: Set<string>) => {
    const bm = new Map(baseList.map((i) => [i.id, i]));
    for (const it of list) {
      const b = bm.get(it.id);
      if (b && ids.has(it.id)) {
        it.x = b.x + dx;
        it.y = b.y + dy;
      }
    }
  };
  shift(sheet.labels, base.labels, plan.labels);
  shift(sheet.junctions, base.junctions, plan.junctions);
  shift(sheet.noConnects, base.noConnects, plan.noConnects);
  shift(sheet.texts, base.texts, plan.texts);
}

/** Remove zero-length and duplicate wires, and merge straight runs that only meet each other. */
export function tidyWires(project: Pick<Project, 'symbols'>, sheet: Sheet): void {
  const seen = new Set<string>();
  sheet.wires = sheet.wires.filter((w) => {
    if (Math.abs(w.x1 - w.x2) < 1e-6 && Math.abs(w.y1 - w.y2) < 1e-6) return false;
    const a = ptKey(w.x1, w.y1), b = ptKey(w.x2, w.y2);
    const k = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // Points where exactly two collinear wires meet and nothing else connects can be merged.
  const busy = new Set<string>();
  for (const c of sheet.components) for (const p of componentPins(project, c)) busy.add(ptKey(p.x, p.y));
  for (const l of sheet.labels) busy.add(ptKey(l.x, l.y));
  for (const j of sheet.junctions) busy.add(ptKey(j.x, j.y));
  let merged = true;
  while (merged) {
    merged = false;
    const ends = new Map<string, number[]>();
    sheet.wires.forEach((w, i) => {
      for (const k of [ptKey(w.x1, w.y1), ptKey(w.x2, w.y2)]) {
        const l = ends.get(k);
        if (l) l.push(i);
        else ends.set(k, [i]);
      }
    });
    for (const [k, idx] of ends) {
      if (idx.length !== 2 || busy.has(k)) continue;
      const a = sheet.wires[idx[0]], b = sheet.wires[idx[1]];
      const ha = Math.abs(a.y1 - a.y2) < 1e-6, hb = Math.abs(b.y1 - b.y2) < 1e-6;
      const va = Math.abs(a.x1 - a.x2) < 1e-6, vb = Math.abs(b.x1 - b.x2) < 1e-6;
      if (!((ha && hb) || (va && vb))) continue;
      // A third wire passing through this point would make it a junction: leave it.
      const [px, py] = k.split(',').map((v) => Number(v) / 1000);
      if (sheet.wires.some((w, i) => i !== idx[0] && i !== idx[1] && pointSegDist(px, py, w.x1, w.y1, w.x2, w.y2) < 1e-3)) continue;
      const far = (w: typeof a) => (ptKey(w.x1, w.y1) === k ? { x: w.x2, y: w.y2 } : { x: w.x1, y: w.y1 });
      const p1 = far(a), p2 = far(b);
      a.x1 = p1.x;
      a.y1 = p1.y;
      a.x2 = p2.x;
      a.y2 = p2.y;
      sheet.wires.splice(idx[1], 1);
      merged = true;
      break;
    }
  }
}

/** Rotation that keeps text readable when it extends in direction `dir` from its anchor. */
export function dirText(dir: Rot | number): { rotate: number; anchor: 'start' | 'end' } {
  switch (((dir % 360) + 360) % 360) {
    case 0: return { rotate: 0, anchor: 'start' };
    case 180: return { rotate: 0, anchor: 'end' };
    case 90: return { rotate: -90, anchor: 'start' };
    default: return { rotate: -90, anchor: 'end' };
  }
}
