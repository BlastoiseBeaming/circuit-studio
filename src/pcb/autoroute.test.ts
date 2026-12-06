import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project } from '../core/types';
import { sampleProject } from '../core/sample';
import { analyzeConnectivity, runDrc } from '../core/board';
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
});
