// KiCad writes its files as nested lists: (name value (name value ...) ...).
// This reads such text into arrays, and has the few helpers the importers use
// to look inside them. Words, numbers and quoted strings all come out as
// strings; which is which follows from where they stand.

export type Sx = string | Sx[];
export type SxList = Sx[];

const SPACE = new Set([' ', '\t', '\n', '\r', '\f', '\v']);
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"' };

/** The one list a KiCad file is. Throws, saying where, when the text is not well formed. */
export function readSx(text: string): SxList {
  const n = text.length;
  let i = 0;
  const where = (): string => `line ${text.slice(0, i).split('\n').length}`;
  const skip = (): void => {
    while (i < n && (SPACE.has(text[i]) || text[i] === '\uFEFF')) i++;
  };
  skip();
  if (text[i] !== '(') throw new Error('this is not a KiCad file: it does not start with a bracket');
  const stack: SxList[] = [];
  let root: SxList | null = null;
  while (i < n) {
    skip();
    if (i >= n) break;
    const ch = text[i];
    if (ch === '(') {
      if (root && !stack.length) throw new Error(`there is text after the end of the file's content (${where()})`);
      const list: SxList = [];
      if (stack.length) stack[stack.length - 1].push(list);
      else root = list;
      stack.push(list);
      i++;
    } else if (ch === ')') {
      if (!stack.length) throw new Error(`a closing bracket has no opening one (${where()})`);
      stack.pop();
      i++;
    } else {
      if (!stack.length) throw new Error(`there is text after the end of the file's content (${where()})`);
      let s = '';
      if (ch === '"') {
        i++;
        let from = i;
        for (;;) {
          if (i >= n) throw new Error('a quoted text is not closed before the file ends');
          const c = text[i];
          if (c === '"') break;
          if (c === '\\') {
            s += text.slice(from, i);
            const e = text[i + 1];
            s += ESCAPES[e] ?? e ?? '';
            i += 2;
            from = i;
          } else i++;
        }
        s += text.slice(from, i);
        i++;
      } else {
        const from = i;
        while (i < n && !SPACE.has(text[i]) && text[i] !== '(' && text[i] !== ')') i++;
        s = text.slice(from, i);
      }
      stack[stack.length - 1].push(s);
    }
  }
  if (stack.length || !root) throw new Error('the file ends before all its brackets are closed: it is cut off');
  return root;
}

/** The word a list begins with. */
export const tag = (node: Sx | undefined): string => (Array.isArray(node) && typeof node[0] === 'string' ? node[0] : '');

/** The lists inside a list that begin with the given word. */
export function kids(node: Sx | undefined, name: string): SxList[] {
  if (!Array.isArray(node)) return [];
  const out: SxList[] = [];
  for (let i = 1; i < node.length; i++) {
    const c = node[i];
    if (Array.isArray(c) && c[0] === name) out.push(c);
  }
  return out;
}

/** The first list inside a list that begins with the given word. */
export function kid(node: Sx | undefined, name: string): SxList | undefined {
  if (!Array.isArray(node)) return undefined;
  for (let i = 1; i < node.length; i++) {
    const c = node[i];
    if (Array.isArray(c) && c[0] === name) return c;
  }
  return undefined;
}

/** The text at a place in a list (1 is the first after its name); undefined when a list or nothing stands there. */
export const str = (node: Sx | undefined, at = 1): string | undefined => {
  const v = Array.isArray(node) ? node[at] : undefined;
  return typeof v === 'string' ? v : undefined;
};

/** The number at a place in a list. */
export function num(node: Sx | undefined, at = 1, fallback = 0): number {
  const s = str(node, at);
  if (s === undefined || s === '') return fallback;
  const v = Number(s);
  return Number.isFinite(v) ? v : fallback;
}

/** Every number that stands directly in a list. */
export function nums(node: Sx | undefined): number[] {
  if (!Array.isArray(node)) return [];
  const out: number[] = [];
  for (let i = 1; i < node.length; i++) {
    const c = node[i];
    if (typeof c === 'string' && c !== '' && Number.isFinite(Number(c))) out.push(Number(c));
  }
  return out;
}

/**
 * A switch that KiCad writes either as a bare word (`hide`) or, in newer files, as a list
 * (`(hide yes)`). Words before `from` are the item's own texts and are not looked at.
 */
export function flag(node: Sx | undefined, name: string, from = 1): boolean {
  if (!Array.isArray(node)) return false;
  for (let i = from; i < node.length; i++) {
    const c = node[i];
    if (c === name) return true;
    if (Array.isArray(c) && c[0] === name) return c[1] !== 'no';
  }
  return false;
}

/** The x,y pairs of a `(pts (xy 1 2) (xy 3 4))` list, flat. */
export function points(node: Sx | undefined): number[] {
  const out: number[] = [];
  for (const p of kids(kid(node, 'pts') ?? node, 'xy')) out.push(num(p, 1), num(p, 2));
  return out;
}

/** A property by its name: `(property "Reference" "R1" ...)`. */
export function prop(node: Sx | undefined, name: string): string | undefined {
  for (const p of kids(node, 'property')) if (p[1] === name) return str(p, 2);
  return undefined;
}
