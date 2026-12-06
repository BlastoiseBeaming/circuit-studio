// Interactive 3D view of the board with its parts, plus model export.
import { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { doc, useDoc } from '../core/store';
import { downloadBlob, safeFileName, toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { MASK_STYLES } from './boardTexture';
import { type BoardModel, buildBoardModel, exportGlb, exportObj, exportStl, missingMeshes } from './meshes';
import { loadObj } from './easyedaMesh';

interface Stage {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  render: () => void;
}

export function Viewer3D() {
  const board = useDoc((p) => p.board);
  const footprints = useDoc((p) => p.footprints);
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<Stage | null>(null);
  const model = useRef<BoardModel | null>(null);
  const framed = useRef(false);
  const [maskId, setMaskId] = useState('green');
  const [showParts, setShowParts] = useState(true);
  const [detailed, setDetailed] = useState(true);
  /** Bumped when a supplier model finishes loading, to rebuild the scene with it. */
  const [meshVersion, setMeshVersion] = useState(0);
  const [loadingMeshes, setLoadingMeshes] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // One-time renderer setup.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    } catch {
      setError('This browser could not start 3D graphics (WebGL). The 3D export buttons still work.');
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.82;
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.75;
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(60, -80, 140);
    scene.add(key, new THREE.AmbientLight(0xffffff, 0.25));
    const camera = new THREE.PerspectiveCamera(32, 1, 0.5, 5000);
    camera.up.set(0, 0, 1);
    camera.position.set(40, -90, 80);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = false;
    controls.zoomSpeed = 1.1;
    const render = () => renderer.render(scene, camera);
    controls.addEventListener('change', render);
    const resize = () => {
      const w = el.clientWidth, h = el.clientHeight;
      if (w < 2 || h < 2) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      render();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    stage.current = { renderer, scene, camera, controls, render };
    resize();
    return () => {
      ro.disconnect();
      controls.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      model.current?.builder.dispose();
      model.current = null;
      stage.current = null;
    };
  }, []);

  const frame = useCallback((dir?: [number, number, number]) => {
    const st = stage.current, m = model.current;
    if (!st || !m) return;
    const boxAll = new THREE.Box3().setFromObject(m.root);
    const c = boxAll.getCenter(new THREE.Vector3());
    const size = boxAll.getSize(new THREE.Vector3()).length();
    const d = new THREE.Vector3(...(dir ?? [0.45, -0.9, 0.85])).normalize();
    const dist = (size * 0.62) / Math.tan((st.camera.fov * Math.PI) / 360);
    st.controls.target.copy(c);
    st.camera.position.copy(c).addScaledVector(d, Math.max(dist, 10));
    st.camera.near = Math.max(0.1, dist / 200);
    st.camera.far = dist * 20;
    st.camera.updateProjectionMatrix();
    st.controls.update();
    st.render();
  }, []);

  // Rebuild the model when the board changes.
  useEffect(() => {
    const st = stage.current;
    if (!st) return;
    const t = setTimeout(() => {
      const style = MASK_STYLES.find((s) => s.id === maskId) ?? MASK_STYLES[0];
      try {
        const next = buildBoardModel(doc.get(), style, { components: showParts, detailed });
        if (model.current) {
          st.scene.remove(model.current.root);
          model.current.builder.dispose();
        }
        model.current = next;
        st.scene.add(next.root);
        if (!framed.current) {
          framed.current = true;
          frame();
        } else st.render();
      } catch (err) {
        setError(`Could not build the 3D model: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, 60);
    return () => clearTimeout(t);
  }, [board, footprints, maskId, showParts, detailed, meshVersion, frame]);

  // Fetch the detailed models of imported parts in the background; the simple bodies show meanwhile.
  useEffect(() => {
    if (!showParts || !detailed) return;
    const need = missingMeshes(doc.get());
    if (!need.length) return;
    let alive = true;
    setLoadingMeshes(need.length);
    void Promise.all(need.map((uuid) => loadObj(uuid))).then(() => {
      if (!alive) return;
      setLoadingMeshes(0);
      setMeshVersion((v) => v + 1);
    });
    return () => {
      alive = false;
    };
  }, [board, footprints, showParts, detailed]);

  const save = async (kind: 'glb' | 'stl' | 'obj' | 'step') => {
    const project = doc.get();
    const name = safeFileName(project.name);
    setBusy(true);
    try {
      // Build a fresh model so export works even if the on-screen one is unavailable.
      const m = model.current ?? buildBoardModel(project, MASK_STYLES[0], { components: showParts, detailed });
      if (kind === 'glb') downloadBlob(`${name}.glb`, await exportGlb(m.root), 'model/gltf-binary');
      else if (kind === 'stl') downloadBlob(`${name}.stl`, exportStl(m.root), 'model/stl');
      else if (kind === 'obj') downloadBlob(`${name}.obj`, exportObj(m.root), 'text/plain');
      else {
        const { exportStep } = await import('./step');
        const out = exportStep(m.assembly);
        downloadBlob(`${name}.step`, out.step, 'model/step');
        // The exporter leaves out anything it cannot write as a clean solid; say so.
        for (const w of out.warnings.slice(0, 3)) toast(w, 'error');
      }
      toast(`Saved ${name}.${kind}`, 'ok');
    } catch (err) {
      toast(`Export failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="viewer3d">
      <div className="canvas-actions">
        <div className="btn-group">
          <button className="btn small" onClick={() => frame()} title="Angled view">Iso</button>
          <button className="btn small" onClick={() => frame([0, -0.0001, 1])} title="Look at the top">Top</button>
          <button className="btn small" onClick={() => frame([0, -0.0001, -1])} title="Look at the bottom">Bottom</button>
        </div>
        <label className="inline-field">
          Solder mask
          <select className="input" value={maskId} onChange={(e) => setMaskId(e.target.value)}>
            {MASK_STYLES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
        <label className="check inline"><input type="checkbox" checked={showParts} onChange={(e) => setShowParts(e.target.checked)} /> Components</label>
        <label className="check inline" title="Use the supplier's detailed 3D models for imported parts"><input type="checkbox" checked={detailed} onChange={(e) => setDetailed(e.target.checked)} /> Detailed models</label>
        {loadingMeshes > 0 && <span className="pill">Loading {loadingMeshes} model{loadingMeshes === 1 ? '' : 's'}…</span>}
      </div>
      <div className="canvas-actions at-end">
        <span className="muted small">Export 3D model</span>
        <button className="btn small primary" disabled={busy} onClick={() => void save('step')} title="Exact solids for mechanical CAD (Fusion 360, SolidWorks, FreeCAD)"><Icon name="download" size={14} /> STEP</button>
        <button className="btn small" disabled={busy} onClick={() => void save('glb')} title="Coloured mesh with the board artwork, for viewing and rendering"><Icon name="download" size={14} /> GLB</button>
        <button className="btn small" disabled={busy} onClick={() => void save('stl')} title="Plain mesh, for 3D printing a mock-up"><Icon name="download" size={14} /> STL</button>
        <button className="btn small" disabled={busy} onClick={() => void save('obj')} title="Plain mesh"><Icon name="download" size={14} /> OBJ</button>
      </div>
      <div ref={host} className="viewer-host" />
      {error && <div className="viewer-error">{error}</div>}
      <div className="canvas-hint">
        <span>Drag to orbit, right-drag to pan, scroll to zoom</span>
        <span className="coords">{board.components.length} parts   {board.thickness} mm board</span>
      </div>
    </div>
  );
}
