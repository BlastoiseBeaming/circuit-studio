// Small switching supplies that the tests of finding, placing, routing and
// checking such circuits share. Nothing in the app imports this.
//
// The step-down one is the circuit of a real design (SY8089 in SOT-23-5, pin
// numbers from its datasheet); the others use the pin order of a common part of
// their kind, so that the layouts are as hard as the real thing.
import { produce } from 'immer';
import type { FootprintDef, Project } from '../core/types';
import { newProject } from '../core/project';
import { addComponent, connectPinToNet } from '../core/build';
import { rectOutline } from '../core/geom';
import { syncBoard } from '../core/board';
import { type BoxPin, boxSymbol } from '../library/symbols';
import { chip } from '../library/footprints';

/** A shielded power inductor: body `size` square, two long pads. */
export function powerInductor(size: number): FootprintDef {
  const base = chip('L', '1210');
  const padW = size * 0.35, padH = size * 0.9, x = size / 2 - padW / 2 + 0.2, half = size / 2 + 0.25;
  return {
    ...base, id: `L_${size}x${size}`, name: `L_${size}x${size}`, description: `Shielded power inductor, ${size} x ${size} mm`,
    pads: [{ number: '1', type: 'smd', shape: 'rect', x: -x, y: 0, w: padW, h: padH }, { number: '2', type: 'smd', shape: 'rect', x, y: 0, w: padW, h: padH }],
    graphics: [
      { kind: 'poly', layer: 'courtyard', pts: [-half - 0.2, -half, half + 0.2, -half, half + 0.2, half, -half - 0.2, half], width: 0.05 },
      { kind: 'poly', layer: 'fab', pts: [-size / 2, -size / 2, size / 2, -size / 2, size / 2, size / 2, -size / 2, size / 2], width: 0.1 },
      { kind: 'text', layer: 'silk', x: 0, y: -half - 0.6, text: '%R', size: 0.8 },
    ],
    source: 'custom',
  };
}

interface PartRow {
  ref: string;
  symbol: string;
  value: string;
  footprint: string;
  /** Position on the sheet, in steps of 2.54 mm. */
  at: [number, number];
  nets: Record<string, string>;
}

function supply(name: string, size: [number, number], parts: PartRow[], chipPins?: { id: string; left: BoxPin[]; right: BoxPin[] }): Project {
  return produce(newProject(name), (d) => {
    const sid = d.sheets[0].id;
    for (const s of [3, 4, 6]) d.footprints[`L_${s}x${s}`] = powerInductor(s);
    if (chipPins) d.symbols[chipPins.id] = boxSymbol({ ...chipPins, name: chipPins.id, source: 'custom' });
    for (const p of parts) {
      const c = addComponent(d, sid, { symbolId: p.symbol, x: p.at[0] * 2.54, y: p.at[1] * 2.54, value: p.value, footprintId: p.footprint, ref: p.ref });
      for (const [pin, net] of Object.entries(p.nets)) connectPinToNet(d, sid, c.id, pin, net);
    }
    d.board.outline = rectOutline(0, 0, size[0], size[1], 1);
    syncBoard(d);
    const [w, h] = size;
    for (const layer of ['F.Cu', 'B.Cu'] as const) d.board.zones.push({ id: `gnd-${layer}`, net: 'GND', layer, pts: [-1, -1, w + 1, -1, w + 1, h + 1, -1, h + 1] });
  });
}

const cap = (ref: string, value: string, footprint: string, at: [number, number], net: string, other = 'GND'): PartRow => ({ ref, symbol: 'C', value, footprint: `C_${footprint}`, at, nets: { '1': net, '2': other } });
const res = (ref: string, value: string, at: [number, number], a: string, b: string): PartRow => ({ ref, symbol: 'R', value, footprint: 'R_0603', at, nets: { '1': a, '2': b } });
const header = (ref: string, at: [number, number], a: string): PartRow => ({ ref, symbol: 'Conn_01x02', value: a, footprint: 'PinHeader_1x02_P2.54', at, nets: { '1': a, '2': 'GND' } });

/** 5 V to 3.3 V, 2 A step-down converter with a filtered output and an LED. */
export const stepDown = (size: [number, number] = [30, 22]): Project =>
  supply('Step-down', size, [
    header('J1', [4, 10], '+5V'),
    cap('C1', '10u', '0805', [12, 12], '+5V'),
    cap('C2', '10u', '0805', [16, 12], '+5V'),
    cap('C3', '100n', '0603', [20, 12], '+5V'),
    { ref: 'U1', symbol: 'SY8089', value: 'SY8089AAAC', footprint: 'SOT-23-5', at: [28, 10], nets: { '1': '+5V', '2': 'GND', '3': 'SW', '4': '+5V', '5': 'FB' } },
    { ref: 'L1', symbol: 'L', value: '2.2u', footprint: 'L_4x4', at: [38, 8], nets: { '1': 'SW', '2': 'VBUCK' } },
    res('R1', '150k', [44, 10], 'VBUCK', 'FB'),
    res('R2', '33.2k', [44, 18], 'FB', 'GND'),
    cap('C6', '22p', '0603', [48, 10], 'VBUCK', 'FB'),
    cap('C4', '22u', '0805', [52, 12], 'VBUCK'),
    cap('C5', '22u', '0805', [56, 12], 'VBUCK'),
    { ref: 'FB1', symbol: 'FB', value: '220R@100MHz', footprint: 'L_0805', at: [62, 8], nets: { '1': 'VBUCK', '2': '+3V3' } },
    cap('C7', '10u', '0805', [68, 12], '+3V3'),
    cap('C8', '100n', '0603', [72, 12], '+3V3'),
    res('R3', '270', [78, 10], '+3V3', 'LED_A'),
    { ref: 'D1', symbol: 'LED', value: 'Green', footprint: 'LED_0603', at: [78, 18], nets: { '1': 'GND', '2': 'LED_A' } },
    header('J2', [86, 10], '+3V3'),
  ], { id: 'SY8089', left: [['1', 'EN', 'input'], ['2', 'GND', 'power_in'], ['3', 'LX', 'output']], right: [['5', 'FB', 'input'], null, ['4', 'IN', 'power_in']] });

/** 3.7 V to 5 V step-up converter with a diode, MT3608 pin order. */
export const stepUp = (size: [number, number] = [28, 20]): Project =>
  supply('Step-up', size, [
    header('J1', [4, 10], 'VBAT'),
    cap('C1', '22u', '0805', [12, 12], 'VBAT'),
    { ref: 'L1', symbol: 'L', value: '4.7u', footprint: 'L_4x4', at: [20, 6], nets: { '1': 'VBAT', '2': 'LX' } },
    { ref: 'U1', symbol: 'MT3608', value: 'MT3608', footprint: 'SOT-23-6', at: [28, 12], nets: { '1': 'LX', '2': 'GND', '3': 'FB', '4': 'VBAT', '5': 'VBAT' } },
    { ref: 'D1', symbol: 'D_Schottky', value: 'SS34', footprint: 'D_SMA', at: [38, 6], nets: { '1': '+5V', '2': 'LX' } },
    res('R1', '75k', [44, 10], '+5V', 'FB'),
    res('R2', '10k', [44, 18], 'FB', 'GND'),
    cap('C2', '22u', '0805', [52, 12], '+5V'),
    cap('C3', '22u', '0805', [56, 12], '+5V'),
    header('J2', [64, 10], '+5V'),
  ], { id: 'MT3608', left: [['5', 'IN', 'power_in'], ['4', 'EN', 'input'], ['2', 'GND', 'power_in']], right: [['1', 'SW', 'output'], ['3', 'FB', 'input'], ['6', 'NC', 'no_connect']] });

/** 12 V to 5 V step-down converter with a separate catch diode and a boot capacitor, MP1584-like. */
export const stepDownDiode = (size: [number, number] = [34, 24]): Project =>
  supply('Step-down with diode', size, [
    header('J1', [4, 10], '+12V'),
    cap('C1', '10u', '1206', [12, 12], '+12V'),
    cap('C2', '100n', '0603', [16, 12], '+12V'),
    { ref: 'U1', symbol: 'MP1584', value: 'MP1584', footprint: 'SOIC-8', at: [28, 10], nets: { '1': 'PHASE', '2': '+12V', '3': 'COMP', '4': 'FB', '5': 'GND', '6': 'RFREQ', '7': '+12V', '8': 'BST' } },
    cap('C3', '100n', '0603', [38, 4], 'BST', 'PHASE'),
    { ref: 'D1', symbol: 'D_Schottky', value: 'SS34', footprint: 'D_SMA', at: [40, 14], nets: { '1': 'PHASE', '2': 'GND' } },
    { ref: 'L1', symbol: 'L', value: '10u', footprint: 'L_6x6', at: [46, 8], nets: { '1': 'PHASE', '2': '+5V' } },
    res('R1', '210k', [52, 10], '+5V', 'FB'),
    res('R2', '40.2k', [52, 18], 'FB', 'GND'),
    res('R3', '100k', [24, 20], 'COMP', 'COMP_RC'),
    cap('C4', '150p', '0603', [24, 26], 'COMP_RC'),
    res('R4', '200k', [34, 22], 'RFREQ', 'GND'),
    cap('C5', '22u', '1206', [58, 12], '+5V'),
    header('J2', [66, 10], '+5V'),
  ], { id: 'MP1584', left: [['7', 'VIN', 'power_in'], ['2', 'EN', 'input'], ['3', 'COMP', 'passive'], ['5', 'GND', 'power_in']], right: [['8', 'BST', 'passive'], ['1', 'SW', 'output'], ['4', 'FB', 'input'], ['6', 'FREQ', 'passive']] });

/** Battery to 3.3 V converter that steps up or down, with the inductor between two pins of the chip. */
export const stepUpDown = (size: [number, number] = [26, 20]): Project =>
  supply('Step-up/down', size, [
    header('J1', [4, 10], 'VBAT'),
    cap('C1', '10u', '0805', [12, 12], 'VBAT'),
    { ref: 'U1', symbol: 'TPS6300X', value: 'TPS63000', footprint: 'SOIC-8', at: [28, 10], nets: { '1': 'VBAT', '2': 'L_A', '3': 'GND', '4': 'L_B', '5': '+3V3', '6': 'FB', '7': 'GND', '8': 'VBAT' } },
    { ref: 'L1', symbol: 'L', value: '2.2u', footprint: 'L_3x3', at: [28, 2], nets: { '1': 'L_A', '2': 'L_B' } },
    res('R1', '1M', [42, 10], '+3V3', 'FB'),
    res('R2', '180k', [42, 18], 'FB', 'GND'),
    cap('C2', '22u', '0805', [48, 12], '+3V3'),
    header('J2', [56, 10], '+3V3'),
  ], { id: 'TPS6300X', left: [['1', 'VIN', 'power_in'], ['8', 'EN', 'input'], ['3', 'PGND', 'power_in'], ['7', 'GND', 'power_in']], right: [['2', 'L1', 'passive'], ['4', 'L2', 'passive'], ['5', 'VOUT', 'power_out'], ['6', 'FB', 'input']] });

export const SUPPLIES: Record<string, () => Project> = { 'step-down': stepDown, 'step-up': stepUp, 'step-down with a diode': stepDownDiode, 'step-up/down': stepUpDown };
