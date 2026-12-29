"""Produit la tuile d'essai lue par tests/codec.test.ts."""
import json
import numpy as np
from pipeline.common.geo import lonlat_to_local
from pipeline.common.tiles import ROOT, unpack, write_blob
r = np.random.default_rng(1)
a = {
    "pos": r.integers(-32000, 32000, (500, 3)).astype("i2"), "raw": r.random(33).astype("f4"),
    "idx": np.sort(r.integers(0, 90000, 3000)).astype("u4"), "cls": r.integers(0, 255, 777).astype("u1"),
    "s8": r.integers(-128, 127, (50, 2)).astype("i1"), "u2": r.integers(0, 65535, 100).astype("u2"),
}
p = ROOT / "tests" / "fixture.bin"
write_blob(p, {"ymin": 1, "ymax": 2}, a, delta=("pos", "idx", "cls", "s8", "u2"))
m, b = unpack(p.read_bytes())
assert all((a[k] == b[k]).all() for k in a)
pts = [[-73.5686, 45.5017], [-73.9958, 45.3985], [-73.4743, 45.7048], [-73.5, 45.5]]
json.dump({"sums": {k: float(np.float64(v).sum()) for k, v in a.items()}, "last": {k: float(v.reshape(-1)[-1]) for k, v in a.items()},
           "lonlat": pts, "local": [list(map(float, lonlat_to_local(*q))) for q in pts]}, open(ROOT / "tests" / "fixture.json", "w"))
