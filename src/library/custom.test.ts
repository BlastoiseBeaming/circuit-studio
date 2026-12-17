// Parts the person makes: pins from a list, pads from dimensions, and their way into a drawing without changing the circuit.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { Pad, Project, SymbolDef } from '../core/types';
import { addComponent, connectPinToNet, findByRef } from '../core/build';
import { boardDrift } from '../core/drc';
import { syncBoard } from '../core/board';
import { buildNetlist, componentPins, runErc } from '../core/netlist';
import { newProject } from '../core/project';
import { sampleProject } from '../core/sample';
import { padPrim, primGap } from '../core/shapes';
import { arrangeSheet } from '../schematic/arrange';
import { getBuiltinFootprint, getBuiltinSymbol } from './index';
import { arrangePins, bodySolids, checkPart, DEFAULT_SPEC, drawOutline, guessBody, guessPinType, type OwnPart, type PackageSpec, padsFor, parsePinList, partFootprint, partFrom, partSymbol, specProblem } from './custom';
import { OwnParts, readShelf, swapSymbol, symbolOf, usePart } from './ownParts';

const part = (o: Partial<OwnPart> = {}): OwnPart => ({ id: 'own:X', name: 'X', refPrefix: 'U', pins: [], pads: [], body: { w: 3, l: 3, h: 1 }, changedAt: 0, ...o });
const spec = (o: Partial<PackageSpec> = {}): PackageSpec => ({ ...DEFAULT_SPEC, ...o });

describe('a list of pins', () => {
  it('is read the way datasheets print it', () => {
    const pins = (t: string) => parsePinList(t).map((p) => `${p.number}:${p.name}`).sort();
    expect(pins('1 VIN\n2 GND\n3\tEN\n 4, FB \n5: SW')).toEqual(['1:VIN', '2:GND', '3:EN', '4:FB', '5:SW']);
    expect(pins('VIN 1\nGND 2')).toEqual(['1:VIN', '2:GND']);
    expect(pins('VIN\nGND\nOUT')).toEqual(['1:VIN', '2:GND', '3:OUT']);
    expect(pins('3, 6 GND\n1 A')).toEqual(['1:A', '3:GND', '6:GND']);
    expect(pins('A1 VDD\nB2 GND')).toEqual(['A1:VDD', 'B2:GND']);
    expect(pins('\n\n')).toEqual([]);
  });
  it('gives each pin the kind its name suggests, or the one that is written there', () => {
    const t = Object.fromEntries(['GND', 'VIN', 'VDD', 'VOUT', 'EN', 'SDA', 'SCL', 'NC', 'OUT', 'GPIO12', 'SW', 'INT', 'INPUTX', 'VDDQX'].map((n) => [n, guessPinType(n)]));
    expect(t).toEqual({ GND: 'power_in', VIN: 'power_in', VDD: 'power_in', VOUT: 'power_out', EN: 'input', SDA: 'bidirectional', SCL: 'input', NC: 'no_connect', OUT: 'output', GPIO12: 'bidirectional', SW: 'passive', INT: 'output', INPUTX: 'passive', VDDQX: 'passive' });
    expect(parsePinList('1 FOO output')[0].type).toBe('output');
  });
  it('puts supplies and inputs to the left, ground below them, outputs to the right', () => {
    const p = parsePinList('1 GND\n2 OUT\n3 EN\n4 VIN');
    expect(p.filter((k) => k.side === 'left').map((k) => k.name)).toEqual(['VIN', 'EN', 'GND']);
    expect(p.filter((k) => k.side === 'right').map((k) => k.name)).toEqual(['OUT']);
    // Nothing known: as on the part, counter-clockwise.
    const q = arrangePins(['A', 'B', 'C', 'D'].map((name, i) => ({ number: String(i + 1), name, type: 'passive', side: 'left' })));
    expect(q.map((k) => `${k.side} ${k.number}`)).toEqual(['left 1', 'left 2', 'right 4', 'right 3']);
  });
  it('becomes a symbol with every pin on the grid and none on top of another', () => {
    const p = part({ pins: parsePinList('1 VIN\n2 GND\n3 EN\n4 FB\n5 SW\n6 PG') });
    const s = partSymbol({ ...p, pins: [...p.pins, { number: '7', name: 'T', type: 'passive', side: 'top' }, { number: '8', name: 'B', type: 'passive', side: 'bottom' }] });
    expect(s.pins.map((k) => k.number).sort()).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(new Set(s.pins.map((k) => `${k.x},${k.y}`)).size).toBe(8);
    for (const k of s.pins) expect(Math.abs(k.x / 1.27 - Math.round(k.x / 1.27)) + Math.abs(k.y / 1.27 - Math.round(k.y / 1.27))).toBeLessThan(1e-6);
  });
});

describe('pads from dimensions', () => {
  it('come out as the library draws the same package', () => {
    const same = (id: string, s: PackageSpec) => {
      const ours = padsFor(s), theirs = getBuiltinFootprint(id)!.pads;
      const rest = (l: Pad[]) => l.map((p) => [p.number, p.type, p.w, p.h]);
      expect(rest(ours)).toEqual(rest(theirs));
      ours.forEach((p, i) => expect(Math.hypot(p.x - theirs[i].x, p.y - theirs[i].y), `${id} pad ${p.number}`).toBeLessThan(0.001));
    };
    same('SOIC-8', spec({ pins: 8, pitch: 1.27, spanX: 4.95, padL: 1.95, padW: 0.6 }));
    same('TSSOP-16', spec({ pins: 16, pitch: 0.65, spanX: 5.725, padL: 1.475, padW: 0.4 }));
    same('DIP-8', spec({ mount: 'thru', pins: 8, pitch: 2.54, spanX: 7.62, padL: 1.6, padW: 1.6, drill: 0.8 }));
    same('C_0805', spec({ layout: 'two', spanX: 1.825, padL: 1.025, padW: 1.4 }));
    const q = spec({ layout: 'quad', rows: 14, cols: 14, pitch: 0.4, spanX: 6.875, spanY: 6.875, padL: 0.875, padW: 0.2, epW: 3.2, epL: 3.2 });
    same('QFN-56_7x7_P0.4_EP3.2', q);
    same('PinHeader_2x05_P2.54', spec({ layout: 'grid', mount: 'thru', rows: 5, cols: 2, pitch: 2.54, padL: 1.7, padW: 1.7, drill: 1 }));
  });
  it('are refused when the figures make no sense', () => {
    expect(specProblem(spec())).toBe('');
    for (const [o, why] of [[{ pins: 7 }, /even/], [{ pins: 0 }, /even/], [{ pitch: 0 }, /pitch/], [{ spanX: NaN }, /rows/], [{ padL: -1 }, /length/], [{ mount: 'thru', padL: 1, padW: 1, drill: 1 }, /smaller than the pad/], [{ epW: 2 }, /both/], [{ layout: 'quad', rows: 2.5 }, /whole/], [{ layout: 'grid', cols: 99 }, /Columns/]] as const) {
      expect(specProblem(spec(o as Partial<PackageSpec>))).toMatch(why);
    }
  });
  it('get an outline that keeps off the solder, a mark at pin 1 and the room the part needs', () => {
    for (const s of [spec(), spec({ layout: 'quad', rows: 5, cols: 3, pitch: 0.5, spanX: 3, spanY: 2, padL: 0.6, padW: 0.25 }), spec({ mount: 'thru', padL: 1.6, padW: 1.6, spanX: 7.62, pitch: 2.54 }), spec({ layout: 'two', spanX: 3 })]) {
      const pads = padsFor(s);
      for (const body of [guessBody(pads), { w: 2, l: 4, h: 1 }, { w: 9, l: 9, h: 1 }]) {
        const g = drawOutline(pads, body);
        for (const l of g) {
          const prim = l.kind === 'line' ? { pts: [l.x1, l.y1, l.x2, l.y2], r: l.width / 2 } : l.kind === 'circle' ? { pts: [l.cx, l.cy], r: l.r + l.width / 2 } : null;
          if (l.layer !== 'silk' || !prim) continue;
          for (const p of pads) expect(primGap(prim, padPrim({ x: 0, y: 0, rot: 0, side: 'top' } as never, p)), `${s.layout} ${JSON.stringify(body)}`).toBeGreaterThan(0.1);
        }
        const court = g.filter((l) => l.layer === 'courtyard' && l.kind === 'line') as { x1: number; y1: number }[];
        expect(Math.max(...court.map((l) => l.x1))).toBeGreaterThanOrEqual(Math.max(body.w / 2, ...pads.map((p) => p.x + p.w / 2)) + 0.24);
        expect(g.filter((l) => l.kind === 'circle' && l.layer === 'silk')).toHaveLength(pads.length > 2 ? 1 : 0);
      }
    }
    expect(bodySolids(padsFor(spec()), { w: 3, l: 4, h: 0 })).toEqual([]);
  });
});

describe('checking a part', () => {
  const pads = padsFor(spec({ pins: 4 }));
  const pins = parsePinList('1 A\n2 B\n3 C\n4 D');
  it('finds nothing wrong with a complete one', () => {
    expect(checkPart(part({ pins, pads }))).toEqual([]);
  });
  it('names what is missing or cannot work', () => {
    const says = (o: Partial<OwnPart>) => checkPart(part({ pins, pads, ...o })).map((f) => `${f.severity}: ${f.text}`).join('\n');
    expect(says({ name: ' ' })).toMatch(/error: Give the part a name/);
    expect(says({ refPrefix: 'U1' })).toMatch(/error: The reference/);
    expect(says({ pins: [...pins, { ...pins[0] }] })).toMatch(/error: Pin 1 is there more than once/);
    expect(says({ pins: [...pins, { ...pins[0], number: '9' }] })).toMatch(/error: Pin 9 has no pad/);
    expect(says({ pins: pins.slice(0, 3) })).toMatch(/warning: Pad \d has no pin/);
    expect(says({ pads: [] })).toMatch(/warning: Without pads/);
    expect(says({ pads: [], pins: [] })).toMatch(/error: The part has neither/);
    expect(says({ pads: pads.map((p, i) => (i ? p : { ...p, w: 0 })) })).toMatch(/error: Pad 1 has no size/);
    expect(says({ pads: pads.map((p, i): Pad => (i ? p : { ...p, type: 'thru', drill: 2 })) })).toMatch(/error: Pad 1 needs a hole smaller/);
    expect(says({ pads: pads.map((p, i) => (i === 1 ? { ...p, y: pads[0].y } : p)) })).toMatch(/warning: Pads 1 and 2 touch/);
    expect(says({ pads: pads.map((p, i) => (i === 1 ? { ...p, y: pads[0].y + 0.65 } : p)) })).toMatch(/only 0\.05 mm apart/);
  });
});

describe('a copy of an existing part', () => {
  it('has the same pins and pads, and is drawn the same way', () => {
    for (const [s, f] of [['LM358', 'SOIC-8'], ['LED', 'LED_0603'], ['RP2040', 'QFN-56_7x7_P0.4_EP3.2'], ['L', 'L_Power_4.0x4.0'], ['Q_NMOS_GSD', 'SOT-23']]) {
      const sym = getBuiltinSymbol(s)!, fp = getBuiltinFootprint(f)!;
      const p = partFrom('own:copy', 'Copy', sym, fp);
      expect(checkPart(p).filter((x) => x.severity === 'error'), s).toEqual([]);
      const out = symbolOf(p);
      const key = (d: SymbolDef) => d.pins.map((k) => `${k.number} ${k.name} ${k.type} ${k.dir}`).sort();
      expect(key(out), s).toEqual(key(sym));
      expect(partFootprint(p).pads).toEqual(fp.pads);
      expect(partFootprint(p).graphics).toEqual(fp.graphics);
      expect(partFootprint(p).smd).toBe(fp.smd);
      if (s === 'LED' || s === 'L') expect(out.shapes).toEqual(sym.shapes);
    }
  });
  it('can be taken from a design whose part is no longer on the shelf', () => {
    const first = partFrom('own:D', 'D', getBuiltinSymbol('D'), getBuiltinFootprint('D_SMA'));
    const again = partFrom('own:D', 'D', symbolOf(first), partFootprint(first));
    expect(symbolOf(again).shapes).toEqual(getBuiltinSymbol('D')!.shapes);
    expect(again.pads).toEqual(first.pads);
    expect(again.body).toEqual(first.body);
  });
});

describe('the shelf', () => {
  const memory = () => {
    const m = new Map<string, string>();
    return { m, length: 0, key: () => null, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  it('keeps parts across a reload, in order, and tells whoever keeps the copies', () => {
    const store = memory();
    const a = new OwnParts(store, () => 5);
    const copies: string[] = [];
    a.onSave = (_s, json) => void copies.push(json);
    a.save(part({ id: 'own:b', name: 'b2' }));
    a.save(part({ id: 'own:a', name: 'A10' }));
    a.save(part({ id: 'own:b', name: 'B2' }));
    expect(new OwnParts(store).list().map((p) => p.name)).toEqual(['A10', 'B2']);
    expect(copies).toHaveLength(3);
    expect(readShelf(copies[2])!.parts).toEqual(a.list());
    a.remove('own:a');
    expect(new OwnParts(store).list().map((p) => p.name)).toEqual(['B2']);
    // Back from the copy; what was made since stays.
    a.save(part({ id: 'own:c', name: 'C' }));
    expect(a.restore(readShelf(copies[2])!.parts)).toBe(1);
    expect(a.list().map((p) => p.name)).toEqual(['A10', 'B2', 'C']);
    expect(a.restore(a.list())).toBe(0);
  });
  it('survives nonsense in the storage, and says when nothing can be stored', () => {
    for (const bad of [null, '', '{', '[]', '{"format":"circuit-studio","parts":[]}']) expect(readShelf(bad)).toBeNull();
    expect(readShelf(JSON.stringify({ format: 'circuit-studio-parts', parts: [{ id: 'x' }, null, part()] }))!.parts).toHaveLength(1);
    const full = { ...memory(), setItem: () => { throw Object.assign(new Error('q'), { name: 'QuotaExceededError' }); } };
    const shelf = new OwnParts(full);
    expect(() => shelf.save(part())).toThrow(/storage is full/);
    expect(shelf.list()).toEqual([]);
  });
  it('gives out an id that is free on the shelf and in the project', () => {
    const shelf = new OwnParts(null);
    shelf.save(part({ id: 'own:Chip_1' }));
    expect(shelf.freshId('Chip 1')).toBe('own:Chip_1_2');
    expect(shelf.freshId('  ')).toBe('own:part');
    expect(shelf.freshId('Z', { symbols: { 'own:Z': {} }, footprints: {} } as never)).toBe('own:Z_2');
  });
});

describe('in a design', () => {
  /** Who is connected to whom, whatever the nets are called. */
  const joined = (p: Project, skip: string[] = []): string[] => buildNetlist(p).netlist.nets.map((n) => n.pins.map((k) => `${k.ref}.${k.pin}`).filter((k) => !skip.includes(k)).sort().join(' ')).filter((s) => s.includes(' ')).sort();
  const chip = part({ id: 'own:Chip', name: 'Chip', pins: parsePinList('1 VIN\n2 GND\n3 EN\n4 OUT'), pads: padsFor(spec({ pins: 4 })) });

  it('is placed with its symbol, footprint and a board part that fits', () => {
    const p = produce(newProject(), (d) => {
      usePart(d, chip);
      const c = addComponent(d, undefined, { symbolId: chip.id, footprintId: chip.id, x: 50, y: 50 });
      const r = addComponent(d, undefined, { symbolId: 'R', x: 80, y: 50 });
      connectPinToNet(d, undefined, c.id, '4', 'A');
      connectPinToNet(d, undefined, r.id, '1', 'A');
      syncBoard(d);
    });
    const c = p.board.components.find((k) => k.ref === 'U1')!;
    expect(c.padNets).toEqual({ '4': 'A' });
    expect(boardDrift(p)).toEqual([]);
    expect(findByRef(p, 'U1')!.comp.value).toBe('Chip');
  });

  it('changes nothing in a project that has it already', () => {
    const p = produce(newProject(), (d) => {
      usePart(d, chip);
      addComponent(d, undefined, { symbolId: chip.id, footprintId: chip.id, x: 50, y: 50 });
    });
    expect(produce(p, (d) => usePart(d, chip))).toBe(p);
  });

  it('gets its footprint when that is added after it was placed', () => {
    const p = produce(newProject(), (d) => {
      usePart(d, { ...chip, pads: [] });
      addComponent(d, undefined, { symbolId: chip.id, x: 50, y: 50 });
    });
    expect(p.sheets[0].components[0].footprintId).toBeUndefined();
    expect(produce(p, (d) => usePart(d, chip)).sheets[0].components[0].footprintId).toBe(chip.id);
  });

  it('keeps every connection when its pins are rearranged, in a drawing with wires and one with names', () => {
    const named = sampleProject();
    const wired = arrangeSheet(named, named.sheets[0].id)!.project;
    expect(wired.sheets[0].wires.length).toBeGreaterThan(5);
    for (const [kind, p] of [['names', named], ['wires', wired]] as const) {
      for (const ref of ['U1', 'R1', 'C1', 'D1', 'J1'].filter((r) => findByRef(p, r))) {
        const before = findByRef(p, ref)!.comp;
        const own = partFrom('own:Other', 'Other', getBuiltinSymbol(before.symbolId), getBuiltinFootprint(before.footprintId!));
        // As different as can be: a box, pins in reverse order on other sides.
        const turned: OwnPart = { ...own, drawnAs: undefined, pins: [...own.pins].reverse().map((k, i) => ({ ...k, side: (['right', 'bottom', 'left', 'top'] as const)[i % 4] })) };
        const q = produce(p, (d) => swapSymbol(d, new Set([findByRef(d, ref)!.comp.id]), symbolOf(turned)));
        expect(joined(q), `${ref} ${kind}`).toEqual(joined(p));
        expect(findByRef(q, ref)!.comp.symbolId).toBe('own:Other');
        // Nothing is left lying about, and nothing new is wrong.
        const codes = (x: Project) => runErc(x).map((v) => v.code).sort();
        expect(codes(q), `${ref} ${kind}`).toEqual(codes(p));
      }
    }
  });

  it('keeps the connections between two parts that change together, and the marks on unused pins', () => {
    const p = produce(newProject(), (d) => {
      usePart(d, chip);
      const ids = [50, 110].map((x) => addComponent(d, undefined, { symbolId: chip.id, footprintId: chip.id, x, y: 50 }).id);
      const pins = ids.map((id) => componentPins(d, d.sheets[0].components.find((c) => c.id === id)!));
      // OUT of the first straight to OUT of the second by a wire without a name.
      const [a, b] = pins.map((l) => l.find((k) => k.pin.number === '4')!);
      d.sheets[0].wires.push({ id: 'w1', x1: a.x, y1: a.y, x2: a.x, y2: 20 }, { id: 'w2', x1: a.x, y1: 20, x2: b.x, y2: 20 }, { id: 'w3', x1: b.x, y1: 20, x2: b.x, y2: b.y });
      const en = pins[0].find((k) => k.pin.number === '3')!;
      d.sheets[0].noConnects.push({ id: 'n1', x: en.x, y: en.y });
    });
    expect(joined(p)).toEqual(['U1.4 U2.4']);
    const q = produce(p, (d) => usePart(d, { ...chip, pins: [...chip.pins].reverse().map((k) => ({ ...k, side: k.side === 'left' ? 'right' : 'left' })) }));
    expect(joined(q)).toEqual(['U1.4 U2.4']);
    const u1 = q.sheets[0].components.find((c) => c.ref === 'U1')!;
    const en = componentPins(q, u1).find((k) => k.pin.number === '3')!;
    expect(q.sheets[0].noConnects.map((n) => [n.x, n.y])).toEqual([[en.x, en.y]]);
  });

  it('keeps a connection that has no name, to a part that stays', () => {
    const p = produce(newProject(), (d) => {
      usePart(d, chip);
      const u = addComponent(d, undefined, { symbolId: chip.id, footprintId: chip.id, x: 50, y: 50 }), r = addComponent(d, undefined, { symbolId: 'R', x: 90, y: 50 });
      const a = componentPins(d, u).find((k) => k.pin.number === '4')!, b = componentPins(d, r)[0];
      d.sheets[0].wires.push({ id: 'w1', x1: a.x, y1: a.y, x2: b.x, y2: a.y }, { id: 'w2', x1: b.x, y1: a.y, x2: b.x, y2: b.y });
    });
    expect(joined(p)).toEqual(['R1.1 U1.4']);
    const q = produce(p, (d) => usePart(d, { ...chip, pins: [...chip.pins].reverse().map((k) => ({ ...k, side: 'left' })) }));
    expect(joined(q)).toEqual(['R1.1 U1.4']);
  });

  it('touches nothing on the sheet when only names or pads change', () => {
    const p = produce(sampleProject(), (d) => {
      const u = findByRef(d, 'U1')!.comp;
      swapSymbol(d, new Set([u.id]), symbolOf(partFrom('own:T', 'T', getBuiltinSymbol(u.symbolId), undefined)));
    });
    const own = partFrom('own:T', 'T', p.symbols['own:T'], undefined);
    const q = produce(p, (d) => usePart(d, { ...own, description: 'new', pins: own.pins.map((k) => ({ ...k, type: 'passive' })) }));
    expect(q.sheets).toEqual(p.sheets);
    expect(q.symbols['own:T'].pins.every((k) => k.type === 'passive')).toBe(true);
  });

  it('lets go of the net of a pin that no longer exists', () => {
    const p = sampleProject();
    const u = findByRef(p, 'U1')!.comp;
    const own = partFrom('own:S', 'S', getBuiltinSymbol(u.symbolId), undefined);
    const q = produce(p, (d) => swapSymbol(d, new Set([u.id]), symbolOf({ ...own, pins: own.pins.filter((k) => k.number !== '3') })));
    expect(joined(q)).toEqual(joined(p, ['U1.3']).filter((s) => s.includes(' ')));
  });
});
