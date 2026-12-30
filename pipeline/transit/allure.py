"""Allure des véhicules : heures à la seconde qui respectent l'horaire publié et donnent des vitesses plausibles.

Règle stricte, par trajet :
- source à la seconde : chaque départ garde sa seconde publiée ;
- source à la minute (toutes les heures du trajet finissent par :00) : chaque départ reste dans sa minute publiée, entre :00
  et :59. Le premier départ reste à :00.

Dans cette liberté, on cherche les temps de parcours les plus réguliers par rapport à un temps de référence R (marche à
vitesse de confort et arrêt). C'est le problème de la corde tendue dans un tube : en abscisse le cumul des R, en ordonnée
l'heure, le tube étant la minute publiée. La corde maximise le plus petit rapport temps / R, donc écrête les pointes de
vitesse autant qu'il est possible. Si elle descend sous 1, R glisse du confort vers le strict nécessaire.

Tronçon impossible même au strict nécessaire (deux arrêts éloignés à la même seconde, par exemple) : le véhicule prend le
retard minimal et le résorbe sur les tronçons suivants. L'heure publiée reste celle affichée (`late`).

Arrivée aux arrêts : la source la donne rarement. Le temps d'arrêt est pris sur la marche, dans les limites du mode. Un bus
trop juste passe l'arrêt sans s'immobiliser (arrêt de 0 s), voir Timetable.emit.
"""
from dataclasses import dataclass

import numpy as np


@dataclass
class Mode:
    v: float        # vitesse de confort, m/s (bus : limite de la rue)
    vmax: float     # vitesse de pointe tolérée
    vbad: float     # au-delà, l'horaire publié est tenu pour impossible
    a: float        # accélération de confort, m/s² (la même que ACCEL dans Timetable.ts)
    amax: float
    stop: tuple     # arrêt minimal, voulu, maximal, s


MODES = {
    "metro": Mode(17.5, 20, 25, 1.2, 1.3, (8, 15, 25)),
    "rem": Mode(26, 28, 33, 1.0, 1.2, (15, 25, 30)),
    "train": Mode(30, 40, 45, .5, .8, (30, 40, 60)),
    "bus": Mode(1, 1.15, 2, 1.1, 1.6, (0, 3, 12)),  # facteurs de la limite de vitesse
}
BUS_BAD = (25.0, 33.0)  # bornes de la vitesse jugée impossible pour un bus, m/s


def run_time(d, v, a):
    """Temps minimal pour parcourir d, départ et arrivée arrêtés."""
    d = np.maximum(d, 0)
    return np.where(d > v ** 2 / a, d / v + v / a, 2 * np.sqrt(d / a))


def cruise(d, T, u, w, a):
    """Vitesse de pointe affichée sur un tronçon : même calcul que Timetable.emit. u, w : vitesses aux deux bouts."""
    T = np.maximum(T, 1e-9)
    e = 2 * d - T * (u + w)
    a = np.maximum(a, (e + np.sqrt(e * e + (T * (u - w)) ** 2)) / T ** 2 * 4 / 3)
    B = u + w + a * T
    return (B - np.sqrt(np.maximum(B * B - 2 * (u * u + w * w) - 4 * a * d, 0))) / 2


def peaks(mode, s, run, dwell):
    """Vitesse de pointe de chaque tronçon d'un profil. Un bus roule aux arrêts de 0 s."""
    d, T = np.diff(s), run[1:].astype(float)
    m = np.where(T > 0, d / np.maximum(T, 1e-9), 0)
    e = np.zeros(len(s))
    if mode == "bus":
        e[1:-1] = np.where(dwell[1:-1] == 0, np.minimum(m[1:], m[:-1]), 0)
    return cruise(d, T, e[:-1], e[1:], MODES[mode].a)


def string(u, lo, hi, end):
    """Corde tendue dans le tube [lo, hi] d'abscisses u, à partir de lo[0]. Bout libre : pente voulue `end`."""
    n, x = len(u), np.empty(len(u))
    x[0], i = lo[0], 0
    while i < n - 1:
        top, bot, it, ib = np.inf, -np.inf, i, i
        for k in range(i + 1, n + 1):
            if k < n:
                w = u[k] - u[i]
                a, b = (lo[k] - x[i]) / w, (hi[k] - x[i]) / w
            else:
                a = b = end
            if a > top:       # la corde bute sur le haut du tube
                j, t = it, hi[it]
                break
            if b < bot:
                j, t = ib, lo[ib]
                break
            if b <= top and k < n:
                top, it = b, k
            if a >= bot and k < n:
                bot, ib = a, k
        else:
            j, t = n - 1, x[i] + end * (u[-1] - u[i])
        x[i:j + 1] = np.interp(u[i:j + 1], [u[i], u[j]], [x[i], t])
        i = j
    return x


def fit(mode, arr, dep, s, free=None, minute=False):
    """(marche avant chaque arrêt, arrêt à chaque arrêt, retard sur l'heure affichée, tronçons impossibles), en secondes entières.

    arr, dep : heures publiées depuis le début du trajet. s : abscisses. free : pour un bus, temps cumulé (s) à la limite de
    vitesse. minute : source à la minute. L'heure affichée d'un arrêt est départ - retard (arrivée - retard au terminus).
    """
    M, n = MODES[mode], len(s)
    arr, dep = np.asarray(arr, float), np.asarray(dep, float)
    d = np.maximum(np.diff(s), 0)
    pub = dep.copy()
    pub[-1] = arr[-1]
    D = np.maximum(dep - arr, 0)[1:]
    D[-1] = 0  # l'attente au terminus d'arrivée suit la marche
    if mode == "bus":
        lim = np.clip(d / np.maximum(np.diff(free), 1e-6), 5, 28) if free is not None else np.full(n - 1, 13.9)
        v, bad = lim, np.clip(M.vbad * lim, *BUS_BAD)
        need, worst = d / (M.vmax * lim), d / bad
    else:
        v, bad = M.v, M.vbad
        need, worst = run_time(d, M.vmax, M.amax), run_time(d, bad, M.amax)
    easy = run_time(d, v, M.a)
    least, wish, most = M.stop
    held = np.maximum(D - (59 if minute else 0), 0)  # attente publiée, incompressible
    # terminus : pas d'arrêt à prévoir
    last = np.r_[np.ones(n - 2), 0]
    hard = np.maximum(need + np.maximum(least * last, held), .5)
    soft = np.maximum(easy + np.maximum(wish * last, D), 1)
    # 1. minutes publiées, élargies du retard minimal après un tronçon impossible
    lo, hi = pub, pub + (59 if minute else 0)
    hi[0] = lo[0]
    e, first = lo[0], np.maximum(worst + np.minimum(least * last, D if D.any() else np.inf), np.where(d > 0, 1, 0))
    wide, broken = hi.copy(), 0
    for k in range(1, n):
        t = e + first[k - 1]
        broken += t > hi[k]
        e = max(lo[k], t)
        wide[k] = max(hi[k], np.ceil(e))
    # 2. corde tendue
    if (wide > lo).any():
        def solve(f):  # f : part de confort dans R, de 0 (strict nécessaire) à 1
            R = hard + f * (soft - hard)
            u = np.r_[0, np.cumsum(R)]
            x = string(u, lo, wide, max((pub[-1] - pub[0]) / u[-1], 1))
            return x, (np.diff(x) / R).min()
        x, r = solve(1)
        if r < 1:
            a, b = 0, 1
            x, r = solve(0)
            if r >= 1:
                for _ in range(6):
                    f = (a + b) / 2
                    y, r = solve(f)
                    if r >= 1:
                        x, a = y, f
                    else:
                        b = f
        x = np.clip(np.round(x), lo, wide)
        for k in range(1, n):  # l'arrondi ne doit ni reculer ni sauter
            x[k] = min(max(x[k], x[k - 1] + (d[k - 1] > 0)), wide[k])
    else:
        x = pub.copy()
    # 3. temps d'arrêt : publié s'il existe, sinon ce que la marche laisse
    H = np.diff(x)
    spare = np.floor(H - easy)
    stop = np.clip(spare, least, most)
    if mode == "bus":  # moins de 3 s : le bus passe sans s'immobiliser
        stop = np.minimum(stop, np.floor(.3 * H))
        stop[stop < wish] = 0
        # tronçon intenable départ arrêté : pas d'arrêt non plus à son début
        stop[:-1][run_time(d, M.vmax * lim, M.amax)[1:] > H[1:]] = 0
    has = D > 0
    if has.any():
        gap = x[1:] - arr[1:]  # arrivée à l'heure publiée
        want = np.clip(wish, gap - 59, gap) if minute else gap
        least = np.minimum(max(least, wish if mode == "bus" else 0), D)
        stop = np.where(has, np.where(H - want < easy, np.clip(spare, least, want), want), stop)
    stop = np.clip(stop, 0, np.maximum(H - np.minimum(np.ceil(worst), np.maximum(H, 0)), 0))
    stop[-1] = max(dep[-1] - arr[-1], 0)
    run = np.r_[0, H]
    run[1:-1] -= stop[:-1]
    dwell = np.r_[dep[0] - arr[0], stop]
    late = np.maximum(x - hi, 0)
    return np.round(run).astype("u2"), np.round(dwell).astype("u2"), late.astype("i4"), int(broken)
