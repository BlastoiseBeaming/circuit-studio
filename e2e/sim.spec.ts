// Simulating a circuit: it runs by itself, shows curves and values, and follows what is changed.
import { readFileSync } from 'node:fs';
import type { Page, Route } from '@playwright/test';
import { clickAt, demo, expect, panel, project, tab, test } from './app';

const finding = (page: Page, text: RegExp) => page.locator('.sim-finding', { hasText: text });
const chips = (page: Page) => page.locator('.sim-chip');
const amount = async (page: Page, label: string, value: string) => {
  const input = page.getByLabel(label, { exact: true });
  await input.fill(value);
  await input.press('Enter');
};

test('simulates the demo by itself and shows what happens', async ({ app }, info) => {
  await demo(app);
  await tab(app, 'Simulation');
  // 1.44 / ((10k + 2 x 47k) x 10u) = 1.39 Hz.
  await expect(finding(app, /OUT swings between 30 mV and 3\.63 V at 1\.3\d Hz/)).toBeVisible({ timeout: 20_000 });
  await expect(finding(app, /D1 \(Red\) lights with 5\.\d+ mA while it is on/)).toBeVisible();
  await expect(chips(app)).toHaveText([/^OUT/, /^TIMING/, /^\+5V/]);
  await expect(app.locator('.plot')).toHaveCount(1);
  await expect(app.locator('.plot-line')).toHaveCount(3);
  await expect(app.locator('.sim-badge', { hasText: '5 V' }).first()).toBeVisible();
  expect(await app.locator('.sim-badge').count()).toBeGreaterThan(3);
  // Nothing was written into the project by looking.
  expect((await project(app)).sim).toBeUndefined();

  // Pointing at the curves reads every one of them at that moment, on the schematic too.
  const plot = (await app.locator('.plot svg').first().boundingBox())!;
  await app.mouse.move(plot.x + plot.width * 0.5, plot.y + plot.height * 0.5);
  await expect(app.locator('.plot-tip .plot-tip-row')).toHaveCount(3);
  await expect(app.locator('.plot-tip-at')).toHaveText(/^2\.\d+ s$/);
  await expect(chips(app).first().locator('strong')).toHaveText(/^(\d+(\.\d+)? m?V)$/);
  await expect(app.locator('.sim-sch .canvas-hint')).toContainText('Values at 2.');
  await app.screenshot({ path: info.outputPath('simulation.png') });

  // Dragging over a stretch looks at it more closely; the table below follows.
  await expect(app.getByText('Curves over the whole run')).toBeVisible();
  await app.mouse.move(plot.x + plot.width * 0.4, plot.y + plot.height * 0.5);
  await app.mouse.down();
  await app.mouse.move(plot.x + plot.width * 0.6, plot.y + plot.height * 0.5, { steps: 5 });
  await app.mouse.up();
  await expect(app.getByText('Curves in the part shown')).toBeVisible();
  await app.getByRole('button', { name: 'Whole' }).click();
  await expect(app.getByRole('button', { name: 'Whole' })).toBeDisabled();
});

test('a click on a part shows its current, and a changed supply is simulated again', async ({ app }) => {
  await demo(app);
  await tab(app, 'Simulation');
  await expect(finding(app, /OUT swings/)).toBeVisible({ timeout: 20_000 });
  const r3 = (await project(app)).sheets[0].components.find((c) => c.ref === 'R3')!;
  await clickAt(app, r3.x, r3.y);
  await expect(chips(app)).toHaveText([/^OUT/, /^TIMING/, /^\+5V/, /^R3 current/]);
  // Volts and amperes never share a scale.
  await expect(app.locator('.plot')).toHaveCount(2);
  await expect(app.locator('.plot-unit')).toHaveText(['V', 'mA']);
  expect((await project(app)).sim).toEqual({ probes: ['OUT', 'TIMING', '+5V', 'I:R3'] });
  await app.getByRole('button', { name: 'One plot each' }).click();
  await expect(app.locator('.plot')).toHaveCount(4);
  await app.getByRole('button', { name: 'One plot each' }).click();
  await chips(app).nth(1).getByRole('button').click();
  await expect(chips(app)).toHaveText([/^OUT/, /^\+5V/, /^R3 current/]);
  // The curves that stay keep their colours.
  const colors = await app.locator('.sim-chip .plot-key').evaluateAll((l) => l.map((e) => getComputedStyle(e).backgroundColor));
  expect(colors).toEqual(['rgb(51, 140, 237)', 'rgb(0, 168, 136)', 'rgb(210, 142, 5)']);

  // The table of the curves can be saved.
  const [file] = await Promise.all([app.waitForEvent('download'), app.getByRole('button', { name: 'Table' }).click()]);
  const csv = readFileSync(await file.path(), 'utf8').split('\n');
  expect(csv[0]).toBe('time (s),OUT (V),+5V (V),R3 current (A)');
  expect(csv.length).toBeGreaterThan(300);

  // 9 V instead of 5 V: more current through the LED, and the answer comes by itself.
  await amount(app, 'Voltage of +5V', '9');
  await expect(finding(app, /\+5V \(9 V\) has to deliver/)).toBeVisible({ timeout: 20_000 });
  await expect(finding(app, /D1 \(Red\) lights with 1\d(\.\d+)? mA while it is on/)).toBeVisible();
  expect((await project(app)).sim?.supplies).toEqual({ '+5V': { volts: 9 } });
  // And back, with the arrow beside it or with undo.
  await app.keyboard.press('Control+z');
  await expect(finding(app, /\+5V \(5 V\) has to deliver/)).toBeVisible({ timeout: 20_000 });
  expect((await project(app)).sim?.supplies).toBeUndefined();

  // Unplugged halfway: the 555 stops, and the page says what that did.
  await amount(app, 'Moment +5V is unplugged', '2');
  await expect(finding(app, /\+5V \(5 V\) has to deliver/)).toBeVisible({ timeout: 20_000 });
  await expect(app.getByLabel('How long to simulate')).toHaveValue('5 s');
  expect((await project(app)).sim?.supplies).toEqual({ '+5V': { offAt: 2 } });
  await app.getByTitle('Back to what the circuit suggests').first().click();
  expect((await project(app)).sim?.supplies).toBeUndefined();
});

test('says so when there is nothing to simulate', async ({ app }) => {
  await tab(app, 'Simulation');
  await expect(app.locator('.sim-wait')).toHaveText('There is nothing on the schematic yet.');
  await demo(app);
  await tab(app, 'Simulation');
  await expect(finding(app, /OUT swings/)).toBeVisible({ timeout: 20_000 });
  await app.getByRole('button', { name: 'By frequency' }).click();
  await expect(app.locator('.sim-wait')).toHaveText('U1 switches on and off by itself, so this circuit has no frequency response. Look at it over time.');
  await app.getByRole('button', { name: 'Over time' }).click();
  await expect(finding(app, /OUT swings/)).toBeVisible({ timeout: 20_000 });
  // Leaving the page and coming back shows the result again.
  await tab(app, 'Schematic');
  await tab(app, 'Simulation');
  await expect(finding(app, /OUT swings/)).toBeVisible({ timeout: 20_000 });
  await panel(app, 'Assistant');
  await panel(app, 'Results');
});

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown };
function reply(blocks: Block[], stop: 'end_turn' | 'tool_use'): string {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let out = ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out += ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      out += ev('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } });
    } else {
      out += ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      out += ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    out += ev('content_block_stop', { index });
  });
  return out + ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } }) + ev('message_stop', {});
}

test('the assistant simulates what it built, and the page shows the same case', async ({ app }) => {
  const sent: { messages: { role: string; content: unknown }[]; tools: { name: string }[] }[] = [];
  const answers = [
    () => reply([{ type: 'tool_use', id: 'a', name: 'place_block', input: { block: 'ldo_ams1117', params: { vout: '3.3' } } }], 'tool_use'),
    () => reply([{ type: 'tool_use', id: 'b', name: 'simulate', input: { loads: [{ net: '+3V3', amps: 0.3 }] } }], 'tool_use'),
    () => reply([{ type: 'text', text: 'It reaches 3.3 V with 300 mA.' }], 'end_turn'),
  ];
  await app.route('https://api.anthropic.com/**', async (route: Route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' }, body: answers[sent.length - 1]() });
  });
  await panel(app, 'Assistant');
  const key = app.getByPlaceholder('sk-ant-…');
  if (!(await key.isVisible())) await app.getByTitle('API key and model').click();
  await key.fill('test-key-not-real');
  await app.locator('.chat-settings').getByRole('button', { name: 'Done' }).click();
  await app.locator('.chat-input .input').fill('3.3 V from 5 V, and try it');
  await app.getByTitle('Send (Enter)').click();
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('It reaches 3.3 V with 300 mA.');
  await expect(app.locator('.chat-tool', { hasText: 'Simulating the circuit' })).toHaveClass(/ok/);
  expect(sent[0].tools.map((t) => t.name)).toContain('simulate');
  // What the simulation found went back to the model.
  const result = JSON.stringify(sent[2].messages[sent[2].messages.length - 1].content);
  expect(result).toContain('+3V3 reaches 3.3');
  expect(result).toContain('+3V3: 300 mA (set by you)');
  expect((await project(app)).sim).toEqual({ loads: { '+3V3': { amps: 0.3 } } });

  // The assistant stays open beside the simulation; what was found is one tab away.
  await tab(app, 'Simulation');
  await expect(app.locator('.chat')).toBeVisible();
  await panel(app, 'Results');
  await expect(finding(app, /\+3V3 reaches 3\.3\d? V/)).toBeVisible({ timeout: 20_000 });
  await expect(app.getByLabel('Current drawn from +3V3', { exact: true })).toHaveValue('300 mA');
});
