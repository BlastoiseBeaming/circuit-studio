// From an empty sheet to fabrication files, with the mouse and the keyboard.
import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { clickAt, demo, dragTo, expect, menu, panel, project, tab, test } from './app';
import { copperItems } from '../src/core/board';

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
  // Connections still to route are work left to do, counted by themselves: they are not errors.
  const open = Number((await app.locator('.pill.warn').textContent())!.match(/^(\d+) connections? to route$/)![1]);
  expect(open).toBeGreaterThan(0);
  await expect(app.locator('.checks-btn')).toHaveText(`${open} to route`);
  await panel(app, 'Checks');
  await expect(app.locator('.check-summary')).toHaveText(`0 errors${open} to route0 warnings`);
  await expect(app.locator('.check-row.open')).toHaveCount(open);
  await expect(app.locator('.check-row.error')).toHaveCount(0);
  await panel(app, 'Properties');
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

test('routes by hand: a pour gives way behind the track, and a track that would touch another net is not placed unless told twice', async ({ app }) => {
  await demo(app);
  await tab(app, 'PCB');
  await app.getByRole('button', { name: 'Autoroute' }).click();
  await expect(app.locator('.pill.ok', { hasText: 'Fully routed' })).toBeVisible({ timeout: 45_000 });
  // Ground poured over the whole front.
  await app.getByTitle(/^Draw copper pour/).click();
  await app.getByRole('button', { name: 'Cover whole board' }).click();
  await app.locator('.modal .chip', { hasText: /^GND$/ }).click();
  const fill = app.locator('.pcb-zone-fill');
  // The fill is worked out in the background and comes a moment after the pour.
  await expect.poll(async () => (await fill.getAttribute('d'))?.length ?? 0).toBeGreaterThan(200);
  const before = await project(app);
  const filled = await fill.getAttribute('d');
  const layer = before.board.zones.at(-1)!.layer;

  // A track of one net on that layer, and a pad of another net on it to start from.
  const items = copperItems(before);
  const pad = items.find((it) => it.kind === 'pad' && it.layers.length === 1 && it.layers[0] === layer && it.net && it.net !== 'GND')!;
  const other = items.filter((it) => it.kind === 'track' && it.layers[0] === layer && it.net !== pad.net && it.net !== 'GND' && Math.hypot(it.x - pad.x, it.y - pad.y) > 3)
    .sort((a, b) => Math.hypot(a.x - pad.x, a.y - pad.y) - Math.hypot(b.x - pad.x, b.y - pad.y))[0];
  expect(pad && other, 'a pad and a track of another net on the poured layer').toBeTruthy();
  await app.keyboard.press('x');
  await clickAt(app, pad.x, pad.y);
  await expect(app.locator('.canvas-hint')).toContainText(`Routing ${pad.net} on ${layer}`);
  // Onto the middle of the other net's track: refused, and nothing is put down.
  await clickAt(app, other.x, other.y);
  await expect(app.locator('.toast', { hasText: 'Not placed: the track would' })).toBeVisible();
  await expect(app.locator('.canvas-hint')).toContainText('too close to another net here');
  expect((await project(app)).board.tracks).toEqual(before.board.tracks);
  // With Shift it is the person's own business.
  await app.keyboard.down('Shift');
  await clickAt(app, other.x, other.y);
  await app.keyboard.up('Shift');
  const after = await project(app);
  expect(after.board.tracks.length).toBeGreaterThan(before.board.tracks.length);
  expect(after.board.tracks.at(-1)).toMatchObject({ net: pad.net, layer });
  await app.keyboard.press('Escape');
  // The pour has made room for the new track, without anybody asking; and the check has seen what was done.
  await expect.poll(() => fill.getAttribute('d')).not.toBe(filled);
  await panel(app, 'Checks');
  await expect(app.locator('.check-row.error').first()).toBeVisible();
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

test('puts a frame round a section: it follows its parts, moves them when it is dragged, and is printed', async ({ app }) => {
  const place = async (name: string, x: number, y: number) => {
    await app.locator('.lib-item', { hasText: name }).first().click();
    await clickAt(app, x, y);
    await app.keyboard.press('Escape');
    await app.keyboard.press('Escape');
  };
  await place('Resistor', 60, 50);
  await place('Capacitor', 80, 50);
  await place('Inductor', 150, 50);
  const spots = (p: Awaited<ReturnType<typeof project>>) => Object.fromEntries(p.sheets[0].components.map((c) => [c.ref, [c.x, c.y]]));
  const start = spots(await project(app));

  // The frame tool: drag a box round the first two parts, say what they are.
  await app.getByTitle('Frame round a section (B)').click();
  await dragTo(app, [50, 38], [92, 62]);
  const ask = app.locator('.modal', { hasText: 'What are these 2 parts?' });
  await ask.locator('input').fill('Filter');
  await app.keyboard.press('Enter');
  const title = app.locator('.sch-frame-title', { hasText: 'Filter' });
  await expect(title).toBeVisible();
  let p = await project(app);
  expect(p.sheets[0].frames).toHaveLength(1);
  const refs = (q: typeof p) => q.sheets[0].frames[0].parts!.map((i) => q.sheets[0].components.find((c) => c.id === i)!.ref).sort();
  expect(refs(p)).toEqual(['C1', 'R1']);

  // It is selected, and the panel takes what the section does.
  await panel(app, 'Properties');
  await expect(app.locator('.props-head')).toHaveText('Frame');
  await expect(app.locator('.props .mono', { hasText: 'R1, C1' })).toBeVisible();
  const does = app.locator('.props textarea');
  await does.fill('Keeps the noise out.');
  await does.blur();
  await expect(app.locator('.sch-frame-note', { hasText: 'Keeps the noise out.' })).toBeVisible();

  // Dragged by its title, the frame takes its parts along; the part outside it stays.
  const where = async () => ({ x: Number(await title.getAttribute('x')), y: Number(await title.getAttribute('y')) });
  const t = await where();
  await dragTo(app, [t.x + 2, t.y - 0.8], [t.x + 2 + 25.4, t.y - 0.8 + 12.7]);
  p = await project(app);
  expect(spots(p).R1).toEqual([start.R1[0] + 25.4, start.R1[1] + 12.7]);
  expect(spots(p).C1).toEqual([start.C1[0] + 25.4, start.C1[1] + 12.7]);
  expect(spots(p).L1).toEqual(start.L1);
  expect((await where()).x).toBeCloseTo(t.x + 25.4, 3);

  // A part that is dragged by itself: the frame stretches after it.
  const width = async () => Number(await app.locator('.sch-frame rect').getAttribute('width'));
  const before = await width();
  await dragTo(app, [spots(p).C1[0], spots(p).C1[1]], [spots(p).C1[0] + 20.32, spots(p).C1[1]]);
  expect(await width()).toBeCloseTo(before + 20.32, 2);

  // A part's own properties say which frame it is in, and take it out.
  p = await project(app);
  await clickAt(app, spots(p).R1[0], spots(p).R1[1]);
  const frame = app.locator('.field', { hasText: 'Frame' }).locator('select');
  await expect(frame.locator('option:checked')).toHaveText('Filter');
  await frame.selectOption({ label: '(none)' });
  expect(refs(await project(app))).toEqual(['C1']);
  await app.getByTitle('Undo (Ctrl+Z)').click();
  expect(refs(await project(app))).toEqual(['C1', 'R1']);

  // On the printed page too.
  await app.keyboard.press('Control+p');
  const box = app.getByRole('dialog', { name: 'Print or save as PDF' });
  await expect(box.locator('.print-page text', { hasText: 'Filter' }).first()).toBeVisible();
  await expect(box.locator('.print-page text', { hasText: 'Keeps the noise out.' })).toBeVisible();
  await app.keyboard.press('Escape');

  // Deleting the frame leaves the parts; it is still there after the program was closed and opened, until then.
  await app.reload();
  await expect(app.locator('.sch-frame-title', { hasText: 'Filter' })).toBeVisible();
  const again = await where();
  await clickAt(app, again.x + 2, again.y - 0.8);
  await app.keyboard.press('Delete');
  await expect(app.locator('.sch-frame')).toHaveCount(0);
  p = await project(app);
  expect(p.sheets[0].frames).toEqual([]);
  expect(Object.keys(spots(p)).sort()).toEqual(['C1', 'L1', 'R1']);

  // With parts selected, B frames them at once.
  await clickAt(app, spots(p).R1[0], spots(p).R1[1]);
  await app.keyboard.down('Shift');
  await clickAt(app, spots(p).C1[0], spots(p).C1[1]);
  await app.keyboard.up('Shift');
  await app.keyboard.press('b');
  await app.locator('.modal', { hasText: 'What are these 2 parts?' }).locator('input').fill('Pair');
  await app.keyboard.press('Enter');
  await expect(app.locator('.sch-frame-title', { hasText: 'Pair' })).toBeVisible();
  expect(refs(await project(app))).toEqual(['C1', 'R1']);

  // A new part put down inside the frame belongs to it; one put down outside does not.
  const mid = [(spots(p).R1[0] + spots(p).C1[0]) / 2, spots(p).R1[1]];
  await place('Resistor', Math.round(mid[0] / 1.27) * 1.27, Math.round(mid[1] / 1.27) * 1.27);
  await place('Resistor', 150, 90);
  expect(refs(await project(app))).toEqual(['C1', 'R1', 'R2']);

  // Copied by its frame, the whole section comes again with a frame of its own.
  const head = app.locator('.sch-frame-title', { hasText: 'Pair' });
  await clickAt(app, Number(await head.getAttribute('x')) + 2, Number(await head.getAttribute('y')) - 0.8);
  await app.mouse.move(700, 600);
  await app.keyboard.press('Control+d');
  p = await project(app);
  expect(p.sheets[0].frames.map((f) => [f.title, f.parts!.length])).toEqual([['Pair', 3], ['Pair', 3]]);
  expect(new Set(p.sheets[0].frames.flatMap((f) => f.parts!)).size).toBe(6);
  expect(p.sheets[0].components.map((c) => c.ref).sort()).toEqual(['C1', 'C2', 'L1', 'R1', 'R2', 'R3', 'R4', 'R5']);

  // A box drawn round nothing is a plain box: it stays where it is, and is moved by its line.
  await app.keyboard.press('Escape');
  await app.getByTitle('Frame round a section (B)').click();
  await dragTo(app, [105, 82], [135, 102]);
  await app.locator('.modal', { hasText: 'What is this section?' }).locator('input').fill('Notes');
  await app.keyboard.press('Enter');
  p = await project(app);
  const notes = p.sheets[0].frames.find((f) => f.title === 'Notes')!;
  expect(notes.parts).toBeUndefined();
  // On the grid, like everything drawn by hand: 23 and 16 steps of 1.27 mm are nearest to 30 by 20.
  expect([notes.x, notes.y, notes.w, notes.h].map((v) => Math.round(v * 100) / 100)).toEqual([105.41, 82.55, 29.21, 19.05]);
  await dragTo(app, [notes.x, notes.y + 10], [notes.x + 12.7, notes.y + 10 + 6.35]);
  const moved = (await project(app)).sheets[0].frames.find((f) => f.title === 'Notes')!;
  expect([moved.x - notes.x, moved.y - notes.y].map((v) => Math.round(v * 100) / 100)).toEqual([12.7, 6.35]);
  expect((await project(app)).sheets[0].components.map((c) => [c.x, c.y])).toEqual(p.sheets[0].components.map((c) => [c.x, c.y]));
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
  const warning = app.locator('.check-row.warning', { hasText: '+5V: up to 3 A go through' });
  await expect(warning).toHaveCount(1);
  await expect(warning).toContainText('is good for about');

  // A warning that was looked into is set aside with the reason, and no longer counted.
  const warnings = async (): Promise<number> => Number((await app.locator('.check-summary').textContent())!.match(/(\d+) warnings?/)![1]);
  const before = await warnings();
  await app.locator('.check-item', { has: warning }).getByRole('button', { name: 'Accept' }).click();
  const why = app.getByLabel('Why this warning is fine here');
  await why.fill('only a test load');
  await why.press('Enter');
  await expect(warning).toHaveCount(0);
  await expect(app.locator('.check-summary')).toContainText('1 accepted');
  expect(await warnings()).toBe(before - 1);
  // The count at the top of the window leaves it out too.
  await expect(app.locator('.checks-btn')).toHaveText(before - 1 ? `${before - 1} warning${before - 1 === 1 ? '' : 's'}` : 'No problems');
  expect((await project(app)).board.accepted).toEqual([{ key: expect.stringMatching(/^track-current\|/), note: 'only a test load' }]);
  await app.locator('.check-accepted summary').click();
  await expect(app.locator('.check-row.accepted')).toContainText('+5V: up to 3 A go through');
  await expect(app.locator('.check-row.accepted')).toContainText('Accepted: only a test load');
  // And counts again when asked.
  await app.getByRole('button', { name: 'Count again' }).click();
  await expect(warning).toHaveCount(1);
  await expect(app.locator('.check-accepted')).toHaveCount(0);
  expect((await project(app)).board.accepted).toBeUndefined();
  expect(await warnings()).toBe(before);
});

test('says what a pin is for, and what copper the board is ordered with', async ({ app }) => {
  await demo(app);
  // The pins of a selected part each say what they are for on a supply line.
  const chip = (await project(app)).sheets[0].components.find((c) => c.ref === 'U1')!;
  await app.evaluate((id) => (window as unknown as { __circuit: { ui: { patch(p: { selection: string[] }): void } } }).__circuit.ui.patch({ selection: [id] }), chip.id);
  await panel(app, 'Properties');
  const use = app.locator('.pin-row.with-use').first().locator('select');
  await expect(use).toHaveValue('');
  await use.selectOption('sense');
  const marks = async () => (await project(app)).sheets[0].components.find((c) => c.ref === 'U1')!.pinUse;
  expect(Object.values((await marks())!)).toEqual(['sense']);
  await use.selectOption('power');
  expect(Object.values((await marks())!)).toEqual(['power']);
  await use.selectOption('');
  expect(await marks()).toBeUndefined();

  // The board says what its copper is: outside always, inside when there is an inside.
  await tab(app, 'PCB');
  await app.evaluate(() => (window as unknown as { __circuit: { ui: { patch(p: { selection: string[] }): void } } }).__circuit.ui.patch({ selection: [] }));
  await panel(app, 'Properties');
  const field = (label: string) => app.locator('label.field', { hasText: label });
  await expect(field('Copper outside').locator('input')).toHaveValue('1');
  await expect(field('Copper inside')).toHaveCount(0);
  await field('Copper outside').locator('input').fill('2');
  await field('Copper outside').locator('input').press('Enter');
  expect((await project(app)).board.rules.copperOz).toBe(2);
  await field('Copper layers').locator('select').selectOption('4');
  await expect(field('Copper inside').locator('input')).toHaveValue('0.5');
  await field('Copper inside').locator('input').fill('1');
  await field('Copper inside').locator('input').press('Enter');
  expect((await project(app)).board.rules).toMatchObject({ copperOz: 2, innerCopperOz: 1 });
});
