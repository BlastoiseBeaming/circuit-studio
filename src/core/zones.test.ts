import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import ClipperLib from 'clipper-lib';
import type { Project, Zone } from './types';
import { sampleProject } from './sample';
import { newProject } from './project';
import { analyzeConnectivity, copperItems } from './board';
import { runDrc } from './drc';
import { fillWhole, fillWork, pointInFill, withZoneFills, type ZoneFill, zoneFills, zoneMinWidth } from './zones';
import { pointPolyEdgeDist, polyArea, rectOutline } from './geom';
import { primOutline } from './shapes';
import { findFootprint } from '../library';

const withPlane = (layer: 'F.Cu' | 'B.Cu', net = 'GND') =>
  produce(sampleProject(), (d) => {
    d.board.zones.push({ id: 'z1', net, layer, pts: [-5, -5, 45, -5, 45, 35, -5, 35] });
  });

describe('copper pours', () => {
  it('fills a ground plane that joins every ground pad it reaches', () => {
    const before = analyzeConnectivity(sampleProject());
    const p = withPlane('B.Cu');
    const fill = zoneFills(p).get('z1')!;
    expect(fill.length).toBe(1);
    // Through-hole ground pads (J1.2, C1.2) and the ground via sit in the copper.
    const items = copperItems(p);
    const j12 = items.find((i) => i.label === 'J1.2')!;
    const c12 = items.find((i) => i.label === 'C1.2')!;
    expect(pointInFill(fill, j12.x, j12.y)).toBe(0);
    expect(pointInFill(fill, c12.x, c12.y)).toBe(0);
    // Pads on other nets are cut out of it.
    const j11 = items.find((i) => i.label === 'J1.1')!;
    expect(pointInFill(fill, j11.x, j11.y)).toBe(-1);
    // The plane does routing work: C1.2 is now connected, so fewer connections remain.
    const after = analyzeConnectivity(p);
    expect(after.ratsnest.length).toBeLessThan(before.ratsnest.length);
    expect(after.cluster.get(j12.key)).toBe(after.cluster.get(c12.key));
  });

  it('keeps the rule clearance from other nets and from the board edge', () => {
    const p = withPlane('B.Cu');
    const fill = zoneFills(p).get('z1')!;
    const { clearance, edgeClearance } = p.board.rules;
    const rings = fill.flat();
    for (const it of copperItems(p)) {
      if (it.net === 'GND' || !it.layers.includes('B.Cu')) continue;
      // Every point of the item's own outline must be at least the clearance from fill copper.
      const outline = primOutline(it.prim, 4);
      for (let i = 0; i < outline.length; i += 2) {
        expect(pointInFill(fill, outline[i], outline[i + 1]), `${it.label} inside fill`).toBe(-1);
        const d = Math.min(...rings.map((r) => pointPolyEdgeDist(outline[i], outline[i + 1], r)));
        expect(d, `${it.label} gap`).toBeGreaterThan(clearance - 0.012);
      }
    }
    // The 40 x 30 board: no fill vertex closer to the edge than the edge clearance.
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i += 2) {
        expect(ring[i]).toBeGreaterThan(edgeClearance - 0.01);
        expect(ring[i]).toBeLessThan(40 - edgeClearance + 0.01);
        expect(ring[i + 1]).toBeGreaterThan(edgeClearance - 0.01);
        expect(ring[i + 1]).toBeLessThan(30 - edgeClearance + 0.01);
      }
    }
    expect(runDrc(p).filter((v) => v.code === 'clearance' || v.code === 'short')).toEqual([]);
  });

  it('keeps overlapping pours of different nets apart, the smaller one winning', () => {
    // A board-wide ground pour on the top layer, and a supply pour drawn inside it around R1.
    const r1 = sampleProject().board.components.find((c) => c.ref === 'R1')!;
    const supply = Object.values(r1.padNets).find((n) => n !== 'GND')!;
    const island = [r1.x - 4, r1.y - 3, r1.x + 4, r1.y - 3, r1.x + 4, r1.y + 3, r1.x - 4, r1.y + 3];
    const build = (order: 'ground-first' | 'island-first') =>
      produce(sampleProject(), (d) => {
        // Give the ground pour something to hold on to on the top layer.
        d.board.tracks = [];
        d.board.vias = [{ id: 'v1', x: 3, y: 3, dia: 0.6, drill: 0.3, net: 'GND' }];
        const ground = { id: 'gnd', net: 'GND', layer: 'F.Cu' as const, pts: [-5, -5, 45, -5, 45, 35, -5, 35] };
        const isl = { id: 'isl', net: supply, layer: 'F.Cu' as const, pts: island };
        d.board.zones.push(...(order === 'ground-first' ? [ground, isl] : [isl, ground]));
      });
    for (const order of ['ground-first', 'island-first'] as const) {
      const p = build(order);
      const fills = zoneFills(p);
      const gnd = fills.get('gnd')!, isl = fills.get('isl')!;
      expect(isl.length, order).toBeGreaterThan(0);
      expect(gnd.length, order).toBeGreaterThan(0);
      // The island keeps its full shape; the ground pour is the one that gives way.
      const islandArea = isl.reduce((a, poly) => a + Math.abs(polyArea(poly[0])) - poly.slice(1).reduce((h, r) => h + Math.abs(polyArea(r)), 0), 0);
      expect(islandArea, order).toBeGreaterThan(8 * 6 * 0.5);
      // No point of the island's copper is inside the ground copper, or nearer to it than the clearance.
      const gndRings = gnd.flat();
      for (const ring of isl.flat()) {
        for (let i = 0; i < ring.length; i += 2) {
          expect(pointInFill(gnd, ring[i], ring[i + 1]), order).toBe(-1);
          const gap = Math.min(...gndRings.map((r) => pointPolyEdgeDist(ring[i], ring[i + 1], r)));
          expect(gap, order).toBeGreaterThan(p.board.rules.clearance - 0.012);
        }
      }
      // The ground pour still surrounds the island: copper on both sides of it.
      expect(pointInFill(gnd, r1.x - 6, r1.y), order).toBeGreaterThanOrEqual(0);
      expect(pointInFill(gnd, r1.x + 6, r1.y), order).toBeGreaterThanOrEqual(0);
    }
    // A pour on the other layer is not affected at all.
    const twoLayers = produce(build('ground-first'), (d) => {
      d.board.zones.push({ id: 'bot', net: 'GND', layer: 'B.Cu', pts: [-5, -5, 45, -5, 45, 35, -5, 35] });
    });
    const bot = zoneFills(twoLayers).get('bot')!;
    expect(pointInFill(bot, r1.x + 3.5, r1.y + 2.5)).toBeGreaterThanOrEqual(0);
    // Two overlapping pours on the same net simply merge: neither is cut back.
    const same = produce(build('ground-first'), (d) => {
      d.board.zones.find((z) => z.id === 'isl')!.net = 'GND';
    });
    expect(pointInFill(zoneFills(same).get('gnd')!, r1.x + 3.5, r1.y + 2.5)).toBeGreaterThanOrEqual(0);
  });

  it('follows the board when something moves, with nothing stored in the project', () => {
    const p = withPlane('B.Cu');
    expect(p.board.zones[0].filled).toBeUndefined();
    const a = zoneFills(p);
    expect(zoneFills(p)).toBe(a); // cached for the same board
    const moved = produce(p, (d) => {
      d.board.components.find((c) => c.ref === 'J1')!.x += 3;
    });
    const b = zoneFills(moved);
    expect(b).not.toBe(a);
    const j11 = copperItems(moved).find((i) => i.label === 'J1.1')!;
    expect(pointInFill(b.get('z1')!, j11.x, j11.y)).toBe(-1);
    const filled = withZoneFills(moved);
    expect(filled.board.zones[0].filled).toEqual(b.get('z1'));
    expect(moved.board.zones[0].filled).toBeUndefined();
  });

  it('drops dead islands and reports a pour with no copper', () => {
    // A pour for a net nothing uses: every island is dead, so there is no fill.
    const p = withPlane('B.Cu', 'NOPE');
    expect(zoneFills(p).get('z1')).toEqual([]);
    expect(runDrc(p).some((v) => v.code === 'zone-empty')).toBe(true);
    // A pour on the top layer flows around the SMD pads of other nets.
    const top = withPlane('F.Cu');
    const fill = zoneFills(top).get('z1')!;
    expect(fill.length).toBeGreaterThan(0);
    const area = fill.reduce((s, [outer, ...holes]) => s + Math.abs(polyArea(outer)) - holes.reduce((h, r) => h + Math.abs(polyArea(r)), 0), 0);
    expect(area).toBeGreaterThan(600);
    expect(area).toBeLessThan(40 * 30);
    expect(zoneMinWidth(top.board)).toBeGreaterThanOrEqual(0.15);
  });

  describe('thermal relief', () => {
    const ref = (p: Project, label: string) => copperItems(p).find((i) => i.label === label)!;
    /** Share of a circle of this radius round the pad that is copper, and how many separate arcs it falls into. */
    const around = (p: Project, label: string, radius: number) => {
      const fill = zoneFills(p).get('z1')!, it = ref(p, label);
      const hit = Array.from({ length: 720 }, (_, i) => pointInFill(fill, it.x + radius * Math.cos((i * Math.PI) / 360), it.y + radius * Math.sin((i * Math.PI) / 360)) >= 0);
      return { share: hit.filter(Boolean).length / 720, arcs: hit.filter((h, i) => h && !hit[(i + 719) % 720]).length };
    };
    const relief = (p: Project, mode: Zone['relief']) => produce(p, (d) => { d.board.zones[0].relief = mode; });
    /** One pad of the demo board's ground net alone on a bare board. */
    const alone = (footprintId: string, pad: string, rot = 0) => produce(newProject('pad'), (d) => {
      d.board.outline = rectOutline(0, 0, 30, 30, 0);
      d.board.components.push({ id: 'a', ref: 'A', value: '', footprintId, x: 15, y: 15, rot, side: 'top', padNets: { [pad]: 'GND' } });
      d.board.zones.push({ id: 'z1', net: 'GND', layer: 'F.Cu', pts: [-5, -5, 35, -5, 35, 35, -5, 35] });
    });

    it('joins a through-hole pad by four spokes across a gap, and still connects it', () => {
      const p = alone('PinHeader_1x01_P2.54', '1');
      const pad = ref(p, 'A.1');
      const r = pad.bbox.x2 - pad.x; // half the pad
      const gap = around(p, 'A.1', r + 0.12);
      expect(gap.arcs).toBe(4);
      expect(gap.share).toBeGreaterThan(0.15);
      expect(gap.share).toBeLessThan(0.5);
      // Solid again outside the gap (the pad is square, so go past its corners), and at the centre.
      expect(around(p, 'A.1', r * Math.SQRT2 + 0.4).share).toBe(1);
      expect(pointInFill(zoneFills(p).get('z1')!, pad.x, pad.y)).toBe(0);
      expect(zoneFills(p).get('z1')!.length).toBe(1);
      // Asked for solid copper, there is no gap at all.
      expect(around(relief(p, 'none'), 'A.1', r + 0.12)).toEqual({ share: 1, arcs: 0 });
    });

    it('turns the spokes with the part', () => {
      const at = (rot: number, deg: number) => {
        const p = alone('PinHeader_1x01_P2.54', '1', rot), pad = ref(p, 'A.1'), a = (deg * Math.PI) / 180;
        return pointInFill(zoneFills(p).get('z1')!, pad.x + 1.0 * Math.cos(a), pad.y - 1.0 * Math.sin(a)) >= 0;
      };
      expect([0, 90, 180, 270].map((d) => at(0, d))).toEqual([true, true, true, true]);
      expect([30, 120, 210, 300].map((d) => at(30, d))).toEqual([true, true, true, true]);
      expect([0, 75, 165, 255, 345].map((d) => at(30, d))).toEqual([false, false, false, false, false]);
    });

    it('leaves surface-mount pads solid unless asked, and large heat pads always', () => {
      const qfn = 'QFN-56_7x7_P0.4_EP3.2';
      const small = alone('R_1206', '1');
      const half = (p: Project) => ref(p, 'A.1').bbox.y2 - ref(p, 'A.1').y;
      expect(around(small, 'A.1', half(small) + 0.1).arcs).toBe(0);
      const all = relief(small, 'all');
      expect(around(all, 'A.1', half(all) + 0.1).share).toBeLessThan(1);
      const heat = relief(alone(qfn, '57'), 'all');
      // Every point just outside the exposed pad's edge middle is copper.
      expect(around(heat, 'A.57', 1.7)).toEqual({ share: 1, arcs: 0 });
    });

    it('never disconnects a pad: where spokes do not fit, it stays solid', () => {
      const count = (p: Project) => analyzeConnectivity(p).ratsnest.length;
      for (const layer of ['F.Cu', 'B.Cu'] as const) {
        const base = withPlane(layer);
        expect(count(relief(base, 'through-hole')), layer).toBe(count(relief(base, 'none')));
        expect(count(relief(base, 'all')), layer).toBe(count(relief(base, 'none')));
        for (const mode of ['through-hole', 'all'] as const) expect(runDrc(relief(base, mode)).filter((v) => v.code === 'clearance' || v.code === 'short')).toEqual([]);
      }
      // A ground pad walled in by tracks on three sides. What copper is left between the gap and the
      // walls is too thin to keep, so only one spoke leads anywhere: solid copper instead.
      const walled = produce(alone('PinHeader_1x01_P2.54', '1'), (d) => {
        const wall = (x1: number, y1: number, x2: number, y2: number) => d.board.tracks.push({ id: `w${x1}${y1}`, net: 'X', layer: 'F.Cu', width: 0.2, x1, y1, x2, y2 });
        wall(13.52, 13.52, 13.52, 16.4);
        wall(16.48, 13.52, 16.48, 16.4);
        wall(13.52, 13.52, 16.48, 13.52);
      });
      const pad = ref(walled, 'A.1'), fill = zoneFills(walled).get('z1')!;
      expect(pointInFill(fill, pad.x, pad.y)).toBeGreaterThanOrEqual(0);
      expect(pointInFill(fill, pad.x, pad.y)).toBe(pointInFill(fill, 15, 25));
      expect(pointInFill(fill, pad.x + 0.5, pad.bbox.y2 + 0.12)).toBeGreaterThanOrEqual(0);
    });

    it('handles a row of ground pins side by side', () => {
      const p = produce(alone('PinHeader_1x04_P2.54', '1'), (d) => {
        d.board.components[0].padNets = { '1': 'GND', '2': 'GND', '3': 'SIG', '4': 'GND' };
      });
      expect(analyzeConnectivity(p).ratsnest).toEqual([]);
      expect(zoneFills(p).get('z1')!.length).toBe(1);
      for (const n of ['1', '2', '4']) {
        const pad = ref(p, `A.${n}`);
        const g = around(p, `A.${n}`, pad.bbox.x2 - pad.x + 0.12);
        expect(g.arcs, n).toBeGreaterThanOrEqual(2);
        expect(g.share, n).toBeLessThan(0.5);
      }
    });
  });
});

// A fill is worked out in squares of the board and each square is remembered (see the head of zones.ts). What that
// must not change: the copper. `fillWhole` works the same fill out for the whole board at once.
describe('a fill worked out in squares', () => {
  /** How much copper two fills do not share, mm2. */
  const differs = (a: ZoneFill, b: ZoneFill): number => {
    const S = 10000;
    const paths = (f: ZoneFill) => f.flatMap((poly) => poly.map((ring) => Array.from({ length: ring.length / 2 }, (_, i) => ({ X: Math.round(ring[2 * i] * S), Y: Math.round(ring[2 * i + 1] * S) }))));
    const c = new ClipperLib.Clipper();
    c.AddPaths(paths(a), ClipperLib.PolyType.ptSubject, true);
    c.AddPaths(paths(b), ClipperLib.PolyType.ptClip, true);
    const out: { X: number; Y: number }[][] = [];
    c.Execute(ClipperLib.ClipType.ctXor, out, ClipperLib.PolyFillType.pftEvenOdd, ClipperLib.PolyFillType.pftEvenOdd);
    return out.reduce((n, q) => n + Math.abs(polyArea(q.flatMap((pt) => [pt.X / S, pt.Y / S]))), 0);
  };
  const copperOf = (f: ZoneFill): number => f.reduce((n, poly) => n + poly.reduce((m, ring, i) => m + (i ? -1 : 1) * Math.abs(polyArea(ring)), 0), 0);
  /** The squares give the copper of the whole: the same areas with the same holes, to a hair. */
  const sameAsWhole = (p: Project): void => {
    const squares = zoneFills(p), whole = fillWhole(p);
    for (const z of p.board.zones) {
      const a = squares.get(z.id)!, b = whole.get(z.id)!;
      expect(a.length, `${z.id}: areas`).toBe(b.length);
      expect(a.reduce((n, poly) => n + poly.length, 0), `${z.id}: holes`).toBe(b.reduce((n, poly) => n + poly.length, 0));
      // Less than a fiftieth of a square millimetre in a fill of thousands: the rounding of arcs where squares meet. One spoke is five times that.
      expect(differs(a, b), `${z.id}: copper not shared`).toBeLessThan(0.02);
      expect(copperOf(b), z.id).toBeGreaterThan(50);
    }
  };
  const made = <T,>(f: () => T): { out: T; squares: number; made: number } => {
    fillWork.squares = fillWork.made = 0;
    const out = f();
    return { out, squares: fillWork.squares, made: fillWork.made };
  };

  /**
   * A board of 64 x 48 mm, crowded enough that every square has something in it: rows of resistors, tracks on both
   * sides, vias, a row of through-hole ground pins that get spokes (one of them on the corner of four squares), ground
   * on both sides and a smaller supply pour inside the one on top.
   */
  const crowded = (): Project =>
    produce(newProject('crowded'), (d) => {
      d.board.outline = rectOutline(0, 0, 64, 48, 2);
      let seed = 7;
      const rnd = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
      let n = 0;
      for (let x = 4; x < 62; x += 5) {
        for (let y = 5; y < 34; y += 4) {
          n++;
          d.board.components.push({ id: `r${n}`, ref: `R${n}`, value: '1k', footprintId: 'R_0603', x: x + rnd(), y: y + rnd(), rot: n % 3 === 0 ? 90 : 0, side: n % 4 === 0 ? 'bottom' : 'top', padNets: { 1: n % 5 === 0 ? '+5V' : `N${n % 9}`, 2: n % 2 ? 'GND' : `N${(n + 3) % 9}` } });
        }
      }
      // Pin 1 of each header on a multiple of 8 mm both ways: on the corner of four squares.
      const pin1 = findFootprint(null, 'PinHeader_1x02_P2.54')!.pads[0];
      for (let i = 0; i < 8; i++) d.board.components.push({ id: `j${i}`, ref: `J${i}`, value: 'pin', footprintId: 'PinHeader_1x02_P2.54', x: 8 + i * 8 - pin1.x, y: 40 - pin1.y, rot: 0, side: 'top', padNets: { 1: 'GND', 2: i % 2 ? '+5V' : 'GND' } });
      for (let i = 0; i < 60; i++) {
        const x = 3 + rnd() * 56, y = 4 + rnd() * 38, len = 2 + rnd() * 9, flat = rnd() < 0.5;
        d.board.tracks.push({ id: `t${i}`, net: `N${i % 9}`, layer: i % 2 ? 'B.Cu' : 'F.Cu', width: 0.25, x1: x, y1: y, x2: Math.min(61, x + (flat ? len : 0)), y2: Math.min(45, y + (flat ? 0 : len)) });
      }
      for (let i = 0; i < 20; i++) d.board.vias.push({ id: `v${i}`, net: i % 4 === 0 ? 'GND' : `N${i % 9}`, x: 5 + rnd() * 54, y: 5 + rnd() * 38, dia: 0.6, drill: 0.3 });
      d.board.zones.push(
        { id: 'top', net: 'GND', layer: 'F.Cu', pts: [-2, -2, 66, -2, 66, 50, -2, 50], relief: 'all' },
        { id: 'supply', net: '+5V', layer: 'F.Cu', pts: [20, 30, 50, 30, 50, 46, 20, 46] },
        { id: 'back', net: 'GND', layer: 'B.Cu', pts: [-2, -2, 66, -2, 66, 50, -2, 50] },
      );
    });

  it('gives the copper of the whole board worked out at once', () => {
    const p = crowded();
    const first = made(() => zoneFills(p));
    // Enough squares for it to mean something, all of them new.
    expect(first.squares).toBeGreaterThan(100);
    expect(first.made).toBe(first.squares);
    expect(first.out.get('top')!.length).toBeGreaterThan(0);
    expect(first.out.get('supply')!.length).toBeGreaterThan(0);
    // A pin on the corner of four squares has its spokes all the same: J1 stands at (16, 40).
    const j1 = copperItems(p).find((it) => it.label === 'J1.1')!;
    expect([j1.x, j1.y, j1.net]).toEqual([16, 40, 'GND']);
    sameAsWhole(p);
    // And for the small boards of the tests above.
    sameAsWhole(withPlane('B.Cu'));
    sameAsWhole(withPlane('F.Cu'));
  });

  it('makes again only the squares a new track lies in', () => {
    const p = crowded();
    zoneFills(p);
    const q = produce(p, (d) => void d.board.tracks.push({ id: 'new', net: 'N1', layer: 'F.Cu', width: 0.25, x1: 30.3, y1: 22.2, x2: 33.1, y2: 22.2 }));
    const again = made(() => zoneFills(q));
    expect(again.made).toBeGreaterThan(0);
    // The track lies in one square or two; with their neighbours that are within reach, a handful of the 48 on top.
    expect(again.made).toBeLessThanOrEqual(6);
    // The pour on the other side has nothing to do with it: its fill is the one it was.
    expect(again.out.get('back')).toBe(zoneFills(p).get('back'));
    expect(again.out.get('top')).not.toBe(zoneFills(p).get('top'));
    sameAsWhole(q);
    // The track is kept clear of: its middle was in the copper, now it is not.
    expect(pointInFill(zoneFills(p).get('top')!, 31.7, 22.2)).toBeGreaterThanOrEqual(0);
    expect(pointInFill(again.out.get('top')!, 31.7, 22.2)).toBe(-1);
  });

  it('makes the squares round a via again on every layer, and all of them when a rule changes', () => {
    const p = crowded();
    zoneFills(p);
    const via = produce(p, (d) => void d.board.vias.push({ id: 'new', net: 'N2', x: 44.4, y: 12.3, dia: 0.6, drill: 0.3 }));
    const again = made(() => zoneFills(via));
    expect(again.made).toBeGreaterThanOrEqual(2);
    expect(again.made).toBeLessThanOrEqual(8);
    expect(again.out.get('back')).not.toBe(zoneFills(p).get('back'));
    sameAsWhole(via);
    const wider = produce(via, (d) => void (d.board.rules.clearance = 0.3));
    const all = made(() => zoneFills(wider));
    expect(all.made).toBe(all.squares);
    sameAsWhole(wider);
  });

  it('finds the fill it made for a board again in a copy of that board', () => {
    const p = crowded();
    const first = zoneFills(p);
    // As a worker gets it: none of the objects is the same, everything in them is.
    const copy = made(() => zoneFills(structuredClone(p)));
    expect(copy.made).toBe(0);
    for (const z of p.board.zones) expect(copy.out.get(z.id), z.id).toBe(first.get(z.id));
  });

  it('gives way to a smaller pour of another net the same, and follows it when it changes', () => {
    const p = crowded();
    sameAsWhole(p);
    const top = zoneFills(p).get('top')!;
    // Inside the supply pour the ground on top has no copper: a point of the supply's copper is not in the ground's.
    const [x, y] = zoneFills(p).get('supply')![0][0];
    expect(pointInFill(top, x + 0.3, y + 0.3) < 0 || pointInFill(zoneFills(p).get('supply')!, x + 0.3, y + 0.3) < 0).toBe(true);
    const moved = produce(p, (d) => void (d.board.zones.find((z) => z.id === 'supply')!.pts = [10, 30, 40, 30, 40, 46, 10, 46]));
    const again = made(() => zoneFills(moved));
    expect(again.out.get('top')).not.toBe(top);
    expect(again.out.get('back')).toBe(zoneFills(p).get('back'));
    sameAsWhole(moved);
  });

  // A square, and a fill, are remembered by what they were made from. Whatever is left out of that goes unnoticed
  // when it changes, and a fill that is no longer true is kept: each of these was once left out on purpose.
  /** A board of 40 x 30 with ground poured over the front, fed by a via near the top left. */
  const plain = (more: (d: Project) => void = () => {}): Project =>
    produce(newProject('plain'), (d) => {
      d.board.outline = rectOutline(0, 0, 40, 30, 0);
      d.board.zones.push({ id: 'gnd', net: 'GND', layer: 'F.Cu', pts: [-2, -2, 42, -2, 42, 32, -2, 32] });
      d.board.vias.push({ id: 'feed', net: 'GND', x: 5, y: 5, dia: 0.6, drill: 0.3 });
      more(d);
    });
  const copperAt = (p: Project, x: number, y: number): boolean => pointInFill(zoneFills(p).get('gnd')!, x, y) >= 0;

  it('notices when the net of something changes, though it lies where it lay', () => {
    const p = plain((d) => void d.board.tracks.push({ id: 'sig', net: 'A', layer: 'F.Cu', width: 0.25, x1: 10, y1: 8, x2: 30, y2: 8 }));
    expect(copperAt(p, 20, 8)).toBe(false);
    // The same track on the pour's own net is part of the pour.
    const own = produce(p, (d) => void (d.board.tracks[0].net = 'GND'));
    expect(copperAt(own, 20, 8)).toBe(true);
    sameAsWhole(own);
    // And back.
    expect(copperAt(produce(own, (d) => void (d.board.tracks[0].net = 'B')), 20, 8)).toBe(false);
  });

  it('notices when something gets wider, though its middle stays', () => {
    const p = plain((d) => void d.board.tracks.push({ id: 'sig', net: 'A', layer: 'F.Cu', width: 0.25, x1: 10, y1: 8, x2: 30, y2: 8 }));
    // 0.6 mm from the middle of a track of 0.25: beyond its edge and the clearance of 0.2.
    expect(copperAt(p, 20, 8.6)).toBe(true);
    const wide = produce(p, (d) => void (d.board.tracks[0].width = 2));
    expect(copperAt(wide, 20, 8.6)).toBe(false);
    expect(copperAt(wide, 20, 9.4)).toBe(true);
    sameAsWhole(wide);
  });

  it('notices when an island of copper gets something of its own net, and is fed', () => {
    // A track of another net from edge to edge cuts the pour in two; only the upper half has anything of ground in it.
    const cut = plain((d) => void d.board.tracks.push({ id: 'wall', net: 'A', layer: 'F.Cu', width: 0.5, x1: -5, y1: 15, x2: 45, y2: 15 }));
    expect(zoneFills(cut).get('gnd')!.length).toBe(1);
    expect([copperAt(cut, 20, 5), copperAt(cut, 20, 25)]).toEqual([true, false]);
    // A ground via in the lower half: not a thing the copper keeps clear of, so no square changes, but the island lives.
    const fed = produce(cut, (d) => void d.board.vias.push({ id: 'second', net: 'GND', x: 30, y: 25, dia: 0.6, drill: 0.3 }));
    const again = made(() => zoneFills(fed));
    expect(again.made).toBe(0);
    expect(again.out.get('gnd')!.length).toBe(2);
    expect([copperAt(fed, 20, 5), copperAt(fed, 20, 25)]).toEqual([true, true]);
    sameAsWhole(fed);
    // Taken away again, the island is dead again.
    expect(zoneFills(produce(fed, (d) => void d.board.vias.pop())).get('gnd')!.length).toBe(1);
  });

  it('keeps clear of a hole that is not plated, by the edge clearance', () => {
    // A mounting hole of 3.2 mm at (30, 20): copper no nearer than 0.3 mm to its edge, which is 1.9 mm from its middle.
    const p = plain((d) => void d.board.components.push({ id: 'h', ref: 'H1', value: 'M3', footprintId: 'MountingHole_3.2mm_M3', x: 30, y: 20, rot: 0, side: 'top', padNets: {} }));
    expect(p.board.rules.edgeClearance).toBe(0.3);
    expect([copperAt(p, 30, 20), copperAt(p, 31.75, 20), copperAt(p, 30, 18.2), copperAt(p, 32.2, 20), copperAt(p, 30, 17.8)]).toEqual([false, false, false, true, true]);
    expect(copperAt(plain(), 30, 20)).toBe(true);
    sameAsWhole(p);
  });
});

