// Warnings of the board check that somebody looked into and found harmless here.
//
// A warning is known again by what it is about: its kind and the things it names. While those stay
// it stays set aside; when the copper is laid anew the things are others, and it speaks up again.
// Errors cannot be accepted: a short stays a short.
import type { AcceptedWarning, Board, Violation } from './types';

/** What a warning is about, as text: the same for the same warning every time the board is checked. */
export function warningKey(v: Violation): string {
  const ids = [...new Set(v.ids ?? [])].sort();
  return ids.length ? `${v.code}|${ids.join(',')}` : `${v.code}|@${(v.x ?? 0).toFixed(1)},${(v.y ?? 0).toFixed(1)}|${v.layer ?? ''}`;
}

/** A short name to call a warning by, made from its key. */
export function warningName(v: Violation): string {
  let h = 0x811c9dc5;
  for (const ch of warningKey(v)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return `w${h.toString(36).padStart(7, '0')}`;
}

/** The same list with the accepted warnings marked as such. */
export function markAccepted(list: Violation[], accepted: readonly AcceptedWarning[] | undefined): Violation[] {
  if (!accepted?.length) return list;
  const notes = new Map(accepted.map((a): [string, string] => [a.key, a.note]));
  return list.map((v) => {
    const note = v.severity === 'warning' ? notes.get(warningKey(v)) : undefined;
    return note === undefined ? v : { ...v, accepted: { note } };
  });
}

/**
 * Sets warnings aside, with the reason. `now` is everything the check says at present: what was
 * accepted earlier and answers to none of it any more is let go, so the list does not grow for ever.
 */
export function acceptWarnings(board: Board, now: readonly Violation[], which: readonly Violation[], note: string): void {
  const live = new Set(now.filter((v) => v.severity === 'warning').map(warningKey));
  const keys = [...new Set(which.filter((v) => v.severity === 'warning').map(warningKey))];
  const all = [...(board.accepted ?? []).filter((a) => live.has(a.key) && !keys.includes(a.key)), ...keys.map((key) => ({ key, note }))];
  if (all.length) board.accepted = all;
  else delete board.accepted;
}

/** Makes accepted warnings count again. */
export function bringBack(board: Board, which: readonly Violation[]): void {
  const keys = new Set(which.map(warningKey));
  const left = (board.accepted ?? []).filter((a) => !keys.has(a.key));
  if (left.length) board.accepted = left;
  else delete board.accepted;
}
