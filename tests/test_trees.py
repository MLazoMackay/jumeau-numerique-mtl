"""Vérifie la détection, le tri des lignes et la quantification des arbres : python -m tests.test_trees"""
import numpy as np

from pipeline import trees as T
from pipeline.common.tiles import pack, unpack


def test_types():
    assert T.tree_type("Picea pungens 'Hoopsii'") == T.CONIFER
    assert T.tree_type("THUYA OCCIDENTALIS") == T.CONIFER
    assert T.tree_type("Acer platanoides 'Columnare'") == T.COLUMNAR
    assert T.tree_type("GINKGO BILOBA 'PRINC. SENTRY'") == T.COLUMNAR
    assert T.tree_type("Acer saccharinum") == T.DECIDUOUS


def test_prefix():
    """Un préfixe garde la même part de chaque secteur, et les plus gros arbres d'abord."""
    r = np.random.default_rng(1)
    x = np.r_[r.uniform(0, 500, 4000), r.uniform(500, 1000, 1000)]  # moitié ouest quatre fois plus dense
    y, size = r.uniform(0, 1000, 5000), r.lognormal(2, 1, 5000)
    k = T.prefix_key(x, y, size, 50)
    assert k.min() >= 0 and k.max() < 1
    for f in (0.2, 0.4, 0.7):
        p = k < f
        assert abs(p.mean() - f) < 0.04, (f, p.mean())
        assert abs(p[x < 500].mean() - p[x >= 500].mean()) < 0.06
        assert size[p].mean() > size[~p].mean()
    assert (k == T.prefix_key(x, y, size, 50)).all()


def test_quant():
    x, y, z = np.array([0.0, 499.9]), np.array([0.0, 250.0]), np.array([12.3, 233.0])
    q = T.quant(x, y, z, 0, 0, 0).astype(float) / 64
    assert np.abs(q[:, 0] + 250 - x).max() < 0.07 and np.abs(250 - q[:, 2] - y).max() < 0.07
    assert np.abs(q[:, 1] - z).max() < 0.07


def test_order():
    """Regrouper par blocs de rang ne change pas quels arbres passent au LOD 1."""
    r = np.random.default_rng(3)
    k, x = r.random(4000), r.uniform(0, 1000, 4000)
    o = T.order(k, x)
    n = (k < T.F1).sum()
    assert (k[o[:n]] < T.F1).all() and (k[o[n:]] >= T.F1).all()


def test_squeeze():
    """Les blocs gzip séparés se relisent avec le décodeur commun."""
    r = np.random.default_rng(4)
    a = {"px": np.sort(r.integers(-9000, 9000, 999)).astype("i2"), "h": r.integers(0, 50, 999).astype("u1"), "e": r.integers(0, 800, 999).astype("u2")}
    b = pack({"ymin": 0, "ymax": 1}, a, delta=("px",))
    meta, out = unpack(T.squeeze(b))
    assert meta["ymax"] == 1 and all((out[k] == a[k]).all() for k in a)


def test_canopy():
    """Une couronne est gardée ; un toit (retours simples), un câble et un pont sont écartés."""
    S = 200
    h, n, m = (np.zeros((S, S), "u1") for _ in range(3))
    roof, deck = np.zeros((S, S), "u2"), np.zeros((S, S), bool)
    yy, xx = np.mgrid[:S, :S]
    d = np.hypot(yy - 50, xx - 50)
    c = d < 8
    h[c], n[c], m[c] = (60 - 2 * d[c]).astype("u1"), 4, 4
    h[100:130, 100:130], n[100:130, 100:130], roof[100:130, 100:130] = 50, 4, 100
    h[160], n[160], m[160] = 60, 2, 2
    h[20:40, 120:160], n[20:40, 120:160], m[20:40, 120:160], deck[20:40, 120:160] = 80, 4, 3, True
    H, veg = T.canopy(h, n, m, roof, deck)
    assert 150 < veg[c].sum() and veg[~c].sum() < 40, (veg[c].sum(), veg[~c].sum())
    tops, _ = T._nb()
    Y, X, V = tops(H, T.P["r0"], T.P["r1"], T.P["hmin"])
    assert len(Y) == 1 and np.hypot(Y[0] - 50, X[0] - 50) < 2 and 10 < V[0] < 12.1, (Y, X, V)


def test_clumps():
    """L'aire des massifs suit le couvert, et chacun reste dans le voisinage de sa maille."""
    r = np.random.default_rng(2)
    c = {"x": r.uniform(0, 1000, 3000), "y": r.uniform(0, 1000, 3000), "d": r.uniform(3, 9, 3000), "h": r.uniform(4, 18, 3000)}
    C = T.clumps(c, np.full(3000, 30.0), T.CL)
    true = (np.pi / 4 * c["d"] ** 2).sum()
    assert 0.7 < (np.pi / 4 * C[:, 4] ** 2).sum() / true < 1.5
    assert np.allclose(C[:, 2], 30) and C[:, 0].min() >= 0 and C[:, 0].max() <= 1000


if __name__ == "__main__":
    for k, f in list(globals().items()):
        if k.startswith("test_"):
            f()
            print("ok", k)
