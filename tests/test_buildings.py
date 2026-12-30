"""python -m tests.test_buildings : géométrie des bâtiments (fermeture, sens des faces, nettoyage, régularisation, empaquetage)."""
import numpy as np
import shapely

from pipeline.buildings import attrs, coarse, missing
from pipeline.buildings.build import pack
from pipeline.buildings.mesh import LOD0, Net, clean, flat, visible_walls
from pipeline.common import tiles


def ring(xy, f):
    return [np.array([(x, y, f(x, y)) for x, y in xy], float)]


def check_closed(v, t, base, volume):
    """Maillage sans plancher : fermé si la somme des vecteurs aires est verticale, bien orienté si le volume est positif."""
    p = v - (0, 0, base)
    a, b, c = p[t[:, 0]], p[t[:, 1]], p[t[:, 2]]
    n = np.cross(b - a, c - a) / 2
    assert np.abs(n.sum(0)[:2]).max() < 1e-2, n.sum(0)
    got = (a * n).sum() / 3
    assert abs(got - volume) < 0.01 * volume, (got, volume)


def test_paliers():
    # podium de 10 m percé d'une tour de 50 m, avec un ressaut intérieur
    pod = shapely.Polygon([(0, 0), (40, 0), (40, 30), (0, 30)], [[(10, 10), (20, 10), (20, 20), (10, 20)]])
    n = Net([flat(pod, 10), flat(shapely.box(10, 10, 20, 20), 50)], 0.3)
    v, t = n.mesh(-1)
    check_closed(v, t, -1, 1100 * 11 + 100 * 51)


def test_pignon():
    # toit à deux versants : arête faîtière commune, aucun mur intérieur
    f = lambda x, y: 5 + 3 * (1 - abs(y - 5) / 5)
    P = clean([ring([(0, 0), (12, 0), (12, 5), (0, 5)], f), ring([(0, 5), (12, 5), (12, 10), (0, 10)], f)], LOD0)
    assert len(P) == 2
    v, t = Net(P, LOD0.snap).mesh(0)
    check_closed(v, t, 0, 12 * 10 * 6.5)
    assert len(v) == 6 + 6 and v[:, 2].max() < 8.01  # le faîte coupe chaque mur pignon en deux


def test_plans_croises():
    # deux pans dont les altitudes se croisent le long de l'arête commune : un triangle de mur de chaque côté
    P = [clean([ring([(0, 0), (10, 0), (10, 5), (0, 5)], lambda x, y: 6 + 0.2 * x)], LOD0)[0], clean([ring([(0, 5), (10, 5), (10, 10), (0, 10)], lambda x, y: 8 - 0.2 * x)], LOD0)[0]]
    v, t = Net(P, LOD0.snap).mesh(0)
    check_closed(v, t, 0, 100 * 7)


def test_nettoyage():
    z = lambda h: lambda x, y: h
    cage = [(10, 10), (12, 10), (12, 12), (10, 12)]
    toit = [np.array([(0, 0, 9), (20, 0, 9), (20, 20, 9), (0, 20, 9)], float), np.array([(x, y, 9) for x, y in cage[::-1]], float)]
    P = clean([toit, ring(cage, z(25))], LOD0)  # aiguille de 4 m²
    assert len(P) == 1 and not P[0].poly.interiors and abs(P[0].poly.area - 400) < 1e-6 and abs(P[0].c - 9) < 1e-6
    P = clean([ring([(0, 0), (10, 0), (10, 10), (0, 10)], z(9)), ring([(10, 0), (20, 0), (20, 10), (10, 10)], z(9.2)), ring([(20, 0), (30, 0), (30, 10), (20, 10)], z(14))], LOD0)
    assert sorted(round(p.poly.area) for p in P) == [100, 200]


def test_mitoyens():
    a, b = Net([flat(shapely.box(0, 0, 10, 10), 8)], 0.3), Net([flat(shapely.box(10, 0, 20, 10), 12)], 0.3)
    h = visible_walls([a, b])
    assert len(h[0]) == 1 and len(h[1]) == 0  # seul le mur du plus bas est caché


def test_manquants():
    n = 400
    y, x = np.mgrid[0:n, 0:n] * 0.5 + 0.25
    t = np.radians(33)
    u, v = (x - 100) * np.cos(t) + (y - 90) * np.sin(t), -(x - 100) * np.sin(t) + (y - 90) * np.cos(t)
    g = np.where((np.abs(u) < 20) & (np.abs(v) < 8), 75, 0)  # rectangle 40 x 16
    g = np.where((np.abs(u) < 20) & (np.abs(v - 30) < 0.8), 75, g).astype("u2")  # clôture : ignorée
    f = missing.find(g, 1000, -500, np.array([], object))
    assert len(f) == 1
    p, h = f[0]
    assert abs(p.area - 640) < 40 and len(p.exterior.coords) == 5 and abs(h - 7.5) < 0.01
    assert np.hypot(p.centroid.x - 1100, p.centroid.y + 410) < 0.6
    assert not missing.find(g, 1000, -500, np.array([p.buffer(1)], object))


def test_blocs():
    # trois maisons en rangée de hauteurs voisines : un bloc ; une tour voisine reste distincte
    g = np.array([shapely.box(10 * i, 0, 10 * i + 10, 12) for i in range(3)] + [shapely.box(30, 0, 60, 30)], object)
    z, o = np.array([8, 8.5, 9, 60.0]), np.zeros(4)
    B = coarse.blocks(g, z, o, o, o.astype(int), o.astype(int), coarse.FAR[2])
    assert sorted((round(b[0].area), round(b[1], 1)) for b in B) == [(360, 8.5), (900, 60.0)]


def test_empaquetage():
    v, t = Net([flat(shapely.box(-990, 10, -970, 40), 60)], 0.3).mesh(20)
    m, a, end = pack([(v, t, 21, 1, 7), (v, t[:0], 21, 0, 0), (v + (30, 0, 0), t, 21, 0, 9)], 0, -2, 0)
    m, a = tiles.unpack(tiles.pack(m, a, ("position", "aH", "index")))
    q = 500 / 32000
    assert end.tolist() == [30, 30, 60] and len(a["position"]) == 16
    p = a["position"][a["index"][:30]] * (q, 1 / 64, q) + (-750, 0, -250)
    assert np.allclose([p[:, 0].min(), p[:, 0].max(), p[:, 2].min(), p[:, 2].max()], [-990, -970, -40, -10], atol=q)
    assert a["aH"].max() == 390 and a["aH"].min() == 0 and (m["ymin"], m["ymax"]) == (20, 60)


def test_noms():
    ok = [("Place Ville Marie", None), ("Oratoire Saint-Joseph", "religious"), ("Tour des Canadiens 2", "residential"), ("Bibliothèque Maisonneuve", "civic"), ("Édifice Sun Life", None)]
    no = [("Couche-Tard", None), ("Tour KPMG", "commercial"), ("Pharmaprix", "medical"), ("Restaurant Hochelaga", "commercial"), ("Garage Mario", None), ("Hotel Place Royal", None), (None, None)]
    assert all(attrs.public_name(*x) for x in ok), [x for x in ok if not attrs.public_name(*x)]
    assert not any(attrs.public_name(*x) for x in no), [x for x in no if attrs.public_name(*x)]


if __name__ == "__main__":
    for k, f in list(globals().items()):
        if k.startswith("test_"):
            f()
            print("ok", k)
