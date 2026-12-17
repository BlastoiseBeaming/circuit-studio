// Nothing that was made may get lost: opening, reloading, a second tab, a full disk.
import { writeFileSync } from 'node:fs';
import { demo, expect, menu, prepare, project, saved, tab, test } from './app';

const rename = async (page: import('@playwright/test').Page, name: string) => {
  const input = page.locator('.field', { hasText: 'Name' }).locator('input').first();
  await input.fill(name);
  await input.press('Enter');
};

test('keeps the open project when a file is opened, and brings it back from the list', async ({ app }, info) => {
  await demo(app);
  await rename(app, 'My lamp');
  await saved(app);
  const file = info.outputPath('other.circuit.json');
  const other = { ...(await project(app)), name: 'From a file', sheets: [{ ...(await project(app)).sheets[0], wires: [] }] };
  writeFileSync(file, JSON.stringify(other));
  const [chooser] = await Promise.all([app.waitForEvent('filechooser'), menu(app, 'Open file')]);
  await chooser.setFiles(file);
  await expect(app.locator('.project-name')).toHaveText('From a file');
  await expect(app.locator('.toast', { hasText: '"My lamp" is kept under File > Projects' })).toBeVisible();

  await menu(app, 'Projects');
  const row = app.locator('.project-row', { hasText: 'My lamp' });
  await expect(app.locator('.project-row')).toHaveCount(2);
  await expect(app.locator('.project-row.here')).toContainText('From a file');
  await row.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(app.locator('.project-name')).toHaveText('My lamp');
  expect((await project(app)).sheets[0].wires.length).toBeGreaterThan(0);

  // Deleting asks first.
  await menu(app, 'Projects');
  const del = app.getByTitle('Delete From a file');
  await del.click();
  await app.locator('.modal', { hasText: 'cannot be undone' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(app.locator('.project-row')).toHaveCount(2);
  await del.click();
  await app.locator('.modal .btn.danger').click();
  await expect(app.locator('.project-row')).toHaveCount(1);
});

test('refuses a file that is not a project and leaves the open one alone', async ({ app }, info) => {
  await demo(app);
  const file = info.outputPath('bad.json');
  writeFileSync(file, '{"hello":1}');
  const [chooser] = await Promise.all([app.waitForEvent('filechooser'), menu(app, 'Open file')]);
  await chooser.setFiles(file);
  await expect(app.locator('.toast.error')).toContainText('Could not open that file');
  await expect(app.locator('.project-name')).toHaveText(/555/);
});

test('survives a reload, even one that comes right after a change', async ({ app }) => {
  await demo(app);
  await rename(app, 'Before the reload');
  // No waiting for the save: the page goes away at once.
  await app.reload();
  await expect(app.locator('.project-name')).toHaveText('Before the reload');
  await expect(app.locator('.sch-comp').first()).toBeVisible();
});

test('gives a second tab a project of its own', async ({ app, context, errors }) => {
  await demo(app);
  await rename(app, 'In tab one');
  await saved(app);
  const two = await context.newPage();
  await prepare(two, errors);
  await two.goto('/');
  await expect(two.locator('.toast', { hasText: '"In tab one" is open in another tab' })).toBeVisible();
  await expect(two.locator('.project-name')).toHaveText('Untitled');
  await rename(two, 'In tab two');
  await saved(two);
  await rename(app, 'Still tab one');
  await saved(app);
  await menu(two, 'Projects');
  await expect(two.locator('.project-row')).toHaveCount(2);
  const other = two.locator('.project-row', { hasText: 'Still tab one' });
  await expect(other).toContainText('Open in another tab');
  await expect(other.getByRole('button', { name: 'Open', exact: true })).toBeDisabled();
  // Closing the first tab frees its project.
  await app.close();
  await two.getByRole('button', { name: 'Close' }).click();
  await menu(two, 'Projects');
  await other.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(two.locator('.project-name')).toHaveText('Still tab one');
});

test('says loudly that saving fails, and asks before that work is left behind', async ({ app }) => {
  await app.evaluate(() => {
    IDBObjectStore.prototype.put = () => { throw new DOMException('full', 'QuotaExceededError'); };
  });
  await menu(app, 'Load demo');
  const alert = app.getByRole('alert');
  await expect(alert).toContainText('Not saved: the browser storage is full');
  const [file] = await Promise.all([app.waitForEvent('download'), alert.getByRole('button', { name: 'Save to file' }).click()]);
  expect(file.suggestedFilename()).toMatch(/\.circuit\.json$/);
  await menu(app, 'New project');
  const ask = app.locator('.modal', { hasText: 'This project is not saved' });
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(app.locator('.project-name')).toHaveText(/555/);
  await menu(app, 'New project');
  await ask.getByRole('button', { name: 'Leave it' }).click();
  await expect(app.locator('.project-name')).toHaveText('Untitled');
});

test('takes over the project saved by the version before', async ({ app }) => {
  await demo(app);
  const old = { ...(await project(app)), name: 'Old autosave' };
  const page = app;
  await menu(page, 'New project');
  // Until it is there, the old tab's project could still be written down as the one to reopen.
  await expect(page.locator('.project-name')).toHaveText('Untitled');
  await page.evaluate((json) => {
    localStorage.setItem('circuit-studio.project', json);
    sessionStorage.clear();
  }, JSON.stringify(old));
  await page.reload();
  await expect(page.locator('.project-name')).toHaveText('Old autosave');
  expect(await page.evaluate(() => localStorage.getItem('circuit-studio.project'))).toBeNull();
  await tab(page, 'PCB');
  await expect(page.locator('svg.canvas')).toBeVisible();
});

test('keeps backup copies on disk, and opens one beside the project it came from', async ({ app }) => {
  await demo(app);
  await rename(app, 'Backed up lamp');
  await saved(app);
  await menu(app, 'Backups');
  const box = app.getByRole('dialog', { name: 'Backup copies' });
  await expect(box.locator('select option:checked')).toHaveText('Backed up lamp (open now)');
  await expect(box.locator('.path')).toContainText('ui-backups');
  await expect(box.locator('.project-row').first()).toContainText('Latest');

  // Delete everything, also from the browser: the file on disk still has it.
  const before = (await project(app)).sheets[0].components.length;
  await box.getByRole('button', { name: 'Close' }).click();
  await menu(app, 'New project');
  await menu(app, 'Projects');
  await app.getByTitle('Delete Backed up lamp').click();
  await expect(app.locator('.modal', { hasText: 'backup copies stay under File > Backups' })).toBeVisible();
  await app.locator('.modal .btn.danger').click();
  await app.getByRole('dialog', { name: 'Projects in this browser' }).getByRole('button', { name: 'Close' }).click();
  await menu(app, 'Backups');
  await box.locator('select').selectOption({ label: 'Backed up lamp' });
  await box.getByRole('button', { name: 'Open', exact: true }).first().click();
  await expect(app.locator('.project-name')).toHaveText(/^Backed up lamp \(.+\)$/);
  expect((await project(app)).sheets[0].components.length).toBe(before);
  await expect(app.locator('[data-backup="ok"]')).toContainText('backup at');
});

test('says so when no backup copy can be made, and goes on working', async ({ page, errors }) => {
  await prepare(page, errors);
  await page.route('**/api/backup**', (r) => r.fulfill({ status: 500, json: { error: 'the disk is full' } }));
  await page.goto('/');
  await demo(page);
  await saved(page);
  await expect(page.locator('[data-backup="failed"]')).toContainText('No backup copy: the disk is full');
});
