// Backup copies on disk: what is kept, what is thinned out, and who may ask for them.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fromTheApp, handleBackup, listCopies, readCopy, saveCopy, superfluous, sweep } from './backup';

let root = '';
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'circuit-backup-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T = new Date(2026, 11, 17, 14, 3, 20).getTime();
const save = (over: Partial<Parameters<typeof saveCopy>[1]> = {}, now?: number) => saveCopy(root, { id: 'pabc', name: 'My lamp', savedAt: T, json: '{"a":1}', ...over }, now ?? over.savedAt ?? T);

describe('keeping copies', () => {
  it('writes a folder per project and a file per state', async () => {
    expect(await save()).toBe(true);
    expect(await save({ savedAt: T + 20 * MIN, json: '{"a":2}' })).toBe(true);
    expect(readdirSync(root)).toEqual(['My lamp [pabc]']);
    expect(readdirSync(join(root, 'My lamp [pabc]'))).toEqual(['2026-12-17 14.03.circuit.json', '2026-12-17 14.23.circuit.json']);
    const l = await listCopies(root);
    expect(l.folder).toBe(root);
    expect(l.projects[0]).toMatchObject({ id: 'pabc', name: 'My lamp' });
    expect(l.projects[0].copies.map((c) => c.savedAt)).toEqual([T + 20 * MIN, T]);
    expect(await readCopy(root, 'pabc', '2026-12-17 14.03.circuit.json')).toBe('{"a":1}');
  });

  it('does not write the same state twice', async () => {
    await save();
    expect(await save({ savedAt: T + 20 * MIN })).toBe(false);
    expect((await listCopies(root)).projects[0].copies).toHaveLength(1);
  });

  it('keeps one copy per ten minutes of work, the latest', async () => {
    for (let i = 0; i < 6; i++) await save({ savedAt: T + i * MIN, json: `{"a":${i}}` });
    const copies = (await listCopies(root)).projects[0].copies;
    expect(copies).toHaveLength(1);
    expect(await readCopy(root, 'pabc', copies[0].file)).toBe('{"a":5}');
  });

  it('follows a project that is renamed, and keeps two of the same name apart', async () => {
    await save();
    await save({ name: 'Lamp: "v2" / final.', savedAt: T + 20 * MIN, json: '{"a":2}' });
    await save({ id: 'pxyz', name: 'Lamp v2 final' });
    expect(readdirSync(root).sort()).toEqual(['Lamp v2 final [pabc]', 'Lamp v2 final [pxyz]']);
    expect((await listCopies(root)).projects.find((p) => p.id === 'pabc')!.copies).toHaveLength(2);
  });

  it('gives a name that Windows could not store a usable folder', async () => {
    await save({ name: ' ../..\\:*? ' });
    expect(readdirSync(root)).toHaveLength(1);
    expect(readdirSync(root)[0]).toMatch(/ \[pabc\]$/);
    await save({ id: 'p2', name: '' });
    expect(readdirSync(root)).toContain('Untitled [p2]');
  });

  it('touches nothing it did not name itself', async () => {
    await save();
    writeFileSync(join(root, 'My lamp [pabc]', 'notes.txt'), 'mine');
    writeFileSync(join(root, 'letter.docx'), 'mine');
    await save({ savedAt: T + MIN, json: '{"a":2}' });
    await sweep(root);
    expect(readFileSync(join(root, 'My lamp [pabc]', 'notes.txt'), 'utf8')).toBe('mine');
    expect((await listCopies(root)).projects).toHaveLength(1);
    expect(readdirSync(root)).toContain('letter.docx');
  });

  it('removes what was left half-written', async () => {
    await save();
    const half = join(root, 'My lamp [pabc]', '2026-12-17 14.09.circuit.json.tmp');
    writeFileSync(half, '{"a":');
    expect((await listCopies(root)).projects[0].copies).toHaveLength(1);
    await sweep(root);
    expect(readdirSync(join(root, 'My lamp [pabc]'))).toEqual(['2026-12-17 14.03.circuit.json']);
  });

  it('only reads its own files', async () => {
    await save();
    writeFileSync(join(root, 'secret.circuit.json'), 'no');
    for (const f of ['../secret.circuit.json', '..\\secret.circuit.json', 'secret.circuit.json', '']) expect(await readCopy(root, 'pabc', f)).toBeNull();
    expect(await readCopy(root, '..', '2026-12-17 14.03.circuit.json')).toBeNull();
    await expect(save({ id: '../up' })).rejects.toThrow();
  });
});

describe('thinning out', () => {
  const name = (t: number) => {
    const d = new Date(t), p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.circuit.json`;
  };
  it('keeps the recent past densely and the far past by the month, and never drops the latest', () => {
    // A copy every ten minutes, round the clock, for 100 days.
    const files: string[] = [];
    for (let t = T - 100 * DAY; t <= T; t += 10 * MIN) files.push(name(t));
    const gone = new Set(superfluous(files, T));
    const left = files.filter((f) => !gone.has(f));
    expect(left[left.length - 1]).toBe(files[files.length - 1]);
    const within = (ms: number) => left.filter((f) => f >= name(T - ms)).length;
    expect(within(2 * HOUR)).toBe(13);
    expect(within(40 * HOUR)).toBeGreaterThan(45);
    expect(within(30 * DAY)).toBeLessThan(110);
    expect(left.length).toBeLessThan(115);
    // Every month that had work still has a copy, and so has every day of the last four weeks.
    expect(new Set(left.map((f) => f.slice(0, 7))).size).toBe(new Set(files.map((f) => f.slice(0, 7))).size);
    for (let d = 0; d < 28; d++) expect(left.some((f) => f.startsWith(name(T - d * DAY).slice(0, 10)))).toBe(true);
  });
  it('leaves a project alone that was not touched for years', () => {
    expect(superfluous([name(T - 900 * DAY)], T)).toEqual([]);
  });
});

describe('over HTTP', () => {
  let server: Server, port = 0;
  beforeEach(async () => {
    server = createServer((q, s) => void handleBackup(root, q, s));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => new Promise((r) => server.close(r)));
  const call = (method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    const q = request({ host: '127.0.0.1', port, method, path, headers }, (s) => {
      let text = '';
      s.on('data', (c) => { text += c; });
      s.on('end', () => resolve({ status: s.statusCode!, text }));
    });
    q.on('error', reject);
    q.end(body);
  });
  const ok = { 'x-circuit-studio': '1' };
  const good = { id: 'p1', name: 'Grün ü', savedAt: T, json: '{"format":"circuit-studio"}' };

  it('stores, lists and returns a project', async () => {
    expect(JSON.parse((await call('POST', '/', ok, JSON.stringify(good))).text)).toEqual({ folder: root, written: true });
    const list = JSON.parse((await call('GET', '/', ok)).text);
    expect(list.projects[0].name).toBe('Grün ü');
    const file = encodeURIComponent(list.projects[0].copies[0].file);
    expect((await call('GET', `/?id=p1&file=${file}`, ok)).text).toBe(good.json);
    expect((await call('GET', '/?id=p1&file=nothing', ok)).status).toBe(404);
  });

  it('refuses other web pages', async () => {
    const body = JSON.stringify(good);
    expect((await call('POST', '/', {}, body)).status).toBe(403);
    expect((await call('POST', '/', { ...ok, origin: 'https://example.com' }, body)).status).toBe(403);
    expect((await call('GET', '/', { ...ok, host: 'evil.example' })).status).toBe(403);
    expect(readdirSync(root)).toEqual([]);
    expect(fromTheApp({ host: 'localhost:5173', origin: 'http://localhost:5173', ...ok })).toBe(true);
    expect(fromTheApp({ host: 'localhost:5173', origin: 'http://localhost:8080', ...ok })).toBe(false);
  });

  it('refuses what is not a project', async () => {
    for (const bad of ['nonsense', '{}', JSON.stringify({ ...good, json: '{"hello":1}' }), JSON.stringify({ ...good, id: '../x' }), JSON.stringify({ ...good, savedAt: null })]) {
      expect((await call('POST', '/', ok, bad)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await call('DELETE', '/', ok)).status).toBe(405);
    expect(readdirSync(root)).toEqual([]);
  });
});
