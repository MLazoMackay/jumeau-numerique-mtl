"""Sol : public/data/ground/{0..3}/*.bin + manifest.json.

  python -m pipeline.ground [--bbox lx0,ly0,lx1,ly1] [--workers 2] [--force] [--prepare] [--maj] [--lods 0,1,2,3]

1. prepare.py range les sources par bloc de 4 km dans $MTL_WORK/ground/blocs (2 min, une seule fois ; --prepare pour refaire).
2. mesh.py produit les tuiles. Une tuile déjà écrite est sautée, sauf avec --force : la commande peut être interrompue et relancée.
Après un changement de règle dans prepare.py : --prepare --maj ne refait que les tuiles où une entité a changé ($MTL_WORK/ground/a_refaire.json).
LOD 0 : seulement les tuiles de 1 km qui contiennent de la terre de l'agglomération. LOD 1 : jusqu'à 5 km autour. LOD 2 et 3 : toute l'emprise.
"""
import argparse
import re
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed

import numpy as np
import shapely

from ..common.geo import EXTENT, agglomeration
from ..common.tiles import DATA, SIZES, write_manifest
from . import prepare


def detailed(ch, tx, ty):
    """Vrai si la tuile de 1 km (LOD 1) mérite des enfants LOD 0."""
    from . import mesh
    box = shapely.box(tx * 1000, ty * 1000, (tx + 1) * 1000, (ty + 1) * 1000)
    land = shapely.intersection(ch.agglo, box)
    if shapely.area(land) < 500:
        return False
    i = ch.tree.query(box, predicate="intersects")
    i = i[(ch.code[i] % 32 == mesh.C["water"]) & (ch.lods[i] & 2 > 0)]
    return shapely.area(shapely.difference(land, shapely.union_all(ch.g[i]))) > 500


def chunk(cx, cy, bbox, lods, force, only=None):
    """only : clés de tuiles à refaire par LOD ; les autres sont laissées."""
    from . import mesh
    t0, ch, out, errors, zone = time.time(), None, [], [], agglomeration()
    for lod in (3, 2, 1, 0):
        if lod not in lods:
            continue
        s, k = SIZES[lod], 4000 // SIZES[lod]
        for ty in range(cy * k, (cy + 1) * k):
            for tx in range(cx * k, (cx + 1) * k):
                box = (tx * s, ty * s, (tx + 1) * s, (ty + 1) * s)
                if box[0] >= bbox[2] or box[2] <= bbox[0] or box[1] >= bbox[3] or box[3] <= bbox[1]:
                    continue
                if only and f"{tx}_{ty}" not in only[lod]:
                    continue
                if not force and not only and (DATA / "ground" / str(lod) / f"{tx}_{ty}.bin").exists():
                    continue
                # Au-delà de 5 km de l'agglomération, le LOD 2 est le niveau le plus fin
                if lod == 1 and shapely.distance(zone, shapely.box(tx // 2 * 2000, ty // 2 * 2000, tx // 2 * 2000 + 2000, ty // 2 * 2000 + 2000)) > 5000:
                    continue
                ch = ch or mesh.Chunk(cx, cy)
                if lod == 0:
                    d = ch.__dict__.setdefault("fine", {})
                    p = (tx // 2, ty // 2)
                    if p not in d:
                        d[p] = detailed(ch, *p)
                    if not d[p]:
                        continue
                try:
                    out.append((lod, *mesh.write(lod, tx, ty, *mesh.build(ch, lod, box))))
                except Exception as e:  # une tuile défectueuse est signalée, les autres continuent
                    errors.append(f"{lod}/{tx}_{ty} : {type(e).__name__} {e}")
    return cx, cy, out, errors, time.time() - t0


def main():
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("--bbox", default=",".join(map(str, EXTENT)))
    a.add_argument("--workers", type=int, default=2)
    a.add_argument("--lods", default="0,1,2,3")
    a.add_argument("--force", action="store_true")
    a.add_argument("--prepare", action="store_true")
    a.add_argument("--maj", action="store_true")
    # « --bbox -4000,... » : argparse prendrait la valeur négative pour une option
    o = a.parse_args(re.sub(r"--bbox\n", "--bbox=", "\n".join(sys.argv[1:])).split("\n") if sys.argv[1:] else [])
    bbox = [float(v) for v in o.bbox.split(",")]
    lods = {int(v) for v in o.lods.split(",")}
    if o.prepare or not (prepare.OUT / "pret").exists():
        prepare.run()
    S = prepare.SIZE
    jobs = [(x, y) for y in range(EXTENT[1] // S, EXTENT[3] // S) for x in range(EXTENT[0] // S, EXTENT[2] // S)
            if x * S < bbox[2] and (x + 1) * S > bbox[0] and y * S < bbox[3] and (y + 1) * S > bbox[1]]
    todo = prepare.load_todo() if o.maj else {}
    jobs = [j for j in jobs if not o.maj or f"{j[0]}_{j[1]}" in todo]
    jobs.sort(key=lambda j: (np.hypot(j[0] * S + S / 2, j[1] * S + S / 2), j))  # du centre vers l'extérieur
    t0, tot, bad = time.time(), {}, 0
    with ProcessPoolExecutor(o.workers, max_tasks_per_child=8) as ex:
        fs = [ex.submit(chunk, x, y, bbox, lods, o.force or o.maj, todo.get(f"{x}_{y}")) for x, y in jobs]
        for n, f in enumerate(as_completed(fs), 1):
            x, y, out, errors, dt = f.result()
            for lod, b, v, t in out:
                tot.setdefault(lod, []).append((b, v, t))
            bad += len(errors)
            if o.maj and not errors and lods == {0, 1, 2, 3} and tuple(bbox) == EXTENT:
                todo.pop(f"{x}_{y}")
                prepare.save_todo(todo)
            print(f"{n}/{len(jobs)} bloc {x}_{y} : {len(out)} tuiles, {sum(r[1] for r in out) / 1e6:.2f} Mo, {dt:.0f} s, total {time.time() - t0:.0f} s", *errors, sep="\n  ! " if errors else " ", flush=True)
    write_manifest("ground")
    for lod, r in sorted(tot.items()):
        r = np.array(r)
        print(f"LOD {lod} : {len(r)} tuiles, {r[:, 0].sum() / 1e6:.1f} Mo, médiane {np.median(r[:, 0]) / 1e3:.1f} ko, max {r[:, 0].max() / 1e3:.0f} ko, "
              f"triangles médiane {np.median(r[:, 2]):.0f}, max {r[:, 2].max()}, sommets médiane {np.median(r[:, 1]):.0f}")
    print(f"terminé en {time.time() - t0:.0f} s, erreurs : {bad}")

