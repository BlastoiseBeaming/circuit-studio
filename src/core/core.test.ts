import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { sampleProject } from './sample';
import { buildNetlist, runErc, junctionDots } from './netlist';
import { analyzeConnectivity, runDrc, syncBoard } from './board';
import { newProject } from './project';
import { addComponent, addWire } from './build';
import { arcFromBulge, circleOutline, outlineToPoly, polyArea, rectOutline, rotatePt } from './geom';
import { padPrim, primGap, primOutline, trackPrim } from './shapes';
import { builtinFootprints, builtinSymbols, libraryDevices, findFootprint, findSymbol } from '../library';

describe('geometry', () => {
  it('rotates counter-clockwise on screen', () => {
    expect(rotatePt(1, 0, 90)).toEqual({ x: 0, y: -1 });
    const p = rotatePt(1, 0, 45);
    expect(p.x).toBeCloseTo(Math.SQRT1_2);
    expect(p.y).toBeCloseTo(-Math.SQRT1_2);
  });
  it('builds bulge arcs that end where they should', () => {
    const a = arcFromBulge(0, 0, 1, 0, 1);
    expect(a.cx).toBeCloseTo(0.5);
    expect(a.cy).toBeCloseTo(0);
    expect(a.r).toBeCloseTo(0.5);
    expect(a.cx + a.r * Math.cos(a.a1)).toBeCloseTo(1);
    expect(a.cy + a.r * Math.sin(a.a1)).toBeCloseTo(0);
  });
  it('makes outlines with the right area', () => {
    expect(Math.abs(polyArea(outlineToPoly(rectOutline(0, 0, 40, 30))))).toBeCloseTo(1200);
    const rounded = Math.abs(polyArea(outlineToPoly(rectOutline(0, 0, 40, 30, 2), 0.001)));
    expect(rounded).toBeCloseTo(1200 - (4 - Math.PI) * 4, 1);
    expect(Math.abs(polyArea(outlineToPoly(circleOutline(0, 0, 10), 0.001)))).toBeCloseTo(Math.PI * 100, 0);
    // Clockwise on screen = positive area.
    expect(polyArea(outlineToPoly(rectOutline(0, 0, 40, 30, 2)))).toBeGreaterThan(0);
  });
  it('measures gaps between copper shapes', () => {
    const t1 = trackPrim({ x1: 0, y1: 0, x2: 10, y2: 0, width: 0.2 });
    const t2 = trackPrim({ x1: 0, y1: 1, x2: 10, y2: 1, width: 0.4 });
    expect(primGap(t1, t2)).toBeCloseTo(0.7);
    expect(primOutline(t1).length).toBeGreaterThan(8);
  });
});

describe('library', () => {
  it('has consistent symbols, footprints and devices', () => {
    const syms = builtinSymbols();
    const fps = builtinFootprints();
    expect(Object.keys(syms).length).toBeGreaterThan(40);
    expect(Object.keys(fps).length).toBeGreaterThan(60);
    for (const dev of libraryDevices()) {
      const sym = findSymbol(null, dev.symbolId);
      expect(sym, `symbol for ${dev.id}`).toBeTruthy();
      for (const fpId of [dev.footprintId, ...(dev.footprints ?? [])]) {
        if (!fpId) continue;
        const fp = findFootprint(null, fpId);
        expect(fp, `footprint ${fpId} for ${dev.id}`).toBeTruthy();
        // Every symbol pin must land on a pad of the default footprint.
        if (fpId === dev.footprintId) {
          const padNumbers = new Set(fp!.pads.map((p) => p.number));
          for (const pin of sym!.pins) expect(padNumbers.has(pin.number), `${dev.id} pin ${pin.number} on ${fpId}`).toBe(true);
        }
      }
    }
  });
  it('numbers quad packages counter-clockwise from the top-left', () => {
    const fp = findFootprint(null, 'QFN-56_7x7_P0.4_EP3.2')!;
    expect(fp.pads.length).toBe(57);
    const p1 = fp.pads[0], p14 = fp.pads[13], p15 = fp.pads[14], p29 = fp.pads[28], p43 = fp.pads[42];
    expect(p1.x).toBeLessThan(0);
    expect(p1.y).toBeLessThan(0);
    expect(p14.y).toBeGreaterThan(0);
    expect(p15.y).toBeGreaterThan(0);
    expect(p15.x).toBeLessThan(0);
    expect(p29.x).toBeGreaterThan(0);
    expect(p29.y).toBeGreaterThan(0);
    expect(p43.y).toBeLessThan(0);
    expect(p43.x).toBeGreaterThan(0);
  });
  it('keeps symbol pins on the 1.27 mm grid', () => {
    for (const s of Object.values(builtinSymbols())) {
      for (const p of s.pins) {
        expect(Math.abs(p.x / 1.27 - Math.round(p.x / 1.27)), `${s.id} pin ${p.number} x`).toBeLessThan(1e-6);
        expect(Math.abs(p.y / 1.27 - Math.round(p.y / 1.27)), `${s.id} pin ${p.number} y`).toBeLessThan(1e-6);
      }
    }
  });
});

describe('netlist', () => {
  const p = sampleProject();
  const { netlist } = buildNetlist(p);
  const net = (name: string) => netlist.nets.find((n) => n.name === name)!.pins.map((x) => `${x.ref}.${x.pin}`).sort();

  it('extracts the expected nets', () => {
    expect(netlist.components.map((c) => c.ref)).toEqual(['C1', 'C2', 'C3', 'D1', 'J1', 'R1', 'R2', 'R3', 'U1']);
    expect(net('+5V')).toEqual(['C3.1', 'J1.1', 'R1.1', 'U1.4', 'U1.8']);
    expect(net('GND')).toEqual(['C1.2', 'C2.2', 'C3.2', 'D1.1', 'J1.2', 'U1.1']);
    expect(net('TIMING')).toEqual(['C1.1', 'R2.2', 'U1.2', 'U1.6']);
    expect(net('DIS')).toEqual(['R1.2', 'R2.1', 'U1.7']);
    expect(net('LED_A')).toEqual(['D1.2', 'R3.2']);
    expect(netlist.nets.length).toBe(7);
  });
  it('passes ERC with no errors', () => {
    const errors = runErc(p).filter((v) => v.severity === 'error');
    expect(errors).toEqual([]);
  });
  it('connects T joints but not plain crossings', () => {
    const q = produce(newProject(), (d) => {
      const a = addComponent(d, undefined, { symbolId: 'R', x: 0, y: 0 });
      const b = addComponent(d, undefined, { symbolId: 'R', x: 25.4, y: 0 });
      const c = addComponent(d, undefined, { symbolId: 'R', x: 12.7, y: 12.7 });
      void a; void b; void c;
      // Horizontal wire joining R1.1 and R2.1.
      addWire(d, undefined, 0, -3.81, 25.4, -3.81);
      // Vertical wire from R3.1 up to the horizontal one: a T joint.
      addWire(d, undefined, 12.7, 8.89, 12.7, -3.81);
      // A wire crossing the vertical one without ending on it.
      addWire(d, undefined, 5.08, 2.54, 20.32, 2.54);
    });
    const r = buildNetlist(q);
    const joined = r.netlist.nets.find((n) => n.pins.length === 3)!;
    expect(joined.pins.map((x) => `${x.ref}.${x.pin}`).sort()).toEqual(['R1.1', 'R2.1', 'R3.1']);
    expect(junctionDots(q, q.sheets[0]).length).toBe(1);
    expect(new Set(Object.values(r.wireNet)).size).toBe(1);
  });
});

describe('board', () => {
  const p = sampleProject();
  it('syncs every part with nets on its pads', () => {
    expect(p.board.components.length).toBe(9);
    const u1 = p.board.components.find((c) => c.ref === 'U1')!;
    expect(u1.padNets['8']).toBe('+5V');
    expect(u1.padNets['1']).toBe('GND');
    const again = produce(p, (d) => {
      const r = syncBoard(d);
      expect(r.added).toEqual([]);
      expect(r.removed).toEqual([]);
    });
    expect(again.board.components.length).toBe(9);
  });
  it('computes a ratsnest that shrinks as copper is added', () => {
    const bare = produce(p, (d) => {
      d.board.tracks = [];
      d.board.vias = [];
    });
    const all = analyzeConnectivity(bare).ratsnest.length;
    // 7 nets, 24 pins -> 17 connections; the sample routes 3 of them.
    expect(all).toBe(17);
    const routed = analyzeConnectivity(p).ratsnest.length;
    expect(routed).toBe(14);
  });
  it('reports clearance and unrouted problems', () => {
    const v = runDrc(p);
    expect(v.filter((x) => x.code === 'unrouted').length).toBe(14);
    const bad = produce(p, (d) => {
      const c = d.board.components.find((b) => b.ref === 'R1')!;
      const pad = padPrim(c, findFootprint(d, c.footprintId)!.pads[0]);
      d.board.tracks.push({ id: 'x', net: 'OTHER', layer: 'F.Cu', width: 0.25, x1: pad.pts[0] - 1, y1: pad.pts[1] - 0.35, x2: pad.pts[0] + 1, y2: pad.pts[1] - 0.35 });
    });
    expect(runDrc(bad).some((x) => x.code === 'clearance' || x.code === 'short')).toBe(true);
  });
});
