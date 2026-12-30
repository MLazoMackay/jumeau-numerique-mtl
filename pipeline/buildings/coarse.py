"""Niveaux lointains : blocs fusionnés (LOD 2) et îlots (LOD 3) à partir des paliers plats du LOD 1."""
from typing import NamedTuple

import numpy as np
import shapely

from .mesh import Net, flat, visible_walls


class Far(NamedTuple):
    gap: float  # m : deux volumes plus proches que ceci peuvent fusionner
    dz: float  # m : écart d'altitude maximal entre voisins fusionnés
    spread: float  # m : étendue maximale des altitudes d'un bloc
    tall: float  # m : au-dessus, un volume ne fusionne qu'avec ses propres paliers
    tol: float  # m : simplification du contour
    hole: float  # m² : cours plus petites comblées
    amin: float  # m² : blocs bas plus petits abandonnés
    hmin: float  # m : hauteur à partir de laquelle un petit bloc est gardé
    reach: float  # m : étendue maximale d'un bloc
    sink: float  # m : enfoncement sous le terrain


FAR = {
    2: Far(gap=0.8, dz=1.6, spread=3.2, tall=26, tol=1.6, hole=60, amin=38, hmin=9, reach=260, sink=2.5),
    # 14 m : les maisons isolées d'un même côté de rue se fondent en une rangée, sans franchir la rue
    3: Far(gap=14.0, dz=5.0, spread=8.0, tall=24, tol=4.0, hole=900, amin=420, hmin=16, reach=420, sink=5.0),
}


def merge(g, z, h, cls, o):
    """Groupes de volumes à fondre, par paires d'altitudes voisines d'abord. Renvoie l'indice de groupe de chaque volume."""
    n = len(g)
    tree = shapely.STRtree(g)
    i, j = tree.query(g, predicate="dwithin", distance=o.gap)
    m = i < j
    i, j = i[m], j[m]
    dz = np.abs(z[i] - z[j])
    tall = h >= o.tall
    ok = (dz < o.dz) & (tall[i] == tall[j]) & (cls[i] == cls[j])
    if o.gap > 2 and len(i):  # les tours ne fusionnent qu'au contact
        t = np.flatnonzero(ok & tall[i])
        ok[t] = shapely.distance(g[i[t]], g[j[t]]) < 0.8
    i, j, dz = i[ok], j[ok], dz[ok]
    k = np.argsort(dz, kind="stable")
    up = list(range(n))
    lo, hi = z.tolist(), z.tolist()
    b = shapely.bounds(g).tolist()

    def root(a):
        while up[a] != a:
            up[a] = up[up[a]]
            a = up[a]
        return a

    for a, c in zip(i[k].tolist(), j[k].tolist()):
        a, c = root(a), root(c)
        if a == c:
            continue
        l, u = min(lo[a], lo[c]), max(hi[a], hi[c])
        p, q = b[a], b[c]
        e = [min(p[0], q[0]), min(p[1], q[1]), max(p[2], q[2]), max(p[3], q[3])]
        if u - l > o.spread or max(e[2] - e[0], e[3] - e[1]) > o.reach:
            continue
        up[c] = a
        lo[a], hi[a], b[a] = l, u, e
    return np.array([root(a) for a in range(n)])


def blocks(g, z, base, ground, cls, seed, o):
    """Volumes plats vers blocs : liste de (polygone, z, base, sol, classe, graine)."""
    area = shapely.area(g)
    grp = merge(g, z, z - ground, cls, o)
    order = np.argsort(grp, kind="stable")
    cuts = np.flatnonzero(np.diff(grp[order])) + 1
    r = o.gap / 2 + 0.05
    out = []
    for m in np.split(order, cuts):
        w = area[m]
        t = w.sum()
        if len(m) == 1:
            p = g[m[0]]
        else:
            p = shapely.buffer(shapely.union_all(shapely.buffer(g[m], r, join_style="mitre", mitre_limit=2)), -r, join_style="mitre", mitre_limit=2)
        zz = float((z[m] * w).sum() / t)
        gr = float((ground[m] * w).sum() / t)
        big = m[np.argmax(w)]
        # une tour garde un contour plus fin que les îlots bas
        tol = o.tol if zz - gr < o.tall else o.tol * 0.6
        p = shapely.simplify(p, tol)
        for q in shapely.get_parts(p):
            if q.is_empty or q.geom_type != "Polygon":
                continue
            if q.area < o.amin and not (zz - gr >= o.hmin and q.area > o.amin * 0.35):
                continue
            if len(q.interiors):
                q = shapely.Polygon(q.exterior, [r for r in q.interiors if shapely.Polygon(r).area > o.hole])
            out.append((q, zz, float(base[m].min()) - o.sink, gr, int(cls[big]), int(seed[big])))
    return out


def build(g, z, base, ground, cls, seed, lod):
    """Maillages des blocs d'une tuile : liste de (sommets, triangles, sol, classe, graine)."""
    B = blocks(g, z, base, ground, cls, seed, FAR[lod])
    nets = [Net([flat(b[0], b[1])], 0.1) for b in B]
    hid = visible_walls(nets)
    return [(*n.mesh(b[2], h), b[3], b[4], b[5]) for n, h, b in zip(nets, hid, B)]
