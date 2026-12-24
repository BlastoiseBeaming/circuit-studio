// Undo steps of the project: what belongs to one step, and what Undo gives back.
import { describe, expect, it } from 'vitest';
import { newProject } from './project';
import { DocStore } from './store';

const named = (d: DocStore): string => d.get().name;
const rename = (d: DocStore, name: string, transient = false): void => d.update((p) => { p.name = name; }, { transient });

describe('work that comes in pieces', () => {
  it('is one undo step, though every piece is closed as soon as it is done', () => {
    const d = new DocStore(newProject('start'));
    rename(d, 'by hand');
    // The first piece is a step of its own.
    rename(d, 'piece 1', true);
    d.commit();
    const step = d.undoTarget();
    expect(step?.name).toBe('by hand');
    // Later pieces join it: Undo still leads back to before the first.
    rename(d, 'piece 2', true);
    d.extend();
    rename(d, 'piece 3', true);
    rename(d, 'piece 3b', true);
    d.extend();
    expect(d.undoTarget()).toBe(step);
    d.undo();
    expect(named(d)).toBe('by hand');
    d.redo();
    expect(named(d)).toBe('piece 3b');
    d.undo();
    d.undo();
    expect(named(d)).toBe('start');
    expect(d.canUndo()).toBe(false);
  });

  it('gives Undo what is on screen, also between two pieces', () => {
    const d = new DocStore(newProject('start'));
    rename(d, 'by hand');
    rename(d, 'piece 1', true);
    d.commit();
    // Pressed in the middle: the pieces so far go, and nothing made before them.
    d.undo();
    expect(named(d)).toBe('by hand');
    expect(d.canUndo()).toBe(true);
  });

  it('forgets what could be redone, like any new edit, and does nothing when nothing is open', () => {
    const d = new DocStore(newProject('start'));
    rename(d, 'one');
    rename(d, 'two');
    d.undo();
    expect(d.canRedo()).toBe(true);
    // Nothing open: nothing changes, and Redo is still there.
    const version = d.historyVersion;
    d.extend();
    expect([d.canRedo(), d.historyVersion]).toEqual([true, version]);
    // A piece added on top of what is there now: what was undone cannot come back over it.
    rename(d, 'one and a piece', true);
    d.extend();
    expect(d.canRedo()).toBe(false);
    d.redo();
    expect(named(d)).toBe('one and a piece');
    d.undo();
    expect(named(d)).toBe('start');
  });
});
