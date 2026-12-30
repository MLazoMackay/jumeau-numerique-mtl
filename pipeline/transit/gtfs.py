"""Lecture des GTFS : une table normalisée par réseau, secondes entières et identifiants numérotés.

Cache : $MTL_WORK/transit/<réseau>.npz, refait si le zip change.
"""
import datetime as dt
import re
import shutil
import zipfile
from dataclasses import dataclass

import numpy as np
import pandas as pd

from ..common.geo import lonlat_to_local
from ..common.tiles import WORK

EXO_BUS = "citcrc citla citpi citso citsv citvr lrrs mrclasso mrclm omitsju".split()
FEEDS = ["stm", "rem", "exo_trains", "stl", "rtl", *(f"exo_{s}" for s in EXO_BUS)]
AGENCY = {"stm": "STM", "rem": "REM", "stl": "STL", "rtl": "RTL"}  # le reste : exo
DAY0 = dt.date(2026, 1, 1)  # origine des numéros de jour, partagée avec Timetable.ts


def mode_of(route_type, feed):
    """metro, rem, train ou bus (types étendus 700-799 et 1501 compris)."""
    t = int(route_type)
    return "rem" if feed == "rem" else "metro" if t == 1 else "train" if t == 2 else "bus"


@dataclass
class Feed:
    key: str
    agency: str
    routes: pd.DataFrame   # index route_id : short, long, color, text, mode
    stops: pd.DataFrame    # index entier : name, station, x, y
    trips: pd.DataFrame    # route_id, service_id, head, dir, shape_id, a, b (bornes dans les colonnes ci-dessous)
    stop: np.ndarray       # indice d'arrêt
    arr: np.ndarray        # secondes depuis « midi moins 12 h »
    dep: np.ndarray
    services: dict         # service_id -> tableau trié de numéros de jour


def read_csv(z, name, **k):
    if name not in z.namelist():
        return pd.DataFrame()
    return pd.read_csv(z.open(name), dtype=str, encoding="utf-8-sig", skipinitialspace=True, keep_default_na=False, **k)


def clean(s):
    return re.sub(r"\s+", " ", s or "").strip()


# Noms abrégés ou en capitales dans les fichiers publiés
NOMS = {"longueuiludesherbrooke": "Longueuil\u2013Université-de-Sherbrooke", "longueuiluniversitédesherbrooke": "Longueuil\u2013Université-de-Sherbrooke"}


def station_name(s):
    """Nom d'affichage d'une station : sans « Station », numéro de quai ni zone tarifaire."""
    s = clean(s)
    s = re.sub(r"\s*(-\s*)?\b(quai|zone)\b.*$", "", s, flags=re.I)
    s = re.sub(r"^station\s+", "", s, flags=re.I)
    return NOMS.get(re.sub(r"\W+", "", s).lower(), s)


def read_services(z):
    """Jours de service par service_id : calendar puis exceptions de calendar_dates."""
    out = {}
    for r in read_csv(z, "calendar.txt").itertuples():
        a, b = (dt.datetime.strptime(x, "%Y%m%d").date() for x in (r.start_date, r.end_date))
        on = [getattr(r, d) == "1" for d in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")]
        out[r.service_id] = {(a + dt.timedelta(i) - DAY0).days for i in range((b - a).days + 1) if on[(a + dt.timedelta(i)).weekday()]}
    for r in read_csv(z, "calendar_dates.txt").itertuples():
        n = (dt.datetime.strptime(r.date, "%Y%m%d").date() - DAY0).days
        s = out.setdefault(r.service_id, set())
        s.add(n) if r.exception_type == "1" else s.discard(n)
    return {k: np.array(sorted(v), "i4") for k, v in out.items()}


def read_stop_times(key, z, trips, stops):
    """Colonnes (trajet, arrêt, arrivée, départ) triées par trajet et séquence. DuckDB garde la mémoire sous 1 Go."""
    import duckdb
    src = WORK / "gtfs" / f"{key}.zip"
    cache = WORK / "transit" / f"{key}.npz"
    stamp = f"{src.stat().st_size}-{int(src.stat().st_mtime)}"
    if cache.exists():
        c = np.load(cache)
        if str(c["stamp"]) == stamp:
            return c["n"], c["stop"], c["arr"], c["dep"]
    cache.parent.mkdir(exist_ok=True, parents=True)
    txt = cache.with_suffix(".txt")
    with z.open("stop_times.txt") as f, open(txt, "wb") as o:
        shutil.copyfileobj(f, o, 1 << 22)
    c = duckdb.connect(config={"memory_limit": "900MB", "threads": 2, "temp_directory": str(cache.parent / "tmp"), "preserve_insertion_order": False})
    tt = pd.DataFrame({"trip_id": trips.trip_id.to_numpy(), "ti": np.arange(len(trips), dtype="i4")})
    ss = pd.DataFrame({"stop_id": stops.stop_id.to_numpy(), "si": np.arange(len(stops), dtype="i4")})
    c.register("tt", tt), c.register("ss", ss)
    sec = lambda f: f"(split_part({f},':',1)::int*3600+split_part({f},':',2)::int*60+split_part({f},':',3)::int)"
    q = c.execute(f"""select ti, si, {sec('trim(arrival_time)')} a, {sec('trim(departure_time)')} d
        from read_csv('{txt}', header=true, all_varchar=true, ignore_errors=false) s
        join tt on tt.trip_id = s.trip_id join ss on ss.stop_id = s.stop_id
        where arrival_time <> '' and departure_time <> '' order by ti, stop_sequence::int""").fetchnumpy()
    n = np.bincount(q["ti"], minlength=len(trips)).astype("i4")
    out = [np.asarray(q[k], "i4") for k in ("si", "a", "d")]
    np.savez(cache, stamp=stamp, n=n, stop=out[0], arr=out[1], dep=out[2])
    txt.unlink()
    return n, *out


def read_feed(key):
    z = zipfile.ZipFile(WORK / "gtfs" / f"{key}.zip")
    r = read_csv(z, "routes.txt")
    routes = pd.DataFrame({
        "short": r.route_short_name.map(clean), "long": r.route_long_name.map(clean),
        "color": "#" + r.route_color.str.upper(), "text": "#" + r.route_text_color.str.upper(),
        "mode": [mode_of(t, key) for t in r.route_type],
    }).set_index(r.route_id)
    s = read_csv(z, "stops.txt")
    x, y = lonlat_to_local(s.stop_lon.astype(float), s.stop_lat.astype(float))
    name = s.stop_name.map(clean)
    if "parent_station" in s:  # nom de la station mère, sauf s'il est tout en capitales (STM)
        up = s.parent_station.map(dict(zip(s.stop_id, name))).fillna("")
        name = up.where((up != "") & (up != up.str.upper()), name)
    stops = pd.DataFrame({"stop_id": s.stop_id, "name": name, "x": x, "y": y})
    t = read_csv(z, "trips.txt")
    trips = pd.DataFrame({
        "trip_id": t.trip_id, "route_id": t.route_id, "service_id": t.service_id, "head": t.trip_headsign.map(clean),
        "dir": t.direction_id.astype(int) if "direction_id" in t else 0, "shape_id": t.shape_id,
    })
    n, stop, arr, dep = read_stop_times(key, z, trips, stops)
    e = np.cumsum(n)
    trips["a"], trips["b"] = e - n, e
    trips = trips[n >= 2]
    return Feed(key, AGENCY.get(key, "exo"), routes, stops, trips, stop, arr, dep, read_services(z))


def read_shapes(key, ids):
    """{shape_id: tableau (n, 2) en mètres locaux}."""
    z = zipfile.ZipFile(WORK / "gtfs" / f"{key}.zip")
    s = pd.read_csv(z.open("shapes.txt"), dtype={"shape_id": str}, encoding="utf-8-sig",
                    usecols=["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"])
    s = s[s.shape_id.isin(set(ids))].sort_values(["shape_id", "shape_pt_sequence"], kind="stable")
    x, y = lonlat_to_local(s.shape_pt_lon.to_numpy(), s.shape_pt_lat.to_numpy())
    xy = np.column_stack([x, y])
    k = s.shape_id.to_numpy()
    b = np.flatnonzero(np.r_[True, k[1:] != k[:-1]])
    return {k[i]: xy[i:j] for i, j in zip(b, np.r_[b[1:], len(k)])}
