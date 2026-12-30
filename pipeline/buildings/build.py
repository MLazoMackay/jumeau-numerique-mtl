"""Bâtiments : toits LiDAR (roofer), emprises et maquettes vers public/data/buildings/.

  python -m pipeline.buildings [--bbox lx0,ly0,lx1,ly1] [--workers 2] [--force]

Reprise : une tuile de 1 km n'est refaite que si ses sources ou ce code ont changé ; seules les tuiles dont la moisson
LiDAR est terminée (harvest/<tuile>/ok) sont traitées. Relancer la même commande complète donc ce qui manque.
Autour de l'agglomération (Laval, Rive-Sud), les emprises Overture sont extrudées comme décor, du LOD 1 au LOD 3.
Étapes : attributs (une fois), LOD 0 et 1 par tuile de 1 km, puis LOD 2 et 3 à partir des paliers gardés dans $MTL_WORK/bld.
"""
import argparse
import gzip
import hashlib
import json
import sys
import time
import traceback
from concurrent.futures import ProcessPoolExecutor, as_completed
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from zlib import crc32

import numpy as np
import shapely

from ..common.geo import EXTENT, crs_to_local
from ..common.tiles import DATA, SIZES, WORK, write_blob, write_manifest, write_tile
from . import attrs, coarse, missing, relief
from .mesh import LOD0, LOD1, Net, Part, clean, flat, visible_walls

OUT = WORK / "bld"
MAQ = WORK / "maquette"
SINK = 1.0  # m sous le point le plus bas du terrain autour de l'emprise
CODE = hashlib.sha1(b"".join(p.read_bytes() for p in sorted(Path(__file__).parent.glob("*.py")))).hexdigest()[:10]
_S = {}


def state():
    """Données communes, chargées une fois par processus."""
    if not _S:
        import geopandas as gpd
        import pandas as pd

        from ..common.dtm import DTM

        t = gpd.read_parquet(WORK / "tiles.parquet", columns=["lx", "ly", "geometry"])
        ex = MAQ / "landmarks_exclus.json"
        x = json.loads(ex.read_text()) if ex.exists() else []
        _S.update(dtm=DTM(), giants=clean_text(pd.read_parquet(OUT / "attrs.parquet", filters=[("giant", "=", True)])),
                  name={(int(r.lx // 1000), int(r.ly // 1000)): k for k, r in t.iterrows()},
                  exclus=set(x if isinstance(x, list) else x.get("ids", [])))
    return _S


def clean_text(a):
    for c in ("name", "street"):
        a[c] = a[c].astype(object).where(a[c].notna(), None)
    return a


def rows(tx, ty):
    """Emprises de la tuile et de ses huit voisines (agglomération et contexte) : les fichiers sont triés par tuile."""
    import pandas as pd

    q = [("ty", ">=", ty - 1), ("ty", "<=", ty + 1), ("tx", ">=", tx - 1), ("tx", "<=", tx + 1)]
    t = [pd.read_parquet(OUT / f"{f}.parquet", filters=q) for f in ("attrs", "contexte")]
    return clean_text(pd.concat([x for x in t if len(x)] or t[:1], ignore_index=True))


def sources(tx, ty):
    """Fichiers dont dépend une tuile de 1 km."""
    s = state()
    f = [(tx, ty)] + [k for k in giant_homes(tx, ty) if k != (tx, ty)]
    p = [WORK / "harvest" / s["name"][k] / "ok" for k in f if k in s["name"]]
    return p + [MAQ / f"{tx}_{ty}.npz", MAQ / "landmarks_exclus.json", OUT / "attrs.parquet", OUT / "contexte.parquet"]


def harvested(k):
    n = state()["name"].get(k)
    return n is not None and (WORK / "harvest" / n / "ok").exists()


def giant_homes(tx, ty):
    a = state()["giants"]
    m = (a.x0 < tx * 1000 + 1000) & (a.x1 > tx * 1000) & (a.y0 < ty * 1000 + 1000) & (a.y1 > ty * 1000)
    return sorted({(int(x), int(y)) for x, y in zip(a.tx[m], a.ty[m])})


def signature(tx, ty):
    s = "|".join(f"{p.name}{p.stat().st_mtime_ns}" if p.exists() else "-" for p in sources(tx, ty))
    return hashlib.sha1((CODE + s).encode()).hexdigest()[:16]


def roofs(tx, ty, only=None):
    """{id: pans LoD 2.2}, pans = listes d'anneaux (n, 3) en repère local. Omet les bâtiments que roofer réduit à une boîte."""
    from ..harvest import affine

    p = WORK / "harvest" / state()["name"].get((tx, ty), "?") / "roofs.jsonl.gz"
    out, T = {}, None
    if not p.exists():
        return out
    to_local = crs_to_local("EPSG:2959")
    go = None
    with gzip.open(p, "rt") as f:
        for l in f:
            if l.startswith('{"CityObjects":{},') or '"type":"CityJSON"' in l[-400:]:
                T = json.loads(l)["transform"]
                continue
            if '"CityJSONFeature"' not in l:
                continue
            o = json.loads(l)
            if only is not None and o["id"] not in only:
                continue
            if o["CityObjects"][o["id"]]["attributes"].get("rf_extrusion_mode") != "standard":
                continue
            V = np.array(o["vertices"], float).reshape(-1, 3) * T["scale"] + T["translate"]
            if not len(V):
                continue
            if go is None:
                c = V[0, :2].round(-2)
                go = affine(to_local, (c[0] - 1500, c[1] - 1500, c[0] + 1500, c[1] + 1500)) if only is None else to_local
            V[:, 0], V[:, 1] = go(V[:, 0], V[:, 1])
            r = []
            for c in o["CityObjects"].values():
                for g in c.get("geometry", ()):
                    if g["type"] == "Solid" and g["lod"] == "2.2":
                        sf = g["semantics"]["surfaces"]
                        r += [[V[k] for k in b] for b, v in zip(g["boundaries"][0], g["semantics"]["values"][0]) if sf[v]["type"] == "RoofSurface"]
            if r:
                out[o["id"]] = r
    return out


def level(parts):
    """Paliers du LOD 1 : les faibles pentes deviennent plates à leur altitude moyenne, les vrais versants restent."""
    out = []
    for p in parts:
        c = shapely.get_coordinates(p.poly.exterior)
        z = p.z(c[:, 0], c[:, 1])
        out.append(flat(p.poly, p.z(*shapely.get_coordinates(p.poly.centroid)[0])) if np.ptp(z) < 1.6 else p)
    return out


def shell(roof, g, grid, x0, y0, dtm):
    """Pans nettoyés (LOD 0, LOD 1) d'un bâtiment, d'après roofer ou, à défaut, les paliers de la grille LiDAR. ([], []) sinon."""
    o = LOD0
    if not roof and g.area > 150 and grid is not None:
        roof = [f for p in shapely.get_parts(g) if p.geom_type == "Polygon" for f in relief.faces(p, grid, x0, y0, dtm) or []]
        o = relief.OPT
    if not roof:
        return [], []
    p0 = clean(roof, o)
    return p0, level(clean([[np.column_stack([c := shapely.get_coordinates(r)[:-1], p.z(c[:, 0], c[:, 1])]) for r in (p.poly.exterior, *p.poly.interiors)] for p in p0], LOD1))


def cut(b, tx, ty, margin):
    """Découpe un bâtiment selon la grille de 500 m. Les cases du bord débordent de `margin` hors de la tuile de 1 km."""
    out = []
    for ix in (2 * tx, 2 * tx + 1):
        for iy in (2 * ty, 2 * ty + 1):
            q = shapely.box(ix * 500 - margin * (ix == 2 * tx), iy * 500 - margin * (iy == 2 * ty), ix * 500 + 500 + margin * (ix > 2 * tx), iy * 500 + 500 + margin * (iy > 2 * ty))
            p0, p1 = ([p._replace(poly=k) for p in l for k in shapely.get_parts(shapely.intersection(p.poly, q)) if k.geom_type == "Polygon" and k.area > 0.5] for l in (b["p0"], b["p1"]))
            if p0:
                out.append({**b, "p0": p0, "p1": p1 or p0, "cell": (ix, iy)})
    return out


def cell_of(c, tx, ty):
    return tuple(int(min(max(v // 500, 2 * t), 2 * t + 1)) for v, t in zip(c, (tx, ty)))


def fits(lo, hi, cell):
    """Le rectangle tient-il dans le domaine quantifié d'une tuile LOD 0 (± 511 m autour du centre) ?"""
    return all(l > c * 500 - 255 and h < c * 500 + 755 for l, h, c in zip(lo, hi, cell))


def fallback(g, a, grid, x0, y0):
    """Hauteurs des emprises sans toit reconstruit : LiDAR, puis Overture, puis étages, puis voisins. Renvoie (h, source)."""
    from affine import Affine
    from rasterio.features import rasterize

    n = len(g)
    h, src = np.full(n, np.nan), np.zeros(n, "u1")
    if n and grid is not None:
        lab = rasterize([(p, i + 1) for i, p in enumerate(g)], grid.shape, transform=Affine(0.5, 0, x0, 0, 0.5, y0), dtype="i4")
        k = np.flatnonzero(lab.ravel())
        l, v = lab.ravel()[k] - 1, grid.ravel()[k]
        o = np.argsort(l, kind="stable")
        l, v = l[o], v[o]
        for s, e in zip(*(lambda c: (np.r_[0, c], np.r_[c, len(l)]))(np.flatnonzero(np.diff(l)) + 1)):
            w = v[s:e]
            hit = w[w > 15]
            if e > s and len(hit) > 0.25 * (e - s):
                h[l[s]], src[l[s]] = np.percentile(hit, 65) / 10, 1
    m = np.isnan(h) & (a.height.values > 2)
    h[m], src[m] = np.minimum(a.height.values[m], 60), 2
    m = np.isnan(h) & (a.floors.values > 0)
    h[m], src[m] = np.minimum(a.floors.values[m], 60) * 3.0 + 0.5, 3
    return h, src


def morton(x, y):
    def s(v):
        v = v.astype("u8") & 0xFFFF
        for k, m in ((8, 0x00FF00FF), (4, 0x0F0F0F0F), (2, 0x33333333), (1, 0x55555555)):
            v = (v | (v << np.uint64(k))) & np.uint64(m)
        return v
    return s(x) | (s(y) << np.uint64(1))


def pack(items, lod, tx, ty):
    """items : (sommets, triangles, sol, classe, graine). Quantifie, retire les triangles dégénérés, ordonne pour gzip."""
    S = SIZES[lod]
    q = S / 32000
    cx, cy = (tx + 0.5) * S, (ty + 0.5) * S
    P, C, G, H, I, end = [], [], [], [], [], []
    nv = ni = 0
    for v, t, ground, cls, seed in items:
        if len(t):
            p = np.column_stack([np.round((v[:, 0] - cx) / q), np.round(v[:, 2] * 64), np.round(-(v[:, 1] - cy) / q)])
            if np.abs(p).max() > 32767:
                raise ValueError(f"tuile {lod}/{tx}_{ty} : bâtiment hors du domaine quantifié ({np.abs(p).max():.0f})")
            p, inv = np.unique(p.astype("i4"), axis=0, return_inverse=True)
            t = inv.reshape(-1)[t]
            t = t[(t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])]
        if len(t):
            # sommets numérotés dans l'ordre de première apparition : deltas courts
            u, first, inv = np.unique(t.ravel(), return_index=True, return_inverse=True)
            rank = np.empty(len(u), int)
            rank[np.argsort(first)] = np.arange(len(u))
            w = np.empty(len(u), int)
            w[rank] = u
            p = p[w]
            I.append(rank[inv.reshape(-1)] + nv)
            P.append(p)
            H.append(np.clip(np.round((p[:, 1] / 64 - ground) * 10), 0, 65535))
            C.append(np.full(len(p), cls, "u1"))
            G.append(np.full(len(p), seed, "u1"))
            nv += len(p)
            ni += len(I[-1])
        end.append(ni)
    if not P:
        return None
    P = np.concatenate(P).astype("i2")
    y = P[:, 1] / 64
    lo, hi = P.min(0).tolist(), P.max(0).tolist()
    return ({"ymin": float(y.min()), "ymax": float(y.max()), "box": [lo[0], lo[2], hi[0], hi[2]]},
            {"position": P, "aClass": np.concatenate(C), "aSeed": np.concatenate(G), "aH": np.concatenate(H).astype("u2"), "index": np.concatenate(I).astype("u4")},
            np.array(end, "u4"))


DELTA = ("position", "aH", "index", "bEnd")


def tile(tx, ty):
    """LOD 0 et 1 d'une tuile de 1 km, plus les paliers pour les niveaux lointains. Sans LiDAR (contexte, ou extraction à venir) : pas de LOD 0."""
    s = state()
    sig = signature(tx, ty)
    done = OUT / "done" / f"{tx}_{ty}.json"
    if done.exists() and json.loads(done.read_text())["sig"] == sig:
        return None
    t0 = time.time()
    x0, y0 = tx * 1000, ty * 1000
    A = rows(tx, ty)
    a = A[(A.tx == tx) & (A.ty == ty) & ~A.id.isin(s["exclus"]) & ~A.giant.astype(bool)]
    foot = np.array(shapely.from_wkb(a.g.values), object)
    R = roofs(tx, ty)
    lidar = harvested((tx, ty))
    grid = np.load(WORK / "harvest" / s["name"][tx, ty] / "grid.npz")["bld_h"] if lidar else None
    P0, P1, src = [], [], np.zeros(len(a), "u1")
    todo = []
    for i, (k, g) in enumerate(zip(a.id.values, foot)):
        r = R.pop(k, None)
        p0, p1 = shell(r, g, grid, x0, y0, s["dtm"])
        if not p0:
            todo.append(i)
        elif not r:
            src[i] = 5
        P0.append(p0)
        P1.append(p1)
    del R
    # Terrain sous chaque emprise
    n = len(a)
    c, own = shapely.get_coordinates(foot, return_index=True) if n else (np.zeros((0, 2)), np.zeros(0, int))
    z = s["dtm"].sample(c[:, 0], c[:, 1])
    low = np.full(n, np.inf)
    np.minimum.at(low, own, z)
    med = np.bincount(own, z, minlength=n) / np.maximum(np.bincount(own, minlength=n), 1)
    todo = np.array(todo, int)
    h, sr = fallback(foot[todo], a.iloc[todo], grid, x0, y0)
    if len(todo):
        # hauteurs connues de la tuile, reconstruites ou non, pour estimer les autres
        top = np.array([max(q.hi for q in P0[i]) - 0.2 - med[i] if P0[i] else np.nan for i in range(n)])
        top[todo] = h
        good = np.flatnonzero(~np.isnan(top))
        m = np.isnan(h)
        if m.any() and len(good):
            from scipy.spatial import cKDTree
            ctr = shapely.get_coordinates(shapely.centroid(foot))
            _, nb = cKDTree(ctr[good]).query(ctr[todo[m]], k=min(7, len(good)))
            est = np.median(top[good][nb.reshape(m.sum(), -1)], axis=1)
            h[m] = np.clip(np.where(a.area.values[todo[m]] < 40, 3, est), 3, 15)
        h = np.where(np.isnan(h), 6.0, h)
        for i, hh, q in zip(todo, h, sr):
            g = shapely.simplify(foot[i], 0.25)
            pp = [flat(p, med[i] + hh) for p in shapely.get_parts(g) if p.geom_type == "Polygon"]
            P0[i], P1[i], src[i] = pp, pp, q or 4
    B = [dict(p0=P0[i], p1=P1[i], base=low[i] - SINK, low=low[i], ground=med[i], cls=int(a.cls.values[i]), kind=int(a.kind.values[i]),
              seed=crc32(a.id.values[i].encode()) & 255, id=a.id.values[i], name=a["name"].values[i], street=a.street.values[i], shops=int(a.shops.values[i]), area=float(a.area.values[i])) for i in range(n)]
    # Bâtiments absents des emprises (masque : toutes les emprises qui touchent la tuile)
    m = (A.x0.values < x0 + 1002) & (A.x1.values > x0 - 2) & (A.y0.values < y0 + 1002) & (A.y1.values > y0 - 2)
    found = missing.find(grid, x0, y0, shapely.from_wkb(A.g.values[m])) if lidar else []
    for i, (g, hh) in enumerate(found):
        c = shapely.get_coordinates(g)
        z = s["dtm"].sample(c[:, 0], c[:, 1])
        k = f"lidar-{tx}_{ty}-{i}"
        pp = [flat(g, float(np.median(z)) + hh)]
        B.append(dict(p0=pp, p1=pp, base=z.min() - SINK, low=float(z.min()), ground=float(np.median(z)), cls=0, kind=0, seed=crc32(k.encode()) & 255, id=k, name=None, street=None, shops=0, area=g.area))
    # Très grands bâtiments : découpés selon la grille, pour rester dans le domaine quantifié
    for hx, hy in giant_homes(tx, ty):
        ga = s["giants"]
        ga = ga[(ga.tx == hx) & (ga.ty == hy) & ~ga.id.isin(s["exclus"])]
        gr = roofs(hx, hy, set(ga.id))
        for r in ga.itertuples():
            f = shapely.from_wkb(r.g)
            c = shapely.get_coordinates(f)
            z = s["dtm"].sample(c[:, 0], c[:, 1])
            hg = np.load(WORK / "harvest" / s["name"][hx, hy] / "grid.npz")["bld_h"] if harvested((hx, hy)) else None
            p0, p1 = shell(gr.get(r.id), f, hg, hx * 1000, hy * 1000, s["dtm"])
            if not p0:
                p0 = p1 = [flat(f, float(np.median(z)) + 9)]
            B += cut(dict(p0=p0, p1=p1, base=z.min() - SINK, low=float(z.min()), ground=float(np.median(z)), cls=int(r.cls), kind=int(r.kind), seed=crc32(r.id.encode()) & 255,
                          id=r.id, name=r.name, street=r.street, shops=int(r.shops), area=float(r.area)), tx, ty, 0)
    # Bâtiments longs (hangars du port, usines) qui sortent du domaine de leur tuile de 500 m
    keep = []
    for b in B:
        if "cell" in b:
            keep.append(b)
            continue
        q = shapely.multipolygons([p.poly for p in b["p0"]])
        b["ctr"] = shapely.get_coordinates(shapely.centroid(q))[0]
        e = shapely.bounds(q)
        keep += [b] if fits(e[:2], e[2:], cell_of(b["ctr"], tx, ty)) else cut(b, tx, ty, 250)
    B = keep
    # Maquettes améliorées (LOD 0 seulement)
    maq, refused = {}, []
    if (MAQ / f"{tx}_{ty}.npz").exists():
        z = np.load(MAQ / f"{tx}_{ty}.npz")
        o, xyz = z["tri_offset"], z["xyz"].reshape(-1, 3).astype(float) + (x0, y0, 0)
        for i, k in enumerate(z["id"]):
            v = xyz[3 * o[i]:3 * o[i + 1]]
            if len(v):
                maq[k.decode() if isinstance(k, bytes) else str(k)] = v
    t1 = time.time()
    N0 = [Net(b["p0"], LOD0.snap) for b in B]
    for b, nn, hid in zip(B, N0, visible_walls(N0)):
        b["ctr"] = shapely.get_coordinates(shapely.centroid(shapely.multipolygons([p.poly for p in b["p0"]])))[0]
        v = maq.get(b["id"])
        if v is not None and ("cell" in b or not fits(v[:, :2].min(0), v[:, :2].max(0), cell_of(b["ctr"], tx, ty)) or v[:, 2].max() > 500):
            refused.append(b["id"])
            v = None
        if v is not None:
            b["m0"] = (v, np.arange(len(v)).reshape(-1, 3))
        else:
            b["m0"] = nn.mesh(b["base"], hid)
        b["top"] = float(b["m0"][0][:, 2].max()) if len(b["m0"][0]) else b["ground"]
    for b in B:  # une tour de bureaux ou de logements reste grise malgré le café du rez-de-chaussée
        if b["cls"] == attrs.COM and b["top"] - b["ground"] > 32 and b["shops"] < 5 and b["kind"] != attrs.K["Hôtel"]:
            b["cls"] = attrs.R
    N1 = [Net(b["p1"], LOD1.snap) for b in B]
    for b, nn, hid in zip(B, N1, visible_walls(N1)):
        b["m1"] = nn.mesh(b["base"], hid)
    if B:
        ctr = np.array([b["ctr"] for b in B])
        q = np.clip((ctr - (x0 - 500, y0 - 500)) * 32, 0, 65535)
        B = [B[i] for i in np.argsort(morton(q[:, 0], q[:, 1]), kind="stable")]
    st = {"bat": len(B), "repli": dict(zip(("lidar", "overture", "etages", "voisins", "paliers"), np.bincount(src, minlength=6)[1:].tolist())), "ajoutes": len(found), "maquettes": len(maq) - len(set(refused)), "refusees": sorted(set(refused))}
    # LOD 0
    tri = byt = 0
    for ix in (2 * tx, 2 * tx + 1):
        for iy in (2 * ty, 2 * ty + 1):
            sel = [b for b in B if (b.get("cell") or cell_of(b["ctr"], tx, ty)) == (ix, iy) and len(b["m0"][1])]
            r = pack([(*b["m0"], b["low"], b["cls"], b["seed"]) for b in sel], 0, ix, iy)
            for d in ("0", "info"):
                (DATA / "buildings" / d / f"{ix}_{iy}.bin").unlink(missing_ok=True)
            if not r or not lidar:
                continue
            meta, arr, end = r
            arr |= {"bEnd": end, "bH": np.clip(np.round([(b["top"] - b["ground"]) * 10 for b in sel]), 0, 65535).astype("u2"), "bKind": np.array([b["kind"] for b in sel], "u1")}
            byt += write_tile("buildings", 0, ix, iy, meta, arr, DELTA)
            tri += len(arr["index"]) // 3
            rues = sorted({b["street"] for b in sel if b["street"]})
            k = {r: i + 1 for i, r in enumerate(rues)}
            write_blob(DATA / "buildings" / "info" / f"{ix}_{iy}.bin", {"noms": {i: b["name"] for i, b in enumerate(sel) if b["name"]}, "rues": rues},
                       {"rue": np.array([k.get(b["street"], 0) for b in sel], "u2")})
    st["lod0"] = [tri, byt]
    # LOD 1 : sans les cabanons
    sel = [b for b in B if not (b["area"] < 20 and b["top"] - b["ground"] < 8)]
    r = pack([(*b["m1"], b["low"], b["cls"], b["seed"]) for b in sel], 1, tx, ty)
    (DATA / "buildings" / "1" / f"{tx}_{ty}.bin").unlink(missing_ok=True)
    if r:
        st["lod1"] = [len(r[1]["index"]) // 3, write_tile("buildings", 1, tx, ty, r[0], r[1], DELTA)]
    # Paliers pour les niveaux lointains
    import pandas as pd
    row = [(shapely.to_wkb(p.poly), float(p.z(*shapely.get_coordinates(p.poly.centroid)[0])), b["low"], b["ground"], b["cls"], b["seed"]) for b in sel for p in b["p1"]]
    (OUT / "paliers").mkdir(parents=True, exist_ok=True)
    pd.DataFrame(row, columns=["g", "z", "low", "ground", "cls", "seed"]).to_parquet(OUT / "paliers" / f"{tx}_{ty}.parquet")
    st["s"] = [round(t1 - t0, 1), round(time.time() - t1, 1)]
    done.parent.mkdir(parents=True, exist_ok=True)
    done.write_text(json.dumps({"sig": sig, **st}))
    return st


def far(lod, tx, ty):
    """LOD 2 ou 3 à partir des paliers des tuiles de 1 km déjà faites."""
    import pandas as pd

    k = SIZES[lod] // 1000
    keys = [(tx * k + i, ty * k + j) for j in range(k) for i in range(k)]
    keys = [q for q in keys if (OUT / "done" / f"{q[0]}_{q[1]}.json").exists()]
    sig = CODE + "".join(json.loads((OUT / "done" / f"{x}_{y}.json").read_text())["sig"] for x, y in keys)
    sig = hashlib.sha1(sig.encode()).hexdigest()[:16]
    done = OUT / "done" / f"L{lod}_{tx}_{ty}.json"
    if done.exists() and json.loads(done.read_text())["sig"] == sig:
        return None
    t0 = time.time()
    d = pd.concat([pd.read_parquet(OUT / "paliers" / f"{x}_{y}.parquet") for x, y in keys], ignore_index=True)
    (DATA / "buildings" / str(lod) / f"{tx}_{ty}.bin").unlink(missing_ok=True)
    st = {}
    if len(d):
        g = np.array(shapely.from_wkb(d.g.values), object)
        M = coarse.build(g, d.z.values, d.low.values, d.ground.values, d.cls.values, d.seed.values, lod)
        c = np.array([m[0][:, :2].mean(0) for m in M]).reshape(-1, 2)
        q = np.clip((c - (tx * SIZES[lod] - 1000, ty * SIZES[lod] - 1000)) * 8, 0, 65535)
        r = pack([M[i] for i in np.argsort(morton(q[:, 0], q[:, 1]), kind="stable")], lod, tx, ty)
        if r:
            st = {"blocs": len(M), "tri": len(r[1]["index"]) // 3, "octets": write_tile("buildings", lod, tx, ty, r[0], r[1], DELTA)}
    st["s"] = round(time.time() - t0, 1)
    done.write_text(json.dumps({"sig": sig, **st}))
    return st


def run(f, jobs, workers):
    """Exécute en parallèle, journalise, et renvoie le nombre d'échecs."""
    bad = 0
    t0 = time.time()
    if not jobs:
        return 0
    with ProcessPoolExecutor(workers, max_tasks_per_child=60) as ex:
        fs = {ex.submit(f, *j): j for j in jobs}
        for i, r in enumerate(as_completed(fs), 1):
            try:
                v = r.result()
                if v is not None:
                    print(f.__name__, i, len(jobs), round(time.time() - t0), *fs[r], json.dumps(v), flush=True)
            except BrokenProcessPool:
                print("ECHEC : un processus a été interrompu (mémoire ?). Relancer la même commande reprend où elle s'est arrêtée.", flush=True)
                return bad + 1
            except Exception:
                bad += 1
                print("ECHEC", f.__name__, fs[r], traceback.format_exc()[-900:], flush=True)
    return bad


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--bbox", help="lx0,ly0,lx1,ly1 en mètres locaux ; par défaut toute l'emprise")
    p.add_argument("--workers", type=int, default=2)
    p.add_argument("--force", action="store_true", help="refait les tuiles demandées même si elles sont à jour")
    # « --bbox -4000,... » : argparse prendrait la valeur négative pour une option
    v = sys.argv[1:]
    if "--bbox" in v[:-1]:
        i = v.index("--bbox")
        v[i:i + 2] = [f"--bbox={v[i + 1]}"]
    a = p.parse_args(v)
    b = tuple(map(float, a.bbox.split(","))) if a.bbox else EXTENT
    if not (OUT / "attrs.parquet").exists():
        attrs.build()
    if not (OUT / "contexte.parquet").exists():
        attrs.outside()
    import pandas as pd

    s = state()
    inside = lambda k: k[0] * 1000 < b[2] and k[0] * 1000 + 1000 > b[0] and k[1] * 1000 < b[3] and k[1] * 1000 + 1000 > b[1]
    city = [k for k in s["name"] if inside(k)]
    ready = [k for k in city if harvested(k)]
    c = pd.read_parquet(OUT / "contexte.parquet", columns=["tx", "ty"]).drop_duplicates()
    # Une tuile dont le LiDAR n'est pas encore extrait reçoit des volumes simples (LOD 1 à 3) ; sa signature change dès que
    # l'extraction arrive, et la même commande la refait alors en détail.
    keys = sorted(city + [k for k in zip(c.tx.tolist(), c.ty.tolist()) if k not in s["name"] and inside(k)])
    if a.force:
        for x, y in keys:
            (OUT / "done" / f"{x}_{y}.json").unlink(missing_ok=True)
    print(len(ready), "tuiles LiDAR prêtes sur", len(city), "et", len(keys) - len(ready), "tuiles en volumes simples", flush=True)
    _S.clear()  # les processus fils rechargent ; le parent reste léger
    bad = run(tile, keys, a.workers)
    for lod in (2, 3):
        k = SIZES[lod] // 1000
        bad += run(far, [(lod, x, y) for x, y in sorted({(x // k, y // k) for x, y in keys})], a.workers)
    m = write_manifest("buildings")
    print("FIN", {l["lod"]: (len(l["tiles"]), round(sum(t[0] for t in l["tiles"].values()) / 1e6, 2)) for l in m["levels"]}, "Mo ; échecs :", bad, flush=True)
    return 1 if bad else 0

