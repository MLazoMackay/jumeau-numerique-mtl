"""Étiquettes : noms de rues, écussons de routes, eau, lieux, limites administratives et index de recherche.

    python -m pipeline.labels [--bbox=lx0,ly0,lx1,ly1] [--workers 2]

Sources : Overture (géométrie et noms OSM), géobase de la Ville (odonymes officiels), GTFS (stations).
Aucune dépendance au LiDAR. Tout le territoire est toujours calculé ; --bbox limite seulement les tuiles écrites,
pour que le résultat d'une tuile ne dépende pas de l'emprise demandée.

Sorties dans public/data/labels/ :
  {1,2,3}/{tx}_{ty}.bin   ancres de noms de rues et de cours d'eau, avec le bout de tracé qui porte le texte
  lieux.json              villes, arrondissements, quartiers, parcs, lacs, îles, ponts
  limites.json            polygones simplifiés des arrondissements et des villes (live.place)
  recherche.json          index du champ de recherche

Une ancre = le point milieu d'un nom. Elle porte `d`, la profondeur maximale (m) où elle peut paraître : les ancres d'une
même rue sont choisies de la plus utile à la moins utile, chacune loin des précédentes, donc les noms se resserrent
en zoomant sans jamais se déplacer. Le niveau de tuile découle de `d` ; les niveaux s'ajoutent, ils ne se remplacent pas.
"""
import argparse
import csv
import io
import json
import re
import shutil
import time
import unicodedata
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor

import numpy as np
import shapely

from .common.dtm import DTM
from .common.geo import EXTENT, geoms_lonlat_to_local, lonlat_to_local
from .common.tiles import DATA, SIZES, WORK, write_manifest, write_tile

OUT = DATA / "labels"
# Mètres au sol par pixel et par mètre de profondeur (champ de 32 degrés, fenêtre de 1080 px)
MPP = 2 * np.tan(np.radians(16)) / 1080
# Classes d'ancres. Mêmes valeurs dans src/engine/layers/labels/data.ts
C_AUTOROUTE, C_ARTERE, C_COLLECTRICE, C_LOCALE, C_SENTIER, C_EAU = range(6)
CAP = {C_AUTOROUTE: 11000, C_ARTERE: 10000, C_COLLECTRICE: 4200, C_LOCALE: 1700, C_SENTIER: 900, C_EAU: 40000}
PX = {C_AUTOROUTE: 12.5, C_ARTERE: 13, C_COLLECTRICE: 12, C_LOCALE: 11.5, C_SENTIER: 11, C_EAU: 15}
GAP = {C_EAU: 620}  # écart minimal entre deux noms d'une même rue, px (300 sinon)
CLASSES = {"motorway": C_AUTOROUTE, "trunk": C_ARTERE, "primary": C_ARTERE, "secondary": C_ARTERE,
           "tertiary": C_COLLECTRICE, "residential": C_LOCALE, "unclassified": C_LOCALE, "living_street": C_LOCALE,
           "pedestrian": C_LOCALE, "service": C_SENTIER, "path": C_SENTIER, "footway": C_SENTIER, "track": C_SENTIER}
LEVEL_MIN = {3: 5000, 2: 1700, 1: 0}  # profondeur minimale de l'ancre pour entrer dans le niveau


# ---------------------------------------------------------------- noms

def key(s):
    """Clé de comparaison : sans accent, casse, espace ni ponctuation."""
    s = unicodedata.normalize("NFD", s.replace("œ", "oe").replace("Œ", "OE"))
    return re.sub(r"[^a-z0-9]", "", "".join(c for c in s if not unicodedata.combining(c)).lower())


_PART = r"(?:de la|de l'|du|des|de|d'|la|le|les|l'|aux|au|à la|à l'|à)"
_EN = {"street": "Rue", "avenue": "Avenue", "crescent": "Croissant", "road": "Chemin", "place": "Place",
       "drive": "Promenade", "boulevard": "Boulevard", "terrace": "Terrasse", "circle": "Cercle", "square": "Carré"}


def typo(s):
    """Typographie française d'un odonyme : abréviations, saints, points cardinaux, première majuscule."""
    s = re.sub(r"\s+", " ", s.replace("’", "'").replace("‘", "'").strip())
    s = re.sub(r"\s+-\s+(Voie de (desserte|service).*|.*\b(Drive|Road|Street|Highway))$", "", s)
    s = re.sub(r"\b(S)(ain)?t(e?)\.?[ -](?=[A-ZÉÈÀÂÎÔ])", lambda m: "Saint" + m[3] + "-", s) if re.search(r"\bSte?[. -]|\bSainte? ", s) else s
    s = re.sub(r"^(Boul|Bd|Blvd)\.? ", "Boulevard ", s, flags=re.I)
    s = re.sub(r"^(Av|Ave)\.? ", "Avenue ", s, flags=re.I)
    s = re.sub(r"^Ch\.? (?=[A-Zd])", "Chemin ", s)
    s = re.sub(r"^(\w+ .+) ([OENS])\.?$", lambda m: f"{m[1]} {dict(O='Ouest', E='Est', N='Nord', S='Sud')[m[2]]}", s)
    s = re.sub(r"^(Avenue|Rue) (\d+(?:re|e))$", r"\2 \1", s)
    s = re.sub(r"\b[Vv]ieux[ -][Pp]ort\b", "Vieux-Port", s)
    if s.isupper() and len(s) > 4:
        s = s.title()
    return s[:1].upper() + s[1:]


class Odonymes:
    """Noms officiels de la géobase, par municipalité."""

    def __init__(self):
        import pyarrow.parquet as pq
        t = pq.read_table(WORK / "api" / "geobase.parquet", columns=["ODONYME", "TYP_VOIE", "LIM_GCH", "LIM_DRT", "CLASSE"]).to_pydict()
        by, allk = defaultdict(Counter), defaultdict(Counter)
        for o, ty, a, b, c in zip(t["ODONYME"], t["TYP_VOIE"], t["LIM_GCH"], t["LIM_DRT"], t["CLASSE"]):
            if ty == "voie" and re.search("Non-nommée|Privée|Dépôt", o) or c == "9":
                continue
            o = o.strip()
            for m in {key(a), key(b)} - {""}:
                by[m, key(o)][o] += 1
            allk[key(o)][o] += 1
        top = lambda d: {k: v.most_common(1)[0][0] for k, v in d.items()}
        self.by, self.all = top(by), top(allk)
        self.loose = defaultdict(set)  # (ville, clé sans particules) -> noms officiels
        self.town = defaultdict(set)
        for (m, k), o in self.by.items():
            self.loose[m, self._bare(o)].add(o)
            self.town[m].add(o)
        self.used = defaultdict(set)
        self.stats = Counter()

    @staticmethod
    def _bare(s):
        t, _, r = s.partition(" ")
        return key(t) + key(re.sub(rf"^{_PART}\s*(?=\S)", "", r, flags=re.I)) if r else key(s)

    def exact(self, name, town):
        o = self.by.get((town, key(name))) or self.all.get(key(name))
        if not o:  # forme anglaise : « Redpath Crescent » -> « Croissant Redpath »
            m = re.match(r"^(?:Rue |Chemin )?(.+) (\w+)$", name)
            if m and m[2].lower() in _EN:
                o = self.by.get((town, key(_EN[m[2].lower()] + m[1])))
        if o:
            self.used[town].add(o)
        return o

    def near(self, name, town):
        """Orthographe voisine, seulement vers un nom officiel qu'aucune autre rue de la ville ne porte déjà."""
        free = [o for o in self.loose.get((town, self._bare(name)), ()) if o not in self.used[town]]
        if len(free) == 1:
            return free[0]
        # Même nom propre, générique différent : « Rue Westcroft » est officiellement « Route Westcroft »
        ty, _, sp = name.partition(" ")
        same = [o for o in self.town[town] - self.used[town] if sp and key(o.partition(" ")[2]) == key(sp)]
        if len(same) == 1:
            return same[0]
        k = key(name)
        if len(k) < 10 or re.search(r"\d", k):
            return None
        c = [o for o in self.town[town] - self.used[town] if o.split(" ")[0] == ty and abs(len(key(o)) - len(k)) < 3 and lev(key(o), k, 2) <= 2]
        return c[0] if len(c) == 1 else None


def lev(a, b, cap):
    p = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        q = [i]
        for j, y in enumerate(b, 1):
            q.append(min(p[j] + 1, q[-1] + 1, p[j - 1] + (x != y)))
        if min(q) > cap:
            return cap + 1
        p = q
    return p[-1]


def width_em(s):
    """Largeur approximative du texte en Inter 600, en cadratins. Le moteur mesure la vraie."""
    w = {**dict.fromkeys("iIl.,'’|j", .29), **dict.fromkeys("tfr-", .4), **dict.fromkeys("mwMWŒœ–", .9), " ": .26}
    return sum(w.get(c, .7 if c.isupper() else .58) for c in s)


# ---------------------------------------------------------------- lectures

def query(sql):
    import duckdb
    c = duckdb.connect()
    c.execute("set memory_limit='900MB'; set threads=1; set preserve_insertion_order=true")
    return c.sql(sql.replace("$W", str(WORK))).fetchall()


def wkb(rows):
    return geoms_lonlat_to_local(shapely.from_wkb([bytes(r) for r in rows]))


def towns():
    """Polygones des municipalités et des arrondissements de Montréal (mètres locaux)."""
    r = query("""select names.primary, subtype, geometry from '$W/ov/division_area.parquet'
                 where subtype in ('locality','macrohood') and is_land order by names.primary, id""")
    g = shapely.make_valid(wkb([x[2] for x in r]))
    city = {n: p for (n, s, _), p in zip(r, g) if s == "locality"}
    boro = {n: p for (n, s, _), p in zip(r, g) if s == "macrohood" and shapely.contains(city["Montréal"].buffer(300), p.representative_point())}
    return city, boro


AGGLO = ["Montréal", "Baie-D'Urfé", "Beaconsfield", "Côte-Saint-Luc", "Dollard-des-Ormeaux", "Dorval", "Hampstead", "Kirkland",
         "L'Île-Dorval", "Mont-Royal", "Montréal-Est", "Montréal-Ouest", "Pointe-Claire", "Sainte-Anne-de-Bellevue", "Senneville", "Westmount"]


# ---------------------------------------------------------------- tracés

def chains(segs):
    """Assemble les segments d'un même nom en longs tracés. segs : [(coords, coupures, sol)] ; à chaque noeud on relie les
    deux bouts les plus alignés. Renvoie [(coords, abscisses des coupures, intervalles hors sol)]."""
    nd = lambda p: (round(p[0] * 5), round(p[1] * 5))
    ends = defaultdict(list)
    for i, (c, _, _) in enumerate(segs):
        for e in (0, 1):
            p = c if e == 0 else c[::-1]
            k = min(len(p) - 1, 1 + int(np.searchsorted(np.cumsum(np.hypot(*np.diff(p, axis=0).T)), 12)))
            d = p[k] - p[0]
            ends[nd(p[0])].append((i, e, d / (np.hypot(*d) or 1)))
    link = {}
    for l in ends.values():
        if len(l) < 2:
            continue
        pairs = sorted((float(a[2] @ b[2]), a[:2], b[:2]) for x, a in enumerate(l) for b in l[x + 1:] if a[0] != b[0])
        for cos, a, b in pairs:
            if cos > -.6:
                break
            if a not in link and b not in link:
                link[a], link[b] = b, a
    done, out = set(), []
    for i in range(len(segs)):
        if i in done:
            continue
        cur, seen = (i, 0), {i}
        while cur in link and link[cur][0] not in seen:  # remonte au début du tracé
            j, e = link[cur]
            seen.add(j)
            cur = (j, 1 - e)
        pts, cuts, off, s = [], [], [], 0.0
        while cur and cur[0] not in done:
            j, e = cur
            done.add(j)
            c, k, b = segs[j]
            L = float(np.hypot(*np.diff(c, axis=0).T).sum())
            pts.append((c if e == 0 else c[::-1])[1 if pts else 0:])
            cuts += [s + (t if e == 0 else 1 - t) * L for t in k]
            off += [(s + (u if e == 0 else 1 - v) * L, s + (v if e == 0 else 1 - u) * L) for u, v in b]
            s += L
            cur = link.get((j, 1 - e))
        out.append((np.vstack(pts), cuts, off))
    return out


HALF = np.array([20, 30, 45, 70, 100, 150, 220, 330, 500, 750, 1100, 1600, 2400])
STEP = 4.0


def candidates(chain, water=False):
    """Milieux d'îlots d'un tracé, avec la demi-longueur presque droite disponible autour. -> [(s, demi, îlot)], P, Z"""
    c, cuts, off = chain
    d = np.hypot(*np.diff(c, axis=0).T)
    keep = np.r_[True, d > .05]
    c = c[keep]
    if len(c) < 2:
        return [], None
    s = np.r_[0, np.cumsum(np.hypot(*np.diff(c, axis=0).T))]
    L = s[-1]
    step = 25.0 if water else STEP
    n = int(L / step) + 1
    if n < 4:
        return [], None
    u = np.linspace(0, L, n)
    h = L / (n - 1)
    P = np.column_stack([np.interp(u, s, c[:, 0]), np.interp(u, s, c[:, 1])])
    if water:
        from scipy.ndimage import gaussian_filter1d
        P = gaussian_filter1d(P, 8, axis=0, mode="nearest")
    a = np.maximum(np.arange(n) - 2, 0)
    b = np.minimum(np.arange(n) + 2, n - 1)
    T = np.arctan2(P[b, 1] - P[a, 1], P[b, 0] - P[a, 0])
    bounds = sorted({0.0, L, *cuts, *(x for o in off for x in o)})
    blocks, last = [], bounds[0]
    for x in bounds[1:]:
        if x - last >= 18:
            blocks.append((last, x))
        last = x
    long = 1500 if water else 260
    out = []
    for x0, x1 in blocks:
        b_ = x1 - x0
        m = max(1, int(np.ceil(b_ / long)))
        for q in range(m):
            sc = x0 + (q + .5) * b_ / m
            if b_ < 28 or any(p - 12 < sc < r + 12 for p, r in off):
                continue
            i, half = int(round(sc / h)), 0
            for H in HALF:
                k = int(H / h)
                if k < 1:
                    continue
                if H > min(sc, L - sc) or i - k < 0 or i + k >= n:
                    break
                ch = P[i + k] - P[i - k]
                dev = np.abs((T[i - k:i + k + 1] - np.arctan2(ch[1], ch[0]) + np.pi) % (2 * np.pi) - np.pi)
                if dev.max() > (.9 if water else .62):
                    break
                half = H
            if half:
                out.append((sc, int(half), b_ / m))
    return out, (u, P)


def simplify(P, half):
    """Simplifie un bout de tracé centré : fin près du milieu, plus grossier vers les bouts."""
    n = len(P)
    r = np.abs(np.linspace(-half, half, n))
    keep = np.zeros(n, bool)
    keep[[0, -1]] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        d = P[b] - P[a]
        q = P[a + 1:b] - P[a]
        e = np.abs(d[0] * q[:, 1] - d[1] * q[:, 0]) / (np.hypot(*d) or 1) / np.maximum(.45, .012 * r[a + 1:b])
        k = int(e.argmax())
        if e[k] > 1:
            keep[a + 1 + k] = True
            stack += [(a, a + 1 + k), (a + 1 + k, b)]
    return keep


def anchors(name, cls, segs):
    """Ancres d'une rue, de la plus utile à la moins utile. -> [(d, coords)]"""
    water = cls == C_EAU
    C, src = [], []
    for ch in chains(segs):
        cand, g = candidates(ch, water)
        for s, half, block in cand:
            i = int(np.searchsorted(g[0], s))
            C.append((*g[1][min(i, len(g[1]) - 1)], half, block, s))
            src.append(g)
    if not C:
        return []
    C = np.array(C)
    text = width_em(name) * PX[cls] * (1.12 if water else 1)
    need = text * .56 * MPP  # demi-texte en mètres, par mètre de profondeur
    cap = 12000 if water and not re.search("Fleuve|Prairies|Mille Îles", name) else CAP[cls]
    fit = np.minimum(C[:, 2] / need, cap)
    r2 = np.full(len(C), np.inf)
    mid = np.hypot(*(C[:, :2] - np.median(C[:, :2], axis=0)).T)
    gap = (text + GAP.get(cls, 300)) * MPP
    lo = 1500 if water else 300
    out = []
    while True:
        r = np.sqrt(r2)
        eff = np.minimum(fit, r / gap)
        bonus = np.minimum(r, 5e4) * .02 - (mid * .05 if not out else 0) + np.minimum(C[:, 3], 120) * .5
        score = np.where(eff > lo, eff + bonus, -1)
        k = int(score.argmax())
        if score[k] < 0 or len(out) > 400:
            break
        d = float(eff[k])
        u, P = src[k]
        half = min(C[k, 2], max(30.0, d * need * 1.5))
        a, b = np.searchsorted(u, [C[k, 4] - half, C[k, 4] + half])
        Q = P[a:min(b + 1, len(P))]
        out.append((d, Q[simplify(Q, half)]))
        r2 = np.minimum(r2, (C[:, 0] - C[k, 0]) ** 2 + (C[:, 1] - C[k, 1]) ** 2)
        r2[k] = 0
    return out


def _job(chunk):
    return [(n, c, anchors(n, c, s), extent([x[0] for x in s])) for n, c, s in chunk]


def extent(cs):
    a = np.vstack([c[[0, -1]] for c in cs])
    lo, hi = a.min(0), a.max(0)
    return float(np.hypot(*(hi - lo)))


# ---------------------------------------------------------------- rues

def load_streets(city, boro):
    x0, y0, x1, y1 = EXTENT
    rows = query("""select names.primary, class, coalesce(subclass, ''), geometry,
          list_transform(connectors, lambda c: hash(c.connector_id)), list_transform(connectors, lambda c: c.at),
          list_transform(list_filter(coalesce(road_flags, []), lambda f: list_has_any(f.values, ['is_bridge','is_tunnel'])), lambda f: coalesce(f.between, [0.0, 1.0])),
          list_transform(coalesce(routes, []), lambda r: [r.network, r.ref]),
          list_has_any(flatten(list_transform(coalesce(road_flags, []), lambda f: f.values)), ['is_under_construction','is_abandoned'])
        from '$W/ov/segment.parquet'
        where subtype = 'road' and (class in ('motorway','trunk','primary','secondary','tertiary','residential','unclassified','living_street')
           or (names.primary is not null and class in ('pedestrian','path','footway','service','track') and coalesce(subclass, '') in ('', 'alley')))
        order by id""")
    g = wkb([r[3] for r in rows])
    mid = shapely.line_interpolate_point(g, .5, normalized=True)
    mx, my = shapely.get_x(mid), shapely.get_y(mid)
    inside = (mx > x0) & (mx < x1) & (my > y0) & (my < y1)
    # Ville de chaque segment
    names = [n for n in AGGLO if n in city]
    where = np.full(len(rows), -1)
    q, t = shapely.STRtree([city[n] for n in names]).query(mid, predicate="intersects")
    where[q] = t
    od = Odonymes()
    pairs = Counter((r[0], int(w)) for r, w in zip(rows, where) if r[0] and r[1] in CLASSES and CLASSES[r[1]] < C_SENTIER)
    final, miss = {}, []
    for (n, w), c in sorted(pairs.items(), key=lambda x: (-x[1], x[0])):
        s = typo(n)
        o = od.exact(s, key(names[w])) if w >= 0 else None
        final[n, w] = o or s
        if w >= 0:
            od.stats["exact" if o else "autre"] += c
            if not o:
                miss.append((n, w, c))
    for n, w, c in miss:
        # Les noms usuels d'autoroutes (Décarie, Métropolitaine) sont officiels mais absents de la géobase
        o = None if n.startswith("Autoroute") else od.near(typo(n), key(names[w]))
        if o:
            final[n, w] = o
            od.stats["voisin"] += c
            od.stats["autre"] -= c
    left = [(typo(n), names[w], c) for n, w, c in miss if final[n, w] == typo(n)]
    street = {key(v) for v in final.values()}
    # Intersections : connecteurs partagés par des rues de noms différents
    cross = defaultdict(set)
    for r in rows:
        if CLASSES.get(r[1], 9) < C_SENTIER and r[2] != "link":
            for c in r[4]:
                cross[c].add(r[0] or "?")
    groups, shields = defaultdict(list), defaultdict(list)
    for i, r in enumerate(rows):
        n, cl, sub, _, con, at, off, routes, dead = r
        if not inside[i] or dead or sub == "link" or g[i].geom_type != "LineString":
            continue
        c = shapely.get_coordinates(g[i])
        k = CLASSES[cl]
        for net, ref in routes:
            if ref and net in ("CA:QC:A", "CA:QC:R") and k <= C_ARTERE:
                shields[net[-1], ref].append((c, (), ()))
        if not n:
            continue
        name = final.get((n, int(where[i])))
        if k == C_SENTIER:
            name = typo(n)
            if key(name) in street or where[i] < 0 or len(name) < 6 or not re.match(r"(Chemin|Sentier|Promenade|Allée|Ruelle|Place|Passage|Belvédère|Avenue|Voie|Escalier|Parvis|Esplanade|Quai|Jetée|Passerelle|Mail|Cours)", name):
                continue
        if name is None or re.match(r"^(Pont|Tunnel|Pont-Tunnel|Échangeur|Voie locale|(Voie|Chemin) de ([Ss]ervice|desserte)|Trans-Canada|Desserte (est|ouest|nord|sud) |Rue Service A-|Service Road$|\d+ (est|ouest|nord|sud)$)", name):
            continue
        groups[name, int(where[i])].append((k, c, tuple(t for q_, t in zip(con, at) if len(cross[q_]) > 1), tuple(map(tuple, off))))
    # Un même nom dans des villes voisines = une seule rue pour l'espacement ; hors agglomération idem
    jobs = defaultdict(lambda: ([], []))
    for (name, w), l in groups.items():
        j = jobs[name]
        j[0].extend(k for k, *_ in l)
        j[1].extend((c, k, o) for _, c, k, o in l)
    work = []
    for name in sorted(jobs):
        cl, segs = jobs[name]
        w = np.bincount(cl, weights=[np.hypot(*np.diff(s[0], axis=0).T).sum() for s in segs], minlength=6)
        # Classe la plus importante qui couvre au moins un quart de la rue
        work.append((name, int(np.argmax(np.cumsum(w) >= .25 * w.sum())), segs))
    zones = defaultdict(set)
    for name, w in groups:
        zones[name].add(w)
    return work, shields, od, left, names, groups


def shield_anchors(shields):
    """Écussons : même choix d'ancres, sans contrainte de longueur."""
    out = []
    for (net, ref), segs in sorted(shields.items()):
        gap = (430 if net == "A" else 900) * MPP
        cap = 60000 if net == "A" else 14000
        P = np.vstack([np.column_stack([np.interp(q := np.arange(60, max(61, L), 180), np.r_[0, s], c[:, k]) for k in (0, 1)])
                       for c, *_ in segs for s in [np.cumsum(np.hypot(*np.diff(c, axis=0).T))] for L in [s[-1]] if L > 60] or [np.empty((0, 2))])
        r2 = np.full(len(P), np.inf)
        m = np.hypot(*(P - np.median(P, axis=0)).T) if len(P) else r2
        while len(P):
            r = np.sqrt(r2)
            k = int((np.minimum(r, 1e6) - (m if np.isinf(r2[0]) else 0)).argmax())
            d = min(cap, r[k] / gap)
            if d < 700:
                break
            out.append((net, ref, d, P[k]))
            r2 = np.minimum(r2, ((P - P[k]) ** 2).sum(1))
    return out


def write_streets(streets, shields, dtm, bbox):
    """streets : [(nom, classe, [(d, coords)])]. Range chaque ancre dans la tuile de son niveau."""
    tiles = defaultdict(lambda: ([], []))
    for name, cls, l in streets:
        for d, c in l:
            m = shapely.line_interpolate_point(shapely.LineString(c), .5, normalized=True)
            lod = next(z for z in (3, 2, 1) if d >= LEVEL_MIN[z])
            tiles[lod, int(m.x // SIZES[lod]), int(m.y // SIZES[lod])][0].append((d, name, cls, c))
    for net, ref, d, p in shields:
        lod = next(z for z in (3, 2, 1) if d >= LEVEL_MIN[z])
        tiles[lod, int(p[0] // SIZES[lod]), int(p[1] // SIZES[lod])][1].append((d, net, ref, p))
    size = Counter()
    for lod in (1, 2, 3):
        d = OUT / str(lod)
        if d.exists() and bbox is None:
            shutil.rmtree(d)
    for (lod, tx, ty), (rues, ecus) in sorted(tiles.items()):
        S = SIZES[lod]
        if bbox and (tx * S >= bbox[2] or ty * S >= bbox[3] or (tx + 1) * S <= bbox[0] or (ty + 1) * S <= bbox[1]):
            continue
        q = S / 16000
        o = np.array([(tx + .5) * S, (ty + .5) * S])
        rues.sort(key=lambda r: (-r[0], r[1], r[3][0][0]))
        ecus.sort(key=lambda r: (-r[0], r[2], r[3][0]))
        noms = sorted({r[1] for r in rues})
        refs = sorted({(r[1], r[2]) for r in ecus})
        xy = np.vstack([r[3] for r in rues] or [np.empty((0, 2))])
        ep = np.array([r[3] for r in ecus]).reshape(-1, 2)
        z, ez = dtm.sample(xy[:, 0], xy[:, 1]), dtm.sample(ep[:, 0], ep[:, 1])
        pk = lambda a, h: np.column_stack([np.clip(np.round((a - o) / q), -32767, 32767), np.round(h * 10)]).astype("i2")
        allz = np.r_[z, ez]
        size[lod] += write_tile("labels", lod, tx, ty,
            {"ymin": round(float(allz.min()), 1), "ymax": round(float(allz.max()), 1), "q": q, "noms": noms, "ecus": [a + b for a, b in refs]},
            {"nom": np.array([noms.index(r[1]) for r in rues], "u2"), "classe": np.array([r[2] for r in rues], "u1"),
             "d": np.array([min(65535, r[0]) for r in rues], "u2"), "n": np.array([len(r[3]) for r in rues], "u2"), "pos": pk(xy, z),
             "eref": np.array([refs.index((r[1], r[2])) for r in ecus], "u1"), "ed": np.array([min(65535, r[0]) for r in ecus], "u2"), "epos": pk(ep, ez)},
            delta=("pos",))
        size["n"] += 1
        size["ancres"] += len(rues)
        size["ecus"] += len(ecus)
    return size


# ---------------------------------------------------------------- eau, lieux

WATER_FIX = {"Psiƞhu Wakpa": "Fleuve Saint-Laurent", "Rzeka Świętego Wawrzyńca": "Fleuve Saint-Laurent", "Canal-de-Lachine": "Canal de Lachine",
             "Canal Lachine": "Canal de Lachine", "Rivière-Aux-Pins": "Rivière aux Pins", "Voie Maritime du Saint-Laurent": "Voie maritime du Saint-Laurent",
             "Beauharnois Canal": "Canal de Beauharnois", "Riviere aux Chiens": "Rivière aux Chiens"}
RIVERS = r"^(Fleuve|Rivière|Canal de |Voie maritime|chenal|Chenal)"

# Quartiers connus absents d'Overture ou mal placés. Positions approximatives (lat, lon), choisies à la main.
QUARTIERS = {
    "Centre-ville": (45.5019, -73.5703), "Vieux-Montréal": (45.5046, -73.5560), "Vieux-Port": (45.5075, -73.5512), "Griffintown": (45.4905, -73.5615),
    "Petite-Bourgogne": (45.4868, -73.5745), "Saint-Henri": (45.4775, -73.5858), "Pointe-Saint-Charles": (45.4797, -73.5638), "Côte-Saint-Paul": (45.4617, -73.5868),
    "Ville-Émard": (45.4557, -73.5967), "Mile End": (45.5243, -73.5990), "Petite Italie": (45.5345, -73.6130), "Mile-Ex": (45.5290, -73.6160),
    "Quartier latin": (45.5152, -73.5640), "Le Village": (45.5185, -73.5555), "Quartier chinois": (45.5079, -73.5602), "Quartier des spectacles": (45.5082, -73.5668),
    "Milton-Parc": (45.5118, -73.5745), "Mille carré doré": (45.4995, -73.5830), "Centre-Sud": (45.5250, -73.5530), "Snowdon": (45.4855, -73.6290),
    "Côte-des-Neiges": (45.4985, -73.6240), "Notre-Dame-de-Grâce": (45.4720, -73.6160), "Parc-Extension": (45.5290, -73.6270), "Villeray": (45.5420, -73.6230),
    "Saint-Michel": (45.5630, -73.6130), "Rosemont": (45.5560, -73.5760), "La Petite-Patrie": (45.5395, -73.6010), "Angus": (45.5430, -73.5660),
    "Nouveau-Rosemont": (45.5690, -73.5700), "Hochelaga": (45.5421, -73.5476), "Maisonneuve": (45.5530, -73.5410), "Longue-Pointe": (45.5790, -73.5290),
    "Tétreaultville": (45.6010, -73.5110), "Ahuntsic": (45.5570, -73.6600), "Cartierville": (45.5320, -73.7070), "Nouveau-Bordeaux": (45.5380, -73.6890),
    "Sault-au-Récollet": (45.5710, -73.6560), "Bois-Franc": (45.5110, -73.7110), "Vieux-Saint-Laurent": (45.5135, -73.6760), "Pointe-aux-Trembles": (45.6450, -73.5020),
    "Rivière-des-Prairies": (45.6560, -73.5650), "Roxboro": (45.5074, -73.8058), "Sainte-Geneviève": (45.4805, -73.8702), "Saint-Pierre": (45.4442, -73.6488),
    "Cité-du-Havre": (45.4975, -73.5445), "Village de Pointe-Claire": (45.4297, -73.8254), "Plateau Est": (45.5330, -73.5690), "Saraguay": (45.5110, -73.7496),
}
# Repères publics pour la recherche : monuments, institutions, lieux de culture. Aucun commerce. (lat, lon, distance)
REPERES = {
    "Stade olympique": (45.5580, -73.5516, 1100), "Biodôme": (45.5597, -73.5498, 600), "Oratoire Saint-Joseph": (45.4925, -73.6183, 900),
    "Basilique Notre-Dame": (45.5045, -73.5561, 500), "Place d'Armes": (45.5048, -73.5572, 450), "Place Ville Marie": (45.5015, -73.5686, 900),
    "Place Jacques-Cartier": (45.5077, -73.5533, 450), "Hôtel de ville de Montréal": (45.5088, -73.5540, 500), "Marché Bonsecours": (45.5089, -73.5514, 500),
    "Chapelle Notre-Dame-de-Bon-Secours": (45.5096, -73.5508, 450), "Tour de l'Horloge": (45.5117, -73.5459, 600), "Grande roue de Montréal": (45.5093, -73.5480, 600),
    "Place des Arts": (45.5080, -73.5665, 600), "Musée des beaux-arts de Montréal": (45.4986, -73.5794, 500), "Musée McCord Stewart": (45.5042, -73.5733, 450),
    "Pointe-à-Callière": (45.5027, -73.5541, 450), "Bibliothèque et Archives nationales du Québec": (45.5155, -73.5625, 500), "Université McGill": (45.5048, -73.5772, 1000),
    "Université Concordia": (45.4973, -73.5790, 700), "Université de Montréal": (45.5050, -73.6140, 1300), "Université du Québec à Montréal": (45.5128, -73.5605, 700),
    "Polytechnique Montréal": (45.5046, -73.6146, 700), "HEC Montréal": (45.5030, -73.6206, 600), "Gare centrale": (45.5000, -73.5665, 500),
    "Cathédrale Marie-Reine-du-Monde": (45.4992, -73.5684, 450), "Biosphère": (45.5141, -73.5313, 800), "Habitat 67": (45.4999, -73.5435, 700),
    "Belvédère Kondiaronk": (45.5037, -73.5871, 700), "Croix du mont Royal": (45.5086, -73.5874, 700), "Marché Jean-Talon": (45.5363, -73.6146, 500),
    "Marché Atwater": (45.4796, -73.5766, 500), "Marché Maisonneuve": (45.5540, -73.5395, 500), "Jardin botanique": (45.5595, -73.5630, 1600),
    "Circuit Gilles-Villeneuve": (45.5030, -73.5270, 2500), "Silo no 5": (45.4990, -73.5530, 600), "Palais des congrès": (45.5043, -73.5603, 600),
    "Aéroport Montréal-Trudeau": (45.4577, -73.7497, 3500), "Église Saint-Jean-Baptiste": (45.5210, -73.5774, 500),
}


def points(rows, city, boro):
    """Points nommés : [{t, k, x, y, a, b, p, r}] = texte, genre, position, distances min et max, priorité, rang de taille."""
    out = []

    def add(t, k, x, y, a, b, p, r=0):
        out.append({"t": t, "k": k, "x": int(round(float(x))), "y": int(round(float(y))), "a": int(a), "b": int(b), "p": round(float(p), 1), "r": r})

    X0, Y0, X1, Y1 = EXTENT
    inside = lambda x, y: X0 < x < X1 and Y0 < y < Y1
    # Villes
    seen = set()
    for n, pop, geo in query("select names.primary, coalesce(population, 0), geometry from '$W/ov/division.parquet' where subtype='locality' order by coalesce(population, 0) desc, names.primary"):
        n = {"Ville de Mont-Royal": "Mont-Royal", "Ville de L'Île-Perrot": "L'Île-Perrot", "Baie-d'Urfé": "Baie-D'Urfé"}.get(n, n)
        p = wkb([geo])[0]
        if n in seen or not inside(p.x, p.y) or (n not in city and n != "Kahnawà:ke"):
            continue
        seen.add(n)
        if n == "Montréal":
            add(n, "ville", p.x, p.y, 13000, 60000, 1000, 3)
        elif n in ("Laval", "Longueuil"):
            add(n, "ville", p.x, p.y, 7000, 60000, 900, 2)
        elif n in AGGLO:
            add(n, "arrondissement", *pole(city[n]), 1500, 6500 if n == "L'Île-Dorval" else 17000, 500 + city[n].area ** .5 / 100)
        else:
            big = pop > 60000 or n in ("Châteauguay",)
            add(n, "ville", p.x, p.y, 3000, 45000 if big else 27000 if pop > 14000 else 16000, 400 + pop ** .5 / 3, 1 if big else 0)
    for n, g in boro.items():
        add(n, "arrondissement", *pole(g), 2300, 19000, 600 + g.area ** .5 / 100)
    for n, sub, geo in query("select names.primary, subtype, geometry from '$W/ov/division.parquet' where subtype='macrohood' order by names.primary"):
        p = wkb([geo])[0]
        if n not in boro and n not in city and inside(p.x, p.y) and not shapely.contains(city["Montréal"], p):
            add({"St-Vincent-de-Paul": "Saint-Vincent-de-Paul"}.get(n, n), "quartier", p.x, p.y, 1500, 11000, 220)
    for n, (la, lo) in QUARTIERS.items():
        x, y = lonlat_to_local(lo, la)
        add(n, "quartier", x, y, 500, 7500, 300)
    # Parcs et cimetières : un point par nom et par site, taille selon la superficie totale
    r = query("""select names.primary, class, geometry from '$W/ov/land_use.parquet' where names.primary is not null and
        (class in ('park','cemetery','nature_reserve','national_park') or regexp_matches(names.primary, '^(Parc|Jardin botanique|Parc-nature|Square|Carré|Arboretum)')) and class not in ('dog_park','playground','industrial','residential','pitch') order by id""")
    g = wkb([x[2] for x in r])
    sites = defaultdict(list)
    for (n, c, _), p in zip(r, g):
        if p.area < 2500 or p.geom_type not in ("Polygon", "MultiPolygon"):
            continue
        n = typo(re.sub(r"\s*\(.*\)$", "", n))
        n = re.sub(r"^(.+) Park$", r"Parc \1", n)
        n = re.sub(r"^Parc[- ]nature", "Parc-nature", n)
        if n in QUARTIERS or c == "cemetery" and not re.match("Cimeti|Jardin", n) or re.search(r"(?i)canin|à chien|dog|stationnement|école\b|\bCPE\b|industriel|golf", n):
            continue
        c0 = p.representative_point() if p.geom_type == "MultiPolygon" else shapely.Point(pole(p))
        for s in sites[n]:
            if s[0].distance(c0) < 2500:
                s[1] += p.area
                if p.area > s[2]:
                    s[0], s[2] = c0, p.area
                break
        else:
            sites[n].append([c0, p.area, p.area])
    for n, l in sorted(sites.items()):
        for c0, a, _ in l:
            if inside(c0.x, c0.y):
                far = np.clip(a ** .5 * 11, 600, 13000)
                add(n, "parc", c0.x, c0.y, 0, far, 95 + min(a ** .5 * .32, 190))
    # Lacs, bassins, baies ; les rivières sont des tracés
    r = query("""select names.primary, class, geometry from '$W/ov/water.parquet' where names.primary is not null and class not in ('stream','swimming_pool','river','canal','ditch','drain','fountain') order by id""")
    best = {}
    for (n, c, _), p in zip(r, wkb([x[2] for x in r])):
        n = WATER_FIX.get(n, n)
        if re.search(RIVERS, n) or p.area < 6000 or re.search(r"(?i)branche|rétention|Splash|drainage", n):
            continue
        x, y = pole(p) if p.geom_type != "LineString" else p.interpolate(.5, True).coords[0]
        if inside(x, y) and p.area > best.get(n, (0,))[0]:
            best[n] = (p.area, x, y)
    for n, (a, x, y) in sorted(best.items()):
        add(n[:1].upper() + n[1:], "eau", x, y, 0, np.clip(a ** .5 * 8, 900, 50000), 150 + min(a ** .5 / 10, 400), int(a > 3e7))
    # Grands plans d'eau dont le centre tombe hors de l'emprise
    for n, la, lo in (("Lac Saint-Louis", 45.4060, -73.8000), ("Lac des Deux Montagnes", 45.4650, -73.9900)):
        x, y = lonlat_to_local(lo, la)
        out[:] = [o for o in out if key(o["t"]) != key(n)]
        add(n, "eau", x, y, 2500, 60000, 700, 1)
    # Îles
    r = query("select names.primary, class, geometry from '$W/ov/land.parquet' where names.primary is not null and (class in ('island','islet') or regexp_matches(names.primary, '^(Î|I)le') and subtype in ('forest','grass','shrub','wetland')) order by id")
    isl = {}
    for (n, c, _), p in zip(r, wkb([x[2] for x in r])):
        n = re.sub(r"^(Ile|Ïle)", "Île", typo(n)).replace("L'Île-des-Sœurs", "Île des Sœurs")
        if n in ("Île de Montréal", "Île Jésus") or p.geom_type not in ("Polygon", "MultiPolygon") or p.area < 8000:
            continue
        x, y = pole(p) if p.geom_type == "Polygon" else p.representative_point().coords[0]
        if inside(x, y) and p.area > isl.get(n, (0,))[0]:
            isl[n] = (p.area, x, y)
    for n, (a, x, y) in sorted(isl.items()):
        add(n, "ile", x, y, 400, np.clip(a ** .5 * 8, 1200, 14000), 160 + min(a ** .5 / 10, 200))
    x, y = lonlat_to_local(-73.5925, 45.5065)
    add("Mont Royal", "mont", x, y, 700, 16000, 450)
    # Ponts : milieu des segments portant leur nom
    br = defaultdict(list)
    for n, geo in rows:
        n = typo(n)
        if re.match(r"^Pont(-Tunnel)? ", n) and not re.search("(?i)couvert|estacade", n):
            br[BRIDGES.get(key(n), n)].append(geo)
    for n, l in sorted(br.items()):
        g = shapely.unary_union(wkb(l))
        c = g.centroid
        L = max(1, np.hypot(*(np.array(g.bounds[2:]) - g.bounds[:2])))
        if inside(c.x, c.y) and L > 120:
            p = shapely.get_point(shapely.shortest_line(g, c), 0)
            add(n, "pont", p.x, p.y, 250, np.clip(L * 6, 2200, 12000), 260 + min(L / 20, 100))
    return out


BRIDGES = {"pontchamplain": "Pont Samuel-De Champlain", "pontsamueldechamplain": "Pont Samuel-De Champlain", "ponthonoremercier": "Pont Honoré-Mercier",
           "ponttunnellouishippolytelafontaine": "Pont-tunnel Louis-Hippolyte-La Fontaine", "pontpapineauleblanc": "Pont Papineau-Leblanc"}


def pole(g):
    """Point le plus à l'intérieur du plus grand polygone, pour y centrer un nom."""
    if g.geom_type != "Polygon":
        g = max((p for p in shapely.get_parts(g) if p.geom_type == "Polygon"), key=lambda p: p.area)
    p = shapely.get_coordinates(shapely.maximum_inscribed_circle(g.simplify(20), tolerance=20))
    c = g.centroid
    # Le centroïde se lit mieux quand il est franchement à l'intérieur
    return (c.x, c.y) if g.contains(c) and c.distance(g.boundary) > .55 * np.hypot(*(p[1] - p[0])) else (p[0][0], p[0][1])


def limits(city, boro):
    """Partition simplifiée : arrondissements de Montréal, puis municipalités."""
    names, geo = [], []
    for n, g in [*boro.items(), *((n, g) for n, g in city.items() if n != "Montréal"), ("Montréal", city["Montréal"])]:
        x0, y0, x1, y1 = g.bounds
        if x1 > EXTENT[0] and x0 < EXTENT[2] and y1 > EXTENT[1] and y0 < EXTENT[3]:
            names.append(n)
            geo.append(g)
    rings = []
    for i, g in enumerate(geo):
        for p in shapely.get_parts(g.simplify(12 if i < len(boro) or names[i] in AGGLO else 40)):
            if p.geom_type == "Polygon" and p.area > 2e4:
                rings.append([i, *np.round(shapely.get_coordinates(p.exterior)[:-1]).astype(int).reshape(-1).tolist()])
    return {"noms": names, "agglo": [int(n in boro or n in AGGLO) for n in names], "anneaux": rings}


# ---------------------------------------------------------------- stations, recherche

def stations():
    """Stations de métro et du REM, gares exo : un point par nom."""
    out = {}
    fix = {"Pie Ix": "Pie-IX", "Mcgill": "McGill", "Berri-Uqam": "Berri-UQAM", "Square Victoria-Oaci": "Square-Victoria–OACI", "Champs De Mars": "Champ-de-Mars",
           "Longueuil- U. De Sherbrooke": "Longueuil–Université-de-Sherbrooke", "Université De Montreal": "Université-de-Montréal", "Place D'Armes": "Place-d'Armes",
           "Place Des Arts": "Place-des-Arts", "Place St-Henri": "Place-Saint-Henri", "St-Laurent": "Saint-Laurent", "Côte-Ste-Catherine": "Côte-Sainte-Catherine",
           "Lasalle": "LaSalle", "De L'Église": "De L'Église", "Lucien-L'Allier": "Lucien-L'Allier", "Du Parc": "Parc", "De Castelnau": "De Castelnau",
           "Guy-Concordia": "Guy-Concordia", "De La Savane": "De La Savane", "De La Concorde": "De La Concorde", "Côte-Des-Neiges": "Côte-des-Neiges", "Du Collège": "Du Collège"}
    for z, mode in (("stm", "Métro"), ("rem", "REM"), ("exo_trains", "Train")):
        f = WORK / "gtfs" / f"{z}.zip"
        if not f.exists():
            continue
        pts = defaultdict(list)
        with zipfile.ZipFile(f) as a:
            for s in csv.DictReader(io.TextIOWrapper(a.open("stops.txt"), "utf-8-sig")):
                if z != "exo_trains" and s.get("location_type") != "1":
                    continue
                n = re.sub(r"(?i)^(station|gare)\s+", "", s["stop_name"].strip()) if z != "exo_trains" or not re.match("Gare (C|c)entrale", s["stop_name"]) else "Gare centrale"
                if n.isupper() or z == "stm":
                    n = re.sub(r"(^|[\s\-'.])(\w)", lambda m: m[1] + m[2].upper(), n.lower())
                    n = fix.get(n.strip(), n.strip())
                pts[n].append((float(s["stop_lon"]), float(s["stop_lat"])))
        for n, l in pts.items():
            x, y = lonlat_to_local(*np.mean(l, axis=0))
            out[mode, n] = (float(x), float(y))
    return out


def search_index(streets, lieux, lim, city):
    """Liste compacte [nom, genre, x, y, distance, zone] ; zone = index dans `z`, pour distinguer les homonymes."""
    kinds = ["rue", "arrondissement", "ville", "quartier", "parc", "eau", "lieu", "station"]
    polys = [(r[0], shapely.Polygon(np.array(r[1:]).reshape(-1, 2)).buffer(0)) for r in lim["anneaux"]]
    tree = shapely.STRtree([p for _, p in polys])
    rows = []

    def put(xy):
        """zones des points, première limite trouvée (les arrondissements passent avant la ville)"""
        q, t = tree.query(shapely.points(np.asarray(xy, float).reshape(-1, 2)), predicate="intersects")
        z = {}
        for a, b in zip(q.tolist(), t.tolist()):
            z[a] = min(z.get(a, 999), polys[b][0])
        return z

    # Une entrée par rue et par ville : on prend la première ancre de chaque ville
    pts, ref = [], []
    for si, (name, cls, l, L) in enumerate(streets):
        if cls <= C_LOCALE:
            for d, c in l:
                m = shapely.line_interpolate_point(shapely.LineString(c), .5, normalized=True)
                pts.append((m.x, m.y))
                ref.append((si, d))
    z = put(pts)
    town = lambda i: "Montréal" if i is not None and i < lim["noms"].index("Montréal") and lim["agglo"][i] and lim["noms"][i] not in AGGLO else (lim["noms"][i] if i is not None else "")
    seen = {}
    for i, (si, d) in enumerate(ref):
        zi = z.get(i)
        if zi is None or not lim["agglo"][zi]:
            continue
        k = (si, town(zi))
        far = [p for p in seen.get(k, []) if np.hypot(p[0] - pts[i][0], p[1] - pts[i][1]) < 6000 or streets[si][1] < C_LOCALE]
        if far:
            continue
        seen.setdefault(k, []).append(pts[i])
        rows.append([streets[si][0], 0, round(pts[i][0]), round(pts[i][1]), int(np.clip(streets[si][3] * .7, 450, 3500)), zi])
    zl = put([(o["x"], o["y"]) for o in lieux] or np.empty((0, 2)))
    for i, o in enumerate(lieux):
        # Les villes liées ont le style d'un arrondissement sur la carte, mais se cherchent comme des villes
        k = "ville" if o["t"] in AGGLO else {"ile": "lieu", "mont": "lieu", "pont": "lieu"}.get(o["k"], o["k"])
        zi = zl.get(i)
        if k == "parc" and (zi is None or not lim["agglo"][zi]) and o["b"] < 4000:
            continue
        d = {"arrondissement": 5500, "ville": 16000 if o["r"] > 1 else 8000, "quartier": 2000}.get(k, int(np.clip(o["b"] * .35, 500, 9000)))
        rows.append([o["t"], kinds.index(k), o["x"], o["y"], d, -1 if k in ("arrondissement", "ville") or zi is None else zi])
    for n, (la, lo, d) in REPERES.items():
        x, y = lonlat_to_local(lo, la)
        rows.append([n, kinds.index("lieu"), round(float(x)), round(float(y)), d, put([(x, y)]).get(0, -1)])
    for (mode, n), (x, y) in stations().items():
        rows.append([n, kinds.index("station"), round(x), round(y), 700, put([(x, y)]).get(0, -1), mode])
    # Homonymes d'un même arrondissement (avenues numérotées de Rivière-des-Prairies et de Pointe-aux-Trembles) :
    # le quartier le plus proche les distingue
    zones, twins = list(lim["noms"]), defaultdict(list)
    for r in rows:
        twins[tuple([r[1], r[0], r[5], *r[6:]])].append(r)
    near = [(o, zl.get(i)) for i, o in enumerate(lieux) if o["k"] == "quartier"]
    for l in twins.values():
        same = [o for o, zi in near if zi == l[0][5]]
        for r in l if len(l) > 1 and same else []:
            q = min(same, key=lambda o: np.hypot(o["x"] - r[2], o["y"] - r[3]))["t"]
            if q not in zones:
                zones.append(q)
            r[5] = zones.index(q)
    rows.sort(key=lambda r: (r[1], r[0], r[2]))
    return {"k": kinds, "z": zones, "l": rows}, Counter(kinds[r[1]] for r in rows)


def dump(path, o):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(o, ensure_ascii=False, separators=(",", ":")), "utf8")
    return path.stat().st_size


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--bbox", help="lx0,ly0,lx1,ly1 : n'écrit que les tuiles de cette zone")
    ap.add_argument("--workers", type=int, default=2)
    a = ap.parse_args()
    bbox = [float(v) for v in a.bbox.split(",")] if a.bbox else None
    t0 = time.time()
    say = lambda *m: print(f"[{time.time() - t0:5.0f} s]", *m, flush=True)
    city, boro = towns()
    work, shields, od, left, names, _ = load_streets(city, boro)
    n = sum(od.stats.values()) or 1
    say(f"{len(work)} noms de rues ; géobase : " + ", ".join(f"{k} {v / n:.1%}" for k, v in od.stats.most_common()))
    (WORK / "labels_non_apparies.json").write_text(json.dumps(sorted(left, key=lambda x: -x[2]), ensure_ascii=False, indent=0), "utf8")
    # Rivières et canaux : mêmes règles que les rues
    rows = query("select names.primary, geometry from '$W/ov/water.parquet' where names.primary is not null and class in ('river','canal','strait') order by id")
    riv = defaultdict(list)
    for (w, _), g in zip(rows, wkb([r[1] for r in rows])):
        w = WATER_FIX.get(w, w)
        if g.geom_type == "LineString" and re.search(RIVERS, w):
            c = shapely.get_coordinates(g)
            m = c[len(c) // 2]
            if EXTENT[0] < m[0] < EXTENT[2] and EXTENT[1] < m[1] < EXTENT[3]:
                riv[w[:1].upper() + w[1:]].append((c, (), ()))
    work += [(w, C_EAU, s) for w, s in sorted(riv.items())]
    order = np.argsort([-sum(len(s[0]) for s in w[2]) for w in work])
    parts = [[work[i] for i in order[k::a.workers * 8]] for k in range(a.workers * 8)]
    if a.workers > 1:
        with ProcessPoolExecutor(a.workers) as ex:
            res = [r for p in ex.map(_job, parts) for r in p]
    else:
        res = [r for p in parts for r in _job(p)]
    res.sort(key=lambda r: (r[0], r[1]))
    sh = shield_anchors(shields)
    say(f"{sum(len(r[2]) for r in res)} ancres, {len(sh)} écussons")
    size = write_streets([r[:3] for r in res], sh, DTM(), bbox)
    write_manifest("labels")
    say(f"{size['n']} tuiles, {sum(size[k] for k in (1, 2, 3)) / 1e6:.2f} Mo (niveau 1 : {size[1]}, 2 : {size[2]}, 3 : {size[3]} octets)")
    br = query("select names.primary, geometry from '$W/ov/segment.parquet' where subtype='road' and names.primary ilike 'pont%' and class in ('motorway','trunk','primary','secondary','tertiary','residential','unclassified') order by id")
    lieux = points(br, city, boro)
    dtm = DTM()
    z = dtm.sample([o["x"] for o in lieux], [o["y"] for o in lieux])
    for o, h in zip(lieux, z):
        o["z"] = int(round(float(h)))
    lim = limits(city, boro)
    idx, cnt = search_index(res, lieux, lim, city)
    say("lieux.json", dump(OUT / "lieux.json", lieux), "octets,", dict(Counter(o["k"] for o in lieux)))
    say("limites.json", dump(OUT / "limites.json", lim), "octets,", len(lim["noms"]), "zones")
    say("recherche.json", dump(OUT / "recherche.json", idx), "octets,", dict(cnt))


if __name__ == "__main__":
    main()
