// Worked example: a 5 V supply fed by two USB-C inputs with automatic failover.
//
// Two power-only USB-C connectors feed a TPS2121 priority power multiplexer.
// Input 1 (the lower connector, "MAIN") powers the output whenever it is
// present; if it drops out the chip moves the load to input 2 ("BACKUP") in a
// few microseconds, and back again when input 1 returns.
//
// This is an end-to-end test case for the whole tool chain, not something the
// app ships: nothing in the app imports it. The schematic is drawn through the
// assistant's own tools (the same calls the in-app assistant would make). The
// board is then placed and poured here by coordinates, because placement is
// still a manual step in the app.
//
// Board frame: X right, Y down, origin at the top-left corner, millimetres.
import type { CopperLayer, Project } from '../core/types';
import { rectOutline } from '../core/geom';
import { uid } from '../core/ids';
import { applyLabels, tidyLabels } from '../core/labels';

export type ToolCall = (name: string, input?: Record<string, unknown>) => Promise<Record<string, unknown>>;

export const DUAL_USB_C_NAME = 'Dual USB-C failover supply';
export const BOARD_W = 50;
export const BOARD_H = 32;

/** Draw the schematic with the assistant's tools. Starts from an empty project. */
export async function drawDualUsbCSchematic(call: ToolCall): Promise<void> {
  // Input 1, the preferred supply, and input 2, the backup. Power only: no data lines.
  await call('place_block', { block: 'usb_c_power', params: { vbus_net: 'VBUS1', data: 'no' } });
  await call('place_block', { block: 'usb_c_power', params: { vbus_net: 'VBUS2', data: 'no' } });
  // The switch between them. 2 A load: the current limit lands at 2.5 A typical.
  await call('place_block', { block: 'power_mux_tps2121', params: { vin1: '5', vin2: '5', load_current: '2', in1_net: 'VBUS1', in2_net: 'VBUS2', out_net: '+5V' } });
  // A light on each input, so it is obvious which cables are live.
  await call('place_block', { block: 'led_indicator', params: { from_net: 'VBUS1', voltage: '5', color: 'green', current_ma: '2' } });
  await call('place_block', { block: 'led_indicator', params: { from_net: 'VBUS2', voltage: '5', color: 'green', current_ma: '2' } });
  // Output terminal and mounting holes.
  const out = await call('add_component', { device: 'Conn_01x02', value: '5V OUT', footprint: 'TerminalBlock_1x02_P5.08' });
  await call('connect', { net: '+5V', pins: [`${String(out.ref)}.1`] });
  await call('connect', { net: 'GND', pins: [`${String(out.ref)}.2`] });
  for (let i = 0; i < 4; i++) await call('add_component', { device: 'MountingHole', value: 'M3' });
}

/** Mounting hole positions: a 31.5 x 24.6 mm rectangle. */
const HOLES: [number, number][] = [[14.8, 3.7], [14.8, 28.3], [46.3, 3.7], [46.3, 28.3]];

/** Where every part goes: reference, x, y, rotation (degrees, counter-clockwise on screen). */
const PLACEMENT: [string, number, number, number][] = [
  // USB-C receptacles on the left edge, openings facing left, overhanging the edge by 0.5 mm.
  ['USBC2', 4.6, 8.5, 270], // backup
  ['USBC1', 4.6, 23.5, 270], // main
  // 5.1 k pull-downs, straight out from each CC contact.
  ['R3', 10.0, 7.25, 0], ['R4', 10.0, 9.25, 0],
  ['R1', 10.0, 22.25, 0], ['R2', 10.0, 24.25, 0],
  // The multiplexer, turned so the inputs face left and the output faces right:
  // IN2 lands top-left, IN1 bottom-left, both OUT pads on the right.
  ['U1', 25.0, 16.0, 180],
  // Input bypass capacitors right above (IN2) and below (IN1) the chip.
  ['C8', 23.75, 12.5, 90], ['C7', 23.75, 9.3, 270],
  ['C2', 23.75, 19.5, 270], ['C1', 23.75, 22.7, 90],
  // Sense dividers. The top resistor of each straddles the edge of its supply pour;
  // the bottom resistor sits in the ground strip between the two pours.
  ['R7', 21.6, 13.2, 270], ['R8', 19.3, 14.025, 180], // CP2 (from IN2)
  ['R11', 16.6, 13.2, 270], ['R12', 14.3, 14.025, 180], // OV2 (from IN2)
  ['R5', 21.6, 18.8, 90], ['R6', 19.3, 17.975, 180], // PR1 (from IN1)
  ['R9', 16.6, 18.8, 90], ['R10', 14.3, 17.975, 180], // OV1 (from IN1)
  // Output capacitors at the OUT pads, then the bulk capacitor and the terminal.
  ['C3', 26.0, 12.5, 90], ['C4', 26.2, 19.3, 270],
  ['C5', 35.0, 16.0, 0],
  ['J1', 44.5, 16.0, 90],
  // Soft-start capacitor, current-limit resistor.
  ['C6', 29.4, 15.2, 0], ['R13', 29.4, 17.2, 0],
  // Lights: "running on backup" (red), input 2 live, input 1 live (green).
  ['D1', 31.0, 21.2, 0], ['R14', 34.2, 21.2, 180],
  ['R16', 19.6, 3.0, 0], ['D3', 22.6, 3.0, 180],
  ['R15', 19.6, 29.0, 0], ['D2', 22.6, 29.0, 180],
  // Mounting holes, kept in ground copper so a screw head never sits on a supply pour.
  ...HOLES.map(([x, y], i): [string, number, number, number] => [`H${i + 1}`, x, y, 0]),
];

/** What each reference must be, so a change in the blocks cannot silently scramble the layout. */
const EXPECTED: Record<string, string> = {
  USBC1: 'VBUS1', USBC2: 'VBUS2', U1: 'TPS2121RUXR',
  R1: 'USBC1_CC1', R2: 'USBC1_CC2', R3: 'USBC2_CC1', R4: 'USBC2_CC2',
  C1: 'VBUS1', C2: 'VBUS1', C7: 'VBUS2', C8: 'VBUS2', C3: '+5V', C4: '+5V', C5: '+5V', C6: 'U1_SS',
  R5: 'U1_PR1', R6: 'U1_PR1', R7: 'U1_CP2', R8: 'U1_CP2', R9: 'U1_OV1', R10: 'U1_OV1', R11: 'U1_OV2', R12: 'U1_OV2',
  R13: 'U1_ILM', R14: 'R14_LED', D1: 'U1_ST', R15: 'VBUS1', D2: 'R15_LED', R16: 'VBUS2', D3: 'R16_LED', J1: '+5V',
};

const mirrorY = (pts: number[]): number[] => pts.map((v, i) => (i % 2 ? BOARD_H - v : v));

/** Points along the lower part of a circle that dips into a pour from its top edge at `top`, left to right. */
function notch(cx: number, cy: number, r: number, top: number): number[] {
  const a = Math.asin((cy - top) / r);
  const out: number[] = [];
  for (let k = 0; k <= 16; k++) {
    // Board Y points down: the angle sweeps from the left crossing, under the hole, to the right crossing.
    const t = Math.PI + a - (k / 16) * (Math.PI + 2 * a);
    out.push(Number((cx + r * Math.cos(t)).toFixed(3)), Number((cy + r * Math.sin(t)).toFixed(3)));
  }
  return out;
}

/**
 * Supply pour for input 2, on the top layer: from both VBUS contacts of the upper
 * connector to the IN2 pad, which it enters from above through a short tab. It runs
 * round the right of the CC resistors to join the two contacts, and is notched round
 * the mounting hole so the screw head sits on ground copper.
 */
const VBUS2_POUR = [
  8.2, 1.0, ...notch(HOLES[0][0], HOLES[0][1], 3.3, 1.0), 24.9, 1.0, 24.9, 15.9, 24.35, 15.9, 24.35, 14.6, 22.6, 14.6, 22.6, 13.2,
  8.2, 13.2, 8.2, 11.3, 6.2, 11.3, 6.2, 5.7, 8.2, 5.7,
];
/** Output pour: both OUT pads, the output capacitors and the + terminal. */
const OUT_POUR = [25.1, 8.5, 47.0, 8.5, 47.0, 23.5, 25.1, 23.5];
const WHOLE_BOARD = [-1, -1, BOARD_W + 1, -1, BOARD_W + 1, BOARD_H + 1, -1, BOARD_H + 1];

/** Place the parts, draw the pours and the silkscreen. Run after the board has been synced with the schematic. */
export function layOutDualUsbCBoard(d: Project): void {
  const b = d.board;
  b.outline = rectOutline(0, 0, BOARD_W, BOARD_H, 2);
  for (const [ref, expect] of Object.entries(EXPECTED)) {
    const c = b.components.find((x) => x.ref === ref);
    if (!c) throw new Error(`Layout: the schematic has no ${ref}`);
    if (c.value !== expect && !Object.values(c.padNets).includes(expect)) throw new Error(`Layout: ${ref} is not the part this layout expects (${expect})`);
  }
  for (const [ref, x, y, rot] of PLACEMENT) {
    const c = b.components.find((k) => k.ref === ref);
    if (!c) throw new Error(`Layout: the schematic has no ${ref}`);
    c.x = x;
    c.y = y;
    c.rot = rot;
    c.side = 'top';
  }
  const unplaced = b.components.filter((c) => !PLACEMENT.some(([ref]) => ref === c.ref)).map((c) => c.ref);
  if (unplaced.length) throw new Error(`Layout: no position for ${unplaced.join(', ')}`);

  // Anything the router does add on a supply net must be able to carry the current. Ground
  // keeps the default width: its tracks are short stubs to a via, and a wider one could not
  // leave the multiplexer's 0.2 mm ground pad without crowding the pad next to it.
  b.rules.netWidths = { VBUS1: 0.8, VBUS2: 0.8, '+5V': 0.8 };

  const pour = (net: string, layer: CopperLayer, pts: number[]) => b.zones.push({ id: uid('z'), net, layer, pts });
  b.zones = [];
  pour('VBUS2', 'F.Cu', VBUS2_POUR);
  pour('VBUS1', 'F.Cu', mirrorY(VBUS2_POUR));
  pour('+5V', 'F.Cu', OUT_POUR);
  // Ground: what is left of the top layer, and the whole bottom layer.
  pour('GND', 'F.Cu', WHOLE_BOARD);
  pour('GND', 'B.Cu', WHOLE_BOARD);

  const text = (t: string, x: number, y: number, size = 0.9, rot = 0) => b.graphics.push({ id: uid('g'), layer: 'F.SilkS', kind: 'text', text: t, x, y, size, rot });
  b.graphics = [];
  text('IN2 BACKUP', 4.2, 14.7, 0.8);
  text('IN1 MAIN', 4.2, 17.3, 0.8);
  text('IN2', 21.1, 5.0, 0.8);
  text('IN1', 21.1, 27.0, 0.8);
  text('ON BACKUP', 32.4, 22.9, 0.8);
  text('GND', 40.6, 10.0, 0.9);
  text('+5V', 40.6, 22.0, 0.9);
  text('5V OUT 2A', 36.5, 26.4, 1.0);
  text('DUAL USB-C FAILOVER', 34.0, 29.6, 1.0);
  applyLabels(d, tidyLabels(d));
}
