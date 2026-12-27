// Document model for a Circuit Studio project.
//
// Conventions used everywhere:
//  - All lengths are millimetres. Angles are degrees.
//  - X grows right, Y grows DOWN (screen convention) in schematic, symbol,
//    footprint and board space. Footprints are described as seen from the top
//    of the board; a bottom-side component is mirrored in X at placement.
//  - Positive rotation is counter-clockwise as seen on screen.
//  - The project is plain JSON and is treated as immutable: every edit makes a
//    new object, which is what undo/redo relies on.

export interface Vec {
  x: number;
  y: number;
}

/** Right-angle rotation used in the schematic. */
export type Rot = 0 | 90 | 180 | 270;

// ---------------------------------------------------------------- symbols

export type PinType =
  | 'input'
  | 'output'
  | 'bidirectional'
  | 'tristate'
  | 'passive'
  | 'power_in'
  | 'power_out'
  | 'open_collector'
  | 'open_emitter'
  | 'unspecified'
  | 'no_connect';

export interface SymPin {
  /** Pad number this pin maps to on the footprint, e.g. "1" or "A3". */
  number: string;
  name: string;
  /** Connection point (the outer end of the pin), symbol coordinates. */
  x: number;
  y: number;
  length: number;
  /** Direction from the connection point toward the symbol body. 0 = +X. */
  dir: Rot;
  type: PinType;
  hidden?: boolean;
  /** Unit this pin belongs to, for multi-unit symbols. Absent = all units. */
  unit?: number;
}

export type SymFill = 'none' | 'body' | 'solid';

export type SymShape = (
  | { kind: 'line'; pts: number[]; fill?: SymFill }
  | { kind: 'rect'; x: number; y: number; w: number; h: number; fill?: SymFill }
  | { kind: 'circle'; cx: number; cy: number; r: number; fill?: SymFill }
  /** Arc from angle a0 to a1 (degrees, counter-clockwise on screen). */
  | { kind: 'arc'; cx: number; cy: number; r: number; a0: number; a1: number }
  | { kind: 'text'; x: number; y: number; text: string; size: number; anchor?: 'start' | 'middle' | 'end' }
) & { unit?: number; width?: number };

export type LibSource = 'builtin' | 'easyeda' | 'kicad' | 'custom' | 'ai';

export interface SymbolDef {
  id: string;
  name: string;
  description?: string;
  keywords?: string[];
  /** Reference designator prefix: R, C, U, J ... */
  refPrefix: string;
  pins: SymPin[];
  shapes: SymShape[];
  /** Number of units (gates) in the package. Default 1. */
  units?: number;
  /** Power port: the single pin joins the global net named by the value. */
  power?: boolean;
  hidePinNumbers?: boolean;
  hidePinNames?: boolean;
  defaultValue?: string;
  defaultFootprint?: string;
  source?: LibSource;
}

// -------------------------------------------------------------- schematic

/** A real, orderable part attached to a component. */
export interface PartInfo {
  mpn?: string;
  manufacturer?: string;
  /** Supplier name, e.g. "LCSC", "Digi-Key", "Mouser". */
  supplier?: string;
  /** Supplier's part number, e.g. LCSC "C25804". */
  sku?: string;
  description?: string;
  package?: string;
  datasheet?: string;
  url?: string;
  /** Unit price in USD at quantity 1 when known. */
  price?: number;
  stock?: number;
  /** JLCPCB "basic" part (no extended-part fee). */
  basic?: boolean;
}

export interface SchComponent {
  id: string;
  symbolId: string;
  /** Which unit of a multi-unit symbol this instance draws. Default 1. */
  unit?: number;
  ref: string;
  value: string;
  footprintId?: string;
  x: number;
  y: number;
  rot: Rot;
  /** Mirror in X (applied before rotation). */
  mirror?: boolean;
  part?: PartInfo;
  props?: Record<string, string>;
  /** Do not populate: left out of the BOM and placement file. */
  dnp?: boolean;
  /**
   * What somebody said about pins on supply nets, by pin number: `sense` for a pin that only measures or
   * takes next to nothing (no wide copper has to lead to it), `power` for one the net's current goes
   * through. Everything else is worked out (core/heat.ts).
   */
  pinUse?: Record<string, PinUse>;
}

export type PinUse = 'sense' | 'power';

export interface Wire {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface NetLabel {
  id: string;
  x: number;
  y: number;
  name: string;
  rot: Rot;
  /** Written above the horizontal wire it names instead of at the end of one (only with rot 0). */
  over?: boolean;
}

/** Explicit connection dot where two wires cross. */
export interface Junction {
  id: string;
  x: number;
  y: number;
}

export interface NoConnect {
  id: string;
  x: number;
  y: number;
}

export interface SchText {
  id: string;
  x: number;
  y: number;
  text: string;
  size: number;
}

/**
 * A box round a section of a sheet, with what the section is and does. A drawing only: it
 * connects nothing. Use schematic/frames.ts for where it is.
 */
export interface SchFrame {
  id: string;
  title: string;
  /** What the section does, in a sentence or two. */
  note?: string;
  /** Ids of the parts it belongs to. While any of them is on the sheet it is drawn round them, wherever they are. */
  parts?: string[];
  /** Where it is when it belongs to no parts: top left corner, width and height. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Sheet {
  id: string;
  name: string;
  components: SchComponent[];
  wires: Wire[];
  labels: NetLabel[];
  junctions: Junction[];
  noConnects: NoConnect[];
  texts: SchText[];
  frames: SchFrame[];
}

// ------------------------------------------------------------- footprints

export type PadShape = 'rect' | 'roundrect' | 'circle' | 'oval';
export type PadType = 'smd' | 'thru' | 'npth';

export interface Pad {
  number: string;
  type: PadType;
  shape: PadShape;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Pad rotation relative to the footprint, degrees. */
  rot?: number;
  /** Round drill diameter for thru / npth pads. For a slot, the slot's width. */
  drill?: number;
  /**
   * Makes the hole a slot: its end-to-end length, measured along the pad's
   * longer side (h when h >= w, otherwise w). Use shapes.padHole for geometry.
   */
  slotLength?: number;
  /**
   * Where the hole is when it is not in the middle of the pad: its centre measured from the
   * pad's centre, in the pad's own frame (before `rot`). Use shapes.padHole for geometry.
   */
  holeX?: number;
  holeY?: number;
  /** Corner radius as a fraction of the shorter side, for roundrect. */
  rratio?: number;
  /** No solder paste on this pad (e.g. test points, thermal pads split elsewhere). */
  noPaste?: boolean;
}

/** Footprint drawing layers, relative to the side the component sits on. */
export type FpLayer = 'silk' | 'fab' | 'courtyard';

export type FpGraphic =
  | { kind: 'line'; layer: FpLayer; x1: number; y1: number; x2: number; y2: number; width: number }
  | { kind: 'circle'; layer: FpLayer; cx: number; cy: number; r: number; width: number; fill?: boolean }
  | { kind: 'arc'; layer: FpLayer; cx: number; cy: number; r: number; a0: number; a1: number; width: number }
  | { kind: 'poly'; layer: FpLayer; pts: number[]; width: number; fill?: boolean }
  /** text may contain %R (reference) and %V (value). */
  | { kind: 'text'; layer: FpLayer; x: number; y: number; text: string; size: number; rot?: number };

/**
 * 3D body built from simple solids, in footprint coordinates (mm, Y down),
 * with Z measured up from the board surface the component sits on.
 * The same list drives the 3D view and the STEP / mesh export.
 */
export type Solid =
  /** Box centred on (x, y), spanning z .. z+h, rotated about Z by rot. */
  | { kind: 'box'; x: number; y: number; z: number; w: number; l: number; h: number; color: string; rot?: number }
  /** Cylinder centred on (x, y); axis 'z' stands up, 'x' / 'y' lies flat with its centre line at height z + d/2. */
  | { kind: 'cyl'; x: number; y: number; z: number; d: number; h: number; color: string; axis?: 'x' | 'y' | 'z' }
  /** Closed polygon (x,y pairs) extruded from z to z+h. */
  | { kind: 'extrude'; pts: number[]; z: number; h: number; color: string };

export interface Model3D {
  solids: Solid[];
  /**
   * Optional detailed mesh from a parts supplier, shown in the 3D view in
   * place of `solids` once downloaded. `solids` stays as the fallback and is
   * what the STEP export uses.
   */
  meshRef?: {
    provider: 'easyeda';
    uuid: string;
    /** Rotation the supplier stores for the model, degrees about x, y, z. */
    rot?: [number, number, number];
    /** Centre of the model's outline on the footprint (footprint mm, Y down), when the supplier gives one. */
    cx?: number;
    cy?: number;
  };
}

export interface FootprintDef {
  id: string;
  name: string;
  description?: string;
  keywords?: string[];
  pads: Pad[];
  graphics: FpGraphic[];
  model?: Model3D;
  /** Areas without copper on any layer, such as below an antenna: x,y pairs. See core/keepout.ts. */
  keepouts?: number[][];
  /** True when the part is surface-mount (goes in the placement file). */
  smd: boolean;
  source?: LibSource;
}

// ------------------------------------------------------------------ board

export type CopperLayer = 'F.Cu' | 'In1.Cu' | 'In2.Cu' | 'B.Cu';
export type Side = 'top' | 'bottom';

/** Every layer the board editor can show or the fab export can write. */
export type BoardLayer =
  | CopperLayer
  | 'F.SilkS'
  | 'B.SilkS'
  | 'F.Mask'
  | 'B.Mask'
  | 'F.Paste'
  | 'B.Paste'
  | 'F.Fab'
  | 'B.Fab'
  | 'F.CrtYd'
  | 'B.CrtYd'
  | 'Edge.Cuts';

export interface BoardComponent {
  id: string;
  /** Reference designator; this is the link back to the schematic. */
  ref: string;
  value: string;
  footprintId: string;
  x: number;
  y: number;
  /** Rotation in degrees, any angle. */
  rot: number;
  side: Side;
  locked?: boolean;
  /**
   * This part's own reference label, where it differs from the footprint's: position and angle
   * in the footprint's frame, so the label travels with the part. See core/labels.ts.
   */
  label?: {
    x?: number;
    y?: number;
    rot?: number;
    size?: number;
    hidden?: boolean;
    /** Placed by hand: tidying the labels leaves it alone. */
    fixed?: boolean;
  };
  /** Pad number -> net name. Pads missing here are unconnected. */
  padNets: Record<string, string>;
  part?: PartInfo;
  dnp?: boolean;
}

export interface Track {
  id: string;
  net: string;
  layer: CopperLayer;
  width: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Plated through via connecting all copper layers. */
export interface Via {
  id: string;
  net: string;
  x: number;
  y: number;
  dia: number;
  drill: number;
}

/** Copper pour. `filled` is the computed result and is rebuilt on demand. */
export interface Zone {
  id: string;
  net: string;
  layer: CopperLayer;
  /** Outline polygon, x,y pairs. */
  pts: number[];
  clearance?: number;
  /**
   * Which pads of the pour's own net are joined by thin spokes (thermal relief)
   * instead of solid copper, so the pour does not draw the soldering heat away:
   * through-hole pads (the default), all pads but large heat pads, or none.
   */
  relief?: 'through-hole' | 'all' | 'none';
  /** The opposite of a pour: no copper in here, on any layer. Net and layer mean nothing then. */
  keepout?: boolean;
  /** Computed fill: list of polygons, each [outer, hole, hole...] as x,y pair arrays. */
  filled?: number[][][];
}

export type BoardGraphic = (
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number; width: number }
  | { kind: 'circle'; cx: number; cy: number; r: number; width: number }
  | { kind: 'text'; x: number; y: number; text: string; size: number; rot?: number }
) & { id: string; layer: 'F.SilkS' | 'B.SilkS' };

/**
 * One vertex of a closed outline. `bulge` describes the edge from this vertex
 * to the next one, DXF style: 0 = straight, otherwise tan(sweep / 4). The DXF
 * formula is applied to board coordinates as they are, so on screen (Y down) a
 * positive bulge bends the edge to the LEFT of its direction of travel.
 * Use geom.arcFromBulge to get centre / radius / angles; never redo the math.
 */
export interface OutlineVertex {
  x: number;
  y: number;
  bulge?: number;
}

export interface OutlinePath {
  pts: OutlineVertex[];
}

export interface DesignRules {
  /** Minimum copper-to-copper gap between different nets. */
  clearance: number;
  /** Default width for new tracks. */
  trackWidth: number;
  minTrackWidth: number;
  viaDia: number;
  viaDrill: number;
  minDrill: number;
  /** Minimum copper ring around a plated hole. */
  minAnnular: number;
  /** Minimum distance between the edges of two drilled holes. */
  minHoleGap: number;
  /** Minimum copper distance from the board edge. */
  edgeClearance: number;
  /** Per-net default track widths, e.g. { GND: 0.5 }. */
  netWidths?: Record<string, number>;
  /** The most a net has to deliver, in amperes, e.g. { '+5V': 2 }. Heat and track widths are judged by it. */
  netCurrents?: Record<string, number>;
  /** Finished copper of the outside layers, in ounces per square foot (1 oz is 0.035 mm). Default 1. Ask core/ampacity.ts. */
  copperOz?: number;
  /** Copper of the layers inside a four-layer board, in ounces. Default 0.5, which is what is made unless more is ordered. */
  innerCopperOz?: number;
}

/**
 * A warning of the board check that somebody looked into and found harmless here. It stays set aside
 * for as long as it is about the same things (core/accept.ts); errors cannot be accepted.
 */
export interface AcceptedWarning {
  key: string;
  /** Why it is fine, in the words of whoever accepted it. */
  note: string;
}

export interface Board {
  outline: OutlinePath;
  cutouts: OutlinePath[];
  /** Finished board thickness. */
  thickness: number;
  copperLayers: 2 | 4;
  components: BoardComponent[];
  tracks: Track[];
  vias: Via[];
  zones: Zone[];
  graphics: BoardGraphic[];
  rules: DesignRules;
  /** Warnings of the board check that were looked into and set aside. */
  accepted?: AcceptedWarning[];
}

// ---------------------------------------------------------------- project

/** How a voltage goes over time. */
export type Wave =
  | { kind: 'steady'; volts: number }
  /** From `low` to `high` and back, high for `duty` of each period (0 to 1). */
  | { kind: 'pulse'; low: number; high: number; period: number; duty: number }
  | { kind: 'sine'; offset: number; amplitude: number; hertz: number };

/** Choices for the simulation, by net name or reference. What is missing is worked out (sim/plan.ts). */
export interface SimSettings {
  mode?: 'time' | 'frequency';
  /** How long to simulate, s. */
  duration?: number;
  /** Begin with everything discharged and the supplies coming on (default), or with the circuit settled. */
  start?: 'off' | 'settled';
  /** Supplies from outside: volts, or off; `offAt` unplugs one while running, s. */
  supplies?: Record<string, { volts?: number; off?: boolean; offAt?: number }>;
  /** Current drawn from a net, A; from `stepAt` seconds on `stepTo`. */
  loads?: Record<string, { amps: number; stepAt?: number; stepTo?: number }>;
  /** Signals fed into nets; null for none. */
  signals?: Record<string, Wave | null>;
  /** Buttons pressed at a time, for some time, s. */
  buttons?: Record<string, { at: number; for: number }>;
  /** Curves shown: net names, or references for the current through a part. */
  probes?: string[];
  /** Range of a frequency response, Hz. */
  from?: number;
  to?: number;
  /** Net the signal goes in at, for a frequency response. */
  input?: string;
}

export interface Project {
  format: 'circuit-studio';
  version: 1;
  name: string;
  /** Definitions used by this project, embedded so the file is self-contained. */
  symbols: Record<string, SymbolDef>;
  footprints: Record<string, FootprintDef>;
  sheets: Sheet[];
  board: Board;
  /** What the person set up for simulating the circuit. Everything else is worked out from the schematic. */
  sim?: SimSettings;
}

// ---------------------------------------------------------------- netlist

export interface NetPin {
  ref: string;
  pin: string;
  pinName: string;
  type: PinType;
  compId: string;
}

export interface Net {
  name: string;
  pins: NetPin[];
  /** True when the name came from a label or power port rather than being generated. */
  named: boolean;
}

export interface NetlistComponent {
  ref: string;
  value: string;
  footprintId?: string;
  part?: PartInfo;
  dnp?: boolean;
  /** Schematic component ids (several for multi-unit parts). */
  compIds: string[];
}

export interface Netlist {
  nets: Net[];
  components: NetlistComponent[];
  /** "REF.PIN" -> net name. */
  pinNet: Record<string, string>;
}

/** A problem reported by the electrical or design rule check. */
export interface Violation {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  /** Where to point the user, in sheet or board coordinates. */
  x?: number;
  y?: number;
  sheetId?: string;
  layer?: BoardLayer;
  /** Ids of the objects involved, for selection. */
  ids?: string[];
  /** Set on a warning of the board check that was accepted (core/accept.ts): not counted, listed apart. */
  accepted?: { note: string };
}
