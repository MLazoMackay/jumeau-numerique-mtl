"""Compilation : départs, profils d'horaire, parcours et tracés vers les binaires lus par src/engine/transit/Timetable.ts.

Hiérarchie : départ (seconde, profil) -> profil (marche et arrêt de chaque tronçon) -> parcours (tracé, ligne,
destination, arrêts et abscisses) -> tracé (points 3D).
Les secondes d'un profil viennent d'allure.py. `profMin` = 1 : source à la minute, l'heure publiée est la minute entière.
`lateAt`, `late` : arrêts (indices dans run) atteints après leur heure publiée faute de temps, et retard en secondes.
`stopSta` : station (indice dans celles du paquet) de chaque arrêt, 65535 si aucune.
"""
import numpy as np

from .allure import fit, peaks
from .geom import cumlen, inside, project_stops, simplify
from .rail import LENGTH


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
        self.span = []       # par profil : durée totale publiée
        self.minute, self.late = [], []
        self.pfree = []      # par parcours : temps cumulé à la limite de vitesse, aux arrêts (bus)
        self.pmode, self.broken = [], []
        self.stop_sta = {}   # arrêt -> station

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
        """trips : lignes de Feed.trips. path_of(shape_id) -> (indice du tracé, points denses, abscisses, temps cumulé à la
        limite de vitesse ou None) ou None."""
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
                pi, dense, sd, free = P
                s, e, _ = project_stops(dense, sd, xy[st])
                self.pfree.append(None if free is None else np.interp(s, sd, free)), self.pmode.append(mode)
                s = fronts(mode, self.paths.convert(pi, s), self.paths.end(pi))
                self.err.append(e)
                self.pat[k] = len(self.ppath)
                self.ppath.append(pi), self.pline.append(line), self.phead.append(head)
                self.pstop += [self.stop(feed, i) for i in st]
                self.ps.append(s), self.pstart.append(len(self.pstop))
            p = self.pat[k]
            t0 = a[0]
            minute = not (np.any(a % 60) or np.any(d % 60))
            q = (p, minute, (a - t0).tobytes(), (d - t0).tobytes())
            if q not in self.prof:
                run, dw, late, broken = fit(mode, a - t0, d - t0, self.ps[p], self.pfree[p], minute)
                self.prof[q] = len(self.fpat)
                self.fpat.append(p), self.run.append(run), self.dwell.append(dw), self.span.append(int(d[-1] - t0))
                self.minute.append(minute), self.late.append(late), self.broken.append(broken)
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
        late = np.concatenate(self.late)
        a = {
            "pathStart": start, "pathS0": np.array(P.s0, "f4"), "pathLine": np.array(P.line, "u2"),
            "xy": xy, "z": np.concatenate(P.z), "level": np.concatenate(P.level),
            "patStart": np.array(self.pstart, "u4"), "patPath": np.array(self.ppath, "u4"), "patLine": np.array(self.pline, "u2"),
            "patHead": np.array(self.phead, "u2"), "patStop": np.array(self.pstop, "u4"), "patS": np.round(s * 10).astype("i4"),
            "profPat": np.array(self.fpat, "u4"), "run": np.concatenate(self.run), "dwell": np.concatenate(self.dwell),
            "profMin": np.array(self.minute, "u1"), "lateAt": np.flatnonzero(late).astype("u4"), "late": late[late > 0].astype("u2"),
            "svcStart": np.searchsorted(t[:, 0], np.arange(self.ns + 1)).astype("u4"),
            "tripStart": t[:, 1].astype("i4"), "tripProf": t[:, 2].astype("u4"),
            "stopXY": np.round(np.array([x[1:] for x in self.stops]) * 10).astype("i4"),
            "stopSta": np.array([self.stop_sta.get(i, 65535) for i in range(len(self.stops))], "u2"),
        }
        return a, ("pathStart", "xy", "z", "patStart", "patPath", "patStop", "patS", "profPat", "lateAt", "svcStart", "tripStart", "stopXY")

    def speeds(self, agency):
        """Vitesses de pointe affichées, pondérées par le nombre de départs, et écarts à l'horaire publié. agency : par ligne."""
        n = np.bincount(np.array(self.trips, "i8").reshape(-1, 3)[:, 2], minlength=len(self.fpat))
        out = {}
        for f, p in enumerate(self.fpat):
            v = peaks(self.pmode[p], self.ps[p], self.run[f], self.dwell[f])
            g = out.setdefault((self.pmode[p], agency[self.pline[p]]), {"v": [], "w": [], "late": 0, "broken": 0, "trips": 0})
            g["v"].append(v), g["w"].append(np.full(len(v), n[f]))
            g["late"] = max(g["late"], int(self.late[f].max()))
            g["broken"] += int(self.broken[f] * n[f])
            g["trips"] += int(n[f] * (self.broken[f] > 0))
        for (mode, a), g in sorted(out.items()):
            v, w = np.concatenate(g["v"]), np.concatenate(g["w"])
            o = np.argsort(v)
            c = np.cumsum(w[o])
            q = [v[o][min(np.searchsorted(c, x * c[-1]), len(v) - 1)] for x in (.5, .9, .99, .999, 1)]
            yield (f"  {a} {mode} : pointe médiane {q[0]:.1f}, p90 {q[1]:.1f}, p99 {q[2]:.1f}, p99,9 {q[3]:.1f}, max {q[4]:.1f} m/s ; "
                   f"tronçons impossibles {g['broken']} sur {c[-1]} ({g['trips']} départs, retard affiché max {g['late']} s)")

    def intervals(self):
        """(service, début, fin) de chaque départ, pour les totaux par tranche de 5 min."""
        t = self.table
        span = np.array(self.span)
        return t[:, 0], t[:, 1], t[:, 1] + span[t[:, 2]], np.array(self.pline)[np.array(self.fpat)[t[:, 2]]]
