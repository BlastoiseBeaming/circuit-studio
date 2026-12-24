// What the ready-made sub-circuits are made with: placing parts relative to a
// corner, naming nets, importing a supplier's part and checking that it is the one
// the circuit was verified against, and choosing preferred values.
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
  /** What the frame round the block says: what the section is, and in a sentence what it does. */
  frame?: { title: string; note?: string };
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
export function builder(d: Project, sheetId: string, ox: number, oy: number) {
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
    /** State what a net has to deliver, for the heat checks. A larger figure that is there already stays. */
    current(net: string, amps: number): void {
      const all = d.board.rules.netCurrents;
      d.board.rules.netCurrents = { ...all, [net]: Math.max(all?.[net] ?? 0, amps) };
    },
    /** Mark a pin as deliberately unconnected. */
    noConnect(c: SchComponent, pin: string): void {
      const p = componentPins(d, c).find((x) => x.pin.number === pin);
      const sheet = d.sheets.find((s) => s.id === sheetId) ?? d.sheets[0];
      if (p) sheet.noConnects.push({ id: uid('n'), x: p.x, y: p.y });
    },
  };
}

// ------------------------------------------------------------ preferred values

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

/** Voltage rating to buy for a ceramic capacitor on a rail: they lose capacitance near their rating, so leave margin. */
export const capRating = (v: number, margin = 1.5): number => [6.3, 10, 16, 25, 35, 50, 63, 100].find((r) => r >= v * margin) ?? 100;
