// Opt-in visual check, skipped in normal test runs. Set FAB_PREVIEW_DIR to a
// folder and run `npx vitest run src/fab/preview` to get PNG renders of the
// stroke font and of every generated layer, plotted through tracespace.
import { describe, it } from 'vitest';
import { deflateSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { produce } from 'immer';
import type { BoardComponent, Project } from '../core/types';
import { circleOutline, rectOutline } from '../core/geom';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { textStrokes, textWidth } from '../core/strokeFont';
import { type FabPackage, fabFrame, generateFab } from './index';
import { covered, plotFile } from './testkit';

const dir = process.env.FAB_PREVIEW_DIR;

/** 8-bit grayscale PNG. */
function png(w: number, h: number, gray: Uint8Array): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8; // bit depth
  head[9] = 0; // grayscale
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(gray.buffer, y * w, w).copy(raw, y * (w + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function segDist(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

/** One PNG per Gerber / drill file: black where the file has image, board outline box in grey. */
async function renderPackage(pkg: FabPackage, project: Project, prefix: string, scale = 24): Promise<void> {
  const frame = fabFrame(project);
  const margin = 2;
  const W = Math.ceil((frame.width + 2 * margin) * scale), H = Math.ceil((frame.height + 2 * margin) * scale);
  for (const f of pkg.files) {
    if (f.name.endsWith('.csv')) continue;
    const plot = await plotFile(f.content, f.name.endsWith('.drl') ? 'drill' : 'gerber');
    const img = new Uint8Array(W * H).fill(255);
    for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
      const x = (px + 0.5) / scale - margin;
      const y = (H - py - 0.5) / scale - margin; // image rows run down, fabrication Y runs up
      const onFrame = (Math.abs(x) < 0.03 || Math.abs(x - frame.width) < 0.03 || Math.abs(y) < 0.03 || Math.abs(y - frame.height) < 0.03)
        && x > -0.03 && x < frame.width + 0.03 && y > -0.03 && y < frame.height + 0.03;
      if (!plot.empty && covered(plot, x, y)) img[py * W + px] = 0;
      else if (onFrame) img[py * W + px] = 190;
    }
    writeFileSync(join(dir!, `${prefix}${f.name}.png`), png(W, H, img));
  }
}

const comp = (ref: string, footprintId: string, x: number, y: number, rot = 0, side: 'top' | 'bottom' = 'top'): BoardComponent =>
  ({ id: `bc-${ref}`, ref, value: `${ref}v`, footprintId, x, y, rot, side, padNets: {} });

describe.skipIf(!dir)('preview renders', () => {
  it('stroke font sheet', () => {
    mkdirSync(dir!, { recursive: true });
    const lines = [
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz', '0123456789 O0 Il1 S5 B8 Z2',
      '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~', 'R10 C3 U1 D2 J1 Q4 100n 4.7k 10\u00b5F 330\u03a9 \u00b15% 85\u00b0C', '+5V GND 3V3 PWR_IN TP1 (c) 2026',
    ];
    const size = 1; // mm cap height
    const scale = 60; // px per mm
    const pen = size * 0.15;
    const wmm = Math.max(...lines.map((l) => textWidth(l, size))) + 1;
    const hmm = lines.length * size * 2 + 1;
    const W = Math.ceil(wmm * scale), H = Math.ceil(hmm * scale);
    const strokes = lines.flatMap((l, i) => textStrokes(l, 0.5, 1 + i * size * 2, { size, anchor: 'start' }));
    const img = new Uint8Array(W * H).fill(255);
    for (const s of strokes) {
      for (let i = 0; i + 3 < s.length; i += 2) {
        const [ax, ay, bx, by] = [s[i], s[i + 1], s[i + 2], s[i + 3]];
        const x0 = Math.max(0, Math.floor((Math.min(ax, bx) - pen) * scale)), x1 = Math.min(W - 1, Math.ceil((Math.max(ax, bx) + pen) * scale));
        const y0 = Math.max(0, Math.floor((Math.min(ay, by) - pen) * scale)), y1 = Math.min(H - 1, Math.ceil((Math.max(ay, by) + pen) * scale));
        for (let py = y0; py <= y1; py++) for (let px = x0; px <= x1; px++) {
          if (segDist((px + 0.5) / scale, (py + 0.5) / scale, ax, ay, bx, by) <= pen / 2) img[py * W + px] = 0;
        }
      }
    }
    writeFileSync(join(dir!, 'font.png'), png(W, H, img));
  });

  it('sample board layers', async () => {
    mkdirSync(dir!, { recursive: true });
    const project = sampleProject();
    await renderPackage(generateFab(project), project, '');
  }, 120000);

  it('showcase board: both sides, odd angles, arcs, cutouts, pours, four layers', async () => {
    mkdirSync(dir!, { recursive: true });
    const project = produce(newProject('showcase'), (d) => {
      d.board.outline = rectOutline(10, 10, 50, 36, 4);
      d.board.cutouts.push(circleOutline(52, 38, 3), rectOutline(14, 36, 8, 5, 1));
      d.board.copperLayers = 4;
      d.board.components.push(
        comp('U1', 'SOIC-8', 24, 20, 45), comp('U2', 'DIP-8', 40, 22, 0), comp('Q1', 'SOT-23', 30, 32, 0), comp('Q2', 'SOT-23', 36, 36, 30, 'bottom'),
        comp('Q3', 'TO-92', 52, 16, 0), comp('U3', 'QFN-16_3x3_P0.5', 18, 30, 0), comp('D1', 'LED_0603', 28, 40, 90, 'bottom'),
        comp('H1', 'MountingHole_3.2mm_M3', 16, 16), comp('J1', 'PinHeader_1x03_P2.54', 46, 38, 90, 'bottom'),
      );
      d.board.tracks.push(
        { id: 't1', net: 'A', layer: 'F.Cu', width: 0.3, x1: 30, y1: 14, x2: 44, y2: 14 },
        { id: 't2', net: 'A', layer: 'B.Cu', width: 0.5, x1: 30, y1: 14, x2: 20, y2: 24 },
        { id: 't3', net: 'A', layer: 'In1.Cu', width: 0.4, x1: 30, y1: 14, x2: 30, y2: 26 },
      );
      d.board.vias.push({ id: 'v1', net: 'A', x: 30, y: 14, dia: 0.8, drill: 0.4 });
      d.board.zones.push({
        id: 'z1', net: 'GND', layer: 'In2.Cu', pts: [],
        filled: [[[12, 12, 58, 12, 58, 44, 12, 44], [28, 12.5, 32, 12.5, 32, 16, 28, 16], [36, 16, 44, 16, 44, 28, 36, 28]], [[38, 18, 42, 18, 42, 26, 38, 26]]],
      });
      d.board.graphics.push(
        { id: 'g1', kind: 'text', layer: 'F.SilkS', x: 35, y: 43, text: 'Showcase rev 1.0', size: 1.5 },
        { id: 'g2', kind: 'text', layer: 'B.SilkS', x: 35, y: 13, text: 'BOTTOM <-', size: 1.5 },
        { id: 'g3', kind: 'circle', layer: 'F.SilkS', cx: 16, cy: 16, r: 3, width: 0.15 },
        { id: 'g4', kind: 'line', layer: 'B.SilkS', x1: 14, y1: 30, x2: 24, y2: 34, width: 0.2 },
      );
    });
    await renderPackage(generateFab(project), project, '');
  }, 120000);
});
