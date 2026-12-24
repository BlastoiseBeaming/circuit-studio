// The assistant's conversation loop against a scripted stand-in for the
// Anthropic API. What the model would say is made up; everything the app does
// with it is real.
import { readFileSync } from 'node:fs';
import type { Page, Route } from '@playwright/test';
import { demo, expect, menu, panel, project, saved, test } from './app';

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

interface Kept { busy: boolean; items: { role: string; text: string }[]; history: { role: string; content: unknown }[] }

/** The conversations as the browser keeps them, by project. Never creates the database: that is the app's to do. */
const keptChats = (page: Page): Promise<Record<string, Kept>> => page.evaluate(() => new Promise<Record<string, Kept>>((resolve) => {
  const r = indexedDB.open('circuit-studio-chat');
  r.onupgradeneeded = () => r.transaction!.abort();
  r.onerror = () => resolve({});
  r.onsuccess = () => {
    const store = r.result.transaction('talks').objectStore('talks'), keys = store.getAllKeys(), all = store.getAll();
    all.onsuccess = () => {
      r.result.close();
      resolve(Object.fromEntries(keys.result.map((k, i) => [String(k), JSON.parse(all.result[i] as string) as Kept])));
    };
  };
}));
/** Wait until a conversation that fits is in the browser's storage, as it is after a turn. */
const kept = async (page: Page, test: (k: Kept) => boolean): Promise<void> => {
  await expect.poll(async () => Object.values(await keptChats(page)).some(test)).toBe(true);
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
  // It is drawn when the turn ends: resistor and LED meet in a wire instead of two tags of one name.
  // Each block stands in its own frame that says what it is, so the supply has a symbol in each of the two.
  await expect(app.getByRole('button', { name: /Undo/ }).last()).toBeVisible();
  await expect(app.locator('.sch-label')).toHaveCount(1);
  await expect(app.locator('.sch-power-val', { hasText: '+3V3' })).toHaveCount(2);
  await expect(app.locator('.sch-frame-title')).toHaveText(['3.3 V regulator', 'Green LED on +3V3']);
  await expect(app.locator('.sch-frame-note', { hasText: 'Makes +3V3' })).toBeVisible();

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
      // The app gave the request up when its project left the screen, so there may be nobody left to answer.
      await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' }, body: reply([{ type: 'tool_use', id: 'a', name: 'add_component', input: { device: 'R', value: '1k' } }], 'tool_use') }).catch(() => {});
    },
  ]);
  await openChat(app);
  await ask(app, 'Add a resistor');
  await expect.poll(() => sent.length).toBe(1);
  await menu(app, 'New project');
  await expect(app.locator('.project-name')).toHaveText('Untitled');
  // The person is told, and the new project starts with nothing said and nothing running.
  await expect(app.locator('.toast', { hasText: 'The assistant stopped, because another project was opened' })).toBeVisible();
  await expect(app.locator('.chat-msg, .chat-notice, .chat-activity')).toHaveCount(0);
  await expect(app.getByTitle('Send (Enter)')).toBeVisible();
  release();
  expect((await project(app)).sheets[0].components).toEqual([]);
  expect(sent).toHaveLength(1);

  // What was said, and why it stopped, is with the project it was said in.
  await menu(app, 'Projects');
  await app.locator('.project-row', { hasText: '555' }).getByRole('button', { name: 'Open', exact: true }).click();
  await expect(app.locator('.project-name')).toHaveText(/555/);
  await expect(app.locator('.chat-msg.user')).toHaveText('Add a resistor');
  await expect(app.locator('.chat-notice', { hasText: 'another project was opened' })).toBeVisible();
  expect((await project(app)).sheets[0].components.some((c) => c.value === '1k')).toBe(false);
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
  // Nor is it in the conversation that is kept, or in a file made from it.
  await kept(app, (k) => k.items.some((i) => i.text === 'Hi.'));
  expect(JSON.stringify(await keptChats(app))).not.toContain('test-key-not-real');
  for (const kind of ['Text file', 'PDF']) {
    await app.getByRole('button', { name: 'Export' }).click();
    const [file] = await Promise.all([app.waitForEvent('download'), app.locator('.menu-item', { hasText: kind }).click()]);
    expect(readFileSync(await file.path(), 'latin1')).not.toContain('test-key-not-real');
  }
});

test('keeps the conversation with its project when the program is closed, and goes on from it', async ({ app }) => {
  const sent = await script(app, [
    () => reply([{ type: 'text', text: 'I will add a regulator.' }, { type: 'tool_use', id: 'a', name: 'place_block', input: { block: 'ldo_ams1117', params: { vout: '3.3' } } }], 'tool_use'),
    () => reply([{ type: 'text', text: ' The regulator is in.' }], 'end_turn'),
    () => reply([{ type: 'text', text: 'It is U1.' }], 'end_turn'),
  ]);
  await openChat(app);
  await ask(app, 'Give me 3.3 V from 5 V');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('The regulator is in.');
  await expect(app.getByRole('button', { name: 'Undo changes' })).toBeVisible();
  await saved(app);
  await kept(app, (k) => !k.busy && k.history.length === 4);

  await app.reload();
  await expect(app.locator('svg.canvas')).toBeVisible();
  await panel(app, 'Assistant');
  await expect(app.locator('.chat-msg.user')).toHaveText('Give me 3.3 V from 5 V');
  await expect(app.locator('.chat-msg.assistant')).toContainText('I will add a regulator. The regulator is in.');
  await expect(app.locator('.chat-tool.ok')).toHaveCount(1);
  // The steps to undo went with the old page: the reply still says what it did, but offers no Undo,
  // which by now would take back something else.
  await expect(app.getByText('The assistant changed your design.')).toBeVisible();
  await app.evaluate(() => (window as unknown as { __circuit: { doc: { update(fn: (d: { name: string }) => void): void } } }).__circuit.doc.update((d) => { d.name = 'Renamed'; }));
  await expect(app.locator('.project-name')).toHaveText('Renamed');
  await expect(app.getByRole('button', { name: 'Undo changes' })).toHaveCount(0);

  // The model gets the conversation from before, and is told that the program was closed meanwhile.
  await ask(app, 'Which part is it?');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('It is U1.');
  expect(sent[2].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'user']);
  expect(sent[2].messages[0].content).toBe('Give me 3.3 V from 5 V');
  expect(sent[2].messages[4].content).toMatch(/program was closed and opened again/);
  expect(sent[2].messages[5].content).toBe('Which part is it?');
  await kept(app, (k) => k.items.some((i) => i.text === 'It is U1.'));

  // Another project has a conversation of its own, and this one is here again on coming back.
  await menu(app, 'New project');
  await expect(app.locator('.project-name')).toHaveText('Untitled');
  await expect(app.locator('.chat-msg')).toHaveCount(0);
  await menu(app, 'Projects');
  await app.locator('.project-row', { hasText: 'Renamed' }).getByRole('button', { name: 'Open', exact: true }).click();
  await expect(app.locator('.project-name')).toHaveText('Renamed');
  await expect(app.locator('.chat-msg')).toHaveCount(4);
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('It is U1.');

  // Deleting the project takes its conversation along.
  await menu(app, 'New project');
  await menu(app, 'Projects');
  await app.getByTitle('Delete Renamed').click();
  await app.locator('.modal .btn.danger').click();
  await expect(app.locator('.project-row')).toHaveCount(0);
  await expect.poll(async () => Object.keys(await keptChats(app))).toEqual([]);
});

test('comes back in order when the program was closed in the middle of a reply', async ({ app }) => {
  const sent = await script(app, [
    () => reply([{ type: 'text', text: 'I will add a regulator.' }, { type: 'tool_use', id: 'a', name: 'place_block', input: { block: 'ldo_ams1117', params: { vout: '3.3' } } }], 'tool_use'),
    // The second answer never comes: the window is closed while the assistant waits for it.
    () => new Promise<void>(() => {}),
    () => reply([{ type: 'text', text: 'Going on.' }], 'end_turn'),
  ]);
  await openChat(app);
  await ask(app, 'Give me 3.3 V from 5 V');
  await expect.poll(() => sent.length).toBe(2);
  await expect(app.locator('.chat-activity')).toBeVisible();
  // What it did so far is written within a second, without waiting for the reply to end.
  await kept(app, (k) => k.busy && k.history.length === 3);
  await saved(app);

  await app.reload();
  await expect(app.locator('svg.canvas')).toBeVisible();
  await panel(app, 'Assistant');
  await expect(app.locator('.chat-notice', { hasText: 'closed while the assistant was working' })).toBeVisible();
  await expect(app.locator('.chat-tool.ok')).toHaveCount(1);
  await expect(app.locator('.chat-tool.running, .chat-activity')).toHaveCount(0);
  expect((await project(app)).sheets[0].components.some((c) => c.ref === 'U1')).toBe(true);

  await ask(app, 'Go on');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('Going on.');
  // Every action the model sees has its result, and it is told what happened.
  const last = sent[sent.length - 1].messages;
  expect(last.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user', 'user']);
  expect((last[2].content as { type: string; tool_use_id: string }[]).map((b) => [b.type, b.tool_use_id])).toEqual([['tool_result', 'a']]);
  expect(last[3].content).toMatch(/closed in the middle of your previous turn/);
  expect(last[4].content).toBe('Go on');
});

test('saves the conversation as a text file and as a PDF, and starts a new one only when told twice', async ({ app }) => {
  await script(app, [() => reply([{ type: 'text', text: '**About 5 mA.** R1 is 1 kΩ → check the LED rating.' }], 'end_turn')]);
  await demo(app);
  await openChat(app);
  const out = app.getByRole('button', { name: 'Export' });
  await expect(out).toBeDisabled();
  await ask(app, 'How much current does the LED get?');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('check the LED rating');

  await out.click();
  const [txt] = await Promise.all([app.waitForEvent('download'), app.locator('.menu-item', { hasText: 'Text file' }).click()]);
  expect(txt.suggestedFilename()).toBe('555_LED_blinker_assistant_chat.txt');
  const text = readFileSync(await txt.path(), 'utf8');
  expect(text.charCodeAt(0)).toBe(0xfeff);
  expect(text).toContain('Project: 555 LED blinker');
  expect(text).toContain('---------- You ----------\r\nHow much current does the LED get?');
  expect(text).toContain('---------- Assistant ----------\r\n**About 5 mA.** R1 is 1 kΩ → check the LED rating.');

  await out.click();
  const [pdf] = await Promise.all([app.waitForEvent('download'), app.locator('.menu-item', { hasText: 'PDF' }).click()]);
  expect(pdf.suggestedFilename()).toBe('555_LED_blinker_assistant_chat.pdf');
  expect(readFileSync(await pdf.path(), 'latin1')).toMatch(/^%PDF-1\.4[\s\S]*\/Count 1[\s\S]*%%EOF\n$/);

  // A new chat removes this one for good, so it asks first.
  await kept(app, (k) => k.items.length === 2);
  await app.getByRole('button', { name: 'New chat' }).click();
  await app.locator('.modal', { hasText: 'removed from this browser' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(app.locator('.chat-msg')).toHaveCount(2);
  await app.getByRole('button', { name: 'New chat' }).click();
  await app.locator('.modal .btn.danger').click();
  await expect(app.locator('.chat-msg')).toHaveCount(0);
  await expect(out).toBeDisabled();
  await expect.poll(async () => Object.keys(await keptChats(app))).toEqual([]);
  await app.reload();
  await panel(app, 'Assistant');
  await expect(app.locator('.chat-empty')).toBeVisible();
});

test('puts the conversation into the saved project file, and takes it from an opened one', async ({ app }) => {
  const sent = await script(app, [
    () => reply([{ type: 'text', text: 'About 5 mA.' }], 'end_turn'),
    () => reply([{ type: 'text', text: 'Through R3.' }], 'end_turn'),
  ]);
  await demo(app);
  await openChat(app);
  await ask(app, 'How much current does the LED get?');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('About 5 mA.');
  await saved(app);
  await kept(app, (k) => !k.busy && k.items.length === 2);

  // Saved to a file, the project takes the conversation along, and the person is told that it is in there.
  type File = { format: string; chat?: { items: { text: string }[]; history: unknown[] } };
  const [file] = await Promise.all([app.waitForEvent('download'), menu(app, 'Save to file')]);
  expect(file.suggestedFilename()).toBe('555_LED_blinker.circuit.json');
  const text = readFileSync(await file.path(), 'utf8');
  const { chat, ...design } = JSON.parse(text) as File;
  expect(chat!.items.map((i) => i.text)).toEqual(['How much current does the LED get?', 'About 5 mA.']);
  expect(chat!.history).toHaveLength(2);
  // Beside it the file holds the project as it is, and never the key.
  expect(design).toEqual(await project(app));
  expect(text).not.toContain('test-key-not-real');
  await expect(app.locator('.toast', { hasText: 'with the conversation with the assistant in the file' })).toBeVisible();

  // It can be left out, for a file that goes to somebody else.
  const [bare] = await Promise.all([app.waitForEvent('download'), menu(app, 'Save without the conversation')]);
  expect(JSON.parse(readFileSync(await bare.path(), 'utf8'))).toEqual(await project(app));

  // Saved from the list of projects it goes along as well.
  await menu(app, 'Projects');
  const list = app.getByRole('dialog', { name: 'Projects in this browser' });
  const [listed] = await Promise.all([app.waitForEvent('download'), list.getByTitle('Save 555 LED blinker to a file').click()]);
  expect((JSON.parse(readFileSync(await listed.path(), 'utf8')) as File).chat!.items).toHaveLength(2);
  await list.getByRole('button', { name: 'Close' }).click();

  // Where nothing of the conversation is kept (as on another computer; here after New chat), the file brings it.
  await app.getByRole('button', { name: 'New chat' }).click();
  await app.locator('.modal .btn.danger').click();
  await expect(app.locator('.chat-msg')).toHaveCount(0);
  await expect.poll(async () => Object.keys(await keptChats(app))).toEqual([]);
  const open = async () => {
    const [chooser] = await Promise.all([app.waitForEvent('filechooser'), menu(app, 'Open file')]);
    await chooser.setFiles({ name: '555_LED_blinker.circuit.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  };
  await open();
  await expect(app.locator('.toast', { hasText: 'came along with the file' })).toBeVisible();
  await expect(app.locator('.project-name')).toHaveText(/555/);
  await expect(app.locator('.chat-msg')).toHaveCount(2);
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('About 5 mA.');

  // The assistant goes on from it: the model gets what was said before, and is told that time has passed.
  await ask(app, 'Through which resistor?');
  await expect(app.locator('.chat-msg.assistant').last()).toContainText('Through R3.');
  expect(sent[1].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user']);
  expect(sent[1].messages[0].content).toBe('How much current does the LED get?');
  expect(sent[1].messages[2].content).toMatch(/program was closed and opened again/);
  expect(sent[1].messages[3].content).toBe('Through which resistor?');
  await kept(app, (k) => !k.busy && k.items.some((i) => i.text === 'Through R3.'));

  // By now the file is the older of the two: opening it again leaves what was said since, and says so.
  await open();
  await expect(app.locator('.toast', { hasText: 'older conversation' })).toBeVisible();
  await expect(app.locator('.chat-msg')).toHaveCount(4);
  // The file is not opened as one more project either.
  await menu(app, 'Projects');
  await expect(app.locator('.project-row')).toHaveCount(1);
});
