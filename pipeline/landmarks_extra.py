"""Géométries modélisées ici, d'après les sections du MNS LiDAR : tour de Montréal, piscines du parc olympique, croix du mont Royal."""
import numpy as np
from scipy import ndimage as nd
from scipy.spatial import Delaunay

from .common.tiles import WORK

# Rangs dans landmarks.CLASSES (importés tardivement : ce module est chargé par landmarks)
def _k(name):
    from .landmarks import K
    return K[name]


def quad(a, b, c, d):
    return [(a, b, c), (a, c, d)]


def barre(a, b, w):
    """Barre à section carrée de côté w entre deux points (quatre faces)."""
    a, b = np.asarray(a, float), np.asarray(b, float)
    d = (b - a) / np.linalg.norm(b - a)
    u = np.cross(d, [0, 0, 1.0] if abs(d[2]) < 0.9 else [1.0, 0, 0])
    u /= np.linalg.norm(u)
    v = np.cross(d, u)
    q = [(-u - v) * w / 2, (u - v) * w / 2, (u + v) * w / 2, (-u + v) * w / 2]
    return [t for i in range(4) for t in quad(a + q[i], a + q[(i + 1) % 4], b + q[(i + 1) % 4], b + q[i])]


# ------------------------------------------------------------------------------------------------- tour de Montréal
A, U = np.array([755.9, 6494.5]), np.array([-0.19107, 0.98158])  # milieu de l'arête avant, axe vers le nord-ouest
N = np.array([U[1], -U[0]])  # vers l'est
# s le long de l'axe, demi-largeur et altitude de l'arête, demi-largeur et altitude de l'épaule, demi-largeur et altitude du dessous
SECTIONS = np.array([
    [0, 24.5, 192, 24.8, 190, 23, 175], [8, 20.5, 193, 21.5, 190, 19.5, 167], [16, 14, 195, 17, 190, 16, 157], [24, 8, 196, 14, 187, 14, 146],
    [32, 5, 197, 13, 175, 13, 134], [40, 5, 187, 13, 158, 12.5, 121], [48, 5, 162, 12.7, 134, 12.5, 108], [56, 5, 150, 12.5, 124, 12.5, 95],
    [64, 4.5, 139, 12, 112, 12.5, 82], [72, 4.5, 130, 11.5, 104, 12.5, 69], [80, 4.5, 121, 11.5, 98, 12.5, 56], [88, 4.5, 113, 11.5, 92, 12.5, 43],
    [96, 4.5, 106, 12, 88, 13, 31], [104, 4.5, 99, 12, 80, 13, 22], [120, 4.2, 87, 11.5, 68, 13, 22], [136, 4, 76, 11, 58, 13, 22],
    [152, 3.5, 66, 10, 48, 12, 22], [168, 3, 60, 9, 43, 11, 22], [184, 3, 54.5, 8, 40, 10, 22], [200, 3, 49, 8, 36, 9.5, 22],
    [216, 3, 44, 7.5, 33, 9, 22], [232, 3, 40, 7, 31, 8.5, 22], [248, 3, 36.5, 7, 28.5, 8, 22], [266, 3, 33.5, 6, 27, 7, 22]], float)


def _pt(s, off, z):
    p = A + U * s + N * off
    return np.array([p[0], p[1], z])


def tour_olympique(lod, dtm):
    from scipy.interpolate import PchipInterpolator
    s = np.unique(np.concatenate([np.arange(0, 104, 4 if not lod else 16), np.arange(104, 267, 9 if not lod else 27), [32, 40, 48, 96, 266]]).astype(float))
    S = np.column_stack([s, PchipInterpolator(SECTIONS[:, 0], SECTIONS[:, 1:])(s)])
    T, C = [], []

    def add(q, k):
        T.extend(q)
        C.extend([_k(k)] * len(q))

    def ring(r):
        s, h1, z1, h2, z2, h3, z3 = r
        rows = [(h1, z1), (h2, z2)] + [(h2 + (h3 - h2) * f, z2 + (z3 - z2) * f) for f in (0.22, 0.62, 1.0)]
        return [_pt(s, h, z) for h, z in rows], [_pt(s, -h, z) for h, z in rows]
    for a, b in zip(S[:-1], S[1:]):
        (ra, la), (rb, lb) = ring(a), ring(b)
        add(quad(la[0], ra[0], rb[0], lb[0]), "tour")
        for i in range(4):
            k = "verre" if i == 2 and 36 <= a[0] and b[0] <= 100 or i == 1 and b[0] <= 28 else "tour"
            add(quad(ra[i], ra[i + 1], rb[i + 1], rb[i]), k)
            add(quad(la[i + 1], la[i], lb[i], lb[i + 1]), k)
        add(quad(ra[4], la[4], lb[4], rb[4]), "tour")
    # Façade avant : trois bandes vitrées de l'observatoire
    r, l = ring(S[0])
    lerp = lambda f: (r[1] + (r[4] - r[1]) * f, l[1] + (l[4] - l[1]) * f)
    add(quad(l[0], l[1], r[1], r[0]), "tour")
    for f0, f1, k in ((0, .12, "tour"), (.12, .30, "verre"), (.30, .40, "tour"), (.40, .58, "verre"), (.58, .68, "tour"), (.68, .86, "verre"), (.86, 1, "tour")):
        (a, b), (c, d) = lerp(f0), lerp(f1)
        add(quad(b, d, c, a), k)
    r, l = ring(S[-1])
    for i in range(4):
        add(quad(r[i], r[i + 1], l[i + 1], l[i]), "tour")
    # Jambes de force vers l'anneau du stade
    jambe = [(9, 63, 108, 84), (18, 66, 101, 74), (28, 70, 86, 58), (38, 74, 66, 40), (44, 77, 52, 26)]  # écart, s, dessus, dessous
    for g in (1, -1):
        q = [[_pt(s - 8, g * o, zt), _pt(s + 8, g * o, zt), _pt(s + 8, g * o, zb), _pt(s - 8, g * o, zb)] for o, s, zt, zb in jambe]
        for a, b in zip(q[:-1], q[1:]):
            for i in range(4):
                f = (a[i], a[(i + 1) % 4], b[(i + 1) % 4], b[i])
                add(quad(*(f if g > 0 else f[::-1])), "tour")
    p, pc = piscines(lod, dtm)
    return np.concatenate([np.array(T, float), p]), np.concatenate([np.array(C, "u1"), pc])


def sans_tour(t, c, o):
    """Retire du modèle du stade la tour et ses annexes : composantes connexes qui dépassent l'anneau ou en sortent."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    p = np.round(t.reshape(-1, 3) * 20).astype("i8")
    _, inv = np.unique(p, axis=0, return_inverse=True)
    f = inv.reshape(-1, 3)
    n = f.max() + 1
    _, lab = connected_components(coo_matrix((np.ones(2 * len(f)), (f[:, [0, 1]].ravel(), f[:, [1, 2]].ravel())), (n, n)), False)
    lab = lab[f[:, 0]]
    s = ((t[..., :2] - A) @ U)
    m = lab.max() + 1
    top, smin = np.full(m, -9e9), np.full(m, 9e9)
    np.maximum.at(top, lab, t[..., 2].max(1))
    np.minimum.at(smin, lab, s.min(1))
    ring = np.full(m, -9e9)
    np.maximum.at(ring, lab, s.max(1))
    k = ~((top > 53) | (smin > 66) | (ring > 90))[lab]
    return t[k], c[k]


def piscines(lod, dtm):
    """Coques du Centre aquatique, de part et d'autre du pied de la tour : surface du MNS lissée dans l'emprise, murs jusqu'au sol."""
    import shapely
    from rasterio.features import shapes
    from rasterio.transform import Affine
    z = np.load(WORK / "maquette" / "dsm" / "stade-olympique.npz")
    x0, y0, S = float(z["b"][0]), float(z["b"][1]), np.nan_to_num(z["z"], nan=0)
    h, w = S.shape
    X, Y = np.meshgrid(x0 + np.arange(w) + .5, y0 + np.arange(h) + .5)
    H = S - dtm.sample(X, Y)
    s, off = (X - A[0]) * U[0] + (Y - A[1]) * U[1], (X - A[0]) * N[0] + (Y - A[1]) * N[1]
    fuseau = np.interp(s, SECTIONS[:, 0], SECTIONS[:, 5]) + 1
    m = (H > 6) & (abs(off) > fuseau) & (abs(off) < 95 - np.maximum(0, s - 100) * 0.9) & (s > 82) & (s < 215) & (S < 60)
    m = nd.binary_opening(nd.binary_closing(m, iterations=2), iterations=3)
    f = nd.gaussian_filter(np.where(m, S, 0), 2.0) / np.maximum(nd.gaussian_filter(m.astype(float), 2.0), 1e-3)
    T, C = [], []
    step = 6 if not lod else 16
    for g, v in shapes(m.astype("u1"), m, transform=Affine(1, 0, x0, 0, 1, y0)):
        p = shapely.geometry.shape(g).simplify(2.0)
        if p.area < 400:
            continue
        p = shapely.Polygon(p.exterior)
        ring = np.array(shapely.segmentize(p, step).exterior.coords)[:-1]
        a, b, c, d = p.bounds
        gx, gy = np.meshgrid(np.arange(a, c, step), np.arange(b, d, step))
        q = np.c_[gx.ravel(), gy.ravel()]
        q = q[shapely.contains_xy(p.buffer(-step * 0.5), q[:, 0], q[:, 1])]
        v = np.concatenate([ring, q])
        zz = nd.map_coordinates(f, [np.clip(v[:, 1] - y0 - .5, 0, h - 1), np.clip(v[:, 0] - x0 - .5, 0, w - 1)], order=1)
        tri = Delaunay(v).simplices
        ce = v[tri].mean(1)
        tri = tri[shapely.contains_xy(p, ce[:, 0], ce[:, 1])]
        P = np.column_stack([v, zz])
        e, f2 = v[tri[:, 1]] - v[tri[:, 0]], v[tri[:, 2]] - v[tri[:, 0]]
        area = e[:, 0] * f2[:, 1] - e[:, 1] * f2[:, 0]
        tri = np.where((area < 0)[:, None], tri[:, ::-1], tri)
        T.append(P[tri])
        C.append(np.full(len(tri), _k("metal")))
        n = len(ring)
        lo = np.column_stack([ring, dtm.sample(ring[:, 0], ring[:, 1]) - 1])
        for i in range(n):
            j = (i + 1) % n
            T.append(np.array(quad(lo[i], lo[j], P[j], P[i])))
            C.append(np.full(2, _k("verre")))
    return np.concatenate(T), np.concatenate(C).astype("u1")


# ------------------------------------------------------------------------------------------------- croix du mont Royal
def croix(lod, dtm):
    """Croix de 31,4 m en treillis d'acier, bras de 10,9 m, orientation mesurée sur le LiDAR. Les ampoules s'allument la nuit."""
    c, bras = np.array([-2068.6, 994.4]), np.array([0.65, -0.76])
    bras /= np.linalg.norm(bras)
    face = np.array([-bras[1], bras[0]])
    g = float(dtm.sample(*c))
    P = lambda u, v, z: np.array([*(c + bras * u + face * v), g + z])
    T, C = [], []

    def add(q, k):
        T.extend(q)
        C.extend([_k(k)] * len(q))
    larg = lambda z: np.interp(z, [0, 6, 31.4], [2.6, 1.5, 1.05])  # demi-largeur du fût
    zs = np.array([0, 3.2, 6, 8.6, 11.2, 13.8, 16.4, 19, 21.2, 23.6, 26.2, 28.8, 31.4])
    e = 0.34 if not lod else 0.8
    fut = [[P(a * larg(z), b * min(larg(z), 1.3), z) for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1))] for z in zs]
    ub = np.array([-5.45, -3.3, -1.2, 1.2, 3.3, 5.45])
    brasv = [[P(u, b, z) for z, b in ((21.2, -1.1), (23.6, -1.1), (23.6, 1.1), (21.2, 1.1))] for u in ub]
    for cages in (fut, brasv):
        for a, b in zip(cages[:-1], cages[1:]):
            for i in range(4):
                j = (i + 1) % 4
                add(barre(a[i], b[i], e), "metal")
                if not lod:
                    add(barre(a[i], b[j], 0.16), "metal")
                    add(barre(a[j], b[i], 0.16), "metal")
                    add(barre(b[i], b[j], 0.2), "metal")
                    for f in (0.0, 0.5):  # ampoules au droit des montants
                        m = a[i] + (b[i] - a[i]) * f
                        add(barre(m - [0, 0, 0.28], m + [0, 0, 0.28], 0.62), "lampe")
    if lod:  # de loin : une croix pleine, assez large pour ne pas scintiller
        T, C = [], []
        add(barre(P(0, 0, 0), P(0, 0, 31.4), 2.2), "lampe")
        add(barre(P(-5.45, 0, 22.4), P(5.45, 0, 22.4), 2.2), "lampe")
    for a, b, d in ((3.4, 2.4, 0.9),):  # socle de béton
        q = [P(u * a, v * b, z) for z in (-1.5, d) for u, v in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
        for i in range(4):
            j = (i + 1) % 4
            add(quad(q[i], q[j], q[j + 4], q[i + 4]), "beton")
        add(quad(*q[4:]), "beton")
    return np.array(T, float), np.array(C, "u1")


EXTRAS = {"croix-du-mont-royal": ("Croix du mont Royal", "Érigée en 1924. Treillis d'acier de 31 m, illuminé la nuit.", croix)}
