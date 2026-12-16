// Builds the dual USB-C failover example end to end (schematic through the
// assistant's tools, board placement, pours, autorouting) and checks the
// result. Nothing is read from disk: the board is rebuilt on every run.
// Run with WRITE_EXAMPLES=1 to save the project, a STEP model and the
// fabrication files to examples/ (a local folder, not kept in the repository).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { doc } from '../core/store';
import { newProject, serializeProject } from '../core/project';
import { buildNetlist, runErc } from '../core/netlist';
import { analyzeConnectivity } from '../core/board';
import { runDrc } from '../core/drc';
import { withZoneFills } from '../core/zones';
import { buildAssembly } from '../view3d/assembly';
import { exportStep } from '../view3d/step';
import { fabFrame, generateFab, zipFab } from '../fab';
import { covered, plotFile } from '../fab/testkit';
import { executeTool, newToolContext, type ToolContext } from '../ai/tools';
import { DUAL_USB_C_NAME, drawDualUsbCSchematic, layOutDualUsbCBoard } from './dualUsbC';

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string) => {
    const m = /easyeda\.com\/api\/products\/(C\d+)\/components/.exec(String(input));
    if (!m) return new Response('{}', { status: 404 });
    return new Response(readFileSync(new URL(`../parts/fixtures/${m[1]}.json`, import.meta.url), 'utf8'), { status: 200 });
  });
});
afterAll(() => vi.unstubAllGlobals());

const POWER = ['VBUS1', 'VBUS2', '+5V'];

describe('dual USB-C failover example', () => {
  let ctx: ToolContext;
  const log: string[] = [];
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const r = await executeTool(name, input, ctx);
    log.push(`${name} ${JSON.stringify(input)} -> ${r.content.slice(0, 1500)}`);
    if (r.isError) throw new Error(`${name} failed: ${r.content}`);
    return JSON.parse(r.content) as Record<string, unknown>;
  };

  it('draws the schematic with the assistant tools, clean of rule-check findings', async () => {
    doc.load(newProject(DUAL_USB_C_NAME));
    ctx = newToolContext();
    ctx.sheetId = doc.get().sheets[0].id;
    await drawDualUsbCSchematic(call);
    const p = doc.get();
    // 30 parts in the circuit, the output terminal and four mounting holes; the rest are power symbols.
    expect(p.sheets[0].components.filter((c) => !c.ref.startsWith('#'))).toHaveLength(35);
    expect(runErc(p)).toEqual([]);
    expect(buildNetlist(p).nameConflicts).toEqual([]);
  });

  it('lays the board out so the pours alone carry the power', async () => {
    await call('update_board');
    doc.update((d) => layOutDualUsbCBoard(d));
    const conn = analyzeConnectivity(doc.get());
    // Before any track exists, every supply pad already hangs on its pour.
    expect(conn.ratsnest.filter((r) => POWER.includes(r.net)).map((r) => `${r.net}: ${r.from} - ${r.to}`)).toEqual([]);
    if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, [...log, 'RATS ' + JSON.stringify(conn.ratsnest.map((r) => `${r.net}: ${r.from} - ${r.to}`), null, 1)].join('\n'));
  });

  it('routes the rest and passes the design rule check', async () => {
    const r = await call('autoroute');
    const p = doc.get();
    const conn = analyzeConnectivity(p);
    const drc = runDrc(p);
    if (process.env.PROBE_OUT) {
      writeFileSync(process.env.PROBE_OUT, [
        ...log,
        'AUTOROUTE ' + JSON.stringify(r, null, 1),
        'RATS ' + JSON.stringify(conn.ratsnest.map((x) => `${x.net}: ${x.from} - ${x.to}`), null, 1),
        'DRC ' + JSON.stringify(drc.map((v) => `${v.severity} ${v.code} ${v.message}`), null, 1),
        `tracks ${p.board.tracks.length} vias ${p.board.vias.length}`,
        'power tracks ' + JSON.stringify(p.board.tracks.filter((t) => POWER.includes(t.net))),
      ].join('\n'));
    }
    if (process.env.WRITE_EXAMPLES) {
      mkdirSync(new URL('../../examples/', import.meta.url), { recursive: true });
      writeFileSync(new URL('../../examples/dual-usb-c-failover.circuit.json', import.meta.url), serializeProject(p));
    }
    expect(conn.ratsnest.map((x) => `${x.net}: ${x.from} - ${x.to}`)).toEqual([]);
    expect(drc.map((v) => `${v.severity} ${v.code} ${v.message}`)).toEqual([]);
    // No thin track ended up carrying supply current: the pours do that.
    expect(p.board.tracks.filter((t) => POWER.includes(t.net))).toEqual([]);
    // The bottom layer stays one unbroken ground plane.
    expect(p.board.tracks.filter((t) => t.layer !== 'F.Cu')).toEqual([]);
  });

  it('exports fabrication files and a STEP model of the finished board', () => {
    const p = doc.get();
    const fab = generateFab(withZoneFills(p));
    const names = fab.files.map((f) => f.name);
    for (const part of ['F_Cu', 'B_Cu', 'F_Mask', 'F_Paste', 'F_SilkS', 'Edge_Cuts']) expect(names.some((n) => n.includes(part)), part).toBe(true);
    expect(names.some((n) => /\.drl$/i.test(n))).toBe(true);
    // The only thing left to do before ordering assembly is picking real parts for the generic ones.
    // until then nobody can tell which way round the assembler's library draws the three LEDs.
    expect(fab.warnings.some((w) => /^Rotation not confirmed for D1, D2, D3:/.test(w))).toBe(true);
    expect(fab.warnings.filter((w) => !/LCSC part number|^Rotation not confirmed/.test(w))).toEqual([]);
    const step = exportStep(buildAssembly(p));
    expect(step.warnings).toEqual([]);
    // The board, and at least one solid for each of the 31 parts that have a body.
    expect(step.solids).toBeGreaterThan(31);
    if (process.env.WRITE_EXAMPLES) {
      writeFileSync(new URL('../../examples/dual-usb-c-failover.step', import.meta.url), step.step);
      writeFileSync(new URL('../../examples/dual-usb-c-failover-fabrication.zip', import.meta.url), zipFab(fab));
    }
    if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT + '.fab', [`files ${names.join(', ')}`, `warnings ${JSON.stringify(fab.warnings, null, 1)}`, `step solids ${step.solids} bytes ${step.step.length}`].join('\n'));
  });

  it('wires the multiplexer the way the datasheet priority circuit asks', () => {
    const p = doc.get();
    const u1 = p.board.components.find((c) => c.ref === 'U1')!;
    expect(u1.value).toBe('TPS2121RUXR');
    expect(u1.padNets).toEqual({
      '1': '+5V', '2': 'VBUS2', '3': 'U1_CP2', '4': 'U1_OV2', '5': 'U1_OV1', '6': 'U1_PR1',
      '7': 'VBUS1', '8': '+5V', '9': 'U1_ST', '10': 'U1_ILM', '11': 'U1_SS', '12': 'GND',
    });
    // Each connector feeds its own input and has its own pair of CC pull-downs.
    for (const [ref, vbus] of [['USBC1', 'VBUS1'], ['USBC2', 'VBUS2']] as const) {
      const j = p.board.components.find((c) => c.ref === ref)!;
      expect([j.padNets.A4B9, j.padNets.B4A9]).toEqual([vbus, vbus]);
      expect([j.padNets.A5, j.padNets.B5]).toEqual([`${ref}_CC1`, `${ref}_CC2`]);
    }
  });

  it('keeps the supply pours apart in the copper Gerber, read back with an independent parser', async () => {
    const p = doc.get();
    const fab = generateFab(withZoneFills(p));
    const frame = fabFrame(p);
    const layer = async (part: string) => plotFile(fab.files.find((f) => f.name.includes(part))!.content as string, 'gerber');
    const top = await layer('F_Cu'), bottom = await layer('B_Cu');
    const at = (plot: typeof top, x: number, y: number) => covered(plot, frame.x(x), frame.y(y));
    // Copper where each pour should be: backup supply, main supply, output, and ground on the left.
    for (const [x, y, what] of [[12, 10, 'VBUS2'], [12, 22, 'VBUS1'], [38, 12, '+5V'], [2, 16, 'GND']] as const) expect(at(top, x, y), what).toBe(true);
    // Bare board between them: the gap between the backup pour and the output pour, and between the backup pour and ground.
    expect(at(top, 25.0, 9)).toBe(false);
    expect(at(top, 12, 13.3)).toBe(false);
    // Walking across the backup / output boundary there is one gap, and it is the full 0.2 mm clearance wide.
    let gap = 0;
    for (let x = 24.5; x <= 25.5; x += 0.005) if (!at(top, x, 9)) gap += 0.005;
    expect(gap).toBeGreaterThan(0.19);
    expect(gap).toBeLessThan(0.25);
    // The bottom is a ground plane with a clearance ring round the bulk capacitor's + pin.
    expect(at(bottom, 30, 5)).toBe(true);
    expect(at(bottom, 33.75, 16)).toBe(true);
    expect(at(bottom, 34.65, 16)).toBe(false);
    expect(top.warnings).toEqual([]);
    expect(bottom.warnings).toEqual([]);
  });
});
