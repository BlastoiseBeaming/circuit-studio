// A small complete design: a 555 timer blinking an LED. It is the demo the
// app can load, and the fixture the tests and exporters are checked against.
import { produce } from 'immer';
import type { Project } from './types';
import { newProject } from './project';
import { addComponent, connectPinToNet } from './build';
import { syncBoard } from './board';
import { rectOutline } from './geom';
import { placedPads } from './shapes';
import { findFootprint } from '../library';

export function sampleProject(): Project {
  return produce(newProject('555 LED blinker'), (d) => {
    const sid = d.sheets[0].id;
    const put = (symbolId: string, x: number, y: number, value: string, footprintId?: string, rot: 0 | 90 | 180 | 270 = 0) =>
      addComponent(d, sid, { symbolId, x, y, value, footprintId, rot });
    const net = (compId: string, pin: string, name: string) => connectPinToNet(d, sid, compId, pin, name);

    const j1 = put('Conn_01x02', 30.48, 50.8, 'PWR_IN');
    const u1 = put('NE555', 101.6, 60.96, 'NE555', 'SOIC-8');
    const r1 = put('R', 66.04, 40.64, '10k', 'R_0603');
    const r2 = put('R', 66.04, 60.96, '47k', 'R_0603');
    const c1 = put('CP', 66.04, 81.28, '10u', 'CP_Radial_D5_P2');
    const c2 = put('C', 81.28, 81.28, '10n', 'C_0603');
    const c3 = put('C', 45.72, 60.96, '100n', 'C_0603');
    const r3 = put('R', 132.08, 50.8, '330', 'R_0603', 90);
    const d1 = put('LED', 147.32, 60.96, 'Red', 'LED_0603', 90);

    net(j1.id, '1', '+5V');
    net(j1.id, '2', 'GND');
    net(u1.id, '8', '+5V');
    net(u1.id, '1', 'GND');
    net(u1.id, '4', '+5V');
    net(u1.id, '2', 'TIMING');
    net(u1.id, '6', 'TIMING');
    net(u1.id, '7', 'DIS');
    net(u1.id, '5', 'CTRL');
    net(u1.id, '3', 'OUT');
    net(r1.id, '1', '+5V');
    net(r1.id, '2', 'DIS');
    net(r2.id, '1', 'DIS');
    net(r2.id, '2', 'TIMING');
    net(c1.id, '1', 'TIMING');
    net(c1.id, '2', 'GND');
    net(c2.id, '1', 'CTRL');
    net(c2.id, '2', 'GND');
    net(c3.id, '1', '+5V');
    net(c3.id, '2', 'GND');
    net(r3.id, '1', 'OUT');
    net(r3.id, '2', 'LED_A');
    net(d1.id, '2', 'LED_A');
    net(d1.id, '1', 'GND');

    d.board.outline = rectOutline(0, 0, 40, 30, 2);
    syncBoard(d);
    const place = (ref: string, x: number, y: number, rot = 0) => {
      const c = d.board.components.find((b) => b.ref === ref);
      if (c) Object.assign(c, { x, y, rot });
    };
    place('J1', 5, 15, 0);
    place('U1', 20, 15, 0);
    place('R1', 14, 8, 0);
    place('R2', 14, 22, 0);
    place('C1', 28, 23, 0);
    place('C2', 20, 23, 0);
    place('C3', 20, 8, 0);
    place('R3', 28, 10, 0);
    place('D1', 34, 15, 90);

    // A little routed copper so the board is not empty.
    const padAt = (ref: string, pad: string) => {
      const c = d.board.components.find((b) => b.ref === ref)!;
      return placedPads(c, findFootprint(d, c.footprintId)).find((p) => p.pad.number === pad)!;
    };
    const track = (netName: string, layer: 'F.Cu' | 'B.Cu', pts: number[], width = 0.25) => {
      for (let i = 0; i + 3 < pts.length; i += 2) {
        d.board.tracks.push({ id: `t${d.board.tracks.length + 1}`, net: netName, layer, width, x1: pts[i], y1: pts[i + 1], x2: pts[i + 2], y2: pts[i + 3] });
      }
    };
    const a = padAt('R3', '2');
    const b = padAt('D1', '2');
    track('LED_A', 'F.Cu', [a.x, a.y, b.x, a.y, b.x, b.y]);
    const o = padAt('U1', '3');
    const r = padAt('R3', '1');
    track('OUT', 'F.Cu', [o.x, o.y, o.x + 2, o.y, o.x + 2, r.y, r.x, r.y]);
    const g1 = padAt('J1', '2');
    const g2 = padAt('U1', '1');
    d.board.vias.push({ id: 'v1', net: 'GND', x: g2.x - 2, y: g2.y, dia: 0.6, drill: 0.3 });
    track('GND', 'F.Cu', [g2.x, g2.y, g2.x - 2, g2.y], 0.3);
    // Drop below J1 pad 1 before heading left, so the bottom track clears it.
    track('GND', 'B.Cu', [g2.x - 2, g2.y, g2.x - 2, g1.y, g1.x, g1.y], 0.3);
  });
}
