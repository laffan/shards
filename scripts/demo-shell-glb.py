"""Write a procedural seashell as a binary glTF (.glb), for the demo shard.

A logarithmic spiral swept with a widening, ridged elliptical section; vertex
colours shade from pale nacre at the lip to a darker brown at the apex.
Run: python3 scripts/demo-shell-glb.py out.glb
"""
import json
import math
import struct
import sys

import numpy as np

TURNS, SEG_U, SEG_V = 4.2, 240, 36


def shell():
    us = np.linspace(0, TURNS * 2 * math.pi, SEG_U)
    vs = np.linspace(0, 2 * math.pi, SEG_V + 1)
    U, V = np.meshgrid(us, vs, indexing="ij")
    growth = np.exp(0.17 * U)
    ridge = 1 + 0.06 * np.sin(V * 9) * np.clip(U / (2 * math.pi), 0, 1) + 0.04 * np.sin(U * 6)
    a, b = 0.5 * growth * ridge, 0.38 * growth * ridge
    r = 0.9 * growth
    x = (r + a * np.cos(V)) * np.cos(U)
    y = (r + a * np.cos(V)) * np.sin(U)
    z = -1.9 * growth + b * np.sin(V)
    P = np.stack([x, y, z], -1)
    P -= P.reshape(-1, 3).mean(0)
    P /= np.abs(P).max()
    # Normals from the grid's partial derivatives.
    du = np.gradient(P, axis=0)
    dv = np.gradient(P, axis=1)
    N = np.cross(du, dv)
    N /= np.linalg.norm(N, axis=-1, keepdims=True) + 1e-9
    t = (U / U.max())[..., None]
    band = 0.5 + 0.5 * np.sin(U * 3.0 + np.sin(V * 2))[..., None]
    lip = np.array([0.93, 0.86, 0.78])
    apex = np.array([0.36, 0.22, 0.14])
    C = apex + (lip - apex) * (t**0.6)
    C = C * (0.82 + 0.18 * band)
    idx = []
    for i in range(SEG_U - 1):
        for j in range(SEG_V):
            a0 = i * (SEG_V + 1) + j
            b0 = a0 + SEG_V + 1
            idx += [a0, b0, a0 + 1, b0, b0 + 1, a0 + 1]
    return P.reshape(-1, 3).astype(np.float32), N.reshape(-1, 3).astype(np.float32), C.reshape(-1, 3).astype(np.float32), np.array(idx, np.uint32)


def glb(P, N, C, I):
    chunks = [P.tobytes(), N.tobytes(), C.tobytes(), I.tobytes()]
    views, offset = [], 0
    for i, c in enumerate(chunks):
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(c), "target": 34963 if i == 3 else 34962})
        offset += len(c)
    acc = [
        {"bufferView": 0, "componentType": 5126, "count": len(P), "type": "VEC3", "min": P.min(0).tolist(), "max": P.max(0).tolist()},
        {"bufferView": 1, "componentType": 5126, "count": len(N), "type": "VEC3"},
        {"bufferView": 2, "componentType": 5126, "count": len(C), "type": "VEC3"},
        {"bufferView": 3, "componentType": 5125, "count": len(I), "type": "SCALAR"},
    ]
    doc = {
        "asset": {"version": "2.0", "generator": "shards demo-shell-glb.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "shell"}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "COLOR_0": 2}, "indices": 3, "material": 0}]}],
        "materials": [{"name": "nacre", "doubleSided": True, "pbrMetallicRoughness": {"baseColorFactor": [1, 1, 1, 1], "metallicFactor": 0.0, "roughnessFactor": 0.35}}],
        "accessors": acc,
        "bufferViews": views,
        "buffers": [{"byteLength": offset}],
    }
    js = json.dumps(doc, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    binary = b"".join(chunks)
    binary += b"\0" * (-len(binary) % 4)
    total = 12 + 8 + len(js) + 8 + len(binary)
    return struct.pack("<III", 0x46546C67, 2, total) + struct.pack("<II", len(js), 0x4E4F534A) + js + struct.pack("<II", len(binary), 0x004E4942) + binary


if __name__ == "__main__":
    with open(sys.argv[1], "wb") as f:
        f.write(glb(*shell()))
