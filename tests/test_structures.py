"""python -m tests.test_structures : profils des voies, raccords et maillage des ouvrages."""
import numpy as np
import shapely

from pipeline.rails import solve
from pipeline.structures import KIND, Soup, boundary, group, inward, partition, triangulate


class Line:
    """Une voie droite de n noeuds aux 10 m, au format de pipeline.rails.Graph."""

    def __init__(self, n):
        self.xy = np.column_stack([np.arange(n) * 10.0, np.zeros(n)])
        self.rep = np.arange(n)
        self.chains = [np.arange(n)]
        self.edges = np.column_stack([np.arange(n - 1), np.arange(1, n)])


def test_profile():
    n = 200
    g = Line(n)
    true = 20 + 8 * np.sin(np.arange(n) / 60)
    t = true.copy()
    t[80:88] += 7      # toit de gare
    t[::9] += 4        # caténaire
    z = solve(g, t, np.ones(n))
    assert np.abs(z - true).max() < .8, np.abs(z - true).max()
    # Tunnel sans mesure : droite entre les portails, sous le plafond
    w = np.ones(n)
    w[50:150] = 0
    t = np.where(np.arange(n) < 100, 10.0, 40.0)
    z = solve(g, t, w, tension=(np.arange(n - 1) >= 50) & (np.arange(n - 1) < 150))
    s = np.diff(z[70:130]) / 10
    assert np.ptp(s) < .004 and np.abs(np.diff(z)).max() / 10 < .062
    cap = np.where((np.arange(n) > 90) & (np.arange(n) < 110), 18.0, np.inf)
    assert (solve(g, t, w, cap)[91:110] < 18.3).all()


def test_mesh():
    a, b = shapely.box(0, 0, 100, 10), shapely.box(0, 10, 100, 12)
    curb = shapely.box(0, 12, 100, 12.5)
    f, k, U = partition(np.array([a, b, curb]), np.array([7, 11, 21]), np.array([False, False, True]), .6)
    assert abs(shapely.area(f).sum() - 1250) < 1 and set(k) == {7, 11}  # la bordure est absorbée, sans trou ni recouvrement
    p, t = triangulate(shapely.boundary(f), 14.0, U)
    c = (p[t[:, 1], 0] - p[t[:, 0], 0]) * (p[t[:, 2], 1] - p[t[:, 0], 1]) - (p[t[:, 2], 0] - p[t[:, 0], 0]) * (p[t[:, 1], 1] - p[t[:, 0], 1])
    assert (c > 0).all() and abs(c.sum() / 2 - 1250) < 1
    i, j, _ = boundary(p, t, np.zeros(len(t), "u1"))
    assert abs(np.hypot(*(p[j] - p[i]).T).sum() - U.length) < .5
    q = inward(p, i, j, .3)
    assert np.abs(shapely.distance(shapely.points(q[i]), shapely.boundary(U)) - .3).max() < .05 and shapely.contains_xy(U, *q[i].T).all()


def test_group():
    # Boucle 0-1-2-3 dont les bouts 0 et 3 se croisent à deux niveaux : coupée au lien le plus cher
    r = group(4, np.array([[0, 1], [1, 2], [2, 3]]), np.array([.1, .6, .2]), np.array([[0, 3]]))
    assert r[0] == r[1] != r[2] == r[3]
    assert len(set(group(4, np.array([[0, 1], [1, 2], [2, 3]]), np.zeros(3), np.empty((0, 2), int)))) == 1


def test_boxes():
    S = Soup()
    S.boxes(np.zeros((1, 2)), np.array([[1.0, 0]]), np.array([[2.0, 1.0]]), np.array([0.0]), np.array([5.0]), 21, taper=np.array([[1, .5]]))
    p, t, _ = S.arrays()
    v = p[t]
    n = np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0])
    assert ((v.mean(1) - [0, 0, 2.5]) * n).sum(1).min() > 0  # toutes les faces regardent vers l'extérieur
    assert all(len(k) == 4 for k in KIND.values())


if __name__ == "__main__":
    for f in (test_profile, test_mesh, test_group, test_boxes):
        f()
        print("ok", f.__name__)
