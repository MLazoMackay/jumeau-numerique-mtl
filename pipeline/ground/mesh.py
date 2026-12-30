"""Une tuile de sol : partition plane, triangulation contrainte, relief, murs de rive et jupes."""
import pickle

import meshoptimizer as mo
import numpy as np
import shapely
import triangle
from scipy import ndimage as nd
from shapely import STRtree

from ..common.dtm import DTM, RES
from ..common.geo import EXTENT
from ..common.tiles import CLASSES, SIZES, write_tile
from . import kernels as K
from .prepare import CANAL, FIELD, MARGIN, OUT, PIER, SIZE, only_polygons

C = CLASSES["ground"]
# Par LOD : grille des coordonnées (m), tolérance de simplification (racine de l'aire du triangle retiré), aire et épaisseur
# minimales d'une face, tolérance verticale, pas de contrôle du relief (pixels de 2 m), distance minimale aux arêtes, jupe
GRID = (1 / 16, 1 / 8, 1 / 4, 1 / 2)
SIMPLIFY = (.55, 2.1, 4.5, 11.0)
AMIN = (1.0, 25.0, 250.0, 2500.0)
THIN = (.15, .6, 2.0, 5.0)
ZTOL = (.2, .7, 1.4, 3.0)
STRIDE = (1, 2, 4, 8)
GAP = (1.0, 2.5, 6.0, 14.0)
SKIRT = (.6, 2.0, 5.0, 12.0)
BLUR = (0, 1.5, 4.0, 10.0)
HARD = np.array([C[k] for k in ("motorway", "arterial", "street", "service", "sidewalk", "cycleway", "parking", "plaza", "path", "marking", "rail", "runway")])


class Chunk:
    """Bloc de 4 km : entités, relief et niveaux d'eau, avec une marge qui rend les tuiles voisines cohérentes."""

    def __init__(self, tx, ty):
        with open(OUT / "blocs" / f"{tx}_{ty}.pkl", "rb") as f:
            d = pickle.load(f)
        self.g = shapely.from_wkb(d["wkb"])
        self.code, self.prio, self.lods = d["code"], d["prio"], d["lods"]
        self.agglo = shapely.from_wkb(d["agglo"])
        self.tree = STRtree(self.g)
        self.x0, self.y0 = tx * SIZE - MARGIN, ty * SIZE - MARGIN
        self.n = int((SIZE + 2 * MARGIN) / RES)
        f = np.load(OUT / "champs.npz")
        self.fields = {1: f["river"].astype("f8"), 2: f["canal"].astype("f8")}
        self.h = self._relief()

    def _mask(self, m, touched=False):
        from rasterio.features import rasterize
        from rasterio.transform import from_origin
        if not m.any():
            return np.zeros((self.n, self.n), bool)
        t = from_origin(self.x0, self.y0 + self.n * RES, RES, RES)
        return rasterize([(p, 1) for p in self.g[m]], (self.n, self.n), transform=t, all_touched=touched, dtype="u1")[::-1] > 0

    def _relief(self):
        a = DTM().a
        r0, c0 = int((EXTENT[3] - self.y0) / RES) - self.n, int((self.x0 - EXTENT[0]) / RES)
        r = np.clip(np.arange(r0, r0 + self.n), 0, a.shape[0] - 1)
        c = np.clip(np.arange(c0, c0 + self.n), 0, a.shape[1] - 1)
        z = np.array(a[r[0]:r[-1] + 1, c[0]:c[-1] + 1])[np.ix_(r - r[0], c - c[0])][::-1].astype("f8") / 100
        near = (self.lods & 1) > 0
        cls, surf = self.code % 32, self.code // 32
        hard = self._mask(near & np.isin(cls, HARD) & (surf == 0) & (cls != C["marking"]))
        wet = self._mask(near & (cls == C["water"]) & (shapely.area(self.g) > 150)) & ~hard
        if wet.any():  # sous l'eau et au ras des rives : le terrain se prolonge à plat, les murs feront la dénivelée
            wet = nd.binary_dilation(wet) & ~hard
            z = z[tuple(nd.distance_transform_edt(wet, return_distances=False, return_indices=True))]
        soft = nd.gaussian_filter(z, .9)
        k = hard.astype("f8")
        den = nd.gaussian_filter(k, 2.0)
        road = nd.gaussian_filter(z * k, 2.0) / np.maximum(den, 1e-6)
        w = np.where(den > .02, nd.gaussian_filter(k, .6), 0)
        base = soft * (1 - w) + road * w
        return [base if b == 0 else nd.gaussian_filter(base, b) for b in BLUR]

    def ground(self, lod, x, y):
        return K.sample(self.h[lod], self.x0 + RES / 2, self.y0 + RES / 2, RES, x, y)

    def water(self, surf, x, y):
        """Altitude de surfaces d'eau (surf > 0) aux points donnés."""
        out = np.empty(len(x))
        fx, fy = EXTENT[0] + FIELD / 2, EXTENT[1] + FIELD / 2
        for s in np.unique(surf):
            m = surf == s
            if s >= 10:
                out[m] = (s - 10) / 20 - 100
            else:
                z = K.sample(self.fields[2 if s == CANAL // 32 else 1], fx, fy, FIELD, x[m], y[m])
                out[m] = z + (.9 if s == PIER // 32 else 0)
        return out


# ---------------------------------------------------------------- Partition plane

def edge_table(faces, grid):
    """Arêtes d'une couverture. Renvoie sommets entiers uniques, arêtes (m, 2), faces de part et d'autre (m, 2 ; -1 = extérieur)."""
    rings, fi = shapely.get_rings(faces, return_index=True)
    xy, ri = shapely.get_coordinates(rings, return_index=True)
    k = np.rint(xy / grid).astype(np.int64)
    key, inv = np.unique((k[:, 0] << 32) + (k[:, 1] + (1 << 30)), return_inverse=True)
    pts = np.column_stack([key >> 32, (key & 0xFFFFFFFF) - (1 << 30)])
    same = ri[1:] == ri[:-1]
    a, b, f = inv[:-1][same], inv[1:][same], fi[ri[1:]][same]
    ok = a != b
    a, b, f = a[ok], b[ok], f[ok]
    e = np.minimum(a, b) * len(key) + np.maximum(a, b)
    o = np.argsort(e, kind="stable")
    e, f = e[o], f[o]
    first = np.r_[True, e[1:] != e[:-1]]
    i = np.flatnonzero(first)
    twin = np.r_[i[1:], len(e)] - i > 1
    side = np.full((len(i), 2), -1)
    side[:, 0] = f[i]
    side[twin, 1] = f[i[twin] + 1]
    return pts, np.column_stack([e[i] // len(key), e[i] % len(key)]), side


def dissolve(faces, code, grid):
    """Fusionne les faces voisines de même code."""
    pts, e, s = edge_table(faces, grid)
    keep = (s[:, 1] < 0) | (code[s[:, 0]] != code[s[:, 1]])
    seg = shapely.linestrings(pts[e[keep]] * grid)
    new = shapely.get_parts(shapely.polygonize(seg))
    q, k = STRtree(faces).query(shapely.point_on_surface(new), predicate="intersects")
    out = np.empty(len(new), "i4")
    out[q] = code[k]
    return new, out


def absorb(faces, code, grid, lod, box):
    """Donne aux éclats et aux faces minuscules le code du voisin le plus long, sauf en bord de tuile."""
    area, per = shapely.area(faces), shapely.length(faces)
    small = ((area < AMIN[lod]) | (2 * area / per < THIN[lod])) & (code != C["marking"])
    b = shapely.bounds(faces)
    small &= (b[:, 0] > box[0]) & (b[:, 1] > box[1]) & (b[:, 2] < box[2]) & (b[:, 3] < box[3])
    if not small.any():
        return code, False
    pts, e, s = edge_table(faces, grid)
    m = s[:, 1] >= 0
    e, s = e[m], s[m]
    ln = np.hypot(*(pts[e[:, 0]] - pts[e[:, 1]]).T)
    f, g, ln = np.r_[s[:, 0], s[:, 1]], np.r_[s[:, 1], s[:, 0]], np.r_[ln, ln]
    m = small[f] & ~small[g] & (code[g] != C["marking"])
    f, g, ln = f[m], g[m], ln[m]
    if not len(f):
        return code, False
    pair, inv = np.unique(f * len(faces) + g, return_inverse=True)
    tot = np.bincount(inv, ln)
    o = np.lexsort((-tot, pair // len(faces)))
    pf = pair[o] // len(faces)
    first = np.r_[True, pf[1:] != pf[:-1]]
    code = code.copy()
    code[pf[first]] = code[pair[o][first] % len(faces)]
    return code, True


def partition(ch, lod, box):
    """Faces disjointes couvrant exactement la tuile, avec leur code."""
    grid = GRID[lod]
    square = shapely.box(*box)
    i = np.sort(ch.tree.query(square, predicate="intersects"))
    i = i[(ch.lods[i] >> lod) & 1 > 0]
    g = only_polygons(shapely.intersection(np.r_[ch.g[i], ch.agglo], square, grid_size=grid))
    code, prio = np.r_[ch.code[i], C["block"]], np.r_[ch.prio[i], 1].astype(int)
    ok = shapely.area(g) > 0
    g, code, prio = g[ok], code[ok], prio[ok]
    lines = shapely.union_all(np.r_[shapely.boundary(g), shapely.boundary(square)], grid_size=grid)
    faces = shapely.get_parts(shapely.polygonize(shapely.get_parts(lines)))
    q, k = STRtree(g).query(shapely.point_on_surface(faces), predicate="within")
    fc = np.full(len(faces), C["context"], "i4")
    o = np.lexsort((code[k], prio[k]))  # le dernier écrit gagne : priorité, puis code, pour un résultat stable
    fc[q[o]] = code[k[o]]
    # Un marquage n'existe que sur la chaussée
    faces, fc = dissolve(faces, fc, grid)
    for _ in range(3):
        fc, again = absorb(faces, fc, grid, lod, box)
        if not again:
            break
        faces, fc = dissolve(faces, fc, grid)
    faces = shapely.coverage_simplify(faces, SIMPLIFY[lod], simplify_boundary=False)
    return faces, fc


# ---------------------------------------------------------------- Maillage

def border_edges(pts, e, side, box, grid):
    """Reprend les bords de tuile : ne garde que les coins et les sommets où aboutit une arête intérieure."""
    B = np.rint(np.array(box) / grid).astype(np.int64)
    on = np.column_stack([pts[:, 0] == B[0], pts[:, 0] == B[2], pts[:, 1] == B[1], pts[:, 1] == B[3]])
    outer = side[:, 1] < 0
    keep = np.zeros(len(pts), bool)
    keep[e[~outer].ravel()] = True
    keep |= on.sum(1) == 2
    new = []
    for k in range(4):
        v = np.flatnonzero(on[:, k] & keep)
        v = v[np.argsort(pts[v, 1 if k < 2 else 0])]
        new.append(np.column_stack([v[:-1], v[1:]]))
    return np.concatenate(new)


def build(ch, lod, box):
    """Renvoie (x, y, z, classe, triangles) en mètres locaux."""
    grid, fine = GRID[lod], SIZES[lod] / 32000
    faces, code = partition(ch, lod, box)
    pts, e, side = edge_table(faces, grid)
    inner = side[:, 1] >= 0
    surf = code // 32
    flat = np.r_[(surf[side[inner]] > 0).all(1), np.zeros(0, bool)]
    be = border_edges(pts, e, side, box, grid)
    ee = np.concatenate([e[inner], be])
    flat = np.r_[flat, np.zeros(len(be), bool)]
    p = pts * grid
    h, x0, y0 = ch.h[lod], ch.x0 + RES / 2, ch.y0 + RES / 2
    # Arêtes de bord entièrement dans l'eau : pas de relief à suivre. Décidé sur le masque du bord, identique chez le voisin
    seeds = shapely.point_on_surface(faces)
    regions = np.column_stack([shapely.get_x(seeds), shapely.get_y(seeds), np.arange(len(faces)), np.zeros(len(faces))])
    mid = (p[be[:, 0]] + p[be[:, 1]]) / 2
    q, k = STRtree(faces).query(shapely.points(mid), predicate="intersects")
    bf = np.zeros(len(be), int)
    bf[q] = k
    flat[inner.sum():] = surf[bf] > 0
    oi, ox, oy = K.split_edges(p, ee, flat, h, x0, y0, RES, ZTOL[lod], max(2.0, 2.0 * STRIDE[lod] / 2), fine)
    # Reconstruit les segments avec leurs points intermédiaires
    n = len(p)
    p = np.concatenate([p, np.column_stack([ox, oy])])
    cnt = np.bincount(oi, minlength=len(ee))
    chain = np.empty(len(ee) * 2 + len(oi), np.int64)
    end = np.cumsum(cnt + 2)
    start = end - cnt - 2
    chain[start], chain[end - 1] = ee[:, 0], ee[:, 1]
    mask = np.ones(len(chain), bool)
    mask[start] = mask[end - 1] = False
    chain[mask] = n + np.arange(len(oi))
    last = np.zeros(len(chain), bool)
    last[end - 1] = True
    s = np.flatnonzero(~last)
    segs = np.column_stack([chain[s], chain[s + 1]])
    used, inv = np.unique(segs, return_inverse=True)  # retire les sommets de bord superflus
    p, segs = p[used], inv.reshape(-1, 2)
    p, back = np.unique(p, axis=0, return_inverse=True)
    segs = back.reshape(-1)[segs]
    segs = segs[segs[:, 0] != segs[:, 1]]
    for turn in range(7):
        t = triangle.triangulate(dict(vertices=p, segments=segs, regions=regions), "pA")
        tri = t["triangles"].astype(np.int64)
        v = t["vertices"]
        f = np.rint(t["triangle_attributes"][:, 0]).astype(int)
        if turn == 6:
            break
        z = K.sample(h, x0, y0, RES, v[:, 0], v[:, 1])
        ax, ay = K.worst_points(v, z, tri, surf[f] > 0, h, x0, y0, RES, STRIDE[lod], ZTOL[lod], GAP[lod])
        if len(ax) < 3:
            break
        p = np.concatenate([p, np.column_stack([ax, ay])])
    return relief(ch, lod, box, v, tri, code[f])


def relief(ch, lod, box, v, tri, code):
    """Altitudes par surface, murs entre surfaces d'altitudes différentes, jupes en bord de tuile."""
    a, b, c = (v[tri[:, k]] for k in range(3))
    det = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (c[:, 0] - a[:, 0]) * (b[:, 1] - a[:, 1])
    tri, code = tri[det > 1e-7], code[det > 1e-7]
    cls, surf = code % 32, code // 32
    nv = len(v)
    key, inv = np.unique((tri * 16384 + surf[:, None]).ravel(), return_inverse=True)
    t = inv.reshape(-1, 3)
    vo, vs = key // 16384, key % 16384
    x, y = v[vo, 0], v[vo, 1]
    z = np.empty(len(vo))
    land = vs == 0
    z[land] = ch.ground(lod, x[land], y[land])
    z[~land] = ch.water(vs[~land], x[~land], y[~land])
    # La terre ne descend jamais sous l'eau qu'elle borde
    top = np.full(nv, -1e9)
    np.maximum.at(top, vo[~land], z[~land])
    z[land] = np.maximum(z[land], top[vo[land]] + .04)
    # Arêtes orientées : (i, j) du triangle, et sa jumelle (j, i)
    i, j = t[:, [0, 1, 2]].ravel(), t[:, [1, 2, 0]].ravel()
    f = np.repeat(np.arange(len(t)), 3)
    gi, gj = vo[i], vo[j]
    ek = gi * nv + gj
    o = np.argsort(ek)
    pos = np.searchsorted(ek[o], gj * nv + gi)
    pos = np.minimum(pos, len(ek) - 1)
    twin = np.where(ek[o][pos] == gj * nv + gi, o[pos], -1)
    X, Y, Z, T, K_ = [x], [y], [z], [t], [cls]
    base = len(x)

    def wall(ti, tj, bi, bj, zi, zj, k):
        """Quadrilatère vertical sous l'arête (ti, tj), visible depuis sa droite."""
        nonlocal base
        m = len(ti)
        if not m:
            return
        X.extend([x[bi], x[bj]]), Y.extend([y[bi], y[bj]]), Z.extend([zi, zj])
        lo_i, lo_j = base + np.arange(m), base + m + np.arange(m)
        T.extend([np.column_stack([tj, ti, lo_i]), np.column_stack([tj, lo_i, lo_j])])
        K_.extend([k, k])
        base += 2 * m
    # Murs : le côté haut porte le mur
    w = np.flatnonzero(twin >= 0)
    w = w[surf[f[w]] != surf[f[twin[w]]]]
    ti, tj, bi, bj = i[w], j[w], j[twin[w]], i[twin[w]]
    dz = (z[ti] - z[bi]) + (z[tj] - z[bj])
    m = dz > .06
    up = cls[f[w]][m]
    tall = dz[m] / 2 > .9
    wall(ti[m], tj[m], bi[m], bj[m], np.minimum(z[bi[m]], z[ti[m]]), np.minimum(z[bj[m]], z[tj[m]]),
         np.where(tall & (surf[f[w]][m] == 0) & ~np.isin(up, [C["park"], C["wood"], C["grass"], C["context"], C["wetland"], C["sand"]]), C["structure"], up))
    s = np.flatnonzero((twin < 0) & (surf[f] == 0))
    X_ = (np.minimum(v[gi[s], 0], v[gj[s], 0]), np.maximum(v[gi[s], 0], v[gj[s], 0]), np.minimum(v[gi[s], 1], v[gj[s], 1]), np.maximum(v[gi[s], 1], v[gj[s], 1]))
    s = s[(X_[1] == box[0]) | (X_[0] == box[2]) | (X_[3] == box[1]) | (X_[2] == box[3])]
    wall(i[s], j[s], i[s], j[s], z[i[s]] - SKIRT[lod], z[j[s]] - SKIRT[lod], cls[f[s]])
    return (np.concatenate(X), np.concatenate(Y), np.concatenate(Z), np.concatenate(K_).astype("u1"), np.concatenate(T))


def write(lod, tx, ty, x, y, z, cls, tri):
    size = SIZES[lod]
    q = size / 32000
    t, vo, vc = K.share(tri, cls.astype(np.int64), len(x))
    pos = np.column_stack([np.rint((x[vo] - (tx + .5) * size) / q), np.rint(z[vo] * 64), np.rint(-(y[vo] - (ty + .5) * size) / q)])
    assert np.abs(pos).max() < 32768
    idx = np.empty(t.size, "u4")
    mo.optimize_vertex_cache(idx, t.astype("u4").ravel(), t.size, len(vo))
    order, first = np.unique(idx, return_index=True)  # sommets renumérotés dans l'ordre d'usage
    rank = np.empty(len(vo), "u4")
    seq = order[np.argsort(first)]
    rank[seq] = np.arange(len(seq))
    idx = rank[idx]
    pos, vc = pos[seq].astype("i2"), vc[seq]
    n = write_tile("ground", lod, tx, ty, {"ymin": round(float(z.min()), 2), "ymax": round(float(z.max()), 2)},
                   {"position": pos, "aClass": vc, "index": idx.astype("u2" if len(vc) < 65536 else "u4")}, delta=("position", "index"))
    return n, len(vc), len(t)
