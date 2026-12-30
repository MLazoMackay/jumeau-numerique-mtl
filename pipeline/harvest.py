"""Extraction LiDAR : une passe par tuile de 1 km (grille MTM 8, la même que nos tuiles LOD 1) du relevé CMM 2023-2024 (Ressources naturelles Canada, COPC).

Lit une partie de la densité des nuages (environ 15 pts/m²) sans les conserver, puis écrit dans $MTL_WORK/harvest/<tuile>/ :
  roofs.jsonl.gz : CityJSONSeq de roofer (LoD 2.2, le seul utilisé), EPSG:2959 + CGVD2013
  grid.npz       : grilles de 0,5 m en repère local (voir GRIDS), 2000 x 2000, ligne 0 au sud, coin sud-ouest = x0, y0
  ok             : présent quand la tuile est terminée

  python -m pipeline.harvest --workers 4 [--only nom,nom] [--bbox=lx0,ly0,lx1,ly1]
"""
import argparse
import gzip
import json
import os
import shutil
import subprocess
import sys
import time
import traceback
from concurrent.futures import ProcessPoolExecutor, as_completed
from concurrent.futures.process import BrokenProcessPool

import numpy as np

from .common.dtm import DTM
from .common.geo import crs_to_local
from .common.tiles import WORK

OUT = WORK / "harvest"
CELL = 0.5
RES = 0.6
ROOFER = os.environ.get("ROOFER", "roofer")
GRIDS = {
    "veg_h": "u1, hauteur max des points non classés à plus de 2 m du sol, pas de 0,2 m",
    "veg_n": "u1, nombre de ces points",
    "veg_m": "u1, dont retours multiples (la végétation en a beaucoup, les objets durs peu)",
    "bld_h": "u2, hauteur max des points de classe bâtiment au-dessus du sol, dm",
    "deck_z": "i2, altitude moyenne des tabliers de pont (classe 17), cm, -32768 = vide",
}


def kernel():
    import numba as nb

    @nb.njit(cache=True)
    def run(ix, iy, z, g, cls, nr, H, W, vh, vn, vm, bh, ds, dn):
        for i in range(len(ix)):
            x, y = ix[i], iy[i]
            if x < 0 or y < 0 or x >= W or y >= H:
                continue
            c = cls[i]
            h = z[i] - g[i]
            if c == 1 and 2.0 < h < 50:
                v = min(255, int(h * 5))
                if v > vh[y, x]:
                    vh[y, x] = v
                if vn[y, x] < 255:
                    vn[y, x] += 1
                    if nr[i] > 1:
                        vm[y, x] += 1
            elif c == 6 and 0 < h < 400:
                v = int(h * 10)
                if v > bh[y, x]:
                    bh[y, x] = v
            elif c == 17:
                ds[y, x] += z[i]
                dn[y, x] += 1

    return run


def read(url, bounds=None):
    import laspy

    for k in range(5):
        try:
            with laspy.CopcReader.open(url, http_num_threads=6, decompression_selection=laspy.DecompressionSelection.base().decompress_xy_returns_channel().decompress_z().decompress_classification()) as r:
                q = r.query(bounds=laspy.copc.Bounds(np.array(bounds[:2]), np.array(bounds[2:])) if bounds else None, resolution=RES)
                c = np.array(q.classification, "u1")
                m = np.isin(c, (1, 2, 6, 17))
                f = lambda a, i: np.asarray(a)[m] * r.header.scales[i] + r.header.offsets[i]
                return f(q.X, 0), f(q.Y, 1), f(q.Z, 2).astype("f4"), c[m], np.asarray(q.number_of_returns)[m].astype("u1")
        except Exception:
            if k == 4:
                raise
            time.sleep(4 * (k + 1))


def affine(T, b):
    """Approximation quadratique de la reprojection sur 1 km (erreur < 1 mm), bien plus rapide que PROJ par point."""
    cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    gx, gy = np.meshgrid(np.linspace(b[0] - 100, b[2] + 100, 9), np.linspace(b[1] - 100, b[3] + 100, 9))
    f = lambda x, y: np.column_stack([np.ones(x.size), x, y, x * y, x * x, y * y])
    u, v = (gx.ravel() - cx) / 1000, (gy.ravel() - cy) / 1000
    X, Y = T(gx.ravel(), gy.ravel())
    A = f(u, v)
    a, c = np.linalg.lstsq(A, X, rcond=None)[0], np.linalg.lstsq(A, Y, rcond=None)[0]
    assert np.abs(A @ a - X).max() < 0.005 and np.abs(A @ c - Y).max() < 0.005

    def go(x, y):
        B = f((x - cx) / 1000, (y - cy) / 1000)
        return B @ a, B @ c

    return go


def write_las(path, x, y, z, c):
    import laspy

    h = laspy.LasHeader(point_format=6, version="1.4")
    h.offsets, h.scales = [round(x.min()), round(y.min()), 0], [0.001] * 3
    las = laspy.LasData(h)
    las.x, las.y, las.z = x, y, z
    las.classification = c
    las.write(str(path))


def roofer(las, fp, tmp, limit):
    """Lance roofer ; en cas de blocage, coupe le lot en deux jusqu'à isoler l'emprise fautive.
    Le délai tient compte du nombre de bâtiments : trop court, une machine chargée referait plusieurs fois les tuiles denses."""
    out = tmp / f"out{len(fp)}_{np.random.randint(1e9)}"
    g = tmp / (out.name + ".gpkg")
    fp.to_file(g, driver="GPKG")
    try:
        subprocess.run([ROOFER, "-j", "1", "--id-attribute", "id", "--lod22", "--srs", "EPSG:2959", "--ceil-point-density", "8", "--lod11-fallback-area", "6000", str(las), str(g), str(out)],
                       timeout=limit, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        ok = True
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
        ok = False
    lines = [l for f in sorted(out.glob("*.jsonl")) for l in f.read_text().split("\n") if l] if ok and out.exists() else []
    shutil.rmtree(out, ignore_errors=True)
    if ok or len(fp) == 1:
        return [lines] if lines else []
    m = len(fp) // 2
    c = fp.assign(k=fp.centroid.x).sort_values("k").drop(columns="k")
    return roofer(las, c.iloc[:m], tmp, max(40, limit / 2)) + roofer(las, c.iloc[m:], tmp, max(40, limit / 2))


_S = {}


def job(name):
    import geopandas as gpd

    t0 = time.time()
    d = OUT / name
    if (d / "ok").exists():
        return name, "déjà fait"
    os.nice(10) if not _S else None
    if not _S:
        _S.update(tiles=gpd.read_parquet(WORK / "tiles.parquet"), dtm=DTM(), T=crs_to_local("EPSG:2959"), k=kernel())
    tiles = _S["tiles"]
    r = tiles.loc[name]
    b = r.geometry.bounds
    fp = gpd.read_parquet(WORK / "footprints.parquet", filters=[("tx", "=", int(r.lx // 1000)), ("ty", "=", int(r.ly // 1000))])
    PX, PY, PZ, C, R = read(r.URL)
    own = len(C)
    t1 = time.time()
    # Grilles, par blocs pour borner la mémoire
    x0, y0 = float(r.lx), float(r.ly)
    W = H = int(1000 / CELL)
    a = {"veg_h": np.zeros((H, W), "u1"), "veg_n": np.zeros((H, W), "u1"), "veg_m": np.zeros((H, W), "u1"), "bld_h": np.zeros((H, W), "u2")}
    ds, dn = np.zeros((H, W), "f4"), np.zeros((H, W), "u2")
    go = affine(_S["T"], b)
    for i in range(0, own, 1_000_000):
        s = slice(i, i + 1_000_000)
        X, Y = go(PX[s], PY[s])
        G = _S["dtm"].sample(X, Y).astype("f4")
        _S["k"](np.floor((X - x0) / CELL).astype("i4"), np.floor((Y - y0) / CELL).astype("i4"), PZ[s], G, C[s], R[s], H, W, a["veg_h"], a["veg_n"], a["veg_m"], a["bld_h"], ds, dn)
    a["deck_z"] = np.where(dn > 0, np.round(100 * ds / np.maximum(dn, 1)), -32768).astype("i2")
    d.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(d / "grid.npz", x0=x0, y0=y0, cell=CELL, **a)
    t2 = time.time()
    n = 0
    if len(fp):
        # Toits : classes 2 et 6 éclaircies, complétées chez les tuiles voisines pour les bâtiments qui débordent
        nb = max(1, (C == 6).sum() / max(1.0, fp.area.sum()))
        pg = min(1, 3e6 / max(1, (C == 2).sum()))
        rng = np.random.default_rng(1)
        thin = lambda c: (c == 6) & (rng.random(len(c)) < 10 / nb) | (c == 2) & (rng.random(len(c)) < pg)
        k = thin(C)
        pts = [(PX[k], PY[k], PZ[k], C[k])]
        del PX, PY, PZ, C, R, k
        e = fp.buffer(4).total_bounds
        e = [max(e[0], b[0] - 250), max(e[1], b[1] - 250), min(e[2], b[2] + 250), min(e[3], b[3] + 250)]
        for u0, v0, u1, v1 in ((e[0], e[1], b[0] + 20, e[3]), (b[2] - 20, e[1], e[2], e[3]), (b[0], e[1], b[2], b[1] + 20), (b[0], b[3] - 20, b[2], e[3])):
            if u1 - u0 < 0.5 or v1 - v0 < 0.5:
                continue
            for o, tb, url in zip(tiles.index, tiles.geometry.bounds.values, tiles.URL):
                if o != name and tb[0] < u1 and tb[2] > u0 and tb[1] < v1 and tb[3] > v0:
                    q = read(url, (max(u0, tb[0]), max(v0, tb[1]), min(u1, tb[2]), min(v1, tb[3])))
                    k = thin(q[3])
                    pts.append((q[0][k], q[1][k], q[2][k], q[3][k]))
        tmp = WORK / "tmp" / name
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True)
        write_las(tmp / "p.las", *(np.concatenate(c) for c in zip(*pts)))
        del pts
        parts = roofer(tmp / "p.las", fp[["id", "geometry"]], tmp, 300 + 0.8 * len(fp))
        with gzip.open(d / "roofs.jsonl.gz", "wt", 5) as f:
            for lines in parts:
                f.write("\n".join(lines) + "\n")
                n += sum('"CityJSONFeature"' in l for l in lines)
        shutil.rmtree(tmp, ignore_errors=True)
    (d / "ok").write_text(json.dumps({"pts": own, "emprises": len(fp), "batiments": n, "s": [round(t1 - t0), round(t2 - t1), round(time.time() - t2)]}))
    return name, (d / "ok").read_text()


def main():
    import geopandas as gpd

    p = argparse.ArgumentParser()
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--only")
    p.add_argument("--bbox")
    p.add_argument("--center", default="-1500,3000", help="les tuiles les plus proches de ce point passent en premier")
    a = p.parse_args()
    t = gpd.read_parquet(WORK / "tiles.parquet")
    X, Y = t.lx.values + 500, t.ly.values + 500
    cx, cy = map(float, a.center.split(","))
    names = list(t.index[np.argsort(np.hypot(X - cx, Y - cy))])
    if a.bbox:
        q = list(map(float, a.bbox.split(",")))
        s = set(t.index[(X > q[0] - 500) & (X < q[2] + 500) & (Y > q[1] - 500) & (Y < q[3] + 500)])
        names = [n for n in names if n in s]
    if a.only:
        names = a.only.split(",")
    names = [n for n in names if not (OUT / n / "ok").exists()]
    print(len(names), "tuiles à traiter", flush=True)
    t0 = time.time()
    done = 0
    for attempt in range(6):
        left = [n for n in names if not (OUT / n / "ok").exists()]
        if not left:
            break
        # Un processus tué (mémoire) ne fait perdre que les tuiles en cours : on relance ce qui manque
        with ProcessPoolExecutor(a.workers, max_tasks_per_child=8) as ex:
            fs = {ex.submit(job, n): n for n in left}
            for f in as_completed(fs):
                try:
                    r = f.result()
                    done += 1
                    print(done, len(names), round(time.time() - t0), *r, flush=True)
                except BrokenProcessPool:
                    print("ECHEC pool interrompu, reprise", flush=True)
                    break
                except Exception:
                    print("ECHEC", fs[f], traceback.format_exc()[-700:], flush=True)
    print("FIN, manquantes :", [n for n in names if not (OUT / n / "ok").exists()], flush=True)


if __name__ == "__main__":
    sys.exit(main())
