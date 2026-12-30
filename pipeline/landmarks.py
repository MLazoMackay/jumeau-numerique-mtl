"""Monuments et grands ponts : modèles Codriver (CC BY 4.0) recalés en altitude sur le LiDAR, plus la croix du mont Royal et la
tour de Montréal modélisées ici.

  python -m pipeline.landmarks telecharger   modèles et fenêtres du MNS à 1 m vers $MTL_WORK/maquette/{codriver,dsm}
  python -m pipeline.landmarks [--only id]   public/data/landmarks/{id}-0.bin (proche), {id}-1.bin (loin), landmarks.json

Écrit aussi, pour les autres couches :
  $MTL_WORK/maquette/landmarks_exclus.json   emprises Overture à ne pas dessiner dans buildings
  $MTL_WORK/maquette/ponts.json              emprises des tabliers à ne pas dessiner dans structures
  $MTL_WORK/maquette/ponts_axes.json         axes et altitudes de la chaussée de ces ponts

Fichier .bin (conteneur MTT1) : position (3 x i16, axes three.js, pas de 1/32 m), aClass (u8, rang dans CLASSES), index ;
meta.parts = [{x, y, z, v0, nv, i0, ni}] : morceaux de moins de 1 km, centrés sur (x, y, z) en mètres locaux.
"""
import argparse
import json
import subprocess
import sys

import numpy as np
from scipy import ndimage as nd

from .common.dtm import DTM
from .common.geo import lonlat_to_local
from .common.tiles import DATA, WORK, write_blob
from .glb import read_glb
from .landmarks_extra import EXTRAS, sans_tour, tour_olympique
from .zbuffer import zmax

SRC, DSM, OUT = WORK / "maquette" / "codriver", WORK / "maquette" / "dsm", DATA / "landmarks"
PAS = 1 / 32
REPO = "https://codeload.github.com/codriver-io/codriver-3d-assets/tar.gz/refs/heads/main"
CREDIT = "Codriver / 9570-6198 Québec inc. (CC BY 4.0), modèles simplifiés et recalés ; données géographiques © OpenStreetMap contributors"

# Rang = valeur de aClass. Les couleurs sont dans src/engine/layers/landmarks/palette.ts, reliées par le nom.
CLASSES = ["pierre", "pierre_grise", "beton", "brique", "brique_pale", "toit", "ardoise", "cuivre", "verre", "metal", "acier", "acier_vert",
           "orange", "or", "rouge", "chaussee", "marquage", "sentier", "rail", "sieges", "lampe", "hauban", "bois", "pelouse", "tour"]
K = {n: i for i, n in enumerate(CLASSES)}
JETER = None
MATERIAUX = {
    "stone": "pierre", "stone2": "pierre_grise", "concrete": "beton", "conc": "beton", "brick": "brique", "roof": "toit", "glass": "verre", "glow": "verre",
    "museum": "beton", "iron": "acier", "steel": "acier", "metal": "acier", "frame": "acier", "rail": "acier", "lattice": "metal", "rib": "metal",
    "skylight": "verre", "alu": "metal", "gold": "or", "clad": "pierre", "band": "verre", "dark": "acier", "lamp": "lampe", "light": "verre",
    "paint": "marquage", "copper": "cuivre", "bronze": "cuivre", "trim": "pierre", "rubble": "pierre_grise", "tin": "metal", "pale": "pierre",
    "base": "pierre_grise", "canopy": "toit", "clock": "acier", "mark": "pierre", "spandrel": "brique_pale", "lobby": "verre", "soffit": "pierre_grise",
    "asphalt": "chaussee", "path": "sentier", "pole": "acier", "cable": "hauban", "girder": "acier", "pylon": "acier", "orange": "orange", "seam": "orange",
    "wood": "bois", "earth": JETER, "sign": JETER, "ink": JETER,
}

# id : (nom, ligne factuelle, correspondance des matériaux propre au modèle, {z du modèle: altitude CGVD2013}, décalage x, y)
# Altitudes : modes de l'histogramme des hauteurs du MNS LiDAR 2023 dans l'emprise de chaque palier du modèle.
MONUMENTS = {
    "stade-olympique": ("Stade olympique", "Roger Taillibert, 1976. Tour inclinée de 165 m.",
                        {"museum": "sieges", "roof": "metal", "asphalt": "pelouse", "rail": "acier"}, {0: 26, 43: 63.3, 49: 66.9, 165: 190.5}, 0, 0),
    "oratoire-saint-joseph": ("Oratoire Saint-Joseph du Mont-Royal", "Basilique construite de 1924 à 1967.", {"rib": "cuivre"},
                              {0: 116, 2: 121.6, 4: 127.8, 6.5: 134.2, 15.5: 149.4, 60: 193.5, 121: 256}, 0, 0),
    "biosphere-montreal": ("Biosphère", "Richard Buckminster Fuller, pavillon des États-Unis à l'Expo 67. Sphère de 76 m.", {}, {0: 11.9, 62: 73.8}, 0, 0),
    "habitat-67": ("Habitat 67", "Moshe Safdie, 1967. 354 modules de béton.", {"stone": "beton", "roof": "beton", "steel": "pelouse"}, {0: 13.5, 38: 55.3}, -3, 2),
    "place-ville-marie": ("Place Ville Marie", "Tour cruciforme de 188 m, I. M. Pei et Henry N. Cobb, 1962.",
                          {"museum": "verre", "iron": "metal", "paint": "beton", "steel": "lampe"},
                          {0: 35, 2: 37.5, 14: 51.5, 182.5: 211.7, 188: 224.4, 191.1: 226}, 0, 0),
    "basilique-notre-dame": ("Basilique Notre-Dame", "Église néogothique de 1829, tours achevées en 1843.",
                             {"stone": "pierre_grise", "concrete": "pierre", "museum": "ardoise", "roof": "ardoise"},
                             {0: 18, 24.5: 34, 28: 43.9, 31: 51.1, 33: 56, 57: 81, 66: 90}, 0, 0),
    "marche-bonsecours": ("Marché Bonsecours", "Inauguré en 1847.", {"stone": "pierre", "roof": "metal"},
                          {0: 14, 13.5: 31.6, 15.5: 34.6, 16: 36.8, 41.6: 62.2, 49.4: 68}, 0, 0),
    "hotel-de-ville-de-montreal": ("Hôtel de ville", "Construit de 1872 à 1878, rebâti après l'incendie de 1922.", {"roof": "cuivre", "sign": "pierre"},
                                   {-2.5: 20, 0: 24, 5: 35, 23.5: 54.8, 24.5: 56.4, 40: 77.2}, 1, 0),
    "casino-de-montreal": ("Casino de Montréal", "Anciens pavillons de la France et du Québec, Expo 67.", {}, {0: 9, 9: 21.9, 30.5: 48.6, 34: 51.5, 44: 60}, 0, 0),
    "centre-bell": ("Centre Bell", "Aréna inauguré en 1996.", {"metal": "metal", "lamp": JETER}, {0: 22, 38.5: 64.2, 47: 66}, 2, 1),
    "biodome-de-montreal": ("Biodôme", "Vélodrome des Jeux de 1976, musée depuis 1992.", {}, {0: 24, 15.5: 43.6, 25: 49.3, 30: 51.4, 33.5: 52.7}, 3, 3),
    "marie-reine-du-monde": ("Cathédrale Marie-Reine-du-Monde", "Consacrée en 1894, inspirée de Saint-Pierre de Rome.", {},
                             {0: 34, 11: 45, 25: 53.5, 27: 58.5, 72: 112.7, 77: 117.7}, 0, -1),
    "tour-de-l-horloge": ("Tour de l'Horloge", "Quai de l'Horloge, 1922. 45 m.", {"concrete": "pierre", "roof": "pierre", "paint": "metal"}, {0: 12.9, 44.1: 56.9}, 1, 0),
    "orange-julep": ("Orange Julep", "Sphère de 1966 sur le boulevard Décarie.", {"trim": "metal", "stone": "beton"}, {0: 49.2, 15.8: 64.8}, 0, -2),
    "marche-atwater": ("Marché Atwater", "Marché public art déco, 1933.", {"brick": "brique_pale", "roof": "toit"},
                       {0: 17, 14: 31.9, 18.5: 34, 31: 58.5, 36.5: 63.7}, -2, -1),
    "tour-1000-de-la-gauchetiere": ("1000, rue De La Gauchetière", "Tour de 205 m, 51 étages, 1992.", {"stone": "pierre_grise", "trim": "cuivre"},
                                    {0: 18, 17: 44, 40: 69.4, 165: 193.7, 205: 232}, 0, 0),
    "grande-roue-montreal": ("Grande Roue de Montréal", "60 m, Vieux-Port, 2017.", {"roof": "metal", "paint": "lampe"}, {0: 11.7, 60: 71.9}, 0, 0),
}
# id : (nom, ligne, matériaux, modèles réunis, centile du MNS qui suit le tablier sous la charpente, épaisseur rigide sous le tablier)
# Centile None : chaque modèle est une seule chaussée, son altitude vient de profil() (tabliers voisins ou étagés, charpentes opaques)
PONTS = {
    "samuel-de-champlain": ("Pont Samuel-De Champlain", "Ouvert en 2019. 3,4 km, pylône de 168 m, corridor central du REM.",
                            {"steel": "metal", "paint": "marquage", "rail": "metal"}, ["samuel-de-champlain"], 20, 8),
    "pont-jacques-cartier": ("Pont Jacques-Cartier", "Pont cantilever ouvert en 1930.", {"steel": "acier_vert", "rail": "acier_vert"},
                             ["pont-jacques-cartier"] + [f"pont-jacques-cartier-{a}-{b}" for a in ("north", "south") for b in ("in", "out")], 10, 12),
    "pont-victoria": ("Pont Victoria", "Premier pont sur le Saint-Laurent à Montréal, 1859.", {"stone": "pierre_grise"}, ["pont-victoria"], 4, 3),
    "pont-honore-mercier": ("Pont Honoré-Mercier", "Ouvert en 1934, doublé en 1963.", {"stone": "pierre_grise"},
                            [f"pont-honore-mercier-{a}" for a in ("upstream", "downstream", "laprairie_out", "laprairie_in")], None, 6),
    "pont-papineau-leblanc": ("Pont Papineau-Leblanc", "Pont à haubans ouvert en 1969.", {}, ["pont-papineau-leblanc"], 20, 4),
}

# Bouts du corridor du REM, en béton et non en chaussée : (gauche, droite) vu du pont vers la rive, mètres locaux
CORRIDORS = {"samuel-de-champlain": [((1979.1, -3286.4), (1978.9, -3296.5)), ((5422.6, -3686.3), (5424.3, -3676.5))]}

# Emprises Overture remplacées, vérifiées une à une sur le LiDAR (couverture par le modèle)
EMPRISES = {
    "stade-olympique": ["d92ca6fd-eda3-4de1-9c95-baa84d8a74d3", "0ac8ffa2-90dd-4f1e-991a-c4066ba96174"],
    "oratoire-saint-joseph": ["1e015123-1acc-40f0-a5d1-667f51437770"],
    "biosphere-montreal": ["d4fe9f68-5cc8-4dd7-b0ce-b64cad59fb20", "16a46a1e-da47-4f87-bb40-dd9d9f4eba8c", "263fe671-9f0a-4803-811a-90164b3035c2", "31ecdf35-4b97-49b4-ab0b-2ebf654b2df9"],
    "habitat-67": ["289883e9-4933-4d24-b0e6-2ac558966e25"],
    "place-ville-marie": ["a0bd3e20-49c0-4792-be69-aaf343ee03e3"],
    "basilique-notre-dame": ["c361fc87-377a-4d40-b827-863c227d2635"],
    "marche-bonsecours": ["86b8e0e1-5c5c-42fb-9c3a-02790bb47125"],
    "hotel-de-ville-de-montreal": ["1beb7e6c-0359-4783-9a96-984996050b55", "d63f7ecb-d521-4391-8118-4f2f95bf21fb"],
    "casino-de-montreal": ["8c43e3f1-21d2-460a-abcf-51f381582c54", "7d3125a0-a2c1-44e9-80ae-8b1c94de2ae5"],
    "centre-bell": ["b0a4592a-c689-4c85-8355-5d0e20981d22"],
    "biodome-de-montreal": ["8c2b3e6b-feaa-47b8-9890-f7403d140e02"],
    "marie-reine-du-monde": ["ba6df0f3-18a2-4d33-aa00-505980e383db"],
    "tour-de-l-horloge": ["73c0d08f-1ce7-4b9d-b47e-b5aa5b03221d"],
    "orange-julep": ["a6c2f178-a997-41d3-ab85-e3201fec6f8b"],
    "marche-atwater": ["e47debb3-5d4e-4659-8eca-26af5330bab6"],
    "tour-1000-de-la-gauchetiere": ["3ca6404f-78f1-4cc4-88a9-ba0809f8a07e", "4838b8a1-bee7-4b6c-9337-e59e09e4510e"],
    "pont-jacques-cartier": ["99632306-1f7e-4cef-a1af-a154d4f5a6cc"],
}


def fichier(dossier, model, ext):
    """Fiche ou fenêtre du MNS d'un modèle ; une partie de pont (pont-x-amont) utilise celles du pont entier."""
    f = dossier / f"{model}{ext}"
    return f if f.exists() or "-" not in model else fichier(dossier, model.rsplit("-", 1)[0], ext)


def load(model, lod, over):
    """Triangles (n, 3, 3) : est, nord (m locaux), z du modèle ; classes (n,)."""
    man = json.loads(fichier(SRC, model, ".json").read_text("utf8"))
    x, y = lonlat_to_local(*man["origin"])
    tri, cls = [], []
    for p in read_glb(SRC / f"{model}-{'far' if lod else 'near'}.glb"):
        name = p["material"].split(":")[-1]
        k = over.get(name, MATERIAUX.get(name, "beton"))
        if k is JETER:
            continue
        t = p["tri"]
        tri.append(np.stack([t[..., 0] + x, y - t[..., 2], t[..., 1]], -1))
        cls.append(np.full(len(t), K[k], "u1"))
    return np.concatenate(tri), np.concatenate(cls), (float(x), float(y))


def monument(mid, lod, dtm):
    _, _, over, zmap, dx, dy = MONUMENTS[mid]
    t, c, o = load(mid, lod, over)
    if mid == "orange-julep":  # enseigne sur poteau : hors sujet
        k = t[..., 0].mean(1) < o[0] + 20
        t, c = t[k], c[k]
    if mid == "stade-olympique":  # le mât du modèle est remplacé par tour_olympique()
        t, c = sans_tour(t, c, o)
    zm = t[..., 2]
    z = np.interp(zm, list(zmap), list(zmap.values()))
    z += np.minimum(zm - min(zmap), 0)
    t[..., 0] += dx
    t[..., 1] += dy
    pied = zm < 0.35  # la base s'enfonce sous le relief, sauf les dallages qui restent à fleur
    g = dtm.sample(t[..., 0], t[..., 1])
    plat = pied.all(1)
    z = np.where(pied & ~plat[:, None], np.minimum(z, g - 1), z)
    z = np.where(plat[:, None], np.maximum(z, g + 0.12), z)
    t[..., 2] = z
    return t, c


# ------------------------------------------------------------------------------------------------------------------ ponts
def tablier(mid, lod, dtm):
    """Modèles réunis, altitudes recalées. Renvoie triangles, classes et la grille du tablier (x0, y0, masque, altitude)."""
    _, _, over, models, pct, rigid = PONTS[mid]
    T, C, grids = [], [], []
    for m in models:
        t, c, _ = load(m, lod, over)
        s = np.load(fichier(DSM, m, ".npz"))
        x0, y0, S = float(s["b"][0]), float(s["b"][1]), s["z"]
        h, w = S.shape
        near = t if not lod else load(m, 0, over)[0]
        nc = c if not lod else load(m, 0, over)[1]
        d = zmax(near[np.isin(nc, [K["chaussee"], K["sentier"]])], x0, y0, 1.0, w, h)
        on = nd.binary_closing(d > -100, np.ones((3, 3)), iterations=10 if m == "pont-victoria" else 6)
        d = d[tuple(nd.distance_transform_edt(d < -100, return_distances=False, return_indices=True))]
        core = nd.binary_erosion(on, iterations=3 if on.sum() > 5000 else 2) & np.isfinite(S)
        ligne = None
        if pct is None:
            ligne, u = profil(on, np.where(core, S, np.nan), x0, y0)
            delta = np.where(on, np.interp(u, *ligne[2:]), 0) - np.where(on, d, 0)
            on_ = on
        else:
            delta, on_ = ecart(np.where(core, S - d, np.nan), pct), nd.binary_dilation(on, iterations=2)
        delta = delta[tuple(nd.distance_transform_edt(~on_, return_distances=False, return_indices=True))]
        ix = np.clip((t[..., 0] - x0).astype(int), 0, w - 1), np.clip((t[..., 1] - y0).astype(int), 0, h - 1)
        dz, dk = delta[ix[1], ix[0]], d[ix[1], ix[0]]
        z, g = t[..., 2], dtm.sample(t[..., 0], t[..., 1])
        pivot = dk - np.minimum(rigid, 0.5 * np.maximum(dk, 0)) - 0.3
        u = np.clip((z + 1) / np.maximum(pivot + 1, 0.3), 0, 1)
        below = (g - 1.5) * (1 - u) + (pivot + dz) * u
        t[..., 2] = np.where(z >= pivot, z + dz, np.minimum(below, pivot + dz))
        road = np.isin(c, [K["chaussee"], K["sentier"], K["marquage"]])[:, None]
        t[..., 2] = np.where(road & (z <= dk + 0.5), np.maximum(t[..., 2], g + 0.12), t[..., 2])
        T.append(t)
        C.append(c)
        rt, rc = raccords(mid, t, c, dtm)
        T += rt
        C += rc
        grids.append((m, x0, y0, on, d + delta, ligne))
    return np.concatenate(T), np.concatenate(C), grids


def dalle(A, B, d, dtm, classe, portee=10.0, evase=2.5):
    """Dalle de transition entre le bout d'un tablier (arêtes A vers B, sens antihoraire, direction d vers l'extérieur) et le sol, un peu
    évasée. Vide si le tablier continue sur un autre ouvrage ou s'il est déjà au ras du sol."""
    r = np.arange(0, portee + .1, 2)
    u = (r / portee)[:, None]
    # Bords libres : un sommet qui n'appartient qu'à une arête du bout
    seul = lambda q, autre: ~(np.hypot(q[:, None, 0] - autre[None, :, 0], q[:, None, 1] - autre[None, :, 1]) < .02).any(1)
    fa, fb = seul(A, B), seul(B, A)
    cote = (B - A)[:, :2] / np.hypot(*(B - A)[:, :2].T)[:, None] * evase
    xy = lambda q, o: q[:, :2] + r[:, None, None] * d + u[..., None] * o
    sol = lambda q: dtm.sample(q[..., 0], q[..., 1])
    ha, hb = sol(xy(A, 0 * cote)), sol(xy(B, 0 * cote))
    fin = np.median(np.r_[ha[-2:].ravel(), hb[-2:].ravel()]) - np.median(np.r_[A[:, 2], B[:, 2]])
    if abs(fin) > 1 or np.median(A[:, 2] - ha[:2].min(0)) < .25:
        return [], []
    ca, cb = xy(A, -cote * fa[:, None]), xy(B, cote * fb[:, None])
    ga, gb = sol(ca), sol(cb)
    za, zb = (np.maximum(q[:, 2] * (1 - u) + (h[-1] + .12) * u, np.maximum(h, g) + .12) for q, h, g in ((A, ha, ga), (B, hb, gb)))
    za[0], zb[0] = A[:, 2], B[:, 2]
    pa, pb = np.concatenate([ca, za[..., None]], -1), np.concatenate([cb, zb[..., None]], -1)
    quad = lambda q0, q1, q2, q3: np.concatenate([np.stack([q0, q1, q2], -2), np.stack([q0, q2, q3], -2)]).reshape(-1, 3, 3)
    bas = lambda q, g: np.concatenate([q[..., :2], np.minimum(g - .5, q[..., 2] - .1)[..., None]], -1)
    T = [quad(pa[:-1], pa[1:], pb[1:], pb[:-1]),
         quad(bas(pa, ga)[:-1, fa], bas(pa, ga)[1:, fa], pa[1:, fa], pa[:-1, fa]),  # joues
         quad(pb[:-1, fb], pb[1:, fb], bas(pb, gb)[1:, fb], bas(pb, gb)[:-1, fb])]
    print(f"  raccord au sol en {A[0, :2].round().tolist()}, largeur {np.hypot(*(B - A)[:, :2].T).sum():.0f} m", flush=True)
    return T, [np.full(len(q), K[k], "u1") for q, k in zip(T, (classe, "beton", "beton"))]


def raccords(mid, t, c, dtm):
    """Bouts de tablier posés sur un remblai : le relief lissé plonge derrière la culée, avant le premier point du modèle, et laisse
    une marche. Une dalle prolonge la chaussée jusqu'au sol, là où il est de nouveau à la hauteur du tablier.
    Renvoie des listes de triangles et de classes."""
    road = t[c == K["chaussee"]]
    x0, y0 = np.floor(road[..., :2].min((0, 1))) - 6
    w, h = (np.ceil(road[..., :2].max((0, 1))) + 6 - (x0, y0)).astype(int)
    lab, n = nd.label(nd.binary_closing(zmax(road, x0, y0, 1.0, w, h) > -100, iterations=2))
    p, i = np.unique(np.round(road.reshape(-1, 3), 2), axis=0, return_inverse=True)
    i = i.reshape(-1, 3)
    e = np.concatenate([i[:, [0, 1]], i[:, [1, 2]], i[:, [2, 0]]])
    e = e[~np.isin(e[:, 0] * len(p) + e[:, 1], e[:, 1] * len(p) + e[:, 0])]  # contour, intérieur à gauche
    a, b = p[e[:, 0]], p[e[:, 1]]
    v = b - a
    nrm = np.column_stack([v[:, 1], -v[:, 0]]) / np.maximum(np.hypot(v[:, 0], v[:, 1]), 1e-6)[:, None]
    T, C = [], []
    for k in range(1, n + 1):
        on = lab == k
        ligne = max(axe(on, np.zeros(on.shape), x0, y0), key=len, default=[]) if on.sum() > 400 else []
        if len(ligne) < 10:
            continue
        ligne = np.array(ligne)[:, :2]
        for bout, dedans in ((ligne[0], ligne[2:9]), (ligne[-1], ligne[-9:-2])):
            d = bout - dedans.mean(0)
            d /= np.hypot(*d)
            s = (a[:, :2] - bout) @ d
            m = (nrm @ d > .7) & (np.hypot(*(a[:, :2] - bout).T) < 40)
            q = np.clip(((a + b)[:, :2] / 2 - 2 * d - (x0, y0)).astype(int), 0, (w - 1, h - 1))  # l'intérieur est bien ce tablier
            m &= lab[q[:, 1], q[:, 0]] == k
            m &= s > s[m].max(initial=-1e9) - 8
            if m.any():
                x, y = dalle(a[m], b[m], d, dtm, "chaussee")
                T += x
                C += y
    for q0, q1 in CORRIDORS.get(mid, []):
        v = t.reshape(-1, 3)
        q0, q1 = (np.array([[*q, v[np.hypot(*(v[:, :2] - q).T) < .3, 2].max()]]) for q in (q0, q1))
        d = np.array([(q1 - q0)[0, 1], -(q1 - q0)[0, 0]])
        x, y = dalle(q0, q1, d / np.hypot(*d), dtm, "beton", evase=0)
        T += x
        C += y
    return T, C


def profil(on, s, x0, y0, pas=10.0, fenetre=170.0):
    """Profil en long d'une chaussée seule. s : MNS au coeur du tablier, nan ailleurs.

    Centile 35 du MNS par tranche de 10 m ; ce qui dépasse sur moins de 170 m (charpente, autre tablier au-dessus) est écarté par
    ouverture morphologique, puis le profil lissé de pipeline.rails passe d'un bord à l'autre.
    Renvoie (x, y, abscisses, altitudes) de l'axe et l'abscisse de chaque cellule du tablier.
    """
    import shapely
    from types import SimpleNamespace
    from .rails import solve
    a = np.array(max(axe(on, np.zeros(on.shape), x0, y0), key=len))[:, :2]
    a = np.concatenate([a[:1], nd.gaussian_filter1d(a, 2, axis=0, mode="nearest")[1:-1], a[-1:]])
    ligne = shapely.LineString(a)
    k = np.arange(0, int(ligne.length / pas) + 1) * ligne.length / int(ligne.length / pas)
    xy = shapely.get_coordinates(shapely.line_interpolate_point(ligne, k))
    y, x = np.nonzero(on)
    u = np.zeros(on.shape)
    u[y, x] = shapely.line_locate_point(ligne, shapely.points(x + x0 + .5, y + y0 + .5))
    r = np.rint(u[y, x] / k[1]).astype(int)
    v = s[y, x]
    t = np.array([np.nanpercentile(q, 35) if (q := v[r == i]).size and np.isfinite(q).any() else np.nan for i in range(len(k))])
    vu = np.isfinite(t)
    t = np.interp(k, k[vu], t[vu])
    n = int(fenetre / k[1]) | 1
    bas = nd.grey_opening(np.pad(t, n, mode="edge"), n)[n:-n]
    bon = vu & (t - bas < .6)
    g = SimpleNamespace(xy=xy, rep=np.arange(len(k)), chains=[np.arange(len(k))], edges=np.column_stack([np.arange(len(k) - 1), np.arange(1, len(k))]))
    for _ in range(4):
        z = solve(g, t, bon.astype(float), bend=.005)
        bon = vu & (np.abs(t - z) < .6)
    return (xy[:, 0], xy[:, 1], k, z), u


def ecart(d, pct, b=8):
    """Écart MNS moins modèle, robuste aux charpentes : centile bas dans des blocs de 40 m, lissé, rendu à 1 m."""
    h, w = d.shape
    hb, wb = -(-h // b), -(-w // b)
    p = np.full((hb * b, wb * b), np.nan, "f4")
    p[:h, :w] = d
    p = p.reshape(hb, b, wb, b).transpose(0, 2, 1, 3).reshape(hb, wb, -1)
    v = np.full((hb, wb), np.nan)
    for j, i in np.argwhere(np.isfinite(p).any(2)):
        a = p[max(0, j - 2):j + 3, max(0, i - 2):i + 3]
        a = a[np.isfinite(a)]
        if len(a) >= 12:
            v[j, i] = np.percentile(a, pct)
    m = np.isfinite(v)
    f = v[tuple(nd.distance_transform_edt(~m, return_distances=False, return_indices=True))]
    med = nd.generic_filter(np.where(m, v, np.nan), np.nanmedian, 5)
    f = np.where(m & np.isfinite(med) & (abs(v - med) > 1.5), med, f)
    s, n = nd.gaussian_filter(np.where(m, f, 0), 1.5), nd.gaussian_filter(m.astype(float), 1.5)
    f = np.where(n > 1e-3, s / np.maximum(n, 1e-3), f)
    yy, xx = np.mgrid[0:h, 0:w]
    return nd.map_coordinates(f, [(yy + .5) / b - .5, (xx + .5) / b - .5], order=1, mode="nearest").astype("f4")


def si_change(f, txt):
    """N'écrit que si le contenu change : les étapes suivantes se fient à la date du fichier."""
    if not f.exists() or f.read_text("utf8") != txt:
        f.write_text(txt, "utf8")


def lisieres(u):
    """Restes étroits (moins de 8 m) ou petits (moins de 800 m2) des emprises de ponts d'Overture et de la Ville autour de nos tabliers :
    piles, garde-corps, bretelles amorcées. Sans cela, la couche structures les dessinerait comme des lamelles suspendues."""
    import pyarrow.parquet as pq
    import shapely
    from .common.geo import geoms_lonlat_to_local
    t = pq.read_table(WORK / "ov" / "infrastructure.parquet", columns=["geometry"], filters=[("subtype", "=", "bridge")])
    g = [geoms_lonlat_to_local(shapely.from_wkb(t["geometry"].to_numpy(zero_copy_only=False)))]
    f = WORK / "ville" / "voirie.parquet"
    if f.exists():
        t = pq.read_table(f, columns=["POSITION_REF", "geometry"]).to_pandas()
        g.append(geoms_lonlat_to_local(shapely.from_wkb(t.geometry[t.POSITION_REF.fillna("").str.contains(r"\([123]\)")].values)))
    g = np.concatenate(g)
    g = shapely.make_valid(g[np.isin(shapely.get_type_id(g), (3, 6))])
    r = shapely.difference(g[shapely.intersects(g, u)], u)
    gros = shapely.get_parts(shapely.buffer(shapely.buffer(r, -4), 4))
    gros = gros[shapely.area(gros) > 800]
    return shapely.union_all(shapely.buffer(shapely.difference(r, shapely.union_all(gros)), .2))


def ponts_json(all_grids, dtm):
    """ponts.json : emprises en GeoJSON (mètres locaux). ponts_axes.json : axe de chaque tablier, un point [x, y, z] tous les 12 m environ,
    altitude de la chaussée, utile aux véhicules et aux voies. Deux fichiers : le premier ne contient que des surfaces."""
    from rasterio.features import shapes
    from rasterio.transform import Affine
    from shapely.geometry import mapping, shape
    from shapely.ops import unary_union
    emprises, axes = [], []
    for mid, grids in all_grids.items():
        polys = []
        for m, x0, y0, on, z, ligne in grids:
            polys += [shape(g) for g, v in shapes(on.astype("u1"), on, transform=Affine(1, 0, x0, 0, 1, y0)) if v]
            pts = axe(on, z, x0, y0) if ligne is None else [[[round(a, 1), round(b, 1), round(c, 2)] for a, b, c in zip(ligne[0].tolist(), ligne[1].tolist(), ligne[3].tolist())]]
            axes += [{"pont": mid, "modele": m, "points": a} for a in pts if len(a) > 3]
        u = unary_union([p.buffer(1.5) for p in polys if p.area > 50]).buffer(-0.5).simplify(0.7)
        u = unary_union([u, lisieres(u)]).buffer(0.3).buffer(-0.3).simplify(0.3)
        geo = {"type": "MultiPolygon", "coordinates": [mapping(p)["coordinates"] for p in ([u] if u.geom_type == "Polygon" else u.geoms)]}
        emprises.append({"id": mid, "nom": PONTS[mid][0], "surface_m2": round(u.area), "emprise": json.loads(json.dumps(geo), parse_float=lambda s: round(float(s), 1))})
    for n, k, v, c in (("ponts.json", "ponts", emprises, "Tabliers livrés par la couche landmarks, en mètres locaux : ne pas y dessiner de pont."),
                       ("ponts_axes.json", "axes", axes, "Axes des tabliers livrés : [est, nord, altitude CGVD2013 de la chaussée].")):
        si_change(WORK / "maquette" / n, json.dumps({"_comment": c, k: v}, ensure_ascii=False))
    print("ponts.json", [(o["id"], o["surface_m2"]) for o in emprises], "axes", [(a["modele"], len(a["points"])) for a in axes], flush=True)


def axe(on, z, x0, y0, s=4):
    """Ligne médiane d'un tablier allongé : centres des bandes d'égale distance géodésique depuis une extrémité, par composante."""
    from collections import deque
    h, w = on.shape[0] // s * s, on.shape[1] // s * s
    q = on[:h, :w].reshape(h // s, s, w // s, s).mean((1, 3)) > 0.3
    lab, n = nd.label(q, np.ones((3, 3)))
    out = []
    for c in range(1, n + 1):
        cells = lab == c
        if cells.sum() < 12:
            continue

        def bfs(st):
            d = np.full(q.shape, -1, "i4")
            d[st] = 0
            Q = deque([st])
            while Q:
                y, x = Q.popleft()
                for dy, dx in ((0, 1), (1, 0), (0, -1), (-1, 0)):
                    u, v = y + dy, x + dx
                    if 0 <= u < q.shape[0] and 0 <= v < q.shape[1] and cells[u, v] and d[u, v] < 0:
                        d[u, v] = d[y, x] + 1
                        Q.append((u, v))
            return d
        d = bfs(tuple(np.argwhere(cells)[0]))
        d = bfs(np.unravel_index(d.argmax(), d.shape))
        line = []
        for k in range(0, d.max() + 1, 3):
            y, x = np.nonzero((d >= k) & (d < k + 3))
            cy, cx = (y.mean() + .5) * s, (x.mean() + .5) * s
            line.append([round(x0 + cx, 1), round(y0 + cy, 1), round(float(z[min(int(cy), z.shape[0] - 1), min(int(cx), z.shape[1] - 1)]), 2)])
        out.append(line)
    return out


# ------------------------------------------------------------------------------------------------------------------ écriture
def decoupe(t, taille=900.0):
    """(axe, origine, longueur, nombre) des morceaux d'un monument, communs aux deux niveaux de détail."""
    v = t.reshape(-1, 3)
    ax = 0 if np.ptp(v[:, 0]) >= np.ptp(v[:, 1]) else 1
    return ax, v[:, ax].min(), np.ptp(v[:, ax]), max(1, int(np.ceil(np.ptp(v[:, ax]) / taille)))


def morceaux(t, c, coupe):
    """Découpe en morceaux de moins de 1 km selon le grand axe, soude les sommets, quantifie. Ordre stable."""
    ax, lo, long, n = coupe
    part = np.clip(((t.mean(1)[:, ax] - lo) / long * n).astype(int), 0, n - 1)
    P, A, I, parts, v0, i0 = [], [], [], [], 0, 0
    for k in range(n):
        q = part == k
        if not q.any():
            continue
        a = t[q]
        o = np.round((a.reshape(-1, 3).min(0) + a.reshape(-1, 3).max(0)) / 2)
        p = np.round((a - o) / PAS).astype("i4")
        assert abs(p).max() < 32767, "morceau trop grand"
        p = np.stack([p[..., 0], p[..., 2], -p[..., 1]], -1).reshape(-1, 3)
        key = np.column_stack([np.repeat(c[q], 3), p])
        u, inv = np.unique(key, axis=0, return_inverse=True)
        f = inv.reshape(-1, 3)
        f = f[(f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 0] != f[:, 2])]
        # Ordre de première utilisation : meilleure compression et meilleur cache de sommets
        order = np.full(len(u), -1)
        first = np.unique(f, return_index=True)
        order[first[0][np.argsort(first[1])]] = np.arange(len(first[0]))
        vv = np.empty((len(first[0]), 4), "i4")
        vv[order[first[0]]] = u[first[0]]
        P.append(vv[:, 1:].astype("i2"))
        A.append(vv[:, 0].astype("u1"))
        I.append(order[f].reshape(-1).astype("u4"))
        parts.append({"x": float(o[0]), "y": float(o[1]), "z": float(o[2]), "v0": v0, "nv": len(vv), "i0": i0, "ni": f.size})
        v0 += len(vv)
        i0 += f.size
    return parts, np.concatenate(P), np.concatenate(A), np.concatenate(I)


def ecrire(mid, lod, t, c, coupe):
    parts, p, a, i = morceaux(t, c, coupe)
    z = t[..., 2]
    n = write_blob(OUT / f"{mid}-{lod}.bin", {"ymin": round(float(z.min()), 1), "ymax": round(float(z.max()), 1), "parts": parts},
                   {"position": p, "aClass": a, "index": i}, delta=("position", "aClass", "index"))
    return n, len(i) // 3, len(parts)


def telecharger():
    """Modèles Codriver (archive du dépôt public, seuls les GLB et leurs fiches sont gardés), puis fenêtres du MNS HRDEM à 1 m."""
    import io
    import os
    import tarfile
    import urllib.request
    SRC.mkdir(parents=True, exist_ok=True)
    DSM.mkdir(parents=True, exist_ok=True)
    if not (SRC / "stade-olympique.json").exists():
        with urllib.request.urlopen(REPO, timeout=600) as r, tarfile.open(fileobj=io.BytesIO(r.read()), mode="r:gz") as tar:
            for m in tar:
                n = m.name.split("/")
                if m.isfile() and (n[1:3] == ["public", "models"] and n[-1].endswith((".glb", ".json")) or n[1:] == ["LICENSES.md"]):
                    (SRC / n[-1]).write_bytes(tar.extractfile(m).read())
    os.environ.update(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_MULTIPLEX="YES", GDAL_HTTP_VERSION="2", GDAL_HTTP_MAX_RETRY="5", GDAL_HTTP_RETRY_DELAY="2")
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.transform import from_origin
    from rasterio.vrt import WarpedVRT
    from .common.dtm import B
    from .common.geo import CRS, ORIGIN_E, ORIGIN_N
    for f in sorted(SRC.glob("*.json")):
        dst = DSM / f"{f.stem}.npz"
        if dst.exists() or not (SRC / f"{f.stem}-near.glb").exists():
            continue
        t, _, _ = load(f.stem, 0, {})
        v = t.reshape(-1, 3)
        x0, y0, x1, y1 = (*np.floor(v.min(0)[:2] - 60), *np.ceil(v.max(0)[:2] + 60))
        w, h = int(x1 - x0), int(y1 - y0)
        acc = np.full((h, w), np.nan, "f4")
        for s in ("hrdem-lidar/QC-600023_52_CMM_2023-1m-dsm.tif", "hrdem-lidar/QC-600023_52_CMM_2024-1m-dsm.tif", "hrdem-mosaic-1m/9_2-mosaic-1m-dsm.tif"):
            if not np.isnan(acc).any():
                break
            with rasterio.open(B + s) as d, WarpedVRT(d, crs=CRS, transform=from_origin(ORIGIN_E + x0, ORIGIN_N + y1, 1, 1), width=w, height=h,
                                                      resampling=Resampling.nearest, nodata=d.nodata) as q:
                a = q.read(1).astype("f4")
                ok = np.isnan(acc) & (a != d.nodata) & np.isfinite(a) & (a > -50) & (a < 400)
                acc[ok] = a[ok]
        np.savez_compressed(dst, z=acc[::-1], b=np.array([x0, y0, x1, y1]))
        print(f.stem, acc.shape, flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("etape", nargs="?", default="construire", choices=["construire", "telecharger"])
    ap.add_argument("--only")
    ap.add_argument("--ponts-seulement", action="store_true")
    a = ap.parse_args()
    if a.etape == "telecharger":
        return telecharger()
    dtm, only = DTM(), a.only and a.only.split(",")
    index, total, grids = [], 0, {}
    tous = [*MONUMENTS, *EXTRAS, *PONTS]
    todo = [m for m in tous if (not only or m in only) and (m in PONTS or not a.ponts_seulement)]
    if (OUT / "landmarks.json").exists():  # exécution partielle : les autres fiches restent
        index = [m for m in json.loads((OUT / "landmarks.json").read_text("utf8"))["landmarks"] if m["id"] in tous and m["id"] not in todo]
    for mid in todo:
        e = {"id": mid}
        for lod in (0, 1):
            if mid in PONTS:
                t, c, g = tablier(mid, lod, dtm)
                if lod == 0:
                    grids[mid] = g
            elif mid in EXTRAS:
                t, c = EXTRAS[mid][2](lod, dtm)
            else:
                t, c = monument(mid, lod, dtm)
                if mid == "stade-olympique":
                    tt, cc = tour_olympique(lod, dtm)
                    t, c = np.concatenate([t, tt]), np.concatenate([c, cc])
            coupe = decoupe(t) if lod == 0 else coupe
            n, nt, np_ = ecrire(mid, lod, t, c, coupe)
            total += n
            v = t.reshape(-1, 3)
            if lod == 0:
                lo, hi = v.min(0), v.max(0)
                src = PONTS.get(mid) or MONUMENTS.get(mid) or EXTRAS[mid]
                e.update(nom=src[0], info=src[1], genre="pont" if mid in PONTS else "monument",
                         boite=[round(float(x), 1) for x in (*lo, *hi)], tri=[nt])
            else:
                e["tri"].append(nt)
            print(mid, lod, "octets", n, "triangles", nt, "morceaux", np_, flush=True)
        index.append(e)
    if grids and not only:
        ponts_json(grids, dtm)
    si_change(WORK / "maquette" / "landmarks_exclus.json", json.dumps({
        "_comment": "Emprises Overture remplacées par un monument modélisé (couche landmarks). Ne pas les dessiner dans buildings.",
        "ids": sorted(i for v in EMPRISES.values() for i in v), "par": EMPRISES}, ensure_ascii=False, indent=1))
    for f in OUT.glob("*.bin"):
        if f.stem[:-2] not in tous:
            f.unlink()
    OUT.mkdir(parents=True, exist_ok=True)
    index.sort(key=lambda m: m["id"])
    (OUT / "landmarks.json").write_text(json.dumps({"attribution": CREDIT, "pas": PAS, "classes": CLASSES, "landmarks": index}, ensure_ascii=False, indent=1), "utf8")
    print("total", total, "octets")


if __name__ == "__main__":
    sys.exit(main())
