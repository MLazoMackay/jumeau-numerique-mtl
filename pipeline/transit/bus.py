"""Tracés des bus : les formes GTFS recalées dans la bonne voie, puis posées sur le relief et les ponts.

Position latérale : au milieu de la moitié droite de la chaussée, mesurée dans les polygones de voirie de la Ville quand ils
existent, sinon à une distance type de l'axe Overture. Le décalage est lissé le long du tracé ; les coins sont arrondis.
"""
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context

import numpy as np
import shapely
from shapely import STRtree

from ..common.geo import geoms_lonlat_to_local
from ..common.tiles import WORK
from .compile import Pack, Paths
from .geom import BRIDGE, GROUND, TUNNEL, cumlen, drape, normals, resample, runs, smooth
from .gtfs import read_feed, read_shapes

STEP = 4.0
# Limite supposée (km/h) quand Overture n'en donne pas, dans l'ordre de MAIN
SPEED = [100, 80, 50, 50, 50, 40, 50, 20, 40, 30]
MAIN = ["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "unclassified", "living_street", "unknown", "service"]


def agglomeration():
    import pyarrow.parquet as pq
    t = pq.read_table(WORK / "ov" / "division_area.parquet", columns=["names", "subtype", "geometry"], filters=[("subtype", "=", "county")]).to_pandas()
    i = [k for k, n in enumerate(t.names) if n["primary"] == "Agglomération de Montréal"]
    return shapely.union_all(geoms_lonlat_to_local(shapely.from_wkb(t.geometry.to_numpy()[i])))


class Streets:
    """Axes d'Overture (sens unique, ponts, tunnels) et chaussées de la Ville, limités aux abords des tracés."""

    def __init__(self, near):
        """near : arbre des formes à recaler."""
        import pyarrow.parquet as pq
        a, b, kind, one, lv, vmax = [], [], [], [], [], []
        f = pq.ParquetFile(WORK / "ov" / "segment.parquet")
        cols = ["subtype", "class", "subclass", "road_flags", "access_restrictions", "speed_limits", "geometry"]
        for batch in f.iter_batches(50_000, columns=cols):
            t = batch.to_pandas()
            t = t[(t.subtype == "road") & t["class"].isin(MAIN) & ~t.subclass.isin(["driveway", "parking_aisle"])]
            if not len(t):
                continue
            g = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.to_numpy()))
            keep = np.unique(near.query(g, "dwithin", 30)[0])
            for k in keep:
                c = shapely.get_coordinates(g[k])
                s = cumlen(c)
                n = len(c) - 1
                l = np.zeros(n, "u1")
                mid = (s[1:] + s[:-1]) / 2 / max(s[-1], 1e-6)
                for r in t.road_flags.iloc[k] if t.road_flags.iloc[k] is not None else []:
                    lo, hi = r["between"] if r["between"] is not None else (0, 1)
                    for v in r["values"]:
                        if v in ("is_bridge", "is_tunnel"):
                            l[(mid >= lo) & (mid <= hi)] = BRIDGE if v == "is_bridge" else TUNNEL
                w = np.full(n, SPEED[MAIN.index(t["class"].iloc[k])], "f4")
                for r in t.speed_limits.iloc[k] if t.speed_limits.iloc[k] is not None else []:
                    if r["max_speed"] and not r["when"]:
                        lo, hi = r["between"] if r["between"] is not None else (0, 1)
                        w[(mid >= lo) & (mid <= hi)] = r["max_speed"]["value"] * (1.609 if r["max_speed"]["unit"] == "mph" else 1)
                a.append(c[:-1]), b.append(c[1:]), lv.append(l), vmax.append(w)
                kind.append(np.full(n, MAIN.index(t["class"].iloc[k]), "u1"))
                one.append(np.full(n, oneway(t.access_restrictions.iloc[k]), "i1"))
        self.a, self.b = np.concatenate(a), np.concatenate(b)
        self.kind, self.one, self.lv = np.concatenate(kind), np.concatenate(one), np.concatenate(lv)
        self.speed = np.concatenate(vmax) / 3.6
        self.tree = STRtree(shapely.linestrings(np.stack([self.a, self.b], 1)))
        # Chaussées : les intersections n'ont pas de bord utile, le décalage y est interpolé
        t = pq.read_table(WORK / "ville" / "voirie.parquet", columns=["CATEGORIECHAUSSEE_REF", "POSITION_REF", "geometry"],
                          filters=[("CATEGORIECHAUSSEE_REF", "in", ["Rue", "Autoroute", "Bretelle"])]).to_pandas()
        g = geoms_lonlat_to_local(shapely.from_wkb(t.geometry.to_numpy()))
        k = np.unique(near.query(g, "intersects")[0])
        self.way = g[k]
        # position 1 à 3 : pont ou viaduc ; 7 et 8 : tunnel
        pos = t.POSITION_REF.str.extract(r"\((\d)\)")[0].fillna("5").astype(int).to_numpy()[k]
        self.wlv = np.where(pos <= 3, BRIDGE, np.where(pos >= 7, TUNNEL, GROUND)).astype("u1")
        shapely.prepare(self.way)
        self.wtree = STRtree(self.way)

    def axis(self, p, t, reach=16.0):
        """Rue la plus proche de même direction : (indice ou -1, décalage signé vers la droite)."""
        i, j = self.tree.query(shapely.points(p), "dwithin", reach)
        d = self.b[j] - self.a[j]
        L = np.maximum(np.hypot(*d.T), 1e-6)
        cos = (d * t[i]).sum(1) / L
        r = p[i] - self.a[j]
        u = np.clip((r * d).sum(1) / L ** 2, 0, 1)
        v = r - u[:, None] * d
        e = np.hypot(*v.T)
        ok = np.abs(cos) > .87
        ok &= (self.one[j] == 0) | (cos * self.one[j] > 0)
        i, j, v, e = i[ok], j[ok], v[ok], e[ok]
        o = np.lexsort((e + 5 * (self.kind[j] == MAIN.index("service")), i))
        o = o[np.r_[True, i[o][1:] != i[o][:-1]]] if len(o) else o
        idx, off = np.full(len(p), -1), np.zeros(len(p))
        idx[i[o]] = j[o]
        off[i[o]] = v[o, 0] * t[i[o], 1] - v[o, 1] * t[i[o], 0]
        return idx, off

    def lane(self, p, t):
        """Dans une chaussée de la Ville : (décalage du point par rapport au milieu, vers la droite ; largeur), NaN ailleurs ;
        niveau de la chaussée, 255 si elle est absente ou si plusieurs se superposent."""
        n = np.column_stack([t[:, 1], -t[:, 0]])
        i, j = self.wtree.query(shapely.points(p), "intersects")
        lv = np.full(len(p), 255, "u1")
        lv[i] = self.wlv[j]
        lv[np.bincount(i, minlength=len(p)) > 1] = 255
        _, k = np.unique(i, return_index=True)
        i, j = i[k], j[k]
        c, w = np.full(len(p), np.nan), np.full(len(p), np.nan)
        if not len(i):
            return c, w, lv
        ray = shapely.linestrings(np.stack([p[i] - 20 * n[i], p[i] + 20 * n[i]], 1))
        x = shapely.intersection(ray, self.way[j])
        part, at = shapely.get_parts(x, return_index=True)
        q = shapely.get_coordinates(shapely.line_interpolate_point(part, 0)), shapely.get_coordinates(shapely.line_interpolate_point(part, 1, normalized=True))
        lo, hi = (((e - p[i[at]]) * n[i[at]]).sum(1) for e in q)
        lo, hi = np.minimum(lo, hi), np.maximum(lo, hi)
        ok = (lo <= 0) & (hi >= 0) & (hi - lo > 4) & (hi - lo < 28)
        c[i[at[ok]]], w[i[at[ok]]] = -(lo[ok] + hi[ok]) / 2, (hi - lo)[ok]
        return c, w, lv


def oneway(rules):
    """1 : sens de la géométrie seulement ; -1 : sens inverse ; 0 : double sens."""
    for r in rules if rules is not None else []:
        w = r["when"]
        if r["access_type"] == "denied" and w and w["heading"] and not any(w[k] is not None and len(w[k]) for k in ("mode", "using", "recognized", "vehicle")):
            return -1 if w["heading"] == "forward" else 1
    return 0


def place(shape, streets):
    """Forme GTFS -> (points à pas STEP, niveau, limite de vitesse en m/s)."""
    from scipy.ndimage import median_filter
    p = smooth(resample(shape, STEP), 1.0)
    n = normals(p)
    t = np.column_stack([-n[:, 1], n[:, 0]])
    k, off = streets.axis(p, t)
    c, w, city = streets.lane(p, t)
    on = k >= 0
    two = on & (streets.one[k] == 0)
    kind = streets.kind[k]
    # Position voulue par rapport au milieu de la chaussée, vers la droite
    want = np.where(two, np.clip(w / 4, 1.6, 3.3), np.clip(w / 2 - 4.6, 0, 3.3))
    shift = want - c
    big = kind < MAIN.index("tertiary")
    ax = np.where(two, np.where(big, 2.7, 1.9), np.where(kind < MAIN.index("primary"), 2.0, np.where(big, 1.5, 0.3)))
    shift = np.where(np.isnan(shift), np.where(on & (kind != MAIN.index("service")), ax - off, np.nan), shift)
    shift[np.abs(shift) > 9] = np.nan
    good = np.flatnonzero(np.isfinite(shift))
    if len(good):
        i = np.arange(len(p))
        full = np.interp(i, good, shift[good])
        far = distance_to(good, len(p))
        full *= np.exp(-np.maximum(0, far * STEP - 40) / 40)
        full = smooth(median_filter(full, 11, mode="nearest"), 12 / STEP)
        p = p + n * full[:, None]
    p = smooth(p, 5 / STEP)
    level = np.where(on, streets.lv[k], GROUND).astype("u1")
    level = np.where((city != 255) & (city != GROUND), city, level)
    # hors des rues connues (terminus, voie réservée) : 50 km/h ; le filtre écarte les rues croisées et les bretelles longées
    speed = median_filter(np.where(on, streets.speed[k], 50 / 3.6), 15, mode="nearest")
    return p, median_filter(level, 5, mode="nearest"), speed


def distance_to(good, n):
    """Distance (en échantillons) au plus proche indice de `good`, pour 0..n-1."""
    i = np.arange(n)
    k = np.searchsorted(good, i)
    return np.minimum(np.abs(i - good[np.clip(k - 1, 0, len(good) - 1)]), np.abs(good[np.clip(k, 0, len(good) - 1)] - i))


def open_air(p, level, dtm, most=80):
    """Un « tunnel » de moins de `most` mètres où le MNT ne passe pas au-dessus des portails est une chaussée à l'air libre sous un
    échangeur : elle reste au sol. Sinon l'altitude, coupée de la suite du trajet, s'accroche au viaduc du dessus."""
    g, level = dtm.sample(p[:, 0], p[:, 1]), level.copy()
    for a, b in runs(level == TUNNEL):
        if a and b < len(p) and (b - a) * STEP < most and (g[a:b] < max(g[a - 1], g[b]) + 1).all():
            level[a:b] = GROUND
    return level


_job = {}


def finish(k):
    """Un tracé complet, dans un processus de travail (hérite de _job par fork)."""
    p, l, v = place(_job["shapes"][k], _job["streets"])
    l = open_air(p, l, _job["dtm"])
    s = cumlen(p)
    free = np.r_[0, np.cumsum(np.diff(s) * 2 / (v[1:] + v[:-1]))]
    return p, drape(p, STEP, l, _job["dtm"], _job["deck"], 14, clearance=6.5), l, s, free


def build_bus(name, keys, dtm, deck, lines, bbox=None, workers=2, log=print):
    paths = Paths(.1, .2, .15)
    zone = agglomeration()
    shapely.prepare(zone)
    feeds, shapes = [], {}
    for key in keys:
        f = read_feed(key)
        t = f.trips[f.trips.route_id.map(f.routes["mode"]) == "bus"]
        sh = read_shapes(key, t.shape_id.unique())
        g = {k: shapely.linestrings(v) for k, v in sh.items()}
        ok = {k for k, l in g.items() if name == "stm" or shapely.length(shapely.intersection(l, zone)) > 100}
        if bbox:
            ok = {k for k in ok if shapely.intersects(g[k], shapely.box(*bbox))}
        t = t[t.shape_id.isin(ok)]
        if not len(t):
            continue
        for k in ok:
            shapes[(key, k)] = sh[k]
        feeds.append((f, t))
        log(f"  {key} : {len(ok)} tracés sur {len(sh)}, {len(t)} départs", flush=True)
    if not shapes:
        raise SystemExit(f"{name} : aucun tracé dans ce rectangle")
    order = sorted(shapes)
    streets = Streets(STRtree([shapely.linestrings(shapes[k]) for k in order]))
    log(f"  {len(streets.a)} tronçons de rue, {len(streets.way)} chaussées", flush=True)
    first, main = {}, {}
    for f, t in feeds:
        for r in t.drop_duplicates("shape_id").itertuples():
            first[(f.key, r.shape_id)] = lines.of(f, r.route_id)
        for (route, d, sid), n in t.groupby(["route_id", "dir", "shape_id"]).size().items():
            k = (first[(f.key, sid)], route if f.agency == "STL" else d)
            if n > main.get(k, (0, None))[0]:
                main[k] = (n, (f.key, sid))
    made = {}
    _job.update(shapes=shapes, streets=streets, dtm=dtm, deck=deck)
    with ProcessPoolExecutor(workers, mp_context=get_context("fork")) as ex:
        for i, (k, (p, z, l, s, free)) in enumerate(zip(order, ex.map(finish, order, chunksize=4))):
            j = paths.add(p, z, l, first[k])
            made[k] = None if j is None else (j, p, s, free)
            if i % 100 == 99:
                log(f"  {i + 1}/{len(order)} tracés", flush=True)
    svc, n = [], 0
    for f, t in feeds:
        ids = sorted(t.service_id.unique())
        svc.append({s: n + i for i, s in enumerate(ids)})
        n += len(ids)
    pack = Pack(name, paths, n)
    for (f, t), sv in zip(feeds, svc):
        pack.add_trips(f, t, lambda s: made.get((f.key, s)), lambda r: lines.of(f, r), lambda r: "bus", sv, lambda r: r.head)
    tracks = {"bus": sorted({made[k][0] for _, k in main.values() if made.get(k)})}
    return pack, lines, [(f, sv, "bus") for (f, _), sv in zip(feeds, svc)], tracks, []
