// Opening what KiCad made, through the File menu, and writing a design for KiCad. The files
// opened are the hand-written ones the unit tests use (src/kicad/sample.ts); none of them was
// made by KiCad itself.
import { readFileSync, writeFileSync } from 'node:fs';
import type { Page, TestInfo } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import { buildNetlist } from '../src/core/netlist';
import type { Project } from '../src/core/types';
import { kicadDemo, kicadParts } from '../src/kicad/sample';
import { clickAt, demo, expect, menu, panel, project, saved, tab, test } from './app';

/** Pick files in the window that File > Open brings up. */
async function open(app: Page, info: TestInfo, files: { name: string; text: string }[]): Promise<void> {
  const paths = files.map((f) => {
    const path = info.outputPath(f.name);
    writeFileSync(path, f.text);
    return path;
  });
  const [chooser] = await Promise.all([app.waitForEvent('filechooser'), menu(app, 'Open file')]);
  // A KiCad design is several files, so several can be picked at once.
  expect(chooser.isMultiple()).toBe(true);
  await chooser.setFiles(paths);
}

test('opens a KiCad design: its sheets, its board and its rules together', async ({ app }, info) => {
  await open(app, info, kicadDemo());
  await expect(app.locator('.project-name')).toHaveText('demo');
  await expect(app.locator('.toast', { hasText: 'Opened demo from KiCad: the schematic (3 sheets, 14 parts) and the board (7 parts' })).toBeVisible();

  // What was left out or read another way is said in one place, to be read and closed.
  const said = app.getByRole('dialog', { name: 'What is different from the KiCad design' });
  await expect(said.locator('li').first()).toBeVisible();
  await expect(said).toContainText('Hidden supply pins');
  await expect(said).toContainText('Parts that are on the board but not in the schematic');
  await app.screenshot({ path: info.outputPath('said.png') });
  await said.getByRole('button', { name: 'Close' }).click();
  await expect(said).toHaveCount(0);

  // The schematic: three sheets, drawn with KiCad's own symbols.
  const p = await project(app);
  expect(p.sheets.map((s) => s.name)).toEqual(['demo', 'Driver A', 'Driver B']);
  await expect(app.locator('.sch-ref', { hasText: /^R1$/ })).toBeVisible();
  await expect(app.locator('.sch-ref', { hasText: /^Q4$/ })).toBeVisible();
  await expect(app.getByRole('tab')).toHaveCount(3);
  await app.screenshot({ path: info.outputPath('schematic.png') });
  await app.getByRole('tab', { name: 'Driver B' }).click();
  await expect(app.locator('.sch-ref', { hasText: /^R5$/ })).toBeVisible();

  // The board: every part where it was, with tracks, pours and the design's own rules.
  await tab(app, 'PCB');
  expect(p.board.components.map((c) => c.ref).sort()).toEqual(['D1', 'H1', 'J1', 'R1', 'R9', 'U1', 'U3']);
  expect(p.board.rules.clearance).toBe(0.18);
  await expect(app.locator('svg.canvas .pcb-pad').first()).toBeVisible();
  await app.screenshot({ path: info.outputPath('board.png') });
  await tab(app, '3D');
  await app.screenshot({ path: info.outputPath('3d.png') });

  // It is a project like any other: kept in the browser, there again after a reload.
  await saved(app);
  await app.reload();
  await expect(app.locator('.project-name')).toHaveText('demo');
  expect((await project(app)).board.tracks).toHaveLength(11);
});

test('opens a KiCad board on its own and draws a schematic from its connections', async ({ app }, info) => {
  await open(app, info, kicadDemo().filter((f) => f.name.endsWith('.kicad_pcb')));
  await expect(app.locator('.project-name')).toHaveText('demo');
  const said = app.getByRole('dialog', { name: 'What is different from the KiCad design' });
  await expect(said).toContainText('No schematic was among the files');
  await said.getByRole('button', { name: 'Close' }).click();
  await expect(app.locator('.sch-ref', { hasText: /^U1$/ })).toBeVisible();
  const p = await project(app);
  expect(p.sheets[0].components.filter((c) => !c.ref.startsWith('#')).map((c) => c.ref).sort()).toEqual(['D1', 'H1', 'J1', 'R1', 'R9', 'U1', 'U3']);
  // Updating the board from that schematic changes nothing on it.
  await tab(app, 'PCB');
  await app.getByRole('button', { name: 'Update from schematic' }).first().click();
  const after = await project(app);
  expect(after.board.components.map((c) => [c.ref, c.x, c.y, c.padNets])).toEqual(p.board.components.map((c) => [c.ref, c.x, c.y, c.padNets]));
  expect(after.board.tracks).toHaveLength(p.board.tracks.length);
});

test('leaves the open project alone when KiCad files cannot be read', async ({ app }, info) => {
  await demo(app);
  const files = kicadDemo();
  await open(app, info, [{ name: 'demo.kicad_pcb', text: files[3].text.slice(0, 4000) }]);
  await expect(app.locator('.toast.error')).toContainText('Could not open the KiCad files: demo.kicad_pcb');
  // Half a file: it says that the file is not whole, in whichever way that shows first.
  await expect(app.locator('.toast.error')).toContainText(/cut off|not closed before the file ends/);
  await expect(app.locator('.project-name')).toHaveText(/555/);
});

test('places a part from a KiCad library, with its footprint and its units', async ({ app }, info) => {
  await open(app, info, kicadParts());
  const box = app.getByRole('dialog', { name: 'Parts from KiCad' });
  await expect(box).toContainText('3 symbols and 1 footprint (Custom_SO8)');
  await app.screenshot({ path: info.outputPath('parts.png') });
  await box.locator('.project-row', { hasText: 'LM2904' }).getByRole('button', { name: 'Place' }).click();
  await expect(box).toHaveCount(0);
  await clickAt(app, 100, 70);
  await app.keyboard.press('Escape');
  await app.keyboard.press('Escape');
  let p = await project(app);
  expect(p.sheets[0].components).toMatchObject([{ symbolId: 'kicad:Op:LM2904', footprintId: 'kicad:Custom_SO8', value: 'LM2904', ref: 'U1' }]);
  expect(p.footprints['kicad:Custom_SO8'].pads).toHaveLength(2);
  expect(Object.keys(p.symbols)).toEqual(['kicad:Op:LM2904']);
  await expect(app.locator('.sch-ref', { hasText: /^U1$/ })).toBeVisible();

  // The part has three units in one package: which one a symbol stands for is chosen in its properties.
  const c = p.sheets[0].components[0];
  await clickAt(app, c.x, c.y);
  await panel(app, 'Properties');
  const unit = app.locator('.field', { hasText: /^Unit/ }).locator('select');
  await expect(unit.locator('option')).toHaveCount(3);
  await unit.selectOption('3');
  p = await project(app);
  expect(p.sheets[0].components[0].unit).toBe(3);
  await app.screenshot({ path: info.outputPath('unit.png') });
});

test('writes a design for KiCad: one folder with schematic, symbols, footprints, rules and board, which opens here again as the same design', async ({ app }, info) => {
  await demo(app);
  const before = await project(app);
  const nets = (p: Project): string[] => buildNetlist(p).netlist.nets.map((n) => `${n.name}: ${n.pins.map((k) => `${k.ref}.${k.pin}`).join(' ')}`).sort();
  const unzip = (path: string): { name: string; text: string }[] => Object.entries(unzipSync(readFileSync(path))).map(([name, data]) => ({ name, text: strFromU8(data) }));

  const [zip] = await Promise.all([app.waitForEvent('download'), menu(app, 'Export for KiCad')]);
  expect(zip.suggestedFilename()).toBe('555_LED_blinker-kicad.zip');
  const files = unzip(await zip.path());
  expect(files.map((f) => f.name).sort()).toEqual([
    '555_LED_blinker/555_LED_blinker.kicad_pcb', '555_LED_blinker/555_LED_blinker.kicad_pro', '555_LED_blinker/555_LED_blinker.kicad_sch', '555_LED_blinker/555_LED_blinker.kicad_sym',
    // The footprints of the board, a file each, in a folder of their own.
    ...['CP_Radial_D5_P2mm', 'C_0603_1608Metric', 'LED_0603_1608Metric', 'PinHeader_1x02_P2.54mm_Vertical', 'R_0603_1608Metric', 'SOIC-8'].map((f) => `555_LED_blinker/555_LED_blinker.pretty/${f}.kicad_mod`),
    '555_LED_blinker/fp-lib-table', '555_LED_blinker/sym-lib-table',
  ]);
  // The person is told what was saved and what to do with it.
  await expect(app.locator('.toast', { hasText: 'Saved 555_LED_blinker-kicad.zip: the schematic (1 sheet) and the board. Unzip it and open 555_LED_blinker.kicad_pro in KiCad 7 or later.' })).toBeVisible();
  expect(await project(app)).toEqual(before);

  // The Fabrication page offers the same, beside the board alone.
  await tab(app, 'Fabrication');
  const row = app.locator('.ready-row', { hasText: 'KiCad project' });
  await expect(row).toContainText('to go on with the design in KiCad 7 or later');
  const [again] = await Promise.all([app.waitForEvent('download'), row.getByRole('button', { name: 'KiCad project (.zip)' }).click()]);
  expect(unzip(await again.path())).toEqual(files);
  await app.screenshot({ path: info.outputPath('fabrication.png'), fullPage: true });

  // What was written opens through File > Open like any KiCad design, and is the circuit that was written.
  await open(app, info, files.filter((f) => /\.kicad_(pro|sch|pcb)$/.test(f.name)).map((f) => ({ name: f.name.split('/').pop()!, text: f.text })));
  await expect(app.locator('.toast', { hasText: 'Opened 555_LED_blinker from KiCad: the schematic (1 sheet, 9 parts) and the board (9 parts' })).toBeVisible();
  const after = await project(app);
  expect(nets(after)).toEqual(nets(before));
  expect(after.board.tracks).toHaveLength(before.board.tracks.length);
  expect(after.board.rules.clearance).toBe(before.board.rules.clearance);
  await tab(app, 'Schematic');
  await expect(app.locator('.sch-ref', { hasText: /^U1$/ })).toBeVisible();
  await app.screenshot({ path: info.outputPath('read-back.png') });
});
