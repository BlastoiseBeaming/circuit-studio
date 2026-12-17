// From an empty sheet to fabrication files, with the mouse and the keyboard.
import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { clickAt, demo, dragTo, expect, menu, panel, project, tab, test } from './app';

test('draws a circuit by hand: place, wire, edit, undo', async ({ app }) => {
  const place = async (name: string, x: number, y: number) => {
    await app.locator('.lib-item', { hasText: name }).first().click();
    await clickAt(app, x, y);
    await app.keyboard.press('Escape');
    await app.keyboard.press('Escape');
  };
  await place('Resistor', 60, 50);
  await place('Capacitor', 90, 50);
  let p = await project(app);
  expect(p.sheets[0].components.map((c) => c.ref).sort()).toEqual(['C1', 'R1']);
  await expect(app.locator('.sch-ref', { hasText: 'R1' })).toBeVisible();

  // A wire from one part to the other joins them into one net.
  const ends = await app.locator('.sch-pin-open').evaluateAll((l) => l.map((e) => [Number(e.getAttribute('cx')), Number(e.getAttribute('cy'))]));
  expect(ends).toHaveLength(4);
  const right = ends.filter((e) => e[0] < 75).sort((a, b) => b[0] - a[0])[0], left = ends.filter((e) => e[0] > 75).sort((a, b) => a[0] - b[0])[0];
  await app.getByTitle('Draw wire (W)').click();
  await clickAt(app, right[0], right[1]);
  await clickAt(app, left[0], left[1]);
  await app.keyboard.press('Escape');
  await app.keyboard.press('Escape');
  await expect(app.locator('.sch-pin-open')).toHaveCount(2);

  // The value is changed in the panel and shows on the sheet.
  const r1 = p.sheets[0].components.find((c) => c.ref === 'R1')!;
  await clickAt(app, r1.x, r1.y);
  await panel(app, 'Properties');
  const value = app.locator('.field', { hasText: 'Value' }).locator('input').first();
  await value.fill('4k7');
  await value.press('Enter');
  await expect(app.locator('.sch-val', { hasText: '4k7' })).toBeVisible();

  // Undo all the way back, and redo.
  const undo = app.getByTitle('Undo (Ctrl+Z)');
  while (await undo.isEnabled()) await undo.click();
  await expect(app.locator('.sch-ref')).toHaveCount(0);
  const redo = app.getByTitle('Redo (Ctrl+Y)');
  while (await redo.isEnabled()) await redo.click();
  p = await project(app);
  expect(p.sheets[0].components.find((c) => c.ref === 'R1')!.value).toBe('4k7');

  // Deleting a part with the keyboard.
  await clickAt(app, r1.x, r1.y);
  await app.keyboard.press('Delete');
  await expect(app.locator('.sch-ref', { hasText: 'R1' })).toHaveCount(0);
});

test('lays out a board, notices a later change to the schematic, and exports it', async ({ app }) => {
  await demo(app);
  await tab(app, 'PCB');
  await expect(app.locator('.pill.warn', { hasText: 'to route' })).toBeVisible();
  await app.keyboard.press('Control+a');
  await app.getByRole('button', { name: 'Auto-layout' }).click();
  // The demo has some tracks already, so it asks before it starts over.
  await app.locator('.modal').getByRole('button', { name: 'Lay out' }).click();
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible({ timeout: 45_000 });
  await expect(app.locator('.checks-btn')).toHaveText(/No problems/);

  // Fabrication: everything green, and the zip holds what a manufacturer needs.
  await tab(app, 'Fabrication');
  await expect(app.locator('.ready-row.bad')).toHaveCount(0);
  await expect(app.locator('.ready-row.ok', { hasText: 'Board matches the schematic' })).toBeVisible();
  const all = app.getByRole('button', { name: /Download all/ });
  await expect(all).toBeEnabled({ timeout: 20_000 });
  const [zip] = await Promise.all([app.waitForEvent('download'), all.click()]);
  const files = unzipSync(new Uint8Array(readFileSync(await zip.path())));
  const names = Object.keys(files).join('\n');
  for (const ext of ['.gtl', '.gbl', '.gts', '.gto', '.drl', '.csv']) expect(names).toContain(ext);
  expect(strFromU8(files[Object.keys(files).find((n) => n.endsWith('.gtl'))!])).toMatch(/%FSLAX46Y46\*%[\s\S]*M02\*/);

  // Now the schematic changes: the board in the factory files would be the old circuit.
  await tab(app, 'Schematic');
  const p = await project(app);
  const r = p.sheets[0].components.find((c) => /^R\d/.test(c.ref))!;
  await clickAt(app, r.x, r.y);
  await app.keyboard.press('Delete');
  await tab(app, 'Fabrication');
  await expect(app.locator('.ready-row.bad', { hasText: 'Board matches the schematic' })).toBeVisible();
  await tab(app, 'PCB');
  await panel(app, 'Checks');
  await expect(app.locator('.check-row.error', { hasText: `${r.ref} is on the board but no longer on the schematic` })).toBeVisible();
  await app.getByRole('button', { name: 'Update from schematic' }).first().click();
  await expect(app.locator('.check-row', { hasText: 'Update from schematic' })).toHaveCount(0);
});

test('drags a part on the board, and the autorouter finishes the rest', async ({ app }) => {
  await demo(app);
  await tab(app, 'PCB');
  let p = await project(app);
  const c = p.board.components.find((k) => /^[RC]\d/.test(k.ref))!;
  await dragTo(app, [c.x, c.y], [c.x + 3, c.y + 2]);
  p = await project(app);
  const moved = p.board.components.find((k) => k.id === c.id)!;
  expect(Math.hypot(moved.x - c.x - 3, moved.y - c.y - 2)).toBeLessThan(0.6);
  await app.keyboard.press('Control+z');
  expect((await project(app)).board.components.find((k) => k.id === c.id)).toMatchObject({ x: c.x, y: c.y });
  await app.getByRole('button', { name: 'Autoroute' }).click();
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible({ timeout: 45_000 });
});

test('tracks follow a part that is dragged, turned or placed by numbers, and one undo takes it all back', async ({ app }) => {
  await demo(app);
  await tab(app, 'PCB');
  await app.getByRole('button', { name: 'Autoroute' }).click();
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible({ timeout: 45_000 });
  const start = (await project(app)).board;
  const c = start.components.find((k) => /^R\d/.test(k.ref))!;
  const back = async () => {
    await app.keyboard.press('Control+z');
    expect((await project(app)).board).toEqual(start);
  };
  await dragTo(app, [c.x, c.y], [c.x + 1, c.y + 0.5]);
  expect((await project(app)).board.components.find((k) => k.id === c.id)!.x).toBeCloseTo(c.x + 1, 2);
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible();
  await back();

  // Half a turn swaps its pads: the tracks have to cross, which the autorouter settles in the same step.
  await clickAt(app, c.x, c.y);
  await app.keyboard.press('r');
  await app.keyboard.press('r');
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible({ timeout: 15_000 });
  await app.keyboard.press('Control+z');
  await back();

  await panel(app, 'Properties');
  const x = app.locator('.field', { hasText: 'X' }).locator('input').first();
  await x.fill(String(c.x + 0.5));
  await x.press('Enter');
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible();
  await app.locator('svg.canvas').focus().catch(() => {});
  await app.getByTitle('Undo (Ctrl+Z)').click();

  // Switched off, the tracks stay behind.
  await app.getByTitle(/^Tracks follow the parts/).click();
  await dragTo(app, [c.x, c.y], [c.x + 3, c.y + 2]);
  await expect(app.locator('.pill.warn', { hasText: 'to route' })).toBeVisible();
  expect((await project(app)).board.tracks).toEqual(start.tracks);
});

test('shows the board in 3D and exports a STEP file', async ({ app }) => {
  await demo(app);
  await tab(app, '3D');
  const canvas = app.locator('canvas');
  await expect(canvas).toBeVisible();
  // Something is drawn: the picture has more than a handful of colours.
  await expect.poll(async () => new Set((await canvas.screenshot()).toString('latin1')).size).toBeGreaterThan(200);
  const [file] = await Promise.all([app.waitForEvent('download', { timeout: 30_000 }), app.getByRole('button', { name: 'STEP' }).click()]);
  expect(readFileSync(await file.path(), 'utf8').slice(0, 13)).toBe('ISO-10303-21;');
});

test('arranges and wires a sheet at the press of a button, and undoes it in one step', async ({ app }) => {
  await demo(app);
  const before = await project(app);
  const spots = (p: typeof before) => p.sheets[0].components.filter((c) => !c.ref.startsWith('#')).map((c) => `${c.ref} ${c.x},${c.y}`);
  // Every pin has its own name tag at first.
  await expect(app.locator('.sch-label', { hasText: 'TIMING' })).toHaveCount(4);
  await app.getByRole('button', { name: 'Arrange and wire' }).click();
  await expect(app.locator('.toast.ok', { hasText: 'Arranged and wired 9 parts' })).toBeVisible();
  await expect(app.locator('.sch-label', { hasText: 'TIMING' })).toHaveCount(1);
  await expect(app.locator('.checks-btn')).toHaveText(/No problems/);
  expect(spots(await project(app))).not.toEqual(spots(before));
  // The board knows nothing of it: same parts, same connections.
  expect((await project(app)).board).toEqual(before.board);
  await app.getByTitle('Undo (Ctrl+Z)').click();
  expect(spots(await project(app))).toEqual(spots(before));
  await expect(app.locator('.sch-label', { hasText: 'TIMING' })).toHaveCount(4);
});

test('opens every view and panel with an empty project', async ({ app }) => {
  for (const v of ['PCB', '3D', 'Fabrication', 'Schematic'] as const) {
    await tab(app, v);
    for (const q of ['Checks', 'Parts', 'Assistant', 'Properties'] as const) await panel(app, q);
    await app.waitForTimeout(150);
  }
  await menu(app, 'Projects');
  await expect(app.getByText('Nothing here yet')).toBeVisible();
});

test('prints the project or saves it as a PDF, after showing the pages', async ({ app }) => {
  await demo(app);
  await app.keyboard.press('Control+p');
  const box = app.getByRole('dialog', { name: 'Print or save as PDF' });
  await expect(box.locator('.print-view .row')).toContainText('Page 1 of 3');
  await expect(box.locator('.print-page text', { hasText: 'NE555' }).first()).toBeVisible();
  await box.getByRole('button', { name: 'Next' }).click();
  await expect(box.locator('.print-page text', { hasText: 'seen from above' })).toBeVisible();
  await box.getByLabel('Parts list').uncheck();
  await expect(box.locator('.print-view .row')).toContainText('Page 1 of 2');
  const [file] = await Promise.all([app.waitForEvent('download'), box.getByRole('button', { name: 'Save as PDF' }).click()]);
  expect(file.suggestedFilename()).toBe('555_LED_blinker.pdf');
  expect(readFileSync(await file.path(), 'latin1')).toMatch(/^%PDF-1\.4[\s\S]*\/Count 2[\s\S]*%%EOF\n$/);
  for (const l of ['Schematic', 'Board with the parts on it']) await box.getByLabel(l).uncheck();
  await expect(box.getByText('There is nothing to print yet.')).toBeVisible();
  await expect(box.getByRole('button', { name: 'Save as PDF' })).toBeDisabled();
  await app.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
});

test('draws an area without copper, and shows what a supply does to a regulator', async ({ app }) => {
  await demo(app);
  await tab(app, 'PCB');
  await app.getByTitle(/^Draw copper pour/).click();
  for (const [x, y] of [[2, 2], [10, 2], [10, 8], [2, 8]]) await clickAt(app, x, y);
  await app.keyboard.press('Enter');
  await app.locator('.modal .chip', { hasText: 'No copper here' }).click();
  await expect(app.locator('.pcb-keepout')).toHaveCount(1);
  await panel(app, 'Properties');
  await expect(app.getByText('Copper-free area')).toBeVisible();
  expect((await project(app)).board.zones.at(-1)).toMatchObject({ keepout: true, net: '' });
  await app.getByRole('button', { name: 'Delete area' }).click();
  await expect(app.locator('.pcb-keepout')).toHaveCount(0);

  await app.getByRole('button', { name: 'Autoroute' }).click();
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible({ timeout: 45_000 });
  // With nothing selected the panel lists the supplies; a current changes the width of new tracks.
  const row = app.locator('.net-table');
  await expect(row).toContainText('+5V');
  const amps = row.locator('input').first();
  await amps.fill('3');
  await amps.press('Enter');
  expect((await project(app)).board.rules.netCurrents).toEqual({ '+5V': 3 });
  await expect(row.locator('input').nth(1)).not.toHaveValue('0.25');
  await panel(app, 'Checks');
  await expect(app.locator('.check-row.warning', { hasText: '+5V carries up to 3 A' })).toBeVisible();
});
