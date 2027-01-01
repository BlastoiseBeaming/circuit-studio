// Heat: figures worked out by hand against what the checks say, and silence where nothing is known.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Project, Track, Via } from './types';
import { copperItems, syncBoard } from './board';
import { addComponent, connectPinToNet } from './build';
import { runDrc } from './drc';
import { rectOutline } from './geom';
import { boardHeat, heatNote, packageOf, partHeat, schematicHeat, trackWidthOf, widthForCurrent } from './heat';
import { runErc } from './netlist';
import { DEFAULT_RULES, newProject } from './project';
import { sampleProject } from './sample';
import { builtinFootprints, findSymbol, getBuiltinFootprint } from '../library';
import { SUPPLIES, stepDown } from '../examples/supplies';
import { autoroute } from '../pcb/autoroute';

type Row = [symbol: string, ref: string, value: string, footprint: string, nets: Record<string, string>];
const circuit = (rows: Row[], currents: Record<string, number> = {}): Project => produce(newProject(), (d) => {
  const sid = d.sheets[0].id;
  rows.forEach(([symbolId, ref, value, footprintId, nets], i) => {
    const c = addComponent(d, sid, { symbolId, ref, value, footprintId, x: 50 + (i % 6) * 40, y: 50 + Math.floor(i / 6) * 40 });
    for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
  });
  d.board.rules.netCurrents = currents;
});
/** AMS1117 pinout: 1 ground, 2 output, 3 input. */
const ldo = (input: string, output: string, ref = 'U1'): Row => ['Regulator_SOT223', ref, 'AMS1117', 'SOT-223', { '1': 'GND', '2': output, '3': input }];
const small = (input: string, output: string, ref = 'U1'): Row => ['Regulator_SOT23-5', ref, 'AP2112K', 'SOT-23-5', { '1': input, '2': 'GND', '3': input, '5': output }];
const res = (value: string, size: string, a: string, b: string, ref = 'R1'): Row => ['R', ref, value, `R_${size}`, { '1': a, '2': b }];
const said = (p: Project) => schematicHeat(p).map((v) => v.message);

describe('copper for a current', () => {
  it('agrees with the published IPC-2221 figures', () => {
    // Outer layer, 1 oz, 10 C rise: 1 A 0.30 mm, 2 A 0.78 mm, 5 A 2.76 mm.
    expect(widthForCurrent(1)).toBeCloseTo(0.3, 2);
    expect(widthForCurrent(2)).toBeCloseTo(0.78, 2);
    expect(widthForCurrent(5)).toBeCloseTo(2.76, 1);
    expect(widthForCurrent(2, 10, 2)).toBeCloseTo(0.39, 2);
  });
  it('sizes new tracks by the current, unless the width was set', () => {
    const rules = { ...DEFAULT_RULES, netCurrents: { '+5V': 2, VIN: 60, LOW: 0.1 }, netWidths: { VIN: 1 } };
    expect(trackWidthOf(rules, '+5V')).toBeCloseTo(0.55, 5);
    expect(trackWidthOf(rules, 'VIN')).toBe(1);
    expect(trackWidthOf(rules, 'LOW')).toBe(rules.trackWidth);
    expect(trackWidthOf(rules, 'X')).toBe(rules.trackWidth);
  });
});

describe('packages', () => {
  it('are told by name, the same for the library and for imported parts', () => {
    const named = (id: string, name = id) => packageOf({ id, name, pads: getBuiltinFootprint('SOT-23-5')!.pads, graphics: [], smd: true })?.name;
    expect(packageOf(getBuiltinFootprint('SOT-223'))!.name).toBe('SOT-223');
    expect(named('easyeda:SOT-223-3_L6.5-W3.4-P2.30-LS7.0-BR')).toBe('SOT-223');
    expect(named('easyeda:TO-252-2_L6.5-W5.8')).toBe('DPAK');
    expect(named('easyeda:ESOP-8_L4.9-W3.9')).toBe('SOIC');
    expect(named('something')).toBeUndefined();
    // Three pins are judged harder than five or six.
    expect(packageOf(getBuiltinFootprint('SOT-23'))!.bare).toBeGreaterThan(packageOf(getBuiltinFootprint('SOT-23-5'))!.bare);
    expect(packageOf(getBuiltinFootprint('QFN-56_7x7_P0.4_EP3.2'))!.bare).toBeLessThan(packageOf(getBuiltinFootprint('QFN-16_3x3_P0.5'))!.bare);
    for (const f of Object.values(builtinFootprints())) {
      const p = packageOf(f);
      if (p) expect(p.plenty, f.id).toBeLessThanOrEqual(p.bare);
    }
  });
});

describe('a linear regulator', () => {
  it('is fine at a small current and too hot at a large one', () => {
    // 5 V to 3.3 V: 1.7 W per ampere, 80 C/W with moderate copper.
    expect(said(circuit([ldo('+5V', '+3V3')], { '+3V3': 0.3 }))).toEqual([]);
    const [hot] = said(circuit([ldo('+5V', '+3V3')], { '+3V3': 0.8 }));
    expect(hot).toMatch(/U1 \(AMS1117\) drops 5 V to 3\.3 V at 0\.8 A, which turns about 1\.4 W into heat.*SOT-223.*roughly 140 °C.*Up to about 0\.59 A is fine/);
    const [h] = partHeat(circuit([ldo('+5V', '+3V3')], { '+3V3': 0.8 }));
    expect(h.watts).toBeCloseTo(1.36, 3);
    expect(h.celsius).toBeCloseTo(30 + 1.36 * 80, 3);
    expect(h.coolingNet).toBe('+3V3'); // the tab
  });
  it('is judged harder in a small package and from a higher voltage', () => {
    expect(said(circuit([small('+12V', '+3V3')], { '+3V3': 0.1 }))[0]).toMatch(/8\.7|0\.87 W/);
    expect(said(circuit([small('+5V', '+3V3')], { '+3V3': 0.1 }))).toEqual([]);
    expect(partHeat(circuit([small('+5V', '+3V3')], {}))[0].coolingNet).toBe('GND');
  });
  it('says what it could pass when the current is not known, and nothing when a voltage is not', () => {
    const p = circuit([ldo('+5V', '+3V3')]);
    expect(said(p)).toEqual([]);
    expect(heatNote(p, 'U1', false)).toEqual({ hot: false, text: 'Fine up to about 0.59 A. Give +3V3 its largest current to have this checked.' });
    expect(heatNote(circuit([ldo('SUPPLY', '+3V3')]), 'U1', false)).toBeNull();
    expect(heatNote(p, 'U9', false)).toBeNull();
  });
  it('is part of the schematic check, and points at the part', () => {
    const p = circuit([ldo('+5V', '+3V3')], { '+3V3': 1 }), c = p.sheets[0].components.find((k) => k.ref === 'U1')!;
    expect(runErc(p).find((v) => v.code === 'heat')).toMatchObject({ severity: 'warning', x: c.x, y: c.y, ids: [c.id], sheetId: p.sheets[0].id });
  });
});

describe('where a current comes from', () => {
  const amps = (p: Project, ref: string) => partHeat(p).find((h) => h.ref === ref)?.watts ?? null;
  it('is followed back through a second regulator, a fuse and a bead', () => {
    const p = circuit([
      ldo('+12V', '+5V', 'U1'), small('+5V', '+3V3', 'U2'), ['FB', 'FB1', '600R@100MHz', 'L_0603', { '1': '+3V3', '2': '+3V3_A' }],
    ], { '+3V3_A': 0.1 });
    expect(amps(p, 'U2')).toBeCloseTo(0.17, 5);
    expect(amps(p, 'U1')).toBeCloseTo(0.7, 5);
  });
  it('is added up where several regulators share a supply, and less behind a step-down converter', () => {
    const p = circuit([ldo('+12V', '+5V', 'U1'), small('+5V', '+3V3', 'U2'), small('+5V', '+1V8', 'U3')], { '+3V3': 0.1, '+1V8': 0.05 });
    expect(amps(p, 'U1')).toBeCloseTo(7 * 0.15, 5);
    const buck = produce(stepDown(), (d) => { d.board.rules.netCurrents = { '+3V3': 2 }; });
    const [chip] = partHeat(buck);
    expect(chip).toMatchObject({ kind: 'switching', ref: 'U1' });
    expect(chip.watts).toBeCloseTo(2 * 3.3 * (1 / 0.9 - 1) * 0.6, 3);
    // Such chips are made for their rated current: 2 A from a small package is no fault, with copper round it.
    expect(schematicHeat(buck)).toEqual([]);
  });
  it('does not go round in circles', () => {
    const p = circuit([['F', 'F1', '1A', 'R_1206', { '1': 'A', '2': 'B' }], ['F', 'F2', '1A', 'R_1206', { '1': 'B', '2': 'A' }], ldo('+5V', '+3V3')], { '+3V3': 0.1 });
    expect(said(p)).toEqual([]);
  });
});

describe('resistors and diodes', () => {
  it('weigh the power of a resistor against its size', () => {
    // 12 V across 470 ohm: 0.31 W.
    expect(said(circuit([res('470', '0603', '+12V', 'GND')]))[0]).toMatch(/R1 \(470\) has 12 V across it and turns 0\.31 W into heat; a resistor of size 0603 takes 0\.1 W\. Use size 1210/);
    expect(said(circuit([res('470', '1210', '+12V', 'GND')]))).toEqual([]);
    expect(said(circuit([res('10k', '0402', '+12V', 'GND')]))).toEqual([]);
    expect(said(circuit([res('10', '0603', '+12V', 'GND')]))[0]).toMatch(/Use a power resistor/);
  });
  it('take the LED into account, and leave alone what they cannot know', () => {
    const led = (value: string, supply: string): Row[] => [res(value, '0603', supply, 'LED_A'), ['LED', 'D1', 'Red', 'LED_0603', { '1': 'GND', '2': 'LED_A' }]];
    expect(said(circuit(led('330', '+12V')))[0]).toMatch(/R1 \(330\).*0\.31 W/);
    expect(said(circuit(led('330', '+5V')))).toEqual([]);
    // The far end goes to a chip: no telling what is on it.
    expect(said(circuit([res('100', '0402', '+12V', 'SIG'), small('+5V', '+3V3')]))).toEqual([]);
  });
  it('judge a shunt by the current through it and a diode in the supply by its drop', () => {
    expect(said(circuit([res('0.1', '0603', '+5V', 'LOAD')], { LOAD: 2 }))[0]).toMatch(/R1 \(0\.1\) carries 2 A and turns 0\.4 W/);
    const d = (value: string, fp: string): Row => ['D_Schottky', 'D1', value, fp, { '1': 'LOAD', '2': '+5V' }];
    expect(said(circuit([d('SS14', 'D_SMA')], { LOAD: 1 }))).toEqual([]);
    expect(said(circuit([d('1N4148W', 'D_SOD-123')], { LOAD: 1 }))[0]).toMatch(/D1 \(1N4148W\) has about 0\.9 V across it at 1 A/);
  });

  // A diode on a rail is not for that reason in the way of the rail's current. On a real board three 12 V Zeners
  // from supply rails to the gates of transistors were said to carry the rails' 5 A and to reach 1800 degrees.
  const diode = (symbol: string, value: string, cathode: string, anode: string, ref = 'D1'): Row => [symbol, ref, value, 'D_SOD-123', { '1': cathode, '2': anode }];
  it('say nothing of a Zener or a suppressor, whichever way round it sits on a rail', () => {
    expect(said(circuit([diode('D', 'BZT52C12S 12V', 'RAIL', 'GATE')], { RAIL: 5 }))).toEqual([]);
    expect(said(circuit([diode('D', 'BZT52C12S 12V', 'GATE', 'RAIL')], { RAIL: 5 }))).toEqual([]);
    // Known by its symbol where its value says only a voltage, and by what it is called otherwise.
    expect(said(circuit([diode('D_Zener', '12V', 'RAIL', 'GATE')], { RAIL: 5 }))).toEqual([]);
    for (const value of ['MMSZ5242B', '1N4742A', '1N5242B', 'SMAJ15A', 'P6KE18A', 'PESD5V0S1BA', 'TVS 15V']) expect(said(circuit([diode('D', value, 'LOAD', 'RAIL')], { LOAD: 5 })), value).toEqual([]);
    // 1N58xx are Schottky diodes: one in the supply's way is judged like any other.
    expect(said(circuit([diode('D_Schottky', '1N5819', 'LOAD', '+5V')], { LOAD: 3 }))[0]).toMatch(/D1 \(1N5819\) has about 0\.45 V across it at 3 A/);
  });
  it('take a diode to carry what the net behind it draws, the way it passes current', () => {
    // Anode on the supply, cathode on the load: the load's current goes through it.
    expect(said(circuit([diode('D', '1N4148W', 'LOAD', '+5V')], { LOAD: 1 }))[0]).toMatch(/D1 \(1N4148W\) has about 0\.9 V across it at 1 A/);
    // The other way round it blocks: the rail at its cathode is not fed through it.
    expect(said(circuit([diode('D', '1N4148W', '+5V', 'GATE')], { '+5V': 5 }))).toEqual([]);
    // Which pin the cathode is goes by its name in the symbol, not by its number.
    const usual = findSymbol(null, 'D')!;
    expect(usual.pins.map((k) => `${k.number}${k.name}`).sort()).toEqual(['1K', '2A']);
    const turned = produce(circuit([diode('D', '1N4148W', '+5V', 'GATE')], { '+5V': 5 }), (d) => {
      d.symbols.own = { ...usual, id: 'own', pins: usual.pins.map((k) => ({ ...k, name: k.name === 'K' ? 'A' : 'K' })) };
      d.sheets[0].components[0].symbolId = 'own';
    });
    expect(said(turned)[0]).toMatch(/D1 \(1N4148W\) has about 0\.9 V across it at 5 A/);
  });
  it('do not give a diode that branches off a rail the current of the rail', () => {
    const rail = { RAIL: 2 };
    const parts: Row[] = [['Conn_01x02', 'J1', 'IN', 'PinHeader_1x02_P2.54', { '1': 'RAIL', '2': 'GND' }], ['C', 'C1', '10u', 'C_0603', { '1': 'RAIL', '2': 'GND' }]];
    // Behind a connector and a capacitor it is the one way on: what comes in goes through it.
    expect(said(circuit([...parts, diode('D', '1N4148W', 'ON', 'RAIL')], rail))[0]).toMatch(/D1 \(1N4148W\) has about 0\.9 V across it at 2 A/);
    // A suppressor to ground and a Zener beside it change nothing about that.
    expect(said(circuit([...parts, diode('D', '1N4148W', 'ON', 'RAIL'), diode('D', 'SMAJ15A', 'RAIL', 'GND', 'D2'), diode('D_Zener', '12V', 'RAIL', 'GATE', 'D3')], rail))[0]).toMatch(/D1 .* at 2 A/);
    // With a fuse that takes the rail on as well, how much goes into the branch is not known: nothing is said.
    expect(said(circuit([...parts, diode('D', '1N4148W', 'AUX', 'RAIL'), ['F', 'F1', '2A', 'R_1206', { '1': 'RAIL', '2': 'MAIN' }]], rail))).toEqual([]);
    // Unless it is said what the branch draws.
    expect(said(circuit([...parts, diode('D', '1N4148W', 'AUX', 'RAIL'), ['F', 'F1', '2A', 'R_1206', { '1': 'RAIL', '2': 'MAIN' }]], { ...rail, AUX: 0.5 }))[0]).toMatch(/D1 .* at 0\.5 A/);
  });
  it('take the net behind a fuse or a bead for a supply as well', () => {
    // The rail comes through a fuse to a net with no name of a supply and no current stated: a diode from there on
    // to the load is in the supply's way all the same.
    const after = (ref: string, symbol: string): Row[] => [[symbol, ref, 'x', 'R_1206', { '1': 'VBUS', '2': 'MIDDLE' }], diode('D', '1N4148W', 'LOAD', 'MIDDLE')];
    expect(said(circuit(after('F1', 'F'), { LOAD: 1 }))[0]).toMatch(/D1 \(1N4148W\) has about 0\.9 V across it at 1 A/);
    expect(said(circuit(after('FB1', 'FB'), { LOAD: 1 }))[0]).toMatch(/D1 .* at 1 A/);
    // Behind a resistor it is not: that is how a signal is made from a rail.
    expect(said(circuit([res('10k', '0603', 'VBUS', 'MIDDLE'), diode('D', '1N4148W', 'LOAD', 'MIDDLE')], { LOAD: 1 }))).toEqual([]);
  });
  it('follow a current back through a diode only the way the diode passes it, and through a Zener not at all', () => {
    const hot = /U1 \(AMS1117\) drops 12 V to 5 V at 1 A/;
    const d = (symbol: string, value: string, cathode: string, anode: string): Row => [symbol, 'D1', value, 'D_SMA', { '1': cathode, '2': anode }];
    // The regulator feeds the load through the diode: the load's ampere is the regulator's.
    expect(said(circuit([ldo('+12V', '+5V'), d('D_Schottky', 'SS14', 'LOAD', '+5V')], { LOAD: 1 })).some((m) => hot.test(m))).toBe(true);
    // Turned round the diode lets nothing through to the load, and a Zener in its place neither: the regulator's current is not known.
    expect(said(circuit([ldo('+12V', '+5V'), d('D_Schottky', 'SS14', '+5V', 'LOAD')], { LOAD: 1 }))).toEqual([]);
    expect(said(circuit([ldo('+12V', '+5V'), d('D_Zener', '5V6', 'LOAD', '+5V')], { LOAD: 1 }))).toEqual([]);
  });
});

describe('on the board', () => {
  /** A regulator between two connectors on a 60 x 40 mm board. */
  const laid = (o: { width?: number; pour?: boolean; vias?: number; currents?: Record<string, number>; tracks?: Track[]; more?: Via[] } = {}): Project => {
    const p = circuit([ldo('+5V', '+3V3'), ['Conn_01x02', 'J1', 'IN', 'PinHeader_1x02_P2.54', { '1': '+5V', '2': 'GND' }], ['Conn_01x02', 'J2', 'OUT', 'PinHeader_1x02_P2.54', { '1': '+3V3', '2': 'GND' }]], o.currents ?? { '+3V3': 0.6 });
    return produce(p, (d) => {
      d.board.outline = rectOutline(0, 0, 60, 40, 0);
      syncBoard(d);
      const at = (ref: string, x: number, y: number) => Object.assign(d.board.components.find((c) => c.ref === ref)!, { x, y });
      at('U1', 30, 20);
      at('J1', 5, 20);
      at('J2', 55, 20);
      const w = o.width ?? 1;
      // The output from the tab (pad 2 on the right) to the second connector, the input to pad 3.
      d.board.tracks = o.tracks ?? [
        { id: 'out', net: '+3V3', layer: 'F.Cu', width: w, x1: 33.15, y1: 20, x2: 55, y2: 18.73 },
        { id: 'in1', net: '+5V', layer: 'F.Cu', width: w, x1: 5, y1: 18.73, x2: 20, y2: 22.3 }, { id: 'in2', net: '+5V', layer: 'F.Cu', width: w, x1: 20, y1: 22.3, x2: 26.85, y2: 22.3 },
      ];
      if (o.pour) for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.zones.push({ id: `z${layer}`, net: '+3V3', layer, pts: [28, 5, 58, 5, 58, 35, 28, 35] });
      d.board.vias = [...Array.from({ length: o.vias ?? 0 }, (_, i): Via => ({ id: `v${i}`, net: '+3V3', x: 34.5 + (i % 2), y: 18 + Math.floor(i / 2), dia: 0.6, drill: 0.3 })), ...(o.more ?? [])];
    });
  };
  const on = (p: Project) => boardHeat(p, copperItems(p)).map((v) => v.message);

  it('counts the copper at the part: too hot with a track, fine on a pour', () => {
    expect(on(laid())[0]).toMatch(/U1.*with the copper it has here.*More copper on \+3V3 at the part/);
    expect(on(laid({ pour: true }))).toEqual([]);
    const heat = (p: Project) => heatNote(p, 'U1', true)!.text.match(/(\d+) °C/)![1];
    expect(Number(heat(laid({ currents: { '+3V3': 0.3 } })))).toBeGreaterThan(Number(heat(laid({ pour: true, currents: { '+3V3': 0.3 } }))));
    // Vias bring the other side into it.
    expect(Number(heat(laid({ pour: true, currents: { '+3V3': 0.5 } })))).toBeGreaterThan(Number(heat(laid({ pour: true, vias: 6, currents: { '+3V3': 0.5 } }))));
  });

  it('finds the track that is too thin for the current, and where', () => {
    const p = laid({ width: 0.2, pour: false, currents: { '+3V3': 1.5 } });
    const thin = boardHeat(p, copperItems(p)).filter((v) => v.code === 'track-current');
    expect(thin.map((v) => v.ids![0]).sort()).toEqual([expect.stringMatching(/^in/), 'out']);
    expect(thin[0].message).toMatch(/: up to 1\.5 A go through \S+, and the copper between it and \S+ is good for about 1 A: a track only 0\.20 mm wide\. Make it about 0\.35 mm wide/);
    expect(runDrc(p).some((v) => v.code === 'track-current')).toBe(true);
    const wide = laid({ width: 0.6, currents: { '+3V3': 1.5 } });
    expect(boardHeat(wide, copperItems(wide)).filter((v) => v.code === 'track-current')).toEqual([]);
  });

  it('asks for no wide copper to a Zener that hangs on the rail, only to a diode the current goes through', () => {
    // The supply comes in at J1; all else on the rail is one diode, on a track of 0.2 mm.
    const thin = (symbol: string, value: string, cathode: string, anode: string): string[] => {
      const p = produce(circuit([['Conn_01x02', 'J1', 'IN', 'PinHeader_1x02_P2.54', { '1': 'RAIL', '2': 'GND' }], [symbol, 'D1', value, 'D_SOD-123', { '1': cathode, '2': anode }]], { RAIL: 3 }), (d) => {
        d.board.outline = rectOutline(0, 0, 60, 40, 0);
        syncBoard(d);
        Object.assign(d.board.components.find((c) => c.ref === 'J1')!, { x: 5, y: 20 });
        Object.assign(d.board.components.find((c) => c.ref === 'D1')!, { x: 30, y: 20 });
      });
      const end = (label: string) => copperItems(p).find((i) => i.label === label)!;
      const a = end('J1.1'), b = end(`D1.${cathode === 'RAIL' ? 1 : 2}`);
      const q = produce(p, (d) => void d.board.tracks.push({ id: 'thin', net: 'RAIL', layer: 'F.Cu', width: 0.2, x1: a.x, y1: a.y, x2: b.x, y2: b.y }));
      return boardHeat(q, copperItems(q)).filter((v) => v.code === 'track-current').map((v) => v.message);
    };
    // A diode that takes the rail on to something: its 3 A go this way, and 0.2 mm is not enough.
    expect(thin('D_Schottky', 'SS34', 'NEXT', 'RAIL')[0]).toMatch(/RAIL: up to 3 A go through \S+, and the copper between it and \S+ is good for about 1 A: a track only 0\.20 mm wide/);
    // A Zener from the rail to a gate takes nothing of it: 0.2 mm to it is plenty.
    expect(thin('D_Zener', 'BZT52C12S 12V', 'RAIL', 'GATE')).toEqual([]);
    expect(thin('D', 'SMAJ15A', 'RAIL', 'OTHER')).toEqual([]);
    // Nor does a Zener that sits the way a passing diode would, with its anode on the rail.
    expect(thin('D_Zener', 'BZT52C5V1 5.1V', 'NEXT', 'RAIL')).toEqual([]);
    // Nor an ordinary diode whose anode is on a signal: nothing can come out of that into the rail.
    expect(thin('D', '1N4148W', 'RAIL', 'SIGNAL')).toEqual([]);
  });

  it('takes all the ways there are, and names the narrow place', () => {
    const only = (tracks: Track[], more: Via[] = []) => {
      const p = laid({ currents: { '+3V3': 1.5 }, tracks, more });
      return boardHeat(p, copperItems(p)).filter((v) => v.code === 'track-current' && v.message.startsWith('+3V3'));
    };
    const t = (id: string, width: number, pts: number[], layer: Track['layer'] = 'F.Cu'): Track => ({ id, net: '+3V3', layer, width, x1: pts[0], y1: pts[1], x2: pts[2], y2: pts[3] });
    const thin = t('thin', 0.2, [33.15, 20, 55, 18.73]);
    expect(only([thin])).toHaveLength(1);
    expect(only([thin, t('a', 0.8, [33.15, 20, 45, 30]), t('b', 0.8, [45, 30, 55, 18.73])])).toEqual([]);
    expect(only([t('a', 0.8, [33.15, 20, 45, 30]), t('b', 0.2, [45, 30, 55, 18.73])])[0].ids).toEqual(['b']);
    // A short neck beside a pad is no matter, a single via is.
    expect(only([t('a', 0.8, [33.15, 20, 53.5, 19]), t('n', 0.2, [53.5, 19, 55, 18.73])])).toEqual([]);
    // A track inside the board carries much less than one of the same width outside.
    const inner = [t('i', 0.4, [33.15, 20, 55, 18.73], 'In1.Cu')], outer = [t('o', 0.4, [33.15, 20, 55, 18.73], 'B.Cu')];
    const four = (tracks: Track[]) => {
      const p4 = produce(laid({ currents: { '+3V3': 1.5 }, tracks }), (d) => {
        d.board.copperLayers = 4;
        for (const c of d.board.components) if (c.ref === 'U1') c.footprintId = 'PinHeader_1x03_P2.54';
        // Through-hole pads, so that every layer is reached: pin 2 is in the middle.
        Object.assign(d.board.components.find((c) => c.ref === 'U1')!, { x: 33.15, y: 20 });
      });
      return boardHeat(p4, copperItems(p4)).filter((v) => v.code === 'track-current' && v.message.startsWith('+3V3'));
    };
    expect(four(outer)).toEqual([]);
    expect(four(inner)[0].message).toMatch(/0\.40 mm wide inside the board \(0\.5 oz copper\)/);
    const hop = [t('a', 0.8, [33.15, 20, 45, 20]), t('b', 0.8, [45, 20, 55, 18.73], 'B.Cu')];
    const p = laid({ currents: { '+3V3': 3 }, tracks: hop, more: [{ id: 'one', net: '+3V3', x: 45, y: 20, dia: 0.6, drill: 0.3 }] });
    expect(boardHeat(p, copperItems(p)).find((v) => v.message.startsWith('+3V3'))!.message).toMatch(/a single via of 0\.30 mm\. Put 2 vias side by side/);
  });

  it('follows the current of a supply to a chip when nothing else on the net takes it', () => {
    const bare = sampleProject(), r = autoroute(bare);
    // Not routed yet, but for the ground track the sample comes with: nothing is said of the supply, and of the way
    // back that it is a track of 0.3 mm from the chip to the connector.
    expect(on(produce(bare, (d) => { d.board.rules.netCurrents = { '+5V': 3 }; }))).toEqual(['GND: up to 3 A come back through U1.1, and the copper between it and J1.2 is good for about 1.4 A: a track only 0.30 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    const p = produce(bare, (d) => {
      d.board.tracks.push(...r.tracks);
      d.board.vias.push(...r.vias);
      d.board.rules.netCurrents = { '+5V': 3 };
    });
    expect(on(p).join()).toMatch(/\+5V: up to 3 A go through J1\.1, and the copper from there to U1 is good for about/);
    expect(on(produce(p, (d) => { d.board.rules.netCurrents = { '+5V': 0.5 }; }))).toEqual([]);
  });

  it('has nothing to say without figures, without copper, and about the boards that are right', () => {
    expect(on(laid({ currents: {} }))).toEqual([]);
    expect(on(produce(laid(), (d) => { d.board.tracks = []; }))).toEqual([]);
    for (const p of [sampleProject(), ...Object.values(SUPPLIES).map((f) => f())]) {
      expect(runDrc(p).filter((v) => ['heat', 'track-current'].includes(v.code))).toEqual([]);
      expect(schematicHeat(p)).toEqual([]);
    }
  });
});
