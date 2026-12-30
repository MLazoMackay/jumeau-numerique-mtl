"""Arbres : inventaires municipaux, OpenStreetMap (Overture) et détection LiDAR, vers public/data/trees/.

  python -m pipeline.trees [--bbox lx0,ly0,lx1,ly1] [--workers 2] [--only detect|pack]

Relançable à tout moment. Chaque tuile de 1 km est recalculée seulement si une moisson LiDAR nouvelle la touche
(elle ou ses voisines). Une tuile sans LiDAR sort quand même, avec les seuls arbres inventoriés.

Étapes
  1. inventory() : positions, essences et DHP nettoyés, dédoublonnés                       -> $MTL_WORK/trees/inv.npz
  2. masks()     : chaussées et eau, 0,5 m, un masque par tuile                            -> $MTL_WORK/trees/mask/
  3. detect()    : couronnes LiDAR (ligne de partage des eaux ; les troncs inventoriés sont les premiers germes)
                                                                                           -> $MTL_WORK/trees/tile/
  4. pack()      : LOD 0 (500 m, tous les arbres), LOD 1 (1 km, échantillon + massifs), LOD 2 et 3 (massifs seuls)

Colonnes d'une tuile, une ligne par arbre, triées pour que tout préfixe soit un échantillon spatial juste :
  px, py, pz  i16 : position three.js quantifiée comme la géométrie (x, altitude du sol * 64, z), voir ARCHITECTURE.md
  h, w        u8  : hauteur, diamètre de couronne (0,2 m)
  k           u8  : type (bits 0-1 : 0 feuillu, 1 conifère, 2 colonnaire) | source << 2 (0 inventaire, 1 OSM, 2 LiDAR)
  e           u16 : essence, indice + 1 dans manifest.species (0 = inconnue)         (LOD 0 seulement)
  d           u8  : DHP en cm (0 = inconnu)                                          (LOD 0 seulement)
Massifs, un dôme par maille de 31 m (62 m au LOD 3) : cx, cy, cz comme px, py, pz ; ch hauteur (0,2 m), cw diamètre
(0,5 m), ck = 1 hors du relevé LiDAR (boisé cartographié, montré à toutes les distances).
"""
import argparse
import json
import re
import sys
import time
import zlib
from concurrent.futures import ProcessPoolExecutor, as_completed
from functools import lru_cache

import numpy as np

from .common.dtm import DTM
from .common.geo import EXTENT, lonlat_to_local
from .common.tiles import CLASSES, DATA, WORK, pack, write_manifest

OUT = WORK / "trees"
CELL = 0.5
N = 2000  # cellules par tuile de 1 km
M = 40  # marge empruntée aux tuiles voisines (20 m)
INV, OSM, LIDAR = 0, 1, 2
DECIDUOUS, CONIFER, COLUMNAR = (CLASSES["tree"][k] for k in ("deciduous", "conifer", "columnar"))
VERSION = 7  # à incrémenter quand la détection change : force le recalcul des tuiles
PACK = 6  # idem pour l'étape 4

# Réglages du détecteur, calés sur 38 tuiles du centre. Détecteur seul (sans germes) contre 28 062 troncs inventoriés
# visibles, appariement un à un à 4 m : rappel 0,76 dans les parcs et 0,92 dans les rues, précision 0,81 et 0,75 (un
# plancher : les arbres privés voisins comptent comme faux). Détections par tronc : 0,81 et 1,09.
P = {
    "share": 0.45,  # part minimale de retours multiples dans une fenêtre de 2,5 m
    "occ": 0.35,  # part minimale de cellules occupées dans la même fenêtre : écarte câbles et poteaux
    "sigma": 1.2,  # lissage de la canopée, en cellules
    "r0": 0.5, "r1": 0.2,  # rayon minimal entre deux cimes : r0 + r1 * hauteur (m)
    "hmin": 3.0,  # hauteur minimale d'un arbre détecté (m)
    "dmin": 2.0,  # diamètre minimal de couronne (m)
    "own": 1.0,  # une cime à moins de own * rayon attendu d'un tronc inventorié lui appartient
}
CONIFERS = {"picea", "pinus", "abies", "thuja", "thuya", "larix", "tsuga", "juniperus", "taxus", "pseudotsuga", "pseudostuga", "metasequoia", "taxodium", "chamaecyparis"}
COLUMN = re.compile(r"fastigiat|column|pyramidal|italica|princ.{0,12}sentry|crimson (spire|sentry)|skyrocket|regal prince|armstrong|erecta|slender|green pillar|kindred|musashino|dawyck|obelisk|totem|frans fontaine|tschonoskii|apollo", re.I)


def tree_type(latin):
    g = latin.strip().lower().split(" ")[0]
    if g in CONIFERS:
        return CONIFER
    return COLUMNAR if COLUMN.search(latin) else DECIDUOUS


# ---------------------------------------------------------------------------------------------- 1. inventaires
def inventory():
    """Arbres publics connus, triés par tuile de 1 km. Colonnes : x, y, type, src, sp (indice d'essence + 1), dhp, year (relevé)."""
    path = OUT / "inv.npz"
    if path.exists():
        return
    import duckdb
    import pandas as pd
    from scipy.spatial import cKDTree

    num = lambda s: pd.to_numeric(s.str.replace(",", ".").str.strip(), errors="coerce")
    a = pd.read_parquet(WORK / "api/arbres.parquet", columns=["Coord_X", "Coord_Y", "Essence_latin", "Essence_fr", "DHP", "Date_Releve", "Date_Plantation"])
    a = pd.DataFrame({"x": num(a.Coord_X), "y": num(a.Coord_Y), "la": a.Essence_latin, "fr": a.Essence_fr, "dhp": num(a.DHP), "year": num(a.Date_Releve.str[:4]), "plant": num(a.Date_Plantation.str[:4])})
    fr = a.assign(k=a.la.str.lower()).drop_duplicates("k").set_index("k").fr
    o = pd.read_parquet(WORK / "api/arbres_outremont.parquet", columns=["Coord_X", "Coord_Y", "Essence_latin", "DHP", "DATE_MOD"])
    la = o.Essence_latin.str.strip().str.replace(r"\s+", " ", regex=True)
    name = la.str.lower().map(fr)
    # Cultivar absent de la table principale : on retombe sur l'espèce (deux premiers mots), puis sur le nom latin
    name = name.fillna(la.str.lower().str.split().str[:2].str.join(" ").map(fr)).fillna(la.str.capitalize())
    o = pd.DataFrame({"x": num(o.Coord_X), "y": num(o.Coord_Y), "la": la, "fr": name, "dhp": num(o.DHP), "year": num(o.DATE_MOD.str[:4]), "plant": np.nan})
    d = pd.concat([a, o], ignore_index=True)
    n0 = len(d)
    d["x"] -= 300_000
    d["y"] -= 5_040_000
    d = d[(d.x > EXTENT[0]) & (d.x < EXTENT[2]) & (d.y > EXTENT[1]) & (d.y < EXTENT[3])]
    d.loc[~d.year.between(1980, 2026), "year"] = 0
    d.loc[~d.dhp.between(1, 250), "dhp"] = 0
    # Trois arbres ou plus au même point : position factice (centre du parc). Le LiDAR retrouvera les vrais.
    size = d.groupby([d.x.round(1), d.y.round(1)]).x.transform("size")
    n1 = len(d)
    d = d[size < 3].sort_values(["year", "dhp"], ascending=False, kind="stable")
    n2 = len(d)
    drop = np.zeros(len(d), bool)
    t = cKDTree(d[["x", "y"]].values)
    pairs = t.query_pairs(0.5, output_type="ndarray")
    drop[pairs.max(1)] = True  # le relevé le plus récent gagne
    d = d[~drop]
    names = sorted(set(d.fr.fillna("").str.strip()) - {""})
    idx = {n: i + 1 for i, n in enumerate(names)}
    con = duckdb.connect()
    q = con.sql(f"select (bbox.xmin + bbox.xmax) / 2 x, (bbox.ymin + bbox.ymax) / 2 y, source_tags t from '{WORK}/ov/land.parquet' where class = 'tree'").df()
    ox, oy = lonlat_to_local(q.x.values, q.y.values)
    far = cKDTree(d[["x", "y"]].values).query(np.c_[ox, oy], distance_upper_bound=1.5)[0] > 1.5
    # Les arbres OSM importés en bloc de l'inventaire 2024 et disparus depuis de celui-ci sont conservés : le LiDAR tranche
    ox, oy, tags = ox[far], oy[far], q.t.values[far]
    pr = cKDTree(np.c_[ox, oy]).query_pairs(1.0, output_type="ndarray")
    keep = np.ones(len(ox), bool)
    keep[pr[:, 1]] = False
    ox, oy, tags = ox[keep], oy[keep], tags[keep]

    def osm_type(t):
        t = dict(t) if t is not None else {}
        return CONIFER if t.get("leaf_type") == "needleleaved" else tree_type(t.get("species") or t.get("taxon") or t.get("genus") or "x")

    c = {
        "x": np.r_[d.x.values, ox], "y": np.r_[d.y.values, oy],
        "type": np.r_[d.la.fillna("").map(tree_type).values, [osm_type(t) for t in tags]].astype("u1"),
        "src": np.r_[np.full(len(d), INV), np.full(len(ox), OSM)].astype("u1"),
        "sp": np.r_[d.fr.fillna("").str.strip().map(idx).fillna(0).values, np.zeros(len(ox))].astype("u2"),
        "dhp": np.r_[d.dhp.fillna(0).values, np.zeros(len(ox))].round().astype("u1"),
        "year": np.r_[np.fmax(d.year.fillna(0).values, d.plant.where(d.plant <= 2026).fillna(0).values), np.zeros(len(ox))].astype("u2"),
    }
    key = (np.floor(c["x"] / 1000) * 1000 + np.floor(c["y"] / 1000)).astype("i4")
    i = np.lexsort((c["y"], c["x"], key))
    OUT.mkdir(parents=True, exist_ok=True)
    np.savez(OUT / "inv.tmp.npz", key=key[i], **{k: v[i] for k, v in c.items()})
    (OUT / "species.json").write_text(json.dumps(names, ensure_ascii=False), "utf8")
    (OUT / "inv.tmp.npz").replace(path)
    print(f"inventaires : {n0} lignes, {n1 - n2} sans position propre, {n2 - len(d)} doublons, {len(d)} gardés ; OSM : {len(q)} points, {len(ox)} ajoutés ; {len(names)} essences")


@lru_cache(1)
def _inv():
    z = np.load(OUT / "inv.npz")
    return {k: z[k] for k in z.files}


def inv_near(tx, ty, pad=0.0):
    """Arbres connus de la tuile, avec ceux des voisines à moins de pad mètres."""
    v = _inv()
    parts = []
    for i in range(tx - 1, tx + 2):
        for j in range(ty - 1, ty + 2):
            if pad or (i, j) == (tx, ty):
                k = i * 1000 + j
                parts.append(np.arange(np.searchsorted(v["key"], k), np.searchsorted(v["key"], k + 1)))
    i = np.concatenate(parts)
    x, y = v["x"][i] - tx * 1000, v["y"][i] - ty * 1000
    i = i[(x >= -pad) & (x < 1000 + pad) & (y >= -pad) & (y < 1000 + pad)]
    return {k: v[k][i] for k in v if k != "key"}


# -------------------------------------------------------------------------------------------------- 2. masques
def masks(tiles):
    """Bits : 1 chaussée au sol, 2 eau. Une image de 0,5 m par tuile de 1 km."""
    todo = [t for t in tiles if not (OUT / "mask" / f"{t[0]}_{t[1]}.npz").exists()]
    if not todo:
        return
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    import shapely
    from rasterio.features import rasterize
    from rasterio.transform import Affine

    from .common.geo import geoms_lonlat_to_local, local_to_lonlat

    a = np.array(todo)
    x0, y0, x1, y1 = a[:, 0].min() * 1000, a[:, 1].min() * 1000, a[:, 0].max() * 1000 + 1000, a[:, 1].max() * 1000 + 1000
    lo, la = local_to_lonlat([x0, x1, x0, x1], [y0, y0, y1, y1])
    fd = lambda k: pc.field("bbox", k)
    t = pq.read_table(WORK / "ov/water.parquet", columns=["geometry"], filters=(fd("xmax") > min(lo)) & (fd("xmin") < max(lo)) & (fd("ymax") > min(la)) & (fd("ymin") < max(la)))
    g = shapely.from_wkb(t["geometry"].to_numpy(zero_copy_only=False))
    water = geoms_lonlat_to_local(g[np.isin(shapely.get_type_id(g), (3, 6))])
    f = pq.ParquetFile(WORK / "ville/voirie.parquet")
    road = []
    box = shapely.box(min(lo), min(la), max(lo), max(la))
    shapely.prepare(box)
    for b in f.iter_batches(20_000, columns=["ACTIF_VOIRIE", "POSITION_REF", "geometry"]):
        k = np.isin(b["ACTIF_VOIRIE"].to_numpy(zero_copy_only=False), ("VOI_CHAUSSEE_S_C22", "VOI_INTERSECTION_S_N12"))
        k &= np.char.find(b["POSITION_REF"].to_numpy(zero_copy_only=False).astype(str), "au sol") > 0
        g = shapely.from_wkb(b["geometry"].to_numpy(zero_copy_only=False)[k])
        road.append(geoms_lonlat_to_local(g[shapely.intersects(box, g)]))
    road = np.concatenate(road)
    tr, tw = shapely.STRtree(road), shapely.STRtree(water)
    (OUT / "mask").mkdir(parents=True, exist_ok=True)
    for tx, ty in todo:
        X, Y = tx * 1000, ty * 1000
        q = shapely.box(X, Y, X + 1000, Y + 1000)
        m = np.zeros((N, N), "u1")
        for tree, geoms, bit in ((tr, road, 1), (tw, water, 2)):
            i = tree.query(q)
            if len(i):
                m |= rasterize(((s, bit) for s in geoms[i]), (N, N), transform=Affine(CELL, 0, X, 0, CELL, Y), dtype="u1")
        p = OUT / "mask" / f"{tx}_{ty}.npz"
        np.savez_compressed(p.with_suffix(".tmp.npz"), m=np.packbits(np.stack([m & 1, m >> 1]), axis=-1))
        p.with_suffix(".tmp.npz").replace(p)
    print(f"masques : {len(todo)} tuiles, {len(road)} chaussées, {len(water)} plans d'eau", flush=True)


# ------------------------------------------------------------------------------------------------ 3. détection
@lru_cache(1)
def harvest_index():
    """(tx, ty) -> nom de tuile LiDAR. La moisson avance : `ready` relit la présence du fichier ok à chaque appel."""
    import pyarrow.parquet as pq

    t = pq.read_table(WORK / "tiles.parquet", columns=["Tile_name", "lx", "ly"]).to_pydict()
    return {(int(x // 1000), int(y // 1000)): n for n, x, y in zip(t["Tile_name"], t["lx"], t["ly"])}


def ready(tx, ty):
    n = harvest_index().get((tx, ty))
    return n is not None and (WORK / "harvest" / n / "ok").exists()


def around(tx, ty):
    """Signature des données LiDAR disponibles sur la tuile et ses huit voisines (bits)."""
    return sum(1 << k for k, (i, j) in enumerate((i, j) for j in (-1, 0, 1) for i in (-1, 0, 1)) if ready(tx + i, ty + j))


@lru_cache(10)
def _grid(tx, ty):
    z = np.load(WORK / "harvest" / harvest_index()[tx, ty] / "grid.npz")
    return z["veg_h"], z["veg_n"], z["veg_m"], z["bld_h"], z["deck_z"] > -32768


def mosaic(tx, ty, sig):
    """Grilles de la tuile agrandies de M cellules prises chez les voisines prêtes."""
    S = N + 2 * M
    out = [np.zeros((S, S), "u1"), np.zeros((S, S), "u1"), np.zeros((S, S), "u1"), np.zeros((S, S), "u2"), np.zeros((S, S), bool)]
    for k, (i, j) in enumerate((i, j) for j in (-1, 0, 1) for i in (-1, 0, 1)):
        if not sig >> k & 1:
            continue
        r = (slice(0, M), slice(M, M + N), slice(M + N, S))[j + 1]
        c = (slice(0, M), slice(M, M + N), slice(M + N, S))[i + 1]
        rs = (slice(N - M, N), slice(0, N), slice(0, M))[j + 1]
        cs = (slice(N - M, N), slice(0, N), slice(0, M))[i + 1]
        for o, a in zip(out, _grid(tx + i, ty + j)):
            o[r, c] = a[rs, cs]
    return out


def canopy(h, n, m, roof, deck, p=P):
    """Hauteur de canopée lissée (m) et masque de végétation. roof : hauteur des toits (dm), 0 ailleurs."""
    from scipy import ndimage as nd

    f = lambda a, k: nd.uniform_filter(a.astype("f4"), k, mode="constant")
    cnt = f(n, 5)
    share = f(m, 5) / np.maximum(cnt, 1e-3)
    occ = f(n > 0, 5)
    veg = (share > p["share"]) & (occ > p["occ"])
    veg &= ~nd.binary_dilation(deck, iterations=4)
    # Sur un toit, seules les couronnes qui débordent depuis l'extérieur comptent
    inside = nd.binary_erosion(nd.binary_closing(roof > 0, iterations=1), iterations=3)
    veg &= ~(inside & (share < 0.75))
    # Le long d'un mur haut, les points non classés sont surtout ceux de la façade
    wall = nd.maximum_filter(roof, 7) * 0.1
    veg &= ~((wall > 10) & (h * 0.2 < wall + 1))
    veg = nd.binary_opening(veg, iterations=2)
    top = nd.maximum_filter(h.astype("f4") * 0.2, 3)
    w = nd.gaussian_filter((veg & (top > 0)).astype("f4"), p["sigma"])
    H = nd.gaussian_filter(np.where(veg, top, 0).astype("f4"), p["sigma"]) / np.maximum(w, 0.2)
    H[~veg] = 0
    return H, veg


@lru_cache(1)
def _nb():
    """Noyaux numba : cimes par suppression des non-maxima, puis statistiques par couronne."""
    import numba as nb

    @nb.njit(cache=True)
    def tops(H, r0, r1, hmin):
        R, C = H.shape
        ys, xs, hs = [], [], []
        for y in range(1, R - 1):
            for x in range(1, C - 1):
                v = H[y, x]
                if v < hmin:
                    continue
                ok = True
                for j in (-1, 0, 1):
                    for i in (-1, 0, 1):
                        if H[y + j, x + i] > v or (H[y + j, x + i] == v and (j < 0 or (j == 0 and i < 0))):
                            ok = False
                if ok:
                    ys.append(y), xs.append(x), hs.append(v)
        Y, X, V = np.array(ys, np.int32), np.array(xs, np.int32), np.array(hs, np.float32)
        order = np.argsort(-V, kind="mergesort")
        taken = np.zeros((R, C), np.uint8)
        keep = []
        for o in order:
            r = (r0 + r1 * V[o]) * 2.0
            k = int(np.ceil(r))
            ok = True
            for y in range(max(0, Y[o] - k), min(R, Y[o] + k + 1)):
                for x in range(max(0, X[o] - k), min(C, X[o] + k + 1)):
                    if taken[y, x] and (y - Y[o]) ** 2 + (x - X[o]) ** 2 < r * r:
                        ok = False
            if ok:
                taken[Y[o], X[o]] = 1
                keep.append(o)
        k = np.array(keep, np.int64)
        return Y[k], X[k], V[k]

    @nb.njit(cache=True)
    def stats(L, H, raw, cnt, multi, bld, close, free, n, sy, sx, reach):
        """Par couronne : aire, part sur bâtiment, barycentre pondéré, hauteur, densité de points, hauteur moyenne."""
        a = np.zeros((n + 1, 10))
        R, C = L.shape
        for y in range(R):
            for x in range(C):
                k = L[y, x]
                if k == 0:
                    continue
                d = (y - sy[k - 1]) ** 2 + (x - sx[k - 1]) ** 2
                if d > reach[k - 1] ** 2:
                    L[y, x] = 0
                    continue
                w = H[y, x]
                a[k, 0] += 1
                a[k, 1] += bld[y, x]
                a[k, 2] += w
                a[k, 3] += w * y
                a[k, 4] += w * x
                a[k, 5] = max(a[k, 5], w)
                a[k, 6] += cnt[y, x]
                a[k, 7] = max(a[k, 7], raw[y, x])
                a[k, 8] += multi[y, x]
                a[k, 9] += close[y, x]
        # Pied de l'arbre : la cellule libre (ni toit, ni chaussée, ni eau) la plus proche du barycentre
        by = np.full(n + 1, -1, np.int32)
        bx = np.full(n + 1, -1, np.int32)
        best = np.full(n + 1, 1e18)
        for y in range(R):
            for x in range(C):
                k = L[y, x]
                if k and free[y, x]:
                    d = (y - a[k, 3] / a[k, 2]) ** 2 + (x - a[k, 4] / a[k, 2]) ** 2
                    if d < best[k]:
                        best[k], by[k], bx[k] = d, y, x
        return a[1:], by[1:], bx[1:], np.sqrt(best[1:])

    return tops, stats


def allometry(dhp, typ):
    """Hauteur et diamètre de couronne (m) attendus selon le DHP (cm), ajustés sur les arbres inventoriés vus par le LiDAR."""
    d = np.clip(np.asarray(dhp, float), 2, 120)
    h = np.where(typ == CONIFER, 3.3 * d ** 0.38, np.where(typ == COLUMNAR, 3.0 * d ** 0.39, 2.05 * d ** 0.50))
    w = np.where(typ == CONIFER, 1.9 * d ** 0.34, np.where(typ == COLUMNAR, 0.92 * d ** 0.58, 1.18 * d ** 0.52))
    return h, w


def detect(tx, ty, sig, known=True, p=P):
    """Arbres de la tuile, colonnes x, y, h, d, type, src, sp, dhp. known=False : LiDAR seul (calage)."""
    from scipy import ndimage
    from skimage.segmentation import watershed

    X0, Y0 = tx * 1000 - M * CELL, ty * 1000 - M * CELL
    inv = inv_near(tx, ty, M * CELL)
    eh, ed = allometry(np.where(inv["dhp"] > 0, inv["dhp"], np.where(inv["src"] == OSM, 25, 8)), inv["type"])
    cols = lambda i, h, d: {"x": inv["x"][i], "y": inv["y"][i], "h": h, "d": d, "type": inv["type"][i], "src": inv["src"][i], "sp": inv["sp"][i], "dhp": inv["dhp"][i]}
    if not sig >> 4 & 1:
        return own(cols(slice(None), eh, ed), tx, ty)
    h, n, m, roof, deck = mosaic(tx, ty, sig)
    H, veg = canopy(h, n, m, roof, deck, p)
    bld = roof > 0
    close = ndimage.maximum_filter(bld, 13)  # à moins de 3 m d'un bâtiment
    S = H.shape[0]
    tops, stats = _nb()
    Y, X, V = tops(H, p["r0"], p["r1"], p["hmin"])
    r = p["r0"] + p["r1"] * V  # rayon attendu (m)

    iy, ix = np.floor((inv["y"] - Y0) / CELL).astype(int), np.floor((inv["x"] - X0) / CELL).astype(int)
    ok = (iy >= 0) & (ix >= 0) & (iy < S) & (ix < S)
    iy, ix = np.clip(iy, 0, S - 1), np.clip(ix, 0, S - 1)
    # Canopée à moins de 1 m du tronc : la cellule la plus haute devient le germe
    gy, gx, gv = iy.copy(), ix.copy(), np.zeros(len(iy), "f4")
    for j in range(-2, 3):
        for i in range(-2, 3):
            if i * i + j * j <= 5:
                yy, xx = np.clip(iy + j, 0, S - 1), np.clip(ix + i, 0, S - 1)
                b = H[yy, xx] > gv
                gv[b], gy[b], gx[b] = H[yy, xx][b], yy[b], xx[b]
    seen = ok & (gv >= 2.0) if known else np.zeros(len(iy), bool)
    # Bien plus haut que son tronc ne l'explique : couronne d'un grand voisin ou façade. L'arbre garde sa taille théorique.
    under = seen & (inv["dhp"] > 0) & (gv > 1.9 * eh + 1.5)
    seed = seen & ~under
    if known and seed.any() and len(Y):
        from scipy.spatial import cKDTree

        ty_ = np.c_[iy[seed], ix[seed]] * CELL
        t = cKDTree(ty_)
        dist, j = t.query(np.c_[Y, X] * CELL, k=min(4, seed.sum()))
        dist, j = dist.reshape(len(Y), -1), j.reshape(len(Y), -1)
        mine = (dist < np.maximum(r[:, None], np.minimum(ed[seed][j] / 2, 6) * p["own"])).any(1)
        Y, X, V, r = Y[~mine], X[~mine], V[~mine], r[~mine]
    ks = np.flatnonzero(seed)
    sy, sx = np.r_[gy[ks], Y].astype("i4"), np.r_[gx[ks], X].astype("i4")
    hv = np.r_[gv[ks], V]
    reach = np.r_[np.clip(np.maximum(ed[ks] * 0.8, 0.9 + 0.32 * gv[ks]), 2, 12), np.clip(1.0 + 0.36 * V, 2, 11)] / CELL
    mk = np.zeros((S, S), "i4")
    # Les germes d'inventaire sont posés en dernier : ils gagnent en cas de collision
    o = np.arange(len(sy))[::-1]
    mk[sy[o], sx[o]] = o + 1
    L = watershed(-H, mk, mask=veg)
    mask = np.zeros((S, S), "u1")
    mask[M:M + N, M:M + N] = tile_mask(tx, ty)
    free = ~(bld | (mask > 0))
    a, by, bx, bd = stats(L, H, h.astype("f4") * 0.2, n, m, bld, close, free, len(sy), sy, sx, reach)
    area = a[:, 0] * CELL * CELL
    top = np.where(a[:, 5] > 0, np.minimum(a[:, 7], a[:, 5] + 2), hv)
    diam = 2 * np.sqrt(area / np.pi)
    mean = a[:, 2] / np.maximum(a[:, 0], 1)
    dens = a[:, 6] / np.maximum(a[:, 0], 1)

    # Arbres connus : position et essence de l'inventaire, taille mesurée
    k = len(ks)
    base = top[:k], diam[:k], dens[:k], mean[:k] / np.maximum(top[:k], 1)
    hh, dd = eh.copy(), ed.copy()
    good = area[:k] > 1.0
    cap = np.where(inv["dhp"] > 0, 2 * eh + 2, 40)  # la couronne peut toucher une façade ou un voisin plus haut
    hh[ks[good]] = np.minimum(top[:k][good], cap[ks[good]])
    # La couronne sans feuilles est un peu sous-estimée ; bornes selon le DHP contre les couronnes fusionnées
    dd[ks[good]] = np.clip(diam[:k][good] * 1.05, 0.55 * ed[ks[good]], 1.7 * ed[ks[good]] + 1)
    gone = ok & ~seen & (inv["src"] == INV) & (inv["dhp"] >= 15) & (inv["year"] < 2024)
    # Un point OSM sans canopée, ou sans couronne à lui, est un arbre coupé ou un doublon mal placé
    lone = np.zeros(len(ok), bool)
    lone[ks[area[:k] > 3.0]] = True
    gone |= ok & ~lone & (inv["src"] == OSM)
    gone |= ok & (deck[iy, ix] | (bld[iy, ix] & ~seen))
    young = ~seen & ~gone
    hh[young], dd[young] = np.minimum(hh[young], 5.5), np.minimum(dd[young], 3.2)
    keep = ~gone if known else np.zeros(len(gone), bool)
    A = cols(keep, hh[keep], dd[keep])

    # Arbres détectés
    a, by, bx, bd, area, top, diam, mean, dens = (v[k:] for v in (a, by, bx, bd, area, top, diam, mean, dens))
    onb = a[:, 1] / np.maximum(a[:, 0], 1)
    ok = (diam >= p["dmin"]) & (top >= p["hmin"]) & (top < 34) & (top < 5.5 * diam + 2) & (onb < 0.6) & (bx >= 0) & (bd * CELL < np.maximum(2.5, diam * 0.6))
    # Petit objet : balcon, cabanon, clôture ou arbuste. On exige la signature nette de la végétation.
    ok &= (diam >= 3) | (a[:, 8] > 0.65 * a[:, 6]) & (onb < 0.2) & (top >= 4.5)
    # Près d'un bâtiment, une forme très élancée est un coin de façade ou un mât
    ok &= (a[:, 9] < 0.3 * a[:, 0]) | (top < 2.6 * diam + 4)
    slim = mean / np.maximum(top, 1)
    # Feuillus de l'inventaire mesurés dans la même tuile : ils disent à quoi ressemble un feuillu dans ce relevé
    ref = good & (inv["src"][ks] == INV) & (inv["type"][ks] == DECIDUOUS) & (base[0] > 4)
    cut = conifer_cut(conifer_score(*(v[ref] for v in base)), conifer_score(top, diam, dens, slim)[ok & (top > 4)])
    B = {
        "x": X0 + (bx[ok] + 0.5) * CELL, "y": Y0 + (by[ok] + 0.5) * CELL, "h": top[ok], "d": diam[ok] * 1.05,
        "type": lidar_type(top, diam, dens, slim, cut)[ok], "src": np.full(ok.sum(), LIDAR, "u1"), "sp": np.zeros(ok.sum(), "u2"), "dhp": np.zeros(ok.sum(), "u1"),
    }
    out = {c: np.concatenate([A[c], B[c]]) for c in A}
    if not known:
        out["dens"], out["slim"] = dens[ok], slim[ok]
    return own(out, tx, ty)


def conifer_score(h, d, dens, slim):
    """Ressemblance à un conifère : houppier dense en points et effilé. Régression logistique calée sur 17 000 arbres
    inventoriés, relevé sans feuilles (aire sous la courbe 0,91)."""
    d, h = np.maximum(d, 0.5), np.maximum(h, 1)
    return 1.56 + 1.15 * dens + 2.87 * np.log(h / d) - 8.03 * slim - 0.125 * h


def conifer_cut(known, found):
    """Seuil de la tuile. Au centre, 1,6 donne un rappel de 0,5 et 5 % de faux positifs. Mais une partie du relevé a été volée avec
    des feuilles (Verdun, île des Soeurs) : tout y paraît dense. On remonte donc le seuil pour garder 5 % de faux positifs parmi les
    feuillus inventoriés sur place ; sans inventaire, une part de conifères au-dessus du quart est ramenée à 12 %."""
    if len(known) >= 40:
        return max(1.6, float(np.quantile(known, 0.95)))
    if len(found) >= 100 and (found > 1.6).mean() > 0.25:
        return float(np.quantile(found, 0.88))
    return 1.6


def lidar_type(h, d, dens, slim, cut=1.6):
    return np.where((conifer_score(h, d, dens, slim) > cut) & (h > 4), CONIFER, DECIDUOUS).astype("u1")


def tile_mask(tx, ty):
    f = OUT / "mask" / f"{tx}_{ty}.npz"
    if not f.exists():
        return np.zeros((N, N), "u1")
    b = np.unpackbits(np.load(f)["m"], axis=-1)
    return b[0] | b[1] << 1


def own(c, tx, ty):
    """Ne garde que les arbres dont le pied est dans la tuile."""
    k = (np.floor(c["x"] / 1000) == tx) & (np.floor(c["y"] / 1000) == ty)
    return {n: v[k] for n, v in c.items()}


def detect_tile(t):
    tx, ty = t
    f = OUT / "tile" / f"{tx}_{ty}.npz"
    sig = around(tx, ty)
    stamp = VERSION << 9 | sig
    if f.exists() and int(np.load(f)["stamp"]) == stamp:
        return t, None
    c = detect(tx, ty, sig)
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix(".tmp.npz")
    np.savez_compressed(tmp, stamp=stamp, **{k: v.astype("f8" if k in "xy" else "f4") if v.dtype.kind == "f" else v for k, v in c.items()})
    tmp.replace(f)
    return t, [int((c["src"] == s).sum()) for s in (INV, OSM, LIDAR)]


# ------------------------------------------------------------------------------------------------- 4. tuiles
F1 = 0.40  # part des arbres présente au LOD 1 : doit égaler KEEP1 dans src/engine/layers/trees/index.ts
CL, CL3 = 31.25, 62.5  # maille des massifs (m) aux LOD 1 et 2, puis au LOD 3


def hash01(a, b, salt=0):
    """Bruit déterministe dans [0, 1[ à partir de deux entiers."""
    h = (np.asarray(a, "i8") * 73856093 ^ np.asarray(b, "i8") * 19349663 ^ salt * 83492791) & 0xFFFFFFFF
    h = ((h ^ h >> 16) * 0x45D9F3B) & 0xFFFFFFFF
    h = ((h ^ h >> 16) * 0x45D9F3B) & 0xFFFFFFFF
    return ((h ^ h >> 16) & 0xFFFFFF) / 16777216.0


def prefix_key(x, y, size, cell):
    """Clé de tri dans [0, 1[ : les lignes de clé < f forment un échantillon stratifié (une part f de chaque maille),
    les plus gros arbres de la maille d'abord."""
    if not len(x):
        return np.zeros(0)
    cx, cy = np.floor(x / cell).astype("i8"), np.floor(y / cell).astype("i8")
    u = hash01(np.round(x * 10), np.round(y * 10), 7)
    c = cx * 1_000_003 + cy
    o = np.lexsort((-size * (0.75 + 0.5 * u), c))
    _, start, n = np.unique(c[o], return_index=True, return_counts=True)
    rank = np.empty(len(x))
    rank[o] = np.arange(len(x)) - np.repeat(start, n)
    cnt = np.empty(len(x))
    cnt[o] = np.repeat(n, n)
    return (rank + hash01(cx, cy, 3)) / cnt


def order(key, x):
    """Ordre des lignes : par vingtième de rang, puis d'ouest en est. Le préfixe reste juste et les écarts entre lignes
    sont petits, donc le fichier aussi. F1 tombe sur une limite de bloc."""
    return np.lexsort((x, np.floor(key * 20)))


def quant(x, y, z, lod, tx, ty, step=0.125):
    """Position i16 x 3, arrondie à step mètres (12 cm pour les troncs relevés, 50 cm, la maille du LiDAR, pour les autres)."""
    size = (500, 1000, 2000, 4000)[lod]
    q = size / 32000
    k = np.maximum(np.round(step / q), 1)
    r = lambda a, k: np.clip(np.round(a / k) * k, -32760, 32760).astype("i2")
    return np.c_[r((x - (tx + 0.5) * size) / q, k), r(z * 64, 8), r(-(y - (ty + 0.5) * size) / q, k)]


def clumps(c, z, CL):
    """Massifs : par maille de CL mètres, un dôme d'aire égale au couvert des couronnes, posé entre leur
    barycentre et le plus gros arbre : la trame de la grille ne se voit pas."""
    if not len(c["x"]):
        return np.zeros((0, 5))
    i, j = np.floor(c["x"] / CL).astype("i8"), np.floor(c["y"] / CL).astype("i8")
    a = np.pi / 4 * c["d"] ** 2
    _, k = np.unique(i * 100_003 + j, return_inverse=True)
    s = lambda v: np.bincount(k, v)
    A = s(a)
    cover = 1 - np.exp(-A / CL ** 2)  # chevauchement des couronnes
    o = np.lexsort((c["d"] * c["h"], k))
    big = o[np.r_[np.flatnonzero(np.diff(k[o])), len(o) - 1]]  # le plus gros de chaque maille
    x, y = (0.35 * s(a * c[n]) / A + 0.65 * c[n][big] for n in "xy")
    size = (1 + 0.42 * cover) * (0.88 + 0.24 * hash01(np.round(x), np.round(y), 5))
    out = np.c_[x, y, s(a * z) / A, s(a * c["h"]) / A, 2 * np.sqrt(cover * CL ** 2 / np.pi) * size]
    return out[cover > 0.05]


def context_clumps(tx, ty, dtm, CL):
    """Hors du relevé LiDAR (Laval, Rive-Sud) : massifs dans les boisés cartographiés par OSM, sans arbres individuels."""
    import shapely

    tree, geoms = _woods()
    X, Y = tx * 1000, ty * 1000
    g = geoms[tree.query(shapely.box(X, Y, X + 1000, Y + 1000))]
    if not len(g):
        return np.zeros((0, 5))
    n = round(1000 / CL)
    i, j = (v.ravel() for v in np.meshgrid(np.arange(n), np.arange(n)))
    gi, gj = i + tx * n, j + ty * n
    x, y = X + (i + 0.5 + 0.7 * (hash01(gi, gj, 11) - 0.5)) * CL, Y + (j + 0.5 + 0.7 * (hash01(gi, gj, 13) - 0.5)) * CL
    u = shapely.union_all(g)
    shapely.prepare(u)
    k = shapely.contains_xy(u, x, y)
    x, y, r = x[k], y[k], hash01(gi[k], gj[k], 17)
    return np.c_[x, y, dtm.sample(x, y), 9 + 5 * r, CL * (1.05 + 0.25 * r)]


@lru_cache(1)
def _woods():
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    import shapely

    from .common.geo import geoms_lonlat_to_local

    t = pq.read_table(WORK / "ov/land.parquet", columns=["geometry"], filters=pc.field("class").isin(["wood", "forest"]))
    g = shapely.from_wkb(t["geometry"].to_numpy(zero_copy_only=False))
    g = geoms_lonlat_to_local(shapely.make_valid(g[np.isin(shapely.get_type_id(g), (3, 6))]))
    return shapely.STRtree(g), g


def clump_cols(c, lod, tx, ty, flag):
    u8 = lambda v: np.clip(np.round(v), 0, 255).astype("u1")
    x, y, z = quant(c[:, 0], c[:, 1], c[:, 2], lod, tx, ty, 1.0).T
    return {"cx": x, "cy": y, "cz": z, "ch": u8(c[:, 3] / 0.2), "cw": u8(c[:, 4] / 0.5), "ck": flag.astype("u1")}


def tree_cols(lod, tx, ty, c, z, i):
    """Colonnes des arbres i ; la taille des arbres détectés est arrondie à 40 cm, comme leur mesure le permet."""
    free = c["src"][i] == LIDAR
    x, y, zq = quant(c["x"][i], c["y"][i], z[i], lod, tx, ty, np.where(free, 0.5, 0.125)).T
    g = np.where(free, 2, 1)
    u8 = lambda v: np.clip(np.round(v / 0.2 / g) * g, 0, 255).astype("u1")
    return {"px": x, "py": y, "pz": zq, "h": u8(c["h"][i]), "w": u8(c["d"][i]), "k": (c["type"][i] | c["src"][i] << 2).astype("u1")}


def squeeze(blob):
    """gzip avec une table de Huffman par tableau (et par plan d'octets) : 19 % de moins, même décodeur."""
    n = 8 + int(np.frombuffer(blob, "<u4", 1, 4)[0])
    cuts = [n]
    for a in json.loads(blob[8:n])["arrays"].values():
        cuts += [n + a["o"] + a["l"] // 2] * (a["e"] and a["t"] == "i2") + [n + a["o"] + a["l"]]
    z, out, p = zlib.compressobj(9, zlib.DEFLATED, 31), [], 0
    for q in [*cuts, len(blob)]:
        if q > p:
            out += [z.compress(blob[p:q]), z.flush(zlib.Z_BLOCK)]
            p = q
    return b"".join([*out, z.flush()])


def write(lod, tx, ty, cols, z, top):
    """Écrit la tuile, ou l'efface si elle est vide."""
    n = max((len(v) for v in cols.values()), default=0)
    f = DATA / "trees" / str(lod) / f"{tx}_{ty}.bin"
    if not n:
        f.unlink(missing_ok=True)
        return 0
    data = squeeze(pack({"ymin": round(float(z.min()), 1), "ymax": round(float((z + top).max()), 1)}, cols, delta=("px", "py", "pz", "cx", "cy", "cz")))
    f.parent.mkdir(parents=True, exist_ok=True)
    tmp = f.with_suffix(".tmp")
    tmp.write_bytes(data)
    tmp.replace(f)
    return len(data)


_D = {}


def pack_tile(t):
    """Une tuile de 1 km : LOD 1, ses quatre LOD 0, et ses massifs mis de côté pour les LOD 2 et 3."""
    tx, ty = t
    dtm = _D.setdefault("dtm", DTM())
    f = OUT / "tile" / f"{tx}_{ty}.npz"
    c = dict(np.load(f))
    stamp = PACK << 16 | int(c.pop("stamp"))
    context = (tx, ty) not in harvest_index()
    done = OUT / "clump" / f"{tx}_{ty}.npz"
    if done.exists() and int(np.load(done)["stamp"]) == stamp:
        return 0
    x, y = c["x"], c["y"]
    z = dtm.sample(x, y)
    size = c["d"] ** 2 * c["h"]
    # Tri stratifié : maille de 50 m, multiple commun des tuiles de 500 m et de 1 km
    key = prefix_key(x, y, size, 50)
    o = order(key, x)
    c, z, key = {k: v[o] for k, v in c.items()}, z[o], key[o]
    x, y = c["x"], c["y"]
    far = {}
    for lod, cl in ((2, CL), (3, CL3)):
        C = clumps(c, z, cl)
        flag = np.zeros(len(C), "u1")
        if context:
            W = context_clumps(tx, ty, dtm, CL3)
            C, flag = np.r_[C, W], np.r_[flag, np.ones(len(W), "u1")]
        ck = prefix_key(C[:, 0], C[:, 1], C[:, 4], 5 * cl)
        o = order(ck, C[:, 0])
        far |= {f"C{lod}": C[o], f"flag{lod}": flag[o], f"key{lod}": ck[o]}
    C, flag = far["C2"], far["flag2"]
    total = 0
    for qx in (0, 1):
        for qy in (0, 1):
            X, Y = 2 * tx + qx, 2 * ty + qy
            i = (np.floor(x / 500) == X) & (np.floor(y / 500) == Y)
            cols = tree_cols(0, X, Y, c, z, i) | {"e": c["sp"][i], "d": c["dhp"][i]} if i.any() else {}
            zz, hh = z[i], c["h"][i]
            if context and len(x):  # sinon le LOD 1 n'est jamais subdivisé et suffit
                w = (flag == 1) & (np.floor(C[:, 0] / 500) == X) & (np.floor(C[:, 1] / 500) == Y)
                if w.any():
                    cols |= clump_cols(C[w], 0, X, Y, flag[w])
                    zz, hh = np.r_[zz, C[w, 2]], np.r_[hh, C[w, 3]]
            total += write(0, X, Y, cols, zz, hh)
    i = key < F1
    cols = tree_cols(1, tx, ty, c, z, i) if i.any() else {}
    if len(C):
        cols |= clump_cols(C, 1, tx, ty, flag)
    total += write(1, tx, ty, cols, np.r_[z[i], C[:, 2]], np.r_[c["h"][i], C[:, 3]])
    done.parent.mkdir(parents=True, exist_ok=True)
    tmp = done.with_suffix(".tmp.npz")
    np.savez_compressed(tmp, stamp=stamp, **far)
    tmp.replace(done)
    return total


def pack_far(tiles):
    """LOD 2 et 3 : les massifs seuls, par regroupement des tuiles de 1 km."""
    for lod, f in ((2, 2), (3, 4)):
        for tx, ty in sorted({(x // f, y // f) for x, y in tiles}):
            parts = [np.load(p) for i in range(f) for j in range(f) if (p := OUT / "clump" / f"{tx * f + i}_{ty * f + j}.npz").exists()]
            C, flag, key = (np.concatenate([z[f"{n}{lod}"] for z in parts]) for n in ("C", "flag", "key"))
            o = order(key, C[:, 0])
            C = C[o]
            write(lod, tx, ty, clump_cols(C, lod, tx, ty, flag[o]) if len(C) else {}, C[:, 2], C[:, 3])


def run(fn, items, workers, label):
    t0, n = time.time(), 0
    if workers <= 1:
        it = map(fn, items)
    else:
        ex = ProcessPoolExecutor(workers, max_tasks_per_child=60)
        it = (f.result() for f in as_completed([ex.submit(fn, i) for i in items]))
    for r in it:
        n += 1
        if n % 25 == 0 or n == len(items):
            print(f"{label} {n}/{len(items)} {time.time() - t0:.0f} s", flush=True)
        yield r


def main():
    a = argparse.ArgumentParser()
    a.add_argument("--bbox", default=",".join(map(str, EXTENT)))
    a.add_argument("--workers", type=int, default=2)
    a.add_argument("--only", choices=("detect", "pack"))
    v = sys.argv[1:]
    if "--bbox" in v:  # argparse prend une valeur négative pour une option
        i = v.index("--bbox")
        v[i:i + 2] = ["--bbox=" + v[i + 1]]
    a = a.parse_args(v)
    b = [float(v) for v in a.bbox.split(",")]
    tiles = [(x, y) for x in range(int(b[0] // 1000), int(-(-b[2] // 1000))) for y in range(int(b[1] // 1000), int(-(-b[3] // 1000)))]
    inventory()
    keys = set(_inv()["key"].tolist())
    known = [t for t in tiles if t in harvest_index() or t[0] * 1000 + t[1] in keys]
    # Voisines rapprochées : le cache de grilles sert presque à chaque fois
    known.sort(key=lambda t: (t[1] // 3, t[0], t[1]))
    if a.only != "pack":
        masks([t for t in known if t in harvest_index()])
        n = np.zeros(4, int)
        for _, r in run(detect_tile, known, a.workers, "détection"):
            if r:
                n += [1, *r]
        print(f"{n[0]} tuiles recalculées : {n[1]} arbres inventoriés, {n[2]} OSM, {n[3]} LiDAR ; {sum(ready(*t) for t in known)}/{sum(t in harvest_index() for t in known)} tuiles moissonnées")
    if a.only != "detect":
        empty = {k: np.zeros(0, t) for k, t in dict(x="f8", y="f8", h="f4", d="f4", type="u1", src="u1", sp="u2", dhp="u1").items()}
        (OUT / "tile").mkdir(parents=True, exist_ok=True)
        for tx, ty in tiles:  # tuiles de contexte sans aucun arbre connu : massifs seulement
            f = OUT / "tile" / f"{tx}_{ty}.npz"
            if not f.exists():
                np.savez_compressed(f, stamp=VERSION << 9, **empty)
        size = sum(run(pack_tile, tiles, a.workers, "tuiles"))
        pack_far(tiles)
        m = write_manifest("trees", {"species": json.loads((OUT / "species.json").read_text("utf8"))})
        for l in m["levels"]:
            print(f"LOD {l['lod']} : {len(l['tiles'])} tuiles, {sum(v[0] for v in l['tiles'].values()) / 1e6:.2f} Mo")
        print(f"{size / 1e6:.2f} Mo écrits aux LOD 0 et 1")


if __name__ == "__main__":
    sys.exit(main())
