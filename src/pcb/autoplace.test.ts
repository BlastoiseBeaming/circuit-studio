import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { BoardComponent, OutlinePath, Project } from '../core/types';
import { sampleProject } from '../core/sample';
import { newProject } from '../core/project';
import { circleOutline, fpToWorld, outlineBBox, outlineToPoly, pointInPoly, rectOutline } from '../core/geom';
import { analyzeConnectivity, courtyardBBox } from '../core/board';
import { DRIFT_CODES, runDrc } from '../core/drc';
import { addComponent } from '../core/build';
import { placedPads } from '../core/shapes';
import { findFootprint } from '../library';
import { applyPlacement, autoplace, isOnBoard, opensOntoBoard, suggestBoardSize } from './autoplace';
import { autoroute } from './autoroute';

/** The demo board with its copper stripped and every part parked to the right of the outline. */
const parked = (outline: OutlinePath = rectOutline(0, 0, 40, 30, 2)): Project =>
  produce(sampleProject(), (d) => {
    d.board.tracks = [];
    d.board.vias = [];
    d.board.outline = outline;
    let x = outlineBBox(outline).x2 + 10;
    for (const c of d.board.components) {
      Object.assign(c, { x, y: 5, rot: 0 });
      x += 12;
    }
  });

const place = (p: Project, opts = {}): { p: Project; r: ReturnType<typeof autoplace> } => {
  const r = autoplace(p, opts);
  return { p: produce(p, (d) => applyPlacement(d, r.placed)), r };
};

const box = (p: Project, c: BoardComponent) => courtyardBBox(c, findFootprint(p, c.footprintId));
const byRef = (p: Project, ref: string): BoardComponent => p.board.components.find((c) => c.ref === ref)!;

/** DRC findings that are about where the parts are, not about missing tracks, labels or how these boards were put together. */
const placementFaults = (p: Project): string[] =>
  runDrc(p).filter((v) => v.code !== 'unrouted' && v.code !== 'silk-on-pad' && !DRIFT_CODES.has(v.code)).map((v) => v.message);

/** Every point round the edge of the box, and its middle, is inside the outline. */
function expectInside(p: Project, ref: string): void {
  const b = box(p, byRef(p, ref));
  const poly = outlineToPoly(p.board.outline, 0.02);
  for (let i = 0; i <= 10; i++) {
    const x = b.x1 + ((b.x2 - b.x1) * i) / 10, y = b.y1 + ((b.y2 - b.y1) * i) / 10;
    for (const [px, py] of [[x, b.y1], [x, b.y2], [b.x1, y], [b.x2, y]]) expect(pointInPoly(px, py, poly), `${ref} at ${px},${py}`).toBe(true);
  }
}

describe('automatic placement', () => {
  it('places every parked part on the board, with no overlaps and nothing over the edge', () => {
    const { p, r } = place(parked());
    expect(r.unplaced).toEqual([]);
    expect(r.placed.map((m) => m.ref).sort()).toEqual(parked().board.components.map((c) => c.ref).sort());
    expect(placementFaults(p)).toEqual([]);
    for (const c of p.board.components) expectInside(p, c.ref);
    // The gap asked for is kept between every pair of courtyards.
    const boxes = p.board.components.map((c) => ({ ref: c.ref, b: box(p, c) }));
    for (const a of boxes) for (const b of boxes) {
      if (a.ref >= b.ref) continue;
      const gap = Math.max(a.b.x1 - b.b.x2, b.b.x1 - a.b.x2, a.b.y1 - b.b.y2, b.b.y1 - a.b.y2);
      expect(gap, `${a.ref} to ${b.ref}`).toBeGreaterThanOrEqual(0.4 - 1e-6);
    }
  });

  it('never overlaps anything on a cramped board, whatever the random search does', () => {
    // Little free space means big and small parts often try to trade places side by side.
    const start = parked(rectOutline(0, 0, 21, 17, 0));
    for (let seed = 1; seed <= 25; seed++) {
      const { p, r } = place(start, { seed });
      const on = produce(p, (d) => {
        d.board.components = d.board.components.filter((c) => r.placed.some((m) => m.ref === c.ref));
      });
      expect(on.board.components.length).toBeGreaterThan(6);
      expect(placementFaults(on), `seed ${seed}`).toEqual([]);
    }
  });

  it('gives the same result every time for the same seed, and does not touch its input', () => {
    const p = parked();
    const before = JSON.stringify(p);
    const a = autoplace(p), b = autoplace(p), c = autoplace(p, { seed: 7 });
    expect(a).toEqual(b);
    expect(c.placed).not.toEqual(a.placed);
    expect(JSON.stringify(p)).toBe(before);
  });

  it('connects up shorter than a person laying the parts out in a hurry', () => {
    // The hand-placed demo board is the yardstick: total length of the ratsnest.
    const length = (p: Project) => analyzeConnectivity(p).ratsnest.reduce((a, l) => a + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0);
    const hand = produce(sampleProject(), (d) => {
      d.board.tracks = [];
      d.board.vias = [];
    });
    expect(length(place(parked()).p)).toBeLessThan(length(hand) * 0.8);
  });

  it('leaves parts that are already on the board exactly where they are', () => {
    const start = produce(parked(), (d) => {
      Object.assign(d.board.components.find((c) => c.ref === 'U1')!, { x: 30.1, y: 11.3, rot: 37 });
    });
    const { p, r } = place(start);
    expect(r.placed.some((m) => m.ref === 'U1')).toBe(false);
    expect(byRef(p, 'U1')).toEqual(byRef(start, 'U1'));
    expect(placementFaults(p)).toEqual([]);
    for (const c of p.board.components) expect(isOnBoard(p, c), c.ref).toBe(true);
  });

  it('never moves a locked part', () => {
    const start = produce(parked(), (d) => {
      Object.assign(d.board.components.find((c) => c.ref === 'U1')!, { x: 30, y: 11, locked: true });
    });
    const all = start.board.components.map((c) => c.ref);
    const { p, r } = place(start, { refs: all });
    expect(r.placed.some((m) => m.ref === 'U1')).toBe(false);
    expect(r.placed.length).toBe(all.length - 1);
    expect(byRef(p, 'U1')).toEqual(byRef(start, 'U1'));
    expect(placementFaults(p)).toEqual([]);
  });

  it('moves only the parts it is given, wherever they are', () => {
    const start = place(parked()).p;
    const { p, r } = place(start, { refs: ['R1', 'C3'], seed: 3 });
    expect(r.placed.map((m) => m.ref).sort()).toEqual(['C3', 'R1']);
    for (const c of start.board.components) if (c.ref !== 'R1' && c.ref !== 'C3') expect(byRef(p, c.ref)).toEqual(c);
    expect(placementFaults(p)).toEqual([]);
  });

  it('says which parts do not fit on a board that is too small, and places the rest cleanly', () => {
    const start = parked(rectOutline(0, 0, 14, 10, 0));
    const { p, r } = place(start);
    expect(r.unplaced.length).toBeGreaterThan(0);
    expect(r.placed.length).toBeGreaterThan(0);
    expect(r.placed.length + r.unplaced.length).toBe(p.board.components.length);
    for (const m of r.placed) expectInside(p, m.ref);
    // The ones that did not fit stay parked where they were.
    for (const ref of r.unplaced) expect(byRef(p, ref)).toEqual(byRef(start, ref));
  });

  it('puts mounting holes in the corners', () => {
    const start = produce(parked(rectOutline(0, 0, 50, 40, 3)), (d) => {
      const hole = 'MountingHole_3.2mm_M3';
      expect(findFootprint(d, hole), hole).toBeTruthy();
      for (let i = 1; i <= 4; i++) d.board.components.push({ id: `h${i}`, ref: `H${i}`, value: 'M3', footprintId: hole, x: 200, y: i * 10, rot: 0, side: 'top', padNets: {} });
    });
    const { p, r } = place(start);
    expect(r.unplaced).toEqual([]);
    const quadrants = [1, 2, 3, 4].map((i) => byRef(p, `H${i}`)).map((h) => {
      expect(Math.min(h.x, 50 - h.x)).toBeLessThan(5);
      expect(Math.min(h.y, 40 - h.y)).toBeLessThan(5);
      return `${h.x < 25 ? 'L' : 'R'}${h.y < 20 ? 'T' : 'B'}`;
    });
    expect(quadrants.sort()).toEqual(['LB', 'LT', 'RB', 'RT']);
    expect(placementFaults(p)).toEqual([]);
  });

  it('sets a screw terminal on an edge with its wire entry facing out', () => {
    const start = produce(parked(), (d) => {
      const j = d.board.components.find((c) => c.ref === 'J1')!;
      j.footprintId = 'TerminalBlock_1x02_P5.08';
    });
    const { p, r } = place(start);
    expect(r.unplaced).toEqual([]);
    const j = byRef(p, 'J1');
    // The footprint's wire entry faces its own +Y.
    const out = fpToWorld({ x: 0, y: 0, rot: j.rot, side: 'top' }, 0, 1);
    const b = box(p, j);
    const gap = out.x > 0.5 ? 40 - b.x2 : out.x < -0.5 ? b.x1 : out.y > 0.5 ? 30 - b.y2 : b.y1;
    expect(Math.abs(gap)).toBeLessThan(0.6);
    expect(placementFaults(p)).toEqual([]);
  });

  it('sends a connector to another edge when the nearest one is full', () => {
    // Five terminals on a square board: no edge has room for more than two.
    const start = produce(newProject('edges'), (d) => {
      d.board.outline = rectOutline(0, 0, 32, 32, 0);
      for (let i = 1; i <= 5; i++) {
        d.board.components.push({ id: `j${i}`, ref: `J${i}`, value: '', footprintId: 'TerminalBlock_1x02_P5.08', x: 100, y: i * 20, rot: 0, side: 'top', padNets: { '1': 'A', '2': 'GND' } });
      }
    });
    for (const seed of [1, 2, 3, 4, 5]) {
      const { p, r } = place(start, { seed });
      expect(r.unplaced).toEqual([]);
      for (const c of p.board.components) expect(opensOntoBoard(p, c), `${c.ref} with seed ${seed}`).toBe(false);
      expect(placementFaults(p)).toEqual([]);
    }
    // The same part turned round, or set in the middle, is caught; a plain pin header never is.
    const { p } = place(start);
    const turned = produce(p, (d) => {
      d.board.components[0].rot = (d.board.components[0].rot + 180) % 360;
      Object.assign(d.board.components[1], { x: 16, y: 16 });
    });
    expect(turned.board.components.map((c) => opensOntoBoard(turned, c))).toEqual([true, true, false, false, false]);
    const header = place(parked()).p;
    expect(opensOntoBoard(header, byRef(header, 'J1'))).toBe(false);
  });

  it('keeps to a board of any shape, and out of its cutouts', () => {
    const round = parked(circleOutline(0, 0, 21));
    const a = place(round);
    expect(a.r.unplaced).toEqual([]);
    for (const c of a.p.board.components) expectInside(a.p, c.ref);
    expect(placementFaults(a.p)).toEqual([]);

    // An L with a window in it.
    const ell: OutlinePath = { pts: [[0, 0], [40, 0], [40, 14], [16, 14], [16, 36], [0, 36]].map(([x, y]) => ({ x, y })) };
    const holed = produce(parked(ell), (d) => {
      d.board.cutouts.push(rectOutline(20, 4, 5, 5, 0));
    });
    const b = place(holed);
    expect(b.r.unplaced).toEqual([]);
    for (const c of b.p.board.components) {
      expectInside(b.p, c.ref);
      const k = box(b.p, c);
      expect(k.x1 >= 25 || k.x2 <= 20 || k.y1 >= 9 || k.y2 <= 4, `${c.ref} in the window`).toBe(true);
    }
    expect(placementFaults(b.p)).toEqual([]);
  });

  it('gives the autorouter a board it can finish', () => {
    for (const seed of [1, 2, 3]) {
      const { p } = place(parked(), { seed });
      const r = autoroute(p);
      const after = produce(p, (d) => {
        d.board.tracks.push(...r.tracks);
        d.board.vias.push(...r.vias);
      });
      expect(r.failed, `seed ${seed}`).toEqual([]);
      expect(runDrc(after).map((v) => v.message), `seed ${seed}`).toEqual([]);
    }
  });

  it('puts each bypass capacitor at its own supply pin of the chip it was drawn beside', () => {
    // Two chips on one supply, with the capacitors drawn next to them on the sheet: four for the
    // 28-pin chip, whose supply pins are on both sides, and one for the small one.
    const p = produce(newProject('bypass'), (d) => {
      const sid = d.sheets[0].id;
      const put = (symbolId: string, x: number, y: number, value: string, footprintId: string) => addComponent(d, sid, { symbolId, x, y, value, footprintId });
      const u1 = put('NE555', 100, 100, 'BIG', 'QFN-56_7x7_P0.4_EP3.2'), u2 = put('NE555', 260, 100, 'SMALL', 'SOIC-8');
      const caps = [0, 1, 2, 3].map((i) => put('C', 80 + i * 12, 60, '100n', 'C_0402'));
      const far = put('C', 260, 60, '100n', 'C_0402');
      d.board.outline = rectOutline(0, 0, 50, 35, 0);
      const add = (c: typeof u1, padNets: Record<string, string>) => {
        d.board.components.push({ id: c.id, ref: c.ref, value: c.value, footprintId: c.footprintId!, x: 100, y: 0, rot: 0, side: 'top', padNets });
      };
      add(u1, { '1': '+3V3', '15': '+3V3', '29': '+3V3', '43': '+3V3', '57': 'GND' });
      add(u2, { '8': '+3V3', '1': 'GND' });
      for (const c of [...caps, far]) add(c, { '1': '+3V3', '2': 'GND' });
    });
    const r = autoplace(p);
    expect(r.unplaced).toEqual([]);
    const q = produce(p, (d) => applyPlacement(d, r.placed));
    expect(placementFaults(q)).toEqual([]);
    const pad = (ref: string, n: string) => placedPads(byRef(q, ref), findFootprint(q, byRef(q, ref).footprintId)).find((a) => a.pad.number === n)!;
    const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
    // Every one of U1's four supply pins has a different capacitor right beside it.
    const served = ['1', '15', '29', '43'].map((pin) => {
      const near = ['C1', 'C2', 'C3', 'C4'].map((c) => ({ c, d: dist(pad(c, '1'), pad('U1', pin)) })).sort((a, b) => a.d - b.d)[0];
      expect(near.d, `U1.${pin}`).toBeLessThan(4);
      return near.c;
    });
    expect(new Set(served).size).toBe(4);
    expect(dist(pad('C5', '1'), pad('U2', '8'))).toBeLessThan(4);
  });

  it('reports a part whose footprint is unknown instead of skipping it quietly', () => {
    const start = produce(parked(), (d) => {
      d.board.components.find((c) => c.ref === 'R2')!.footprintId = 'no-such-footprint';
    });
    expect(autoplace(start).unplaced).toEqual(['R2']);
  });

  it('suggests a board the parts fit on', () => {
    const p = parked();
    const size = suggestBoardSize(p);
    const { r } = place(parked(rectOutline(0, 0, size.width, size.height, 0)));
    expect(r.unplaced).toEqual([]);
    expect(size.width * size.height).toBeLessThan(40 * 30);
    expect(suggestBoardSize(newProject('empty')).width).toBeGreaterThan(0);
  });
});
