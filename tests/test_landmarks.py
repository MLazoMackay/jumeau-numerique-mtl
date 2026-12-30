"""Monuments et ponts : profil de tablier, découpe et quantification, emprises exclues."""
import numpy as np

from pipeline.landmarks import EMPRISES, EXTRAS, MONUMENTS, PAS, PONTS, decoupe, ecart, morceaux


def test_ecart():
    """Le profil suit le tablier malgré une charpente 20 m plus haut sur le quart des cellules, et reste défini dans les trous."""
    y, x = np.mgrid[0:80, 0:400]
    d = (0.02 * x).astype("f4")
    d[(x // 6) % 4 == 0] += 20
    d[:, 100:110] = np.nan
    e = ecart(d, 35)
    c = np.s_[30:50, 60:340]
    assert np.isfinite(e).all() and abs(e - 0.02 * x)[c].max() < 1.0, abs(e - 0.02 * x)[c].max()


def test_morceaux():
    """Un pont de 2,5 km : trois morceaux, position restituée à un demi-pas près, triangles et sens conservés."""
    r = np.random.default_rng(1)
    o = np.column_stack([np.linspace(0, 2500, 400), np.linspace(0, 300, 400), np.full(400, 40.0)])
    t = o[:, None] + r.uniform(-5, 5, (400, 3, 3))
    parts, p, a, i = morceaux(t, np.arange(400) % 25, decoupe(t))
    assert len(parts) == 3 and sum(q["ni"] for q in parts) == 1200 and a.max() == 24
    got = np.concatenate([p[q["v0"]:q["v0"] + q["nv"]][i[q["i0"]:q["i0"] + q["ni"]]] * PAS + (q["x"], q["z"], -q["y"]) for q in parts]).reshape(-1, 3, 3)
    got = np.stack([got[..., 0], -got[..., 2], got[..., 1]], -1)
    k = lambda v: v[np.argsort(v.mean(1)[:, 0])]
    assert abs(k(got) - k(t)).max() <= PAS / 2 + 1e-6


def test_catalogue():
    ids = [i for v in EMPRISES.values() for i in v]
    assert len(ids) == len(set(ids)) and set(EMPRISES) <= {*MONUMENTS, *EXTRAS, *PONTS}


if __name__ == "__main__":
    for f in (test_ecart, test_morceaux, test_catalogue):
        f()
        print("ok", f.__name__)
