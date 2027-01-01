// The ear-clipping triangulation that comes with three.js (a port of mapbox/earcut), used by itself:
// the module has no imports, so it brings none of the 3D library along.
declare module 'three/src/extras/lib/earcut.js' {
  /** Triangles of a polygon with holes: `data` is x, y pairs, `holeIndices` where each hole starts (in points). Returns point indices, three per triangle. */
  export default function earcut(data: ArrayLike<number>, holeIndices?: ArrayLike<number> | null, dim?: number): number[];
}
