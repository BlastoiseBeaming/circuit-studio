// Built-in footprints, generated from package dimensions. Land patterns follow
// the nominal (IPC density level B) values used by the KiCad libraries.
// Footprint space: mm, Y down, origin at the package centre, seen from the top.
// Pin 1 is top-left and numbering runs counter-clockwise, as on real packages.
import type { FootprintDef, FpGraphic, Pad, Solid } from '../core/types';

const SILK_W = 0.12;
const FAB_W = 0.1;
const CRT_W = 0.05;

export const COLORS = {
  body: '#2a2c30',
  bodyLight: '#3a3d42',
  lead: '#c9ccd1',
  gold: '#d4a94a',
  resistor: '#1c1c1e',
  capacitor: '#b3936b',
  inductor: '#4a4a4f',
  can: '#1e2c5c',
  metal: '#b9bcc4',
  plasticBlack: '#18181a',
  green: '#2f8f4e',
  ledRed: '#e24a3b',
  white: '#e8e8e4',
};

// ---------------------------------------------------------------- helpers

function rectGfx(layer: FpGraphic['layer'], x1: number, y1: number, x2: number, y2: number, width: number): FpGraphic[] {
  return [
    { kind: 'line', layer, x1, y1, x2, y2: y1, width },
    { kind: 'line', layer, x1: x2, y1, x2, y2, width },
    { kind: 'line', layer, x1: x2, y1: y2, x2: x1, y2, width },
    { kind: 'line', layer, x1, y1: y2, x2: x1, y2: y1, width },
  ];
}

/** Extent of all pads, used to size courtyards. */
function padExtent(pads: Pad[]): { x1: number; y1: number; x2: number; y2: number } {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const p of pads) {
    const r = ((p.rot ?? 0) % 180) === 90;
    const w = r ? p.h : p.w;
    const h = r ? p.w : p.h;
    x1 = Math.min(x1, p.x - w / 2);
    x2 = Math.max(x2, p.x + w / 2);
    y1 = Math.min(y1, p.y - h / 2);
    y2 = Math.max(y2, p.y + h / 2);
  }
  return { x1, y1, x2, y2 };
}

function courtyard(pads: Pad[], bodyW: number, bodyL: number, margin = 0.25): FpGraphic[] {
  const e = padExtent(pads);
  const x1 = Math.min(e.x1, -bodyW / 2) - margin;
  const x2 = Math.max(e.x2, bodyW / 2) + margin;
  const y1 = Math.min(e.y1, -bodyL / 2) - margin;
  const y2 = Math.max(e.y2, bodyL / 2) + margin;
  const r = (v: number) => Math.round(v * 100) / 100;
  return rectGfx('courtyard', r(x1), r(y1), r(x2), r(y2), CRT_W);
}

const refText = (y: number, size = 0.8): FpGraphic => ({ kind: 'text', layer: 'silk', x: 0, y, text: '%R', size });
const valText = (y = 0, size = 0.6): FpGraphic => ({ kind: 'text', layer: 'fab', x: 0, y, text: '%V', size });

const smd = (number: string, x: number, y: number, w: number, h: number, shape: Pad['shape'] = 'roundrect'): Pad => ({
  number, type: 'smd', shape, x, y, w, h, rratio: shape === 'roundrect' ? 0.25 : undefined,
});

const thru = (number: string, x: number, y: number, dia: number, drill: number, shape: Pad['shape'] = 'circle', h = dia): Pad => ({
  number, type: 'thru', shape, x, y, w: dia, h, drill,
});

const box = (x: number, y: number, z: number, w: number, l: number, h: number, color: string): Solid => ({ kind: 'box', x, y, z, w, l, h, color });

/** Gull-wing lead running outward along +/-X or +/-Y from the body edge to the pad tip. */
function gullLead(axis: 'x' | 'y', pos: number, tip: number, bodyEdge: number, leadW: number, bodyH: number): Solid[] {
  const t = 0.15;
  const dir = Math.sign(tip) || 1;
  const footLen = Math.min(0.6, Math.abs(tip - bodyEdge) * 0.55);
  const riserAt = tip - dir * footLen;
  const shoulderLen = Math.abs(riserAt - bodyEdge) + t / 2;
  const zs = Math.max(t, bodyH * 0.5);
  const mk = (c: number, len: number, z: number, h: number): Solid =>
    axis === 'x' ? box(c, pos, z, len, leadW, h, COLORS.lead) : box(pos, c, z, leadW, len, h, COLORS.lead);
  return [
    mk(tip - (dir * footLen) / 2, footLen, 0, t),
    mk(riserAt, t, 0, zs),
    mk((riserAt + bodyEdge) / 2, shoulderLen, zs - t, t),
  ];
}

const pin1Dot = (x: number, y: number, z: number, d = 0.4): Solid => ({ kind: 'cyl', x, y, z, d, h: 0.02, color: '#8a8d93' });

// ------------------------------------------------------------ chip parts

interface ChipDim { padX: number; padW: number; padH: number; l: number; w: number; h: number; term: number }
const CHIP: Record<string, ChipDim> = {
  '0402': { padX: 0.51, padW: 0.54, padH: 0.64, l: 1.0, w: 0.5, h: 0.35, term: 0.2 },
  '0603': { padX: 0.825, padW: 0.8, padH: 0.95, l: 1.6, w: 0.8, h: 0.45, term: 0.3 },
  '0805': { padX: 0.9125, padW: 1.025, padH: 1.4, l: 2.0, w: 1.25, h: 0.5, term: 0.4 },
  '1206': { padX: 1.4625, padW: 1.125, padH: 1.75, l: 3.2, w: 1.6, h: 0.55, term: 0.5 },
  '1210': { padX: 1.4625, padW: 1.125, padH: 2.65, l: 3.2, w: 2.5, h: 0.9, term: 0.5 },
  '2512': { padX: 2.9625, padW: 1.325, padH: 3.35, l: 6.3, w: 3.2, h: 0.6, term: 0.6 },
};
const CHIP_METRIC: Record<string, string> = { '0402': '1005', '0603': '1608', '0805': '2012', '1206': '3216', '1210': '3225', '2512': '6332' };

type ChipKind = 'R' | 'C' | 'L' | 'LED' | 'D';
const CHIP_NAMES: Record<ChipKind, string> = { R: 'Resistor', C: 'Capacitor', L: 'Inductor', LED: 'LED', D: 'Diode' };

export function chip(kind: ChipKind, size: string): FootprintDef {
  const d = CHIP[size];
  const polarized = kind === 'LED' || kind === 'D';
  const pads = [smd('1', -d.padX, 0, d.padW, d.padH), smd('2', d.padX, 0, d.padW, d.padH)];
  const g: FpGraphic[] = [];
  const sy = d.padH / 2 + 0.12;
  const gap = d.padX - d.padW / 2 - 0.15;
  if (gap > 0.1) {
    g.push({ kind: 'line', layer: 'silk', x1: -gap, y1: -sy, x2: gap, y2: -sy, width: SILK_W });
    g.push({ kind: 'line', layer: 'silk', x1: -gap, y1: sy, x2: gap, y2: sy, width: SILK_W });
  }
  if (polarized) {
    // Bar on the pad 1 (cathode) side.
    const bx = -(d.padX + d.padW / 2 + 0.18);
    g.push({ kind: 'line', layer: 'silk', x1: bx, y1: -sy, x2: bx, y2: sy, width: SILK_W });
  }
  g.push(...rectGfx('fab', -d.l / 2, -d.w / 2, d.l / 2, d.w / 2, FAB_W));
  g.push(...courtyard(pads, d.l, d.w, size === '0402' ? 0.15 : 0.2));
  g.push(refText(-(d.padH / 2 + 0.75), size === '0402' ? 0.6 : 0.8), valText(0, Math.min(0.5, d.w * 0.5)));
  const bodyColor = kind === 'R' ? COLORS.resistor : kind === 'C' ? COLORS.capacitor : kind === 'L' ? COLORS.inductor : kind === 'LED' ? COLORS.white : COLORS.plasticBlack;
  const inner = d.l - 2 * d.term;
  const solids: Solid[] = [
    box(0, 0, 0, inner, d.w, d.h, bodyColor),
    box(-(d.l - d.term) / 2, 0, 0, d.term, d.w, d.h, COLORS.lead),
    box((d.l - d.term) / 2, 0, 0, d.term, d.w, d.h, COLORS.lead),
  ];
  if (kind === 'LED') solids.push(box(0, 0, d.h, inner * 0.8, d.w * 0.8, d.h * 0.6, COLORS.ledRed));
  return {
    id: `${kind}_${size}`,
    name: `${kind}_${size}_${CHIP_METRIC[size]}Metric`,
    description: `${CHIP_NAMES[kind]}, SMD ${size} (${CHIP_METRIC[size]} metric)`,
    keywords: [kind.toLowerCase(), size, 'smd', 'chip'],
    pads, graphics: g, model: { solids }, smd: true, source: 'builtin',
  };
}

/**
 * Power inductors for switching supplies. The pads are what the makers of the common series in each
 * size have in common (Sunlord SWPA / SMNR, cjiang FNR, Abracon-style ANR, TDK VLS; moulded: FXL, APH, FAUL):
 * see "power inductors" in parts.test.ts for the parts they were measured against.
 */
interface CoilDim { w: number; l: number; h: number; padX: number; padW: number; padH: number; moulded?: boolean;
  /** Saturation current at 10 uH a middling part of this size reaches, A (from catalogue parts; it goes with 1 / sqrt(L)). */
  sat: number;
}
const COILS: Record<string, CoilDim> = {
  'L_Power_2.5x2.0': { w: 2.5, l: 2.0, h: 1.2, padX: 1.03, padW: 1.2, padH: 2.2, sat: 0.9 },
  'L_Power_3.0x3.0': { w: 3, l: 3, h: 1.5, padX: 1.2, padW: 1.2, padH: 3.0, sat: 0.95 },
  'L_Power_4.0x4.0': { w: 4, l: 4, h: 3, padX: 1.55, padW: 1.6, padH: 3.8, sat: 2 },
  'L_Power_5.0x5.0': { w: 5, l: 5, h: 4, padX: 1.95, padW: 1.8, padH: 4.5, sat: 2.8 },
  'L_Power_6.0x6.0': { w: 6, l: 6, h: 4.5, padX: 2.5, padW: 2.2, padH: 5.7, sat: 3.7 },
  'L_Power_8.0x8.0': { w: 8, l: 8, h: 4, padX: 3.3, padW: 3.0, padH: 7.5, sat: 4.4 },
  'L_Molded_4.4x4.2': { w: 4.4, l: 4.2, h: 2, padX: 2.03, padW: 1.4, padH: 2.1, moulded: true, sat: 2.3 },
  'L_Molded_5.4x5.2': { w: 5.4, l: 5.2, h: 3, padX: 2.05, padW: 1.9, padH: 2.5, moulded: true, sat: 3.4 },
  'L_Molded_7.0x6.6': { w: 7, l: 6.6, h: 3, padX: 3.0, padW: 2.4, padH: 3.4, moulded: true, sat: 4.7 },
  'L_Molded_11.5x10.0': { w: 11.5, l: 10, h: 4, padX: 5.0, padW: 3.0, padH: 3.5, moulded: true, sat: 8 },
};

/** The smallest of these sizes in which a coil of this inductance (uH) that takes this peak current is made, or null. */
export function coilFootprint(uh: number, amps: number): string | null {
  const fit = Object.entries(COILS).filter(([, d]) => d.sat * Math.sqrt(10 / uh) >= amps).sort(([, a], [, b]) => a.w * a.l - b.w * b.l);
  return fit[0]?.[0] ?? null;
}

function coil(id: string, d: CoilDim): FootprintDef {
  const pads = [smd('1', -d.padX, 0, d.padW, d.padH, 'rect'), smd('2', d.padX, 0, d.padW, d.padH, 'rect')];
  const hw = d.w / 2, hl = d.l / 2, sy = Math.max(hl, d.padH / 2) + 0.15;
  const edge = Math.max(hw, d.padX + d.padW / 2), gap = d.padX - d.padW / 2 - 0.2;
  // The silkscreen runs where no pad is: between the pads, or along the whole body when they are shorter than it.
  const reach = d.padH < d.l - 0.6 ? hw + 0.1 : Math.max(gap, 0.15);
  const g: FpGraphic[] = [
    { kind: 'line', layer: 'silk', x1: -reach, y1: -sy, x2: reach, y2: -sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -reach, y1: sy, x2: reach, y2: sy, width: SILK_W },
    ...rectGfx('fab', -hw, -hl, hw, hl, FAB_W),
    ...courtyard(pads, d.w, d.l),
    refText(-(sy + 0.7)), valText(),
  ];
  const solids: Solid[] = d.moulded
    ? [box(0, 0, 0.1, d.w - 0.3, d.l, d.h - 0.1, COLORS.inductor), ...[-1, 1].flatMap((s) => [box(s * (hw - 0.55), 0, 0, 0.9, d.padH * 0.8, 0.12, COLORS.lead), box(s * (hw - 0.08), 0, 0, 0.16, d.padH * 0.8, d.h * 0.45, COLORS.lead)])]
    : [
      // A wound drum between two flanges, with the solder ends on the lower one.
      box(0, 0, 0.1, d.w, d.l, d.h * 0.2, COLORS.inductor), box(0, 0, d.h * 0.2 + 0.1, d.w * 0.88, d.l * 0.88, d.h * 0.6 - 0.1, COLORS.bodyLight), box(0, 0, d.h * 0.8, d.w, d.l, d.h * 0.2, COLORS.inductor),
      ...[-1, 1].map((s) => box(s * (hw - d.w * 0.14), 0, 0, d.w * 0.28, d.l * 0.94, 0.1, COLORS.lead)),
    ];
  const size = `${d.w} x ${d.l} mm`;
  return {
    id, name: id, description: `Power inductor, ${d.moulded ? 'moulded' : 'shielded'}, ${size}, about ${d.sat} A saturation at 10 uH (check the part's own rating)`,
    keywords: ['inductor', 'power', 'coil', 'smd', d.moulded ? 'moulded' : 'shielded', 'buck', 'switching'], pads, graphics: g, model: { solids }, smd: true, source: 'builtin',
  };
}

/** Two-pad moulded diode packages. Pad 1 is the cathode. */
function diodePkg(id: string, desc: string, padX: number, padW: number, padH: number, l: number, w: number, h: number): FootprintDef {
  const pads = [smd('1', -padX, 0, padW, padH), smd('2', padX, 0, padW, padH)];
  const sy = Math.max(padH, w) / 2 + 0.15;
  const x1 = -(padX + padW / 2 + 0.2);
  const g: FpGraphic[] = [
    { kind: 'line', layer: 'silk', x1, y1: -sy, x2: padX - padW / 2, y2: -sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1, y1: sy, x2: padX - padW / 2, y2: sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1, y1: -sy, x2: x1, y2: sy, width: SILK_W },
    ...rectGfx('fab', -l / 2, -w / 2, l / 2, w / 2, FAB_W),
    ...courtyard(pads, l, w),
    refText(-(sy + 0.7)), valText(),
  ];
  const solids: Solid[] = [
    box(0, 0, 0.05, l, w, h, COLORS.plasticBlack),
    box(-l * 0.32, 0, h + 0.05, l * 0.12, w, 0.01, COLORS.white),
    box(-padX, 0, 0, padW, Math.min(padH, w * 0.6), 0.15, COLORS.lead),
    box(padX, 0, 0, padW, Math.min(padH, w * 0.6), 0.15, COLORS.lead),
  ];
  return { id, name: id, description: desc, keywords: ['diode', 'smd'], pads, graphics: g, model: { solids }, smd: true, source: 'builtin' };
}

// --------------------------------------------------- dual-row gull wing

interface DualOpts {
  id: string; desc: string; pins: number; pitch: number;
  padX: number; padW: number; padH: number;
  bodyW: number; bodyL: number; bodyH: number;
  keywords?: string[];
  ep?: { w: number; h: number };
}

function dualRow(o: DualOpts): FootprintDef {
  const per = o.pins / 2;
  const y0 = -((per - 1) * o.pitch) / 2;
  const pads: Pad[] = [];
  for (let i = 0; i < per; i++) pads.push(smd(String(i + 1), -o.padX, y0 + i * o.pitch, o.padW, o.padH));
  for (let i = 0; i < per; i++) pads.push(smd(String(per + i + 1), o.padX, -y0 - i * o.pitch, o.padW, o.padH));
  if (o.ep) pads.push(smd(String(o.pins + 1), 0, 0, o.ep.w, o.ep.h, 'rect'));
  const hw = o.bodyW / 2;
  const hl = o.bodyL / 2;
  const sy = hl + 0.11;
  const g: FpGraphic[] = [
    { kind: 'line', layer: 'silk', x1: -hw, y1: -sy, x2: hw, y2: -sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -hw, y1: sy, x2: hw, y2: sy, width: SILK_W },
    // Pin 1 mark: silk extends out to the first pad.
    { kind: 'line', layer: 'silk', x1: -(o.padX + o.padW / 2), y1: -sy, x2: -hw, y2: -sy, width: SILK_W },
    ...rectGfx('fab', -hw, -hl, hw, hl, FAB_W),
    { kind: 'circle', layer: 'fab', cx: -hw + 0.6, cy: -hl + 0.6, r: 0.25, width: FAB_W },
    ...courtyard(pads, o.bodyW, o.bodyL),
    refText(-(hl + 0.9)), valText(),
  ];
  const tip = o.padX + o.padW / 2 - 0.1;
  const solids: Solid[] = [box(0, 0, 0.1, o.bodyW, o.bodyL, o.bodyH - 0.1, COLORS.body), pin1Dot(-hw + 0.6, -hl + 0.6, o.bodyH)];
  const leadW = Math.min(o.padH * 0.75, o.pitch * 0.6);
  for (let i = 0; i < per; i++) {
    const y = y0 + i * o.pitch;
    solids.push(...gullLead('x', y, -tip, -hw, leadW, o.bodyH));
    solids.push(...gullLead('x', y, tip, hw, leadW, o.bodyH));
  }
  return { id: o.id, name: o.id, description: o.desc, keywords: o.keywords ?? ['ic', 'smd'], pads, graphics: g, model: { solids }, smd: true, source: 'builtin' };
}

const SOIC_LEN: Record<number, number> = { 8: 4.9, 14: 8.65, 16: 9.9 };
export function soic(pins: number): FootprintDef {
  const bodyL = SOIC_LEN[pins] ?? (pins / 2) * 1.27 - 0.18;
  return dualRow({
    id: `SOIC-${pins}`, desc: `SOIC, ${pins} pin, 3.9 mm body, 1.27 mm pitch`, pins, pitch: 1.27,
    padX: 2.475, padW: 1.95, padH: 0.6, bodyW: 3.9, bodyL, bodyH: 1.55, keywords: ['soic', 'so', 'ic', 'smd'],
  });
}
export function soicWide(pins: number): FootprintDef {
  return dualRow({
    id: `SOIC-${pins}W`, desc: `SOIC wide, ${pins} pin, 7.5 mm body, 1.27 mm pitch`, pins, pitch: 1.27,
    padX: 4.65, padW: 2.05, padH: 0.6, bodyW: 7.5, bodyL: (pins / 2) * 1.27 + 0.14, bodyH: 2.35, keywords: ['soic', 'wide', 'ic', 'smd'],
  });
}
const TSSOP_LEN: Record<number, number> = { 8: 3.0, 14: 5.0, 16: 5.0, 20: 6.5, 24: 7.8, 28: 9.7 };
export function tssop(pins: number): FootprintDef {
  return dualRow({
    id: `TSSOP-${pins}`, desc: `TSSOP, ${pins} pin, 4.4 mm body, 0.65 mm pitch`, pins, pitch: 0.65,
    padX: 2.8625, padW: 1.475, padH: 0.4, bodyW: 4.4, bodyL: TSSOP_LEN[pins] ?? (pins / 2) * 0.65 + 0.45, bodyH: 1.1,
    keywords: ['tssop', 'ic', 'smd'],
  });
}

function sot23(pins: 3 | 5 | 6): FootprintDef {
  const pads: Pad[] = [];
  if (pins === 3) {
    pads.push(smd('1', -0.9375, -0.95, 1.475, 0.6), smd('2', -0.9375, 0.95, 1.475, 0.6), smd('3', 0.9375, 0, 1.475, 0.6));
  } else {
    const x = 1.1375;
    pads.push(smd('1', -x, -0.95, 1.325, 0.6), smd('2', -x, 0, 1.325, 0.6), smd('3', -x, 0.95, 1.325, 0.6));
    if (pins === 5) pads.push(smd('4', x, 0.95, 1.325, 0.6), smd('5', x, -0.95, 1.325, 0.6));
    else pads.push(smd('4', x, 0.95, 1.325, 0.6), smd('5', x, 0, 1.325, 0.6), smd('6', x, -0.95, 1.325, 0.6));
  }
  const bw = pins === 3 ? 1.3 : 1.6;
  const bl = 2.9;
  const bh = pins === 3 ? 1.0 : 1.1;
  const sy = bl / 2 + 0.11;
  const g: FpGraphic[] = [
    { kind: 'line', layer: 'silk', x1: -bw / 2, y1: -sy, x2: bw / 2, y2: -sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -bw / 2, y1: sy, x2: bw / 2, y2: sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -(pads[0].x * -1 + pads[0].w / 2), y1: -sy, x2: -bw / 2, y2: -sy, width: SILK_W },
    ...rectGfx('fab', -bw / 2, -bl / 2, bw / 2, bl / 2, FAB_W),
    ...courtyard(pads, bw, bl),
    refText(-(bl / 2 + 0.9)), valText(0, 0.4),
  ];
  const solids: Solid[] = [box(0, 0, 0.1, bw, bl, bh - 0.1, COLORS.body)];
  for (const p of pads) {
    const tip = p.x + Math.sign(p.x) * (p.w / 2 - 0.1);
    solids.push(...gullLead('x', p.y, tip, (Math.sign(p.x) * bw) / 2, 0.4, bh));
  }
  const id = pins === 3 ? 'SOT-23' : `SOT-23-${pins}`;
  return { id, name: id, description: `SOT-23, ${pins} pin`, keywords: ['sot', 'sot23', 'transistor', 'smd'], pads, graphics: g, model: { solids }, smd: true, source: 'builtin' };
}

function sot223(): FootprintDef {
  const pads: Pad[] = [
    smd('1', -3.15, -2.3, 2.0, 1.5), smd('2', -3.15, 0, 2.0, 1.5), smd('3', -3.15, 2.3, 2.0, 1.5),
    // The tab is electrically pin 2.
    smd('2', 3.15, 0, 2.0, 3.8),
  ];
  const bw = 3.5, bl = 6.5, bh = 1.6;
  const sy = bl / 2 + 0.11;
  const g: FpGraphic[] = [
    { kind: 'line', layer: 'silk', x1: -bw / 2, y1: -sy, x2: bw / 2, y2: -sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -bw / 2, y1: sy, x2: bw / 2, y2: sy, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -4.15, y1: -sy, x2: -bw / 2, y2: -sy, width: SILK_W },
    ...rectGfx('fab', -bw / 2, -bl / 2, bw / 2, bl / 2, FAB_W),
    ...courtyard(pads, bw, bl),
    refText(-(bl / 2 + 0.9)), valText(),
  ];
  const solids: Solid[] = [box(0, 0, 0.1, bw, bl, bh - 0.1, COLORS.body)];
  for (const y of [-2.3, 0, 2.3]) solids.push(...gullLead('x', y, -3.5, -bw / 2, 0.7, bh));
  solids.push(...gullLead('x', 0, 3.5, bw / 2, 3.0, bh));
  return { id: 'SOT-223', name: 'SOT-223-3_TabPin2', description: 'SOT-223, 3 pin, tab is pin 2', keywords: ['sot223', 'regulator', 'smd'], pads, graphics: g, model: { solids }, smd: true, source: 'builtin' };
}

// ------------------------------------------------------------ quad packs

interface QuadOpts {
  id: string; desc: string; pins: number; pitch: number;
  /** Distance from centre to pad centre. */
  padC: number; padLen: number; padWid: number;
  body: number; bodyH: number; leaded: boolean;
  ep?: number; keywords?: string[];
}

function quad(o: QuadOpts): FootprintDef {
  const per = o.pins / 4;
  const s0 = -((per - 1) * o.pitch) / 2;
  const pads: Pad[] = [];
  let n = 1;
  const shape: Pad['shape'] = 'roundrect';
  for (let i = 0; i < per; i++) pads.push(smd(String(n++), -o.padC, s0 + i * o.pitch, o.padLen, o.padWid, shape)); // left, top -> bottom
  for (let i = 0; i < per; i++) pads.push(smd(String(n++), s0 + i * o.pitch, o.padC, o.padWid, o.padLen, shape)); // bottom, left -> right
  for (let i = 0; i < per; i++) pads.push(smd(String(n++), o.padC, -s0 - i * o.pitch, o.padLen, o.padWid, shape)); // right, bottom -> top
  for (let i = 0; i < per; i++) pads.push(smd(String(n++), -s0 - i * o.pitch, -o.padC, o.padWid, o.padLen, shape)); // top, right -> left
  if (o.ep) pads.push(smd(String(n), 0, 0, o.ep, o.ep, 'rect'));
  const hb = o.body / 2;
  const corner = hb + 0.11;
  const tick = Math.max(0.3, hb - (-s0 + o.padWid / 2 + 0.25));
  const g: FpGraphic[] = [];
  // Corner brackets; the pin 1 corner (top-left) gets only one stroke.
  for (const [sx, sy] of [[1, -1], [1, 1], [-1, 1]] as const) {
    g.push({ kind: 'line', layer: 'silk', x1: sx * corner, y1: sy * corner, x2: sx * (corner - tick), y2: sy * corner, width: SILK_W });
    g.push({ kind: 'line', layer: 'silk', x1: sx * corner, y1: sy * corner, x2: sx * corner, y2: sy * (corner - tick), width: SILK_W });
  }
  g.push({ kind: 'line', layer: 'silk', x1: -corner, y1: -corner, x2: -(corner - tick), y2: -corner, width: SILK_W });
  g.push({ kind: 'circle', layer: 'silk', cx: -(o.padC + o.padLen / 2 + 0.3), cy: s0, r: 0.12, width: 0.2, fill: true });
  g.push(...rectGfx('fab', -hb, -hb, hb, hb, FAB_W));
  g.push({ kind: 'circle', layer: 'fab', cx: -hb + 0.7, cy: -hb + 0.7, r: 0.3, width: FAB_W });
  g.push(...courtyard(pads, o.body, o.body), refText(-(o.padC + o.padLen / 2 + 0.9)), valText());
  const solids: Solid[] = [];
  if (o.leaded) {
    solids.push(box(0, 0, 0.1, o.body, o.body, o.bodyH - 0.1, COLORS.body));
    const tip = o.padC + o.padLen / 2 - 0.1;
    const lw = Math.min(o.padWid * 0.8, o.pitch * 0.55);
    for (let i = 0; i < per; i++) {
      const s = s0 + i * o.pitch;
      solids.push(...gullLead('x', s, -tip, -hb, lw, o.bodyH), ...gullLead('x', s, tip, hb, lw, o.bodyH));
      solids.push(...gullLead('y', s, -tip, -hb, lw, o.bodyH), ...gullLead('y', s, tip, hb, lw, o.bodyH));
    }
  } else {
    solids.push(box(0, 0, 0.02, o.body, o.body, o.bodyH - 0.02, COLORS.body));
  }
  solids.push(pin1Dot(-hb + 0.7, -hb + 0.7, o.bodyH, Math.min(0.6, o.body * 0.08)));
  return { id: o.id, name: o.id, description: o.desc, keywords: o.keywords ?? ['ic', 'smd'], pads, graphics: g, model: { solids }, smd: true, source: 'builtin' };
}

const QUADS: QuadOpts[] = [
  { id: 'QFN-16_3x3_P0.5', desc: 'QFN, 16 pin, 3x3 mm, 0.5 mm pitch, 1.7 mm exposed pad', pins: 16, pitch: 0.5, padC: 1.45, padLen: 0.8, padWid: 0.25, body: 3, bodyH: 0.75, leaded: false, ep: 1.7 },
  { id: 'QFN-20_4x4_P0.5', desc: 'QFN, 20 pin, 4x4 mm, 0.5 mm pitch, 2.6 mm exposed pad', pins: 20, pitch: 0.5, padC: 1.95, padLen: 0.8, padWid: 0.25, body: 4, bodyH: 0.75, leaded: false, ep: 2.6 },
  { id: 'QFN-24_4x4_P0.5', desc: 'QFN, 24 pin, 4x4 mm, 0.5 mm pitch, 2.6 mm exposed pad', pins: 24, pitch: 0.5, padC: 1.95, padLen: 0.8, padWid: 0.25, body: 4, bodyH: 0.75, leaded: false, ep: 2.6 },
  { id: 'QFN-32_5x5_P0.5', desc: 'QFN, 32 pin, 5x5 mm, 0.5 mm pitch, 3.45 mm exposed pad', pins: 32, pitch: 0.5, padC: 2.4375, padLen: 0.875, padWid: 0.25, body: 5, bodyH: 0.85, leaded: false, ep: 3.45 },
  { id: 'QFN-48_7x7_P0.5', desc: 'QFN, 48 pin, 7x7 mm, 0.5 mm pitch, 5.15 mm exposed pad', pins: 48, pitch: 0.5, padC: 3.4375, padLen: 0.875, padWid: 0.25, body: 7, bodyH: 0.85, leaded: false, ep: 5.15 },
  { id: 'QFN-56_7x7_P0.4_EP3.2', desc: 'QFN, 56 pin, 7x7 mm, 0.4 mm pitch, 3.2 mm exposed pad (RP2040)', pins: 56, pitch: 0.4, padC: 3.4375, padLen: 0.875, padWid: 0.2, body: 7, bodyH: 0.85, leaded: false, ep: 3.2, keywords: ['qfn', 'rp2040', 'ic', 'smd'] },
  { id: 'TQFP-32_7x7_P0.8', desc: 'TQFP, 32 pin, 7x7 mm, 0.8 mm pitch', pins: 32, pitch: 0.8, padC: 4.1625, padLen: 1.475, padWid: 0.55, body: 7, bodyH: 1.1, leaded: true },
  { id: 'TQFP-44_10x10_P0.8', desc: 'TQFP, 44 pin, 10x10 mm, 0.8 mm pitch', pins: 44, pitch: 0.8, padC: 5.6625, padLen: 1.475, padWid: 0.55, body: 10, bodyH: 1.1, leaded: true },
  { id: 'LQFP-48_7x7_P0.5', desc: 'LQFP, 48 pin, 7x7 mm, 0.5 mm pitch', pins: 48, pitch: 0.5, padC: 4.1625, padLen: 1.475, padWid: 0.3, body: 7, bodyH: 1.5, leaded: true },
  { id: 'LQFP-64_10x10_P0.5', desc: 'LQFP, 64 pin, 10x10 mm, 0.5 mm pitch', pins: 64, pitch: 0.5, padC: 5.6625, padLen: 1.475, padWid: 0.3, body: 10, bodyH: 1.5, leaded: true },
  { id: 'LQFP-100_14x14_P0.5', desc: 'LQFP, 100 pin, 14x14 mm, 0.5 mm pitch', pins: 100, pitch: 0.5, padC: 7.6625, padLen: 1.475, padWid: 0.3, body: 14, bodyH: 1.5, leaded: true },
];

// ---------------------------------------------------------- through-hole

export function dip(pins: number): FootprintDef {
  const per = pins / 2;
  const row = 7.62;
  const y0 = -((per - 1) * 2.54) / 2;
  const pads: Pad[] = [];
  for (let i = 0; i < per; i++) pads.push(thru(String(i + 1), -row / 2, y0 + i * 2.54, 1.6, 0.8, i === 0 ? 'rect' : 'oval'));
  for (let i = 0; i < per; i++) pads.push(thru(String(per + i + 1), row / 2, -y0 - i * 2.54, 1.6, 0.8, 'oval'));
  const bw = 6.35;
  const bl = per * 2.54;
  const sx = row / 2 - 1.1;
  const g: FpGraphic[] = [
    ...rectGfx('silk', -sx, -bl / 2 - 0.1, sx, bl / 2 + 0.1, SILK_W),
    { kind: 'arc', layer: 'silk', cx: 0, cy: -bl / 2 - 0.1, r: 1, a0: 180, a1: 0, width: SILK_W },
    ...rectGfx('fab', -bw / 2, -bl / 2, bw / 2, bl / 2, FAB_W),
    ...courtyard(pads, bw, bl),
    refText(-(bl / 2 + 1.1), 1), valText(),
  ];
  const solids: Solid[] = [box(0, 0, 0.5, bw, bl, 3.3, COLORS.body), pin1Dot(-bw / 2 + 0.9, -bl / 2 + 0.9, 3.8, 0.8)];
  for (const p of pads) {
    solids.push(box(p.x, p.y, -2.6, 0.25, 0.5, 4.6, COLORS.lead));
    solids.push(box(p.x - Math.sign(p.x) * 0.3, p.y, 1.9, 0.6, 1.4, 0.25, COLORS.lead));
  }
  return { id: `DIP-${pins}`, name: `DIP-${pins}_W7.62mm`, description: `DIP, ${pins} pin, 7.62 mm row spacing, 2.54 mm pitch`, keywords: ['dip', 'through hole', 'ic'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

export function pinHeader(cols: number, rows: number): FootprintDef {
  const p = 2.54;
  const pads: Pad[] = [];
  const x0 = -((rows - 1) * p) / 2;
  const y0 = -((cols - 1) * p) / 2;
  const solids: Solid[] = [];
  let n = 1;
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      const x = x0 + r * p;
      const y = y0 + c * p;
      pads.push(thru(String(n), x, y, 1.7, 1.0, n === 1 ? 'rect' : 'oval'));
      solids.push(box(x, y, 0, p - 0.06, p - 0.06, 2.54, COLORS.plasticBlack));
      solids.push(box(x, y, -3.0, 0.64, 0.64, 11.54, COLORS.gold));
      n++;
    }
  }
  const hw = (rows * p) / 2;
  const hl = (cols * p) / 2;
  const g: FpGraphic[] = [
    ...rectGfx('silk', -hw - 0.06, -hl - 0.06, hw + 0.06, hl + 0.06, SILK_W),
    { kind: 'line', layer: 'silk', x1: -hw - 0.06, y1: -hl + p, x2: -hw + p * rows + 0.06, y2: -hl + p, width: SILK_W },
    ...rectGfx('fab', -hw, -hl, hw, hl, FAB_W),
    ...courtyard(pads, rows * p, cols * p, 0.5),
    refText(-(hl + 1.1), 1), valText(),
  ];
  const cc = String(cols).padStart(2, '0');
  const id = `PinHeader_${rows}x${cc}_P2.54`;
  return { id, name: `${id}mm_Vertical`, description: `Pin header, ${rows} x ${cols}, 2.54 mm pitch, vertical`, keywords: ['header', 'connector', 'pin', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function axialResistor(): FootprintDef {
  const pitch = 10.16;
  const pads = [thru('1', -pitch / 2, 0, 1.6, 0.8), thru('2', pitch / 2, 0, 1.6, 0.8, 'oval')];
  const g: FpGraphic[] = [
    ...rectGfx('silk', -3.27, -1.37, 3.27, 1.37, SILK_W),
    { kind: 'line', layer: 'silk', x1: -pitch / 2 + 1.0, y1: 0, x2: -3.27, y2: 0, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: pitch / 2 - 1.0, y1: 0, x2: 3.27, y2: 0, width: SILK_W },
    ...rectGfx('fab', -3.15, -1.25, 3.15, 1.25, FAB_W),
    ...courtyard(pads, 6.3, 2.5),
    refText(-2.3, 1), valText(),
  ];
  const solids: Solid[] = [
    { kind: 'cyl', x: 0, y: 0, z: 0.3, d: 2.5, h: 6.3, color: '#c9a36b', axis: 'x' },
    { kind: 'cyl', x: 0, y: 0, z: 1.25, d: 0.6, h: pitch, color: COLORS.lead, axis: 'x' },
    { kind: 'cyl', x: -pitch / 2, y: 0, z: -2.6, d: 0.6, h: 4.15, color: COLORS.lead },
    { kind: 'cyl', x: pitch / 2, y: 0, z: -2.6, d: 0.6, h: 4.15, color: COLORS.lead },
  ];
  return { id: 'R_Axial_P10.16', name: 'R_Axial_DIN0207_P10.16mm', description: 'Resistor, axial through-hole, 10.16 mm pitch', keywords: ['resistor', 'axial', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function radialCap(d: number, pitch: number, h: number): FootprintDef {
  const pads = [thru('1', -pitch / 2, 0, Math.min(1.6, pitch - 0.5), 0.8, 'rect'), thru('2', pitch / 2, 0, Math.min(1.6, pitch - 0.5), 0.8)];
  const r = d / 2;
  const g: FpGraphic[] = [
    { kind: 'circle', layer: 'silk', cx: 0, cy: 0, r: r + 0.12, width: SILK_W },
    // Plus sign beside pad 1.
    { kind: 'line', layer: 'silk', x1: -r - 1.0, y1: -r * 0.6, x2: -r - 0.4, y2: -r * 0.6, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -r - 0.7, y1: -r * 0.6 - 0.3, x2: -r - 0.7, y2: -r * 0.6 + 0.3, width: SILK_W },
    { kind: 'circle', layer: 'fab', cx: 0, cy: 0, r, width: FAB_W },
    { kind: 'circle', layer: 'courtyard', cx: 0, cy: 0, r: r + 0.25, width: CRT_W },
    refText(-(r + 1.0), 1), valText(),
  ];
  const solids: Solid[] = [
    { kind: 'cyl', x: 0, y: 0, z: 0, d, h, color: COLORS.can },
    { kind: 'cyl', x: 0, y: 0, z: h, d: d * 0.85, h: 0.05, color: COLORS.metal },
    { kind: 'cyl', x: -pitch / 2, y: 0, z: -2.6, d: 0.5, h: 2.7, color: COLORS.lead },
    { kind: 'cyl', x: pitch / 2, y: 0, z: -2.6, d: 0.5, h: 2.7, color: COLORS.lead },
  ];
  const id = `CP_Radial_D${d}_P${pitch}`;
  return { id, name: `${id}mm`, description: `Electrolytic capacitor, radial, ${d} mm diameter, ${pitch} mm pitch. Pad 1 is positive`, keywords: ['capacitor', 'electrolytic', 'radial', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function ledTht(d: number): FootprintDef {
  const pads = [thru('1', -1.27, 0, 1.8, 0.9, 'rect'), thru('2', 1.27, 0, 1.8, 0.9)];
  const r = d / 2;
  const g: FpGraphic[] = [
    { kind: 'circle', layer: 'silk', cx: 0, cy: 0, r: r + 0.12, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -r - 0.3, y1: -1.2, x2: -r - 0.3, y2: 1.2, width: SILK_W },
    { kind: 'circle', layer: 'fab', cx: 0, cy: 0, r, width: FAB_W },
    { kind: 'circle', layer: 'courtyard', cx: 0, cy: 0, r: r + 0.35, width: CRT_W },
    refText(-(r + 1.0), 1), valText(),
  ];
  const solids: Solid[] = [
    { kind: 'cyl', x: 0, y: 0, z: 0, d: d + 0.8, h: 1.0, color: COLORS.ledRed },
    { kind: 'cyl', x: 0, y: 0, z: 1.0, d, h: d * 1.2, color: COLORS.ledRed },
    { kind: 'cyl', x: 0, y: 0, z: 1.0 + d * 1.2, d: d * 0.8, h: d * 0.3, color: COLORS.ledRed },
    box(-1.27, 0, -2.6, 0.5, 0.5, 2.7, COLORS.lead),
    box(1.27, 0, -2.6, 0.5, 0.5, 2.7, COLORS.lead),
  ];
  const id = `LED_D${d}mm`;
  return { id, name: `LED_D${d}.0mm`, description: `LED, ${d} mm round, through-hole. Pad 1 is the cathode`, keywords: ['led', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function to92(): FootprintDef {
  const pads = [thru('1', -1.27, 0, 1.05, 0.75, 'rect', 1.5), thru('2', 0, 0, 1.05, 0.75, 'oval', 1.5), thru('3', 1.27, 0, 1.05, 0.75, 'oval', 1.5)];
  const g: FpGraphic[] = [
    // Round back of the body: from the right end of the flat, over the top, to its left end.
    { kind: 'arc', layer: 'silk', cx: 0, cy: 0, r: 2.6, a0: 325, a1: 215, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -2.13, y1: 1.49, x2: 2.13, y2: 1.49, width: SILK_W },
    { kind: 'circle', layer: 'courtyard', cx: 0, cy: 0, r: 2.9, width: CRT_W },
    refText(-3.5, 1), valText(),
  ];
  const solids: Solid[] = [
    { kind: 'cyl', x: 0, y: -0.2, z: 2, d: 4.6, h: 4.6, color: COLORS.body },
    box(-1.27, 0, -2.6, 0.45, 0.45, 4.6, COLORS.lead), box(0, 0, -2.6, 0.45, 0.45, 4.6, COLORS.lead), box(1.27, 0, -2.6, 0.45, 0.45, 4.6, COLORS.lead),
  ];
  return { id: 'TO-92', name: 'TO-92_Inline', description: 'TO-92, 3 pin inline, 1.27 mm pitch', keywords: ['to92', 'transistor', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function to220(): FootprintDef {
  const pads = [thru('1', -2.54, 0, 1.905, 1.1, 'rect', 2.0), thru('2', 0, 0, 1.905, 1.1, 'oval', 2.0), thru('3', 2.54, 0, 1.905, 1.1, 'oval', 2.0)];
  const g: FpGraphic[] = [
    ...rectGfx('silk', -5.12, -3.27, 5.12, 1.37, SILK_W),
    { kind: 'line', layer: 'silk', x1: -5.12, y1: -1.9, x2: 5.12, y2: -1.9, width: SILK_W },
    ...rectGfx('fab', -5, -3.15, 5, 1.25, FAB_W),
    ...courtyard(pads, 10, 4.4, 0.25),
    refText(-4.3, 1), valText(),
  ];
  const solids: Solid[] = [
    box(0, -0.95, 3.5, 10, 4.4, 9.2, COLORS.body),
    box(0, -2.5, 3.5, 10, 1.3, 15.5, COLORS.metal),
    box(-2.54, 0, -2.6, 0.8, 0.5, 6.1, COLORS.lead), box(0, 0, -2.6, 0.8, 0.5, 6.1, COLORS.lead), box(2.54, 0, -2.6, 0.8, 0.5, 6.1, COLORS.lead),
  ];
  return { id: 'TO-220-3', name: 'TO-220-3_Vertical', description: 'TO-220, 3 pin, vertical, 2.54 mm pitch', keywords: ['to220', 'regulator', 'transistor', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function crystalHc49(): FootprintDef {
  const pads = [thru('1', -2.44, 0, 1.5, 0.8), thru('2', 2.44, 0, 1.5, 0.8)];
  const g: FpGraphic[] = [
    { kind: 'line', layer: 'silk', x1: -3.2, y1: -2.45, x2: 3.2, y2: -2.45, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -3.2, y1: 2.45, x2: 3.2, y2: 2.45, width: SILK_W },
    { kind: 'arc', layer: 'silk', cx: -3.2, cy: 0, r: 2.45, a0: 90, a1: 270, width: SILK_W },
    { kind: 'arc', layer: 'silk', cx: 3.2, cy: 0, r: 2.45, a0: 270, a1: 90, width: SILK_W },
    ...courtyard(pads, 11.4, 4.9),
    refText(-3.5, 1), valText(),
  ];
  const solids: Solid[] = [
    box(0, 0, 0.3, 6.4, 4.65, 3.5, COLORS.metal),
    { kind: 'cyl', x: -3.2, y: 0, z: 0.3, d: 4.65, h: 3.5, color: COLORS.metal },
    { kind: 'cyl', x: 3.2, y: 0, z: 0.3, d: 4.65, h: 3.5, color: COLORS.metal },
    { kind: 'cyl', x: -2.44, y: 0, z: -2.6, d: 0.45, h: 2.9, color: COLORS.lead },
    { kind: 'cyl', x: 2.44, y: 0, z: -2.6, d: 0.45, h: 2.9, color: COLORS.lead },
  ];
  return { id: 'Crystal_HC49', name: 'Crystal_HC49-4H_Vertical', description: 'Crystal, HC-49, through-hole, 4.88 mm pitch', keywords: ['crystal', 'xtal', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function crystal3225(): FootprintDef {
  const pads = [smd('1', -1.1, 0.85, 1.4, 1.2), smd('2', 1.1, 0.85, 1.4, 1.2), smd('3', 1.1, -0.85, 1.4, 1.2), smd('4', -1.1, -0.85, 1.4, 1.2)];
  const g: FpGraphic[] = [
    { kind: 'line', layer: 'silk', x1: -2.0, y1: -1.65, x2: -2.0, y2: 1.65, width: SILK_W },
    { kind: 'line', layer: 'silk', x1: -2.0, y1: 1.65, x2: 2.0, y2: 1.65, width: SILK_W },
    ...rectGfx('fab', -1.6, -1.25, 1.6, 1.25, FAB_W),
    ...courtyard(pads, 3.2, 2.5, 0.2),
    refText(-2.4), valText(0, 0.5),
  ];
  const solids: Solid[] = [box(0, 0, 0, 3.2, 2.5, 0.55, '#d9d2b8'), box(0, 0, 0.55, 2.8, 2.1, 0.15, COLORS.metal)];
  return { id: 'Crystal_SMD_3225-4Pin', name: 'Crystal_SMD_3225-4Pin_3.2x2.5mm', description: 'Crystal, SMD 3.2 x 2.5 mm, 4 pad. Pads 1 and 3 are the crystal, 2 and 4 are ground', keywords: ['crystal', 'xtal', 'smd', '3225'], pads, graphics: g, model: { solids }, smd: true, source: 'builtin' };
}

function tactile6mm(): FootprintDef {
  const pads = [thru('1', -3.25, -2.25, 2.0, 1.1), thru('1', 3.25, -2.25, 2.0, 1.1), thru('2', -3.25, 2.25, 2.0, 1.1), thru('2', 3.25, 2.25, 2.0, 1.1)];
  const g: FpGraphic[] = [
    ...rectGfx('silk', -3.1, -3.1, 3.1, 3.1, SILK_W),
    { kind: 'circle', layer: 'silk', cx: 0, cy: 0, r: 1.75, width: SILK_W },
    ...rectGfx('fab', -3, -3, 3, 3, FAB_W),
    ...courtyard(pads, 6, 6),
    refText(-4.0, 1), valText(),
  ];
  const solids: Solid[] = [
    box(0, 0, 0, 6, 6, 3.4, COLORS.plasticBlack),
    box(0, 0, 3.4, 5.6, 5.6, 0.2, COLORS.metal),
    { kind: 'cyl', x: 0, y: 0, z: 3.6, d: 3.5, h: 1.4, color: '#111113' },
    ...pads.map((p) => box(p.x, p.y, -2.6, 0.7, 0.3, 3.2, COLORS.lead)),
  ];
  return { id: 'SW_Tactile_6mm', name: 'SW_PUSH_6mm', description: 'Tactile push button, 6 x 6 mm, through-hole. Pads 1-1 and 2-2 are joined internally', keywords: ['switch', 'button', 'tactile', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function screwTerminal(n: number): FootprintDef {
  const p = 5.08;
  const x0 = -((n - 1) * p) / 2;
  const pads: Pad[] = [];
  const solids: Solid[] = [box(0, 0, 0, n * p, 8, 10, COLORS.green)];
  for (let i = 0; i < n; i++) {
    const x = x0 + i * p;
    pads.push(thru(String(i + 1), x, 0, 2.6, 1.3, i === 0 ? 'rect' : 'circle'));
    solids.push({ kind: 'cyl', x, y: 0, z: 10, d: 3.4, h: 0.05, color: COLORS.metal });
    solids.push({ kind: 'cyl', x, y: 0, z: -2.6, d: 1.0, h: 2.7, color: COLORS.lead });
  }
  const hw = (n * p) / 2;
  const g: FpGraphic[] = [
    ...rectGfx('silk', -hw - 0.1, -4.1, hw + 0.1, 4.1, SILK_W),
    { kind: 'line', layer: 'silk', x1: -hw - 0.1, y1: 2.9, x2: hw + 0.1, y2: 2.9, width: SILK_W },
    ...rectGfx('fab', -hw, -4, hw, 4, FAB_W),
    ...courtyard(pads, n * p, 8, 0.5),
    refText(-5.0, 1), valText(),
  ];
  const id = `TerminalBlock_1x${String(n).padStart(2, '0')}_P5.08`;
  return { id, name: `${id}mm`, description: `Screw terminal block, ${n} way, 5.08 mm pitch. Wire entry faces +Y`, keywords: ['terminal', 'screw', 'connector', 'through hole'], pads, graphics: g, model: { solids }, smd: false, source: 'builtin' };
}

function mountingHole(drill: number, label: string): FootprintDef {
  const pads: Pad[] = [{ number: '', type: 'npth', shape: 'circle', x: 0, y: 0, w: drill, h: drill, drill }];
  const keep = drill + 2.8;
  const g: FpGraphic[] = [
    { kind: 'circle', layer: 'fab', cx: 0, cy: 0, r: keep / 2, width: FAB_W },
    { kind: 'circle', layer: 'courtyard', cx: 0, cy: 0, r: keep / 2 + 0.25, width: CRT_W },
  ];
  const id = `MountingHole_${drill}mm_${label}`;
  return { id, name: id, description: `Mounting hole for ${label} screw, ${drill} mm, not plated`, keywords: ['mounting', 'hole', label.toLowerCase(), 'screw'], pads, graphics: g, model: { solids: [] }, smd: false, source: 'builtin' };
}

// ---------------------------------------------------------------- catalog

/** Footprints of power inductors, smallest first. */
export const POWER_INDUCTORS = Object.keys(COILS);

let cache: Record<string, FootprintDef> | null = null;

function build(): Record<string, FootprintDef> {
  const list: FootprintDef[] = [];
  for (const size of Object.keys(CHIP)) {
    list.push(chip('R', size), chip('C', size));
    if (size === '0603' || size === '0805' || size === '1206') list.push(chip('LED', size), chip('L', size));
    if (size === '1210') list.push(chip('L', size));
  }
  list.push(...Object.entries(COILS).map(([id, d]) => coil(id, d)));
  list.push(
    diodePkg('D_SOD-323', 'Diode, SOD-323. Pad 1 is the cathode', 1.05, 0.6, 0.45, 1.7, 1.25, 0.95),
    diodePkg('D_SOD-123', 'Diode, SOD-123. Pad 1 is the cathode', 1.65, 0.9, 1.2, 2.7, 1.6, 1.1),
    diodePkg('D_SMA', 'Diode, SMA (DO-214AC). Pad 1 is the cathode', 2.0, 2.5, 1.8, 4.3, 2.6, 2.2),
    diodePkg('D_SMB', 'Diode, SMB (DO-214AA). Pad 1 is the cathode', 2.15, 2.5, 2.3, 4.3, 3.6, 2.3),
  );
  list.push(sot23(3), sot23(5), sot23(6), sot223());
  for (const n of [8, 14, 16]) list.push(soic(n));
  for (const n of [16, 20, 28]) list.push(soicWide(n));
  for (const n of [8, 14, 16, 20, 24, 28]) list.push(tssop(n));
  list.push(...QUADS.map(quad));
  for (const n of [8, 14, 16, 18, 20, 28]) list.push(dip(n));
  for (const n of [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20]) list.push(pinHeader(n, 1));
  for (const n of [2, 3, 4, 5, 6, 8, 10, 13, 20]) list.push(pinHeader(n, 2));
  list.push(axialResistor(), radialCap(5, 2, 11), radialCap(6.3, 2.5, 11), radialCap(8, 3.5, 11.5), radialCap(10, 5, 16));
  list.push(ledTht(3), ledTht(5), to92(), to220(), crystalHc49(), crystal3225(), tactile6mm());
  for (const n of [2, 3, 4]) list.push(screwTerminal(n));
  list.push(mountingHole(2.2, 'M2'), mountingHole(2.7, 'M2.5'), mountingHole(3.2, 'M3'), mountingHole(4.3, 'M4'));
  const out: Record<string, FootprintDef> = {};
  for (const f of list) out[f.id] = f;
  return out;
}

export function builtinFootprints(): Record<string, FootprintDef> {
  return (cache ??= build());
}

/** Look up a built-in footprint, generating parametric families on demand. */
export function getBuiltinFootprint(id: string): FootprintDef | undefined {
  const all = builtinFootprints();
  if (all[id]) return all[id];
  let m: RegExpMatchArray | null;
  let fp: FootprintDef | undefined;
  if ((m = id.match(/^PinHeader_([12])x(\d+)_P2\.54$/))) fp = pinHeader(Number(m[2]), Number(m[1]));
  else if ((m = id.match(/^DIP-(\d+)$/)) && Number(m[1]) % 2 === 0) fp = dip(Number(m[1]));
  else if ((m = id.match(/^SOIC-(\d+)$/)) && Number(m[1]) % 2 === 0) fp = soic(Number(m[1]));
  else if ((m = id.match(/^SOIC-(\d+)W$/)) && Number(m[1]) % 2 === 0) fp = soicWide(Number(m[1]));
  else if ((m = id.match(/^TSSOP-(\d+)$/)) && Number(m[1]) % 2 === 0) fp = tssop(Number(m[1]));
  if (fp) all[fp.id] = fp;
  return fp;
}
