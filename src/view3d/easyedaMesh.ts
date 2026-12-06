// Detailed 3D models for parts imported from the supplier library. The model
// is an OBJ file in millimetres whose Z = 0 is the board surface. It is
// fetched once per model, parsed, and turned so that it sits on its footprint.
import type { FootprintDef, Pad } from '../core/types';
import { fetchText } from '../parts/net';

export interface MeshPart {
  color: string;
  /** Triangle vertices (x, y, z triples) in footprint-local space with Y UP and Z out of the board. */
  positions: Float32Array;
}

export interface PartMesh {
  parts: MeshPart[];
}

interface RawObj {
  /** Per material: colour and triangle vertex positions as stored in the file. */
  groups: { color: string; positions: number[] }[];
}

const hex = (v: number): string => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');

/** Read the supplier's OBJ dialect: materials are declared inline (newmtl ... endmtl) and faces index vertices only. */
export function parseObj(text: string): RawObj {
  const verts: number[] = [];
  const colors = new Map<string, string>();
  const groups = new Map<string, number[]>();
  let material = '';
  let declaring = '';
  let current: number[] | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const sp = line.indexOf(' ');
    const head = sp < 0 ? line : line.slice(0, sp);
    const rest = sp < 0 ? '' : line.slice(sp + 1).trim();
    if (head === 'v') {
      const p = rest.split(/\s+/);
      verts.push(Number(p[0]), Number(p[1]), Number(p[2]));
    } else if (head === 'newmtl') {
      declaring = rest;
    } else if (head === 'Kd' && declaring) {
      const c = rest.split(/\s+/).map(Number);
      colors.set(declaring, `#${hex(c[0])}${hex(c[1])}${hex(c[2])}`);
    } else if (head === 'endmtl') {
      declaring = '';
    } else if (head === 'usemtl') {
      material = rest;
      current = groups.get(material) ?? null;
      if (!current) {
        current = [];
        groups.set(material, current);
      }
    } else if (head === 'f') {
      if (!current) {
        current = [];
        groups.set(material, current);
      }
      const idx = rest.split(/\s+/).map((t) => {
        const n = parseInt(t, 10);
        // Negative indices count back from the last vertex read so far.
        return n < 0 ? verts.length / 3 + n : n - 1;
      });
      // Triangulate polygons as a fan.
      for (let k = 1; k + 1 < idx.length; k++) {
        for (const i of [idx[0], idx[k], idx[k + 1]]) {
          const o = i * 3;
          if (o < 0 || o + 2 >= verts.length) continue;
          current.push(verts[o], verts[o + 1], verts[o + 2]);
        }
      }
    }
  }
  const out: RawObj = { groups: [] };
  for (const [name, positions] of groups) {
    if (positions.length >= 9 && positions.length % 9 === 0) out.groups.push({ color: colors.get(name) ?? '#8a8d93', positions });
  }
  return out;
}

const D2R = Math.PI / 180;

function rotate(p: number[], rx: number, ry: number, rz: number): void {
  const [cx, sx, cy, sy, cz, sz] = [Math.cos(rx * D2R), Math.sin(rx * D2R), Math.cos(ry * D2R), Math.sin(ry * D2R), Math.cos(rz * D2R), Math.sin(rz * D2R)];
  for (let i = 0; i < p.length; i += 3) {
    let x = p[i], y = p[i + 1], z = p[i + 2];
    let t = y * cx - z * sx;
    z = y * sx + z * cx;
    y = t;
    t = x * cy + z * sy;
    z = -x * sy + z * cy;
    x = t;
    t = x * cz - y * sz;
    y = x * sz + y * cz;
    x = t;
    p[i] = x;
    p[i + 1] = y;
    p[i + 2] = z;
  }
}

/** Pad rectangle in footprint space with Y UP, ignoring pad rotation other than quarter turns. */
function padRect(pad: Pad): { x1: number; y1: number; x2: number; y2: number } {
  const quarter = Math.abs((((pad.rot ?? 0) % 180) + 180) % 180 - 90) < 1;
  const w = quarter ? pad.h : pad.w, h = quarter ? pad.w : pad.h;
  return { x1: pad.x - w / 2, x2: pad.x + w / 2, y1: -pad.y - h / 2, y2: -pad.y + h / 2 };
}

/**
 * Sit the model on its footprint. The supplier's stored origin is unreliable,
 * so the model is centred on the outline the footprint gives for it (or on
 * the pads), and of the four quarter-turn orientations the one whose leads
 * land on the most pads is used.
 */
export function fitMesh(raw: RawObj, fp: FootprintDef): PartMesh {
  const ref = fp.model?.meshRef;
  const [rx, ry, rz] = ref?.rot ?? [0, 0, 0];
  const pads = fp.pads.filter((p) => p.type !== 'npth');
  // Target centre in Y-up footprint space.
  let tx = 0, ty = 0;
  if (ref?.cx !== undefined && ref.cy !== undefined) {
    tx = ref.cx;
    ty = -ref.cy;
  } else {
    const body = fp.model?.solids[0];
    if (body && body.kind !== 'extrude') {
      tx = body.x;
      ty = -body.y;
    }
  }
  const hasThru = fp.pads.some((p) => p.type === 'thru');
  let best: { score: number; groups: number[][] } | null = null;
  for (const turn of [0, 90, 180, 270]) {
    const groups = raw.groups.map((g) => g.positions.slice());
    let x1 = Infinity, y1 = Infinity, z1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const p of groups) {
      rotate(p, rx, ry, rz + turn);
      for (let i = 0; i < p.length; i += 3) {
        x1 = Math.min(x1, p[i]);
        x2 = Math.max(x2, p[i]);
        y1 = Math.min(y1, p[i + 1]);
        y2 = Math.max(y2, p[i + 1]);
        z1 = Math.min(z1, p[i + 2]);
      }
    }
    const dx = tx - (x1 + x2) / 2, dy = ty - (y1 + y2) / 2;
    // A surface-mount part rests on the board; a through-hole part keeps its own height so its legs go through.
    const dz = hasThru ? 0 : -z1;
    const rects = pads.map(padRect);
    const hit = new Uint8Array(rects.length);
    for (const p of groups) {
      for (let i = 0; i < p.length; i += 3) {
        p[i] += dx;
        p[i + 1] += dy;
        p[i + 2] += dz;
        if (p[i + 2] > 0.6) continue;
        for (let k = 0; k < rects.length; k++) {
          const r = rects[k];
          if (!hit[k] && p[i] >= r.x1 - 0.1 && p[i] <= r.x2 + 0.1 && p[i + 1] >= r.y1 - 0.1 && p[i + 1] <= r.y2 + 0.1) hit[k] = 1;
        }
      }
    }
    // Prefer more pads covered; on a tie keep the earliest turn (0 first).
    const score = hit.reduce((s, v) => s + v, 0);
    if (!best || score > best.score) best = { score, groups };
  }
  return { parts: raw.groups.map((g, i) => ({ color: g.color, positions: Float32Array.from(best!.groups[i]) })) };
}

const cache = new Map<string, RawObj | null>();
const pending = new Map<string, Promise<RawObj | null>>();

/** The parsed model if it has been fetched already. `null` means it could not be loaded. */
export const cachedObj = (uuid: string): RawObj | null | undefined => cache.get(uuid);

/** Fetch and parse a model once. Resolves to null when it cannot be loaded. */
export function loadObj(uuid: string): Promise<RawObj | null> {
  if (cache.has(uuid)) return Promise.resolve(cache.get(uuid) ?? null);
  let p = pending.get(uuid);
  if (!p) {
    if (!/^[0-9a-f]{32}$/i.test(uuid)) {
      cache.set(uuid, null);
      return Promise.resolve(null);
    }
    p = fetchText(`https://modules.easyeda.com/3dmodel/${uuid}`)
      .then((text) => {
        const obj = parseObj(text);
        return obj.groups.length ? obj : null;
      })
      .catch(() => null)
      .then((obj) => {
        cache.set(uuid, obj);
        pending.delete(uuid);
        return obj;
      });
    pending.set(uuid, p);
  }
  return p;
}
