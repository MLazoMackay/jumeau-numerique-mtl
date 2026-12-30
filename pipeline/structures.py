"""Ouvrages : ponts, viaducs, passerelles, voies surélevées du REM, et rails. Tuiles `structures`, LOD 0 à 2, même format que `ground`.

  python -m pipeline.structures [--bbox lx0,ly0,lx1,ly1] [--workers 2] [--etapes nappes,maillage,tuiles]

Étapes (chacune reprend là où elle s'était arrêtée ; --refaire efface le cache de la zone) :
  nappes    polygones de tablier (Ville, puis Overture ailleurs, puis ceux que seul le MNS montre) réunis en nappes continues :
            $MTL_WORK/structures/nappes.pkl
  maillage  altitude de chaque nappe (MNS LiDAR lissé, raccordé au sol aux culées) puis maillage : structures/mailles/<n>.npz
  tuiles    public/data/structures/{0,1,2}/*.bin et manifest.json

Préalables : pipeline.rails, pipeline.ground (blocs : relief du sol dessiné), $MTL_WORK/ville/voirie.parquet, ov/*.parquet.
Les ponts livrés en modèles ($MTL_WORK/maquette/ponts.json) sont sautés ; pipeline.landmarks passe donc avant.
"""
import argparse
import json
import os
import pickle
import time
from concurrent.futures import ProcessPoolExecutor

import numpy as np
import pyarrow.compute as pc
import pyarrow.parquet as pq
import shapely
import shapely.ops
from scipy import sparse
from scipy.sparse.linalg import splu
from shapely import STRtree

from .common.dtm import DTM, RES
from .common.geo import EXTENT, agglomeration, crs_to_local, geoms_lonlat_to_local
from .common.tiles import CLASSES, DATA, SIZES, WORK, unpack, write_manifest, write_tile
from .rails import DSM, ranges, surface

C = CLASSES["ground"]
OUT = WORK / "structures"
SHEETS, MESHES = OUT / "nappes.pkl", OUT / "mailles"

# Classe de sol et largeur (m) par défaut des segments Overture
ROAD = {"motorway": ("motorway", 13), "trunk": ("motorway", 12), "primary": ("arterial", 12), "secondary": ("arterial", 11),
        "tertiary": ("street", 10), "residential": ("street", 9), "unclassified": ("street", 9), "living_street": ("street", 8),
        "service": ("service", 5), "track": ("service", 4), "pedestrian": ("sidewalk", 5), "footway": ("sidewalk", 3.2),
        "steps": ("sidewalk", 2.6), "path": ("path", 3.2), "bridleway": ("path", 3), "cycleway": ("cycleway", 3.8)}
PAINT = [C[k] for k in ("rail", "motorway", "arterial", "street", "service", "cycleway", "sidewalk", "path", "grass", "structure")]
ROADS = [C[k] for k in ("motorway", "arterial", "street")]
# Par nature d'ouvrage : épaisseur du tablier, parapet, retrait de la poutre, portée entre piles (m)
KIND = {"route": (1.7, .9, 1.5, 32), "pieton": (.7, 1.1, .5, 24), "rail": (1.6, .35, .7, 20), "rem": (2.4, 1.0, 2.3, 36)}
TOL, STEP = (.6, 1.6, 4.5), (14.0, 30.0, 70.0)
LIFT = (.06, .2, .5)  # au-dessus du sol dessiné, dont la triangulation est elle-même tolérante


# ------------------------------------------------------------------------------------------------------------- sources

def union(g):
    return shapely.union_all(np.asarray(g, dtype=object), grid_size=.01) if len(g) else shapely.Polygon()


def parts(g):
    p = shapely.get_parts(g)
    return p[shapely.get_type_id(p) == 3]


def clean(g, r):
    """Ouverture morphologique : retire lamelles et filaments plus minces que 2r."""
    return shapely.buffer(shapely.buffer(g, -r, join_style="mitre"), r, join_style="mitre")


def excluded():
    """Emprises des ponts livrés en modèles. Accepte GeoJSON ou {nom: [[x, y], ...]}, en mètres locaux ou en degrés."""
    f = WORK / "maquette" / "ponts.json"
    if not f.exists():
        return shapely.Polygon()
    out = []

    def walk(v):
        if isinstance(v, dict):
            if "coordinates" in v and "type" in v:
                out.append(shapely.from_geojson(json.dumps(v)))
            else:
                [walk(x) for x in v.values()]
        elif isinstance(v, list) and len(v) > 2 and all(isinstance(p, list) and len(p) >= 2 and isinstance(p[0], (int, float)) for p in v):
            out.append(shapely.Polygon([p[:2] for p in v]))
        elif isinstance(v, list):
            [walk(x) for x in v]

    walk(json.loads(f.read_text("utf8")))
    g = shapely.make_valid(np.array([x for x in out if shapely.get_type_id(x) in (3, 6)], dtype=object))
    if len(g) and np.abs(shapely.total_bounds(g)).max() < 180:
        g = geoms_lonlat_to_local(g)
    return shapely.union_all(g)


def bridge_segments():
    """Portions de segments routiers et ferroviaires signalées « pont » : (ligne, classe, niveau, ferroviaire)."""
    t = pq.read_table(WORK / "ov" / "segment.parquet", columns=["subtype", "class", "road_flags", "rail_flags", "level_rules", "geometry"],
                      filters=pc.field("subtype").isin(["road", "rail"])).to_pandas()
    rail = (t.subtype == "rail").values
    fl = np.where(rail, t.rail_flags.values, t.road_flags.values)
    keep = np.array([f is not None and any("is_bridge" in r["values"] for r in f) for f in fl])
    keep &= np.where(rail, t["class"].isin(["standard_gauge", "unknown"]), t["class"].isin(list(ROAD)))
    keep &= np.array([f is None or not any({"is_abandoned", "is_disused", "is_under_construction"} & set(r["values"]) for r in f) or not r_ for f, r_ in zip(fl, rail)])
    t, fl, rail = t[keep], fl[keep], rail[keep]
    g = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.values))
    out = []
    for line, c, f, lv, r in zip(g, t["class"], fl, t.level_rules, rail):
        L = line.length
        levels = ranges(lv, "value", L)
        spans = sorted((a, b) for v, a, b in ranges(f, "values", L) if "is_bridge" in v)
        merged = []
        for a, b in spans:
            if merged and a <= merged[-1][1] + .1:
                merged[-1][1] = max(b, merged[-1][1])
            else:
                merged.append([a, b])
        for a, b in merged:
            m = (a + b) / 2
            v = [x for x, p, q in levels if p <= m <= q]
            s = shapely.ops.substring(line, a, b)
            if s.length > 2:
                out.append((s, c, max(1, v[0]) if v else 1, r))
    return out


def city_surfaces(roads, positions="123", near=None):
    """Actifs de voirie de la Ville, par position (1 à 3 : ponts et viaducs ; 5 et 6 : sol) : (polygone, classe, niveau, bordure)."""
    cols = ["ACTIF_VOIRIE", "CATEGORIECHAUSSEE_REF", "CATEGORIETROTTOIR_REF", "POSITION_REF", "MATERIAUILOT_REF", "UTILISATION_REF", "geometry"]
    t = pq.read_table(WORK / "ville" / "voirie.parquet", columns=cols).to_pandas()
    pos = t.POSITION_REF.str.extract(r"\((\d)\)")[0]
    t = t[pos.isin(list(positions))].fillna("")
    g = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.values))
    if near is not None:
        k = np.unique(STRtree(g).query(near, predicate="dwithin", distance=.4)[1])
        t, g = t.iloc[k], g[k]
    t, g = t.reset_index(drop=True), shapely.make_valid(g)
    cat, curb = t.CATEGORIECHAUSSEE_REF.values, t.CATEGORIETROTTOIR_REF.str.startswith("Bordure").values
    lane = t.ACTIF_VOIRIE.isin(["VOI_CHAUSSEE_S_C22", "VOI_INTERSECTION_S_N12"]).values
    lines = np.array([r[0] for r in roads if not r[3] and ROAD[r[1]][1] >= 8], dtype=object)
    info = [(ROAD[r[1]][0], r[2]) for r in roads if not r[3] and ROAD[r[1]][1] >= 8]
    q, k = STRtree(lines).query(g, predicate="intersects")
    n = shapely.length(shapely.intersection(g[q], lines[k]))
    best = {}
    for i, j, l in zip(q, k, n):
        if l > best.get(i, (0,))[0]:
            best[i] = (l, *info[j])
    code = np.full(len(g), C["structure"])
    for i in range(len(g)):
        if lane[i]:
            code[i] = C["motorway"] if cat[i].startswith(("Autoroute", "Bretelle")) else C[best[i][1]] if i in best else C["street"]
        elif t.CATEGORIETROTTOIR_REF[i].startswith("Trottoir"):
            code[i] = C["sidewalk"]
        elif t.MATERIAUILOT_REF[i] in ("Gazon", "Aménagement paysager") and g[i].area > 60:
            code[i] = C["grass"]
        if t.UTILISATION_REF[i] == "Voie cyclable":
            code[i] = C["cycleway"]
    lvl = np.array([best[i][2] if i in best else 1 for i in range(len(g))], float) - (t.POSITION_REF.str.contains(r"\(3\)").values) * 1.5
    return g, code, lvl, curb


def rem_decks():
    """Tablier du REM : ruban d'environ 9 m autour des deux voies surélevées."""
    t = pq.read_table(WORK / "rail_lines.parquet", columns=["mode", "level", "geometry"], filters=[("mode", "=", "rem"), ("level", "=", 1)]).to_pandas()
    lines = shapely.from_wkb(t.geometry.values)
    u = shapely.union_all(shapely.buffer(shapely.force_2d(lines), 2.6, cap_style="flat", quad_segs=4))
    return lines, clean(shapely.buffer(shapely.buffer(u, 1.7, join_style="mitre"), -1.7, join_style="mitre"), .5)


def features():
    """Liste de dicts {g, cls, lvl, kind, src, curb} sans recouvrement à l'intérieur d'un même niveau."""
    out = []
    # grp : pièces d'un même tablier, toujours réunies
    add = lambda g, cls, lvl, kind, src, curb=False, grp=-1: out.extend(dict(g=p, cls=int(cls), lvl=float(lvl), kind=kind, src=src, curb=curb, grp=grp) for p in parts(g) if p.area > .5)
    gone = excluded()
    shapely.prepare(gone)
    segs = bridge_segments()
    g, code, lvl, curb = city_surfaces(segs)
    segs = [(q, *s[1:]) for s in segs for q in shapely.get_parts(shapely.difference(s[0], gone) if shapely.intersects(gone, s[0]) else s[0]) if q.length > 2]
    for i in range(len(g)):
        if shapely.intersects(gone, g[i]):  # le tablier s'arrête là où commence le modèle
            rest = shapely.difference(g[i], gone)
            g[i] = rest if curb[i] and rest.area > .3 * g[i].area else clean(rest, 1.0)
        add(g[i], code[i], lvl[i], "route", "ville", bool(curb[i]))
    city = union(g)
    # Emprises de ponts d'Overture, là où la Ville n'en a pas
    t = pq.read_table(WORK / "ov" / "infrastructure.parquet", columns=["class", "level", "names", "geometry"], filters=[("subtype", "=", "bridge")]).to_pandas()
    b = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.values))
    k = np.isin(shapely.get_type_id(b), (3, 6)) & t["class"].isin(["bridge", "viaduct", "trestle", "covered", "movable"]).values & (shapely.area(b) > 40)
    b, t = shapely.make_valid(b[k]), t[k].reset_index(drop=True)
    o = np.argsort(shapely.area(b), kind="stable")
    b, blev = b[o], t.level.fillna(1).clip(lower=1).values[o]
    keep = np.ones(len(b), bool)
    tree = STRtree(b)
    for i in range(len(b)):  # contours en double : le plus petit suffit
        for j in tree.query(b[i], predicate="intersects"):
            if j > i and keep[i] and b[j].area < 1.7 * b[i].area and b[j].intersection(b[i]).area > .85 * b[i].area:
                keep[j] = False
    b, blev = b[keep], blev[keep]
    rem, deck = rem_decks()
    inside = shapely.area(shapely.intersection(b, deck))
    own = inside > .45 * shapely.area(b)          # contour d'un viaduc du REM : notre ruban le remplace
    host = ~own & (inside > 1500)                 # grand pont qui porte aussi le REM (Champlain)
    deck = shapely.difference(deck, union([city, *b[host], gone]))
    add(clean(deck, .6), C["structure"], 3, "rem", "rem")
    b, blev, host = b[~own], blev[~own], host[~own]
    lines = np.array([s[0] for s in segs], dtype=object)
    wide = np.array([5.2 if s[3] else ROAD[s[1]][1] for s in segs], float)
    cls = np.array([C["rail"] if s[3] else C[ROAD[s[1]][0]] for s in segs])
    lev = np.array([s[2] for s in segs], float)
    foot = np.isin(cls, [C["sidewalk"], C["path"], C["cycleway"]])
    tree = STRtree(lines)
    ctree = STRtree(g)
    for i, p in enumerate(b):
        near = ctree.query(p, predicate="intersects")
        rest = p
        if len(near):
            rest = clean(shapely.difference(p, shapely.buffer(union(g[near]), .4)), 1.6)
            if rest.area < max(120, .04 * p.area):
                continue
        if shapely.intersects(gone, rest):
            rest = clean(shapely.difference(rest, gone), 2.0)
        k = tree.query(p, predicate="intersects")
        k = k[np.isclose(lev[k], blev[i]) | (len(k) < 3)]
        kind = "route" if (~foot[k] & (cls[k] != C["rail"])).any() else "rail" if (cls[k] == C["rail"]).any() or host[i] else "pieton" if len(k) else "route"
        done = shapely.Polygon()
        for c in PAINT[:-1]:
            m = k[cls[k] == c]
            band = [shapely.buffer(lines[m], wide[m] / 2, cap_style="square", quad_segs=4)] if len(m) else []
            if c == C["rail"] and host[i]:
                band.append(shapely.buffer(shapely.force_2d(rem), 2.0, cap_style="flat"))
            if band:
                a = clean(shapely.difference(shapely.intersection(union(np.concatenate(band)), rest), done), .3)
                add(a, c, blev[i], kind, "overture", grp=i)
                done = union([done, a])
        add(clean(shapely.difference(rest, done), .15), C["structure"], blev[i], kind, "overture", grp=i)
    # Segments sans emprise : ruban de largeur type
    cover = shapely.buffer(union([city, *b]), .6)
    shapely.prepare(cover)
    loose = []
    for s, line in enumerate(lines):
        if shapely.disjoint(cover, line):
            loose.append((s, line))
            continue
        rest = shapely.difference(line, cover)
        if rest.length > .6 * line.length:
            loose.append((s, line))
        else:
            loose.extend((s, p) for p in shapely.get_parts(rest) if p.length > 25)
    idx, ln = np.array([s for s, _ in loose]), np.array([p for _, p in loose], dtype=object)
    for v in np.unique(lev[idx]):
        done = shapely.Polygon()
        for c in PAINT[:-1]:
            m = (lev[idx] == v) & (cls[idx] == c)
            if m.any():
                a = union(shapely.buffer(ln[m], wide[idx[m]] / 2, cap_style="flat", quad_segs=4))
                a = clean(shapely.difference(a, done), .3)
                add(a, c, v, "rail" if c == C["rail"] else "pieton" if c in (C["sidewalk"], C["path"], C["cycleway"]) else "route", "axe")
                done = union([done, a])
    return out


def models():
    """Chaussées et trottoirs des ponts livrés en modèles, tels que dessinés par la couche landmarks, vus de dessus."""
    f = DATA / "landmarks" / "landmarks.json"
    if not f.exists():
        return shapely.Polygon()
    j, out = json.loads(f.read_text("utf8")), []
    want = [j["classes"].index(c) for c in ("chaussee", "marquage", "sentier")]
    for e in j["landmarks"]:
        b = f.parent / f"{e['id']}-0.bin"
        if e["genre"] == "pont" and b.exists():
            m, a = unpack(b.read_bytes())
            p = a["position"] * j["pas"]
            for q in m["parts"]:
                v = np.column_stack([p[q["v0"]:q["v0"] + q["nv"], 0] + q["x"], q["y"] - p[q["v0"]:q["v0"] + q["nv"], 2]])
                t = a["index"][q["i0"]:q["i0"] + q["ni"]].reshape(-1, 3)
                g = shapely.polygons(v[t[np.isin(a["aClass"][q["v0"]:q["v0"] + q["nv"]][t[:, 0]], want)]])
                out.append(shapely.union_all(shapely.buffer(g[shapely.area(g) > .01], .05)))
    return shapely.union_all(out) if out else shapely.Polygon()


def suites(F, dsm, step=3.0, jump=.6):
    """Tabliers que les sources ne signalent pas : le pont s'arrête en l'air, mais la chaussée continue à la même hauteur dans le MNS
    (viaduc réparti entre deux ponts, longue culée au bout d'un modèle). Sans eux, la rue plonge au sol puis remonte.

    Le long des axes principaux d'Overture, on garde les portions hautes (plus de 1,2 m au-dessus du MNT) qui touchent un tablier
    connu et dont les deux bouts se poursuivent sans saut ; une rue qui passe dessous saute en sortant, elle est donc écartée.
    La largeur est celle que montre le MNS. Renvoie des entrées comme features() et les axes [(ligne, classe, niveau, faux)]."""
    from scipy.ndimage import grey_opening, median_filter
    known = np.array([f["g"] for f in F if f["kind"] == "route"], dtype=object)
    given = models()
    zone = shapely.buffer(agglomeration(), 400)
    shapely.prepare(zone)
    t = pq.read_table(WORK / "ov" / "segment.parquet", columns=["class", "subclass", "road_flags", "level_rules", "geometry"],
                      filters=pc.field("class").isin(["motorway", "trunk", "primary", "secondary", "tertiary"])).to_pandas()
    g = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.values))
    every = np.concatenate([known, shapely.get_parts(given)])
    k = np.unique(STRtree(every).query(g, predicate="dwithin", distance=200)[0])
    k = k[shapely.intersects(zone, g[k])]
    g, t = g[k], t.iloc[k].reset_index(drop=True)
    # Échantillons le long de chaque axe
    P, T, own, at, under = [], [], [], [], []
    for i, (line, fl, lv) in enumerate(zip(g, t.road_flags, t.level_rules)):
        L = line.length
        if L < 2 * step:
            continue
        s = np.linspace(0, L, int(np.ceil(L / step)) + 1)
        p = shapely.get_coordinates(shapely.line_interpolate_point(line, s))
        d = np.gradient(p, axis=0)
        u = np.zeros(len(s), bool)
        for v, a, b in ranges(fl, "values", L):
            u |= (s >= a) & (s <= b) & bool({"is_tunnel", "is_under_construction", "is_abandoned"} & set(v))
        for v, a, b in ranges(lv, "value", L):
            u |= (s >= a) & (s <= b) & (v < 0)
        P.append(p), T.append(d / np.maximum(np.hypot(*d.T), 1e-6)[:, None]), own.append(np.full(len(s), i)), at.append(s), under.append(u)
    P, T, own, at, under = map(np.concatenate, (P, T, own, at, under))
    z = surface(dsm, P)
    first = np.flatnonzero(np.r_[True, own[1:] != own[:-1]])
    for a, b in zip(first, np.r_[first[1:], len(own)]):  # portiques et camions : bosses de moins de 15 m
        v = z[a:b]
        if np.isfinite(v).all():
            z[a:b] = np.minimum(v, grey_opening(v, 5, mode="nearest"))
    low = DTM().sample(P[:, 0], P[:, 1])
    deck = np.zeros(len(P), bool)
    deck[STRtree(every).query(shapely.points(P), predicate="dwithin", distance=.3)[0]] = True
    N = np.column_stack([T[:, 1], -T[:, 0]])
    # Largeur : jusqu'où le MNS reste à cette hauteur, de chaque côté
    link = (t.subclass == "link").values[own]
    most = np.where(link, 4.5, np.array([ROAD[c][1] / 2 + .5 for c in t["class"]])[own])
    high = np.flatnonzero(~deck & ~under & (z - low > 1.2))
    off = np.arange(1, 8, .5)
    side = np.zeros((2, len(P)))
    for q, sg in enumerate((-1, 1)):
        v = dsm.sample(*(P[high][:, None] + sg * off[None, :, None] * N[high][:, None]).reshape(-1, 2).T).reshape(-1, len(off))
        fall = ~(v > z[high][:, None] - .8)
        fall = fall[:, :-1] & fall[:, 1:]
        side[q, high] = np.minimum(np.where(fall.any(1), off[fall.argmax(1)] - .5, 99), most[high])
    ok = np.zeros(len(P), bool)
    ok[high] = side[:, high].min(0) >= 1.4
    near = lambda i, j: abs(z[i] - z[j]) < jump
    # Suites d'échantillons hauts, sans saut
    runs = []
    i = 0
    while i < len(P):
        j = i
        while ok[j] and j + 1 < len(P) and ok[j + 1] and own[j + 1] == own[i] and near(j, j + 1):
            j += 1
        if ok[i]:
            # Une bosse du MNT de moins de 15 m ne coupe pas un tablier dont la surface, elle, est continue
            h = runs[-1][1] if runs else -9
            if i - h <= 5 and own[h] == own[i] and not (deck | under)[h + 1:i].any() and all(near(m, m + 1) for m in range(h, i)):
                side[:, h + 1:i] = np.minimum(side[:, h], side[:, i])[:, None]
                runs[-1] = runs[-1][0], j
            else:
                runs.append((i, j))
        i = j + 1
    # Ce qui prolonge chaque bout : un tablier (2), le sol (1), une autre suite, ou un saut (0)
    tips = [q for r in runs for q in r]
    tree = STRtree(shapely.points(P))
    state, pair = np.zeros(len(tips), int), []
    rank = {m: r for r, (a, b) in enumerate(runs) for m in range(a, b + 1)}
    for e, m in enumerate(tips):
        a, b = runs[e // 2]
        out = m - 1 if e % 2 == 0 else m + 1
        if 0 <= out < len(P) and own[out] == own[m]:
            c = [out]
        else:  # bout de segment : la suite est sur un axe voisin, dans le prolongement
            c = [q for q in tree.query(shapely.points(P[m]), predicate="dwithin", distance=1.5 * step) if own[q] != own[m] and abs(T[q] @ T[m]) > .9
                 and (P[q] - P[m]) @ T[m] * (-1 if e % 2 == 0 else 1) > -.5]
        for q in c:
            if near(m, q):
                if deck[q]:
                    state[e] = 2
                elif q in rank:
                    if rank[q] != e // 2:
                        pair.append((e // 2, rank[q])), pair.append((rank[q], e // 2))
                        state[e] = max(state[e], 1)
                elif not under[q]:
                    state[e] = max(state[e], 1)
    state = state.reshape(-1, 2)
    good = (state > 0).all(1)
    held = good & (state == 2).any(1)
    grow = True
    while grow:  # de proche en proche, les suites qui prolongent une suite retenue
        grow = False
        for a, b in pair:
            if good[a] and held[b] and not held[a]:
                held[a] = grow = True
    out, axes, band, cls = [], [], [], []
    for r in np.flatnonzero(held):
        a, b = runs[r]
        line = g[own[a]]
        wl, wr = (median_filter(side[q, a:b + 1], 5, mode="nearest") for q in (0, 1))
        c = np.concatenate([[P[a] - 1.2 * step * T[a]], P[a:b + 1], [P[b] + 1.2 * step * T[b]]])  # jusque dans le tablier voisin
        nn = N[np.r_[a, a:b + 1, b]]
        wl, wr = np.r_[wl[0], wl, wl[-1]][:, None], np.r_[wr[0], wr, wr[-1]][:, None]
        band.append(shapely.make_valid(shapely.Polygon(np.concatenate([c - nn * wl, (c + nn * wr)[::-1]]))))
        cls.append(C[ROAD[t["class"][own[a]]][0]])
        if at[b] - at[a] > 2:
            axes.append((shapely.ops.substring(line, at[a], at[b]), t["class"][own[a]], 1, False))
    if band:
        band, cls = np.array(band, dtype=object), np.array(cls)
        done = union([*shapely.buffer(known[np.unique(STRtree(known).query(band, predicate="intersects")[1])], .02), given])
        for c in np.unique(cls):  # l'autoroute d'abord
            q = shapely.buffer(shapely.buffer(union(band[cls == c]), 1.2, join_style="mitre"), -1.2, join_style="mitre")
            q = [p for p in parts(clean(shapely.difference(q, done), .8)) if p.area > 60 and 2 * p.area / p.length > 4]
            out += [dict(g=p, cls=int(c), lvl=1.0, kind="route", src="axe", curb=False, grp=-1) for p in q]
            done = union([done, *q])
    print(f"{len(out)} tabliers sans drapeau, {sum(o['g'].area for o in out):.0f} m2, {sum(x[0].length for x in axes):.0f} m d'axes", flush=True)
    return out, axes


def group(n, links, cost, conflicts):
    """Composantes connexes, liens les moins chers d'abord, sans jamais réunir une paire en conflit."""
    root, foes, members = np.arange(n), [set() for _ in range(n)], [[i] for i in range(n)]
    for i, j in conflicts:
        foes[i].add(int(j)), foes[j].add(int(i))
    for e in np.argsort(cost, kind="stable"):
        i, j = root[links[e]]
        if i == j or any(root[x] == j for x in foes[i]):
            continue
        if len(members[i]) < len(members[j]):
            i, j = j, i
        root[members[j]] = i
        members[i] += members[j]
        foes[i] |= foes[j]
    return root


def sheets(F, dsm):
    """Réunit les polygones voisins de même altitude. Renvoie des listes d'indices."""
    g = np.array([f["g"] for f in F], dtype=object)
    rem = np.array([f["kind"] == "rem" for f in F])
    a, b = STRtree(g).query(g, predicate="dwithin", distance=.35)
    m = (a < b) & (rem[a] == rem[b])
    a, b = a[m], b[m]
    width = 2 * shapely.area(g) / shapely.length(g)
    slim = width < 1.2  # bordures et parapets
    apart = (shapely.area(shapely.intersection(g[a], g[b])) > 3) & ~slim[a] & ~slim[b]
    over = np.column_stack([a, b])[apart]
    a, b = a[~apart], b[~apart]
    edge = shapely.intersection(shapely.boundary(g[a]), shapely.buffer(g[b], .4, quad_segs=2))
    share = shapely.length(edge)
    ok = share > .5
    a, b, edge, share = a[ok], b[ok], edge[ok], share[ok]
    # Saut d'altitude de part et d'autre de la limite commune
    e, i = shapely.get_parts(edge, return_index=True)
    k = shapely.get_type_id(e) == 1
    e, i = e[k], i[k]
    L = shapely.length(e)
    n = np.clip(np.ceil(L / 3).astype(int), 1, 40)
    j = np.repeat(np.arange(len(e)), n)
    u = (np.arange(n.sum()) - np.repeat(np.cumsum(n) - n, n) + .5) / n[j]
    at = lambda d: shapely.get_coordinates(shapely.line_interpolate_point(e[j], np.clip(u * L[j] + d, 0, L[j])))
    p, t = at(0), at(.4) - at(-.4)
    t /= np.maximum(np.hypot(*t.T), 1e-6)[:, None]
    step = np.full(len(a), 0.0)
    owner = i[j]
    nrm = np.column_stack([-t[:, 1], t[:, 0]])
    side = np.where(shapely.contains_xy(g[a][owner], *(p + nrm * .12).T), 1.0, -1.0)[:, None]
    reach = lambda k: np.minimum(1.6, .5 * width[k][owner])[:, None]  # une bordure étroite se lit en son milieu
    dz = np.abs(dsm.sample(*(p + side * nrm * reach(a)).T) - dsm.sample(*(p - side * nrm * reach(b)).T))
    order = np.argsort(owner, kind="stable")
    cut = np.flatnonzero(np.diff(owner[order])) + 1
    for grp in np.split(order, cut):
        step[owner[grp[0]]] = np.nan_to_num(np.nanmedian(dz[grp]) if np.isfinite(dz[grp]).any() else 0)
    grp = np.array([f["grp"] for f in F])
    # Une bordure suit un seul tablier, celui qu'elle longe le plus : jamais de pont entre deux niveaux
    either = slim[a] | slim[b]
    best = {}
    for e in np.flatnonzero(slim[a] != slim[b]):
        c = a[e] if slim[a[e]] else b[e]
        if share[e] > best.get(c, (0,))[0]:
            best[c] = (share[e], e)
    follow = np.zeros(len(a), bool)
    follow[[e for _, e in best.values()]] = True
    link = np.where(either, follow, (step < .9) | rem[a] | ((grp[a] >= 0) & (grp[a] == grp[b])))
    step = np.where(either, 0, step)
    # Un échangeur se referme sur lui-même : deux tabliers étagés restent séparés même s'ils se rejoignent plus loin
    lab = group(len(F), np.column_stack([a, b])[link], np.where(grp[a] == grp[b], np.where(grp[a] >= 0, -1, step), step)[link],
                np.concatenate([np.column_stack([a, b])[~link & (step > 1.2)], over]))
    o = np.argsort(lab, kind="stable")
    return np.split(o, np.flatnonzero(np.diff(lab[o])) + 1)


# ------------------------------------------------------------------------------------------------------------ altitude

class Ground:
    """Relief tel que dessiné par la couche `ground` (blocs de pipeline.ground), sinon MNT."""

    def __init__(self):
        self.mem, self.dtm = {}, DTM()

    def chunk(self, tx, ty):
        k = (tx, ty)
        if k not in self.mem:
            while len(self.mem) > 3:
                self.mem.pop(next(iter(self.mem)))
            src, f = WORK / "ground" / "blocs" / f"{tx}_{ty}.pkl", OUT / "relief" / f"{tx}_{ty}.npz"
            if not src.exists():
                self.mem[k] = None
            else:
                if not f.exists() or f.stat().st_mtime < src.stat().st_mtime:
                    from .ground.mesh import Chunk
                    c = Chunk(tx, ty)
                    f.parent.mkdir(parents=True, exist_ok=True)
                    tmp = f.with_name(f".{os.getpid()}.npz")
                    np.savez_compressed(tmp, x0=c.x0 + RES / 2, y0=c.y0 + RES / 2, h=np.round(np.stack(c.h[:3]) * 100).astype("i2"))
                    tmp.replace(f)
                d = np.load(f)
                self.mem[k] = float(d["x0"]), float(d["y0"]), d["h"].astype("f4") / 100
        return self.mem[k]

    def __call__(self, x, y, lod=0):
        x, y = np.asarray(x, float), np.asarray(y, float)
        out = np.empty(x.shape)
        tx, ty = np.floor(x / 4000).astype(int), np.floor(y / 4000).astype(int)
        for a, b in set(zip(tx.ravel().tolist(), ty.ravel().tolist())):
            m = (tx == a) & (ty == b)
            c = self.chunk(a, b)
            if c is None:
                out[m] = self.dtm.sample(x[m], y[m])
            else:
                from .ground.kernels import sample
                out[m] = sample(c[2][lod], c[0], c[1], RES, x[m], y[m])
        return out


def outward(poly, step):
    """Points le long du contour (tous les `step` m) et normales sortantes."""
    p = shapely.orient_polygons(poly) if hasattr(shapely, "orient_polygons") else shapely.normalize(poly)
    r = shapely.get_rings(shapely.get_parts(p))
    r = shapely.segmentize(r, step)
    xy, i = shapely.get_coordinates(r, return_index=True)
    s = i[1:] == i[:-1]
    a, b = xy[:-1][s], xy[1:][s]
    d = b - a
    L = np.maximum(np.hypot(*d.T), 1e-9)
    return (a + b) / 2, np.column_stack([d[:, 1], -d[:, 0]]) / L[:, None], L


def deck_ends(U, roads, tree, width, dsm, reach=30):
    """Bouts de tablier : où une voie sort du contour à la même altitude (une rue qui passe dessous sort bien plus bas).
    Renvoie [(x, y, dx, dy, demi-largeur)], direction vers l'extérieur, et le tracé des `reach` m suivants."""
    ends, ahead, z, ring = [], [], [], shapely.boundary(U)
    shapely.prepare(U)
    for j in tree.query(U, predicate="crosses"):
        L = roads[j].length
        at = lambda v: shapely.get_coordinates(shapely.line_interpolate_point(roads[j], min(max(v, 0), L)))[0]
        for q in shapely.get_parts(shapely.intersection(roads[j], ring)):
            if shapely.get_type_id(q) != 0:
                continue
            m, x = shapely.line_locate_point(roads[j], q), shapely.get_coordinates(q)[0]
            sg = -1 if shapely.contains_xy(U, *at(m + 1)) else 1
            u = at(m + 2 * sg) - at(m - 2 * sg)
            u /= max(np.hypot(*u), 1e-6)
            if any(np.hypot(*(x - e[:2])) < 1 for e in ends):
                continue
            ends.append((*x, *u, width[j]))
            z.append([x + u * v for v in (3, 4, -2, -3, 7, 9)])
            ahead.append([at(m + sg * v) if 0 <= m + sg * v <= L else x + u * v for v in range(0, reach + 1, 3)])
    if not ends:
        return ends, ahead
    d = dsm.sample(*np.array(z).reshape(-1, 2).T).reshape(-1, 6)
    ok = np.abs(d[:, :2].mean(1) - d[:, 2:4].mean(1)) < 1.5
    # Une rue qui croise le tablier de biais longe son bord, où le MNS déborde : quelques mètres plus loin, elle est bien plus bas
    ok &= ~(d[:, 4:].mean(1) < d[:, 2:4].mean(1) - 3)
    return [e for e, k in zip(ends, ok) if k], [a for a, k in zip(ahead, ok) if k]


def approaches(U, ends, ahead, g, tree, others, dsm, ground):
    """Derrière une culée, le MNT plonge sous le tablier avant la fin du remblai : prolonge le tablier sur la chaussée au sol
    tant que le LiDAR la voit plus haut que le relief dessiné. Renvoie {indice de l'actif: polygone} et les rampes
    [(tracé, longueur, emprise)] le long desquelles le prolongement redescend au niveau du sol."""
    from scipy.ndimage import grey_opening
    out, ramps = {}, []
    for (x, y, dx, dy, w), path in zip(ends, ahead):
        if others is not None and shapely.contains_xy(others, *path[1]):
            continue  # un autre tablier prend la suite : pas de remblai, et ce qui passe dessous ne monte pas
        # Sur un remblai, la surface rejoint le sol sans saut. Une rue qui passe sous un tablier voisin la voit tomber à son bord
        path = np.array(path)
        v = surface(dsm, path)
        v = grey_opening(np.where(np.isfinite(v), v, np.nanmin(v)), 5, mode="nearest") if np.isfinite(v).any() else v
        meet = np.flatnonzero(v - ground(*path.T) < .6)
        if not len(meet) or (v[:meet[0]] - v[1:meet[0] + 1]).max(initial=0) > 1.2:
            continue
        path = path[:11]
        line = shapely.LineString(path)
        lane = shapely.buffer(line, max(w, 6) + 3, cap_style="flat", join_style="mitre")
        for i in tree.query(shapely.intersection(lane, shapely.buffer(shapely.Point(x, y), w + 4)), predicate="intersects"):
            c = shapely.intersection(g[i], lane)
            if c.area < 4:
                continue
            x0, y0, x1, y1 = c.bounds
            X, Y = (a.ravel() for a in np.meshgrid(np.arange(x0 + .5, x1, 1.0), np.arange(y0 + .5, y1, 1.0)))
            k = shapely.contains_xy(c, X, Y) & ~shapely.contains_xy(U, X, Y)
            if others is not None:
                k &= ~shapely.contains_xy(others, X, Y)
            X, Y = X[k], Y[k]
            ring = (shapely.line_locate_point(line, shapely.points(X, Y)) / 2).astype(int)
            d = np.nan_to_num(dsm.sample(X, Y) - ground(X, Y))
            far = miss = 0
            for r in range(len(path) * 3 // 2):
                m = ring == r
                if m.sum() < 2:
                    continue
                if np.median(d[m]) > .15:
                    far, miss = 2 * r + 3, 0
                else:
                    miss += 1
                    if miss > 1:
                        break
            if far > 4:  # un seul anneau : simple bavure du MNS au bord du tablier
                q = shapely.intersection(c, shapely.buffer(shapely.ops.substring(line, 0, far), 30, cap_style="flat"))
                q = shapely.difference(q, U if others is None else shapely.union(U, others))
                out[i] = shapely.union(out[i], q) if i in out else q
                ramps.append((line, far, shapely.buffer(q, .3)))
    return out, ramps


class Field:
    """Surface lisse z(x, y) d'une nappe : MNS robuste à l'intérieur, sol aux culées, courbure pénalisée."""

    def __init__(self, poly, dsm, ground, hidden=None, thin=False, ends=()):
        x0, y0, x1, y1 = poly.bounds
        self.h = h = 1.5 if thin else 2.0 if poly.area < 50_000 else 3.0
        self.x0, self.y0 = np.floor(x0 / h) * h - 3 * h, np.floor(y0 / h) * h - 3 * h
        W, H = int((x1 - self.x0) / h) + 5, int((y1 - self.y0) / h) + 5
        halo = shapely.buffer(poly, 2.2 * h, quad_segs=2)
        shapely.prepare(halo)
        cx, cy = self.x0 + (np.arange(W) + .5) * h, self.y0 + (np.arange(H) + .5) * h
        m = np.zeros((H, W), bool)
        for r in range(0, H, 256):
            X, Y = np.meshgrid(cx, cy[r:r + 256])
            m[r:r + 256] = shapely.contains_xy(halo, X, Y)
        idx = np.full((H, W), -1)
        n = int(m.sum())
        idx[m] = np.arange(n)
        r, c = np.nonzero(m)
        core = shapely.buffer(poly, -.5 if thin else -1.0)
        if core.is_empty:
            core = poly
        shapely.prepare(core)
        v = np.full((4, n), np.inf)
        for k, (a, b) in enumerate(((-.25, -.25), (.25, -.25), (-.25, .25), (.25, .25))):
            x, y = cx[c] + a * h, cy[r] + b * h
            ok = shapely.contains_xy(core, x, y)
            if hidden is not None:
                ok &= ~shapely.contains_xy(hidden, x, y)
            z = np.full(n, np.nan)
            z[ok] = dsm.sample(x[ok], y[ok])
            v[k] = np.where(np.isfinite(z), z, np.inf)
        cnt = np.isfinite(v).sum(0)
        t = np.sort(v, 0)[np.minimum(1, np.maximum(cnt - 1, 0)), np.arange(n)]
        w = np.where(cnt > 0, 1 / .15, 0.0)
        if len(ends) and poly.area < 1500:  # petit pont : une poutre en treillis, un arbre ou un immeuble au-dessus n'est pas le tablier
            e = np.asarray(ends)
            ze = dsm.sample(*(e[:, :2] + 3 * e[:, 2:4]).T)
            e, ze = e[np.isfinite(ze)], ze[np.isfinite(ze)]
            if len(ze):
                far = np.hypot(cx[c][:, None] - e[:, 0], cy[r][:, None] - e[:, 1])
                w[t > (ze + .1 * far + 1.2).min(1)] = 0
        # Culées : là où le sol dessiné rejoint le tablier
        p, nrm, _ = outward(poly, 1.5)
        q, ins = p + nrm * 1.0, p - nrm * (1.0 if thin else 1.5)
        g_out, d_in = ground(q[:, 0], q[:, 1]), dsm.sample(ins[:, 0], ins[:, 1])
        j = np.flatnonzero(np.abs(g_out - d_in) < .5)
        jr, jc = ((p[j, 1] - self.y0) / h).astype(int), ((p[j, 0] - self.x0) / h).astype(int)
        ji = idx[jr, jc]
        jz = ground(p[j, 0], p[j, 1])
        j_ok = ji >= 0
        fix = np.zeros(n)
        val = np.zeros(n)
        np.add.at(fix, ji[j_ok], 1.0)
        np.add.at(val, ji[j_ok], jz[j_ok])
        val = val / np.maximum(fix, 1)
        fw = np.where(fix > 0, 1 / .04, 0)
        # Dérivées secondes
        I, J, V, rows = [], [], [], 0
        bend = .0045 * (h / 2) ** 2
        for dr, dc in ((0, 1), (1, 0)):
            ok = m & np.roll(m, (dr, dc), (0, 1)) & np.roll(m, (-dr, -dc), (0, 1))
            ok[[0, -1]] = ok[:, [0, -1]] = False
            rr, cc = np.nonzero(ok)
            k = rows + np.arange(len(rr))
            I.append(np.tile(k, 3)), J.append(np.concatenate([idx[rr - dr, cc - dc], idx[rr, cc], idx[rr + dr, cc + dc]]))
            V.append(np.repeat([1 / bend, -2 / bend, 1 / bend], len(rr)))
            rows += len(rr)
        ok = m[:-1, :-1] & m[1:, :-1] & m[:-1, 1:] & m[1:, 1:]
        rr, cc = np.nonzero(ok)
        k = rows + np.arange(len(rr))
        I.append(np.tile(k, 4)), J.append(np.concatenate([idx[rr, cc], idx[rr + 1, cc], idx[rr, cc + 1], idx[rr + 1, cc + 1]]))
        V.append(np.repeat(np.array([1, -1, -1, 1]) * 1.4 / bend, len(rr)))
        rows += len(rr)
        S = sparse.csr_matrix((np.concatenate(V), (np.concatenate(I), np.concatenate(J))), (rows, n))
        base = float(np.median(t[w > 0])) if (w > 0).any() else float(np.median(ground(p[:, 0], p[:, 1])))
        A = S.T @ S
        t, val = np.where(w > 0, t - base, 0), np.where(fix > 0, val - base, 0)
        z, blind = None, (w > 0).mean() < .15
        for scale in (None, 4.0, 2.0, 1.0, .6, .4, .4):
            # Culées : seulement celles que confirme la surface tirée du LiDAR seul (un pixel de sol au bord n'en est pas une)
            fz = fw if blind else fw * 0 if scale is None or scale > 1 else fw * (np.abs(val - z) < 1.0)
            q = w
            if z is not None:
                e = t - z
                q = w / (1 + (e / np.where(e > 0, scale, 1.5 * scale)) ** 2)
            M = (A + sparse.diags(q ** 2 + fz ** 2 + 1e-4)).tocsc()
            z = splu(M, permc_spec="MMD_AT_PLUS_A", options=dict(SymmetricMode=True), diag_pivot_thresh=0).solve(q ** 2 * t + fz ** 2 * val)
        self.z = np.full((H, W), np.nan, "f4")
        self.z[m] = z + base
        self.data = float((w > 0).mean())
        # Hors du halo : plus proche valeur connue, pour l'interpolation au bord
        from scipy.ndimage import distance_transform_edt
        ij = distance_transform_edt(~m, return_distances=False, return_indices=True)
        self.z = self.z[tuple(ij)]

    def __call__(self, x, y):
        H, W = self.z.shape
        c = np.clip((np.asarray(x) - self.x0) / self.h - .5, 0, W - 1.001)
        r = np.clip((np.asarray(y) - self.y0) / self.h - .5, 0, H - 1.001)
        a, b = c.astype(int), r.astype(int)
        u, v = c - a, r - b
        z = self.z
        return (z[b, a] * (1 - u) + z[b, a + 1] * u) * (1 - v) + (z[b + 1, a] * (1 - u) + z[b + 1, a + 1] * u) * v


class Ramped:
    """Altitude d'une nappe, ramenée doucement au sol dessiné sur les derniers 60 % de chaque prolongement."""

    def __init__(self, field, ramps, ground):
        self.field, self.ramps, self.ground = field, ramps, ground

    def __call__(self, x, y):
        z = np.array(self.field(x, y))
        for line, far, zone in self.ramps:
            k = np.flatnonzero(shapely.contains_xy(zone, x, y))
            if len(k):
                w = np.clip((1 - shapely.line_locate_point(line, shapely.points(x[k], y[k])) / far) / .6, 0, 1)
                w = w * w * (3 - 2 * w)
                z[k] = z[k] * w + self.ground(x[k], y[k]) * (1 - w)
        return z


class RailField:
    """Altitude d'un tablier ferroviaire (REM par défaut) : dessus du rail de pipeline.rails, moins la hauteur de la voie."""

    def __init__(self, drop=.35, rem=True):
        want = [("mode", "=", "rem")] if rem else [("mode", "!=", "rem"), ("level", "=", 1)]
        t = [pq.read_table(f, columns=["mode", "level", "geometry"], filters=want).to_pandas() for f in (WORK / "rail_lines.parquet", WORK / "rail_other.parquet") if f.exists()]
        g = shapely.from_wkb(np.concatenate([x.geometry.values for x in t]))
        xyz, i = shapely.get_coordinates(g, include_z=True, return_index=True)
        s = i[1:] == i[:-1]
        self.a, self.b, self.drop = xyz[:-1][s], xyz[1:][s], drop
        self.tree = STRtree(shapely.linestrings(np.stack([self.a[:, :2], self.b[:, :2]], 1)))

    def __call__(self, x, y):
        p = np.column_stack([np.ravel(x), np.ravel(y)])
        # Moyenne pondérée des voies à moins de 12 m : dévers nul entre les deux voies
        i, j = self.tree.query(shapely.points(p), predicate="dwithin", distance=9.0)
        k = self.tree.nearest(shapely.points(p))
        i, j = np.r_[i, np.arange(len(p))], np.r_[j, k]
        d = self.b[j] - self.a[j]
        u = np.clip(((p[i] - self.a[j, :2]) * d[:, :2]).sum(1) / np.maximum((d[:, :2] ** 2).sum(1), 1e-9), 0, 1)
        z = self.a[j, 2] + u * d[:, 2]
        e = np.hypot(*(p[i] - self.a[j, :2] - u[:, None] * d[:, :2]).T)
        w = 1 / (1 + e) ** 3
        return (np.bincount(i, w * z, len(p)) / np.bincount(i, w, len(p)) - self.drop).reshape(np.shape(x))


class Below:
    """Pont ferroviaire à poutres en treillis : le MNS en montre le haut. Le tablier ne dépasse jamais ses rails, dont le profil est sûr."""

    def __init__(self, field, rail):
        self.field, self.rail = field, rail

    def __call__(self, x, y):
        return np.minimum(self.field(x, y), self.rail(x, y))


# ------------------------------------------------------------------------------------------------------------ maillage

class Soup:
    """Triangles accumulés : sommets (est, nord, altitude), indices, classe par triangle."""

    def __init__(self):
        self.p, self.t, self.k, self.n = [], [], [], 0

    def add(self, p, t, k):
        if len(t):
            self.p.append(np.asarray(p, float)), self.t.append(np.asarray(t, int) + self.n)
            self.k.append(np.broadcast_to(np.asarray(k, "u1"), (len(t),)))
            self.n += len(p)

    def quads(self, a, b, c, d, k):
        """Quadrilatères (m, 3) x 4, sens antihoraire vus de l'extérieur."""
        m = len(a)
        i = np.arange(m)
        self.add(np.concatenate([a, b, c, d]), np.concatenate([np.column_stack([i, i + m, i + 2 * m]), np.column_stack([i, i + 2 * m, i + 3 * m])]),
                 np.tile(np.broadcast_to(np.asarray(k, "u1"), (m,)), 2))

    def boxes(self, c, u, half, z0, z1, k, taper=None):
        """Boîtes orientées : centre (m, 2), axe unitaire u, demi-côtés (m, 2) le long de u et en travers, sans dessous."""
        v = np.column_stack([-u[:, 1], u[:, 0]])
        lo = half if taper is None else half * taper
        ring = lambda h: [c + s * h[:, :1] * u + r * h[:, 1:] * v for s, r in ((1, 1), (-1, 1), (-1, -1), (1, -1))]
        top = [np.column_stack([p, z1]) for p in ring(half)]
        bot = [np.column_stack([p, z0]) for p in ring(lo)]
        for i in range(4):
            j = (i + 1) % 4
            self.quads(bot[i], bot[j], top[j], top[i], k)
        self.quads(*top, k)
        if taper is not None:
            self.quads(*bot[::-1], k)

    def arrays(self):
        if not self.p:
            return np.empty((0, 3)), np.empty((0, 3), int), np.empty(0, "u1")
        return np.concatenate(self.p), np.concatenate(self.t), np.concatenate(self.k)


def triangulate(lines, step, inside):
    """Triangulation contrainte d'un réseau de lignes déjà noué. Renvoie (points, triangles antihoraires)."""
    import triangle
    lines = shapely.segmentize(shapely.set_precision(shapely.union_all(lines), 1 / 16), step)
    lines = shapely.union_all(shapely.get_parts(lines), grid_size=1 / 16)
    xy, i = shapely.get_coordinates(shapely.get_parts(lines), return_index=True)
    if len(xy) < 4:
        return np.empty((0, 2)), np.empty((0, 3), int)
    v, inv = np.unique(np.rint(xy * 16).astype(np.int64), axis=0, return_inverse=True)
    inv = inv.ravel()
    s = i[1:] == i[:-1]
    e = np.sort(np.column_stack([inv[:-1][s], inv[1:][s]]), 1)
    e = np.unique(e[e[:, 0] != e[:, 1]], axis=0)
    x0, y0, x1, y1 = inside.bounds
    X, Y = (a.ravel() for a in np.meshgrid(np.arange(np.ceil(x0 / step) * step, x1, step), np.arange(np.ceil(y0 / step) * step, y1, step)))
    if len(X):
        k = shapely.contains_xy(inside, X, Y)
        P = shapely.points(X[k], Y[k])
        k = ~shapely.dwithin(P, lines, step * .3) if len(P) else np.empty(0, bool)
        extra = shapely.get_coordinates(P[k])
    else:
        extra = np.empty((0, 2))
    o = (v[0] / 16).round()
    pts = np.concatenate([v / 16, np.rint(extra * 16) / 16]) - o
    r = triangle.triangulate({"vertices": pts, "segments": e}, "p")
    p, t = r["vertices"] + o, r["triangles"].astype(int)
    a, b, c = p[t[:, 0]], p[t[:, 1]], p[t[:, 2]]
    area = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (c[:, 0] - a[:, 0]) * (b[:, 1] - a[:, 1])
    t = np.where((area < 0)[:, None], t[:, ::-1], t)
    m = (np.abs(area) > .02) & shapely.contains_xy(inside, *(p[t].mean(1)).T)
    return p, t[m]


def partition(polys, cls, curb, tol):
    """Partition plane d'une nappe par classe, bordures absorbées par la voie voisine. Renvoie (faces, classes, contour)."""
    U = shapely.buffer(shapely.buffer(union(polys), .3, join_style="mitre"), -.3, join_style="mitre")
    U = union([p if p.area > 4 else shapely.Polygon() for p in parts(U)])
    U = union([shapely.Polygon(p.exterior, [r for r in p.interiors if shapely.Polygon(r).area > 6]) for p in parts(U)])
    R = {c: union(polys[(cls == c) & ~curb]) for c in np.unique(cls[~curb])}
    done, F, K = shapely.Polygon(), [], []
    order = [c for c in PAINT if c in R]
    for c in order:
        other = [R[d] for d in order if d != c]
        g = shapely.intersection(shapely.buffer(R[c], .62, join_style="mitre", mitre_limit=2), U)
        g = shapely.difference(g, union([*other, done]))
        F.append(g), K.append(c)
        done = union([done, g])
    rest = clean(shapely.difference(U, done), .1)
    if U.is_empty:
        return np.empty(0, object), np.empty(0, int), U
    if not rest.is_empty:
        F.append(rest), K.append(C["structure"])
    faces, kinds = [], []
    lines = shapely.union_all([shapely.boundary(U), *[shapely.boundary(f) for f in F]], grid_size=.02)
    shapely.prepare(F)
    for q in shapely.get_parts(shapely.polygonize([lines])):
        r = shapely.point_on_surface(q)
        if not shapely.contains(U, r):
            continue
        k = next((c for f, c in zip(F, K) if shapely.contains(f, r)), None)
        if k is None:
            k = K[int(np.argmin(shapely.distance(np.array(F, dtype=object), r)))]
        faces.append(q), kinds.append(k)
    faces, kinds = np.array(faces, dtype=object), np.array(kinds)
    if not len(faces):
        return faces, kinds, U
    if tol:
        s = shapely.coverage_simplify(faces, tol)
        ok = ~shapely.is_empty(s) & (shapely.area(s) > tol * tol)
        faces, kinds = s[ok], kinds[ok]
    return faces, kinds, U


def boundary(p, t, k):
    """Arêtes portées par un seul triangle, orientées intérieur à gauche : (a, b, classe du triangle)."""
    e = np.concatenate([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]])
    kk = np.tile(k, 3)
    n = len(p)
    key, rev = e[:, 0] * n + e[:, 1], e[:, 1] * n + e[:, 0]
    free = ~np.isin(key, rev)
    return e[free, 0], e[free, 1], kk[free]


def inward(p, a, b, t):
    """Décalage en onglet de `t` m vers l'intérieur, par sommet de contour."""
    d = p[b] - p[a]
    d /= np.maximum(np.hypot(*d.T), 1e-9)[:, None]
    n = np.column_stack([-d[:, 1], d[:, 0]])
    s, c = np.zeros((len(p), 2)), np.zeros(len(p))
    for i in (a, b):
        np.add.at(s, i, n), np.add.at(c, i, 1)
    s /= np.maximum(c, 1)[:, None]
    L2 = np.maximum((s ** 2).sum(1), .3)
    return p + s / L2[:, None] * t


def long_runs(a, b, length, on, n, least):
    """Garde les arêtes `on` dont la suite continue atteint `least` m."""
    m = sparse.coo_matrix((np.ones(on.sum()), (a[on], b[on])), (n, n))
    lab = sparse.csgraph.connected_components(m, directed=False)[1][a]
    return on & (np.bincount(lab, length * on, n)[lab] >= least)


def mesh_sheet(sh, lod, z, ground, dsm):
    """Maille une nappe à un LOD. `z` : fonction d'altitude du tablier."""
    S = Soup()
    depth, rail, inset, span = KIND[sh["kind"]]
    U = sh["outline"]
    faces, kinds, U = partition(sh["polys"], sh["cls"], sh["curb"], TOL[lod])
    if not len(faces):
        return S
    solid = union(faces)
    if solid.is_empty:
        return S
    shapely.prepare(solid)
    p, t = triangulate(shapely.boundary(faces), STEP[lod], solid)
    if not len(t):
        return S
    q, i = STRtree(faces).query_nearest(shapely.points(p[t].mean(1)), all_matches=False)
    k = kinds[i]
    g = ground(p[:, 0], p[:, 1], lod)
    h = z(p[:, 0], p[:, 1])
    a, b, kb = boundary(p, t, k)
    d = p[b] - p[a]
    L = np.maximum(np.hypot(*d.T), 1e-9)
    n = np.column_stack([d[:, 1], -d[:, 0]]) / L[:, None]
    mid = (p[a] + p[b]) / 2
    zm = (h[a] + h[b]) / 2
    # Le bord se prolonge-t-il à la même hauteur (chaussée au sol, tablier voisin) ?
    out = np.stack([dsm.sample(*(mid + n * r + d * s).T) for r in (.9, 1.7, 2.6) for s in (-.25, 0, .25)])
    go = ground(*(mid + n * 1.0).T, lod)
    flush = np.abs(go - zm) < (.5, .9, 1.6)[lod]
    more = flush | (np.abs(np.nan_to_num(np.nanmedian(np.where(np.isfinite(out), out, 1e4), 0)) - zm) < .55)
    joint = np.zeros(len(p), bool)
    joint[a[flush]] = joint[b[flush]] = True
    h = np.where(joint & (np.abs(h - g) < (.8, 1.2, 2.0)[lod]), g, h)
    h = np.maximum(h, g) + LIFT[lod]
    # Entre les sommets aussi, le tablier reste au-dessus du sol dessiné
    bary = np.array([[1, 1, 1], [4, 1, 1], [1, 4, 1], [1, 1, 4], [0, 1, 1], [1, 0, 1], [1, 1, 0]], float)
    bary /= bary.sum(1, keepdims=True)
    q = np.einsum("bv,tvd->btd", bary, p[t])
    gq = ground(q[..., 0].ravel(), q[..., 1].ravel(), lod).reshape(len(bary), -1) + LIFT[lod] * .5
    for _ in range(2):
        lack = np.clip((gq - np.einsum("bv,tv->bt", bary, h[t])).max(0), 0, 1.5)
        np.maximum.at(up_ := np.zeros(len(h)), t.ravel(), np.repeat(lack, 3))
        h = h + up_
    P = np.column_stack([p, h])
    S.add(P, t, k)
    sh["top"] = (P, t, k)
    # Languette de raccord posée sur la chaussée au sol
    f = np.flatnonzero(flush)
    if len(f):
        w = (.8, 1.5, 3.0)[lod]
        qa, qb = p[a[f]] + n[f] * w, p[b[f]] + n[f] * w
        za, zb = (np.clip(ground(*x.T, lod) + LIFT[lod] * .8, P[y, 2] - .5, P[y, 2] + .3) for x, y in ((qa, a[f]), (qb, b[f])))
        S.quads(P[a[f]], np.column_stack([qa, za]), np.column_stack([qb, zb]), P[b[f]], kb[f])
    # Flancs, parapets, sous-face
    e = np.flatnonzero(~flush)
    if not len(e):
        return S
    A, B, N = a[e], b[e], n[e]
    ga, gb = ground(*(p[A] + N * .8).T, lod), ground(*(p[B] + N * .8).T, lod)
    slab = .45 if lod == 0 and inset else depth
    lift = lambda i, v: np.column_stack([p[i], v])
    open_ = np.zeros(len(e), bool)
    for x, y, dx, dy, w in sh["cuts"]:
        v = mid[e] - (x, y)
        open_ |= (np.abs(v[:, 0] * dx + v[:, 1] * dy) < w * .7 + 1) & (np.hypot(*v.T) < w + 2) & (np.abs(-n[e, 1] * dx + n[e, 0] * dy) < .75)
    guard = (~more[e]) & ~open_ & (np.minimum(h[A] - ga, h[B] - gb) > .7) & (lod < 2)
    guard = long_runs(A, B, L[e], guard, len(p), 10.0)
    up = np.where(guard, rail, 0)
    S.quads(lift(A, np.maximum(h[A] - slab, np.minimum(ga - .3, h[A]))), lift(B, np.maximum(h[B] - slab, np.minimum(gb - .3, h[B]))), lift(B, h[B] + up), lift(A, h[A] + up), C["structure"])
    w = np.flatnonzero(guard)
    if len(w):
        A, B = A[w], B[w]
        q = inward(p, A, B, .32 if lod == 0 else 0.0)
        ia, ib = np.column_stack([q[A], h[A] + rail]), np.column_stack([q[B], h[B] + rail])
        if lod == 0:
            S.quads(lift(A, h[A] + rail), lift(B, h[B] + rail), ib, ia, C["structure"])
            for end, m, at in ((A, ~np.isin(A, B), 0), (B, ~np.isin(B, A), 1)):
                x = end[m]
                o, r = P[x], np.column_stack([q[x], h[x]])
                up_ = np.array([0, 0, rail])
                S.quads(*((r, o, o + up_, r + up_) if at == 0 else (o, r, r + up_, o + up_)), C["structure"])
        S.quads(ib * [1, 1, 0] + np.column_stack([np.zeros((len(B), 2)), h[B] - .05]), ia * [1, 1, 0] + np.column_stack([np.zeros((len(A), 2)), h[A] - .05]), ia, ib, C["structure"])
    high = (h - g)[t].min(1) > 1.2
    S.add(P - [0, 0, slab], t[high][:, ::-1], C["structure"])
    if lod == 0:
        girders(S, solid, p, h, g, t[high], depth, slab, inset, z)
        medians(S, sh, solid, z)
    if lod < 2:
        piers(S, sh, solid, z, ground, depth, span, lod)
    return S


def girders(S, solid, p, h, g, t, depth, slab, inset, z):
    """Poutre-caisson en retrait sous la dalle, là où le tablier est dégagé du sol."""
    if not len(t):
        return
    free = union(shapely.polygons(p[t]))
    core = shapely.intersection(shapely.buffer(solid, -inset, join_style="mitre", mitre_limit=2), shapely.buffer(free, -.2))
    core = shapely.simplify(clean(core, .5), .25)
    for c in parts(core):
        if c.area < 12:
            continue
        shapely.prepare(c)
        q, u = triangulate([shapely.boundary(c)], 16.0, c)
        if not len(u):
            continue
        v = z(q[:, 0], q[:, 1])
        S.add(np.column_stack([q, v - depth]), u[:, ::-1], C["structure"])
        a, b, _ = boundary(q, u, np.zeros(len(u), "u1"))
        col = lambda i, d: np.column_stack([q[i], v[i] - d])
        S.quads(col(a, depth), col(b, depth), col(b, slab), col(a, slab), C["structure"])


def medians(S, sh, solid, z):
    """Glissières de béton : bordures d'autoroute et terre-pleins étroits à l'intérieur du tablier."""
    m = sh["curb"] | (sh["cls"] == C["structure"])
    if sh["src"] != "ville" or not m.any():
        return
    q = sh["polys"][m]
    thin = 2 * shapely.area(q) / np.maximum(shapely.length(q), .1) < 1.0
    u = shapely.intersection(shapely.buffer(union(q[thin]), .12, join_style="mitre"), shapely.buffer(solid, -1.2))
    for c in parts(shapely.simplify(u, .2)):
        if c.area < 3 or shapely.length(c) < 12:
            continue
        shapely.prepare(c)
        p, t = triangulate([shapely.boundary(c)], 14.0, c)
        if len(t):
            h = z(p[:, 0], p[:, 1])
            S.add(np.column_stack([p, h + .85]), t, C["structure"])
            a, b, _ = boundary(p, t, np.zeros(len(t), "u1"))
            S.quads(np.column_stack([p[a], h[a] - .05]), np.column_stack([p[b], h[b] - .05]), np.column_stack([p[b], h[b] + .85]), np.column_stack([p[a], h[a] + .85]), C["structure"])


def piers(S, sh, solid, z, ground, depth, span, lod):
    """Piles à intervalles réguliers sous l'axe, hors des chaussées et des voies en dessous."""
    placed = []
    for line in sh["axes"]:
        n = int(line.length // span)
        for s in (np.arange(n) + .5) * line.length / max(n, 1):
            for off in (0, 4, -4, 8, -8, 12, -12):
                s1 = s + off
                if not 3 < s1 < line.length - 3:
                    continue
                c = np.array(line.interpolate(s1).coords[0][:2])
                d = np.array(line.interpolate(min(s1 + 2, line.length)).coords[0][:2]) - np.array(line.interpolate(max(s1 - 2, 0)).coords[0][:2])
                L = np.hypot(*d)
                if L < .5 or not shapely.contains_xy(solid, *c):
                    break
                d /= L
                v = np.array([-d[1], d[0]])
                ray = shapely.intersection(shapely.LineString([c - v * 45, c + v * 45]), solid)
                seg = [r for r in shapely.get_parts(ray) if shapely.get_type_id(r) == 1 and shapely.dwithin(r, shapely.Point(c), .5)]
                if not seg:
                    break
                e = shapely.get_coordinates(seg[0])
                mid, w = (e[0] + e[-1]) / 2, np.hypot(*(e[-1] - e[0]))
                if any(np.hypot(*(mid - q)) < span * .45 for q in placed):
                    break
                gz = float(ground(mid[:1], mid[1:], lod)[0])
                top = float(z(mid[:1], mid[1:])[0]) - depth
                if top - gz < 1.8:
                    break
                cols = 1 if w < 13 else 2 if w < 24 else 3 if w < 36 else 4
                r = .75 + .02 * min(top - gz, 20) + (.25 if cols == 1 else 0)
                at = (np.arange(cols) - (cols - 1) / 2) * w * .62 / max(cols - 1, 1) if cols > 1 else np.zeros(1)
                xy = mid + at[:, None] * v
                if sh["blocked"] is not None and shapely.dwithin(sh["blocked"], shapely.multipoints(xy), r + .4):
                    continue
                gz = ground(xy[:, 0], xy[:, 1], lod)
                cap = 1.3 if cols > 1 else 1.1
                u = np.broadcast_to(d, (cols, 2))
                one = np.ones(cols)
                S.boxes(xy, u, np.column_stack([one * r, one * r * (1.0 if cols > 1 else 1.5)]), gz - 1.5, one * (top - cap * .5), C["structure"])
                half = np.array([[r + .15, max(w * .5 - (1.6 if w > 8 else .7), r)]])
                S.boxes(mid[None], d[None], half, np.array([top - cap]), np.array([top + .1]), C["structure"], taper=np.array([[1.0, .72 if cols == 1 else .92]]))
                placed.append(mid)
                break


def dashes(sh, z):
    """Marquage du tablier : lignes de voie pointillées et rives d'accotement, posées 3 cm au-dessus."""
    S = Soup()
    P, t, k = sh["top"]
    road = parts(union(sh["polys"][np.isin(sh["cls"], ROADS) & ~sh["curb"]]))
    if not len(road):
        return S
    tree = STRtree(road)
    for line, main in zip(sh["axes"], sh["main"]):
        if not main or line.length < 12:
            continue
        s = np.arange(6.0, line.length - 4, 9.0)
        c = shapely.get_coordinates(shapely.line_interpolate_point(line, s))
        d = shapely.get_coordinates(shapely.line_interpolate_point(line, s + 1)) - shapely.get_coordinates(shapely.line_interpolate_point(line, np.maximum(0, s - 1)))
        d /= np.maximum(np.hypot(*d.T), 1e-6)[:, None]
        v = np.column_stack([-d[:, 1], d[:, 0]])
        i, j = tree.query(shapely.points(c), predicate="within")
        if not len(i):
            continue
        i, f = np.unique(i, return_index=True)
        c, d, v, r = c[i], d[i], v[i], road[j[f]]
        side = [shapely.length(shapely.get_geometry(shapely.intersection(shapely.linestrings(np.stack([c, c + sg * v * 40], 1)), r), 0)) for sg in (1, -1)]
        w = side[0] + side[1]
        lanes = np.clip(np.round(w / 3.5), 1, 7).astype(int)
        for q in range(1, 7):
            m = (q < lanes) & (w > 6.5)
            if not m.any():
                continue
            o = c[m] + v[m] * (side[0][m] - w[m] * q / lanes[m])[:, None]
            corner = lambda a, b: o + d[m] * a + v[m] * b
            quad = [corner(-1.5, -.11), corner(1.5, -.11), corner(1.5, .11), corner(-1.5, .11)]
            S.quads(*[np.column_stack([x, z(x[:, 0], x[:, 1]) + LIFT[0] + .03]) for x in quad], C["marking"])
    return S


# ------------------------------------------------------------------------------------------------------------- étapes

def obstacles():
    """Chaussées et voies au sol, à éviter pour les piles."""
    t = pq.read_table(WORK / "ville" / "voirie.parquet", columns=["ACTIF_VOIRIE", "POSITION_REF", "geometry"],
                      filters=[("ACTIF_VOIRIE", "in", ["VOI_CHAUSSEE_S_C22", "VOI_INTERSECTION_S_N12"])]).to_pandas()
    t = t[t.POSITION_REF.str.contains(r"\([56]\)", na=False)]
    g = [shapely.make_valid(geoms_lonlat_to_local(shapely.from_wkb(t.geometry.values)))]
    t = pq.read_table(WORK / "ov" / "segment.parquet", columns=["subtype", "class", "road_flags", "rail_flags", "geometry"],
                      filters=pc.field("class").isin(["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "standard_gauge"])).to_pandas()
    flat = np.array([not any({"is_bridge", "is_tunnel"} & set(r["values"]) for f in (a, b) if f is not None for r in f) for a, b in zip(t.road_flags, t.rail_flags)])
    t = t[flat]
    w = t["class"].map({"motorway": 5.5, "trunk": 5, "primary": 5, "secondary": 5, "tertiary": 4, "residential": 3.5, "standard_gauge": 2.2}).values
    return g[0], geoms_lonlat_to_local(shapely.from_wkb(t.geometry.values)), w


def stage_sheets():
    t0 = time.time()
    F, dsm = features(), DSM(keep=60)
    more, axes_more = suites(F, dsm)
    F += more
    print(f"{len(F)} polygones de tablier, {sum(f['g'].area for f in F) / 1e6:.2f} km2, {time.time() - t0:.0f} s", flush=True)
    b = np.floor(shapely.bounds(np.array([f["g"] for f in F], dtype=object)) / 1000).astype(int)
    dsm.prefetch([(x, y) for x0, y0, x1, y1 in b for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)
                  if EXTENT[0] <= x * 1000 < EXTENT[2] and EXTENT[1] <= y * 1000 < EXTENT[3]])
    groups = sheets(F, dsm)
    zone = shapely.buffer(agglomeration(), 400)
    shapely.prepare(zone)
    segs = bridge_segments() + axes_more
    axes = np.array([s[0] for s in segs], dtype=object)
    acls = np.array([C["rail"] if s[3] else C[ROAD[s[1]][0]] for s in segs])
    main = np.array([not s[3] and s[1] in ("motorway", "trunk", "primary", "secondary", "tertiary") for s in segs])
    alev = np.array([s[2] for s in segs])
    rem = shapely.force_2d(rem_decks()[0])
    atree, rtree = STRtree(axes), STRtree(rem)
    og, ol, ow = obstacles()
    otree, ltree = STRtree(og), STRtree(ol)
    decks = shapely.buffer(np.array([union([F[i]["g"] for i in ids]) for ids in groups], dtype=object), .05)
    dtree = STRtree(decks)
    sg, scode, _, scurb = city_surfaces(segs, "56", decks)
    k = scurb | np.isin(scode, [C[c] for c in ("motorway", "arterial", "street", "sidewalk", "cycleway")])
    sg, scode, scurb = sg[k], scode[k], scurb[k]
    f = WORK / "ground" / "ajouts.pkl"
    if f.exists():  # rues tirées des axes là où la Ville n'a rien (pipeline.ground.prepare.missing)
        with open(f, "rb") as h:
            new = pickle.load(h)
        rg = shapely.from_wkb(new["wkb"])
        k = np.unique(STRtree(rg).query(decks, predicate="dwithin", distance=.4)[1])
        sg, scode, scurb = np.concatenate([sg, rg[k]]), np.r_[scode, new["code"][k]], np.r_[scurb, np.zeros(len(k), bool)]
    stree, ground = STRtree(sg), Ground()
    every = pq.read_table(WORK / "ov" / "segment.parquet", columns=["class", "geometry"], filters=pc.field("class").isin([*ROAD, "standard_gauge"]))
    eg = np.concatenate([geoms_lonlat_to_local(shapely.from_wkb(every["geometry"].to_numpy())), rem])
    ew = np.array([ROAD.get(c, (0, 5))[1] for c in every["class"].to_pylist()] + [9.0] * len(rem)) / 2 + 1.5
    k, j = STRtree(eg).query(decks, predicate="intersects")[::-1], None
    k = np.unique(k[0])
    eg, ew = eg[k], ew[k]
    etree = STRtree(eg)
    del every

    # Par bloc de 4 km : le relief du sol reste en mémoire
    c = np.floor(shapely.get_coordinates(shapely.centroid(decks)) / 4000)
    roofs = pq.read_table(WORK / "footprints.parquet", columns=["geometry"])["geometry"].to_numpy()
    utm = crs_to_local("EPSG:2959")
    roofs = shapely.transform(shapely.from_wkb(roofs), lambda c: np.column_stack(utm(c[:, 0], c[:, 1])))
    btree = STRtree(roofs)
    out = []
    for n in np.lexsort((np.arange(len(groups)), c[:, 1], c[:, 0])):
        ids, U = groups[n], decks[n]
        polys = np.array([F[i]["g"] for i in ids], dtype=object)
        kind = max(("rem", "route", "rail", "pieton"), key=lambda k: sum(F[i]["g"].area for i in ids if F[i]["kind"] == k))
        src = max(("ville", "overture", "axe", "rem"), key=lambda k: sum(F[i]["g"].area for i in ids if F[i]["src"] == k))
        if U.area < 25 or clean(U, .5).is_empty:
            continue
        if kind != "route":  # voies couvertes et passerelles intérieures : déjà dans les bâtiments
            b = btree.query(U, predicate="intersects")
            if len(b) and shapely.area(shapely.intersection(shapely.union_all(shapely.make_valid(roofs[b])), U)) > .5 * U.area:
                continue
        lvl = max(F[i]["lvl"] for i in ids)
        cls, curb = np.array([F[i]["cls"] for i in ids]), np.array([F[i]["curb"] for i in ids])
        near = bool(shapely.intersects(zone, U))
        if kind == "rem":
            ax = [shapely.intersection(r, U) for r in rem[rtree.query(U, predicate="intersects")]]
            mn = [False] * len(ax)
        else:
            j = atree.query(U, predicate="intersects")
            want = acls[j] == C["rail"] if kind == "rail" else np.isin(acls[j], [C["sidewalk"], C["path"], C["cycleway"]]) if kind == "pieton" else ~np.isin(acls[j], [C["rail"], C["sidewalk"], C["path"]])
            j = j[want]
            c = shapely.intersection(axes[j], U)
            ok = shapely.length(c) > .5 * shapely.length(axes[j])
            ax, mn = list(c[ok]), list(main[j[ok]])
        lines = [(q, m) for a, m in zip(ax, mn) for q in shapely.get_parts(shapely.line_merge(a) if shapely.get_type_id(a) == 5 else a) if shapely.get_type_id(q) == 1 and q.length > 8]
        ends, ahead = deck_ends(U, eg, etree, ew, dsm, reach=90)
        ramps = []
        if near and kind != "rem" and ends:
            # à moins de 1,5 m : deux tabliers côte à côte ne se touchent pas toujours
            o = [decks[j] for j in dtree.query(U, predicate="dwithin", distance=1.5) if j != n]
            more, ramps = approaches(U, ends, ahead, sg, stree, shapely.buffer(shapely.union_all(o), 2.5) if o else None, dsm, ground)
            more = [(q, i) for i, h in more.items() for q in parts(h) if q.area > 3 and shapely.dwithin(q, U, 1.0)]
            if more:
                polys = np.array([*polys, *[q for q, _ in more]], dtype=object)
                cls, curb = np.r_[cls, scode[[i for _, i in more]]], np.r_[curb, scurb[[i for _, i in more]]]
                U = shapely.buffer(union(polys), .05)
                ends, _ = deck_ends(U, eg, etree, ew, dsm)
        under = og[otree.query(U, predicate="intersects")]
        k = ltree.query(U, predicate="intersects")
        block = shapely.intersection(shapely.union_all([*under, *shapely.buffer(ol[k], ow[k], cap_style="flat")]), shapely.buffer(U, 5)) if len(under) + len(k) else None
        out.append(dict(polys=polys, cls=cls, curb=curb, cuts=np.array(ends, float).reshape(-1, 5), kind=kind, src=src, lvl=lvl,
                        outline=U, axes=[q for q, _ in lines], main=[m for _, m in lines], blocked=block, ramps=ramps, near=near, hidden=None))
    # Tabliers cachés sous un autre : le MNS n'y voit que celui du dessus
    o = np.array([s["outline"] for s in out], dtype=object)
    a, b = STRtree(o).query(o, predicate="intersects")
    for i in np.unique(a):
        beside = lambda j: out[j]["kind"] == "pieton" and out[i]["kind"] == "route" and out[j]["lvl"] <= out[i]["lvl"]  # trottoir longeant le tablier
        up = [j for j in b[a == i] if j != i and not beside(j) and (out[j]["lvl"], j) > (out[i]["lvl"], i) and shapely.area(shapely.intersection(o[i], o[j])) > 3]
        if up:
            out[i]["hidden"] = shapely.buffer(shapely.union_all(o[up]), 1.2)
        low = [o[j] for j in b[a == i] if j != i and j not in up and shapely.area(shapely.intersection(o[i], o[j])) > 3]
        if low:
            out[i]["blocked"] = shapely.union_all([*low, *([out[i]["blocked"]] if out[i]["blocked"] is not None else [])])
    OUT.mkdir(parents=True, exist_ok=True)
    with open(SHEETS, "wb") as f:
        pickle.dump(out, f)
    n = {k: sum(s["kind"] == k for s in out) for k in KIND}
    print(f"{len(out)} nappes {n}, {sum(s['near'] for s in out)} dans l'agglomération, {time.time() - t0:.0f} s", flush=True)


_W = {}


def mesh_job(i):
    f = MESHES / f"{i}.npz"
    if f.exists():
        return i, None
    t0 = time.time()
    if not _W:
        with open(SHEETS, "rb") as h:
            _W.update(sheets=pickle.load(h), dsm=DSM(keep=16), ground=Ground(), rem=RailField(), rail=RailField(-.1, rem=False))
    sh, dsm, ground = _W["sheets"][i], _W["dsm"], _W["ground"]
    if sh["hidden"] is not None:
        shapely.prepare(sh["hidden"])
    z = _W["rem"] if sh["kind"] == "rem" else Field(sh["outline"], dsm, ground, sh["hidden"], thin=2 * sh["outline"].area / sh["outline"].length < 6, ends=sh["cuts"])
    if sh["kind"] == "rail" and sh["axes"]:
        p = shapely.get_coordinates(shapely.segmentize(np.array(sh["axes"], dtype=object), 5.0))
        if (z(*p.T) - _W["rail"](*p.T)).max() > 1:
            z = Below(z, _W["rail"])
    if sh["ramps"]:
        z = Ramped(z, sh["ramps"], ground)
    d = {}
    for lod in (0, 1, 2):
        if lod == 0 and not sh["near"] or lod == 2 and sh["outline"].area < 250:
            continue
        S = mesh_sheet(sh, lod, z, ground, dsm)
        if lod == 0 and "top" in sh:
            m = dashes(sh, z)
            S.add(*m.arrays())
        d[f"p{lod}"], d[f"t{lod}"], d[f"k{lod}"] = S.arrays()
    MESHES.mkdir(parents=True, exist_ok=True)
    tmp = f.with_name(f".{i}.npz")
    np.savez(tmp, **{k: v.astype("f8" if k[0] == "p" else "i4" if k[0] == "t" else "u1") for k, v in d.items()})
    tmp.replace(f)
    return i, time.time() - t0


def rail_strips(box, z_ground):
    """Rails posés au sol et sur les ponts (LOD 0) : deux bandes de 16 cm par voie."""
    out = Soup()
    for name in ("rail_lines.parquet", "rail_other.parquet"):
        f = WORK / name
        if not f.exists():
            continue
        t = pq.read_table(f, filters=[("lx0", "<", box[2]), ("lx1", ">", box[0]), ("ly0", "<", box[3]), ("ly1", ">", box[1]), ("level", "<", 2)], columns=["level", "geometry"]).to_pandas()
        for lv, g in zip(t.level, shapely.from_wkb(t.geometry.values)):
            c = shapely.get_coordinates(g, include_z=True)
            m = (c[:, 0] > box[0] - 40) & (c[:, 0] < box[2] + 40) & (c[:, 1] > box[1] - 40) & (c[:, 1] < box[3] + 40)
            if m.sum() < 2:
                continue
            d = np.gradient(c[:, :2], axis=0)
            d /= np.maximum(np.hypot(*d.T), 1e-6)[:, None]
            v = np.column_stack([-d[:, 1], d[:, 0]])
            h = c[:, 2] if lv else np.maximum(c[:, 2], z_ground(c[:, 0], c[:, 1]) + .12)
            s = np.flatnonzero(m[:-1] & m[1:])
            for off in (-.72, .72):
                l, r = (np.column_stack([c[:, :2] + v * (off + e), h]) for e in (.09, -.09))
                out.quads(r[s], r[s + 1], l[s + 1], l[s], C["motorway"])
    return out


def write_tiles(boxes, workers):
    """Range les triangles par tuile (centre du triangle) et écrit les fichiers."""
    import meshoptimizer as mo
    with open(SHEETS, "rb") as f:
        sh = pickle.load(f)
    todo = [i for i, s in enumerate(sh) if (MESHES / f"{i}.npz").exists()]
    bnd = {i: sh[i]["outline"].bounds for i in todo}
    zone = shapely.buffer(agglomeration(), 400)
    shapely.prepare(zone)
    del sh
    ground, total = Ground(), {}
    for lod in (0, 1, 2):
        size, q = SIZES[lod], SIZES[lod] / 32000
        done = set()
        # par bloc de 4 km, pour borner la mémoire
        for BX in range(int(np.floor(boxes[0] / 4000)), int(np.ceil(boxes[2] / 4000))):
            for BY in range(int(np.floor(boxes[1] / 4000)), int(np.ceil(boxes[3] / 4000))):
                x0, y0 = BX * 4000, BY * 4000
                S = Soup()
                for i in todo:
                    b = bnd[i]
                    if b[0] < x0 + 4050 and b[2] > x0 - 50 and b[1] < y0 + 4050 and b[3] > y0 - 50:
                        with np.load(MESHES / f"{i}.npz") as d:
                            if f"p{lod}" in d and len(d[f"t{lod}"]):
                                S.add(d[f"p{lod}"], d[f"t{lod}"], d[f"k{lod}"])
                if lod == 0:
                    S.add(*rail_strips((x0, y0, x0 + 4000, y0 + 4000), ground).arrays())
                p, t, k = S.arrays()
                if not len(t):
                    continue
                c = np.floor(p[t].mean(1)[:, :2] / size).astype(int)
                ok = (c[:, 0] * size >= max(x0, boxes[0])) & ((c[:, 0] + 1) * size <= min(x0 + 4000, boxes[2])) & (c[:, 1] * size >= max(y0, boxes[1])) & ((c[:, 1] + 1) * size <= min(y0 + 4000, boxes[3]))
                t, k, c = t[ok], k[ok], c[ok]
                key = c[:, 0] * 100_000 + c[:, 1]
                o = np.argsort(key, kind="stable")
                for grp in np.split(o, np.flatnonzero(np.diff(key[o])) + 1) if len(o) else []:
                    tx, ty = c[grp[0]]
                    if lod == 0 and not shapely.intersects(zone, shapely.box(tx * size, ty * size, (tx + 1) * size, (ty + 1) * size)):
                        continue
                    done.add(f"{tx}_{ty}")
                    n = emit(mo, lod, int(tx), int(ty), size, q, p, t[grp], k[grp])
                    a = total.setdefault(lod, [0, 0, 0])
                    a[0] += 1
                    a[1] += n[0]
                    a[2] += n[1]
        for f in (DATA / "structures" / str(lod)).glob("*.bin"):  # tuiles d'un passage précédent, devenues vides
            x, y = map(int, f.stem.split("_"))
            if f.stem not in done and boxes[0] <= x * size and (x + 1) * size <= boxes[2] and boxes[1] <= y * size and (y + 1) * size <= boxes[3]:
                f.unlink()
    for lod, (n, by, tr) in total.items():
        print(f"LOD {lod} : {n} tuiles, {by / 1e6:.2f} Mo, {tr} triangles", flush=True)


def emit(mo, lod, tx, ty, size, q, p, t, k):
    v = p[t].reshape(-1, 3)
    kk = np.repeat(k, 3)
    Q = np.column_stack([np.rint((v[:, 0] - (tx + .5) * size) / q), np.rint(v[:, 2] * 64), np.rint(-(v[:, 1] - (ty + .5) * size) / q), kk]).astype(np.int64)
    Q[:, [0, 2]] = np.clip(Q[:, [0, 2]], -32767, 32767)
    u, inv = np.unique(Q, axis=0, return_inverse=True)
    f = inv.reshape(-1, 3)
    f = f[(f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 0] != f[:, 2])].astype("u4")
    idx = np.empty(f.size, "u4")
    mo.optimize_vertex_cache(idx, f.ravel(), f.size, len(u))
    order, first = np.unique(idx, return_index=True)
    seq = order[np.argsort(first)]
    rank = np.zeros(len(u), "u4")
    rank[seq] = np.arange(len(seq))
    u = u[seq]
    y = u[:, 1] / 64
    n = write_tile("structures", lod, tx, ty, {"ymin": round(float(y.min()), 2), "ymax": round(float(y.max()), 2)},
                   {"position": u[:, :3].astype("i2"), "aClass": u[:, 3].astype("u1"), "index": rank[idx]}, delta=("position", "index"))
    return n, len(idx) // 3


def main():
    a = argparse.ArgumentParser()
    a.add_argument("--bbox", help="lx0,ly0,lx1,ly1 (défaut : toute l'emprise)")
    a.add_argument("--workers", type=int, default=2)
    a.add_argument("--etapes", default="nappes,maillage,tuiles")
    a.add_argument("--refaire", action="store_true")
    a = a.parse_args()
    box = tuple(map(float, a.bbox.split(","))) if a.bbox else EXTENT
    steps = a.etapes.split(",")
    if "nappes" in steps and (a.refaire or not SHEETS.exists()):
        for f in MESHES.glob("*.npz") if MESHES.is_dir() else []:
            f.unlink()
        stage_sheets()
    if "maillage" in steps:
        t0 = time.time()
        with open(SHEETS, "rb") as f:
            sh = pickle.load(f)
        ids = [i for i, s in enumerate(sh) if shapely.intersects(shapely.box(*box), s["outline"])]
        if a.refaire:
            for i in ids:
                (MESHES / f"{i}.npz").unlink(missing_ok=True)
        # Par bloc de 4 km : le relief et le MNS restent en mémoire
        c = {i: np.floor(np.array(shapely.centroid(sh[i]["outline"]).coords[0]) / 4000) for i in ids}
        ids.sort(key=lambda i: (c[i][0], c[i][1], i))
        del sh
        bad = 0
        with ProcessPoolExecutor(a.workers) as ex:
            fs = [(i, ex.submit(mesh_job, i)) for i in ids]
            for n, (i, f) in enumerate(fs):
                try:
                    _, s = f.result()
                    if s and s > 20 or n % 200 == 0:
                        print(n, len(ids), "nappe", i, s and round(s, 1), f"{time.time() - t0:.0f} s", flush=True)
                except Exception as e:
                    bad += 1
                    print("ECHEC nappe", i, repr(e)[:300], flush=True)
        print(f"{len(ids)} nappes maillées, {bad} échecs, {time.time() - t0:.0f} s", flush=True)
    if "tuiles" in steps:
        write_tiles(box, a.workers)
        m = write_manifest("structures")
        print("manifest", {l["lod"]: len(l["tiles"]) for l in m["levels"]}, f"{sum(v[0] for l in m['levels'] for v in l['tiles'].values()) / 1e6:.2f} Mo", flush=True)


if __name__ == "__main__":
    main()
