// What each part of a schematic is to the simulator: a resistor of so many ohms, a
// transistor with these figures, a regulator for 3.3 V. Goes by the reference, the
// names of the pins and the value; figures come from datasheets (typical values).
import type { SchComponent, SymbolDef } from '../core/types';
import { parsePassiveQuery } from '../parts/passives';
import type { BjtModel, DiodeModel, MosModel } from './devices';
import { diodeAt, mosAt } from './devices';
import type { ConverterModel, LdoModel, OpampModel } from './chips';

/** A part as the simulator gets it. Pins carry net names, ground is '0'. Plain data: it is sent to a worker. */
export type SimPart = { ref: string } & (
  | { kind: 'resistor'; a: string; b: string; ohms: number }
  | { kind: 'capacitor'; a: string; b: string; farads: number; esr: number }
  | { kind: 'inductor'; a: string; b: string; henries: number; ohms: number }
  | { kind: 'bead'; a: string; b: string; ohms: number }
  | { kind: 'diode'; a: string; k: string; model: DiodeModel }
  | { kind: 'bjt'; c: string; b: string; e: string; npn: boolean; model: BjtModel }
  | { kind: 'mosfet'; d: string; g: string; s: string; n: boolean; model: MosModel }
  | { kind: 'button'; a: string; b: string }
  | { kind: 'ldo'; in: string; out: string; gnd: string; en?: string; model: LdoModel }
  | { kind: 'opamp'; plus: string; minus: string; out: string; vp: string; vm: string; model: OpampModel }
  | { kind: 'timer'; pins: Record<'gnd' | 'trig' | 'out' | 'reset' | 'ctrl' | 'thr' | 'dis' | 'vcc', string>; cmos: boolean }
  | { kind: 'converter'; in: string; sw: string; sw2?: string; out?: string; fb: string; en?: string; model: ConverterModel }
  | { kind: 'mux'; pins: Record<'in1' | 'in2' | 'out' | 'pr1' | 'cp2' | 'ov1' | 'ov2' | 'st', string>; limit: number; slew: number }
  | { kind: 'charger'; pins: Record<'vcc' | 'bat' | 'prog' | 'ce' | 'chrg' | 'stdby', string> }
  | { kind: 'bridge'; pins: Record<'vm' | 'in1' | 'in2' | 'out1' | 'out2' | 'sense' | 'sleep', string>; ohms: number }
  | { kind: 'motor'; a: string; b: string; ohms: number; henries: number }
);

/** What a part can stand, where that is known. */
export interface Ratings {
  /** Reverse voltage of a diode, drain-source or collector-emitter voltage of a transistor. */
  volts?: number;
  /** Gate-source voltage. */
  gate?: number;
  amps?: number;
}

// ------------------------------------------------------------------ values

const num = (m: RegExpExecArray | null, i = 1): number | null => (m ? Number(m[i].replace(',', '.')) : null);

/** What the supplier's description says when the value is a part number: "10kΩ ±1% 100mW 0603". */
const inWords = (c: SchComponent, unit: RegExp): string | null => unit.exec(c.part?.description ?? '')?.[0].replace(/\s/g, '') ?? null;

export function ohmsOf(c: SchComponent): number | null {
  const direct = parsePassiveQuery(c.value.split(/[\s/]/)[0], 'resistor')?.value;
  if (direct !== undefined) return direct;
  let m = /^(\d+(?:\.\d+)?)\s*m(?:R|Ω|ohms?)?$/i.exec(c.value.split(/\s/)[0]);
  if (m && /mR|mΩ|mohm/i.test(c.value)) return Number(m[1]) / 1000;
  m = /^R(\d+)$/i.exec(c.value);
  if (m) return Number(`0.${m[1]}`);
  const w = inWords(c, /\d+(?:\.\d+)?\s*(?:m|k|M)?(?:Ω|ohms?)/);
  m = w ? /^(\d+(?:\.\d+)?)(m|k|M)?/.exec(w) : null;
  return m ? Number(m[1]) * ({ m: 1e-3, k: 1e3, M: 1e6 }[m[2] ?? ''] ?? 1) : null;
}

export function faradsOf(c: SchComponent): number | null {
  const direct = parsePassiveQuery(c.value.split(/[\s/]/)[0], 'capacitor')?.value;
  if (direct !== undefined) return direct;
  const w = inWords(c, /\d+(?:\.\d+)?\s*[pnuµμ]F/);
  return w ? parsePassiveQuery(w, 'capacitor')?.value ?? null : null;
}

/** "4.7u", "4u7", "2.2uH 3A", "10µH"; "2R2" and "4R7" are microhenries on inductors. */
export function henriesOf(c: SchComponent): number | null {
  const scale: Record<string, number> = { n: 1e-9, u: 1e-6, µ: 1e-6, μ: 1e-6, m: 1e-3, R: 1e-6 };
  const read = (t: string): number | null => {
    let m = /^(\d+(?:\.\d+)?)([nuµμm])H?$/i.exec(t);
    if (m) return Number(m[1]) * scale[m[2].toLowerCase()];
    m = /^(\d+)([nuµμmR])(\d{1,2})H?$/.exec(t);
    return m ? Number(`${m[1]}.${m[3]}`) * scale[m[2]] : null;
  };
  const w = inWords(c, /\d+(?:\.\d+)?\s*[nuµμm]H/);
  return read(c.value.split(/[\s/]/)[0]) ?? (w ? read(w) : null);
}

/** Voltage a capacitor is made for, if its value or description says so. */
export const capVolts = (c: SchComponent): number | null => num(/(?:^|[\s/])(\d+(?:\.\d+)?)V(?:\b|$)/i.exec(c.value)) ?? num(/(?:^|[\s,;])(\d+(?:\.\d+)?)V(?:\b|$)/i.exec(c.part?.description ?? ''));
/** Current an inductor is made for. */
export const coilAmps = (c: SchComponent): number | null => num(/(?:^|[\s/])(\d+(?:\.\d+)?)A(?:\b|$)/i.exec(c.value)) ?? num(/(?:^|[\s,;])(\d+(?:\.\d+)?)A(?:\b|$)/i.exec(c.part?.description ?? ''));

// ------------------------------------------------------------ semiconductors

const LED_VOLTS: [RegExp, number][] = [[/blue|white|pink|violet|uv/i, 3.0], [/green|emerald/i, 2.2], [/yellow|amber/i, 2.1], [/infrared|\bir\b/i, 1.25], [/./, 2.0]];

export function diodeModel(c: SchComponent, sym: SymbolDef): { model: DiodeModel; rating: Ratings; what: 'led' | 'zener' | 'diode' } {
  const text = `${c.value} ${c.part?.mpn ?? ''} ${c.part?.description ?? ''}`, name = `${c.value} ${c.part?.mpn ?? ''}`;
  if (/led/i.test(sym.id) || /^LED/i.test(c.ref) || /\bLED\b|light emitting/i.test(text)) {
    const vf = LED_VOLTS.find(([re]) => re.test(text))![1];
    return { model: diodeAt(vf, 0.01, vf > 2.5 ? 3 : 2, vf > 2.5 ? 12 : 8), rating: { amps: 0.02, volts: 5 }, what: 'led' };
  }
  const tvs = /SM[ABCF]J(\d+(?:\.\d+)?)(C?)A/i.exec(name) ?? /P[46]KE(\d+(?:\.\d+)?)(C?)A/i.exec(name);
  if (tvs) return { model: diodeAt(0.9, 1, 1.3, 0.05, { bv: Number(tvs[1]) * 1.18 }), rating: {}, what: 'zener' };
  if (/zener/i.test(`${sym.id} ${sym.name} ${text}`) || /BZ[TXV]|MMSZ|1N47\d\d/i.test(name)) {
    const z = /(\d{1,2})V(\d)?/i.exec(name), series: Record<string, number> = { '1N4728': 3.3, '1N4729': 3.6, '1N4730': 3.9, '1N4731': 4.3, '1N4732': 4.7, '1N4733': 5.1, '1N4734': 5.6, '1N4735': 6.2, '1N4736': 6.8, '1N4737': 7.5, '1N4738': 8.2, '1N4739': 9.1, '1N4740': 10, '1N4742': 12, '1N4744': 15 };
    const bv = z ? Number(`${z[1]}.${z[2] ?? 0}`) : series[/1N47\d\d/i.exec(name)?.[0].toUpperCase() ?? ''];
    if (bv) return { model: diodeAt(0.85, 0.01, 1.5, 2, { bv }), rating: {}, what: 'zener' };
  }
  const ss = /\b(?:SS|SK|MBRA?S?)(\d)(\d{1,2})/i.exec(name), b58 = /(?:1N|B)58(17|18|19|22)/i.exec(name);
  if (ss) return { model: diodeAt(0.45, Number(ss[1]), 1.05, 0.06 / Number(ss[1])), rating: { volts: Number(ss[2].length === 1 ? `${ss[2]}0` : ss[2]), amps: Number(ss[1]) }, what: 'diode' };
  if (b58) return { model: diodeAt(0.5, b58[1] === '22' ? 3 : 1, 1.05, 0.05), rating: { volts: { '17': 20, '18': 30, '19': 40, '22': 40 }[b58[1]], amps: b58[1] === '22' ? 3 : 1 }, what: 'diode' };
  if (/BAT(?:54|60|46|43|41)/i.test(name)) return { model: diodeAt(0.35, 0.01, 1.05, 1.5), rating: { volts: 30, amps: 0.2 }, what: 'diode' };
  if (/schottky/i.test(`${sym.id} ${sym.name} ${text}`)) return { model: diodeAt(0.45, 1, 1.05, 0.06), rating: {}, what: 'diode' };
  const m4 = /1N400(\d)/i.exec(name);
  if (m4 || /\bM7\b|1N540|S1[A-M]\b/i.test(name)) return { model: diodeAt(0.95, 1, 1.8, 0.05), rating: { volts: m4 ? [0, 50, 100, 200, 400, 600, 800, 1000][Number(m4[1])] : undefined, amps: 1 }, what: 'diode' };
  return { model: diodeAt(0.72, 0.01, 1.8, 0.6), rating: /4148|914/.test(name) ? { volts: 75, amps: 0.15 } : {}, what: 'diode' };
}

const BJTS: [RegExp, Partial<BjtModel>, Ratings][] = [
  [/3904/, { is: 6.7e-15, bf: 200 }, { volts: 40, amps: 0.2 }], [/3906/, { is: 1.4e-15, bf: 180 }, { volts: 40, amps: 0.2 }],
  [/2222|4401/, { is: 1.4e-14, bf: 180, cbe: 20e-12, cbc: 8e-12 }, { volts: 40, amps: 0.6 }], [/2907|4403/, { is: 6.5e-14, bf: 170, cbe: 25e-12, cbc: 8e-12 }, { volts: 60, amps: 0.6 }],
  [/BC8[45]7|BC5[45]7|BC8[45]6|BC8[45]8/, { is: 2e-14, bf: 290 }, { volts: 45, amps: 0.1 }], [/BC817|BC807|BC337|BC327/, { is: 3e-14, bf: 250, cbe: 30e-12, cbc: 10e-12 }, { volts: 45, amps: 0.5 }],
  [/S{1,2}80[58]0/, { is: 5e-14, bf: 200, cbe: 40e-12, cbc: 10e-12 }, { volts: 25, amps: 0.5 }], [/BD13\d|TIP|D882|B772/, { is: 2e-13, bf: 100, cbe: 200e-12, cbc: 50e-12 }, { volts: 45, amps: 1.5 }],
];
const isPnp = (c: SchComponent, sym: SymbolDef): boolean => /pnp/i.test(`${sym.id} ${sym.name} ${(sym.keywords ?? []).join(' ')} ${c.part?.description ?? ''}`) || /3906|2907|4403|BC[85][05]7|BC807|BC327|S{1,2}8550|B772|BD13[68]/i.test(c.value);

export function bjtModel(c: SchComponent, sym: SymbolDef): { model: BjtModel; npn: boolean; rating: Ratings } {
  const hit = BJTS.find(([re]) => re.test(`${c.value} ${c.part?.mpn ?? ''}`.toUpperCase()));
  return { model: { is: 1e-14, bf: 200, br: 4, va: 80, cbe: 8e-12, cbc: 4e-12, ...hit?.[1] }, npn: !isPnp(c, sym), rating: hit?.[2] ?? {} };
}

/** [name, threshold, resistance at a gate voltage, capacitances gate-source, gate-drain, drain-source in pF, ratings]. */
const FETS: [RegExp, number, number, number, [number, number, number], Ratings][] = [
  [/2N7002/, 1.9, 2.5, 5, [25, 3, 10], { volts: 60, gate: 20, amps: 0.3 }],
  [/BSS138/, 1.3, 1.2, 4.5, [27, 6, 13], { volts: 50, gate: 20, amps: 0.2 }],
  [/BSS84/, 1.6, 5, 5, [30, 5, 10], { volts: 50, gate: 20, amps: 0.13 }],
  [/AO3400/, 1.05, 0.024, 4.5, [555, 75, 25], { volts: 30, gate: 12, amps: 5.8 }],
  [/AO3401/, 0.9, 0.047, 4.5, [590, 55, 25], { volts: 30, gate: 12, amps: 4 }],
  [/AO3407/, 1.8, 0.06, 4.5, [460, 60, 30], { volts: 30, gate: 20, amps: 4.1 }],
  [/SI2301/, 0.8, 0.09, 4.5, [350, 55, 20], { volts: 20, gate: 8, amps: 2.3 }],
  [/SI2302/, 0.85, 0.045, 4.5, [300, 80, 40], { volts: 20, gate: 8, amps: 2.8 }],
  [/IRLZ44/, 1.6, 0.022, 5, [1550, 150, 250], { volts: 55, gate: 16, amps: 47 }],
  [/IRLML6344/, 0.8, 0.029, 4.5, [600, 48, 17], { volts: 30, gate: 12, amps: 5 }],
  [/IRLML64(01|02)/, 0.7, 0.06, 4.5, [500, 110, 60], { volts: 20, gate: 12, amps: 3.7 }],
  [/IRF540/, 3, 0.044, 10, [1700, 120, 130], { volts: 100, gate: 20, amps: 33 }],
  [/IRFZ44/, 3, 0.018, 10, [1300, 90, 270], { volts: 55, gate: 20, amps: 49 }],
];

export function mosModel(c: SchComponent, sym: SymbolDef): { model: MosModel; n: boolean; rating: Ratings; known: boolean } {
  const name = `${c.value} ${c.part?.mpn ?? ''}`.toUpperCase(), hit = FETS.find(([re]) => re.test(name));
  const about = `${sym.id} ${sym.name} ${(sym.keywords ?? []).join(' ')} ${c.part?.description ?? ''}`;
  const p = /BSS84|AO3401|AO3407|SI2301|IRLML640/.test(name) || (!/BSS138|2N7002|AO3400/.test(name) && /pmos|p-?ch/i.test(about));
  const pf = (hit?.[4] ?? [500, 60, 60]).map((v) => v * 1e-12) as [number, number, number];
  return { model: mosAt(hit?.[1] ?? 1.5, hit?.[2] ?? 0.05, hit?.[3] ?? 4.5, pf), n: !p, rating: hit?.[5] ?? {}, known: !!hit };
}

// -------------------------------------------------------------------- chips

/** [name, dropout: fixed part, per ampere, current limit, own current]. */
const REGULATORS: [RegExp, number, number, number, number][] = [
  [/1117|1085|1086/, 0.95, 0.2, 1.1, 5e-3], [/78L/, 1.5, 2, 0.14, 4e-3], [/78M/, 1.7, 0.6, 0.7, 5e-3], [/78\d\d/, 1.6, 0.4, 1.8, 5e-3],
  [/AP2112/, 0.01, 0.4, 0.8, 5.5e-5], [/ME6211/, 0.01, 0.5, 0.6, 4e-5], [/MIC5219|MIC5205/, 0.06, 0.9, 0.6, 8e-5], [/RT9013|TLV757|AP7361/, 0.01, 0.45, 0.6, 5e-5],
  [/XC6206|662K/, 0.02, 2.2, 0.25, 1e-6], [/HT75|HT73/, 0.02, 2.5, 0.2, 4e-6], [/MCP170[023]/, 0.02, 0.7, 0.35, 2e-6], [/TLV700|TPS7A|LP5907|NCP/, 0.02, 0.5, 0.35, 3.5e-5],
];

/** Output voltage a regulator's part number states. */
export function regulatorVolts(name: string): number | null {
  const n = name.toUpperCase();
  let m = /78[LM]?(\d\d)/.exec(n);
  if (m) return Number(m[1]);
  m = /[-_ ](\d{1,2}\.\d{1,2})/.exec(n);
  if (m) return Number(m[1]);
  m = /XC6206P(\d\d)/.exec(n) ?? /HT7[135](\d\d)/.exec(n) ?? /(?:ME6211C|MCP170[023]T?-|TLV700|RT9013-|LP5907MFX-|TLV757|NCP\w*?SN)(\d\d)/.exec(n);
  if (m) return Number(m[1]) / 10;
  m = /[-_ ](\d{1,2})(?:V|$)/.exec(n);
  if (m) return Number(m[1]) < 16 ? Number(m[1]) : Number(m[1]) / 10;
  return /662K/.test(n) ? 3.3 : null;
}

export function regulatorModel(name: string, volts: number): LdoModel {
  const hit = REGULATORS.find(([re]) => re.test(name.toUpperCase()));
  return { volts, limit: hit?.[3] ?? 0.5, drop: hit?.[1] ?? 0.05, dropOhms: hit?.[2] ?? 0.5, quiescent: hit?.[4] ?? 5e-5 };
}

export interface ConverterData extends Pick<ConverterModel, 'hertz' | 'limit' | 'ohms' | 'ohms2' | 'softStart' | 'starts'> {
  vref: number | null;
  /** Coil current it is meant for, A. */
  amps: number;
  forced?: boolean;
}

const CONVERTERS: [RegExp, ConverterData][] = [
  [/TPS54202|TPS5420[12]/, { hertz: 500e3, vref: 0.596, limit: 3, amps: 2, ohms: 0.148, ohms2: 0.078, softStart: 5e-3, starts: 4 }],
  [/TPS56[12]201|TPS562208/, { hertz: 580e3, vref: 0.768, limit: 3.2, amps: 2, ohms: 0.14, ohms2: 0.084, softStart: 1e-3, starts: 4.1 }],
  [/TPS563\d\d\d/, { hertz: 580e3, vref: 0.768, limit: 4.5, amps: 3, ohms: 0.095, ohms2: 0.057, softStart: 1e-3, starts: 4.1 }],
  [/SY808[89]/, { hertz: 1.5e6, vref: 0.6, limit: 3.5, amps: 2, ohms: 0.11, ohms2: 0.08, softStart: 1e-3, starts: 2.5 }],
  [/MT3608/, { hertz: 1.2e6, vref: 0.6, limit: 4, amps: 2, ohms: 0.08, ohms2: 0, softStart: 1e-3, starts: 2 }],
  [/MP1584/, { hertz: 500e3, vref: 0.8, limit: 4.5, amps: 3, ohms: 0.15, ohms2: 0, softStart: 1.5e-3, starts: 3 }],
  [/MP2307|MP1482/, { hertz: 340e3, vref: 0.925, limit: 4.5, amps: 3, ohms: 0.1, ohms2: 0.1, softStart: 3e-3, starts: 4.5, forced: true }],
  [/MP2315|MP2338/, { hertz: 500e3, vref: 0.791, limit: 4.5, amps: 3, ohms: 0.09, ohms2: 0.04, softStart: 1.5e-3, starts: 4 }],
  [/LM2596|XL2596/, { hertz: 150e3, vref: 1.23, limit: 5, amps: 3, ohms: 0.35, ohms2: 0, softStart: 1e-3, starts: 4 }],
  [/LM2576/, { hertz: 52e3, vref: 1.23, limit: 5.5, amps: 3, ohms: 0.45, ohms2: 0, softStart: 2e-3, starts: 4 }],
  [/XL1509/, { hertz: 150e3, vref: 1.23, limit: 3, amps: 2, ohms: 0.45, ohms2: 0, softStart: 1e-3, starts: 4 }],
  [/XL6009/, { hertz: 400e3, vref: 1.25, limit: 4, amps: 3, ohms: 0.12, ohms2: 0, softStart: 2e-3, starts: 4.5 }],
  [/TPS6300[0-2]/, { hertz: 1.5e6, vref: 0.5, limit: 1.8, amps: 1.2, ohms: 0.1, ohms2: 0.1, softStart: 1e-3, starts: 1.9 }],
  [/TPS6102|TPS6109|TPS6103/, { hertz: 600e3, vref: 0.5, limit: 2, amps: 1.5, ohms: 0.1, ohms2: 0.13, softStart: 1e-3, starts: 0.9 }],
];

/** Figures of a converter chip; for one that is not in the list, those of a common part of its kind. */
export function converterData(name: string, kind: ConverterModel['kind'], diode: boolean): ConverterData & { known: boolean } {
  const hit = CONVERTERS.find(([re]) => re.test(name.toUpperCase()));
  if (hit) return { ...hit[1], ohms2: diode ? 0 : hit[1].ohms2 || 0.1, known: true };
  return { hertz: kind === 'step-down' ? 600e3 : 1e6, vref: null, limit: 3, amps: 2, ohms: 0.12, ohms2: diode ? 0 : 0.09, softStart: 1e-3, starts: 2.5, known: false };
}

const OPAMPS: [RegExp, Partial<OpampModel>][] = [
  [/LM3(58|24)|LM2904/, { gbw: 0.7e6, slew: 0.3e6, top: 1.5, bottom: 0.02 }], [/TL0[678]\d/, { gbw: 3e6, slew: 13e6, top: 1.5, bottom: 1.5 }],
  [/NE5532|5534/, { gbw: 10e6, slew: 9e6, top: 1.5, bottom: 1.5 }], [/MCP600\d/, { gbw: 1e6, slew: 0.6e6 }], [/MCP602/, { gbw: 10e6, slew: 7e6 }],
  [/LMV3\d\d/, { gbw: 1e6, slew: 1e6 }], [/LM741|UA741/, { gbw: 1e6, slew: 0.5e6, top: 1.5, bottom: 1.5 }], [/OPA2?134/, { gbw: 8e6, slew: 20e6, top: 1.2, bottom: 1.2 }],
];
const COMPARATOR = /LM3?[29]9[13]|LM339|LM311|TLV170\d|comparator/i;

export function opampModel(c: SchComponent): { model: OpampModel; known: boolean } {
  const name = `${c.value} ${c.part?.mpn ?? ''}`;
  const base: OpampModel = { gbw: 1e6, slew: 1e6, top: 0.05, bottom: 0.05, ohms: 60, limit: 0.03, quiescent: 7e-4 };
  if (COMPARATOR.test(`${name} ${c.part?.description ?? ''}`)) return { model: { ...base, gbw: 200e6, slew: 50e6, openCollector: true }, known: true };
  const hit = OPAMPS.find(([re]) => re.test(name.toUpperCase()));
  return { model: { ...base, ...hit?.[1] }, known: !!hit };
}

/** The amplifiers in a package, by the names of its pins: "+", "-", "OUT" or "A+", "1IN-", "OUT B", "INB+" ... */
export function opampUnits(sym: SymbolDef): { plus: string; minus: string; out: string; vp: string; vm: string }[] {
  const vp = sym.pins.find((p) => /^(V\+|VCC\+?|VDD|VS\+?|VCC\/V\+|V\+\/VCC)$/i.test(p.name)), vm = sym.pins.find((p) => /^(V-|VCC-|VEE|VSS|GND|VS-|V-\/GND|GND\/V-|VEE\/GND)$/i.test(p.name));
  if (!vp || !vm) return [];
  const channels = new Map<string, { plus?: string; minus?: string; out?: string }>();
  for (const p of sym.pins) {
    if (p === vp || p === vm) continue;
    const n = p.name.toUpperCase().replace(/[~{}\s_]/g, ''), role = /OUT|^O[ABCD1-4]?$/.test(n) ? 'out' : /\+$|^\+|INP|NONINV|^IN[ABCD1-4]?\+/.test(n) ? 'plus' : /-$|^-|−|INN|INV/.test(n) ? 'minus' : null;
    if (!role) continue;
    const key = /[ABCD1-4]/.exec(n.replace(/OUTPUT|OUT|INPUT|NONINV|INV|IN/g, ''))?.[0] ?? '';
    const ch = channels.get(key) ?? {};
    ch[role] = p.number;
    channels.set(key, ch);
  }
  return [...channels.values()].flatMap((k) => (k.plus && k.minus && k.out ? [{ plus: k.plus, minus: k.minus, out: k.out, vp: vp.number, vm: vm.number }] : []));
}

/** What a chip that is not simulated draws from its supplies, A. */
export function chipCurrent(name: string): number {
  const table: [RegExp, number][] = [
    [/RP2040|RP2350/i, 0.03], [/ESP32|ESP8266|ESP-/i, 0.1], [/STM32|ATSAMD|GD32|CH32|NRF5/i, 0.03], [/ATMEGA|ATTINY|PIC1/i, 0.01],
    [/W25Q|GD25|FLASH|AT24|24LC/i, 0.005], [/BME?P?[26]8|SHT|AHT|MPU|LSM|BMI|TMP/i, 0.001], [/CH340|CP210|FT23/i, 0.015], [/SX12|RFM9|NRF24|CC1101/i, 0.03], [/WS2812|SK6812/i, 0.02],
  ];
  return table.find(([re]) => re.test(name))?.[1] ?? 0.01;
}

/** Find a pin by its name, the first of several spellings that exists. */
export function pinNamed(sym: SymbolDef, re: RegExp): string | undefined {
  return sym.pins.find((p) => re.test(p.name.replace(/[~{}\s]/g, '').replace(/\/.*$/, '')) || re.test(p.name.replace(/[~{}\s]/g, '')))?.number;
}
