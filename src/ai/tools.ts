// The tools the assistant uses to read and change the design. Every edit goes
// through the same helpers the editors use, as transient updates that the chat
// loop commits as one undo step per assistant turn.
import type Anthropic from '@anthropic-ai/sdk';
import type { PartInfo, Project, Sheet, SymbolDef } from '../core/types';
import { doc, ui } from '../core/store';
import { addSheet, sheetIsEmpty } from '../core/project';
import { addComponent, connectPinToNet, findByRef, getSheet, isGroundNetName, isPowerNetName, SCH_GRID } from '../core/build';
import { buildNetlist, componentPins, runErc, unsuppliedNets } from '../core/netlist';
import { analyzeConnectivity } from '../core/board';
import { outlineBBox, pointOnSeg, ptKey, rotatePt, samePt, snap } from '../core/geom';
import { uid } from '../core/ids';
import { widthForCurrent } from '../core/heat';
import { embedDefs, findFootprint, findSymbol, libraryDevices, searchDevices } from '../library';
import { sheetBBox, symbolBBox } from '../schematic/schgeom';
import { detachPin } from '../schematic/detach';
import { addFrameRound, frameBox, frameRefs, freeTitle, pruneFrames, putInFrame } from '../schematic/frames';
import { componentBBox } from '../schematic/schgeom';
import { addedParts, arrange, rewired } from './draw';
import { applyPicks, pickParts } from '../parts/autopick';
import { jlcProvider } from '../parts/jlcsearch';
import { fetchLcscPart } from '../parts/easyeda';
import { BlockError, BLOCKS, findBlock, formatOhms, nearestStandard, SERIES } from './blocks';
import { isOnBoard } from '../pcb/autoplace';
import { BOARD_TOOLS, boardHandlers } from './boardTools';
import { describeRouteCall, ROUTE_TOOLS, routeHandlers } from './routeTools';
import { AREA_TOOLS, areaHandlers, describeAreaCall } from './areaTools';
import { COPPER_TOOLS, copperHandlers, describeCopperCall } from './copperTools';
import { describeExportCall, EXPORT_TOOLS, exportHandlers } from './exportTools';
import { SIM_TOOLS, simHandlers } from './simTools';
import { edit, type Handler, type Input, num, obj, type Schema, str, type ToolContext, ToolError } from './toolkit';
import type { CadPart } from '../parts/types';

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'get_design',
    description: 'Read the current design: every component (reference, value, footprint, chosen supplier part), every net with the pins on it, the open electrical-rule problems, and the board status. Call this before making changes and whenever you need to know what exists.',
    input_schema: obj({}),
  },
  {
    name: 'search_library',
    description: 'Search the built-in parts library (generic resistors, capacitors, diodes, transistors, regulators, connectors, common ICs). Returns device ids to pass to add_component, with their pins and available footprints. Use search_parts instead when you need a specific real, orderable part.',
    input_schema: obj({ query: str('Words to look for, e.g. "resistor", "ldo regulator", "connector 1x4". Empty lists everything.') }, ['query']),
  },
  {
    name: 'get_pins',
    description: 'List the pins (number, name, electrical type) of a placed component (by reference, e.g. "U1") or of a library device (by device id). Always read the real pin numbers with this before connecting an IC; never rely on memory for pin numbers.',
    input_schema: obj({ ref: str('Reference designator of a placed component'), device: str('Library device id from search_library') }),
  },
  {
    name: 'add_component',
    description: 'Place a component on the schematic. Give either a library device id (from search_library) or an LCSC part number (from search_parts), which imports that exact part\'s symbol and footprint. Returns the reference assigned and the pin list. The part is placed in free space; connect it with connect.',
    input_schema: obj({
      device: str('Library device id, e.g. "R", "C", "LED", "Conn_01x04"'),
      lcsc: str('LCSC part number, e.g. "C2040", to import a real part with its own symbol and footprint'),
      value: str('Value or part name shown on the schematic, e.g. "10k", "100n", "AO3400"'),
      footprint: str('Footprint id to use instead of the default, e.g. "R_0805"'),
      ref: str('Reference designator to use instead of the next free one'),
    }),
  },
  {
    name: 'connect',
    description: 'Connect pins to a named net. Each pin gets a short wire stub ending in a net label (or a power symbol for supply rails such as GND, +3V3, +5V, VBUS). All pins and labels sharing a net name are electrically connected. Pins are written REF.PIN using the pin NUMBER, e.g. "U1.8", "R3.1".',
    input_schema: obj({
      net: str('Net name, e.g. "GND", "+3V3", "SDA", "LED1_A"'),
      pins: { type: 'array', items: { type: 'string' }, description: 'Pins to put on this net, e.g. ["U1.4", "C2.1"]' },
    }, ['net', 'pins']),
  },
  {
    name: 'disconnect',
    description: 'Remove the wiring attached to the given pins (the stub and its label or power symbol), leaving the pins unconnected.',
    input_schema: obj({ pins: { type: 'array', items: { type: 'string' }, description: 'Pins as REF.PIN' } }, ['pins']),
  },
  {
    name: 'mark_no_connect',
    description: 'Put a no-connect flag on pins that are intentionally left unused, which silences the unconnected-pin warning for them.',
    input_schema: obj({ pins: { type: 'array', items: { type: 'string' }, description: 'Pins as REF.PIN' } }, ['pins']),
  },
  {
    name: 'use_sheet',
    description: 'Switch to a schematic sheet by name, creating it if there is none. Everything placed afterwards goes on that sheet. Nets with the same name are one net on all sheets, so nothing else is needed to connect them. Worth it for larger designs, for example one sheet for power and one for the microcontroller; a small circuit belongs on one sheet.',
    input_schema: obj({ name: str('Sheet name, e.g. "Power"') }, ['name']),
  },
  {
    name: 'edit_component',
    description: 'Change a placed component\'s value, footprint or reference designator.',
    input_schema: obj({ ref: str('Component to change'), value: str('New value'), footprint: str('New footprint id'), new_ref: str('New reference designator') }, ['ref']),
  },
  {
    name: 'remove_component',
    description: 'Delete a component and the wiring stubs on its pins.',
    input_schema: obj({ ref: str('Reference designator') }, ['ref']),
  },
  {
    name: 'list_blocks',
    description: 'List the ready-made, verified sub-circuits (for example the complete RP2040 minimal system, or a regulator with its capacitors) and their parameters. Prefer a block over building the same circuit part by part.',
    input_schema: obj({}),
  },
  {
    name: 'place_block',
    description: 'Place a ready-made sub-circuit from list_blocks, with a frame round it that says what it is. Returns the components created, the nets it exposes and usage notes to pass on to the user.',
    input_schema: obj({
      block: str('Block id from list_blocks'),
      params: { type: 'object', description: 'Block parameters as strings; omitted ones use their defaults', additionalProperties: { type: 'string' } },
    }, ['block']),
  },
  {
    name: 'add_frame',
    description: 'Put a frame round the parts of one section of the schematic: a dashed box with a title and a line on what the section does. It makes a sheet readable for the person. The frame follows its parts, and arranging draws each framed section together and apart from the rest. A part is in one frame at a time. With the title of a frame that is on the sheet already, the parts are added to that frame. Blocks from place_block come with their frame.',
    input_schema: obj({
      title: str('What the section is, in a few words, e.g. "3.3 V regulator", "USB input", "Status LEDs"'),
      description: str('What it does, in a sentence or two, for somebody who reads the schematic later'),
      refs: { type: 'array', items: { type: 'string' }, description: 'Reference designators of the parts of the section, all on one sheet' },
    }, ['title', 'refs']),
  },
  {
    name: 'remove_frame',
    description: 'Take a frame off the schematic by its title. Its parts stay as they are.',
    input_schema: obj({ title: str('Title of the frame, as get_design lists it') }, ['title']),
  },
  {
    name: 'search_parts',
    description: 'Search the JLCPCB / LCSC catalogue for real, orderable parts. Returns LCSC number, manufacturer part number, description, package, stock, unit price in USD and whether it is a JLCPCB "basic" part (no extra assembly fee). Use the LCSC number with add_component or assign_part.',
    input_schema: obj({
      query: str('What to look for, e.g. "10k 0603 1%", "TPS563201", "USB-C receptacle 16P"'),
      package: str('Package filter, e.g. "0603", "SOT-23-6"'),
      basic_only: { type: 'boolean', description: 'Only JLCPCB basic parts' },
      limit: num('Maximum results, default 8'),
    }, ['query']),
  },
  {
    name: 'assign_part',
    description: 'Attach a real supplier part (by LCSC number) to an already-placed component, so it appears in the bill of materials. Does not change the symbol or footprint: check that the part\'s package matches the footprint.',
    input_schema: obj({ ref: str('Component reference'), lcsc: str('LCSC part number, e.g. "C25804"') }, ['ref', 'lcsc']),
  },
  {
    name: 'choose_parts',
    description: 'Give every generic chip resistor, ceramic capacitor and single-colour chip LED a real, orderable LCSC part by value, package and (for capacitors) voltage rating, preferring JLCPCB basic parts with plenty in stock. Parts that already have a supplier part are left alone unless named in refs. Returns what was chosen, what to check, and which parts it cannot decide (chips, connectors, inductors, crystals, electrolytics): choose those with search_parts and assign_part. Use it once the values are final.',
    input_schema: obj({ refs: { type: 'array', items: { type: 'string' }, description: 'Only these parts (optional)' } }),
  },
  {
    name: 'calculate',
    description: 'Exact component-value arithmetic, so values are computed rather than estimated. kind "standard_value": nearest E-series value to `value`. kind "feedback_divider": resistor pair for a regulator feedback pin given `vout` and `vref` (Vout = Vref x (1 + Rtop / Rbottom)). kind "led_resistor": series resistor for `supply` volts, forward voltage `vf` and `current_ma`. kind "rc": time constant and -3 dB frequency for `r` ohms and `c` farads. kind "track_width": copper track width needed for `current_a` amps (IPC-2221, outer layer, 1 oz copper, 10 C rise unless given).',
    input_schema: obj({
      kind: { type: 'string', enum: ['standard_value', 'feedback_divider', 'led_resistor', 'rc', 'track_width'] },
      value: num('standard_value: the target value'),
      series: { type: 'string', enum: ['E12', 'E24', 'E96'], description: 'Preferred-number series, default E24 (E96 for feedback dividers)' },
      vout: num('feedback_divider: wanted output voltage'),
      vref: num('feedback_divider: reference (feedback pin) voltage from the datasheet'),
      supply: num('led_resistor: supply voltage'),
      vf: num('led_resistor: LED forward voltage'),
      current_ma: num('led_resistor: LED current in mA'),
      r: num('rc: resistance in ohms'),
      c: num('rc: capacitance in farads'),
      current_a: num('track_width: current in amps'),
      temp_rise_c: num('track_width: allowed temperature rise in degrees C, default 10'),
      copper_oz: num('track_width: copper weight in oz, default 1'),
    }, ['kind']),
  },
  {
    name: 'arrange_schematic',
    description: 'Arrange the parts you added in this turn and draw the wires between them, so that the schematic reads like one drawn by hand: related parts together, supplies up, grounds down, neighbours joined by wires, and names kept for grounds, the supplies of big chips and connections between separate blocks. It changes no connection. This happens by itself when you finish, so call it only to see the result before going on, or with everything: true when the person asks to tidy, arrange or wire the whole sheet (that moves their own parts too).',
    input_schema: obj({ everything: { type: 'boolean', description: 'Rearrange the whole sheet, including parts that were there before. Default false.' } }),
  },
  {
    name: 'run_checks',
    description: 'Run the electrical rule check on the schematic and return the problems found. Run this after making changes and fix what you caused.',
    input_schema: obj({}),
  },
  ...SIM_TOOLS,
  ...BOARD_TOOLS,
  ...ROUTE_TOOLS,
  ...AREA_TOOLS,
  ...COPPER_TOOLS,
  ...EXPORT_TOOLS,
].map((t) => ({ ...t, eager_input_streaming: true }));

// ------------------------------------------------------------- validation

/** Check a tool input against its schema. With eager input streaming the server no longer does this. */
export function validateInput(schema: Schema, input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'input must be an object';
  const props = (schema.properties ?? {}) as Record<string, { type?: string; enum?: unknown[]; items?: { type?: string } }>;
  const rec = input as Input;
  for (const req of (schema.required ?? []) as string[]) {
    if (rec[req] === undefined || rec[req] === null) return `missing required field "${req}"`;
  }
  for (const [k, v] of Object.entries(rec)) {
    const p = props[k];
    if (!p) return `unknown field "${k}"`;
    if (v === undefined || v === null) continue;
    const t = Array.isArray(v) ? 'array' : typeof v;
    if (p.type && p.type !== t) return `field "${k}" must be ${p.type}, got ${t}`;
    if (p.enum && !p.enum.includes(v)) return `field "${k}" must be one of ${p.enum.join(', ')}`;
    if (p.type === 'array' && p.items?.type && (v as unknown[]).some((i) => typeof i !== p.items!.type)) return `every item of "${k}" must be ${p.items.type}`;
  }
  return null;
}

// --------------------------------------------------------- placing parts

const ROW_WIDTH = 230;

/** Reserve a free rectangle of the sheet, below what is already there. */
function reserve(ctx: ToolContext, w: number, h: number, fullRow = false): { x: number; y: number } {
  if (!ctx.cursor) {
    const p = doc.get();
    const sheet = getSheet(p, ctx.sheetId);
    const empty = sheet.components.length === 0 && sheet.wires.length === 0;
    const b = sheetBBox(p, sheet);
    const x0 = empty ? 40 : snap(b.x1, 2.54);
    const y = empty ? 40 : snap(b.y2 + 22, 2.54);
    ctx.cursor = { x0, x: x0, y, rowH: 0 };
  }
  const c = ctx.cursor;
  if (fullRow || (c.x > c.x0 && c.x + w - c.x0 > ROW_WIDTH)) {
    c.y += c.rowH;
    c.x = c.x0;
    c.rowH = 0;
  }
  const at = { x: c.x, y: c.y };
  c.x += w;
  c.rowH = Math.max(c.rowH, h);
  if (fullRow) {
    c.y += c.rowH;
    c.x = c.x0;
    c.rowH = 0;
  }
  return at;
}

function slotFor(sym: SymbolDef): { w: number; h: number; cx: number; cy: number } {
  const b = symbolBBox(sym, 1, true);
  // Room around the symbol for wire stubs and their labels.
  return { w: snap(b.x2 - b.x1 + 30, 2.54), h: snap(b.y2 - b.y1 + 20, 2.54), cx: (b.x1 + b.x2) / 2, cy: (b.y1 + b.y2) / 2 };
}

function parsePin(text: string): { ref: string; pin: string } {
  const m = /^\s*([^.\s]+)\.(.+?)\s*$/.exec(text);
  if (!m) throw new ToolError(`"${text}" is not a pin. Write pins as REF.PIN, for example "U1.3".`);
  return { ref: m[1], pin: m[2] };
}

function locatePin(p: Project, text: string) {
  const { ref, pin } = parsePin(text);
  for (const sheet of p.sheets) {
    for (const comp of sheet.components) {
      if (comp.ref !== ref) continue;
      const hit = componentPins(p, comp).find((pp) => pp.pin.number === pin);
      if (hit) return { sheet, comp, pin: hit };
    }
  }
  const any = findByRef(p, ref);
  if (!any) throw new ToolError(`There is no component ${ref}. Use get_design to see what exists.`);
  const numbers = componentPins(p, any.comp).map((pp) => `${pp.pin.number}${pp.pin.name && pp.pin.name !== '~' ? `=${pp.pin.name}` : ''}`);
  throw new ToolError(`${ref} has no pin numbered "${pin}". Its pins are: ${numbers.join(', ')}.`);
}

const pinList = (sym: SymbolDef) => sym.pins.map((p) => ({ number: p.number, name: p.name === '~' ? '' : p.name, type: p.type }));

function describeNets(p: Project, names: string[]): Record<string, string[]> {
  const { netlist } = buildNetlist(p);
  const out: Record<string, string[]> = {};
  for (const n of names) {
    const net = netlist.nets.find((x) => x.name === n);
    out[n] = net ? net.pins.map((pin) => `${pin.ref}.${pin.pin}`) : [];
  }
  return out;
}

function partInfoFrom(r: Awaited<ReturnType<typeof jlcProvider.search>>[number]): PartInfo {
  const { mpn, manufacturer, supplier, sku, description, package: pkg, datasheet, url, price, stock, basic } = r;
  return { mpn, manufacturer, supplier, sku, description, package: pkg, datasheet, url, price, stock, basic };
}

// ----------------------------------------------------------------- tools

const handlers: Record<string, Handler> = {
  get_design() {
    const p = doc.get();
    const { netlist } = buildNetlist(p);
    const comps = p.sheets.flatMap((s) => s.components).filter((c) => !findSymbol(p, c.symbolId)?.power);
    const conn = analyzeConnectivity(p);
    const bb = outlineBBox(p.board.outline);
    const erc = runErc(p);
    return {
      project: p.name,
      ...(p.sheets.length > 1 ? { sheets: p.sheets.map((s) => s.name), current_sheet: getSheet(p, ui.get().sheetId).name } : {}),
      components: comps.map((c) => ({
        ref: c.ref, value: c.value, symbol: c.symbolId, footprint: c.footprintId ?? null,
        ...(c.part?.sku ? { part: `${c.part.supplier ?? ''} ${c.part.sku} ${c.part.mpn ?? ''}`.trim() } : {}),
        ...(c.dnp ? { dnp: true } : {}),
      })),
      nets: netlist.nets.map((n) => ({ name: n.name, pins: n.pins.map((x) => `${x.ref}.${x.pin}${x.pinName && x.pinName !== '~' ? `(${x.pinName})` : ''}`) })),
      ...(p.sheets.some((s) => s.frames.length) ? {
        frames: p.sheets.flatMap((s) => s.frames.map((f) => ({ title: f.title, ...(f.note ? { description: f.note } : {}), parts: frameRefs(s, f), ...(p.sheets.length > 1 ? { sheet: s.name } : {}) }))),
      } : {}),
      schematic_problems: erc.slice(0, 60).map((v) => `${v.severity}: ${v.message}`),
      board: {
        size_mm: [Math.round((bb.x2 - bb.x1) * 100) / 100, Math.round((bb.y2 - bb.y1) * 100) / 100],
        copper_layers: p.board.copperLayers,
        components_placed: p.board.components.filter((c) => isOnBoard(p, c)).length,
        components_parked_off_board: p.board.components.filter((c) => !isOnBoard(p, c)).length,
        tracks: p.board.tracks.length,
        unrouted_connections: conn.ratsnest.length,
      },
    };
  },

  search_library(input) {
    const list = searchDevices(String(input.query ?? '')).filter((d) => d.category !== 'Power').slice(0, 25);
    if (!list.length) return { results: [], hint: 'Nothing in the built-in library matches. Try search_parts for a real supplier part, which can be imported with add_component { lcsc }.' };
    return {
      results: list.map((d) => {
        const sym = findSymbol(null, d.symbolId);
        const pins = sym ? pinList(sym) : [];
        return {
          device: d.id, name: d.name, description: d.description ?? '', default_value: d.value ?? '', default_footprint: d.footprintId ?? null,
          other_footprints: d.footprints ?? [],
          ...(pins.length <= 10 ? { pins } : { pin_count: pins.length, hint: 'use get_pins for the pin list' }),
        };
      }),
      note: 'Supply rails and ground need no component: connect a pin to a net named GND, +3V3, +5V, VBUS and a power symbol is drawn.',
    };
  },

  get_pins(input) {
    const p = doc.get();
    if (typeof input.ref === 'string' && input.ref) {
      const hit = findByRef(p, input.ref);
      if (!hit) throw new ToolError(`There is no component ${input.ref}.`);
      const sym = findSymbol(p, hit.comp.symbolId);
      if (!sym) throw new ToolError(`${input.ref} has no symbol definition.`);
      const { pinNet } = buildNetlist(p).netlist;
      // What somebody said a pin on a supply net is for (set_pin_use), on whichever unit of the part it was said.
      const uses = Object.assign({}, ...p.sheets.flatMap((s) => s.components.filter((c) => c.ref === hit.comp.ref).map((c) => c.pinUse ?? {}))) as Record<string, string>;
      return { ref: hit.comp.ref, value: hit.comp.value, pins: pinList(sym).map((x) => ({ ...x, net: pinNet[`${hit.comp.ref}.${x.number}`] ?? null, ...(uses[x.number] ? { use: uses[x.number] } : {}) })) };
    }
    if (typeof input.device === 'string' && input.device) {
      const dev = libraryDevices().find((d) => d.id === input.device);
      const sym = findSymbol(p, dev?.symbolId ?? input.device);
      if (!sym) throw new ToolError(`Unknown device "${input.device}". Use search_library to find device ids.`);
      return { device: input.device, pins: pinList(sym) };
    }
    throw new ToolError('Give either ref or device.');
  },

  async add_component(input, ctx) {
    let symbolId: string;
    let footprintId = typeof input.footprint === 'string' && input.footprint ? input.footprint : undefined;
    let value = typeof input.value === 'string' && input.value ? input.value : undefined;
    let part: PartInfo | undefined;
    const warnings: string[] = [];
    if (typeof input.lcsc === 'string' && input.lcsc) {
      const cad = await fetchLcscPart(input.lcsc);
      edit(ctx, (d) => {
        d.symbols[cad.symbol.id] = cad.symbol;
        d.footprints[cad.footprint.id] = cad.footprint;
      });
      symbolId = cad.symbol.id;
      footprintId ??= cad.footprint.id;
      value ??= cad.part.mpn ?? cad.symbol.defaultValue;
      part = cad.part;
      warnings.push(...(cad.warnings ?? []));
    } else if (typeof input.device === 'string' && input.device) {
      const dev = libraryDevices().find((d) => d.id === input.device);
      const sym = findSymbol(doc.get(), dev?.symbolId ?? input.device);
      if (!sym) throw new ToolError(`Unknown device "${input.device}". Use search_library to find device ids, or pass lcsc to import a real part.`);
      if (sym.power) throw new ToolError('Power rails are not components. Use connect with a net name such as GND or +3V3 and the power symbol is drawn for you.');
      symbolId = sym.id;
      footprintId ??= dev?.footprintId;
      value ??= dev?.value;
    } else {
      throw new ToolError('Give either device (library id) or lcsc (supplier part number).');
    }
    if (footprintId && !findFootprint(doc.get(), footprintId)) throw new ToolError(`Unknown footprint "${footprintId}". search_library lists the footprints available for a device.`);
    const sym = findSymbol(doc.get(), symbolId)!;
    if (typeof input.ref === 'string' && input.ref && findByRef(doc.get(), input.ref)) throw new ToolError(`Reference ${input.ref} is already used.`);
    const slot = slotFor(sym);
    const at = reserve(ctx, slot.w, slot.h);
    let ref = '';
    edit(ctx, (d) => {
      const c = addComponent(d, ctx.sheetId, {
        symbolId, footprintId, value, part,
        ref: typeof input.ref === 'string' && input.ref ? input.ref : undefined,
        x: at.x + slot.w / 2 - slot.cx, y: at.y + slot.h / 2 - slot.cy,
      });
      ref = c.ref;
    });
    addedParts(ctx, [ref]);
    return { ref, value, footprint: footprintId ?? null, pins: pinList(sym), ...(warnings.length ? { import_warnings: warnings } : {}) };
  },

  connect(input, ctx) {
    const net = String(input.net).trim();
    if (!net) throw new ToolError('Net name is empty.');
    const done: string[] = [];
    const skipped: string[] = [];
    for (const text of input.pins as string[]) {
      const p = doc.get();
      const { comp, pin, sheet } = locatePin(p, text);
      const res = buildNetlist(p);
      const current = res.pinNetById[`${comp.id}:${pin.pin.number}`];
      const currentNet = res.netlist.nets.find((n) => n.name === current);
      if (current === net) {
        skipped.push(`${text} (already on ${net})`);
        continue;
      }
      if (currentNet && (currentNet.named || currentNet.pins.length > 1)) {
        throw new ToolError(`${text} is already connected to net ${current}. Use disconnect on it first if you mean to move it.`);
      }
      // Pick a stub length whose far end does not land on unrelated wiring.
      const outward = (pin.dir + 180) % 360;
      let stub = 0;
      for (const len of [2.54, 5.08, 7.62, 10.16]) {
        const d = rotatePt(len, 0, outward);
        const ex = snap(pin.x + d.x, SCH_GRID / 2), ey = snap(pin.y + d.y, SCH_GRID / 2);
        const key = ptKey(ex, ey);
        const blocked =
          sheet.wires.some((w) => pointOnSeg(ex, ey, w.x1, w.y1, w.x2, w.y2, 1e-3) || pointOnSeg(w.x1, w.y1, pin.x, pin.y, ex, ey, 1e-3) || pointOnSeg(w.x2, w.y2, pin.x, pin.y, ex, ey, 1e-3)) ||
          sheet.components.some((c) => c.id !== comp.id && componentPins(p, c).some((q) => ptKey(q.x, q.y) === key || pointOnSeg(q.x, q.y, pin.x, pin.y, ex, ey, 1e-3))) ||
          sheet.labels.some((l) => ptKey(l.x, l.y) === key);
        if (!blocked) {
          stub = len;
          break;
        }
      }
      // With no room for a stub the name goes right on the pin.
      edit(ctx, (d) => connectPinToNet(d, sheet.id, comp.id, pin.pin.number, net, { stub }));
      rewired(ctx, sheet.id, comp.ref);
      done.push(text);
    }
    return { net, connected: done, ...(skipped.length ? { skipped } : {}), net_now: describeNets(doc.get(), [net])[net], ...(isPowerNetName(net) ? {} : { note: 'Drawn as a net label.' }) };
  },

  disconnect(input, ctx) {
    const out: string[] = [];
    for (const text of input.pins as string[]) {
      const { comp, pin, sheet } = locatePin(doc.get(), text);
      edit(ctx, (d) => {
        const s = getSheet(d, sheet.id);
        detachPin(d, s, pin.x, pin.y);
      });
      rewired(ctx, sheet.id, comp.ref);
      out.push(`${comp.ref}.${pin.pin.number}`);
    }
    return { disconnected: out };
  },

  mark_no_connect(input, ctx) {
    const out: string[] = [];
    for (const text of input.pins as string[]) {
      const { pin, sheet } = locatePin(doc.get(), text);
      edit(ctx, (d) => {
        const s = getSheet(d, sheet.id);
        if (!s.noConnects.some((n) => samePt(n.x, n.y, pin.x, pin.y, 1e-3))) s.noConnects.push({ id: uid('n'), x: pin.x, y: pin.y });
      });
      out.push(text);
    }
    return { marked: out };
  },

  async arrange_schematic(input, ctx) {
    const everything = input.everything === true;
    if (!everything && !ctx.made.get(ctx.sheetId)?.size) throw new ToolError('You have added no parts to this sheet in this turn. Pass everything: true to rearrange the parts that were there before, if the person asked for that.');
    const r = await arrange(ctx, ctx.sheetId, everything);
    return r ?? { arranged: 0, note: 'There was nothing that could be rearranged without changing a connection.' };
  },

  use_sheet(input, ctx) {
    const name = String(input.name).trim();
    if (!name) throw new ToolError('The sheet name is empty.');
    const p = doc.get();
    const same = p.sheets.find((s) => s.name.toLowerCase() === name.toLowerCase());
    let id = same?.id ?? '';
    const blank = p.sheets.length === 1 && sheetIsEmpty(p.sheets[0]);
    if (!same) {
      edit(ctx, (d) => {
        // The empty sheet a new project starts with is simply given the name.
        if (blank) d.sheets[0].name = name;
        id = blank ? d.sheets[0].id : addSheet(d, name).id;
      });
    }
    ctx.sheetId = id;
    ctx.cursor = null;
    ui.patch({ sheetId: id, selection: [] });
    return { sheet: name, created: !same, sheets: doc.get().sheets.map((s) => ({ name: s.name, parts: s.components.filter((c) => !findSymbol(doc.get(), c.symbolId)?.power).length })) };
  },

  edit_component(input, ctx) {
    const hit = findByRef(doc.get(), String(input.ref));
    if (!hit) throw new ToolError(`There is no component ${input.ref}.`);
    const fp = typeof input.footprint === 'string' && input.footprint ? input.footprint : undefined;
    if (fp && !findFootprint(doc.get(), fp)) throw new ToolError(`Unknown footprint "${fp}".`);
    const newRef = typeof input.new_ref === 'string' && input.new_ref ? input.new_ref : undefined;
    if (newRef && newRef !== hit.comp.ref && findByRef(doc.get(), newRef)) throw new ToolError(`Reference ${newRef} is already used.`);
    edit(ctx, (d) => {
      const c = getSheet(d, hit.sheet.id).components.find((x) => x.id === hit.comp.id)!;
      if (typeof input.value === 'string') c.value = input.value;
      if (fp) {
        c.footprintId = fp;
        embedDefs(d, undefined, fp);
      }
      if (newRef) c.ref = newRef;
    });
    const c = findByRef(doc.get(), newRef ?? hit.comp.ref)!.comp;
    return { ref: c.ref, value: c.value, footprint: c.footprintId ?? null };
  },

  remove_component(input, ctx) {
    const hit = findByRef(doc.get(), String(input.ref));
    if (!hit) throw new ToolError(`There is no component ${input.ref}.`);
    const pins = componentPins(doc.get(), hit.comp);
    edit(ctx, (d) => {
      const s = getSheet(d, hit.sheet.id);
      for (const p of pins) detachPin(d, s, p.x, p.y);
      s.components = s.components.filter((c) => c.id !== hit.comp.id);
      pruneFrames(s);
    });
    rewired(ctx, hit.sheet.id, hit.comp.ref);
    ctx.made.get(hit.sheet.id)?.delete(hit.comp.ref);
    return { removed: hit.comp.ref };
  },

  list_blocks() {
    return { blocks: BLOCKS.map((b) => ({ block: b.id, title: b.title, description: b.description, params: b.params, ...(b.imports?.length ? { uses_supplier_parts: b.imports } : {}) })) };
  },

  async place_block(input, ctx) {
    const block = findBlock(String(input.block));
    if (!block) throw new ToolError(`Unknown block "${input.block}". list_blocks shows what is available.`);
    const given = (input.params && typeof input.params === 'object' ? input.params : {}) as Record<string, unknown>;
    const params: Record<string, string> = {};
    for (const p of block.params) params[p.name] = given[p.name] !== undefined ? String(given[p.name]) : p.default;
    const unknown = Object.keys(given).filter((k) => !block.params.some((p) => p.name === k));
    if (unknown.length) throw new ToolError(`Block ${block.id} has no parameter ${unknown.join(', ')}. Its parameters: ${block.params.map((p) => p.name).join(', ')}.`);
    // Blocks built around a real part need its symbol and footprint from the supplier first.
    const parts: Record<string, CadPart> = {};
    for (const id of block.imports ?? []) {
      try {
        parts[id] = await fetchLcscPart(id);
      } catch (err) {
        throw new ToolError(`Could not fetch part ${id} that this block is built around (${err instanceof Error ? err.message : String(err)}). Try again, or build the circuit by hand with add_component.`);
      }
    }
    const before = doc.get();
    const cursorBefore = ctx.cursor ? { ...ctx.cursor } : null;
    const at = reserve(ctx, 0, 0, true);
    let result: ReturnType<typeof block.build> | null = null;
    let failure: unknown = null;
    edit(ctx, (d) => {
      try {
        result = block.build(d, ctx.sheetId, at.x + 16, at.y + 6, params, parts);
      } catch (err) {
        failure = err;
      }
    });
    if (failure || !result) {
      // Leave no half-built block behind.
      doc.update((d) => {
        d.sheets = before.sheets;
        d.symbols = before.symbols;
        d.footprints = before.footprints;
      }, { transient: true });
      ctx.cursor = cursorBefore;
      const msg = failure instanceof Error ? failure.message : String(failure ?? 'the block could not be built');
      throw failure instanceof BlockError ? new ToolError(msg) : new Error(msg);
    }
    const r = result as unknown as ReturnType<typeof block.build>;
    if (ctx.cursor) ctx.cursor.y += snap(r.height + 16, 2.54);
    addedParts(ctx, r.refs);
    // A frame round the block says on the sheet what it is and does.
    const says = r.frame ?? { title: block.title.split(/[,(]/)[0].trim() };
    let frame = '';
    edit(ctx, (d) => {
      const s = getSheet(d, ctx.sheetId);
      const made = addFrameRound(d, s, s.components.filter((c) => r.refs.includes(c.ref)).map((c) => c.id), freeTitle(s, says.title), says.note);
      if (made) frame = made.title;
    });
    const warnings = Object.values(parts).flatMap((p) => p.warnings ?? []);
    const now = doc.get();
    const hungry = unsuppliedNets(now).filter((e) => e.loads.some((q) => r.refs.includes(q.ref))).map((e) => e.net.name);
    const rails = buildNetlist(now).netlist.nets.filter((n) => isPowerNetName(n.name) && !isGroundNetName(n.name) && !hungry.includes(n.name)).map((n) => n.name);
    return {
      block: block.id, components: r.refs, ...(frame ? { frame } : {}), nets: r.nets, tell_the_user: r.notes,
      ...(hungry.length ? { nothing_supplies_yet: hungry, supply_hint: `Nets are joined only by having the same name.${rails.length ? ` Supplies in the design so far: ${rails.join(', ')}.` : ''} Place the block that makes this supply, or use matching net names.` } : {}),
      ...(warnings.length ? { import_warnings: warnings } : {}),
    };
  },

  add_frame(input, ctx) {
    const title = String(input.title ?? '').trim();
    if (!title) throw new ToolError('A frame needs a title: what the section is, in a few words.');
    const refs = Array.isArray(input.refs) ? [...new Set(input.refs.map(String))] : [];
    if (!refs.length) throw new ToolError('Name the parts of the section in refs.');
    const p = doc.get();
    const hits = refs.map((ref) => ({ ref, hit: findByRef(p, ref) }));
    const missing = hits.filter((h) => !h.hit).map((h) => h.ref);
    if (missing.length) throw new ToolError(`There is no component ${missing.join(', ')}.`);
    const sheetIds = [...new Set(hits.map((h) => h.hit!.sheet.id))];
    if (sheetIds.length > 1) throw new ToolError(`These parts are on different sheets (${sheetIds.map((id) => getSheet(p, id).name).join(', ')}); a frame is on one sheet. Make one frame per sheet.`);
    const sheetId = sheetIds[0];
    const ids = getSheet(p, sheetId).components.filter((c) => refs.includes(c.ref) && !findSymbol(p, c.symbolId)?.power).map((c) => c.id);
    if (!ids.length) throw new ToolError('Supply symbols cannot be framed by themselves: name the parts of the section.');
    const note = typeof input.description === 'string' ? input.description.trim() : '';
    let id = '', added = false;
    edit(ctx, (d) => {
      const s = getSheet(d, sheetId);
      const there = s.frames.find((f) => f.parts?.length && f.title.toLowerCase() === title.toLowerCase());
      if (there) {
        id = there.id;
        added = true;
        putInFrame(d, s, id, ids);
        const now = s.frames.find((f) => f.id === id);
        if (now && note) now.note = note;
      } else id = addFrameRound(d, s, ids, title, note)?.id ?? '';
    });
    const now = doc.get(), sheet = getSheet(now, sheetId);
    const f = sheet.frames.find((x) => x.id === id);
    if (!f) throw new ToolError('The frame could not be made.');
    // Parts added in this turn are arranged when it ends, section by section. Older ones stay where they are.
    const mine = new Set(f.parts), box = frameBox(now, sheet, f);
    const inside = sheet.components.filter((c) => !mine.has(c.id) && !findSymbol(now, c.symbolId)?.power).filter((c) => {
      const b = componentBBox(now, c, false);
      return b.x1 < box.x2 && b.x2 > box.x1 && b.y1 < box.y2 && b.y2 > box.y1;
    }).map((c) => c.ref);
    const made = ctx.made.get(sheetId);
    const settles = inside.length > 0 && frameRefs(sheet, f).some((r) => made?.has(r));
    if (settles) ctx.loose.add(sheetId);
    return {
      frame: f.title, ...(added ? { added_to_the_existing_frame: true } : {}), parts: frameRefs(sheet, f),
      ...(inside.length && !settles ? { parts_of_other_sections_inside_its_box: [...new Set(inside)], hint: 'The frame is drawn round its parts where they stand now. arrange_schematic with everything: true draws every framed section apart from the others; ask the person before redrawing a sheet they arranged.' } : {}),
    };
  },

  remove_frame(input, ctx) {
    const title = String(input.title ?? '').trim().toLowerCase();
    const p = doc.get();
    const on = (s: Sheet) => s.frames.filter((f) => f.title.toLowerCase() === title);
    const here = getSheet(p, ctx.sheetId);
    const sheets = on(here).length ? [here] : p.sheets.filter((s) => on(s).length);
    if (!sheets.length) throw new ToolError(`There is no frame "${input.title ?? ''}". get_design lists the frames.`);
    if (sheets.length > 1) throw new ToolError(`Frames with that title are on the sheets ${sheets.map((s) => s.name).join(', ')}. Go to one with use_sheet first.`);
    const gone = on(sheets[0]);
    edit(ctx, (d) => {
      const s = getSheet(d, sheets[0].id);
      s.frames = s.frames.filter((f) => !gone.some((g) => g.id === f.id));
    });
    return { removed: gone[0].title, parts_stay: [...new Set(gone.flatMap((f) => frameRefs(sheets[0], f)))] };
  },

  async search_parts(input) {
    const limit = Math.max(1, Math.min(20, Number(input.limit) || 8));
    const list = await jlcProvider.search(String(input.query), {
      limit, inStockOnly: true, basicOnly: input.basic_only === true,
      package: typeof input.package === 'string' && input.package ? input.package : undefined,
    });
    if (!list.length) return { results: [], hint: 'No parts in stock match. Try fewer or different words, or drop the package filter.' };
    return {
      results: list.map((r) => ({ lcsc: r.sku, mpn: r.mpn, manufacturer: r.manufacturer, description: r.description, package: r.package, stock: r.stock, price_usd: r.price, basic: !!r.basic, ...(r.attributes ? { attributes: r.attributes } : {}) })),
    };
  },

  async assign_part(input, ctx) {
    const hit = findByRef(doc.get(), String(input.ref));
    if (!hit) throw new ToolError(`There is no component ${input.ref}.`);
    const found = await jlcProvider.search(String(input.lcsc), { limit: 1 });
    if (!found.length) throw new ToolError(`LCSC part ${input.lcsc} was not found.`);
    const part = partInfoFrom(found[0]);
    edit(ctx, (d) => {
      const c = getSheet(d, hit.sheet.id).components.find((x) => x.id === hit.comp.id)!;
      c.part = part;
    });
    return { ref: hit.comp.ref, part: `${part.sku} ${part.mpn ?? ''}`.trim(), package: part.package, footprint_on_schematic: hit.comp.footprintId ?? null, check: 'Confirm the package matches the footprint.' };
  },

  async choose_parts(input, ctx) {
    const refs = Array.isArray(input.refs) && input.refs.length ? (input.refs as string[]) : undefined;
    for (const r of refs ?? []) if (!findByRef(doc.get(), r)) throw new ToolError(`There is no component ${r}.`);
    const r = await pickParts(doc.get(), jlcProvider.search, refs);
    if (r.picked.length) edit(ctx, (d) => void applyPicks(d, r.picked));
    return {
      chosen: r.picked.map((x) => ({ refs: x.wish.refs, value: x.wish.value, part: `${x.part.sku} ${x.part.mpn ?? ''}`.trim(), description: x.part.description, basic: !!x.part.basic, price_usd: x.part.price, ...(x.note ? { check: x.note } : {}) })),
      ...(r.skipped.length ? { left_for_you: r.skipped } : {}),
    };
  },

  calculate(input) {
    const kind = String(input.kind);
    const need = (k: string): number => {
      const v = Number(input[k]);
      if (!Number.isFinite(v) || v <= 0) throw new ToolError(`calculate ${kind} needs a positive number for "${k}".`);
      return v;
    };
    if (kind === 'standard_value') {
      const series = typeof input.series === 'string' ? input.series : 'E24';
      return { series, ...nearestStandard(need('value'), series) };
    }
    if (kind === 'feedback_divider') {
      const vout = need('vout'), vref = need('vref');
      if (vout <= vref) throw new ToolError('vout must be above vref for a feedback divider.');
      const series = typeof input.series === 'string' ? input.series : 'E96';
      const base = SERIES[series] ?? SERIES.E96;
      const options: { r_top: number; r_bottom: number; vout: number; error_pct: number }[] = [];
      for (const rb of base.map((v) => v * 1e4)) {
        if (rb < 4700 || rb > 100_000) continue;
        const top = nearestStandard(rb * (vout / vref - 1), series).nearest;
        const got = vref * (1 + top / rb);
        options.push({ r_top: top, r_bottom: Number(rb.toPrecision(4)), vout: Number(got.toFixed(4)), error_pct: Number((((got - vout) / vout) * 100).toFixed(3)) });
      }
      options.sort((a, b) => Math.abs(a.error_pct) - Math.abs(b.error_pct));
      return { formula: 'Vout = Vref * (1 + Rtop / Rbottom)', best: options.slice(0, 4).map((o) => ({ ...o, r_top_text: formatOhms(o.r_top), r_bottom_text: formatOhms(o.r_bottom) })) };
    }
    if (kind === 'led_resistor') {
      const supply = need('supply'), vf = need('vf'), ma = need('current_ma');
      if (supply <= vf) throw new ToolError('The supply is not above the LED forward voltage, so the LED will not light.');
      const exact = ((supply - vf) / ma) * 1000;
      const r = nearestStandard(exact, typeof input.series === 'string' ? input.series : 'E24').nearest;
      const actual = ((supply - vf) / r) * 1000;
      return { exact_ohms: Number(exact.toFixed(1)), resistor: formatOhms(r), actual_current_ma: Number(actual.toFixed(2)), resistor_power_mw: Number((((actual / 1000) ** 2) * r * 1000).toFixed(2)) };
    }
    if (kind === 'rc') {
      const r = need('r'), c = need('c');
      return { time_constant_s: r * c, cutoff_hz: 1 / (2 * Math.PI * r * c) };
    }
    if (kind === 'track_width') {
      const amps = need('current_a');
      const rise = input.temp_rise_c === undefined ? 10 : need('temp_rise_c'), oz = input.copper_oz === undefined ? 1 : need('copper_oz');
      return { width_mm: Number(widthForCurrent(amps, rise, oz).toFixed(3)), for: `${amps} A, ${rise} C rise, ${oz} oz copper, outer layer (IPC-2221)`, note: 'Inner layers need roughly 2.6 times this width. A copper pour carries far more than a track.' };
    }
    throw new ToolError(`Unknown calculation "${kind}".`);
  },

  run_checks() {
    const v = runErc(doc.get());
    return {
      errors: v.filter((x) => x.severity === 'error').map((x) => x.message),
      warnings: v.filter((x) => x.severity === 'warning').slice(0, 80).map((x) => x.message),
    };
  },

  ...simHandlers,
  ...boardHandlers,
  ...routeHandlers,
  ...areaHandlers,
  ...copperHandlers,
  ...exportHandlers,
};

export { newToolContext, type ToolContext } from './toolkit';

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

/** Run one tool call. Never throws: failures come back as an error result the model can read. */
export async function executeTool(name: string, input: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const tool = TOOLS.find((t) => t.name === name);
  const handler = handlers[name];
  if (!tool || !handler) return { content: `Unknown tool "${name}".`, isError: true };
  const bad = validateInput(tool.input_schema, input);
  if (bad) return { content: `Invalid input for ${name}: ${bad}.`, isError: true };
  ctx.tool = name;
  ctx.call++;
  try {
    const result = await handler(input as Input, ctx);
    return { content: JSON.stringify(result), isError: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { content: err instanceof ToolError ? msg : `${name} failed: ${msg}`, isError: true };
  }
}

/** One-line description of a tool call for the chat transcript. */
export function describeCall(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Input;
  switch (name) {
    case 'get_design': return 'Reading the design';
    case 'search_library': return `Searching the library for "${i.query ?? ''}"`;
    case 'get_pins': return `Reading the pins of ${i.ref ?? i.device ?? ''}`;
    case 'add_component': return `Adding ${i.lcsc ? `supplier part ${i.lcsc}` : i.device ?? 'a component'}${i.value ? ` (${i.value})` : ''}`;
    case 'connect': return `Connecting ${Array.isArray(i.pins) ? i.pins.join(', ') : ''} to ${i.net ?? ''}`;
    case 'disconnect': return `Disconnecting ${Array.isArray(i.pins) ? i.pins.join(', ') : ''}`;
    case 'mark_no_connect': return `Marking ${Array.isArray(i.pins) ? i.pins.join(', ') : ''} as unused`;
    case 'arrange_schematic': return 'Arranging and wiring the schematic';
    case 'use_sheet': return `Going to the sheet "${i.name ?? ''}"`;
    case 'edit_component': return `Editing ${i.ref ?? ''}`;
    case 'remove_component': return `Removing ${i.ref ?? ''}`;
    case 'list_blocks': return 'Looking at the ready-made circuit blocks';
    case 'place_block': return `Placing the ${i.block ?? ''} block`;
    case 'add_frame': return `Framing ${Array.isArray(i.refs) ? i.refs.join(', ') : 'parts'} as "${i.title ?? ''}"`;
    case 'remove_frame': return `Removing the frame "${i.title ?? ''}"`;
    case 'search_parts': return `Searching supplier parts for "${i.query ?? ''}"`;
    case 'assign_part': return `Assigning ${i.lcsc ?? ''} to ${i.ref ?? ''}`;
    case 'choose_parts': return 'Choosing real parts for the generic values';
    case 'calculate': return `Calculating (${i.kind ?? ''})`;
    case 'run_checks': return 'Running the electrical rule check';
    case 'simulate': return i.frequency ? 'Simulating the circuit by frequency' : 'Simulating the circuit';
    case 'update_board': return 'Updating the board from the schematic';
    case 'get_board': return 'Reading the board';
    case 'get_net': return `Reading the net ${i.net ?? (i.pad ? `of ${i.pad}` : '')}`;
    case 'set_board_outline': return `Setting the board outline (${i.shape ?? ''})`;
    case 'place_part': return `Placing ${i.ref ?? 'a part'}${i.edge ? ` on the ${i.edge} edge` : ''}`;
    case 'auto_place': return 'Placing the parts on the board';
    case 'auto_layout': return 'Laying out the board (this can take a minute or two)';
    case 'tidy_labels': return 'Tidying the part labels';
    case 'set_design_rules': return 'Setting the design rules';
    case 'add_copper_free_area': return 'Reserving an area without copper';
    case 'set_net_current': return `Noting the current of ${Array.isArray(i.nets) ? i.nets.join(', ') : ''}`;
    case 'set_net_width': return `Setting the track width of ${Array.isArray(i.nets) ? i.nets.join(', ') : ''}`;
    case 'autoroute': return 'Autorouting the board';
    case 'clear_routing': return Array.isArray(i.nets) && i.nets.length ? `Clearing the tracks of ${i.nets.join(', ')}` : 'Clearing all tracks';
    case 'add_copper_pour': return `Adding a ${i.net ?? ''} copper pour on ${i.layer ?? 'B.Cu'}`;
    case 'remove_copper_pour': return i.id ? 'Removing a copper area' : `Removing the ${i.net ?? ''} copper pour`;
    case 'add_board_text': return `${i.remove ? 'Removing' : 'Printing'} "${i.text ?? ''}" on the board`;
    case 'check_board': return 'Checking the board';
    case 'accept_warnings': return i.bring_back === true ? 'Making accepted warnings count again' : `Accepting ${Array.isArray(i.warnings) ? i.warnings.length : 0} warning${Array.isArray(i.warnings) && i.warnings.length === 1 ? '' : 's'} as harmless here`;
    case 'set_pin_use': return `Noting what ${Array.isArray(i.pins) ? i.pins.join(', ') : ''} ${Array.isArray(i.pins) && i.pins.length === 1 ? 'is' : 'are'} for`;
    default: return describeRouteCall(name, i) ?? describeAreaCall(name, i) ?? describeCopperCall(name, i) ?? describeExportCall(name, i) ?? name;
  }
}
