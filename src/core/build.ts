// Helpers that build up a design step by step. The editors, the sample
// project and the AI assistant's tools all go through these, so a component
// placed by hand and one placed by the assistant are made the same way.
import type { PartInfo, Project, Rot, SchComponent, Sheet } from './types';
import { rotatePt, snap } from './geom';
import { uid } from './ids';
import { componentPins, nextRef } from './netlist';
import { embedDefs, findSymbol } from '../library';

export const SCH_GRID = 1.27;

export function getSheet(project: Project, sheetId?: string): Sheet {
  return project.sheets.find((s) => s.id === sheetId) ?? project.sheets[0];
}

export interface AddComponentOpts {
  symbolId: string;
  x: number;
  y: number;
  footprintId?: string;
  value?: string;
  ref?: string;
  rot?: Rot;
  mirror?: boolean;
  part?: PartInfo;
}

/** Place a component on a sheet. Returns it (a draft object when called inside an update). */
export function addComponent(draft: Project, sheetId: string | undefined, o: AddComponentOpts): SchComponent {
  const sheet = getSheet(draft, sheetId);
  const sym = findSymbol(draft, o.symbolId);
  if (!sym) throw new Error(`Unknown symbol "${o.symbolId}"`);
  const footprintId = o.footprintId ?? sym.defaultFootprint;
  embedDefs(draft, o.symbolId, footprintId);
  const comp: SchComponent = {
    id: uid('c'),
    symbolId: o.symbolId,
    ref: o.ref ?? nextRef(draft, sym.refPrefix),
    value: o.value ?? sym.defaultValue ?? sym.name,
    x: snap(o.x, SCH_GRID),
    y: snap(o.y, SCH_GRID),
    rot: o.rot ?? 0,
  };
  if (footprintId && !sym.power) comp.footprintId = footprintId;
  if (o.mirror) comp.mirror = true;
  if (o.part) comp.part = o.part;
  sheet.components.push(comp);
  return comp;
}

export function addWire(draft: Project, sheetId: string | undefined, x1: number, y1: number, x2: number, y2: number): void {
  if (Math.abs(x1 - x2) < 1e-6 && Math.abs(y1 - y2) < 1e-6) return;
  getSheet(draft, sheetId).wires.push({ id: uid('w'), x1, y1, x2, y2 });
}

export function addLabel(draft: Project, sheetId: string | undefined, x: number, y: number, name: string, rot: Rot = 0): void {
  getSheet(draft, sheetId).labels.push({ id: uid('l'), x, y, name, rot });
}

const POWER_RE = /^(GND|GNDA|GNDD|GNDPWR|AGND|DGND|PGND|VSS|VCC|VDD|VBUS|VIN|VBAT|VSYS|\+\d+V\d*|-\d+V\d*)$/i;
const GROUND_RE = /^(GND|GNDA|GNDD|GNDPWR|AGND|DGND|PGND|VSS)$/i;

/** True when a net name reads as a supply rail, so a power port suits it better than a label. */
export const isPowerNetName = (name: string): boolean => POWER_RE.test(name);
export const isGroundNetName = (name: string): boolean => GROUND_RE.test(name);

/**
 * Connect one pin to a named net by drawing a short stub from the pin and
 * ending it in a label (or a power port for supply rails).
 */
export function connectPinToNet(
  draft: Project,
  sheetId: string | undefined,
  compId: string,
  pinNumber: string,
  netName: string,
  opts: { stub?: number; style?: 'auto' | 'label' | 'power' } = {},
): void {
  const sheet = getSheet(draft, sheetId);
  const comp = sheet.components.find((c) => c.id === compId);
  if (!comp) throw new Error(`Component ${compId} not found`);
  const pin = componentPins(draft, comp).find((p) => p.pin.number === pinNumber);
  if (!pin) throw new Error(`${comp.ref} has no pin ${pinNumber}`);
  const outward = ((pin.dir + 180) % 360) as Rot;
  const d = rotatePt(opts.stub ?? 2.54, 0, outward);
  // Without a stub the name sits exactly on the pin.
  const ex = opts.stub === 0 ? pin.x : snap(pin.x + d.x, SCH_GRID / 2);
  const ey = opts.stub === 0 ? pin.y : snap(pin.y + d.y, SCH_GRID / 2);
  addWire(draft, sheet.id, pin.x, pin.y, ex, ey);
  const usePower = opts.style === 'power' || (opts.style !== 'label' && isPowerNetName(netName));
  if (usePower) {
    const ground = isGroundNetName(netName);
    // Ground symbols hang down (270), supply symbols point up (90).
    const rot = (((outward - (ground ? 270 : 90)) % 360) + 360) % 360;
    addComponent(draft, sheet.id, { symbolId: `PWR:${netName}`, x: ex, y: ey, rot: rot as Rot, ref: nextRef(draft, '#PWR'), value: netName });
  } else {
    addLabel(draft, sheet.id, ex, ey, netName, outward);
  }
}

/** Find a component by its reference designator on any sheet. */
export function findByRef(project: Project, ref: string): { sheet: Sheet; comp: SchComponent } | undefined {
  for (const sheet of project.sheets) {
    const comp = sheet.components.find((c) => c.ref === ref);
    if (comp) return { sheet, comp };
  }
  return undefined;
}
