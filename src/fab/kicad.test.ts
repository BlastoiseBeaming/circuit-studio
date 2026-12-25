import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { sampleProject } from '../core/sample';
import { circleOutline } from '../core/geom';
import { placedPads } from '../core/shapes';
import { findFootprint } from '../library';
import { exportKicadPcb } from './kicad';

type Sx = string | Sx[];

/** Minimal S-expression reader: enough to check the file is well formed and to look inside it. */
function parse(text: string): Sx {
  let i = 0;
  const ws = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const read = (): Sx => {
    ws();
    if (text[i] === '(') {
      i++;
      const list: Sx[] = [];
      for (;;) {
        ws();
        if (i >= text.length) throw new Error('unbalanced: missing )');
        if (text[i] === ')') {
          i++;
          return list;
        }
        list.push(read());
      }
    }
    if (text[i] === '"') {
      let s = '';
      i++;
      while (text[i] !== '"') {
        if (i >= text.length) throw new Error('unterminated string');
        if (text[i] === '\\') i++;
        s += text[i++];
      }
      i++;
      return s;
    }
    let s = '';
    while (i < text.length && !/[\s()]/.test(text[i])) s += text[i++];
    if (!s) throw new Error(`unexpected "${text[i]}" at ${i}`);
    return s;
  };
  const root = read();
  ws();
  if (i !== text.length) throw new Error('text after the root expression');
  return root;
}

const kids = (node: Sx, name: string): Sx[][] => (Array.isArray(node) ? (node.filter((c) => Array.isArray(c) && c[0] === name) as Sx[][]) : []);
const kid = (node: Sx, name: string): Sx[] => kids(node, name)[0];
const nums = (node: Sx[]): number[] => node.slice(1).map(Number).filter((v) => Number.isFinite(v));

describe('KiCad board export', () => {
  const project = produce(sampleProject(), (d) => {
    d.board.zones.push({ id: 'z', net: 'GND', layer: 'B.Cu', pts: [0, 0, 40, 0, 40, 30, 0, 30] });
    const r1 = d.board.components.find((c) => c.ref === 'R1')!;
    r1.side = 'bottom';
    r1.rot = 45;
  });
  const { content, warnings } = exportKicadPcb(project);
  const root = parse(content) as Sx[];

  it('is one well-formed kicad_pcb expression with the right header', () => {
    expect(root[0]).toBe('kicad_pcb');
    expect(kid(root, 'version')[1]).toBe('20221018');
    expect(nums(kid(kid(root, 'general'), 'thickness'))).toEqual([1.6]);
    const layerNames = (kid(root, 'layers').slice(1) as Sx[][]).map((l) => l[1]);
    expect(layerNames).toContain('F.Cu');
    expect(layerNames).toContain('B.Cu');
    expect(layerNames).toContain('Edge.Cuts');
    expect(layerNames).not.toContain('In1.Cu');
    expect(warnings.join(' ')).toMatch(/press B in KiCad/);
  });

  it('lists every net once, starting with the empty net 0', () => {
    const nets = kids(root, 'net').map((nn) => [Number(nn[1]), nn[2]]);
    expect(nets[0]).toEqual([0, '']);
    expect(nets.map((x) => x[1]).slice(1).sort()).toEqual(['+5V', 'CTRL', 'DIS', 'GND', 'LED_A', 'OUT', 'TIMING']);
    expect(new Set(nets.map((x) => x[0])).size).toBe(nets.length);
  });

  it('writes every footprint with its pads, nets, reference and value', () => {
    const fps = kids(root, 'footprint');
    expect(fps).toHaveLength(9);
    const nets = new Map(kids(root, 'net').map((nn) => [Number(nn[1]), nn[2] as string]));
    for (const c of project.board.components) {
      const fpDef = findFootprint(project, c.footprintId)!;
      const node = fps.find((f) => kids(f, 'fp_text').some((t) => t[1] === 'reference' && t[2] === c.ref))!;
      expect(node, c.ref).toBeTruthy();
      expect(kid(node, 'layer')[1]).toBe(c.side === 'bottom' ? 'B.Cu' : 'F.Cu');
      const at = nums(kid(node, 'at'));
      expect(at[0]).toBeCloseTo(c.x, 5);
      expect(at[1]).toBeCloseTo(c.y, 5);
      // A part on the back is written as KiCad keeps one: turned half a turn more, its footprint flipped top to bottom.
      expect(at[2] ?? 0).toBeCloseTo((c.rot + (c.side === 'bottom' ? 180 : 0)) % 360, 5);
      expect(kids(node, 'fp_text').some((t) => t[1] === 'value' && t[2] === c.value)).toBe(true);
      const pads = kids(node, 'pad');
      expect(pads).toHaveLength(fpDef.pads.length);
      // Pad positions are local; turning them by the footprint angle must land on our placed pads.
      const placed = placedPads(c, fpDef);
      pads.forEach((p, i) => {
        const [lx, ly, ang = 0] = nums(kid(p, 'at'));
        const rad = ((at[2] ?? 0) * Math.PI) / 180;
        const wx = c.x + lx * Math.cos(rad) + ly * Math.sin(rad);
        const wy = c.y - lx * Math.sin(rad) + ly * Math.cos(rad);
        expect(wx, `${c.ref} pad ${i} x`).toBeCloseTo(placed[i].x, 4);
        expect(wy, `${c.ref} pad ${i} y`).toBeCloseTo(placed[i].y, 4);
        expect(p[1]).toBe(fpDef.pads[i].number);
        const net = kid(p, 'net');
        const want = c.padNets[fpDef.pads[i].number];
        if (want) expect(nets.get(Number(net[1]))).toBe(want);
        else expect(net).toBeUndefined();
        const layers = kid(p, 'layers').slice(1);
        if (fpDef.pads[i].type === 'smd') expect(layers[0]).toBe(c.side === 'bottom' ? 'B.Cu' : 'F.Cu');
        else expect(layers).toContain('*.Cu');
        // Pad angle in the file is absolute.
        expect(((ang % 180) + 180) % 180).toBeCloseTo((((c.rot + (fpDef.pads[i].rot ?? 0) * (c.side === 'bottom' ? -1 : 1)) % 180) + 180) % 180, 4);
      });
    }
    // The bottom-side part has mirrored text, and every Y of its footprint the other way round.
    const r1 = fps.find((f) => kids(f, 'fp_text').some((t) => t[2] === 'R1'))!;
    expect(JSON.stringify(kids(r1, 'fp_text'))).toContain('mirror');
    const def = findFootprint(project, project.board.components.find((c) => c.ref === 'R1')!.footprintId)!;
    const lineYs = (def.graphics.filter((g) => g.kind === 'line') as { y1: number }[]).map((g) => -g.y1);
    expect(kids(r1, 'fp_line').map((l) => nums(kid(l, 'start'))[1])).toEqual(lineYs.map((y) => (Object.is(y, -0) ? 0 : y)));
    expect(kids(r1, 'pad').map((p) => nums(kid(p, 'at')).slice(0, 2))).toEqual(def.pads.map((p) => [p.x, p.y === 0 ? 0 : -p.y]));
  });

  it('writes tracks, vias, the outline with arcs, and the pour', () => {
    const nets = new Map(kids(root, 'net').map((nn) => [nn[2] as string, Number(nn[1])]));
    const segs = kids(root, 'segment');
    expect(segs).toHaveLength(project.board.tracks.length);
    project.board.tracks.forEach((t, i) => {
      expect(nums(kid(segs[i], 'start'))).toEqual([t.x1, t.y1].map((v) => Math.round(v * 1e6) / 1e6));
      expect(kid(segs[i], 'layer')[1]).toBe(t.layer);
      expect(Number(kid(segs[i], 'net')[1])).toBe(nets.get(t.net));
    });
    const vias = kids(root, 'via');
    expect(vias).toHaveLength(1);
    expect(nums(kid(vias[0], 'size'))).toEqual([0.6]);
    // 40 x 30 rounded rectangle: four lines and four arcs on Edge.Cuts.
    const edge = (name: string) => kids(root, name).filter((g) => kid(g, 'layer')[1] === 'Edge.Cuts');
    expect(edge('gr_line')).toHaveLength(4);
    expect(edge('gr_arc')).toHaveLength(4);
    for (const a of edge('gr_arc')) {
      // Start, mid and end all lie 2 mm from the corner centre.
      const pts = ['start', 'mid', 'end'].map((k) => nums(kid(a, k)));
      const cx = pts[0][0] < 20 ? 2 : 38, cy = pts[0][1] < 15 ? 2 : 28;
      for (const [x, y] of pts) expect(Math.hypot(x - cx, y - cy)).toBeCloseTo(2, 4);
    }
    const zone = kid(root, 'zone');
    expect(kid(zone, 'net_name')[1]).toBe('GND');
    expect(kid(zone, 'layer')[1]).toBe('B.Cu');
    expect(kids(kid(zone, 'polygon'), 'pts')[0].slice(1)).toHaveLength(4);
  });

  it('handles circular boards, slots, four layers and awkward names', () => {
    const p = produce(sampleProject(), (d) => {
      d.name = 'My "board" \\ test';
      d.board.outline = circleOutline(20, 15, 14);
      d.board.copperLayers = 4;
      d.footprints.SLOT = { id: 'SLOT', name: 'SLOT', smd: false, graphics: [], pads: [{ number: '1', type: 'thru', shape: 'oval', x: 0, y: 0, w: 1.2, h: 2, drill: 0.8, slotLength: 1.5 }, { number: '', type: 'npth', shape: 'circle', x: 3, y: 0, w: 1, h: 1, drill: 1 }] };
      d.board.components.push({ id: 'cs', ref: 'J9', value: 'slot', footprintId: 'SLOT', x: 20, y: 15, rot: 0, side: 'top', padNets: {} });
    });
    const r = parse(exportKicadPcb(p).content) as Sx[];
    expect(kid(kid(r, 'title_block'), 'title')[1]).toBe('My "board" \\ test');
    expect((kid(r, 'layers').slice(1) as Sx[][]).map((l) => l[1])).toContain('In1.Cu');
    const circle = kids(r, 'gr_circle').find((g) => kid(g, 'layer')[1] === 'Edge.Cuts')!;
    expect(nums(kid(circle, 'center'))).toEqual([20, 15]);
    const j9 = kids(r, 'footprint').find((f) => kids(f, 'fp_text').some((t) => t[2] === 'J9'))!;
    const [slot, npth] = kids(j9, 'pad');
    expect(kid(slot, 'drill').slice(1)).toEqual(['oval', '0.8', '1.5']);
    expect(npth[2]).toBe('np_thru_hole');
    // Reference and value are added (hidden) when the footprint draws neither.
    expect(kids(j9, 'fp_text').map((t) => t[1]).sort()).toEqual(['reference', 'value']);
  });
});
