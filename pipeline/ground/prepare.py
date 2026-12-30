"""Sources vers entités simples en mètres locaux, rangées par bloc de 4 km ($MTL_WORK/ground/blocs/{tx}_{ty}.pkl).

Une entité = (polygone, code, priorité, niveaux). En cas de recouvrement, la plus grande priorité gagne.
code = classe de sol + 32 * surface. Surface : 0 terrain, 1 fleuve et rivières, 2 canaux, 3 quais sur pilotis,
10 + n : plan d'eau fermé à l'altitude (n / 20 - 100) m. Deux surfaces voisines d'altitudes différentes sont reliées par un mur.
niveaux : masque de bits des LOD où l'entité existe.

Chaussées : polygones de la Ville dans l'agglomération, rubans d'Overture ailleurs et là où la Ville n'a rien (missing()).
Écrit aussi : champs.npz (niveaux d'eau), ajouts.pkl (ces rubans, pour structures), a_refaire.json (tuiles touchées, pour --maj).
"""
import ctypes
import gc
import json
import pickle
from collections import Counter

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import shapely
import shapely.ops
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from shapely import STRtree

from ..common.dtm import DTM
from ..common.geo import EXTENT, agglomeration, geoms_lonlat_to_local
from ..common.tiles import CLASSES, SIZES, WORK

C = CLASSES["ground"]
OUT = WORK / "ground"
RIVER, CANAL, PIER = 32, 64, 96
SIZE, MARGIN = 4000, 120
L0, L1, L2, L3 = 1, 2, 4, 8

# Priorités, de la plus forte à la plus faible
P = dict(marking=100, road=90, curb=85, service=80, pool=78, rail=76, cycleway=72, path=70, pier=68, pitch=65, runway=64, apron=63,
         play=62, plaza=60, water=58, detail=55, parking=50, wood=45, grass=40, park=30, quarry=28, tint=20, ctx=10)

ROAD_CLASS = {"motorway": "motorway", "trunk": "motorway", "primary": "arterial", "secondary": "arterial", "tertiary": "street",
              "residential": "street", "unclassified": "street", "living_street": "street"}
RANK = {k: i for i, k in enumerate(["living_street", "residential", "unclassified", "tertiary", "secondary", "primary", "trunk", "motorway"])}
# Largeurs (m) des rues tirées des axes : LOD 1 hors de l'agglomération, LOD 2 et LOD 3 partout
WIDTH = {"motorway": (13, 16, 26), "trunk": (12, 15, 24), "primary": (12, 15, 22), "secondary": (11, 13, 19), "tertiary": (10, 11, 15),
         "residential": (8, 9, 0), "unclassified": (8, 9, 0), "living_street": (7, 8, 0)}


def trim():
    """Rend au système la mémoire libérée : le poste est partagé (moins de 1,5 Go par processus)."""
    gc.collect()
    pa.default_memory_pool().release_unused()
    ctypes.CDLL(None).malloc_trim(0)


def read(path, cols, keep=None):
    """Colonnes simples + géométries locales, limitées à l'emprise. Par lots : le WKB et la table Arrow ne s'accumulent pas."""
    box = shapely.box(EXTENT[0] - 200, EXTENT[1] - 200, EXTENT[2] + 200, EXTENT[3] + 200)
    parts, geoms = {k: [] for k in cols}, []
    with pq.ParquetFile(path) as f:
        for t in f.iter_batches(10_000, columns=[*cols, "geometry"]):
            if keep is not None:
                t = t.filter(keep(t))
            g = geoms_lonlat_to_local(shapely.from_wkb(np.array(t["geometry"].to_pylist(), dtype=object)))
            m = shapely.intersects(g, box)
            geoms.append(g[m])
            t = t.filter(pa.array(m))
            for k in cols:
                a = np.empty(t.num_rows, object)
                a[:] = t[k].to_pylist()
                parts[k].append(a)
    trim()
    return {k: np.concatenate(v) for k, v in parts.items()}, np.concatenate(geoms)


class Features:
    def __init__(self):
        self.g, self.code, self.prio, self.lods = [], [], [], []

    def add(self, g, code, prio, lods):
        g = np.atleast_1d(np.asarray(g, dtype=object))
        ok = ~shapely.is_empty(g) & (shapely.area(g) > 0)
        n = len(g)
        self.g.append(g[ok])
        for lst, v, t in ((self.code, code, "i4"), (self.prio, P[prio] if isinstance(prio, str) else prio, "u1"), (self.lods, lods, "u1")):
            lst.append(np.broadcast_to(np.asarray(v, t), (n,))[ok])

    def arrays(self):
        return np.concatenate(self.g), np.concatenate(self.code), np.concatenate(self.prio), np.concatenate(self.lods)


def valid(g):
    return np.where(shapely.is_valid(g), g, shapely.make_valid(g, method="structure", keep_collapsed=False))


def only_polygons(g):
    """Une découpe peut rendre une collection (polygones + lignes de contact), dont la frontière est nulle : on garde les surfaces."""
    g = g.copy()
    for i in np.flatnonzero(shapely.get_type_id(g) == 7):
        p = shapely.get_parts(g[i])
        g[i] = shapely.union_all(p[np.isin(shapely.get_type_id(p), [3, 6])])
    return g


def by_area(a, *limits):
    """Masque de LOD selon l'aire minimale exigée à chaque niveau."""
    return sum((np.asarray(a) >= m).astype("u1") << i for i, m in enumerate(limits))


def flags(col):
    return [{v for r in (x if x is not None else []) for v in (r["values"] or [])} for x in col]


def cut_flagged(g, col, names):
    """Retire d'un tronçon les portions portant un des drapeaux (pont, tunnel...). Renvoie (géométries, indices d'origine)."""
    out, idx = [], []
    for i, (line, rules) in enumerate(zip(g, col)):
        spans = [r["between"] or [0, 1] for r in (rules if rules is not None else []) if names & set(r["values"] or [])]
        if not spans:
            out.append(line), idx.append(i)
            continue
        at = 0.0
        for a, b in sorted(spans) + [[1, 1]]:
            if a - at > 1e-3:
                out.append(shapely.ops.substring(line, at, a, normalized=True)), idx.append(i)
            at = max(at, b)
    return np.array(out, dtype=object), np.array(idx, int)


def only_flagged(g, col, names):
    """L'inverse de cut_flagged : les portions portant un des drapeaux."""
    out = [shapely.ops.substring(line, *(r["between"] or [0, 1]), normalized=True) for line, rules in zip(g, col)
           for r in (rules if rules is not None else []) if names & set(r["values"] or [])]
    return np.array(out, dtype=object)


# ---------------------------------------------------------------- Ville : actifs de voirie

def city(F, seg, zone):
    cols = ["ACTIF_VOIRIE", "CATEGORIECHAUSSEE_REF", "POSITION_REF", "MATERIAUILOT_REF", "TYPEILOT_REF", "UTILISATION_REF",
            "TYPEUSAGECYCLABLE_REF", "TYPEZONE_REF"]
    d, g = read(WORK / "ville" / "voirie.parquet", cols,
                lambda t: pc.not_equal(pc.fill_null(t["TYPEZONE_REF"], ""), "Urbaine"))
    s = {k: v.astype(str) for k, v in d.items()}
    ground = np.char.find(s["POSITION_REF"], "(5)") >= 0
    ground |= np.char.find(s["POSITION_REF"], "(6)") >= 0
    paved = np.isin(s["ACTIF_VOIRIE"], ["VOI_CHAUSSEE_S_C22", "VOI_INTERSECTION_S_N12"])
    deck = paved & np.isin(np.char.partition(s["POSITION_REF"], "(")[:, 2].astype("U1"), ["1", "2", "3"])
    deck, paved = valid(g[deck]), paved[ground]
    g, s = g[ground], {k: v[ground] for k, v in s.items()}
    fill, stale = missing(F, seg, valid(g[paved]), s["CATEGORIECHAUSSEE_REF"][paved], deck)
    keep = np.ones(len(g), bool)
    keep[np.flatnonzero(paved)[stale]] = False
    F.add(valid(g[~keep]), C["grass"], P["park"] + 1, L0 | L1)
    g, s = g[keep], {k: v[keep] for k, v in s.items()}
    kind, cat, use = s["ACTIF_VOIRIE"], s["CATEGORIECHAUSSEE_REF"], s["UTILISATION_REF"]
    lane, inter = kind == "VOI_CHAUSSEE_S_C22", kind == "VOI_INTERSECTION_S_N12"
    code = np.full(len(g), C["sidewalk"], "i4")
    prio = np.full(len(g), P["curb"], "u1")
    road = lane | inter
    prio[road] = P["road"]
    code[road] = C["street"]
    # Hiérarchie : la classe OSM la plus présente dans la chaussée, la plus forte dans l'intersection
    ri = np.flatnonzero(road)
    q, k = STRtree(g[ri]).query(seg["g"], predicate="intersects")
    ln = shapely.length(shapely.intersection(seg["g"][q], g[ri][k]))
    score = np.zeros((len(ri), 3))  # rue, artère, autoroute
    lvl = np.array([{"street": 0, "arterial": 1, "motorway": 2}[ROAD_CLASS[c]] for c in seg["cls"]])[q]
    np.add.at(score, (k, lvl), ln)
    best = score.argmax(1)
    tones = np.array([C["street"], C["arterial"], C["motorway"]])
    code[ri] = tones[best]
    # Intersection : la plus forte classe qui la traverse vraiment, ou celle que partagent deux chaussées qui la touchent
    ii, li = np.flatnonzero(inter), np.flatnonzero(lane & (cat == "Rue"))
    need = np.minimum(4, .3 * np.sqrt(shapely.area(g[ii])))
    sc = score[inter[ri]]
    cross = np.where(sc[:, 2] > need, 2, np.where(sc[:, 1] > need, 1, 0))
    touch = np.zeros((len(ii), 3))
    q, k = STRtree(g[li]).query(g[ii], predicate="dwithin", distance=.05)
    np.add.at(touch, (q, best[lane[ri] & (cat[ri] == "Rue")][k]), 1)
    orphan = sc.sum(1) < .5
    code[ii] = tones[np.maximum(cross, np.where(touch[:, 1] >= np.where(orphan, 1, 2), 1, 0))]
    code[lane & np.isin(cat, ["Autoroute", "Autoroute accotement", "Bretelle", "Bretelle accotement"])] = C["motorway"]
    code[lane & (cat == "Rue") & (code == C["motorway"])] = C["arterial"]
    code[lane & (cat == "Ruelle")] = C["service"]
    code[lane & np.isin(use, ["Ruelle verte", "Rue verte"])] = C["cycleway"]
    code[lane & (use == "Piéton")] = C["plaza"]
    code[lane & (use == "Aménagement")] = C["sidewalk"]
    code[lane & (use == "Véhicule stationnement")] = C["parking"]
    code[use == "Voie cyclable"] = C["cycleway"]
    island = kind == "VOI_ILOT_S_M12"
    green = np.isin(s["MATERIAUILOT_REF"], ["Gazon", "Aménagement paysager"])
    green |= (s["MATERIAUILOT_REF"] == "Inconnu") & (shapely.area(g) > 60)
    code[island & green] = C["grass"]
    z = kind == "VOI_ZONE_S_Z12"
    code[z] = C["grass"]
    prio[z] = P["detail"]
    F.add(valid(g), code, prio, L0 | L1)
    # Rives : trait blanc entre voies et accotement d'autoroute
    a = lane & np.isin(cat, ["Autoroute", "Bretelle"])
    b = lane & np.isin(cat, ["Autoroute accotement", "Bretelle accotement"])
    ga, gb = g[a], g[b]
    i, j = STRtree(gb).query(ga, predicate="intersects")
    e = shapely.intersection(shapely.boundary(ga[i]), shapely.buffer(gb[j], 0.05))
    F.add(shapely.buffer(shapely.simplify(e[shapely.length(e) > 8], 0.15), 0.14, cap_style="flat"), C["marking"], "marking", L0)
    lanes = lane & np.isin(code, [C["street"], C["arterial"], C["motorway"]])
    return np.concatenate([g[lanes], fill]), np.concatenate([g[lane | inter], fill])


# ---------------------------------------------------------------- Rues absentes des polygones de la Ville

MINOR = ["living_street", "residential", "unclassified", "tertiary"]


def heading(lines, pts):
    """Direction (n, 2) des lignes au plus près des points."""
    s = shapely.line_locate_point(lines, pts)
    d = shapely.get_coordinates(shapely.line_interpolate_point(lines, s + 2)) - shapely.get_coordinates(shapely.line_interpolate_point(lines, np.maximum(s - 2, 0)))
    return d / np.maximum(np.hypot(*d.T), 1e-6)[:, None]


def underpass(ax, bridge, deck):
    """Tabliers percés là où un axe au sol croise un axe de pont : la rue passe dessous."""
    if not len(deck) or not len(bridge):
        return deck
    q, k = STRtree(bridge).query(ax, predicate="intersects")
    p = shapely.point_on_surface(shapely.intersection(ax[q], bridge[k]))
    m = np.abs((heading(ax[q], p) * heading(bridge[k], p)).sum(1)) < .9
    # Vingt-cinq mètres de part et d'autre : la voie et ses accotements sont des polygones distincts
    path = shapely.buffer(shapely.intersection(ax[q[m]], shapely.buffer(p[m], 25)), 4)
    out = deck.copy()
    q, k = STRtree(deck).query(path, predicate="intersects")
    for x in np.unique(k):
        out[x] = shapely.difference(deck[x], shapely.union_all(path[q[k == x]]))
    return out[~shapely.is_empty(out)]


def gaps(ax, cls, half, paved, deck, idle):
    """Portions d'axes sans chaussée : (lignes, indices d'axe). paved, deck : chaussées au sol et sur ponts ; idle : chaussées sans axe."""
    every = np.concatenate([paved, deck])
    tree = STRtree(every)
    q, k = tree.query(ax, predicate="intersects")
    on = np.bincount(q, shapely.length(shapely.intersection(ax[q], every[k])), len(ax))
    run, idx = [], []
    for i in np.flatnonzero(shapely.length(ax) - on > 3):
        near = every[tree.query(ax[i], predicate="dwithin", distance=2)]
        p = shapely.get_parts(shapely.difference(ax[i], shapely.union_all(shapely.buffer(near, 2, quad_segs=2))) if len(near) else ax[i])
        p = p[shapely.length(p) > 3]
        run.append(p), idx.append(np.full(len(p), i))
    if not sum(map(len, run)):
        return np.empty(0, object), np.empty(0, int)
    run, idx = np.concatenate(run), np.concatenate(idx)
    h, L = half[idx], shapely.length(run)
    ends = shapely.points(np.stack([shapely.get_coordinates(shapely.get_point(run, e)) for e in (0, -1)]))
    # Longueur continue : les bouts qui se touchent forment une chaîne
    a, b = STRtree(ends.ravel()).query(ends.ravel(), predicate="dwithin", distance=1)
    chain = connected_components(coo_matrix((np.ones(len(a)), (a % len(run), b % len(run))), (len(run),) * 2), directed=False)[1]
    long = np.bincount(chain, L)[chain] >= 25
    # Points tous les 3 m : distance à la chaussée la plus proche (hors des bouts, qui la rejoignent) et à la chaussée sans axe
    n = np.maximum(3, (L // 3).astype(int))
    i = np.repeat(np.arange(len(run)), n)
    u = (np.arange(n.sum()) - np.repeat(np.cumsum(n) - n, n) + .5) / n[i]
    p = shapely.line_interpolate_point(run[i], u, normalized=True)
    dist = lambda g: shapely.distance(p, g[STRtree(g).nearest(p)]) if len(g) else np.full(len(p), 1e3)
    inner = (np.minimum(u, 1 - u) * L[i] > h[i] + 3) | (np.abs(u - .5) < .5 / n[i] + 1e-9)
    along = np.bincount(i, (dist(paved) < h[i] + 3) & inner, len(run)) / np.bincount(i, inner, len(run))
    own = np.array([np.median(x) for x in np.split(dist(idle), np.cumsum(n)[:-1])])
    keep = long & ~(np.isin(cls[idx], MINOR) & (along >= .6)) & (own >= 5)
    for _ in range(3):  # un raccord court au bout d'un tronçon gardé reste avec lui
        if keep.any():
            touch = np.zeros(ends.shape, bool)
            touch.flat[STRtree(run[keep]).query(ends.ravel(), predicate="dwithin", distance=1)[0]] = True
            keep |= long & (L < 40) & touch.any(0)
    return run[keep], idx[keep]


def missing(F, seg, paved, cat, deck):
    """Rubans d'Overture là où la Ville n'a aucune chaussée : rues plus récentes que ses polygones, aéroport, port, rues privées.

    paved, cat : chaussées et intersections au sol, catégorie ; deck : chaussées sur ponts (couche structures).
    Une portion d'axe à plus de 2 m de toute chaussée est un manque, sauf : bout isolé de moins de 25 m ; petite rue qui longe
    une chaussée (axe en double) ; axe décalé de sa propre chaussée, reconnue à ce qu'aucun axe ne la parcourt.
    Une chaussée d'autoroute sans axe au bord d'un nouveau grand axe est un ancien tracé : elle est retirée.
    Renvoie (chaussées ajoutées, pour le marquage ; masque de `paved` à retirer). Écrit aussi ces rubans dans ajouts.pkl.
    """
    ax, cls = seg["g"], seg["cls"]
    half = np.array([WIDTH[c][0] for c in cls]) * np.where(seg["link"], .65, 1) / 2

    def walked(lines):
        q, k = STRtree(lines).query(paved, predicate="intersects")
        return np.bincount(q, shapely.length(shapely.intersection(paved[q], lines[k])), len(paved)) > .075 * shapely.length(paved)
    deck = underpass(ax, seg["bridge"], deck)
    side = np.isin(cat, ["Autoroute accotement", "Bretelle accotement"])
    by_road = walked(ax)
    idle = ~side & (cat != "Ruelle") & (shapely.area(paved) > 40) & ~by_road & ~walked(seg["service"])
    run, idx = gaps(ax, cls, half, paved, deck, paved[idle])
    stale, big = np.zeros(len(paved), bool), ~np.isin(cls[idx], MINOR)
    if big.any():
        zone = shapely.union_all(shapely.buffer(run[big], 30, quad_segs=2))
        shapely.prepare(zone)
        j = np.flatnonzero(~by_road & np.isin(cat, ["Autoroute", "Bretelle"]) & (shapely.area(paved) > 200) & shapely.intersects(zone, paved))
        stale[j[shapely.area(shapely.intersection(paved[j], zone)) > .5 * shapely.area(paved[j])]] = True
    if stale.any():
        # Un accotement suit la voie qu'il borde le plus
        j, lanes = np.flatnonzero(side), np.flatnonzero(~side)
        q, k = STRtree(paved[lanes]).query(paved[j], predicate="dwithin", distance=.1)
        s = shapely.length(shapely.intersection(shapely.boundary(paved[j[q]]), shapely.buffer(paved[lanes[k]], .1)))
        old = stale[lanes[k]]
        stale[j] = np.bincount(q, s * old, len(j)) > np.bincount(q, s * ~old, len(j))
        # Le nouvel axe croisait peut-être l'ancien tracé : ces portions manquent maintenant aussi
        run, idx = gaps(ax, cls, half, paved[~stale], deck, paved[idle & ~stale])
    h, c = half[idx], cls[idx]
    code = np.array([C[ROAD_CLASS[x]] for x in c], int)
    line = shapely.simplify(run, .3)
    # Le bord du ruban cède aux trottoirs et bordures de la Ville, son coeur les traverse
    F.add(shapely.buffer(line, h, quad_segs=3), code, P["curb"] - 1, L0 | L1)
    F.add(shapely.buffer(line, h - 1.2, quad_segs=3), code, [P["curb"] + 1 + RANK[x] // 3 for x in c], L0 | L1)
    # Grands axes : rives blanches à 1,5 m du bord, sauf dans les convergences
    wide = np.isin(c, ["motorway", "trunk"])
    bed = shapely.buffer(line, np.where(wide, h - 1.5, h), cap_style="flat")
    if wide.any():
        w = np.flatnonzero(wide)
        solid = np.concatenate([shapely.buffer(line, np.where(wide, h - 1.8, h)), paved[~stale], deck])
        tree, edge = STRtree(solid), []
        for s in (1, -1):
            for j, e in zip(w, shapely.offset_curve(line[w], s * (h[w] - 1.5))):
                o = tree.query(e, predicate="intersects")
                o = o[o != j]
                edge.append(shapely.difference(e, shapely.union_all(solid[o])) if len(o) else e)
        edge = shapely.get_parts(np.array(edge, dtype=object))
        F.add(shapely.buffer(edge[shapely.length(edge) > 8], .14, cap_style="flat"), C["marking"], "marking", L0)
    with open(OUT / "ajouts.pkl", "wb") as f:  # lu par pipeline.structures : raccords des ponts à ces rues
        pickle.dump({"wkb": shapely.to_wkb(shapely.buffer(line, h, cap_style="flat")), "code": code}, f)
    print(f"rues absentes de la Ville : {shapely.length(run).sum() / 1e3:.1f} km", {x: round(float(shapely.length(run[c == x]).sum()) / 1e3, 1) for x in RANK},
          f"; anciens tracés retirés : {stale.sum()}", flush=True)
    return bed, stale


# ---------------------------------------------------------------- Marquage

def rects(cx, cy, ux, uy, half_len, half_wid):
    """Rectangles orientés : (n,) polygones."""
    vx, vy = -uy, ux
    k = np.array([[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]], float)
    x = cx[:, None] + k[:, 0] * (ux * half_len)[:, None] + k[:, 1] * (vx * half_wid)[:, None]
    y = cy[:, None] + k[:, 0] * (uy * half_len)[:, None] + k[:, 1] * (vy * half_wid)[:, None]
    return shapely.polygons(np.stack([x, y], -1))


def along(lines, step, start):
    """Points et directions tous les `step` mètres le long des lignes : (indice, x, y, ux, uy)."""
    n = np.maximum(0, np.floor((shapely.length(lines) - 2 * start) / step).astype(int) + 1)
    i = np.repeat(np.arange(len(lines)), n)
    d = start + step * (np.arange(n.sum()) - np.repeat(np.cumsum(n) - n, n))
    p, a, b = (shapely.line_interpolate_point(lines[i], np.maximum(0, d + o)) for o in (0, -.5, .5))
    dx, dy = shapely.get_x(b) - shapely.get_x(a), shapely.get_y(b) - shapely.get_y(a)
    m = np.hypot(dx, dy) + 1e-9
    return i, shapely.get_x(p), shapely.get_y(p), dx / m, dy / m


def markings(F, seg, lanes, roads, walk, crossings):
    """Lignes de voie pointillées sur les artères, passages piétons là où OSM les signale marqués."""
    main = np.isin(seg["cls"], ["motorway", "trunk", "primary", "secondary", "tertiary"])
    i, x, y, ux, uy = along(seg["g"][main], 9.0, 6.0)
    pts = shapely.points(x, y)
    tree = STRtree(lanes)
    q, k = tree.query(pts, predicate="within")
    q, first = np.unique(q, return_index=True)
    k = k[first]
    # Largeur locale : distance aux deux bords, mesurée dans l'axe transversal
    x, y, ux, uy, road = x[q], y[q], ux[q], uy[q], lanes[k]
    ray = lambda s: shapely.linestrings(np.stack([np.column_stack([x, y]), np.column_stack([x - s * uy * 40, y + s * ux * 40])], 1))
    side = []
    for s in (1, -1):
        r = shapely.get_geometry(shapely.intersection(ray(s), road), 0)
        side.append(shapely.length(r))
    left, right = side
    width = left + right
    n = np.clip(np.round(width / 3.4), 2, 6).astype(int)
    out = []
    for lane in range(1, 6):
        m = (lane < n) & (width > 6.5)
        off = left[m] - width[m] * lane / n[m]
        out.append(rects(x[m] - uy[m] * off, y[m] + ux[m] * off, ux[m], uy[m], np.full(m.sum(), 1.5), np.full(m.sum(), .11)))
        # à droite de l'axe : même formule, le décalage devient négatif
    r = np.concatenate(out)
    q, _ = tree.query(r, predicate="covered_by")
    F.add(r[np.unique(q)], C["marking"], "marking", L0)
    # Passages piétons : bandes de 0,5 m tous les 1,2 m en travers de la chaussée
    if len(crossings):
        ln, _ = STRtree(walk).query(crossings, predicate="dwithin", distance=1.0)[::-1]
        w = walk[np.unique(ln)]
        i, x, y, ux, uy = along(w, 1.25, .4)
        r = rects(x, y, ux, uy, np.full(len(x), .3), np.full(len(x), 1.35))
        q, _ = STRtree(roads).query(shapely.points(x, y), predicate="within")
        F.add(r[np.unique(q)], C["marking"], "marking", L0)


# ---------------------------------------------------------------- Overture

def overture(F, zone):
    ov = WORK / "ov"
    inside = lambda g: shapely.contains(zone, shapely.point_on_surface(g))
    shapely.prepare(zone)

    # Occupation du sol
    d, g = read(ov / "land_use.parquet", ["subtype", "class", "surface"])
    poly = np.isin(shapely.get_type_id(g), [3, 6])
    g, sub, cls, surf = valid(g[poly]), d["subtype"][poly], d["class"][poly], d["surface"][poly].astype(str)
    a, ins = shapely.area(g), inside(g)
    green = by_area(a, 0, 150, 1200, 6000)

    def put(m, c, p, lods, tag=C):
        F.add(g[m], tag[c], p, lods[m] if isinstance(lods, np.ndarray) else lods)
    is_ = lambda *k: np.isin(cls, k)
    parks = is_("park", "nature_reserve", "protected_landscape_seascape", "national_park", "strict_nature_reserve", "village_green",
                "recreation_ground", "natural_monument", "dog_park", "marina", "camp_site") & ~(is_("marina"))
    put(parks, "park", "park", green)
    put(is_("golf_course", "driving_range"), "park", P["park"] + 1, green)
    put(is_("fairway", "tee", "green"), "pitch", "detail", by_area(a, 0, 400, 3000, 1e9))
    put(is_("bunker"), "sand", P["detail"] + 1, by_area(a, 0, 200, 1e9, 1e9))
    put(is_("water_hazard", "lateral_water_hazard"), "water", "water", 0)
    put(is_("cemetery", "grave_yard"), "cemetery", P["park"] + 2, green)
    put(is_("grass", "meadow", "flowerbed", "garden", "allotments", "orchard", "vineyard"), "grass", "grass", by_area(a, 12, 250, 2500, 15000))
    paved = np.char.find(surf.astype(str), "paved") >= 0
    sandy = np.char.find(surf.astype(str), "sand") >= 0
    pit = is_("pitch", "track")
    put(pit & ~sandy, "pitch", "pitch", by_area(a, 0, 300, 4000, 1e9))
    put(pit & sandy, "sand", "pitch", by_area(a, 0, 300, 1e9, 1e9))
    put(is_("playground"), "path", "play", by_area(a, 20, 300, 1e9, 1e9))
    put(is_("pedestrian", "plaza"), "plaza", "plaza", by_area(a, 0, 150, 1500, 1e9))
    put(is_("quarry", "landfill"), "sand", "quarry", by_area(a, 0, 0, 0, 0))
    put(is_("railway"), "rail", "tint", by_area(a, 0, 0, 2000, 10000))
    put(is_("commercial", "retail"), "commercial", "tint", by_area(a, 0, 300, 3000, 20000))
    put(is_("industrial", "works", "brownfield", "construction"), "industrial", P["tint"] - 1, by_area(a, 0, 300, 3000, 20000))
    put(is_("farmland") & ~ins, "grass", P["ctx"] + 1, by_area(a, 0, 5000, 20000, 60000))
    greens = g[parks | is_("golf_course", "cemetery")]

    # Couvert naturel
    d, g = read(ov / "land.parquet", ["subtype", "class"], lambda t: pc.invert(_in(t, "class", ["tree", "tree_row"])))
    poly = np.isin(shapely.get_type_id(g), [3, 6])
    g, sub, cls = valid(g[poly]), d["subtype"][poly], d["class"][poly]
    a, ins = shapely.area(g), inside(g)
    put(np.isin(sub, ["forest"]), "wood", "wood", by_area(a, 0, 400, 3000, 20000))
    put(is_("scrub", "shrub", "shrubbery", "heath", "grassland", "grass", "meadow"), "grass", "grass", by_area(a, 12, 400, 3000, 20000))
    put(is_("wetland"), "wetland", P["wood"] + 1, by_area(a, 0, 400, 3000, 20000))
    put(is_("beach", "sand", "shingle"), "sand", "detail", by_area(a, 0, 200, 3000, 1e9))

    # Eau
    d, g = read(ov / "water.parquet", ["subtype", "class", "level", "source_tags", "is_intermittent"])
    cls, tid = d["class"], shapely.get_type_id(g)
    under = np.array([(l is not None and l < 0) or any(k == "tunnel" for k, _ in (t or [])) for l, t in zip(d["level"], d["source_tags"])])
    skip = is_("cape", "bay", "strait", "shoal", "fairway", "spring", "wastewater") | under | (d["is_intermittent"] == True)  # noqa: E712
    poly = np.isin(tid, [3, 6]) & ~skip
    w, wc = valid(g[poly]), cls[poly]
    a = shapely.area(w)
    river = np.isin(wc, ["river", "lake", "water", "reservoir"]) & (a > 2e5)
    canal = (wc == "canal") & ~river
    river |= (wc == "canal") & (a > 5e6)
    canal &= ~river
    code = np.where(river, RIVER, np.where(canal, CANAL, 0)) + C["water"]
    shut = ~river & ~canal
    lv = levels(w[shut])
    code[shut] = C["water"] + 32 * (10 + np.round((lv + 100) * 20).astype(int))
    pool = wc == "swimming_pool"
    F.add(w, code, np.where(pool, P["pool"], P["water"]), by_area(a, 0, np.where(pool, 1e9, 200), 2500, 15000))
    fields(w[river], w[canal])
    big = w[~pool]
    thin = np.isin(tid, [1, 5]) & ~skip & is_("river", "stream", "canal")
    line = shapely.difference(shapely.simplify(g[thin], .4), shapely.union_all(big[a[~pool] > 2e4]))
    wide = np.where(cls[thin] == "stream", 1.2, 2.5)
    line = shapely.buffer(line, wide, quad_segs=2)
    F.add(line, C["water"], P["water"] - 1, np.where(cls[thin] == "stream", L0 | L1, L0 | L1 | L2))

    # Équipements : stationnement, quais, aéroports
    d, g = read(ov / "infrastructure.parquet", ["class", "source_tags"], lambda t: _in(
        t, "class", ["parking", "pier", "quay", "runway", "taxiway", "taxilane", "apron", "helipad", "breakwater", "crossing"]))
    cls, tid = d["class"], shapely.get_type_id(g)
    tags = [dict(t or []) for t in d["source_tags"]]
    poly = np.isin(tid, [3, 6])
    g[poly] = valid(g[poly])
    a = shapely.area(g)
    surface = np.array([t.get("parking", "surface") in ("surface", "street_side", "lane") for t in tags])
    put(is_("parking") & poly & surface, "parking", "parking", by_area(a, 40, 500, 6000, 1e9))
    put(is_("apron", "helipad") & poly, "runway", "apron", by_area(a, 0, 0, 1000, 5000))
    for k, w_ in (("runway", 30), ("taxiway", 11.5), ("taxilane", 9)):
        m = is_(k)
        gg = np.where(poly[m], g[m], shapely.buffer(g[m], np.where(poly[m], 0, w_), cap_style="flat", join_style="round"))
        F.add(gg, C["runway"], "runway", L0 | L1 | L2 | (0 if k == "taxilane" else L3))
    # Quais : un ouvrage étroit ou bas flotte au niveau de l'eau, un môle large suit le terrain
    m = is_("pier", "quay", "breakwater") & (tid > 0)
    pg, wide = np.where(poly[m], g[m], shapely.buffer(g[m], np.where(poly[m], 0, 1.2), cap_style="flat")), poly[m] & (a[m] > 1500)
    big = shapely.union_all(w[~pool & (shapely.area(w) > 2e4)])
    shapely.prepare(big)
    wet = shapely.intersects(pg, big)
    top = np.full(len(pg), -1e3)
    top[wet & wide] = levels(pg[wet & wide], 60)
    f = np.load(OUT / "champs.npz")["river"]
    x, y = shapely.get_x(shapely.centroid(pg)), shapely.get_y(shapely.centroid(pg))
    lake = f[np.clip(((y - EXTENT[1]) // FIELD).astype(int), 0, f.shape[0] - 1), np.clip(((x - EXTENT[0]) // FIELD).astype(int), 0, f.shape[1] - 1)]
    floats = wet & ~(top > lake + 1.0)
    F.add(pg, C["plaza"] + np.where(floats, PIER, 0), "pier", np.where(wide, L0 | L1 | L2, L0 | L1))
    marked = np.array([t.get("crossing:markings", "no") not in ("no",) or t.get("crossing") == "marked" for t in tags])
    crossings = g[is_("crossing") & (tid == 0) & marked]
    return greens, crossings


def _in(t, col, values):
    return pc.is_in(t[col], value_set=pa.array(values))


def segments(F, zone, greens):
    """Rues d'Overture : contexte, niveaux éloignés, voies privées, sentiers, voies ferrées. Renvoie les axes utiles à la suite."""
    d, g = read(WORK / "ov" / "segment.parquet", ["subtype", "class", "subclass", "road_flags", "rail_flags"])
    line = shapely.get_type_id(g) == 1
    d, g = {k: v[line] for k, v in d.items()}, g[line]
    cls, subc = d["class"], d["subclass"]
    inside = shapely.contains(zone, shapely.line_interpolate_point(g, .5, normalized=True))
    dead = np.array([bool(f & {"is_under_construction", "is_abandoned", "is_disused", "is_indoor"}) for f in flags(d["road_flags"])])
    road = np.isin(cls, list(ROAD_CLASS)) & ~dead & (d["subtype"] == "road")
    gone = {"is_bridge", "is_tunnel", "is_covered", "is_indoor"}

    # Axes : le LOD 3 garde les ponts (la couche structures s'arrête au LOD 2)
    r = np.flatnonzero(road)
    low, i = cut_flagged(g[r], d["road_flags"][r], gone)
    low_cls, low_in = cls[r][i], inside[r][i]
    link = (subc[r][i] == "link")
    far, i3 = cut_flagged(g[r], d["road_flags"][r], {"is_tunnel"})
    far_cls, far_link = cls[r][i3], subc[r][i3] == "link"
    width = lambda c, k, lk: np.array([WIDTH[x][k] for x in c]) * np.where(lk, .65, 1)
    cc = np.array([C[ROAD_CLASS[x]] for x in low_cls])
    pr = np.array([P["road"] - 6 + (RANK[x] * 6) // 8 for x in low_cls])
    F.add(shapely.buffer(shapely.simplify(low[~low_in], .3), width(low_cls, 0, link)[~low_in] / 2, quad_segs=3), cc[~low_in], pr[~low_in], L0 | L1)
    far_axes = []  # épaissis et refermés par bloc : voir chunk()
    minor = np.isin(low_cls, ["residential", "unclassified", "living_street"])
    m = low_in | ~minor
    far_axes.append((shapely.simplify(low[m], 1.0), width(low_cls, 1, link)[m] / 2, cc[m], pr[m], L2))
    m = np.isin(far_cls, ["motorway", "trunk", "primary", "secondary", "tertiary"])
    cc3 = np.array([C[ROAD_CLASS[x]] for x in far_cls])
    pr3 = np.array([P["road"] - 6 + (RANK[x] * 6) // 8 for x in far_cls])
    far_axes.append((shapely.simplify(far[m], 4.0), width(far_cls, 2, far_link)[m] / 2, cc3[m], pr3[m], L3))

    # Voies privées, allées de stationnement, entrées
    s = (cls == "service") & ~dead
    s, i = cut_flagged(g[s], d["road_flags"][s], gone), np.flatnonzero(s)
    g_s, i = s[0], i[s[1]]
    sc, ln = subc[i], shapely.length(g_s)
    ax = shapely.simplify(g_s, .25)
    m = (sc == "parking_aisle")
    F.add(shapely.buffer(ax[m], 5.5, cap_style="square"), C["parking"], "parking", L0 | L1)
    F.add(shapely.buffer(ax[m], 2.8), C["service"], P["service"] - 1, L0)
    m = (sc == "driveway") & (ln > 14)
    F.add(shapely.buffer(ax[m], 1.6, cap_style="flat"), C["service"], P["service"] - 1, L0)
    m = np.array([x is None or x == "alley" for x in sc])
    F.add(shapely.buffer(ax[m], 2.8, quad_segs=3), C["service"], "service", np.where(ln[m] > 60, L0 | L1, L0))
    q, _ = STRtree(greens).query(shapely.line_interpolate_point(ax[m], .5, normalized=True), predicate="within")
    q = np.unique(q)
    q = q[ln[m][q] > 180]
    F.add(shapely.buffer(shapely.simplify(ax[m][q], 1.5), 2.8, quad_segs=1), C["service"], "service", L2)

    # Sentiers et pistes. Dans la verdure ils sont beiges, ailleurs de la teinte des trottoirs
    foot = np.isin(cls, ["footway", "path", "pedestrian", "steps", "track", "bridleway"]) & ~np.isin(subc, ["sidewalk", "crosswalk"])
    foot &= ~(np.isin(cls, ["path", "track", "bridleway"]) & ~inside) & ~dead
    k = np.flatnonzero(foot)
    f, i = cut_flagged(g[k], d["road_flags"][k], gone)
    i = k[i]
    f = shapely.simplify(f, .3)
    q, _ = STRtree(greens).query(shapely.line_interpolate_point(f, .5, normalized=True), predicate="within")
    ing = np.zeros(len(f), bool)
    ing[q] = True
    ped = cls[i] == "pedestrian"
    ax_f, ln_f = f, shapely.length(f)
    f = shapely.buffer(f, np.where(ped, 3.5, np.where(ing, 1.5, 1.1)), quad_segs=2)
    F.add(f, np.where(ing, C["path"], np.where(ped, C["plaza"], C["sidewalk"])), "path", np.where(ing | ped, L0 | L1, L0))
    # Au loin, seuls les grands chemins des parcs restent
    m = ing & (ln_f > 260)
    F.add(shapely.buffer(shapely.simplify(ax_f[m], 1.5), 2.2, quad_segs=1), C["path"], "path", L2)
    k = np.flatnonzero((cls == "cycleway") & (subc != "cycle_crossing") & ~dead)
    f, i = cut_flagged(g[k], d["road_flags"][k], gone)
    F.add(shapely.buffer(shapely.simplify(f, .3), 1.6, quad_segs=2), C["cycleway"], "cycleway", L0 | L1)

    # Voies ferrées : lit de ballast, les faisceaux de voies se referment par bloc
    k = np.flatnonzero((d["subtype"] == "rail") & np.isin(cls, ["standard_gauge", "light_rail", "unknown"]))
    ok = [not (x & {"is_abandoned", "is_disused", "is_under_construction"}) for x in flags(d["rail_flags"][k])]
    k = k[ok]
    f, i = cut_flagged(g[k], d["rail_flags"][k], gone)
    f = shapely.simplify(f, .3)
    for w, lod in ((2.4, L0 | L1), (4, L2), (6, L3)):
        far_axes.append((f if lod != L3 else shapely.simplify(f, 3), np.full(len(f), w), np.full(len(f), C["rail"]), np.full(len(f), P["rail"]), lod))
    seg = {"g": low[low_in], "cls": low_cls[low_in], "link": link[low_in], "service": g_s,
           "bridge": only_flagged(g[r][inside[r]], d["road_flags"][r][inside[r]], {"is_bridge"})}
    k = np.flatnonzero((subc == "crosswalk") & inside)
    return seg, g[k], far_axes


# ---------------------------------------------------------------- Altitude des plans d'eau

def levels(polys, centile=25):
    """Altitude représentative d'un polygone : centile du MNT à l'intérieur (25e pour un plan d'eau)."""
    d = DTM()
    out = np.empty(len(polys))
    for i, p in enumerate(polys):
        x0, y0, x1, y1 = p.bounds
        s = max(1.0, max(x1 - x0, y1 - y0) / 16)
        x, y = (v.ravel() for v in np.meshgrid(np.arange(x0 + s / 2, x1, s), np.arange(y0 + s / 2, y1, s)))
        m = shapely.contains_xy(p, x, y)
        if not m.any():
            q = p.representative_point()
            x, y, m = np.array([q.x]), np.array([q.y]), np.array([True])
        out[i] = np.percentile(d.sample(x[m], y[m]), centile)
    return out


FIELD = 20


def fields(river, canal):
    """Niveau lissé du fleuve et des canaux, prolongé au-delà des rives : champs.npz, pas de 20 m, ligne 0 au sud."""
    from rasterio.features import rasterize
    from rasterio.transform import from_origin
    from scipy import ndimage as nd
    x0, y0, x1, y1 = EXTENT
    w, h = (x1 - x0) // FIELD, (y1 - y0) // FIELD
    xs, ys = np.arange(x0, x1, FIELD) + FIELD / 2, np.arange(y0, y1, FIELD) + FIELD / 2
    dtm, z = DTM(), np.empty((h, w), "f4")
    for r in range(0, h, 200):
        z[r:r + 200] = dtm.sample(*np.meshgrid(xs, ys[r:r + 200]))
    out = {}
    for name, polys, sigma in (("river", river, 7), ("canal", canal, 4)):
        m = rasterize([(p, 1) for p in polys], (h, w), transform=from_origin(x0, y1, FIELD, FIELD), all_touched=name == "canal")[::-1] > 0
        # Les pixels de rive contiennent de la berge : minimum local, puis moyenne pondérée vers le large
        low = nd.minimum_filter(np.where(m, z, 1e3), 5)
        v = np.where(m, np.minimum(z, low + .3), 0)
        k = np.where(m, np.where(nd.binary_erosion(m, iterations=2), 1, .05), 0)
        a, b = nd.gaussian_filter(v * k, sigma, truncate=3), nd.gaussian_filter(k, sigma, truncate=3)
        f = np.where(m, a / np.maximum(b, 1e-9), 0)
        i = nd.distance_transform_edt(~m, return_distances=False, return_indices=True)
        out[name] = f[tuple(i)].astype("f4")
    np.savez(OUT / "champs.npz", **out)


# ---------------------------------------------------------------- Rangement par bloc

def thicken(axes, box):
    """Axes épaissis et réunis par classe, avec fermeture des petits vides (terre-pleins, faisceaux ferroviaires)."""
    out = []
    for g, r, code, prio, lod in axes:
        m = shapely.intersects(g, box)
        if not m.any():
            continue
        close = {L2: 3.0, L3: 9.0}.get(lod, 1.6)
        b = shapely.buffer(g[m], r[m] + close, quad_segs=3)
        for c, p in sorted(set(zip(code[m].tolist(), prio[m].tolist()))):
            k = (code[m] == c) & (prio[m] == p)
            u = shapely.buffer(shapely.union_all(b[k]), -close, quad_segs=2)
            out.append((u, c, p, lod))
    return out


def run():
    (OUT / "blocs").mkdir(parents=True, exist_ok=True)
    zone = agglomeration()
    F = Features()
    greens, crossings = overture(F, zone)
    trim()
    import resource
    mo = lambda: f"{resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024:.0f} Mo"  # noqa: E731
    print("overture", mo(), sum(map(len, F.g)), flush=True)
    seg, walk, axes = segments(F, zone, greens)
    trim()
    print("axes", mo(), sum(map(len, F.g)), flush=True)
    lanes, roads = city(F, seg, zone)
    print("ville", mo(), sum(map(len, F.g)), flush=True)
    markings(F, seg, lanes, roads, walk, crossings)
    g, code, prio, lods = F.arrays()
    print("entités", mo(), len(g), flush=True)
    tree, todo = STRtree(g), {}
    x0, y0, x1, y1 = EXTENT
    for ty in range(y0 // SIZE, y1 // SIZE):
        for tx in range(x0 // SIZE, x1 // SIZE):
            b = (tx * SIZE - MARGIN, ty * SIZE - MARGIN, (tx + 1) * SIZE + MARGIN, (ty + 1) * SIZE + MARGIN)
            box = shapely.box(*b)
            i = np.sort(tree.query(box, predicate="intersects"))
            gg = g[i].copy()
            big = shapely.get_num_coordinates(gg) > 400
            gg[big] = only_polygons(shapely.intersection(gg[big], box))
            extra = thicken(axes, shapely.box(b[0] - 60, b[1] - 60, b[2] + 60, b[3] + 60))
            e = np.array([x[0] for x in extra], dtype=object) if extra else np.empty(0, object)
            data = {
                "wkb": shapely.to_wkb(np.concatenate([gg, e])),
                "code": np.concatenate([code[i], [x[1] for x in extra]]).astype("i4"),
                "prio": np.concatenate([prio[i], [x[2] for x in extra]]).astype("u1"),
                "lods": np.concatenate([lods[i], [x[3] for x in extra]]).astype("u1"),
                "agglo": shapely.to_wkb(shapely.intersection(zone, box)),
            }
            f = OUT / "blocs" / f"{tx}_{ty}.pkl"
            hit = touched(f, data, tx, ty)
            if hit is not None and not any(hit):
                continue  # bloc inchangé : sa date reste, les reliefs gardés par structures aussi
            todo[f.stem] = hit
            tmp = f.with_suffix(".tmp")
            with open(tmp, "wb") as h:
                pickle.dump(data, h)
            tmp.replace(f)
    old = load_todo()  # une mise à jour précédente peut être restée inachevée
    for k, v in old.items():
        w = todo.get(k, v)
        todo[k] = v and w and [sorted({*a, *b}) for a, b in zip(v, w)]
    save_todo(todo)
    (OUT / "pret").write_text("ok", "utf8")
    print(f"{len(todo)} blocs changés, tuiles à refaire par LOD : {[sum(len(v[k]) for v in todo.values() if v) for k in range(4)]}", flush=True)


# ---------------------------------------------------------------- Mise à jour partielle

def load_todo():
    """Tuiles à refaire par bloc : {bloc: [clés LOD 0, LOD 1, LOD 2, LOD 3]}, ou None pour un bloc entier."""
    f = OUT / "a_refaire.json"
    return json.loads(f.read_text("utf8")) if f.exists() else {}


def save_todo(d):
    (OUT / "a_refaire.json").write_text(json.dumps(d), "utf8")


def touched(f, new, tx, ty, margin=40):
    """Tuiles d'un bloc touchées par les entités ajoutées ou retirées. Marge : portée du lissage du relief sous les chaussées."""
    if not f.exists():
        return None
    with open(f, "rb") as h:
        old = pickle.load(h)
    if old["agglo"] != new["agglo"]:
        return None
    a, b = (Counter(zip(d["wkb"].tolist(), d["code"].tolist(), d["prio"].tolist(), d["lods"].tolist())) for d in (old, new))
    d = [*(a - b), *(b - a)]
    out = [[] for _ in SIZES]
    if d:
        g, lods = shapely.from_wkb([x[0] for x in d]), np.array([x[3] for x in d])
        for lod, s in enumerate(SIZES):
            q, k = g[(lods >> lod) & 1 > 0], SIZE // s
            if len(q):
                x, y = (v.ravel() for v in np.meshgrid(np.arange(tx * k, (tx + 1) * k), np.arange(ty * k, (ty + 1) * k)))
                i = STRtree(q).query(shapely.box(x * s - margin, y * s - margin, (x + 1) * s + margin, (y + 1) * s + margin), predicate="intersects")[0]
                out[lod] = [f"{x[j]}_{y[j]}" for j in np.unique(i)]
    return out
