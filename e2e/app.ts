// What the screen tests share: a page that fails the test on any error the app
// logs or any request that leaves this computer, and a few ways to find things.
import { expect, test as base, type Page } from '@playwright/test';
import type { Project } from '../src/core/types';

interface Hook { doc: { get(): Project; canUndo(): boolean } ; ui: { get(): Record<string, unknown> } }

export const test = base.extend<{ app: Page; errors: string[] }>({
  errors: async ({}, use) => {
    const errors: string[] = [];
    await use(errors);
    expect(errors, 'errors in the page').toEqual([]);
  },
  app: async ({ page, errors }, use) => {
    await prepare(page, errors);
    await page.goto('/');
    await expect(page.locator('svg.canvas')).toBeVisible();
    await use(page);
  },
});
export { expect };

/** Watch a page for errors and keep it off the internet. */
export async function prepare(page: Page, errors: string[]): Promise<void> {
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => {
    // Requests answered with an error on purpose are logged by the browser itself.
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text());
  });
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, (r) => {
    errors.push(`request to ${new URL(r.request().url()).host}`);
    return r.abort();
  });
  // The supplier proxy is on this server but would fetch from outside.
  await page.route('**/api/fetch?**', (r) => r.fulfill({ status: 503, json: { error: 'offline' } }));
}

export const project = (page: Page): Promise<Project> => page.evaluate(() => (window as unknown as { __circuit: Hook }).__circuit.doc.get());

/** Screen position of a point given in millimetres on the sheet or board. */
export async function at(page: Page, x: number, y: number): Promise<{ x: number; y: number }> {
  return page.locator('svg.canvas').evaluate((svg, p) => {
    const g = [...svg.children].find((e) => e.tagName === 'g' && /scale/.test(e.getAttribute('transform') ?? ''))!;
    const [tx, ty, k] = g.getAttribute('transform')!.match(/-?[\d.]+(e-?\d+)?/g)!.map(Number);
    const r = svg.getBoundingClientRect();
    return { x: r.left + tx + p.x * k, y: r.top + ty + p.y * k };
  }, { x, y });
}

/** One click. Two on the same spot within 0.45 s would be a double-click, so this leaves time between them. */
export async function clickAt(page: Page, x: number, y: number): Promise<void> {
  await page.waitForTimeout(480);
  const p = await at(page, x, y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
}

export async function dragTo(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const a = await at(page, ...from), b = await at(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
}

export async function menu(page: Page, item: string | RegExp): Promise<void> {
  await page.getByRole('button', { name: 'File', exact: true }).click();
  await page.locator('.menu-item').filter({ hasText: item }).click();
}

/** Go to a view and wait until it is there: all but the first are loaded on demand. */
export async function tab(page: Page, name: 'Schematic' | 'Simulation' | 'PCB' | '3D' | 'Fabrication'): Promise<void> {
  await page.locator('nav.views button', { hasText: name }).click();
  await expect(page.locator({ Schematic: '.editor svg.canvas.sch', Simulation: '.sim svg.canvas.sch', PCB: 'svg.canvas.pcb', '3D': 'main canvas', Fabrication: '.page-head' }[name]).first()).toBeVisible();
  // The editors fit their content to the window a moment after they appear; positions are only good after that.
  await page.evaluate(() => new Promise((r) => setTimeout(r, 120)));
}
export async function panel(page: Page, name: 'Properties' | 'Checks' | 'Parts' | 'Assistant' | 'Results'): Promise<void> {
  await page.locator('.panel-tab', { hasText: name }).click();
  await expect(page.locator({ Properties: '.props', Checks: '.check-summary', Parts: '.parts', Assistant: '.chat', Results: '.props' }[name]).first()).toBeVisible();
}
export const saved = (page: Page) => expect(page.locator('[data-save="saved"]')).toBeVisible();

export async function demo(page: Page): Promise<void> {
  await menu(page, 'Load demo');
  await expect(page.locator('.project-name')).toHaveText(/555/);
}
