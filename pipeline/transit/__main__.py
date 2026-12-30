"""Horaires et tracés du transport en commun, compilés pour le navigateur.

  python -m pipeline.transit [rail] [stm] [couronne] [--bbox=lx0,ly0,lx1,ly1] [--workers N]

Trois paquets dans public/data/transit/ : rail.bin (métro, REM, trains, chargé au départ), stm.bin (bus de la STM),
couronne.bin (bus de la STL, du RTL et d'exo qui entrent dans l'agglomération). index.json décrit les lignes, les stations,
les calendriers et les paquets. Les secondes viennent d'allure.py : vitesses plausibles dans la limite de l'horaire publié ; la
compilation en affiche le bilan. Relancer `rail` après pipeline.rails, et les bus quand la moisson LiDAR avance (altitude des ponts).
"""
import argparse
import datetime as dt
import json
import re
import time
import unicodedata
import zlib

import numpy as np

from ..common.dtm import DTM
from ..common.tiles import DATA, ROOT, WORK, write_blob
from .compile import Pack, Paths
from .geom import Deck, cumlen, drape, inside, runs, smooth
from .gtfs import DAY0, EXO_BUS, clean, read_feed, read_shapes, station_name
from .rail import LENGTH, STEP, Profile, Rails

OUT = DATA / "transit"
# description des paquets déjà compilés ; à part quand MTL_DATA redirige la sortie, pour qu'un essai ne se mêle pas à l'index publié
INFO = WORK / "transit" if DATA == ROOT / "public" / "data" else WORK / "transit" / f"essai_{zlib.crc32(str(DATA).encode()):08x}"
BIN = 300        # pas des totaux par mode, s
BINS = 36 * 12   # jusqu'à 36 h : les trajets de nuit appartiennent au jour précédent
PACKS = ["rail", "stm", "couronne"]
FILES = {"rail": ["stm", "rem", "exo_trains"], "stm": ["stm"], "couronne": ["stl", "rtl", *(f"exo_{s}" for s in EXO_BUS)]}


class Lines:
    """Lignes fusionnées par agence et numéro (la STL publie une route par sens et par période)."""

    def __init__(self):
        self.all, self.id = [], {}

    def of(self, feed, route_id):
        r = feed.routes.loc[route_id]
        k = (feed.agency, r["mode"], r.short)
        if k not in self.id:
            self.id[k] = len(self.all)
            self.all.append({"id": f"{feed.agency}-{r.short}", "mode": r["mode"], "agency": feed.agency, "short": r.short, "long": r.long,
                             "color": r.color if len(r.color) == 7 else "#8A8F98", "textColor": r.text if len(r.text) == 7 else "#FFFFFF",
                             "suburban": r["mode"] == "bus" and feed.agency != "STM"})
        i = self.id[k]
        names = self.all[i]["long"].split(" / ")
        if feed.agency == "STL" and r.long not in names and len(names) < 2:
            self.all[i]["long"] += f" / {r.long}"
        return i


def calendar(feed, svc):
    """Types de jour : {types: [[services]], days: [type par date depuis from], before, after}. svc : service_id -> indice local.

    before / after : pour chaque jour de semaine (0 = lundi), le type projeté hors validité. C'est le plus proche des bords
    parmi les types courants de ce jour de semaine, ce qui écarte les fériés.
    """
    used = {k: v for k, v in feed.services.items() if k in svc and len(v)}
    lo, hi = min(int(v[0]) for v in feed.services.values() if len(v)), max(int(v[-1]) for v in feed.services.values() if len(v))
    per = [[] for _ in range(hi - lo + 1)]
    for k, v in used.items():
        for d in v:
            per[int(d) - lo].append(svc[k])
    types, days = {}, []
    for p in per:
        days.append(types.setdefault(tuple(sorted(p)), len(types)))
    wd = [(DAY0 + dt.timedelta(lo + i)).weekday() for i in range(len(days))]

    def edge(seq):
        out = []
        for w in range(7):
            c = [days[i] for i in seq if wd[i] == w][:8]
            best = max(set(c), key=lambda t: (c.count(t), -c.index(t))) if c else 0
            out.append(best)
        return out
    n = len(days)
    iso = lambda i: (DAY0 + dt.timedelta(lo + i)).isoformat()
    return {"from": iso(0), "to": iso(n - 1), "day0": lo, "types": [list(t) for t in types], "days": days,
            "before": edge(range(n)), "after": edge(range(n - 1, -1, -1))}


def totals(cal, svc, a, b):
    """Véhicules en service par type de jour au début de chaque tranche de 5 min."""
    t = np.arange(BINS) * BIN
    out = []
    for ty in cal["types"]:
        m = np.isin(svc, ty)
        out.append((np.searchsorted(np.sort(a[m]), t, "right") - np.searchsorted(np.sort(b[m]), t, "right")).tolist())
    return out


def key(name):
    s = unicodedata.normalize("NFD", name.lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z0-9]", "", re.sub(r"^(gare|station|terminus)\s+", "", s))


def build_stations(items, dtm):
    """items : (nom, mode, ligne, x, y). Fusionne par nom à moins de 500 m, tous modes confondus.
    Renvoie les stations et une fonction (nom, x, y) -> indice de station, 65535 si aucune."""
    st = []
    for name, mode, line, x, y in items:
        k = key(name)
        s = next((s for s in st if s["k"] == k and np.hypot(s["p"][0][0] - x, s["p"][0][1] - y) < 500), None)
        if s is None:
            s = {"k": k, "names": {}, "modes": set(), "lines": set(), "p": []}
            st.append(s)
        s["names"].setdefault(mode, name)
        s["modes"].add(mode), s["lines"].add(line), s["p"].append((x, y, mode))
    out, order = [], ["metro", "rem", "train"]
    for s in sorted(st, key=lambda s: s["k"]):
        modes = sorted(s["modes"], key=order.index)
        p = np.array([q[:2] for q in s["p"] if q[2] == modes[0]]).mean(0)
        if not inside(p[None])[0]:
            continue
        s["i"] = len(out)
        out.append({"id": s["k"], "name": s["names"][modes[0]], "modes": modes, "lines": sorted(s["lines"]),
                    "x": round(float(p[0]), 1), "y": round(float(p[1]), 1), "z": round(float(dtm.sample(*p)), 1)})
    n = {}
    for s in out:  # identifiants uniques pour les homonymes éloignés
        n[s["id"]] = n.get(s["id"], 0) + 1
        if n[s["id"]] > 1:
            s["id"] += str(n[s["id"]])

    def find(name, x, y):
        k = key(name)
        return next((s["i"] for s in st if "i" in s and s["k"] == k and np.hypot(s["p"][0][0] - x, s["p"][0][1] - y) < 500), 65535)
    return out, find


def unique_tracks(paths, first, order):
    """Voies à dessiner : chaque tracé moins ce qui est déjà couvert à 1,5 m près. Ajoute au besoin des tracés partiels."""
    import shapely
    done, out = [], []
    for i in order:
        p, z, l, line = first[i]
        m = np.ones(len(p), bool)
        if done:
            tree = shapely.STRtree(done)
            m[np.unique(tree.query(shapely.points(p), "dwithin", 1.5)[0])] = False
        if m.all():
            out.append(i)
        else:
            for a, b in runs(m):
                if b - a > 200 / STEP:
                    a, b = max(0, a - 3), min(len(p), b + 3)
                    k = paths.add(p[a:b], z[a:b], l[a:b], line)
                    if k is not None:
                        out.append(k)
        done += [shapely.linestrings(p[j:j + 60]) for j in range(0, len(p) - 1, 59)]
    return out


def build_rail(dtm, deck):
    lines, paths, items = Lines(), Paths(.01, .06, .05), []
    feeds, tracks, plan = [], {}, []
    for k in FILES["rail"]:
        f = read_feed(k)
        mode = {"stm": "metro", "rem": "rem", "exo_trains": "train"}[k]
        t = f.trips[f.trips.route_id.map(f.routes["mode"]) == mode]
        rails, prof = Rails(mode), Profile(mode)
        shapes = read_shapes(k, t.shape_id.unique())
        q = f.stops[["x", "y"]].to_numpy()
        made, raw = {}, {}
        for sid, g in t.groupby("shape_id"):
            r = max(g.itertuples(), key=lambda r: r.b - r.a)
            st = q[f.stop[r.a:r.b]]
            sh = shapes[sid]
            i = np.flatnonzero(inside(sh))
            before, after, part = sh[:i[0]], sh[i[-1] + 1:], sh[i[0]:i[-1] + 1]
            a, b = (st[0], st[-1]) if mode == "metro" else (part[0], part[-1])
            p, l = rails.match(mode, f.routes.short[r.route_id], part, a, b)
            z, l = prof.sample(p, l, 14 if mode == "metro" else 8)
            alt = drape(p, STEP, l, dtm, deck, 25, depth=16 if mode == "metro" else 0, road=False)
            bad = np.isnan(z)
            if bad.mean() > .02:
                print(f"  {k} {sid} : {bad.mean():.0%} du tracé sans altitude de voie", flush=True)
            if bad.any() and not bad.all():  # raccord sans marche avec les altitudes connues
                ok = np.flatnonzero(~bad)
                alt += np.interp(np.arange(len(z)), ok, (z - alt)[ok])
            z = smooth(np.where(bad, alt, z), 10 / STEP)
            # hors emprise : la forme publiée suffit, elle ne sert qu'aux abscisses
            u = np.hypot(*(p - part[0]).T).argmin() if len(before) else 0
            v = np.hypot(*(p - part[-1]).T).argmin() + 1 if len(after) else len(p)
            pad = lambda x: np.r_[np.full(len(before), x[0]), x, np.full(len(after), x[-1])]
            p, z, l = np.vstack([before, p[u:v], after]), pad(z[u:v]), pad(l[u:v]).astype("u1")
            line = lines.of(f, r.route_id)
            pi = paths.add(p, z, l, line)
            made[sid] = (pi, p, cumlen(p), None)
            raw[pi] = (p, z, l, line, len(g))
        order = sorted(raw, key=lambda i: (-round(len(raw[i][0]) / 50), -raw[i][4]))
        plan.append((mode, raw, order))
        feeds.append((f, t, made, mode))
    for mode, raw, order in plan:
        tracks[mode] = unique_tracks(paths, {i: v[:4] for i, v in raw.items()}, order)
    svc, n = [], 0
    for f, t, *_ in feeds:
        ids = sorted(t.service_id.unique())
        svc.append({s: n + i for i, s in enumerate(ids)})
        n += len(ids)
    pack = Pack("rail", paths, n)
    for (f, t, made, mode), sv in zip(feeds, svc):
        pack.add_trips(f, t, made.get, lambda r: lines.of(f, r), lambda r: mode, sv, lambda r: station_name(r.head))
        u = t.drop_duplicates(["route_id", "shape_id", "dir"])
        seen = set()
        for r in u.itertuples():
            for s in f.stop[r.a:r.b]:
                if (s, r.route_id) not in seen:
                    seen.add((s, r.route_id))
                    w = f.stops.iloc[s]
                    items.append((station_name(w["name"]), mode, lines.of(f, r.route_id), w.x, w.y))
    stations, find = build_stations(items, dtm)
    for i, s in enumerate(pack.stops):
        pack.stops[i] = (station_name(s[0]), *s[1:])
        pack.stop_sta[i] = find(*pack.stops[i])
    return pack, lines, [(f, sv, mode) for (f, _, _, mode), sv in zip(feeds, svc)], tracks, stations


def write_pack(pack, lines, feeds, tracks, stations):
    arrays, delta = pack.arrays()
    n = write_blob(OUT / f"{pack.name}.bin", {"q": pack.paths.q, "stops": [s[0] for s in pack.stops], "heads": pack.heads}, arrays, delta)
    sv, a, b, line = pack.intervals()
    cal = []
    for f, s, mode in feeds:
        c = calendar(f, s)
        cal.append({"feed": f.key, "agency": f.agency, "mode": mode, **c, "totals": totals(c, sv, a, b) if mode == "bus" else None})
    e = np.concatenate(pack.err) if pack.err else np.zeros(1)
    info = {"id": pack.name, "bytes": n, "trips": len(pack.trips), "paths": len(pack.paths.xy), "lines": lines.all, "feeds": cal,
            "tracks": tracks, "stations": stations}
    (INFO / f"pack_{pack.name}.json").write_text(json.dumps(info, ensure_ascii=False), "utf8")
    print(f"{pack.name}.bin : {n / 1e3:.0f} ko, {len(pack.trips)} départs, {len(pack.fpat)} profils, {len(pack.ppath)} parcours, "
          f"{len(pack.paths.xy)} tracés, {len(arrays['xy'])} points, arrêt à tracé médiane {np.median(e):.1f} m, p99 {np.percentile(e, 99):.1f} m, max {e.max():.1f} m", flush=True)
    print(*pack.speeds([l["agency"] for l in lines.all]), sep="\n", flush=True)


def write_index():
    """Assemble index.json à partir des paquets présents."""
    out = {"epoch": DAY0.isoformat(), "length": LENGTH, "bin": BIN, "lines": [], "stations": [], "packs": []}
    trip = path = 0
    for name in PACKS:
        f = INFO / f"pack_{name}.json"
        if not f.exists():
            continue
        p = json.loads(f.read_text("utf8"))
        l0, s0 = len(out["lines"]), len(out["stations"])
        out["lines"] += p["lines"]
        out["stations"] += [{**s, "lines": [i + l0 for i in s["lines"]]} for s in p["stations"]]
        out["packs"].append({"id": name, "file": f"{name}.bin", "bytes": p["bytes"], "trip0": trip, "trips": p["trips"], "path0": path, "line0": l0, "station0": s0,
                             "feeds": p["feeds"], "tracks": p["tracks"]})
        trip += p["trips"]
        path += p["paths"]
    assert trip < 1 << 19, "le numéro de départ ne tient plus sur 19 bits"
    f = OUT / "index.json"
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False), "utf8")
    tmp.replace(f)
    print(f"index.json : {f.stat().st_size / 1e3:.0f} ko, {len(out['lines'])} lignes, {len(out['stations'])} stations, {trip} départs")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("packs", nargs="*", default=PACKS)
    ap.add_argument("--bbox", type=lambda s: tuple(float(x) for x in s.split(",")), help="ne garde que les bus dont le tracé touche ce rectangle (métro, REM et trains toujours complets)")
    ap.add_argument("--workers", type=int, default=2)
    o = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    INFO.mkdir(parents=True, exist_ok=True)
    dtm = DTM()
    for name in o.packs:
        t = time.time()
        if name == "rail":
            write_pack(*build_rail(dtm, Deck()))
        else:
            from .bus import build_bus
            write_pack(*build_bus(name, FILES[name], dtm, Deck(), Lines(), o.bbox, o.workers))
        print(f"{name} : {time.time() - t:.0f} s", flush=True)
    write_index()


if __name__ == "__main__":
    main()
