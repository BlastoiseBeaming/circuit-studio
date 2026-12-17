// The design rule check, tried the way it matters: take a board with nothing
// wrong, break one thing, and see that exactly that is reported.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { syncBoard } from './board';
import { addComponent, connectPinToNet } from './build';
import { boardDrift, boardHoles, runDrc } from './drc';
import { fpToWorld, rectOutline } from './geom';
import { applyLabels, tidyLabels } from './labels';
import { newProject, normalizeProject } from './project';
import { autoroute } from '../pcb/autoroute';
import { findFootprint } from '../library';
import { sampleProject } from './sample';
import type { Project } from './types';

const HOLE = 'MountingHole_3.2mm_M3';

/** R1 and R2 side by side, joined by two tracks, and a screw hole in a corner. */
const good = (): Project => produce(newProject('drc'), (d) => {
  const sid = d.sheets[0].id;
  const r1 = addComponent(d, sid, { symbolId: 'R', x: 50, y: 50, value: '1k', footprintId: 'R_0603' });
  const r2 = addComponent(d, sid, { symbolId: 'R', x: 100, y: 50, value: '2k', footprintId: 'R_0603' });
  for (const r of [r1, r2]) {
    connectPinToNet(d, sid, r.id, '1', 'IN');
    connectPinToNet(d, sid, r.id, '2', 'OUT');
  }
  const h = addComponent(d, sid, { symbolId: 'MountingHole', x: 150, y: 50, value: 'M3', footprintId: HOLE });
  for (const c of d.sheets[0].components) if (c.ref.endsWith('?')) c.ref = c.ref.replace('?', c === h ? '1' : c.id === r1.id ? '1' : '2');
  d.board.outline = rectOutline(0, 0, 40, 30, 0);
  syncBoard(d);
  const at = (value: string, x: number, y: number, rot: number) => Object.assign(d.board.components.find((c) => c.value === value)!, { x, y, rot });
  at('1k', 10, 10, 90);
  at('2k', 22, 10, 90);
  at('M3', 34, 24, 0);
  for (const net of ['IN', 'OUT']) {
    const [a, b] = ['1k', '2k'].map((v) => {
      const c = d.board.components.find((k) => k.value === v)!;
      const pad = findFootprint(d, c.footprintId)!.pads.find((p) => c.padNets[p.number] === net)!;
      return fpToWorld(c, pad.x, pad.y);
    });
    d.board.tracks.push({ id: `t${net}`, net, layer: 'F.Cu', width: 0.25, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  applyLabels(d, tidyLabels(d));
});

const codes = (p: Project): string[] => runDrc(p).map((v) => v.code).sort();
const broken = (recipe: (d: Project) => void): Project => produce(good(), recipe);
const via = (id: string, net: string, x: number, y: number) => ({ id, net, x, y, dia: 0.6, drill: 0.3 });
const refOf = (p: Project, value: string): string => p.board.components.find((c) => c.value === value)!.ref;

describe('design rule check', () => {
  it('has nothing to say about a sound board', () => {
    expect(runDrc(good())).toEqual([]);
  });

  describe('holes', () => {
    it('finds holes drilled into each other, even on one net', () => {
      // A via sits on the track and joins a track below, so nothing else is wrong with it.
      const at = (x2: number) => broken((d) => {
        const y = d.board.tracks[0].y1;
        d.board.vias.push(via('v1', 'IN', 15, y), via('v2', 'IN', x2, y));
        d.board.tracks.push({ id: 'low', net: 'IN', layer: 'B.Cu', width: 0.25, x1: 15, y1: y, x2, y2: y });
      });
      expect(codes(at(15.2))).toEqual(['hole-gap']);
      expect(runDrc(at(15.2))[0].message).toMatch(/run into each other/);
      expect(codes(at(15.5))).toEqual(['hole-gap']);
      expect(runDrc(at(15.5))[0].message).toMatch(/0\.200 mm apart, below the 0\.250 mm/);
      // Exactly at the limit is allowed.
      expect(codes(at(15.55))).toEqual([]);
    });

    it('finds a track that runs through a screw hole or too close to it', () => {
      const across = (y: number) => broken((d) => {
        const t = d.board.tracks[0];
        // A detour of the same net that comes back to where it started, on the other layer.
        d.board.vias.push(via('v1', 'IN', 15, t.y1), via('v2', 'IN', 18, t.y1));
        const path = [[15, t.y1], [15, 20], [30, 20], [30, y], [38, y], [38, 2], [18, 2], [18, t.y1]];
        for (let i = 0; i + 1 < path.length; i++) d.board.tracks.push({ id: `p${i}`, net: 'IN', layer: 'B.Cu', width: 0.2, x1: path[i][0], y1: path[i][1], x2: path[i + 1][0], y2: path[i + 1][1] });
      });
      const cut = runDrc(across(24)).filter((v) => v.code === 'hole-clearance');
      expect(cut).toHaveLength(1);
      expect(cut[0]).toMatchObject({ severity: 'error' });
      expect(cut[0].message).toMatch(/cuts through track on B\.Cu \(IN\)/);
      // Hole radius 1.6, half a track 0.1, and 0.3 to keep: 2.0 from the centre is the limit.
      expect(codes(across(24 - 1.95))).toEqual(['hole-clearance']);
      expect(codes(across(24 - 2.0))).toEqual([]);
    });

    it('lists plated and unplated holes', () => {
      const holes = boardHoles(sampleProject());
      expect(holes.length).toBeGreaterThan(3);
      expect(holes.every((h) => h.prim.r > 0)).toBe(true);
      expect(boardHoles(good()).map((h) => [h.plated, h.prim.r])).toEqual([[false, 1.6]]);
    });

    it('is a rule older project files get as well', () => {
      const old = JSON.parse(JSON.stringify(good()));
      delete old.board.rules.minHoleGap;
      expect(normalizeProject(old).board.rules.minHoleGap).toBe(0.25);
    });

    it('is kept by the autorouter', () => {
      // Many ground pads side by side, each wanting its own via to the plane below.
      const p = produce(newProject('vias'), (d) => {
        d.board.outline = rectOutline(0, 0, 24, 16, 0);
        for (let i = 0; i < 24; i++) d.board.components.push({ id: `c${i}`, ref: `C${i}`, value: '', footprintId: 'C_0402', x: 2 + (i % 8) * 2.6, y: 4 + Math.floor(i / 8) * 3, rot: 90, side: 'top', padNets: { '1': 'GND', '2': `S${i % 8}` } });
        // A pin through the board, so that the plane is connected to something from the start.
        d.board.components.push({ id: 'j', ref: 'J1', value: '', footprintId: 'PinHeader_1x02_P2.54', x: 12, y: 13.5, rot: 90, side: 'top', padNets: { '1': 'GND', '2': 'S0' } });
        d.board.zones.push({ id: 'z', net: 'GND', layer: 'B.Cu', pts: [0, 0, 24, 0, 24, 16, 0, 16] });
      });
      const gaps = (made: ReturnType<typeof autoroute>, minHoleGap: number) => runDrc(produce(p, (d) => {
        d.board.rules.minHoleGap = minHoleGap;
        d.board.tracks.push(...made.tracks);
        d.board.vias.push(...made.vias);
      })).filter((v) => v.code === 'hole-gap').length;
      const free = autoroute(p);
      expect(free.vias.length).toBeGreaterThan(5);
      expect(gaps(free, 0.25)).toBe(0);
      // Asked for far more room than the copper rules alone give, it has to spread its vias out.
      const wide = 2.4;
      expect(gaps(free, wide)).toBeGreaterThan(0);
      const held = autoroute(produce(p, (d) => { d.board.rules.minHoleGap = wide; }));
      expect(held.vias.length).toBeGreaterThan(0);
      expect(gaps(held, wide)).toBe(0);
    });
  });

  describe('loose copper', () => {
    it('finds a track that ends in the middle of nowhere', () => {
      const p = broken((d) => { d.board.tracks.push({ id: 'stub', net: 'IN', layer: 'F.Cu', width: 0.25, x1: 15, y1: d.board.tracks[0].y1, x2: 15, y2: 17 }); });
      const v = runDrc(p);
      // The stub leaves from the middle of another track, which is a proper junction.
      expect(v.map((x) => x.code)).toEqual(['loose-track']);
      expect(v[0]).toMatchObject({ severity: 'warning', x: 15, y: 17, ids: ['stub'] });
    });

    it('finds a track connected to nothing at all', () => {
      const v = runDrc(broken((d) => { d.board.tracks.push({ id: 'lost', net: 'IN', layer: 'B.Cu', width: 0.25, x1: 5, y1: 25, x2: 12, y2: 25 }); }));
      expect(v.map((x) => x.message)).toEqual(['A track of IN on B.Cu is connected to nothing']);
    });

    it('is not taken in by the scrap of pour a via gets in the middle of another net', () => {
      const p = (taken: boolean) => broken((d) => {
        const y = (net: string) => d.board.tracks.find((t) => t.net === net)!.y1;
        const link = (id: string, net: string, x: number, to: number) => {
          d.board.vias.push(via(id, net, x, to));
          d.board.tracks.push({ id: `${id}t`, net, layer: 'F.Cu', width: 0.25, x1: x, y1: y(net), x2: x, y2: to });
        };
        // IN covers the whole underside and is reached by a via on the right; OUT may have the left part.
        d.board.zones.push({ id: 'in', net: 'IN', layer: 'B.Cu', pts: [0, 0, 40, 0, 40, 30, 0, 30] });
        link('right', 'IN', 18, y('IN') > y('OUT') ? 25 : 3);
        link('left', 'IN', 13, y('IN') > y('OUT') ? 25 : 3);
        if (!taken) return;
        d.board.zones.push({ id: 'out', net: 'OUT', layer: 'B.Cu', pts: [2, 1, 15.5, 1, 15.5, 29, 2, 29] });
        link('o', 'OUT', 14, y('IN') > y('OUT') ? 3 : 25);
      });
      expect(codes(p(false))).toEqual([]);
      expect(runDrc(p(true)).map((v) => [v.code, v.ids])).toEqual([['loose-via', ['left']]]);
    });

    it('accepts a track that ends in a pour of its net, but not in the gap beside one', () => {
      const at = (x2: number) => broken((d) => {
        d.board.zones.push({ id: 'z', net: 'IN', layer: 'F.Cu', pts: [2, 18, 20, 18, 20, 28, 2, 28] });
        const y = d.board.tracks.find((t) => t.net === 'IN')!.y1;
        d.board.tracks.push({ id: 'a', net: 'IN', layer: 'F.Cu', width: 0.25, x1: 5, y1: 22, x2: 5, y2: y }, { id: 'b', net: 'IN', layer: 'F.Cu', width: 0.25, x1: 5, y1: y, x2: x2, y2: y });
      });
      expect(codes(at(10))).toEqual([]);
      expect(codes(at(7))).toEqual(['loose-track']);
    });

    it('finds a via that joins nothing', () => {
      const y = good().board.tracks[0].y1;
      expect(runDrc(broken((d) => { d.board.vias.push(via('v', 'IN', 15, y)); })).map((v) => v.message)).toEqual(['A via of IN has copper on one layer only, so it joins nothing']);
      expect(runDrc(broken((d) => { d.board.vias.push(via('v', 'IN', 15, 25)); })).map((v) => v.message)).toEqual(['A via of IN is connected to nothing']);
    });
  });

  describe('silkscreen', () => {
    const text = (t: string, x: number, y: number, size = 1) => broken((d) => { d.board.graphics.push({ id: 'txt', layer: 'F.SilkS', kind: 'text', text: t, x, y, size }); });

    it('finds text printed across pads, and text a part will cover', () => {
      const over = runDrc(text('HELLO', 10, 10, 2));
      expect(over.map((v) => v.code)).toEqual(['silk-on-pad']);
      expect(over[0].message).toMatch(/"HELLO" runs over pad R\d\.\d/);
      expect(codes(text('i', 10, 10, 0.3))).toEqual(['silk-hidden']);
      expect(codes(text('HELLO', 16, 25, 2))).toEqual([]);
    });

    it('does not mind text on the other side of a surface-mount part', () => {
      const p = broken((d) => { d.board.graphics.push({ id: 'txt', layer: 'B.SilkS', kind: 'text', text: 'HELLO', x: 10, y: 10, size: 2 }); });
      expect(codes(p)).toEqual([]);
      // A screw hole goes through both sides.
      expect(codes(broken((d) => { d.board.graphics.push({ id: 'txt', layer: 'B.SilkS', kind: 'text', text: 'HELLO', x: 34, y: 24, size: 2 }); }))).toEqual(['silk-on-pad']);
    });

    it('finds a part label on a pad, and Tidy labels clears it', () => {
      const p = broken((d) => {
        const r = d.board.components.find((c) => c.value === '1k')!;
        const pad = findFootprint(d, r.footprintId)!.pads[0];
        r.label = { x: pad.x, y: pad.y, rot: 0 };
      });
      expect(codes(p)).toEqual(['silk-on-pad']);
      expect(codes(produce(p, (d) => applyLabels(d, tidyLabels(d))))).toEqual([]);
    });
  });

  describe('board against schematic', () => {
    it('finds a part that never reached the board', () => {
      const p = broken((d) => { d.board.components = d.board.components.filter((c) => c.value !== 'M3'); });
      expect(codes(p)).toEqual(['not-on-board']);
    });

    it('finds a part that was deleted from the schematic', () => {
      const v = boardDrift(broken((d) => { d.sheets[0].components = d.sheets[0].components.filter((c) => c.value !== 'M3'); }));
      expect(v.map((x) => x.code)).toEqual(['not-on-schematic']);
    });

    it('finds a connection changed after the board was laid out', () => {
      const p = broken((d) => {
        // R2 pin 2 moves from OUT to IN: the board would be built with the old connection.
        const labels = d.sheets[0].labels.filter((l) => l.name === 'OUT');
        labels.sort((a, b) => a.x - b.x)[labels.length - 1].name = 'IN';
      });
      const v = runDrc(p);
      expect(v.length).toBeGreaterThan(0);
      expect(v.every((x) => x.code === 'out-of-date' && x.severity === 'error')).toBe(true);
      expect(v.map((x) => x.message).join()).toMatch(new RegExp(`${refOf(p, '2k')}: pin 2 goes to IN on the schematic and to OUT on the board`));
      // Updating the board settles it; what is then left is ordinary routing work.
      expect(boardDrift(produce(p, (d) => { syncBoard(d); }))).toEqual([]);
    });

    it('does not mind a net that only got another name', () => {
      const p = broken((d) => { for (const l of d.sheets[0].labels) if (l.name === 'OUT') l.name = 'RESULT'; });
      expect(runDrc(p)).toEqual([]);
    });

    it('finds another footprint, and warns about another value', () => {
      const set = (k: 'footprintId' | 'value', v: string) => broken((d) => {
        if (k === 'footprintId') d.footprints[v] = findFootprint(d, v)!;
        d.sheets[0].components.find((c) => c.value === '2k')![k] = v;
      });
      expect(runDrc(set('footprintId', 'R_0805')).map((v) => [v.severity, v.code])).toEqual([['error', 'out-of-date']]);
      expect(runDrc(set('value', '4k7')).map((v) => [v.severity, v.code])).toEqual([['warning', 'out-of-date']]);
    });

    it('has nothing to compare on an empty board or one drawn without a schematic', () => {
      expect(boardDrift(broken((d) => { d.board.components = []; }))).toEqual([]);
      expect(boardDrift(broken((d) => { d.sheets[0].components = []; }))).toEqual([]);
    });

    it('leaves the project it looks at alone', () => {
      const p = good();
      const before = JSON.stringify(p);
      boardDrift(p);
      expect(JSON.stringify(p)).toBe(before);
    });
  });
});
