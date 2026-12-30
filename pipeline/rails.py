"""Voies ferrées en 3D : REM, métro et trains de banlieue, avec un profil en long lisse et réaliste.

  python -m pipeline.rails        (environ 2 min, plus le téléchargement du MNS la première fois)

Écrit dans $MTL_WORK, en mètres locaux (est, nord, altitude CGVD2013), un sommet aux 10 m environ :
  rail_lines.parquet : une ligne par tronçon de voie, coupé aux changements de niveau
      id, mode ('rem', 'metro', 'train'), name, level (0 sol, 1 pont ou viaduc, 2 tunnel), main (faux : garage, atelier),
      track (0 axe commun ou voie des deux sens, 1 voie du sens GTFS 0, 2 voie du sens GTFS 1), geometry (LineString Z, dessus du rail)
  rail_other.parquet : mêmes colonnes, autres voies en service (fret, triage), pour le dessin seulement (mode 'fret')
  rail_paths.parquet : un parcours continu par forme GTFS (mode, name, route_id, direction_id, shape_id, geometry)

Géométrie : Overture (OSM). Altitude : MNT au sol, MNS LiDAR sur les ponts, interpolation bornée dans les tunnels.
Le métro est à une profondeur schématique (15 m sous le sol lissé) : aucune source ouverte ne donne la vraie.
"""
import os
import zipfile

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import shapely
from scipy import sparse
from scipy.sparse.csgraph import dijkstra
from scipy.sparse.linalg import spsolve

from .common.dtm import B, DTM
from .common.geo import CRS, EXTENT, ORIGIN_E, ORIGIN_N, geoms_lonlat_to_local, lonlat_to_local
from .common.tiles import WORK

STEP = 10.0
SURFACES = ["hrdem-lidar/QC-600023_52_CMM_2023-1m-dsm.tif", "hrdem-lidar/QC-600023_52_CMM_2024-1m-dsm.tif",
            "hrdem-lidar/QC-DIF_Grand_Montreal_2018-1m-dsm.tif", "hrdem-mosaic-1m/9_2-mosaic-1m-dsm.tif"]
METRO = {1: "Ligne Verte", 2: "Ligne Orange", 4: "Ligne jaune", 5: "Ligne bleue"}
METRO_DEPTH = 15.0


class DSM:
    """Modèle de surface HRDEM à 1 m (premier retour LiDAR : tabliers, toits, arbres), par tuiles locales de 1 km en cache."""

    def __init__(self, keep=24):
        self.dir = WORK / "structures" / "dsm"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.mem, self.keep, self.src = {}, keep, None

    def tile(self, tx, ty):
        k = (tx, ty)
        if k not in self.mem:
            f = self.dir / f"{tx}_{ty}.npz"
            if f.exists():
                a = np.load(f)["z"]
            else:
                a = self.fetch(tx, ty)
                tmp = f.with_name(f"{f.stem}.{os.getpid()}.npz")
                np.savez_compressed(tmp, z=a)
                tmp.replace(f)
            while len(self.mem) >= self.keep:
                self.mem.pop(next(iter(self.mem)))
            self.mem[k] = a
        return self.mem[k]

    def fetch(self, tx, ty):
        """1000 x 1000, entiers en cm, ligne 0 au sud, -32768 = vide."""
        os.environ.update(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_MULTIPLEX="YES", GDAL_HTTP_VERSION="2",
                          GDAL_HTTP_MAX_RETRY="5", GDAL_HTTP_RETRY_DELAY="2", GDAL_CACHEMAX="128")
        import rasterio
        from rasterio.enums import Resampling
        from rasterio.transform import from_origin
        from rasterio.vrt import WarpedVRT
        from rasterio.windows import Window
        if self.src is None:
            x0, y0, x1, y1 = EXTENT
            self.src = [WarpedVRT(rasterio.open(B + s), crs=CRS, transform=from_origin(ORIGIN_E + x0, ORIGIN_N + y1, 1, 1),
                                  width=x1 - x0, height=y1 - y0, resampling=Resampling.bilinear, nodata=-32767) for s in SURFACES]
        out = np.full((1000, 1000), -32768, "i2")
        for v in self.src:
            need = out == -32768
            if not need.any():
                break
            a = v.read(1, window=Window(tx * 1000 - EXTENT[0], EXTENT[3] - (ty + 1) * 1000, 1000, 1000), boundless=False).astype("f4")[::-1]
            ok = need & np.isfinite(a) & (a > -50) & (a < 320)
            out[ok] = np.round(a[ok] * 100).astype("i2")
        return out

    def prefetch(self, tiles, threads=5):
        """Télécharge d'avance les tuiles absentes du cache."""
        from concurrent.futures import ThreadPoolExecutor
        need = [k for k in sorted(set(tiles)) if not (self.dir / f"{k[0]}_{k[1]}.npz").exists()]

        def run(chunk):
            d = DSM(keep=1)
            for k in chunk:
                d.tile(*k)

        if need:
            print(f"MNS : {len(need)} tuiles à lire", flush=True)
            with ThreadPoolExecutor(threads) as ex:
                list(ex.map(run, [need[i::threads] for i in range(threads)]))

    def sample(self, lx, ly):
        """Altitude du pixel (m), NaN si absente."""
        lx, ly = np.asarray(lx, float), np.asarray(ly, float)
        i, j = np.floor(lx).astype(int), np.floor(ly).astype(int)
        tx, ty = i // 1000, j // 1000
        out = np.full(lx.shape, np.nan)
        ok = (lx > EXTENT[0]) & (lx < EXTENT[2]) & (ly > EXTENT[1]) & (ly < EXTENT[3])
        for a, b in sorted(set(zip(tx[ok].tolist(), ty[ok].tolist()))):
            m = ok & (tx == a) & (ty == b)
            v = self.tile(a, b)[j[m] - b * 1000, i[m] - a * 1000].astype(float)
            out[m] = np.where(v == -32768, np.nan, v / 100)
        return out


def ranges(rules, key, L):
    """[(valeur, début, fin)] en mètres depuis des règles Overture à références linéaires."""
    out = []
    for r in rules if rules is not None else []:
        b = r["between"]
        out.append((r[key], 0.0 if b is None or b[0] is None else float(b[0]) * L, L if b is None or b[1] is None else float(b[1]) * L))
    return out


def load(classes=("light_rail", "subway", "standard_gauge")):
    t = pq.read_table(WORK / "ov" / "segment.parquet", columns=["id", "names", "class", "connectors", "rail_flags", "level_rules", "geometry"],
                      filters=[("subtype", "=", "rail"), ("class", "in", list(classes))]).to_pandas()
    t["geometry"] = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.values))
    t["name"] = t.names.map(lambda n: n["primary"] if n is not None else None)
    x0, y0, x1, y1 = EXTENT
    b = shapely.bounds(t.geometry.values)
    t = t[(b[:, 0] < x1) & (b[:, 2] > x0) & (b[:, 1] < y1) & (b[:, 3] > y0)]
    return t.sort_values("id").reset_index(drop=True)


class Graph:
    """Noeuds aux 10 m le long des voies ; les connecteurs Overture relient les segments."""

    def __init__(self, segs):
        xy, seg, lev, first, joint = [], [], [], [], {}
        self.chains = []
        n = 0
        for k, r in enumerate(segs.itertuples()):
            L = shapely.length(r.geometry)
            cuts = {0.0, L}
            conn = {round(float(c["at"]) * L, 3): c["connector_id"] for c in r.connectors}
            cuts |= set(conn)
            flags = ranges(r.rail_flags, "values", L)
            levels = ranges(r.level_rules, "value", L)
            for _, a, b in flags + levels:
                cuts |= {round(a, 3), round(b, 3)}
            cuts = np.unique(np.clip(sorted(cuts), 0, L))
            cuts = cuts[np.r_[True, np.diff(cuts) > 0.05]]
            s = np.unique(np.concatenate([np.linspace(a, b, max(1, int(np.ceil((b - a) / STEP))) + 1) for a, b in zip(cuts[:-1], cuts[1:])]))
            s = s[np.r_[True, np.diff(s) > 0.05]]
            p = shapely.get_coordinates(shapely.line_interpolate_point(r.geometry, s))
            mid = (s[:-1] + s[1:]) / 2
            lv = np.zeros(len(mid), int)
            for v, a, b in levels:
                lv[(mid > a) & (mid < b) & (v > 0)] = 1
            for v, a, b in flags:
                if "is_bridge" in v:
                    lv[(mid > a) & (mid < b)] = 1
            under = np.zeros(len(mid), bool)
            for v, a, b in levels:
                under[(mid > a) & (mid < b) & (v < 0)] = True
            for v, a, b in flags:  # un « tunnel » court sans niveau négatif est un passage sous un bâtiment, au niveau du sol
                if "is_tunnel" in v:
                    m = (mid > a) & (mid < b)
                    lv[m & (under | (b - a > 300))] = 2
            ids = np.arange(n, n + len(s))
            for at, c in conn.items():
                joint.setdefault(c, []).append(int(ids[np.abs(s - at).argmin()]))
            self.chains.append(ids)
            xy.append(p)
            seg.append(np.full(len(s), k))
            lev.append(lv)
            n += len(s)
        self.xy, self.seg = np.concatenate(xy), np.concatenate(seg)
        self.elev = lev  # niveau par arête, par segment
        # Fusion des noeuds partagés
        rep = np.arange(n)
        for ids in joint.values():
            rep[ids] = min(rep[ids])
        for _ in range(3):
            rep = rep[rep]
        self.rep = rep
        e = np.concatenate([np.column_stack([c[:-1], c[1:]]) for c in self.chains])
        self.edges = rep[e]
        self.edge_seg = np.concatenate([np.full(len(c) - 1, k) for k, c in enumerate(self.chains)])
        self.edge_level = np.concatenate(lev)
        self.len = np.hypot(*(self.xy[e[:, 0]] - self.xy[e[:, 1]]).T)

    def path(self, line, spread=2.0):
        """Chemin continu qui suit au mieux une forme GTFS : renvoie les noeuds (représentants)."""
        d = shapely.distance(shapely.points(self.xy), line)
        near = np.zeros(len(self.xy), bool)
        near[d < 25] = True
        e = self.edges
        k = near[e[:, 0]] & near[e[:, 1]] & (e[:, 0] != e[:, 1])
        c = self.len[k] * (1 + ((d[e[k, 0]] + d[e[k, 1]]) / 2 / spread) ** 2)
        n = len(self.xy)
        g = sparse.coo_matrix((c, (e[k, 0], e[k, 1])), (n, n)).tocsr()
        used = np.unique(e[k])
        s = shapely.line_locate_point(line, shapely.points(self.xy[used]))
        ncomp, lab = sparse.csgraph.connected_components(g, directed=False)
        best = np.argmax(np.bincount(lab[used], minlength=ncomp))  # plus grand morceau continu
        m = lab[used] == best
        a, b = used[m][np.argmin(s[m] + 5 * d[used[m]])], used[m][np.argmax(s[m] - 5 * d[used[m]])]
        _, pred = dijkstra(g, directed=False, indices=a, return_predecessors=True)
        out = [b]
        while out[-1] != a:
            out.append(int(pred[out[-1]]))
        return np.array(out[::-1])


def triples(g):
    """Triplets de noeuds successifs, y compris à travers les jonctions presque droites."""
    out = [np.column_stack([c[:-2], c[1:-1], c[2:]]) for c in g.chains if len(c) > 2]
    t = g.rep[np.concatenate(out)]
    ends = {}
    for c in g.chains:
        ends.setdefault(int(g.rep[c[0]]), []).append(int(g.rep[c[1]]))
        ends.setdefault(int(g.rep[c[-1]]), []).append(int(g.rep[c[-2]]))
    inner = {}
    for a, b, c in t:
        inner.setdefault(int(b), []).extend((int(a), int(c)))
    extra = []
    for n, nb in ends.items():
        allnb = nb + inner.get(n, [])
        for i, a in enumerate(nb):
            for b in allnb[i + 1:]:
                u, v = g.xy[a] - g.xy[n], g.xy[b] - g.xy[n]
                if a != b and u @ v < -0.94 * np.hypot(*u) * np.hypot(*v):
                    extra.append((a, n, b))
    return np.concatenate([t, np.array(extra, int).reshape(-1, 3)])


def solve(g, target, weight, ceiling=None, tension=None, sigma=0.25, bend=0.0025, above=1.0, below=1.5, grade=0.06, rounds=20):
    """Profil en long : moindres carrés robustes sur les altitudes visées, courbure verticale pénalisée.

    above / below : écart (m) au-delà duquel une mesure trop haute (caténaire, train, toit) ou trop basse perd son poids.
    ceiling : altitude maximale permise par noeud (tunnels). tension : arêtes sans mesure, à tendre en ligne droite.
    """
    n = len(g.xy)
    act = np.unique(g.rep)
    real = g.edges[:, 0] != g.edges[:, 1]
    pos = np.full(n, -1)
    pos[act] = np.arange(len(act))
    m = len(act)
    T = triples(g)
    T = T[(T[:, 0] != T[:, 1]) & (T[:, 1] != T[:, 2])]
    h1 = np.maximum(1.0, np.hypot(*(g.xy[T[:, 1]] - g.xy[T[:, 0]]).T))
    h2 = np.maximum(1.0, np.hypot(*(g.xy[T[:, 2]] - g.xy[T[:, 1]]).T))
    r = np.arange(len(T))
    S = sparse.csr_matrix((np.concatenate([1 / h1, -1 / h1 - 1 / h2, 1 / h2]) / np.tile(bend * np.sqrt(np.minimum(1, (h1 + h2) / 2 / STEP)), 3),
                           (np.tile(r, 3), pos[T.T].ravel())), (len(T), m))
    E = g.edges[real]
    L = np.maximum(1.0, np.hypot(*(g.xy[E[:, 0]] - g.xy[E[:, 1]]).T))
    k = np.arange(len(E))
    D = sparse.csr_matrix((np.concatenate([1 / L, -1 / L]), (np.tile(k, 2), pos[E.T].ravel())), (len(E), m))
    t, w = target[act], weight[act] / sigma
    ok = np.isfinite(t) & (w > 0)
    t, w = np.where(ok, t, 0), np.where(ok, w, 0)
    top = np.full(m, np.inf) if ceiling is None else ceiling[act]
    ten = np.full(len(E), 0.2) if tension is None else np.where(tension[real], 50.0, 0.2)
    A = S.T @ S + sparse.identity(m) * 1e-9 + D.T @ sparse.diags(ten ** 2) @ D
    z, wc, wg = None, np.zeros(m), np.zeros(len(E))
    tg = np.zeros(len(E))
    for it in range(rounds):
        q = w.copy()
        if z is not None:
            e = t - z
            c = np.where(e > 0, above, below) * max(1.0, 6 * 0.6 ** it)
            q = w / (1 + (e / c) ** 2)
            wc = np.where(z > top, 4.0, 0.0)  # au-dessus du plafond : retenu ; dès que la contrainte tire vers le haut : relâché
            sl = D @ z
            hot = (np.abs(sl) > 0.97 * grade) & (it > rounds // 2)  # même règle de relâchement que le plafond
            wg, tg = np.where(hot, 300.0, 0.0), np.where(hot, np.sign(sl) * 0.97 * grade, 0.0)
        M = A + sparse.diags(q ** 2 + wc ** 2) + D.T @ sparse.diags(wg ** 2) @ D
        z = spsolve(M.tocsc(), q ** 2 * t + wc ** 2 * np.where(np.isfinite(top), top, 0) + D.T @ (wg ** 2 * tg))
    out = np.full(n, np.nan)
    out[act] = z
    return out[g.rep]


def surface(dsm, xy, r=1.2):
    """Altitude basse (3e valeur sur 9) du MNS dans un petit disque : ignore fils, poteaux et trains."""
    o = np.array([(0, 0)] + [(r * np.cos(a), r * np.sin(a)) for a in np.arange(8) * np.pi / 4])
    v = dsm.sample(xy[:, 0] + o[:, :1], xy[:, 1] + o[:, 1:])
    bad = np.isnan(v).all(0)
    return np.where(bad, np.nan, np.sort(np.where(np.isnan(v), np.where(bad, 0, np.inf), v), axis=0)[2])


def drop_roofs(g, t, jump=10.0):
    """Écarte les mesures perchées loin au-dessus de la voie voisine (toit de gare, immeuble) : NaN."""
    from scipy.ndimage import percentile_filter
    for c in g.chains:
        ok = np.isfinite(t[c])
        if ok.sum() > 3:
            v = np.interp(np.arange(len(c)), np.flatnonzero(ok), t[c][ok])
            t[c] = np.where(v - percentile_filter(v, 25, size=41, mode="nearest") > jump, np.nan, t[c])
    return t


def gtfs_shapes(name, routes=None):
    """[(route_id, direction_id, shape_id, nom de la ligne, LineString)] ; la forme la plus fréquente d'abord."""
    with zipfile.ZipFile(WORK / "gtfs" / f"{name}.zip") as f:
        r = pd.read_csv(f.open("routes.txt")).set_index("route_id")
        t = pd.read_csv(f.open("trips.txt"), usecols=["route_id", "direction_id", "shape_id"])
        if routes is not None:
            t = t[t.route_id.isin(routes)]
        n = t.groupby(["route_id", "direction_id", "shape_id"]).size().sort_values(ascending=False).reset_index()
        s = pd.concat(c[c.shape_id.isin(n.shape_id)] for c in pd.read_csv(f.open("shapes.txt"), chunksize=200_000))
    s = s.sort_values(["shape_id", "shape_pt_sequence"])
    xy = {k: np.column_stack(lonlat_to_local(q.shape_pt_lon, q.shape_pt_lat)) for k, q in s.groupby("shape_id")}
    return [(a, d, k, r.loc[a, "route_long_name"], shapely.LineString(xy[k])) for a, d, k in zip(n.route_id, n.direction_id, n.shape_id)]


def smooth_ground(g, dtm, length=150.0):
    """Sol lissé le long des voies (moyenne gaussienne par segment)."""
    from scipy.ndimage import gaussian_filter1d
    z = dtm.sample(g.xy[:, 0], g.xy[:, 1])
    out = z.copy()
    for c in g.chains:
        out[c] = gaussian_filter1d(z[c], length / STEP, mode="nearest")
    return out, z


def rows(g, segs, z, mode, names, main, track):
    """Une ligne par suite d'arêtes de même niveau, même nom et même voie."""
    out, at = [], 0
    for k, c in enumerate(g.chains):
        m = len(c) - 1
        key = list(zip(g.edge_level[at:at + m], names[at:at + m], main[at:at + m], track[at:at + m]))
        i = 0
        while i < m:
            j = i
            while j < m and key[j] == key[i]:
                j += 1
            lv, nm, mn, tr = key[i]
            if nm is not None:
                p = c[i:j + 1]
                out.append((f"{segs.id[k]}#{i}", mode, nm, int(lv), bool(mn), int(tr), shapely.linestrings(np.column_stack([g.xy[p], z[p]]))))
            i = j
        at += m
    return out


def mark(g, shapes, only=None):
    """Associe aux arêtes les lignes GTFS qui les parcourent. Renvoie (ensembles de noms, masque des sens, parcours)."""
    index = {}
    for i, (a, b) in enumerate(g.edges):
        index.setdefault((min(a, b), max(a, b)), []).append(i)
    used, sense, paths = {}, np.zeros(len(g.edges), int), []
    for route, d, sid, name, line in shapes:
        p = g.path(line)
        for a, b in zip(p[:-1], p[1:]):
            for i in index[(min(a, b), max(a, b))]:
                used.setdefault(i, {})[name] = 1
                sense[i] |= 1 << int(d)
        paths.append((name, str(route), int(d), str(sid), p))
    return used, np.where(sense == 1, 1, np.where(sense == 2, 2, 0)), paths


def elevated_runs(g, over, mask, min_len=60.0, height=2.5):
    """Passe au niveau 1 les arêtes au sol dont le MNS reste au-dessus du terrain (viaducs non signalés dans OSM)."""
    at = 0
    for c in g.chains:
        m = len(c) - 1
        hi = (np.minimum(over[c[:-1]], over[c[1:]]) > height) & (g.edge_level[at:at + m] == 0) & mask[at:at + m]
        L = g.len[at:at + m]
        i = 0
        while i < m:
            j = i
            while j < m and hi[j]:
                j += 1
            if j > i:
                near = (i > 0 and g.edge_level[at + i - 1] == 1) or (j < m and g.edge_level[at + j] == 1)
                if L[i:j].sum() > (15 if near else min_len):
                    g.edge_level[at + i:at + j] = 1
            i = max(j, i + 1)
        at += m


def node_level(g):
    """Niveau par noeud : le pont l'emporte, puis le tunnel."""
    lv = np.zeros(len(g.xy), int)
    for v in (2, 1):
        lv[g.edges[g.edge_level == v].ravel()] = v
    return lv[g.rep]


def surface_mode(g, dtm, dsm, tunnels=6.0):
    """Profil d'un réseau de surface : MNT au sol, MNS sur les ouvrages, interpolation dans les tunnels."""
    ground = dtm.sample(g.xy[:, 0], g.xy[:, 1])
    lv = node_level(g)
    top = np.full(len(ground), np.nan)
    b = lv == 1
    top[b] = surface(dsm, g.xy[b])
    t = drop_roofs(g, np.where(lv == 0, ground + 0.2, np.where(lv == 1, top, np.nan)))
    w = np.where(lv == 2, 0.0, 1.0)
    # Loin des portails, un tunnel reste nettement sous le terrain
    e = g.edges[g.edge_level == 2]
    dist = np.full(len(ground), 0.0)
    if len(e):
        n = len(ground)
        L = g.len[g.edge_level == 2]
        G = sparse.coo_matrix((np.maximum(L, .01), (e[:, 0], e[:, 1])), (n, n)).tocsr()
        portal = np.unique(np.intersect1d(e.ravel(), g.edges[g.edge_level != 2].ravel()))
        if len(portal):
            dist = dijkstra(G, directed=False, indices=portal, min_only=True)
    cap = np.where((lv == 2) & (dist > 150) & np.isfinite(dist), ground - tunnels, np.inf)
    return solve(g, t, w, cap, g.edge_level == 2), ground


def report(name, g, z, ground):
    e = g.edges[g.edges[:, 0] != g.edges[:, 1]]
    L = np.maximum(1, np.hypot(*(g.xy[e[:, 0]] - g.xy[e[:, 1]]).T))
    s = np.abs(z[e[:, 0]] - z[e[:, 1]]) / L * 100
    lv = g.edge_level
    km = [round(g.len[lv == v].sum() / 1000, 1) for v in (0, 1, 2)]
    h = z - ground
    nl = node_level(g)
    print(f"{name}: {len(g.chains)} segments, km sol/pont/tunnel {km}, pente p95 {np.percentile(s, 95):.1f} % max {s.max():.1f} %, "
          f"au-dessus du terrain: sol {np.median(h[nl == 0]) if (nl == 0).any() else 0:.1f}, pont {np.median(h[nl == 1]) if (nl == 1).any() else 0:.1f}, "
          f"tunnel {np.median(h[nl == 2]) if (nl == 2).any() else 0:.1f} (max {h[nl == 2].max() if (nl == 2).any() else 0:.1f})", flush=True)


def main():
    dtm, dsm = DTM(), DSM()
    segs = load()
    lines, paths = [], []

    def keep_paths(mode, g, z, found):
        for name, route, d, sid, p in found:
            paths.append((mode, name, route, d, sid, shapely.linestrings(np.column_stack([g.xy[p], z[p]]))))

    # REM
    s = segs[segs["class"] == "light_rail"].reset_index(drop=True)
    g = Graph(s)
    ground = dtm.sample(g.xy[:, 0], g.xy[:, 1])
    elevated_runs(g, surface(dsm, g.xy) - ground, np.ones(len(g.edges), bool))
    z, ground = surface_mode(g, dtm, dsm)
    report("REM", g, z, ground)
    used, track, found = mark(g, gtfs_shapes("rem"))
    lines += rows(g, s, z, "rem", ["REM"] * len(g.edges), [i in used for i in range(len(g.edges))], track)
    keep_paths("rem", g, z, found)

    # Trains de banlieue : les voies parcourues par une ligne d'exo ; les autres voies en service vont dans rail_other
    s = segs[segs["class"] == "standard_gauge"].reset_index(drop=True)
    shapes = gtfs_shapes("exo_trains")
    near = shapely.STRtree([x[4] for x in shapes]).query(s.geometry.values, predicate="dwithin", distance=30)[0]
    zone = shapely.box(-34_000, -14_000, 8_000, 24_000)
    s = s.iloc[np.union1d(near, np.flatnonzero(shapely.intersects(s.geometry.values, zone)))].reset_index(drop=True)
    g = Graph(s)
    z, ground = surface_mode(g, dtm, dsm)
    report("Trains", g, z, ground)
    used, track, found = mark(g, shapes)
    names = [" ; ".join(sorted(used[i])) if i in used else None for i in range(len(g.edges))]
    lines += rows(g, s, z, "train", names, [True] * len(g.edges), track)
    keep_paths("train", g, z, found)
    other = rows(g, s, z, "fret", [None if a else "Voie ferrée" for a in names], [False] * len(g.edges), np.zeros(len(g.edges), int))
    save(WORK / "rail_other.parquet", other, ["id", "mode", "name", "level", "main", "track", "geometry"])

    # Métro
    s = segs[segs["class"] == "subway"].reset_index(drop=True)
    g = Graph(s)
    g.edge_level[:] = 2
    soft, ground = smooth_ground(g, dtm)
    z = solve(g, soft - METRO_DEPTH, np.full(len(ground), 0.15), ground - 8.0, above=20, below=20)
    report("Métro", g, z, ground)
    nm = [s.name[k] if s.name[k] in METRO.values() else None for k in g.edge_seg]
    lines += rows(g, s, z, "metro", [a or "Garages et raccordements" for a in nm], [a is not None for a in nm], np.zeros(len(g.edges), int))
    shapes = gtfs_shapes("stm", routes=list(METRO))
    best = {}
    for x in shapes:
        if x[4].length > best.get(x[:2], (0,) * 4 + (shapely.Point(0, 0),))[4].length:
            best[x[:2]] = x
    keep_paths("metro", g, z, metro_paths(g, s, [best[k] for k in sorted(best)]))

    save(WORK / "rail_lines.parquet", lines, ["id", "mode", "name", "level", "main", "track", "geometry"])
    save(WORK / "rail_paths.parquet", paths, ["mode", "name", "route_id", "direction_id", "shape_id", "geometry"])


def metro_paths(g, segs, shapes):
    """Parcours du métro : les formes GTFS sont des droites entre stations, on suit donc la ligne de même nom.

    Sur la ligne Orange (deux voies distinctes), chaque sens prend la voie de droite.
    """
    out = []
    for route, d, sid, _, line in shapes:
        name = METRO[route]
        own = np.array([segs.name[k] == name for k in g.edge_seg])  # les aiguillages anonymes restent permis, mais coûteux
        e, L = g.edges, np.maximum(g.len, .01) * np.where(own, 1.0, 5.0)
        n = len(g.xy)
        a, b = g.xy[e[:, 0]], g.xy[e[:, 1]]
        mid, t = (a + b) / 2, (b - a) / np.maximum(1e-6, np.hypot(*(b - a).T))[:, None]
        # Sens de marche visé en chaque point, d'après la forme GTFS
        s0 = shapely.line_locate_point(line, shapely.points(mid))
        f = shapely.get_coordinates(shapely.line_interpolate_point(line, np.minimum(line.length, s0 + 60))) - shapely.get_coordinates(shapely.line_interpolate_point(line, np.maximum(0, s0 - 60)))
        fwd = np.where((t * f).sum(1)[:, None] >= 0, t, -t)
        # Une voie parallèle à droite rend celle-ci coûteuse
        right = mid + np.column_stack([fwd[:, 1], -fwd[:, 0]]) * 4.0
        tree = shapely.STRtree(shapely.linestrings(np.stack([a, b], 1)))
        q, hit = tree.query(shapely.points(right), predicate="dwithin", distance=2.6)
        other = np.hypot(*(mid[hit] - mid[q]).T) > 1.5
        wrong = np.zeros(len(e), bool)
        wrong[q[other & (np.abs((t[q] * t[hit]).sum(1)) > 0.9)]] = True
        G = sparse.coo_matrix((L * np.where(wrong, 3.0, 1.0), (e[:, 0], e[:, 1])), (n, n)).tocsr()
        used = np.unique(e[own])
        ends = [used[np.hypot(*(g.xy[used] - np.array(line.coords[i])).T).argmin()] for i in (0, -1)]
        dist, pred = dijkstra(G, directed=False, indices=ends[0], return_predecessors=True)
        p = [ends[1]]
        while p[-1] != ends[0]:
            if pred[p[-1]] < 0:
                raise RuntimeError(f"métro {name} : réseau coupé")
            p.append(int(pred[p[-1]]))
        out.append((name, str(route), int(d), str(sid), np.array(p[::-1])))
    return out


def save(path, data, cols):
    t = pd.DataFrame(data, columns=cols)
    g = t.geometry.values
    b = shapely.bounds(g)
    d = {c: pa.array(t[c]) for c in cols if c != "geometry"}
    d["geometry"] = pa.array(shapely.to_wkb(g, output_dimension=3))
    for i, c in enumerate(("lx0", "ly0", "lx1", "ly1")):
        d[c] = pa.array(b[:, i])
    tmp = path.with_suffix(".tmp")
    pq.write_table(pa.table(d), tmp)
    tmp.replace(path)
    km = t.assign(km=shapely.length(g) / 1000).groupby([c for c in ("mode", "level", "main") if c in cols]).km.sum().round(1)
    print(path.name, len(t), "lignes", km.to_dict(), flush=True)


if __name__ == "__main__":
    main()
