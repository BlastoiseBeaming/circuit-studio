// Turns the shared solid description (assembly.ts) into three.js meshes, and
// exports them as GLB / STL / OBJ. The scene is Z-up, millimetres.
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { OBJExporter } from 'three/addons/exporters/OBJExporter.js';
import type { Project } from '../core/types';
import { withZoneFills } from '../core/zones';
import { type Assembly, type PathVertex, type Solid3, buildAssembly, pathToPoly } from './assembly';
import { type MaskStyle, paintBoardFace } from './boardTexture';
import { cachedObj, fitMesh, type PartMesh } from './easyedaMesh';
import { findFootprint } from '../library';

const METALS = new Set(['#c9ccd1', '#d4a94a', '#b9bcc4']);

function shapeFrom(outer: PathVertex[], holes: PathVertex[][]): THREE.Shape {
  const toPath = <T extends THREE.Path>(target: T, pts: number[]): T => {
    target.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) target.lineTo(pts[i], pts[i + 1]);
    target.closePath();
    return target;
  };
  const shape = toPath(new THREE.Shape(), pathToPoly(outer, 0.02));
  for (const h of holes) shape.holes.push(toPath(new THREE.Path(), pathToPoly(h, 0.02)));
  return shape;
}

export class MeshBuilder {
  private materials = new Map<string, THREE.MeshStandardMaterial>();
  private disposables: { dispose(): void }[] = [];

  material(color: string): THREE.MeshStandardMaterial {
    let m = this.materials.get(color);
    if (!m) {
      const metal = METALS.has(color.toLowerCase());
      m = new THREE.MeshStandardMaterial({ color, metalness: metal ? 0.85 : 0.05, roughness: metal ? 0.32 : 0.62 });
      this.materials.set(color, m);
      this.disposables.push(m);
    }
    return m;
  }

  solid(s: Solid3): THREE.Mesh | null {
    if (s.kind === 'prism') {
      const depth = s.z1 - s.z0;
      if (depth <= 1e-6 || s.outer.length < 2) return null;
      const geo = new THREE.ExtrudeGeometry(shapeFrom(s.outer, s.holes), { depth, bevelEnabled: false, curveSegments: 1 });
      geo.translate(0, 0, s.z0);
      this.disposables.push(geo);
      return new THREE.Mesh(geo, this.material(s.color));
    }
    const a = new THREE.Vector3(...s.p0);
    const b = new THREE.Vector3(...s.p1);
    const len = a.distanceTo(b);
    if (len <= 1e-6 || s.r <= 1e-6) return null;
    const geo = new THREE.CylinderGeometry(s.r, s.r, len, 28);
    this.disposables.push(geo);
    const mesh = new THREE.Mesh(geo, this.material(s.color));
    mesh.position.copy(a).add(b).multiplyScalar(0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
    return mesh;
  }

  /** One group per part, named after its reference designator. */
  assembly(asm: Assembly): THREE.Group {
    const root = new THREE.Group();
    root.name = asm.name || 'board';
    for (const part of asm.parts) {
      const g = new THREE.Group();
      g.name = part.name;
      for (const s of part.solids) {
        const m = this.solid(s);
        if (m) g.add(m);
      }
      root.add(g);
    }
    return root;
  }

  /** Thin textured skins just above the top face and just below the bottom face. */
  boardFaces(project: Project, asm: Assembly, style: MaskStyle): THREE.Group {
    const g = new THREE.Group();
    g.name = 'PCB faces';
    const pcb = asm.parts.find((p) => p.name === 'PCB')?.solids[0];
    if (!pcb || pcb.kind !== 'prism') return g;
    const shape = shapeFrom(pcb.outer, pcb.holes);
    for (const side of ['top', 'bottom'] as const) {
      const tex = paintBoardFace(withZoneFills(project), side, style);
      const texture = new THREE.CanvasTexture(tex.canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = 8;
      const geo = new THREE.ShapeGeometry(shape, 1);
      // Map world XY onto the canvas: u runs with board X, v runs up while board Y runs down.
      const pos = geo.attributes.position;
      const uv = new Float32Array(pos.count * 2);
      const yMin = -(tex.y + tex.h);
      for (let i = 0; i < pos.count; i++) {
        uv[i * 2] = (pos.getX(i) - tex.x) / tex.w;
        uv[i * 2 + 1] = (pos.getY(i) - yMin) / tex.h;
      }
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.translate(0, 0, side === 'top' ? asm.thickness + 0.004 : -0.004);
      const mat = new THREE.MeshStandardMaterial({ map: texture, metalness: 0.15, roughness: 0.5, side: THREE.DoubleSide });
      this.disposables.push(geo, mat, texture);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = side === 'top' ? 'PCB top' : 'PCB bottom';
      g.add(mesh);
    }
    return g;
  }

  /** Detailed supplier model, in footprint-local space (Y up, Z out of the board). */
  partMesh(mesh: PartMesh): THREE.Group {
    const g = new THREE.Group();
    for (const part of mesh.parts) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
      geo.computeVertexNormals();
      this.disposables.push(geo);
      g.add(new THREE.Mesh(geo, this.material(part.color)));
    }
    return g;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.materials.clear();
  }
}

export interface BoardModel {
  root: THREE.Group;
  builder: MeshBuilder;
  assembly: Assembly;
}

/** Footprint-fitted supplier meshes, kept per footprint definition so each is fitted once. */
const fitted = new WeakMap<object, PartMesh>();

/** Model ids used on the board that have not been fetched yet. */
export function missingMeshes(project: Project): string[] {
  const out = new Set<string>();
  for (const c of project.board.components) {
    const uuid = findFootprint(project, c.footprintId)?.model?.meshRef?.uuid;
    if (uuid && cachedObj(uuid) === undefined) out.add(uuid);
  }
  return [...out];
}

export function buildBoardModel(project: Project, style: MaskStyle, opts: { components: boolean; detailed?: boolean }): BoardModel {
  const builder = new MeshBuilder();
  const assembly = buildAssembly(project, { boardOnly: !opts.components });
  const root = builder.assembly(assembly);
  // The bare laminate shows on the board's edge; the faces get the painted skins.
  const pcb = root.getObjectByName('PCB');
  pcb?.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = builder.material('#9c8f5e');
  });
  root.add(builder.boardFaces(project, assembly, style));
  // Swap the simple body of an imported part for the supplier's detailed model once it is loaded.
  if (opts.components && opts.detailed !== false) {
    for (const c of project.board.components) {
      const fp = findFootprint(project, c.footprintId);
      const uuid = fp?.model?.meshRef?.uuid;
      const raw = uuid ? cachedObj(uuid) : undefined;
      if (!fp || !raw) continue;
      let mesh = fitted.get(fp);
      if (!mesh) {
        mesh = fitMesh(raw, fp);
        fitted.set(fp, mesh);
      }
      const old = root.children.find((o) => o.name === c.ref);
      const g = builder.partMesh(mesh);
      g.name = c.ref;
      const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), (c.rot * Math.PI) / 180);
      if (c.side === 'bottom') {
        // Flipping to the back is a half turn about the part's own Y axis: mirrored in X and facing down.
        turn.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI));
        g.position.set(c.x, -c.y, 0);
      } else g.position.set(c.x, -c.y, assembly.thickness);
      g.quaternion.copy(turn);
      if (old) root.remove(old);
      root.add(g);
    }
  }
  return { root, builder, assembly };
}

// ------------------------------------------------------------------ export

/** Binary glTF. glTF is Y-up and in metres, so the model is turned and scaled on the way out. */
export async function exportGlb(root: THREE.Object3D): Promise<ArrayBuffer> {
  const wrap = new THREE.Group();
  wrap.name = root.name;
  const copy = root.clone(true);
  wrap.add(copy);
  wrap.rotation.x = -Math.PI / 2;
  wrap.scale.setScalar(0.001);
  wrap.updateMatrixWorld(true);
  const out = await new GLTFExporter().parseAsync(wrap, { binary: true });
  return out as ArrayBuffer;
}

/** Binary STL in millimetres, Z-up. Geometry only: STL carries no colours. */
export function exportStl(root: THREE.Object3D): ArrayBuffer {
  root.updateMatrixWorld(true);
  const solidOnly = root.clone(true);
  // The painted skins are zero-thickness and would make the mesh non-manifold.
  solidOnly.getObjectByName('PCB faces')?.removeFromParent();
  solidOnly.updateMatrixWorld(true);
  const data = new STLExporter().parse(solidOnly, { binary: true }) as DataView;
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

export function exportObj(root: THREE.Object3D): string {
  root.updateMatrixWorld(true);
  const solidOnly = root.clone(true);
  solidOnly.getObjectByName('PCB faces')?.removeFromParent();
  solidOnly.updateMatrixWorld(true);
  return new OBJExporter().parse(solidOnly);
}
