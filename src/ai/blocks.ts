// Ready-made sub-circuits the assistant can drop in whole. Each block is a
// known-good reference design written out pin by pin, so the model selects
// and parameterises it instead of recalling pin numbers from memory.
//
// Sources: Raspberry Pi "Hardware design with RP2040" (minimal design
// example), and the AMS1117 / AP2112K datasheet application circuits.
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
    // Ceramic capacitors lose capacitance near their rated voltage, so rate them well above the rail.
    const rating = (v: number) => [6.3, 10, 16, 25, 35, 50, 63, 100].find((r) => r >= v * 1.5) ?? 100;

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
        'Layout matters for a switching regulator: put the 10 uF input capacitor right at the VIN and GND pins, keep the switch node (SW, inductor, boot capacitor) small, route the feedback trace away from the inductor, and give the ground pin a solid ground plane.',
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
  title: 'USB-C connector for 5 V power and USB 2.0 data',
  description:
    'A 16-pin USB Type-C receptacle (TYPE-C-31-M-12, imported from the supplier with its real footprint) wired as a device: 5.1 k pull-downs on CC1 and CC2 so a USB-C source supplies 5 V, both D+ and both D- contacts joined so the plug works either way up, shield to ground. Gives 5 V at up to the default USB current; it does not negotiate higher voltages.',
  params: [
    { name: 'vbus_net', description: 'Net for the 5 V from the connector', default: 'VBUS' },
    { name: 'dp_net', description: 'Net for USB D+', default: 'USB_D+' },
    { name: 'dm_net', description: 'Net for USB D-', default: 'USB_D-' },
  ],
  imports: [USB_C],
  build(d, sheetId, x, y, params, parts) {
    const b = builder(d, sheetId, x, y);
    const VBUS = params.vbus_net || 'VBUS';
    const DP = params.dp_net || 'USB_D+';
    const DM = params.dm_net || 'USB_D-';
    const j = b.addImported(parts[USB_C], 14 * P, 20 * P, {
      A1B12: /GND/i, B1A12: /GND/i, A4B9: /VBUS/i, B4A9: /VBUS/i, A5: /CC1/i, B5: /CC2/i,
      A6: /DP|D\+/i, B6: /DP|D\+/i, A7: /DN|DM|D-/i, B7: /DN|DM|D-/i, A8: /SBU/i, B8: /SBU/i,
    });
    for (const pin of ['A4B9', 'B4A9']) b.net(j, pin, VBUS);
    for (const pin of ['A1B12', 'B1A12']) b.net(j, pin, 'GND');
    b.net(j, 'A6', DP);
    b.net(j, 'B6', DP);
    b.net(j, 'A7', DM);
    b.net(j, 'B7', DM);
    b.net(j, 'A5', 'USB_CC1');
    b.net(j, 'B5', 'USB_CC2');
    b.noConnect(j, 'A8');
    b.noConnect(j, 'B8');
    // Shell / mounting legs to ground.
    for (const pin of parts[USB_C].symbol.pins) if (/^(EH|SH|SHELL|SHIELD)/i.test(pin.name)) b.net(j, pin.number, 'GND');
    b.two('R', 36 * P, 14 * P, '5.1k', 'R_0603', 'USB_CC1', 'GND');
    b.two('R', 44 * P, 14 * P, '5.1k', 'R_0603', 'USB_CC2', 'GND');
    b.grow(54 * P, 40 * P);
    return {
      refs: b.refs,
      nets: { vbus_5v: VBUS, usb_d_plus: DP, usb_d_minus: DM, ground: 'GND' },
      notes: [
        `${VBUS} carries 5 V straight from the cable. Add a fuse or polyfuse and, if the board connects to anything else, protection for the data lines (an ESD diode array close to the connector).`,
        'The two 5.1 k resistors are what make a USB-C charger or port switch its 5 V on; without them a C-to-C cable supplies nothing.',
        'Route D+ and D- as a pair of equal length, side by side, away from the switching regulator.',
        'The connector has slotted mounting legs: check the drill file preview from your manufacturer shows them as slots.',
      ],
      ...b.size(),
    };
  },
};

export const BLOCKS: BlockDef[] = [rp2040Minimal, usbCPower, buckTps54202, ldoAms1117, ldoSot235, ledIndicator];

export const findBlock = (id: string): BlockDef | undefined => BLOCKS.find((b) => b.id === id);
