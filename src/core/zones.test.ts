import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { sampleProject } from './sample';
import { analyzeConnectivity, copperItems, runDrc } from './board';
import { pointInFill, withZoneFills, zoneFills, zoneMinWidth } from './zones';
import { pointPolyEdgeDist, polyArea } from './geom';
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
});
