"""Attributs des emprises : classe de matériau, type affiché, nom public, rue. Résultat : $MTL_WORK/bld/attrs.parquet.

Une ligne par emprise de footprints.parquet, triée par tuile de 1 km, géométrie en repère local.
Les noms d'entreprises sont écartés : seuls passent les lieux publics, religieux, patrimoniaux et les immeubles connus.
"""
import re

import numpy as np
import shapely

from ..common.geo import EXTENT, crs_to_local, geoms_lonlat_to_local, lonlat_to_local
from ..common.tiles import CLASSES, WORK

OUT = WORK / "bld"
C = CLASSES["building"]
# Types affichés à l'écran. L'ordre est un contrat avec src/engine/layers/buildings/kinds.ts : ajouter à la fin.
KINDS = ["Bâtiment", "Résidentiel", "Maison", "Immeuble résidentiel", "Résidence étudiante", "Garage", "Dépendance", "Commerces", "Bureaux", "Hôtel",
         "Industrie", "Entrepôt", "École", "Université", "Cégep ou collège", "Garderie", "Église", "Synagogue", "Mosquée", "Temple", "Lieu de culte",
         "Presbytère", "Hôpital", "Santé", "Équipement public", "Administration publique", "Bibliothèque", "Caserne de pompiers", "Gare ou station",
         "Stationnement étagé", "Centre sportif", "Stade", "Culture et loisirs", "Serre", "Bâtiment agricole", "Installation technique", "Réservoir",
         "Abri", "Commerces et logements"]
K = {k: i for i, k in enumerate(KINDS)}
R, COM, CIV, IND, REL = C["residential"], C["commercial"], C["civic"], C["industrial"], C["religious"]
BY_CLASS = {
    "residential": ("Résidentiel", R), "house": ("Maison", R), "detached": ("Maison", R), "semidetached_house": ("Maison", R), "terrace": ("Maison", R),
    "bungalow": ("Maison", R), "apartments": ("Immeuble résidentiel", R), "dormitory": ("Résidence étudiante", R), "garage": ("Garage", R),
    "garages": ("Garage", R), "carport": ("Garage", R), "shed": ("Dépendance", R), "outbuilding": ("Dépendance", R), "hut": ("Dépendance", R),
    "roof": ("Abri", R), "commercial": ("Commerces", COM), "retail": ("Commerces", COM), "supermarket": ("Commerces", COM), "kiosk": ("Commerces", COM),
    "office": ("Bureaux", COM), "hotel": ("Hôtel", COM), "warehouse": ("Entrepôt", IND), "industrial": ("Industrie", IND), "manufacture": ("Industrie", IND),
    "school": ("École", CIV), "university": ("Université", CIV), "college": ("Cégep ou collège", CIV), "kindergarten": ("Garderie", CIV),
    "library": ("Bibliothèque", CIV), "church": ("Église", REL), "cathedral": ("Église", REL), "chapel": ("Église", REL), "synagogue": ("Synagogue", REL),
    "mosque": ("Mosquée", REL), "temple": ("Temple", REL), "shrine": ("Lieu de culte", REL), "presbytery": ("Presbytère", REL), "hospital": ("Hôpital", CIV),
    "government": ("Administration publique", CIV), "fire_station": ("Caserne de pompiers", CIV), "train_station": ("Gare ou station", CIV),
    "transportation": ("Gare ou station", CIV), "parking": ("Stationnement étagé", R), "hangar": ("Industrie", IND), "sports_centre": ("Centre sportif", CIV),
    "sports_hall": ("Centre sportif", CIV), "stadium": ("Stade", CIV), "grandstand": ("Stade", CIV), "greenhouse": ("Serre", IND),
    "storage_tank": ("Réservoir", IND), "silo": ("Réservoir", IND), "shelter": ("Abri", R),
}
BY_SUBTYPE = {
    "residential": ("Résidentiel", R), "outbuilding": ("Dépendance", R), "commercial": ("Commerces", COM), "industrial": ("Industrie", IND),
    "education": ("École", CIV), "religious": ("Lieu de culte", REL), "medical": ("Santé", CIV), "civic": ("Équipement public", CIV),
    "entertainment": ("Culture et loisirs", CIV), "agricultural": ("Bâtiment agricole", IND), "service": ("Installation technique", IND),
    "transportation": ("Gare ou station", CIV), "military": ("Équipement public", CIV),
}
BY_LAND = {
    "commercial": ("Commerces", COM), "retail": ("Commerces", COM), "industrial": ("Industrie", IND), "works": ("Industrie", IND),
    "school": ("École", CIV), "university": ("Université", CIV), "college": ("Cégep ou collège", CIV), "hospital": ("Hôpital", CIV),
    "religious": ("Lieu de culte", REL), "institutional": ("Équipement public", CIV), "residential": ("Résidentiel", R), "farmyard": ("Bâtiment agricole", IND),
}
_W = r"(?:^|[\s'’(/-])"
PUBLIC = re.compile(r"^(?:l[ae'’]s?\s?|anciene?ne?\s|ancien\s|vieux\s|vieille\s)?" + (
    "(école|pavillon|biblioth|grande biblioth|caserne|hôtel de ville|mairie|maison de la culture|maison de quartier|maison des jeunes|église|basilique|cathédrale|oratoire|chapelle|"
    "couvent|monastère|séminaire|grand séminaire|abbaye|sanctuaire|presbytère|temple|synagogue|gare |station |métro |édicule|terminus|musée|centre d'histoire|théâtre|"
    "aréna|piscine|bain |chalet|marché (?:atwater|jean-talon|bonsecours|maisonneuve|saint-jacques)|palais|chum|chsld|clsc|hôpital|institut|université|"
    "cégep|collège|collegiate|stade|tour |édifice|place |complexe |habitat|château|observatoire|biosphère|biodôme|planétarium|insectarium|poste de quartier|"
    "centre (?:sportif|communautaire|de loisirs|récréatif|aquatique|d'hébergement|hospitalier|culturel|intégré)|complexe (?:sportif|aquatique)|"
    "silo|farine five|moulin|phare|capitainerie|cour |cours |tribunal|bourse|casino|jardin|serre|village|manoir|sun life|westmount square|"
    "st\\.? |saint|sainte|notre-dame|\\d{3,4},? (?:rue |avenue |av |boul|place |de |du |mc|sher|ren|univ))"), re.I)
ENGLISH = re.compile(r"\b(hall|church|building|school|library|cathedral|college|university|hospital|pavilion|chapel|museum|community cent(?:er|re)|recreation cent(?:er|re)|observatory|house)\b", re.I)
BRAND = re.compile(_W + r"(kpmg|deloitte|telus|bell|cibc|rbc|bmo|td|desjardins|banque|bank|scotia|aviva|ubisoft|rogers|hydro|loto|intact|manuvie|manulife|industrielle|ssq|ia |"
                   r"inc|ltée|ltd|ltee|enr|restaurant|resto|bar|café|cafe|bistro|pizz\w*|garage|auto\w*|hôtel|hotel|motel|inn|suites?|pharm\w*|clinique|clinic|dent\w*|spa|gym|condos?|"
                   r"condominiums?|cinéma|cineplex|starcité|banquet|dépanneur|marché aux|fruiterie|boutique|spectacle|cpe|garderie|galeries|centre commercial|plaza|eaton|montréal trust|"
                   r"tim|mcdonald\w*|iga|metro inc|provigo|maxi|costco|walmart|cominar|imperial tobacco|molson|esso|shell|petro\w*|ultramar)(?:$|[\s'’)/.,-])", re.I)
PUBLIC_TYPES = {"education", "religious", "civic", "medical", "transportation", "entertainment"}


def public_name(name, subtype, height=0.0):
    """Nom affichable, ou None si c'est un commerce ou un nom sans intérêt public."""
    if not isinstance(name, str) or len(name) < 4 or len(name) > 90 or BRAND.search(name):
        return None
    if subtype == "religious" or PUBLIC.search(name) or (subtype in PUBLIC_TYPES and ENGLISH.search(name)):
        return name.strip()
    return None


def lookup(sub, cls):
    if cls in BY_CLASS and not (cls == "library" and sub == "education"):
        return BY_CLASS[cls]
    return BY_SUBTYPE.get(sub)


def streets():
    """Tronçons nommés (voies carrossables), repère local."""
    import duckdb

    d = duckdb.connect()
    d.execute("set memory_limit='800MB'; set threads=2")
    t = d.execute(f"""select names.primary n, geometry::blob g from '{WORK}/ov/segment.parquet' where subtype='road' and names.primary is not null
        and class in ('primary','secondary','tertiary','residential','living_street','unclassified','trunk','pedestrian')""").df()
    return t.n.values, geoms_lonlat_to_local(shapely.from_wkb([bytes(b) for b in t.g]))


def places():
    """Commerces (position et catégorie seulement, jamais le nom) : $MTL_WORK/bld/places.parquet, tiré du thème places d'Overture."""
    import duckdb

    from .. import fetch

    OUT.mkdir(parents=True, exist_ok=True)
    raw = WORK / "ov" / "place.parquet"
    if not raw.exists():
        types, fetch.TYPES = fetch.TYPES, {"place": "places"}
        try:
            fetch.overture()
        finally:
            fetch.TYPES = types
    duckdb.connect().execute(f"""copy (select (bbox.xmin + bbox.xmax) / 2 lon, (bbox.ymin + bbox.ymax) / 2 lat, taxonomy.hierarchy[1] top, basic_category cat, confidence conf
        from '{raw}' where confidence >= 0.5 and coalesce(operating_status, 'open') = 'open') to '{OUT}/places.tmp' (format parquet)""")
    (OUT / "places.tmp").rename(OUT / "places.parquet")
    raw.unlink()  # volumineux et porteur de noms : seul l'extrait est gardé


def outside():
    """Contexte : emprises Overture hors de l'agglomération (Laval, Rive-Sud), sans LiDAR ni attributs. $MTL_WORK/bld/contexte.parquet."""
    import duckdb
    import pandas as pd

    OUT.mkdir(parents=True, exist_ok=True)
    x0, y0, x1, y1 = EXTENT
    d = duckdb.connect()
    d.execute("set memory_limit='800MB'; set threads=2")
    out = []
    for k in range(8):  # par lots, pour borner la mémoire
        t = d.execute(f"""select id, height, num_floors, geometry::blob g from '{WORK}/ov/building.parquet'
            where hash(id) % 8 = {k} and coalesce(is_underground, false) = false and id not in (select id from '{WORK}/footprints.parquet')""").df()
        g = shapely.simplify(geoms_lonlat_to_local(shapely.from_wkb([bytes(b) for b in t.g])), 0.4)
        area, c, b = shapely.area(g), shapely.centroid(g), shapely.bounds(g)
        cx, cy = shapely.get_x(c), shapely.get_y(c)
        m = (area >= 40) & (cx >= x0) & (cx < x1) & (cy >= y0) & (cy < y1) & (np.maximum(b[:, 2] - b[:, 0], b[:, 3] - b[:, 1]) < 900)
        out.append(pd.DataFrame({"id": t.id[m], "tx": np.floor(cx[m] / 1000).astype("i4"), "ty": np.floor(cy[m] / 1000).astype("i4"), "cls": np.uint8(C["context"]), "kind": np.uint8(0),
                                 "name": None, "street": None, "height": t.height[m].astype("f4"), "floors": t.num_floors[m].astype("f4"), "area": area[m].astype("f4"), "giant": False, "shops": np.uint8(0),
                                 "x0": b[m, 0].astype("f4"), "y0": b[m, 1].astype("f4"), "x1": b[m, 2].astype("f4"), "y1": b[m, 3].astype("f4"), "g": shapely.to_wkb(g[m])}))
    t = pd.concat(out).sort_values(["ty", "tx", "id"], ignore_index=True)
    t.to_parquet(OUT / "contexte.tmp", row_group_size=4000, compression="zstd")
    (OUT / "contexte.tmp").rename(OUT / "contexte.parquet")
    print("contexte", len(t), "avec hauteur", int((t.height > 0).sum()), flush=True)


def build():
    if not (OUT / "places.parquet").exists():
        places()
    import duckdb
    import geopandas as gpd
    import pandas as pd

    OUT.mkdir(parents=True, exist_ok=True)
    fp = gpd.read_parquet(WORK / "footprints.parquet", columns=["id", "tx", "ty", "height", "num_floors", "geometry"]).sort_values(["ty", "tx", "id"], ignore_index=True)
    T = crs_to_local("EPSG:2959")
    g = shapely.transform(fp.geometry.values, lambda c: np.column_stack(T(c[:, 0], c[:, 1])))
    d = duckdb.connect()
    d.execute("set memory_limit='800MB'; set threads=2")
    a = d.execute(f"select id, subtype, class, names.primary as name from '{WORK}/ov/building.parquet' where subtype is not null or names.primary is not null").df().set_index("id")
    a = a.reindex(fp.id)
    area = shapely.area(g)
    cen = shapely.centroid(g)
    cx, cy = shapely.get_x(cen), shapely.get_y(cen)
    n = len(fp)
    kind, cls, known = np.zeros(n, "u1"), np.full(n, R, "u1"), np.zeros(n, bool)
    for i, (s, c) in enumerate(zip(a.subtype.values, a["class"].values)):
        r = lookup(s, c) if isinstance(s, str) else None
        if r:
            kind[i], cls[i], known[i] = K[r[0]], r[1], True
    # Affectation du sol : la plus petite zone qui contient le centre, seulement pour les emprises sans type
    lu = d.execute(f"select class c, geometry::blob g from '{WORK}/ov/land_use.parquet' where class in ({','.join(repr(k) for k in BY_LAND)})").df()
    lg = geoms_lonlat_to_local(shapely.from_wkb([bytes(b) for b in lu.g]))
    m = np.isin(shapely.get_type_id(lg), (3, 6))
    lg, lc = shapely.make_valid(lg[m]), lu.c.values[m]
    i, j = shapely.STRtree(lg).query(cen, predicate="within")
    o = np.argsort(-shapely.area(lg[j]), kind="stable")  # la plus petite écrite en dernier
    land = np.full(n, -1)
    land[i[o]] = j[o]
    for k in np.flatnonzero((land >= 0) & ~known):
        r = BY_LAND[lc[land[k]]]
        kind[k], cls[k] = K[r[0]], r[1]
        if r[1] != R and area[k] < 40:
            kind[k], cls[k] = 0, R
    # Rues commerçantes : un commerce au rez-de-chaussée ET une forte densité de commerces autour
    pl = d.execute(f"select lon, lat from '{OUT}/places.parquet' where top in ('shopping', 'food_and_drink', 'lodging', 'arts_and_entertainment')").df()
    px, py = lonlat_to_local(pl.lon.values, pl.lat.values)
    pts = shapely.points(px, py)
    from scipy.spatial import cKDTree
    tree = shapely.STRtree(g)
    pi, bi = tree.query_nearest(pts, max_distance=8, all_matches=False)
    own = np.bincount(bi, minlength=n)
    near = np.array([len(x) for x in cKDTree(np.column_stack([px, py])).query_ball_point(np.column_stack([cx, cy]), 70)])
    home = ~known | np.isin(kind, [K["Résidentiel"], K["Immeuble résidentiel"]])
    shop = (own >= 1) & (near >= 9) & (area > 45) & (area < 2500) & home
    kind[shop & (cls == R)] = K["Commerces et logements"]
    # Ocre seulement où l'on magasine, mange ou loge, comme sur la référence : bureaux et zones d'affaires restent gris
    zone = np.array([lc[k] == "retail" if k >= 0 else False for k in land])
    explicit = np.isin(a["class"].values, ["retail", "hotel", "supermarket", "kiosk"])
    front = (own >= 1) & (near >= 9) & (cls == COM)
    cls[cls == COM] = R
    cls[explicit | (zone & (home | (kind == K["Commerces"])) & (area > 60)) | front | shop | ((own >= 8) & np.isin(kind, [K["Commerces"], K["Bureaux"]]))] = COM
    # Nom et rue
    names = [public_name(x, s) for x, s in zip(a.name.values, a.subtype.values)]
    sn, sg = streets()
    si = np.full(n, -1)
    bi, ti = shapely.STRtree(sg).query_nearest(g, max_distance=80, all_matches=False)
    si[bi] = ti
    street = [sn[k] if k >= 0 else None for k in si]
    b = shapely.bounds(g)
    x0, y0 = fp.tx.values * 1000, fp.ty.values * 1000
    giant = (b[:, 0] < x0 - 230) | (b[:, 1] < y0 - 230) | (b[:, 2] > x0 + 1230) | (b[:, 3] > y0 + 1230)
    t = pd.DataFrame({"id": fp.id, "tx": fp.tx.astype("i4"), "ty": fp.ty.astype("i4"), "cls": cls, "kind": kind, "name": names, "street": street,
                      "height": fp.height.astype("f4"), "floors": fp.num_floors.astype("f4"), "area": area.astype("f4"), "giant": giant, "shops": np.minimum(own, 255).astype("u1"),
                      "x0": b[:, 0].astype("f4"), "y0": b[:, 1].astype("f4"), "x1": b[:, 2].astype("f4"), "y1": b[:, 3].astype("f4"), "g": shapely.to_wkb(g)})
    t.to_parquet(OUT / "attrs.tmp", row_group_size=4000, compression="zstd")
    (OUT / "attrs.tmp").rename(OUT / "attrs.parquet")
    q = np.unique(cls, return_counts=True)
    print("attrs", n, "classes", dict(zip(*map(np.ndarray.tolist, q))), "commerces de rue", int((shop | front).sum()), "noms", sum(x is not None for x in names), "géants", int(giant.sum()), flush=True)
    return t
