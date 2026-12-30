"""Noyaux numba : échantillonnage du relief, points à ajouter, sommets partagés entre classes."""
import numba as nb
import numpy as np


@nb.njit(cache=True)
def sample(z, x0, y0, res, x, y):
    """Bilinéaire dans une grille dont la ligne 0 est au sud ; (x0, y0) = centre du premier pixel."""
    out = np.empty(len(x))
    h, w = z.shape
    for i in range(len(x)):
        c = min(max((x[i] - x0) / res, 0.0), w - 1.001)
        r = min(max((y[i] - y0) / res, 0.0), h - 1.001)
        a, b = int(c), int(r)
        u, v = c - a, r - b
        out[i] = (z[b, a] * (1 - u) + z[b, a + 1] * u) * (1 - v) + (z[b + 1, a] * (1 - u) + z[b + 1, a + 1] * u) * v
    return out


@nb.njit(cache=True)
def _at(z, x0, y0, res, x, y):
    h, w = z.shape
    c = min(max((x - x0) / res, 0.0), w - 1.001)
    r = min(max((y - y0) / res, 0.0), h - 1.001)
    a, b = int(c), int(r)
    u, v = c - a, r - b
    return (z[b, a] * (1 - u) + z[b, a + 1] * u) * (1 - v) + (z[b + 1, a] * (1 - u) + z[b + 1, a + 1] * u) * v


@nb.njit(cache=True)
def split_edges(p, e, flat, z, x0, y0, res, tol, step, grid):
    """Points à insérer sur des arêtes pour suivre le relief à `tol` près. Même résultat des deux côtés d'une limite de tuile :
    l'arête est toujours parcourue de la plus petite extrémité à la plus grande. Renvoie (arête, x, y), triés le long de l'arête."""
    oi, ox, oy = [], [], []
    for i in range(len(e)):
        if flat[i]:
            continue
        a, b = e[i, 0], e[i, 1]
        ax, ay, bx, by = p[a, 0], p[a, 1], p[b, 0], p[b, 1]
        rev = (ax, ay) > (bx, by)
        if rev:
            ax, ay, bx, by = bx, by, ax, ay
        L = np.hypot(bx - ax, by - ay)
        n = int(L / step)
        if n < 2:
            continue
        h = np.empty(n + 1)
        for k in range(n + 1):
            h[k] = _at(z, x0, y0, res, ax + (bx - ax) * k / n, ay + (by - ay) * k / n)
        keep = np.zeros(n + 1, np.uint8)
        stack = [(0, n)]
        while stack:
            s, t = stack.pop()
            if t - s < 2:
                continue
            worst, at = tol, -1
            for k in range(s + 1, t):
                d = abs(h[k] - (h[s] + (h[t] - h[s]) * (k - s) / (t - s)))
                if d > worst:
                    worst, at = d, k
            if at >= 0:
                keep[at] = 1
                stack.append((s, at))
                stack.append((at, t))
        rng = range(n - 1, 0, -1) if rev else range(1, n)
        for k in rng:
            if keep[k]:
                oi.append(i)
                ox.append(round((ax + (bx - ax) * k / n) / grid) * grid)
                oy.append(round((ay + (by - ay) * k / n) / grid) * grid)
    return np.array(oi, dtype=np.int64), np.array(ox, dtype=np.float64), np.array(oy, dtype=np.float64)


@nb.njit(cache=True)
def worst_points(p, pz, t, flat, z, x0, y0, res, stride, tol, gap):
    """Pour chaque triangle, le noeud de grille le plus mal représenté, s'il est à plus de `tol` du plan et de `gap` m des côtés."""
    ox, oy = [], []
    h, w = z.shape
    s = res * stride
    for i in range(len(t)):
        if flat[i]:
            continue
        a, b, c = t[i]
        ax, ay, bx, by, cx, cy = p[a, 0], p[a, 1], p[b, 0], p[b, 1], p[c, 0], p[c, 1]
        det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
        if det < 4 * gap * gap:
            continue
        la, lb, lc = np.hypot(cx - bx, cy - by), np.hypot(ax - cx, ay - cy), np.hypot(bx - ax, by - ay)
        best, qx, qy = tol, 0.0, 0.0
        c0, c1 = int(np.ceil((min(ax, bx, cx) - x0) / s)), int(np.floor((max(ax, bx, cx) - x0) / s))
        r0, r1 = int(np.ceil((min(ay, by, cy) - y0) / s)), int(np.floor((max(ay, by, cy) - y0) / s))
        for r in range(r0, r1 + 1):
            y = y0 + r * s
            for k in range(c0, c1 + 1):
                x = x0 + k * s
                u = ((bx - x) * (cy - y) - (cx - x) * (by - y)) / det
                v = ((cx - x) * (ay - y) - (ax - x) * (cy - y)) / det
                q = 1 - u - v
                if u * det < gap * la or v * det < gap * lb or q * det < gap * lc:
                    continue
                g = z[min(r * stride, h - 1), min(k * stride, w - 1)]
                d = abs(g - (u * pz[a] + v * pz[b] + q * pz[c]))
                if d > best:
                    best, qx, qy = d, x, y
        if best > tol:
            ox.append(qx)
            oy.append(qy)
    return np.array(ox, dtype=np.float64), np.array(oy, dtype=np.float64)


@nb.njit(cache=True)
def share(t, cls, nv):
    """Réduit les sommets dupliqués par classe. Dans chaque triangle, le premier et le dernier sommet portent la bonne classe
    (la couleur `flat` est donc juste quelle que soit la convention de sommet provocateur), le deuxième peut être emprunté.
    Renvoie (triangles sur les nouveaux sommets, sommet d'origine, classe)."""
    m = len(t)
    key = np.empty(m * 3, np.int64)
    for i in range(m):
        for k in range(3):
            key[i * 3 + k] = t[i, k] * 64 + cls[i]
    order = np.argsort(key, kind="mergesort")
    pair = np.empty(m * 3, np.int64)
    pv, pc = [], []
    last = -1
    for o in order:
        if key[o] != last:
            last = key[o]
            pv.append(last // 64)
            pc.append(last % 64)
        pair[o] = len(pv) - 1
    n = len(pv)
    left = np.zeros(nv, np.int64)
    for v in pv:
        left[v] += 1
    # incidence paire -> coins
    start = np.zeros(n + 1, np.int64)
    for o in range(m * 3):
        start[pair[o] + 1] += 1
    start = np.cumsum(start)
    fill = start[:-1].copy()
    inc = np.empty(m * 3, np.int64)
    for o in range(m * 3):
        inc[fill[pair[o]]] = o
        fill[pair[o]] += 1
    lent = np.full(m, -1, np.int64)
    gone = np.zeros(n, np.uint8)
    # les paires les moins utilisées d'abord
    for q in np.argsort(start[1:] - start[:-1], kind="mergesort"):
        v = pv[q]
        if left[v] < 2:
            continue
        ok = True
        for j in range(start[q], start[q + 1]):
            if lent[inc[j] // 3] >= 0:
                ok = False
                break
        if ok:
            gone[q] = 1
            left[v] -= 1
            for j in range(start[q], start[q + 1]):
                lent[inc[j] // 3] = inc[j] % 3
    new = np.full(n, -1, np.int64)
    alias = np.full(nv, -1, np.int64)
    k = 0
    for q in range(n):
        if not gone[q]:
            new[q] = k
            alias[pv[q]] = k
            k += 1
    vo, vc = np.empty(k, np.int64), np.empty(k, np.uint8)
    for q in range(n):
        if not gone[q]:
            vo[new[q]], vc[new[q]] = pv[q], pc[q]
    out = np.empty((m, 3), np.int64)
    for i in range(m):
        r = 0 if lent[i] < 0 else (lent[i] + 2) % 3  # le coin emprunté devient le deuxième
        for j in range(3):
            s = (r + j) % 3
            q = pair[i * 3 + s]
            out[i, j] = new[q] if not gone[q] else alias[t[i, s]]
    return out, vo, vc
