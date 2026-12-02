"""PressMake parametric Blender 4.0+/5.2+ Kitbash & Starter GLB Builder.

Usage:
  blender --background --factory-startup --disable-autoexec --python-exit-code 1 \
    --python build_kitbash.py -- \
    --recipe city-pack|coastal-pack|hero-coupe|landmark-arch \
    --seed <int> --palette <name> --output <path.glb>

Always exports self-contained uncompressed glTF 2.0 binary (.glb) in +Y up / -Z forward
coordinates with clean UVs, semantic PBR material roles, and a baked glTF-local
`_SMOOTH_NORMAL` (VEC3 FLOAT) vertex attribute for seam-free stylized ink outlines.
"""

import argparse
import json
import math
import os
import random
import struct
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Euler, Matrix, Vector

# ---------------------------------------------------------------------------
# Compact 5x7 crisp bitmap font for procedural gantry/banner signage textures
# ---------------------------------------------------------------------------
FONT_5X7 = {
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "G": ["01111", "10000", "10000", "10111", "10001", "10001", "01110"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
    "J": ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10001", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10001", "10101", "11011", "10001"],
    "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
    "0": ["01110", "10011", "10101", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
    "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
}


def draw_text(img, text, x0, y0, scale, color):
    h, w, _ = img.shape
    cx = x0
    for ch in text.upper():
        glyph = FONT_5X7.get(ch, FONT_5X7[" "])
        for r_i, row in enumerate(glyph):
            for c_i, bit in enumerate(row):
                if bit == "1":
                    py0 = max(0, h - 1 - (y0 + (r_i + 1) * scale))
                    py1 = min(h, h - 1 - (y0 + r_i * scale))
                    px0 = max(0, cx + c_i * scale)
                    px1 = min(w, px0 + scale)
                    img[py0:py1, px0:px1, :] = color
        cx += 6 * scale


def draw_rect_top(img, x0, y0, x1, y1, color):
    h, w, _ = img.shape
    img[max(0, h - y1) : min(h, h - y0), max(0, x0) : min(w, x1), :] = color


def draw_down_arrow(img, cx, cy, size, color):
    draw_rect_top(img, cx - size // 5, cy - size // 2, cx + size // 5, cy + size // 8, color)
    h, w, _ = img.shape
    for dy in range(0, size // 2):
        half_w = int((size // 2 - dy) * 0.9)
        y = cy + size // 8 + dy
        py = h - 1 - y
        if 0 <= py < h:
            img[py, max(0, cx - half_w) : min(w, cx + half_w), :] = color


# ---------------------------------------------------------------------------
# Shared Material & BMesh Geometry Helpers
# ---------------------------------------------------------------------------
def make_mat(
    name,
    base,
    metallic=0.0,
    roughness=0.5,
    coat=0.0,
    coat_roughness=0.06,
    emission=None,
    em_strength=0.0,
    alpha=1.0,
    image=None,
):
    mat = bpy.data.materials.new(name=name)
    if not mat.node_tree:
        mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if image is not None:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = image
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        if em_strength > 0.0:
            nt.links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
            bsdf.inputs["Emission Strength"].default_value = em_strength
    else:
        bsdf.inputs["Base Color"].default_value = (*base[:3], 1.0)
        if emission is not None and em_strength > 0.0:
            bsdf.inputs["Emission Color"].default_value = (*emission[:3], 1.0)
            bsdf.inputs["Emission Strength"].default_value = em_strength
    if alpha < 0.999:
        bsdf.inputs["Alpha"].default_value = alpha
        if hasattr(mat, "blend_method"):
            mat.blend_method = "BLEND"
    return mat


def ensure_box_uvs(bm, scale=0.25):
    """Assign clean box-projected UVs to any face that doesn't have custom signage UVs."""
    uv_layer = bm.loops.layers.uv.verify()
    bm.faces.ensure_lookup_table()
    for f in bm.faces:
        has_custom = any(abs(lp[uv_layer].uv.x) > 1e-6 or abs(lp[uv_layer].uv.y) > 1e-6 for lp in f.loops)
        if has_custom:
            continue
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for lp in f.loops:
            co = lp.vert.co
            if az >= ax and az >= ay:
                lp[uv_layer].uv = (co.x * scale, co.y * scale)
            elif ax >= ay:
                lp[uv_layer].uv = (co.y * scale, co.z * scale)
            else:
                lp[uv_layer].uv = (co.x * scale, co.z * scale)


def add_box(bm, cx, cy, cz, sx, sy, sz, mat_idx, rot_euler=(0, 0, 0), smooth=False):
    m = (
        Matrix.Translation(Vector((cx, cy, cz)))
        @ Euler(rot_euler).to_matrix().to_4x4()
        @ Matrix.Diagonal((sx, sy, sz, 1.0))
    )
    res = bmesh.ops.create_cube(bm, size=1.0, matrix=m)
    verts = set(res["verts"])
    for v in verts:
        for f in v.link_faces:
            if all(fv in verts for fv in f.verts):
                f.material_index = mat_idx
                f.smooth = smooth
    return res["verts"]


def add_beveled_box(bm, cx, cy, cz, sx, sy, sz, mat_idx, bevel=0.06, rot_euler=(0, 0, 0), smooth=True):
    tmp = bmesh.new()
    bmesh.ops.create_cube(tmp, size=1.0, matrix=Matrix.Diagonal((sx, sy, sz, 1.0)))
    if bevel > 0.0:
        bmesh.ops.bevel(
            tmp,
            geom=list(tmp.edges),
            offset=min(bevel, min(sx, sy, sz) * 0.24),
            segments=1,
            affect="EDGES",
            clamp_overlap=True,
        )
    xform = Matrix.Translation(Vector((cx, cy, cz))) @ Euler(rot_euler).to_matrix().to_4x4()
    bmesh.ops.transform(tmp, matrix=xform, verts=tmp.verts)
    vmap = {v: bm.verts.new(v.co) for v in tmp.verts}
    for f in tmp.faces:
        nf = bm.faces.new([vmap[v] for v in f.verts])
        nf.material_index = mat_idx
        nf.smooth = smooth
    tmp.free()


def add_chamfer_prism(bm, z0, z1, hx, hy, ch, mat_idx, cx=0.0, cy=0.0, smooth=False):
    pts = [
        (cx - hx + ch, cy - hy),
        (cx + hx - ch, cy - hy),
        (cx + hx, cy - hy + ch),
        (cx + hx, cy + hy - ch),
        (cx + hx - ch, cy + hy),
        (cx - hx + ch, cy + hy),
        (cx - hx, cy + hy - ch),
        (cx - hx, cy - hy + ch),
    ]
    bot = [bm.verts.new(Vector((x, y, z0))) for x, y in pts]
    top = [bm.verts.new(Vector((x, y, z1))) for x, y in pts]
    n = len(pts)
    for i in range(n):
        ni = (i + 1) % n
        f = bm.faces.new((bot[i], bot[ni], top[ni], top[i]))
        f.material_index = mat_idx
        f.smooth = smooth
    fb = bm.faces.new(list(reversed(bot)))
    fb.material_index = mat_idx
    fb.smooth = False
    ft = bm.faces.new(top)
    ft.material_index = mat_idx
    ft.smooth = False


def add_strut(bm, p0, p1, radius, mat_idx, segs=6, cap_ends=False):
    """Smooth-sided structural cylindrical strut with continuous UVs (zero UV seam splitting!)."""
    p0 = Vector(p0)
    p1 = Vector(p1)
    d = p1 - p0
    length = d.length
    if length < 1e-4:
        return
    uv_layer = bm.loops.layers.uv.verify()
    mid = (p0 + p1) * 0.5
    q = Vector((0, 0, 1)).rotation_difference(d.normalized()).to_matrix().to_4x4()
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=cap_ends,
        cap_tris=False,
        segments=segs,
        radius1=radius,
        radius2=radius,
        depth=length,
        matrix=Matrix.Translation(mid) @ q,
    )
    verts = set(res["verts"])
    for v in verts:
        for f in v.link_faces:
            if all(fv in verts for fv in f.verts):
                f.material_index = mat_idx
                f.smooth = len(f.verts) == 4
                for lp in f.loops:
                    # Continuous height-based UV prevents box-projection seam splitting on round struts
                    t_h = (lp.vert.co - p0).dot(d) / max(length * length, 1e-6)
                    lp[uv_layer].uv = (0.25, max(0.01, t_h * length * 0.5))


def add_uv_panel(bm, uv_layer, p0, p1, p2, p3, mat_idx):
    v0 = bm.verts.new(Vector(p0))
    v1 = bm.verts.new(Vector(p1))
    v2 = bm.verts.new(Vector(p2))
    v3 = bm.verts.new(Vector(p3))
    f = bm.faces.new((v0, v1, v2, v3))
    f.material_index = mat_idx
    f.smooth = False
    for loop, uv in zip(f.loops, [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]):
        loop[uv_layer].uv = uv


def add_organic_tube(bm, spine_pts, radii, mat_idx, segs=8):
    rings = []
    for idx, (pt, rad) in enumerate(zip(spine_pts, radii)):
        pt = Vector(pt)
        if idx == 0:
            tang = Vector(spine_pts[1]) - pt
        elif idx == len(spine_pts) - 1:
            tang = pt - Vector(spine_pts[idx - 1])
        else:
            tang = Vector(spine_pts[idx + 1]) - Vector(spine_pts[idx - 1])
        tang.normalize()
        ref = Vector((0, 1, 0)) if abs(tang.y) < 0.9 else Vector((1, 0, 0))
        u = tang.cross(ref).normalized()
        v = tang.cross(u).normalized()
        ring = []
        for k in range(segs):
            a = 2.0 * math.pi * k / segs
            flute = 1.0 + 0.06 * math.sin(3.0 * a + idx * 0.8)
            p = pt + u * (rad * flute * math.cos(a)) + v * (rad * flute * math.sin(a))
            ring.append(bm.verts.new(p))
        rings.append(ring)
    for ri in range(len(rings) - 1):
        r0, r1 = rings[ri], rings[ri + 1]
        for k in range(segs):
            nk = (k + 1) % segs
            f = bm.faces.new((r0[k], r0[nk], r1[nk], r1[k]))
            f.material_index = mat_idx
            f.smooth = True
    bm.faces.new(list(reversed(rings[0]))).material_index = mat_idx
    bm.faces.new(rings[-1]).material_index = mat_idx


def add_stylized_canopy_cushion(bm, center, rx, ry, rz, mat_idx, seed=0.0, flat_bottom=0.45, subdiv=2):
    tmp = bmesh.new()
    bmesh.ops.create_icosphere(tmp, subdivisions=subdiv, radius=1.0)
    for v in tmp.verts:
        x, y, z = v.co.x, v.co.y, v.co.z
        ang = math.atan2(y, x)
        lobe = 1.0 + 0.14 * math.sin(5.0 * ang + seed) + 0.08 * math.cos(3.0 * ang - seed * 1.7 + z * 2.5)
        z_mod = z * (flat_bottom if z < 0 else (1.0 + 0.10 * math.cos(4.0 * ang + seed)))
        v.co = Vector((center[0] + x * rx * lobe, center[1] + y * ry * lobe, center[2] + z_mod * rz))
    vmap = {v: bm.verts.new(v.co) for v in tmp.verts}
    for f in tmp.faces:
        nf = bm.faces.new([vmap[v] for v in f.verts])
        nf.material_index = mat_idx
        nf.smooth = True
    tmp.free()


def add_craggy_limestone_mass(bm, center, rx, ry, rz, mat_idx, seed=0.0, subdiv=1):
    """Faceted organic Mediterranean limestone crag mass (for arch buttresses & coastal rock caps)."""
    tmp = bmesh.new()
    bmesh.ops.create_icosphere(tmp, subdivisions=subdiv, radius=1.0)
    for v in tmp.verts:
        x, y, z = v.co.x, v.co.y, v.co.z
        n = math.sin(x * 3.8 + seed) * math.cos(y * 3.1 - seed) * 0.22 + math.sin(z * 5.2 + seed) * 0.12
        v.co = Vector((
            center[0] + x * rx * (1.0 + n),
            center[1] + y * ry * (1.0 - n * 0.65),
            center[2] + z * rz * (1.0 + n * 0.65),
        ))
    vmap = {v: bm.verts.new(v.co) for v in tmp.verts}
    for f in tmp.faces:
        nf = bm.faces.new([vmap[v] for v in f.verts])
        nf.material_index = mat_idx
        nf.smooth = False
    tmp.free()


def finalize_prefab(name, bm, mats, smooth=None, uv_scale=0.25, parent=None, location=(0.0, 0.0, 0.0)):
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    ensure_box_uvs(bm, scale=uv_scale)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for m in mats:
        mesh.materials.append(m)
    if smooth is not None:
        for p in mesh.polygons:
            p.use_smooth = smooth
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.location = location
    if parent is not None:
        obj.parent = parent
    return obj


# ---------------------------------------------------------------------------
# RECIPE 1: hero-coupe — 100% Original Sculpted Widebody GT Sports Coupe
#   Coordinate contract: Blender +Y = glTF -Z (forward), Blender +Z = glTF +Y (up)
#   Grounded tires at Z=0 (glTF Y=0), rotatable wheel_fl/fr/rl/rr, 9 material slots!
# ---------------------------------------------------------------------------
HERO_COUPE_PALETTES = {
    "default": {"paint": (0.80, 0.06, 0.05), "caliper": (0.95, 0.72, 0.04), "rim": (0.64, 0.67, 0.72), "hl": (0.92, 0.96, 1.0)},
    "vermilion": {"paint": (0.84, 0.08, 0.05), "caliper": (0.96, 0.74, 0.05), "rim": (0.66, 0.68, 0.72), "hl": (0.95, 0.97, 1.0)},
    "cobalt": {"paint": (0.06, 0.24, 0.78), "caliper": (0.95, 0.14, 0.10), "rim": (0.72, 0.75, 0.80), "hl": (0.86, 0.95, 1.0)},
    "unbound-neon": {"paint": (0.08, 0.28, 0.84), "caliper": (0.75, 0.98, 0.06), "rim": (0.24, 0.27, 0.33), "hl": (0.82, 0.95, 1.0)},
    "golden-coast": {"paint": (0.84, 0.10, 0.06), "caliper": (0.96, 0.72, 0.08), "rim": (0.78, 0.75, 0.68), "hl": (1.0, 0.95, 0.86)},
    "emerald": {"paint": (0.04, 0.36, 0.20), "caliper": (0.94, 0.62, 0.06), "rim": (0.76, 0.70, 0.52), "hl": (0.94, 0.97, 1.0)},
    "midnight": {"paint": (0.10, 0.12, 0.18), "caliper": (0.95, 0.12, 0.36), "rim": (0.64, 0.68, 0.74), "hl": (0.84, 0.94, 1.0)},
    "gold": {"paint": (0.86, 0.56, 0.06), "caliper": (0.86, 0.08, 0.08), "rim": (0.22, 0.24, 0.28), "hl": (1.0, 0.96, 0.88)},
}


def build_hero_coupe(seed: int, palette: str):
    rng = random.Random(seed)
    pal = HERO_COUPE_PALETTES.get(palette.lower(), HERO_COUPE_PALETTES["default"])
    paint_shift = (rng.uniform(-0.02, 0.02), rng.uniform(-0.015, 0.015), rng.uniform(-0.015, 0.015))
    paint_rgb = tuple(max(0.02, min(0.98, pal["paint"][i] + paint_shift[i])) for i in range(3))

    # Exact 9 required material slots
    m_paint = make_mat("body_paint", paint_rgb, metallic=0.64, roughness=0.19, coat=1.0, coat_roughness=0.04)
    m_glass = make_mat("glass_tinted", (0.04, 0.06, 0.10), metallic=0.28, roughness=0.06, coat=1.0, coat_roughness=0.02)
    m_carbon = make_mat("carbon_trim", (0.08, 0.09, 0.11), metallic=0.24, roughness=0.34, coat=0.35, coat_roughness=0.14)
    m_tail = make_mat("taillight_led", (0.96, 0.05, 0.04), roughness=0.12, emission=(1.0, 0.06, 0.04), em_strength=7.5)
    m_head = make_mat("headlight_led", pal["hl"], roughness=0.10, emission=pal["hl"], em_strength=8.5)
    m_rim = make_mat("wheel_rim", pal["rim"], metallic=0.88, roughness=0.22, coat=0.4)
    m_tire = make_mat("tire_rubber", (0.07, 0.075, 0.085), metallic=0.0, roughness=0.84)
    m_caliper = make_mat("brake_caliper", pal["caliper"], metallic=0.45, roughness=0.28, coat=0.7)
    m_exhaust = make_mat("exhaust_chrome", (0.80, 0.82, 0.86), metallic=0.96, roughness=0.14)

    mats = [m_paint, m_glass, m_carbon, m_tail, m_head, m_rim, m_tire, m_caliper, m_exhaust]
    # Indices: 0=paint, 1=glass, 2=carbon, 3=tail, 4=head, 5=rim, 6=tire, 7=caliper, 8=exhaust

    root = bpy.data.objects.new("Hero_Coupe", None)
    bpy.context.collection.objects.link(root)

    # ------------------------------------------------------------------
    # 1. Sculpted Exotic Widebody GT Body Shell (Catmull-Clark SubD level 2!)
    #    Supporting loops at nose, wheel-arch cutouts, and tail keep the
    #    automotive creases taut and ensure trim sits 100% flush!
    # ------------------------------------------------------------------
    # (y, w_sill, w_mid, w_belt, w_hood, z_sill, z_mid, z_belt, z_crown)
    stations = [
        (2.26, 0.68, 0.74, 0.72, 0.48, 0.16, 0.25, 0.36, 0.37),   # Crisp nose leading lip
        (2.16, 0.80, 0.88, 0.84, 0.58, 0.16, 0.33, 0.49, 0.48),   # Nose crease support loop
        (1.88, 0.88, 0.96, 0.94, 0.68, 0.16, 0.44, 0.65, 0.61),   # Front bumper / headlight brow
        (1.66, 0.88, 0.97, 0.97, 0.72, 0.17, 0.48, 0.72, 0.67),   # Front wheel-arch leading shoulder
        (1.36, 0.58, 0.62, 0.98, 0.74, 0.28, 0.54, 0.76, 0.70),   # Recessed front wheel well (y=+1.36)
        (1.04, 0.88, 0.95, 0.96, 0.73, 0.16, 0.48, 0.76, 0.74),   # Front arch trailing edge
        (0.62, 0.88, 0.91, 0.93, 0.72, 0.15, 0.45, 0.77, 0.78),   # Sculpted wasp-waist door
        (0.00, 0.88, 0.91, 0.94, 0.73, 0.15, 0.46, 0.80, 0.81),   # Mid-door sculpted air channel
        (-0.62, 0.92, 0.98, 1.01, 0.78, 0.16, 0.51, 0.85, 0.85),  # Muscular rear widebody haunch
        (-0.98, 0.92, 0.99, 1.03, 0.80, 0.18, 0.54, 0.88, 0.87),  # Rear wheel-arch leading shoulder
        (-1.32, 0.60, 0.64, 1.04, 0.81, 0.30, 0.58, 0.90, 0.88),  # Recessed rear wheel well (y=-1.32)
        (-1.66, 0.90, 0.97, 1.00, 0.78, 0.20, 0.55, 0.88, 0.87),  # Rear arch trailing shoulder
        (-2.06, 0.86, 0.92, 0.94, 0.74, 0.24, 0.56, 0.86, 0.85),  # Tail crease support loop
        (-2.22, 0.80, 0.86, 0.88, 0.70, 0.28, 0.56, 0.83, 0.82),  # Crisp Kammback tail plane
    ]

    bm_body = bmesh.new()
    rings = []
    for y, ws, wm, wb, wh, zs, zm, zb, zc in stations:
        pts = [
            (0.0, y, zs),
            (ws * 0.78, y, zs),
            (ws, y, zs + 0.04),
            (wm, y, zm),
            (wb, y, zb - 0.05),
            (wh, y, zb),
            (wh * 0.38, y, zc),
            (-wh * 0.38, y, zc),
            (-wh, y, zb),
            (-wb, y, zb - 0.05),
            (-wm, y, zm),
            (-ws, y, zs + 0.04),
            (-ws * 0.78, y, zs),
        ]
        rings.append([bm_body.verts.new(Vector(p)) for p in pts])

    n_ring = len(rings[0])
    for ri in range(len(rings) - 1):
        r0, r1 = rings[ri], rings[ri + 1]
        for k in range(n_ring):
            nk = (k + 1) % n_ring
            f = bm_body.faces.new((r0[k], r1[k], r1[nk], r0[nk]))
            # Underbody floor & recessed wheel-well side panels -> carbon_trim (2); outer bodywork -> body_paint (0)
            is_wheel_recess = ri in (3, 4, 9, 10) and k in (2, 3, n_ring - 4, n_ring - 3)
            if k in (0, 1, n_ring - 2, n_ring - 1) or is_wheel_recess:
                f.material_index = 2
            else:
                f.material_index = 0

    # Cap nose (with dark lower intake grille) & Kammback tail (dark rear fascia panel)
    nose_c = bm_body.verts.new(Vector((0.0, 2.28, 0.27)))
    for k in range(n_ring):
        nk = (k + 1) % n_ring
        f = bm_body.faces.new((rings[0][nk], rings[0][k], nose_c))
        f.material_index = 2 if k in (0, 1, 2, 3, n_ring - 4, n_ring - 3, n_ring - 2, n_ring - 1) else 0

    tail_c = bm_body.verts.new(Vector((0.0, -2.23, 0.56)))
    for k in range(n_ring):
        nk = (k + 1) % n_ring
        f = bm_body.faces.new((rings[-1][k], rings[-1][nk], tail_c))
        f.material_index = 2

    bmesh.ops.recalc_face_normals(bm_body, faces=bm_body.faces)
    ensure_box_uvs(bm_body, scale=0.4)
    body_mesh = bpy.data.meshes.new("Coupe_Body_Shell")
    bm_body.to_mesh(body_mesh)
    bm_body.free()
    for m in mats:
        body_mesh.materials.append(m)
    for p in body_mesh.polygons:
        p.use_smooth = True
    body_obj = bpy.data.objects.new("Coupe_Body_Shell", body_mesh)
    bpy.context.collection.objects.link(body_obj)
    body_obj.parent = root

    sub = body_obj.modifiers.new(name="Subsurf", type="SUBSURF")
    sub.levels = 2
    sub.render_levels = 2
    bpy.context.view_layer.objects.active = body_obj
    bpy.ops.object.modifier_apply(modifier=sub.name)

    # ------------------------------------------------------------------
    # 2. Teardrop Fastback Glass Canopy + Sculpted Roof Arch (SubD level 2)
    # ------------------------------------------------------------------
    bm_cab = bmesh.new()
    cab_stations = [
        (0.96, 0.66, 0.56, 0.70, 0.75),    # Windshield base tucked into cowl
        (0.56, 0.72, 0.58, 0.75, 1.00),    # Sleek raked windshield
        (0.10, 0.73, 0.57, 0.78, 1.19),    # Roof header
        (-0.46, 0.71, 0.55, 0.80, 1.21),   # Roof apex
        (-1.02, 0.66, 0.49, 0.82, 1.11),   # Fastback rear glass
        (-1.58, 0.58, 0.40, 0.84, 0.95),   # Mid-engine carbon deck
        (-2.02, 0.48, 0.30, 0.82, 0.85),   # Rear deck merge
    ]
    cab_rings = []
    for y, wb, wt, zb, zt in cab_stations:
        pts = [
            (-wb, y, zb),
            (-wb * 0.92, y, zb + (zt - zb) * 0.55),
            (-wt, y, zt - 0.03),
            (0.0, y, zt),
            (wt, y, zt - 0.03),
            (wb * 0.92, y, zb + (zt - zb) * 0.55),
            (wb, y, zb),
        ]
        cab_rings.append([bm_cab.verts.new(Vector(p)) for p in pts])

    for ri in range(len(cab_rings) - 1):
        r0, r1 = cab_rings[ri], cab_rings[ri + 1]
        for k in range(len(r0) - 1):
            f = bm_cab.faces.new((r0[k], r0[k + 1], r1[k + 1], r1[k]))
            if 2 <= ri <= 3 and k in (2, 3):
                f.material_index = 0  # Painted roof center panel
            elif ri >= 5:
                f.material_index = 2  # Carbon mid-engine rear louvers
            else:
                f.material_index = 1  # Smoked wraparound glass
        bm_cab.faces.new((r0[-1], r0[0], r1[0], r1[-1])).material_index = 2
    bm_cab.faces.new(list(reversed(cab_rings[0]))).material_index = 1
    bm_cab.faces.new(cab_rings[-1]).material_index = 2

    bmesh.ops.recalc_face_normals(bm_cab, faces=bm_cab.faces)
    ensure_box_uvs(bm_cab, scale=0.5)
    cab_mesh = bpy.data.meshes.new("Coupe_Canopy")
    bm_cab.to_mesh(cab_mesh)
    bm_cab.free()
    for m in mats:
        cab_mesh.materials.append(m)
    for p in cab_mesh.polygons:
        p.use_smooth = True
    cab_obj = bpy.data.objects.new("Coupe_Canopy", cab_mesh)
    bpy.context.collection.objects.link(cab_obj)
    cab_obj.parent = root
    sub_c = cab_obj.modifiers.new(name="SubsurfCab", type="SUBSURF")
    sub_c.levels = 2
    sub_c.render_levels = 2
    bpy.context.view_layer.objects.active = cab_obj
    bpy.ops.object.modifier_apply(modifier=sub_c.name)

    # ------------------------------------------------------------------
    # 3. Flush Carbon Aero Kit, Recessed LED Headlights/Taillights,
    #    6-Fin Rear Diffuser, Triple Chrome Exhaust & Thin GT3 Wing
    # ------------------------------------------------------------------
    bm_aero = bmesh.new()

    # Front carbon aero splitter integrated snugly under nose chin
    add_beveled_box(bm_aero, 0.0, 1.98, 0.145, 1.66, 0.34, 0.042, 2, bevel=0.012, smooth=True)
    # Recessed lower nose intake grille crossbar
    add_beveled_box(bm_aero, 0.0, 2.08, 0.24, 1.18, 0.10, 0.11, 2, bevel=0.014, smooth=True)

    for side in (-1.0, 1.0):
        # Front splitter outer aero canards tucked tight to bumper corners
        add_beveled_box(bm_aero, side * 0.84, 1.92, 0.19, 0.030, 0.26, 0.10, 2, bevel=0.008, smooth=True)
        # Side carbon aero rocker skirts seated FLUSH along body sill (y=-0.88..+0.92)
        add_beveled_box(bm_aero, side * 0.86, 0.02, 0.145, 0.14, 1.76, 0.055, 2, bevel=0.012, smooth=True)
        # Side mid-engine carbon air-intake scoop tucked cleanly into rear haunch
        add_beveled_box(bm_aero, side * 0.90, -0.58, 0.56, 0.12, 0.44, 0.26, 2, bevel=0.018, rot_euler=(0, 0, side * -0.14), smooth=True)
        # Sleek side wing mirrors anchored cleanly to front door beltline
        add_strut(bm_aero, (side * 0.74, 0.54, 0.77), (side * 0.94, 0.48, 0.85), 0.020, 2, segs=6, cap_ends=True)
        add_beveled_box(bm_aero, side * 0.97, 0.47, 0.86, 0.15, 0.11, 0.068, 0, bevel=0.018, rot_euler=(0, 0, side * -0.16), smooth=True)

        # Swept-back angular LED headlight housings seated FLUSH on sloped front fenders!
        hl_rot = (math.radians(22), side * math.radians(-14), side * math.radians(18))
        add_beveled_box(bm_aero, side * 0.62, 1.88, 0.535, 0.30, 0.26, 0.075, 2, bevel=0.014, rot_euler=hl_rot, smooth=True)
        # Bright L-blade DRL LED accent strip seated flush along front edge of headlight bezel
        add_beveled_box(bm_aero, side * 0.62, 1.93, 0.548, 0.27, 0.065, 0.042, 4, bevel=0.008, rot_euler=hl_rot, smooth=True)
        add_beveled_box(bm_aero, side * 0.72, 1.83, 0.578, 0.050, 0.19, 0.036, 4, bevel=0.008, rot_euler=hl_rot, smooth=True)

    # Flush full-width rear LED taillight housing + crimson light blade (y=-2.17, z=0.72)
    add_beveled_box(bm_aero, 0.0, -2.165, 0.72, 1.56, 0.09, 0.13, 2, bevel=0.015, smooth=True)
    add_beveled_box(bm_aero, 0.0, -2.205, 0.725, 1.48, 0.04, 0.038, 3, bevel=0.008, smooth=True)
    for side in (-1.0, 1.0):
        add_beveled_box(bm_aero, side * 0.62, -2.20, 0.725, 0.32, 0.05, 0.078, 3, bevel=0.010, smooth=True)

    # Tucked 6-fin carbon rear aero diffuser (y=-2.02..-2.16, flush with rear bumper!)
    add_beveled_box(bm_aero, 0.0, -2.06, 0.23, 1.48, 0.28, 0.14, 2, bevel=0.014, smooth=True)
    for fx in (-0.60, -0.40, -0.22, 0.22, 0.40, 0.60):
        add_beveled_box(bm_aero, fx, -2.08, 0.21, 0.028, 0.30, 0.18, 2, bevel=0.006, smooth=True)

    # Iconic triple center polished chrome exhaust tips emerging cleanly from diffuser
    for ex in (-0.105, 0.0, 0.105):
        res_ex = bmesh.ops.create_cone(
            bm_aero,
            cap_ends=True,
            cap_tris=False,
            segments=12,
            radius1=0.044,
            radius2=0.040,
            depth=0.20,
            matrix=Matrix.Translation(Vector((ex, -2.14, 0.32)))
            @ Euler((math.radians(90), 0, 0)).to_matrix().to_4x4(),
        )
        ev = set(res_ex["verts"])
        for v in ev:
            for f in v.link_faces:
                if all(fv in ev for fv in f.verts):
                    f.material_index = 8
                    f.smooth = len(f.verts) == 4

    # Slim cambered carbon GT3 swan-neck rear wing + 12mm flat endplates
    airfoil = []
    n_af = 7
    for i in range(n_af + 1):
        t = i / n_af
        xc = 0.5 * (1.0 - math.cos(math.pi * t))
        yt = 0.13 * (0.2969 * math.sqrt(max(xc, 1e-6)) - 0.126 * xc - 0.3516 * xc**2 + 0.2843 * xc**3 - 0.1015 * xc**4)
        yc = -0.05 * math.sin(math.pi * xc)
        airfoil.append((0.135 - xc * 0.27, (yc + yt) * 0.27))
    for i in range(n_af - 1, 0, -1):
        t = i / n_af
        xc = 0.5 * (1.0 - math.cos(math.pi * t))
        yt = 0.13 * (0.2969 * math.sqrt(max(xc, 1e-6)) - 0.126 * xc - 0.3516 * xc**2 + 0.2843 * xc**3 - 0.1015 * xc**4)
        yc = -0.05 * math.sin(math.pi * xc)
        airfoil.append((0.135 - xc * 0.27, (yc - yt * 1.1) * 0.27))

    wing_rings = []
    span_slices = 12
    half_span = 0.88
    aoa = math.radians(7.0)
    ca, sa = math.cos(aoa), math.sin(aoa)
    for s in range(span_slices + 1):
        u = -1.0 + 2.0 * (s / span_slices)
        wx = u * half_span
        wy0 = -2.02 - 0.055 * (u * u)
        wz0 = 1.12 - 0.02 * (u * u)
        cscale = 1.0 - 0.10 * (u * u)
        ring = []
        for py, pz in airfoil:
            ry = (py * cscale) * ca + (pz * cscale) * sa
            rz = -(py * cscale) * sa + (pz * cscale) * ca
            ring.append(bm_aero.verts.new(Vector((wx, wy0 + ry, wz0 + rz))))
        wing_rings.append(ring)
    n_p = len(airfoil)
    for ri in range(len(wing_rings) - 1):
        r0, r1 = wing_rings[ri], wing_rings[ri + 1]
        for k in range(n_p):
            nk = (k + 1) % n_p
            f = bm_aero.faces.new((r0[k], r1[k], r1[nk], r0[nk]))
            f.material_index = 2
            f.smooth = True
    bm_aero.faces.new(wing_rings[0]).material_index = 2
    bm_aero.faces.new(list(reversed(wing_rings[-1]))).material_index = 2

    for side in (-1.0, 1.0):
        # Twin slim swan-neck carbon uprights anchored cleanly to rear deck
        add_beveled_box(bm_aero, side * 0.34, -1.91, 0.97, 0.026, 0.18, 0.28, 2, bevel=0.005, rot_euler=(math.radians(-16), 0, 0), smooth=True)
        # Razor-slim 12mm aerodynamic endplates with motorsport paint pinstripe
        add_beveled_box(bm_aero, side * (half_span + 0.006), -2.07, 1.11, 0.012, 0.34, 0.16, 2, bevel=0.003, smooth=True)
        add_beveled_box(bm_aero, side * (half_span + 0.013), -2.07, 1.175, 0.005, 0.31, 0.020, 0, bevel=0.001, smooth=True)

    # Fixed 6-piston painted brake calipers nested inside wheel knuckles
    wheel_specs = [
        ("wheel_fl", -0.84, 1.36, 0.34, 0.27),
        ("wheel_fr", 0.84, 1.36, 0.34, 0.27),
        ("wheel_rl", -0.88, -1.32, 0.36, 0.31),
        ("wheel_rr", 0.88, -1.32, 0.36, 0.31),
    ]
    for _, wx, wy, wr, _ in wheel_specs:
        side = -1.0 if wx < 0 else 1.0
        cal_y = wy - 0.13 if wy > 0 else wy + 0.13
        add_beveled_box(bm_aero, wx - side * 0.02, cal_y, wr + 0.02, 0.085, 0.10, 0.16, 7, bevel=0.016, smooth=True)

    finalize_prefab("Coupe_Aero_Details", bm_aero, mats, smooth=None, uv_scale=0.6, parent=root)

    # ------------------------------------------------------------------
    # 4. Four Separate Rotatable Wheels (`wheel_fl/fr/rl/rr`)
    #    Origin centered on each wheel axle; lowest tire contact at Z=0.0 (glTF Y=0.0)!
    # ------------------------------------------------------------------
    n_spokes = 5 + (seed % 2)

    def build_wheel_node(wname, wx, wy, radius, width):
        side = -1.0 if wx < 0 else 1.0
        bm_w = bmesh.new()
        n_rad = 20
        hw = width * 0.5
        rim_r = radius * 0.67
        profile = [
            (-hw * 0.88, rim_r),
            (-hw, rim_r + (radius - rim_r) * 0.45),
            (-hw * 0.94, radius * 0.985),
            (-hw * 0.62, radius),
            (hw * 0.62, radius),
            (hw * 0.94, radius * 0.985),
            (hw, rim_r + (radius - rim_r) * 0.45),
            (hw * 0.88, rim_r),
            (0.0, rim_r * 0.96),
        ]
        t_rings = []
        for i in range(n_rad):
            a = 2.0 * math.pi * i / n_rad
            ca_i, sa_i = math.cos(a), math.sin(a)
            t_rings.append([bm_w.verts.new(Vector((px, pr * ca_i, pr * sa_i))) for px, pr in profile])
        np_t = len(profile)
        for i in range(n_rad):
            r0 = t_rings[i]
            r1 = t_rings[(i + 1) % n_rad]
            for k in range(np_t):
                nk = (k + 1) % np_t
                f = bm_w.faces.new((r0[k], r0[nk], r1[nk], r1[k]))
                f.material_index = 5 if k in (np_t - 2, np_t - 1) else 6
                f.smooth = True

        # Concave machined outer rim barrel
        outer_x = side * (hw * 0.84)
        hub_x = side * (hw * 0.40)
        lip_prof = [
            (outer_x, rim_r * 1.01),
            (outer_x + side * 0.015, rim_r * 0.94),
            (hub_x, rim_r * 0.86),
            (hub_x, rim_r * 0.24),
        ]
        lip_rings = []
        for i in range(n_rad):
            a = 2.0 * math.pi * i / n_rad
            ca_i, sa_i = math.cos(a), math.sin(a)
            lip_rings.append([bm_w.verts.new(Vector((px, pr * ca_i, pr * sa_i))) for px, pr in lip_prof])
        for i in range(n_rad):
            r0 = lip_rings[i]
            r1 = lip_rings[(i + 1) % n_rad]
            for k in range(len(lip_prof) - 1):
                f = bm_w.faces.new((r0[k], r0[k + 1], r1[k + 1], r1[k]))
                f.material_index = 5
                f.smooth = True

        # Split Y-spokes
        for s_i in range(n_spokes):
            base_ang = 2.0 * math.pi * s_i / n_spokes
            for fork in (-0.17, 0.17):
                p_hub = Vector((hub_x + side * 0.01, math.cos(base_ang) * rim_r * 0.22, math.sin(base_ang) * rim_r * 0.22))
                p_mid = Vector((hub_x + side * 0.045, math.cos(base_ang + fork * 0.45) * rim_r * 0.56, math.sin(base_ang + fork * 0.45) * rim_r * 0.56))
                p_out = Vector((outer_x - side * 0.015, math.cos(base_ang + fork) * rim_r * 0.93, math.sin(base_ang + fork) * rim_r * 0.93))
                add_strut(bm_w, p_hub, p_mid, 0.022, 5, segs=5)
                add_strut(bm_w, p_mid, p_out, 0.018, 5, segs=5)

        # Center-lock nut + vented brake rotor
        res_hub = bmesh.ops.create_cone(
            bm_w, cap_ends=True, cap_tris=False, segments=8,
            radius1=rim_r * 0.24, radius2=rim_r * 0.18, depth=0.075,
            matrix=Matrix.Translation(Vector((hub_x + side * 0.03, 0.0, 0.0))) @ Euler((0, math.radians(90), 0)).to_matrix().to_4x4(),
        )
        for v in res_hub["verts"]:
            for f in v.link_faces:
                f.material_index = 7
                f.smooth = len(f.verts) == 4

        res_rotor = bmesh.ops.create_cone(
            bm_w, cap_ends=True, cap_tris=False, segments=14,
            radius1=rim_r * 0.78, radius2=rim_r * 0.78, depth=0.026,
            matrix=Matrix.Translation(Vector((-side * 0.01, 0.0, 0.0))) @ Euler((0, math.radians(90), 0)).to_matrix().to_4x4(),
        )
        rv = set(res_rotor["verts"])
        for v in rv:
            for f in v.link_faces:
                if all(fv in rv for fv in f.verts):
                    f.material_index = 8
                    f.smooth = len(f.verts) == 4

        return finalize_prefab(wname, bm_w, mats, smooth=None, uv_scale=1.2, parent=root, location=(wx, wy, radius))

    for wname, wx, wy, wr, ww in wheel_specs:
        build_wheel_node(wname, wx, wy, wr, ww)


# ---------------------------------------------------------------------------
# RECIPE 2: city-pack — 5 Detailed Original Urban Prefabs (< 800 KB, 10k-18k tris)
#   (`Tower_Glass_A`, `Tower_Cyber_B`, `Gantry_Truss`, `Streetlamp_Arc`, `Neon_Sign_Pylon`)
# ---------------------------------------------------------------------------
CITY_PALETTES = {
    "default": {"cyan": (0.08, 0.92, 1.0), "magenta": (1.0, 0.12, 0.65), "amber": (1.0, 0.62, 0.08), "header": "APEX NIGHTLINE // SECTOR 04"},
    "unbound-neon": {"cyan": (0.06, 0.96, 1.0), "magenta": (1.0, 0.10, 0.72), "amber": (0.82, 0.98, 0.08), "header": "MIDNIGHT LOOP // SECTOR 07"},
    "cyber-amber": {"cyan": (1.0, 0.64, 0.10), "magenta": (1.0, 0.18, 0.14), "amber": (0.16, 0.88, 1.0), "header": "BAYSIDE EXPRESS // EXIT 09"},
    "sunset-metro": {"cyan": (1.0, 0.42, 0.24), "magenta": (0.94, 0.18, 0.56), "amber": (1.0, 0.76, 0.20), "header": "HARBOR BRIDGE // STAGE 02"},
}


def make_gantry_sign_image(header_text: str, accent_rgb):
    w, h = 512, 128
    img = np.zeros((h, w, 4), dtype=np.float32)
    img[:, :, 0] = 0.02
    img[:, :, 1] = 0.08
    img[:, :, 2] = 0.12
    img[:, :, 3] = 1.0
    img[::4, :, :3] *= 0.85
    cyan = np.array([*accent_rgb, 1.0], dtype=np.float32)
    white = np.array([0.96, 0.99, 1.0, 1.0], dtype=np.float32)
    amber = np.array([1.0, 0.68, 0.10, 1.0], dtype=np.float32)
    magenta = np.array([1.0, 0.14, 0.65, 1.0], dtype=np.float32)
    draw_rect_top(img, 6, 6, w - 6, 11, cyan)
    draw_rect_top(img, 6, h - 11, w - 6, h - 6, cyan)
    draw_rect_top(img, 6, 6, 11, h - 6, cyan)
    draw_rect_top(img, w - 11, 6, w - 6, h - 6, cyan)
    draw_rect_top(img, 18, 17, 125, 22, magenta)
    draw_rect_top(img, 130, 17, w - 18, 20, np.array([0.12, 0.35, 0.45, 1.0], dtype=np.float32))
    draw_text(img, header_text[:28], 34, 34, 3, white)
    draw_text(img, "PRESSMAKE EXPRESSWAY", 74, 68, 2, amber)
    for ax in (95, 205, 315, 425):
        draw_down_arrow(img, ax, 102, 22, cyan)
    bimg = bpy.data.images.new("gantry_sign_tex", width=w, height=h, alpha=False)
    bimg.pixels.foreach_set(img.ravel())
    bimg.pack()
    return bimg


def build_city_pack(seed: int, palette: str):
    pal = CITY_PALETTES.get(palette.lower(), CITY_PALETTES["default"])
    sign_img = make_gantry_sign_image(pal["header"], pal["cyan"])

    mats = [
        make_mat("mat_concrete_dark", (0.10, 0.11, 0.13), metallic=0.06, roughness=0.78),
        make_mat("mat_steel_dark", (0.13, 0.15, 0.19), metallic=0.84, roughness=0.30),
        make_mat("mat_steel_brushed", (0.44, 0.47, 0.52), metallic=0.90, roughness=0.26),
        make_mat("mat_glass_dark", (0.03, 0.05, 0.09), metallic=0.78, roughness=0.06, coat=1.0),
        make_mat("mat_window_cool", (0.62, 0.85, 1.0), roughness=0.15, emission=(0.55, 0.84, 1.0), em_strength=3.0),
        make_mat("mat_window_warm", (1.0, 0.78, 0.45), roughness=0.15, emission=(1.0, 0.72, 0.38), em_strength=3.4),
        make_mat("mat_neon_cyan", pal["cyan"], roughness=0.10, emission=pal["cyan"], em_strength=7.5),
        make_mat("mat_neon_magenta", pal["magenta"], roughness=0.10, emission=pal["magenta"], em_strength=7.5),
        make_mat("mat_neon_amber", pal["amber"], roughness=0.12, emission=pal["amber"], em_strength=6.8),
        make_mat("mat_beacon_red", (1.0, 0.08, 0.06), roughness=0.10, emission=(1.0, 0.05, 0.04), em_strength=8.5),
        make_mat("mat_lamp_emissive", (0.96, 0.98, 1.0), roughness=0.08, emission=(0.94, 0.97, 1.0), em_strength=9.0),
        make_mat("mat_sign_gantry", (1.0, 1.0, 1.0), roughness=0.22, em_strength=2.8, image=sign_img),
    ]

    # 1. Tower_Glass_A (chamfered curtain-wall skyscraper, grounded base Z=-12m .. +68.5m)
    bm = bmesh.new()
    add_chamfer_prism(bm, -12.0, 0.2, 11.2, 11.2, 2.0, 0)
    for i in (-3, -1, 1, 3):
        off = i * 2.55
        add_box(bm, off, -11.25, -6.0, 0.65, 0.45, 12.2, 1)
        add_box(bm, off, 11.25, -6.0, 0.65, 0.45, 12.2, 1)
        add_box(bm, -11.25, off, -6.0, 0.45, 0.65, 12.2, 1)
        add_box(bm, 11.25, off, -6.0, 0.45, 0.65, 12.2, 1)
    add_chamfer_prism(bm, 0.0, 6.2, 9.4, 9.4, 1.6, 5)
    for i in (-3, -1, 1, 3):
        off = i * 2.7
        for sy in (-10.8, 10.8):
            add_box(bm, off, sy, 3.2, 0.78, 0.85, 6.4, 1)
        for sx in (-10.8, 10.8):
            add_box(bm, sx, off, 3.2, 0.85, 0.78, 6.4, 1)
    add_chamfer_prism(bm, 6.0, 6.75, 12.1, 12.1, 2.3, 1)
    add_chamfer_prism(bm, 6.18, 6.42, 12.22, 12.22, 2.32, 6)
    add_chamfer_prism(bm, 6.75, 48.0, 10.35, 10.35, 2.2, 3)
    floor_zs = [6.75 + k * 4.58 for k in range(10)]
    for f_idx, fz in enumerate(floor_zs):
        add_chamfer_prism(bm, fz - 0.35, fz + 0.35, 10.95, 10.95, 2.2, 1)
        if f_idx < len(floor_zs) - 1:
            wz = fz + 2.28
            for bay in range(-2, 3):
                h_val = (f_idx * 7 + bay * 13 + seed * 3 + 5) % 9
                if h_val < 5:
                    wm = 4 if (h_val % 2 == 0) else 5
                    bx = bay * 3.1
                    add_box(bm, bx, -10.42, wz, 2.3, 0.16, 2.75, wm)
                    add_box(bm, bx, 10.42, wz, 2.3, 0.16, 2.75, wm)
                h_val2 = (f_idx * 11 + bay * 5 + seed * 7 + 3) % 9
                if h_val2 < 5:
                    wm2 = 4 if (h_val2 % 3 != 0) else 5
                    by = bay * 3.1
                    add_box(bm, -10.42, by, wz, 0.16, 2.3, 2.75, wm2)
                    add_box(bm, 10.42, by, wz, 0.16, 2.3, 2.75, wm2)
    for bay in (-2, -1, 0, 1, 2):
        pos = bay * 3.1
        add_box(bm, pos, -10.75, 27.4, 0.34, 0.58, 41.3, 2)
        add_box(bm, pos, 10.75, 27.4, 0.34, 0.58, 41.3, 2)
        add_box(bm, -10.75, pos, 27.4, 0.58, 0.34, 41.3, 2)
        add_box(bm, 10.75, pos, 27.4, 0.58, 0.34, 41.3, 2)
    for sx in (-1, 1):
        for sy in (-1, 1):
            add_box(bm, sx * 9.55, sy * 9.55, 27.4, 1.15, 1.15, 41.5, 1, rot_euler=(0, 0, math.radians(45)))
            add_box(bm, sx * 9.95, sy * 9.95, 27.4, 0.22, 0.22, 40.0, 6, rot_euler=(0, 0, math.radians(45)))
    add_chamfer_prism(bm, 48.0, 61.5, 7.6, 7.6, 1.8, 3)
    for kz in (48.2, 52.5, 56.8, 61.2):
        add_chamfer_prism(bm, kz - 0.32, kz + 0.32, 8.15, 8.15, 1.8, 1)
    for bay in (-1, 0, 1):
        pos = bay * 3.0
        add_box(bm, pos, -7.92, 54.8, 0.30, 0.48, 13.5, 2)
        add_box(bm, pos, 7.92, 54.8, 0.30, 0.48, 13.5, 2)
        add_box(bm, -7.92, pos, 54.8, 0.48, 0.30, 13.5, 2)
        add_box(bm, 7.92, pos, 54.8, 0.48, 0.30, 13.5, 2)
    add_chamfer_prism(bm, 57.5, 60.5, 7.68, 7.68, 1.8, 4)
    add_chamfer_prism(bm, 61.5, 62.05, 8.28, 8.28, 1.85, 6)
    add_chamfer_prism(bm, 62.0, 65.4, 4.8, 4.8, 1.0, 0)
    for lz in (62.9, 63.9, 64.8):
        add_chamfer_prism(bm, lz, lz + 0.24, 5.05, 5.05, 1.0, 2)
    # Rooftop communications spire dome + twin lattice antenna masts with aviation beacons
    res_dome = bmesh.ops.create_icosphere(bm, subdivisions=4, radius=2.15, matrix=Matrix.Translation(Vector((0.0, 0.0, 65.4))) @ Matrix.Diagonal((1.0, 1.0, 0.55, 1.0)))
    for v in res_dome["verts"]:
        for f in v.link_faces:
            f.material_index = 2
            f.smooth = True
    for sx in (-2.4, 2.4):
        add_strut(bm, (sx, 0.0, 65.2), (sx, 0.0, 70.6), 0.16, 2, segs=8, cap_ends=True)
        add_strut(bm, (sx * 0.4, -1.6, 65.4), (sx, 0.0, 68.8), 0.08, 2, segs=6)
        add_strut(bm, (sx * 0.4, 1.6, 65.4), (sx, 0.0, 68.8), 0.08, 2, segs=6)
        res_b = bmesh.ops.create_icosphere(bm, subdivisions=2, radius=0.40, matrix=Matrix.Translation(Vector((sx, 0.0, 70.85))))
        for v in res_b["verts"]:
            for f in v.link_faces:
                f.material_index = 9
                f.smooth = True
    finalize_prefab("Tower_Glass_A", bm, mats, smooth=None, uv_scale=0.12)

    # 2. Tower_Cyber_B (stepped brutalist exoskeleton tower, grounded base Z=-12m .. +54.2m)
    bm = bmesh.new()
    add_box(bm, 0, 0, -4.0, 17.6, 17.6, 16.0, 0)
    for i in (-2, 0, 2):
        off = i * 3.1
        add_box(bm, off, -9.0, -3.8, 0.72, 0.55, 16.4, 1)
        add_box(bm, off, 9.0, -3.8, 0.72, 0.55, 16.4, 1)
        add_box(bm, -9.0, off, -3.8, 0.55, 0.72, 16.4, 1)
        add_box(bm, 9.0, off, -3.8, 0.55, 0.72, 16.4, 1)
    add_box(bm, 0, 0, 2.2, 16.8, 16.8, 3.6, 5)
    add_box(bm, 0, 0, 4.35, 18.6, 18.6, 0.55, 1)
    add_box(bm, 0, 0, 4.25, 18.75, 18.75, 0.18, 8)
    tiers = [(4.5, 23.0, 8.2, 8.2), (23.0, 38.0, 6.8, 6.8), (38.0, 49.5, 5.2, 5.2)]
    for t_idx, (z0, z1, hx, hy) in enumerate(tiers):
        th = z1 - z0
        zc = (z0 + z1) * 0.5
        add_box(bm, 0, 0, zc, hx * 1.92, hy * 1.92, th, 0)
        for sx in (-1, 1):
            for sy in (-1, 1):
                add_box(bm, sx * hx, sy * hy, zc, 1.35, 1.35, th + 0.6, 1)
        # Continuous full-tier architectural vertical ribs (crisper + dramatically fewer duplicate verts!)
        for r in (-2, -1, 0, 1, 2):
            rp = r * (hx * 0.36)
            add_box(bm, rp, -hy * 1.02, zc, 0.30, 0.48, th, 0)
            add_box(bm, rp, hy * 1.02, zc, 0.30, 0.48, th, 0)
            add_box(bm, -hx * 1.02, rp, zc, 0.48, 0.30, th, 0)
            add_box(bm, hx * 1.02, rp, zc, 0.48, 0.30, th, 0)
        n_floors = max(2, int(th / 3.6))
        dz = th / n_floors
        for k in range(n_floors):
            fz = z0 + k * dz
            add_box(bm, 0, 0, fz + 0.25, hx * 2.1, hy * 2.1, 0.48, 1)
            w_mat = [4, 3, 5, 4][(t_idx * 3 + k + seed) % 4]
            add_box(bm, 0, 0, fz + dz * 0.55, hx * 1.97, hy * 1.97, dz * 0.52, w_mat)
        bal_z = z0 + th * 0.55
        for side_x, side_y in [(-1, -1), (1, 1)]:
            bx, by = side_x * (hx + 0.95), side_y * (hy * 0.45)
            add_box(bm, bx, by, bal_z, 2.2, hy * 0.95, 0.38, 0)
            add_box(bm, bx + side_x * 0.95, by, bal_z + 0.72, 0.12, hy * 0.95, 0.14, 2)
            add_box(bm, bx + side_x * 0.98, by, bal_z - 0.14, 0.14, hy * 0.90, 0.14, 6 if t_idx % 2 == 0 else 7)
        add_strut(bm, (-hx, -hy - 0.25, z1 - 3.6), (hx, -hy - 0.25, z1 - 0.4), 0.18, 2, segs=6)
        add_strut(bm, (hx, -hy - 0.25, z1 - 3.6), (-hx, -hy - 0.25, z1 - 0.4), 0.18, 2, segs=6)
    add_box(bm, 0, 0, 49.6, 11.0, 11.0, 0.45, 7)
    add_box(bm, -2.0, -1.2, 50.9, 3.6, 2.8, 2.4, 1)
    add_box(bm, 2.2, 1.5, 50.6, 2.8, 3.2, 1.8, 0)
    # Rooftop communications radome + tall lattice relay tower
    res_rad = bmesh.ops.create_icosphere(bm, subdivisions=3, radius=1.55, matrix=Matrix.Translation(Vector((-2.0, 2.2, 50.8))))
    for v in res_rad["verts"]:
        for f in v.link_faces:
            f.material_index = 2
            f.smooth = True
    add_strut(bm, (2.2, 1.5, 51.5), (2.2, 1.5, 56.4), 0.16, 2, segs=8, cap_ends=True)
    res_top = bmesh.ops.create_icosphere(bm, subdivisions=2, radius=0.35, matrix=Matrix.Translation(Vector((2.2, 1.5, 56.6))))
    for v in res_top["verts"]:
        for f in v.link_faces:
            f.material_index = 9
            f.smooth = True

    def add_vertical_sign(sx, sy, z_bot, z_top, orient_x, frame_mat, glyph_mat, acc_mat):
        zc, zh = (z_bot + z_top) * 0.5, z_top - z_bot
        for bz in (z_bot + 2.0, zc, z_top - 2.0):
            if orient_x:
                add_strut(bm, (sx - 1.5, sy, bz), (sx, sy, bz), 0.14, 2, segs=5)
            else:
                add_strut(bm, (sx, sy + 1.5, bz), (sx, sy, bz), 0.14, 2, segs=5)
        w_x, w_y = (0.45, 2.2) if orient_x else (2.2, 0.45)
        add_box(bm, sx, sy, zc, w_x, w_y, zh, 1)
        glyph_defs = [
            [(0.0, 0.6, 1.35, 0.22), (0.0, 0.0, 0.24, 1.4), (-0.42, -0.35, 0.22, 0.75), (0.42, -0.35, 0.22, 0.75)],
            [(-0.48, 0.0, 0.22, 1.45), (0.48, 0.0, 0.22, 1.45), (0.0, 0.62, 1.18, 0.22), (0.0, -0.62, 1.18, 0.22)],
            [(0.0, 0.62, 1.40, 0.22), (-0.45, 0.12, 0.22, 0.95), (0.45, 0.0, 0.22, 1.35), (0.0, -0.58, 1.25, 0.22)],
            [(0.0, 0.55, 1.30, 0.22), (0.0, -0.62, 1.45, 0.22), (0.0, 0.0, 0.24, 1.45)],
        ]
        if orient_x:
            add_box(bm, sx, sy - 1.15, zc, 0.56, 0.18, zh + 0.3, frame_mat)
            add_box(bm, sx, sy + 1.15, zc, 0.56, 0.18, zh + 0.3, frame_mat)
            add_box(bm, sx, sy, z_top + 0.1, 0.56, 2.45, 0.18, frame_mat)
            add_box(bm, sx, sy, z_bot - 0.1, 0.56, 2.45, 0.18, frame_mat)
            for k, strokes in enumerate(glyph_defs):
                gz = z_bot + 2.5 + k * ((zh - 5.0) / 3.0)
                gm = acc_mat if k == 2 else glyph_mat
                for du, dv, sw, sh in strokes:
                    add_box(bm, sx, sy + du, gz + dv, 0.68, sw, sh, gm)
        else:
            add_box(bm, sx - 1.15, sy, zc, 0.18, 0.56, zh + 0.3, frame_mat)
            add_box(bm, sx + 1.15, sy, zc, 0.18, 0.56, zh + 0.3, frame_mat)
            add_box(bm, sx, sy, z_top + 0.1, 2.45, 0.56, 0.18, frame_mat)
            add_box(bm, sx, sy, z_bot - 0.1, 2.45, 0.56, 0.18, frame_mat)
            for k, strokes in enumerate(glyph_defs):
                gz = z_bot + 2.5 + k * ((zh - 5.0) / 3.0)
                gm = acc_mat if k == 1 else glyph_mat
                for du, dv, sw, sh in strokes:
                    add_box(bm, sx + du, sy, gz + dv, sw, 0.68, sh, gm)

    add_vertical_sign(5.2, -9.8, 9.0, 29.0, False, 6, 7, 8)
    add_vertical_sign(9.8, -3.5, 14.0, 34.0, True, 7, 6, 8)
    finalize_prefab("Tower_Cyber_B", bm, mats, smooth=None, uv_scale=0.12)

    # 3. Gantry_Truss (open-lattice Warren truss expressway gantry with UV signboard)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    span_x = 11.4
    for sx in (-span_x, span_x):
        add_box(bm, sx, 0.0, -1.1, 1.75, 1.85, 5.8, 0)
        add_box(bm, sx, 0.0, 1.85, 1.55, 1.65, 0.35, 1)
        add_box(bm, sx, 0.0, 0.75, 1.82, 1.92, 0.24, 8)
        add_box(bm, sx, 0.0, 1.25, 1.82, 1.92, 0.20, 8)
        dx, dy = 0.46, 0.52
        corners = [(sx - dx, -dy), (sx + dx, -dy), (sx + dx, dy), (sx - dx, dy)]
        for cx, cy in corners:
            add_strut(bm, (cx, cy, 1.9), (cx, cy, 10.5), 0.11, 2, segs=6)
        z_steps = [2.0 + k * 1.68 for k in range(6)]
        for k in range(len(z_steps) - 1):
            za, zb = z_steps[k], z_steps[k + 1]
            for ci in range(4):
                c0, c1 = corners[ci], corners[(ci + 1) % 4]
                add_strut(bm, (c0[0], c0[1], za), (c1[0], c1[1], za), 0.065, 2, segs=5)
                if (k + ci) % 2 == 0:
                    add_strut(bm, (c0[0], c0[1], za), (c1[0], c1[1], zb), 0.06, 2, segs=5)
                else:
                    add_strut(bm, (c1[0], c1[1], za), (c0[0], c0[1], zb), 0.06, 2, segs=5)
    z_lo, z_hi, y_f, y_b = 8.45, 10.35, -0.55, 0.55
    truss_chords = [(y_f, z_lo), (y_b, z_lo), (y_b, z_hi), (y_f, z_hi)]
    for cy, cz in truss_chords:
        add_strut(bm, (-span_x - 0.65, cy, cz), (span_x + 0.65, cy, cz), 0.115, 2, segs=6)
    n_bays = 13
    x_nodes = [-span_x + (2.0 * span_x * i / n_bays) for i in range(n_bays + 1)]
    for i in range(n_bays):
        xa, xb = x_nodes[i], x_nodes[i + 1]
        for ci in range(4):
            p0, p1 = truss_chords[ci], truss_chords[(ci + 1) % 4]
            add_strut(bm, (xa, p0[0], p0[1]), (xa, p1[0], p1[1]), 0.065, 2, segs=5)
            if (i + ci) % 2 == 0:
                add_strut(bm, (xa, p0[0], p0[1]), (xb, p1[0], p1[1]), 0.058, 2, segs=5)
            else:
                add_strut(bm, (xb, p0[0], p0[1]), (xa, p1[0], p1[1]), 0.058, 2, segs=5)
    add_box(bm, 0.0, -0.78, 9.40, 12.2, 0.34, 3.05, 1)
    add_box(bm, 0.0, -0.96, 10.95, 12.3, 0.14, 0.14, 6)
    add_box(bm, 0.0, -0.96, 7.85, 12.3, 0.14, 0.14, 6)
    add_uv_panel(bm, uv_layer, (-5.95, -0.97, 7.95), (5.95, -0.97, 7.95), (5.95, -0.97, 10.85), (-5.95, -0.97, 10.85), 11)
    add_box(bm, 0.0, 0.76, 9.40, 12.2, 0.28, 3.05, 1)
    add_uv_panel(bm, uv_layer, (5.95, 0.92, 7.95), (-5.95, 0.92, 7.95), (-5.95, 0.92, 10.85), (5.95, 0.92, 10.85), 11)
    for lx, mat_sig in [(-6.2, 6), (-2.1, 6), (2.1, 6), (6.2, 8)]:
        add_strut(bm, (lx, -0.3, 8.45), (lx, -0.3, 7.55), 0.06, 2, segs=5)
        add_box(bm, lx, -0.3, 7.22, 0.95, 0.58, 0.62, 1)
        add_box(bm, lx, -0.60, 7.22, 0.72, 0.08, 0.36, mat_sig)
        add_box(bm, lx, 0.00, 7.22, 0.72, 0.08, 0.36, mat_sig)
    finalize_prefab("Gantry_Truss", bm, mats, smooth=None, uv_scale=0.25)

    # 4. Streetlamp_Arc (smooth curved tapered cantilevered arc mast + LED luminaire)
    bm = bmesh.new()
    add_chamfer_prism(bm, -3.0, 0.90, 0.44, 0.44, 0.14, 0)
    add_chamfer_prism(bm, 0.90, 1.18, 0.34, 0.34, 0.10, 1)
    spine = []
    n_seg = 16
    for i in range(n_seg + 1):
        t = i / n_seg
        if t < 0.62:
            u = t / 0.62
            x, z = 0.28 * (u ** 2.2), 1.10 + u * 6.55
        else:
            u = (t - 0.62) / 0.38
            ang = u * math.radians(82)
            x, z = 0.28 + 3.15 * (1.0 - math.cos(ang)), 7.65 + 1.85 * math.sin(ang)
        spine.append((Vector((x, 0.0, z)), 0.20 * (1.0 - 0.52 * t)))
    rings = []
    n_sides = 8
    for idx, (pt, rad) in enumerate(spine):
        tang = (spine[1][0] - pt) if idx == 0 else (pt - spine[idx - 1][0]) if idx == len(spine) - 1 else (spine[idx + 1][0] - spine[idx - 1][0])
        tang.normalize()
        side_y = Vector((0, 1, 0))
        norm_xz = side_y.cross(tang).normalized()
        ring = []
        for k in range(n_sides):
            a = 2.0 * math.pi * k / n_sides + math.pi / 8.0
            ring.append(bm.verts.new(pt + norm_xz * (rad * 1.15 * math.cos(a)) + side_y * (rad * 0.85 * math.sin(a))))
        rings.append(ring)
    for ri in range(len(rings) - 1):
        r0, r1 = rings[ri], rings[ri + 1]
        for k in range(n_sides):
            nk = (k + 1) % n_sides
            f = bm.faces.new((r0[k], r0[nk], r1[nk], r1[k]))
            f.material_index = 1
            f.smooth = True
    bm.faces.new(list(reversed(rings[0]))).material_index = 1
    bm.faces.new(rings[-1]).material_index = 1
    add_box(bm, 0.14, 0.0, 3.4, 0.12, 0.26, 2.6, 6, rot_euler=(0, math.radians(-3), 0))
    head_pos = spine[-1][0] + Vector((0.36, 0.0, -0.05))
    add_box(bm, head_pos.x, 0.0, head_pos.z + 0.09, 1.38, 0.56, 0.18, 1, rot_euler=(0, math.radians(6), 0))
    add_box(bm, head_pos.x - 0.08, 0.0, head_pos.z + 0.21, 1.05, 0.42, 0.10, 2, rot_euler=(0, math.radians(6), 0))
    add_box(bm, head_pos.x + 0.04, 0.0, head_pos.z - 0.02, 1.10, 0.42, 0.08, 10, rot_euler=(0, math.radians(6), 0))
    finalize_prefab("Streetlamp_Arc", bm, mats, smooth=None, uv_scale=0.5)

    # 5. Neon_Sign_Pylon (freestanding open lattice pylon + cyber directional blade)
    bm = bmesh.new()
    add_chamfer_prism(bm, -3.0, 1.05, 0.85, 0.85, 0.22, 0)
    for cz in (0.28, 0.62, 0.92):
        add_box(bm, 0.0, 0.0, cz, 1.76, 1.76, 0.14, 8 if cz != 0.62 else 1)
    dx, dy = 0.36, 0.36
    corners = [(-dx, -dy), (dx, -dy), (dx, dy), (-dx, dy)]
    for cx, cy in corners:
        add_strut(bm, (cx, cy, 1.0), (cx, cy, 7.7), 0.075, 2, segs=6)
    z_lvls = [1.1 + k * 1.1 for k in range(7)]
    for k in range(len(z_lvls) - 1):
        za, zb = z_lvls[k], z_lvls[k + 1]
        for ci in range(4):
            c0, c1 = corners[ci], corners[(ci + 1) % 4]
            add_strut(bm, (c0[0], c0[1], za), (c1[0], c1[1], za), 0.045, 2, segs=5)
            add_strut(bm, (c0[0], c0[1], za), (c1[0], c1[1], zb), 0.042, 2, segs=5)
    sx = 1.08
    add_strut(bm, (0.36, 0.0, 3.0), (sx - 0.5, 0.0, 3.0), 0.07, 2, segs=5)
    add_strut(bm, (0.36, 0.0, 6.2), (sx - 0.5, 0.0, 6.2), 0.07, 2, segs=5)
    add_box(bm, sx, 0.0, 4.65, 1.55, 0.30, 4.55, 1)
    add_box(bm, sx, 0.0, 6.95, 1.68, 0.38, 0.14, 6)
    add_box(bm, sx, 0.0, 2.35, 1.68, 0.38, 0.14, 6)
    add_box(bm, sx - 0.78, 0.0, 4.65, 0.14, 0.38, 4.65, 6)
    add_box(bm, sx + 0.78, 0.0, 4.65, 0.14, 0.38, 4.65, 6)
    for cz in (3.3, 4.3, 5.3):
        add_box(bm, sx - 0.18, 0.0, cz + 0.16, 0.58, 0.44, 0.14, 7, rot_euler=(0, math.radians(-30), 0))
        add_box(bm, sx - 0.18, 0.0, cz - 0.16, 0.58, 0.44, 0.14, 7, rot_euler=(0, math.radians(30), 0))
    add_box(bm, sx + 0.26, 0.0, 6.20, 0.80, 0.44, 0.18, 8)
    add_box(bm, sx + 0.05, 0.0, 5.80, 0.18, 0.44, 0.75, 6)
    add_box(bm, -0.95, 0.0, 6.15, 1.45, 0.28, 0.92, 1)
    add_box(bm, -0.95, 0.0, 6.15, 1.25, 0.36, 0.18, 8)
    add_box(bm, -0.95, 0.0, 6.45, 1.38, 0.34, 0.12, 6)
    add_box(bm, -0.95, 0.0, 5.85, 1.38, 0.34, 0.12, 6)
    for bx in (-0.30, 0.30):
        res = bmesh.ops.create_icosphere(bm, subdivisions=1, radius=0.16, matrix=Matrix.Translation(Vector((bx, 0.0, 7.82))))
        for v in res["verts"]:
            for f in v.link_faces:
                f.material_index = 9 if bx < 0 else 6
                f.smooth = True
    finalize_prefab("Neon_Sign_Pylon", bm, mats, smooth=None, uv_scale=0.4)


# ---------------------------------------------------------------------------
# RECIPE 3: coastal-pack — 5 Stylized Mediterranean Prefabs (< 700 KB, 8k-14k tris)
#   (`Cliff_Voussoir_Arch`, `Mediterranean_Villa`, `Pine_Cluster_A`,
#    `Cypress_Tall_B`, `Coastal_Gantry_Arch`)
# ---------------------------------------------------------------------------
COASTAL_PALETTES = {
    "default": {
        "limestone": (0.87, 0.76, 0.61),
        "ochre": (0.78, 0.54, 0.35),
        "terracotta": (0.80, 0.30, 0.17),
        "shutter": (0.16, 0.46, 0.72),
        "blossom": (0.90, 0.19, 0.48),
        "banner": "COSTA DORADA // STAGE 01",
    },
    "golden-coast": {
        "limestone": (0.89, 0.78, 0.63),
        "ochre": (0.80, 0.56, 0.34),
        "terracotta": (0.82, 0.32, 0.16),
        "shutter": (0.14, 0.48, 0.70),
        "blossom": (0.92, 0.20, 0.50),
        "banner": "COSTA DORADA // STAGE 01",
    },
    "amalfi-azure": {
        "limestone": (0.90, 0.85, 0.76),
        "ochre": (0.82, 0.66, 0.46),
        "terracotta": (0.76, 0.34, 0.22),
        "shutter": (0.10, 0.56, 0.80),
        "blossom": (0.95, 0.32, 0.42),
        "banner": "AMALFI CLIFF // STAGE 02",
    },
    "sunset-ochre": {
        "limestone": (0.84, 0.68, 0.52),
        "ochre": (0.76, 0.44, 0.28),
        "terracotta": (0.78, 0.26, 0.16),
        "shutter": (0.18, 0.38, 0.58),
        "blossom": (0.96, 0.42, 0.26),
        "banner": "SOLARIS PASS // STAGE 03",
    },
}


def make_coastal_banner_image(banner_text: str):
    w, h = 512, 128
    img = np.zeros((h, w, 4), dtype=np.float32)
    cream = np.array([0.97, 0.93, 0.85, 1.0], dtype=np.float32)
    coral = np.array([0.88, 0.20, 0.14, 1.0], dtype=np.float32)
    navy = np.array([0.11, 0.16, 0.28, 1.0], dtype=np.float32)
    gold = np.array([0.94, 0.66, 0.18, 1.0], dtype=np.float32)
    teal = np.array([0.12, 0.56, 0.62, 1.0], dtype=np.float32)
    img[:, :, :] = cream
    draw_rect_top(img, 0, 0, w, 13, coral)
    draw_rect_top(img, 0, 13, w, 19, gold)
    draw_rect_top(img, 0, h - 19, w, h - 13, teal)
    draw_rect_top(img, 0, h - 13, w, h, navy)
    for r in range(6):
        for c in range(2):
            col = navy if (r + c) % 2 == 0 else coral
            draw_rect_top(img, 9 + c * 11, 27 + r * 12, 19 + c * 11, 38 + r * 12, col)
            draw_rect_top(img, w - 31 + c * 11, 27 + r * 12, w - 21 + c * 11, 38 + r * 12, col)
    draw_text(img, banner_text[:25], 44, 38, 3, navy)
    draw_text(img, "MEDITERRANEAN COASTAL RALLY", 68, 76, 2, coral)
    bimg = bpy.data.images.new("coastal_banner_tex", width=w, height=h, alpha=False)
    bimg.pixels.foreach_set(img.ravel())
    bimg.pack()
    return bimg


def build_voussoir_arch_bmesh(bm, seed: int, grounded_zero: bool = False):
    """Sculpted 15-stone Mediterranean limestone voussoir arch with cornice piers, crags & bougainvillea."""
    rng = random.Random(seed + 71)
    span_r = 9.2
    spring_z = 3.4
    depth = 7.6
    pier_bot_z = 0.0 if grounded_zero else -6.0

    for side in (-1.0, 1.0):
        px = side * (span_r + 1.05)
        pier_h = spring_z - pier_bot_z
        add_beveled_box(bm, px, 0.0, pier_bot_z + pier_h * 0.5, 3.2, depth + 0.5, pier_h, 5, bevel=0.14, smooth=True)
        add_beveled_box(bm, px, 0.0, pier_bot_z + 0.55, 3.65, depth + 0.95, 1.1, 6, bevel=0.10, smooth=True)
        add_beveled_box(bm, px, 0.0, spring_z + 0.16, 3.75, depth + 1.10, 0.68, 6, bevel=0.09, smooth=True)

    num_v = 15
    for i in range(num_v):
        t = (i + 0.5) / num_v
        theta = t * math.pi
        cx = math.cos(theta) * (span_r + 0.55)
        cz = spring_z + math.sin(theta) * (span_r * 0.78 + 0.50)
        is_key = i == num_v // 2
        w = 2.05 if is_key else 1.72
        h = 2.45 if is_key else 2.05
        d = depth + (1.05 if is_key else 0.40 + (i % 2) * 0.25)
        mat_i = 5 if i % 2 == 0 else 6
        add_beveled_box(
            bm, cx, 0.0, cz, w, d, h, mat_i, bevel=0.09,
            rot_euler=(0.0, -(theta - math.pi * 0.5), 0.0), smooth=True,
        )

    crags = [
        (-12.6, -0.3, 4.2 if not grounded_zero else 5.2, 4.2, 4.8, 5.2, 7, 1.2),
        (-10.8, 0.4, 10.8, 4.4, 4.4, 4.0, 5, 2.5),
        (-6.0, -0.3, 13.0, 4.4, 4.1, 3.0, 5, 3.8),
        (-0.8, 0.2, 13.6, 4.2, 3.9, 2.5, 6, 4.9),
        (4.8, -0.2, 12.8, 4.0, 3.9, 2.8, 5, 6.1),
        (11.4, 0.2, 8.8, 3.8, 4.2, 4.4, 6, 7.4),
        (12.2, -0.3, 2.8 if not grounded_zero else 4.0, 4.0, 4.5, 4.0, 7, 8.6),
    ]
    for cx, cy, cz, rx, ry, rz, mi, sd in crags:
        add_craggy_limestone_mass(bm, (cx, cy, cz), rx, ry, rz, mi, seed=sd + seed * 0.37, subdiv=2)

    garlands = [
        (-7.2, -3.5, 11.4, 6, 2.0),
        (-1.8, -3.7, 12.8, 6, 1.8),
        (6.0, -3.5, 11.6, 6, 1.9),
        (-3.2, 3.6, 12.4, 5, 2.0),
        (3.8, 3.6, 12.0, 5, 1.9),
    ]
    for gcx, gcy, gcz, cnt, spr_x in garlands:
        for k in range(cnt):
            frac = k / max(1, cnt - 1) - 0.5
            is_blossom = rng.random() < 0.42
            rad = rng.uniform(0.55, 0.85) if is_blossom else rng.uniform(0.85, 1.25)
            add_stylized_canopy_cushion(
                bm,
                (
                    gcx + frac * spr_x * 2.0 + rng.uniform(-0.35, 0.35),
                    gcy + rng.uniform(-0.4, 0.4),
                    gcz - abs(frac) * 1.1 + rng.uniform(-0.25, 0.35),
                ),
                rad * 1.2, rad * 0.9, rad * 0.65,
                18 if is_blossom else 8,
                seed=rng.uniform(0.0, 9.0), flat_bottom=0.45, subdiv=2,
            )


def make_coastal_materials(pal, banner_img=None):
    return [
        make_mat("mat_bark_warm", (0.34, 0.20, 0.12), roughness=0.86),
        make_mat("mat_foliage_pine_light", (0.28, 0.50, 0.22), roughness=0.66),
        make_mat("mat_foliage_pine_deep", (0.14, 0.32, 0.17), roughness=0.72),
        make_mat("mat_foliage_cypress_mid", (0.18, 0.40, 0.21), roughness=0.68),
        make_mat("mat_foliage_cypress_deep", (0.09, 0.23, 0.15), roughness=0.74),
        make_mat("mat_limestone_warm", pal["limestone"], roughness=0.82),
        make_mat("mat_limestone_ochre", pal["ochre"], roughness=0.85),
        make_mat("mat_limestone_shadow", (0.54, 0.39, 0.29), roughness=0.88),
        make_mat("mat_coastal_grass", (0.44, 0.54, 0.24), roughness=0.78),
        make_mat("mat_stucco_cream", (0.95, 0.91, 0.84), roughness=0.72),
        make_mat("mat_terracotta_roof", pal["terracotta"], roughness=0.66),
        make_mat("mat_stone_terrace", (0.76, 0.66, 0.54), roughness=0.86),
        make_mat("mat_shutter_blue", pal["shutter"], roughness=0.55),
        make_mat("mat_villa_window", (0.96, 0.74, 0.38), roughness=0.16, emission=(0.95, 0.70, 0.30), em_strength=1.4),
        make_mat("mat_rally_red", (0.88, 0.15, 0.11), roughness=0.42),
        make_mat("mat_rally_white", (0.96, 0.94, 0.88), roughness=0.45),
        make_mat("mat_rally_steel", (0.28, 0.31, 0.36), metallic=0.72, roughness=0.38),
        make_mat("mat_coastal_banner", (1.0, 1.0, 1.0), roughness=0.38, em_strength=0.35, image=banner_img),
        make_mat("mat_bougainvillea", pal["blossom"], roughness=0.62),
    ]


def build_coastal_pack(seed: int, palette: str):
    pal = COASTAL_PALETTES.get(palette.lower(), COASTAL_PALETTES["default"])
    banner_img = make_coastal_banner_image(pal["banner"])
    mats = make_coastal_materials(pal, banner_img=banner_img)

    # 1. Cliff_Voussoir_Arch
    bm = bmesh.new()
    build_voussoir_arch_bmesh(bm, seed=seed, grounded_zero=False)
    finalize_prefab("Cliff_Voussoir_Arch", bm, mats, smooth=None, uv_scale=0.18)

    # 2. Mediterranean_Villa (beveled primary silhouettes + crisp trim -> compact vertex budget!)
    bm = bmesh.new()
    add_beveled_box(bm, 0.0, 0.0, -2.1, 12.6, 10.2, 7.8, 11, bevel=0.14, smooth=True)
    add_beveled_box(bm, 0.0, -4.85, 2.25, 12.6, 0.55, 0.95, 11, bevel=0.06, smooth=True)
    add_beveled_box(bm, -6.05, 0.0, 2.25, 0.55, 10.2, 0.95, 11, bevel=0.06, smooth=True)
    add_beveled_box(bm, 6.05, 0.0, 2.25, 0.55, 10.2, 0.95, 11, bevel=0.06, smooth=True)
    for st in range(4):
        add_box(bm, -4.2, -5.2 - st * 0.48, 1.45 - st * 0.34, 2.2, 0.55, 0.35, 11)
    add_beveled_box(bm, -1.2, 0.4, 4.8, 6.8, 6.0, 6.0, 9, bevel=0.12, smooth=True)
    add_beveled_box(bm, 3.6, 0.7, 5.5, 3.8, 5.0, 7.4, 9, bevel=0.12, smooth=True)

    def add_pitched_roof(cx, cy, z_eave, wx, wy, h_ridge, mat_tile, mat_wood):
        hw, hd = wx * 0.5, wy * 0.5
        slope_len = math.hypot(hd, h_ridge)
        ang = math.atan2(h_ridge, hd)
        for side in (-1.0, 1.0):
            ry = cy + side * (hd * 0.5)
            rz = z_eave + h_ridge * 0.5
            add_beveled_box(bm, cx, ry, rz, wx + 0.1, slope_len + 0.28, 0.24, mat_tile, bevel=0.04, rot_euler=(-side * ang, 0, 0), smooth=True)
            n_ribs = max(4, int(wx / 0.85))
            for ri in range(n_ribs):
                rx = cx - hw + 0.38 + ri * (wx / n_ribs)
                add_box(bm, rx, ry, rz + 0.14, 0.18, slope_len + 0.18, 0.11, mat_tile, rot_euler=(-side * ang, 0, 0))
                add_box(bm, rx, cy + side * (hd - 0.35), z_eave - 0.10, 0.14, 0.85, 0.15, mat_wood)
        add_beveled_box(bm, cx, cy, z_eave + h_ridge + 0.12, wx + 0.15, 0.36, 0.26, mat_tile, bevel=0.07, smooth=True)
        for sx in (-1.0, 1.0):
            gx = cx + sx * (hw - 0.45)
            v0 = bm.verts.new(Vector((gx, cy - hd + 0.45, z_eave - 0.05)))
            v1 = bm.verts.new(Vector((gx, cy + hd - 0.45, z_eave - 0.05)))
            v2 = bm.verts.new(Vector((gx, cy, z_eave + h_ridge)))
            bm.faces.new((v0, v1, v2) if sx > 0 else (v1, v0, v2)).material_index = 9

    add_pitched_roof(-1.2, 0.4, 7.75, 7.9, 7.2, 1.65, 10, 0)
    add_pitched_roof(3.6, 0.7, 9.15, 4.8, 6.2, 1.35, 10, 0)
    add_beveled_box(bm, -3.4, 2.2, 9.2, 0.85, 0.85, 1.9, 9, bevel=0.05, smooth=True)
    add_beveled_box(bm, -3.4, 2.2, 10.25, 1.05, 1.05, 0.22, 10, bevel=0.04, smooth=True)

    def add_window(wx, wy, wz, w_w, w_h, with_shutters=True):
        add_box(bm, wx, wy, wz, w_w, 0.24, w_h, 13)
        add_box(bm, wx, wy - 0.18, wz - w_h * 0.54, w_w + 0.36, 0.38, 0.18, 11)
        add_box(bm, wx, wy - 0.10, wz + w_h * 0.54, w_w + 0.26, 0.28, 0.26, 11)
        if with_shutters:
            for s in (-1.0, 1.0):
                add_box(bm, wx + s * (w_w * 0.74), wy - 0.14, wz, w_w * 0.44, 0.12, w_h + 0.06, 12)

    add_window(-3.1, -2.58, 3.3, 1.05, 1.55)
    add_window(-1.2, -2.58, 3.1, 1.35, 2.20, with_shutters=False)
    add_window(0.7, -2.58, 3.3, 1.05, 1.55)
    add_window(-3.1, -2.58, 6.1, 1.05, 1.55)
    add_window(-1.2, -2.58, 6.1, 1.15, 1.65)
    add_window(0.7, -2.58, 6.1, 1.05, 1.55)
    add_window(3.6, -1.78, 3.5, 1.15, 1.70)
    add_window(3.6, -1.78, 7.1, 1.25, 1.80)
    add_beveled_box(bm, 3.6, -2.25, 6.05, 1.95, 0.90, 0.22, 11, bevel=0.04, smooth=True)
    add_box(bm, 3.6, -2.64, 6.55, 1.90, 0.08, 0.08, 0)
    for bx in (2.75, 3.18, 3.60, 4.02, 4.45):
        add_strut(bm, (bx, -2.64, 6.15), (bx, -2.64, 6.58), 0.03, 0, segs=5)
    for px in (-4.4, -2.2, 0.0):
        add_strut(bm, (px, -4.45, 1.8), (px, -4.45, 4.55), 0.12, 0, segs=6)
    add_box(bm, -2.2, -4.45, 4.62, 4.9, 0.24, 0.22, 0)
    for py_r in range(5):
        add_box(bm, -4.2 + py_r * 1.0, -3.55, 4.78, 0.14, 2.35, 0.16, 0)
    finalize_prefab("Mediterranean_Villa", bm, mats, smooth=None, uv_scale=0.22)

    # 3. Pine_Cluster_A (hero umbrella pine + companion leaning pine, roots to -2.2m!)
    bm = bmesh.new()
    hero_trunk = [(-0.55, -0.25, -2.2), (-0.48, -0.18, 0.0), (-0.35, -0.05, 1.9), (-0.12, 0.15, 3.8), (0.18, 0.25, 5.6), (0.35, 0.18, 7.1)]
    add_organic_tube(bm, hero_trunk, [0.58, 0.46, 0.36, 0.30, 0.25, 0.20], 0, segs=8)
    for pts, rads in [
        ([(0.16, 0.24, 5.5), (-0.85, 0.65, 6.7), (-1.75, 0.95, 7.6)], [0.20, 0.14, 0.09]),
        ([(0.22, 0.22, 5.8), (1.35, 0.45, 7.0), (2.25, 0.55, 7.9)], [0.19, 0.13, 0.09]),
        ([(0.26, 0.20, 6.1), (0.35, -1.10, 7.2), (0.45, -1.95, 8.0)], [0.18, 0.13, 0.09]),
    ]:
        add_organic_tube(bm, pts, rads, 0, segs=6)
    s_off = seed * 0.7
    add_stylized_canopy_cushion(bm, (0.20, 0.15, 8.95), 3.35, 2.95, 1.55, 1, seed=0.4 + s_off, flat_bottom=0.38, subdiv=2)
    add_stylized_canopy_cushion(bm, (-1.85, 0.90, 8.15), 2.35, 2.05, 1.20, 2, seed=1.9 + s_off, flat_bottom=0.42, subdiv=2)
    add_stylized_canopy_cushion(bm, (2.30, 0.50, 8.45), 2.25, 1.95, 1.15, 1, seed=3.1 + s_off, flat_bottom=0.40, subdiv=2)
    add_stylized_canopy_cushion(bm, (0.45, -1.85, 8.30), 2.15, 1.85, 1.15, 2, seed=4.7 + s_off, flat_bottom=0.40, subdiv=2)
    add_stylized_canopy_cushion(bm, (-0.30, 0.55, 9.85), 2.10, 1.85, 0.95, 1, seed=2.2 + s_off, flat_bottom=0.35, subdiv=2)
    comp_trunk = [(1.65, -0.85, -2.2), (1.75, -0.80, 0.0), (2.05, -0.72, 1.8), (2.45, -0.60, 3.6), (2.85, -0.45, 5.1)]
    add_organic_tube(bm, comp_trunk, [0.40, 0.31, 0.25, 0.20, 0.14], 0, segs=7)
    add_stylized_canopy_cushion(bm, (2.95, -0.50, 6.05), 2.15, 1.95, 1.08, 2, seed=5.5 + s_off, flat_bottom=0.40, subdiv=2)
    add_stylized_canopy_cushion(bm, (3.65, -1.05, 5.55), 1.55, 1.45, 0.85, 1, seed=6.8 + s_off, flat_bottom=0.42, subdiv=2)
    finalize_prefab("Pine_Cluster_A", bm, mats, smooth=True, uv_scale=0.35)

    # 4. Cypress_Tall_B (windswept Mediterranean cypress, lush subdiv=2 cushions, roots to -2.2m!)
    bm = bmesh.new()
    trunk = [(0.0, 0.0, -2.2), (0.02, 0.0, 0.0), (0.08, 0.04, 1.8), (0.16, 0.08, 3.6), (0.28, 0.10, 6.0)]
    add_organic_tube(bm, trunk, [0.34, 0.26, 0.20, 0.15, 0.10], 0, segs=7)
    for cx, cy, cz, rx, ry, rz, m_idx, sd in [
        (0.10, 0.05, 2.75, 1.38, 1.32, 1.45, 4, 0.3),
        (0.15, 0.06, 4.05, 1.52, 1.45, 1.60, 3, 1.4),
        (0.20, 0.08, 5.45, 1.46, 1.40, 1.65, 4, 2.6),
        (0.26, 0.10, 6.85, 1.32, 1.25, 1.60, 3, 3.9),
        (0.34, 0.12, 8.20, 1.12, 1.08, 1.55, 4, 5.1),
        (0.45, 0.15, 9.45, 0.90, 0.86, 1.45, 3, 6.2),
        (0.58, 0.18, 10.60, 0.66, 0.62, 1.30, 4, 7.4),
        (0.76, 0.22, 11.65, 0.40, 0.38, 1.15, 3, 8.5),
    ]:
        add_stylized_canopy_cushion(bm, (cx, cy, cz), rx, ry, rz, m_idx, seed=sd + s_off, flat_bottom=0.72, subdiv=2)
    finalize_prefab("Cypress_Tall_B", bm, mats, smooth=True, uv_scale=0.35)

    # 5. Coastal_Gantry_Arch (vintage European coastal highway rally gantry)
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    span_x = 7.9
    for sx in (-span_x, span_x):
        add_beveled_box(bm, sx, 0.0, 0.65, 1.75, 1.75, 9.3, 11, bevel=0.10, smooth=True)
        add_beveled_box(bm, sx, 0.0, 5.45, 2.05, 2.05, 0.34, 10, bevel=0.06, smooth=True)
        add_box(bm, sx, 0.0, 0.75, 1.84, 1.84, 0.28, 14)
        add_box(bm, sx, 0.0, 1.15, 1.84, 1.84, 0.28, 15)
        add_box(bm, sx, 0.0, 1.55, 1.84, 1.84, 0.28, 14)
    n_arch = 10
    xs = [-span_x + (2.0 * span_x * i / n_arch) for i in range(n_arch + 1)]

    def arch_z(x, base):
        u = x / span_x
        return base + 1.35 * (1.0 - u * u)

    for i in range(n_arch):
        xa, xb = xs[i], xs[i + 1]
        for sy in (-0.48, 0.48):
            za_lo, zb_lo = arch_z(xa, 5.5), arch_z(xb, 5.5)
            za_hi, zb_hi = arch_z(xa, 7.1), arch_z(xb, 7.1)
            add_strut(bm, (xa, sy, za_lo), (xb, sy, zb_lo), 0.11, 16, segs=6)
            add_strut(bm, (xa, sy, za_hi), (xb, sy, zb_hi), 0.11, 16, segs=6)
            add_strut(bm, (xa, sy, za_lo), (xa, sy, za_hi), 0.075, 16, segs=5)
            add_strut(bm, (xa, sy, za_lo), (xb, sy, zb_hi), 0.065, 16, segs=5)
        add_strut(bm, (xa, -0.48, arch_z(xa, 5.5)), (xa, 0.48, arch_z(xa, 5.5)), 0.07, 16, segs=5)
        add_strut(bm, (xa, -0.48, arch_z(xa, 7.1)), (xa, 0.48, arch_z(xa, 7.1)), 0.07, 16, segs=5)
    add_beveled_box(bm, 0.0, -0.68, 7.25, 10.6, 0.26, 2.38, 14, bevel=0.05, smooth=True)
    add_beveled_box(bm, 0.0, 0.68, 7.25, 10.6, 0.26, 2.38, 14, bevel=0.05, smooth=True)
    add_uv_panel(bm, uv_layer, (-5.12, -0.83, 6.18), (5.12, -0.83, 6.18), (5.12, -0.83, 8.32), (-5.12, -0.83, 8.32), 17)
    add_uv_panel(bm, uv_layer, (5.12, 0.83, 6.18), (-5.12, 0.83, 6.18), (-5.12, 0.83, 8.32), (5.12, 0.83, 8.32), 17)
    for lx in (-2.4, 0.0, 2.4):
        add_box(bm, lx, 0.0, 8.70, 0.52, 0.44, 0.48, 16)
        add_box(bm, lx, -0.24, 8.70, 0.34, 0.08, 0.32, 13)
    finalize_prefab("Coastal_Gantry_Arch", bm, mats, smooth=None, uv_scale=0.25)


# ---------------------------------------------------------------------------
# RECIPE 4: landmark-arch — Standalone Grounded Sculpted Landmark Arch (Y=0)
# ---------------------------------------------------------------------------
def build_landmark_arch(seed: int, palette: str):
    pal_key = palette.lower()
    if pal_key in ("night-city", "unbound-neon", "cyber-amber"):
        pal = CITY_PALETTES.get(pal_key, CITY_PALETTES["default"])
        mats = [
            make_mat("mat_concrete_dark", (0.12, 0.13, 0.16), metallic=0.08, roughness=0.78),
            make_mat("mat_steel_dark", (0.15, 0.17, 0.22), metallic=0.85, roughness=0.28),
            make_mat("mat_steel_brushed", (0.48, 0.51, 0.56), metallic=0.90, roughness=0.24),
            make_mat("mat_neon_primary", pal["cyan"], roughness=0.10, emission=pal["cyan"], em_strength=7.5),
            make_mat("mat_neon_secondary", pal["magenta"], roughness=0.10, emission=pal["magenta"], em_strength=7.5),
            make_mat("mat_neon_accent", pal["amber"], roughness=0.12, emission=pal["amber"], em_strength=6.8),
        ]
        bm = bmesh.new()
        span = 8.4
        for side in (-1.0, 1.0):
            px = side * span
            add_beveled_box(bm, px, 0.0, 0.85, 2.6, 3.2, 1.70, 0, bevel=0.10, smooth=True)
            add_beveled_box(bm, px, 0.0, 5.20, 1.9, 2.4, 7.10, 1, bevel=0.08, smooth=True)
            add_box(bm, px - side * 0.98, 0.0, 5.20, 0.14, 0.24, 6.4, 3)
            add_box(bm, px, -1.24, 5.20, 0.22, 0.14, 6.2, 4)
        n_seg = 11
        for i in range(n_seg):
            t = (i + 0.5) / n_seg
            th = t * math.pi
            cx = math.cos(th) * span
            cz = 7.4 + math.sin(th) * 4.4
            add_beveled_box(bm, cx, 0.0, cz, 2.55, 2.55, 1.55, 1 if i % 2 == 0 else 2, bevel=0.07, rot_euler=(0.0, -(th - math.pi * 0.5), 0.0), smooth=True)
            add_box(bm, cx, -1.32, cz, 2.15, 0.16, 0.24, 3 if i != n_seg // 2 else 5, rot_euler=(0.0, -(th - math.pi * 0.5), 0.0))
            add_box(bm, cx, 1.32, cz, 2.15, 0.16, 0.24, 4 if i != n_seg // 2 else 5, rot_euler=(0.0, -(th - math.pi * 0.5), 0.0))
        finalize_prefab("Landmark_Arch", bm, mats, smooth=None, uv_scale=0.25)
    else:
        pal = COASTAL_PALETTES.get(pal_key, COASTAL_PALETTES["default"])
        mats = make_coastal_materials(pal, banner_img=None)
        bm = bmesh.new()
        build_voussoir_arch_bmesh(bm, seed=seed, grounded_zero=True)
        for v in bm.verts:
            if v.co.z < 0.0:
                v.co.z = 0.0
        finalize_prefab("Landmark_Arch", bm, mats, smooth=None, uv_scale=0.18)


# ---------------------------------------------------------------------------
# glTF-Local `_SMOOTH_NORMAL` Post-Export Baker (Angle-Weighted Seam Averaging)
# ---------------------------------------------------------------------------
COMPONENT_DTYPE = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
TYPE_COMPONENTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}


def _read_accessor(doc, bin_bytes, acc_idx):
    acc = doc["accessors"][acc_idx]
    bv = doc["bufferViews"][acc["bufferView"]]
    dtype = np.dtype(COMPONENT_DTYPE[acc["componentType"]]).newbyteorder("<")
    ncomp = TYPE_COMPONENTS[acc["type"]]
    count = int(acc["count"])
    offset = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
    stride = bv.get("byteStride")
    item_bytes = dtype.itemsize * ncomp
    if not stride or stride == item_bytes:
        arr = np.frombuffer(bin_bytes, dtype=dtype, count=count * ncomp, offset=offset)
        return arr.reshape((count, ncomp)) if ncomp > 1 else arr
    out = np.empty((count, ncomp), dtype=dtype)
    for i in range(count):
        pos = offset + i * stride
        out[i] = np.frombuffer(bin_bytes, dtype=dtype, count=ncomp, offset=pos)
    return out if ncomp > 1 else out.reshape((count,))


def bake_gltf_smooth_normals(glb_path: str, quant_scale: float = 2000.0) -> int:
    """Bake angle-weighted position-averaged `_SMOOTH_NORMAL` (VEC3 FLOAT, glTF-local +Y up)
    into every triangle mesh primitive of a self-contained GLB. Returns number of primitives patched.
    """
    with open(glb_path, "rb") as f:
        raw = f.read()
    if len(raw) < 28 or raw[:4] != b"glTF":
        raise ValueError("Invalid GLB file")
    magic, version, total_len = struct.unpack_from("<III", raw, 0)
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    if json_type != 0x4E4F534A:
        raise ValueError("First GLB chunk is not JSON")
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))

    bin_offset = 20 + json_len
    if bin_offset + 8 <= len(raw):
        bin_len, bin_type = struct.unpack_from("<II", raw, bin_offset)
        if bin_type != 0x004E4942:
            raise ValueError("Second GLB chunk is not BIN")
        bin_buf = bytearray(raw[bin_offset + 8 : bin_offset + 8 + bin_len])
    else:
        bin_buf = bytearray()

    patched = 0
    accessors = doc.setdefault("accessors", [])
    buffer_views = doc.setdefault("bufferViews", [])
    buffers = doc.setdefault("buffers", [{"byteLength": len(bin_buf)}])

    for mesh in doc.get("meshes", []):
        prims = mesh.get("primitives", [])
        prim_data = []
        accum = {}

        for prim in prims:
            mode = prim.get("mode", 4)
            attrs = prim.get("attributes", {})
            if mode != 4 or "POSITION" not in attrs:
                prim_data.append(None)
                continue
            pos = _read_accessor(doc, bin_buf, attrs["POSITION"]).astype(np.float64)
            nrm = _read_accessor(doc, bin_buf, attrs["NORMAL"]).astype(np.float64) if "NORMAL" in attrs else None
            if "indices" in prim:
                idx = _read_accessor(doc, bin_buf, prim["indices"]).astype(np.int64).ravel()
            else:
                idx = np.arange(len(pos), dtype=np.int64)
            n_tris = len(idx) // 3
            tris = idx[: n_tris * 3].reshape((n_tris, 3))

            qpos = np.rint(pos * quant_scale).astype(np.int64)
            keys = [tuple(row) for row in qpos.tolist()]
            prim_data.append((prim, pos, nrm, keys))

            if n_tris > 0:
                p0 = pos[tris[:, 0]]
                p1 = pos[tris[:, 1]]
                p2 = pos[tris[:, 2]]
                e01 = p1 - p0
                e02 = p2 - p0
                e12 = p2 - p1
                fn = np.cross(e01, e02)
                fn_len = np.linalg.norm(fn, axis=1)
                valid = fn_len > 1e-12
                if np.any(valid):
                    fn_u = fn[valid] / fn_len[valid, None]
                    t_v = tris[valid]
                    u01 = e01[valid] / np.maximum(np.linalg.norm(e01[valid], axis=1, keepdims=True), 1e-12)
                    u02 = e02[valid] / np.maximum(np.linalg.norm(e02[valid], axis=1, keepdims=True), 1e-12)
                    u12 = e12[valid] / np.maximum(np.linalg.norm(e12[valid], axis=1, keepdims=True), 1e-12)
                    ang0 = np.arccos(np.clip(np.sum(u01 * u02, axis=1), -1.0, 1.0))
                    ang1 = np.arccos(np.clip(np.sum((-u01) * u12, axis=1), -1.0, 1.0))
                    ang2 = np.arccos(np.clip(np.sum((-u02) * (-u12), axis=1), -1.0, 1.0))

                    w0 = fn_u * ang0[:, None]
                    w1 = fn_u * ang1[:, None]
                    w2 = fn_u * ang2[:, None]
                    for ti in range(len(t_v)):
                        a, b, c = int(t_v[ti, 0]), int(t_v[ti, 1]), int(t_v[ti, 2])
                        ka, kb, kc = keys[a], keys[b], keys[c]
                        va = accum.get(ka)
                        accum[ka] = w0[ti].copy() if va is None else (va + w0[ti])
                        vb = accum.get(kb)
                        accum[kb] = w1[ti].copy() if vb is None else (vb + w1[ti])
                        vc = accum.get(kc)
                        accum[kc] = w2[ti].copy() if vc is None else (vc + w2[ti])

        for item in prim_data:
            if item is None:
                continue
            prim, pos, nrm, keys = item
            n_verts = len(pos)
            smooth = np.empty((n_verts, 3), dtype=np.float32)
            for vi, k in enumerate(keys):
                vec = accum.get(k)
                if vec is not None:
                    ln = float(np.linalg.norm(vec))
                    if ln > 1e-8:
                        smooth[vi] = (vec / ln).astype(np.float32)
                        continue
                if nrm is not None:
                    nv = nrm[vi]
                    ln = float(np.linalg.norm(nv))
                    smooth[vi] = (nv / ln).astype(np.float32) if ln > 1e-8 else np.array([0.0, 1.0, 0.0], dtype=np.float32)
                else:
                    smooth[vi] = np.array([0.0, 1.0, 0.0], dtype=np.float32)

            pad = (-len(bin_buf)) % 4
            if pad:
                bin_buf.extend(b"\x00" * pad)
            bv_offset = len(bin_buf)
            raw_bytes = smooth.astype("<f4").tobytes()
            bin_buf.extend(raw_bytes)

            bv_idx = len(buffer_views)
            buffer_views.append({
                "buffer": 0,
                "byteOffset": bv_offset,
                "byteLength": len(raw_bytes),
                "target": 34962,
            })
            acc_idx = len(accessors)
            accessors.append({
                "bufferView": bv_idx,
                "componentType": 5126,
                "count": n_verts,
                "type": "VEC3",
                "min": [float(x) for x in smooth.min(axis=0).tolist()],
                "max": [float(x) for x in smooth.max(axis=0).tolist()],
            })
            prim["attributes"]["_SMOOTH_NORMAL"] = acc_idx
            patched += 1

    bin_pad = (-len(bin_buf)) % 4
    if bin_pad:
        bin_buf.extend(b"\x00" * bin_pad)
    buffers[0]["byteLength"] = len(bin_buf)

    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    json_pad = (-len(json_bytes)) % 4
    if json_pad:
        json_bytes += b" " * json_pad

    out_total = 12 + 8 + len(json_bytes) + 8 + len(bin_buf)
    with open(glb_path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, out_total))
        f.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        f.write(json_bytes)
        f.write(struct.pack("<II", len(bin_buf), 0x004E4942))
        f.write(bin_buf)
    return patched


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="PressMake parametric Blender kitbash generator")
    parser.add_argument(
        "--recipe",
        required=True,
        choices=["city-pack", "coastal-pack", "hero-coupe", "landmark-arch"],
    )
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--palette", type=str, default="default")
    parser.add_argument("--output", required=True, type=str)
    return parser.parse_args(argv)


def main():
    args = parse_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)

    if args.recipe == "hero-coupe":
        build_hero_coupe(args.seed, args.palette)
    elif args.recipe == "city-pack":
        build_city_pack(args.seed, args.palette)
    elif args.recipe == "coastal-pack":
        build_coastal_pack(args.seed, args.palette)
    elif args.recipe == "landmark-arch":
        build_landmark_arch(args.seed, args.palette)
    else:
        raise ValueError(f"Unsupported recipe: {args.recipe}")

    bpy.context.view_layer.update()
    out_dir = os.path.dirname(os.path.abspath(args.output))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    export_kwargs = dict(
        filepath=args.output,
        export_format="GLB",
        export_yup=True,
        export_apply=True,
        export_draco_mesh_compression_enable=False,
        export_materials="EXPORT",
        export_normals=True,
        export_texcoords=True,
        export_tangents=False,
        export_image_format="JPEG",
        export_image_quality=85,
    )
    try:
        bpy.ops.export_scene.gltf(**export_kwargs)
    except TypeError:
        export_kwargs.pop("export_image_quality", None)
        bpy.ops.export_scene.gltf(**export_kwargs)

    patched = bake_gltf_smooth_normals(args.output)
    sz = os.path.getsize(args.output)
    print(f"[kitbash] recipe={args.recipe} seed={args.seed} palette={args.palette} smooth_prims={patched} bytes={sz}")


if __name__ == "__main__":
    main()
