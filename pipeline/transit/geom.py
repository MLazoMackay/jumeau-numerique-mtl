"""Outils géométriques des tracés : échantillonnage, lissage, projection des arrêts, altitudes."""
import json

import numpy as np
import shapely

from ..common.geo import EXTENT
from ..common.tiles import CLASSES, DATA, unpack

GROUND, BRIDGE, TUNNEL = 0, 1, 2


def cumlen(p):
    return np.r_[0, np.cumsum(np.hypot(*np.diff(p[:, :2], axis=0).T))]


def resample(p, step):
    """Points à pas constant (extrémités comprises) le long de la polyligne."""
    p = p[np.r_[True, np.hypot(*np.diff(p, axis=0).T) > 1e-3]]
    s = cumlen(p)
    n = max(2, int(round(s[-1] / step)) + 1)
    t = np.linspace(0, s[-1], n)
    return np.column_stack([np.interp(t, s, p[:, 0]), np.interp(t, s, p[:, 1])])


def smooth(v, sigma):
    """Filtre gaussien (sigma en échantillons) qui conserve les extrémités et les pentes de bout."""
    from scipy.ndimage import gaussian_filter1d
    if sigma <= 0 or len(v) < 3:
        return v
    v = np.asarray(v, float)
    k = min(int(4 * sigma) + 1, len(v) - 1)
    a = 2 * v[0] - v[k:0:-1]
    b = 2 * v[-1] - v[-2:-k - 2:-1]
    return gaussian_filter1d(np.concatenate([a, v, b]), sigma, axis=0, mode="nearest")[k:k + len(v)]


def normals(p):
    """Normale unitaire vers la droite du sens de marche, par point."""
    t = np.gradient(p, axis=0)
    t /= np.maximum(np.hypot(t[:, 0], t[:, 1]), 1e-9)[:, None]
    return np.column_stack([t[:, 1], -t[:, 0]])


def simplify(p, z, level, tol, tolz):
    """Indices conservés : Douglas-Peucker en plan (tol) et en altitude (tolz) ; les changements de niveau sont gardés."""
    s = cumlen(p)
    keep = np.zeros(len(p), bool)
    keep[[0, -1]] = True
    keep[1:] |= level[1:] != level[:-1]
    stack = [(a, b) for a, b in zip(np.flatnonzero(keep)[:-1], np.flatnonzero(keep)[1:])]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        m = slice(a + 1, b)
        d = p[b] - p[a]
        L = np.hypot(*d)
        q = p[m] - p[a]
        if L < 1e-6:
            e = np.hypot(q[:, 0], q[:, 1])
        else:
            u = np.clip((q @ d) / L ** 2, 0, 1)
            e = np.hypot(q[:, 0] - u * d[0], q[:, 1] - u * d[1])
        f = (s[m] - s[a]) / max(s[b] - s[a], 1e-9)
        ez = np.abs(z[m] - z[a] - f * (z[b] - z[a]))
        r = np.maximum(e / tol, ez / tolz)
        i = int(np.argmax(r))
        if r[i] > 1:
            i += a + 1
            keep[i] = True
            stack += [(a, i), (i, b)]
    return np.flatnonzero(keep)


def project_stops(p, s, q, reach=60.0):
    """Abscisses croissantes des arrêts q sur la polyligne p : programmation dynamique sur les minimums locaux de distance."""
    d = np.diff(p, axis=0)
    L2 = np.maximum((d ** 2).sum(1), 1e-9)
    cand = []
    for x in q:
        r = x - p[:-1]
        u = np.clip((r * d).sum(1) / L2, 0, 1)
        e = np.hypot(r[:, 0] - u * d[:, 0], r[:, 1] - u * d[:, 1])
        lo = np.r_[np.inf, e[:-1]]
        hi = np.r_[e[1:], np.inf]
        m = np.flatnonzero((e <= lo) & (e <= hi) & (e < max(reach, e.min() + 1)))
        cand.append((s[m] + u[m] * np.sqrt(L2[m]), e[m]))
    cost = cand[0][1] ** 2 + 1e-4 * cand[0][0]
    back = []
    for (s0, _), (s1, e1) in zip(cand[:-1], cand[1:]):
        # recul interdit, sauf 5 m d'imprécision
        c = np.where(s0[None] <= s1[:, None] + 5, cost[None], 1e12)
        b = np.argmin(c, 1)
        back.append(b)
        cost = c[np.arange(len(s1)), b] + e1 ** 2
    i = int(np.argmin(cost))
    out, err = [], []
    for k in range(len(q) - 1, -1, -1):
        out.append(cand[k][0][i])
        err.append(cand[k][1][i])
        if k:
            i = back[k - 1][i]
    return np.maximum.accumulate(out[::-1]), np.array(err[::-1]), float(cost.min())


def runs(mask):
    """Intervalles [a, b) où mask est vrai."""
    m = np.r_[False, mask, False].astype("i1")
    d = np.diff(m)
    return list(zip(np.flatnonzero(d == 1), np.flatnonzero(d == -1)))


def inside(p, margin=0):
    x0, y0, x1, y1 = EXTENT
    return (p[:, 0] >= x0 - margin) & (p[:, 0] <= x1 + margin) & (p[:, 1] >= y0 - margin) & (p[:, 1] <= y1 + margin)


class Deck:
    """Altitudes possibles d'une chaussée surélevée : triangles roulables dessinés (tuiles `structures`, ponts de la
    couche landmarks), et MNS LiDAR à défaut."""

    def __init__(self):
        from ..rails import DSM
        self.dsm = DSM()
        self.tiles = {}
        self.marks = []
        f = DATA / "landmarks" / "landmarks.json"
        if f.exists():
            j = json.loads(f.read_text("utf8"))
            road = [j["classes"].index(c) for c in ("chaussee", "marquage")]
            for e in j["landmarks"]:
                g = f.parent / f"{e['id']}-0.bin"
                if e["genre"] != "pont" or not g.exists():
                    continue
                m, a = unpack(g.read_bytes())
                p = a["position"] * j["pas"]
                for b in m["parts"]:
                    v = p[b["v0"]:b["v0"] + b["nv"]]
                    v = np.column_stack([v[:, 0] + b["x"], b["y"] - v[:, 2], v[:, 1] + b["z"]])
                    t = a["index"][b["i0"]:b["i0"] + b["ni"]].reshape(-1, 3)
                    c = a["aClass"][b["v0"]:b["v0"] + b["nv"]]
                    self.marks.append(self.flat(v[t[np.isin(c[t[:, 0]], road)]]))

    @staticmethod
    def flat(w):
        """Triangles à peu près horizontaux : (arbre, sommets (n, 3, 3)) ou None."""
        n = np.cross(w[:, 1] - w[:, 0], w[:, 2] - w[:, 0])
        w = w[np.abs(n[:, 2]) > .8 * np.maximum(np.linalg.norm(n, axis=1), 1e-9)]
        return (shapely.STRtree(shapely.polygons(w[:, :, :2])), w) if len(w) else None

    def tile(self, k):
        """Triangles roulables de la tuile de 500 m."""
        if k not in self.tiles:
            f = DATA / "structures" / "0" / f"{k[0]}_{k[1]}.bin"
            self.tiles[k] = None
            if f.exists():
                _, a = unpack(f.read_bytes())
                p = a["position"] * np.array([500 / 32000, 1 / 64, -500 / 32000])
                v = np.column_stack([p[:, 0] + k[0] * 500 + 250, p[:, 2] + k[1] * 500 + 250, p[:, 1]])
                t = a["index"].reshape(-1, 3)
                road = [CLASSES["ground"][c] for c in ("motorway", "arterial", "street", "service", "marking")]
                self.tiles[k] = self.flat(v[t[np.isin(a["aClass"][t[:, 0]], road)]])
        return self.tiles[k]

    def drawn(self, p, most=6, reach=1.0):
        """(n, most) altitudes des tabliers dessinés superposés à chaque point, NaN en complément."""
        out = np.full((len(p), most), np.nan)
        k = np.floor(p / 500).astype(int)
        trees = [t for t in self.marks if t] + [t for u in np.unique(k, axis=0) if (t := self.tile(tuple(u)))]
        pt = shapely.points(p)
        I, H = [], []
        for tree, w in trees:
            i, j = tree.query(pt, "dwithin", reach)
            a, b, c, q = w[j, 0], w[j, 1], w[j, 2], p[i]
            d = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (c[:, 0] - a[:, 0]) * (b[:, 1] - a[:, 1])
            d = np.where(np.abs(d) < 1e-9, 1e-9, d)
            v = ((q[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (c[:, 0] - a[:, 0]) * (q[:, 1] - a[:, 1])) / d
            u = ((b[:, 0] - a[:, 0]) * (q[:, 1] - a[:, 1]) - (q[:, 0] - a[:, 0]) * (b[:, 1] - a[:, 1])) / d
            h = a[:, 2] + v * (b[:, 2] - a[:, 2]) + u * (c[:, 2] - a[:, 2])
            h = np.clip(h, w[j, :, 2].min(1), w[j, :, 2].max(1))
            I.append(i), H.append(h)
        if not I:
            return out
        i, h = np.concatenate(I), np.concatenate(H)
        o = np.lexsort((h, i))
        i, h = i[o], h[o]
        new = np.r_[True, (i[1:] != i[:-1]) | (h[1:] - h[:-1] > .5)][:len(i)]
        i, h = i[new], h[new]
        r = np.arange(len(i)) - np.searchsorted(i, i)
        out[i[r < most], r[r < most]] = h[r < most]
        return out

    def lidar(self, p, grade=.08):
        """MNS le long d'un pont, NaN si inconnu. Ce qui dépasse la pente maximale (camion, arbre, ouvrage au-dessus) est
        rogné, les trous étroits (bord de tablier) sont bouchés."""
        from scipy.ndimage import maximum_filter1d, minimum_filter1d
        from ..rails import surface
        z = surface(self.dsm, p)
        ok = np.isfinite(z)
        if ok.sum() < 3:
            return z
        i = np.arange(len(p))
        z = minimum_filter1d(maximum_filter1d(np.interp(i, i[ok], z[ok]), 11, mode="nearest"), 11, mode="nearest")
        return envelope(z, np.r_[0, np.cumsum(np.hypot(*np.diff(p, axis=0).T))] * grade)


def envelope(z, s):
    """Plus grande courbe sous `z` dont la pente ne dépasse pas celle de `s`."""
    return np.minimum(np.minimum.accumulate(z - s) + s, np.minimum.accumulate((z + s)[::-1])[::-1] - s)


def follow(z, cost, slack):
    """Une altitude par point parmi les candidates (n, k), NaN exclues : coût propre, plus les marches au-delà de `slack`."""
    cost = np.where(np.isnan(z), 1e6, cost)
    z = np.nan_to_num(z, nan=-1e3)
    n, back, c = len(z), np.zeros(z.shape, "i2"), cost[0]
    for i in range(1, n):
        t = c[None] + np.maximum(np.abs(z[i][:, None] - z[i - 1][None]) - slack, 0)
        back[i] = t.argmin(1)
        c = t.min(1) + cost[i]
    k, out = int(c.argmin()), np.empty(n)
    for i in range(n - 1, -1, -1):
        out[i], k = z[i, k], back[i, k]
    return out


def near(mask, n):
    """Masque élargi de `n` points de chaque côté."""
    return np.convolve(mask, np.ones(2 * n + 1), "same") > 0 if mask.any() else mask


def drape(p, step, level, dtm, deck, sigma, clearance=7.0, grade=.06, depth=0.0, steep=.09, road=True):
    """Altitude le long d'un tracé échantillonné à pas constant.

    Au sol : MNT lissé. Près d'un pont : l'enchaînement le plus régulier entre le MNT, les tabliers dessinés (`road`), le
    MNS et une rampe de `clearance` mètres. Tunnel : interpolation entre les portails (depth = 0) ou profondeur fixe sous
    un sol très lissé. Aux abords des ouvrages, la pente est bornée à `steep`.
    """
    g = dtm.sample(p[:, 0], p[:, 1])
    z = g.copy()
    s = np.arange(len(z)) * step
    bridge, under = level == BRIDGE, level == TUNNEL
    if bridge.any():
        ground = level == GROUND
        lin = np.interp(s, s[ground], g[ground]) if ground.any() else smooth(g, 300 / step)
        ramp = np.full(len(z), np.nan)
        for a, e in runs(bridge):
            t = np.minimum(np.arange(e - a) + 1, np.arange(e - a, 0, -1)) * step
            ramp[a:e] = np.maximum(lin[a:e], np.minimum(lin[a:e] + t * grade, g[a:e] + clearance))
        # les viaducs ont des trous dans les niveaux publiés : tabliers et MNS restent permis sur les tronçons « au sol » voisins
        for a, e in runs(near(bridge, int(150 / step)) & ~under):
            h = [g[a:e], ramp[a:e], deck.lidar(p[a:e])] + (list(deck.drawn(p[a:e]).T) if road else [])
            h = np.column_stack(h)
            h[:, 1:][h[:, 1:] < g[a:e, None] - 3] = np.nan
            on = bridge[a:e, None]
            c = np.where(on, [.6, .3, .15] + [0] * (h.shape[1] - 3), [0, 9, .1] + [.1] * (h.shape[1] - 3))
            z[a:e] = follow(h, c, steep * step)
    if under.any():
        if depth:
            z[under] = np.minimum(smooth(g, 150 / step), g)[under] - depth
        else:
            lin = np.interp(s, s[~under], z[~under]) if (~under).any() else smooth(g, 300 / step) - 5
            for a, e in runs(under):
                t = np.minimum(np.arange(e - a) + 1, np.arange(e - a, 0, -1)) * step
                z[a:e] = np.minimum(lin[a:e], np.maximum(lin[a:e] - t * grade, g[a:e] - 5))
    m = near(bridge | (under & (depth == 0)), int(150 / step))
    if m.any():
        q = s * steep
        z = np.where(m, (envelope(z, q) - envelope(-z, q)) / 2, z)
    return smooth(z, sigma / step)
