// What the simulation found, in words, and the figures of the curves in view.
import { useMemo } from 'react';
import { doc, useDoc, useStore } from '../core/store';
import { Icon } from '../ui/icons';
import { type Finding, responseOf, rhythmOf, statsOf } from './findings';
import { si } from './format';
import { colorsOf, isCurrent, MOST, probeLabel, probesOf, seriesOf } from './probes';
import { editSim, sim } from './session';

const ICON: Record<Finding['level'], [icon: string, word: string]> = { bad: ['close', 'Problem'], warn: ['warn', 'Check this'], good: ['check', 'Fine'], info: ['list', 'For information'] };

/** Put the curves that show a finding on screen, keeping what fits of the others. */
function show(f: Finding): void {
  const s = sim.get(), r = s.result;
  if (!r || r.mode !== 'time' || !f.probes.length) return;
  const ids = f.probes.flatMap((p) => (p in r.volts ? [p] : p in r.amps ? [`I:${p}`] : []));
  const now = probesOf(doc.get(), s.plan, r);
  if (!ids.length || ids.every((id) => now.includes(id))) return;
  editSim(doc, (set) => {
    set.probes = [...ids, ...now.filter((id) => !ids.includes(id))].slice(0, MOST);
  });
}

export function SimResults() {
  const project = useDoc((p) => p);
  const { result, plan, findings, running, error, cannot, range } = useStore(sim, (s) => s);
  const probes = probesOf(project, plan, result), colors = colorsOf(probes);
  const rows = useMemo(() => {
    if (!result || result.mode !== 'time') return [];
    const [from, to] = range ?? [-Infinity, Infinity];
    return probes.map((id) => {
      const y = seriesOf(result, id)!, unit = isCurrent(id) ? 'A' : 'V';
      const s = statsOf(result.time, y, from, to);
      // The pace of a ripple on a steady voltage is the converter's, not this curve's.
      return { id, unit, s, rhythm: s.max - s.min > 0.05 * Math.max(Math.abs(s.max), Math.abs(s.min)) ? rhythmOf(result.time, y, from, to) : null };
    });
  }, [result, probes.join('\n'), range]);

  return (
    <div className="props">
      <div className="props-head">What the simulation shows</div>
      {cannot && <p className="small">{cannot}</p>}
      {error && <p className="small err">The simulation failed: {error}.</p>}
      {!result && running && <p className="muted small">Simulating…</p>}
      {result?.mode === 'frequency' && <p className="muted small">The curves show how strongly a small signal on {result.input} arrives at each net, frequency by frequency: 0 dB is unchanged, -20 dB a tenth, +20 dB ten times.</p>}
      {result?.mode === 'time' && findings.length === 0 && <p className="muted small">Nothing to remark on.</p>}
      <div className="check-list">
        {findings.map((f, i) => (
          <button key={i} className={`check-row sim-finding ${f.level}`} onClick={() => show(f)} title={f.probes.length ? 'Show its curve' : undefined}>
            <Icon name={ICON[f.level][0]} size={14} />
            <span><span className="sr">{ICON[f.level][1]}: </span>{f.text}</span>
          </button>
        ))}
      </div>
      {rows.length > 0 && (
        <>
          <div className="props-sub">Curves {range ? 'in the part shown' : 'over the whole run'}</div>
          <table className="sim-table">
            <thead><tr><th>Curve</th><th>Lowest</th><th>Highest</th><th>Average</th></tr></thead>
            <tbody>
              {rows.map(({ id, unit, s, rhythm }) => (
                <tr key={id}>
                  <td><span className="plot-key" style={{ background: colors.get(id) }} /> {probeLabel(id)}{rhythm && <div className="muted">{si(rhythm.hertz, 'Hz')}, up {Math.round(rhythm.duty * 100)} %</div>}</td>
                  <td>{si(s.min, unit, 4)}</td><td>{si(s.max, unit, 4)}</td><td>{si(s.mean, unit, 4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {result?.mode === 'frequency' && probes.length > 0 && (
        <table className="sim-table">
          <thead><tr><th>Curve</th><th>At {si(result.hertz[0], 'Hz')}</th><th>Most</th><th>3 dB less</th></tr></thead>
          <tbody>
            {probes.map((id) => {
              const f = responseOf(result, id);
              return f && (
                <tr key={id}>
                  <td><span className="plot-key" style={{ background: colors.get(id) }} /> {probeLabel(id)}</td>
                  <td>{f.low.toFixed(1)} dB</td>
                  <td>{f.most.toFixed(1)} dB<div className="muted">{f.most - Math.max(f.low, f.high) > 0.5 ? `at ${si(f.mostAt, 'Hz')}` : ''}</div></td>
                  <td>{[f.below !== undefined && `below ${si(f.below, 'Hz')}`, f.above !== undefined && `above ${si(f.above, 'Hz')}`].filter(Boolean).map((t) => <div key={String(t)}>{t}</div>)}{f.below === undefined && f.above === undefined && 'nowhere here'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="muted small">A simulation shows how the circuit as drawn ought to behave. It does not replace measuring the real board.</p>
    </div>
  );
}
