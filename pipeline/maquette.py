"""Maquette LOD2 photogrammétrique de la Ville de Montréal (DWG sans texture, 2016 et 2020), comparée au LiDAR 2023 et retenue
bâtiment par bâtiment là où elle est au moins aussi juste et plus propre.

  python -m pipeline.maquette extraire            DWG vers $MTL_WORK/maquette/src/<secteur>.npz (une fois, environ 1 min)
  python -m pipeline.maquette comparer [--bbox lx0,ly0,lx1,ly1] [--workers 2]   tuiles acceptées et mesures
  python -m pipeline.maquette bilan               tableau des mesures

Sortie lue par la couche buildings : $MTL_WORK/maquette/<tx>_<ty>.npz (id, tri_offset, xyz), tuiles de 1 km.
Règle de décision et chiffres : docs/maquette-ville.md.
"""
import argparse
import io
import json
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

import numba as nb
import numpy as np

from .common.dtm import DTM
from .common.geo import crs_to_local
from .common.tiles import ROOT, WORK

OUT = WORK / "maquette"
SRC = OUT / "src"


# ---------------------------------------------------------------------------------------------------------- lecture DWG
@nb.njit(cache=True)
def _scan(d, o, end, H, V, F):
    """Parcourt les entités d'un DWG R12. H : (calque, sommets, faces) par polyligne ; V : sommets ; F : indices base 1.
    Premier passage avec des tableaux vides : ne fait que compter."""
    count = len(V) == 0
    nh = nv = nf = 0
    while o + 8 <= end:
        t, fl = d[o], d[o + 1]
        size = int(d[o + 2]) | int(d[o + 3]) << 8
        layer = int(d[o + 4]) | int(d[o + 5]) << 8
        opt = int(d[o + 6]) | int(d[o + 7]) << 8
        if size < 8:
            return -1, nv, nf
        if t == 19:  # POLYLINE
            if not count:
                H[nh, 0], H[nh, 1], H[nh, 2] = layer, 0, 0
            nh += 1
        elif t == 20 and nh:  # VERTEX
            p = o + 8 + ((fl & 1) != 0) + 2 * ((fl & 2) != 0)
            z = p
            if fl & 4:
                p += 8
            if fl & 8:
                p += 8
            if fl & 32:
                p += 1 + d[p]
            if opt & 0x4000:  # face : drapeau puis quatre indices i16, négatifs si l'arête est invisible
                if not count:
                    q = p + 1
                    for k in range(4):
                        w = 0
                        if opt & (0x20 << k):
                            w = int(d[q]) | int(d[q + 1]) << 8
                            q += 2
                            if w > 32767:
                                w = 65536 - w
                        F[nf, k] = w
                    H[nh - 1, 2] += 1
                nf += 1
            else:
                if not count:
                    for k in range(8):
                        V[nv, k], V[nv, 8 + k] = d[p + k], d[p + 8 + k]
                        V[nv, 16 + k] = d[z + k] if fl & 4 else 0
                    H[nh - 1, 1] += 1
                nv += 1
        o += size
    return nh, nv, nf


def read_r12(path):
    d = np.memmap(path, "u1", "r")
    assert bytes(d[:6]) == b"AC1009", path
    a, b = (int(x) for x in np.array(d[0x14:0x1C]).view("<u4"))
    e = np.empty((0, 24), "u1")
    nh, nv, nf = _scan(d, a, b, np.empty((0, 3), "i4"), e, np.empty((0, 4), "i4"))
    assert nh >= 0, f"entité illisible dans {path}"
    H, V, F = np.zeros((nh, 3), "i4"), np.zeros((nv, 24), "u1"), np.zeros((nf, 4), "i4")
    _scan(d, a, b, H, V, F)
    return H, V.reshape(-1).view("<f8").reshape(-1, 3), F


def read_r2004(path):
    """Un seul fichier (O01 2020) n'est pas en R12 : lu par LibreDWG en WebAssembly, installé hors du dépôt."""
    npm = OUT / "npm"
    if not (npm / "node_modules").exists():
        npm.mkdir(parents=True, exist_ok=True)
        subprocess.run(["npm", "i", "--ignore-scripts", "--prefix", str(npm), "@mlightcad/libredwg-web@0.10.4"], check=True, stdout=subprocess.DEVNULL)
    out = Path(path).with_suffix(".bin")
    subprocess.run(["node", str(ROOT / "pipeline" / "maquette_dwg.mjs"), str(npm), str(path), str(out)], check=True, stdout=subprocess.DEVNULL)
    a = np.fromfile(out, "u1")
    n = int(a[:4].view("<i4")[0])
    h = a[4:4 + 12 * n].copy().view("<i4").reshape(n, 3)
    o = 4 + 12 * n
    m = 24 * int(h[:, 1].sum())
    return h, a[o:o + m].copy().view("<f8").reshape(-1, 3), a[o + m:].copy().view("<i4").reshape(-1, 4)


def buildings(h, v, f):
    """Triangles (n, 3, 3) en mètres locaux (altitude CGVD28), nature (0 sol, 1 mur, 2 toit) et numéro de bâtiment.

    Chaque bâtiment est livré en trois maillages (sol, murs, toit), dans un ordre qui varie d'un fichier à l'autre. La nature se lit
    dans les normales et les trois maillages se retrouvent par leur boîte englobante, commune aux trois puisque les murs sont verticaux."""
    from scipy.spatial import cKDTree
    m = np.repeat(np.arange(len(h)), h[:, 2])
    fo = np.repeat(np.cumsum(h[:, 1]) - h[:, 1], h[:, 2])
    ok = (f[:, :3] > 0).all(1)
    q = ok & (f[:, 3] > 0) & (f[:, 3] != f[:, 2]) & (f[:, 3] != f[:, 0])
    ix = np.concatenate([f[ok][:, :3], f[q][:, [0, 2, 3]]]) - 1 + np.concatenate([fo[ok], fo[q]])[:, None]
    m = np.concatenate([m[ok], m[q]])
    t = v[ix] - [300_000.0, 5_040_000.0, 0.0]
    n = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    a = np.linalg.norm(n, axis=1)
    keep = a > 1e-6
    t, m, n, a = t[keep], m[keep], n[keep], a[keep]
    nz, N = n[:, 2] / a, len(h)
    A = np.maximum(np.bincount(m, a, N), 1e-9)
    down, up = np.bincount(m, a * (nz < -0.3), N) / A, np.bincount(m, a * (nz > 0.05), N) / A
    kind = np.where(A < 1e-6, -1, np.where(down > 0.8, 0, np.where(up > 0.5, 2, 1)))
    lo, hi = np.full((N, 3), np.inf), np.full((N, 3), -np.inf)
    np.minimum.at(lo, m, t.min(1))
    np.maximum.at(hi, m, t.max(1))
    # Certains fichiers répètent le même bâtiment plusieurs fois (blocs AutoCAD) : on garde le premier exemplaire
    key = np.column_stack([kind, np.round(np.column_stack([lo, hi]) * 50), h[:, 2]])
    key[kind < 0] = -1
    first = np.zeros(N, bool)
    first[np.unique(key, axis=0, return_index=True)[1]] = True
    first &= kind >= 0
    box = np.column_stack([lo[:, :2], hi[:, :2]])
    bat = np.full(N, -1)
    walls = np.flatnonzero(first & (kind == 1))
    bat[walls] = np.arange(len(walls))
    if len(walls):
        tree = cKDTree(box[walls])
        for k in (0, 2):
            j = np.flatnonzero(first & (kind == k))
            d, i = tree.query(box[j], distance_upper_bound=0.5)
            bat[j[d < 0.5]] = i[d < 0.5]
    b = bat[m]
    s = np.flatnonzero(b >= 0)
    s = s[np.lexsort((kind[m[s]], b[s]))]
    lost = int((first & (kind == 2) & (bat < 0)).sum())
    return t[s], kind[m[s]].astype("u1"), b[s].astype("i4"), {"maillages": N, "repetes": int(((kind >= 0) & ~first).sum()), "toits_sans_murs": lost}


def sources():
    """[(nom, année, zip, chemin interne)] ; les zips de 2016 sont eux-mêmes dans un zip."""
    v, out = WORK / "ville", []
    for z in sorted(v.glob("*_2020_dwg_*.zip")):
        out += [(Path(n).stem, 2020, z, (n,)) for n in zipfile.ZipFile(z).namelist() if n.endswith(".dwg")]
    z = v / "tuiles_3d_dwg_sans_texture.zip"
    out += [(Path(n).stem.removesuffix("_DWG"), 2016, z, (n,)) for n in zipfile.ZipFile(z).namelist() if n.endswith(".zip")]
    return out


def extract(only=None):
    SRC.mkdir(parents=True, exist_ok=True)
    for name, year, z, (inner,) in sources():
        dst = SRC / f"{name}.npz"
        if dst.exists() or only and name not in only:
            continue
        with tempfile.TemporaryDirectory(dir=OUT) as tmp:
            dwg = Path(tmp) / "a.dwg"
            with zipfile.ZipFile(z) as Z, Z.open(inner) as f:
                if inner.endswith(".zip"):
                    with zipfile.ZipFile(io.BytesIO(f.read())) as y, y.open(next(n for n in y.namelist() if n.endswith(".dwg"))) as g:
                        dwg.write_bytes(g.read())
                else:
                    with open(dwg, "wb") as g:
                        shutil.copyfileobj(f, g, 1 << 20)
            head = dwg.open("rb").read(6)
            t, k, b, info = buildings(*(read_r12 if head == b"AC1009" else read_r2004)(dwg))
        o = t[:, :, :2].reshape(-1, 2).min(0).round() if len(t) else np.zeros(2)
        t[:, :, :2] -= o
        np.savez_compressed(dst.with_suffix(".tmp.npz"), tri=t.astype("f4"), kind=k, bat=b, origin=o, year=year)
        dst.with_suffix(".tmp.npz").replace(dst)
        print(name, "bâtiments", b.max() + 1 if len(b) else 0, "triangles sol, mur, toit", np.bincount(k, minlength=3).tolist(), info, flush=True)


# -------------------------------------------------------------------------------------------------------- comparaison
RES, N = 0.5, 2000
CALAGE = 1.2  # m : recalage vertical permis par bâtiment
DZ = -0.70  # m : CGVD28 vers CGVD2013 plus biais de la photogrammétrie, médiane mesurée sur les toits plats du LiDAR
SECTEURS = {"VM": "Ville-Marie", "CNNDG": "Côte-des-Neiges-NDG", "CDNNDG": "Côte-des-Neiges-NDG", "O": "Outremont", "SO": "Sud-Ouest", "PMR": "Plateau-Mont-Royal"}


def boxes():
    """Boîte de chaque fichier extrait, mise en cache."""
    f = SRC / "boites.json"
    d = json.loads(f.read_text()) if f.exists() else {}
    for p in sorted(SRC.glob("*_20??.npz")):
        if p.stem not in d:
            z = np.load(p)
            v, o = z["tri"][..., :2], z["origin"]
            d[p.stem] = [float(v[..., 0].min() + o[0]), float(v[..., 1].min() + o[1]), float(v[..., 0].max() + o[0]), float(v[..., 1].max() + o[1])]
    f.write_text(json.dumps(d))
    return d


def solids(x0, y0, year, bb, margin=30):
    """Bâtiments de la maquette dont le centre est dans la tuile : triangles, nature, numéro local, secteur de chaque bâtiment."""
    T, Kd, B, sec, n = [], [], [], [], 0
    for name, b in sorted(bb.items()):
        if not name.endswith(year) or b[0] > x0 + 1000 + margin or b[2] < x0 - margin or b[1] > y0 + 1000 + margin or b[3] < y0 - margin:
            continue
        z = np.load(SRC / f"{name}.npz")
        t, k, b = z["tri"].astype("f8"), z["kind"], z["bat"]
        t[..., :2] += z["origin"]
        nb_ = int(b.max()) + 1
        lo, hi = np.full((nb_, 2), 9e9), np.full((nb_, 2), -9e9)
        np.minimum.at(lo, b, t[..., :2].min(1))
        np.maximum.at(hi, b, t[..., :2].max(1))
        keep = ((hi[:, 0] > x0 - margin) & (lo[:, 0] < x0 + 1000 + margin) & (hi[:, 1] > y0 - margin) & (lo[:, 1] < y0 + 1000 + margin))
        new = np.cumsum(keep) - 1 + n
        q = keep[b]
        T.append(t[q])
        Kd.append(k[q])
        B.append(new[b[q]])
        sec += [name] * int(keep.sum())
        n += int(keep.sum())
    if not n:
        return None
    return np.concatenate(T), np.concatenate(Kd), np.concatenate(B), np.array(sec)


@nb.njit(cache=True)
def zids(tri, own, x0, y0, res, w, h):
    """Comme zmax, avec le numéro du bâtiment le plus haut dans chaque cellule."""
    g, o = np.full((h, w), -1e9, np.float32), np.full((h, w), -1, np.int32)
    for i in range(len(tri)):
        ax, ay, az = (tri[i, 0, 0] - x0) / res, (tri[i, 0, 1] - y0) / res, tri[i, 0, 2]
        bx, by, bz = (tri[i, 1, 0] - x0) / res, (tri[i, 1, 1] - y0) / res, tri[i, 1, 2]
        cx, cy, cz = (tri[i, 2, 0] - x0) / res, (tri[i, 2, 1] - y0) / res, tri[i, 2, 2]
        a = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
        if abs(a) < 1e-9:
            continue
        for y in range(max(0, int(min(ay, by, cy) - .5)), min(h - 1, int(max(ay, by, cy) + .5)) + 1):
            for x in range(max(0, int(min(ax, bx, cx) - .5)), min(w - 1, int(max(ax, bx, cx) + .5)) + 1):
                px, py = x + .5, y + .5
                u = ((bx - px) * (cy - py) - (cx - px) * (by - py)) / a
                v = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) / a
                if u < -1e-6 or v < -1e-6 or 1 - u - v < -1e-6:
                    continue
                z = u * az + v * bz + (1 - u - v) * cz
                if z > g[y, x]:
                    g[y, x], o[y, x] = z, own[i]
    return g, o


def grouped(lab, n, *vals):
    """Itère (indice, valeurs...) des cellules par étiquette 1..n, triées une seule fois."""
    k = np.flatnonzero(lab.ravel())
    l = lab.ravel()[k]
    k = k[np.argsort(l, kind="stable")]
    e = np.r_[0, np.cumsum(np.bincount(l, minlength=n + 1)[1:])]
    v = [x.ravel()[k] for x in vals]
    for i in range(n):
        if e[i + 1] > e[i]:
            yield i, [x[e[i]:e[i + 1]] for x in v]


def note(z, l, hit):
    """Erreur moyenne (m) d'une surface de toit z contre le LiDAR l, sur la réunion des deux : écarts plafonnés à 5 m, 5 m aussi là où l'une
    des deux surfaces manque. Une seule mesure pour la justesse des hauteurs, les parties manquantes et les parties disparues."""
    on = z > -100
    a = np.where(on & hit, np.minimum(abs(z - l), 5), 5)[on | hit]
    return float(a.mean()) if len(a) else 5.0


def lidar_grid(g, grid, tx, ty, x0, y0, dtm):
    """Toits que buildings dessinerait sans la maquette, même grille que la moisson : LoD 2.2 de roofer, sinon paliers tirés de la grille."""
    from .buildings import build, relief
    import mapbox_earcut as earcut
    import shapely
    R, T = build.roofs(tx, ty), []
    for i, p in zip(g.id, g.geometry):
        pans = R.get(i)
        if not pans and p.area > 150:
            pans = [f for q in shapely.get_parts(p) if q.geom_type == "Polygon" for f in relief.faces(q, grid, x0, y0, dtm) or []]
        for rings in pans or ():
            v = np.concatenate(rings)
            k = earcut.triangulate_float64(v[:, :2], np.cumsum([len(q) for q in rings]).astype("u4"))
            T.append(v[k.reshape(-1, 3)])
    return zids(np.concatenate(T), np.zeros(sum(map(len, T)), "i4"), x0, y0, RES, N, N)[0] if T else np.full((N, N), -1e9, "f4")


def compare(job):
    """Compare et retient, pour une tuile de 1 km. Écrit <tx>_<ty>.npz et mesures/<tx>_<ty>.json."""
    tx, ty, lid, bb = job
    import geopandas as gpd
    import shapely
    from affine import Affine
    from rasterio.features import rasterize
    from scipy import ndimage as nd
    x0, y0 = tx * 1000, ty * 1000
    S = {y: solids(x0, y0, y, bb) for y in ("2020", "2016")}
    if not any(S.values()):
        return None
    g = gpd.read_parquet(WORK / "footprints.parquet", columns=["id", "geometry"], filters=[("tx", "in", [tx - 1, tx, tx + 1]), ("ty", "in", [ty - 1, ty, ty + 1])])
    g = g.set_geometry(gpd.GeoSeries(shapely.transform(g.geometry.values, lambda c: np.column_stack(crs_to_local("EPSG:2959")(c[:, 0], c[:, 1]))), index=g.index))
    home = {i for i in gpd.read_parquet(WORK / "footprints.parquet", columns=["id", "geometry"], filters=[("tx", "==", tx), ("ty", "==", ty)]).id}
    b = g.bounds
    g = g[(b.maxx > x0) & (b.minx < x0 + 1000) & (b.maxy > y0) & (b.miny < y0 + 1000)].reset_index(drop=True)
    if not len(g):
        return None
    lab = rasterize([(p, i + 1) for i, p in enumerate(g.geometry)], (N, N), transform=Affine(RES, 0, x0, 0, RES, y0), dtype="i4")
    xs, ys = x0 + .5 + np.arange(1000), y0 + .5 + np.arange(1000)
    dtm = DTM()
    sol = dtm.sample(*np.meshgrid(xs, ys)).astype("f4").repeat(2, 0).repeat(2, 1)
    grid = np.load(WORK / "harvest" / lid / "grid.npz")["bld_h"]
    H = grid.astype("f4") / 10
    L = H + sol
    R = lidar_grid(g, grid, tx, ty, x0, y0, dtm)
    ex = OUT / "landmarks_exclus.json"
    exclus = set(json.loads(ex.read_text("utf8"))["ids"]) if ex.exists() else set()
    rec, best, info = {}, {}, {"tuile": [tx, ty], "dz": {}, "sans_emprise": {}, "demolis": {}}
    for year, s in S.items():
        if s is None:
            continue
        t, k, bat, sec = s
        n = len(sec)
        roof = k == 2
        C, O = zids(t[roof], bat[roof], x0, y0, RES, N, N)
        on = C > -100
        plat = on & (H > 2) & (nd.maximum_filter(C, 5) - nd.minimum_filter(C, 5) < 0.3) & (nd.maximum_filter(L, 5) - nd.minimum_filter(L, 5) < 0.6)
        d = (L - C)[plat]
        d = d[abs(d) < 3]
        dz = float(np.median(d)) if len(d) > 5000 else DZ
        info["dz"][year] = [round(dz, 3), int(len(d)), round(float(np.median(abs(d - dz))), 3) if len(d) else None]
        C = C + dz
        # Chaque solide va à l'emprise qui le recouvre le plus, s'il y tient à plus de moitié
        m = O >= 0
        pair = np.bincount(O[m].astype("i8") * (len(g) + 1) + lab[m], minlength=n * (len(g) + 1)).reshape(n, -1) if n * (len(g) + 1) < 4e7 else None
        area = np.bincount(O[m], minlength=n)
        if pair is None:
            own, part = np.full(n, -1), np.zeros(n)
            for i, (l,) in grouped(O + 1, n, lab):
                q = np.bincount(l)
                q[0] = 0
                own[i], part[i] = q.argmax() - 1 if len(q) > 1 and q.max() else -1, q.max() / len(l)
        else:
            q = pair.copy()
            q[:, 0] = 0
            own, part = q.argmax(1) - 1, q.max(1) / np.maximum(area, 1)
        own = np.where((part > 0.5) & (area > 0), own, -1)
        bati = np.bincount(O[m], H[m] > 2, n) / np.maximum(area, 1)
        inside = area > 40
        info["demolis"][year] = [int((inside & (bati < 0.25)).sum()), int(inside.sum())]
        info["sans_emprise"][year] = int((inside & (own < 0) & (bati > 0.5)).sum())
        mine = np.where(O >= 0, own[O], -1)  # emprise à laquelle appartient la cellule de maquette
        tri_n = np.bincount(bat[k > 0], minlength=n)
        for i, (c, l, h, r, mi) in grouped(lab, len(g), C, L, H, R, mine):
            hit = h > 2
            if hit.sum() < 60 or g.id[i] in exclus:
                continue
            on = (mi == i) & hit
            cov = on.sum() / hit.sum()
            if cov < 0.05:
                continue
            q = np.flatnonzero(own == i)
            biais = float(np.median((c - l)[on]))
            cale = -biais if abs(biais) <= CALAGE else 0.0  # recalage vertical du bâtiment, faible par construction
            cc = np.where(mi == i, c + cale, -1e9)
            e = abs(cc - l)[on]
            rec.setdefault(i, {})[year] = dict(
                id=g.id[i], an=int(year), secteur=sec[q[0]].split("_")[0].rstrip("0123456789"), aire=int(hit.sum() / 4), h=round(float(np.percentile(h[hit], 95)), 1),
                couvre=round(float(cov), 3), vide=round(float(((mi == i) & ~hit).sum() / max(1, (mi == i).sum())), 3), biais=round(biais, 2), cale=round(cale, 3),
                m50=round(float(np.median(e)), 3), d1=round(float((e < 1).mean()), 3), ville=round(note(cc, l, hit), 3), lidar=round(note(r, l, hit), 3),
                gros=round(float((abs(cc - l)[hit] > 4).mean() - (abs(r - l)[hit] > 4).mean()), 3),
                toit=bool((r > -100)[hit].mean() > 0.5), tri=int(tri_n[q].sum()))
            rec[i][year]["_q"] = q
    out = []
    for i, r in rec.items():
        for y in r:
            r[y]["ok"], r[y]["motif"] = decide(r[y])
        good = [y for y in r if r[y]["ok"]]
        y = min(good or r, key=lambda y: r[y]["ville"] - (0.05 if y == "2020" else 0))
        q = r[y].pop("_q")
        out.append(r[y])
        if r[y]["ok"] and g.id[i] in home:
            t, k, bat, _ = S[y]
            s = np.isin(bat, q)
            dz = info["dz"][y][0] + r[y]["cale"]
            best[g.id[i]] = finir(t[s], k[s], bat[s], dz, dtm, r[y]["aire"])
            r[y]["tri"] = len(best[g.id[i]])
        r[y]["ici"] = g.id[i] in home
    ids = sorted(best)
    off = np.r_[0, np.cumsum([len(best[i]) for i in ids])].astype("i4")
    xyz = np.concatenate([best[i] for i in ids]).reshape(-1, 3) - (x0, y0, 0) if ids else np.zeros((0, 3))
    f = OUT / f"{tx}_{ty}.npz"
    np.savez_compressed(f.with_suffix(".tmp.npz"), id=np.array(ids, dtype="U40"), tri_offset=off, xyz=xyz.astype("f4"))
    f.with_suffix(".tmp.npz").replace(f)
    (OUT / "mesures").mkdir(exist_ok=True)
    (OUT / "mesures" / f"{tx}_{ty}.json").write_text(json.dumps({**info, "emprises": int(sum(1 for x in g.id if x in home)), "bat": out}))
    return tx, ty, len(rec), len(ids), int(off[-1])


def decide(r):
    """Règle de décision, sur une emprise. Voir docs/maquette-ville.md."""
    v, l = r["ville"], r["lidar"]
    grand = r["h"] >= 25 or r["aire"] >= 1500
    if r["vide"] > 0.15 or r["couvre"] < 0.80 or r["d1"] < 0.5:
        return False, "perime_ou_incomplet"
    if not r["toit"]:
        return v < 2.5, "sans_toit_lidar" if v < 2.5 else "imprecis"
    if v <= l - 0.10:
        return v < 2.5, "plus_juste" if v < 2.5 else "imprecis"
    if grand and v <= l + 0.30 and v < 2.0:
        return (True, "aussi_juste_et_grand") if r["gros"] <= 0.06 else (False, "transforme_depuis")
    return False, "lidar_plus_juste"


def finir(t, k, bat, dz, dtm, aire):
    """Triangles prêts à dessiner : altitude CGVD2013, tournés vers l'extérieur, murs prolongés sous le terrain, sans sol ni faces
    dégénérées ou en double."""
    t = t.copy()
    t[..., 2] += dz
    # Pied des murs : sommets portés par la face de sol du solide, ou au point le plus bas du solide
    _, b = np.unique(bat, return_inverse=True)
    low = np.full(b.max() + 1, 9e9)
    np.minimum.at(low, b, t[..., 2].min(1))
    cle = lambda v, w: (np.round(v[..., 0] * 50) * 7919 + np.round(v[..., 1] * 50) * 104729 + np.round(v[..., 2] * 20) * 1299709 + w[:, None] * 15485863).astype("i8")
    mur = k == 1
    pied = np.isin(cle(t, b), cle(t[k == 0], b[k == 0])) | (t[..., 2] < low[b][:, None] + 0.15)
    pied &= mur[:, None]
    sol = dtm.sample(t[..., 0], t[..., 1])
    t[..., 2] = np.where(pied, np.minimum(t[..., 2], sol) - 1.0, t[..., 2])
    t, b, k = t[k > 0], b[k > 0], k[k > 0]
    n = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    # Sens : toits vers le haut ; murs selon le volume signé de chaque solide
    flip = (k == 2) & (n[:, 2] < 0)
    c = np.stack([np.bincount(b, t[..., j].mean(1)) / np.bincount(b) for j in range(3)], 1)[b]
    vol = np.bincount(b, np.where(k == 1, ((t.mean(1) - c)[:, :2] * n[:, :2]).sum(1), 0))
    flip |= (k == 1) & (vol[b] < 0)
    t[flip] = t[flip][:, ::-1]
    n[flip] *= -1
    a = np.linalg.norm(n, axis=1)
    keep = a > 2e-3
    t = t[keep]
    t = t[np.unique(np.sort(np.round(t.reshape(-1, 9).reshape(-1, 3, 3) * 50).astype("i8") @ np.array([1, 7919, 104729]), 1), axis=0, return_index=True)[1]]
    cible = max(3000, int(aire))
    return alleger(t, cible) if len(t) > cible * 1.2 else t


def alleger(t, n):
    """Décimation quadrique des rares bâtiments démesurément denses."""
    import fast_simplification as fs
    o = t.reshape(-1, 3).mean(0)
    v, f = np.unique(np.round((t.reshape(-1, 3) - o) * 100).astype("i4"), axis=0, return_inverse=True)
    p, q = fs.simplify((v / 100).astype("f4"), f.reshape(-1, 3).astype("i4"), target_count=n, agg=3)
    r = p[q].astype("f8")
    a = np.linalg.norm(np.cross(r[:, 1] - r[:, 0], r[:, 2] - r[:, 0]), axis=1)
    return r[a > 2e-3] + o


def bilan():
    """Tableau des mesures, tel que repris dans docs/maquette-ville.md."""
    import pandas as pd
    D = [json.loads(f.read_text()) for f in sorted((OUT / "mesures").glob("*.json"))]
    b = pd.DataFrame([x for d in D for x in d["bat"] if x["ici"]])
    print(len(D), "tuiles,", sum(d["emprises"] for d in D), "emprises,", len(b), "couvertes par la maquette,", int(b.ok.sum()), "retenues,", int(b.tri[b.ok].sum()), "triangles")
    print(b.motif.value_counts().to_string())
    for y in ("2020", "2016"):
        z = [d["dz"][y][0] for d in D if y in d["dz"] and d["dz"][y][1] > 5000]
        s = np.array([d["demolis"][y] for d in D if y in d["demolis"]]).sum(0)
        print(y, "décalage vertical médian", round(float(np.median(z)), 2), "étendue", min(z), max(z), "; solides de plus de 10 m2 sans bâtiment au LiDAR", s.tolist(),
              "; sans emprise Overture", sum(d["sans_emprise"].get(y, 0) for d in D))
    a = b[(b.vide <= 0.15) & (b.couvre >= 0.8) & (b.d1 >= 0.5) & b.toit]
    print("à jour :", len(a), "écart médian des toits", round(float(a.m50.median()), 2), "m")
    for c, q in (("h", [0, 8, 15, 25, 50, 400]), ("aire", [0, 100, 300, 1500, 1e6])):
        print(b.groupby(pd.cut(b[c], q), observed=True).agg(n=("ok", "size"), retenus=("ok", "sum"), ville=("ville", "median"), lidar=("lidar", "median")).round(2).to_string())
    k = b[b.ok]
    print("bâtiments retenus : erreur ville", round(float(k.ville.mean()), 2), "contre LiDAR", round(float(k.lidar.mean()), 2),
          "; pondérée par la surface", round(float(np.average(k.ville, weights=k.aire)), 2), round(float(np.average(k.lidar, weights=k.aire)), 2))


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("etape", choices=["extraire", "comparer", "bilan"])
    p.add_argument("--only")
    p.add_argument("--bbox")
    p.add_argument("--workers", type=int, default=2)
    p.add_argument("--force", action="store_true")
    a = p.parse_args()
    if a.etape == "extraire":
        extract(a.only and a.only.split(","))
    elif a.etape == "comparer":
        run(a)
    else:
        bilan()


def run(a):
    """Tuiles dont la moisson LiDAR est terminée et qui touchent la maquette ; ne refait que ce qui a changé."""
    import time
    from concurrent.futures import ProcessPoolExecutor
    import geopandas as gpd
    bb = boxes()
    x0, y0, x1, y1 = map(float, a.bbox.split(",")) if a.bbox else (-1e9, -1e9, 1e9, 1e9)
    g = gpd.read_parquet(WORK / "tiles.parquet", columns=["lx", "ly", "geometry"])
    jobs = []
    for lid, r in g.iterrows():
        x, y = float(r.lx), float(r.ly)
        ok, f = WORK / "harvest" / lid / "ok", OUT / "mesures" / f"{int(x // 1000)}_{int(y // 1000)}.json"
        if x + 1000 <= x0 or x >= x1 or y + 1000 <= y0 or y >= y1 or not any(b[0] < x + 1000 and b[2] > x and b[1] < y + 1000 and b[3] > y for b in bb.values()):
            continue
        if not ok.exists():
            print("moisson absente", lid)
        elif a.force or not f.exists() or f.stat().st_mtime < ok.stat().st_mtime:
            jobs.append((int(x // 1000), int(y // 1000), lid, bb))
    print(len(jobs), "tuiles", flush=True)
    t = time.time()
    with ProcessPoolExecutor(a.workers) as ex:
        for r in ex.map(compare, jobs):
            print(round(time.time() - t), "s", r, flush=True)


if __name__ == "__main__":
    sys.exit(main())
