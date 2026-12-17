import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project } from '../core/types';
import { sampleProject } from '../core/sample';
import { newProject } from '../core/project';
import { rectOutline } from '../core/geom';
import { primGap, viaPrim } from '../core/shapes';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { trackWidthOf } from '../core/heat';
import { autoroute } from './autoroute';

const bare = (): Project =>
  produce(sampleProject(), (d) => {
    d.board.tracks = [];
    d.board.vias = [];
  });

const apply = (p: Project, r: ReturnType<typeof autoroute>): Project =>
  produce(p, (d) => {
    d.board.tracks.push(...r.tracks);
    d.board.vias.push(...r.vias);
  });

const serious = (p: Project) => runDrc(p).filter((v) => ['short', 'clearance', 'edge-clearance', 'outside-board', 'track-width', 'annular', 'drill'].includes(v.code));

describe('autorouter', () => {
  it('routes the demo board completely without breaking a single rule', () => {
    const p = bare();
    const before = analyzeConnectivity(p).ratsnest.length;
    expect(before).toBe(17);
    const t0 = Date.now();
    const r = autoroute(p);
    const ms = Date.now() - t0;
    const after = apply(p, r);
    expect(serious(after).map((v) => v.message)).toEqual([]);
    expect(analyzeConnectivity(after).ratsnest.length).toBe(r.failed.length);
    expect(r.failed).toEqual([]);
    expect(r.routed).toBeGreaterThanOrEqual(10);
    expect(r.timedOut).toBe(false);
    // Tracks use the rule width, sit on the routing grid or end on a pad centre, and belong to real nets.
    const nets = new Set(p.board.components.flatMap((c) => Object.values(c.padNets)));
    for (const t of r.tracks) {
      expect(t.width).toBe(p.board.rules.trackWidth);
      expect(nets.has(t.net)).toBe(true);
      expect(Math.hypot(t.x2 - t.x1, t.y2 - t.y1)).toBeGreaterThan(0);
    }
    for (const v of r.vias) expect(v.dia).toBe(p.board.rules.viaDia);
    expect(ms).toBeLessThan(8000);
  });

  it('uses a ground pour: surface-mount ground pads get a via down to it', () => {
    const p = produce(bare(), (d) => {
      d.board.zones.push({ id: 'z', net: 'GND', layer: 'B.Cu', pts: [-1, -1, 41, -1, 41, 31, -1, 31] });
    });
    const r = autoroute(p);
    const after = apply(p, r);
    expect(serious(after).map((v) => v.message)).toEqual([]);
    expect(r.failed).toEqual([]);
    expect(analyzeConnectivity(after).ratsnest).toEqual([]);
    // Ground is reached through vias into the pour rather than long tracks.
    expect(r.vias.filter((v) => v.net === 'GND').length).toBeGreaterThan(0);
    // No via sits on a surface-mount pad, where it would wick the solder away.
    const smd = copperItems(after).filter((it) => it.kind === 'pad' && it.layers.length === 1);
    for (const v of r.vias) for (const pad of smd) expect(primGap(viaPrim(v), pad.prim), `via at ${v.x},${v.y} on ${pad.label}`).toBeGreaterThan(-1e-6);
  });

  it('rips up its own tracks when they box a later connection in, and routes them again', () => {
    // A walled box, the same on both layers, with one door in each side wall just wide enough
    // for a single track. Nets A and C run left to right and are shorter, so they go first:
    // straight through the doors, one on each layer. Net B runs top to bottom inside the box
    // and has to cross both of them. The only way to route all three is to take one of the
    // crossing nets out, lay B, and send the evicted net round the outside of the box.
    const p = produce(newProject('rip-up'), (d) => {
      d.board.outline = rectOutline(0, 0, 30, 24, 0);
      const point = (ref: string, net: string, x: number, y: number) =>
        d.board.components.push({ id: ref, ref, value: 'TP', footprintId: 'PinHeader_1x01_P2.54', x, y, rot: 0, side: 'top', padNets: { '1': net } });
      point('A1', 'A', 9, 12);
      point('A2', 'A', 21, 12);
      point('C1', 'C', 9, 10);
      point('C2', 'C', 21, 10);
      point('B1', 'B', 15, 5.5);
      point('B2', 'B', 15, 18.5);
      let n = 0;
      const wall = (x1: number, y1: number, x2: number, y2: number) => {
        for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.tracks.push({ id: `w${n++}`, net: 'WALL', layer, width: 0.3, x1, y1, x2, y2 });
      };
      wall(11, 4, 19, 4);
      wall(11, 20, 19, 20);
      for (const x of [11, 19]) {
        wall(x, 4, x, 11.3);
        wall(x, 12.7, x, 20);
      }
    });
    expect(analyzeConnectivity(p).ratsnest.map((r) => r.net).sort()).toEqual(['A', 'B', 'C']);
    const trace: string[] = [];
    const r = autoroute(p, { trace: (line) => trace.push(line) });
    const after = apply(p, r);
    expect(r.failed).toEqual([]);
    expect(analyzeConnectivity(after).ratsnest).toEqual([]);
    expect(serious(after).map((v) => v.message)).toEqual([]);
    // B was boxed in and one of the crossing nets was ripped up for it...
    const ripped = trace.find((line) => line.includes('ripping up'));
    expect(ripped).toMatch(/^B .*boxed in, ripping up (A|C)$/);
    // ...and B then runs straight between its two pads, inside the box.
    const b = r.tracks.filter((t) => t.net === 'B');
    expect(b.length).toBeGreaterThan(0);
    for (const t of b) for (const x of [t.x1, t.x2]) expect(Math.abs(x - 15)).toBeLessThan(2);
    // The evicted net found another way: round the outside of the box, or under B through a pair of vias.
    const evicted = ripped!.endsWith('A') ? 'A' : 'C';
    const ys = r.tracks.filter((t) => t.net === evicted).flatMap((t) => [t.y1, t.y2]);
    expect(Math.min(...ys) < 4 || Math.max(...ys) > 20 || r.vias.some((v) => v.net === evicted)).toBe(true);
    // Each of the three nets was laid as one route in the end: nothing left over from the first attempt.
    expect(r.routed).toBe(3);
  });

  it('routes only the nets it is asked to, and nothing when nothing is missing', () => {
    const p = bare();
    const r = autoroute(p, { nets: ['LED_A'] });
    expect(r.routed).toBe(1);
    expect(new Set(r.tracks.map((t) => t.net))).toEqual(new Set(['LED_A']));
    const done = apply(p, autoroute(p));
    const again = autoroute(done);
    expect(again.tracks).toEqual([]);
    expect(again.routed).toBe(0);
  });

  it('leaves a connection alone rather than break a rule', () => {
    // Wall the LED off with a no-net track ring on both layers: there is no legal way in.
    const p = produce(bare(), (d) => {
      const led = d.board.components.find((c) => c.ref === 'D1')!;
      const ring = (layer: 'F.Cu' | 'B.Cu') => {
        const x1 = led.x - 2.5, x2 = led.x + 2.5, y1 = led.y - 3, y2 = led.y + 3;
        const pts = [x1, y1, x2, y1, x2, y2, x1, y2, x1, y1];
        for (let i = 0; i + 3 < pts.length; i += 2) d.board.tracks.push({ id: `w${layer}${i}`, net: 'WALL', layer, width: 0.3, x1: pts[i], y1: pts[i + 1], x2: pts[i + 2], y2: pts[i + 3] });
      };
      ring('F.Cu');
      ring('B.Cu');
    });
    const r = autoroute(p);
    const after = apply(p, r);
    expect(serious(after).map((v) => v.message)).toEqual([]);
    // Both LED connections (LED_A and GND) stay unrouted and are reported.
    expect(r.failed.filter((f) => f.from.startsWith('D1') || f.to.startsWith('D1')).length).toBe(2);
  });

  describe('fine-pitch pads', () => {
    /** A chip in the middle, with each listed pin wired to its own test point round the edge. */
    const fanout = (footprintId: string, pins: number[], at: (i: number) => [number, number], change: (d: Project) => void = () => undefined): Project =>
      produce(newProject('fan-out'), (d) => {
        d.board.outline = rectOutline(0, 0, 40, 40, 0);
        const all = Object.fromEntries(pins.map((n) => [String(n), `N${n}`]));
        // Deliberately off the routing grid.
        d.board.components.push({ id: 'u', ref: 'U1', value: '', footprintId, x: 20.07, y: 19.94, rot: 0, side: 'top', padNets: all });
        pins.forEach((n, i) => {
          const [x, y] = at(i);
          d.board.components.push({ id: `t${n}`, ref: `T${n}`, value: '', footprintId: 'PinHeader_1x01_P2.54', x, y, rot: 0, side: 'top', padNets: { '1': `N${n}` } });
        });
        change(d);
      });
    const ring = (count: number) => (i: number): [number, number] => {
      const a = Math.PI + (i / count) * 2 * Math.PI;
      return [20 + 16 * Math.cos(a), 20 - 16 * Math.sin(a)];
    };

    it('leaves the pads of a 0.4 mm pitch chip, which fit no grid, side by side', () => {
      // Three neighbours on each side: the middle one has a track on both sides of it.
      const pins = [6, 7, 8, 20, 21, 22, 34, 35, 36, 48, 49, 50];
      const p = fanout('QFN-56_7x7_P0.4_EP3.2', pins, ring(pins.length));
      const r = autoroute(p, { timeBudgetMs: 60_000 });
      const after = apply(p, r);
      expect(r.failed).toEqual([]);
      expect(runDrc(after).map((v) => v.message)).toEqual([]);
      // Each track starts on the centre of its pad and leaves straight along it.
      const pads = copperItems(p).filter((i) => i.kind === 'pad' && i.label.startsWith('U1.') && i.net);
      for (const pad of pads) {
        const first = r.tracks.filter((t) => t.net === pad.net && [[t.x1, t.y1], [t.x2, t.y2]].some(([x, y]) => Math.hypot(x - pad.x, y - pad.y) < 1e-6));
        expect(first.length, pad.label).toBeGreaterThan(0);
        const across = pad.bbox.x2 - pad.bbox.x1 > pad.bbox.y2 - pad.bbox.y1 ? (t: (typeof first)[number]) => Math.abs(t.y1 - t.y2) : (t: (typeof first)[number]) => Math.abs(t.x1 - t.x2);
        expect(Math.min(...first.map(across)), pad.label).toBeLessThan(1e-6);
      }
    });

    it('narrows a wide supply track only where a small pad forces it', () => {
      const p = fanout('QFN-16_3x3_P0.5', [2, 3, 4], (i) => [4, 14 + i * 6], (d) => {
        d.board.rules.netWidths = { N3: 0.8 };
      });
      const r = autoroute(p, { timeBudgetMs: 60_000 });
      expect(r.failed).toEqual([]);
      expect(runDrc(apply(p, r)).map((v) => v.message)).toEqual([]);
      const wide = r.tracks.filter((t) => t.net === 'N3');
      const length = (list: typeof wide) => list.reduce((a, t) => a + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0);
      const thin = wide.filter((t) => t.width < 0.8);
      expect(thin.length).toBeGreaterThan(0);
      expect(Math.min(...wide.map((t) => t.width))).toBeGreaterThanOrEqual(p.board.rules.minTrackWidth);
      // Thin only beside the chip, and most of the way at full width.
      for (const t of thin) expect(Math.hypot((t.x1 + t.x2) / 2 - 20.07, (t.y1 + t.y2) / 2 - 19.94)).toBeLessThan(5.5);
      expect(length(thin)).toBeLessThan(length(wide) * 0.4);
      // The other nets keep the ordinary width away from the chip.
      expect(r.tracks.filter((t) => t.net !== 'N3').some((t) => t.width === p.board.rules.trackWidth)).toBe(true);
    });

    it('never goes below the minimum track width in the rules', () => {
      const p = fanout('QFN-16_3x3_P0.5', [2, 3, 4], (i) => [4, 14 + i * 6], (d) => {
        d.board.rules.minTrackWidth = 0.22;
      });
      const r = autoroute(p, { timeBudgetMs: 60_000 });
      expect(r.tracks.length).toBeGreaterThan(0);
      for (const t of r.tracks) expect(t.width).toBeGreaterThanOrEqual(0.22);
      expect(serious(apply(p, r))).toEqual([]);
    });
  });

  it('warns about a via on a solder pad, but not on a heat pad', () => {
    const p = produce(newProject('vip'), (d) => {
      d.board.outline = rectOutline(0, 0, 30, 30, 0);
      d.board.components.push({ id: 'u', ref: 'U1', value: '', footprintId: 'QFN-56_7x7_P0.4_EP3.2', x: 15, y: 15, rot: 0, side: 'top', padNets: { '57': 'GND' } });
      d.board.components.push({ id: 'r', ref: 'R1', value: '', footprintId: 'R_0603', x: 5, y: 5, rot: 0, side: 'top', padNets: { '1': 'GND' } });
      d.board.vias.push({ id: 'heat', net: 'GND', x: 15, y: 15, dia: 0.6, drill: 0.3 });
    });
    const codes = (q: Project) => runDrc(q).filter((v) => v.code === 'via-in-pad').map((v) => v.message);
    expect(codes(p)).toEqual([]);
    const pad = copperItems(p).find((i) => i.label === 'R1.1')!;
    const bad = produce(p, (d) => { d.board.vias.push({ id: 'v', net: 'GND', x: pad.x, y: pad.y, dia: 0.6, drill: 0.3 }); });
    expect(codes(bad)).toEqual([expect.stringMatching(/^Via in pad R1\.1/)]);
  });
});

describe('widths from currents', () => {
  it('lays a supply as wide as its current needs, and leaves switching regulators to their own rules', () => {
    const p = produce(sampleProject(), (d) => {
      d.board.tracks = [];
      d.board.vias = [];
      d.board.rules.netCurrents = { '+5V': 3 };
    });
    const r = autoroute(p), need = trackWidthOf(p.board.rules, '+5V');
    expect(need).toBeGreaterThan(0.8);
    expect(r.failed).toEqual([]);
    expect(Math.max(...r.tracks.filter((t) => t.net === '+5V').map((t) => t.width))).toBeCloseTo(need, 5);
    expect(Math.max(...r.tracks.filter((t) => t.net !== '+5V').map((t) => t.width))).toBeLessThan(0.5);
  });
});
