"""Relief : MNT à 2 m en mètres locaux (entiers en cm), extrait du HRDEM fédéral (LiDAR CMM 2023).

Construire :  python -m pipeline.common.dtm
Utiliser :    from pipeline.common.dtm import DTM ; DTM().sample(lx, ly)
"""
import os
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from .geo import CRS, EXTENT, ORIGIN_E, ORIGIN_N
from .tiles import DATA, WORK, write_blob

RES = 2.0
PATH = WORK / "dtm_2m_cm.npy"
NODATA = -32768
B = "/vsicurl/https://canelevation-dem.s3.ca-central-1.amazonaws.com/"
SOURCES = [
    "hrdem-lidar/QC-600023_52_CMM_2023-1m-dtm.tif",
    "hrdem-lidar/QC-600023_52_CMM_2024-1m-dtm.tif",
    "hrdem-lidar/QC-DIF_Grand_Montreal_2018-1m-dtm.tif",
    "hrdem-mosaic-1m/9_2-mosaic-1m-dtm.tif",
    "hrdem-mosaic-1m/5_3-mosaic-1m-dtm.tif",
]


def build(block=2000, workers=8):
    os.environ.update(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_MULTIPLEX="YES", GDAL_HTTP_VERSION="2",
                      GDAL_HTTP_MAX_RETRY="5", GDAL_HTTP_RETRY_DELAY="2", GDAL_CACHEMAX="1024")
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.transform import from_origin
    from rasterio.vrt import WarpedVRT
    from rasterio.windows import Window
    x0, y0, x1, y1 = EXTENT
    w, h = int((x1 - x0) / RES), int((y1 - y0) / RES)
    tr = from_origin(ORIGIN_E + x0, ORIGIN_N + y1, RES, RES)
    WORK.mkdir(parents=True, exist_ok=True)
    part = PATH.with_suffix(".part.npy")
    out = np.lib.format.open_memmap(part, "w+", "i2", (h, w))
    jobs = [(r, c) for r in range(0, h, block) for c in range(0, w, block)]

    def run(chunk):
        for r, c in chunk:
            bh, bw = min(block, h - r), min(block, w - c)
            acc = np.full((bh, bw), NODATA, "i2")
            for s in SOURCES:
                need = acc == NODATA
                if not need.any():
                    break
                with rasterio.open(B + s) as d, WarpedVRT(d, crs=CRS, transform=tr, width=w, height=h,
                                                          resampling=Resampling.bilinear, nodata=d.nodata) as v:
                    a = v.read(1, window=Window(c, r, bw, bh)).astype("f4")
                    ok = need & (a != d.nodata) & np.isfinite(a) & (a > -50) & (a < 320)
                    acc[ok] = np.round(a[ok] * 100).astype("i2")
            out[r:r + bh, c:c + bw] = acc
            print(f"bloc {r},{c} valide {(acc != NODATA).mean():.2f}", flush=True)

    with ThreadPoolExecutor(workers) as ex:
        list(ex.map(run, [jobs[i::workers] for i in range(workers)]))
    out.flush()
    del out
    part.replace(PATH)


class DTM:
    """Accès au relief, sans trou : les pixels manquants (eau) sont comblés par le plus proche voisin."""

    def __init__(self):
        filled = PATH.with_name("dtm_2m_cm_filled.npy")
        if not filled.exists():
            fill(filled)
        self.a = np.load(filled, mmap_mode="r")

    def sample(self, lx, ly):
        """Altitude bilinéaire (m) aux points locaux."""
        x0, _, _, y1 = EXTENT
        c = np.clip((np.asarray(lx, float) - x0) / RES - .5, 0, self.a.shape[1] - 1.001)
        r = np.clip((y1 - np.asarray(ly, float)) / RES - .5, 0, self.a.shape[0] - 1.001)
        ci, ri = c.astype(int), r.astype(int)
        fc, fr = c - ci, r - ri
        a = self.a
        return ((a[ri, ci] * (1 - fc) + a[ri, ci + 1] * fc) * (1 - fr)
                + (a[ri + 1, ci] * (1 - fc) + a[ri + 1, ci + 1] * fc) * fr) / 100.0


def fill(dst):
    """Comble les trous à 16 m par plus proche voisin, puis réinjecte aux pixels manquants."""
    from scipy import ndimage as nd
    a = np.load(PATH, mmap_mode="r")
    k = 8
    h, w = a.shape[0] // k, a.shape[1] // k
    s = a[:h * k:k, :w * k:k]
    bad = s == NODATA
    i = nd.distance_transform_edt(bad, return_distances=False, return_indices=True)
    s = s[tuple(i)].astype("f4")
    s = np.where(bad, nd.gaussian_filter(s, 3), s).astype("i2")
    tmp = dst.with_suffix(".part.npy")
    out = np.lib.format.open_memmap(tmp, "w+", "i2", a.shape)
    for r in range(0, a.shape[0], 1000):
        b = np.array(a[r:r + 1000])
        ri = np.minimum(np.arange(r, r + b.shape[0]) // k, h - 1)
        ci = np.minimum(np.arange(b.shape[1]) // k, w - 1)
        m = b == NODATA
        b[m] = s[np.ix_(ri, ci)][m]
        out[r:r + 1000] = b
    out.flush()
    del out
    tmp.replace(dst)


def export_global(step=40):
    """Grille grossière (40 m) pour la caméra et les étiquettes : public/data/terrain/height.bin (dm)."""
    d = DTM()
    x0, y0, x1, y1 = EXTENT
    xs, ys = np.arange(x0, x1 + 1, step), np.arange(y0, y1 + 1, step)
    z = d.sample(*np.meshgrid(xs, ys))  # ligne 0 = sud
    n = write_blob(DATA / "terrain" / "height.bin",
                   {"x0": x0, "y0": y0, "step": step, "w": len(xs), "h": len(ys), "scale": 0.1},
                   {"z": np.round(z * 10).astype("i2").reshape(-1)}, delta=("z",))
    print("height.bin", n, "octets", len(xs), "x", len(ys))


if __name__ == "__main__":
    if not PATH.exists():
        build()
    export_global()
