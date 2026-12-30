"""Paliers de toit tirés de la grille LiDAR de 0,5 m, pour les bâtiments que roofer réduit à une boîte (plus de 6000 m²) ou saute.

La grille est tournée selon l'axe du bâtiment, découpée en régions d'altitude continue, puis vectorisée : le résultat est
une partition de pans plats, au même format que roofer, que mesh.clean fusionne et simplifie.
"""
import numba as nb
import numpy as np
import shapely
from rasterio.features import shapes
from scipy import ndimage as nd

from .mesh import Opt

STEP = 0.5  # m, pas de la grille
OPT = Opt(amin=24.0, wmin=2.4, astep=80.0, step=1.6, flat=0.8, tol=1.15, snap=0.30)
BAND = 3.0  # m : une région en pente (dôme, verrière) est découpée en gradins


@nb.njit(cache=True)
def regions(z, ok, gap):
    """Composantes connexes : deux cellules voisines sont liées si leur écart d'altitude est inférieur à gap."""
    H, W = z.shape
    up = np.arange(H * W)

    def root(a):
        while up[a] != a:
            up[a] = up[up[a]]
            a = up[a]
        return a

    for r in range(H):
        for c in range(W):
            if not ok[r, c]:
                continue
            i = r * W + c
            if c and ok[r, c - 1] and abs(z[r, c] - z[r, c - 1]) < gap:
                a, b = root(i), root(i - 1)
                if a != b:
                    up[max(a, b)] = min(a, b)
            if r and ok[r - 1, c] and abs(z[r, c] - z[r - 1, c]) < gap:
                a, b = root(i), root(i - W)
                if a != b:
                    up[max(a, b)] = min(a, b)
    out = np.zeros((H, W), np.int32)
    n = 0
    lab = np.zeros(H * W, np.int32)
    for r in range(H):
        for c in range(W):
            if ok[r, c]:
                a = root(r * W + c)
                if lab[a] == 0:
                    n += 1
                    lab[a] = n
                out[r, c] = lab[a]
    return out, n


def axis(poly):
    """Direction dominante des côtés, modulo 90 degrés."""
    p = shapely.get_coordinates(poly.exterior)
    d = np.diff(p, axis=0)
    w = np.hypot(*d.T)
    t = np.arctan2(d[:, 1], d[:, 0])
    return np.angle((w * np.exp(4j * t)).sum()) / 4


def faces(poly, bld_h, x0, y0, dtm):
    """Pans plats d'une emprise, [[anneau (n, 3)], ...], ou None si le LiDAR couvre trop peu le bâtiment."""
    t = axis(poly)
    R = np.array([[np.cos(t), np.sin(t)], [-np.sin(t), np.cos(t)]])
    o = np.array(poly.centroid.coords[0])
    q = (shapely.get_coordinates(poly) - o) @ R.T
    lo = np.floor(q.min(0)) - 2
    w, h = (np.ceil((q.max(0) + 2 - lo) / STEP)).astype(int)
    gx, gy = np.meshgrid(lo[0] + (np.arange(w) + 0.5) * STEP, lo[1] + (np.arange(h) + 0.5) * STEP)
    p = np.column_stack([gx.ravel(), gy.ravel()]) @ R + o
    j, i = np.floor((p[:, 0] - x0) / STEP).astype(int), np.floor((p[:, 1] - y0) / STEP).astype(int)
    m = (i >= 0) & (j >= 0) & (i < bld_h.shape[0]) & (j < bld_h.shape[1])
    v = np.zeros(len(p), "f4")
    v[m] = bld_h[i[m], j[m]] / 10
    inside = shapely.contains_xy(poly, p[:, 0], p[:, 1])
    hit = inside & (v > 1.8)
    if hit.sum() < 0.4 * inside.sum() or hit.sum() < 200:
        return None
    z = (v + dtm.sample(p[:, 0], p[:, 1])).astype("f4").reshape(h, w)
    hit, inside = hit.reshape(h, w), inside.reshape(h, w)
    # trous comblés et débord prolongé par le plus proche voisin, puis médiane contre les petits équipements
    k = nd.distance_transform_edt(~hit, return_distances=False, return_indices=True)
    z = nd.median_filter(z[tuple(k)], 7)
    lab, n = regions(z, np.ones_like(hit), 0.45)
    size = np.bincount(lab.ravel(), minlength=n + 1)
    s = np.argsort(lab.ravel(), kind="stable")
    ends = np.cumsum(size)
    flat = z.ravel()
    for r in np.flatnonzero(size > 600):  # régions en pente continue : gradins
        c = s[ends[r] - size[r]:ends[r]]
        a, b = np.percentile(flat[c], (4, 96))
        if b - a > BAND * 1.3:
            g = np.clip(((flat[c] - a) / BAND).astype(int), 0, int((b - a) / BAND))
            lab.ravel()[c] = n + 1 + g
            n += int(g.max()) + 1
    size = np.bincount(lab.ravel(), minlength=n + 1)
    big = size[lab] >= 60  # 15 m²
    if not big.any():
        return None
    k = nd.distance_transform_edt(~big, return_distances=False, return_indices=True)
    lab = lab[tuple(k)]
    # contours des régions et de l'emprise noués ensemble : chaque sommet triple devient commun à tous ses voisins
    lines = [shapely.boundary(shapely.geometry.shape(g)) for g, _ in shapes(lab.astype("i4"), connectivity=4)]
    lines = [shapely.transform(l, lambda t: (t * STEP + lo) @ R + o) for l in lines] + [shapely.boundary(poly)]
    cells = shapely.get_parts(shapely.polygonize([shapely.unary_union(lines, grid_size=0.01)]))
    pts = shapely.get_coordinates(shapely.point_on_surface(cells))
    keep = shapely.contains_xy(poly, pts[:, 0], pts[:, 1])
    c = np.clip(np.floor(((pts - o) @ R.T - lo) / STEP).astype(int), 0, (w - 1, h - 1))
    top = {}
    out = []
    for g, k in zip(cells[keep], lab[c[keep, 1], c[keep, 0]]):
        if k not in top:
            a = lab == k
            top[k] = float(np.median(z[a & hit])) if (a & hit).any() else float(np.median(z[a]))
        out.append([np.column_stack([a := shapely.get_coordinates(r)[:-1], np.full(len(a), top[k])]) for r in (g.exterior, *g.interiors)])
    return out or None
