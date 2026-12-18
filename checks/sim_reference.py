# Reference values for src/sim/engine.test.ts, worked out a second way: the same two
# circuits as plain differential equations, stepped with the classical Runge-Kutta
# method at a step far below anything that matters. Nothing here shares code with
# the simulator. Run:  python checks/sim_reference.py
import math

VT = 0.02585

def diode_current(v, is_, n, rs):
    """Current of a diode with series resistance, for the voltage across both."""
    i = 0.0
    for _ in range(200):
        # v = n VT ln(i / is + 1) + i rs, solved for i by Newton's method on the junction voltage.
        vj = v - i * rs
        e = math.exp(min(vj / (n * VT), 200))
        f = is_ * (e - 1) - i
        df = -is_ * e / (n * VT) * rs - 1
        step = f / df
        i -= step
        if abs(step) < 1e-15 + 1e-12 * abs(i):
            break
    return i

def rk4(f, y, t, h):
    k1 = f(t, y)
    k2 = f(t + h / 2, y + h / 2 * k1)
    k3 = f(t + h / 2, y + h / 2 * k2)
    k4 = f(t + h, y + h * k3)
    return y + h / 6 * (k1 + 2 * k2 + 2 * k3 + k4)

def rectifier():
    # 10 V, 50 Hz through a diode into 100 uF and 1 k.
    vf, at, n, rs = 0.7, 0.1, 1.8, 0.05
    is_ = at / (math.exp((vf - at * rs) / (n * VT)) - 1)
    c, r = 100e-6, 1000.0
    f = lambda t, v: (diode_current(10 * math.sin(2 * math.pi * 50 * t) - v, is_, n, rs) - v / r) / c
    h, v, t, out = 2e-7, 0.0, 0.0, []
    want = [0.003, 0.005, 0.008, 0.012, 0.02, 0.0235, 0.025, 0.03, 0.04, 0.045]
    for k in range(int(0.045 / h) + 1):
        if want and t >= want[0] - h / 2:
            out.append((want.pop(0), v))
        v = rk4(f, v, t, h)
        t += h
    return out

def amplifier():
    # A transistor with its base fed through 47 k from 2 V + 1 V of 1 kHz, 4.7 k and 10 nF at the collector, 12 V.
    is_, bf, br, va = 1e-14, 100.0, 1.0, 100.0
    rb, rc, c, vcc = 47e3, 4.7e3, 10e-9, 12.0
    def currents(vb, vc):
        f = is_ * (math.exp(vb / VT) - 1)
        r = is_ * (math.exp(min((vb - vc) / VT, 200)) - 1)
        early = max(0.1, 1 - (vb - vc) / va)
        return (f - r) * early - r / br, f / bf + r / br
    def base(vin, vc):
        # The base voltage at which the current through the resistor is the base current.
        lo, hi = -1.0, 1.0
        for _ in range(80):
            mid = (lo + hi) / 2
            if (vin - mid) / rb - currents(mid, vc)[1] > 0:
                lo = mid
            else:
                hi = mid
        return (lo + hi) / 2
    def f(t, vc):
        vin = 2 + math.sin(2 * math.pi * 1000 * t)
        ic, _ = currents(base(vin, vc), vc)
        return ((vcc - vc) / rc - ic) / c
    h, v, t, out = 2e-7, 0.0, 0.0, []
    want = [1e-4, 2.5e-4, 5e-4, 7.5e-4, 1e-3, 1.25e-3, 1.5e-3, 1.75e-3, 2e-3]
    for k in range(int(2e-3 / h) + 1):
        if want and t >= want[0] - h / 2:
            out.append((want.pop(0), v))
        v = rk4(f, v, t, h)
        t += h
    return out

for name, rows in (('rectifier', rectifier()), ('amplifier', amplifier())):
    print(name, '[' + ', '.join('[%g, %.5f]' % r for r in rows) + ']')
