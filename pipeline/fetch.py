"""Télécharge toutes les sources dans $MTL_WORK (reprise : ce qui existe déjà est conservé).

  python -m pipeline.fetch [overture] [gtfs] [api] [voirie]

  ov/<type>.parquet   Overture Maps, emprise du projet (ODbL)
  gtfs/<agence>.zip   horaires publiés
  api/<table>.parquet inventaires de la Ville par l'API publique de données ouvertes (CC-BY 4.0)
  ville/              voirie et maquettes 3D de la Ville (CC-BY 4.0). Le portail ne sert ces fichiers qu'au navigateur :
                      les télécharger à la main dans $MTL_WORK/ville, ou définir MTL_DEPOT_SOURCES=proprietaire/depot
                      pour les prendre dans la release « data » d'un dépôt à soi
"""
import csv
import io
import json
import os
import subprocess
import sys
from pathlib import Path

from .common.geo import EXTENT, local_to_lonlat
from .common.tiles import WORK

OVERTURE = "2026-12-16.0"
TYPES = {
    "building": "buildings", "segment": "transportation", "infrastructure": "base", "land": "base", "land_use": "base",
    "water": "base", "division": "divisions", "division_area": "divisions",
}
EXO = "https://exo.quebec/uploads/ressources-telechargeables/a-propos/donnees-ouvertes/{}/google_transit.zip"
GTFS = {
    "stm": "https://www.stm.info/sites/default/files/gtfs/gtfs_stm.zip",
    "rem": "https://gtfs-prod.pulsaroperations.ca/gtfs/gtfs.zip",
    "exo_trains": EXO.format("trains"),
    "stl": "https://storage.googleapis.com/mobilitydata-datasets-prod/mdb-3190/latest.zip",
    "rtl": "https://storage.googleapis.com/mobilitydata-datasets-prod/mdb-751/latest.zip",
    **{f"exo_{s}": EXO.format(s) for s in "citcrc citla citpi citso citsv citvr lrrs mrclasso mrclm omitsju".split()},
}
API = "https://donnees.montreal.ca/api/3/action/datastore_search"
TABLES = {
    "arbres": "64e28fe6-ef37-437a-972d-d1d3f1f7d891",
    "arbres_outremont": "05f06958-fa34-4c74-be23-2573074bfd6e",
    "arbres_montreal_nord": "a1395154-55b2-4ad9-94a8-142b982e1d94",
    "geobase": "cdf491fa-bf3d-4eb1-8692-c9aa1df462cd",
    "parcs": "f34c3555-c285-4ef3-a55c-f0f5c440ad2d",
}


def curl(url, *a):
    return subprocess.run(["curl", "-sSfL", "--retry", "3", "-m", "600", *a, url], check=True, stdout=subprocess.PIPE).stdout


def bbox():
    x0, y0, x1, y1 = EXTENT
    q = [local_to_lonlat(x, y) for x, y in ((x0, y0), (x0, y1), (x1, y0), (x1, y1))]
    return min(p[0] for p in q), min(p[1] for p in q), max(p[0] for p in q), max(p[1] for p in q)


def overture():
    import re

    import duckdb
    import duckdb_extension_httpfs as h  # extension livrée par PyPI, sans téléchargement à l'exécution

    d = WORK / "ov"
    d.mkdir(exist_ok=True)
    host = "https://overturemaps-us-west-2.s3.amazonaws.com/"
    c = duckdb.connect(config={"allow_unsigned_extensions": "true"})
    c.execute(f"load '{next(Path(h.__file__).parent.glob('extensions/*/*.duckdb_extension'))}'")
    c.execute("set memory_limit='3GB'; set threads=3")
    if os.environ.get("HTTPS_PROXY"):
        c.execute(f"set http_proxy='{os.environ['HTTPS_PROXY'].split('://')[-1].rstrip('/')}'")
    a, b, e, f = bbox()
    for t, th in TYPES.items():
        o = d / f"{t}.parquet"
        if o.exists():
            continue
        x = curl(f"{host}?list-type=2&prefix=release/{OVERTURE}/theme={th}/type={t}/").decode()
        files = [host + k for k in re.findall(r"<Key>([^<]+\.parquet)</Key>", x)]
        c.execute(f"copy (select * from read_parquet({files!r}) where bbox.xmin < {e} and bbox.xmax > {a} and bbox.ymin < {f} and bbox.ymax > {b}) to '{o}.tmp' (format parquet, compression zstd)")
        (d / f"{t}.parquet.tmp").rename(o)
        print("overture", t, round(o.stat().st_size / 1e6, 1), "Mo", flush=True)


def gtfs():
    d = WORK / "gtfs"
    d.mkdir(exist_ok=True)
    for k, u in GTFS.items():
        o = d / f"{k}.zip"
        if o.exists():
            continue
        try:
            b = curl(u)
            assert b[:2] == b"PK", "réponse qui n'est pas un zip"
            o.write_bytes(b)
            print("gtfs", k, len(b), flush=True)
        except Exception as e:
            print("gtfs", k, "ECHEC", e, flush=True)


def api():
    import pandas as pd

    d = WORK / "api"
    d.mkdir(exist_ok=True)
    for k, r in TABLES.items():
        o = d / f"{k}.parquet"
        if o.exists():
            continue
        out, last = [], 0
        try:
            total = json.loads(curl(f"{API}?resource_id={r}&limit=0"))["result"]["total"]
            while True:
                j = json.loads(curl(f"{API}?resource_id={r}&limit=30000&offset={last}&sort=_id&include_total=false&records_format=csv"))["result"]
                rows = list(csv.reader(io.StringIO(j["records"])))
                if not rows:
                    break
                out += rows
                last += len(rows)
            names = [f["id"] for f in j["fields"]]
            t = pd.DataFrame(out, columns=names)
            assert len(t) == total, (len(t), total)
            t.to_parquet(o)
            print("api", k, len(t), names, flush=True)
        except Exception as e:
            print("api", k, "ECHEC", repr(e)[:300], flush=True)


def voirie():
    d = WORK / "ville"
    d.mkdir(exist_ok=True)
    depot = os.environ.get("MTL_DEPOT_SOURCES")
    if not depot:
        if not list(d.glob("*.zip")):
            sys.exit(f"Déposer les zips de la Ville dans {d}, ou définir MTL_DEPOT_SOURCES (voir l'en-tête de ce fichier).")
        return
    subprocess.run(["gh", "release", "download", "data", "--repo", depot, "--dir", str(d), "--skip-existing"], check=True)


if __name__ == "__main__":
    for n in sys.argv[1:] or ["overture", "gtfs", "api", "voirie"]:
        globals()[n]()
