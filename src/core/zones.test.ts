import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project, Zone } from './types';
import { sampleProject } from './sample';
import { newProject } from './project';
import { analyzeConnectivity, copperItems } from './board';
import { runDrc } from './drc';
import { pointInFill, withZoneFills, zoneFills, zoneMinWidth } from './zones';
import { pointPolyEdgeDist, polyArea, rectOutline } from './geom';
import { primOutline } from './shapes';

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
