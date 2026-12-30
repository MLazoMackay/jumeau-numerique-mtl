"""Maquette de la ville : lecture des DWG R12, regroupement des trois maillages d'un bâtiment, note et règle de décision, finition."""
import struct
import tempfile
from pathlib import Path

import numpy as np

from pipeline.maquette import buildings, decide, finir, note, read_r12


def r12(meshes):
    """DWG R12 minimal : seuls l'en-tête et la section des entités sont lus. meshes : [(sommets, faces à 4 indices base 1)]."""
    b = b""
    for v, f in meshes:
        b += struct.pack("<BBHHH", 19, 0, 8, 3, 0)
        for p in v:
            b += struct.pack("<BBHHHddd", 20, 4, 32, 3, 0, p[2], p[0], p[1])
        for q in f:
            b += struct.pack("<BBHHH", 20, 0, 8 + 1 + 2 * len(q), 3, 0x4000 | sum(0x20 << i for i in range(len(q)))) + bytes(1) + struct.pack(f"<{len(q)}h", *q)
    return b"AC1009" + bytes(14) + struct.pack("<II", 64, 64 + len(b)) + bytes(36) + b


def boite(x0, y0, x1, y1, z0, z1):
    c = lambda z: [(300_000 + x, 5_040_000 + y, z) for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]
    return [(c(z0) + c(z1), [(i + 1, (i + 1) % 4 + 1, (i + 1) % 4 + 5, i + 5) for i in range(4)]), (c(z1), [(1, 2, 3, 4)]), (c(z0), [(4, 3, 2, 1)])]


def lire(meshes):
    with tempfile.TemporaryDirectory() as d:
        f = Path(d) / "a.dwg"
        f.write_bytes(r12(meshes))
        return buildings(*read_r12(f))


class Plat:
    def sample(self, x, y):
        return np.full(np.shape(x), 18.0)


def test_lecture():
    a, b = boite(10, 20, 30, 40, 20, 50), boite(100, 20, 130, 40, 21, 28)
    t, k, n, info = lire([a[1], a[0], a[2], *b, *a])  # ordre quelconque, et le premier bâtiment répété comme dans VM07
    assert np.bincount(k).tolist() == [4, 16, 4] and n.max() == 1 and info["repetes"] == 3 and info["toits_sans_murs"] == 0
    for i, z in ((0, 50), (1, 28)):
        assert t[(k == 2) & (n == i), :, 2].min() == z
    assert abs(t[n == 0].reshape(-1, 3).min(0) - [10, 20, 20]).max() < 1e-6


def test_finition():
    t, k, n, _ = lire(boite(10, 20, 30, 40, 20, 50))
    t[::3] = t[::3, ::-1]  # quelques faces à l'envers
    r = finir(t, k, n, -0.7, Plat(), 400)
    v = r.reshape(-1, 3)
    assert len(r) == 10 and abs(v[:, 2].max() - 49.3) < 1e-6 and v[:, 2].min() == 17.0  # sans sol, pied des murs 1 m sous le terrain
    up = np.cross(r[:, 1] - r[:, 0], r[:, 2] - r[:, 0])[:, 2]
    assert (up[r[..., 2].min(1) > 49] > 0).all()


def test_note_et_decision():
    l, on = np.full(100, 30.0), np.ones(100, bool)
    assert note(l + 0.4, l, on) < 0.41 and note(np.full(100, -1e9), l, on) == 5
    z = np.where(np.arange(100) < 20, -1e9, 30.0)
    assert abs(note(z, l, on) - 1.0) < 1e-9  # un cinquième du toit manque
    r = dict(ville=0.4, lidar=0.9, h=12, aire=200, vide=0.0, couvre=1.0, d1=0.95, toit=True, gros=0.0)
    assert decide(r) == (True, "plus_juste")
    assert not decide({**r, "vide": 0.3})[0] and not decide({**r, "couvre": 0.5})[0] and not decide({**r, "d1": 0.2})[0]
    assert not decide({**r, "ville": 0.6, "lidar": 0.4})[0]
    assert decide({**r, "ville": 0.6, "lidar": 0.4, "h": 60})[0]
    assert decide({**r, "ville": 0.6, "lidar": 0.4, "h": 60, "gros": 0.1}) == (False, "transforme_depuis")


if __name__ == "__main__":
    for f in (test_lecture, test_finition, test_note_et_decision):
        f()
        print("ok", f.__name__)
