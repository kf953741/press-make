"""PressMake headless Blender 4.0+ 3D actor & prop normalization + auto-rig processor.

Usage (invoked by packages/core/src/actor-pipeline.ts):
  blender --background --factory-startup --disable-autoexec --python-exit-code 1 \
    --python process_actor_glb.py -- <input.glb> <output.glb> <role> <target_height> <auto_rig_0_or_1> <style_preset> \
    [--style-mode stylized-cel|unbound-neon|pbr] [--bake-smooth-normals] [--max-triangles N] [--max-texture-dimension N] \
    [--texture-encoding webp|preserve] [--texture-only]
    [--rigid-attachments|--no-rigid-attachments] [--smooth-weights|--no-smooth-weights]
"""

import base64
from contextlib import contextmanager
import json
import math
import os
import re
import shutil
import struct
import sys
import tempfile

import bpy
import numpy as np
from mathutils import Matrix, Vector

VALID_STYLE_MODES = ("stylized-cel", "unbound-neon", "pbr")
VALID_TEXTURE_ENCODINGS = ("webp", "preserve")


def parse_args():
    if "--" not in sys.argv:
        raise RuntimeError("Missing '--' separator for process_actor_glb.py arguments")
    args = sys.argv[sys.argv.index("--") + 1 :]
    if len(args) < 6:
        raise RuntimeError(f"Expected at least 6 arguments, received {len(args)}")
    input_path = args[0]
    output_path = args[1]
    role = args[2]
    target_height = float(args[3])
    auto_rig = args[4] == "1"
    style_preset = args[5]

    style_mode = None
    bake_smooth_normals = False
    sidecar_out = None
    max_triangles = None
    max_texture_dimension = None
    texture_encoding = "preserve"
    texture_only = False
    rigid_attachments = None
    smooth_weights = None
    i = 6
    while i < len(args):
        flag = args[i]
        if flag == "--style-mode":
            if i + 1 >= len(args):
                raise RuntimeError("Missing value for --style-mode")
            style_mode = args[i + 1]
            if style_mode not in VALID_STYLE_MODES:
                raise RuntimeError(f"Unsupported --style-mode '{style_mode}' (expected {', '.join(VALID_STYLE_MODES)})")
            i += 2
        elif flag.startswith("--style-mode="):
            style_mode = flag.split("=", 1)[1]
            if style_mode not in VALID_STYLE_MODES:
                raise RuntimeError(f"Unsupported --style-mode '{style_mode}' (expected {', '.join(VALID_STYLE_MODES)})")
            i += 1
        elif flag == "--bake-smooth-normals":
            bake_smooth_normals = True
            i += 1
        elif flag == "--rigid-attachments":
            rigid_attachments = True
            i += 1
        elif flag == "--no-rigid-attachments":
            rigid_attachments = False
            i += 1
        elif flag == "--smooth-weights":
            smooth_weights = True
            i += 1
        elif flag == "--no-smooth-weights":
            smooth_weights = False
            i += 1
        elif flag == "--max-triangles":
            if i + 1 >= len(args):
                raise RuntimeError("Missing value for --max-triangles")
            max_triangles = int(args[i + 1])
            if not 100 <= max_triangles <= 300000:
                raise RuntimeError("--max-triangles must be between 100 and 300000")
            i += 2
        elif flag == "--max-texture-dimension":
            if i + 1 >= len(args):
                raise RuntimeError("Missing value for --max-texture-dimension")
            max_texture_dimension = int(args[i + 1])
            if not 256 <= max_texture_dimension <= 4096:
                raise RuntimeError("--max-texture-dimension must be between 256 and 4096")
            i += 2
        elif flag == "--texture-encoding":
            if i + 1 >= len(args):
                raise RuntimeError("Missing value for --texture-encoding")
            texture_encoding = args[i + 1]
            if texture_encoding not in VALID_TEXTURE_ENCODINGS:
                raise RuntimeError(
                    f"Unsupported --texture-encoding '{texture_encoding}' (expected {', '.join(VALID_TEXTURE_ENCODINGS)})"
                )
            i += 2
        elif flag.startswith("--texture-encoding="):
            texture_encoding = flag.split("=", 1)[1]
            if texture_encoding not in VALID_TEXTURE_ENCODINGS:
                raise RuntimeError(
                    f"Unsupported --texture-encoding '{texture_encoding}' (expected {', '.join(VALID_TEXTURE_ENCODINGS)})"
                )
            i += 1
        elif flag == "--texture-only":
            texture_only = True
            i += 1
        elif flag == "--sidecar-out":
            if i + 1 >= len(args):
                raise RuntimeError("Missing value for --sidecar-out")
            sidecar_out = args[i + 1]
            i += 2
        elif flag.startswith("--sidecar-out="):
            sidecar_out = flag.split("=", 1)[1]
            i += 1
        else:
            raise RuntimeError(f"Unknown option for process_actor_glb.py: {flag}")

    if style_mode is None:
        style_mode = "stylized-cel" if style_preset == "cel-stylized" else "pbr"
    style_preset = "cel-stylized" if style_mode == "stylized-cel" else "pbr"
    if style_mode == "stylized-cel":
        bake_smooth_normals = True
    if rigid_attachments is None:
        rigid_attachments = role == "humanoid_actor" and auto_rig
    if smooth_weights is None:
        smooth_weights = role == "humanoid_actor" and auto_rig

    return (
        input_path,
        output_path,
        role,
        target_height,
        auto_rig,
        style_preset,
        style_mode,
        bake_smooth_normals,
        sidecar_out,
        max_triangles,
        max_texture_dimension,
        texture_encoding,
        texture_only,
        rigid_attachments,
        smooth_weights,
    )


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def mesh_bounds_world(meshes):
    bpy.context.view_layer.update()
    graph = bpy.context.evaluated_depsgraph_get()
    lo = Vector((float("inf"),) * 3)
    hi = Vector((-float("inf"),) * 3)
    for mesh in meshes:
        evaluated = mesh.evaluated_get(graph)
        matrix = evaluated.matrix_world
        for vertex in evaluated.data.vertices:
            point = matrix @ vertex.co
            for axis in range(3):
                lo[axis] = min(lo[axis], point[axis])
                hi[axis] = max(hi[axis], point[axis])
    return lo, hi


def normalize_meshes(meshes, target_height):
    lo, hi = mesh_bounds_world(meshes)
    height = hi.z - lo.z
    if not math.isfinite(height) or height <= 1e-6:
        raise ValueError("Actor has no measurable vertical extent")
    origin = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))
    # Transform a common parent so animated roots, skins and their inverse binds stay together.
    roots = [obj for obj in bpy.context.scene.objects if obj.parent is None]
    frame = bpy.data.objects.new("PressMakeNormalization", None)
    bpy.context.collection.objects.link(frame)
    for obj in roots:
        obj.parent = frame
    frame.matrix_world = Matrix.Scale(target_height / height, 4) @ Matrix.Translation(-origin)
    bpy.context.view_layer.update()


def build_canonical_humanoid_armature(height):
    arm_data = bpy.data.armatures.new("PressMakeHumanoid")
    arm_obj = bpy.data.objects.new("PressMakeHumanoid", arm_data)
    bpy.context.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")
    eb = arm_data.edit_bones

    def add_bone(name, head, tail, parent_name=None):
        b = eb.new(name)
        b.head = Vector(head)
        b.tail = Vector(tail)
        if parent_name and parent_name in eb:
            b.parent = eb[parent_name]
        return b

    s = height / 1.75
    add_bone("root", (0, 0, 0), (0, 0, 0.1 * s))
    add_bone("hips", (0, 0, 0.92 * s), (0, 0, 1.06 * s), "root")
    add_bone("spine", (0, 0, 1.06 * s), (0, 0, 1.24 * s), "hips")
    add_bone("spine1", (0, 0, 1.24 * s), (0, 0, 1.40 * s), "spine")
    add_bone("spine2", (0, 0, 1.40 * s), (0, 0, 1.49 * s), "spine1")
    add_bone("neck", (0, 0, 1.49 * s), (0, 0, 1.56 * s), "spine2")
    add_bone("head", (0, 0, 1.56 * s), (0, 0, 1.75 * s), "neck")

    for side, sfx in ((-1.0, "l"), (1.0, "r")):
        add_bone(f"clavicle_{sfx}", (side * 0.05 * s, 0, 1.44 * s), (side * 0.19 * s, 0, 1.44 * s), "spine2")
        add_bone(f"upperarm_{sfx}", (side * 0.19 * s, 0, 1.44 * s), (side * 0.42 * s, 0, 1.24 * s), f"clavicle_{sfx}")
        add_bone(f"lowerarm_{sfx}", (side * 0.42 * s, 0, 1.24 * s), (side * 0.62 * s, 0, 1.04 * s), f"upperarm_{sfx}")
        add_bone(f"hand_{sfx}", (side * 0.62 * s, 0, 1.04 * s), (side * 0.72 * s, 0, 0.96 * s), f"lowerarm_{sfx}")
        add_bone(f"thigh_{sfx}", (side * 0.11 * s, 0, 0.90 * s), (side * 0.12 * s, 0, 0.49 * s), "hips")
        add_bone(f"calf_{sfx}", (side * 0.12 * s, 0, 0.49 * s), (side * 0.12 * s, 0, 0.09 * s), f"thigh_{sfx}")
        add_bone(f"foot_{sfx}", (side * 0.12 * s, 0, 0.09 * s), (side * 0.12 * s, -0.14 * s, 0.02 * s), f"calf_{sfx}")
        add_bone(f"toe_{sfx}", (side * 0.12 * s, -0.14 * s, 0.02 * s), (side * 0.12 * s, -0.22 * s, 0.02 * s), f"foot_{sfx}")

        def finger(name, parent, start, end):
            add_bone(
                f"{name}_{sfx}",
                (side * start[0] * s, start[1] * s, start[2] * s),
                (side * end[0] * s, end[1] * s, end[2] * s),
                f"{parent}_{sfx}",
            )

        finger("index1", "hand", (0.70, -0.02, 0.98), (0.75, -0.03, 0.94))
        finger("index2", "index1", (0.75, -0.03, 0.94), (0.78, -0.03, 0.92))
        finger("thumb1", "hand", (0.67, -0.03, 1.02), (0.70, -0.08, 1.00))
        finger("hand_item", "hand", (0.68, 0, 0.99), (0.68, -0.08, 0.99))

    for name, parent, start, end in [
        ("board_socket", "root", (0, 0, 0.02), (0, -0.1, 0.02)),
        ("backpack_socket", "spine2", (0, 0.13, 1.40), (0, 0.20, 1.40)),
        ("cape_root", "spine2", (0, 0.12, 1.45), (0, 0.19, 1.28)),
        ("cape_mid", "cape_root", (0, 0.19, 1.28), (0, 0.23, 1.10)),
        ("cape_tip", "cape_mid", (0, 0.23, 1.10), (0, 0.27, 0.95)),
    ]:
        add_bone(name, Vector(start) * s, Vector(end) * s, parent)

    bpy.ops.object.mode_set(mode="OBJECT")
    return arm_obj


RIGID_SOCKET_BONES = frozenset({"board_socket", "backpack_socket", "hand_item_l", "hand_item_r"})
WEAPON_TOKENS = frozenset({
    "weapon", "sword", "blade", "katana", "saber", "sabre", "rapier",
    "greatsword", "broadsword", "longsword", "shortsword",
    "mace", "axe", "battleaxe", "broadaxe", "hatchet", "halberd",
    "spear", "lance", "pike", "trident",
    "staff", "stave", "quarterstaff", "wand",
    "hammer", "warhammer", "mallet",
    "dagger", "knife", "dirk",
    "club", "flail", "scythe",
    "gun", "pistol", "handgun", "shotgun", "rifle", "blaster", "carbine",
    "bow", "longbow", "shortbow", "crossbow",
})
WEAPON_SUFFIXES = (
    "weapon", "sword", "blade", "mace", "axe", "spear", "staff", "wand",
    "hammer", "dagger", "club", "gun", "rifle", "bow",
)
WEAPON_EXCLUDE_TOKENS = frozenset({
    "elbow", "eyebrow", "rainbow", "shogun", "combat", "acrobat",
})
SHIELD_TOKENS = frozenset({
    "shield", "buckler", "aegis", "targe", "kiteshield", "towershield", "roundshield",
})
SHIELD_SUFFIXES = ("shield", "buckler", "aegis")
BODY_EXCLUDE_TOKENS = frozenset({
    "body", "torso", "character", "humanoid", "avatar", "skin",
})
CORE_BODY_BONES = frozenset({
    "hips", "spine", "spine1", "spine2", "neck", "head",
    "thigh_l", "thigh_r", "calf_l", "calf_r", "foot_l", "foot_r",
})


def _tokenize_attachment_name(name: str):
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name or "")
    return [tok for tok in re.split(r"[^a-z0-9]+", spaced.lower()) if tok]


def classify_rigid_attachment_bone(name: str, bone_names):
    tokens = _tokenize_attachment_name(name)
    if not tokens or any(tok in BODY_EXCLUDE_TOKENS for tok in tokens):
        return None
    for tok in tokens:
        if tok in SHIELD_TOKENS or any(tok.endswith(sfx) and len(tok) > len(sfx) for sfx in SHIELD_SUFFIXES):
            if "hand_item_l" in bone_names:
                return "hand_item_l"
            if "lowerarm_l" in bone_names:
                return "lowerarm_l"
            return "hand_l" if "hand_l" in bone_names else None
    for tok in tokens:
        if tok in WEAPON_EXCLUDE_TOKENS:
            continue
        if tok in WEAPON_TOKENS or any(tok.endswith(sfx) and len(tok) > len(sfx) for sfx in WEAPON_SUFFIXES):
            if "hand_item_r" in bone_names:
                return "hand_item_r"
            return "hand_r" if "hand_r" in bone_names else None
    return None


def _point_segment_distance(point, a, b):
    ab = b - a
    denom = max(1e-6, ab.length_squared)
    t = max(0.0, min(1.0, (point - a).dot(ab) / denom))
    return (point - (a + ab * t)).length


def _detect_hand_attachment_bone_for_points(points, arm_obj, height):
    if len(points) < 3:
        return None
    s = height / 1.75
    lo = Vector((min(p.x for p in points), min(p.y for p in points), min(p.z for p in points)))
    hi = Vector((max(p.x for p in points), max(p.y for p in points), max(p.z for p in points)))
    centroid = sum(points, Vector((0.0, 0.0, 0.0))) / len(points)
    if (hi.z - lo.z) >= height * 0.82 and abs(centroid.x) < 0.25 * s:
        return None
    if abs(centroid.x) < 0.28 * s or centroid.z < height * 0.30:
        return None

    bones = {b.name: (b.head_local.copy(), b.tail_local.copy()) for b in arm_obj.data.bones}
    right_bones = [name for name in ("hand_item_r", "hand_r") if name in bones]
    left_hand_bones = [name for name in ("hand_item_l", "hand_l") if name in bones]
    left_forearm_bones = [name for name in ("lowerarm_l",) if name in bones]
    core_bones = [name for name in CORE_BODY_BONES if name in bones]
    if not core_bones:
        return None

    def min_dist_to(names):
        best = float("inf")
        for name in names:
            a, b = bones[name]
            for pt in points:
                d = _point_segment_distance(pt, a, b)
                if d < best:
                    best = d
        return best

    core_dist = min_dist_to(core_bones)
    threshold = 0.26 * s
    if centroid.x > 0 and right_bones:
        right_dist = min_dist_to(right_bones)
        if right_dist <= threshold and right_dist < core_dist:
            return "hand_item_r" if "hand_item_r" in bones else "hand_r"
    if centroid.x < 0 and (left_hand_bones or left_forearm_bones):
        hand_dist = min_dist_to(left_hand_bones) if left_hand_bones else float("inf")
        arm_dist = min_dist_to(left_forearm_bones) if left_forearm_bones else float("inf")
        best_left = min(hand_dist, arm_dist)
        if best_left <= threshold and best_left < core_dist:
            if arm_dist < hand_dist and "lowerarm_l" in bones:
                return "lowerarm_l"
            return "hand_item_l" if "hand_item_l" in bones else "lowerarm_l"
    return None


def _find_connected_vertex_components(mesh_obj):
    n = len(mesh_obj.data.vertices)
    if n == 0:
        return []
    parent = list(range(n))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for edge in mesh_obj.data.edges:
        ra, rb = find(edge.vertices[0]), find(edge.vertices[1])
        if ra != rb:
            parent[rb] = ra

    groups = {}
    for idx in range(n):
        groups.setdefault(find(idx), []).append(idx)
    return sorted(groups.values(), key=len, reverse=True)


def _bake_mesh_to_armature(mesh_obj, arm_obj):
    inv_arm = arm_obj.matrix_world.inverted()
    mod = mesh_obj.modifiers.new(name="Armature", type="ARMATURE")
    mod.object = arm_obj
    # glTF skinning uses joint-world * inverse-bind and ignores the mesh-node transform.
    # Bake each instance into armature space before binding it to the new skeleton.
    child_worlds = [(child, child.matrix_world.copy()) for child in mesh_obj.children]
    if mesh_obj.data.users > 1:
        mesh_obj.data = mesh_obj.data.copy()
    mesh_obj.data.transform(inv_arm @ mesh_obj.matrix_world, shape_keys=True)
    mesh_obj.parent = arm_obj
    mesh_obj.matrix_parent_inverse = Matrix.Identity(4)
    mesh_obj.matrix_basis = Matrix.Identity(4)
    bpy.context.view_layer.update()
    for child, world in child_worlds:
        child.matrix_world = world


def assign_rigid_bone_weights(mesh_obj, arm_obj, bone_name):
    mesh_obj.vertex_groups.clear()
    vg = mesh_obj.vertex_groups.new(name=bone_name)
    indices = [v.index for v in mesh_obj.data.vertices]
    if indices:
        vg.add(indices, 1.0, "REPLACE")
    _bake_mesh_to_armature(mesh_obj, arm_obj)


def smooth_vertex_weights(mesh_obj, vertex_weights, excluded_indices, iterations=2, factor=0.45):
    n = len(mesh_obj.data.vertices)
    if n == 0 or iterations <= 0:
        return vertex_weights
    neighbors = [[] for _ in range(n)]
    for edge in mesh_obj.data.edges:
        a, b = edge.vertices[0], edge.vertices[1]
        if a in excluded_indices or b in excluded_indices:
            continue
        neighbors[a].append(b)
        neighbors[b].append(a)

    current = vertex_weights
    for _ in range(iterations):
        updated = {}
        for idx, cur_map in current.items():
            if idx in excluded_indices or not neighbors[idx]:
                updated[idx] = cur_map
                continue
            nbrs = neighbors[idx]
            accum = {}
            inv_n = 1.0 / len(nbrs)
            for bname, weight in cur_map.items():
                accum[bname] = weight * (1.0 - factor)
            for n_idx in nbrs:
                n_map = current.get(n_idx)
                if not n_map:
                    continue
                for bname, weight in n_map.items():
                    accum[bname] = accum.get(bname, 0.0) + weight * factor * inv_n
            top = sorted(accum.items(), key=lambda kv: kv[1], reverse=True)[:4]
            top = [(name, w) for name, w in top if w > 1e-4]
            total = sum(w for _, w in top) or 1.0
            updated[idx] = {name: w / total for name, w in top}
        current = updated
    return current


def assign_segment_weights(mesh_obj, arm_obj, height=1.75, detect_detached_rigid=False, smooth_weights=False):
    deform_bones = [b for b in arm_obj.data.bones if b.name != "root" and b.name not in RIGID_SOCKET_BONES]
    if not deform_bones:
        deform_bones = [b for b in arm_obj.data.bones if b.name != "root"]

    inv_arm = arm_obj.matrix_world.inverted()
    arm_points = [inv_arm @ (mesh_obj.matrix_world @ v.co) for v in mesh_obj.data.vertices]
    rigid_records = []
    rigid_vertex_bone = {}

    if detect_detached_rigid and len(arm_points) >= 8:
        components = _find_connected_vertex_components(mesh_obj)
        if len(components) > 1:
            total_verts = len(arm_points)
            for comp_idx, comp in enumerate(components[1:], start=1):
                if len(comp) < 4 or len(comp) >= total_verts * 0.45:
                    continue
                comp_points = [arm_points[i] for i in comp]
                target_bone = _detect_hand_attachment_bone_for_points(comp_points, arm_obj, height)
                if target_bone:
                    for v_idx in comp:
                        rigid_vertex_bone[v_idx] = target_bone
                    rigid_records.append({"meshName": f"{mesh_obj.name}#component_{comp_idx}", "bone": target_bone})

    segs = [(b.name, b.head_local.copy(), b.tail_local.copy()) for b in deform_bones]
    vertex_weights = {}
    for idx, p in enumerate(arm_points):
        if idx in rigid_vertex_bone:
            vertex_weights[idx] = {rigid_vertex_bone[idx]: 1.0}
            continue
        scored = []
        for bname, a, b in segs:
            dist = _point_segment_distance(p, a, b)
            scored.append((dist * dist, bname))
        scored.sort()
        nearest = scored[0][0]
        top = [(math.exp(-(d - nearest) / 0.13**2), name) for d, name in scored[:4]]
        total = sum(w for w, _ in top) or 1.0
        vertex_weights[idx] = {bname: w / total for w, bname in top if w / total > 1e-4}

    if smooth_weights:
        vertex_weights = smooth_vertex_weights(
            mesh_obj,
            vertex_weights,
            set(rigid_vertex_bone.keys()),
            iterations=2,
            factor=0.45,
        )

    mesh_obj.vertex_groups.clear()
    used_bones = sorted({bname for wmap in vertex_weights.values() for bname in wmap.keys()})
    for bname in used_bones:
        mesh_obj.vertex_groups.new(name=bname)
    for idx, wmap in vertex_weights.items():
        for bname, weight in wmap.items():
            mesh_obj.vertex_groups[bname].add([idx], weight, "REPLACE")

    _bake_mesh_to_armature(mesh_obj, arm_obj)
    return rigid_records


WHEEL_EXCLUDE_TOKENS = ("steering", "wheel_well", "wheelwell", "wheel_arch", "wheelarch", "wheelhouse", "fender", "spoiler", "trim")
WHEEL_TOKEN_RE = re.compile(r"^(?:wheel|wheels|tire|tires|tyre|tyres|rim|rims|whl)(?:fl|fr|rl|rr|lf|rf|lr|l|r|\d+)?$")


def _is_wheel_node_name(name: str) -> bool:
    n = (name or "").strip().lower()
    if not n or any(bad in n for bad in WHEEL_EXCLUDE_TOKENS):
        return False
    tokens = [tok for tok in re.split(r"[^a-z0-9]+", n) if tok]
    return any(WHEEL_TOKEN_RE.match(tok) for tok in tokens)


def detect_wheel_nodes(meshes, allow_geometric_fallback):
    bpy.context.view_layer.update()
    graph = bpy.context.evaluated_depsgraph_get()
    bounds = {}
    mesh_set = set(meshes)

    def extend(obj, lo, hi):
        if obj not in bounds:
            bounds[obj] = (lo.copy(), hi.copy())
            return
        current_lo, current_hi = bounds[obj]
        for axis in range(3):
            current_lo[axis] = min(current_lo[axis], lo[axis])
            current_hi[axis] = max(current_hi[axis], hi[axis])

    lo = Vector((float("inf"),) * 3)
    hi = Vector((-float("inf"),) * 3)
    for obj in meshes:
        evaluated = obj.evaluated_get(graph)
        mlo = Vector((float("inf"),) * 3)
        mhi = Vector((-float("inf"),) * 3)
        for vertex in evaluated.data.vertices:
            point = evaluated.matrix_world @ vertex.co
            for axis in range(3):
                mlo[axis] = min(mlo[axis], point[axis])
                mhi[axis] = max(mhi[axis], point[axis])
        if not math.isfinite(mlo.x):
            continue
        for axis in range(3):
            lo[axis] = min(lo[axis], mlo[axis])
            hi[axis] = max(hi[axis], mhi[axis])
        ancestor = obj
        while ancestor is not None:
            extend(ancestor, mlo, mhi)
            ancestor = ancestor.parent

    span = hi - lo
    if not all(math.isfinite(size) and size > 1e-4 for size in span):
        return []
    center = (hi + lo) * 0.5
    quadrants = {}

    def visit(obj, parent_hint, geometric):
        if obj not in bounds:
            return
        named = _is_wheel_node_name(obj.name)
        hinted = named or parent_hint
        if hinted or (geometric and obj in mesh_set):
            mlo, mhi = bounds[obj]
            size = mhi - mlo
            delta = (mlo + mhi) * 0.5 - center
            if (
                size.x <= span.x * 0.52 and size.y <= span.y * 0.52
                and span.z * 0.10 <= size.z <= span.z * 0.75
                and mlo.z <= lo.z + span.z * 0.32 and delta.z < 0
                and abs(delta.x) >= span.x * 0.12 and abs(delta.y) >= span.y * 0.12
            ):
                # Blender +Y forward becomes glTF -Z forward.
                corner = (0 if delta.y > 0 else 2) + (0 if delta.x < 0 else 1)
                priority = 2 if named else 1 if hinted else 0
                previous = quadrants.get(corner)
                if previous is None or (priority, size.z) > previous[:2]:
                    quadrants[corner] = (priority, size.z, delta.y, obj.name)
                if hinted:
                    return
        for child in obj.children:
            visit(child, hinted, geometric)

    roots = [node for node in bounds if node.parent not in bounds]
    for root in roots:
        visit(root, False, False)
    if len(quadrants) < 4 and allow_geometric_fallback:
        for root in roots:
            visit(root, False, True)
    if (
        len(quadrants) != 4 or abs(quadrants[0][2] - quadrants[1][2]) > span.y * 0.22
        or abs(quadrants[2][2] - quadrants[3][2]) > span.y * 0.22
    ):
        return []
    return [quadrants[corner][3] for corner in range(4)]

def analyze_actor_rig(meshes, armatures, role: str, rigid_attachments=None):
    wheel_nodes = detect_wheel_nodes(meshes, role == "vehicle_prop")
    mesh_count = len(meshes)
    used_mats = {
        slot.material
        for obj in meshes
        for slot in obj.material_slots
        if slot.material is not None
    }
    material_count = len(used_mats)
    has_bones = any(len(arm.data.bones) > 0 for arm in armatures if arm.data is not None)
    has_skin = has_bones and any(
        obj.find_armature() is not None
        or any(mod.type == "ARMATURE" and mod.object is not None for mod in obj.modifiers)
        for obj in meshes
    )
    if has_skin:
        rig_status = "skinned-rig"
    elif len(wheel_nodes) == 4:
        rig_status = "articulated-wheels"
    elif mesh_count <= 1 and role in ("vehicle_prop", "humanoid_actor"):
        rig_status = "fused-single-mesh"
    else:
        rig_status = "static-prop"
    result = {
        "wheelNodes": wheel_nodes,
        "meshCount": mesh_count,
        "materialCount": material_count,
        "rigStatus": rig_status,
    }
    if rigid_attachments:
        result["rigidAttachments"] = list(rigid_attachments)
    return result


def _material_has_image_textures(mat, bsdf) -> bool:
    if mat.node_tree:
        for n in mat.node_tree.nodes:
            if n.type == "TEX_IMAGE" and getattr(n, "image", None) is not None:
                return True
    for inp_name in ("Base Color", "Normal", "Roughness", "Metallic", "Emission Color"):
        inp = bsdf.inputs.get(inp_name)
        if inp is not None and inp.is_linked:
            return True
    return False


def _classify_material_role(mat_name: str, bsdf) -> str:
    n = mat_name.lower()
    if any(tok in n for tok in ("taillight", "headlight", "brake_light", "led", "emissive", "neon", "lamp", "glow", "beacon")):
        return "emissive"
    em_in = bsdf.inputs.get("Emission Strength")
    if em_in is not None and (em_in.is_linked or em_in.default_value > 0.25):
        return "emissive"
    if any(tok in n for tok in ("glass", "windshield", "window", "canopy", "visor")):
        return "glass"
    if any(tok in n for tok in ("tire", "tyre", "rubber", "tread")):
        return "rubber"
    if any(tok in n for tok in ("chrome", "exhaust", "wheel_rim", "alloy", "caliper", "metal")) or _is_wheel_node_name(n):
        return "metal"
    if any(tok in n for tok in ("paint", "body", "chassis", "livery", "fender", "hood")):
        return "paint"
    return "generic"


def apply_material_styling(role: str, style_preset: str, style_mode: str):
    for mat in bpy.data.materials:
        if not mat.node_tree:
            continue
        for node in mat.node_tree.nodes:
            if node.type != "BSDF_PRINCIPLED":
                continue
            has_pbr_textures = _material_has_image_textures(mat, node)
            mat_role = _classify_material_role(mat.name, node)
            rough_in = node.inputs.get("Roughness")
            metal_in = node.inputs.get("Metallic")
            coat_in = node.inputs.get("Coat Weight")
            coat_rough_in = node.inputs.get("Coat Roughness")
            em_str_in = node.inputs.get("Emission Strength")

            # CRITICAL: NEVER destroy, unlink, or wash out existing PBR image textures
            # (such as Voxa3D baked albedo/normal/roughness textures) under stylized-cel!
            if style_mode == "stylized-cel" and has_pbr_textures and mat_role == "generic":
                continue

            if role == "vehicle_prop":
                # Preserve & enhance dedicated vehicle material roles across every style mode!
                if mat_role == "glass":
                    if rough_in and not rough_in.is_linked:
                        rough_in.default_value = min(rough_in.default_value, 0.10)
                    if coat_in and not coat_in.is_linked:
                        coat_in.default_value = max(coat_in.default_value, 0.9)
                    if coat_rough_in and not coat_rough_in.is_linked:
                        coat_rough_in.default_value = min(coat_rough_in.default_value, 0.04)
                elif mat_role == "rubber":
                    if rough_in and not rough_in.is_linked:
                        rough_in.default_value = max(0.78, min(0.92, rough_in.default_value))
                    if metal_in and not metal_in.is_linked:
                        metal_in.default_value = 0.0
                    if coat_in and not coat_in.is_linked:
                        coat_in.default_value = 0.0
                elif mat_role == "emissive":
                    if rough_in and not rough_in.is_linked:
                        rough_in.default_value = min(rough_in.default_value, 0.18)
                    if em_str_in and not em_str_in.is_linked:
                        floor_em = 4.5 if style_mode == "unbound-neon" else (2.5 if style_mode == "stylized-cel" else 1.5)
                        if em_str_in.default_value > 0.0 or any(
                            tok in mat.name.lower() for tok in ("taillight", "headlight", "led", "neon", "emissive")
                        ):
                            em_str_in.default_value = max(em_str_in.default_value, floor_em)
                elif mat_role == "paint":
                    if style_mode == "unbound-neon":
                        if coat_in and not coat_in.is_linked:
                            coat_in.default_value = 1.0
                        if coat_rough_in and not coat_rough_in.is_linked:
                            coat_rough_in.default_value = 0.04
                        if rough_in and not rough_in.is_linked:
                            rough_in.default_value = min(rough_in.default_value, 0.22)
                        if metal_in and not metal_in.is_linked:
                            metal_in.default_value = max(metal_in.default_value, 0.55)
                    elif style_mode == "stylized-cel":
                        if coat_in and not coat_in.is_linked:
                            coat_in.default_value = max(coat_in.default_value, 0.65)
                        if coat_rough_in and not coat_rough_in.is_linked:
                            coat_rough_in.default_value = 0.08
                        if rough_in and not rough_in.is_linked:
                            rough_in.default_value = max(0.26, min(0.45, rough_in.default_value))
                    else:
                        if coat_in and not coat_in.is_linked:
                            coat_in.default_value = max(coat_in.default_value, 0.85)
                elif mat_role == "metal":
                    if style_mode == "unbound-neon" and rough_in and not rough_in.is_linked:
                        rough_in.default_value = min(rough_in.default_value, 0.26)
                elif style_mode == "stylized-cel" and not has_pbr_textures and rough_in and not rough_in.is_linked:
                    rough_in.default_value = max(0.42, rough_in.default_value)
            else:
                if style_mode == "stylized-cel" or style_preset == "cel-stylized":
                    if not has_pbr_textures and mat_role not in ("glass", "emissive") and rough_in and not rough_in.is_linked:
                        rough_in.default_value = max(0.55, rough_in.default_value)
                elif style_mode == "unbound-neon":
                    if mat_role == "emissive" and em_str_in and not em_str_in.is_linked:
                        em_str_in.default_value = max(em_str_in.default_value, 3.5)
                    elif mat_role == "glass" and rough_in and not rough_in.is_linked:
                        rough_in.default_value = min(rough_in.default_value, 0.12)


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
    for idx in range(count):
        pos = offset + idx * stride
        out[idx] = np.frombuffer(bin_bytes, dtype=dtype, count=ncomp, offset=pos)
    return out if ncomp > 1 else out.reshape((count,))


def bake_gltf_smooth_normals(glb_path: str, quant_scale: float = 2000.0) -> int:
    """Bake angle-weighted position-averaged glTF-local `_SMOOTH_NORMAL` (VEC3 FLOAT)
    into every triangle mesh primitive after scale/rig normalization.
    """
    with open(glb_path, "rb") as stream:
        raw = stream.read()
    if len(raw) < 28 or raw[:4] != b"glTF":
        raise ValueError("Invalid GLB file")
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
    with open(glb_path, "wb") as stream:
        stream.write(struct.pack("<4sII", b"glTF", 2, out_total))
        stream.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        stream.write(json_bytes)
        stream.write(struct.pack("<II", len(bin_buf), 0x004E4942))
        stream.write(bin_buf)
    return patched


def assert_embedded(path):
    with open(path, "rb") as stream:
        header = stream.read(20)
        if len(header) != 20 or header[:4] != b"glTF" or header[16:] != b"JSON":
            raise ValueError("Invalid GLB header")
        size = struct.unpack_from("<I", header, 12)[0]
        if size > 16 * 1024 * 1024:
            raise ValueError("GLB JSON chunk is too large")
        doc = json.loads(stream.read(size))
    for resource in doc.get("buffers", []) + doc.get("images", []):
        if "uri" in resource and not resource["uri"].lower().startswith("data:"):
            raise ValueError("Actor resources must be embedded")
    return doc


def import_blender_gltf(path):
    importer = bpy.ops.import_scene.gltf
    options = {}
    if "disable_bone_shape" in importer.get_rna_type().properties:
        options["disable_bone_shape"] = True
    if "FINISHED" not in importer(filepath=path, **options):
        raise RuntimeError("Blender glTF import did not finish")


def import_actor_scene(path):
    # Blender imports non-default scenes and orphan nodes into additional collections.
    # Keep node indices stable for animations and skins while limiting geometry to the active scene.
    with open(path, "rb") as stream:
        header = stream.read(20)
        doc = json.loads(stream.read(struct.unpack_from("<I", header, 12)[0]))
        nodes = doc.get("nodes", [])
        scene = doc["scenes"][doc.get("scene", 0)]
        pending, reachable = list(scene.get("nodes", [])), set()
        while pending:
            idx = pending.pop()
            if idx not in reachable:
                reachable.add(idx)
                pending.extend(nodes[idx].get("children", []))
        if len(reachable) == len(nodes) and len(doc["scenes"]) == 1:
            import_blender_gltf(path)
            return
        doc["scenes"], doc["scene"] = [scene], 0
        doc["nodes"] = [node if i in reachable else {} for i, node in enumerate(nodes)]
        payload = json.dumps(doc, separators=(",", ":")).encode()
        payload += b" " * (-len(payload) % 4)
        chunks = stream.read()
    with tempfile.TemporaryDirectory() as directory:
        from pathlib import Path

        isolated = Path(directory) / "scene.glb"
        with isolated.open("xb") as out:
            out.write(struct.pack("<4sIIII", b"glTF", 2, 20 + len(payload) + len(chunks), len(payload), 0x4E4F534A))
            out.write(payload)
            out.write(chunks)
        import_blender_gltf(str(isolated))


def embed_actor_rig_extras(glb_path: str, rig_meta: dict) -> None:
    with open(glb_path, "rb") as stream:
        raw = stream.read()
    if len(raw) < 28 or raw[:4] != b"glTF":
        raise ValueError("Invalid GLB file")
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    if json_type != 0x4E4F534A:
        raise ValueError("First GLB chunk is not JSON")
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    tail = raw[20 + json_len :]

    exported_nodes = {node.get("name"): index for index, node in enumerate(doc.get("nodes", []))}
    rig_meta["wheelNodeIndices"] = [exported_nodes[name] for name in rig_meta["wheelNodes"] if name in exported_nodes]
    if rig_meta["rigStatus"] == "articulated-wheels" and len(set(rig_meta["wheelNodeIndices"])) != 4:
        rig_meta["wheelNodes"] = []
        rig_meta["wheelNodeIndices"] = []
        rig_meta["rigStatus"] = "static-prop"
    asset = doc.setdefault("asset", {"version": "2.0"})
    extras = asset.setdefault("extras", {})
    if isinstance(extras, dict):
        pm_extras = {
            "wheelNodes": list(rig_meta["wheelNodes"]),
            "wheelNodeIndices": list(rig_meta["wheelNodeIndices"]),
            "meshCount": int(rig_meta["meshCount"]),
            "materialCount": int(rig_meta["materialCount"]),
            "rigStatus": str(rig_meta["rigStatus"]),
        }
        if rig_meta.get("rigidAttachments"):
            pm_extras["rigidAttachments"] = list(rig_meta["rigidAttachments"])
        extras["pressmake"] = pm_extras

    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    json_pad = (-len(json_bytes)) % 4
    if json_pad:
        json_bytes += b" " * json_pad

    out_total = 12 + 8 + len(json_bytes) + len(tail)
    with open(glb_path, "wb") as stream:
        stream.write(struct.pack("<4sII", b"glTF", 2, out_total))
        stream.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        stream.write(json_bytes)
        stream.write(tail)


def update_actor_sidecar(sidecar_path: str, rig_meta: dict) -> None:
    existing = {}
    if os.path.isfile(sidecar_path):
        with open(sidecar_path, "r", encoding="utf-8") as stream:
            loaded = json.load(stream)
            if isinstance(loaded, dict):
                existing = loaded
    existing["wheelNodes"] = list(rig_meta["wheelNodes"])
    existing["wheelNodeIndices"] = list(rig_meta["wheelNodeIndices"])
    existing["meshCount"] = int(rig_meta["meshCount"])
    existing["materialCount"] = int(rig_meta["materialCount"])
    existing["rigStatus"] = str(rig_meta["rigStatus"])
    if rig_meta.get("rigidAttachments"):
        existing["rigidAttachments"] = list(rig_meta["rigidAttachments"])
    with open(sidecar_path, "w", encoding="utf-8") as stream:
        json.dump(existing, stream, indent=2)
        stream.write("\n")


def simplify_static_meshes(meshes, max_triangles):
    """Preserve object boundaries, material slots and UVs. Never rebuild a rig here."""
    def triangles(mesh):
        mesh.data.calc_loop_triangles()
        return len(mesh.data.loop_triangles)

    counts = [triangles(mesh) for mesh in meshes]
    total = sum(counts)
    if total <= max_triangles:
        return
    if any(o.data.shape_keys or any(m.type == "ARMATURE" for m in o.modifiers) for o in meshes):
        raise RuntimeError("Triangle budget cannot be reduced automatically on skinned or morph-target geometry")
    # Keep small objects (wheels, emblems) present during simplification. Fail closed if it
    # is impossible to satisfy the budget without erasing an independently authored part.
    floors = [min(n, 24) for n in counts]
    reserved = sum(floors)
    if reserved > max_triangles:
        raise RuntimeError("Triangle budget is too low to preserve the separate parts")
    scale = (max_triangles - reserved) / (total - reserved)
    for mesh, original, floor in zip(meshes, counts, floors):
        target = floor + math.floor((original - floor) * scale)
        if original <= target:
            continue
        original_materials = {face.material_index for face in mesh.data.polygons}
        if mesh.data.users > 1:
            mesh.data = mesh.data.copy()
        bpy.ops.object.select_all(action="DESELECT")
        bpy.context.view_layer.objects.active = mesh
        mesh.select_set(True)
        mod = mesh.modifiers.new("PressMake realtime triangle budget", "DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.use_collapse_triangulate = True
        mod.ratio = target / original
        bpy.ops.object.modifier_apply(modifier=mod.name)
        if triangles(mesh) < 1 or {face.material_index for face in mesh.data.polygons} != original_materials:
            raise RuntimeError(f"Triangle budget would erase a mesh part or material assignment on {mesh.name}")


COLOR_TEXTURE_SLOTS = {
    "baseColorTexture", "emissiveTexture", "diffuseTexture", "sheenColorTexture", "specularColorTexture",
    "diffuseTransmissionColorTexture",
}
NORMAL_TEXTURE_SLOTS = {"normalTexture", "clearcoatNormalTexture"}
IMAGE_FORMATS = {
    "image/png": ("PNG", ".png"),
    "image/jpeg": ("JPEG", ".jpg"),
    "image/webp": ("WEBP", ".webp"),
}


def material_texture_slots(doc):
    pending = list(doc.get("materials", []))
    while pending:
        for slot, value in pending.pop().items():
            if slot == "extras" or not isinstance(value, dict):
                continue
            if slot.endswith("Texture") and "index" in value:
                yield slot, value["index"]
            else:
                pending.append(value)


def texture_image_refs(texture):
    if "source" in texture:
        yield texture, "source"
    for extension in texture.get("extensions", {}).values():
        if isinstance(extension, dict) and "source" in extension:
            yield extension, "source"


def read_texture_glb(path):
    with open(path, "rb") as stream:
        header = stream.read(20)
        magic, version, size, json_len, json_type = struct.unpack("<4sIIII", header)
        if magic != b"glTF" or version != 2 or json_type != 0x4E4F534A:
            raise ValueError("Invalid GLB JSON header")
        doc = json.loads(stream.read(json_len))
        chunk = stream.read(8)
        binary = b""
        if len(chunk) == 8:
            bin_len, bin_type = struct.unpack("<II", chunk)
            if bin_type == 0x004E4942:
                binary = stream.read(bin_len)
                if len(binary) != bin_len:
                    raise ValueError("Truncated GLB BIN chunk")
                binary = binary[:doc["buffers"][0]["byteLength"]]
                chunk = b""
        tail = chunk + stream.read()
        if stream.tell() != size:
            raise ValueError("Invalid GLB file length")
    return doc, binary, tail


def write_texture_glb(path, doc, binary, tail):
    if binary:
        doc["buffers"][0]["byteLength"] = len(binary)
    payload = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    payload += b" " * (-len(payload) % 4)
    padding = b"\x00" * (-len(binary) % 4)
    bin_length = len(binary) + len(padding)
    total_bytes = 20 + len(payload) + (8 + bin_length if bin_length else 0) + len(tail)
    with open(path, "wb") as stream:
        stream.write(struct.pack("<4sIIII", b"glTF", 2, total_bytes, len(payload), 0x4E4F534A))
        stream.write(payload)
        if bin_length:
            stream.write(struct.pack("<II", bin_length, 0x004E4942))
            stream.write(binary)
            stream.write(padding)
        stream.write(tail)


def data_uri_bytes(uri):
    prefix, data = uri.split(",", 1)
    if not prefix.lower().endswith(";base64"):
        raise ValueError("Expected a base64 GLB data URI")
    return prefix[5:-7].lower(), base64.b64decode(data + "=" * (-len(data) % 4), validate=True)


def embedded_image_reader(doc, binary):
    embedded_buffers = {}

    def read(image):
        if "uri" in image:
            mime, payload = data_uri_bytes(image["uri"])
            return image.get("mimeType", mime).lower(), payload
        view = doc["bufferViews"][image["bufferView"]]
        index = view["buffer"]
        buffer = doc["buffers"][index]
        if "uri" in buffer and index not in embedded_buffers:
            embedded_buffers[index] = data_uri_bytes(buffer["uri"])[1]
        data = embedded_buffers.get(index, binary if index == 0 else b"")
        offset, length = view.get("byteOffset", 0), view["byteLength"]
        if offset < 0 or length <= 0 or offset + length > min(len(data), buffer["byteLength"]):
            raise ValueError("Embedded image bufferView exceeds the referenced buffer")
        return image["mimeType"].lower(), data[offset:offset + length]

    return read


def append_buffer_view(doc, binary, payload):
    binary.extend(b"\x00" * (-len(binary) % 4))
    views = doc.setdefault("bufferViews", [])
    index = len(views)
    views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(payload)})
    binary.extend(payload)
    return index


def restore_unbound_textures(input_path, doc, binary):
    """Keep unassigned textures and images that Blender's material exporter omits."""
    source, source_bin, _ = read_texture_glb(input_path)
    if not source.get("images"):
        return
    read_image = embedded_image_reader(source, source_bin)
    textures = source.get("textures", [])
    assigned = {index for _, index in material_texture_slots(source)}
    referenced_images = set()
    image_map = {}
    sampler_map = {}

    def copy_image(index):
        if index not in image_map:
            image = source["images"][index]
            mime, payload = read_image(image)
            record = {key: value for key, value in image.items() if key not in {"uri", "bufferView", "mimeType"}}
            record.update(mimeType=mime, bufferView=append_buffer_view(doc, binary, payload))
            output_images = doc.setdefault("images", [])
            image_map[index] = len(output_images)
            output_images.append(record)
        return image_map[index]

    for index, texture in enumerate(textures):
        for ref, key in texture_image_refs(texture):
            referenced_images.add(ref[key])
        if index in assigned:
            continue
        # These entries are owned by the freshly parsed source document.
        for ref, key in texture_image_refs(texture):
            ref[key] = copy_image(ref[key])
        if "sampler" in texture:
            sampler = texture["sampler"]
            if sampler not in sampler_map:
                output_samplers = doc.setdefault("samplers", [])
                sampler_map[sampler] = len(output_samplers)
                output_samplers.append(source["samplers"][sampler])
            texture["sampler"] = sampler_map[sampler]
        doc.setdefault("textures", []).append(texture)
    for index in range(len(source["images"])):
        if index not in referenced_images:
            copy_image(index)

    if image_map:
        doc.setdefault("buffers", [{"byteLength": len(binary)}])[0]["byteLength"] = len(binary)


@contextmanager
def load_texture_image(path, data_channels):
    image = bpy.data.images.load(path, check_existing=False)
    try:
        image.colorspace_settings.name = "Non-Color" if data_channels else "sRGB"
        if data_channels:
            image.alpha_mode = "CHANNEL_PACKED"
        yield image
    finally:
        bpy.data.images.remove(image)


def image_pixels(image):
    rgba = np.empty(len(image.pixels), dtype=np.float32)
    image.pixels.foreach_get(rgba)
    return rgba.reshape(-1, 4)


def resize_texture_image(image, max_dimension, normal_only):
    width, height = image.size
    ratio = max_dimension / max(width, height)
    image.scale(max(1, round(width * ratio)), max(1, round(height * ratio)))
    if normal_only:
        pixels = image_pixels(image)
        normals = pixels[:, :3] * 2.0 - 1.0
        lengths = np.linalg.norm(normals, axis=1)
        valid = lengths > 1e-6
        normals[valid] /= lengths[valid, None]
        normals[~valid] = [0.0, 0.0, 1.0]
        pixels[:, :3] = np.clip(normals * 0.5 + 0.5, 0.0, 1.0)
        image.pixels.foreach_set(pixels.ravel())


def render_texture(image, scene, path, mime, quality=100):
    settings = scene.render.image_settings
    settings.file_format = IMAGE_FORMATS[mime][0]
    settings.color_mode = "RGB" if mime == "image/jpeg" else "RGBA"
    if mime == "image/png":
        settings.color_depth = "16" if image.is_float else "8"
    settings.quality = quality
    image.save_render(path, scene=scene)
    with open(path, "rb") as stream:
        return stream.read()


def webp_stream_codec(data):
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return None
    offset = 12
    while offset + 8 <= len(data):
        kind, size = struct.unpack_from("<4sI", data, offset)
        end = offset + 8 + size
        if end > len(data):
            return None
        if kind in (b"VP8 ", b"VP8L"):
            return kind
        offset = end + (size % 2)
    return None


def preserves_webp_channels(original, saved_path, data_channels):
    with load_texture_image(saved_path, data_channels) as decoded:
        if tuple(decoded.size) != tuple(original.size):
            return False
        expected, actual = image_pixels(original), image_pixels(decoded)
        if not data_channels:
            expected, actual = expected[:, 3], actual[:, 3]
        # WebP stores 8-bit samples. Transparent pixels in packed data still carry RGB.
        return np.max(np.abs(expected - actual), initial=0.0) <= 0.5 / 255


def compact_texture_views(doc, binary, replacements):
    # Retain indices for every geometry, skin, sparse accessor and extension bufferView.
    protected = set()
    pending = [value for key, value in doc.items() if key != "images"]
    pending.extend(value for image in doc["images"] for key, value in image.items() if key != "bufferView")
    while pending:
        value = pending.pop()
        if isinstance(value, dict):
            if isinstance(value.get("bufferView"), int):
                protected.add(value["bufferView"])
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)

    images_by_view = {}
    for index, image in enumerate(doc["images"]):
        if "bufferView" in image:
            images_by_view.setdefault(image["bufferView"], []).append(index)
    views = doc.get("bufferViews", [])
    compacted = bytearray()
    moved = {}
    for index, view in enumerate(views):
        if view["buffer"] != 0 or doc["buffers"][0].get("uri") is not None:
            continue
        users = images_by_view.get(index, [])
        replacement = replacements.get(users[0]) if users and index not in protected else None
        if replacement and all(replacements.get(img) == replacement for img in users):
            payload = replacement[1]
            moved.update((img, index) for img in users)
        else:
            start = view.get("byteOffset", 0)
            payload = binary[start:start + view["byteLength"]]
            if len(payload) != view["byteLength"]:
                raise ValueError("Cannot compact an out-of-range GLB bufferView")
        compacted.extend(b"\x00" * (-len(compacted) % 4))
        view.update(byteOffset=len(compacted), byteLength=len(payload))
        compacted.extend(payload)

    for index, (mime, data) in replacements.items():
        image = doc["images"][index]
        if index in moved:
            image["bufferView"] = moved[index]
        elif "bufferView" in image and binary:
            image["bufferView"] = append_buffer_view(doc, compacted, data)
        else:
            image.pop("bufferView", None)
            image["uri"] = f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
        image["mimeType"] = mime
    return compacted if compacted else binary


def repack_glb_textures_webp(glb_path, max_dimension=None, encoding="webp", source_path=None):
    """Resize and encode texture images from their glTF slot usage, leaving BIN geometry intact."""
    doc, original_bin, tail = read_texture_glb(glb_path)
    binary = bytearray(original_bin)
    if source_path is not None:
        restore_unbound_textures(source_path, doc, binary)
    images = doc.get("images", [])
    if not images:
        return
    if any(name in view.get("extensions", {})
           for view in doc.get("bufferViews", [])
           for name in ("EXT_meshopt_compression", "KHR_meshopt_compression")):
        raise ValueError("Decode Meshopt geometry before rewriting its GLB texture buffers")

    textures = doc.get("textures", [])
    usages = {}
    for slot, index in material_texture_slots(doc):
        usage = "normal" if slot in NORMAL_TEXTURE_SLOTS else "color" if slot in COLOR_TEXTURE_SLOTS else "data"
        for ref, key in texture_image_refs(textures[index]):
            usages.setdefault(ref[key], set()).add(usage)
    fallbacks = {texture["source"] for texture in textures if "source" in texture and
                 any(ref is not texture for ref, _ in texture_image_refs(texture))}
    read_image = embedded_image_reader(doc, binary)

    replacements = {}
    scene = bpy.data.scenes.new("PressMake Texture Encoding")
    try:
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
        scene.render.dither_intensity = 0.0
        with tempfile.TemporaryDirectory(prefix="pm-glb-textures-") as tmp_dir:
            for index, entry in enumerate(images):
                mime, original = read_image(entry)
                convert = encoding == "webp" and mime != "image/webp" and index not in fallbacks
                if max_dimension is None and not convert:
                    continue
                src = os.path.join(tmp_dir, f"source{IMAGE_FORMATS[mime][1]}")
                with open(src, "wb") as stream:
                    stream.write(original)
                usage = usages.get(index, {"data"})
                data_channels = usage != {"color"}
                with load_texture_image(src, data_channels) as image:
                    longest = max(image.size)
                    if longest < 1:
                        raise ValueError(f"Could not decode GLB texture image {index}")
                    resized = max_dimension is not None and longest > max_dimension
                    if resized:
                        resize_texture_image(image, max_dimension, usage == {"normal"})
                    # WebP is 8-bit. Preserve the source precision of floating-point PNG data.
                    if convert and not image.is_float and max(image.size) <= 16383:
                        target = os.path.join(tmp_dir, "texture.webp")
                        quality = 100 if data_channels else 85
                        encoded = render_texture(image, scene, target, "image/webp", quality)
                        codec = b"VP8L" if data_channels else b"VP8 "
                        if (len(encoded) < len(original) and webp_stream_codec(encoded) == codec and
                                preserves_webp_channels(image, target, data_channels)):
                            replacements[index] = ("image/webp", encoded)
                            continue
                    if resized:
                        target = os.path.join(tmp_dir, f"resized{IMAGE_FORMATS[mime][1]}")
                        encoded = render_texture(image, scene, target, mime)
                        if mime == "image/webp" and data_channels and not preserves_webp_channels(image, target, True):
                            raise ValueError(f"Resizing WebP texture {index} would change packed data channels")
                        replacements[index] = (mime, encoded)
    finally:
        bpy.data.scenes.remove(scene)

    if not replacements and len(binary) == len(original_bin):
        return
    if replacements:
        binary = compact_texture_views(doc, binary, replacements)
    for texture in textures:
        original_source = texture.get("source")
        if replacements.get(original_source, (None,))[0] == "image/webp" and original_source not in fallbacks:
            texture.setdefault("extensions", {})["EXT_texture_webp"] = {"source": original_source}
            texture.pop("source")

    webp_textures = [texture for texture in textures if "EXT_texture_webp" in texture.get("extensions", {})]
    if webp_textures or any(image.get("mimeType") == "image/webp" for image in images):
        used = doc.setdefault("extensionsUsed", [])
        if "EXT_texture_webp" not in used:
            used.append("EXT_texture_webp")
        if any("source" not in texture for texture in webp_textures):
            required = doc.setdefault("extensionsRequired", [])
            if "EXT_texture_webp" not in required:
                required.append("EXT_texture_webp")
    write_texture_glb(glb_path, doc, binary, tail)


def main():
    (
        input_path,
        output_path,
        role,
        target_height,
        auto_rig,
        style_preset,
        style_mode,
        bake_smooth_normals,
        sidecar_out,
        max_triangles,
        max_texture_dimension,
        texture_encoding,
        texture_only,
        rigid_attachments,
        smooth_weights,
    ) = parse_args()
    source_doc = assert_embedded(input_path)
    if texture_only:
        shutil.copyfile(input_path, output_path)
        repack_glb_textures_webp(output_path, max_texture_dimension, texture_encoding)
        return
    if bpy.app.version < (4, 1, 0) and "KHR_materials_pbrSpecularGlossiness" in source_doc.get("extensionsUsed", []):
        raise RuntimeError("Blender 4.1+ is required to convert legacy KHR_materials_pbrSpecularGlossiness materials")
    clear_scene()
    import_actor_scene(input_path)

    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    armatures = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]
    if not meshes:
        raise RuntimeError("Imported GLB has no mesh objects")

    if max_triangles is not None:
        simplify_static_meshes(meshes, max_triangles)
    normalize_meshes(meshes, target_height)
    rigid_attachment_records = []
    if not armatures and role == "humanoid_actor" and auto_rig:
        arm_obj = build_canonical_humanoid_armature(target_height)
        bone_names = {b.name for b in arm_obj.data.bones}
        inv_arm = arm_obj.matrix_world.inverted()
        total_scene_verts = sum(len(m.data.vertices) for m in meshes)
        for m in meshes:
            rigid_bone = None
            if rigid_attachments and len(meshes) > 1:
                pts = [inv_arm @ (m.matrix_world @ v.co) for v in m.data.vertices]
                is_full_body = False
                if pts:
                    span_z = max(p.z for p in pts) - min(p.z for p in pts)
                    if len(pts) >= total_scene_verts * 0.70 and span_z >= target_height * 0.80:
                        is_full_body = True
                if not is_full_body:
                    rigid_bone = classify_rigid_attachment_bone(m.name, bone_names) or classify_rigid_attachment_bone(
                        m.data.name, bone_names
                    )
                    if rigid_bone is None and 4 <= len(pts) < total_scene_verts * 0.45:
                        rigid_bone = _detect_hand_attachment_bone_for_points(pts, arm_obj, target_height)
            if rigid_bone:
                assign_rigid_bone_weights(m, arm_obj, rigid_bone)
                rigid_attachment_records.append({"meshName": m.name, "bone": rigid_bone})
            else:
                detached = assign_segment_weights(
                    m,
                    arm_obj,
                    height=target_height,
                    detect_detached_rigid=rigid_attachments,
                    smooth_weights=smooth_weights,
                )
                rigid_attachment_records.extend(detached)
        armatures = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]

    rig_meta = analyze_actor_rig(meshes, armatures, role, rigid_attachments=rigid_attachment_records)
    apply_material_styling(role, style_preset, style_mode)

    export_options = {"export_draco_mesh_compression_enable": False}
    if "export_meshopt_compression_enable" in bpy.ops.export_scene.gltf.get_rna_type().properties:
        export_options["export_meshopt_compression_enable"] = False
    bpy.ops.export_scene.gltf(
        filepath=output_path,
        export_format="GLB",
        export_yup=True,
        export_skins=True,
        export_apply=False,
        **export_options,
    )

    if texture_encoding == "webp" or max_texture_dimension is not None:
        source_images = input_path if source_doc.get("images") else None
        repack_glb_textures_webp(output_path, max_texture_dimension, texture_encoding, source_path=source_images)
    if bake_smooth_normals:
        bake_gltf_smooth_normals(output_path)
    embed_actor_rig_extras(output_path, rig_meta)
    if sidecar_out:
        update_actor_sidecar(sidecar_out, rig_meta)

    assert_embedded(output_path)
    clear_scene()
    import_blender_gltf(output_path)
    lo, hi = mesh_bounds_world([obj for obj in bpy.context.scene.objects if obj.type == "MESH"])
    tolerance = max(0.002, target_height * 0.005)
    if abs(lo.z) > tolerance or abs(hi.z - target_height) > tolerance:
        raise ValueError(f"Exported actor world heights {lo.z}, {hi.z} differ from 0, {target_height}")


if __name__ == "__main__":
    main()
