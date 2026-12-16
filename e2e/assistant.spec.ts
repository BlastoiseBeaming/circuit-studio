// The assistant's conversation loop against a scripted stand-in for the
// Anthropic API. What the model would say is made up; everything the app does
// with it is real.
import type { Page, Route } from '@playwright/test';
import { demo, expect, menu, panel, project, test } from './app';

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown };

/** One streamed reply in the format of the Messages API. */
function reply(blocks: Block[], stop: 'end_turn' | 'tool_use'): string {
  const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let out = ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out += ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      for (const part of b.text.match(/.{1,12}/gs) ?? []) out += ev('content_block_delta', { index, delta: { type: 'text_delta', text: part } });
    } else {
      out += ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      for (const part of JSON.stringify(b.input).match(/.{1,9}/gs) ?? []) out += ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: part } });
    }
    out += ev('content_block_stop', { index });
  });
  return out + ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } }) + ev('message_stop', {});
}

interface Sent { messages: { role: string; content: unknown }[]; model: string; tools: { name: string }[] }

/** Answer the app's requests one after the other from a script. */
async function script(page: Page, answers: ((sent: Sent, route: Route) => string | Promise<void>)[]): Promise<Sent[]> {
  const sent: Sent[] = [];
  await page.route('https://api.anthropic.com/**', async (route) => {
    const body = route.request().postDataJSON() as Sent;
    sent.push(body);
    const answer = answers[sent.length - 1];
    if (!answer) return route.fulfill({ status: 500, json: { type: 'error', error: { type: 'api_error', message: 'script ran out' } } });
    const out = await answer(body, route);
    if (typeof out === 'string') await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' }, body: out });
  });
  return sent;
}

async function openChat(page: Page): Promise<void> {
  await panel(page, 'Assistant');
  const key = page.getByPlaceholder('sk-ant-…');
  if (!(await key.isVisible())) await page.getByTitle('API key and model').click();
  await key.fill('test-key-not-real');
  await page.locator('.chat-settings').getByRole('button', { name: 'Done' }).click();
}

const ask = async (page: Page, text: string) => {
  await page.locator('.chat-input .input').fill(text);
  await page.getByTitle('Send (Enter)').click();
};

test('builds what it is asked for, shows it, and undoes it in one click', async ({ app }) => {
  const sent = await script(app, [
    () => reply([{ type: 'text', text: 'I will add a regulator.' }, { type: 'tool_use', id: 'a', name: 'place_block', input: { block: 'ldo_ams1117', params: { vout: '3.3' } } }, { type: 'tool_use', id: 'a2', name: 'place_block', input: { block: 'led_indicator', params: { from_net: '+3V3' } } }], 'tool_use'),
    () => reply([{ type: 'tool_use', id: 'b', name: 'get_design', input: {} }, { type: 'tool_use', id: 'c', name: 'add_component', input: { device: 'no-such-part' } }], 'tool_use'),
    () => reply([{ type: 'text', text: '**Done.** Connect +5V and check the capacitor rating.' }], 'end_turn'),
  ]);
  await openChat(app);
  await ask(app, 'Give me 3.3 V from 5 V');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('Connect +5V and check the capacitor rating.');
  await expect(app.locator('.chat-tool.ok')).toHaveCount(3);
  await expect(app.locator('.chat-tool.error')).toHaveCount(1);
  expect((await project(app)).sheets[0].components.filter((c) => !c.ref.startsWith('#')).length).toBe(5);
  await expect(app.locator('.sch-ref', { hasText: 'U1' })).toBeVisible();
  // It is drawn when the turn ends: resistor and LED meet in a wire instead of two tags of one name,
  // and the regulator's output runs to the resistor.
  await expect(app.getByRole('button', { name: /Undo/ }).last()).toBeVisible();
  await expect(app.locator('.sch-label')).toHaveCount(1);
  await expect(app.locator('.sch-power-val', { hasText: '+3V3' })).toHaveCount(1);

  // The results went back to the model, errors marked as such, and the history stayed in order.
  expect(sent).toHaveLength(3);
  expect(sent[2].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
  const results = sent[2].messages[4].content as { tool_use_id: string; is_error?: boolean; content: string }[];
  expect(results.map((r) => [r.tool_use_id, !!r.is_error])).toEqual([['b', false], ['c', true]]);
  expect(results[0].content).toContain('AMS1117');
  expect(sent[0].tools.map((t) => t.name)).toContain('auto_layout');

  await app.getByRole('button', { name: /Undo/ }).last().click();
  await expect.poll(async () => (await project(app)).sheets[0].components.length).toBe(0);
  await expect(app.getByText('These design changes were undone.')).toBeVisible();
});

test('explains a rejected key and can go on afterwards', async ({ app }) => {
  const sent = await script(app, [
    async (_, r) => r.fulfill({ status: 401, headers: { 'access-control-allow-origin': '*' }, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } }),
    () => reply([{ type: 'text', text: 'Hello again.' }], 'end_turn'),
  ]);
  await openChat(app);
  await ask(app, 'Hello');
  await expect(app.locator('.chat-notice.error')).toContainText('The API key was rejected');
  await ask(app, 'And now?');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('Hello again.');
  // The failed message was dropped, so the model does not see two questions in a row.
  expect(sent[1].messages).toEqual([{ role: 'user', content: 'And now?' }]);
});

test('stops, and writes nothing, when another project is opened meanwhile', async ({ app }) => {
  await demo(app);
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const sent = await script(app, [
    async (_, route) => {
      await held;
      await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' }, body: reply([{ type: 'tool_use', id: 'a', name: 'add_component', input: { device: 'R', value: '1k' } }], 'tool_use') });
    },
  ]);
  await openChat(app);
  await ask(app, 'Add a resistor');
  await expect.poll(() => sent.length).toBe(1);
  await menu(app, 'New project');
  await expect(app.locator('.project-name')).toHaveText('Untitled');
  release();
  await expect(app.locator('.chat-notice', { hasText: 'another project was opened' })).toBeVisible();
  expect((await project(app)).sheets[0].components).toEqual([]);
  expect(sent).toHaveLength(1);
});

test('never writes the key into the project or sends it anywhere but to Anthropic', async ({ app }) => {
  const seen: string[] = [];
  app.on('request', (r) => {
    if (JSON.stringify([r.url(), r.headers(), r.postData()]).includes('test-key-not-real')) seen.push(new URL(r.url()).host);
  });
  await script(app, [() => reply([{ type: 'text', text: 'Hi.' }], 'end_turn')]);
  await demo(app);
  await openChat(app);
  await ask(app, 'Hello');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('Hi.');
  expect(new Set(seen)).toEqual(new Set(['api.anthropic.com']));
  expect(JSON.stringify(await project(app))).not.toContain('test-key-not-real');
});
