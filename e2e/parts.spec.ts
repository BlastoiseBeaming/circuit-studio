// Making a part that no library has, from a list of pins and the dimensions in a datasheet.
import { clickAt, demo, expect, menu, panel, project, saved, tab, test } from './app';

const field = (page: import('@playwright/test').Page, label: string) => page.getByRole('dialog', { name: 'Part editor' }).locator('.field', { hasText: new RegExp(`^${label}`) });
const fill = async (page: import('@playwright/test').Page, label: string, value: string) => {
  const input = field(page, label).locator('input').first();
  await input.fill(value);
  await input.press('Enter');
};

test('makes a part, places it, puts it on the board, and changes it later', async ({ app }, info) => {
  await app.getByRole('button', { name: 'New part' }).click();
  const box = app.getByRole('dialog', { name: 'Part editor' });
  await expect(box.getByText('Give the part a name.')).toBeVisible();
  await expect(box.getByRole('button', { name: 'Save and place' })).toBeDisabled();
  await fill(app, 'Name', 'TPS99');
  await box.getByLabel('List of pins').fill('1 VIN\n2 GND\n3 EN\n4 FB\n5 PG\n6 SW');
  await box.getByRole('button', { name: 'Use this list' }).click();
  await expect(box.locator('.part-view .sch-pin-name')).toHaveCount(6);
  await app.screenshot({ path: info.outputPath('pins.png') });

  await box.getByRole('button', { name: /^Footprint/ }).click();
  await expect(field(app, 'Pins in all').locator('input')).toHaveValue('6');
  await fill(app, 'Pitch', '0.95');
  await fill(app, 'Row to row', '2.6');
  await fill(app, 'Pad length', '1.1');
  await fill(app, 'Pad width', '0.6');
  await box.getByRole('button', { name: 'Make the pads' }).click();
  await expect(box.locator('.part-table tbody tr')).toHaveCount(6);
  await expect(box.getByText('Nothing is missing.')).toBeVisible();

  // Pads can be dragged, nudged and measured.
  const pads = box.locator('.pad-canvas .pcb-pad');
  const at = async (i: number) => {
    const b = (await pads.nth(i).boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const a = await at(0), b = await at(2);
  const px = (b.y - a.y) / 1.9;
  await app.mouse.move(a.x, a.y);
  await app.mouse.down();
  await app.mouse.move(a.x - px * 0.3, a.y, { steps: 4 });
  await app.mouse.up();
  await expect(box.locator('.part-table tbody tr').first().locator('input').nth(1)).toHaveValue('-1.6');
  await app.keyboard.press('ArrowRight');
  await expect(box.locator('.part-table tbody tr').first().locator('input').nth(1)).toHaveValue('-1.55');
  await app.keyboard.press('Control+z');
  await app.keyboard.press('Control+z');
  await expect(box.locator('.part-table tbody tr').first().locator('input').nth(1)).toHaveValue('-1.3');
  await app.mouse.click(a.x, a.y);
  await app.keyboard.down('Shift');
  await app.mouse.click(b.x, b.y);
  await app.keyboard.up('Shift');
  await expect(box.getByText('0.000 mm across, 1.900 mm down')).toBeVisible();
  await app.screenshot({ path: info.outputPath('footprint.png') });

  await box.getByRole('button', { name: 'Save and place' }).click();
  await clickAt(app, 100, 70);
  await app.keyboard.press('Escape');
  await app.keyboard.press('Escape');
  let p = await project(app);
  expect(p.sheets[0].components).toMatchObject([{ ref: 'U1', value: 'TPS99', symbolId: 'own:TPS99', footprintId: 'own:TPS99' }]);
  await expect(app.locator('.lib-item', { hasText: 'TPS99' })).toBeVisible();
  await tab(app, 'PCB');
  await app.getByRole('button', { name: 'Update from schematic' }).first().click();
  await expect(app.locator('svg.canvas .pcb-pad')).toHaveCount(6);

  // Changing it on the shelf changes the one that is placed.
  await tab(app, 'Schematic');
  await app.getByTitle('Edit TPS99').click();
  await box.getByRole('button', { name: 'Add pin' }).click();
  await expect(box.getByText('Pin 7 has no pad')).toBeVisible();
  await box.getByTitle('Delete pin 7').click();
  await box.getByTitle('Move pin 1 down').click();
  await box.getByRole('button', { name: 'Save', exact: true }).click();
  p = await project(app);
  expect(p.symbols['own:TPS99'].pins.map((k) => k.number)[0]).not.toBe('1');

  // It is there for the next project, also after a reload.
  await saved(app);
  await app.reload();
  await menu(app, 'New project');
  await expect(app.locator('.lib-item', { hasText: 'TPS99' })).toBeVisible();
  await app.getByTitle('Delete TPS99').click();
  await app.locator('.modal .btn.danger').click();
  await expect(app.locator('.lib-item', { hasText: 'TPS99' })).toHaveCount(0);
  // And it can be brought back from the copies.
  await menu(app, 'Backups');
  const copies = app.getByRole('dialog', { name: 'Backup copies' });
  await expect(copies.locator('select option', { hasText: 'My parts' })).toHaveCount(1);
});

test('makes an own version of a placed part without touching the circuit', async ({ app }) => {
  await demo(app);
  const before = await project(app);
  const u = before.sheets[0].components.find((c) => c.ref === 'U1')!;
  await clickAt(app, u.x, u.y);
  await panel(app, 'Properties');
  await app.getByRole('button', { name: 'Make my own version' }).click();
  const box = app.getByRole('dialog', { name: 'Part editor' });
  await fill(app, 'Name', 'My 555');
  await box.getByTitle('Move pin 1 up').click();
  await box.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(app.locator('.sch-ref', { hasText: 'U1' })).toBeVisible();
  const p = await project(app);
  expect(p.sheets[0].components.find((c) => c.ref === 'U1')).toMatchObject({ symbolId: 'own:My_555', footprintId: 'own:My_555', value: 'NE555' });
  await expect(app.locator('.checks-btn')).toHaveText(/No problems/);
  // The board notices no difference in the connections.
  await tab(app, 'PCB');
  await app.getByRole('button', { name: 'Update from schematic' }).first().click();
  const nets = (q: typeof p) => q.board.components.map((c) => [c.ref, c.padNets]);
  expect(nets(await project(app))).toEqual(nets(before));
});

// The supplier's library asks to be named wherever its drawings are shown.
test('names the library that imported part drawings come from', async ({ app }) => {
  const NAME = 'JLCEDA/EasyEDA Official Library';
  const linked = async (where: import('@playwright/test').Locator) => {
    await expect(where).toContainText(NAME);
    for (const url of ['https://easyeda.com', 'https://lceda.cn/']) await expect(where.locator(`a[href="${url}"]`)).toBeVisible();
  };
  await panel(app, 'Parts');
  await linked(app.locator('.parts-foot'));

  // A part whose drawings came from there says so when it is selected, on the sheet and on the board.
  await demo(app);
  await panel(app, 'Properties');
  const u = (await project(app)).sheets[0].components.find((c) => c.ref === 'U1')!;
  await clickAt(app, u.x, u.y);
  await expect(app.getByRole('button', { name: 'Make my own version' })).toBeVisible();
  await expect(app.locator('.props .library-credit')).toHaveCount(0);
  await app.evaluate(({ symbolId, footprintId }) => {
    const { doc } = (window as unknown as { __circuit: { doc: { update(fn: (d: import('../src/core/types').Project) => void): void } } }).__circuit;
    doc.update((d) => {
      d.symbols[symbolId].source = 'easyeda';
      d.footprints[footprintId].source = 'easyeda';
    });
  }, { symbolId: u.symbolId, footprintId: u.footprintId! });
  await linked(app.locator('.props .library-credit'));
  await expect(app.locator('.props .library-credit')).toContainText('Symbol and footprint:');
  await tab(app, 'PCB');
  const b = (await project(app)).board.components.find((c) => c.ref === 'U1')!;
  await clickAt(app, b.x, b.y);
  await linked(app.locator('.props .library-credit'));
  await expect(app.locator('.props .library-credit')).toContainText('Footprint:');
});
