"""Système de coordonnées unique du projet.

Scène : mètres locaux autour de la Place Ville Marie, en MTM zone 8 (NAD83 SCRS, EPSG:2950).
    lx = E - 300000        (est)
    ly = N - 5040000       (nord)
    z  = altitude en mètres (CGVD2013, comme le LiDAR et le MNT)
Dans three.js : x = lx, y = z, z = -ly.

WGS84 (Overture, GTFS, arbres) et NAD83 (SCRS) sont traités comme identiques : l'écart réel
(environ 1,5 m) est absorbé par la façon dont OSM est calé sur les orthophotos. Vérifié sur le
LiDAR 2023 : décalage médian des arbres OSM < 1 m. Ne pas introduire d'autre transformation.
"""
import numpy as np
from pyproj import Transformer

ORIGIN_E, ORIGIN_N = 300_000.0, 5_040_000.0
CRS = "EPSG:2950"
# Emprise de la scène (contexte compris), multiple de 4000 m
EXTENT = (-40_000, -20_000, 16_000, 32_000)  # lx0, ly0, lx1, ly1
MTM8 = "+proj=tmerc +lat_0=0 +lon_0=-73.5 +k=0.9999 +x_0=304800 +y_0=0 +ellps=GRS80 +units=m +no_defs"
_LL = "+proj=longlat +ellps=GRS80 +no_defs"
_fwd = Transformer.from_crs(_LL, MTM8, always_xy=True)
_inv = Transformer.from_crs(MTM8, _LL, always_xy=True)


def lonlat_to_local(lon, lat):
    e, n = _fwd.transform(np.asarray(lon, float), np.asarray(lat, float))
    return np.asarray(e) - ORIGIN_E, np.asarray(n) - ORIGIN_N


def local_to_lonlat(lx, ly):
    return _inv.transform(np.asarray(lx, float) + ORIGIN_E, np.asarray(ly, float) + ORIGIN_N)


def geoms_lonlat_to_local(geoms):
    """Reprojette un tableau shapely lon/lat vers les mètres locaux."""
    import shapely
    return shapely.transform(geoms, lambda c: np.column_stack(lonlat_to_local(c[:, 0], c[:, 1])))


def agglomeration():
    """Polygone de l'agglomération de Montréal en mètres locaux (division administrative d'Overture, eau comprise)."""
    import pyarrow.parquet as pq
    import shapely
    from .tiles import WORK
    t = pq.read_table(WORK / "ov" / "division_area.parquet", columns=["names", "geometry"], filters=[("subtype", "=", "county")]).to_pandas()
    g = [w for n, w in zip(t.names, t.geometry) if n["primary"] == "Agglomération de Montréal"]
    return shapely.union_all(geoms_lonlat_to_local(shapely.from_wkb(g)))


def crs_to_local(epsg_or_proj):
    """Transformeur (x, y) -> (lx, ly) depuis un CRS NAD83 projeté (ex. EPSG:2959, 2950, 32188)."""
    t = Transformer.from_crs(epsg_or_proj, CRS, always_xy=True)

    def f(x, y):
        e, n = t.transform(np.asarray(x, float), np.asarray(y, float))
        return np.asarray(e) - ORIGIN_E, np.asarray(n) - ORIGIN_N
    return f
