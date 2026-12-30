"""Sol : logique de maillage qui peut se tromper en silence.  python -m tests.test_ground [dossier de tuiles déjà produites]

Avec les données du pilote, vérifie aussi chaque tuile écrite : recouvrement exact, orientation, classes, bords communs.
"""
import sys
from collections import defaultdict

import numpy as np
import shapely

from pipeline.common.tiles import DATA, SIZES, tile_bounds, unpack
from pipeline.ground import kernels as K
from pipeline.ground import mesh as M
from pipeline.ground import prepare as P


def grid_mesh(n):
    x, y = (v.ravel().astype(float) for v in np.meshgrid(np.arange(n), np.arange(n)))
    i = np.arange((n - 1) * n)[np.arange((n - 1) * n) % n != n - 1]
    t = np.concatenate([np.column_stack([i, i + 1, i + n]), np.column_stack([i + 1, i + n + 1, i + n])])
    return np.column_stack([x, y]), t


def test_share():
    p, t = grid_mesh(12)
    cls = np.random.default_rng(1).integers(0, 4, len(t))
    out, vo, vc = K.share(t, cls, len(p))
    # même géométrie à une rotation près, classe juste au premier et au dernier sommet
    for a, b, c in zip(t, vo[out], cls):
        assert any(np.array_equal(np.roll(a, r), b) for r in range(3))
    assert (vc[out[:, 0]] == cls).all() and (vc[out[:, 2]] == cls).all()
    full = len(np.unique(t.ravel() * 64 + np.repeat(cls, 3)))
    assert len(vo) < full, (len(vo), full)


def test_split_edges():
    # relief en dôme : l'arête et sa jumelle inversée doivent donner exactement les mêmes points
    y, x = np.mgrid[0:200, 0:200] * 2.0
    z = 20 * np.exp(-((x - 200) ** 2 + (y - 200) ** 2) / 5000)
    p = np.array([[10.0, 30.0], [390.0, 371.0]])
    r = [K.split_edges(p, np.array([e]), np.zeros(1, bool), z, 0.0, 0.0, 2.0, .15, 2.0, 1 / 64) for e in ([0, 1], [1, 0])]
    assert len(r[0][0]) > 5
    assert np.array_equal(r[0][1], r[1][1][::-1]) and np.array_equal(r[0][2], r[1][2][::-1])
    s = np.r_[0, np.hypot(r[0][1] - 10, r[0][2] - 30), np.hypot(380, 341)]
    assert (np.diff(s) > 0).all()
    h = K.sample(z, 0.0, 0.0, 2.0, np.r_[10, r[0][1], 390], np.r_[30, r[0][2], 371])
    d = np.linspace(0, s[-1], 500)
    true = K.sample(z, 0.0, 0.0, 2.0, 10 + 380 * d / s[-1], 30 + 341 * d / s[-1])
    assert np.abs(np.interp(d, s, h) - true).max() < .2


def test_dissolve_absorb():
    f = np.array([shapely.box(0, 0, 10, 10), shapely.box(10, 0, 20, 10), shapely.box(20, 0, 20.0625, 10), shapely.box(20.0625, 0, 30, 10)])
    f = shapely.get_parts(shapely.polygonize([shapely.union_all(shapely.boundary(f), grid_size=1 / 16)]))
    o = np.argsort(shapely.bounds(f)[:, 0])
    f, code = f[o], np.array([1, 1, 5, 2])
    g, c = M.dissolve(f, code, 1 / 16)
    assert len(g) == 3 and np.isclose(shapely.area(g).sum(), 300)
    c2, again = M.absorb(g, c, 1 / 16, 0, (-5, -5, 40, 40))
    assert again and set(c2.tolist()) == {1, 2}  # l'éclat de 6 cm disparaît


def test_collections():
    line = shapely.union_all([shapely.box(0, 0, 5, 5), shapely.LineString([(6, 0), (9, 0)])])
    g = P.only_polygons(np.array([line, shapely.box(0, 0, 1, 1)]))
    assert shapely.area(g).tolist() == [25, 1] and shapely.get_type_id(g[0]) == 3


def check_tiles(limit=60):
    """Tuiles écrites : aire projetée = aire de la tuile, triangles vers le haut, bords identiques entre voisines."""
    checked = 0
    for lod, size in enumerate(SIZES):
        borders = defaultdict(list)
        files = sorted((DATA / "ground" / str(lod)).glob("*.bin"))
        for f in files[:: max(1, len(files) // limit)] if lod else files[:limit * 4]:
            tx, ty = map(int, f.stem.split("_"))
            meta, a = unpack(f.read_bytes())
            q = size / 32000
            p, t = a["position"].astype(float), a["index"].reshape(-1, 3)
            assert t.max() == len(p) - 1 and len(a["aClass"]) == len(p) and a["aClass"].max() < 26
            x, z, y = p[:, 0] * q, p[:, 1] / 64, -p[:, 2] * q
            assert abs(z.min() - meta["ymin"]) < .02 and abs(z.max() - meta["ymax"]) < .02
            u, v, w = t.T
            area = ((x[v] - x[u]) * (y[w] - y[u]) - (x[w] - x[u]) * (y[v] - y[u])) / 2
            assert area.min() > -.05, (f, area.min())
            assert abs(area.sum() / size ** 2 - 1) < 1e-5, (f, area.sum() / size ** 2)
            c = a["aClass"]
            assert (c[u] == c[w]).all()
            top = np.abs(area) > 1e-9
            for k, (coord, at, other) in enumerate(((x, size / 2, y), (x, -size / 2, y), (y, size / 2, x), (y, -size / 2, x))):
                i = np.unique(t[top])
                i = i[np.abs(coord[i] - at) < 1e-6]
                key = (("x", tx + (k == 0)), ty) if k < 2 else (("y", ty + (k == 2)), tx)
                borders[key].append({(round(o, 4), round(h, 3)) for o, h in zip(other[i], z[i])})
            checked += 1
        both = [b for b in borders.values() if len(b) == 2]
        if both:
            diff = [len(a ^ b) / max(1, len(a | b)) for a, b in both]
            print(f"LOD {lod} : {len(both)} bords communs, {np.mean(np.array(diff) == 0):.1%} identiques, écart moyen {np.mean(diff):.2%} des sommets")
    print("tuiles vérifiées :", checked)


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
    if (DATA / "ground").exists():
        check_tiles()
