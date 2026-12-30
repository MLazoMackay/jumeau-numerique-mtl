"""Étiquettes : typographie, appariement des odonymes, assemblage des tracés.  python -m tests.test_labels"""
import numpy as np

from pipeline import labels as L


def odonymes(*noms, ville="montreal"):
    o = L.Odonymes.__new__(L.Odonymes)
    o.by = {(ville, L.key(n)): n for n in noms}
    o.all = {L.key(n): n for n in noms}
    o.loose, o.town, o.used = L.defaultdict(set), L.defaultdict(set), L.defaultdict(set)
    for n in noms:
        o.loose[ville, o._bare(n)].add(n)
        o.town[ville].add(n)
    return o


def test_typo():
    for a, b in {"rue St-Denis": "Rue Saint-Denis", "Boul. Ste-Rose": "Boulevard Sainte-Rose", "Rue Sainte Catherine O": "Rue Sainte-Catherine Ouest",
                 "Rue St. Patrick": "Rue Saint-Patrick", "Avenue 5e": "5e Avenue", "Promenade du vieux port": "Promenade du Vieux-Port",
                 "Rue de l’Hôpital": "Rue de l'Hôpital", "Avenue du Mont-Royal Est": "Avenue du Mont-Royal Est"}.items():
        assert L.typo(a) == b, (a, L.typo(a), b)


def test_key():
    assert L.key("Rue De L'Église") == L.key("rue de l eglise") == "ruedeleglise"
    assert L.key("Sacré-Cœur") == "sacrecoeur"


def test_appariement():
    o = odonymes("Rue De Bullion", "Croissant Redpath", "Rue Rachel Est", "Rue Rachel Ouest", "Rue Jeanne-Mance")
    assert o.exact("rue de Bullion", "montreal") == "Rue De Bullion"
    assert o.exact("Redpath Crescent", "montreal") == "Croissant Redpath"
    assert o.exact("Rue Inconnue", "montreal") is None
    assert o.near("Rue Jeane-Mance", "montreal") == "Rue Jeanne-Mance"
    # Une rue déjà appariée n'est jamais réattribuée à une voisine
    o.exact("Rue Jeanne-Mance", "montreal")
    assert o.near("Rue Jeane-Mance", "montreal") is None


def test_chains():
    # Trois segments bout à bout, dont un à l'envers, et une branche à angle droit au milieu
    a, b, c = np.array([[0, 0], [100, 0.]]), np.array([[200, 0], [100, 0.]]), np.array([[200, 0], [300, 0.]])
    t = np.array([[200, 0], [200, 80.]])
    out = sorted(L.chains([(a, [0, 1], []), (b, [0, 1], [(0, .25)]), (c, [0, 1], []), (t, [0, 1], [])]), key=lambda x: -len(x[0]))
    assert len(out) == 2 and len(out[0][0]) == 4
    x = out[0][0][:, 0]
    assert (np.diff(x) > 0).all() or (np.diff(x) < 0).all()
    # Le pont couvre le quart du deuxième segment qui part de x = 200
    (u, v), = out[0][2]
    s = sorted([u, v] if x[0] == 0 else [300 - u, 300 - v])
    assert np.allclose(s, [175, 200]), s


def test_ancres():
    x = np.arange(0, 6001, 100.)
    segs = [(np.column_stack([x[i:i + 2], [0, 0]]), [0, 1], []) for i in range(60)]
    out = L.anchors("Rue Sainte-Catherine Ouest", L.C_ARTERE, segs)
    d = [e[0] for e in out]
    assert len(out) > 10 and d[0] == max(d) and max(d) <= L.CAP[L.C_ARTERE]
    mid = np.array([p.mean(0)[0] for _, p in out])
    need = (L.width_em("Rue Sainte-Catherine Ouest") * L.PX[L.C_ARTERE] + 300) * L.MPP
    for i in range(1, len(out)):  # à la profondeur où elle paraît, une ancre est loin de toutes les précédentes
        assert np.abs(mid[:i] - mid[i]).min() >= d[i] * need - 60, i


if __name__ == "__main__":
    for n, f in list(globals().items()):
        if n.startswith("test_"):
            f()
            print("ok", n)
