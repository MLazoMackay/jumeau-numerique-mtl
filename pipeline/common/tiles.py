"""Grille de tuiles et conteneur binaire MTT1, partagés avec src/engine/tiles/.

Grille : quadtree. LOD 0 = 500 m, 1 = 1000 m, 2 = 2000 m, 3 = 4000 m.
Clé de tuile : "{tx}_{ty}" avec tx = floor(lx / taille), ty = floor(ly / taille).
Fichier : public/data/{couche}/{lod}/{tx}_{ty}.bin + public/data/{couche}/manifest.json

Conteneur MTT1 (le fichier entier est compressé en gzip) :
    4 octets  b"MTT1"
    u32 LE    longueur de l'en-tête JSON
    JSON      {"meta": {...}, "arrays": {nom: {t, n, s, o, l, e}}}
    (complété à 4 octets)
    corps     tableaux bruts little-endian, chacun aligné sur 4 octets
  t : type numpy court (i1 u1 i2 u2 i4 u4 f4), n : nombre total d'éléments, s : composantes par item,
  o : décalage dans le corps, l : longueur en octets, e : 0 brut, 1 delta par composante + octets regroupés.
"""
import gzip
import json
import os
from pathlib import Path

import numpy as np

SIZES = (500, 1000, 2000, 4000)
ROOT = Path(__file__).resolve().parents[2]
DATA = Path(os.environ.get("MTL_DATA", ROOT / "public" / "data"))
WORK = Path(os.environ.get("MTL_WORK", ROOT / ".work"))
CLASSES = json.loads((ROOT / "shared" / "classes.json").read_text("utf8"))
_T = {"i1": "i1", "u1": "u1", "i2": "<i2", "u2": "<u2", "i4": "<i4", "u4": "<u4", "f4": "<f4"}


def tile_of(lx, ly, lod=0):
    s = SIZES[lod]
    return int(np.floor(lx / s)), int(np.floor(ly / s))


def tile_bounds(tx, ty, lod=0):
    s = SIZES[lod]
    return tx * s, ty * s, (tx + 1) * s, (ty + 1) * s


def _delta(a, s):
    u = a.view(a.dtype.str.replace("i", "u")).reshape(-1, s)
    d = u.copy()
    d[1:] = u[1:] - u[:-1]
    w = a.dtype.itemsize
    if w == 1:
        return d.tobytes()
    bits = 8 * w
    d = ((d << 1) ^ (0 - (d >> (bits - 1)))).astype(u.dtype)  # zigzag
    return d.reshape(-1).view("u1").reshape(-1, w).T.tobytes()


def pack(meta, arrays, delta=()):
    """arrays : {nom: ndarray (n,) ou (n, s)}. delta : noms à encoder en delta (entiers seulement)."""
    head, body, off = {}, [], 0
    for name, a in arrays.items():
        a = np.ascontiguousarray(a)
        s = 1 if a.ndim == 1 else a.shape[1]
        t = f"{a.dtype.kind}{a.dtype.itemsize}"
        a = a.astype(_T[t], copy=False)
        enc = 1 if name in delta and a.size else 0
        raw = _delta(a.reshape(-1), s) if enc else a.tobytes()
        head[name] = {"t": t, "n": int(a.size), "s": s, "o": off, "l": len(raw), "e": enc}
        pad = -len(raw) % 4
        body.append(raw + b"\0" * pad)
        off += len(raw) + pad
    h = json.dumps({"meta": meta, "arrays": head}, separators=(",", ":"), ensure_ascii=False).encode()
    h += b" " * (-len(h) % 4)
    return b"MTT1" + np.uint32(len(h)).tobytes() + h + b"".join(body)


def unpack(blob):
    """Inverse de pack (tests et vérifications)."""
    if blob[:2] == b"\x1f\x8b":
        blob = gzip.decompress(blob)
    assert blob[:4] == b"MTT1"
    hl = int(np.frombuffer(blob, "<u4", 1, 4)[0])
    head = json.loads(blob[8:8 + hl])
    out = {}
    for name, d in head["arrays"].items():
        raw = blob[8 + hl + d["o"]:8 + hl + d["o"] + d["l"]]
        dt = np.dtype(_T[d["t"]])
        if d["e"]:
            w = dt.itemsize
            u = np.dtype(f"<u{w}") if w > 1 else np.dtype("u1")
            v = np.frombuffer(raw, "u1").reshape(w, -1).T.copy().reshape(-1).view(u) if w > 1 else np.frombuffer(raw, "u1").copy()
            if w > 1:
                v = (v >> 1) ^ (0 - (v & 1)).astype(u)
            v = np.cumsum(v.reshape(-1, d["s"]), axis=0, dtype=u).reshape(-1)
            a = v.view(dt)
        else:
            a = np.frombuffer(raw, dt)
        out[name] = a.reshape(-1, d["s"]) if d["s"] > 1 else a
    return head["meta"], out


def write_blob(path, meta, arrays, delta=()):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = gzip.compress(pack(meta, arrays, delta), 9, mtime=0)
    tmp = path.with_suffix(".tmp")
    tmp.write_bytes(data)
    tmp.replace(path)
    return len(data)


def write_tile(layer, lod, tx, ty, meta, arrays, delta=()):
    """Écrit une tuile. meta doit contenir ymin et ymax (altitudes) pour le tri par distance."""
    return write_blob(DATA / layer / str(lod) / f"{tx}_{ty}.bin", meta, arrays, delta)


def write_manifest(layer, extra=None):
    """Parcourt les tuiles écrites et produit manifest.json : {levels: [{lod, size, tiles: {clé: [octets, ymin, ymax]}}]}."""
    base, levels = DATA / layer, []
    for lod, size in enumerate(SIZES):
        d, tiles = base / str(lod), {}
        for f in sorted(d.glob("*.bin")) if d.is_dir() else []:
            blob = gzip.decompress(f.read_bytes())
            hl = int(np.frombuffer(blob, "<u4", 1, 4)[0])
            m = json.loads(blob[8:8 + hl])["meta"]
            tiles[f.stem] = [f.stat().st_size, round(float(m["ymin"]), 1), round(float(m["ymax"]), 1)]
        if tiles:
            levels.append({"lod": lod, "size": size, "tiles": tiles})
    base.mkdir(parents=True, exist_ok=True)
    out = {"layer": layer, "levels": levels, **(extra or {})}
    (base / "manifest.json").write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False), "utf8")
    return out
