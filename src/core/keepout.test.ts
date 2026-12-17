// Areas without copper: pours, tracks, vias and parts stay out, and whatever is in them is reported.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, Project } from './types';
import { analyzeConnectivity } from './board';
import { runDrc } from './drc';
import { rectOutline } from './geom';
import { antennaArea, keepoutAreas, keepoutFront, reachesInto } from './keepout';
import { newProject } from './project';
import { pointInFill, zoneFills } from './zones';
import { exportKicadPcb } from '../fab/kicad';
import { autoplace } from '../pcb/autoplace';
import { autoroute } from '../pcb/autoroute';
import { SUPPLIES } from '../examples/supplies';

const DOT: FootprintDef = { id: 'dot', name: 'dot', smd: true, graphics: [], pads: [{ number: '1', type: 'smd', shape: 'rect', x: 0, y: 0, w: 1, h: 1 }] };
/** Two pads on one net at either side of a board with a strip without copper across the middle, open at the bottom. */
const strip = (pts = [18, -1, 22, -1, 22, 24, 18, 24]): Project => produce(newProject(), (d) => {
  d.footprints = { dot: DOT };
  d.board.outline = rectOutline(0, 0, 40, 30, 0);
  d.board.components = [['A', 5], ['B', 35]].map(([ref, x]) => ({ id: String(ref), ref: String(ref), value: '', footprintId: 'dot', x: Number(x), y: 10, rot: 0, side: 'top', padNets: { '1': 'N' } }));
  d.board.zones = [{ id: 'k', net: '', layer: 'F.Cu', pts, keepout: true }];
});
const faults = (p: Project) => runDrc(p).filter((v) => v.code === 'keepout').map((v) => v.message);

describe('an area without copper', () => {
  it('makes pours flow round it, on both sides of the board', () => {
    const p = produce(strip(), (d) => {
      for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.zones.push({ id: layer, net: 'N', layer, pts: [0, 0, 40, 0, 40, 30, 0, 30] });
      d.board.vias = [{ id: 'v', net: 'N', x: 5, y: 12, dia: 0.6, drill: 0.3 }];
    });
    const fills = zoneFills(p);
    for (const layer of ['F.Cu', 'B.Cu']) {
      expect(pointInFill(fills.get(layer)!, 20, 10), layer).toBe(-1);
      expect(pointInFill(fills.get(layer)!, 17.5, 10), layer).toBeGreaterThanOrEqual(0);
      expect(pointInFill(fills.get(layer)!, 20, 27), layer).toBeGreaterThanOrEqual(0);
    }
    expect(faults(p)).toEqual([]);
    expect(runDrc(p).filter((v) => v.code === 'zone-empty')).toEqual([]);
  });

  it('sends the autorouter round it, or leaves the connection open when there is no way', () => {
    const p = strip(), r = autoroute(p);
    expect(r.failed).toEqual([]);
    const q = produce(p, (d) => { d.board.tracks = r.tracks; d.board.vias = r.vias; });
    expect(analyzeConnectivity(q).ratsnest).toEqual([]);
    expect(faults(q)).toEqual([]);
    expect(Math.max(...r.tracks.flatMap((t) => [t.y1, t.y2]))).toBeGreaterThan(24);
    expect(autoroute(strip([18, -1, 22, -1, 22, 31, 18, 31])).failed).toHaveLength(1);
  });

  it('keeps the vias of the autorouter out as well, with all of their copper', () => {
    // A lane 0.5 mm wide, too narrow for a via of 0.6 mm, with one wider place. The second pad is on the other side of the board.
    const p = produce(strip(), (d) => {
      d.board.components[1].side = 'bottom';
      d.board.zones = [[-1, -1, 41, -1, 41, 9.75, -1, 9.75], [-1, 10.25, 18, 10.25, 18, 31, -1, 31], [22, 10.25, 41, 10.25, 41, 31, 22, 31]].map((pts, i) => ({ id: `k${i}`, net: '', layer: 'F.Cu', pts, keepout: true }));
    });
    const r = autoroute(p);
    expect(r.failed).toEqual([]);
    expect(r.vias).toHaveLength(1);
    expect(r.vias[0].x).toBeGreaterThan(18.2);
    expect(r.vias[0].x).toBeLessThan(21.8);
  });

  it('is watched by the rule check: tracks, vias and pads, but not what only touches its edge', () => {
    const p = produce(strip(), (d) => {
      d.board.tracks = [{ id: 't', net: 'N', layer: 'B.Cu', width: 0.25, x1: 10, y1: 5, x2: 30, y2: 5 }, { id: 'e', net: 'N', layer: 'F.Cu', width: 0.2, x1: 17.9, y1: 2, x2: 17.9, y2: 20 }];
      d.board.vias = [{ id: 'v', net: 'N', x: 20, y: 12, dia: 0.6, drill: 0.3 }];
      d.board.components[0].x = 20;
    });
    expect(faults(p).sort()).toEqual(['A track of N is in a copper-free area', 'A via (N) is in a copper-free area', 'A.1 is in a copper-free area']);
  });

  it('is no place for parts', () => {
    const p = produce(SUPPLIES['step-down'](), (d) => {
      d.board.outline = rectOutline(0, 0, 45, 30, 1);
      d.board.zones.push({ id: 'k', net: '', layer: 'F.Cu', pts: [15, 5, 30, 5, 30, 25, 15, 25], keepout: true });
    });
    const r = autoplace(p, { seed: 1 });
    expect(r.unplaced).toEqual([]);
    for (const m of r.placed) expect(m.x > 15 && m.x < 30 && m.y > 5 && m.y < 25, m.ref).toBe(false);
  });

  it('goes to KiCad as a rule area on all copper layers', () => {
    const { content, warnings } = exportKicadPcb(strip());
    expect(content).toMatch(/\(zone \(net 0\) \(net_name ""\) \(layers "F\.Cu" "B\.Cu"\)[\s\S]*\(keepout \(tracks not_allowed\) \(vias not_allowed\) \(pads allowed\) \(copperpour not_allowed\) \(footprints allowed\)\)[\s\S]*\(xy 18 -1\)/);
    expect(content.split('(').length).toBe(content.split(')').length);
    expect(warnings.join()).not.toMatch(/press B/);
  });
});

describe('an antenna', () => {
  const body = (w: number, l: number, y: number) => ({ solids: [{ kind: 'box' as const, x: 0, y, z: 0, w, l, h: 3, color: '#000000' }] });
  const module_ = (name: string, top: number, over: Partial<FootprintDef> = {}): FootprintDef => ({
    id: name, name, smd: true, graphics: [], model: body(18, 9 + top, (9 - top) / 2),
    pads: Array.from({ length: 20 }, (_, i) => ({ number: String(i + 1), type: 'smd', shape: 'rect', x: i < 10 ? -8.5 : 8.5, y: -6 + (i % 10) * 1.5, w: 1.5, h: 0.9 })), ...over,
  });
  it('is found at the end of a radio module that has no pads, and nowhere else', () => {
    expect(antennaArea(module_('WIFIM-SMD_ESP32-S3-WROOM-1', 13))).toEqual([-9, -13, 9, -13, 9, -6.95, -9, -6.95]);
    expect(antennaArea(module_('ESP32-WROOM-32U', 6.6))).toBeNull();
    expect(antennaArea(module_('QFP-something', 13))).toBeNull();
    expect(antennaArea(module_('ESP-12F', 13, { pads: [] }))).toBeNull();
    expect(keepoutFront(module_('x', 13, { keepouts: [[-9, -13, 9, -13, 9, -7, -9, -7]] }))).toEqual([0, -1]);
    expect(keepoutFront(module_('x', 13))).toBeNull();
  });
  it('turns and flips with its part', () => {
    const p = produce(newProject(), (d) => {
      d.footprints.m = { ...module_('m', 13), keepouts: [[-9, -13, 9, -13, 9, -7, -9, -7]] };
      d.board.components = [{ id: 'U', ref: 'U1', value: '', footprintId: 'm', x: 20, y: 20, rot: 90, side: 'top', padNets: {} }];
    });
    // A quarter turn counter-clockwise: what pointed up points left.
    const xs = keepoutAreas(p)[0].pts.filter((_, i) => i % 2 === 0);
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([expect.closeTo(7, 6), expect.closeTo(13, 6)]);
    const q = produce(p, (d) => { Object.assign(d.board.components[0], { side: 'bottom', rot: 0 }); });
    expect(keepoutAreas(q)[0].pts[0]).toBeCloseTo(29, 6);
  });
});

it('tells whether copper reaches in', () => {
  const sq = [0, 0, 10, 0, 10, 10, 0, 10];
  expect(reachesInto({ pts: [5, 5], r: 0.1 }, sq)).toBe(true);
  expect(reachesInto({ pts: [-5, 5, 15, 5], r: 0.1 }, sq)).toBe(true);
  expect(reachesInto({ pts: [-1, 5], r: 1 }, sq)).toBe(false);
  expect(reachesInto({ pts: [-1, 5], r: 1.1 }, sq)).toBe(true);
  expect(reachesInto({ pts: [-2, -2, 12, -2, 12, 12, -2, 12], r: 0 }, sq)).toBe(true); // a pad right across it
});
