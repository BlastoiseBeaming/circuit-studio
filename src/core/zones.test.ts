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
