"""Lecture minimale de GLB statiques (KHR_mesh_quantization, EXT_meshopt_compression) vers des triangles float64.

Suffit aux modèles Codriver : pas de textures, pas d'animation, pas de squelette.
"""
import json
import struct

import numpy as np

_DT = {5120: "i1", 5121: "u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
_N = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def _views(g, blob):
    import meshoptimizer as mo
    out = []
    for v in g["bufferViews"]:
        x = v.get("extensions", {}).get("EXT_meshopt_compression")
        if not x:
            out.append((blob[v.get("byteOffset", 0):][:v["byteLength"]], v.get("byteStride")))
            continue
        assert x.get("filter", "NONE") == "NONE", x
        raw, n, s = bytes(blob[x.get("byteOffset", 0):][:x["byteLength"]]), x["count"], x["byteStride"]
        if x["mode"] == "ATTRIBUTES":
            a = mo.decode_vertex_buffer(n, s, raw)
        elif x["mode"] == "TRIANGLES":
            a = mo.decode_index_buffer(n, s, raw)
        else:
            a = mo.decode_index_sequence(n, s, raw)
        a = np.ascontiguousarray(a)
        # Le module rend toujours un tampon u4, même quand la bibliothèque y a écrit des indices u2 : on ne lit que n * s octets
        out.append((a.tobytes()[:n * s], s if x["mode"] == "ATTRIBUTES" else None))
    return out


def _accessor(g, views, i):
    a = g["accessors"][i]
    raw, stride = views[a["bufferView"]]
    dt, k, n = np.dtype(_DT[a["componentType"]]), _N[a["type"]], a["count"]
    w = dt.itemsize * k
    b = np.frombuffer(raw, "u1")[a.get("byteOffset", 0):]
    s = stride or w
    b = np.lib.stride_tricks.as_strided(b, (n, w), (s, 1)).copy()
    v = b.reshape(-1).view(dt).reshape(n, k)
    if a.get("normalized") and dt.kind in "iu":
        v = np.maximum(v / np.iinfo(dt).max, -1.0)
    return v


def _matrix(n):
    if "matrix" in n:
        return np.array(n["matrix"], float).reshape(4, 4).T
    m = np.eye(4)
    if "rotation" in n:
        x, y, z, w = n["rotation"]
        m[:3, :3] = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
    m[:3, :3] *= np.array(n.get("scale", [1, 1, 1]), float)
    m[:3, 3] = n.get("translation", [0, 0, 0])
    return m


def read_glb(path):
    """[{node, material, color (r, g, b linéaires), rough, double, tri (n, 3, 3) en mètres, axes du modèle}]"""
    d = open(path, "rb").read()
    assert d[:4] == b"glTF"
    off, g, blob = 12, None, b""
    while off < len(d):
        n, kind = struct.unpack_from("<II", d, off)
        c = d[off + 8:off + 8 + n]
        if kind == 0x4E4F534A:
            g = json.loads(c)
        elif kind == 0x004E4942:
            blob = c
        off += 8 + n
    views, out = _views(g, blob), []

    def walk(i, m, name):
        n = g["nodes"][i]
        m = m @ _matrix(n)
        name = n.get("name") or name
        inst = [np.eye(4)]
        ei = n.get("extensions", {}).get("EXT_mesh_gpu_instancing")
        if ei:
            at = {k: _accessor(g, views, v).astype(float) for k, v in ei["attributes"].items()}
            cnt = len(next(iter(at.values())))
            inst = [_matrix({k.lower(): at[k][j].tolist() for k in at if k in ("TRANSLATION", "ROTATION", "SCALE")}) for j in range(cnt)]
        if "mesh" in n:
            for p in g["meshes"][n["mesh"]]["primitives"]:
                assert p.get("mode", 4) == 4, p
                v = _accessor(g, views, p["attributes"]["POSITION"]).astype(float)
                ix = _accessor(g, views, p["indices"]).reshape(-1) if "indices" in p else np.arange(len(v))
                mt = g["materials"][p["material"]] if "material" in p else {}
                pbr = mt.get("pbrMetallicRoughness", {})
                for q in inst:
                    w = m @ q
                    t = (v @ w[:3, :3].T + w[:3, 3])[ix].reshape(-1, 3, 3)
                    if np.linalg.det(w[:3, :3]) < 0:
                        t = t[:, ::-1]
                    out.append({"node": name, "mesh": g["meshes"][n["mesh"]].get("name"), "material": mt.get("name"), "color": tuple(pbr.get("baseColorFactor", [1, 1, 1, 1])[:3]),
                                "alpha": pbr.get("baseColorFactor", [1, 1, 1, 1])[3], "double": mt.get("doubleSided", False), "tri": t, "extras": n.get("extras")})
        for c in n.get("children", []):
            walk(c, m, name)

    for r in g["scenes"][g.get("scene", 0)]["nodes"]:
        walk(r, np.eye(4), None)
    return out
