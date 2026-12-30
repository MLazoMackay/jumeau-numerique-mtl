"""Vérité terrain pour tests/transit.test.ts, tirée des GTFS bruts sans passer par pipeline/transit.

  python -m tests.make_transit_fixture      (environ 1 min ; à relancer avec pipeline.transit quand les GTFS changent)
"""
import csv
import datetime as dt
import io
import json
import os
import random
import re
import zipfile
from collections import defaultdict
from pathlib import Path
from zoneinfo import ZoneInfo

import shapely

from pipeline.common.geo import lonlat_to_local
from pipeline.transit.bus import agglomeration

TZ = ZoneInfo("America/Toronto")
GTFS = Path(os.environ["MTL_WORK"]) / "gtfs"
rnd = random.Random(2027)


def rows(z, name):
    return csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8-sig"), skipinitialspace=True)


def sec(s):
    h, m, x = s.split(":")
    return int(h) * 3600 + int(m) * 60 + int(x)


def active(z, day):
    """Services actifs un jour donné, lus directement dans calendar et calendar_dates."""
    k, wd = day.strftime("%Y%m%d"), day.strftime("%A").lower()
    on = {r["service_id"] for r in rows(z, "calendar.txt") if r[wd] == "1" and r["start_date"] <= k <= r["end_date"]}
    for r in rows(z, "calendar_dates.txt"):
        if r["date"] == k:
            (on.add if r["exception_type"] == "1" else on.discard)(r["service_id"])
    return on


def origin(day):
    """Midi moins 12 heures réelles, en ms epoch."""
    return int(dt.datetime(day.year, day.month, day.day, 12, tzinfo=TZ).timestamp() - 43200) * 1000


def civil(s):
    return int(dt.datetime.fromisoformat(s).replace(tzinfo=TZ).timestamp()) * 1000


INSTANTS = ["2027-01-13T08:00", "2027-01-16T23:50", "2027-01-17T00:40", "2027-01-13T12:07:31", "2027-03-05T17:20", "2027-01-23T03:10",
            "2027-03-14T00:30", "2027-03-14T01:30", "2027-03-14T03:30", "2027-03-14T09:00", "2027-01-08T00:20"]


def published(z):
    """Premier et dernier jour où au moins un service roule."""
    days = defaultdict(set)
    for r in rows(z, "calendar.txt"):
        d, end = (dt.datetime.strptime(r[k], "%Y%m%d").date() for k in ("start_date", "end_date"))
        while d <= end:
            if r[d.strftime("%A").lower()] == "1":
                days[r["service_id"]].add(d)
            d += dt.timedelta(1)
    for r in rows(z, "calendar_dates.txt"):
        (days[r["service_id"]].add if r["exception_type"] == "1" else days[r["service_id"]].discard)(dt.datetime.strptime(r["date"], "%Y%m%d").date())
    a = set().union(*days.values())
    return min(a).isoformat(), max(a).isoformat()


# Prochains départs : stations (nom dans l'application, noms GTFS) et instants, à la minute juste
STATIONS = {"Berri-UQAM": r"Station Berri-UQAM", "Vendôme": r"(Station|Gare) Vendôme", "Édouard-Montpetit": r"Station Édouard-Montpetit",
            "Gare Centrale": r"(Station )?Gare Centrale"}
BOARDS = ["2027-01-13T08:00", "2027-01-14T00:35", "2027-01-17T02:10", "2027-03-14T00:50"]
HORIZON = 6 * 3600


def main():
    zone = agglomeration()
    shapely.prepare(zone)
    counts = [{"time": t, "ms": civil(t), "n": defaultdict(int)} for t in INSTANTS]
    samples, validity = [], []
    boards = [{"station": s, "time": t, "ms": civil(t), "next": defaultdict(list)} for s in STATIONS for t in BOARDS]
    for f in sorted(GTFS.glob("*.zip")):
        key = f.stem
        z = zipfile.ZipFile(f)
        kind = {}
        for r in rows(z, "routes.txt"):
            t = int(r["route_type"])
            m = "rem" if key == "rem" else "metro" if t == 1 else "train" if t == 2 else "bus"
            kind[r["route_id"]] = (m, r["route_short_name"].strip())
        suburb = key not in ("stm", "rem", "exo_trains")
        agency = {"stm": "STM", "rem": "REM", "stl": "STL", "rtl": "RTL"}.get(key, "exo")
        validity.append({"feed": key, "agency": agency, "range": published(z)})
        keep = None
        if suburb:  # même règle que le pipeline : plus de 100 m dans l'agglomération
            pts = defaultdict(list)
            for r in rows(z, "shapes.txt"):
                pts[r["shape_id"]].append((int(r["shape_pt_sequence"]), float(r["shape_pt_lon"]), float(r["shape_pt_lat"])))
            keep = set()
            for k, v in pts.items():
                v.sort()
                x, y = lonlat_to_local([p[1] for p in v], [p[2] for p in v])
                if shapely.LineString(list(zip(x, y))).intersection(zone).length > 100:
                    keep.add(k)
        trips = {r["trip_id"]: (r["service_id"], *kind[r["route_id"]]) for r in rows(z, "trips.txt") if keep is None or r["shape_id"] in keep}
        if not trips:
            continue
        board = {} if suburb else {r["stop_id"]: s for r in rows(z, "stops.txt") for s, p in STATIONS.items() if re.fullmatch(p + r"( - Quai.*)?", r["stop_name"].strip())}
        calls, final = [], {}
        # intervalle de chaque départ
        a, b = {}, {}
        for r in rows(z, "stop_times.txt"):
            t = r["trip_id"]
            if t in trips and r["arrival_time"]:
                x, y = sec(r["arrival_time"]), sec(r["departure_time"])
                if x < a.get(t, 1 << 30):
                    a[t] = x
                if y > b.get(t, -1):
                    b[t] = y
                if r["stop_id"] in board:
                    calls.append((board[r["stop_id"]], t, y, int(r["stop_sequence"])))
                if board:
                    final[t] = max(final.get(t, 0), int(r["stop_sequence"]))
        head = {r["trip_id"]: r["trip_headsign"].strip() for r in rows(z, "trips.txt")} if board else {}
        for c in boards:
            d0 = dt.date.fromisoformat(c["time"][:10])
            for k in (-1, 0, 1):
                on, o = active(z, d0 + dt.timedelta(k)), origin(d0 + dt.timedelta(k))
                for s, t, y, n in calls:
                    if s == c["station"] and trips[t][1] != "bus" and trips[t][0] in on and n < final[t] and 0 <= o + y * 1000 - c["ms"] <= HORIZON * 1000:
                        c["next"]["|".join((*trips[t][1:], head[t]))].append(o + y * 1000)
        for c in counts:
            d0 = dt.date.fromisoformat(c["time"][:10])
            for k in (-1, 0, 1):
                on = active(z, d0 + dt.timedelta(k))
                s = (c["ms"] - origin(d0 + dt.timedelta(k))) / 1000
                for t, (svc, mode, _) in trips.items():
                    if svc in on and t in a and a[t] <= s < b[t]:
                        c["n"][f"{agency}-{mode}"] += 1
        # tirage de départs à une date où ils roulent
        by = defaultdict(list)
        for t, (svc, mode, _) in sorted(trips.items()):
            if t in a:
                by[mode].append(t)
        days = {}
        want = {}
        first = dt.date(2027, 1, 4)  # toutes les agences publient à partir de cette date
        for mode, ts in sorted(by.items()):
            n = {"metro": 40, "rem": 40, "train": 30}.get(mode, 60 if key == "stm" else 25 if key in ("stl", "rtl") else 8)
            got = 0
            while got < n:
                day = dt.date(2027, 3, 14) if got < 4 else first + dt.timedelta(rnd.randrange(75))
                if day not in days:
                    days[day] = active(z, day)
                pool = [t for t in rnd.sample(ts, min(len(ts), 4000)) if trips[t][0] in days[day] and t not in want]
                if got % 5 == 0:  # une part de trajets de nuit
                    pool = [t for t in pool if b[t] > 86400] or pool
                if not pool:
                    got += 1
                    continue
                want[rnd.choice(pool)] = day
                got += 1
        st = {r["stop_id"]: (float(r["stop_lon"]), float(r["stop_lat"])) for r in rows(z, "stops.txt")}
        seq = defaultdict(list)
        for r in rows(z, "stop_times.txt"):
            if r["trip_id"] in want:
                seq[r["trip_id"]].append((int(r["stop_sequence"]), sec(r["arrival_time"]), sec(r["departure_time"]), r["stop_id"]))
        for t, day in want.items():
            q = sorted(seq[t])
            o = origin(day)
            x, y = lonlat_to_local([st[s[3]][0] for s in q], [st[s[3]][1] for s in q])
            samples.append({"agency": agency, "mode": trips[t][1], "short": trips[t][2], "origin": o, "date": day.isoformat(),
                            "arr": [s[1] for s in q], "dep": [s[2] for s in q],
                            "x": [round(float(v), 1) for v in x], "y": [round(float(v), 1) for v in y]})
        print(key, len(trips), "départs,", len(want), "échantillons", flush=True)
    out = {"counts": [{**c, "n": dict(sorted(c["n"].items()))} for c in counts], "validity": validity,
           "boards": [{**c, "next": {k: sorted(v)[:3] for k, v in sorted(c["next"].items())}} for c in boards], "samples": samples}
    (Path(__file__).parent / "transit_fixture.json").write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False), "utf8")
    print(len(samples), "échantillons", [(c["time"], dict(c["n"])) for c in counts])


if __name__ == "__main__":
    main()
