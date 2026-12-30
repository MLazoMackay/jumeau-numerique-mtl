"""Surface supérieure d'un nuage de triangles sur une grille régulière (ligne 0 au sud)."""
import numba as nb
import numpy as np

VIDE = -1e9


@nb.njit(cache=True)
def zmax(tri, x0, y0, res, w, h):
    """Altitude maximale des triangles (n, 3, 3) au centre de chaque cellule ; VIDE là où rien ne passe."""
    g = np.full((h, w), VIDE, np.float32)
    for i in range(len(tri)):
        ax, ay, az = (tri[i, 0, 0] - x0) / res, (tri[i, 0, 1] - y0) / res, tri[i, 0, 2]
        bx, by, bz = (tri[i, 1, 0] - x0) / res, (tri[i, 1, 1] - y0) / res, tri[i, 1, 2]
        cx, cy, cz = (tri[i, 2, 0] - x0) / res, (tri[i, 2, 1] - y0) / res, tri[i, 2, 2]
        a = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
        if abs(a) < 1e-9:
            continue
        for y in range(max(0, int(np.floor(min(ay, by, cy) - .5))), min(h - 1, int(np.floor(max(ay, by, cy) + .5))) + 1):
            for x in range(max(0, int(np.floor(min(ax, bx, cx) - .5))), min(w - 1, int(np.floor(max(ax, bx, cx) + .5))) + 1):
                px, py = x + .5, y + .5
                u = ((bx - px) * (cy - py) - (cx - px) * (by - py)) / a
                v = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) / a
                t = 1 - u - v
                if u < -1e-6 or v < -1e-6 or t < -1e-6:
                    continue
                z = u * az + v * bz + t * cz
                if z > g[y, x]:
                    g[y, x] = z
    return g
