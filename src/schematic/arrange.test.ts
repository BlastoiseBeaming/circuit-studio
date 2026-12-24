// Arranging a sheet may move and redraw everything on it, but the circuit has to
// stay the same to the last pin. Beyond that, the drawing must be one a person
// can read: nothing on top of anything else, wires that touch only their own net.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { produce } from 'immer';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { addComponent, addWire, connectPinToNet, isGroundNetName } from '../core/build';
import { buildNetlist, componentPins, runErc } from '../core/netlist';
import { boardDrift } from '../core/drc';
import { pointOnSeg, ptKey } from '../core/geom';
import { findSymbol } from '../library';
import { executeTool, newToolContext } from '../ai/tools';
import type { Project, Sheet } from '../core/types';
import { arrangeSheet, type Arrangement } from './arrange';
import { SUPPLIES, stepDown, stepDownDiode } from '../examples/supplies';
import { applyMove, componentBBox, fieldBoxes, labelBBox, planMove, tidyWires } from './schgeom';

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string) => {
    const m = /easyeda\.com\/api\/products\/(C\d+)\/components/.exec(String(input));
    if (!m) return new Response('{}', { status: 404 });
    return new Response(readFileSync(new URL(`../parts/fixtures/${m[1]}.json`, import.meta.url), 'utf8'), { status: 200 });
  });
});
afterAll(() => vi.unstubAllGlobals());

type BlockCall = [string, Record<string, string>];
async function blocks(...calls: BlockCall[]): Promise<Project> {
  doc.load(newProject('blocks'));
  const ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
  for (const [block, params] of calls) {
    const r = await executeTool('place_block', { block, params }, ctx);
    if (r.isError) throw new Error(r.content);
  }
  doc.commit();
  return doc.get();
}

const BUCK: BlockCall = ['buck_tps54202', { vin_max: '5.5', vout: '3.3', iout: '1.5', in_net: '+5V', out_net: '+3V3' }];
const LED: BlockCall = ['led_indicator', { from_net: '+3V3' }];
const LDO: BlockCall = ['ldo_ams1117', { vout: '3.3', in_net: 'VBUS', out_net: '+3V3' }];
const CIRCUITS: Record<string, () => Promise<Project>> = {
  'the 555 demo': async () => sampleProject(),
  'a switching supply with an LED': () => blocks(BUCK, LED),
  'USB-C, a linear regulator and an LED': () => blocks(['usb_c_power', { data: 'no' }], LDO, LED),
  'a supply with two inputs': () => blocks(['usb_c_power', { vbus_net: 'VBUS1', data: 'no' }], ['usb_c_power', { vbus_net: 'VBUS2', data: 'no' }], ['power_mux_tps2121', { in1_net: 'VBUS1', in2_net: 'VBUS2' }]),
  'a step-down converter drawn from right to left': async () => stepDown(),
  'a step-down converter with a diode': async () => stepDownDiode(),
  'a step-up converter': async () => SUPPLIES['step-up'](),
  'the RP2040 board': () => blocks(['usb_c_power', {}], LDO, ['rp2040_minimal', {}], LED),
};

const nets = (p: Project) => buildNetlist(p).netlist.nets.map((n) => `${n.name}: ${n.pins.map((q) => `${q.ref}.${q.pin}`).join(' ')}`);
const realParts = (p: Project, s: Sheet) => s.components.filter((c) => !findSymbol(p, c.symbolId)!.power);

/** Faults a reader would see. */
function faults(p: Project, sheet: Sheet): string[] {
  const out: string[] = [];
  const wireNet = buildNetlist(p).wireNet;
  const bodies = realParts(p, sheet).map((c) => ({ c, b: componentBBox(p, c), core: componentBBox(p, c, false) }));
  const hit = (a: { x1: number; y1: number; x2: number; y2: number }, b: typeof a, by: number) => Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > by && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > by;
  bodies.forEach((a, i) => bodies.slice(i + 1).forEach((b) => { if (hit(a.b, b.b, -0.5)) out.push(`${a.c.ref} on ${b.c.ref}`); }));
  for (const w of sheet.wires) {
    if (Math.abs(w.x1 - w.x2) > 1e-6 && Math.abs(w.y1 - w.y2) > 1e-6) out.push(`slanted wire of ${wireNet[w.id]}`);
    const box = { x1: Math.min(w.x1, w.x2) - 0.01, y1: Math.min(w.y1, w.y2) - 0.01, x2: Math.max(w.x1, w.x2) + 0.01, y2: Math.max(w.y1, w.y2) + 0.01 };
    for (const a of bodies) if (hit(box, a.core, 0)) out.push(`wire of ${wireNet[w.id]} through ${a.c.ref}`);
  }
  // Two nets may cross but not run along each other.
  sheet.wires.forEach((a, i) => sheet.wires.slice(i + 1).forEach((b) => {
    if (wireNet[a.id] === wireNet[b.id]) return;
    const across = (w: typeof a) => Math.abs(w.y1 - w.y2) < 1e-6;
    if (across(a) !== across(b)) return;
    for (const [x, y] of [[b.x1, b.y1], [b.x2, b.y2], [(b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2]]) if (pointOnSeg(x, y, a.x1, a.y1, a.x2, a.y2, 1e-3)) out.push(`${wireNet[a.id]} runs along ${wireNet[b.id]}`);
  }));
  return out;
}

/** Texts and symbols that cover each other: unpleasant, not wrong. */
function clutter(p: Project, sheet: Sheet): string[] {
  const out: string[] = [];
  const boxes = [
    ...sheet.components.flatMap((c) => fieldBoxes(c, findSymbol(p, c.symbolId)!).map((b, i) => ({ what: `${c.ref} text ${i}`, of: c.id, b }))),
    ...sheet.components.map((c) => ({ what: c.ref, of: c.id, b: componentBBox(p, c) })),
    ...sheet.labels.map((l) => ({ what: l.name, of: l.id, b: labelBBox(l) })),
  ];
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => {
    if (a.of === b.of) return;
    if (Math.min(a.b.x2, b.b.x2) - Math.max(a.b.x1, b.b.x1) > 0.3 && Math.min(a.b.y2, b.b.y2) - Math.max(a.b.y1, b.b.y1) > 0.3) out.push(`${a.what} / ${b.what}`);
  }));
  return out;
}

describe('arranging a schematic', () => {
  describe.each(Object.keys(CIRCUITS))('%s', (name) => {
    let before: Project, r: Arrangement, after: Sheet;
    beforeAll(async () => {
      before = await CIRCUITS[name]();
      r = arrangeSheet(before, before.sheets[0].id)!;
      after = r.project.sheets[0];
    });

    it('stays the same circuit', () => {
      expect(r).not.toBeNull();
      expect(nets(r.project)).toEqual(nets(before));
      expect(buildNetlist(r.project).nameConflicts).toEqual(buildNetlist(before).nameConflicts);
      expect(realParts(r.project, after).map((c) => [c.id, c.ref, c.value, c.footprintId]).sort()).toEqual(realParts(before, before.sheets[0]).map((c) => [c.id, c.ref, c.value, c.footprintId]).sort());
      // Nothing for the rule check to find that was not there before.
      const codes = (p: Project) => runErc(p).map((v) => v.code).sort();
      expect(codes(r.project)).toEqual(codes(before));
      expect(boardDrift(r.project)).toEqual(boardDrift(before));
    });

    it('is drawn without faults', () => {
      expect(faults(r.project, after)).toEqual([]);
    });

    it('is tidy', () => {
      // A few crowded spots are tolerable on a big sheet.
      const list = clutter(r.project, after);
      expect(list.length, list.join('; ')).toBeLessThanOrEqual(Math.floor(r.refs.length / 12));
    });

    it('runs no wire through a reference or a value', () => {
      const net = buildNetlist(r.project).wireNet;
      const texts = after.components.flatMap((c) => fieldBoxes(c, findSymbol(r.project, c.symbolId)!).map((b) => ({ ref: c.ref, b })));
      const struck = after.wires.flatMap((w) => texts.filter((t) =>
        Math.max(w.x1, w.x2) > t.b.x1 + 0.1 && Math.min(w.x1, w.x2) < t.b.x2 - 0.1 && Math.max(w.y1, w.y2) > t.b.y1 + 0.1 && Math.min(w.y1, w.y2) < t.b.y2 - 0.1).map((t) => `${net[w.id]} over ${t.ref}`));
      expect(struck).toEqual([]);
    });

    it('joins parts with wires, not just names', () => {
      const signals = buildNetlist(before).netlist.nets.filter((n) => n.pins.length > 1 && !isGroundNetName(n.name));
      expect(r.wired.length).toBeGreaterThan(signals.length * 0.5);
      expect(r.tagged.length).toBeLessThanOrEqual(1);
    });

    it('lets grounds hang down under two-pin parts', () => {
      const res = buildNetlist(r.project);
      const wrong = realParts(r.project, after).filter((c) => {
        const pins = componentPins(r.project, c);
        // dir points from the pin's end to the body: 90 is up, so the pin looks down.
        return pins.length === 2 && !/^J/.test(c.ref) && pins.some((p) => isGroundNetName(res.pinNetById[`${c.id}:${p.pin.number}`] ?? '') && p.dir !== 90);
      });
      expect(wrong.length, wrong.map((c) => c.ref).join()).toBeLessThanOrEqual(Math.ceil(r.refs.length / 9));
    });
  });

  it('draws a supply from left to right, turning the chip round if need be', () => {
    const p = stepDown();
    const r = arrangeSheet(p, p.sheets[0].id)!;
    const s = r.project.sheets[0];
    const x = (ref: string) => {
      const b = componentBBox(r.project, s.components.find((c) => c.ref === ref)!);
      return (b.x1 + b.x2) / 2;
    };
    // This chip's symbol has its input on the right and its switch pin on the left.
    expect(s.components.find((c) => c.ref === 'U1')!.mirror).toBe(true);
    expect(x('J1')).toBeLessThan(x('U1'));
    for (const c of ['C1', 'C2', 'C3']) expect(x(c), c).toBeLessThan(x('U1'));
    expect(x('U1')).toBeLessThan(x('L1'));
    expect(x('L1')).toBeLessThan(x('FB1'));
    expect(x('FB1')).toBeLessThan(x('J2'));
    // One that is the right way round already stays so.
    const q = SUPPLIES['step-up']();
    expect(arrangeSheet(q, q.sheets[0].id)!.project.sheets[0].components.find((c) => c.ref === 'U1')!.mirror).toBeUndefined();
  });

  it('leaves the output capacitors of a converter with it, whatever it feeds', async () => {
    const p = await blocks(['buck_tps54202', { vin_max: '12', vout: '3.3', iout: '1.5', in_net: '+12V', out_net: '+3V3' }], ['rp2040_minimal', {}]);
    const r = arrangeSheet(p, p.sheets[0].id)!;
    const s = r.project.sheets[0];
    const part = (f: (c: (typeof s.components)[number]) => boolean) => s.components.filter(f).map((c) => ({ c }));
    const coil = part((c) => c.symbolId === 'L')[0];
    const out = part((c) => c.value.startsWith('22u'));
    expect(out).toHaveLength(2);
    // In one row with the inductor, joined to it by wire.
    const lines = s.wires.map((w) => [ptKey(w.x1, w.y1), ptKey(w.x2, w.y2)]);
    const reach = (ref: string): Set<string> => {
      const seen = new Set(componentPins(r.project, s.components.find((c) => c.ref === ref)!).map((q) => ptKey(q.x, q.y)));
      for (let n = -1; n !== seen.size;) {
        n = seen.size;
        for (const [a, b] of lines) if (seen.has(a) || seen.has(b)) seen.add(a).add(b);
      }
      return seen;
    };
    const joined = reach(coil.c.ref);
    for (const c of out) expect(componentPins(r.project, c.c).some((q) => joined.has(ptKey(q.x, q.y))), c.c.ref).toBe(true);
    // And the 1 uF that belongs to the microcontroller is not among them.
    for (const c of part((k) => k.value === '1u')) expect(componentPins(r.project, c.c).some((q) => joined.has(ptKey(q.x, q.y))), c.c.ref).toBe(false);
  });

  it('gives the same drawing every time', async () => {
    const p = await CIRCUITS['a switching supply with an LED']();
    const draw = () => {
      const s = arrangeSheet(p, p.sheets[0].id)!.project.sheets[0];
      return JSON.stringify([s.components.map((c) => [c.x, c.y, c.rot]), s.wires.map((w) => [w.x1, w.y1, w.x2, w.y2])]);
    };
    expect(draw()).toBe(draw());
  });

  it('can be done again on its own result', async () => {
    const p = await CIRCUITS['USB-C, a linear regulator and an LED']();
    const once = arrangeSheet(p, p.sheets[0].id)!.project;
    const twice = arrangeSheet(once, once.sheets[0].id)!.project;
    expect(nets(twice)).toEqual(nets(p));
    expect(faults(twice, twice.sheets[0])).toEqual([]);
  });

  it('arranges new parts only, below what is there, and leaves the rest alone', async () => {
    const p = await CIRCUITS['USB-C, a linear regulator and an LED']();
    const first = arrangeSheet(p, p.sheets[0].id)!.project;
    doc.load(first);
    const ctx = newToolContext();
    ctx.sheetId = first.sheets[0].id;
    const made = JSON.parse((await executeTool('place_block', { block: 'led_indicator', params: { from_net: '+3V3', color: 'red' } }, ctx)).content) as { components: string[] };
    doc.commit();
    const mid = doc.get();
    const r = arrangeSheet(mid, mid.sheets[0].id, { refs: made.components })!;
    expect(r.refs.sort()).toEqual([...made.components].sort());
    expect(nets(r.project)).toEqual(nets(mid));
    const at = (q: Project, ref: string) => q.sheets[0].components.find((c) => c.ref === ref)!;
    for (const c of realParts(first, first.sheets[0])) expect(at(r.project, c.ref)).toMatchObject({ x: c.x, y: c.y, rot: c.rot });
    for (const w of first.sheets[0].wires) expect(r.project.sheets[0].wires).toContainEqual(w);
    const low = Math.max(...first.sheets[0].components.map((c) => componentBBox(first, c).y2));
    for (const ref of made.components) expect(componentBBox(r.project, at(r.project, ref)).y1).toBeGreaterThan(low);
    expect(faults(r.project, r.project.sheets[0])).toEqual([]);
  });

  it('does not tear apart what was wired by hand', () => {
    const p = produce(newProject('hand'), (d) => {
      const sid = d.sheets[0].id;
      const a = addComponent(d, sid, { symbolId: 'R', x: 50, y: 50, value: '1k' }), b = addComponent(d, sid, { symbolId: 'R', x: 80, y: 50, value: '2k' });
      const pin = (c: typeof a, n: string) => componentPins(d, c).find((q) => q.pin.number === n)!;
      addWire(d, sid, pin(a, '2').x, pin(a, '2').y, pin(b, '2').x, pin(b, '2').y);
      connectPinToNet(d, sid, a.id, '1', 'IN');
      connectPinToNet(d, sid, b.id, '1', 'OUT');
    });
    // R2 is wired to R1, which is to stay: there is nothing that could be moved.
    expect(arrangeSheet(p, p.sheets[0].id, { refs: ['R2'] })).toBeNull();
    // As a whole it can be redrawn, and the wire without a name stays a wire without a name.
    const r = arrangeSheet(p, p.sheets[0].id)!;
    expect(nets(r.project)).toEqual(nets(p));
    expect(r.project.sheets[0].labels.map((l) => l.name).sort()).toEqual(['IN', 'OUT']);
  });

  it('keeps unused-pin marks, names for other sheets, and notes', async () => {
    const p = produce(await CIRCUITS['a switching supply with an LED'](), (d) => {
      const sid = d.sheets[0].id;
      d.sheets[0].texts.push({ id: 'note', x: 10, y: 10, text: 'Check the inductor', size: 2 });
      d.sheets.push({ id: 's2', name: 'Two', components: [], wires: [], labels: [], junctions: [], noConnects: [], texts: [], frames: [] });
      const r = addComponent(d, 's2', { symbolId: 'R', x: 50, y: 50, value: '1k' });
      connectPinToNet(d, 's2', r.id, '1', 'U1_FB');
      connectPinToNet(d, 's2', r.id, '2', 'GND');
      void sid;
    });
    const r = arrangeSheet(p, p.sheets[0].id)!;
    expect(nets(r.project)).toEqual(nets(p));
    expect(r.project.sheets[1]).toEqual(p.sheets[1]);
    expect(r.project.sheets[0].texts).toEqual(p.sheets[0].texts);
    expect(r.project.sheets[0].noConnects).toHaveLength(p.sheets[0].noConnects.length);
    expect(runErc(r.project).filter((v) => v.code === 'unconnected-pin')).toEqual([]);
    for (const c of r.project.sheets[0].components) expect(componentBBox(r.project, c).y1).toBeGreaterThan(10);
  });

  it.each(Object.keys(CIRCUITS))('%s can be rearranged by hand: dragging any part keeps its connections', async (name) => {
    const base = await CIRCUITS[name]();
    const p = arrangeSheet(base, base.sheets[0].id)!.project;
    const before = buildNetlist(p).netlist.nets.filter((n) => n.pins.length > 1);
    const lost: string[] = [];
    for (const c of realParts(p, p.sheets[0])) {
      const moved = produce(p, (d) => {
        applyMove(d.sheets[0], p.sheets[0], planMove(p, p.sheets[0], [c.id]), 2.54, 3.81);
        tidyWires(d, d.sheets[0]);
      });
      // Dropped just anywhere a part may touch something new, but it must not lose anything.
      const now = buildNetlist(moved).netlist.pinNet;
      for (const n of before) if (new Set(n.pins.map((q) => now[`${q.ref}.${q.pin}`])).size > 1) lost.push(`${c.ref}: ${n.name}`);
    }
    expect(lost).toEqual([]);
  });

  it('has nothing to do on an empty sheet', () => {
    const p = newProject('empty');
    expect(arrangeSheet(p, p.sheets[0].id)).toBeNull();
    expect(arrangeSheet(p, 'no such sheet')).toBeNull();
  });
});
