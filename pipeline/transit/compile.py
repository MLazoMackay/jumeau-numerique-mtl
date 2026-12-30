"""Compilation : départs, profils d'horaire, parcours et tracés vers les binaires lus par src/engine/transit/Timetable.ts.

Hiérarchie : départ (seconde, profil) -> profil (marche et arrêt de chaque tronçon) -> parcours (tracé, ligne,
destination, arrêts et abscisses) -> tracé (points 3D).
"""
import numpy as np

from .geom import cumlen, inside, project_stops, simplify
from .rail import LENGTH

# Horaires sans temps d'arrêt (arrivée = départ) : arrêt (s) mini et maxi pris sur la marche précédente, dans la limite de ce
# que permettent l'accélération (m/s²) et la vitesse de pointe (m/s) du véhicule.
STOP = {"metro": (8, 25, 1.3, 20.0), "rem": (15, 30, 1.0, 27.0), "train": (30, 60, 0.5, 30.0), "bus": (3, 12, 1.2, 14.0)}


class Paths:
    """Tracés compilés, tous réseaux d'un même paquet."""

    def __init__(self, q, tol, tolz):
        self.q, self.tol, self.tolz = q, tol, tolz
        self.xy, self.z, self.level, self.line, self.s0, self.map = [], [], [], [], [], []

    def add(self, p, z, level, line):
        """p : tracé dense complet. N'en garde que la partie dans l'emprise ; les abscisses restent celles du tracé complet."""
        m = np.flatnonzero(inside(p, 50))
        if len(m) < 2:
            return None
        a, b = m[0], m[-1] + 1
        sd = cumlen(p)
        k = a + simplify(p[a:b], z[a:b], level[a:b], self.tol, self.tolz)
        xy = np.round(p[k] / self.q).astype("i4")
        ss = sd[a] + cumlen(xy * self.q)
        self.xy.append(xy), self.z.append(np.round(np.clip(z[k], -300, 320) * 100).astype("i2"))
        self.level.append(level[k].astype("u1")), self.line.append(line), self.s0.append(sd[a])
        self.map.append((sd[k], ss))
        return len(self.xy) - 1

    def convert(self, i, s):
        """Abscisse sur le tracé dense -> abscisse sur le tracé publié."""
        a, b = self.map[i]
        s = np.asarray(s, float)
        return np.where(s > a[-1], b[-1] + s - a[-1], np.where(s < a[0], s, np.interp(s, a, b)))

    def end(self, i):
        return self.map[i][1][-1]


def fronts(mode, s, end):
    """Abscisse de l'avant du véhicule à l'arrêt : rame centrée sur le quai, sans dépasser les bouts du tracé."""
    if mode == "bus":
        return s
    L = LENGTH[mode]
    return np.maximum.accumulate(np.clip(s + L / 2, min(L, end), max(end, s[-1])))


def spread(arr, dep, s):
    """Horaires publiés à la minute : plusieurs arrêts de suite à la même seconde. Les répartit selon la distance,
    dans la minute publiée, sans toucher au premier de chaque groupe ni au terminus."""
    n = len(arr)
    if (arr[1:] > dep[:-1]).all():
        return arr, dep
    arr, dep = arr.astype(float).copy(), dep.astype(float).copy()
    i = 0
    while i < n - 1:
        j = i
        while j + 1 < n and arr[j + 1] <= dep[i] and dep[j + 1] <= dep[i]:
            j += 1
        if j > i:
            if j + 1 < n:
                a, b, lo, hi = i, j + 1, dep[i], min(arr[j + 1], dep[i] + 60)
            else:
                # groupe final : le terminus garde son heure, le reste recule dans la minute précédente
                a, b, lo, hi = max(i - 1, 0), j, dep[max(i - 1, 0)], dep[i]
            for k in range(a + 1, b):
                f = (s[k] - s[a]) / max(s[b] - s[a], 1e-6)
                arr[k] = dep[k] = np.floor(lo + (hi - lo) * f)
        i = max(j, i + 1)
    return np.maximum.accumulate(arr), np.maximum.accumulate(dep)


def hops(mode, arr, dep, s):
    """(marche avant chaque arrêt, arrêt à chaque arrêt), en secondes entières. Le départ publié est toujours respecté."""
    lo, hi, acc, vmax = STOP[mode]
    run = np.r_[0, arr[1:] - dep[:-1]].astype(float)
    d = np.r_[0, np.diff(s)]
    best = np.where(d > vmax ** 2 / acc, d / vmax + vmax / acc, 2 * np.sqrt(np.maximum(d, 0) / acc))
    dwell = (dep - arr).astype(float)
    # arrivée publiée trop tôt pour être tenue (parfois à la seconde du départ précédent) : prise sur l'arrêt qui suit
    late = np.where(run < .8 * best, np.clip(best - run, 0, np.maximum(dwell - 10, 0)), 0)
    late[[0, -1]] = 0
    run, dwell = run + late, dwell - late
    add = np.minimum(np.clip(np.floor(run - best), lo, hi), np.floor(run * .3))
    add[dwell > 0] = 0
    add[[0, -1]] = 0
    return np.clip(np.round(run - add), 0, 65535).astype("u2"), np.clip(np.round(dwell + add), 0, 65535).astype("u2")


class Pack:
    """Un fichier de départs : tous les trajets d'un groupe de réseaux."""

    def __init__(self, name, paths, nservices):
        self.name, self.paths, self.ns = name, paths, nservices
        self.pat = {}        # clé -> indice
        self.pstart, self.ppath, self.pline, self.phead, self.pstop, self.ps = [0], [], [], [], [], []
        self.prof = {}
        self.fpat, self.run, self.dwell = [], [], []
        self.trips = []      # (service, départ, profil, fin)
        self.stops, self.stop_id = [], {}
        self.heads, self.head_id = [], {}
        self.err = []
        self.span = []       # par profil : durée totale

    def stop(self, feed, i):
        k = (feed.key, i)
        if k not in self.stop_id:
            r = feed.stops.iloc[i]
            self.stop_id[k] = len(self.stops)
            self.stops.append((r["name"], r.x, r.y))
        return self.stop_id[k]

    def head(self, h):
        if h not in self.head_id:
            self.head_id[h] = len(self.heads)
            self.heads.append(h)
        return self.head_id[h]

    def add_trips(self, feed, trips, path_of, line_of, mode_of, services, head_of):
        """trips : lignes de Feed.trips. path_of(shape_id) -> (indice du tracé, points denses, abscisses) ou None."""
        xy = feed.stops[["x", "y"]].to_numpy()
        raw, skipped = {}, 0
        for r in trips.itertuples():
            P = path_of(r.shape_id)
            if P is None:
                skipped += 1
                continue
            st, a, d = feed.stop[r.a:r.b], feed.arr[r.a:r.b], feed.dep[r.a:r.b]
            line = line_of(r.route_id)
            head = self.head(head_of(r))
            mode = mode_of(r.route_id)
            k = (r.shape_id, line, head, st.tobytes())
            if k not in self.pat:
                pi, dense, sd = P
                s, e, _ = project_stops(dense, sd, xy[st])
                s = fronts(mode, self.paths.convert(pi, s), self.paths.end(pi))
                self.err.append(e)
                self.pat[k] = len(self.ppath)
                self.ppath.append(pi), self.pline.append(line), self.phead.append(head)
                self.pstop += [self.stop(feed, i) for i in st]
                self.ps.append(s), self.pstart.append(len(self.pstop))
            p = self.pat[k]
            t0 = a[0]
            q = (p, (a - t0).tobytes(), (d - t0).tobytes())
            if q not in self.prof:
                x, y = spread(a - t0, d - t0, self.ps[p])
                run, dw = hops(mode, x, y, self.ps[p])
                self.prof[q] = len(self.fpat)
                self.fpat.append(p), self.run.append(run), self.dwell.append(dw), self.span.append(int(d[-1] - t0))
            f = self.prof[q]
            self.trips.append((services[r.service_id], int(t0), f))
        return skipped

    def arrays(self):
        """Tableaux MTT1 et noms des tableaux à encoder en delta."""
        t = np.array(self.trips, "i8").reshape(-1, 3)
        t = t[np.lexsort((t[:, 2], t[:, 1], t[:, 0]))]
        self.table = t
        P = self.paths
        xy = np.concatenate(P.xy)
        start = np.r_[0, np.cumsum([len(x) for x in P.xy])].astype("u4")
        s = np.concatenate(self.ps)
        a = {
            "pathStart": start, "pathS0": np.array(P.s0, "f4"), "pathLine": np.array(P.line, "u2"),
            "xy": xy, "z": np.concatenate(P.z), "level": np.concatenate(P.level),
            "patStart": np.array(self.pstart, "u4"), "patPath": np.array(self.ppath, "u4"), "patLine": np.array(self.pline, "u2"),
            "patHead": np.array(self.phead, "u2"), "patStop": np.array(self.pstop, "u4"), "patS": np.round(s * 10).astype("i4"),
            "profPat": np.array(self.fpat, "u4"), "run": np.concatenate(self.run), "dwell": np.concatenate(self.dwell),
            "svcStart": np.searchsorted(t[:, 0], np.arange(self.ns + 1)).astype("u4"),
            "tripStart": t[:, 1].astype("i4"), "tripProf": t[:, 2].astype("u4"),
            "stopXY": np.round(np.array([x[1:] for x in self.stops]) * 10).astype("i4"),
        }
        return a, ("pathStart", "xy", "z", "patStart", "patPath", "patStop", "patS", "profPat", "svcStart", "tripStart", "stopXY")

    def intervals(self):
        """(service, début, fin) de chaque départ, pour les totaux par tranche de 5 min."""
        t = self.table
        span = np.array(self.span)
        return t[:, 0], t[:, 1], t[:, 1] + span[t[:, 2]], np.array(self.pline)[np.array(self.fpat)[t[:, 2]]]
