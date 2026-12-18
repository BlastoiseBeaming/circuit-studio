// The simulation page: the schematic with its voltages on top, the curves below.
// It runs by itself whenever the circuit or a setting changes.
import { useEffect, useMemo, useState } from 'react';
import { doc, useDoc, useStore } from '../core/store';
import { downloadBlob, safeFileName } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { si } from './format';
import { type Curve, Plot, valueAt } from './Plot';
import { colorsOf, isCurrent, MOST, probeLabel, probesOf, seriesOf } from './probes';
import type { SimResult } from './run';
import { editSim, leaveSimulation, refreshSimulation, resetSimulation, sim, stopSimulation } from './session';
import { SimSchematic, toggleProbe } from './SimSchematic';

/** Keep the simulation in step with the project while the page is open. */
function useSimulation(): void {
  const project = useDoc((p) => p);
  useEffect(() => {
    const t = setTimeout(() => refreshSimulation(project), 250);
    return () => clearTimeout(t);
  }, [project.sheets, project.symbols, project.sim, project.board.rules.netCurrents]);
  useEffect(() => {
    let generation = doc.generation;
    const off = doc.subscribe(() => {
      if (doc.generation === generation) return;
      generation = doc.generation;
      resetSimulation();
    });
    return () => {
      off();
      leaveSimulation();
    };
  }, []);
}

function csvOf(r: SimResult, ids: string[]): string {
  const x = r.mode === 'time' ? r.time : r.hertz, cols = ids.map((id) => seriesOf(r, id)!);
  const rows = [[r.mode === 'time' ? 'time (s)' : 'frequency (Hz)', ...ids.map((id) => `${probeLabel(id)} (${r.mode === 'frequency' ? 'dB' : isCurrent(id) ? 'A' : 'V'})`)].join(',')];
  for (let i = 0; i < x.length; i++) rows.push([x[i], ...cols.map((c) => c[i])].join(','));
  return rows.join('\n');
}

export function SimView() {
  useSimulation();
  const project = useDoc((p) => p);
  const s = useStore(sim, (v) => v);
  const { result, plan } = s;
  const [apart, setApart] = useState(false);
  const probes = probesOf(project, plan, result), colors = colorsOf(probes);
  const x = result ? (result.mode === 'time' ? result.time : result.hertz) : null;
  const full = useMemo((): [number, number] => (x && x.length > 1 ? [x[0], x[x.length - 1]] : [0, 1]), [x]);
  const range = s.range ?? full;
  const at = s.hover ?? s.pinned;

  const groups = useMemo(() => {
    if (!result) return [];
    const curve = (id: string, y: ArrayLike<number>): Curve => ({ id, label: probeLabel(id), color: colors.get(id)!, y });
    if (result.mode === 'frequency') {
      const nets = probes.filter((id) => result.db[id]);
      return nets.length ? [{ title: `Level against ${result.input}`, unit: 'dB', curves: nets.map((id) => curve(id, result.db[id])) }, { title: 'Phase', unit: '°', curves: nets.map((id) => curve(id, result.phase[id])) }] : [];
    }
    const volts = probes.filter((id) => !isCurrent(id)).map((id) => curve(id, seriesOf(result, id)!)), amps = probes.filter(isCurrent).map((id) => curve(id, seriesOf(result, id)!));
    // Curves of different sizes each get a plot of their own on request: a ripple of millivolts cannot be seen beside five volts.
    if (apart) return [...volts.map((c) => ({ title: c.label, unit: 'V', curves: [c] })), ...amps.map((c) => ({ title: c.label, unit: 'A', curves: [c] }))];
    return [...(volts.length ? [{ title: 'Voltage', unit: 'V', curves: volts }] : []), ...(amps.length ? [{ title: 'Current', unit: 'A', curves: amps }] : [])];
    // `colors` follows from `probes`.
  }, [result, probes.join('\n'), apart]);

  const options = useMemo(() => {
    if (!result) return { nets: [], parts: [] };
    const nets = Object.keys(result.mode === 'time' ? result.volts : result.db).filter((n) => !probes.includes(n));
    const parts = result.mode === 'time' ? Object.keys(result.amps).filter((k) => !probes.includes(`I:${k}`)) : [];
    return { nets, parts };
  }, [result, probes.join('\n')]);
  const xUnit = result?.mode === 'frequency' ? 'Hz' : 's';

  return (
    <div className="sim">
      <SimSchematic />
      <div className={`sim-curves${s.running ? ' busy' : ''}`}>
        {result && x ? (
          <>
            <div className="sim-legend">
              {probes.map((id) => {
                const y = seriesOf(result, id)!, v = at !== null ? valueAt(x, y, at) : null;
                return (
                  <span key={id} className="sim-chip">
                    <span className="plot-key" style={{ background: colors.get(id) }} />
                    <span>{probeLabel(id)}</span>
                    <strong>{v === null ? '' : result.mode === 'frequency' ? `${v.toFixed(1)} dB` : si(v, isCurrent(id) ? 'A' : 'V', 4)}</strong>
                    <button className="sim-chip-x" title={`Take ${probeLabel(id)} away`} aria-label={`Take ${probeLabel(id)} away`} onClick={() => toggleProbe(id)}><Icon name="close" size={12} /></button>
                  </span>
                );
              })}
              <select
                className="input sim-add" value="" disabled={probes.length >= MOST} aria-label="Add a curve"
                title={probes.length >= MOST ? 'Six curves at most: take one away first' : 'Add a curve. A click on a wire or a part of the schematic does the same.'}
                onChange={(e) => e.target.value && toggleProbe(e.target.value)}
              >
                <option value="">{probes.length >= MOST ? 'Six curves at most' : 'Add a curve…'}</option>
                <optgroup label="Voltage of a net">{options.nets.map((n) => <option key={n} value={n}>{n}</option>)}</optgroup>
                {options.parts.length > 0 && <optgroup label="Current through a part">{options.parts.map((k) => <option key={k} value={`I:${k}`}>{k}</option>)}</optgroup>}
              </select>
              <span className="spacer" />
              <span className="muted small sim-at">{at === null ? '' : `${s.hover === null ? 'marked: ' : ''}${si(at, xUnit, 4)}`}</span>
              {project.sim?.probes && <button className="btn small ghost" title="Show the curves the circuit suggests" onClick={() => editSim(doc, (set) => { delete set.probes; })}>Suggested</button>}
              {result.mode === 'time' && probes.length > 1 && <button className={`btn small${apart ? ' primary' : ''}`} title="Give every curve a plot and a scale of its own, to see small ripples beside large voltages" onClick={() => setApart((a) => !a)}>One plot each</button>}
              <button className="btn small" disabled={!s.range} title="Show the whole run (double-click a plot, or Home)" onClick={() => sim.patch({ range: null })}>Whole</button>
              <button className="btn small" disabled={!probes.length} title="Save the curves on screen as a table (CSV)" onClick={() => downloadBlob(`${safeFileName(project.name)}-simulation.csv`, csvOf(result, probes), 'text/csv')}><Icon name="download" size={13} /> Table</button>
            </div>
            <div className="sim-plots">
              {groups.length === 0 && <div className="empty">No curves chosen. Click a wire or a part in the schematic above, or pick one under "Add a curve".</div>}
              {groups.map((g, i) => (
                <Plot
                  key={g.title} x={x} curves={g.curves} unit={g.unit} xUnit={xUnit} log={result.mode === 'frequency'} title={g.title}
                  range={range} full={full} hover={s.hover} pinned={s.pinned} bottom={i === groups.length - 1}
                  onHover={(hover) => sim.patch({ hover })} onPin={(pinned) => sim.patch({ pinned })} onRange={(r) => sim.patch({ range: r })}
                />
              ))}
            </div>
          </>
        ) : (
          <div className="sim-wait">
            {s.running ? <>Simulating… {Math.round(s.progress * 100)} %</>
              : s.cannot ? s.cannot
              : s.error ? <>The simulation failed: {s.error}.</>
              : s.stopped ? 'Stopped.'
              : 'Getting ready…'}
          </div>
        )}
        {s.running && (
          <div className="sim-busy">
            <span>Simulating… {Math.round(s.progress * 100)} %</span>
            <button className="btn small" onClick={stopSimulation}>Stop</button>
          </div>
        )}
      </div>
    </div>
  );
}
