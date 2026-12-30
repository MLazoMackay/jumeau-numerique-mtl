"""Tracés ferroviaires : cheminement sur les voies d'Overture (métro, REM, trains), un tracé par sens de marche.

Les tracés GTFS du métro sont des droites entre stations (jusqu'à 559 m d'erreur) : seuls ses arrêts servent.
Ceux du REM et d'exo suivent la bonne voie à 1 m près : ils guident le choix de la voie.
"""
import heapq

import numpy as np
import shapely

from ..common.geo import geoms_lonlat_to_local
from ..common.tiles import WORK
from .geom import BRIDGE, TUNNEL, cumlen, normals, resample, smooth

# Longueur des véhicules (m) : l'avant s'arrête une demi-longueur après le milieu du quai.
LENGTH = {"metro": 152.0, "rem": 76.0, "train": 180.0, "bus": 12.0}
METRO = {"1": "Ligne Verte", "2": "Ligne Orange", "4": "Ligne jaune", "5": "Ligne bleue"}
CLASS = {"metro": "subway", "rem": "light_rail", "train": "standard_gauge"}
STEP = 4.0


class Rails:
    """Graphe orienté : une arête par sens et par tronçon entre deux connecteurs."""

    def __init__(self, mode):
        import pyarrow.parquet as pq
        t = pq.read_table(WORK / "ov" / "segment.parquet",
                          columns=["class", "names", "connectors", "rail_flags", "geometry"],
                          filters=[("subtype", "=", "rail"), ("class", "=", CLASS[mode])]).to_pandas()
        g = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.to_numpy()))
        self.u, self.v, self.p, self.lv, self.name = [], [], [], [], []
        for line, names, con, flags in zip(g, t.names, t.connectors, t.rail_flags):
            name = (names or {}).get("primary") or ""
            c = shapely.get_coordinates(line)
            s = cumlen(c)
            at = sorted({(float(k["at"]) * s[-1], k["connector_id"]) for k in con})
            at = ([] if at and at[0][0] < .5 else [(0.0, None)]) + at + ([] if at and at[-1][0] > s[-1] - .5 else [(s[-1], None)])
            fl = []
            for f in flags if flags is not None else []:
                b = f["between"] if f["between"] is not None else (0, 1)
                for v in f["values"]:
                    if v in ("is_tunnel", "is_bridge"):
                        fl.append((float(b[0]) * s[-1], float(b[1]) * s[-1], TUNNEL if v == "is_tunnel" else BRIDGE))
            cuts = sorted({x for f in fl for x in f[:2]})
            for (a, ca), (b, cb) in zip(at, at[1:]):
                if b - a < .05:
                    continue
                k = np.r_[a, s[(s > a + .01) & (s < b - .01)], [x for x in cuts if a + .01 < x < b - .01], b]
                k = np.unique(k)
                q = np.column_stack([np.interp(k, s, c[:, 0]), np.interp(k, s, c[:, 1])])
                mid = (k[1:] + k[:-1]) / 2
                l = np.zeros(len(mid), "u1")
                for x, y, v in fl:
                    l[(mid > x) & (mid < y)] = v
                for w in ((ca, cb, q, l), (cb, ca, q[::-1], l[::-1])):
                    self.u.append(w[0]), self.v.append(w[1]), self.p.append(w[2]), self.lv.append(w[3]), self.name.append(name)
        self.n = len(self.p)
        self.len = np.array([cumlen(p)[-1] for p in self.p])
        self.lines = np.array([shapely.linestrings(p) for p in self.p])
        self.tree = shapely.STRtree(self.lines)
        self.out = {}
        for i, u in enumerate(self.u):
            if u is not None:
                self.out.setdefault(u, []).append(i)

    def heading(self, i, end):
        p = self.p[i]
        d = p[-1] - p[-2] if end else p[1] - p[0]
        return np.arctan2(d[1], d[0])

    def next(self, i, most=np.radians(50)):
        """Suites possibles sans rebroussement, avec l'angle de déviation."""
        h = self.heading(i, True)
        for j in self.out.get(self.v[i], ()):
            if j ^ 1 != i:
                a = abs((self.heading(j, False) - h + np.pi) % (2 * np.pi) - np.pi)
                if a < most:
                    yield j, a

    def route(self, a, b, cost, reach):
        """Suite d'arêtes la moins chère entre deux points, chaque bout étant pris sur les voies à moins de `reach`."""
        near = lambda q: {int(i): shapely.distance(self.lines[i], shapely.points(q)) for i in self.tree.query(shapely.points(q), "dwithin", reach)}
        src, dst = near(a), near(b)
        pq = [(cost(i) + d * 2, i, -1) for i, d in src.items()]
        heapq.heapify(pq)
        done = {}
        while pq:
            c, i, prev = heapq.heappop(pq)
            if i in done:
                continue
            done[i] = prev
            if i in dst and not (prev == -1 and self.locate(i, a) > self.locate(i, b)):
                path = [i]
                while done[path[-1]] != -1:
                    path.append(done[path[-1]])
                return path[::-1]
            for j, t in self.next(i):
                if j not in done:
                    heapq.heappush(pq, (c + cost(j) + 5 * t + (dst[j] * 2 if j in dst else 0), j, i))
        raise RuntimeError("aucun chemin sur les voies")

    def locate(self, i, q):
        return shapely.line_locate_point(self.lines[i], shapely.points(q))

    def extend(self, path, need_before, need_after):
        """Prolonge le chemin le plus droit possible au-delà des terminus (arrière-gares)."""
        path = list(path)
        while need_after > 0:
            nx = sorted(((a, j) for j, a in self.next(path[-1]) if j not in path), key=lambda x: x[0])
            if not nx:
                break
            path.append(nx[0][1])
            need_after -= self.len[nx[0][1]]
        while need_before > 0:
            nx = sorted(((a, j ^ 1) for j, a in self.next(path[0] ^ 1) if j ^ 1 not in path), key=lambda x: x[0])
            if not nx:
                break
            path.insert(0, nx[0][1])
            need_before -= self.len[nx[0][1]]
        return path

    def coords(self, path):
        p = np.concatenate([self.p[path[0]][:1]] + [self.p[i][1:] for i in path])
        return p, np.concatenate([self.lv[i] for i in path])

    def match(self, mode, line, shape, a, b):
        """Tracé (points à pas STEP, niveau) d'un sens de marche, prolongé d'une rame au-delà des deux terminus."""
        if mode == "metro":
            want = METRO[line]
            cost = lambda i: self.len[i] * (1 if self.name[i] == want else 1.5 if not self.name[i] else 30)
            path = self.route(a, b, cost, 70)
        else:
            guide = shapely.linestrings(shape)
            shapely.prepare(guide)
            memo = {}

            def cost(i):
                if i not in memo:
                    q = resample(self.p[i], 10)
                    pt = shapely.points(q)
                    d = shapely.distance(guide, pt)
                    s = shapely.line_locate_point(guide, pt)
                    d[(s < 1) | (s > guide.length - 1)] = 0
                    h = shapely.line_interpolate_point(guide, np.minimum(s + 5, guide.length))
                    o = shapely.line_interpolate_point(guide, np.maximum(s - 5, 0))
                    t = np.column_stack([shapely.get_x(h) - shapely.get_x(o), shapely.get_y(h) - shapely.get_y(o)])
                    back = (t * np.gradient(q, axis=0)).sum(1) < 0
                    memo[i] = self.len[i] * (np.mean(np.minimum(d, 60) ** 2 / 4) + .05 + 500 * np.mean(back & (d < 60) & (d > 0)))
                return memo[i]
            path = self.route(a, b, cost, 40)
        margin = LENGTH[mode] / 2 + 20
        path = self.extend(path, margin - self.locate(path[0], a), margin - (self.len[path[-1]] - self.locate(path[-1], b)))
        p, l = self.coords(path)
        s = cumlen(p)
        q = resample(p, STEP)
        t = np.linspace(0, s[-1], len(q))
        lv = l[np.clip(np.searchsorted(s, t, "right") - 1, 0, len(l) - 1)]
        if mode == "metro":
            q = self.right_track(q, METRO[line])
        q = smooth(q, 8 / STEP)
        # coupe ce qui dépasse la marge aux deux bouts
        L = shapely.linestrings(q)
        s0 = max(0, shapely.line_locate_point(L, shapely.points(a)) - margin)
        s1 = min(L.length, shapely.line_locate_point(L, shapely.points(b)) + margin)
        t = cumlen(q)
        k = (t >= s0) & (t <= s1)
        return q[k], lv[k]

    def right_track(self, q, name):
        """Métro : circulation à droite. Voie parallèle si elle est dessinée, sinon décalage de 1,9 m."""
        n = normals(smooth(q, 3))
        ray = shapely.linestrings(np.stack([q - 12 * n, q + 12 * n], 1))
        ids = [i for i in range(0, self.n, 2) if self.name[i] in (name, "")]
        tree = shapely.STRtree(self.lines[ids])
        ri, li = tree.query(ray, "intersects")
        x = shapely.intersection(ray[ri], self.lines[ids][li])
        x = shapely.centroid(x)
        off = shapely.line_locate_point(ray[ri], x) - 12
        t = np.gradient(q, axis=0)[ri]
        # écarte les croisements et les bretelles : la voie doit être presque parallèle
        seg = self.lines[ids][li]
        s = shapely.line_locate_point(seg, x)
        a, b = (shapely.get_coordinates(shapely.line_interpolate_point(seg, np.clip(s + d, 0, shapely.length(seg)))) for d in (-3, 3))
        d = b - a
        par = np.abs((d * t).sum(1)) > .995 * np.hypot(*d.T) * np.hypot(*t.T)
        right = np.zeros(len(q))
        left = np.zeros(len(q), bool)
        m = par & (off > 1.5)
        np.maximum.at(right, ri[m], off[m])
        left[ri[par & (off < -1.5)]] = True
        shift = np.where(right > 0, right, np.where(left, 0, 1.9))
        from scipy.ndimage import median_filter
        shift = smooth(median_filter(shift, 31, mode="nearest"), 25 / STEP)
        return q + n * shift[:, None]


class Profile:
    """Altitude et niveau des voies, repris de rail_lines.parquet (pipeline.rails), pour que les rames roulent sur les rails dessinés."""

    def __init__(self, mode):
        import pandas as pd
        f = WORK / "rail_lines.parquet"
        self.tree = None
        if not f.exists():
            return
        t = pd.read_parquet(f, columns=["mode", "level", "geometry"], filters=[("mode", "=", mode)])
        a, b, l = [], [], []
        for g, lv in zip(shapely.from_wkb(t.geometry.to_numpy()), t.level):
            c = shapely.get_coordinates(g, include_z=True)
            a.append(c[:-1]), b.append(c[1:]), l.append(np.full(len(c) - 1, lv, "u1"))
        self.a, self.b, self.lv = np.concatenate(a), np.concatenate(b), np.concatenate(l)
        self.tree = shapely.STRtree(shapely.linestrings(np.stack([self.a[:, :2], self.b[:, :2]], 1)))

    def sample(self, q, level, reach):
        """(altitude ou NaN, niveau) aux points q, par la voie parallèle la plus proche de même niveau."""
        z, lv = np.full(len(q), np.nan), level.copy()
        if self.tree is None:
            return z, lv
        i, j = self.tree.query(shapely.points(q), "dwithin", reach)
        d = self.b[j, :2] - self.a[j, :2]
        L = np.maximum(np.hypot(*d.T), 1e-6)
        t = np.gradient(q, axis=0)[i]
        r = q[i] - self.a[j, :2]
        u = np.clip((r * d).sum(1) / L ** 2, 0, 1)
        e = np.hypot(r[:, 0] - u * d[:, 0], r[:, 1] - u * d[:, 1])
        par = np.abs((d * t).sum(1)) / L / np.maximum(np.hypot(*t.T), 1e-6)
        cost = e + 30 * (par < .97) + 6 * (self.lv[j] != level[i])
        o = np.lexsort((cost, i))
        o = o[np.r_[True, i[o][1:] != i[o][:-1]]]
        o = o[(e[o] < reach) & (par[o] >= .97)]
        z[i[o]] = self.a[j[o], 2] + u[o] * (self.b[j[o], 2] - self.a[j[o], 2])
        lv[i[o]] = self.lv[j[o]]
        return z, lv
