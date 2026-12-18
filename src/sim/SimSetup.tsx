// What the simulation assumes, and where the person can say otherwise: supplies,
// what draws current, signals, buttons, how long. Everything is filled in from the
// circuit; only what is changed here is kept in the project.
import { useEffect, useState } from 'react';
import { doc, useDoc, useStore } from '../core/store';
import type { SimSettings, Wave } from '../core/types';
import { Icon } from '../ui/icons';
import { readSi, si } from './format';
import { editSim, refreshSimulation, sim, stopSimulation, sweepOf } from './session';

const edit = (recipe: (s: SimSettings) => void): void => editSim(doc, recipe);

/** A number with its unit: "500 mA", "1.5ms", "10k". Empty stands for "not set" where that is allowed. */
function Amount({ value, unit, onCommit, empty, label, min = 0 }: { value: number | undefined; unit: string; onCommit: (v: number | undefined) => void; empty?: string; label: string; min?: number }) {
  const shown = value === undefined ? '' : si(value, unit, 4);
  const [v, setV] = useState(shown);
  useEffect(() => setV(shown), [shown]);
  const commit = (): void => {
    if (v.trim() === '' && empty !== undefined) return value === undefined ? undefined : onCommit(undefined);
    const n = readSi(v);
    if (n === null || n < min) return setV(shown);
    if (n !== value) onCommit(n);
    else setV(shown);
  };
  return (
    <input
      className="input mono" value={v} placeholder={empty} aria-label={label} title={label} spellCheck={false}
      onChange={(e) => setV(e.target.value)} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') setV(shown);
      }}
    />
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <div className="props-sub">{title}</div>
      {children}
    </>
  );
}

const Guess = ({ text = 'guessed' }: { text?: string }) => <span className="badge warn" title="Not on the schematic: taken for granted. Change it here if it is wrong.">{text}</span>;
const Undo = ({ onClick }: { onClick: () => void }) => <button className="sim-reset" title="Back to what the circuit suggests" aria-label="Back to what the circuit suggests" onClick={onClick}><Icon name="undo" size={13} /></button>;

function AddNet({ label, nets, onAdd }: { label: string; nets: string[]; onAdd: (net: string) => void }) {
  if (!nets.length) return null;
  return (
    <select className="input sim-addnet" value="" aria-label={label} onChange={(e) => e.target.value && onAdd(e.target.value)}>
      <option value="">{label}</option>
      {nets.map((n) => <option key={n} value={n}>{n}</option>)}
    </select>
  );
}

const WAVES: Record<Wave['kind'], (top: number) => Wave> = {
  steady: (top) => ({ kind: 'steady', volts: top }),
  pulse: (top) => ({ kind: 'pulse', low: 0, high: top, period: 1e-3, duty: 0.5 }),
  sine: () => ({ kind: 'sine', offset: 0, amplitude: 0.1, hertz: 1000 }),
};

export function SimSetup() {
  const project = useDoc((p) => p);
  const { plan, running, result } = useStore(sim, (s) => s);
  const set = project.sim ?? {};
  if (!plan) return <div className="props"><div className="props-head">Simulation</div><p className="muted small">Reading the circuit…</p></div>;
  const frequency = set.mode === 'frequency', sweep = sweepOf(plan, set);
  const free = plan.nets.filter((n) => !plan.supplies.some((s) => s.net === n));
  const top = Math.min(3.3, ...plan.supplies.filter((s) => s.volts > 0).map((s) => s.volts));

  return (
    <div className="props sim-setup">
      <div className="row gap">
        <div className="props-head">Simulation</div>
        <span className="spacer" />
        {running ? <button className="btn small" onClick={stopSimulation}>Stop</button> : <button className="btn small" title="Simulate again" onClick={() => refreshSimulation(doc.get(), true)}><Icon name="play" size={13} /> Run</button>}
      </div>
      <div className="btn-group">
        <button className={`btn small${frequency ? '' : ' primary'}`} onClick={() => edit((s) => { delete s.mode; })}>Over time</button>
        <button className={`btn small${frequency ? ' primary' : ''}`} title="How strongly the circuit passes on a small signal, from low to high frequencies" onClick={() => edit((s) => { s.mode = 'frequency'; })}>By frequency</button>
      </div>

      {frequency ? (
        <>
          <label className="field">
            <span className="field-label">The signal goes in at</span>
            <select className="input" value={sweep?.input ?? ''} onChange={(e) => edit((s) => { s.input = e.target.value; })}>
              {plan.nets.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <div className="grid2">
            <label className="field"><span className="field-label">From</span><Amount label="Lowest frequency" value={sweep?.from} unit="Hz" min={1e-3} onCommit={(v) => edit((s) => { s.from = v; })} /></label>
            <label className="field"><span className="field-label">To</span><Amount label="Highest frequency" value={sweep?.to} unit="Hz" min={1e-2} onCommit={(v) => edit((s) => { s.to = v; })} /></label>
          </div>
        </>
      ) : (
        <div className="grid2">
          <label className="field">
            <span className="field-label">Time shown</span>
            <span className="sim-with-reset">
              <Amount label="How long to simulate" value={plan.duration} unit="s" min={1e-9} onCommit={(v) => edit((s) => { s.duration = v; })} />
              {!plan.autoDuration && <Undo onClick={() => edit((s) => { delete s.duration; })} />}
            </span>
          </label>
          <label className="field">
            <span className="field-label">Begins</span>
            <select className="input" value={plan.start} onChange={(e) => edit((s) => { if (e.target.value === 'off') delete s.start; else s.start = 'settled'; })}>
              <option value="off">at switch-on</option>
              <option value="settled">when it has settled</option>
            </select>
          </label>
        </div>
      )}

      <Section title="Supplies">
        {plan.supplies.length === 0 && <p className="muted small">None found. Name the supply net by its voltage, such as +5V, or add one.</p>}
        {plan.supplies.map((s) => (
          <div key={s.net} className="sim-row">
            <label className="check inline" title="Connected">
              <input type="checkbox" checked={!s.off} onChange={(e) => edit((k) => { (k.supplies ??= {})[s.net] = { ...k.supplies[s.net], off: !e.target.checked }; })} />
              <span className="mono sim-net">{s.net}</span>
            </label>
            {s.battery && <span className="badge">battery</span>}
            {s.assumed && <Guess />}
            {set.supplies?.[s.net] && <Undo onClick={() => edit((k) => { delete k.supplies![s.net]; })} />}
            <div className="grid2 sim-fields">
              <label className="field"><span className="field-label">Voltage</span><Amount label={`Voltage of ${s.net}`} value={s.volts} unit="V" min={-1e4} onCommit={(v) => edit((k) => { (k.supplies ??= {})[s.net] = { ...k.supplies[s.net], volts: v }; })} /></label>
              {!frequency && <label className="field"><span className="field-label">Unplugged at</span><Amount label={`Moment ${s.net} is unplugged`} value={s.offAt} unit="s" empty="never" onCommit={(v) => edit((k) => { (k.supplies ??= {})[s.net] = { ...k.supplies[s.net], offAt: v }; if (v === undefined) delete k.supplies[s.net].offAt; })} /></label>}
            </div>
          </div>
        ))}
        <AddNet label="Add a supply on…" nets={free} onAdd={(net) => edit((k) => { (k.supplies ??= {})[net] = { volts: 5 }; })} />
      </Section>

      <Section title="Draws current">
        {plan.loads.length === 0 && <p className="muted small">Nothing but the parts on the schematic.</p>}
        {plan.loads.map((l) => (
          <div key={l.net} className="sim-row">
            <span className="mono sim-net">{l.net}</span>
            {l.assumed && <Guess text="assumed" />}
            {set.loads?.[l.net] && <Undo onClick={() => edit((k) => { delete k.loads![l.net]; })} />}
            <div className="muted small sim-why">{l.why}</div>
            <div className={`sim-fields ${frequency ? '' : 'grid3'}`}>
              <label className="field"><span className="field-label">Current</span><Amount label={`Current drawn from ${l.net}`} value={l.amps} unit="A" onCommit={(v) => edit((k) => { (k.loads ??= {})[l.net] = { ...k.loads[l.net], amps: v ?? 0 }; })} /></label>
              {!frequency && <label className="field"><span className="field-label">Then</span><Amount label={`Current drawn from ${l.net} later on`} value={l.stepTo} unit="A" empty="same" onCommit={(v) => edit((k) => { const o = ((k.loads ??= {})[l.net] ??= { amps: l.amps }); if (v === undefined) { delete o.stepTo; delete o.stepAt; } else { o.stepTo = v; o.stepAt ??= plan.duration / 2; } })} /></label>}
              {!frequency && <label className="field"><span className="field-label">From</span><Amount label={`Moment the current drawn from ${l.net} changes`} value={l.stepAt} unit="s" empty="—" onCommit={(v) => edit((k) => { const o = ((k.loads ??= {})[l.net] ??= { amps: l.amps }); if (v === undefined) { delete o.stepTo; delete o.stepAt; } else { o.stepAt = v; o.stepTo ??= l.amps * 2; } })} /></label>}
            </div>
          </div>
        ))}
        <AddNet label="Draw current from…" nets={plan.nets.filter((n) => !plan.loads.some((l) => l.net === n))} onAdd={(net) => edit((k) => { (k.loads ??= {})[net] = { amps: 0.1 }; })} />
      </Section>

      <Section title="Signals">
        {plan.signals.length === 0 && <p className="muted small">None. Add one to drive an input.</p>}
        {plan.signals.map((s) => {
          const put = (wave: Wave | null): void => edit((k) => { (k.signals ??= {})[s.net] = wave; });
          const w = s.wave;
          return (
            <div key={s.net} className="sim-row">
              <span className="mono sim-net">{s.net}</span>
              {s.assumed && <Guess text="assumed" />}
              {set.signals?.[s.net] !== undefined && <Undo onClick={() => edit((k) => { delete k.signals![s.net]; })} />}
              <div className="muted small sim-why">works on {s.why}</div>
              <select className="input" aria-label={`Kind of signal on ${s.net}`} value={w?.kind ?? 'none'} onChange={(e) => put(e.target.value === 'none' ? null : WAVES[e.target.value as Wave['kind']](top))}>
                <option value="none">nothing</option>
                <option value="steady">a steady voltage</option>
                <option value="pulse">pulses</option>
                <option value="sine">a sine wave</option>
              </select>
              {w?.kind === 'steady' && <div className="sim-fields"><label className="field"><span className="field-label">Voltage</span><Amount label={`Voltage on ${s.net}`} value={w.volts} unit="V" min={-1e4} onCommit={(v) => put({ ...w, volts: v ?? 0 })} /></label></div>}
              {w?.kind === 'pulse' && (
                <div className="grid2 sim-fields">
                  <label className="field"><span className="field-label">Low</span><Amount label="Low level" value={w.low} unit="V" min={-1e4} onCommit={(v) => put({ ...w, low: v ?? 0 })} /></label>
                  <label className="field"><span className="field-label">High</span><Amount label="High level" value={w.high} unit="V" min={-1e4} onCommit={(v) => put({ ...w, high: v ?? 0 })} /></label>
                  <label className="field"><span className="field-label">How often</span><Amount label="Pulses per second" value={1 / w.period} unit="Hz" min={1e-3} onCommit={(v) => v && put({ ...w, period: 1 / v })} /></label>
                  <label className="field"><span className="field-label">High for</span><Amount label="Share of the time it is high, percent" value={Math.round(w.duty * 1000) / 10} unit="%" min={1} onCommit={(v) => v && put({ ...w, duty: Math.min(0.99, v / 100) })} /></label>
                </div>
              )}
              {w?.kind === 'sine' && (
                <div className="grid3 sim-fields">
                  <label className="field"><span className="field-label">Around</span><Amount label="Voltage it swings around" value={w.offset} unit="V" min={-1e4} onCommit={(v) => put({ ...w, offset: v ?? 0 })} /></label>
                  <label className="field"><span className="field-label">By</span><Amount label="How far it swings each way" value={w.amplitude} unit="V" onCommit={(v) => put({ ...w, amplitude: v ?? 0 })} /></label>
                  <label className="field"><span className="field-label">At</span><Amount label="Frequency" value={w.hertz} unit="Hz" min={1e-3} onCommit={(v) => v && put({ ...w, hertz: v })} /></label>
                </div>
              )}
            </div>
          );
        })}
        <AddNet label="Feed a signal into…" nets={free.filter((n) => !plan.signals.some((s) => s.net === n))} onAdd={(net) => edit((k) => { (k.signals ??= {})[net] = WAVES.pulse(top); })} />
      </Section>

      {plan.buttons.length > 0 && !frequency && (
        <Section title="Buttons">
          {plan.buttons.map((b) => (
            <div key={b.ref} className="sim-row">
              <span className="mono sim-net">{b.ref}</span> <span className="muted small">{b.value}</span>
              <div className="grid2 sim-fields">
                <label className="field"><span className="field-label">Pressed at</span><Amount label={`Moment ${b.ref} is pressed`} value={b.at} unit="s" empty="never" onCommit={(v) => edit((k) => { if (v === undefined) delete k.buttons?.[b.ref]; else (k.buttons ??= {})[b.ref] = { at: v, for: b.for ?? plan.duration / 10 }; })} /></label>
                <label className="field"><span className="field-label">For</span><Amount label={`How long ${b.ref} is held`} value={b.for} unit="s" empty="—" onCommit={(v) => edit((k) => { (k.buttons ??= {})[b.ref] = { at: b.at ?? plan.duration / 4, for: v ?? 0 }; })} /></label>
              </div>
            </div>
          ))}
        </Section>
      )}

      {plan.notes.length > 0 && (
        <Section title="Left out or taken for granted">
          <ul className="sim-notes">
            {plan.notes.map((n) => <li key={n.text}>{n.text}{n.refs.length ? `: ${n.refs.join(', ')}` : ''}.</li>)}
          </ul>
        </Section>
      )}
      <p className="muted small">
        Parts behave as their datasheets say on a typical day: real ones differ by some per cent, and the wiring of the board is not part of this.
        {result?.mode === 'time' && ` Last run: ${result.steps.toLocaleString('en')} steps in ${result.ms < 1000 ? `${result.ms} ms` : `${(result.ms / 1000).toFixed(1)} s`}.`}
      </p>
    </div>
  );
}
