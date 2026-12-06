import { describe, expect, it } from 'vitest';
import type { FootprintDef } from '../core/types';
import { fitMesh, parseObj } from './easyedaMesh';

/** A tiny triangle at (x, y) at height z, in the supplier's OBJ dialect. */
const tri = (x: number, y: number, z: number, n: number) =>
  `v ${x - 0.1} ${y - 0.1} ${z}\nv ${x + 0.1} ${y - 0.1} ${z}\nv ${x} ${y + 0.1} ${z}\nf ${n}// ${n + 1}// ${n + 2}//\n`;

const sot23: FootprintDef = {
  id: 'T', name: 'T', smd: true, graphics: [],
  pads: [
    { number: '1', type: 'smd', shape: 'rect', x: -0.94, y: -0.95, w: 1, h: 0.6 },
    { number: '2', type: 'smd', shape: 'rect', x: -0.94, y: 0.95, w: 1, h: 0.6 },
    { number: '3', type: 'smd', shape: 'rect', x: 0.94, y: 0, w: 1, h: 0.6 },
  ],
  model: { solids: [{ kind: 'box', x: 0, y: 0, z: 0, w: 1.3, l: 2.9, h: 1, color: '#222' }], meshRef: { provider: 'easyeda', uuid: 'x' } },
};

describe('supplier 3D models', () => {
  it('parses materials, vertices and faces', () => {
    const obj = parseObj(`newmtl 1\nKd 1 0 0\nendmtl\nnewmtl 2\nKd 0 0.5 1\nendmtl\nusemtl 1\n${tri(0, 0, 0, 1)}usemtl 2\nv 0 0 1\nv 1 0 1\nv 1 1 1\nv 0 1 1\nf 4 5 6 7\n`);
    expect(obj.groups.map((g) => g.color)).toEqual(['#ff0000', '#0080ff']);
    expect(obj.groups[0].positions).toHaveLength(9);
    // The quad becomes two triangles.
    expect(obj.groups[1].positions).toHaveLength(18);
  });

  it('turns the model so its leads land on the pads, and rests it on the board', () => {
    // Leads as the footprint has them (Y up): two on the left, one on the right, drawn 0.4 above
    // the model's own zero, then the whole model stored a quarter turn round and off-centre.
    const leads: [number, number][] = [[-0.94, 0.95], [-0.94, -0.95], [0.94, 0]];
    let text = 'newmtl a\nKd 0.8 0.8 0.8\nendmtl\nusemtl a\n';
    let n = 1;
    for (const [x, y] of leads) {
      // Rotate by 90 degrees and shift, as a badly stored model would be.
      text += tri(-y + 5, x - 3, 0.4, n);
      n += 3;
    }
    text += tri(5, -3, 1.4, n); // top of the body
    const mesh = fitMesh(parseObj(text), sot23);
    const p = mesh.parts[0].positions;
    let minZ = Infinity;
    for (let i = 2; i < p.length; i += 3) minZ = Math.min(minZ, p[i]);
    expect(minZ).toBeCloseTo(0, 6);
    // Every pad has model geometry over it (pads are given Y down, the mesh is Y up).
    for (const pad of sot23.pads) {
      let over = false;
      for (let i = 0; i < p.length; i += 3) {
        if (Math.abs(p[i] - pad.x) <= pad.w / 2 + 0.1 && Math.abs(p[i + 1] + pad.y) <= pad.h / 2 + 0.1 && p[i + 2] < 0.6) over = true;
      }
      expect(over, `pad ${pad.number}`).toBe(true);
    }
  });

  it('leaves a through-hole model at its own height so the legs pass through the board', () => {
    const tht: FootprintDef = { ...sot23, smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8 }] };
    const mesh = fitMesh(parseObj(`usemtl a\n${tri(0, 0, -2.5, 1)}${tri(0, 0, 3, 4)}`), tht);
    const zs = [...mesh.parts[0].positions].filter((_, i) => i % 3 === 2);
    expect(Math.min(...zs)).toBeCloseTo(-2.5, 6);
  });
});
