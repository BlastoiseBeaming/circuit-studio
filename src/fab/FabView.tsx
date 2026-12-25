// Fabrication page: readiness summary, the files a fab house needs, and the
// bill of materials.
import { useEffect, useMemo, useState } from 'react';
import { doc, ui, useDoc, useUi } from '../core/store';
import { DRIFT_CODES, runDrc } from '../core/drc';
import { runErc } from '../core/netlist';
import { withZoneFills } from '../core/zones';
import { downloadBlob, toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { applyPicks, partWishes, pickParts, type PickReport } from '../parts/autopick';
import { fetchLcscPart } from '../parts/easyeda';
import { jlcProvider } from '../parts/jlcsearch';
import { fileBase, generateBom, generateCpl, generateFab, lookUpTurns, turnsNeeded, zipFab, type FabFile, type Turns } from './index';
import { exportKicadPcb } from './kicad';
import { saveForKicad } from '../kicad/save';

const kb = (s: string) => (s.length < 1024 ? `${s.length} B` : `${(s.length / 1024).toFixed(1)} kB`);

function Ready({ ok, warn, label, detail, onFix }: { ok: boolean; warn?: boolean; label: string; detail: string; onFix?: () => void }) {
  return (
    <div className={`ready-row ${ok ? 'ok' : warn ? 'warn' : 'bad'}`}>
      <Icon name={ok ? 'check' : 'warn'} size={16} />
      <div>
        <strong>{label}</strong>
        <span className="muted"> {detail}</span>
      </div>
      {!ok && onFix && <button className="btn small" onClick={onFix}>Show</button>}
    </div>
  );
}

export function FabView() {
  const project = useDoc((p) => p);
  const ercStore = useUi((s) => s.erc);
  // How the assembler's library turns each part: looked up once per part number.
  const [turns, setTurns] = useState<Turns>(new Map());
  const wanted = useMemo(() => turnsNeeded(project).map((n) => n.key).join('\n'), [project]);
  const looking = wanted !== '' && wanted.split('\n').some((k) => !turns.has(k));
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void lookUpTurns(doc.get(), fetchLcscPart, turns).then((t) => {
      if (live) setTurns(t);
    });
    return () => {
      live = false;
    };
    // `turns` is only a cache here: a change to it must not start another round.
  }, [wanted]);
  // Recompute here rather than trust panel state, so the page is right the moment it opens.
  const { pkg, bom, cpl, erc, drc, error } = useMemo(() => {
    try {
      return { pkg: generateFab(withZoneFills(project), turns), bom: generateBom(project), cpl: generateCpl(project, turns), erc: runErc(project), drc: runDrc(project), error: null as string | null };
    } catch (err) {
      return { pkg: { files: [], warnings: [] }, bom: [], cpl: [], erc: [], drc: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [project, turns]);
  void ercStore;

  const ercErrors = erc.filter((v) => v.severity === 'error').length;
  const unrouted = drc.filter((v) => v.code === 'unrouted').length;
  const drift = drc.filter((v) => v.severity === 'error' && DRIFT_CODES.has(v.code)).length;
  const drcErrors = drc.filter((v) => v.severity === 'error' && v.code !== 'unrouted' && !DRIFT_CODES.has(v.code)).length;
  const hasParts = project.board.components.length > 0;
  const base = fileBase(project.name);
  const priced = bom.filter((r) => r.sku).length;

  // Real parts for the generic values. One undo step.
  const [picking, setPicking] = useState(false);
  const [report, setReport] = useState<PickReport | null>(null);
  const open = useMemo(() => partWishes(project).wishes.reduce((n, w) => n + w.refs.length, 0), [project]);
  const choose = async () => {
    if (picking) return;
    setPicking(true);
    try {
      const project = doc.generation;
      const r = await pickParts(doc.get(), jlcProvider.search);
      if (doc.generation !== project) return;
      let n = 0;
      if (r.picked.length) doc.update((d) => { n = applyPicks(d, r.picked); });
      setReport(r);
      toast(n ? `Chose real parts for ${n} component${n === 1 ? '' : 's'}. Check the list, or undo with Ctrl+Z.` : 'No part could be chosen automatically.', n ? 'ok' : 'info');
    } catch (err) {
      toast(`Could not choose parts: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setPicking(false);
    }
  };

  const downloadAll = () => {
    try {
      downloadBlob(`${base}-fabrication.zip`, zipFab(generateFab(withZoneFills(doc.get()), turns)), 'application/zip');
      toast(`Saved ${base}-fabrication.zip`, 'ok');
    } catch (err) {
      toast(`Could not build the zip: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };
  const downloadKicad = () => {
    try {
      const out = exportKicadPcb(doc.get());
      downloadBlob(`${base}.kicad_pcb`, out.content, 'text/plain');
      toast(`Saved ${base}.kicad_pcb`, 'ok');
      for (const w of out.warnings.slice(0, 3)) toast(w, 'info');
    } catch (err) {
      toast(`KiCad export failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };
  const downloadOne = (f: FabFile) => downloadBlob(f.name, f.content, f.name.endsWith('.csv') ? 'text/csv' : 'text/plain');

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <div>
            <h2>Fabrication files</h2>
            <p className="muted">Everything a PCB manufacturer needs to make and assemble this board.</p>
          </div>
          <button className="btn primary" onClick={downloadAll} disabled={!!error || looking || pkg.files.length === 0} title={looking ? 'Checking with the supplier how each part is turned in its library' : undefined}>
            <Icon name="download" size={16} /> {looking ? 'Checking part rotations…' : 'Download all (.zip)'}
          </button>
        </div>
        {error && <div className="callout bad">Could not generate the files: {error}</div>}

        <section className="card">
          <h3>Ready to order?</h3>
          <Ready ok={hasParts} label="Board has parts" detail={hasParts ? `${project.board.components.length} placed` : 'Open the PCB tab and update it from the schematic.'} onFix={() => ui.patch({ view: 'pcb' })} />
          <Ready ok={ercErrors === 0} label="Schematic check" detail={ercErrors ? `${ercErrors} error${ercErrors === 1 ? '' : 's'} in the schematic` : 'no errors'} onFix={() => ui.patch({ view: 'schematic', panel: 'checks' })} />
          {hasParts && <Ready ok={drift === 0} label="Board matches the schematic" detail={drift ? `${drift} difference${drift === 1 ? '' : 's'}: the schematic was changed after the board. Open the PCB tab and use Update from schematic` : 'every part and connection agrees'} onFix={() => ui.patch({ view: 'pcb', panel: 'checks' })} />}
          <Ready ok={unrouted === 0} label="Routing" detail={unrouted ? `${unrouted} connection${unrouted === 1 ? '' : 's'} still not routed` : 'every connection is routed'} onFix={() => ui.patch({ view: 'pcb', panel: 'checks' })} />
          <Ready ok={drcErrors === 0} label="Design rules" detail={drcErrors ? `${drcErrors} clearance or size error${drcErrors === 1 ? '' : 's'}` : 'no errors'} onFix={() => ui.patch({ view: 'pcb', panel: 'checks' })} />
          {pkg.warnings.map((w, i) => (
            <div key={i} className="ready-row warn"><Icon name="warn" size={16} /><div>{w}</div></div>
          ))}
          <p className="muted small">
            Before paying for boards, open the zip in an independent Gerber viewer (your manufacturer's upload page shows one) and check that it matches the PCB tab.
          </p>
        </section>

        <section className="card">
          <h3>Files ({pkg.files.length})</h3>
          <table className="table">
            <thead><tr><th>File</th><th>Contents</th><th className="num-col">Size</th><th /></tr></thead>
            <tbody>
              {pkg.files.map((f) => (
                <tr key={f.name}>
                  <td className="mono">{f.name}</td>
                  <td>{f.description}</td>
                  <td className="num-col mono">{kb(f.content)}</td>
                  <td className="num-col"><button className="btn small ghost" title={`Download ${f.name}`} onClick={() => downloadOne(f)}><Icon name="download" size={14} /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="card">
          <h3>Other formats</h3>
          <div className="ready-row">
            <Icon name="file" size={16} />
            <div>
              <strong>KiCad project</strong>
              <span className="muted"> The schematic, its symbols and footprints, the design rules and the board, to go on with the design in KiCad 7 or later, so it is never locked into this tool. Unzip it and open the .kicad_pro file.</span>
            </div>
            <button className="btn small" onClick={() => void saveForKicad()}><Icon name="download" size={14} /> KiCad project (.zip)</button>
          </div>
          <div className="ready-row">
            <Icon name="file" size={16} />
            <div>
              <strong>KiCad board alone</strong>
              <span className="muted"> Footprints, nets, tracks, vias, outline and pours as one file.</span>
            </div>
            <button className="btn small" onClick={downloadKicad}><Icon name="download" size={14} /> .kicad_pcb</button>
          </div>
          <p className="muted small">The 3D tab exports STEP, GLB, STL and OBJ models of the board.</p>
        </section>

        <section className="card">
          <h3>Bill of materials ({bom.length} line{bom.length === 1 ? '' : 's'}, {bom.reduce((n, r) => n + r.qty, 0)} parts)</h3>
          {open > 0 && (
            <div className="ready-row">
              <Icon name="parts" size={16} />
              <div>
                <strong>{open} generic part{open === 1 ? '' : 's'}</strong>
                <span className="muted"> can be given a real, in-stock LCSC part number by value and size.</span>
              </div>
              <button className="btn small" onClick={() => void choose()} disabled={picking}>{picking ? 'Looking…' : 'Choose parts'}</button>
            </div>
          )}
          {report && (report.picked.some((x) => x.note) || report.skipped.length > 0) && (
            <div className="callout">
              {report.picked.filter((x) => x.note).map((x) => <div key={x.wish.refs[0]}><strong>{x.wish.refs.join(', ')}</strong> ({x.part.sku}): {x.note}.</div>)}
              {report.skipped.map((s) => <div key={`${s.refs[0]}-${s.reason}`}><strong>{s.refs.join(', ')}</strong>{s.value ? ` ${s.value}` : ''}: {s.reason}.</div>)}
            </div>
          )}
          {bom.length === 0 ? <p className="muted">No parts on the board yet.</p> : (
            <table className="table">
              <thead><tr><th>Value</th><th>References</th><th>Footprint</th><th>Supplier part</th><th>MPN</th><th className="num-col">Qty</th></tr></thead>
              <tbody>
                {bom.map((r, i) => (
                  <tr key={i}>
                    <td>{r.comment}</td>
                    <td className="mono">{r.designators.join(', ')}</td>
                    <td className="mono">{r.footprint}</td>
                    <td className="mono">{r.sku || <span className="muted">not chosen</span>}</td>
                    <td>{r.mpn}</td>
                    <td className="num-col mono">{r.qty}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted small">
            {priced} of {bom.length} lines have a supplier part number. Pick real parts in the schematic (select a component, then the Parts tab) so the manufacturer can assemble the board. {cpl.length} surface-mount part{cpl.length === 1 ? ' is' : 's are'} in the placement file.
          </p>
        </section>
      </div>
    </div>
  );
}
