"""Bâtiments absents des emprises : amas de points LiDAR de classe 6 hors de toute emprise, régularisés à angles droits."""
import numpy as np
import shapely
from affine import Affine
from rasterio.features import rasterize, shapes
from scipy import ndimage as nd

CELL = 0.5
AMIN = 30.0  # m²
S3 = np.ones((3, 3), bool)


def find(bld_h, x0, y0, footprints):
    """bld_h : grille en dm (ligne 0 au sud). Renvoie [(polygone local, hauteur m)]."""
    n = bld_h.shape[0]
    tr = Affine(CELL, 0, x0, 0, CELL, y0)
    m = nd.binary_closing(bld_h > 24, S3)
    if len(footprints):
        m &= rasterize([(g, 1) for g in shapely.buffer(footprints, 1.2)], (n, n), transform=tr, all_touched=True, dtype="u1") == 0
    m = nd.binary_opening(m, S3, iterations=2)
    lab, k = nd.label(m)
    tree = shapely.STRtree(footprints)
    out = []
    if not k:
        return out
    size = np.bincount(lab.ravel(), minlength=k + 1)
    for i, s in enumerate(nd.find_objects(lab), 1):
        if size[i] * CELL * CELL < AMIN:
            continue
        r0, c0 = s[0].start, s[1].start
        q = np.pad(lab[s] == i, 6)
        h = np.pad(bld_h[s], 6).astype("f4") / 10
        for p in plateaus(q, h):
            g = regular(p)
            if g is not None and g.area >= AMIN * 0.8:
                z = float(np.median(h[p & (h > 2.4)]))
                out.append((shapely.transform(g, lambda t: t * CELL + (x0 + (c0 - 6) * CELL, y0 + (r0 - 6) * CELL)), z))
    return [t for t in out if solid(*t, tree)]


def solid(g, h, tree):
    """Écarte les bandes étroites : débords de toit et décalages d'emprise, qui deviendraient des lames le long des tours."""
    e = shapely.get_coordinates(shapely.oriented_envelope(g))
    w = min(np.hypot(*(e[1] - e[0])), np.hypot(*(e[2] - e[1])))
    touch = len(tree.query(g, predicate="dwithin", distance=1.8)) > 0
    return w >= (8 if h > 25 else 4.5 if touch else 3.5)


def plateaus(m, h, depth=2):
    """Coupe un amas en paliers quand deux hauteurs dominantes diffèrent de plus de 3 m."""
    v = h[m & (h > 2.4)]
    if depth and len(v) * CELL * CELL > 2 * AMIN and np.subtract(*np.percentile(v, (92, 8))) > 3:
        t = otsu(v)
        lo, hi = v[v <= t], v[v > t]
        if len(lo) and len(hi) and np.median(hi) - np.median(lo) > 3:
            a = nd.binary_opening(nd.median_filter((h > t) & m, 5), S3, iterations=2) & m
            b = nd.binary_opening(m & ~a, S3, iterations=2)
            if min(a.sum(), b.sum()) * CELL * CELL > AMIN:
                res = []
                for z in (a, b):
                    lab, k = nd.label(z)
                    for i in range(1, k + 1):
                        c = lab == i
                        if c.sum() * CELL * CELL >= AMIN:
                            res += plateaus(c, h, depth - 1)
                return res
    return [m]


def otsu(v):
    c, e = np.histogram(v, 48)
    mid = (e[1:] + e[:-1]) / 2
    w = np.cumsum(c)
    s = np.cumsum(c * mid)
    w1 = np.maximum(w[-1] - w, 1e-9)
    return float(mid[np.argmax(w * w1 * (s / np.maximum(w, 1e-9) - (s[-1] - s) / w1) ** 2)])


def regular(m):
    """Masque vers polygone à angles droits (unités : cellules). None si l'amas n'a pas la forme d'un bâtiment."""
    r, c = np.nonzero(m)
    pts = np.column_stack([c + 0.5, r + 0.5])
    hull = shapely.multipoints(pts)
    rect = shapely.oriented_envelope(hull)
    e = shapely.get_coordinates(rect)
    if len(e) < 5:
        return None
    d = e[1] - e[0] if np.hypot(*(e[1] - e[0])) > np.hypot(*(e[2] - e[1])) else e[2] - e[1]
    t = d / np.hypot(*d)
    R = np.array([[t[0], t[1]], [-t[1], t[0]]])  # vers le repère du bâtiment
    q = pts @ R.T
    lo = q.min(0) - 4
    w, h = np.ceil(q.max(0) - lo + 4).astype(int)
    if min(w, h) - 8 < 5:
        return None
    # rééchantillonnage dans le repère aligné
    gx, gy = np.meshgrid(np.arange(w) + 0.5 + lo[0], np.arange(h) + 0.5 + lo[1])
    s = np.column_stack([gx.ravel(), gy.ravel()]) @ R
    j, i = np.floor(s[:, 0]).astype(int), np.floor(s[:, 1]).astype(int)
    ok = (i >= 0) & (j >= 0) & (i < m.shape[0]) & (j < m.shape[1])
    a = np.zeros(w * h, bool)
    a[ok] = m[i[ok], j[ok]]
    a = a.reshape(h, w)
    k = np.ones((5, 5), bool)
    a = nd.binary_opening(nd.binary_closing(a, k), k)
    if not a.any():
        return None
    lab, n = nd.label(a)
    if n > 1:
        a = lab == 1 + np.argmax(nd.sum_labels(a, lab, range(1, n + 1)))
    a = nd.binary_fill_holes(a)
    r, c = np.nonzero(a)
    box = (c.min(), r.min(), c.max() + 1, r.max() + 1)
    fill = a.sum() / ((box[2] - box[0]) * (box[3] - box[1]))
    if fill > 0.82:
        g = shapely.box(*box)
    else:
        g = max((shapely.geometry.shape(p) for p, v in shapes(a.astype("u1"), mask=a) if v), key=lambda p: p.area)
        g = square(shapely.get_coordinates(shapely.simplify(shapely.Polygon(g.exterior), 1.6))[:-1])
        if g is None or not g.is_valid:
            return None
        if g.area / shapely.convex_hull(g).area < 0.45:  # forme éclatée : grue, structure, erreur de classe
            return None
    return shapely.transform(g, lambda t: (t + lo) @ R)


def square(p):
    """Redresse un contour déjà aligné sur les axes : chaque arête quasi droite devient exactement horizontale ou verticale."""
    n = len(p)
    if n < 4:
        return shapely.Polygon(p) if n == 3 else None
    d = np.roll(p, -1, 0) - p
    kind = np.where(np.abs(d[:, 1]) < 0.36 * np.abs(d[:, 0]), 0, np.where(np.abs(d[:, 0]) < 0.36 * np.abs(d[:, 1]), 1, 2))
    L = np.hypot(*d.T)
    # fusion des arêtes consécutives de même sens
    s = next((i for i in range(n) if kind[i] != kind[i - 1] or kind[i] == 2), 0)
    runs = []
    for i in (np.arange(n) + s) % n:
        if runs and kind[i] != 2 and runs[-1][0] == kind[i]:
            runs[-1][1].append(i)
        else:
            runs.append((int(kind[i]), [i]))
    lines = []
    for k, e in runs:
        mid = np.average((p[e] + p[(np.array(e) + 1) % n]) / 2, axis=0, weights=L[e] + 1e-9)
        lines.append((k, mid, p[e[0]]))
    q = []
    for (k0, a, _), (k1, b, start) in zip([lines[-1]] + lines[:-1], lines):
        v = start.copy()
        for k, c in ((k0, a), (k1, b)):
            if k == 0:
                v[1] = c[1]
            elif k == 1:
                v[0] = c[0]
        q.append(v)
    return shapely.Polygon(q) if len(q) > 2 else None
