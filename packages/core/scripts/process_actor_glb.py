"""PressMake headless Blender 4.0+ 3D actor & prop normalization + auto-rig processor.

Usage (invoked by packages/core/src/actor-pipeline.ts):
  blender --background --factory-startup --disable-autoexec --python-exit-code 1 \
    --python process_actor_glb.py -- <input.glb> <output.glb> <role> <target_height> <auto_rig_0_or_1> <style_preset>
"""

import json
import struct
import tempfile
import math
import sys
import bpy
from mathutils import Matrix, Vector


def parse_args():
    if "--" not in sys.argv:
        raise RuntimeError("Missing '--' separator for process_actor_glb.py arguments")
    args = sys.argv[sys.argv.index("--") + 1 :]
    if len(args) < 6:
        raise RuntimeError(f"Expected 6 arguments, received {len(args)}")
    return (
        args[0],
        args[1],
        args[2],
        float(args[3]),
        args[4] == "1",
        args[5],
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
            add_bone(f"{name}_{sfx}", (side*start[0]*s, start[1]*s, start[2]*s),
                     (side*end[0]*s, end[1]*s, end[2]*s), f"{parent}_{sfx}")
        finger("index1", "hand", (.70, -.02, .98), (.75, -.03, .94))
        finger("index2", "index1", (.75, -.03, .94), (.78, -.03, .92))
        finger("thumb1", "hand", (.67, -.03, 1.02), (.70, -.08, 1.00))
        finger("hand_item", "hand", (.68, 0, .99), (.68, -.08, .99))

    for name, parent, start, end in [
        ("board_socket", "root", (0,0,.02), (0,-.1,.02)),
        ("backpack_socket", "spine2", (0,.13,1.40), (0,.20,1.40)),
        ("cape_root", "spine2", (0,.12,1.45), (0,.19,1.28)),
        ("cape_mid", "cape_root", (0,.19,1.28), (0,.23,1.10)),
        ("cape_tip", "cape_mid", (0,.23,1.10), (0,.27,.95)),
    ]:
        add_bone(name, Vector(start)*s, Vector(end)*s, parent)

    bpy.ops.object.mode_set(mode="OBJECT")
    return arm_obj


def assign_segment_weights(mesh_obj, arm_obj):
    bones = [b for b in arm_obj.data.bones if b.name != "root"]
    for b in bones:
        if b.name not in mesh_obj.vertex_groups:
            mesh_obj.vertex_groups.new(name=b.name)

    inv_arm = arm_obj.matrix_world.inverted()
    segs = [(b.name, b.head_local.copy(), b.tail_local.copy()) for b in bones]

    for v in mesh_obj.data.vertices:
        p = inv_arm @ (mesh_obj.matrix_world @ v.co)
        scored = []
        for bname, a, b in segs:
            ab = b - a
            denom = max(1e-6, ab.length_squared)
            t = max(0.0, min(1.0, (p - a).dot(ab) / denom))
            closest = a + ab * t
            dist = (p - closest).length
            scored.append((dist * dist, bname))
        scored.sort()
        nearest = scored[0][0]
        top = [(math.exp(-(d - nearest) / 0.13**2), name) for d, name in scored[:4]]
        total = sum(w for w, _ in top) or 1.0
        for w, bname in top:
            if w / total > 1e-4:
                mesh_obj.vertex_groups[bname].add([v.index], w / total, "REPLACE")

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
        if "uri" in resource and not resource["uri"].startswith("data:"):
            raise ValueError("Actor resources must be embedded")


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
            bpy.ops.import_scene.gltf(filepath=path, disable_bone_shape=True)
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
            out.write(struct.pack("<4sIIII", b"glTF", 2, 20 + len(payload) + len(chunks), len(payload), 0x4e4f534a))
            out.write(payload)
            out.write(chunks)
        bpy.ops.import_scene.gltf(filepath=str(isolated), disable_bone_shape=True)


def main():
    input_path, output_path, role, target_height, auto_rig, style_preset = parse_args()
    assert_embedded(input_path)
    clear_scene()
    import_actor_scene(input_path)

    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    armatures = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]
    if not meshes:
        raise RuntimeError("Imported GLB has no mesh objects")

    normalize_meshes(meshes, target_height)
    if not armatures and role == "humanoid_actor" and auto_rig:
        arm_obj = build_canonical_humanoid_armature(target_height)
        for m in meshes:
            assign_segment_weights(m, arm_obj)

    if style_preset == "cel-stylized":
        for mat in bpy.data.materials:
            if mat.use_nodes and mat.node_tree:
                for node in mat.node_tree.nodes:
                    if node.type == "BSDF_PRINCIPLED":
                        node.inputs["Roughness"].default_value = max(0.55, node.inputs["Roughness"].default_value)

    bpy.ops.export_scene.gltf(
        filepath=output_path,
        export_format="GLB",
        export_yup=True,
        export_skins=True,
        export_apply=False,
    )

    assert_embedded(output_path)
    clear_scene()
    bpy.ops.import_scene.gltf(filepath=output_path, disable_bone_shape=True)
    lo, hi = mesh_bounds_world([obj for obj in bpy.context.scene.objects if obj.type == "MESH"])
    tolerance = max(0.002, target_height * 0.005)
    if abs(lo.z) > tolerance or abs(hi.z - target_height) > tolerance:
        raise ValueError(f"Exported actor world heights {lo.z}, {hi.z} differ from 0, {target_height}")


if __name__ == "__main__":
    main()
