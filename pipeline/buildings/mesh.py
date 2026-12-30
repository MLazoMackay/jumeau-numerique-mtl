"""Nettoyage et maillage d'un bâtiment.

Un toit de roofer est une partition plane de l'emprise : chaque pan est un polygone 2D et un plan z = ax + by + c.
On nettoie donc en 2D (fusion des pans coplanaires, des lamelles et des petits édicules, simplification commune des
arêtes), puis on reconstruit : pans, murs aux ressauts, murs extérieurs jusque sous le terrain. Rien ne flotte, pas de
plancher, et les arêtes partagées le restent.
"""
import heapq
from math import hypot
from typing import NamedTuple

import mapbox_earcut
import numpy as np
import shapely


class Opt(NamedTuple):
    amin: float  # m² : tout pan plus petit est absorbé par un voisin
    wmin: float  # m : idem pour les lamelles (largeur moyenne)
    astep: float  # m² : un pan plus petit que ceci...
    step: float  # m : ... et à moins de ce ressaut du voisin est absorbé
    flat: float  # m : écart maximal entre deux pans jugés coplanaires
    tol: float  # m : simplification des arêtes (Visvalingam, racine de l'aire)
    snap: float  # m : deux altitudes plus proches que ceci au même point sont confondues


LOD0 = Opt(amin=5.0, wmin=0.9, astep=20.0, step=1.1, flat=0.30, tol=0.35, snap=0.30)
LOD1 = Opt(amin=14.0, wmin=2.0, astep=60.0, step=1.5, flat=0.60, tol=0.9, snap=0.60)
MAX_SLOPE = 2.5  # au-delà (68°), un pan de toit est un artefact de mur


class Part(NamedTuple):
    """Pan de toit : polygone (repère local), plan, bornes d'altitude."""
    poly: shapely.Polygon
    a: float
    b: float
    c: float
    lo: float
    hi: float

    def z(self, x, y):
        return np.clip(self.a * x + self.b * y + self.c, self.lo, self.hi)


def plane(p):
    """Plan d'un anneau 3D (méthode de Newell), sous la forme (a, b, c)."""
    if np.ptp(p[:, 2]) < 0.02:
        return 0.0, 0.0, float(p[:, 2].mean())
    q = np.roll(p, -1, 0)
    m = p.mean(0)
    nx = ((p[:, 1] - q[:, 1]) * (p[:, 2] + q[:, 2] - 2 * m[2])).sum()
    ny = ((p[:, 2] - q[:, 2]) * (p[:, 0] + q[:, 0] - 2 * m[0])).sum()
    nz = ((p[:, 0] - q[:, 0]) * (p[:, 1] + q[:, 1] - 2 * m[1])).sum()
    if abs(nz) < 1e-6:
        return 0.0, 0.0, float(p[:, 2].max())
    a, b = -nx / nz, -ny / nz
    return float(a), float(b), float(m[2] - a * m[0] - b * m[1])


def merge(g):
    """Union de pans jointifs. Quelques toits ont des arêtes mal jointes : union générale, plus lente."""
    try:
        return shapely.coverage_union_all(g)
    except shapely.errors.GEOSException:
        return shapely.union_all(shapely.make_valid(np.array(g, object)))


def clean(faces, o):
    """faces : pans de roofer, chacun une liste d'anneaux (n, 3) en repère local. Renvoie une liste de Part."""
    org = faces[0][0][0, :2].round()
    P, planes, key = [], [], {}
    edge, rings = {}, []
    for f in faces:
        rr = []
        for r in f:
            q = np.round((r[:, :2] - org) * 100).astype(int)
            ids = []
            for t in map(tuple, q.tolist()):
                i = key.setdefault(t, len(key))
                if not ids or ids[-1] != i:
                    ids.append(i)
            if len(ids) > 1 and ids[0] == ids[-1]:
                ids.pop()
            if len(ids) > 2:
                rr.append(ids)
            elif not rr:
                break
        if rr:
            rings.append(rr)
            r = f[0].copy()
            r[:, :2] -= org
            planes.append((*plane(r), float(r[:, 2].min()), float(r[:, 2].max())))
    if not rings:
        return []
    X = np.array(list(key), float) / 100
    XL = X.tolist()
    n = len(rings)
    for f, rr in enumerate(rings):
        for r in rr:
            for u, v in zip(r, r[1:] + r[:1]):
                edge[u, v] = f
    P = [shapely.Polygon(X[rr[0]], [X[h] for h in rr[1:]]) for rr in rings]
    area = [p.area for p in P]
    group = [[i] for i in range(n)]
    if n > 1:
        per = [p.length for p in P]
        verts = [{i for r in rr for i in r} for rr in rings]
        adj = [{} for _ in range(n)]
        for (u, v), f in edge.items():
            g = edge.get((v, u))
            if g is not None and g != f:
                l = hypot(XL[u][0] - XL[v][0], XL[u][1] - XL[v][1])
                adj[f].setdefault(g, []).append((u, v, l))

        def gap(f, g):
            """Longueur commune et ressaut moyen entre deux pans."""
            a, b, c = (planes[f][i] - planes[g][i] for i in range(3))
            s = t = 0.0
            for u, v, l in adj[f][g]:
                s += l
                t += l * (abs(a * XL[u][0] + b * XL[u][1] + c) + abs(a * XL[v][0] + b * XL[v][1] + c)) / 2
            return s, t / max(s, 1e-9)

        def target(f):
            """Voisin qui doit absorber le pan f, ou None."""
            if not adj[f]:
                return None
            must = area[f] < o.amin or 2 * area[f] / max(per[f], 1e-9) < o.wmin or hypot(*planes[f][:2]) > MAX_SLOPE
            best, score = None, 0.0
            for g in adj[f]:
                l, dz = gap(f, g)
                if not must:
                    if area[g] < area[f]:
                        continue
                    if not (area[f] < o.astep and dz < o.step):
                        a, b, c = (planes[f][i] - planes[g][i] for i in range(3))
                        if dz > o.flat or max(abs(a * XL[i][0] + b * XL[i][1] + c) for i in verts[f]) > o.flat * 1.4:
                            continue
                s = l / (0.3 + dz) * (1 if hypot(*planes[g][:2]) < MAX_SLOPE else 0.01)
                if s > score:
                    best, score = g, s
            return best

        alive = [True] * n
        q = [(area[f], f) for f in range(n)]
        heapq.heapify(q)
        while q:
            s, f = heapq.heappop(q)
            if not alive[f] or s != area[f]:
                continue
            g = target(f)
            if g is None:
                continue
            if area[f] > area[g]:  # le plan du plus grand l'emporte
                planes[g] = planes[f]
            shared = sum(e[2] for e in adj[f][g])
            alive[f] = False
            group[g] += group[f]
            area[g] += area[f]
            per[g] += per[f] - 2 * shared
            verts[g] |= verts[f]
            del adj[g][f]
            for h, e in adj[f].items():
                if h != g:
                    adj[g].setdefault(h, []).extend(e)
                    back = adj[h].pop(f)
                    adj[h].setdefault(g, []).extend(back)
                    heapq.heappush(q, (area[h], h))
            heapq.heappush(q, (area[g], g))
        keep = [f for f in range(n) if alive[f]]
        polys = [P[f] if len(group[f]) == 1 else merge([P[i] for i in group[f]]) for f in keep]
    else:
        keep, polys = [0], P
    out = simplify(polys, o.tol)
    parts = []
    for p, f in zip(out, keep):
        a, b, c, lo, hi = planes[f]
        c -= a * org[0] + b * org[1]
        for g in shapely.get_parts(p):
            if g.area > 0.2:
                parts.append(Part(shapely.transform(g, lambda t: t + org), a, b, c, lo - 0.2, hi + 0.2))
    return parts


def simplify(polys, tol):
    """Simplifie une partition sans ouvrir de fente entre polygones. Garde l'original si le résultat est dégénéré."""
    s = shapely.coverage_simplify(np.array(polys, object), tol)
    if shapely.is_empty(s).any() or not shapely.is_valid(s).all():
        return polys
    return list(s)


def flat(poly, z):
    return Part(poly, 0.0, 0.0, float(z), float(z), float(z))


class Net:
    """Pans d'un bâtiment recousus : sommets communs, altitudes confondues, arêtes orientées (intérieur à gauche)."""

    def __init__(self, parts, snap):
        self.parts = parts
        key = {}
        self.rings = []
        zs = {}
        for f, p in enumerate(parts):
            q = shapely.orient_polygons(p.poly)
            rr = []
            for r in (q.exterior, *q.interiors):
                c = np.round(shapely.get_coordinates(r)[:-1], 3)
                z = p.z(c[:, 0], c[:, 1]).tolist()
                ids = [key.setdefault(t, len(key)) for t in map(tuple, c.tolist())]
                rr.append(ids)
                for i, h in zip(ids, z):
                    zs.setdefault(i, []).append((h, f))
            self.rings.append(rr)
        self.xy = np.array(list(key)).reshape(-1, 2)
        self.z = {}
        for i, l in zs.items():
            l.sort()
            run = [l[0]]
            for t in l[1:] + [(1e9, -1)]:
                if t[0] - run[-1][0] > snap:
                    m = sum(h for h, _ in run) / len(run)
                    for _, f in run:
                        self.z[f, i] = m
                    run = []
                run.append(t)
        self.edge = {}
        for f, rr in enumerate(self.rings):
            for r in rr:
                for u, v in zip(r, r[1:] + r[:1]):
                    self.edge[u, v] = f
        self.outer = [(u, v, f) for (u, v), f in self.edge.items() if (v, u) not in self.edge]

    def mesh(self, base, hidden=()):
        """Triangles (sommets n x 3, indices m x 3), antihoraires vus de dehors. hidden : arêtes extérieures à omettre."""
        vid, tris = {}, []
        xy, z = self.xy, self.z

        def v(i, h):
            return vid.setdefault((i, round(h, 3)), len(vid))

        for f, rr in enumerate(self.rings):
            ids = [i for r in rr for i in r]
            c = xy[ids]
            t = mapbox_earcut.triangulate_float64(c, np.cumsum([len(r) for r in rr]).astype("u4")).reshape(-1, 3)
            if not len(t):
                continue
            q = c[t]
            s = (q[:, 1, 0] - q[:, 0, 0]) * (q[:, 2, 1] - q[:, 0, 1]) - (q[:, 1, 1] - q[:, 0, 1]) * (q[:, 2, 0] - q[:, 0, 0])
            t = np.where((s < 0)[:, None], t[:, ::-1], t)
            m = [v(i, z[f, i]) for i in ids]
            tris += [(m[a], m[b], m[d]) for a, b, d in t.tolist()]
        hidden = set(hidden)

        def quad(u, w, lu, lw, hu, hw):
            """Mur au-dessus de l'arête u vers w, entre les altitudes basses et hautes de chaque extrémité."""
            a, b, c, d = v(u, lu), v(w, lw), v(w, hw), v(u, hu)
            if a != d and b != c:
                tris.extend(((a, b, c), (a, c, d)))
            elif b != c:
                tris.append((a, b, c))
            elif a != d:
                tris.append((a, b, d))

        for (u, w), f in self.edge.items():
            g = self.edge.get((w, u))
            hu, hw = z[f, u], z[f, w]
            if g is None:
                if (u, w) not in hidden:
                    quad(u, w, base, base, hu, hw)
                continue
            if g == f:
                continue
            lu, lw = z[g, u], z[g, w]
            du, dw = hu - lu, hw - lw
            if du >= 0 and dw >= 0:
                quad(u, w, lu, lw, hu, hw)
            elif du > 0 or dw > 0:  # les deux pans se croisent : triangle du côté où f domine
                t = du / (du - dw)
                k = len(self.xy)
                self.xy = np.vstack([self.xy, xy[u] + (xy[w] - xy[u]) * t])
                h = hu + (hw - hu) * t
                if du > 0:
                    quad(u, k, lu, h, hu, h)
                else:
                    quad(k, w, h, lw, h, hw)
        k = np.array(list(vid)).reshape(-1, 2)
        i = k[:, 0].astype(int)
        return np.column_stack([self.xy[i], k[:, 1]]), np.array(tris, "i8").reshape(-1, 3)


def visible_walls(nets, margin=0.25):
    """Pour chaque bâtiment, les arêtes extérieures dont le mur est entièrement caché par un voisin plus haut (mitoyens)."""
    polys, who, pl = [], [], []
    for b, n in enumerate(nets):
        for p in n.parts:
            polys.append(p.poly)
            who.append(b)
            pl.append((p.a, p.b, p.c, p.lo, p.hi))
    E = [(b, u, v, f) for b, n in enumerate(nets) for u, v, f in n.outer]
    out = [[] for _ in nets]
    if not E:
        return out
    who, pl = np.array(who), np.array(pl)
    A = np.array([nets[b].xy[u] for b, u, v, f in E])
    B = np.array([nets[b].xy[v] for b, u, v, f in E])
    za = np.array([nets[b].z[f, u] for b, u, v, f in E])
    zb = np.array([nets[b].z[f, v] for b, u, v, f in E])
    d = B - A
    nrm = np.column_stack([d[:, 1], -d[:, 0]]) / np.maximum(np.hypot(*d.T), 1e-6)[:, None]
    own = np.array([e[0] for e in E])
    tree = shapely.STRtree(polys)
    ok = np.ones(len(E), bool)
    for t in (0.08, 0.5, 0.92):
        q = A + d * t + nrm * 0.35
        i, j = tree.query(shapely.points(q), predicate="intersects")
        z = np.clip(pl[j, 0] * q[i, 0] + pl[j, 1] * q[i, 1] + pl[j, 2], pl[j, 3], pl[j, 4])
        hit = (who[j] != own[i]) & (z > za[i] + (zb[i] - za[i]) * t - margin)
        m = np.zeros(len(E), bool)
        m[i[hit]] = True
        ok &= m
    for k in np.flatnonzero(ok):
        b, u, v, f = E[k]
        out[b].append((u, v))
    return out
