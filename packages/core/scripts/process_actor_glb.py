"""PressMake headless Blender 4.0+ 3D actor & prop normalization + auto-rig processor.

Usage (invoked by packages/core/src/actor-pipeline.ts):
  blender --background --factory-startup --disable-autoexec --python-exit-code 1 \
    --python process_actor_glb.py -- <input.glb> <output.glb> <role> <target_height> <auto_rig_0_or_1> <style_preset> \
    [--style-mode stylized-cel|unbound-neon|pbr] [--bake-smooth-normals|--no-bake-smooth-normals]
    [--max-triangles N] [--max-texture-dimension N] \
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

try:
    import bpy
    from mathutils import Matrix, Vector
except ImportError:
    bpy = None
    Matrix = None
    Vector = None

try:
    import numpy as np
except ImportError:
    np = None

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
    bake_smooth_normals = None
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
        elif flag == "--no-bake-smooth-normals":
            bake_smooth_normals = False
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
    if bake_smooth_normals is None:
        bake_smooth_normals = style_mode == "stylized-cel"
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
            if not all(math.isfinite(component) for component in point):
                raise ValueError("Actor contains non-finite world-space vertices")
            for axis in range(3):
                lo[axis] = min(lo[axis], point[axis])
                hi[axis] = max(hi[axis], point[axis])
    return lo, hi


def normalize_meshes(meshes, target_height):
    lo, hi = mesh_bounds_world(meshes)
    height = hi.z - lo.z
    if not math.isfinite(height) or height <= 1e-6:
        raise ValueError("Actor has no measurable vertical extent")
    origin = Vector((lo.x / 2 + hi.x / 2, lo.y / 2 + hi.y / 2, lo.z))
    # Transform a common parent so animated roots, skins and their inverse binds stay together.
    roots = [obj for obj in bpy.context.scene.objects if obj.parent is None]
    frame = bpy.data.objects.new("PressMakeNormalization", None)
    bpy.context.collection.objects.link(frame)
    for obj in roots:
        obj.parent = frame
    frame.matrix_world = Matrix.Scale(target_height / height, 4) @ Matrix.Translation(-origin)
    bpy.context.view_layer.update()


def default_humanoid_proportions(height: float = 1.75) -> dict:
    h = float(height) if height and math.isfinite(height) and height > 1e-6 else 1.75
    s = 1.0 / 1.75
    return {
        "height": h,
        "crotch_ratio": 0.89 * s,
        "hips_ratio": 0.92 * s,
        "spine_ratio": 1.06 * s,
        "spine1_ratio": 1.24 * s,
        "spine2_ratio": 1.40 * s,
        "shoulder_ratio": 1.44 * s,
        "neck_ratio": 1.49 * s,
        "head_ratio": 1.56 * s,
        "head_height_ratio": 1.0 - (1.56 * s),
        "shoulder_half_width_ratio": 0.19 * s,
        "clavicle_root_x_ratio": 0.05 * s,
        "hip_half_width_ratio": 0.11 * s,
        "foot_half_width_ratio": 0.12 * s,
        "torso_half_width_ratio": 0.14 * s,
        "torso_depth_ratio": 0.13 * s,
        "head_half_width_ratio": 0.11 * s,
        "neck_half_width_ratio": 0.055 * s,
        "leg_half_width_ratio": 0.07 * s,
        "arm_angle_rad": math.atan2(-0.48, 0.53),
        "arm_length_ratio": math.hypot(0.53, 0.48) * s,
        "thigh_ratio": 0.90 * s,
        "knee_ratio": 0.49 * s,
        "ankle_ratio": 0.09 * s,
        "foot_ratio": 0.02 * s,
        "confidence": 0.0,
    }


def _clamp_val(val: float, lo: float, hi: float) -> float:
    return lo if val < lo else (hi if val > hi else val)


def _percentile_sorted(sorted_vals, q: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return float(sorted_vals[0])
    pos = _clamp_val(q, 0.0, 1.0) * (len(sorted_vals) - 1)
    lo_idx = int(math.floor(pos))
    hi_idx = min(len(sorted_vals) - 1, lo_idx + 1)
    frac = pos - lo_idx
    return float(sorted_vals[lo_idx]) * (1.0 - frac) + float(sorted_vals[hi_idx]) * frac


def _extract_xyz(pt):
    if hasattr(pt, "x"):
        return float(pt.x), float(pt.y), float(pt.z)
    return float(pt[0]), float(pt[1]), float(pt[2])


def _cluster_1d_sorted(sorted_vals, gap_tol: float):
    if not sorted_vals:
        return []
    clusters = [[sorted_vals[0]]]
    for v in sorted_vals[1:]:
        if v - clusters[-1][-1] > gap_tol:
            clusters.append([v])
        else:
            clusters[-1].append(v)
    return clusters


def estimate_humanoid_proportions_from_points(points, height: float) -> dict:
    """Estimate adaptive humanoid skeleton proportions via 40 horizontal Z-slices.

    Pure-math implementation (no bpy/numpy dependency) supporting 1:2 chibi big-head
    proportions, 1:7.5 realistic adults, T-pose/A-pose/arms-down arm angles, and
    smooth fallback to default proportions on ambiguous or degenerate meshes.
    """
    defaults = default_humanoid_proportions(height)
    h = defaults["height"]
    if not points:
        return defaults

    pts = []
    for pt in points:
        x, y, z = _extract_xyz(pt)
        if math.isfinite(x) and math.isfinite(y) and math.isfinite(z):
            pts.append((x, y, z))
    if len(pts) < 16:
        return defaults

    z_min = min(p[2] for p in pts)
    z_max = max(p[2] for p in pts)
    span_z = z_max - z_min
    if not math.isfinite(span_z) or span_z <= 1e-6:
        return defaults

    mid_xs = sorted(p[0] for p in pts if 0.15 <= (p[2] - z_min) / span_z <= 0.85)
    if not mid_xs:
        mid_xs = sorted(p[0] for p in pts)
    cx = mid_xs[len(mid_xs) // 2]

    num_slices = 40
    raw_bins = [[] for _ in range(num_slices)]
    for x, y, z in pts:
        u = (z - z_min) / span_z
        idx = min(num_slices - 1, max(0, int(u * num_slices)))
        raw_bins[idx].append((x - cx, y, u))

    slice_stats = []
    for i in range(num_slices):
        bucket = raw_bins[i]
        if len(bucket) < 3:
            u_mid = (i + 0.5) / num_slices
            bucket = [
                (x - cx, y, (z - z_min) / span_z)
                for x, y, z in pts
                if abs(((z - z_min) / span_z) - u_mid) <= 0.0375
            ]
        if not bucket:
            slice_stats.append(None)
            continue
        dxs = sorted(item[0] for item in bucket)
        dys = sorted(item[1] for item in bucket)
        if len(dxs) >= 30:
            total_w = max(0.0, _percentile_sorted(dxs, 0.98) - _percentile_sorted(dxs, 0.02))
            y_span = max(0.0, _percentile_sorted(dys, 0.98) - _percentile_sorted(dys, 0.02))
        else:
            total_w = max(0.0, dxs[-1] - dxs[0])
            y_span = max(0.0, dys[-1] - dys[0])

        left_vals = []
        right_vals = []
        best_k = None
        best_gap = 0.0
        for k in range(len(dxs) - 1):
            g = dxs[k + 1] - dxs[k]
            mid = 0.5 * (dxs[k] + dxs[k + 1])
            if abs(mid) <= max(0.05 * span_z, 0.20 * total_w) and g > best_gap:
                best_gap = g
                best_k = k

        leg_split = False
        if best_k is not None and best_gap >= max(0.02 * span_z, 0.08 * total_w):
            left_vals = dxs[: best_k + 1]
            right_vals = dxs[best_k + 1 :]
            if (
                len(left_vals) >= 2
                and len(right_vals) >= 2
                and len(left_vals) >= 0.15 * len(dxs)
                and len(right_vals) >= 0.15 * len(dxs)
            ):
                side_gaps = [left_vals[m + 1] - left_vals[m] for m in range(len(left_vals) - 1)] + [
                    right_vals[m + 1] - right_vals[m] for m in range(len(right_vals) - 1)
                ]
                max_side_gap = max(side_gaps) if side_gaps else 0.0
                left_span = left_vals[-1] - left_vals[0]
                right_span = right_vals[-1] - right_vals[0]
                if left_span > 1e-4 and right_span > 1e-4 and best_gap >= 1.35 * max_side_gap:
                    leg_split = True

        # Exclude detached side arm clusters while keeping hollow torso/head rings intact
        arm_gap_tol = max(0.032 * span_z, 0.12 * total_w)
        clusters = _cluster_1d_sorted(dxs, arm_gap_tol)
        if not leg_split and len(clusters) >= 3:
            # Keep any clusters near the midline together as the torso/head core;
            # only treat strictly separated far-left and far-right clusters as detached arms.
            core_parts = [
                c
                for c in clusters
                if min(abs(c[0]), abs(c[-1])) <= max(0.11 * span_z, 0.32 * total_w)
                or (c[0] <= 0 <= c[-1])
            ]
            if core_parts and len(core_parts) < len(clusters):
                core_w = max(0.0, max(c[-1] for c in core_parts) - min(c[0] for c in core_parts))
            else:
                core_w = total_w
        elif not leg_split:
            core_w = total_w
        else:
            core_cluster = min(clusters, key=lambda c: abs(0.5 * (c[0] + c[-1])))
            core_w = max(0.0, core_cluster[-1] - core_cluster[0])
        slice_stats.append({
            "u": (i + 0.5) / num_slices,
            "total_w": total_w,
            "core_w": core_w,
            "y_span": y_span,
            "leg_split": leg_split,
            "clusters": clusters,
            "left_center": (sum(left_vals) / len(left_vals)) if left_vals else 0.0,
            "right_center": (sum(right_vals) / len(right_vals)) if right_vals else 0.0,
        })

    populated_indices = [i for i, st in enumerate(slice_stats) if st is not None]
    if len(populated_indices) < 8:
        return defaults

    for i in range(num_slices):
        if slice_stats[i] is None:
            nearest = min(populated_indices, key=lambda j: abs(j - i))
            copied = dict(slice_stats[nearest])
            copied["u"] = (i + 0.5) / num_slices
            slice_stats[i] = copied

    total_ws = [st["total_w"] for st in slice_stats]
    core_ws = [st["core_w"] for st in slice_stats]
    smooth_core = [
        core_ws[i] if i == 0 or i == num_slices - 1 else 0.15 * core_ws[i - 1] + 0.70 * core_ws[i] + 0.15 * core_ws[i + 1]
        for i in range(num_slices)
    ]
    smooth_total = [
        total_ws[i] if i == 0 or i == num_slices - 1 else 0.15 * total_ws[i - 1] + 0.70 * total_ws[i] + 0.15 * total_ws[i + 1]
        for i in range(num_slices)
    ]

    # 1) Crotch / leg-split detection in 0.25..0.58 * height (checking transition into merged pelvis)
    crotch_u = defaults["crotch_ratio"]
    crotch_conf = 0.0
    hip_half_w_est = defaults["hip_half_width_ratio"] * span_z
    crotch_candidates = []
    for i in range(6, min(num_slices - 3, int(0.58 * num_slices) + 1)):
        u_val = (i + 1) / num_slices
        if u_val < 0.22 or u_val > 0.60:
            continue
        splits_below = sum(1 for j in range(max(0, i - 3), i + 1) if slice_stats[j]["leg_split"])
        merged_above = sum(1 for j in range(i + 1, min(num_slices, i + 5)) if not slice_stats[j]["leg_split"])
        if slice_stats[i]["leg_split"] and splits_below >= 2 and merged_above >= 2:
            crotch_candidates.append(i)
    if crotch_candidates:
        best_crotch_i = crotch_candidates[-1]
        crotch_u = _clamp_val((best_crotch_i + 1) / num_slices, 0.25, 0.58)
        crotch_conf = 1.0
        leg_samples = [
            0.5 * (abs(slice_stats[j]["left_center"]) + abs(slice_stats[j]["right_center"]))
            for j in range(max(1, best_crotch_i - 4), best_crotch_i + 1)
            if slice_stats[j]["leg_split"]
        ]
        if leg_samples:
            hip_half_w_est = _clamp_val(sum(leg_samples) / len(leg_samples), 0.04 * span_z, 0.14 * span_z)

    crotch_eff = crotch_conf * crotch_u + (1.0 - crotch_conf) * defaults["crotch_ratio"]
    hips_u = _clamp_val(crotch_eff + 0.025, 0.25, 0.62)

    # 2) Neck constriction detection (top-down search separating head dome above from shoulder plateau below)
    min_neck_i = max(int(0.42 * num_slices), int((crotch_eff + 0.10) * num_slices))
    max_neck_i = min(num_slices - 4, int(0.92 * num_slices))
    neck_candidates = []
    for i in range(max_neck_i, min_neck_i - 1, -1):
        w_here = smooth_core[i]
        if w_here <= 1e-5:
            continue
        is_valley = (
            w_here <= smooth_core[i - 1] + 0.008 * span_z
            and w_here <= smooth_core[i + 1] + 0.008 * span_z
        )
        if not is_valley:
            continue
        w_head_above = max(smooth_core[j] for j in range(i + 1, num_slices - 1))
        w_shoulder_below = max(smooth_total[j] for j in range(max(0, i - 6), i))
        w_core_below = max(smooth_core[j] for j in range(max(0, i - 6), i))
        if w_head_above >= w_here * 1.15 and (w_shoulder_below >= w_here * 1.15 or w_core_below >= w_here * 1.12):
            prom = min((w_head_above - w_here) / w_here, (max(w_shoulder_below, w_core_below) - w_here) / w_here)
            if prom >= 0.15:
                neck_candidates.append((i, prom))

    neck_conf = 0.0
    neck_est_u = defaults["neck_ratio"]
    if neck_candidates:
        strong = [cand for cand in neck_candidates if cand[1] >= 0.22]
        chosen_i, chosen_prom = strong[0] if strong else max(neck_candidates, key=lambda c: c[1])
        neck_est_u = _clamp_val((chosen_i + 0.5) / num_slices, max(hips_u + 0.14, 0.44), 0.92)
        neck_conf = _clamp_val((chosen_prom - 0.15) / 0.35 + 0.55, 0.4, 1.0)

    neck_u = _clamp_val(
        neck_conf * neck_est_u + (1.0 - neck_conf) * defaults["neck_ratio"],
        max(hips_u + 0.12, 0.44),
        0.92,
    )
    head_u = min(0.95, neck_u + _clamp_val(0.13 * (1.0 - neck_u), 0.025, 0.060))

    torso_u = neck_u - hips_u
    spine_u = hips_u + 0.24 * torso_u
    spine1_u = hips_u + 0.56 * torso_u
    spine2_u = hips_u + 0.84 * torso_u

    # 3) Shoulder plateau detection below neck
    sh_lo = max(1, int((hips_u + 0.52 * torso_u) * num_slices))
    sh_hi = max(sh_lo + 1, int(neck_u * num_slices))
    neck_i_eff = min(num_slices - 2, max(1, int(neck_u * num_slices)))
    w_neck_eff = smooth_core[neck_i_eff]
    max_upper_total = max(smooth_total[j] for j in range(sh_lo, sh_hi))
    shoulder_u = _clamp_val(neck_u - max(0.025, 0.09 * torso_u), spine1_u + 0.015, neck_u - 0.012)
    shoulder_conf = 0.0
    if max_upper_total > w_neck_eff * 1.15:
        threshold_w = w_neck_eff + 0.45 * (max_upper_total - w_neck_eff)
        best_sh_i = None
        best_jump = -1.0
        for j in range(sh_hi - 1, sh_lo - 1, -1):
            jump = smooth_total[j] - smooth_total[j + 1]
            if smooth_total[j] >= threshold_w and jump > best_jump:
                best_jump = jump
                best_sh_i = j
                if smooth_total[j] >= w_neck_eff + 0.65 * (max_upper_total - w_neck_eff):
                    break
        if best_sh_i is not None:
            sh_est_u = _clamp_val((best_sh_i + 0.5) / num_slices, spine1_u + 0.015, neck_u - 0.012)
            shoulder_conf = 1.0
            shoulder_u = _clamp_val(
                shoulder_conf * sh_est_u + (1.0 - shoulder_conf) * shoulder_u,
                spine1_u + 0.015,
                neck_u - 0.012,
            )

    sh_i = min(num_slices - 1, max(0, int(shoulder_u * num_slices)))
    chest_lo = max(1, sh_i - 3)
    chest_ws = sorted(core_ws[chest_lo : max(chest_lo + 1, sh_i)])
    chest_w = chest_ws[len(chest_ws) // 2] if chest_ws else core_ws[sh_i]
    # Cap shoulder core width by 1.28x chest width so horizontal T-pose arms do not inflate shoulder X.
    sh_core_capped = min(core_ws[sh_i], chest_w * 1.28) if chest_w > 1e-5 else core_ws[sh_i]
    torso_half_w_est = _clamp_val(0.5 * chest_w, 0.055 * span_z, 0.22 * span_z)
    sh_half_w_est = _clamp_val(0.5 * (0.55 * chest_w + 0.45 * sh_core_capped), 0.055 * span_z, 0.22 * span_z)
    shoulder_half_w_ratio = sh_half_w_est / span_z

    head_ws = [core_ws[j] for j in range(min(num_slices - 1, int(head_u * num_slices)), num_slices - 1)]
    head_half_w_ratio = _clamp_val((0.5 * max(head_ws) if head_ws else defaults["head_half_width_ratio"] * span_z) / span_z, 0.04, 0.30)
    neck_half_w_ratio = _clamp_val((0.5 * w_neck_eff) / span_z, 0.02, 0.14)
    torso_depths = [slice_stats[j]["y_span"] for j in range(max(0, int(hips_u * num_slices)), sh_i + 1)]
    torso_depth_ratio = _clamp_val((0.5 * (sum(torso_depths) / len(torso_depths)) if torso_depths else defaults["torso_depth_ratio"] * span_z) / span_z, 0.04, 0.18)

    # 4) Arm pose angle & arm reach from lateral points outside central torso
    arm_z_lo = max(crotch_eff - 0.02, shoulder_u - 0.55)
    arm_z_hi = min(neck_u + 0.02, shoulder_u + 0.14)
    lateral_thresh = max(shoulder_half_w_ratio * 1.12, torso_half_w_est / span_z * 1.15)
    arm_pts = []
    for j in range(num_slices):
        st = slice_stats[j]
        if st["u"] < arm_z_lo or st["u"] > arm_z_hi:
            continue
        clusters = st["clusters"]
        core_c = min(clusters, key=lambda c: abs(0.5 * (c[0] + c[-1])))
        core_edge = max(abs(core_c[0]), abs(core_c[-1])) / span_z
        slice_thresh = min(lateral_thresh, max(core_edge * 1.05, torso_half_w_est / span_z * 1.08)) if len(clusters) >= 3 else lateral_thresh
        for x, y, z in pts:
            u = (z - z_min) / span_z
            if abs(u - st["u"]) > (0.65 / num_slices):
                continue
            ax = abs(x - cx) / span_z
            if ax > slice_thresh:
                arm_pts.append((ax, u))

    arm_angle = defaults["arm_angle_rad"]
    arm_len_ratio = defaults["arm_length_ratio"]
    arm_conf = 0.0
    if len(arm_pts) >= 6 and (crotch_conf > 0.0 or neck_conf > 0.0 or shoulder_conf > 0.0):
        arm_pts.sort(key=lambda item: math.hypot(max(0.0, item[0] - shoulder_half_w_ratio), item[1] - shoulder_u))
        outer_start = max(0, int(0.65 * len(arm_pts)))
        outer = arm_pts[outer_start:]
        if len(outer) >= 2:
            outer_x = sum(p[0] for p in outer) / len(outer)
            outer_z = sum(p[1] for p in outer) / len(outer)
            dx = max(0.015, outer_x - shoulder_half_w_ratio)
            dz = outer_z - shoulder_u
            arm_angle = _clamp_val(math.atan2(dz, dx), -1.45, 0.25)
            reaches = sorted(math.hypot(max(0.0, ax - shoulder_half_w_ratio), az - shoulder_u) for ax, az in arm_pts)
            arm_len_ratio = _clamp_val(_percentile_sorted(reaches, 0.98), 0.14, 0.50)
            arm_conf = 1.0
    if arm_conf < 1.0:
        # Scale fallback arm length proportionally to torso height
        arm_len_ratio = _clamp_val(defaults["arm_length_ratio"] * (torso_u / max(0.15, defaults["neck_ratio"] - defaults["hips_ratio"])), 0.16, 0.48)

    thigh_u = max(0.14, min(hips_u - 0.010, hips_u * 0.97))
    ankle_u = min(0.052, thigh_u * 0.22)
    knee_u = ankle_u + 0.48 * (thigh_u - ankle_u)
    foot_u = min(0.012, ankle_u * 0.35)
    overall_conf = 0.4 * crotch_conf + 0.4 * neck_conf + 0.2 * max(shoulder_conf, arm_conf)

    # Smooth blend back to defaults when features are weak/ambiguous
    blend = 1.0 if overall_conf >= 0.45 else _clamp_val(overall_conf / 0.45, 0.0, 1.0)
    if blend < 1.0:
        hips_u = blend * hips_u + (1.0 - blend) * defaults["hips_ratio"]
        neck_u = blend * neck_u + (1.0 - blend) * defaults["neck_ratio"]
        head_u = min(0.95, neck_u + _clamp_val(0.13 * (1.0 - neck_u), 0.025, 0.060))
        torso_u = neck_u - hips_u
        spine_u = hips_u + 0.24 * torso_u
        spine1_u = hips_u + 0.56 * torso_u
        spine2_u = hips_u + 0.84 * torso_u
        shoulder_u = _clamp_val(blend * shoulder_u + (1.0 - blend) * defaults["shoulder_ratio"], spine1_u + 0.015, neck_u - 0.012)
        thigh_u = max(0.14, min(hips_u - 0.010, hips_u * 0.97))
        ankle_u = min(0.052, thigh_u * 0.22)
        knee_u = ankle_u + 0.48 * (thigh_u - ankle_u)
        foot_u = min(0.012, ankle_u * 0.35)
        arm_angle = blend * arm_angle + (1.0 - blend) * defaults["arm_angle_rad"]
        arm_len_ratio = blend * arm_len_ratio + (1.0 - blend) * defaults["arm_length_ratio"]
        shoulder_half_w_ratio = blend * shoulder_half_w_ratio + (1.0 - blend) * defaults["shoulder_half_width_ratio"]

    hip_half_w_ratio = _clamp_val(hip_half_w_est / span_z, 0.04, 0.14)
    foot_half_w_ratio = _clamp_val(hip_half_w_ratio * 1.08, 0.045, 0.15)
    return {
        "height": h,
        "crotch_ratio": crotch_eff,
        "hips_ratio": hips_u,
        "spine_ratio": spine_u,
        "spine1_ratio": spine1_u,
        "spine2_ratio": spine2_u,
        "shoulder_ratio": shoulder_u,
        "neck_ratio": neck_u,
        "head_ratio": head_u,
        "head_height_ratio": 1.0 - head_u,
        "shoulder_half_width_ratio": shoulder_half_w_ratio,
        "clavicle_root_x_ratio": _clamp_val(shoulder_half_w_ratio * 0.26, 0.02, 0.06),
        "hip_half_width_ratio": hip_half_w_ratio,
        "foot_half_width_ratio": foot_half_w_ratio,
        "torso_half_width_ratio": _clamp_val(torso_half_w_est / span_z, 0.055, 0.22),
        "torso_depth_ratio": torso_depth_ratio,
        "head_half_width_ratio": head_half_w_ratio,
        "neck_half_width_ratio": neck_half_w_ratio,
        "leg_half_width_ratio": _clamp_val(hip_half_w_ratio * 0.65, 0.025, 0.09),
        "arm_angle_rad": arm_angle,
        "arm_length_ratio": arm_len_ratio,
        "thigh_ratio": thigh_u,
        "knee_ratio": knee_u,
        "ankle_ratio": ankle_u,
        "foot_ratio": foot_u,
        "confidence": overall_conf,
    }


# Blender imports +Z-forward Y-up glTF actors facing -Y with +Z up:
# in this right-handed frame (+Z cross -Y = +X), character left ("l") is +X (+1.0)
# and character right ("r") is -X (-1.0).
HUMANOID_SIDE_SIGNS = ((1.0, "l"), (-1.0, "r"))


def side_for_armature_x(x: float, margin: float = 0.0):
    if x > margin:
        return "l"
    if x < -margin:
        return "r"
    return None


def disallowed_side_for_armature_x(x: float, margin: float = 0.0):
    return side_for_armature_x(-x, margin)


def build_canonical_humanoid_armature(height, proportions=None):
    p = dict(default_humanoid_proportions(height))
    if proportions:
        p.update(proportions)
    h = float(height)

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

    hips_z = p["hips_ratio"] * h
    spine_z = p["spine_ratio"] * h
    spine1_z = p["spine1_ratio"] * h
    spine2_z = p["spine2_ratio"] * h
    shoulder_z = p["shoulder_ratio"] * h
    neck_z = p["neck_ratio"] * h
    head_z = p["head_ratio"] * h
    root_top_z = min(0.1 * (h / 1.75), p["thigh_ratio"] * h * 0.35)

    add_bone("root", (0, 0, 0), (0, 0, root_top_z))
    add_bone("hips", (0, 0, hips_z), (0, 0, spine_z), "root")
    add_bone("spine", (0, 0, spine_z), (0, 0, spine1_z), "hips")
    add_bone("spine1", (0, 0, spine1_z), (0, 0, spine2_z), "spine")
    add_bone("spine2", (0, 0, spine2_z), (0, 0, neck_z), "spine1")
    add_bone("neck", (0, 0, neck_z), (0, 0, head_z), "spine2")
    add_bone("head", (0, 0, head_z), (0, 0, h), "neck")

    clav_root_x = p["clavicle_root_x_ratio"] * h
    shoulder_x = p["shoulder_half_width_ratio"] * h
    hip_x = p["hip_half_width_ratio"] * h
    foot_x = p["foot_half_width_ratio"] * h
    thigh_z = p["thigh_ratio"] * h
    knee_z = p["knee_ratio"] * h
    ankle_z = p["ankle_ratio"] * h
    foot_z = p["foot_ratio"] * h

    arm_len = p["arm_length_ratio"] * h
    arm_angle = p["arm_angle_rad"]
    ux = math.cos(arm_angle)
    uz = math.sin(arm_angle)
    upper_len = 0.425 * arm_len
    lower_len = 0.395 * arm_len
    hand_len = 0.180 * arm_len
    hand_scale = arm_len / max(1e-6, 0.4087 * 1.75)
    foot_len_y = max(0.08 * h, 0.14 * (h / 1.75))
    toe_len_y = max(0.04 * h, 0.08 * (h / 1.75))

    for side, sfx in HUMANOID_SIDE_SIGNS:
        sh_pt = (side * shoulder_x, 0.0, shoulder_z)
        el_pt = (sh_pt[0] + side * upper_len * ux, 0.0, sh_pt[2] + upper_len * uz)
        wr_pt = (el_pt[0] + side * lower_len * ux, 0.0, el_pt[2] + lower_len * uz)
        ht_pt = (wr_pt[0] + side * hand_len * ux, 0.0, wr_pt[2] + hand_len * uz)

        add_bone(f"clavicle_{sfx}", (side * clav_root_x, 0.0, shoulder_z), sh_pt, "spine2")
        add_bone(f"upperarm_{sfx}", sh_pt, el_pt, f"clavicle_{sfx}")
        add_bone(f"lowerarm_{sfx}", el_pt, wr_pt, f"upperarm_{sfx}")
        add_bone(f"hand_{sfx}", wr_pt, ht_pt, f"lowerarm_{sfx}")

        add_bone(f"thigh_{sfx}", (side * hip_x, 0.0, thigh_z), (side * foot_x, 0.0, knee_z), "hips")
        add_bone(f"calf_{sfx}", (side * foot_x, 0.0, knee_z), (side * foot_x, 0.0, ankle_z), f"thigh_{sfx}")
        add_bone(f"foot_{sfx}", (side * foot_x, 0.0, ankle_z), (side * foot_x, -foot_len_y, foot_z), f"calf_{sfx}")
        add_bone(f"toe_{sfx}", (side * foot_x, -foot_len_y, foot_z), (side * foot_x, -(foot_len_y + toe_len_y), foot_z), f"foot_{sfx}")

        palm_mid = (
            0.5 * (wr_pt[0] + ht_pt[0]),
            0.0,
            0.5 * (wr_pt[2] + ht_pt[2]),
        )
        idx1_head = (wr_pt[0] + side * 0.75 * hand_len * ux, -0.02 * hand_scale, wr_pt[2] + 0.75 * hand_len * uz)
        idx1_tail = (idx1_head[0] + side * 0.45 * hand_len * ux, -0.03 * hand_scale, idx1_head[2] + 0.45 * hand_len * uz)
        idx2_tail = (idx1_tail[0] + side * 0.25 * hand_len * ux, -0.03 * hand_scale, idx1_tail[2] + 0.25 * hand_len * uz)
        th1_head = (wr_pt[0] + side * 0.40 * hand_len * ux, -0.03 * hand_scale, wr_pt[2] + 0.40 * hand_len * uz + 0.02 * hand_scale)
        th1_tail = (th1_head[0] + side * 0.25 * hand_len * ux, -0.08 * hand_scale, th1_head[2] + 0.25 * hand_len * uz)

        add_bone(f"index1_{sfx}", idx1_head, idx1_tail, f"hand_{sfx}")
        add_bone(f"index2_{sfx}", idx1_tail, idx2_tail, f"index1_{sfx}")
        add_bone(f"thumb1_{sfx}", th1_head, th1_tail, f"hand_{sfx}")
        add_bone(f"hand_item_{sfx}", palm_mid, (palm_mid[0], palm_mid[1] - max(0.04 * h, 0.08 * hand_scale), palm_mid[2]), f"hand_{sfx}")

    torso_d = p["torso_depth_ratio"] * h
    cape_top_z = 0.5 * (spine2_z + neck_z)
    cape_mid_z = spine1_z
    cape_tip_z = hips_z
    for name, parent, start, end in [
        ("board_socket", "root", (0, 0, max(0.01, root_top_z * 0.2)), (0, -max(0.05, 0.06 * h), max(0.01, root_top_z * 0.2))),
        ("backpack_socket", "spine2", (0, torso_d, spine2_z), (0, torso_d + max(0.04, 0.04 * h), spine2_z)),
        ("cape_root", "spine2", (0, torso_d * 0.92, cape_top_z), (0, torso_d * 1.45, cape_mid_z)),
        ("cape_mid", "cape_root", (0, torso_d * 1.45, cape_mid_z), (0, torso_d * 1.75, 0.5 * (cape_mid_z + cape_tip_z))),
        ("cape_tip", "cape_mid", (0, torso_d * 1.75, 0.5 * (cape_mid_z + cape_tip_z)), (0, torso_d * 2.05, cape_tip_z)),
    ]:
        add_bone(name, Vector(start), Vector(end), parent)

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
TORSO_HEAD_BONES = frozenset({
    "hips", "spine", "spine1", "spine2", "neck", "head",
})
LEG_FOOT_BONES = frozenset({
    "thigh_l", "thigh_r", "calf_l", "calf_r", "foot_l", "foot_r", "toe_l", "toe_r",
})
CORE_BODY_BONES = frozenset({
    "hips", "spine", "spine1", "spine2", "neck", "head",
    "thigh_l", "thigh_r", "calf_l", "calf_r", "foot_l", "foot_r",
})


def _tokenize_attachment_name(name: str):
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name or "")
    return [tok for tok in re.split(r"[^a-z0-9]+", spaced.lower()) if tok]


def classify_rigid_attachment_bone(name: str, bone_names, geometry_side=None):
    tokens = _tokenize_attachment_name(name)
    if not tokens or any(tok in BODY_EXCLUDE_TOKENS for tok in tokens):
        return None
    left = "left" in tokens or "l" in tokens
    right = "right" in tokens or "r" in tokens
    side = ("l" if left else "r") if left != right else geometry_side
    for tok in tokens:
        if tok in SHIELD_TOKENS or any(tok.endswith(sfx) and len(tok) > len(sfx) for sfx in SHIELD_SUFFIXES):
            sfx = side or "l"
            return next((bone for bone in (f"hand_item_{sfx}", f"lowerarm_{sfx}", f"hand_{sfx}") if bone in bone_names), None)
    for tok in tokens:
        if tok in WEAPON_EXCLUDE_TOKENS:
            continue
        if tok in WEAPON_TOKENS or any(tok.endswith(sfx) and len(tok) > len(sfx) for sfx in WEAPON_SUFFIXES):
            sfx = side or "r"
            return next((bone for bone in (f"hand_item_{sfx}", f"hand_{sfx}") if bone in bone_names), None)
    return None


def _point_segment_distance_xyz(px, py, pz, ax, ay, az, bx, by, bz):
    abx, aby, abz = bx - ax, by - ay, bz - az
    denom = max(1e-6, abx * abx + aby * aby + abz * abz)
    t = max(0.0, min(1.0, ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / denom))
    dx = px - (ax + abx * t)
    dy = py - (ay + aby * t)
    dz = pz - (az + abz * t)
    return math.sqrt(dx * dx + dy * dy + dz * dz)


def _point_segment_distance(point, a, b):
    px, py, pz = _extract_xyz(point)
    ax, ay, az = _extract_xyz(a)
    bx, by, bz = _extract_xyz(b)
    return _point_segment_distance_xyz(px, py, pz, ax, ay, az, bx, by, bz)


def _detect_hand_attachment_bone_from_bones(points, bones, height):
    if len(points) < 3:
        return None
    pts = [_extract_xyz(pt) for pt in points]
    s = float(height) / 1.75
    min_x = min(p[0] for p in pts)
    max_x = max(p[0] for p in pts)
    min_z = min(p[2] for p in pts)
    max_z = max(p[2] for p in pts)
    cx = sum(p[0] for p in pts) / len(pts)
    cz = sum(p[2] for p in pts) / len(pts)

    bone_segs = {}
    for name, seg in bones.items():
        bone_segs[name] = (_extract_xyz(seg[0]), _extract_xyz(seg[1]))

    hips_z_limit = bone_segs["hips"][0][2] * 0.55 if "hips" in bone_segs else float(height) * 0.25
    shoulder_xs = [abs(bone_segs[n][0][0]) for n in ("upperarm_l", "upperarm_r") if n in bone_segs]
    torso_x_limit = (max(shoulder_xs) * 1.15) if shoulder_xs else (0.22 * s)
    if (max_z - min_z) >= float(height) * 0.82 and abs(cx) < 0.25 * s:
        return None
    # Require the attachment to sit outside the central torso column and reach at least waist/hand height
    # (allowing long downward-pointing blades whose centroid sits low while the hilt is in the hand).
    if abs(cx) < torso_x_limit or max_z < min(float(height) * 0.30, hips_z_limit):
        return None

    # Compare against torso/head core rather than leg/foot bones so long handheld weapons whose tip
    # drops near the calf/ankle are never rejected in favor of foot_l/foot_r.
    torso_bones = [name for name in TORSO_HEAD_BONES if name in bone_segs]
    if not torso_bones:
        torso_bones = [name for name in CORE_BODY_BONES if name in bone_segs]
    if not torso_bones:
        return None

    def min_dist_to(names):
        best = float("inf")
        for name in names:
            (ax, ay, az), (bx, by, bz) = bone_segs[name]
            for px, py, pz in pts:
                d = _point_segment_distance_xyz(px, py, pz, ax, ay, az, bx, by, bz)
                if d < best:
                    best = d
        return best

    torso_dist = min_dist_to(torso_bones)
    threshold = 0.26 * s
    # Facing -Y with +Z up: -X is character's right ("r"), +X is character's left ("l").
    side = side_for_armature_x(cx)
    if side is None:
        return None
    cy = sum(p[1] for p in pts) / len(pts)
    if any(_point_segment_distance((cx, cy, cz), *bone_segs[name]) <= 0.10 * float(height)
           for name in LEG_FOOT_BONES if name.endswith(f"_{side}") and name in bone_segs):
        return None
    hands = [name for name in (f"hand_item_{side}", f"hand_{side}") if name in bone_segs]
    forearm = f"lowerarm_{side}"
    hand_dist = min_dist_to(hands)
    if hand_dist <= threshold and hand_dist < torso_dist:
        return hands[0]
    if forearm in bone_segs:
        arm_dist = min_dist_to([forearm])
        if arm_dist <= threshold and arm_dist < torso_dist:
            return forearm
    return None


def _detect_hand_attachment_bone_for_points(points, arm_obj, height):
    bones = {b.name: (b.head_local.copy(), b.tail_local.copy()) for b in arm_obj.data.bones}
    return _detect_hand_attachment_bone_from_bones(points, bones, height)


def classify_fused_hand_protrusions(points, bones, height, proportions=None, excluded_indices=None, bind_rigid=True):
    """Identify lateral hand-extended rigid protrusions on a fused humanoid mesh.

    Returns a dict with:
      - leg_excluded_indices: set of vertex indices laterally outside the leg column that must never
        receive thigh/calf/foot/toe weights.
      - rigid_protrusion_bone: {vertex_idx: hand_item_l/r or hand_l/r} for lateral protrusions hanging
        below waist/hand height outside the leg column (e.g. fused greatsword/staff blades).
      - auto_rig_warning: diagnostic message when a fused weapon/protrusion reaches the knee/ankle
        zone, recommending autoRig=false + rigid-body secondary motion.
    """
    h = max(1e-4, float(height))
    p_dict = dict(default_humanoid_proportions(h))
    if proportions:
        p_dict.update(proportions)

    excluded = set(excluded_indices) if excluded_indices else set()
    bone_segs = {name: (_extract_xyz(seg[0]), _extract_xyz(seg[1])) for name, seg in bones.items()}

    foot_xs = [abs(bone_segs[n][0][0]) for n in ("foot_l", "foot_r", "thigh_l", "thigh_r") if n in bone_segs]
    shoulder_xs = [abs(bone_segs[n][0][0]) for n in ("upperarm_l", "upperarm_r") if n in bone_segs]
    foot_x = max(foot_xs) if foot_xs else p_dict["foot_half_width_ratio"] * h
    shoulder_x = max(shoulder_xs) if shoulder_xs else p_dict["shoulder_half_width_ratio"] * h
    leg_r = p_dict.get("leg_half_width_ratio", 0.04) * h
    leg_outer_x = max(foot_x + leg_r * 1.65, shoulder_x * 1.22)

    hips_z = bone_segs["hips"][0][2] if "hips" in bone_segs else p_dict["hips_ratio"] * h
    knee_z = (
        bone_segs["calf_r"][0][2]
        if "calf_r" in bone_segs
        else (bone_segs["calf_l"][0][2] if "calf_l" in bone_segs else p_dict["knee_ratio"] * h)
    )
    hand_info = {}
    leg_segments = {side: [bone_segs[n] for n in LEG_FOOT_BONES if n.endswith(f"_{side}") and n in bone_segs]
                    for side in ("l", "r")}
    for sfx in ("l", "r"):
        hname = f"hand_{sfx}"
        if hname in bone_segs:
            ha, hb = bone_segs[hname]
            hand_z = min(ha[2], hb[2])
        else:
            hand_z = hips_z
        target = f"hand_item_{sfx}" if f"hand_item_{sfx}" in bone_segs else (hname if hname in bone_segs else None)
        hand_info[sfx] = (hand_z, target)

    leg_excluded_indices = set()
    rigid_protrusion_bone = {}
    deep_protrusion_by_side = {"l": [], "r": []}
    total_verts = len(points)

    for idx, raw_pt in enumerate(points):
        if idx in excluded:
            continue
        px, py, pz = _extract_xyz(raw_pt)
        sfx = side_for_armature_x(px, leg_outer_x)
        if sfx is None:
            continue
        # Preserve wide stances and boots. A vertex near an actual leg/foot segment is still limb geometry.
        if any(_point_segment_distance((px, py, pz), *seg) <= max(leg_r * 1.8, h * 0.07)
               for seg in leg_segments[sfx]):
            continue
        leg_excluded_indices.add(idx)
        hand_z, target_bone = hand_info[sfx]
        below_hand_waist = pz < min(hips_z, hand_z - 0.04 * h)
        if target_bone and below_hand_waist:
            rigid_protrusion_bone[idx] = target_bone
        if target_bone and below_hand_waist and pz <= knee_z:
            deep_protrusion_by_side[sfx].append(pz)

    # Only bind an extended cluster rigidly. Isolated garment/limb vertices keep deform weights.
    rigid_protrusion_bone = {idx: target for idx, target in rigid_protrusion_bone.items()
                             if bind_rigid and len(deep_protrusion_by_side[target[-1]]) >= 3}

    auto_rig_warning = None
    min_cluster_verts = max(6, int(total_verts * 0.004))
    warning_parts = []
    for sfx in ("r", "l"):
        zs = deep_protrusion_by_side[sfx]
        if len(zs) < min_cluster_verts:
            continue
        hand_z = hand_info[sfx][0]
        lowest_z = min(zs)
        if (hand_z - lowest_z) >= 0.20 * h:
            side_label = "right (-X)" if sfx == "r" else "left (+X)"
            warning_parts.append(f"{side_label}: {len(zs)} verts down to z={lowest_z:.3f}m")
    if warning_parts:
        auto_rig_warning = (
            "Detected fused single-mesh hand-extended weapon/protrusion reaching the knee/ankle zone "
            f"({'; '.join(warning_parts)}). Leg/foot bone weights were excluded from the protrusion, "
            "but fused long weapons cannot be reliably separated for skeletal animation; prefer "
            "autoRig=false with rigid-body secondary motion or separate the weapon mesh before rigging."
        )

    return {
        "leg_excluded_indices": leg_excluded_indices,
        "rigid_protrusion_bone": rigid_protrusion_bone,
        "auto_rig_warning": auto_rig_warning,
        "leg_outer_x": leg_outer_x,
    }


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


def smooth_vertex_weights(mesh_obj, vertex_weights, excluded_indices, bone_allowed, iterations=2, factor=0.45):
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
                    if not bone_allowed(idx, bname):
                        continue
                    accum[bname] = accum.get(bname, 0.0) + weight * factor * inv_n
            top = sorted(accum.items(), key=lambda kv: kv[1], reverse=True)[:4]
            top = [(name, w) for name, w in top if w > 1e-4]
            total = sum(w for _, w in top) or 1.0
            updated[idx] = {name: w / total for name, w in top}
        current = updated
    return current


def _bone_adaptive_sigma(bname: str, bone_len: float, height: float, proportions: dict) -> float:
    h = max(1e-4, float(height))
    torso_r = max(0.045 * h, 0.55 * proportions.get("torso_half_width_ratio", 0.08) * h)
    head_r = max(0.055 * h, 0.70 * proportions.get("head_half_width_ratio", 0.063) * h)
    neck_r = max(0.025 * h, 0.55 * proportions.get("neck_half_width_ratio", 0.032) * h)
    leg_r = max(0.022 * h, 0.55 * proportions.get("leg_half_width_ratio", 0.040) * h)

    if bname == "head":
        limb_r = head_r
    elif bname in ("hips", "spine", "spine1", "spine2"):
        limb_r = torso_r
    elif bname == "neck":
        limb_r = neck_r
    elif bname.startswith(("thigh_", "calf_")):
        limb_r = min(leg_r, max(0.020 * h, 0.22 * bone_len))
    elif bname.startswith(("foot_", "toe_")):
        limb_r = max(0.016 * h, 0.25 * bone_len)
    elif bname.startswith(("clavicle_", "upperarm_", "lowerarm_")):
        limb_r = min(0.055 * h, max(0.020 * h, 0.20 * bone_len))
    elif bname.startswith(("hand_", "index", "thumb")):
        limb_r = max(0.012 * h, 0.25 * bone_len)
    else:
        limb_r = max(0.025 * h, 0.25 * bone_len)

    return _clamp_val(0.35 * bone_len + 0.55 * limb_r, 0.015 * h, 0.22 * h)


def assign_segment_weights(
    mesh_obj,
    arm_obj,
    height=1.75,
    detect_detached_rigid=False,
    smooth_weights=False,
    proportions=None,
    diagnostics_out=None,
):
    deform_bones = [b for b in arm_obj.data.bones if b.name != "root" and b.name not in RIGID_SOCKET_BONES]
    if not deform_bones:
        deform_bones = [b for b in arm_obj.data.bones if b.name != "root"]
    if not mesh_obj.data.vertices:
        return []
    if not deform_bones:
        raise ValueError("Cannot weight a humanoid mesh without deform bones")

    p_dict = dict(default_humanoid_proportions(height))
    if proportions:
        p_dict.update(proportions)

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

    all_bones = {b.name: (b.head_local.copy(), b.tail_local.copy()) for b in arm_obj.data.bones}
    protrusion_info = classify_fused_hand_protrusions(
        arm_points,
        all_bones,
        height=height,
        proportions=p_dict,
        excluded_indices=rigid_vertex_bone.keys(),
        bind_rigid=detect_detached_rigid,
    )
    leg_excluded_indices = protrusion_info["leg_excluded_indices"]
    for v_idx, target_bone in protrusion_info["rigid_protrusion_bone"].items():
        rigid_vertex_bone[v_idx] = target_bone
    if protrusion_info["auto_rig_warning"] and diagnostics_out is not None:
        diagnostics_out.append(protrusion_info["auto_rig_warning"])

    segs = []
    for b in deform_bones:
        a = b.head_local.copy()
        b_tail = b.tail_local.copy()
        sigma = _bone_adaptive_sigma(b.name, (b_tail - a).length, height, p_dict)
        side_tag = "l" if b.name.endswith("_l") else ("r" if b.name.endswith("_r") else None)
        segs.append((b.name, a, b_tail, sigma, side_tag))

    side_margin = 0.015 * max(1e-4, float(height))
    def bone_allowed(idx, bname):
        disallowed_side = disallowed_side_for_armature_x(arm_points[idx].x, side_margin)
        return (disallowed_side is None or not bname.endswith(f"_{disallowed_side}")) and (
            idx not in leg_excluded_indices or bname not in LEG_FOOT_BONES)

    vertex_weights = {}
    for idx, p in enumerate(arm_points):
        if idx in rigid_vertex_bone:
            vertex_weights[idx] = {rigid_vertex_bone[idx]: 1.0}
            continue
        disallow_side = disallowed_side_for_armature_x(p.x, side_margin)
        exclude_legs = idx in leg_excluded_indices
        scored = []
        for bname, a, b_tail, sigma, side_tag in segs:
            if disallow_side and side_tag == disallow_side:
                continue
            if exclude_legs and bname in LEG_FOOT_BONES:
                continue
            dist = _point_segment_distance(p, a, b_tail)
            scored.append((dist, sigma, bname))
        if not scored:
            for bname, a, b_tail, sigma, _ in segs:
                if exclude_legs and bname in LEG_FOOT_BONES:
                    continue
                dist = _point_segment_distance(p, a, b_tail)
                scored.append((dist, sigma, bname))
        if not scored:
            raise ValueError("Cannot weight a protrusion without non-leg deform bones")
        scored.sort(key=lambda item: (item[0], item[2]))
        nearest_dist = scored[0][0]
        top = [
            (math.exp(-((dist - nearest_dist) / sigma) ** 2), name)
            for dist, sigma, name in scored[:4]
        ]
        kept = [(w, bname) for w, bname in top if w > 1e-4]
        total = sum(w for w, _ in kept)
        vertex_weights[idx] = {bname: w / total for w, bname in kept}

    if smooth_weights:
        vertex_weights = smooth_vertex_weights(
            mesh_obj,
            vertex_weights,
            set(rigid_vertex_bone.keys()),
            bone_allowed,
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
    candidates = {}

    def visit(obj, parent_hint, geometric):
        if obj not in bounds:
            return
        named = _is_wheel_node_name(obj.name)
        hinted = named or parent_hint
        if hinted or (geometric and obj in mesh_set):
            mlo, mhi = bounds[obj]
            size = mhi - mlo
            delta = (mlo + mhi) * 0.5 - center
            # In Blender coordinates: +Y is front (becomes glTF -Z), +X is right, +Z is up.
            is_inline = abs(delta.x) <= span.x * 0.28 and abs(delta.y) >= span.y * 0.12
            is_lateral = abs(delta.x) >= span.x * 0.12
            max_sx = span.x * 0.85 if is_inline else span.x * 0.52
            if (
                (is_inline or is_lateral)
                and size.x <= max_sx and size.y <= span.y * 0.52
                and span.z * 0.10 <= size.z <= span.z * 0.75
                and mlo.z <= lo.z + span.z * 0.32 and delta.z < 0
            ):
                priority = 2 if named else 1 if hinted else 0
                prev = candidates.get(obj.name)
                hub = {
                    "name": obj.name,
                    "x": delta.x,
                    "fwd": -delta.y,
                    "height": size.z,
                    "priority": priority,
                }
                if prev is None or (priority, size.z) > (prev["priority"], prev["height"]):
                    candidates[obj.name] = hub
                if hinted:
                    return
        for child in obj.children:
            visit(child, hinted, geometric)

    def select_symmetric_wheels(raw_hubs):
        if not raw_hubs:
            return []
        ordered = sorted(raw_hubs, key=lambda h: (-h["priority"], -h["height"], h["name"]))
        deduped = []
        for hub in ordered:
            if any(
                abs(hub["x"] - kept["x"]) <= max(span.x * 0.10, 0.05)
                and abs(hub["fwd"] - kept["fwd"]) <= max(span.y * 0.10, 0.05)
                for kept in deduped
            ):
                continue
            deduped.append(hub)

        lateral = [h for h in deduped if abs(h["x"]) >= span.x * 0.12]
        inline = [h for h in deduped if abs(h["x"]) < span.x * 0.12 and abs(h["fwd"]) >= span.y * 0.12]

        if len(lateral) >= 4 and not any(h["priority"] >= 2 for h in inline):
            left = sorted([h for h in lateral if h["x"] < 0], key=lambda h: h["fwd"])
            right = sorted([h for h in lateral if h["x"] > 0], key=lambda h: h["fwd"])
            if len(left) == len(right) and 2 <= len(left) <= 4:
                axles = []
                ok = True
                for l_hub, r_hub in zip(left, right):
                    if abs(l_hub["fwd"] - r_hub["fwd"]) > span.y * 0.22:
                        ok = False
                        break
                    axles.append((0.5 * (l_hub["fwd"] + r_hub["fwd"]), l_hub, r_hub))
                if ok and axles[0][0] <= -span.y * 0.12 and axles[-1][0] >= span.y * 0.12:
                    if all(axles[k + 1][0] - axles[k][0] >= span.y * 0.12 for k in range(len(axles) - 1)):
                        return [hub["name"] for _, l_hub, r_hub in axles for hub in (l_hub, r_hub)]

        if len(deduped) == 2:
            a, b = sorted(deduped, key=lambda h: h["fwd"])
            if (
                a["fwd"] <= -span.y * 0.12 and b["fwd"] >= span.y * 0.12
                and abs(a["x"]) <= span.x * 0.28 and abs(b["x"]) <= span.x * 0.28
                and abs(a["x"] - b["x"]) <= span.x * 0.25
            ):
                return [a["name"], b["name"]]
            if (
                a["x"] * b["x"] < 0
                and abs(a["x"]) >= span.x * 0.12 and abs(b["x"]) >= span.x * 0.12
                and abs(a["fwd"] - b["fwd"]) <= span.y * 0.22
            ):
                l_hub, r_hub = (a, b) if a["x"] < b["x"] else (b, a)
                return [l_hub["name"], r_hub["name"]]
        return []

    roots = [node for node in bounds if node.parent not in bounds]
    for root in roots:
        visit(root, False, False)
    explicit = select_symmetric_wheels(list(candidates.values()))
    if explicit:
        return explicit
    if allow_geometric_fallback:
        for root in roots:
            visit(root, False, True)
        return select_symmetric_wheels(list(candidates.values()))
    return []

def analyze_actor_rig(meshes, armatures, role: str, rigid_attachments=None, auto_rig_warnings=None):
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
    elif 2 <= len(wheel_nodes) <= 8 and len(wheel_nodes) % 2 == 0:
        rig_status = "articulated-wheels"
    elif mesh_count <= 1 and role in ("vehicle_prop", "humanoid_actor", "creature_actor"):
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
    cleaned_warnings = [w.strip() for w in (auto_rig_warnings or []) if isinstance(w, str) and w.strip()]
    if cleaned_warnings:
        result["autoRigWarning"] = " ".join(cleaned_warnings)
        result["autoRigRecommendation"] = "use-rigid-body-secondary-motion"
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


COMPONENT_DTYPE = (
    {
        5120: np.int8,
        5121: np.uint8,
        5122: np.int16,
        5123: np.uint16,
        5125: np.uint32,
        5126: np.float32,
    }
    if np is not None
    else {}
)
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
    unique_wheel_indices = len(set(rig_meta["wheelNodeIndices"]))
    if rig_meta["rigStatus"] == "articulated-wheels" and (unique_wheel_indices < 2 or unique_wheel_indices > 8 or unique_wheel_indices % 2 != 0):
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
        if rig_meta.get("autoRigWarning"):
            pm_extras["autoRigWarning"] = str(rig_meta["autoRigWarning"])
        if rig_meta.get("autoRigRecommendation"):
            pm_extras["autoRigRecommendation"] = str(rig_meta["autoRigRecommendation"])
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
    if rig_meta.get("autoRigWarning"):
        warning_text = str(rig_meta["autoRigWarning"])
        existing["autoRigWarning"] = warning_text
        if rig_meta.get("autoRigRecommendation"):
            existing["autoRigRecommendation"] = str(rig_meta["autoRigRecommendation"])
        warnings_list = existing.get("warnings")
        if not isinstance(warnings_list, list):
            warnings_list = []
            existing["warnings"] = warnings_list
        if warning_text not in warnings_list:
            warnings_list.append(warning_text)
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
    auto_rig_warnings = []
    if not armatures and role == "humanoid_actor" and auto_rig:
        canonical_hint_names = set(RIGID_SOCKET_BONES) | {"lowerarm_l", "lowerarm_r", "hand_l", "hand_r"}
        body_points = []
        for m in meshes:
            if rigid_attachments and len(meshes) > 1 and (
                classify_rigid_attachment_bone(m.name, canonical_hint_names)
                or classify_rigid_attachment_bone(m.data.name, canonical_hint_names)
            ):
                continue
            mw = m.matrix_world
            for v in m.data.vertices:
                body_points.append(mw @ v.co)
        if not body_points:
            for m in meshes:
                mw = m.matrix_world
                for v in m.data.vertices:
                    body_points.append(mw @ v.co)

        proportions = estimate_humanoid_proportions_from_points(body_points, target_height)
        arm_obj = build_canonical_humanoid_armature(target_height, proportions=proportions)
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
                    inferred_bone = _detect_hand_attachment_bone_for_points(pts, arm_obj, target_height)
                    side = inferred_bone[-1] if inferred_bone else None
                    rigid_bone = classify_rigid_attachment_bone(m.name, bone_names, side) or classify_rigid_attachment_bone(
                        m.data.name, bone_names, side
                    )
                    if rigid_bone is None and 4 <= len(pts) < total_scene_verts * 0.45:
                        rigid_bone = inferred_bone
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
                    proportions=proportions,
                    diagnostics_out=auto_rig_warnings,
                )
                rigid_attachment_records.extend(detached)
        armatures = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]

    rig_meta = analyze_actor_rig(
        meshes,
        armatures,
        role,
        rigid_attachments=rigid_attachment_records,
        auto_rig_warnings=auto_rig_warnings,
    )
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
