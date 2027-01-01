// Finds the switching regulators in a circuit and says which part does what.
//
// Such a regulator chops a current on and off hundreds of thousands of times a
// second, so where its parts sit decides whether it is quiet or noisy:
// - the "hot loop": the capacitor that feeds the chopped current has to sit right
//   at the two pads that current flows through, or the loop radiates and rings;
// - the switch node, between chip and inductor, swings the full voltage and should
//   be small;
// - the feedback pin measures a small voltage and must be kept away from both.
// The placer, the router and the design rule check all work from this.
//
// It goes by how the parts are connected on the board, not by part numbers: a chip
// whose pin has an inductor on it but no capacitor to ground, with real storage
// capacitors on either side. Converters that switch with separate transistors, and
// those with transformers or coupled inductors, are not recognised; nothing is said
// about them.
import type { BoardComponent, Project } from './types';
import { isGroundNetName } from './build';
import { parsePassiveQuery } from '../parts/passives';
import { findFootprint, findSymbol } from '../library';

/** What has to be known of a part: enough for a board and for a schematic. */
export type CircuitPart = Pick<BoardComponent, 'ref' | 'value' | 'padNets'>;

/** Pads of one part, by number. */
export interface PadsOf {
  ref: string;
  pads: string[];
}

export interface HotLoop {
  /** The supply net whose current is switched on and off. */
  net: string;
  /** Where that current enters or leaves the switching part. */
  at: PadsOf;
  /** Where it comes back on the ground side. */
  ground: PadsOf;
  /** Capacitors from the net to ground anywhere on the board, largest first. */
  caps: StorageCap[];
}

export interface StorageCap {
  ref: string;
  farads: number;
  /** Its pad on the net, and its pad on ground. */
  pad: string;
  groundPad: string;
}

export interface Switcher {
  chip: string;
  kind: 'step-down' | 'step-up' | 'step-up/down';
  inductor: string;
  /** Catch or output diode, when the chip has none of its own. */
  diode?: string;
  /** The net between chip and inductor; two when the inductor sits between two pins of the chip. */
  switchNets: string[];
  ground: string;
  input: string;
  output: string;
  hot: HotLoop[];
  /** The side of the inductor whose current never stops: the output of a step-down, the input of a step-up converter. */
  smooth: { net: string; pad: string; caps: StorageCap[] } | null;
  /** Capacitors from the switch node to a drive pin of the chip. */
  boot: string[];
  /** The net the chip measures its output on, and the small parts that make it. */
  feedback: { net: string; parts: string[] } | null;
  /** Nets the same current goes on to, or comes from, behind a filter bead, a fuse or another inductor. */
  beyond: string[];
}

/** Less than this on a supply net is a filter for noise, not storage for a converter. */
const STORAGE = 0.9e-6;

const isCapacitor = (c: CircuitPart): boolean => /^C/i.test(c.ref) && !/^(CN|CON)/i.test(c.ref);
const isResistor = (c: CircuitPart): boolean => /^R/i.test(c.ref);
const isDiode = (c: CircuitPart): boolean => /^D/i.test(c.ref);
/** A ferrite bead is drawn and named much like an inductor, but given in ohms. */
const isInductor = (c: CircuitPart): boolean => /^L\d/i.test(c.ref) && !/@|ohm|Ω|\dR\b|bead/i.test(c.value);
const isConnector = (c: CircuitPart): boolean => /^(J|JP|P|CN|CON|USB|USBC|X|TP|H|SW|K|BT)\d/i.test(c.ref);

/** Capacitance from a value like "10u 16V"; one that cannot be read counts as a storage capacitor. */
export const faradsOf = (value: string): number => parsePassiveQuery(value.split(/[\s/]/)[0], 'capacitor')?.value ?? 1e-6;

/**
 * The switching regulators on the board, or among the parts given (the pads of a
 * part on the schematic are its pins). Parts without a footprint are not on the
 * board in any useful sense and are left out.
 */
export function findSwitchers(project: Project, given?: readonly CircuitPart[]): Switcher[] {
  const parts = given ?? project.board.components.filter((c) => findFootprint(project, c.footprintId));
  const byRef = new Map(parts.map((c) => [c.ref, c]));
  const onNet = new Map<string, { ref: string; pad: string }[]>();
  for (const c of parts) {
    for (const [pad, net] of Object.entries(c.padNets)) {
      if (!net) continue;
      const l = onNet.get(net);
      if (l) l.push({ ref: c.ref, pad });
      else onNet.set(net, [{ ref: c.ref, pad }]);
    }
  }
  const isGround = isGroundNetName;
  const netsOf = (c: CircuitPart): string[] => [...new Set(Object.values(c.padNets).filter(Boolean))];

  /** Pin names, from the symbol on the schematic when there is one. */
  const names = new Map<string, Map<string, string>>();
  for (const s of project.sheets) {
    for (const c of s.components) {
      const pins = findSymbol(project, c.symbolId)?.pins ?? [];
      const m = names.get(c.ref) ?? new Map<string, string>();
      for (const p of pins) m.set(p.number, p.name);
      names.set(c.ref, m);
    }
  }
  const nameOf = (ref: string, pad: string): string => names.get(ref)?.get(pad) ?? '';
  const padsOn = (ref: string, net: string): string[] => Object.entries(byRef.get(ref)!.padNets).filter(([, n]) => n === net).map(([p]) => p);
  /**
   * Pads on a net that carry its current, leaving out inputs that are merely tied to it (enable, mode). A pin of
   * two uses ("EN/UVLO", "DITH/SYNC") is such an input by either of them. "PG" is a power-good pin only where
   * ground does not follow: a pin called PGND is the very pad the current comes back by, and it used to be thrown
   * out here, so that the loop of every chip that has one was closed through its quiet ground or its mode pin.
   */
  const powerPads = (ref: string, net: string): string[] => {
    const all = padsOn(ref, net);
    const no = /^[~/]?(N?EN\b|EN\d|ENA|ENABLE|N?SHDN|SHUTDOWN|RUN|ON|MODE|SYNC|PG(?!ND)|SS|FREQ|FB|VOS|SENSE)/i;
    const control = (p: string): boolean => nameOf(ref, p).split('/').some((part) => no.test(part));
    const strong = all.filter((p) => /(P?V?IN\d*|VREG_VIN|P?VOUT\d*|PGND\w*)$/i.test(nameOf(ref, p)) && !control(p));
    if (strong.length) return strong;
    const rest = all.filter((p) => !control(p));
    return rest.length ? rest : all;
  };

  /** Two-pad parts of a kind between two nets. */
  const between = (is: (c: CircuitPart) => boolean, a: string, b: (net: string) => boolean): { c: CircuitPart; pad: string; other: string; far: string }[] =>
    (onNet.get(a) ?? []).flatMap(({ ref, pad }) => {
      const c = byRef.get(ref)!;
      const nets = netsOf(c);
      if (!is(c) || nets.length !== 2) return [];
      const far = nets.find((n) => n !== a)!;
      const other = padsOn(ref, far)[0];
      return b(far) ? [{ c, pad, other, far }] : [];
    });
  const capsOn = (net: string): StorageCap[] => {
    const seen = new Set<string>();
    return between(isCapacitor, net, isGround)
      .filter(({ c }) => !seen.has(c.ref) && seen.add(c.ref))
      .map(({ c, pad, other }) => ({ ref: c.ref, farads: faradsOf(c.value), pad, groundPad: other }))
      .sort((a, b) => b.farads - a.farads || a.ref.localeCompare(b.ref, undefined, { numeric: true }));
  };
  const storage = (net: string): boolean => capsOn(net).reduce((a, c) => a + c.farads, 0) >= STORAGE;
  /** Cathode and anode pads: by name where the symbol has one, else pad 1 is the cathode. */
  const cathode = (c: CircuitPart): string => {
    const pads = Object.keys(c.padNets);
    return pads.find((p) => /^(K|C|CATHODE)$/i.test(nameOf(c.ref, p) || p)) ?? pads.sort()[0];
  };

  const chipOn = (net: string): CircuitPart | null => {
    let best: CircuitPart | null = null;
    for (const { ref } of onNet.get(net) ?? []) {
      const c = byRef.get(ref)!;
      if (/^Q/i.test(ref)) return null; // separate transistors: the currents run elsewhere
      if (isConnector(c) || Object.keys(c.padNets).length < 3 || isInductor(c)) continue;
      if (!best || Object.keys(c.padNets).length > Object.keys(best.padNets).length) best = c;
    }
    return best;
  };
  const isSwitchNet = (net: string): boolean => !isGround(net) && !capsOn(net).length && !!chipOn(net);

  /** Nets reached from a supply net through parts that merely pass its current on. */
  const beyondOf = (own: string[], coil: string): string[] => {
    const seen = new Set(own), todo = [own[own.length - 2], own[own.length - 1]], found: string[] = [];
    while (todo.length) {
      for (const { ref } of onNet.get(todo.pop()!) ?? []) {
        const c = byRef.get(ref)!, nets = netsOf(c);
        if (ref === coil || !/^(FB|F|L)\d/i.test(ref) || nets.length !== 2 || nets.some((n) => isGround(n) || isSwitchNet(n))) continue;
        for (const n of nets) {
          if (seen.has(n)) continue;
          seen.add(n);
          found.push(n);
          todo.push(n);
        }
      }
    }
    return found;
  };

  const out: Switcher[] = [];
  for (const l of parts) {
    if (!isInductor(l)) continue;
    const ends = netsOf(l);
    if (ends.length !== 2 || ends.some(isGround)) continue;
    const sw = ends.filter(isSwitchNet);
    if (!sw.length) continue;
    const chip = chipOn(sw[0])!;
    const chipNets = netsOf(chip);
    const ground = chipNets.find(isGround);
    if (!ground) continue;
    const groundPads = powerPads(chip.ref, ground);
    const others = chipNets.filter((n) => !isGround(n) && !ends.includes(n));
    const rails = others.filter(storage);

    /** The measuring net of a given output: one resistor up to it, one down to ground. */
    const dividerFor = (output: string): string | undefined =>
      others.find((n) => !rails.includes(n) && between(isResistor, n, (f) => f === output).length && between(isResistor, n, isGround).length);
    const feedbackOf = (output: string): Switcher['feedback'] => {
      const net = dividerFor(output);
      if (!net) return null;
      const refs = (onNet.get(net) ?? []).map((e) => e.ref).filter((r) => r !== chip.ref && netsOf(byRef.get(r)!).length === 2);
      return { net, parts: [...new Set(refs)] };
    };
    const at = (ref: string, net: string): PadsOf => ({ ref, pads: ref === chip.ref ? powerPads(ref, net) : padsOn(ref, net) });
    const chipGround: PadsOf = { ref: chip.ref, pads: groundPads };

    if (sw.length === 2) {
      // The inductor hangs between two pins: input and output are both chopped.
      if (chipOn(sw[1]) !== chip || rails.length < 2) continue;
      // Where the chip calls one pin VIN and another VOUT, that settles which side is which: a divider proves
      // nothing here, since the one that sets the voltage the chip starts at hangs on the input.
      const called = (re: RegExp): string | undefined => rails.find((r) => padsOn(chip.ref, r).some((p) => re.test(nameOf(chip.ref, p))));
      const vin = called(/^P?VIN\d*$/i), vout = called(/^P?VOUT\d*$/i), told = !!vin && !!vout && vin !== vout;
      const measured = told ? vout : rails.find((r) => dividerFor(r)) ?? rails.find((r) => padsOn(chip.ref, r).some((p) => /OUT/i.test(nameOf(chip.ref, p)))) ?? rails[1];
      const input = told ? vin : rails.find((r) => r !== measured && padsOn(chip.ref, r).some((p) => /IN/i.test(nameOf(chip.ref, p)))) ?? rails.find((r) => r !== measured)!;
      out.push({
        chip: chip.ref, kind: 'step-up/down', inductor: l.ref, switchNets: sw, ground, input, output: measured,
        hot: [input, measured].map((net) => ({ net, at: at(chip.ref, net), ground: chipGround, caps: capsOn(net) })),
        smooth: null, boot: sw.flatMap((s) => between(isCapacitor, s, (f) => others.includes(f)).map((e) => e.c.ref)), feedback: feedbackOf(measured),
        beyond: beyondOf([...sw, input, measured], l.ref),
      });
      continue;
    }

    const smoothNet = ends.find((n) => n !== sw[0])!;
    if (!storage(smoothNet)) continue;
    const onSwitch = between(isDiode, sw[0], () => true);
    const catcher = onSwitch.find((e) => isGround(e.far) && cathode(e.c) === e.pad);
    const passer = onSwitch.find((e) => !isGround(e.far) && cathode(e.c) === e.other && storage(e.far));
    let up = false;
    let hotNet: string | undefined;
    if (passer) {
      up = true;
      hotNet = passer.far;
    } else {
      const named = (re: RegExp) => rails.find((r) => padsOn(chip.ref, r).some((p) => re.test(nameOf(chip.ref, p))));
      // The output is what the divider hangs on; failing that the pin names tell. Voltages cannot:
      // the chopped side is the higher one either way. Nor does a wrong guess matter much, since
      // the parts belong in the same places.
      const measured = rails.find((r) => dividerFor(r));
      up = !catcher && !dividerFor(smoothNet) && (!!measured || (!!named(/VOUT/i) && !named(/V?IN\d*$/i)));
      const bulk = (r: string): number => capsOn(r).reduce((a, c) => a + c.farads, 0);
      hotNet = (up ? measured ?? named(/VOUT/i) : named(/V?IN\d*$/i)) ?? [...rails].sort((a, b) => bulk(b) - bulk(a))[0];
    }
    if (!hotNet) continue;
    const output = up ? hotNet : smoothNet;
    out.push({
      chip: chip.ref, kind: up ? 'step-up' : 'step-down', inductor: l.ref, ...(passer || catcher ? { diode: (passer ?? catcher)!.c.ref } : {}),
      switchNets: sw, ground, input: up ? smoothNet : hotNet, output,
      hot: [{
        net: hotNet,
        at: passer ? { ref: passer.c.ref, pads: [passer.other] } : at(chip.ref, hotNet),
        ground: catcher && !up ? { ref: catcher.c.ref, pads: [catcher.other] } : chipGround,
        caps: capsOn(hotNet),
      }],
      smooth: { net: smoothNet, pad: padsOn(l.ref, smoothNet)[0], caps: capsOn(smoothNet) },
      boot: [...new Set(between(isCapacitor, sw[0], (f) => others.includes(f) && f !== hotNet).map((e) => e.c.ref))],
      feedback: feedbackOf(output),
      beyond: beyondOf([...sw, smoothNet, hotNet], l.ref),
    });
  }
  return out;
}

/**
 * Which of the capacitors on one of its supply nets belong to a regulator, when
 * other chips share that net. Capacitors are drawn in rows, so the last of a row
 * can be closer to a neighbour than to its own chip: starting from the chips, the
 * capacitor nearest to anything already given away goes to the same owner, one
 * after another. `anchors` are the regulator's own parts. It gets the nearest
 * large one in any case. Large ones come first, then by distance. With `bulkOnly`,
 * small ones are left to the other chips if there are any.
 */
export function ownCaps(parts: readonly CircuitPart[], s: Switcher, net: string, caps: readonly StorageCap[], anchors: string[], apart: (a: string, b: string) => number, bulkOnly = false): StorageCap[] {
  const rivals = parts.filter((c) => c.ref !== s.chip && !isConnector(c) && Object.keys(c.padNets).length > 2 && Object.values(c.padNets).includes(net)).map((c) => c.ref);
  const near = (c: StorageCap): number => Math.min(...anchors.map((a) => apart(a, c.ref)));
  const isBig = (c: StorageCap): boolean => c.farads > STORAGE;
  const mine: StorageCap[] = [];
  const left = new Map(caps.map((c) => [c, { d: near(c), ours: true }]));
  for (const [c, at] of left) for (const r of rivals) if (apart(r, c.ref) < at.d) Object.assign(at, { d: apart(r, c.ref), ours: false });
  while (left.size) {
    const [c, { ours }] = [...left].reduce((a, b) => (b[1].d < a[1].d ? b : a));
    left.delete(c);
    if (ours && (!bulkOnly || !rivals.length || isBig(c))) mine.push(c);
    for (const [o, at] of left) if (apart(c.ref, o.ref) < at.d) Object.assign(at, { d: apart(c.ref, o.ref), ours });
  }
  const big = caps.filter(isBig);
  if (big.length && !mine.some(isBig)) mine.push(big.reduce((a, c) => (near(c) < near(a) ? c : a)));
  return mine.sort((a, b) => Number(isBig(b)) - Number(isBig(a)) || near(a) - near(b));
}

/** Every net of a converter that carries its load current. */
export const powerNets = (s: Switcher): string[] => [...new Set([...s.switchNets, s.input, s.output, ...s.beyond])];
