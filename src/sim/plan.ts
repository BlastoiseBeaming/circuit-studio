// From the schematic to something that can be simulated: which parts take part and
// as what, where power comes in, what draws current, which signals go in, and how
// long to look. All of it is worked out from the circuit; the person only corrects
// what was guessed wrong, and only those corrections are kept in the project.
//
// The result is plain data, so that the simulation itself can run in a worker.
import type { Project, SchComponent, SymbolDef, Wave } from '../core/types';
import { isGroundNetName, isPowerNetName } from '../core/build';
import { buildNetlist } from '../core/netlist';
import { AMBIENT, HOT, packageOf, RESISTOR_WATTS } from '../core/heat';
import { findSwitchers, type Switcher } from '../core/switcher';
import { voltsFromNet } from '../core/volts';
import { findFootprint, findSymbol } from '../library';
import {
  bjtModel, capVolts, chipCurrent, coilAmps, converterData, diodeModel, faradsOf, henriesOf, mosModel, ohmsOf, opampModel, opampUnits, pinNamed, type Ratings, regulatorModel, regulatorVolts, type SimPart,
} from './identify';

export interface Supply {
  net: string;
  volts: number;
  ohms: number;
  /** A battery also takes current. */
  battery: boolean;
  off: boolean;
  offAt?: number;
  /** The voltage was guessed, not read from the schematic or set by the person. */
  assumed: boolean;
}

export interface NetLoad {
  net: string;
  amps: number;
  stepAt?: number;
  stepTo?: number;
  assumed: boolean;
  /** Who draws it, in words. */
  why: string;
}

export interface Signal {
  net: string;
  wave: Wave | null;
  assumed: boolean;
  /** What it works on, in words. */
  why: string;
}

/** A net that ought to have a certain voltage. */
export interface Rail {
  net: string;
  volts: number;
  /** The chip that makes it. */
  by?: string;
}

export interface PartFacts {
  ref: string;
  value: string;
  kind: SimPart['kind'] | 'led' | 'zener';
  ratings: Ratings;
  /** Heat its package gets rid of, W, and what package that is. */
  watts?: number;
  packageName?: string;
}

export interface SimPlan {
  parts: SimPart[];
  supplies: Supply[];
  loads: NetLoad[];
  signals: Signal[];
  buttons: { ref: string; value: string; at?: number; for?: number }[];
  rails: Rail[];
  facts: Record<string, PartFacts>;
  /** All nets but ground, named ones first. */
  nets: string[];
  duration: number;
  /** The duration was chosen by the program. */
  autoDuration: boolean;
  start: 'off' | 'settled';
  /** Parts that switch by themselves: frequency response makes no sense with them. */
  switching: string[];
  /** What was left out or taken for granted. */
  notes: { refs: string[]; text: string }[];
  /** Why nothing can be simulated. */
  problem?: string;
}

const GND = '0';
const CONNECTOR = /^(J|JP|P|CN|CON|USB|USBC|X|TB)\d/i;
/** Wires inside a supply and contacts: what keeps a source from being ideal. */
const SOURCE_OHMS = 0.05, BATTERY_OHMS = 0.08;

interface Placed {
  c: SchComponent;
  sym: SymbolDef;
  /** Pin number to net; ground is '0', a pin without a net has a name of its own. */
  net: Record<string, string>;
}

export function planSimulation(project: Project): SimPlan {
  const { netlist } = buildNetlist(project), set = project.sim ?? {};
  const plan: SimPlan = {
    parts: [], supplies: [], loads: [], signals: [], buttons: [], rails: [], facts: {}, nets: [], duration: 1e-3, autoDuration: set.duration === undefined, start: set.start ?? 'off', switching: [], notes: [],
  };
  const { parts, facts } = plan;
  const left = new Map<string, string[]>();
  const note = (text: string, ref?: string): void => void left.set(text, [...new Set([...(left.get(text) ?? []), ...(ref ? [ref] : [])])]);

  // ---------------------------------------------------------------- parts and nets
  const placed = new Map<string, Placed>();
  for (const sheet of project.sheets) {
    for (const c of sheet.components) {
      const sym = findSymbol(project, c.symbolId);
      if (!sym || sym.power || c.dnp || placed.has(c.ref)) continue;
      const net: Placed['net'] = {};
      for (const p of sym.pins) {
        const n = netlist.pinNet[`${c.ref}.${p.number}`];
        net[p.number] = n === undefined ? `${c.ref}.${p.number}` : isGroundNetName(n) ? GND : n;
      }
      placed.set(c.ref, { c, sym, net });
    }
  }
  const hasGround = netlist.nets.some((n) => isGroundNetName(n.name));
  if (!placed.size) return { ...plan, problem: 'There is nothing on the schematic yet.' };
  if (!hasGround) return { ...plan, problem: 'The circuit has no ground. Put a GND symbol on the net that all voltages are measured from.' };
  plan.nets = netlist.nets.map((n) => n.name).filter((n) => !isGroundNetName(n)).sort((a, b) => Number(/^Net-/.test(a)) - Number(/^Net-/.test(b)) || a.localeCompare(b, undefined, { numeric: true }));

  const onNet = new Map<string, { ref: string; pin: string }[]>();
  for (const [ref, p] of placed) for (const [pin, n] of Object.entries(p.net)) onNet.set(n, [...(onNet.get(n) ?? []), { ref, pin }]);
  const alone = (net: string): boolean => (onNet.get(net)?.length ?? 0) <= 1;
  const fact = (p: Placed, kind: PartFacts['kind'], ratings: Ratings = {}): void => {
    const f: PartFacts = (facts[p.c.ref] = { ref: p.c.ref, value: p.c.value, kind, ratings });
    if (kind === 'resistor') {
      const size = RESISTOR_WATTS.find(([re]) => re.test(p.c.footprintId ?? ''));
      if (size) [, f.packageName, f.watts] = size;
    } else if (kind === 'bjt' || kind === 'mosfet' || kind === 'ldo' || kind === 'diode' || kind === 'zener') {
      const k = packageOf(findFootprint(project, p.c.footprintId));
      // Between hardly any copper round the part and plenty of it.
      if (k) Object.assign(f, { packageName: k.name, watts: (HOT - AMBIENT) / ((k.bare + k.plenty) / 2) });
    }
  };

  // Nets held by something in the circuit, and who holds them.
  const driven = new Map<string, string>();
  const wants = new Set<string>();
  /** Inputs that make something happen when a signal arrives. */
  const inputs = new Map<string, { what: string; wave: 'logic' | 'audio' }>();
  const enables = new Set<string>();
  /** What draws current from which net. */
  const asked = new Map<string, { amps: number; refs: string[] }>();
  const load = (net: string, amps: number, ref: string): void => {
    const l = asked.get(net) ?? { amps: 0, refs: [] };
    l.amps += amps;
    if (!l.refs.includes(ref)) l.refs.push(ref);
    asked.set(net, l);
  };

  const circuit = [...placed.values()].map(({ c, net }) => ({ ref: c.ref, value: c.value, padNets: Object.fromEntries(Object.entries(net).filter(([, n]) => !n.startsWith(`${c.ref}.`)).map(([k, n]) => [k, n === GND ? 'GND' : n])) }));
  const switchers = findSwitchers(project, circuit);
  const real = (n: string): string => (isGroundNetName(n) ? GND : n);

  for (const p of placed.values()) {
    const { c, sym, net } = p, { ref } = c, nets = [...new Set(Object.values(net))], wired = nets.filter((n) => !n.startsWith(`${ref}.`));
    const name = `${c.value} ${c.part?.mpn ?? ''}`;
    const two = (): [string, string] | null => (wired.length === 2 ? [net[sym.pins.find((k) => wired.includes(net[k.number]))!.number], ''] as [string, string] : null);
    const ends = two();
    if (ends) ends[1] = wired.find((n) => n !== ends[0])!;
    const passive = (kind: string, read: number | null): read is number => {
      if (read === null) note(`The value of these ${kind}s could not be read, so they are left out`, ref);
      return read !== null && !!ends;
    };
    const switcher = switchers.find((s) => s.chip === ref);

    if (switcher) {
      converter(p, switcher);
    } else if (/^RV?\d/i.test(ref) && sym.pins.length === 3) {
      const ohms = ohmsOf(c), [a, w, b] = ['1', '2', '3'].map((k) => net[k] ?? `${ref}.${k}`);
      if (ohms === null) note('The value of these resistors could not be read, so they are left out', ref);
      else {
        parts.push({ ref: `${ref} (upper half)`, kind: 'resistor', a, b: w, ohms: ohms / 2 }, { ref: `${ref} (lower half)`, kind: 'resistor', a: w, b, ohms: ohms / 2 });
        note('Adjustable resistors are in the middle of their range', ref);
      }
    } else if (/^R\d/i.test(ref) && sym.pins.length <= 4) {
      const ohms = ohmsOf(c);
      if (passive('resistor', ohms)) {
        parts.push({ ref, kind: 'resistor', a: ends![0], b: ends![1], ohms });
        fact(p, 'resistor');
      }
    } else if (/^C\d/i.test(ref) && sym.pins.length <= 4) {
      const farads = faradsOf(c), large = sym.id === 'CP' || /electrolyt|tantal|polymer/i.test(`${sym.name} ${c.part?.description ?? ''}`) || /^CP_/.test(c.footprintId ?? '');
      if (passive('capacitor', farads)) {
        // Electrolytic capacitors have a resistance of their own that falls with their size; ceramic ones hardly any.
        parts.push({ ref, kind: 'capacitor', a: ends![0], b: ends![1], farads, esr: large ? Math.min(3, Math.max(0.03, 3e-5 / farads)) : 5e-3 });
        fact(p, 'capacitor', { volts: capVolts(c) ?? undefined });
      }
    } else if (/^FB\d/i.test(ref) || (/^L\d/i.test(ref) && /@|bead/i.test(c.value))) {
      const at = /(\d+(?:\.\d+)?)\s*(k?)\s*(?:R|Ω|ohms?)?\s*@/i.exec(c.value), ohms = at ? Number(at[1]) * (at[2] ? 1000 : 1) : 220;
      if (ends) {
        parts.push({ ref, kind: 'bead', a: ends[0], b: ends[1], ohms });
        fact(p, 'bead');
      }
    } else if (/^L\d/i.test(ref) && sym.pins.length <= 4) {
      const henries = henriesOf(c);
      if (passive('inductor', henries)) {
        parts.push({ ref, kind: 'inductor', a: ends![0], b: ends![1], henries, ohms: Math.min(50, Math.max(2e-3, 0.018 * Math.sqrt(henries * 1e6))) });
        fact(p, 'inductor', { amps: coilAmps(c) ?? undefined });
      }
    } else if (/^F\d/i.test(ref)) {
      if (ends) {
        parts.push({ ref, kind: 'resistor', a: ends[0], b: ends[1], ohms: 0.05 });
        note('Fuses do not blow, they only have their resistance', ref);
      }
    } else if (/^(D|LED|ZD|TVS)\d/i.test(ref)) {
      const k = pinNamed(sym, /^(K|C|CATHODE|-)$/i) ?? '1', a = pinNamed(sym, /^(A|ANODE|\+)$/i) ?? '2';
      if (sym.pins.length > 2 && wired.length !== 2) note('Diode arrays and lights with several colours are left out', ref);
      else if (net[k] !== undefined && net[a] !== undefined && net[a] !== net[k]) {
        const d = diodeModel(c, sym);
        parts.push({ ref, kind: 'diode', a: net[a], k: net[k], model: d.model });
        fact(p, d.what, d.rating);
      }
    } else if (/^(Q|T|M)\d/i.test(ref)) {
      const g = pinNamed(sym, /^G(ATE)?$/i), d = pinNamed(sym, /^D(RAIN)?$/i), s = pinNamed(sym, /^S(OURCE)?$/i);
      const b = pinNamed(sym, /^B(ASE)?$/i), col = pinNamed(sym, /^C(OLLECTOR)?$/i), e = pinNamed(sym, /^E(MITTER)?$/i);
      if (g && d && s) {
        const m = mosModel(c, sym);
        parts.push({ ref, kind: 'mosfet', d: net[d], g: net[g], s: net[s], n: m.n, model: m.model });
        fact(p, 'mosfet', m.rating);
        inputs.set(net[g], { what: `the gate of ${ref}`, wave: 'logic' });
        if (!m.known) note('No data for these transistors: the figures of a common one are used', ref);
      } else if (b && col && e) {
        const m = bjtModel(c, sym);
        parts.push({ ref, kind: 'bjt', c: net[col], b: net[b], e: net[e], npn: m.npn, model: m.model });
        fact(p, 'bjt', m.rating);
        inputs.set(net[b], { what: `the base of ${ref}`, wave: 'logic' });
      } else note('Pins of these transistors are not named, so they are left out', ref);
    } else if (/^(SW|S|K|BTN)\d/i.test(ref)) {
      if (ends) {
        parts.push({ ref, kind: 'button', a: ends[0], b: ends[1] });
        const press = set.buttons?.[ref];
        plan.buttons.push({ ref, value: c.value, ...(press && { at: press.at, for: press.for }) });
        fact(p, 'button');
      } else note('Switches with more than two contacts are left open', ref);
    } else if (/^(Y|XTAL|X\d)/i.test(ref) && /crystal|xtal|hz/i.test(`${sym.id} ${sym.name} ${c.value}`)) {
      note('Crystals do not oscillate here', ref);
    } else if (CONNECTOR.test(ref) || /^(TP|H|MH|FID|BT|BAT|ANT|AE|LOGO)\d/i.test(ref)) {
      // Connectors are where the outside begins: see below.
    } else if (sym.pins.length >= 3) chip(p, name);
  }

  function converter(p: Placed, s: Switcher): void {
    const { c, sym, net } = p, d = converterData(`${c.value} ${c.part?.mpn ?? ''}`, s.kind, !!s.diode);
    const out = real(s.output), stated = voltsFromNet(s.output) ?? s.beyond.map(voltsFromNet).find((v) => v) ?? null;
    const ohm = (ref: string): number | null => (placed.get(ref) ? ohmsOf(placed.get(ref)!.c) : null);
    const fb = s.feedback?.net, between = (a: string, b: string): number => {
      let g = 0;
      for (const q of placed.values()) {
        const n = [...new Set(Object.values(q.net))];
        if (/^R\d/i.test(q.c.ref) && n.length === 2 && n.includes(a) && n.includes(b)) g += 1 / (ohm(q.c.ref) ?? Infinity);
      }
      return g;
    };
    const up = fb ? between(out, fb) : 0, down = fb ? between(fb, GND) : 0, ratio = up && down ? up / (up + down) : 1;
    let vref = d.vref, volts = stated;
    if (ratio < 1 && vref) volts = vref / ratio;
    else if (ratio < 1 && stated) {
      vref = stated * ratio;
      note(`The reference voltage of ${c.value} is not known: it is taken to be ${Number(vref.toPrecision(3))} V, which gives the ${stated} V the net is named for`, c.ref);
    } else if (ratio === 1 && stated) vref = stated;
    if (!volts || !vref) {
      note('The output voltage of these converters could not be worked out, so they are left out', c.ref);
      return;
    }
    if (!d.known) note('No data for these converters: the figures of a common one of their kind are used', c.ref);
    const coil = placed.get(s.inductor), henries = (coil && henriesOf(coil.c)) ?? 4.7e-6, up2 = s.kind !== 'step-down';
    // Its control loop is set the way a maker would for the usual 22 uF: fast, but well below the switching frequency.
    const cross = up2 ? Math.min(d.hertz / 30, 15e3) : Math.min(d.hertz / 15, 60e3);
    const lead = s.feedback?.parts.map((r) => placed.get(r)).find((q) => q && /^C\d/i.test(q.c.ref) && Object.values(q.net).includes(out));
    const w = 2 * Math.PI * cross, wc = lead ? w * (faradsOf(lead.c) ?? 0) : 0;
    const passes = ratio === 1 ? 1 : Math.hypot(up, wc) / Math.hypot(up + down, wc);
    const en = pinNamed(sym, /^(EN\d?|ENA|ENABLE|N?SHDN|CE|RUN|ON)$/i);
    parts.push({
      ref: c.ref, kind: 'converter', in: real(s.input), sw: real(s.switchNets[0]), sw2: s.switchNets[1] && real(s.switchNets[1]), out: up2 ? out : undefined, fb: ratio < 1 ? fb! : out, en: en && !alone(net[en]) ? net[en] : undefined,
      model: { kind: s.kind, hertz: d.hertz, vref, limit: d.limit, ohms: d.ohms, ohms2: d.ohms2, softStart: d.softStart, starts: d.starts, forced: d.forced, gain: (w * 22e-6 * (up2 ? 2 : 1)) / passes, integral: w / 6, slope: (0.6 * volts) / henries },
    });
    plan.switching.push(c.ref);
    fact(p, 'converter', { amps: d.amps });
    driven.set(out, c.ref);
    wants.add(real(s.input));
    if (en && !alone(net[en])) enables.add(net[en]);
    plan.rails.push({ net: out, volts: stated && Math.abs(stated - volts) / stated < 0.25 ? stated : volts, by: c.ref });
  }

  function chip(p: Placed, name: string): void {
    const { c, sym, net } = p, { ref } = c;
    const at = (re: RegExp): string => {
      const n = pinNamed(sym, re);
      return n === undefined ? `${ref}.?${re.source}` : net[n];
    };
    const has = (...res: RegExp[]): boolean => res.every((re) => pinNamed(sym, re) !== undefined);

    if (/555|7555/.test(name) && has(/^TR/i, /^THR/i, /^OUT|^Q$/i)) {
      const cmos = /LMC|TLC|ICM|7555|CMOS/i.test(name), reset = at(/^(N?RE?SE?T|R)$/i);
      parts.push({ ref, kind: 'timer', cmos, pins: { gnd: at(/^(GND|VSS)$/i), trig: at(/^TR/i), out: at(/^OUT|^Q$/i), reset, ctrl: at(/^C(ON)?T|^CV/i), thr: at(/^THR/i), dis: at(/^DIS/i), vcc: at(/^V(CC|DD|\+)/i) } });
      wants.add(at(/^V(CC|DD|\+)/i));
      driven.set(at(/^OUT|^Q$/i), ref);
      plan.switching.push(ref);
      return fact(p, 'timer');
    }
    if (/TPS212[01]/i.test(name) && has(/^IN1$/i, /^IN2$/i, /^OUT$/i)) {
      const limit = pinNamed(sym, /^ILM|^ILIM/i), rl = limit && [...placed.values()].find((q) => /^R\d/i.test(q.c.ref) && Object.values(q.net).includes(net[limit]) && Object.values(q.net).includes(GND));
      const k = rl ? (ohmsOf(rl.c) ?? 0) / 1000 : 0, ss = pinNamed(sym, /^SS$/i), cs = ss && [...placed.values()].find((q) => /^C\d/i.test(q.c.ref) && Object.values(q.net).includes(net[ss]));
      parts.push({
        ref, kind: 'mux', pins: { in1: at(/^IN1$/i), in2: at(/^IN2$/i), out: at(/^OUT$/i), pr1: at(/^PR1$/i), cp2: at(/^CP2$/i), ov1: at(/^OV1$/i), ov2: at(/^OV2$/i), st: at(/^ST$/i) },
        // Current limit and slope of the soft start as the datasheet gives them.
        limit: k ? Math.min(4.5, 65.2 / k ** 0.861) : 4.5, slew: Math.min(50e3, 8.5e-5 / ((cs && faradsOf(cs.c)) || 1e-9)),
      });
      for (const i of [at(/^IN1$/i), at(/^IN2$/i)]) wants.add(i);
      driven.set(at(/^OUT$/i), ref);
      return fact(p, 'mux', { amps: 4.5 });
    }
    if (/4056/.test(name) && has(/^PROG/i, /^BAT/i)) {
      const vcc = at(/^V(CC|IN)/i), ce = pinNamed(sym, /^CE$/i);
      parts.push({ ref, kind: 'charger', pins: { vcc, bat: at(/^BAT/i), prog: at(/^PROG/i), ce: ce && !alone(net[ce]) ? net[ce] : vcc, chrg: at(/^CHRG/i), stdby: at(/^STDBY/i) } });
      wants.add(vcc);
      plan.supplies.push({ net: at(/^BAT/i), volts: 3.7, ohms: BATTERY_OHMS, battery: true, off: false, assumed: true });
      return fact(p, 'charger', { amps: 1 });
    }
    if (/DRV8833|DRV8835|TC1508/i.test(name) && has(/^AIN1$/i, /^AOUT1$/i)) {
      const vm = at(/^V(M|CC)$/i), sleep = pinNamed(sym, /^N?SLEEP$|^SLP$/i);
      for (const k of ['A', 'B']) {
        const pin = (s: string): string => at(new RegExp(`^${k}${s}$`, 'i')), sense = pinNamed(sym, new RegExp(`^${k}I?SEN(SE)?$`, 'i'));
        if (alone(pin('OUT1')) && alone(pin('OUT2'))) continue;
        parts.push({ ref: `${ref} ${k}`, kind: 'bridge', ohms: 0.36, pins: { vm, in1: pin('IN1'), in2: pin('IN2'), out1: pin('OUT1'), out2: pin('OUT2'), sense: sense ? net[sense] : GND, sleep: sleep ? net[sleep] : vm } });
        for (const i of ['IN1', 'IN2']) inputs.set(pin(i), { what: `input ${k}${i} of ${ref}`, wave: 'logic' });
        // A motor on the connector: nothing on the schematic says which.
        if ([pin('OUT1'), pin('OUT2')].every((n) => (onNet.get(n) ?? []).every((q) => q.ref === ref || CONNECTOR.test(q.ref)))) {
          parts.push({ ref: `motor ${k}`, kind: 'motor', a: pin('OUT1'), b: pin('OUT2'), ohms: 15, henries: 1e-3 });
          note('A small motor (15 ohms, 1 mH) is taken to be connected to the motor outputs', ref);
        }
        for (const o of ['OUT1', 'OUT2']) driven.set(pin(o), ref);
      }
      if (sleep && !alone(net[sleep])) enables.add(net[sleep]);
      wants.add(vm);
      return fact(p, 'bridge', { amps: 1.5 });
    }
    const amps = opampUnits(sym);
    if (amps.length && !/MAX|INA\d/i.test(name)) {
      const m = opampModel(c);
      for (const u of amps) {
        if (alone(net[u.plus]) && alone(net[u.minus]) && alone(net[u.out])) continue;
        parts.push({ ref: amps.length > 1 ? `${ref} (output pin ${u.out})` : ref, kind: 'opamp', plus: net[u.plus], minus: net[u.minus], out: net[u.out], vp: net[u.vp], vm: net[u.vm], model: m.model });
        inputs.set(net[u.plus], { what: `an input of ${ref}`, wave: 'audio' });
        inputs.set(net[u.minus], { what: `an input of ${ref}`, wave: 'audio' });
        driven.set(net[u.out], ref);
      }
      wants.add(net[amps[0].vp]);
      if (net[amps[0].vm] !== GND) wants.add(net[amps[0].vm]);
      if (!m.known) note('No data for these amplifiers: the figures of a common one are used', ref);
      return fact(p, 'opamp');
    }
    const IN = /^(P?V?IN\d*|VI|INPUT|VCC_?IN|VDD_?IN)$/i, OUT = /^(P?V?OUT\d*|VO|OUTPUT|TAB)$/i, gnd = pinNamed(sym, /^(GND|VSS|AGND|GND\/ADJ|ADJ\/GND)$/i) ?? pinNamed(sym, /^ADJ$/i);
    if (sym.pins.length <= 12 && has(IN, OUT) && gnd !== undefined) {
      const input = at(IN), out = at(OUT), low = net[gnd], stated = voltsFromNet(out);
      let volts = regulatorVolts(c.value) ?? (c.part?.mpn ? regulatorVolts(c.part.mpn) : null);
      if (/ADJ/i.test(name) || (volts === null && low !== GND)) {
        // Adjustable: keeps 1.25 V between its output and the pin in the middle of the divider.
        volts = 1.25;
      } else volts ??= stated;
      if (volts === null || /79[LM]?\d\d/.test(name)) {
        note(volts === null ? 'The output voltage of these regulators is not known, so they are left out' : 'Regulators for negative voltages are left out', ref);
        wants.add(input);
        return;
      }
      const en = pinNamed(sym, /^(EN|CE|N?SHDN|ON|STBY|ENABLE)$/i);
      parts.push({ ref, kind: 'ldo', in: input, out, gnd: low, en: en && !alone(net[en]) ? net[en] : undefined, model: regulatorModel(name, volts) });
      fact(p, 'ldo', { amps: regulatorModel(name, volts).limit });
      wants.add(input);
      driven.set(out, ref);
      if (en && !alone(net[en])) enables.add(net[en]);
      plan.rails.push({ net: out, volts: low === GND ? volts : stated ?? volts, by: ref });
      return;
    }
    // Anything else only draws current from its supplies.
    const power = [...new Set(sym.pins.filter((q) => q.type === 'power_in' || /^(VCC\w*|VDD\w*|VBAT|VSYS|3V3|AVDD|DVDD|VIO)$/i.test(q.name)).map((q) => net[q.number]).filter((n) => n !== GND && !n.startsWith(`${ref}.`)))];
    if (/RP2040/i.test(name) && has(/^VREG_VOUT$/i)) {
      const core = at(/^VREG_VOUT$/i), from = at(/^VREG_VIN$/i);
      parts.push({ ref: `${ref} core regulator`, kind: 'ldo', in: from, out: core, gnd: GND, model: { volts: 1.1, limit: 0.15, drop: 0.05, dropOhms: 1, quiescent: 5e-5 } });
      driven.set(core, ref);
      plan.rails.push({ net: core, volts: 1.1, by: ref });
    }
    if (!power.length) {
      note('These parts are not simulated', ref);
      return;
    }
    note('These chips are not simulated; they only draw current from their supplies, and their other pins do nothing', ref);
    const all = chipCurrent(`${name} ${sym.name}`);
    for (const n of power) {
      wants.add(n);
      load(n, all / power.length, ref);
    }
  }

  // --------------------------------------------------------------- where power comes in
  /** Nets that get their voltage through something that merely passes it on. */
  const passed = (from: Iterable<string>): Set<string> => {
    const seen = new Set(from), todo = [...seen], coils = new Set(switchers.map((s) => s.inductor));
    const links = new Map<string, string[]>();
    const link = (a: string, b: string): void => void links.set(a, [...(links.get(a) ?? []), b]);
    for (const p of parts) {
      if ((p.kind === 'bead' || p.kind === 'resistor' || p.kind === 'inductor') && p.ohms <= 10 || (p.kind === 'bead')) {
        if (coils.has(p.ref)) continue;
        link(p.a, p.b);
        link(p.b, p.a);
      } else if (p.kind === 'diode') link(p.a, p.k);
      else if (p.kind === 'mosfet') {
        link(p.d, p.s);
        link(p.s, p.d);
      }
    }
    while (todo.length) {
      for (const n of links.get(todo.pop()!) ?? []) {
        if (n === GND || seen.has(n)) continue;
        seen.add(n);
        todo.push(n);
      }
    }
    return seen;
  };
  for (const b of placed.values()) {
    if (!/^(BT|BAT)\d/i.test(b.c.ref)) continue;
    const nets = [...new Set(Object.values(b.net))], plus = nets.find((n) => n !== GND);
    const volts = /(\d+(?:\.\d+)?)\s*V/i.exec(b.c.value)?.[1];
    if (!plus || !nets.includes(GND)) continue;
    const there = plan.supplies.find((s) => s.net === plus);
    if (there) there.volts = volts ? Number(volts) : there.volts;
    else plan.supplies.push({ net: plus, volts: volts ? Number(volts) : /CR20|coin/i.test(b.c.value) ? 3 : 3.7, ohms: /CR20|coin/i.test(b.c.value) ? 10 : BATTERY_OHMS, battery: true, off: false, assumed: !volts });
  }
  const connectorsOn = (net: string): SchComponent[] => (onNet.get(net) ?? []).filter((q) => CONNECTOR.test(q.ref)).map((q) => placed.get(q.ref)!.c);
  const guess = (net: string): number => {
    if (/BAT/i.test(net)) return 3.7;
    const needs = parts.flatMap((p) => ((p.kind === 'ldo' || p.kind === 'converter') && p.in === net ? [p] : []));
    const highest = Math.max(0, ...needs.map((p) => plan.rails.find((r) => r.by === p.ref)?.volts ?? 0));
    if (needs.some((p) => p.kind === 'converter' && p.model.kind !== 'step-down')) return highest > 5.5 ? 5 : 3.7;
    if (highest) return [5, 9, 12, 24, 36].find((v) => v >= highest * 1.4) ?? highest * 1.5;
    return /MOT|^VM/i.test(net) ? 6 : /3V|IO/i.test(net) ? 3.3 : 5;
  };
  const score = (net: string): number => {
    const c = connectorsOn(net);
    return (c.length ? 4 : 0) + (c.some((k) => /USB|IN\b|INPUT|DC|PWR|POWER|BAT|SUPPLY/i.test(`${k.ref} ${k.value}`)) ? 4 : 0) + (/VBUS|VIN|BAT|IN\b|INPUT|RAW|MOT/i.test(net) ? 3 : 0) + (wants.has(net) ? 2 : 0) + Math.min(1, Math.abs(voltsFromNet(net) ?? 0) / 100);
  };
  const candidates = plan.nets
    .filter((n) => !driven.has(n) && (voltsFromNet(n) || wants.has(n) || (isPowerNetName(n) && !/^Net-/.test(n))))
    .sort((a, b) => score(b) - score(a));
  for (const net of candidates) {
    // Two inputs that meet behind a switch or diodes are both supplies, but what one of them already reaches is not.
    const reached = passed([...driven.keys(), ...plan.supplies.map((s) => s.net)]);
    if (reached.has(net) && !connectorsOn(net).some((k) => /USB/i.test(`${k.ref} ${k.value} ${k.symbolId}`))) continue;
    const stated = voltsFromNet(net);
    plan.supplies.push({ net, volts: stated ?? guess(net), ohms: SOURCE_OHMS, battery: false, off: false, assumed: stated === null });
  }
  for (const [net, s] of Object.entries(set.supplies ?? {})) {
    let there = plan.supplies.find((x) => x.net === net);
    if (!there) {
      if (!plan.nets.includes(net) || s.off) continue;
      plan.supplies.push((there = { net, volts: voltsFromNet(net) ?? 5, ohms: SOURCE_OHMS, battery: false, off: false, assumed: false }));
    }
    if (s.volts !== undefined) Object.assign(there, { volts: s.volts, assumed: false });
    there.off = !!s.off;
    there.offAt = s.offAt;
  }
  const fed = new Set(plan.supplies.map((s) => s.net));
  // What a net is named for is what it should have, also behind a bead or a switch.
  const reached = passed([...driven.keys(), ...fed]);
  for (const net of plan.nets) {
    const v = voltsFromNet(net);
    if (v && !fed.has(net) && reached.has(net) && !plan.rails.some((r) => r.net === net)) plan.rails.push({ net, volts: v });
  }

  // A transistor that switches what is plugged into a connector: without it there would be nothing to switch.
  const reachedNow = passed([...fed, ...driven.keys()]);
  for (const t of [...parts]) {
    if (t.kind !== 'mosfet' && t.kind !== 'bjt') continue;
    const sink = t.kind === 'mosfet' ? t.d : t.c;
    if (sink === GND || fed.has(sink) || driven.has(sink) || parts.some((p) => p !== t && p.kind !== 'diode' && p.kind !== 'capacitor' && 'a' in p && (p.a === sink || p.b === sink))) continue;
    for (const j of connectorsOn(sink)) {
      const other = [...new Set(Object.values(placed.get(j.ref)!.net))].find((n) => n !== sink && (n === GND || reachedNow.has(n)));
      // A high-side switch feeds a load to ground, a low-side one hangs the load on the supply.
      const source = t.kind === 'mosfet' ? t.s : t.e, from = source === GND ? other : GND, across = plan.supplies.find((x) => x.net === (source === GND ? other : source))?.volts ?? voltsFromNet(source === GND ? other ?? '' : source);
      if (!from || (source === GND && from === GND) || !across) continue;
      const given = project.board.rules.netCurrents?.[sink] ?? (source === GND ? project.board.rules.netCurrents?.[from] : undefined), amps = given ?? 0.5;
      parts.push({ ref: `load on ${j.ref}`, kind: 'resistor', a: from, b: sink, ohms: Math.abs(across) / amps });
      note(`A load of ${Number(amps.toPrecision(2))} A is taken to be connected here`, j.ref);
      break;
    }
  }

  // Outputs of supplies with nothing on them yet: something will be connected there.
  const takers = new Set(parts.flatMap((p) => (p.kind === 'mosfet' ? [p.d, p.s] : p.kind === 'bjt' ? [p.c, p.e] : p.kind === 'motor' ? [p.a, p.b] : [])));
  for (const [net, by] of driven) {
    const f = facts[by]?.kind;
    if (f !== 'ldo' && f !== 'converter' && f !== 'mux') continue;
    const out = [...passed([net])].filter((n) => n === net || !driven.has(n));
    if (out.some((n) => asked.has(n) || wants.has(n) || takers.has(n))) continue;
    asked.set(out.find((n) => connectorsOn(n).length) ?? net, { amps: f === 'ldo' ? 0.1 : 0.5, refs: [] });
  }
  const stated = project.board.rules.netCurrents ?? {};
  for (const net of new Set([...asked.keys(), ...Object.keys(stated), ...Object.keys(set.loads ?? {})])) {
    // The current stated for what a transistor switches is that of the load it switches, which is a part of its own here.
    if (!plan.nets.includes(net) || ((fed.has(net) || takers.has(net)) && !asked.has(net) && !set.loads?.[net])) continue;
    const a = asked.get(net), own = set.loads?.[net];
    const amps = own?.amps ?? stated[net] ?? a?.amps ?? 0;
    const why = own ? 'set by you' : stated[net] !== undefined ? 'the current stated for this net' : a!.refs.length ? a!.refs.join(', ') : 'whatever is connected there (assumed)';
    plan.loads.push({ net, amps, stepAt: own?.stepAt, stepTo: own?.stepTo, assumed: !own && stated[net] === undefined, why });
  }

  // ------------------------------------------------------------------ signals
  const supplied = passed([...fed, ...driven.keys()]);
  /** Nets that a signal at `net` gets to through one resistor or capacitor, and the net itself. */
  const near = (net: string): { net: string; via: SimPart | null }[] => [{ net, via: null }, ...parts.flatMap((p) => ((p.kind === 'resistor' || p.kind === 'capacitor') && (p.a === net || p.b === net) ? [{ net: p.a === net ? p.b : p.a, via: p as SimPart }] : []))];
  /** Nothing on this net could give it a voltage, or only the outside or a chip that is not simulated. */
  const open = (net: string): boolean => {
    const here = onNet.get(net) ?? [];
    if (here.some((q) => CONNECTOR.test(q.ref) || (!facts[q.ref] && /^(U|IC|A)\d/i.test(q.ref) && placed.get(q.ref)!.sym.pins.find((k) => k.number === q.pin)?.type !== 'power_in'))) return true;
    if (/^Net-/.test(net) || !here.every((q) => /^(R|C|TP)\d/i.test(q.ref) || inputs.has(net))) return false;
    // A resistor to a supply or to an output holds it; one to ground only pulls it down until a signal comes.
    return !near(net).some((n) => n.via?.kind === 'resistor' && n.net !== GND && (supplied.has(n.net) || driven.has(n.net)));
  };
  const own = (net: string): boolean => set.signals?.[net] !== undefined;
  const free = plan.nets.filter((n) => !supplied.has(n) && open(n));
  for (const net of free) {
    const to = near(net).filter((n) => n.net !== GND && !supplied.has(n.net));
    // The far end of the resistor in front of a gate is where the signal comes in, not the gate.
    if (own(net) || (inputs.has(net) && to.some((n) => n.via?.kind === 'resistor' && (own(n.net) || (free.includes(n.net) && !inputs.has(n.net)))))) continue;
    const work = to.map((n) => inputs.get(n.net)).find(Boolean);
    const led = to.flatMap((n) => parts.filter((p) => p.kind === 'diode' && facts[p.ref]?.kind === 'led' && (p.a === n.net || p.k === n.net)))[0];
    const top = Math.min(...[3.3, ...plan.supplies.map((s) => (s.volts > 0 ? s.volts : Infinity))]);
    if (work?.wave === 'audio') {
      // Straight onto the pin it has to carry the resting voltage; through a capacitor it does not.
      const coupled = to.some((n) => n.via?.kind === 'capacitor' && inputs.get(n.net));
      const split = plan.supplies.some((s) => s.volts < 0 && !s.off);
      plan.signals.push({ net, wave: { kind: 'sine', offset: coupled || split ? 0 : 0.5, amplitude: 0.1, hertz: 1000 }, assumed: true, why: work.what });
    } else if (work || led) plan.signals.push({ net, wave: { kind: 'pulse', low: 0, high: top, period: 1e-3, duty: 0.5 }, assumed: true, why: work?.what ?? led!.ref });
    else if (enables.has(net) && !to.some((n) => n.via?.kind === 'resistor')) plan.signals.push({ net, wave: { kind: 'steady', volts: top }, assumed: true, why: 'switches a supply on' });
  }
  for (const [net, wave] of Object.entries(set.signals ?? {})) {
    if (plan.nets.includes(net) && !fed.has(net)) plan.signals.push({ net, wave, assumed: false, why: inputs.get(net)?.what ?? 'set by you' });
  }
  // The inputs of one bridge are not to be driven alike, or the motor never turns.
  for (const p of parts) {
    if (p.kind !== 'bridge') continue;
    const s = plan.signals.find((k) => k.net === p.pins.in2 && k.assumed);
    if (s && plan.signals.some((k) => k.net === p.pins.in1)) s.wave = { kind: 'steady', volts: 0 };
  }

  const sweeps = set.mode === 'frequency' && !!set.input && plan.nets.includes(set.input);
  if (!sweeps && !plan.supplies.some((s) => !s.off && s.volts) && !plan.signals.some((s) => s.wave)) plan.problem = 'Nothing feeds this circuit: no supply was found. Name the supply net by its voltage, such as +5V, or add one here.';
  else if (!parts.length) plan.problem = 'None of the parts on the schematic can be simulated.';
  plan.duration = set.duration ?? lookFor(plan, stiffNets(plan, driven));
  plan.notes = [...left].map(([text, refs]) => ({ text, refs }));
  return plan;
}

/** Nets whose voltage something holds. */
function stiffNets(plan: SimPlan, driven: Map<string, string>): Set<string> {
  return new Set([GND, ...plan.supplies.map((s) => s.net), ...driven.keys(), ...plan.signals.filter((s) => s.wave).map((s) => s.net)]);
}

/** A round number of at least x: 1, 2 or 5 times a power of ten. */
const roundUp = (x: number): number => {
  const p = 10 ** Math.floor(Math.log10(x));
  return Number(([1, 2, 5, 10].find((k) => k * p >= x * 0.999)! * p).toPrecision(3));
};

/** How long it takes until everything has happened: start-up, slow capacitors, a few periods of what repeats. */
function lookFor(plan: SimPlan, stiff: Set<string>): number {
  let t = 1e-3;
  for (const c of plan.parts) {
    if (c.kind !== 'capacitor') continue;
    const net = stiff.has(c.a) ? c.b : c.a;
    if (stiff.has(net)) continue;
    let g = 0;
    for (const r of plan.parts) if (r.kind === 'resistor' && (r.a === net || r.b === net)) g += 1 / r.ohms;
    if (g > 0) t = Math.max(t, (6 * c.farads) / g);
  }
  for (const p of plan.parts) {
    if (p.kind === 'timer') {
      // Six periods of the usual circuit: through both resistors up, through one down.
      const c = plan.parts.find((k) => k.kind === 'capacitor' && (k.a === p.pins.thr || k.b === p.pins.thr));
      const ohms = plan.parts.reduce((s, k) => s + (k.kind === 'resistor' && [k.a, k.b].some((n) => n === p.pins.dis) ? k.ohms * ([k.a, k.b].includes(p.pins.thr) ? 2 : 1) : 0), 0);
      if (c?.kind === 'capacitor') t = Math.max(t, 6 * 0.7 * ohms * c.farads);
    }
  }
  for (const s of plan.signals) {
    if (s.wave?.kind === 'pulse') t = Math.max(t, 5 * s.wave.period);
    if (s.wave?.kind === 'sine') t = Math.max(t, 5 / s.wave.hertz);
  }
  const chips = plan.parts.filter((p) => p.kind === 'converter');
  t = Math.min(t, 5);
  // Converters take many steps per cycle, so no longer than is needed to see them start and settle.
  if (chips.length) t = Math.min(Math.max(...chips.map((p) => p.kind === 'converter' ? 2.5 * p.model.softStart + 1500 / p.model.hertz : 0)), 0.02);
  for (const b of plan.buttons) if (b.at !== undefined) t = Math.max(t, 1.5 * (b.at + (b.for ?? 0)));
  for (const s of plan.supplies) if (s.offAt !== undefined) t = Math.max(t, 1.5 * s.offAt);
  for (const l of plan.loads) if (l.stepAt !== undefined) t = Math.max(t, 1.5 * l.stepAt);
  for (const p of plan.parts) if (p.kind === 'mux') t = Math.max(t, (1.5 * Math.max(0, ...plan.supplies.map((s) => s.volts))) / p.slew);
  return roundUp(t);
}
