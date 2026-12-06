// Built-in schematic symbols. Symbol space: mm, Y down, pins on a 1.27 mm grid
// (2.54 mm between neighbouring pins). A pin's (x, y) is its connection point
// and `dir` points from there toward the body: 0 = right, 90 = up, 180 = left,
// 270 = down.
import type { PinType, Rot, SymbolDef, SymPin, SymShape } from '../core/types';

const U = 1.27;

const pin = (number: string, name: string, x: number, y: number, dir: Rot, type: PinType = 'passive', length = 2.54, hidden = false): SymPin => ({
  number, name, x, y, dir, type, length, ...(hidden ? { hidden } : {}),
});

const line = (...pts: number[]): SymShape => ({ kind: 'line', pts });
const filled = (...pts: number[]): SymShape => ({ kind: 'line', pts, fill: 'solid' });

// -------------------------------------------------------------- passives

const R: SymbolDef = {
  id: 'R', name: 'Resistor', refPrefix: 'R', keywords: ['resistor', 'res'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: '10k', defaultFootprint: 'R_0603',
  pins: [pin('1', '~', 0, -3.81, 270, 'passive', 1.27), pin('2', '~', 0, 3.81, 90, 'passive', 1.27)],
  shapes: [{ kind: 'rect', x: -1.016, y: -2.54, w: 2.032, h: 5.08, fill: 'none' }],
};

const C: SymbolDef = {
  id: 'C', name: 'Capacitor', refPrefix: 'C', keywords: ['capacitor', 'cap'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: '100n', defaultFootprint: 'C_0603',
  pins: [pin('1', '~', 0, -3.81, 270, 'passive', 3.048), pin('2', '~', 0, 3.81, 90, 'passive', 3.048)],
  shapes: [{ ...line(-2.032, -0.762, 2.032, -0.762), width: 0.4 }, { ...line(-2.032, 0.762, 2.032, 0.762), width: 0.4 }],
};

const CP: SymbolDef = {
  id: 'CP', name: 'Capacitor, polarized', refPrefix: 'C', keywords: ['capacitor', 'electrolytic', 'polarized', 'tantalum'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: '10u', defaultFootprint: 'CP_Radial_D5_P2',
  pins: [pin('1', '+', 0, -3.81, 270, 'passive', 2.794), pin('2', '-', 0, 3.81, 90, 'passive', 2.794)],
  shapes: [
    { kind: 'rect', x: -2.286, y: -1.016, w: 4.572, h: 0.508, fill: 'none' },
    { kind: 'rect', x: -2.286, y: 0.508, w: 4.572, h: 0.508, fill: 'solid' },
    line(-1.778, -2.286, -0.762, -2.286), line(-1.27, -2.794, -1.27, -1.778),
  ],
};

const L: SymbolDef = {
  id: 'L', name: 'Inductor', refPrefix: 'L', keywords: ['inductor', 'coil', 'choke'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: '10u', defaultFootprint: 'L_1210',
  pins: [pin('1', '1', 0, -3.81, 270, 'passive', 1.27), pin('2', '2', 0, 3.81, 90, 'passive', 1.27)],
  shapes: [-1.905, -0.635, 0.635, 1.905].map((cy): SymShape => ({ kind: 'arc', cx: 0, cy, r: 0.635, a0: 270, a1: 90 })),
};

const FB: SymbolDef = {
  id: 'FB', name: 'Ferrite bead', refPrefix: 'FB', keywords: ['ferrite', 'bead', 'emi'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: '600R@100MHz', defaultFootprint: 'L_0603',
  pins: [pin('1', '~', 0, -3.81, 270, 'passive', 1.27), pin('2', '~', 0, 3.81, 90, 'passive', 1.27)],
  shapes: [line(-1.8, -1.5, 0.4, -2.9, 1.8, -0.9 + 2.4, -0.4, 2.9, -1.8, -1.5), line(0, -2.54, 0, -3.0), line(0, 2.54, 0, 3.0)],
};

const FUSE: SymbolDef = {
  id: 'F', name: 'Fuse', refPrefix: 'F', keywords: ['fuse', 'polyfuse', 'ptc'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: '500mA', defaultFootprint: 'R_1206',
  pins: [pin('1', '~', 0, -3.81, 270, 'passive', 1.27), pin('2', '~', 0, 3.81, 90, 'passive', 1.27)],
  shapes: [{ kind: 'rect', x: -0.762, y: -2.54, w: 1.524, h: 5.08, fill: 'none' }, line(0, -2.54, 0, 2.54)],
};

function diode(id: string, name: string, extra: SymShape[], keywords: string[], value: string, footprint: string, prefix = 'D'): SymbolDef {
  return {
    id, name, refPrefix: prefix, keywords, hidePinNumbers: true, hidePinNames: true, defaultValue: value, defaultFootprint: footprint,
    // Pin 1 is the cathode, matching the footprints.
    pins: [pin('1', 'K', -3.81, 0, 0, 'passive', 2.54), pin('2', 'A', 3.81, 0, 180, 'passive', 2.54)],
    shapes: [{ kind: 'line', pts: [1.27, -1.27, 1.27, 1.27, -1.27, 0, 1.27, -1.27], fill: 'none' }, line(-1.27, -1.27, -1.27, 1.27), line(-1.27, 0, 1.27, 0), ...extra],
  };
}

const D = diode('D', 'Diode', [], ['diode', 'rectifier'], '1N4148W', 'D_SOD-123');
const DS = diode('D_Schottky', 'Diode, Schottky', [line(-1.27, -1.27, -0.762, -1.27, -0.762, -0.889), line(-1.27, 1.27, -1.778, 1.27, -1.778, 0.889)], ['diode', 'schottky'], 'SS14', 'D_SMA');
const DZ = diode('D_Zener', 'Diode, Zener', [line(-1.27, -1.27, -0.762, -1.27), line(-1.27, 1.27, -1.778, 1.27)], ['diode', 'zener'], '3V3', 'D_SOD-123');
const LED = diode('LED', 'LED', [
  line(-0.3, -1.6, -1.4, -2.9), line(-1.4, -2.9, -1.4, -2.3), line(-1.4, -2.9, -0.8, -2.8),
  line(0.9, -1.6, -0.2, -2.9), line(-0.2, -2.9, -0.2, -2.3), line(-0.2, -2.9, 0.4, -2.8),
], ['led', 'light', 'indicator'], 'Red', 'LED_0603');

// ----------------------------------------------------------- transistors

function bjt(id: string, name: string, npn: boolean, nums: { b: string; c: string; e: string }, footprint: string, value: string): SymbolDef {
  const arrow: SymShape = npn
    ? filled(2.54, 2.54, 1.3, 2.05, 2.05, 1.3, 2.54, 2.54)
    : filled(1.0, 1.0, 2.24, 1.49, 1.49, 2.24, 1.0, 1.0);
  return {
    id, name, refPrefix: 'Q', keywords: ['transistor', 'bjt', npn ? 'npn' : 'pnp'], hidePinNames: true, defaultValue: value, defaultFootprint: footprint,
    pins: [
      pin(nums.b, 'B', -5.08, 0, 0, 'input', 5.715),
      pin(nums.c, 'C', 2.54, -5.08, 270, 'passive', 2.54),
      pin(nums.e, 'E', 2.54, 5.08, 90, 'passive', 2.54),
    ],
    shapes: [
      { kind: 'circle', cx: 1.27, cy: 0, r: 2.8194, fill: 'none' },
      { ...line(0.635, -1.905, 0.635, 1.905), width: 0.5 },
      line(0.635, -0.635, 2.54, -2.54), line(0.635, 0.635, 2.54, 2.54), arrow,
    ],
  };
}

function mosfet(id: string, name: string, nch: boolean, nums: { g: string; d: string; s: string }, footprint: string, value: string): SymbolDef {
  const arrow: SymShape = nch
    ? filled(1.0, 0, 2.0, -0.45, 2.0, 0.45, 1.0, 0)
    : filled(2.3, 0, 1.3, -0.45, 1.3, 0.45, 2.3, 0);
  return {
    id, name, refPrefix: 'Q', keywords: ['transistor', 'mosfet', 'fet', nch ? 'nmos' : 'pmos', nch ? 'n-channel' : 'p-channel'], hidePinNames: true,
    defaultValue: value, defaultFootprint: footprint,
    pins: [
      pin(nums.g, 'G', -5.08, 0, 0, 'input', 5.334),
      pin(nums.d, 'D', 2.54, -5.08, 270, 'passive', 2.54),
      pin(nums.s, 'S', 2.54, 5.08, 90, 'passive', 2.54),
    ],
    shapes: [
      { kind: 'circle', cx: 1.651, cy: 0, r: 2.794, fill: 'none' },
      line(0.254, -1.905, 0.254, 1.905),
      { ...line(0.762, -2.286, 0.762, -1.27), width: 0.3 }, { ...line(0.762, -0.508, 0.762, 0.508), width: 0.3 }, { ...line(0.762, 1.27, 0.762, 2.286), width: 0.3 },
      line(0.762, -1.778, 2.54, -1.778, 2.54, -2.54), line(0.762, 1.778, 2.54, 1.778, 2.54, 2.54),
      line(0.762, 0, 2.54, 0, 2.54, 1.778), arrow,
    ],
  };
}

// ------------------------------------------------------------------ misc

const XTAL: SymbolDef = {
  id: 'Crystal', name: 'Crystal', refPrefix: 'Y', keywords: ['crystal', 'xtal', 'oscillator'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: '12MHz', defaultFootprint: 'Crystal_HC49',
  pins: [pin('1', '1', -3.81, 0, 0, 'passive', 2.54), pin('2', '2', 3.81, 0, 180, 'passive', 2.54)],
  shapes: [{ kind: 'rect', x: -0.762, y: -1.905, w: 1.524, h: 3.81, fill: 'none' }, line(-1.27, -1.27, -1.27, 1.27), line(1.27, -1.27, 1.27, 1.27)],
};

const XTAL4: SymbolDef = {
  id: 'Crystal_GND24', name: 'Crystal, 4 pad (GND on 2 and 4)', refPrefix: 'Y', keywords: ['crystal', 'xtal', 'oscillator', '3225'], hidePinNames: true,
  defaultValue: '12MHz', defaultFootprint: 'Crystal_SMD_3225-4Pin',
  pins: [
    pin('1', '1', -3.81, 0, 0, 'passive', 2.54), pin('3', '3', 3.81, 0, 180, 'passive', 2.54),
    pin('2', 'GND', 0, 5.08, 90, 'passive', 2.54), pin('4', 'GND', 0, -5.08, 270, 'passive', 2.54),
  ],
  shapes: [
    { kind: 'rect', x: -0.762, y: -1.905, w: 1.524, h: 3.81, fill: 'none' }, line(-1.27, -1.27, -1.27, 1.27), line(1.27, -1.27, 1.27, 1.27),
    line(-2.54, -2.54, 2.54, -2.54), line(-2.54, 2.54, 2.54, 2.54), line(-2.54, -2.54, -2.54, -1.9), line(2.54, -2.54, 2.54, -1.9),
    line(-2.54, 2.54, -2.54, 1.9), line(2.54, 2.54, 2.54, 1.9),
  ],
};

const SW: SymbolDef = {
  id: 'SW_Push', name: 'Push button', refPrefix: 'SW', keywords: ['switch', 'button', 'tactile', 'push'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: 'SW_Push', defaultFootprint: 'SW_Tactile_6mm',
  pins: [pin('1', '1', -5.08, 0, 0, 'passive', 2.54), pin('2', '2', 5.08, 0, 180, 'passive', 2.54)],
  shapes: [
    { kind: 'circle', cx: -2.032, cy: 0, r: 0.508, fill: 'none' }, { kind: 'circle', cx: 2.032, cy: 0, r: 0.508, fill: 'none' },
    line(-2.54, -1.27, 2.54, -1.27), line(0, -1.27, 0, -3.048),
  ],
};

const TP: SymbolDef = {
  id: 'TestPoint', name: 'Test point', refPrefix: 'TP', keywords: ['test', 'point', 'probe'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: 'TP', defaultFootprint: 'PinHeader_1x01_P2.54',
  pins: [pin('1', '1', 0, 0, 90, 'passive', 2.54)],
  shapes: [{ kind: 'circle', cx: 0, cy: -3.302, r: 0.762, fill: 'none' }],
};

const HOLE: SymbolDef = {
  id: 'MountingHole', name: 'Mounting hole', refPrefix: 'H', keywords: ['mounting', 'hole', 'screw'], hidePinNumbers: true, hidePinNames: true,
  defaultValue: 'M3', defaultFootprint: 'MountingHole_3.2mm_M3',
  pins: [],
  shapes: [{ kind: 'circle', cx: 0, cy: 0, r: 1.27, fill: 'none' }, { kind: 'circle', cx: 0, cy: 0, r: 2.2, fill: 'none' }],
};

// ------------------------------------------------------------- power ports

function powerUp(net: string): SymbolDef {
  return {
    id: `PWR:${net}`, name: net, refPrefix: '#PWR', power: true, keywords: ['power', 'supply', 'rail', net.toLowerCase()], hidePinNumbers: true, hidePinNames: true,
    defaultValue: net,
    pins: [pin('1', net, 0, 0, 90, 'power_in', 0, true)],
    shapes: [line(0, 0, 0, -2.54), line(-0.762, -1.27, 0, -2.54, 0.762, -1.27)],
  };
}

function ground(net: string): SymbolDef {
  return {
    id: `PWR:${net}`, name: net, refPrefix: '#PWR', power: true, keywords: ['power', 'ground', 'gnd', net.toLowerCase()], hidePinNumbers: true, hidePinNames: true,
    defaultValue: net,
    pins: [pin('1', net, 0, 0, 270, 'power_in', 0, true)],
    shapes: [line(0, 0, 0, 1.27), line(-1.27, 1.27, 1.27, 1.27), line(-0.762, 1.778, 0.762, 1.778), line(-0.254, 2.286, 0.254, 2.286)],
  };
}

export const POWER_NETS = ['+3V3', '+5V', '+12V', '+1V1', '+1V8', '+9V', '+24V', 'VCC', 'VDD', 'VBUS', 'VIN', 'VBAT'];
export const GROUND_NETS = ['GND', 'GNDA', 'GNDPWR'];

// ------------------------------------------------------------ box symbols

/** [number, name, type]; null leaves a gap of one pin position. */
export type BoxPin = [string, string, PinType?] | null;

export interface BoxOpts {
  id: string; name: string; refPrefix?: string; value?: string; footprint?: string; description?: string; keywords?: string[];
  left?: BoxPin[]; right?: BoxPin[]; top?: BoxPin[]; bottom?: BoxPin[];
  /** Force a body width (mm). Otherwise sized from the pin names. */
  width?: number;
  source?: SymbolDef['source'];
}

/** Rectangular IC symbol with pins on up to four sides. */
export function boxSymbol(o: BoxOpts): SymbolDef {
  const left = o.left ?? [], right = o.right ?? [], top = o.top ?? [], bottom = o.bottom ?? [];
  const charW = 0.75;
  const maxLen = (list: BoxPin[]) => Math.max(0, ...list.map((p) => (p ? p[1].length : 0)));
  const rows = Math.max(left.length, right.length, 1);
  const colsNeeded = Math.max(top.length, bottom.length);
  // Round half-width up to the 2.54 grid so pins land on-grid.
  const minW = Math.max((maxLen(left) + maxLen(right)) * charW + 3, o.name.length * charW * 0.9 + 2, (colsNeeded + 1) * 2.54, 7.62);
  const half = Math.ceil(Math.max(o.width ?? 0, minW) / 2 / 2.54) * 2.54;
  const vPad = Math.max(maxLen(top), maxLen(bottom)) * charW * 0.6;
  const halfH = Math.ceil(((rows - 1) * 2.54) / 2 / 2.54 + 1 + vPad / 2.54 / 2) * 2.54;
  const pins: SymPin[] = [];
  const y0 = -((rows - 1) * 2.54) / 2;
  const yStart = Math.round(y0 / U) * U;
  left.forEach((p, i) => p && pins.push(pin(p[0], p[1], -half - 2.54, yStart + i * 2.54, 0, p[2] ?? 'bidirectional')));
  right.forEach((p, i) => p && pins.push(pin(p[0], p[1], half + 2.54, yStart + i * 2.54, 180, p[2] ?? 'bidirectional')));
  const xStart = (n: number) => Math.round((-((n - 1) * 2.54) / 2) / 2.54) * 2.54;
  top.forEach((p, i) => p && pins.push(pin(p[0], p[1], xStart(top.length) + i * 2.54, -halfH - 2.54, 270, p[2] ?? 'power_in')));
  bottom.forEach((p, i) => p && pins.push(pin(p[0], p[1], xStart(bottom.length) + i * 2.54, halfH + 2.54, 90, p[2] ?? 'power_in')));
  return {
    id: o.id, name: o.name, description: o.description, keywords: o.keywords, refPrefix: o.refPrefix ?? 'U',
    defaultValue: o.value ?? o.name, defaultFootprint: o.footprint, source: o.source ?? 'builtin',
    pins,
    shapes: [{ kind: 'rect', x: -half, y: -halfH, w: half * 2, h: halfH * 2, fill: 'body' }],
  };
}

function connector(cols: number, rows: 1 | 2): SymbolDef {
  const cc = String(cols).padStart(2, '0');
  const pins: SymPin[] = [];
  const shapes: SymShape[] = [];
  const halfW = rows === 1 ? 1.27 : 2.54;
  shapes.push({ kind: 'rect', x: -halfW, y: -1.27, w: halfW * 2, h: cols * 2.54, fill: 'body' });
  for (let i = 0; i < cols; i++) {
    const y = i * 2.54;
    if (rows === 1) {
      pins.push(pin(String(i + 1), `Pin_${i + 1}`, -5.08, y, 0, 'passive', 3.81));
      shapes.push({ kind: 'rect', x: -1.27, y: y - 0.127, w: 0.8636, h: 0.254, fill: 'solid' });
    } else {
      pins.push(pin(String(i * 2 + 1), `Pin_${i * 2 + 1}`, -6.35, y, 0, 'passive', 3.81));
      pins.push(pin(String(i * 2 + 2), `Pin_${i * 2 + 2}`, 6.35, y, 180, 'passive', 3.81));
    }
  }
  return {
    id: `Conn_${String(rows).padStart(2, '0')}x${cc}`, name: `Connector ${rows}x${cols}`, refPrefix: 'J', hidePinNames: true,
    keywords: ['connector', 'header', 'pin', `${rows}x${cols}`], defaultValue: `Conn_${rows}x${cc}`, defaultFootprint: `PinHeader_${rows}x${cc}_P2.54`,
    pins, shapes,
  };
}

// ------------------------------------------------------------------- ICs

const OPAMP_SHAPES: SymShape[] = [
  { kind: 'line', pts: [-5.08, -5.08, -5.08, 5.08, 5.08, 0, -5.08, -5.08], fill: 'body' },
  line(-4.2, -2.54, -3.0, -2.54), line(-4.2, 2.54, -3.0, 2.54), line(-3.6, 1.94, -3.6, 3.14),
];

function opamp(id: string, name: string, n: { plus: string; minus: string; out: string; vp: string; vm: string }, footprint: string, value: string): SymbolDef {
  return {
    id, name, refPrefix: 'U', keywords: ['opamp', 'op-amp', 'amplifier', 'comparator'], hidePinNames: true, defaultValue: value, defaultFootprint: footprint,
    pins: [
      pin(n.minus, '-', -7.62, -2.54, 0, 'input'), pin(n.plus, '+', -7.62, 2.54, 0, 'input'), pin(n.out, 'OUT', 7.62, 0, 180, 'output'),
      pin(n.vp, 'V+', -2.54, -7.62, 270, 'power_in', 3.81), pin(n.vm, 'V-', -2.54, 7.62, 90, 'power_in', 3.81),
    ],
    shapes: OPAMP_SHAPES,
  };
}

const gpio = (n: string, name: string): BoxPin => [n, name, 'bidirectional'];
const pwr = (n: string, name: string): BoxPin => [n, name, 'power_in'];

const RP2040 = boxSymbol({
  id: 'RP2040', name: 'RP2040', value: 'RP2040', footprint: 'QFN-56_7x7_P0.4_EP3.2',
  description: 'Raspberry Pi RP2040 dual Cortex-M0+ microcontroller, QFN-56', keywords: ['rp2040', 'raspberry', 'pico', 'mcu', 'microcontroller', 'arm'],
  left: [
    ['20', 'XIN', 'input'], ['21', 'XOUT', 'passive'], null,
    ['26', 'RUN', 'input'], ['19', 'TESTEN', 'input'], null,
    ['24', 'SWCLK', 'input'], ['25', 'SWD', 'bidirectional'], null,
    ['47', 'USB_DP', 'bidirectional'], ['46', 'USB_DM', 'bidirectional'], null,
    ['56', 'QSPI_SS', 'bidirectional'], ['52', 'QSPI_SCLK', 'output'], ['53', 'QSPI_SD0', 'bidirectional'], ['55', 'QSPI_SD1', 'bidirectional'],
    ['54', 'QSPI_SD2', 'bidirectional'], ['51', 'QSPI_SD3', 'bidirectional'], null,
    ['45', 'VREG_VOUT', 'power_out'], ['44', 'VREG_VIN', 'power_in'], null,
    gpio('38', 'GPIO26_ADC0'), gpio('39', 'GPIO27_ADC1'), gpio('40', 'GPIO28_ADC2'), gpio('41', 'GPIO29_ADC3'),
  ],
  right: [
    gpio('2', 'GPIO0'), gpio('3', 'GPIO1'), gpio('4', 'GPIO2'), gpio('5', 'GPIO3'), gpio('6', 'GPIO4'), gpio('7', 'GPIO5'), gpio('8', 'GPIO6'), gpio('9', 'GPIO7'),
    gpio('11', 'GPIO8'), gpio('12', 'GPIO9'), gpio('13', 'GPIO10'), gpio('14', 'GPIO11'), gpio('15', 'GPIO12'), gpio('16', 'GPIO13'), gpio('17', 'GPIO14'), gpio('18', 'GPIO15'),
    gpio('27', 'GPIO16'), gpio('28', 'GPIO17'), gpio('29', 'GPIO18'), gpio('30', 'GPIO19'), gpio('31', 'GPIO20'), gpio('32', 'GPIO21'), gpio('34', 'GPIO22'), gpio('35', 'GPIO23'),
    gpio('36', 'GPIO24'), gpio('37', 'GPIO25'),
  ],
  top: [pwr('1', 'IOVDD'), pwr('10', 'IOVDD'), pwr('22', 'IOVDD'), pwr('33', 'IOVDD'), pwr('42', 'IOVDD'), pwr('49', 'IOVDD'), null, pwr('23', 'DVDD'), pwr('50', 'DVDD'), null, pwr('48', 'USB_VDD'), pwr('43', 'ADC_AVDD')],
  bottom: [pwr('57', 'GND')],
});

const W25Q = boxSymbol({
  id: 'W25Q_Flash', name: 'W25Q16JV', value: 'W25Q16JVSSIQ', footprint: 'SOIC-8',
  description: 'Winbond W25Q series SPI NOR flash, SOIC-8', keywords: ['flash', 'spi', 'memory', 'w25q', 'qspi'],
  left: [['1', '~{CS}', 'input'], ['6', 'CLK', 'input'], null, ['5', 'DI(IO0)', 'bidirectional'], ['2', 'DO(IO1)', 'bidirectional'], ['3', 'IO2', 'bidirectional'], ['7', 'IO3', 'bidirectional']],
  top: [pwr('8', 'VCC')], bottom: [pwr('4', 'GND')],
});

const NE555 = boxSymbol({
  id: 'NE555', name: 'NE555', value: 'NE555', footprint: 'SOIC-8', description: '555 timer', keywords: ['555', 'timer', 'oscillator'],
  left: [['2', 'TRIG', 'input'], ['6', 'THR', 'input'], ['5', 'CTRL', 'input'], ['4', '~{RESET}', 'input']],
  right: [['3', 'OUT', 'output'], null, ['7', 'DIS', 'open_collector']],
  top: [pwr('8', 'VCC')], bottom: [pwr('1', 'GND')],
});

const LDO_SOT223 = boxSymbol({
  id: 'Regulator_SOT223', name: 'AMS1117-3.3', value: 'AMS1117-3.3', footprint: 'SOT-223',
  description: 'Linear regulator, SOT-223 pinout GND / VOUT / VIN (AMS1117, LM1117, LD1117)', keywords: ['regulator', 'ldo', 'ams1117', 'lm1117', '3.3v', 'linear'],
  left: [['3', 'VIN', 'power_in']], right: [['2', 'VOUT', 'power_out']], bottom: [pwr('1', 'GND')],
});

const LDO_SOT235 = boxSymbol({
  id: 'Regulator_SOT23-5', name: 'AP2112K-3.3', value: 'AP2112K-3.3', footprint: 'SOT-23-5',
  description: 'LDO regulator, SOT-23-5 pinout VIN / GND / EN / NC / VOUT (AP2112K, MIC5219, ME6211, RT9013)', keywords: ['regulator', 'ldo', 'ap2112', 'me6211', 'rt9013', '3.3v', 'linear'],
  left: [['1', 'VIN', 'power_in'], ['3', 'EN', 'input']], right: [['5', 'VOUT', 'power_out'], ['4', 'NC', 'no_connect']], bottom: [pwr('2', 'GND')],
});

const REG_TO220 = boxSymbol({
  id: 'Regulator_TO220', name: 'L7805', value: 'L7805', footprint: 'TO-220-3',
  description: 'Linear regulator, TO-220 pinout IN / GND / OUT (78xx series)', keywords: ['regulator', '7805', '78xx', 'linear', '5v'],
  left: [['1', 'IN', 'power_in']], right: [['3', 'OUT', 'power_out']], bottom: [pwr('2', 'GND')],
});

const LM358 = boxSymbol({
  id: 'LM358', name: 'LM358', value: 'LM358', footprint: 'SOIC-8', description: 'Dual op-amp, standard 8-pin pinout (LM358, TL072, NE5532, MCP6002)', keywords: ['opamp', 'dual', 'lm358', 'tl072', 'amplifier'],
  left: [['3', 'A+', 'input'], ['2', 'A-', 'input'], null, ['5', 'B+', 'input'], ['6', 'B-', 'input']],
  right: [['1', 'AOUT', 'output'], null, null, ['7', 'BOUT', 'output']],
  top: [pwr('8', 'V+')], bottom: [pwr('4', 'V-')],
});

// ---------------------------------------------------------------- catalog

let cache: Record<string, SymbolDef> | null = null;

function build(): Record<string, SymbolDef> {
  const list: SymbolDef[] = [
    R, C, CP, L, FB, FUSE, D, DS, DZ, LED,
    bjt('Q_NPN_BEC', 'Transistor NPN (SOT-23: B E C)', true, { b: '1', e: '2', c: '3' }, 'SOT-23', 'MMBT3904'),
    bjt('Q_PNP_BEC', 'Transistor PNP (SOT-23: B E C)', false, { b: '1', e: '2', c: '3' }, 'SOT-23', 'MMBT3906'),
    bjt('Q_NPN_EBC', 'Transistor NPN (TO-92: E B C)', true, { e: '1', b: '2', c: '3' }, 'TO-92', '2N3904'),
    bjt('Q_PNP_EBC', 'Transistor PNP (TO-92: E B C)', false, { e: '1', b: '2', c: '3' }, 'TO-92', '2N3906'),
    mosfet('Q_NMOS_GSD', 'MOSFET N-channel (SOT-23: G S D)', true, { g: '1', s: '2', d: '3' }, 'SOT-23', '2N7002'),
    mosfet('Q_PMOS_GSD', 'MOSFET P-channel (SOT-23: G S D)', false, { g: '1', s: '2', d: '3' }, 'SOT-23', 'AO3401A'),
    mosfet('Q_NMOS_GDS', 'MOSFET N-channel (TO-220: G D S)', true, { g: '1', d: '2', s: '3' }, 'TO-220-3', 'IRLZ44N'),
    XTAL, XTAL4, SW, TP, HOLE,
    opamp('Opamp_SOT23-5', 'Op-amp, single (SOT-23-5: OUT V- IN+ IN- V+)', { out: '1', vm: '2', plus: '3', minus: '4', vp: '5' }, 'SOT-23-5', 'MCP6001'),
    opamp('Opamp_SOIC8', 'Op-amp, single (8-pin: 2 IN-, 3 IN+, 4 V-, 6 OUT, 7 V+)', { minus: '2', plus: '3', vm: '4', out: '6', vp: '7' }, 'SOIC-8', 'TL071'),
    LM358, NE555, LDO_SOT223, LDO_SOT235, REG_TO220, RP2040, W25Q,
    ...POWER_NETS.map(powerUp), ...GROUND_NETS.map(ground),
  ];
  for (const n of [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20]) list.push(connector(n, 1));
  for (const n of [2, 3, 4, 5, 6, 8, 10, 13, 20]) list.push(connector(n, 2));
  const out: Record<string, SymbolDef> = {};
  for (const s of list) out[s.id] = { source: 'builtin', ...s };
  return out;
}

export function builtinSymbols(): Record<string, SymbolDef> {
  return (cache ??= build());
}

/** Look up a built-in symbol, generating power ports and connectors on demand. */
export function getBuiltinSymbol(id: string): SymbolDef | undefined {
  const all = builtinSymbols();
  if (all[id]) return all[id];
  let m: RegExpMatchArray | null;
  let s: SymbolDef | undefined;
  if ((m = id.match(/^PWR:(.+)$/))) s = /^(GND|VSS|AGND|DGND|PGND)/i.test(m[1]) ? ground(m[1]) : powerUp(m[1]);
  else if ((m = id.match(/^Conn_0([12])x(\d+)$/))) s = connector(Number(m[2]), Number(m[1]) as 1 | 2);
  if (s) all[s.id] = { source: 'builtin', ...s };
  return s ? all[s.id] : undefined;
}
