// Ready-made sub-circuits the assistant can drop in whole. Each block is a
// known-good reference design written out pin by pin, so the model selects
// and parameterises it instead of recalling pin numbers from memory.
//
// Sources: Raspberry Pi "Hardware design with RP2040" (minimal design
// example), the AMS1117 / AP2112K datasheet application circuits, and the TI
// TPS54202 and TPS2121 datasheets.
import type { Project, Rot, SchComponent } from '../core/types';
import { addComponent, connectPinToNet } from '../core/build';
import { componentPins } from '../core/netlist';
import { uid } from '../core/ids';
import type { CadPart } from '../parts/types';

export interface BlockParam {
  name: string;
  description: string;
  default: string;
}

export interface BlockResult {
  /** Reference designators created, in placement order. */
  refs: string[];
  /** Nets the block exposes for the rest of the design to connect to. */
  nets: Record<string, string>;
  notes: string[];
  /** Size of the area the block used, for laying out what comes next. */
  width: number;
  height: number;
}

export interface BlockDef {
  id: string;
  title: string;
  description: string;
  params: BlockParam[];
  /**
   * LCSC numbers of real parts the block is built around. They are fetched
   * (symbol, footprint, part data) before build() runs and passed in by number.
   */
  imports?: string[];
  build(d: Project, sheetId: string, x: number, y: number, params: Record<string, string>, parts: Record<string, CadPart>): BlockResult;
}

/** Raised when a block cannot be built as asked; the message goes back to the model. */
export class BlockError extends Error {}

/** Small helper bound to one block instance: place parts relative to the block origin and name nets. */
function builder(d: Project, sheetId: string, ox: number, oy: number) {
  const refs: string[] = [];
  let maxX = 0, maxY = 0;
  return {
    refs,
    size: () => ({ width: maxX, height: maxY }),
    add(symbolId: string, dx: number, dy: number, o: { value?: string; footprint?: string; rot?: Rot; part?: CadPart['part'] } = {}): SchComponent {
      const c = addComponent(d, sheetId, { symbolId, x: ox + dx, y: oy + dy, value: o.value, footprintId: o.footprint, rot: o.rot, part: o.part });
      refs.push(c.ref);
      maxX = Math.max(maxX, dx + 20);
      maxY = Math.max(maxY, dy + 14);
      return c;
    },
    net(c: SchComponent, pin: string, name: string): void {
      connectPinToNet(d, sheetId, c.id, pin, name);
    },
    /** Two-pin part between two nets (pin 1 -> a, pin 2 -> b). */
    two(symbolId: string, dx: number, dy: number, value: string, footprint: string, a: string, b: string): SchComponent {
      const c = this.add(symbolId, dx, dy, { value, footprint });
      this.net(c, '1', a);
      this.net(c, '2', b);
      return c;
    },
    grow(w: number, h: number): void {
      maxX = Math.max(maxX, w);
      maxY = Math.max(maxY, h);
    },
    /** Place an imported supplier part, checking that its pins are the ones this block was verified against. */
    addImported(cad: CadPart, dx: number, dy: number, expect: Record<string, RegExp>): SchComponent {
      for (const [number, name] of Object.entries(expect)) {
        const pin = cad.symbol.pins.find((p) => p.number === number);
        if (!pin || !name.test(pin.name)) {
          throw new BlockError(`The supplier's symbol for ${cad.part.mpn ?? cad.symbol.name} does not match the pinout this block was verified against (pin ${number} is "${pin?.name ?? 'missing'}"). Build this circuit by hand instead, reading the pins with get_pins.`);
        }
      }
      d.symbols[cad.symbol.id] = cad.symbol;
      d.footprints[cad.footprint.id] = cad.footprint;
      return this.add(cad.symbol.id, dx, dy, { value: cad.part.mpn ?? cad.symbol.defaultValue, footprint: cad.footprint.id, part: cad.part });
    },
    /** Mark a pin as deliberately unconnected. */
    noConnect(c: SchComponent, pin: string): void {
      const p = componentPins(d, c).find((x) => x.pin.number === pin);
      const sheet = d.sheets.find((s) => s.id === sheetId) ?? d.sheets[0];
      if (p) sheet.noConnects.push({ id: uid('n'), x: p.x, y: p.y });
    },
  };
}

const P = 2.54;

// ------------------------------------------------------------- RP2040 core

const RP2040_IOVDD = ['1', '10', '22', '33', '42', '49'];

const rp2040Minimal: BlockDef = {
  id: 'rp2040_minimal',
  title: 'RP2040 minimal system',
  description:
    'RP2040 with everything it needs to boot and run: QSPI flash, 12 MHz crystal with load capacitors, decoupling on every supply pin, the 1.1 V core rail from the internal regulator, USB series resistors, BOOTSEL and RESET buttons and an SWD header. Needs a 3.3 V supply on the +3V3 net. GPIOs are left free.',
  params: [
    { name: 'flash', description: 'Flash part value (any W25Q-pinout SOIC-8 QSPI flash)', default: 'W25Q16JVSSIQ' },
    { name: 'supply_net', description: 'Name of the 3.3 V supply net', default: '+3V3' },
  ],
  build(d, sheetId, x, y, params) {
    const b = builder(d, sheetId, x, y);
    const V33 = params.supply_net || '+3V3';
    const V11 = '+1V1';
    const GND = 'GND';

    // Row of decoupling capacitors along the top.
    let cx = 0;
    const cap = (value: string, net: string) => {
      b.two('C', cx, 4 * P, value, 'C_0402', net, GND);
      cx += 6 * P;
    };
    for (let i = 0; i < RP2040_IOVDD.length; i++) cap('100n', V33); // one per IOVDD pin
    cap('100n', V33); // USB_VDD
    cap('100n', V33); // ADC_AVDD
    cap('1u', V33); // VREG_VIN
    cap('100n', V11); // DVDD
    cap('100n', V11); // DVDD
    cap('1u', V11); // VREG_VOUT

    // The microcontroller.
    const u = b.add('RP2040', 60 * P, 36 * P);
    for (const pin of RP2040_IOVDD) b.net(u, pin, V33);
    b.net(u, '48', V33); // USB_VDD
    b.net(u, '43', V33); // ADC_AVDD
    b.net(u, '44', V33); // VREG_VIN
    b.net(u, '45', V11); // VREG_VOUT feeds the core
    b.net(u, '23', V11); // DVDD
    b.net(u, '50', V11); // DVDD
    b.net(u, '57', GND); // exposed pad
    b.net(u, '19', GND); // TESTEN must be tied low
    b.net(u, '20', 'XIN');
    b.net(u, '21', 'XOUT');
    b.net(u, '26', 'RUN');
    b.net(u, '24', 'SWCLK');
    b.net(u, '25', 'SWDIO');
    b.net(u, '47', 'USB_DP');
    b.net(u, '46', 'USB_DM');
    b.net(u, '56', 'QSPI_SS');
    b.net(u, '52', 'QSPI_SCLK');
    b.net(u, '53', 'QSPI_SD0');
    b.net(u, '55', 'QSPI_SD1');
    b.net(u, '54', 'QSPI_SD2');
    b.net(u, '51', 'QSPI_SD3');

    // QSPI flash and its decoupling capacitor.
    const col = 0;
    const flash = b.add('W25Q_Flash', col + 6 * P, 18 * P, { value: params.flash || 'W25Q16JVSSIQ' });
    b.net(flash, '1', 'QSPI_SS');
    b.net(flash, '6', 'QSPI_SCLK');
    b.net(flash, '5', 'QSPI_SD0');
    b.net(flash, '2', 'QSPI_SD1');
    b.net(flash, '3', 'QSPI_SD2');
    b.net(flash, '7', 'QSPI_SD3');
    b.net(flash, '8', V33);
    b.net(flash, '4', GND);
    b.two('C', col + 18 * P, 18 * P, '100n', 'C_0402', V33, GND);

    // BOOTSEL: pulling QSPI_SS low through 1k at reset enters the USB bootloader.
    b.two('R', col + 26 * P, 18 * P, '10k', 'R_0402', V33, 'QSPI_SS');
    b.two('R', col + 34 * P, 18 * P, '1k', 'R_0402', 'QSPI_SS', 'BOOTSEL');
    const boot = b.add('SW_Push', col + 6 * P, 30 * P, { value: 'BOOTSEL' });
    b.net(boot, '1', 'BOOTSEL');
    b.net(boot, '2', GND);
    const reset = b.add('SW_Push', col + 22 * P, 30 * P, { value: 'RESET' });
    b.net(reset, '1', 'RUN');
    b.net(reset, '2', GND);

    // 12 MHz crystal: 15 pF load capacitors, 1k in series with XOUT to limit drive.
    const y1 = b.add('Crystal_GND24', col + 6 * P, 42 * P, { value: '12MHz' });
    b.net(y1, '1', 'XIN');
    b.net(y1, '3', 'XTAL_R');
    b.net(y1, '2', GND);
    b.net(y1, '4', GND);
    b.two('C', col + 20 * P, 42 * P, '15p', 'C_0402', 'XIN', GND);
    b.two('C', col + 28 * P, 42 * P, '15p', 'C_0402', 'XTAL_R', GND);
    b.two('R', col + 36 * P, 42 * P, '1k', 'R_0402', 'XOUT', 'XTAL_R');

    // USB series termination, placed close to the chip on the board.
    b.two('R', col + 6 * P, 54 * P, '27', 'R_0402', 'USB_DP', 'USB_D+');
    b.two('R', col + 14 * P, 54 * P, '27', 'R_0402', 'USB_DM', 'USB_D-');

    // SWD debug header: SWCLK, GND, SWDIO.
    const j = b.add('Conn_01x03', col + 28 * P, 54 * P, { value: 'SWD' });
    b.net(j, '1', 'SWCLK');
    b.net(j, '2', GND);
    b.net(j, '3', 'SWDIO');

    b.grow(84 * P, 70 * P);
    return {
      refs: b.refs,
      nets: {
        supply_3v3: V33, core_1v1: V11, ground: GND, usb_d_plus: 'USB_D+', usb_d_minus: 'USB_D-',
        run: 'RUN', swclk: 'SWCLK', swdio: 'SWDIO',
      },
      notes: [
        `Feed ${V33} with 3.3 V (for example with the ldo_3v3 block) and connect USB_D+ / USB_D- to the USB connector's data pins.`,
        'GPIO0-GPIO29 are unconnected: wire them to your own circuit or mark unused ones with no-connect flags.',
        'On the board, keep each 100 nF capacitor next to its supply pin, the crystal and its capacitors close to XIN / XOUT, and the 27 ohm resistors close to the chip.',
        'Check the crystal load capacitors against the datasheet of the crystal you buy; 15 pF suits the ABM8-272-T3 used in the Raspberry Pi reference design.',
      ],
      ...b.size(),
    };
  },
};

// ---------------------------------------------------------------- regulators

const ldoAms1117: BlockDef = {
  id: 'ldo_ams1117',
  title: 'AMS1117 linear regulator (SOT-223, up to 1 A)',
  description:
    'Fixed-output AMS1117 with its input and output capacitors. Dropout is about 1.1 V at full load, so the input must be at least 1.3 V above the output (5 V in for 3.3 V out is the usual case). Dissipates (Vin - Vout) x I as heat.',
  params: [
    { name: 'vout', description: 'Output voltage: 1.2, 1.5, 1.8, 2.5, 3.3 or 5.0', default: '3.3' },
    { name: 'in_net', description: 'Input supply net', default: '+5V' },
    { name: 'out_net', description: 'Output net', default: '+3V3' },
  ],
  build(d, sheetId, x, y, params) {
    const b = builder(d, sheetId, x, y);
    const vout = params.vout || '3.3';
    const vin = params.in_net || '+5V';
    const out = params.out_net || '+3V3';
    b.two('C', 0, 6 * P, '10u', 'C_0805', vin, 'GND');
    const u = b.add('Regulator_SOT223', 12 * P, 6 * P, { value: `AMS1117-${vout}` });
    b.net(u, '3', vin);
    b.net(u, '2', out);
    b.net(u, '1', 'GND');
    b.two('C', 24 * P, 6 * P, '22u', 'C_0805', out, 'GND');
    b.grow(34 * P, 16 * P);
    return {
      refs: b.refs,
      nets: { input: vin, output: out, ground: 'GND' },
      notes: [
        'The AMS1117 needs at least 22 uF on its output to stay stable; do not reduce it.',
        'The SOT-223 tab is the output, not ground: give it copper area for cooling but keep it on the output net.',
      ],
      ...b.size(),
    };
  },
};

const ldoSot235: BlockDef = {
  id: 'ldo_sot23_5',
  title: 'Small LDO regulator (SOT-23-5, up to 600 mA)',
  description:
    'AP2112K-style low-dropout regulator (pinout VIN, GND, EN, NC, VOUT; also fits ME6211, RT9013, MIC5219) with 1 uF input and output capacitors and enable tied to the input. Dropout is about 0.25 V, so it works from a single Li-ion cell or 5 V.',
  params: [
    { name: 'part', description: 'Regulator part number including the voltage', default: 'AP2112K-3.3' },
    { name: 'in_net', description: 'Input supply net', default: '+5V' },
    { name: 'out_net', description: 'Output net', default: '+3V3' },
  ],
  build(d, sheetId, x, y, params) {
    const b = builder(d, sheetId, x, y);
    const vin = params.in_net || '+5V';
    const out = params.out_net || '+3V3';
    b.two('C', 0, 6 * P, '1u', 'C_0603', vin, 'GND');
    const u = b.add('Regulator_SOT23-5', 12 * P, 6 * P, { value: params.part || 'AP2112K-3.3' });
    b.net(u, '1', vin);
    b.net(u, '3', vin); // EN high = on
    b.net(u, '2', 'GND');
    b.net(u, '5', out);
    b.two('C', 26 * P, 6 * P, '1u', 'C_0603', out, 'GND');
    b.grow(36 * P, 16 * P);
    return {
      refs: b.refs,
      nets: { input: vin, output: out, ground: 'GND' },
      notes: ['Pin 4 is not connected. Enable is tied to the input, so the regulator is always on.'],
      ...b.size(),
    };
  },
};

// ------------------------------------------------------------------- misc

const E24 = [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1];
const E12 = E24.filter((_, i) => i % 2 === 0);
const E96 = Array.from({ length: 96 }, (_, i) => Math.round(Math.pow(10, i / 96) * 100) / 100);
export const SERIES: Record<string, number[]> = { E12, E24, E96 };

/** Nearest preferred value at or around `value`, with its neighbours. */
export function nearestStandard(value: number, series = 'E24'): { nearest: number; below: number; above: number } {
  const base = SERIES[series] ?? E24;
  if (!(value > 0)) return { nearest: 0, below: 0, above: 0 };
  const decade = Math.pow(10, Math.floor(Math.log10(value)));
  const all = [...base.map((v) => v * decade * 0.1), ...base.map((v) => v * decade), ...base.map((v) => v * decade * 10)].map((v) => Number(v.toPrecision(4)));
  let nearest = all[0], below = all[0], above = all[all.length - 1];
  for (const v of all) {
    if (Math.abs(v - value) < Math.abs(nearest - value)) nearest = v;
    if (v <= value * (1 + 1e-9)) below = v;
  }
  for (let i = all.length - 1; i >= 0; i--) if (all[i] >= value * (1 - 1e-9)) above = all[i];
  return { nearest, below, above };
}

/** Resistance as a schematic value: 4700 -> "4.7k". */
export function formatOhms(r: number): string {
  if (r >= 1e6) return `${Number((r / 1e6).toPrecision(3))}M`;
  if (r >= 1e3) return `${Number((r / 1e3).toPrecision(3))}k`;
  return `${Number(r.toPrecision(3))}`;
}

const LED_VF: Record<string, number> = { red: 2.0, orange: 2.0, yellow: 2.1, green: 2.2, blue: 3.0, white: 3.0 };

const ledIndicator: BlockDef = {
  id: 'led_indicator',
  title: 'Indicator LED with series resistor',
  description: 'An LED from a net to ground with a resistor sized for the requested current. Use it for power or status lights.',
  params: [
    { name: 'from_net', description: 'Net that drives the LED (a supply rail or a GPIO net)', default: '+3V3' },
    { name: 'voltage', description: 'Voltage of that net when on', default: '3.3' },
    { name: 'color', description: 'red, orange, yellow, green, blue or white', default: 'green' },
    { name: 'current_ma', description: 'LED current in mA', default: '2' },
  ],
  build(d, sheetId, x, y, params) {
    const b = builder(d, sheetId, x, y);
    const from = params.from_net || '+3V3';
    const v = Number(params.voltage) || 3.3;
    const color = (params.color || 'green').toLowerCase();
    const vf = LED_VF[color] ?? 2.1;
    const ma = Math.max(0.1, Number(params.current_ma) || 2);
    const notes: string[] = [];
    let r = 1000;
    if (v <= vf + 0.1) notes.push(`${v} V is too low to light a ${color} LED (it needs about ${vf} V). The resistor value is a placeholder.`);
    else r = nearestStandard(((v - vf) / ma) * 1000, 'E24').nearest;
    const res = b.add('R', 0, 6 * P, { value: formatOhms(r), footprint: 'R_0603' });
    // Named after the resistor so two indicator blocks never share this net.
    const mid = `${res.ref}_LED`;
    b.net(res, '1', from);
    b.net(res, '2', mid);
    const led = b.add('LED', 10 * P, 6 * P, { value: color[0].toUpperCase() + color.slice(1), footprint: 'LED_0603', rot: 90 });
    b.net(led, '2', mid); // anode
    b.net(led, '1', 'GND'); // cathode
    if (v > vf + 0.1) notes.push(`${formatOhms(r)} ohm gives about ${(((v - vf) / r) * 1000).toFixed(1)} mA through a ${color} LED (Vf ~${vf} V).`);
    b.grow(20 * P, 16 * P);
    return { refs: b.refs, nets: { input: from, ground: 'GND' }, notes, ...b.size() };
  },
};

// ---------------------------------------------------------- buck converter

/** Standard inductor values (E6 plus the common 15 and 22 steps), in microhenries. */
const INDUCTORS_UH = [1, 1.5, 2.2, 3.3, 4.7, 6.8, 8.2, 10, 15, 22, 33, 47, 68, 100];
const TPS54202 = 'C191884';
const TPS54202_VREF = 0.596;
const TPS54202_FSW = 500e3;

/** Voltage rating to buy for a ceramic capacitor on a rail: they lose capacitance near their rating, so leave margin. */
const capRating = (v: number, margin = 1.5): number => [6.3, 10, 16, 25, 35, 50, 63, 100].find((r) => r >= v * margin) ?? 100;

const railName = (v: number): string => {
  const [whole, frac] = String(Number(v.toFixed(2))).split('.');
  return frac ? `+${whole}V${frac}` : `+${whole}V`;
};

/** The feedback divider and inductor for a TPS54202 design, exported so the arithmetic can be tested. */
export function tps54202Design(vinMax: number, vout: number, iout: number): { rTop: number; rBottom: number; voutActual: number; inductorUh: number; ripple: number; peak: number } {
  const rTop = 100_000;
  // Vout = Vref * (1 + Rtop / Rbottom)
  const rBottom = nearestStandard(rTop / (vout / TPS54202_VREF - 1), 'E96').nearest;
  const voutActual = TPS54202_VREF * (1 + rTop / rBottom);
  // Datasheet inductor equation with a ripple factor of 0.3, sized for the highest input voltage.
  const lMin = (vout * (vinMax - vout)) / (vinMax * 0.3 * iout * TPS54202_FSW);
  const inductorUh = INDUCTORS_UH.find((v) => v * 1e-6 >= lMin * 0.98) ?? 100;
  const ripple = (vout * (vinMax - vout)) / (vinMax * inductorUh * 1e-6 * TPS54202_FSW);
  return { rTop, rBottom, voutActual, inductorUh, ripple, peak: iout + ripple / 2 };
}

const buckTps54202: BlockDef = {
  id: 'buck_tps54202',
  title: 'Step-down (buck) converter, TPS54202, up to 2 A',
  description:
    'Efficient switching regulator for dropping 6-28 V to a lower voltage (for example 12 V or 24 V to 5 V or 3.3 V) at up to 2 A. Built around the TI TPS54202 (SOT-23-6, 500 kHz, imported from the supplier with its real footprint), following the datasheet reference circuit: feedback divider and inductor are calculated for the requested voltages. The inductor is placed without a footprint because power inductors differ in size: pick a real one afterwards.',
  params: [
    { name: 'vin_max', description: 'Highest input voltage in volts (up to 28)', default: '12' },
    { name: 'vout', description: 'Output voltage in volts (0.8 to 22)', default: '5' },
    { name: 'iout', description: 'Maximum load current in amps (up to 2)', default: '1.5' },
    { name: 'in_net', description: 'Input supply net', default: 'VIN' },
    { name: 'out_net', description: 'Output net; leave empty for a name made from the voltage, such as +5V', default: '' },
  ],
  imports: [TPS54202],
  build(d, sheetId, x, y, params, parts) {
    const vin = Number(params.vin_max), vout = Number(params.vout), iout = Number(params.iout);
    if (!(vin > 0) || !(vout > 0) || !(iout > 0)) throw new BlockError('vin_max, vout and iout must be positive numbers.');
    if (vin > 28) throw new BlockError('The TPS54202 is rated for at most 28 V input. Use a regulator with a higher rating for this supply.');
    if (iout > 2) throw new BlockError('The TPS54202 delivers at most 2 A. Use a larger regulator for this load.');
    if (vout < 0.8 || vout > 22) throw new BlockError('Choose an output between 0.8 V and 22 V.');
    if (vin < Math.max(4.5, vout + 1.5)) throw new BlockError(`The input must be at least ${Math.max(4.5, vout + 1.5).toFixed(1)} V for a ${vout} V output: a buck converter can only step down, and this one needs 4.5 V to run.`);
    const des = tps54202Design(vin, vout, iout);
    const b = builder(d, sheetId, x, y);
    const VIN = params.in_net || 'VIN';
    const OUT = params.out_net || railName(vout);
    const GND = 'GND';
    const rating = capRating;

    b.two('C', 0, 8 * P, `10u ${rating(vin)}V`, 'C_1206', VIN, GND);
    b.two('C', 8 * P, 8 * P, `100n ${rating(vin)}V`, 'C_0603', VIN, GND);
    const u = b.addImported(parts[TPS54202], 24 * P, 8 * P, { '1': /GND/i, '2': /SW/i, '3': /VIN/i, '4': /FB/i, '5': /EN/i, '6': /BOOT|BST/i });
    const SW = `${u.ref}_SW`, BOOT = `${u.ref}_BOOT`, FB = `${u.ref}_FB`;
    b.net(u, '3', VIN);
    b.net(u, '1', GND);
    b.net(u, '2', SW);
    b.net(u, '6', BOOT);
    b.net(u, '4', FB);
    b.noConnect(u, '5'); // EN floats high: the regulator is on whenever the input is present
    b.two('C', 40 * P, 8 * P, '100n', 'C_0603', BOOT, SW);
    // Footprint left open on purpose: see the notes.
    const l = b.add('L', 50 * P, 8 * P, { value: `${des.inductorUh}u`, footprint: '' });
    b.net(l, '1', SW);
    b.net(l, '2', OUT);
    b.two('C', 60 * P, 8 * P, `22u ${rating(vout)}V`, 'C_1206', OUT, GND);
    b.two('C', 68 * P, 8 * P, `22u ${rating(vout)}V`, 'C_1206', OUT, GND);
    b.two('R', 0, 22 * P, formatOhms(des.rTop), 'R_0603', OUT, FB);
    b.two('R', 8 * P, 22 * P, formatOhms(des.rBottom), 'R_0603', FB, GND);
    b.two('C', 16 * P, 22 * P, '75p', 'C_0603', OUT, FB);
    b.grow(78 * P, 32 * P);
    const sat = Math.max(3, Math.ceil(des.peak * 1.3 * 10) / 10);
    return {
      refs: b.refs,
      nets: { input: VIN, output: OUT, ground: GND, switch_node: SW },
      notes: [
        `Output is ${des.voutActual.toFixed(3)} V with ${formatOhms(des.rTop)} / ${formatOhms(des.rBottom)} (1% resistors) from the 0.596 V reference.`,
        `${l.ref} (${des.inductorUh} uH) has no footprint yet. Choose a shielded power inductor rated for at least ${sat} A saturation current (ripple is about ${des.ripple.toFixed(2)} A, peak about ${des.peak.toFixed(2)} A) in the Parts tab and place or assign it; its size sets the footprint.`,
        `Capacitor values include the voltage rating to buy: at least ${rating(vin)} V on the input and ${rating(vout)} V on the output, X5R or X7R ceramic.`,
        'EN is left unconnected, which turns the regulator on whenever input power is present. Add a divider from the input to EN only if you need an undervoltage lockout.',
        'Layout matters for a switching regulator: the 10 uF input capacitor belongs right at the VIN and GND pins, the switch node (SW, inductor, boot capacitor) must be small, the feedback trace away from the inductor, and the ground pin on a solid ground plane. Automatic layout does this and the board check warns where it is not so; keep to it when moving these parts by hand.',
        'Check the result against the TPS54202 datasheet before ordering, including the thermal limit at your input voltage and load.',
      ],
      ...b.size(),
    };
  },
};

// ------------------------------------------------------------ USB-C input

const USB_C = 'C165948';

const usbCPower: BlockDef = {
  id: 'usb_c_power',
  title: 'USB-C connector for 5 V power, with or without USB 2.0 data',
  description:
    'A 16-pin USB Type-C receptacle (TYPE-C-31-M-12, imported from the supplier with its real footprint) wired as a device: 5.1 k pull-downs on CC1 and CC2 so a USB-C source supplies 5 V, shield to ground. With data, both D+ and both D- contacts are joined so the plug works either way up; with data set to "no" the connector is power only and the data contacts are left open. Gives 5 V at up to the default USB current; it does not negotiate higher voltages. Can be placed more than once: give each connector its own vbus_net.',
  params: [
    { name: 'vbus_net', description: 'Net for the 5 V from the connector', default: 'VBUS' },
    { name: 'data', description: '"yes" to bring out USB D+ / D-, "no" for a power-only connector', default: 'yes' },
    { name: 'dp_net', description: 'Net for USB D+ (ignored when data is "no")', default: 'USB_D+' },
    { name: 'dm_net', description: 'Net for USB D- (ignored when data is "no")', default: 'USB_D-' },
  ],
  imports: [USB_C],
  build(d, sheetId, x, y, params, parts) {
    const b = builder(d, sheetId, x, y);
    const VBUS = params.vbus_net || 'VBUS';
    const data = !/^(no|false|0|off|none)$/i.test((params.data || 'yes').trim());
    const DP = params.dp_net || 'USB_D+';
    const DM = params.dm_net || 'USB_D-';
    const j = b.addImported(parts[USB_C], 14 * P, 20 * P, {
      A1B12: /GND/i, B1A12: /GND/i, A4B9: /VBUS/i, B4A9: /VBUS/i, A5: /CC1/i, B5: /CC2/i,
      A6: /DP|D\+/i, B6: /DP|D\+/i, A7: /DN|DM|D-/i, B7: /DN|DM|D-/i, A8: /SBU/i, B8: /SBU/i,
    });
    // Named after the connector, so a second connector gets its own pair of CC nets.
    const CC1 = `${j.ref}_CC1`, CC2 = `${j.ref}_CC2`;
    for (const pin of ['A4B9', 'B4A9']) b.net(j, pin, VBUS);
    for (const pin of ['A1B12', 'B1A12']) b.net(j, pin, 'GND');
    if (data) {
      b.net(j, 'A6', DP);
      b.net(j, 'B6', DP);
      b.net(j, 'A7', DM);
      b.net(j, 'B7', DM);
    } else {
      for (const pin of ['A6', 'B6', 'A7', 'B7']) b.noConnect(j, pin);
    }
    b.net(j, 'A5', CC1);
    b.net(j, 'B5', CC2);
    b.noConnect(j, 'A8');
    b.noConnect(j, 'B8');
    // Shell / mounting legs to ground.
    for (const pin of parts[USB_C].symbol.pins) if (/^(EH|SH|SHELL|SHIELD)/i.test(pin.name)) b.net(j, pin.number, 'GND');
    b.two('R', 36 * P, 14 * P, '5.1k', 'R_0603', CC1, 'GND');
    b.two('R', 44 * P, 14 * P, '5.1k', 'R_0603', CC2, 'GND');
    b.grow(54 * P, 40 * P);
    return {
      refs: b.refs,
      nets: { vbus_5v: VBUS, ...(data ? { usb_d_plus: DP, usb_d_minus: DM } : {}), ground: 'GND' },
      notes: [
        data
          ? `${VBUS} carries 5 V straight from the cable. Add a fuse or polyfuse and, if the board connects to anything else, protection for the data lines (an ESD diode array close to the connector).`
          : `${VBUS} carries 5 V straight from the cable. ${j.ref} is power only: its data contacts are not connected, so a computer will not see a device on this port.`,
        'The two 5.1 k resistors are what make a USB-C charger or port switch its 5 V on; without them a C-to-C cable supplies nothing. They ask for 5 V only, and the source decides how much current it offers (0.5 A to 3 A).',
        ...(data ? ['Route D+ and D- as a pair of equal length, side by side, away from the switching regulator.'] : []),
        'The connector has slotted mounting legs: check the drill file preview from your manufacturer shows them as slots.',
      ],
      ...b.size(),
    };
  },
};

// ------------------------------------------- priority power multiplexer
//
// TI TPS2121 (VQFN-HR-12), datasheet SLVSEA3F. Pinout checked against the
// datasheet pin table and the supplier symbol: 1 OUT, 2 IN2, 3 CP2, 4 OV2,
// 5 OV1, 6 PR1, 7 IN1, 8 OUT, 9 ST, 10 ILM, 11 SS, 12 GND.
//
// The circuit is the datasheet's "Automatic Switchover with Priority (XCOMP)"
// (section 10.3): PR1 is a divider from IN1, CP2 a divider from IN2. IN1 feeds
// the output while PR1 > CP2; CP2 above the 1.06 V reference also turns on the
// 5 us fast switchover.

const TPS2121 = 'C485916';
/** Internal reference the OV, PR1 and CP2 comparators use (typical; 1.01 to 1.10 V over temperature). */
const TPS2121_VREF = 1.06;
/** CP2 voltage at nominal input, as on TI's evaluation board: well above the reference so fast switchover stays on when the backup sags. */
const TPS2121_VCP2 = 1.65;
/** Fast switchover time, typical. */
const TPS2121_TSW = 5e-6;
const BULK_UF = [47, 100, 150, 220, 330, 470, 680, 1000];

export interface Tps2121Design {
  /** CP2 divider from IN2. */
  rCp2Top: number;
  /** PR1 divider from IN1. */
  rPr1Top: number;
  rBottom: number;
  vCp2: number;
  /** IN1 voltage (with IN2 at nominal) below which the output moves to IN2. */
  switchBelow: number;
  /** The same threshold as a fraction of the voltage on IN2: what the comparator actually sees. */
  switchRatio: number;
  /** IN2 voltage below which fast switchover is no longer guaranteed (CP2 under the reference). */
  fastAboveVin2: number;
  rIlm: number;
  /** Typical current limit in amps; the datasheet tolerance is about +/-0.5 A. */
  limit: number;
  rOv1Top: number;
  rOv2Top: number;
  ov1: number;
  ov2: number;
  /** Highest input voltage that keeps the PR1 / CP2 sense pins inside their 5.5 V operating range. */
  senseMaxVin: number;
  bulkUf: number;
  cssNf: number;
  /** Output slew rate in V/s set by the soft-start capacitor (datasheet table 9-1). */
  slewRate: number;
  inrush: number;
  /** Extra output dip during the 5 us switchover, in volts, at the full load current. */
  dip: number;
}

/** Component values for a TPS2121 priority switch, exported so the arithmetic can be tested against the datasheet. */
export function tps2121Design(o: { vin1: number; vin2: number; switchBelow: number; load: number; rBottom?: number }): Tps2121Design {
  const rBottom = o.rBottom ?? 10_000;
  const e96 = (v: number): number => nearestStandard(v, 'E96').nearest;
  const top = (vin: number, vpin: number): number => e96(rBottom * (vin / vpin - 1));
  const ratio = (rTop: number): number => rBottom / (rBottom + rTop);

  const rCp2Top = top(o.vin2, TPS2121_VCP2);
  const vCp2 = o.vin2 * ratio(rCp2Top);
  // The output leaves IN1 when PR1 falls to CP2.
  const rPr1Top = top(o.switchBelow, vCp2);
  const switchBelow = vCp2 / ratio(rPr1Top);

  // Datasheet equation 2: ILM = 65.2 / RILM^0.861, RILM in kilohms, 18 k to 100 k.
  // The limit is +/-0.5 A, so aim half an amp above the load to never clip it.
  const wanted = Math.min(4.5, Math.max(1.5, o.load + 0.5));
  const rIlm = e96(Math.pow(65.2 / wanted, 1 / 0.861) * 1000);
  const limit = 65.2 / Math.pow(rIlm / 1000, 0.861);

  // Each input is cut off about 20 % above nominal (the datasheet example uses 6.08 V for 5 V and 3.96 V for 3.3 V).
  const rOv1Top = top(o.vin1 * 1.2, TPS2121_VREF);
  const rOv2Top = top(o.vin2 * 1.2, TPS2121_VREF);

  // Datasheet equation 4: Vdip = tSW * Iout / Cout. 100 uF per amp keeps it near 50 mV.
  const need = o.load * 100;
  const bulkUf = BULK_UF.find((c) => c >= need * 0.9) ?? BULK_UF[BULK_UF.length - 1];
  const cOut = (bulkUf + 22) * 1e-6;
  // Table 9-1: 100 nF gives about 800 V/s, 1 uF about 90 V/s. Inrush = slew rate * Cout.
  const cssNf = 800 * cOut > 0.5 ? 1000 : 100;
  const slewRate = cssNf === 100 ? 800 : 90;

  return {
    rCp2Top, rPr1Top, rBottom, vCp2, switchBelow,
    switchRatio: ratio(rCp2Top) / ratio(rPr1Top),
    fastAboveVin2: 1.1 / ratio(rCp2Top),
    rIlm, limit, rOv1Top, rOv2Top,
    ov1: TPS2121_VREF / ratio(rOv1Top),
    ov2: TPS2121_VREF / ratio(rOv2Top),
    senseMaxVin: 5.5 / Math.max(ratio(rPr1Top), ratio(rCp2Top)),
    bulkUf, cssNf, slewRate,
    inrush: slewRate * cOut,
    dip: (TPS2121_TSW * o.load) / cOut,
  };
}

const powerMuxTps2121: BlockDef = {
  id: 'power_mux_tps2121',
  title: 'Automatic switch between two supplies with priority (TPS2121, up to 4 A)',
  description:
    'Feeds one output from two supplies, for backup or redundant power. Input 1 has priority; when it drops out the output moves to input 2 in about 5 microseconds and moves back when input 1 returns, so the load keeps running. Built around the TI TPS2121 power multiplexer (imported from the supplier with its real footprint) wired as the datasheet\'s priority circuit: it blocks current flowing back into either supply, limits the output current, limits inrush, and cuts off an input that rises about 20 % above its nominal voltage. Works with supplies of 2.8 V to 22 V, equal or different. Both supplies must share ground.',
  params: [
    { name: 'vin1', description: 'Nominal voltage of input 1, the preferred supply, in volts (2.8 to 22)', default: '5' },
    { name: 'vin2', description: 'Nominal voltage of input 2, the backup supply, in volts (2.8 to 22)', default: '5' },
    { name: 'load_current', description: 'Largest current the load draws, in amps (up to 4)', default: '2' },
    { name: 'switch_below', description: 'Input 1 voltage below which the backup takes over; leave empty for 85 % of vin1', default: '' },
    { name: 'in1_net', description: 'Net of the preferred supply', default: 'VIN1' },
    { name: 'in2_net', description: 'Net of the backup supply', default: 'VIN2' },
    { name: 'out_net', description: 'Output net', default: 'VOUT' },
    { name: 'overvoltage', description: '"yes" to cut off an input that rises about 20 % above nominal, "no" to leave that out', default: 'yes' },
    { name: 'status_led', description: '"yes" for an LED that lights while the output runs from the backup (only for supplies up to 5.5 V), "no" to leave it out', default: 'yes' },
  ],
  imports: [TPS2121],
  build(d, sheetId, x, y, params, parts) {
    const vin1 = Number(params.vin1), vin2 = Number(params.vin2), load = Number(params.load_current);
    if (!(vin1 > 0) || !(vin2 > 0) || !(load > 0)) throw new BlockError('vin1, vin2 and load_current must be positive numbers.');
    if (Math.min(vin1, vin2) < 2.8 || Math.max(vin1, vin2) > 22) throw new BlockError('The TPS2121 works from 2.8 V to 22 V on each input. Use a different part for supplies outside that range.');
    if (load > 4) throw new BlockError('The TPS2121 carries at most 4.5 A and its current limit has a tolerance of half an amp, so this block is for loads up to 4 A. Use a larger power multiplexer or ideal-diode controllers with external MOSFETs for more.');
    const sw = params.switch_below.trim() ? Number(params.switch_below) : Number((vin1 * 0.85).toFixed(2));
    const swMin = Math.max(2.9, vin1 * 0.32), swMax = vin1 * 0.95;
    if (!(sw >= swMin && sw <= swMax)) throw new BlockError(`switch_below must be between ${swMin.toFixed(2)} V and ${swMax.toFixed(2)} V for a ${vin1} V supply on input 1: high enough for the chip to sense, and far enough under the normal voltage that load dips do not trigger it.`);
    const yes = (v: string): boolean => !/^(no|false|0|off|none)$/i.test((v || 'yes').trim());
    const ovp = yes(params.overvoltage);
    const vmax = Math.max(vin1, vin2);
    const led = yes(params.status_led) && vmax <= 5.5;
    const des = tps2121Design({ vin1, vin2, switchBelow: sw, load });

    const b = builder(d, sheetId, x, y);
    const IN1 = params.in1_net || 'VIN1', IN2 = params.in2_net || 'VIN2', OUT = params.out_net || 'VOUT', GND = 'GND';
    // Hot-plugging a cable rings the input above its nominal voltage, so the input capacitors get more margin.
    const vIn = (v: number) => capRating(v, 2), vOut = capRating(vmax, 1.5);

    // Row 1: input 1 bypass, the multiplexer, output capacitors.
    b.two('C', 0, 8 * P, `10u ${vIn(vin1)}V`, 'C_0805', IN1, GND);
    b.two('C', 8 * P, 8 * P, `100n ${vIn(vin1)}V`, 'C_0603', IN1, GND);
    const u = b.addImported(parts[TPS2121], 26 * P, 8 * P, {
      '1': /^OUT/i, '2': /^IN2/i, '3': /^CP2/i, '4': /^OV2/i, '5': /^OV1/i, '6': /^PR[1I]/i,
      '7': /^IN1/i, '8': /^OUT/i, '9': /^ST/i, '10': /^ILI?M/i, '11': /^SS/i, '12': /^GND/i,
    });
    const net = (name: string): string => `${u.ref}_${name}`;
    b.net(u, '7', IN1);
    b.net(u, '2', IN2);
    b.net(u, '1', OUT);
    b.net(u, '8', OUT);
    b.net(u, '12', GND);
    b.net(u, '6', net('PR1'));
    b.net(u, '3', net('CP2'));
    b.net(u, '10', net('ILM'));
    b.net(u, '11', net('SS'));
    b.net(u, '5', ovp ? net('OV1') : GND);
    b.net(u, '4', ovp ? net('OV2') : GND);
    b.net(u, '9', led ? net('ST') : GND);
    b.two('C', 44 * P, 8 * P, `100n ${vOut}V`, 'C_0603', OUT, GND);
    b.two('C', 52 * P, 8 * P, `22u ${vOut}V`, 'C_0805', OUT, GND);
    const bulkFp = des.bulkUf <= 220 ? 'CP_Radial_D6.3_P2.5' : des.bulkUf <= 470 ? 'CP_Radial_D8_P3.5' : 'CP_Radial_D10_P5';
    const bulk = b.add('CP', 60 * P, 8 * P, { value: `${des.bulkUf}u ${vOut}V`, footprint: bulkFp });
    b.net(bulk, '1', OUT); // +
    b.net(bulk, '2', GND);

    // Row 2: the sense dividers, current limit and soft start.
    const r = (dx: number, ohms: number, a: string, c: string) => b.two('R', dx, 24 * P, formatOhms(ohms), 'R_0603', a, c);
    r(0, des.rPr1Top, IN1, net('PR1'));
    r(8 * P, des.rBottom, net('PR1'), GND);
    r(16 * P, des.rCp2Top, IN2, net('CP2'));
    r(24 * P, des.rBottom, net('CP2'), GND);
    if (ovp) {
      r(32 * P, des.rOv1Top, IN1, net('OV1'));
      r(40 * P, des.rBottom, net('OV1'), GND);
      r(48 * P, des.rOv2Top, IN2, net('OV2'));
      r(56 * P, des.rBottom, net('OV2'), GND);
    }
    r(64 * P, des.rIlm, net('ILM'), GND);
    b.two('C', 72 * P, 24 * P, des.cssNf >= 1000 ? '1u' : '100n', 'C_0603', net('SS'), GND);

    // Row 3: input 2 bypass and the status light.
    b.two('C', 0, 40 * P, `10u ${vIn(vin2)}V`, 'C_0805', IN2, GND);
    b.two('C', 8 * P, 40 * P, `100n ${vIn(vin2)}V`, 'C_0603', IN2, GND);
    if (led) {
      // ST is open drain and pulls low while IN2 feeds the output. The datasheet asks for a 6 k to 20 k pull-up.
      const rl = b.add('R', 20 * P, 40 * P, { value: '6.8k', footprint: 'R_0603' });
      b.net(rl, '1', OUT);
      b.net(rl, '2', `${rl.ref}_LED`);
      const dl = b.add('LED', 30 * P, 40 * P, { value: 'Red', footprint: 'LED_0603', rot: 90 });
      b.net(dl, '2', `${rl.ref}_LED`); // anode
      b.net(dl, '1', net('ST')); // cathode
    }
    b.grow(82 * P, 50 * P);

    const pct = Math.round(des.switchRatio * 100);
    const drop = load * 0.1; // on-resistance, worst case 100 mOhm
    const notes = [
      `${IN1} has priority. The output moves to ${IN2} when ${IN1} falls below about ${des.switchBelow.toFixed(2)} V (${pct} % of the voltage on ${IN2}, set by ${formatOhms(des.rPr1Top)} / ${formatOhms(des.rBottom)} against ${formatOhms(des.rCp2Top)} / ${formatOhms(des.rBottom)}), and moves back when ${IN1} recovers. If only one supply is present, that one is used.`,
      `What the load sees when ${IN1} is lost: the output follows ${IN1} down to that ${des.switchBelow.toFixed(2)} V threshold, the chip then switches in about 5 microseconds, and the output recovers to ${IN2}. Expect a brief low point near ${(des.switchBelow - drop - des.dip).toFixed(2)} V at ${load} A, not a loss of power. Raise switch_below for a shallower dip, but keep it below the lowest voltage ${IN1} reaches under load or the output will hop between the supplies.`,
      `Current limit is about ${des.limit.toFixed(1)} A (${formatOhms(des.rIlm)} on ILM, tolerance half an amp either way), chosen so a ${load} A load is never clipped. The chip drops about ${(load * 56).toFixed(0)} mV at ${load} A and warms up accordingly.`,
      ovp
        ? `Overvoltage cut-off: ${IN1} is disconnected above about ${des.ov1.toFixed(2)} V and ${IN2} above about ${des.ov2.toFixed(2)} V (tolerance 5 %), which protects the load. The chip's power pins survive 22 V, but the sense dividers are sized for inputs up to ${des.senseMaxVin.toFixed(0)} V; a supply that stays above that can damage the chip.`
        : 'Overvoltage cut-off is not fitted (OV1 and OV2 are grounded): whatever voltage arrives on an input reaches the load.',
      `${bulk.ref} (${des.bulkUf} uF) carries the load through the switchover: use a low-ESR type (polymer or low-impedance electrolytic) rated ${vOut} V or more. With it, plugging in a supply draws about ${(des.inrush * 1000).toFixed(0)} mA of inrush.`,
      led
        ? 'The red LED lights while the output is running from the backup supply and is off on the preferred one. It is driven at under half a milliamp, so pick a high-brightness LED.'
        : 'The status output (ST) is not used and is grounded. It is an open-drain pin limited to 5.5 V; to use it, pull it up to a 3.3 V or 5 V rail with 10 k: it reads low while the backup supply feeds the output.',
      'Layout: put the 10 uF input capacitors and the output capacitors right at the chip, use wide traces or copper areas for both inputs and the output, and place vias next to those pins to spread heat. The package is a 2 x 2.5 mm leadless part with 0.5 mm pad pitch: it needs solder paste and reflow or hot air.',
      ...(vmax > 9 ? ['Hot-plugging a supply through a long cable can ring well above its nominal voltage (the datasheet shows a 12 V supply spiking past 30 V). Add a TVS diode on each input that can be plugged in live.'] : []),
      'Check the result against the TPS2121 datasheet before ordering.',
    ];
    return {
      refs: b.refs,
      nets: { input_1: IN1, input_2: IN2, output: OUT, ground: GND, ...(led ? { status: net('ST') } : {}) },
      notes,
      ...b.size(),
    };
  },
};

export const BLOCKS: BlockDef[] = [rp2040Minimal, usbCPower, powerMuxTps2121, buckTps54202, ldoAms1117, ldoSot235, ledIndicator];

export const findBlock = (id: string): BlockDef | undefined => BLOCKS.find((b) => b.id === id);
