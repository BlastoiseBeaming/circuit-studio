// How warm things get: regulators, resistors and diodes by the power they turn
// into heat, tracks by the current they carry.
//
// Voltages are read from the names of the nets. Currents have to be given
// (rules.netCurrents: the most a net has to deliver); from there they are followed
// back through regulators, fuses and beads to where the power comes in. What is
// not known is not guessed at, so silence means "cannot tell" as well as "fine".
//
// The temperatures are estimates. How well a package gets rid of its heat is taken
// from typical datasheet figures, between little copper and plenty of it, by how
// much copper this board really has at the part; that is good to some 30 %, enough
// to tell "fine" from "burns your finger" and not more.
import type { CopperLayer, DesignRules, FootprintDef, PinUse, Project, Violation } from './types';
import { copperOf, isInner, RISE, viaAmps, widthForCurrent, widthOn } from './ampacity';
import { type CopperItem, copperItems } from './board';
import { isGroundNetName, isPowerNetName } from './build';
import { type Carried, carried, drawnTogether, netCopper, type NetCopper, withPourWidths } from './flow';
import { buildNetlist } from './netlist';
import { padPrim } from './shapes';
import { findSwitchers, type CircuitPart } from './switcher';
import { voltsFromNet } from './volts';
import { pointInFill, zoneFills } from './zones';
import { parsePassiveQuery } from '../parts/passives';
import { findFootprint, findSymbol } from '../library';

export { widthForCurrent } from './ampacity';

/** Air around the board, C: a warm room, or a box that is not closed. */
export const AMBIENT = 30;
/** From here on a chip is called too hot. They stop working, or switch off, at 125 to 150 C inside. */
export const HOT = 110;
/** What a switching regulator of this size typically delivers of what it takes, and how much of the loss is in the chip rather than the coil. */
const EFFICIENCY = 0.9, IN_CHIP = 0.6;
/** Converter chips have their die soldered to the leads, which lets a small package do better than with a linear regulator in it. */
const SOLDERED = 0.65;

// ------------------------------------------------------------------ copper

/** Width for new tracks of a net: what the person set, or else what its current needs on an outside layer. */
export function trackWidthOf(rules: DesignRules, net: string): number {
  const set = rules.netWidths?.[net];
  if (set !== undefined) return set;
  const amps = rules.netCurrents?.[net];
  return amps ? Math.max(rules.trackWidth, Math.min(2, Math.ceil(widthForCurrent(amps, RISE, copperOf(rules).outer) * 20) / 20)) : rules.trackWidth;
}

// ----------------------------------------------------------------- packages

interface Package {
  name: string;
  /** Degrees per watt from chip to air: with hardly any copper, and with plenty. */
  bare: number;
  plenty: number;
}

/** Thermal figures of a package, or null when it is not a known kind. */
export function packageOf(fp: FootprintDef | undefined): Package | null {
  if (!fp) return null;
  const n = `${fp.id} ${fp.name}`.toUpperCase();
  const pads = fp.pads.filter((p) => p.type !== 'npth');
  const numbers = new Set(pads.map((p) => p.number).filter(Boolean)).size;
  const area = (p: (typeof pads)[number]): number => p.w * p.h;
  const total = pads.reduce((s, p) => s + area(p), 0);
  const center = pads.find((p) => Math.abs(p.x) < 0.6 && Math.abs(p.y) < 0.6 && area(p) > 1 && area(p) > (total / pads.length) * 2);
  const is = (re: RegExp): boolean => re.test(n);
  if (is(/SOT-?223/)) return { name: 'SOT-223', bare: 110, plenty: 50 };
  if (is(/SOT-?89/)) return { name: 'SOT-89', bare: 130, plenty: 55 };
  if (is(/TO-?252|DPAK/) && !is(/D2PAK|TO-?263/)) return { name: 'DPAK', bare: 90, plenty: 35 };
  if (is(/TO-?263|D2PAK/)) return { name: 'D2PAK', bare: 65, plenty: 25 };
  if (is(/TO-?220/)) return { name: 'TO-220 without a heat sink', bare: 62, plenty: 62 };
  if (is(/TO-?92/)) return { name: 'TO-92', bare: 160, plenty: 160 };
  if (is(/SOT-?23|TSOT|SC-?74/)) return numbers <= 3 ? { name: 'SOT-23', bare: 320, plenty: 200 } : { name: 'SOT-23', bare: 220, plenty: 120 };
  if (is(/SC-?70|SOT-?3[26]3|SOT-?353/)) return { name: 'SC-70', bare: 400, plenty: 260 };
  if (is(/D_SMA|_SMA[_ ]|DO-?214AC/)) return { name: 'SMA', bare: 110, plenty: 70 };
  if (is(/D_SMB|_SMB[_ ]|DO-?214AA/)) return { name: 'SMB', bare: 90, plenty: 55 };
  if (is(/SOD-?123/)) return { name: 'SOD-123', bare: 300, plenty: 180 };
  if (is(/SOD-?323/)) return { name: 'SOD-323', bare: 420, plenty: 280 };
  if (is(/[QD]FN|SON|MLF|LGA/) || (center && is(/IC|EP/) && !is(/SOIC|SOP/))) {
    const size = Math.max(...pads.map((p) => Math.max(Math.abs(p.x) + p.w / 2, Math.abs(p.y) + p.h / 2))) * 2;
    if (size < 3) return { name: 'leadless package', bare: 130, plenty: 65 };
    return size < 5 ? { name: 'leadless package', bare: 90, plenty: 45 } : { name: 'leadless package', bare: 60, plenty: 28 };
  }
  if (is(/TSSOP|MSOP|SSOP/)) return center ? { name: 'TSSOP with heat pad', bare: 95, plenty: 40 } : { name: 'TSSOP', bare: 150, plenty: 95 };
  if (is(/SOIC|SOP|SO-?8/)) return center ? { name: 'SOIC with heat pad', bare: 95, plenty: 40 } : { name: 'SOIC', bare: 140, plenty: 85 };
  if (is(/[LT]QFP/)) return { name: 'QFP', bare: 70, plenty: 45 };
  if (is(/DIP/)) return { name: 'DIP', bare: 100, plenty: 85 };
  return null;
}

/** Power chip resistors and the usual axial ones take at 70 C, W. */
export const RESISTOR_WATTS: [RegExp, string, number][] = [
  [/0201/, '0201', 0.05], [/0402/, '0402', 0.063], [/0603/, '0603', 0.1], [/0805/, '0805', 0.125], [/1206/, '1206', 0.25], [/1210/, '1210', 0.5], [/2512/, '2512', 1], [/Axial/i, 'axial', 0.25],
];

// ------------------------------------------------------------- the circuit

interface Circuit {
  parts: (CircuitPart & { footprintId?: string })[];
  volts: (net: string) => number | null;
  /** Current a net has to deliver, as far as it follows from what was given. */
  amps: (net: string) => number | null;
  linear: { ref: string; value: string; input: string; output: string; footprintId?: string; inputPads: string[]; outputPads: string[] }[];
  switching: ReturnType<typeof findSwitchers>;
  /** What a pin is called on its symbol, and what kind it is; empty when nothing says. */
  pinName: (ref: string, pin: string) => string;
  pinType: (ref: string, pin: string) => string;
  /** What somebody said a pin is for. */
  pinUse: (ref: string, pin: string) => PinUse | undefined;
  /** The two-pin diodes: which way they pass current, and whether they pass any on at all. */
  diodes: Map<string, Diode>;
  /** Current can come out of this net: it is a supply, or is reached from one. The net between a chip and a transistor's gate is not. */
  feeds: (net: string) => boolean;
}

interface Diode {
  /** The net current comes from, and the one it goes on to. */
  from: string;
  to: string;
  /** A Zener or a transient suppressor: it clamps a voltage, and no current goes on through it in normal use. */
  clamp: boolean;
}

const IN = /^(P?V?IN\d*|VI|INPUT|VCC_?IN|VDD_?IN)$/i, OUT = /^(P?V?OUT\d*|VO|OUTPUT|VOUT\/TAB|TAB)$/i;
const SERIES = /^(FB|F|L|D)\d/i;
/**
 * Diodes that hold a voltage down instead of passing current on, by what they are called: Zeners (BZT52, BZX84, MMSZ,
 * 1N47xx, 1N52xx ...) and transient suppressors (SMAJ, SMBJ, P6KE, PESD ...). 1N58xx are Schottky diodes and are not meant.
 */
const CLAMP = /zener|tvs|suppress|\bBZ[TXVDG]\d|\bMM[SB]Z\d|\b1N(47|52|53|59)\d\d|\bSM[ABCDF]J\d|\bP[46]KE\d|\bP?ESD/i;
const CATHODE = /^(K|C|CATHODE|KATHODE|-)$/i;

/**
 * What was read of a design, kept for as long as the design is the same object: a project is never changed where
 * it lies (every edit makes a new one), and one board check asks for this three times over.
 */
const circuits = new WeakMap<Project, Circuit>();
const read = (project: Project): Circuit => circuits.get(project) ?? circuits.set(project, readCircuit(project)).get(project)!;

function readCircuit(project: Project): Circuit {
  const { netlist } = buildNetlist(project);
  const parts = netlist.components.map((c) => ({ ref: c.ref, value: c.value, footprintId: c.footprintId, padNets: {} as Record<string, string> }));
  const byRef = new Map(parts.map((p) => [p.ref, p]));
  for (const [key, net] of Object.entries(netlist.pinNet)) {
    const dot = key.lastIndexOf('.');
    const p = byRef.get(key.slice(0, dot));
    if (p) p.padNets[key.slice(dot + 1)] = net;
  }
  const switching = findSwitchers(project, parts);
  const chips = new Set(switching.map((s) => s.chip)), coils = new Set(switching.map((s) => s.inductor)), diodes = new Set(switching.map((s) => s.diode));
  const names = new Map<string, string>(), kinds = new Map<string, string>(), uses = new Map<string, PinUse>();
  for (const sheet of project.sheets) {
    for (const c of sheet.components) {
      for (const pin of findSymbol(project, c.symbolId)?.pins ?? []) {
        if (names.has(`${c.ref}.${pin.number}`)) continue;
        names.set(`${c.ref}.${pin.number}`, pin.name);
        kinds.set(`${c.ref}.${pin.number}`, pin.type);
      }
      for (const [pin, use] of Object.entries(c.pinUse ?? {})) uses.set(`${c.ref}.${pin}`, use);
    }
  }

  // Which way each two-pin diode passes current: into the net at its cathode. The cathode is the pin called so, else
  // pin 1 (as everywhere in this program). A diode on a rail is by no means in the way of the rail's current: a
  // Zener from a rail to a transistor's gate was once taken to carry the rail's 5 A and to reach 1800 degrees.
  const passing = new Map<string, Diode>();
  for (const sheet of project.sheets) {
    for (const c of sheet.components) {
      const p = byRef.get(c.ref);
      if (!p || !/^D\d/i.test(c.ref) || passing.has(c.ref)) continue;
      const pins = Object.keys(p.padNets);
      if (pins.length !== 2 || p.padNets[pins[0]] === p.padNets[pins[1]]) continue;
      const sym = findSymbol(project, c.symbolId);
      const k = sym?.pins.find((q) => CATHODE.test(q.name) && q.number in p.padNets)?.number ?? (pins.includes('1') ? '1' : pins[0]);
      const a = pins.find((n) => n !== k)!;
      passing.set(c.ref, { from: p.padNets[a], to: p.padNets[k], clamp: CLAMP.test(`${c.value} ${c.symbolId} ${sym?.name ?? ''} ${c.part?.mpn ?? ''} ${c.part?.description ?? ''}`) });
    }
  }

  const linear: Circuit['linear'] = [];
  for (const sheet of project.sheets) {
    for (const c of sheet.components) {
      const sym = findSymbol(project, c.symbolId), p = byRef.get(c.ref);
      if (!sym || sym.power || !p || chips.has(c.ref) || sym.pins.length < 3 || sym.pins.length > 12) continue;
      const isIn = (name: string): boolean => IN.test(name), isOut = (name: string, type: string): boolean => OUT.test(name) || type === 'power_out';
      const on = (test: (name: string, type: string) => boolean): string[] => [...new Set(sym.pins.filter((k) => test(k.name, k.type)).map((k) => p.padNets[k.number]).filter((n) => n && !isGroundNetName(n)))];
      const inputs = on(isIn), outputs = on(isOut).filter((n) => !inputs.includes(n));
      const a = inputs.length === 1 ? voltsFromNet(inputs[0]) : null, b = outputs.length === 1 ? voltsFromNet(outputs[0]) : null;
      if (a === null || b === null || a <= b || b <= 0) continue;
      const pads = (test: (name: string, type: string) => boolean, net: string): string[] => sym.pins.filter((k) => test(k.name, k.type) && p.padNets[k.number] === net).map((k) => k.number);
      linear.push({ ref: c.ref, value: c.value, input: inputs[0], output: outputs[0], footprintId: c.footprintId, inputPads: pads(isIn, inputs[0]), outputPads: pads(isOut, outputs[0]) });
    }
  }

  const given = project.board.rules.netCurrents ?? {};
  // A net that can deliver current: one a current is stated for, one whose name says it is a supply, the output of a
  // regulator, or one reached from such a net through a fuse, a bead, a coil or a diode the way it passes. A diode
  // whose anode sits on anything else (a gate, a signal) has nothing behind it to push a rail's current through it.
  const fed = new Map<string, boolean>();
  const feeds = (net: string, seen: ReadonlySet<string> = new Set()): boolean => {
    const known = fed.get(net);
    if (known !== undefined) return known;
    if (seen.has(net)) return false;
    const past = new Set(seen).add(net);
    let yes = !!given[net] || voltsFromNet(net) !== null || isPowerNetName(net) || linear.some((r) => r.output === net) || switching.some((r) => r.output === net || r.beyond.includes(net));
    for (const p of parts) {
      if (yes) break;
      const nets = Object.values(p.padNets);
      if (!SERIES.test(p.ref) || nets.length !== 2 || !nets.includes(net) || nets[0] === nets[1]) continue;
      const d = passing.get(p.ref);
      if (d && (d.clamp || d.to !== net)) continue;
      yes = feeds(nets[0] === net ? nets[1] : nets[0], past);
    }
    // Only what was asked for itself is kept: on the way, a net may have been left out because it was being asked about.
    if (!seen.size || yes) fed.set(net, yes);
    return yes;
  };
  const demand = (net: string, seen: ReadonlySet<string>): number => {
    if (given[net]) return given[net];
    if (seen.has(net) || isGroundNetName(net)) return 0;
    const past = new Set(seen).add(net);
    let sum = 0;
    for (const r of linear) if (r.input === net) sum += demand(r.output, past);
    for (const s of switching) {
      if (s.input !== net) continue;
      const a = voltsFromNet(s.input), b = voltsFromNet(s.output) ?? s.beyond.map(voltsFromNet).find((v) => v !== null) ?? null;
      if (a && b) sum += (demand(s.output, past) * b) / (a * EFFICIENCY);
    }
    // On through fuses, beads and diodes to what lies behind them. Through a diode only the way it passes current,
    // and not at all through one that only clamps.
    for (const p of parts) {
      if (!SERIES.test(p.ref) || coils.has(p.ref) || diodes.has(p.ref)) continue;
      const nets = Object.values(p.padNets);
      if (nets.length !== 2 || !nets.includes(net) || nets[0] === nets[1]) continue;
      const d = passing.get(p.ref);
      if (d && (d.clamp || d.from !== net || !feeds(net))) continue;
      sum += demand(nets[0] === net ? nets[1] : nets[0], past);
    }
    return sum;
  };
  const known = new Map<string, number | null>();
  const amps = (net: string): number | null => {
    if (!Object.keys(given).length) return null;
    if (!known.has(net)) known.set(net, demand(net, new Set()) || null);
    return known.get(net)!;
  };
  return { parts, volts: voltsFromNet, amps, linear, switching, diodes: passing, feeds: (net) => feeds(net), pinName: (ref, pin) => names.get(`${ref}.${pin}`) ?? '', pinType: (ref, pin) => kinds.get(`${ref}.${pin}`) ?? '', pinUse: (ref, pin) => uses.get(`${ref}.${pin}`) };
}

// ----------------------------------------------------------------- warm parts

export interface PartHeat {
  ref: string;
  value: string;
  /** Power turned into heat, W. Null when the current is not known. */
  watts: number | null;
  /** How that comes about, in words. */
  why: string;
  /** Watts it may have here, and in what package. */
  limit: number;
  packageName: string;
  /** Estimated temperature inside, for parts that are judged by it. */
  celsius: number | null;
  /** Largest current that is fine, for regulators and diodes. */
  maxAmps: number | null;
  /** Net whose copper takes the heat away. */
  coolingNet?: string;
  /** Net whose current decides. */
  currentNet?: string;
  kind: 'linear' | 'switching' | 'diode' | 'resistor';
}

const num = (v: number, digits = 2): string => String(Number(v.toPrecision(digits)));
export const amount = (a: number): string => (a < 0.1 ? `${num(a * 1000)} mA` : `${num(a)} A`);
const power = (w: number): string => (w < 0.1 ? `${num(w * 1000)} mW` : `${num(w)} W`);

/**
 * What every part that can be judged turns into heat. `cooling` tells how good the copper at a part is,
 * from 0 (none) to 1 (plenty); without it a moderate amount is taken, as befits a schematic.
 */
export function partHeat(project: Project, cooling: (ref: string, net: string | undefined) => number = () => 0.5): PartHeat[] {
  const c = read(project), out: PartHeat[] = [];
  const thermal = (footprintId: string | undefined, ref: string, net: string | undefined): { theta: number; name: string } | null => {
    let p = packageOf(findFootprint(project, footprintId));
    if (p?.name === 'SOT-23' && c.switching.some((s) => s.chip === ref)) p = { ...p, bare: p.bare * SOLDERED, plenty: p.plenty * SOLDERED };
    return p && { theta: p.plenty + (p.bare - p.plenty) * (1 - cooling(ref, net)), name: p.name };
  };
  const byRef = new Map(c.parts.map((p) => [p.ref, p]));
  const add = (o: Omit<PartHeat, 'limit' | 'celsius' | 'packageName' | 'maxAmps'>, footprintId: string | undefined, perAmp: number): void => {
    const t = thermal(footprintId, o.ref, o.coolingNet);
    if (!t || !(perAmp > 0)) return;
    const limit = (HOT - AMBIENT) / t.theta;
    out.push({ ...o, limit, packageName: t.name, celsius: o.watts === null ? null : AMBIENT + o.watts * t.theta, maxAmps: limit / perAmp });
  };

  for (const r of c.linear) {
    const a = c.volts(r.input)!, b = c.volts(r.output)!, i = c.amps(r.output), fp = findFootprint(project, r.footprintId);
    // The tab or heat pad leads the heat out; on small packages the ground pin does.
    const pads = byRef.get(r.ref)!.padNets, big = fp && [...fp.pads].filter((p) => p.number && pads[p.number]).sort((p, q) => q.w * q.h - p.w * p.h)[0];
    const ground = Object.values(pads).find(isGroundNetName);
    const even = !big || fp.pads.every((p) => Math.abs(p.w * p.h - big.w * big.h) < 0.05 * big.w * big.h);
    add({ ref: r.ref, value: r.value, kind: 'linear', watts: i === null ? null : (a - b) * i, why: i === null ? `drops ${num(a)} V to ${num(b)} V` : `drops ${num(a)} V to ${num(b)} V at ${amount(i)}`, coolingNet: even ? ground : pads[big.number], currentNet: r.output }, r.footprintId, a - b);
  }
  for (const s of c.switching) {
    const b = c.volts(s.output) ?? s.beyond.map(c.volts).find((v) => v !== null) ?? null, i = c.amps(s.output), chip = byRef.get(s.chip)!;
    if (!b) continue;
    const perAmp = b * (1 / EFFICIENCY - 1) * IN_CHIP;
    add({ ref: s.chip, value: chip.value, kind: 'switching', watts: i === null ? null : perAmp * i, why: i === null ? `makes ${num(b)} V` : `makes ${num(b)} V at ${amount(i)}, with typical losses of ${Math.round((1 - EFFICIENCY) * 100)} %`, coolingNet: s.ground, currentNet: s.output }, chip.footprintId, perAmp);
  }
  for (const p of c.parts) {
    const nets = Object.values(p.padNets);
    if (nets.length !== 2 || nets[0] === nets[1]) continue;
    const [a, b] = nets.map(c.volts);
    if (/^D\d/i.test(p.ref)) {
      const catching = c.switching.find((s) => s.diode === p.ref && s.kind === 'step-down');
      if (!catching && nets.some(isGroundNetName)) continue;
      const way = c.diodes.get(p.ref);
      // A Zener or a suppressor holds a voltage down: what it takes then is not the current of the rail it sits on.
      if (!catching && (!way || way.clamp || !c.feeds(way.from))) continue;
      const vf = /SS\d|SK\d|MBR|B[35]\d|BAT|1N58|SCHOTTKY/i.test(`${p.value} ${p.ref}`) ? 0.45 : 0.9;
      // A catch diode conducts while the switch is off.
      const vin = catching && c.volts(catching.input), vout = catching && c.volts(catching.output);
      const share = vin && vout ? 1 - vout / vin : 1;
      // What goes through a diode is what the net behind it draws. Where that is not known, the diode carries what
      // the net in front of it delivers only if it is the one way on from there: a diode that branches off a rail
      // (to an auxiliary supply, say) does not carry the rail's current.
      const side = catching ? catching.output : c.amps(way!.to) !== null ? way!.to : c.amps(way!.from) !== null && onlyWayOn(c, way!.from, p.ref) ? way!.from : undefined;
      const i = side === undefined ? null : c.amps(side);
      if (i === null && !catching) continue;
      add({ ref: p.ref, value: p.value, kind: 'diode', watts: i === null ? null : vf * share * i, why: `has about ${vf} V across it${i === null ? '' : ` at ${amount(i * share)}`}`, coolingNet: nets.find((n) => !isGroundNetName(n)), currentNet: side }, p.footprintId, vf * share);
      continue;
    }
    if (!/^R\d/i.test(p.ref)) continue;
    const ohms = parsePassiveQuery(p.value, 'resistor')?.value;
    const size = RESISTOR_WATTS.find(([re]) => re.test(p.footprintId ?? ''));
    if (!ohms || !size) continue;
    let across: number | null = a !== null && a !== undefined && b !== null && b !== undefined ? Math.abs(a - b) : null;
    let i: number | null = null;
    if (across === null && ohms <= 1) {
      i = nets.map(c.amps).find((v) => v !== null) ?? null;
      if (i !== null) across = i * ohms;
    }
    if (across === null) {
      // A resistor and an LED between two supplies: the LED takes its two volts.
      const mid = nets.find((n) => c.volts(n) === null)!, end = c.volts(nets.find((n) => n !== mid)!);
      const others = c.parts.filter((q) => q !== p && Object.values(q.padNets).includes(mid));
      const led = others.length === 1 && /^(D|LED)\d/i.test(others[0].ref) ? others[0] : null;
      const far = led && c.volts(Object.values(led.padNets).find((n) => n !== mid) ?? '');
      if (led && end !== null && end !== undefined && far !== null && far !== undefined) across = Math.max(0, Math.abs(end - far) - 1.9);
    }
    if (across === null) continue;
    out.push({
      ref: p.ref, value: p.value, kind: 'resistor', watts: (across * across) / ohms, why: i === null ? `has ${num(across)} V across it` : `carries ${amount(i)}`,
      limit: size[2], packageName: size[1], celsius: null, maxAmps: null,
    });
  }
  return out;
}

/** Nothing but this part takes current on from the net: the rest there are capacitors, connectors, test points, and diodes that clamp or feed in. */
function onlyWayOn(c: Circuit, net: string, ref: string): boolean {
  return c.parts.every((q) => {
    if (q.ref === ref || !Object.values(q.padNets).includes(net)) return true;
    const d = c.diodes.get(q.ref);
    return /^(C|J|P|CN|TP)\d/i.test(q.ref) || (!!d && (d.clamp || d.to === net)) || (/^D\d/i.test(q.ref) && Object.values(q.padNets).some(isGroundNetName));
  });
}

/** What is wrong with a part's heat and what helps, or null when all is well. */
function complaint(h: PartHeat, onBoard: boolean): string | null {
  if (h.watts === null || h.watts <= h.limit * (h.kind === 'resistor' ? 0.85 : 1)) return null;
  const name = `${h.ref} (${h.value})`;
  if (h.kind === 'resistor') {
    const next = RESISTOR_WATTS.slice(0, -1).find(([, , w]) => w >= h.watts! * 1.5);
    return `${name} ${h.why} and turns ${power(h.watts)} into heat; a resistor of size ${h.packageName} takes ${power(h.limit)}. ${next ? `Use size ${next[1]}, or a larger value` : 'Use a power resistor, or a larger value'}`;
  }
  const hot = `${name} ${h.why}, which turns about ${power(h.watts)} into heat. In a ${h.packageName}${onBoard ? ' with the copper it has here' : ''} that means roughly ${Math.round(h.celsius! / 5) * 5} °C inside, which is too hot.`;
  const fine = h.maxAmps! > 0.005 ? ` Up to about ${amount(h.maxAmps!)} is fine.` : '';
  const copper = h.coolingNet ? `${onBoard ? 'More copper' : 'A large copper area'} on ${h.coolingNet} at the part` : 'More copper at the part';
  return hot + fine + (h.kind === 'linear' ? ` ${copper}, a larger package or a switching regulator helps` : h.kind === 'switching' ? ` ${copper} with several vias to the other side helps` : ` ${copper} or a larger package helps`);
}

/** The schematic's side of it: power against what the packages take, with moderate copper. */
export function schematicHeat(project: Project): Violation[] {
  const out: Violation[] = [];
  for (const h of partHeat(project)) {
    const text = complaint(h, false);
    if (!text) continue;
    for (const sheet of project.sheets) {
      const c = sheet.components.find((k) => k.ref === h.ref);
      if (c) out.push({ severity: 'warning', code: 'heat', message: text, x: c.x, y: c.y, sheetId: sheet.id, ids: [c.id] });
    }
  }
  return out;
}

// ----------------------------------------------------------------- the board

/** How far heat spreads in copper before it has gone into the air, mm. */
const SPREAD = 12;

/** How good the copper at each part is, from 0 to 1, measured on the board. */
function coolingOn(project: Project): (ref: string, net: string | undefined) => number {
  const { board } = project;
  const fills = board.zones.length ? zoneFills(project) : new Map<string, number[][][]>();
  return (ref, net) => {
    const c = board.components.find((k) => k.ref === ref), fp = c && findFootprint(project, c.footprintId);
    if (!c || !fp || !net) return 0;
    const pads = fp.pads.filter((p) => c.padNets[p.number] === net && p.type !== 'npth');
    if (!pads.length) return 0;
    const pad = pads.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a)), prim = padPrim(c, pad);
    const x = prim.pts.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0) / (prim.pts.length / 2), y = prim.pts.filter((_, i) => i % 2 === 1).reduce((a, b) => a + b, 0) / (prim.pts.length / 2);
    const own: CopperLayer = c.side === 'bottom' ? 'B.Cu' : 'F.Cu';
    const vias = board.vias.filter((v) => v.net === net && Math.hypot(v.x - x, v.y - y) < 4).length + (pad.type === 'thru' ? 4 : 0);
    let area = 0;
    for (const z of board.zones) {
      if (z.net !== net) continue;
      const fill = fills.get(z.id);
      if (!fill?.length) continue;
      let cells = 0;
      for (let dx = -SPREAD; dx <= SPREAD; dx += 1.5) for (let dy = -SPREAD; dy <= SPREAD; dy += 1.5) if (dx * dx + dy * dy <= SPREAD * SPREAD && pointInFill(fill, x + dx, y + dy) >= 0) cells++;
      // Copper on another layer only helps as far as vias lead there.
      area += cells * 2.25 * (z.layer === own ? 1 : Math.min(1, vias / 4));
    }
    for (const t of board.tracks) if (t.net === net && Math.min(Math.hypot(t.x1 - x, t.y1 - y), Math.hypot(t.x2 - x, t.y2 - y)) < SPREAD) area += Math.min(SPREAD, Math.hypot(t.x2 - t.x1, t.y2 - t.y1)) * t.width;
    return area / (area + 120);
  };
}

/** The board's side of it: parts with the copper they really have, and copper too thin for the current that goes through it. */
export function boardHeat(project: Project, items: CopperItem[]): Violation[] {
  const { board } = project, given = board.rules.netCurrents;
  if (!given || !Object.values(given).some((v) => v > 0) || !board.components.length) return [];
  const out: Violation[] = [];
  const idOf = new Map(board.components.map((c) => [c.ref, c]));
  // Before anything is routed or poured there is no copper to judge.
  if (board.tracks.length || board.zones.length) {
    for (const h of partHeat(project, coolingOn(project))) {
      const c = idOf.get(h.ref), text = h.kind === 'resistor' ? null : complaint(h, true);
      if (c && text) out.push({ severity: 'warning', code: 'heat', message: text, x: c.x, y: c.y, ids: [c.id] });
    }
  }
  // Copper to judge is tracks, or a pour: pads joined by an area alone are joined by copper too.
  if (!board.tracks.length && !board.zones.some((z) => !z.keepout)) return out;
  out.push(...thinTracks(project, items));
  return out;
}

/** Where the copper is too thin for a current that goes through it: the warnings of the board check about that, by themselves. */
export const thinTracks = (project: Project, items: CopperItem[], only?: string): Violation[] => thinCopper(project, items, read(project), only);

/**
 * The same asked without the leeway the check gives: every place where the copper carries less than the current
 * stated, at the warming a track is laid out for (by more than a hair: a track laid out for just that current is
 * none). Those the check warns of are among them; the others it lets pass.
 */
export const belowStated = (project: Project, items: CopperItem[], only?: string): Violation[] => thinCopper(project, items, read(project), only, HAIR);
const HAIR = 1.005;

// ------------------------------------------------- copper for the current
//
// A net's current goes through some of its pads for certain: where it comes in or leaves the board, the
// fuses, beads and coils in its way, the power pins of regulators. Between all of those the copper has
// to carry it, counting every way there is at once (vias and tracks side by side add up). Chips are only
// places it may go to: they count where nothing else says where the current goes.

/** Below this a current needs no thought: the thinnest track allowed carries a third of an ampere without getting warm. */
const LEAST = 0.3;
/** The check speaks up where copper gets twice as warm as it should, and then asks for the width that keeps it cool. */
export const LEEWAY = 2 ** 0.44;
/** With nothing to say where a net's current comes in, this many chips at most are tried as the place. */
const TRIED = 12;
/** A resistor of no more than this, in ohms, in the way of a supply is there to measure its current. */
const SHUNT = 1;
/** A capacitor from this many farads on stores energy: what the net carries goes into it and comes out of it. */
const STORE = 0.1;

/** Ohms of a resistor from its value, the small ones included: "10m", "5mR", "R010", "0R01". Null when it cannot be read. */
export function ohmsOf(value: string): number | null {
  const first = value.trim().split(/[\s,/]+/)[0] ?? '';
  const milli = /^(\d+(?:\.\d+)?)m(?:R|Ω|ohms?)?$/.exec(first), coded = /^R(\d+)$/i.exec(first);
  return milli ? Number(milli[1]) / 1000 : coded ? Number(`0.${coded[1]}`) : parsePassiveQuery(first, 'resistor')?.value ?? null;
}
/** Farads of a capacitor that says them outright, "10F 3V": the ones that store energy do. */
const faradsSaid = (value: string): number => Number(/^(\d+(?:\.\d+)?)\s*F\b/.exec(value.trim())?.[1] ?? 0);

/** Pins that measure or switch something and take next to no current, by what they are called. */
const MEASURES = /^[~/]?(N?EN\d*|ENA|ENABLE|N?SHDN|SHUTDOWN|RUN|ON\/?OFF|MODE|SYNC|PG|PGOOD|SS|FREQ|RT|FB\d*|VFB|ADJ|VOS|V?SENSE\w*|[IV]?SNS\w*|CS[PN+-]|ISEN\w*|IS[PN]|SR[PN]|IN[+-]|IN[PN]|AIN\d*|ADC\d*|UVLO|OVP?|ILIM|COMP|VREF|GATE\d*|G\d*|[HL]GATE|[HL]O|[TB]G)$/i;
/** Kinds of pin that carry a signal, not a supply. */
const SIGNAL = new Set(['input', 'output', 'bidirectional', 'tristate', 'open_collector', 'open_emitter', 'no_connect']);
/** The pins of a transistor that its current goes through, either side. */
const CHANNEL: [RegExp, RegExp] = [/^(D\d*|DRAIN\d*|C|COLLECTOR)$/i, /^(S\d*|SOURCE\d*|E|EMITTER)$/i];

interface Terminal {
  ref: string;
  pads: CopperItem[];
  /** The most that goes through it, A. */
  amps: number;
  /** It carries that for certain. A chip is only a place the current may go to. */
  sure: boolean;
  /** What to call it where its reference does not say it: several chips that share a current. */
  name?: string;
  /** What has to be said of the figure where a warning names the part: that it is the most it can be, and why. */
  note?: string;
}

/** Like parts between the same two nets share what goes through: two fuses, shunts, transistors or storage capacitors side by side. */
const alikeOn = (project: Project, part: { value: string }, net: string, far: string | undefined): number =>
  far ? project.board.components.filter((o) => o.value === part.value && [net, far].every((n) => Object.values(o.padNets).includes(n))).length || 1 : 1;
/** The kinds of part by their references: where a current comes onto the board or leaves it, and what stands in its way. */
const CONNECTOR = /^(J|P|CN|CON|USB|USBC|X|BT)\d/i, INLINE = /^(FB|F|L)\d/i;

/** The parts on a net that its current goes through or may go to, with the pads it does so by. */
function terminalsOf(project: Project, c: Circuit, net: string, amps: number, items: CopperItem[]): Terminal[] {
  const pads = new Map<string, CopperItem[]>();
  for (const i of items) {
    if (i.kind !== 'pad' || i.net !== net) continue;
    const ref = i.label.slice(0, i.label.lastIndexOf('.'));
    pads.set(ref, [...(pads.get(ref) ?? []), i]);
  }
  /** What goes through a part that leads on to another net: no more than that one takes. */
  const through = (far: string | undefined): number => {
    const a = far && !isGroundNetName(far) ? c.amps(far) : null;
    return a ? Math.min(amps, a) : amps;
  };
  const alike = (part: { value: string }, far: string | undefined): number => alikeOn(project, part, net, far);
  const out: Terminal[] = [];
  for (const part of project.board.components) {
    const all = pads.get(part.ref);
    if (!all) continue;
    const { ref } = part, pin = (i: CopperItem): string => i.label.slice(ref.length + 1), name = (i: CopperItem): string => c.pinName(ref, pin(i));
    const live = all.filter((i) => c.pinUse(ref, pin(i)) !== 'sense');
    const told = live.filter((i) => c.pinUse(ref, pin(i)) === 'power');
    const add = (list: CopperItem[], a: number, sure: boolean): void => {
      if (list.length && a >= LEAST) out.push({ ref, pads: list, amps: a, sure });
    };
    if (!live.length) continue;
    if (told.length) {
      add(told, amps, true);
      continue;
    }
    const nets = [...new Set(Object.values(part.padNets).filter(Boolean))], far = nets.length === 2 ? nets.find((n) => n !== net) : undefined;

    const sw = c.switching.find((s) => s.chip === ref);
    if (sw) {
      const hot = sw.hot.find((h) => h.net === net && h.at.ref === ref);
      if (hot) {
        const a = c.volts(sw.input), b = c.volts(sw.output) ?? sw.beyond.map(c.volts).find((v) => v !== null) ?? null, load = c.amps(sw.output);
        add(live.filter((i) => hot.at.pads.includes(pin(i))), net === sw.output || !a || !b || !load ? amps : Math.min(amps, (load * b) / (a * EFFICIENCY)), true);
        continue;
      }
      // Between its switch pin and the coil goes what the coil carries, where somebody stated it.
      if (sw.switchNets.includes(net)) {
        add(live, amps, true);
        continue;
      }
      // On its other nets the chip measures, or the coil or a diode carries the current.
      if ([sw.input, sw.output, sw.smooth?.net].includes(net)) continue;
    }
    const lin = c.linear.find((r) => r.ref === ref);
    if (lin && (net === lin.output || net === lin.input)) {
      const mine = net === lin.output ? lin.outputPads : lin.inputPads, own = live.filter((i) => mine.includes(pin(i)));
      add(own.length ? own : live, net === lin.output ? amps : through(lin.output), true);
      continue;
    }
    if (INLINE.test(ref)) {
      add(live, through(far) / alike(part, far), true);
      continue;
    }
    if (/^D\d/i.test(ref)) {
      // A diode only where current goes on through it: not a Zener or a suppressor that hangs on the rail, and not a
      // diode whose anode sits on a signal.
      const d = c.diodes.get(ref);
      if (d && !d.clamp && c.feeds(d.from) && !nets.some(isGroundNetName)) add(live, through(far) / alike(part, far), true);
      continue;
    }
    if (/^R\d/i.test(ref)) {
      // A resistor of next to nothing between two supplies measures the current that goes through it.
      const ohms = ohmsOf(part.value);
      if (ohms !== null && ohms <= SHUNT && far && !isGroundNetName(far) && c.amps(far)) add(live, through(far) / alike(part, far), true);
      continue;
    }
    if (/^C\d/i.test(ref)) {
      if (faradsSaid(part.value) >= STORE) add(live, amps / alike(part, far), true);
      continue;
    }
    if (CONNECTOR.test(ref)) {
      add(live, amps, true);
      continue;
    }
    if (!/^(U|IC|Q|M|K)\d/i.test(ref)) continue;
    const side = (i: CopperItem): number => CHANNEL.findIndex((re) => re.test(name(i)));
    const channel = /^Q\d/i.test(ref) ? live.filter((i) => side(i) >= 0) : [];
    if (channel.length) {
      // A transistor passes on what the net on its other side takes. Where that is not known it is a place like a chip.
      const here = side(channel[0]);
      const beyond = [...new Set(Object.entries(part.padNets).filter(([p, n]) => n && n !== net && CHANNEL[1 - here].test(c.pinName(ref, p))).map(([, n]) => n))];
      const known = beyond.length === 1 && (isGroundNetName(beyond[0]) || !!c.amps(beyond[0]));
      if (channel.every((i) => side(i) === here)) add(channel, known ? through(beyond[0]) / alike(part, beyond[0]) : amps, known);
      continue;
    }
    add(live.filter((i) => !MEASURES.test(name(i)) && !SIGNAL.has(c.pinType(ref, pin(i)))), amps, false);
  }
  return out;
}

// ------------------------------------------------------------ the way back
//
// What goes out on a supply comes back on ground, through the ground pads of the parts it went through: the
// connector it came in by, a transistor that switches it to ground, the ground end of a converter's loop, the
// chips that use it up. The copper between those has to carry it like the copper of the supply. Only what is
// certain counts: a regulator passes its current on and has milliamperes in its ground pin, and so may any chip
// that has a second supply; a capacitor evens the current out and carries none of it.

/**
 * What a converter's loop carries where it closes to ground, A: the coil's current for the part of the time
 * that it goes that way (its effective value, which is what warms copper). Where a voltage is not known from
 * the names of the nets, that part of the time is not known either, and the coil's whole current is taken: it
 * is the most the loop can carry, and `whole` says that it was taken so (a converter whose ground pins hang on
 * a thread went unseen on every board whose nets are called after what they do). Nothing where no current is
 * known, or the loop does not lie on the side that is switched.
 */
function legAmps(c: Circuit, sw: Circuit['switching'][number], h: Circuit['switching'][number]['hot'][number]): { amps: number; whole?: string[] } {
  const a = c.volts(sw.input), b = c.volts(sw.output) ?? sw.beyond.map(c.volts).find((v) => v !== null) ?? null, load = c.amps(sw.output);
  if (a && b && load) {
    // Stepping down, the coil's current goes round by ground while the switch is off; stepping up, while it is on.
    // (The loop that is switched lies on the input of the one and on the output of the other: a converter whose
    // voltages do not fit its kind has no loop on the side that is asked about.)
    if (a > b) return { amps: h.net === sw.input ? load * Math.sqrt(1 - b / a) : 0 };
    return { amps: h.net === sw.output ? ((load * b) / (a * EFFICIENCY)) * Math.sqrt(1 - a / b) : 0 };
  }
  // The coil carries what comes out of a converter that steps down and what goes into one that steps up; one
  // that does either carries the more of the two. (Its loop lies where its kind puts it: nothing is asked of `h`.)
  const into = c.amps(sw.input) ?? 0, out = load ?? 0;
  const coil = sw.kind === 'step-down' ? out : sw.kind === 'step-up' ? into : Math.max(into, out);
  // `whole`: the nets whose voltage would have been needed.
  return coil ? { amps: coil, whole: [...(a ? [] : [sw.input]), ...(b ? [] : [sw.output])] } : { amps: 0 };
}

/**
 * The parts whose current comes back through their pads on a ground net for certain, with how much: found from
 * what goes through them on their supplies (`supplies`: the terminals of every net with a current).
 */
function groundTerminals(project: Project, c: Circuit, ground: string, items: CopperItem[], supplies: Map<string, Terminal[]>): Terminal[] {
  const pads = new Map<string, CopperItem[]>();
  for (const i of items) {
    if (i.kind !== 'pad' || i.net !== ground) continue;
    const ref = i.label.slice(0, i.label.lastIndexOf('.'));
    // A pin that somebody said only measures carries none of it.
    if (c.pinUse(ref, i.label.slice(ref.length + 1)) === 'sense') continue;
    pads.set(ref, [...(pads.get(ref) ?? []), i]);
  }
  // What goes through each part on its supplies for certain: the most of them.
  const most = new Map<string, number>();
  for (const all of supplies.values()) for (const t of all) if (t.sure) most.set(t.ref, Math.max(most.get(t.ref) ?? 0, t.amps));
  const out: Terminal[] = [];
  const add = (ref: string, list: CopperItem[], amps: number, name?: string, note?: string): void => {
    if (list.length && amps >= LEAST) out.push({ ref, pads: list, amps, sure: true, ...(name ? { name } : {}), ...(note ? { note } : {}) });
  };
  /**
   * Whether a chip uses its supply up. One with a second supply may be handing the first one on, as a regulator,
   * a power switch or a charger does, and then next to nothing of it comes back through its ground pin.
   */
  const usesUp = (part: Project['board']['components'][number]): boolean =>
    /^(U|IC|M)\d/i.test(part.ref) && new Set(Object.values(part.padNets).filter((n) => n && !isGroundNetName(n) && c.feeds(n))).size === 1;
  for (const part of project.board.components) {
    const live = pads.get(part.ref);
    if (!live) continue;
    const { ref } = part, pin = (i: CopperItem): string => i.label.slice(ref.length + 1);
    // Where a converter's loop closes: its own ground pins, or the diode that catches the coil's current.
    const legs = c.switching.flatMap((sw) => sw.hot.filter((h) => h.ground.ref === ref).map((h) => ({ sw, h })));
    if (legs.length) {
      const most = legs.map(({ sw, h }) => ({ sw, ...legAmps(c, sw, h) })).sort((p, q) => q.amps - p.amps)[0], unknown = most.whole ?? [];
      add(ref, live.filter((i) => legs.some(({ h }) => h.ground.pads.includes(pin(i)))), most.amps, undefined,
        most.whole ? `${ref} is taken at the whole current of its coil, ${most.sw.inductor}: how much of the time that goes round by ground follows from the voltages, and the name${unknown.length > 1 ? 's' : ''} of ${listed(unknown)} ${unknown.length > 1 ? 'do' : 'does'} not say ${unknown.length > 1 ? 'theirs' : 'its own'} (a name like +5V or 12V0 does)` : undefined);
      continue;
    }
    // What goes through the part on its supplies for certain comes back through it where it is a part that sends
    // it on into ground: a connector, a fuse or a coil in the ground's way, a capacitor that stores it, a chip
    // somebody said carries it.
    const through = most.get(ref) ?? 0;
    if (CONNECTOR.test(ref) || INLINE.test(ref) || /^C\d/i.test(ref) || usesUp(part)) add(ref, live, through);
    else if (/^R\d/i.test(ref)) {
      // A resistor of next to nothing between ground and a net with a current measures that current on its way back.
      const nets = [...new Set(Object.values(part.padNets).filter(Boolean))], far = nets.length === 2 ? nets.find((n) => n !== ground) : undefined;
      const ohms = ohmsOf(part.value), a = far ? c.amps(far) : null;
      if (ohms !== null && ohms <= SHUNT && a) add(ref, live, a / alikeOn(project, part, ground, far));
    } else if (/^Q\d/i.test(ref)) {
      // A transistor that switches a current to ground: by the pins its current goes through.
      add(ref, live.filter((i) => CHANNEL.some((re) => re.test(c.pinName(ref, pin(i))))), through);
    }
  }
  // Chips use the current up: where one part brings a net's current and it goes to chips, it comes back through
  // their ground pins, all of them together (nothing says how they share).
  for (const all of supplies.values()) {
    const sure = all.filter((t) => t.sure), loose = all.filter((t) => !t.sure);
    if (sure.length !== 1 || !loose.length) continue;
    if (!loose.every((t) => project.board.components.some((k) => k.ref === t.ref && usesUp(k)))) continue;
    const refs = [...new Set(loose.map((t) => t.ref))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    add(refs.join('+'), refs.flatMap((r) => pads.get(r) ?? []), sure[0].amps, refs.length > 1 ? listed(refs) : undefined);
  }
  return out;
}

const said = (t: Terminal): string => t.name ?? (t.pads.length === 1 ? t.pads[0].label : t.ref);
const listed = (names: string[]): string => (names.length < 2 ? names.join('') : names.length <= 3 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`);

/** The narrow place in words, where to point, and what would help. */
export function narrowPlace(project: Project, g: NetCopper, narrow: number[], amps: number): { x: number; y: number; layer: CopperLayer; ids: string[]; what: string; fix: string } | null {
  const { rules } = project.board;
  const mm = (v: number): string => v.toFixed(2);
  const items = narrow.map((i) => g.places[i]).filter((p) => p.item).sort((a, b) => a.amps - b.amps).map((p) => p.item!);
  const ids = [...new Set(items.map((i) => i.id))];
  // A pour that is too narrow there, by itself or with tracks and vias beside it: what counts is the copper it has across in all.
  const necks = narrow.map((i) => g.places[i]).filter((p) => p.neck).sort((a, b) => a.neck!.width - b.neck!.width);
  const zone = necks.length ? project.board.zones.find((z) => z.id === necks[0].pour?.zone) : undefined;
  if (zone) {
    const across = necks.reduce((sum, p) => sum + p.neck!.width, 0);
    // What it takes: as much more copper across as the current is more than what gets through now.
    const has = narrow.reduce((sum, i) => sum + g.places[i].amps, 0), need = Math.ceil(((across * amps) / has) * 20 - 1e-9) / 20;
    // A short pinch carries far more than a long strip of its width: say how long the narrow stretch is.
    const long = Math.max(...necks.map((p) => p.neck!.length));
    return {
      x: necks[0].neck!.x, y: necks[0].neck!.y, layer: zone.layer, ids: [zone.id, ...ids],
      what: `the ${zone.net} pour on ${zone.layer}, which has only ${mm(across)} mm of copper across there${Number.isFinite(long) && long >= 1 ? ` for about ${Math.round(long)} mm` : ''}${necks.length > 1 ? `, in ${necks.length} narrow places side by side` : ''}${items.length ? `, beside ${items.length === 1 ? 'a track or via' : `${items.length} tracks and vias`}` : ''}${isInner(zone.layer) ? ` inside the board (${copperOf(rules).inner} oz copper)` : ''}`,
      fix: `It takes about ${mm(need)} mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it`,
    };
  }
  if (!items.length) return null;
  const at = items[0], where = { x: at.x, y: at.y, layer: at.layers[0] };
  // Inside the board the copper is thinner than outside unless more was ordered: say what was taken, so that it can be set right.
  const track = (i: CopperItem): string => `${mm(2 * i.prim.r)} mm wide${isInner(i.layers[0]) ? ` inside the board (${copperOf(rules).inner} oz copper)` : ''}`, drillOf = (i: CopperItem): number => i.drill ?? rules.viaDrill;
  if (items.every((i) => i.kind === 'via')) {
    const drill = Math.min(...items.map(drillOf));
    return { ...where, ids, what: items.length === 1 ? `a single via of ${mm(drill)} mm` : `${items.length} vias of ${mm(drill)} mm`, fix: `Put ${Math.ceil(amps / viaAmps(drill) - 1e-9)} vias side by side` };
  }
  if (items.length === 1) {
    const need = mm(Math.ceil(widthOn(rules, at.layers[0], amps) * 20) / 20);
    return { ...where, ids, what: `a track only ${track(at)}`, fix: isInner(at.layers[0]) ? `Make it about ${need} mm wide, move it to an outside layer, or use a copper pour` : `Make it about ${need} mm wide, or use a copper pour` };
  }
  return { ...where, ids, what: `${items.length} pieces side by side, the thinnest ${at.kind === 'via' ? `a via of ${mm(drillOf(at))} mm` : `a track ${track(at)}`}`, fix: 'Widen them, add vias, or use a copper pour' };
}

/** For every net with a current worth judging: the parts it goes through (`sure`) or may go to, with the pins it does so by. */
export function currentParts(project: Project, items: CopperItem[] = copperItems(project)): { net: string; amps: number; parts: { ref: string; pins: string[]; amps: number; sure: boolean }[] }[] {
  const c = read(project), out: ReturnType<typeof currentParts> = [];
  for (const net of new Set(items.map((i) => i.net).filter((n) => n && !isGroundNetName(n)))) {
    const amps = c.amps(net);
    if (!amps || amps < LEAST) continue;
    const all = terminalsOf(project, c, net, amps, items).sort((a, b) => Number(b.sure) - Number(a.sure) || b.amps - a.amps || a.ref.localeCompare(b.ref, undefined, { numeric: true }));
    out.push({ net, amps, parts: all.map((t) => ({ ref: t.ref, pins: t.pads.map((p) => p.label.slice(t.ref.length + 1)), amps: t.amps, sure: t.sure })) });
  }
  return out;
}

/** A resistor of this many ohms and more carries no current that copper has to be sized for. */
const IDLE_OHMS = 100;

/**
 * The pads that carry none of their net's current for certain, on nets whose current is stated, as `net|label`:
 * a pin that measures or switches (by its name, its kind, or because somebody said so), a resistor of a hundred
 * ohms and more, a test point, the capacitor a converter makes its gate supply with. Copper that leads to one
 * of these and no further has no need of the width the net's current asks for. Never a pad the current goes
 * through or may go to (`terminalsOf`), which one that somebody said carries it is.
 */
export function idlePads(project: Project, items: CopperItem[] = copperItems(project)): Set<string> {
  const c = read(project), out = new Set<string>();
  const boot = new Set(c.switching.flatMap((s) => s.boot)), parts = new Map(project.board.components.map((k) => [k.ref, k]));
  const carrying = new Map<string, Set<CopperItem>>();
  for (const i of items) {
    if (i.kind !== 'pad' || !i.net || isGroundNetName(i.net)) continue;
    const amps = c.amps(i.net);
    if (!amps || amps < LEAST) continue;
    let live = carrying.get(i.net);
    if (!live) carrying.set(i.net, (live = new Set(terminalsOf(project, c, i.net, amps, items).flatMap((t) => t.pads))));
    const ref = i.label.slice(0, i.label.lastIndexOf('.')), pin = i.label.slice(ref.length + 1), use = c.pinUse(ref, pin);
    if (live.has(i)) continue;
    const ohms = /^R\d/i.test(ref) ? ohmsOf(parts.get(ref)?.value ?? '') : null;
    const measures = /^(U|IC|Q|M|K)\d/i.test(ref) && (MEASURES.test(c.pinName(ref, pin)) || SIGNAL.has(c.pinType(ref, pin)));
    if (use === 'sense' || /^TP\d/i.test(ref) || (ohms !== null && ohms >= IDLE_OHMS) || boot.has(ref) || measures) out.add(`${i.net}|${i.label}`);
  }
  return out;
}

/** A pin that measures a current by the voltage across a resistor, and the pad of that resistor its copper belongs at. */
export interface SensePoint {
  net: string;
  /** The pin that measures, "U3.4". */
  pin: string;
  resistor: string;
  /** The resistor's pad on the pin's net, "R7.1". */
  pad: string;
  ohms: number;
}

/**
 * The pins that measure a current across a resistor of next to nothing in the way of a supply: those of a chip that
 * has a pin that measures on either side of the resistor, or on its one side where the other is ground. What such
 * a pin sees is the voltage between the two places its copper is joined at: joined to the supply's copper somewhere
 * else than at the resistor's own pad, it measures the copper between as well. (A link of no ohms at all is no
 * measuring resistor, and neither is a small resistor between two signals.)
 */
export const sensePoints = (project: Project, items: CopperItem[] = copperItems(project)): SensePoint[] => sensing(project, items).points;

/**
 * The same, and for the net of each such pin the pads its current goes through or to (as the check has them,
 * `REF.PIN`): what the copper of a pin that measures must not be joined to before the pad of its resistor.
 */
export function sensing(project: Project, items: CopperItem[]): { points: SensePoint[]; carrying: Map<string, Set<string>> } {
  // Most boards have no such resistor, or no current stated: then the circuit need not be read at all.
  const small = new Map(project.board.components.flatMap((k): [string, number][] => {
    const ohms = /^R\d/i.test(k.ref) ? ohmsOf(k.value) : null;
    return ohms !== null && ohms > 0 && ohms <= SHUNT ? [[k.ref, ohms]] : [];
  }));
  const carrying = new Map<string, Set<string>>();
  if (!small.size || !Object.values(project.board.rules.netCurrents ?? {}).some((v) => v >= LEAST)) return { points: [], carrying };
  const c = read(project), out: SensePoint[] = [];
  const padsOf = new Map<string, CopperItem[]>();
  for (const i of items) {
    if (i.kind !== 'pad' || !i.net) continue;
    const ref = i.label.slice(0, i.label.lastIndexOf('.'));
    padsOf.set(ref, [...(padsOf.get(ref) ?? []), i]);
  }
  const measures = (ref: string, i: CopperItem): boolean => {
    const pin = i.label.slice(ref.length + 1), use = c.pinUse(ref, pin);
    return use !== 'power' && (use === 'sense' || MEASURES.test(c.pinName(ref, pin)) || SIGNAL.has(c.pinType(ref, pin)));
  };
  for (const [resistor, ohms] of small) {
    const mine = padsOf.get(resistor) ?? [], nets = [...new Set(mine.map((i) => i.net))];
    if (nets.length !== 2 || !nets.some((n) => !isGroundNetName(n) && (c.amps(n) ?? 0) >= LEAST)) continue;
    for (const [ref, pads] of padsOf) {
      if (!/^(U|IC)\d/i.test(ref)) continue;
      const on = nets.map((n) => pads.filter((i) => i.net === n && measures(ref, i)));
      nets.forEach((net, k) => {
        if (!on[k].length || isGroundNetName(net) || (!on[1 - k].length && !isGroundNetName(nets[1 - k]))) return;
        const at = mine.filter((i) => i.net === net);
        for (const pin of on[k]) {
          const pad = at.reduce((a, b) => (Math.hypot(b.x - pin.x, b.y - pin.y) < Math.hypot(a.x - pin.x, a.y - pin.y) ? b : a));
          out.push({ net, pin: pin.label, resistor, pad: pad.label, ohms });
        }
        // What goes through the resistor is on both its nets, whichever of them it was stated for.
        const amps = Math.max(c.amps(net) ?? 0, c.amps(nets[1 - k]) ?? 0);
        if (!carrying.has(net)) carrying.set(net, new Set(terminalsOf(project, c, net, amps, items).flatMap((t) => t.pads.map((q) => q.label))));
      });
    }
  }
  return { points: out, carrying };
}

/**
 * For every ground net: the parts whose current comes back through it for certain, with the pins it does so by
 * and how much. Several chips that share what one part brings are one entry, their references joined by "+".
 * These are the parts the check holds the copper of ground to; of the ground pins of all others it says nothing.
 */
export function groundParts(project: Project, items: CopperItem[] = copperItems(project)): { net: string; parts: { ref: string; pins: string[]; amps: number; atMost?: true }[] }[] {
  const c = read(project), supplies = new Map<string, Terminal[]>(), out: ReturnType<typeof groundParts> = [];
  const nets = [...new Set(items.map((i) => i.net).filter(Boolean))];
  for (const net of nets) {
    const amps = isGroundNetName(net) ? null : c.amps(net);
    if (amps && amps >= LEAST) supplies.set(net, terminalsOf(project, c, net, amps, items));
  }
  for (const net of nets) {
    if (!isGroundNetName(net)) continue;
    const all = groundTerminals(project, c, net, items, supplies).sort((a, b) => b.amps - a.amps || a.ref.localeCompare(b.ref, undefined, { numeric: true }));
    // `atMost`: a converter whose voltages are not known, taken at the whole current of its coil.
    if (all.length) out.push({ net, parts: all.map((t) => ({ ref: t.ref, pins: t.pads.map((q) => q.label), amps: t.amps, ...(t.note ? { atMost: true as const } : {}) })) });
  }
  return out;
}

/**
 * Where the copper of a net is too thin for the current that has to go through it, or to come back through it.
 * With `only`, that net alone is judged: for whoever has just changed its copper and asks what came of it.
 */
function thinCopper(project: Project, items: CopperItem[], c: Circuit, only?: string, leeway = LEEWAY): Violation[] {
  const out: Violation[] = [];
  const natural = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });
  /**
   * One net: `sure` parts carry their current for certain, `loose` ones are places it may go to. `verb` says what
   * the current does with a part: it goes through it on a supply, and comes back through it on ground.
   */
  const judge = (net: string, amps: number, all: Terminal[], verb: string): void => {
    const sure = all.filter((t) => t.sure).sort((a, b) => b.amps - a.amps || natural(a.ref, b.ref)), loose = all.filter((t) => !t.sure).sort((a, b) => natural(a.ref, b.ref));
    if (sure.length + loose.length < 2) return;
    // With the pours of the net looked into: a piece that has narrow places holds the current back like a thin track.
    const whole = withPourWidths(project, netCopper(project, net, items), amps, all.flatMap((t) => t.pads));
    // No more than the net's current is ever asked about: copper that carries that much is as good as any, and
    // all of it that hangs together is one place. What is left is the few places that can hold a current back.
    const { copper: g, back } = drawnTogether(whole, amps / leeway);
    const places = (list: Terminal[]): number[] => list.flatMap((t) => t.pads.map((p) => g.at.get(p)!));
    /** Says so when less than `need` got from one lot of parts to the other. Nothing getting there is an open connection, which is said elsewhere. */
    const say = (got: Carried, need: number, named: Terminal[], text: (good: string) => string): void => {
      if (got.amps <= 0 || got.amps * leeway >= need) return;
      const thin = narrowPlace(project, whole, got.narrow.map((k) => back[k]), need);
      // What is to be said of the figure of a part that is named: that it is the most it can be, and why.
      const notes = [...new Set(named.flatMap((t) => (t.note ? [t.note] : [])))].map((n) => `. ${n}`).join('');
      if (thin) out.push({ severity: 'warning', code: 'track-current', x: thin.x, y: thin.y, layer: thin.layer, ids: thin.ids, message: `${text(amount(got.amps))}: ${thin.what}. ${thin.fix}${notes}` });
    };
    const across = (from: Terminal[], to: Terminal[], need: number): Carried => carried(g, places(from), places(to), need / leeway);
    const sum = (list: Terminal[]): number => list.reduce((a, t) => a + t.amps, 0);

    if (sure.length >= 2) {
      // Parts that the net's whole current gets between belong together. The rest come to them by the best copper
      // there is, best first: where a lot joins another by less than the whole current, what has to get between the
      // two is what the parts of either take together, and no more than the net carries. Too little, and the lot
      // that takes less is said to be cut off. So a thin piece is named once, with all that hangs behind it.
      const enough = amps / leeway;
      // First the lots the whole current gets between. If it gets from a to b and from b to c it gets from a to c,
      // so each part is held against one part of every lot there is, not against every other part.
      const lots: Terminal[][] = [];
      for (const t of sure) {
        const home = lots.find((lot) => across([lot[0]], [t], amps).amps >= enough * (1 - 1e-9));
        if (home) home.push(t);
        else lots.push([t]);
      }
      // Then the lots among each other, by what gets from the first part of the one to the first of the other:
      // less than the whole current, and the same whichever of their parts is asked.
      const first = lots.map((lot) => sure.indexOf(lot[0]));
      const pairs: { a: number; b: number; amps: number }[] = [];
      for (let a = 0; a < lots.length; a++) for (let b = a + 1; b < lots.length; b++) pairs.push({ a, b, amps: across([lots[a][0]], [lots[b][0]], amps).amps });
      pairs.sort((p, q) => q.amps - p.amps || first[p.a] - first[q.a] || first[p.b] - first[q.b]);
      const home = lots.map((_, i) => i);
      for (const pair of pairs) {
        // Nothing gets there at all: an open connection, which is said elsewhere.
        if (pair.amps <= 0) break;
        const [x, y] = [home[pair.a], home[pair.b]].sort((p, q) => p - q);
        if (x === y) continue;
        const A = lots[x], B = lots[y], need = Math.min(amps, sum(A), sum(B));
        const [rest, cut] = sum(A) < sum(B) ? [B, A] : [A, B];
        say(across(rest, cut, need), need, cut, (good) => `${net}: up to ${amount(need)} ${verb} ${listed(cut.map(said))}, and the copper between ${cut.length > 1 || cut[0].name ? 'them' : 'it'} and ${listed(rest.map(said))} is good for about ${good}`);
        lots[x] = [...lots[x], ...lots[y]].sort((p, q) => sure.indexOf(p) - sure.indexOf(q));
        for (let i = 0; i < home.length; i++) if (home[i] === y) home[i] = x;
      }
    } else if (sure.length && loose.length) {
      // One part brings the current, and it goes to the chips: all the copper that leads to them together has to carry it.
      const [s] = sure;
      say(across(sure, loose, s.amps), s.amps, sure, (good) => `${net}: up to ${amount(s.amps)} ${verb} ${said(s)}, and the copper from there to ${listed(loose.map((t) => t.ref))} is good for about ${good}`);
    } else if (loose.length >= 2) {
      // Nothing says where the current comes in. It is one of the chips: the one with the best copper to the rest is taken.
      let best: { t: Terminal; got: Carried } | null = null;
      for (const t of loose.slice(0, TRIED)) {
        const got = across([t], loose.filter((o) => o !== t), amps);
        if (!best || got.amps > best.got.amps) best = { t, got };
        if (got.amps * leeway >= amps) break;
      }
      const from = best!.t;
      say(best!.got, amps, [], (good) => `${net} carries up to ${amount(amps)}, and the best copper there is from one chip on it to the rest, from ${said(from)}, is good for about ${good}`);
    }
  };

  const supplies = new Map<string, Terminal[]>(), grounds = new Set<string>();
  for (const net of new Set(items.map((i) => i.net))) {
    if (!net) continue;
    if (isGroundNetName(net)) {
      grounds.add(net);
      continue;
    }
    const amps = c.amps(net);
    if (!amps || amps < LEAST) continue;
    const all = terminalsOf(project, c, net, amps, items);
    supplies.set(net, all);
    if (only === undefined || only === net) judge(net, amps, all, 'go through');
  }
  // And the way back: what the parts on those supplies send into ground, or take from it.
  for (const net of grounds) {
    if (only !== undefined && only !== net) continue;
    const all = groundTerminals(project, c, net, items, supplies);
    if (all.length < 2) continue;
    judge(net, Math.max(...all.map((t) => t.amps)), all, 'come back through');
  }
  return out;
}

/** For the properties of one part: what is known about its heat, in a sentence. Null when nothing is. */
export function heatNote(project: Project, ref: string, onBoard: boolean): { text: string; hot: boolean } | null {
  const routed = project.board.tracks.length > 0 || project.board.zones.length > 0;
  const h = partHeat(project, onBoard && routed ? coolingOn(project) : undefined).find((k) => k.ref === ref);
  if (!h) return null;
  const text = complaint(h, onBoard && routed);
  if (text) return { text: `${text}.`, hot: true };
  if (h.kind === 'resistor') return { text: `Turns about ${power(h.watts!)} into heat. Its size takes ${power(h.limit)}.`, hot: false };
  if (h.watts === null) return { text: `Fine up to about ${amount(h.maxAmps!)}${onBoard && routed ? ' with the copper it has here' : ''}. Give ${h.currentNet} its largest current to have this checked.`, hot: false };
  return { text: `Turns about ${power(h.watts)} into heat, roughly ${Math.round(h.celsius! / 5) * 5} °C inside. Fine up to about ${amount(h.maxAmps!)}.`, hot: false };
}
