import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { BoardComponent, Project } from './types';
import { sampleProject } from './sample';
import { newProject } from './project';
import { outlineToPoly, pointInPoly, rectOutline } from './geom';
import { courtyardBBox, syncBoard } from './board';
import { placedPads, primGap } from './shapes';
import { applyLabels, labelAt, placedGraphics, placedLabel, tidyLabels } from './labels';
import { findFootprint } from '../library';
import { applyPlacement, autoplace } from '../pcb/autoplace';
import { generateFab } from '../fab';

const fpOf = (p: Project, c: BoardComponent) => findFootprint(p, c.footprintId)!;
const byRef = (p: Project, ref: string) => p.board.components.find((c) => c.ref === ref)!;
const tidy = (p: Project, only?: string[]) => {
  const r = tidyLabels(p, only);
  return { r, p: produce(p, (d) => applyLabels(d, r)) };
};

/** Everything wrong with the labels of a board, in words. */
function faults(p: Project): string[] {
  const out: string[] = [];
  const outline = outlineToPoly(p.board.outline, 0.02);
  const labels = p.board.components.map((c) => ({ c, l: placedLabel(c, fpOf(p, c)) })).filter((e) => e.l);
  for (const { c, l } of labels) {
    for (let i = 0; i < 8; i += 2) if (!pointInPoly(l!.prim.pts[i], l!.prim.pts[i + 1], outline)) out.push(`${c.ref} hangs over the edge`);
    for (const o of p.board.components) {
      for (const pad of placedPads(o, fpOf(p, o))) {
        if (pad.pad.type === 'smd' && o.side !== c.side) continue;
        if (primGap(pad.prim, l!.prim) < 0.1) out.push(`${c.ref} on pad ${o.ref}.${pad.pad.number}`);
      }
    }
    for (const o of labels) if (o.c.ref > c.ref && o.c.side === c.side && primGap(o.l!.prim, l!.prim) < 0.05) out.push(`${c.ref} on ${o.c.ref}`);
    if (![0, 90].includes(Math.round(l!.rot))) out.push(`${c.ref} reads at ${l!.rot}`);
  }
  return [...new Set(out)];
}

describe('reference labels', () => {
  it('follow the part, with the footprint default when nothing is set', () => {
    const p = sampleProject();
    const r1 = byRef(p, 'R1'), fp = fpOf(p, r1);
    expect(placedGraphics(r1, fp)).toBe(fp.graphics);
    const before = placedLabel(r1, fp)!;
    expect(before.y).toBeLessThan(r1.y);
    const moved = { ...r1, label: { x: 2, y: 1, rot: 0 } };
    expect(placedLabel(moved, fp)).toMatchObject({ x: r1.x + 2, y: r1.y + 1, rot: 0 });
    // Turned a quarter left, what was right of the part is above it.
    const turned = placedLabel({ ...moved, rot: 90 }, fp)!;
    expect([turned.x - r1.x, turned.y - r1.y].map((v) => Math.round(v * 1000) / 1000)).toEqual([1, -2]);
    expect(placedLabel({ ...r1, label: { hidden: true } }, fp)).toBeNull();
    // The rest of the silkscreen is untouched.
    expect(placedGraphics({ ...r1, label: { hidden: true } }, fp)).toHaveLength(fp.graphics.length - 1);
  });

  it('can be put at any point of the board, on either side, whatever the part is turned to', () => {
    const p = sampleProject();
    for (const side of ['top', 'bottom'] as const) for (const rot of [0, 90, 200]) for (const read of [0, 90]) {
      const c: BoardComponent = { ...byRef(p, 'U1'), side, rot };
      const l = placedLabel({ ...c, label: labelAt(c, 11, 7, read) }, fpOf(p, c))!;
      expect(l.x).toBeCloseTo(11, 2);
      expect(l.y).toBeCloseTo(7, 2);
      expect(((l.rot - read) % 360 + 360) % 360).toBeCloseTo(0, 6);
    }
  });

  it('are tidied off the pads, the edge and each other, and read upright', () => {
    // Placed automatically, parts end up at all angles with their labels on top of one another.
    const parked = produce(sampleProject(), (d) => {
      d.board.tracks = [];
      d.board.vias = [];
      d.board.outline = rectOutline(0, 0, 26, 20, 1);
      for (const c of d.board.components) c.x += 100;
    });
    const messy = produce(parked, (d) => applyPlacement(d, autoplace(parked).placed));
    expect(faults(messy).length).toBeGreaterThan(0);
    const { r, p } = tidy(messy);
    expect(r.hidden).toEqual([]);
    expect(faults(p)).toEqual([]);
    // Every label is beside its own part, closer to it than to any other.
    for (const c of p.board.components) {
      const l = placedLabel(c, fpOf(p, c))!;
      const away = (o: BoardComponent) => {
        const b = courtyardBBox(o, fpOf(p, o));
        return Math.hypot(Math.max(b.x1 - l.x, 0, l.x - b.x2), Math.max(b.y1 - l.y, 0, l.y - b.y2));
      };
      expect(away(c), c.ref).toBeLessThan(3);
    }
    // Same board, same answer.
    expect([...tidyLabels(messy).labels]).toEqual([...r.labels]);
  });

  it('leave hand-placed ones alone and keep the others clear of them', () => {
    const base = sampleProject();
    const r1 = byRef(base, 'R1');
    const p = produce(base, (d) => {
      const c = d.board.components.find((k) => k.ref === 'R1')!;
      // Parked right where C3's label would like to be.
      const c3 = d.board.components.find((k) => k.ref === 'C3')!;
      c.label = { ...labelAt(r1, c3.x, courtyardBBox(c3, fpOf(base, c3)).y1 - 0.6, 0), fixed: true };
    });
    const { r, p: after } = tidy(p);
    expect(r.labels.has('R1')).toBe(false);
    expect(byRef(after, 'R1').label).toEqual(byRef(p, 'R1').label);
    expect(faults(after)).toEqual([]);
    // Asked about one part only, it touches one part only.
    expect([...tidyLabels(p, ['R2']).labels.keys()]).toEqual(['R2']);
  });

  it('are hidden, and reported, where there is no room at all', () => {
    // A board hardly bigger than the part.
    const p = produce(newProject('tiny'), (d) => {
      d.board.outline = rectOutline(0, 0, 3.4, 1.9, 0);
      d.board.components.push({ id: 'r', ref: 'R1', value: '', footprintId: 'R_0603', x: 1.7, y: 0.95, rot: 0, side: 'top', padNets: {} });
    });
    const { r, p: after } = tidy(p);
    expect(r.hidden).toEqual(['R1']);
    expect(placedLabel(byRef(after, 'R1'), fpOf(after, byRef(after, 'R1')))).toBeNull();
  });

  it('come out the same in the Gerber, and survive an update from the schematic', () => {
    const p = sampleProject();
    const silk = (q: Project) => generateFab(q).files.find((f) => f.name.endsWith('.gto'))!.content;
    const hiddenAll = produce(p, (d) => { for (const c of d.board.components) c.label = { hidden: true }; });
    expect(silk(hiddenAll).length).toBeLessThan(silk(p).length * 0.8);
    const moved = produce(p, (d) => { d.board.components.find((c) => c.ref === 'U1')!.label = { x: 0, y: 5, rot: 0 }; });
    expect(silk(moved)).not.toBe(silk(p));
    const synced = produce(moved, (d) => void syncBoard(d));
    expect(byRef(synced, 'U1').label).toEqual({ x: 0, y: 5, rot: 0 });
  });
});
