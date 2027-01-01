// How much copper a piece of a pour has across, between the things that lie in it.
//
// A track says its width. A pour has holes for every pad and via of another net, and a current
// goes round all of them at once: what counts between two places is the narrowest section across
// ALL the ways between them together, not the width of any one passage. (`narrowestBetween` in
// zones.ts measures one passage, the widest: right for saying where an area is pinched, too harsh
// for a plane with a row of holes across it, which is many narrow passages side by side.)
//
// So the piece is cut into triangles whose corners all lie on its rim (its outline and the rims of
// its holes: no point is put inside the copper), and the triangles are made as even as such can be
// (Delaunay, by turning edges round). Every edge between two triangles then runs from rim to rim,
// which makes it a place where the copper could be cut across, and it is as wide as it is long. A
// triangle with one side on the rim is a passage between its other two sides, as wide as its third
// corner is far from that side: in a strip, that is the width of the strip, however the edges
// across it slant. Long straight stretches of rim get points every half millimetre, because a cut
// across a strip ends in the middle of its two long sides, where there is no corner.
// Current through the piece is then current through these triangles and edges, and the least that
// any cut across has to sever is found as a flow, by the code that does it for tracks and vias
// (`carried` in flow.ts).
//
// Most of a piece is wide. Triangles that hang together across edges at least `wide` long are one
// part, so that what is left for the flow is the few narrow places and the parts between them.
//
// A narrow place is also so long, the way the current goes: a short one loses its heat into the
// wide copper at its ends and carries far more than a long strip of its width. Each place says its
// length in widths of its own (`long`), and which parts have room enough to take heat (`wide`);
// `withPourWidths` in flow.ts makes amperes of that.
import earcut from 'three/src/extras/lib/earcut.js';

export interface PourGraph {
  /**
   * The places of the piece. A part of wide copper carries whatever comes (`width` Infinity); a narrow
   * place is as many mm of copper across as its `width`, and lies at x, y. `long` is how long the place
   * is the way the current goes, in widths of its own (mm per mm): what a neck is judged by. A part with
   * room for a square of the wide width is `wide` copper: heat goes into it as into a pad.
   */
  places: { width: number; x: number; y: number; long: number; wide: boolean }[];
  /** Which places touch: current gets from one to the other. */
  links: [number, number][];
  /** The same as lists: the places each place touches. */
  beside: number[][];
  /** The place a point of the copper lies in: the part, or the narrow triangle. -1 where there is no copper. */
  at(x: number, y: number): number;
  /**
   * The places that something standing at a point is joined to: its part; or, where it stands in a narrow
   * passage, what lies at either end of that passage (current that starts in the middle of a passage does
   * not have to get through it). None where there is no copper.
   */
  reach(x: number, y: number): number[];
  /** The part with the most copper: the body of the pour, which is what "in the pour" means. */
  body: number;
  /** The places that have a corner where `there` says: those on the rim of a window the piece was cut out by. */
  touching(there: (x: number, y: number) => boolean): number[];
}

const dist = (ax: number, ay: number, bx: number, by: number): number => Math.hypot(bx - ax, by - ay);
/** How far a point is from a stretch of straight line. */
function toSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
  const t = len > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return dist(px, py, ax + t * dx, ay + t * dy);
}

/** A straight stretch of rim longer than this gets points put along it, mm. */
const STEP = 0.5;
/** Edges are turned round no more often than this for one piece. Never reached: what stops it if the turning should not end. */
const MOST_TURNS = 50_000_000;
/** How often edges were turned round, and how many pieces were cut up: for tests and for measuring. */
export const sectionWork = { turns: 0, pieces: 0, ms: 0, corners: 0 };

const graphs = new WeakMap<number[][], Map<number, PourGraph>>();

/**
 * One piece of a fill (its outline, then its holes, as x, y lists) as parts of wide copper and the narrow
 * places between them; `wide` is the width in mm from which copper counts as wide. Remembered for the
 * piece: a fill that has not changed is the same list.
 */
export function pourGraph(region: number[][], wide: number): PourGraph {
  let known = graphs.get(region);
  if (!known) graphs.set(region, (known = new Map()));
  const have = known.get(wide);
  if (have) return have;
  const t0 = performance.now();
  const made = build(region, wide);
  sectionWork.ms += performance.now() - t0;
  sectionWork.corners += region.reduce((n, ring) => n + ring.length / 2, 0);
  known.set(wide, made);
  return made;
}

function build(region: number[][], wide: number): PourGraph {
  // Corners, ring by ring; a ring given with its first corner again at the end has it once here.
  const xy: number[] = [], holes: number[] = [];
  // Two corners as one number, for a side: corners are numbered below 2^26.
  const BASE = 67108864;
  const key = (a: number, b: number): number => (a < b ? a * BASE + b : b * BASE + a);
  /** The sides that are the rim of the copper: from one corner of a ring to the next. */
  const rim = new Set<number>();
  region.forEach((ring, r) => {
    let n = ring.length / 2;
    if (n > 1 && ring[0] === ring[2 * n - 2] && ring[1] === ring[2 * n - 1]) n--;
    if (n < 3) return;
    const start = xy.length / 2;
    if (r > 0) holes.push(start);
    for (let i = 0; i < 2 * n; i++) xy.push(ring[i]);
    for (let i = 0; i < n; i++) rim.add(key(start + i, start + ((i + 1) % n)));
  });
  let cut = xy.length >= 6 ? earcut(xy, holes, 2) : [];
  const X = (i: number): number => xy[2 * i], Y = (i: number): number => xy[2 * i + 1];
  const orient = (a: number, b: number, c: number): number => (X(b) - X(a)) * (Y(c) - Y(a)) - (Y(b) - Y(a)) * (X(c) - X(a));

  // Where corners lie in one line, ear clipping can leave a triangle whose side runs past a corner that the
  // triangles on its other side end at: the two sides of that line would not know of each other. Such a side
  // (one triangle has it, and it is no side of the rim) is divided at the corner that lies on it.
  for (let pass = 0; pass < 50; pass++) {
    const count = new Map<number, number>();
    for (let t = 0; t < cut.length; t += 3) {
      for (let i = 0; i < 3; i++) {
        const k = key(cut[t + i], cut[t + ((i + 1) % 3)]);
        count.set(k, (count.get(k) ?? 0) + 1);
      }
    }
    // The corner that lies on such a side is an end of other such sides: the shorter ones along it.
    const loose = new Set<number>();
    for (const [k, n] of count) if (n === 1 && !rim.has(k)) (loose.add(Math.floor(k / BASE)), loose.add(k % BASE));
    if (!loose.size) break;
    const next: number[] = [];
    let mended = false;
    for (let t = 0; t < cut.length; t += 3) {
      let [a, b, c] = [cut[t], cut[t + 1], cut[t + 2]];
      let on = -1;
      for (let turn = 0; turn < 3 && on < 0; turn++) {
        if (count.get(key(a, b)) === 1 && !rim.has(key(a, b))) {
          for (const m of loose) {
            if (on >= 0) break;
            if (m === a || m === b || m === c) continue;
            if (toSegment(X(m), Y(m), X(a), Y(a), X(b), Y(b)) < 1e-7) on = m;
          }
        }
        if (on < 0) [a, b, c] = [b, c, a];
      }
      if (on < 0) next.push(a, b, c);
      else {
        next.push(a, on, c, on, b, c);
        mended = true;
      }
    }
    cut = next;
    if (!mended) break;
  }

  // Which triangles lie on either side of an edge.
  const tri: number[] = cut.slice();
  const sides = new Map<number, number[]>();
  const corners = (t: number): [number, number, number] => [tri[3 * t], tri[3 * t + 1], tri[3 * t + 2]];
  const edgesOf = (t: number): [number, number][] => {
    const [a, b, c] = corners(t);
    return [[a, b], [b, c], [c, a]];
  };
  for (let t = 0; t < tri.length / 3; t++) {
    for (const [a, b] of edgesOf(t)) {
      const k = key(a, b), e = sides.get(k);
      if (e) e.push(t);
      else sides.set(k, [t]);
    }
  }

  // Make the triangles as even as they can be: an edge between two triangles is turned round when the far corner
  // of the one lies inside the circle through the corners of the other. Edges on the rim stay: they are the copper's own.
  const third = (t: number, a: number, b: number): number => corners(t).find((v) => v !== a && v !== b)!;
  const todo: [number, number][] = [];
  let turns = 0;
  const settle = (): void => {
    // Every turn makes the triangles more even by a margin, so this ends; the count is there in case it should not.
    while (todo.length && turns < MOST_TURNS) {
      const [a, b] = todo.pop()!;
      const e2 = sides.get(key(a, b));
      if (!e2 || e2.length !== 2) continue;
      const [t1, t2] = e2, c = third(t1, a, b), d = third(t2, a, b);
      if (c === undefined || d === undefined || c === d) continue;
      // Only where the four corners make a shape without a dent can the edge be turned round.
      const o1 = orient(c, a, d), o2 = orient(c, d, b);
      if (!(o1 * o2 > 0)) continue;
      if (!inCircle(X(a), Y(a), X(b), Y(b), X(c), Y(c), X(d), Y(d))) continue;
      // The two triangles on a-b become the two on c-d.
      tri[3 * t1] = a; tri[3 * t1 + 1] = d; tri[3 * t1 + 2] = c;
      tri[3 * t2] = d; tri[3 * t2 + 1] = b; tri[3 * t2 + 2] = c;
      sides.delete(key(a, b));
      sides.set(key(c, d), [t1, t2]);
      const swap = (p: number, q: number, from: number, to: number): void => {
        const e = sides.get(key(p, q));
        if (e) e[e.indexOf(from)] = to;
      };
      swap(b, c, t1, t2);
      swap(a, d, t2, t1);
      todo.push([a, c], [c, b], [b, d], [d, a]);
      turns++;
    }
    todo.length = 0;
  };
  for (const [k, e] of sides) if (e.length === 2) todo.push([Math.floor(k / BASE), k % BASE]);
  settle();

  // Points along the long stretches of rim: a side on the rim that is too long is halved, the triangle on it with
  // it, and the triangles round the new point are made even again before the next (all at once at the end would
  // mean turning a fan of slivers round edge by edge, which takes as many turns as the square of their number).
  const long: [number, number][] = [];
  for (const [k, e] of sides) {
    const a = Math.floor(k / BASE), b = k % BASE;
    if (e.length === 1 && rim.has(key(a, b)) && dist(X(a), Y(a), X(b), Y(b)) > STEP) long.push([a, b]);
  }
  while (long.length) {
    const [a, b] = long.pop()!, e = sides.get(key(a, b))!, t = e[0], c = third(t, a, b);
    const m = xy.length / 2, t2 = tri.length / 3;
    xy.push((X(a) + X(b)) / 2, (Y(a) + Y(b)) / 2);
    tri[3 * t] = a; tri[3 * t + 1] = m; tri[3 * t + 2] = c;
    tri.push(m, b, c);
    sides.delete(key(a, b));
    sides.set(key(a, m), [t]);
    sides.set(key(m, b), [t2]);
    sides.set(key(m, c), [t, t2]);
    const far = sides.get(key(b, c))!;
    far[far.indexOf(t)] = t2;
    todo.push([a, c], [b, c]);
    settle();
    if (dist(X(a), Y(a), X(m), Y(m)) > STEP) long.push([a, m], [m, b]);
  }
  const T = tri.length / 3;

  // A triangle with one side on the rim lets through what fits between that side and its far corner.
  const pass = new Float64Array(T).fill(Infinity);
  for (let t = 0; t < T; t++) {
    const rim = edgesOf(t).filter(([a, b]) => (sides.get(key(a, b))?.length ?? 0) < 2);
    if (rim.length !== 1) continue;
    const [a, b] = rim[0], c = third(t, a, b);
    pass[t] = toSegment(X(c), Y(c), X(a), Y(a), X(b), Y(b));
  }

  // Triangles that are wide themselves and hang together across wide edges are one part.
  const part = Array.from({ length: T }, (_, t) => t);
  const find = (t: number): number => (part[t] === t ? t : (part[t] = find(part[t])));
  const inner: { a: number; b: number; t1: number; t2: number; width: number }[] = [];
  for (const [k, s] of sides) {
    if (s.length !== 2) continue;
    const a = Math.floor(k / BASE), b = k % BASE;
    inner.push({ a, b, t1: s[0], t2: s[1], width: dist(X(a), Y(a), X(b), Y(b)) });
  }
  for (const e of inner) if (e.width >= wide && pass[e.t1] >= wide && pass[e.t2] >= wide) part[find(e.t1)] = find(e.t2);

  const places: PourGraph['places'] = [], links: [number, number][] = [];
  const area = (t: number): number => Math.abs(orient(...corners(t))) / 2;
  /** How long a triangle is the way the current goes through it, in its own widths. */
  const longOf = (t: number): number => {
    // A passage along the rim: half its side on the rim, over what fits across.
    if (pass[t] < Infinity) return area(t) / (pass[t] * pass[t]);
    const [a, b, c] = corners(t), most = Math.max(dist(X(a), Y(a), X(b), Y(b)), dist(X(b), Y(b), X(c), Y(c)), dist(X(c), Y(c), X(a), Y(a)));
    return area(t) / (most * most);
  };
  const middle = (t: number): [number, number] => {
    const [a, b, c] = corners(t);
    return [(X(a) + X(b) + X(c)) / 3, (Y(a) + Y(b) + Y(c)) / 3];
  };
  /** The place of each triangle: its part, or itself where it is a narrow passage. */
  const placeOf = new Int32Array(T).fill(-1), size: number[] = [];
  for (let t = 0; t < T; t++) {
    const root = find(t);
    if (placeOf[root] < 0) {
      placeOf[root] = places.length;
      const [x, y] = middle(root);
      places.push({ width: pass[root] >= wide ? Infinity : pass[root], x, y, long: 0, wide: false });
      size.push(0);
    }
    placeOf[t] = placeOf[root];
    size[placeOf[t]] += area(t);
    places[placeOf[t]].long += longOf(t);
  }
  for (let p = 0; p < places.length; p++) {
    if (places[p].width !== Infinity || size[p] < wide * wide) continue;
    places[p].wide = true;
    places[p].long = 0;
  }
  /** The narrow edges that are places of their own: the place, and its two corners. */
  const gaps: [number, number, number][] = [];
  const linked = new Set<number>();
  const link = (p: number, q: number): void => {
    const k = p < q ? p * (places.length + inner.length + 1) + q : q * (places.length + inner.length + 1) + p;
    if (p === q || linked.has(k)) return;
    linked.add(k);
    links.push([p, q]);
  };
  for (const e of inner) {
    const p = placeOf[e.t1], q = placeOf[e.t2];
    if (p === q) continue;
    if (e.width >= wide) link(p, q);
    else {
      // A narrow edge is a place of its own between the two it parts.
      places.push({ width: e.width, x: (X(e.a) + X(e.b)) / 2, y: (Y(e.a) + Y(e.b)) / 2, long: 0, wide: false });
      links.push([p, places.length - 1], [places.length - 1, q]);
      gaps.push([places.length - 1, e.a, e.b]);
    }
  }
  let body = 0;
  for (let p = 1; p < size.length; p++) if (size[p] > size[body]) body = p;

  // Where a point lies: the triangles by squares of the board, so that few have to be asked.
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (let i = 0; i < xy.length / 2; i++) {
    x1 = Math.min(x1, X(i)); x2 = Math.max(x2, X(i));
    y1 = Math.min(y1, Y(i)); y2 = Math.max(y2, Y(i));
  }
  const cell = Math.max(0.5, Math.sqrt(((x2 - x1) * (y2 - y1)) / Math.max(T, 1)) * 2);
  const cols = Math.max(1, Math.ceil((x2 - x1) / cell)), rows = Math.max(1, Math.ceil((y2 - y1) / cell));
  const buckets = new Map<number, number[]>();
  const col = (x: number): number => Math.max(0, Math.min(cols - 1, Math.floor((x - x1) / cell))), row = (y: number): number => Math.max(0, Math.min(rows - 1, Math.floor((y - y1) / cell)));
  for (let t = 0; t < T; t++) {
    const [a, b, c] = corners(t);
    for (let j = row(Math.min(Y(a), Y(b), Y(c))); j <= row(Math.max(Y(a), Y(b), Y(c))); j++) {
      for (let i = col(Math.min(X(a), X(b), X(c))); i <= col(Math.max(X(a), X(b), X(c))); i++) {
        const k = j * cols + i, list = buckets.get(k);
        if (list) list.push(t);
        else buckets.set(k, [t]);
      }
    }
  }
  const at = (x: number, y: number): number => {
    if (!T || x < x1 - 1e-6 || x > x2 + 1e-6 || y < y1 - 1e-6 || y > y2 + 1e-6) return -1;
    for (const t of buckets.get(row(y) * cols + col(x)) ?? []) {
      const [a, b, c] = corners(t);
      const d1 = (X(b) - X(a)) * (y - Y(a)) - (Y(b) - Y(a)) * (x - X(a)), d2 = (X(c) - X(b)) * (y - Y(b)) - (Y(c) - Y(b)) * (x - X(b)), d3 = (X(a) - X(c)) * (y - Y(c)) - (Y(a) - Y(c)) * (x - X(c));
      const eps = 1e-9;
      if ((d1 >= -eps && d2 >= -eps && d3 >= -eps) || (d1 <= eps && d2 <= eps && d3 <= eps)) return placeOf[t];
    }
    return -1;
  };
  const beside = places.map((): number[] => []);
  for (const [p, q] of links) {
    beside[p].push(q);
    beside[q].push(p);
  }
  const reach = (x: number, y: number): number[] => {
    const p = at(x, y);
    return p < 0 ? [] : places[p].width === Infinity || !beside[p].length ? [p] : beside[p];
  };
  sectionWork.turns += turns;
  sectionWork.pieces++;
  const touching = (there: (x: number, y: number) => boolean): number[] => {
    const found = new Set<number>(), on = (i: number): boolean => there(X(i), Y(i));
    for (let t = 0; t < T; t++) if (on(tri[3 * t]) || on(tri[3 * t + 1]) || on(tri[3 * t + 2])) found.add(placeOf[t]);
    for (const [p, a, b] of gaps) if (on(a) || on(b)) found.add(p);
    return [...found];
  };
  return { places, links, beside, at, reach, body, touching };
}

/** Whether d lies inside the circle through a, b and c, by a margin that keeps four points on one circle from being turned back and forth. */
function inCircle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const adx = ax - dx, ady = ay - dy, bdx = bx - dx, bdy = by - dy, cdx = cx - dx, cdy = cy - dy;
  const det = (adx * adx + ady * ady) * (bdx * cdy - cdx * bdy) - (bdx * bdx + bdy * bdy) * (adx * cdy - cdx * ady) + (cdx * cdx + cdy * cdy) * (adx * bdy - bdx * ady);
  const turn = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const scale = (adx * adx + ady * ady + bdx * bdx + bdy * bdy + cdx * cdx + cdy * cdy) ** 2;
  return (turn > 0 ? det : -det) > 1e-9 * scale;
}
