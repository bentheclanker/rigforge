"""Prints the armature (joints, parents, tails) and skin weights of a rigged GLB/FBX as one JSON line. Runs with bpy (MIT, part of RigForge)."""
import json, sys
import bpy

path = sys.argv[-1]
bpy.ops.wm.read_factory_settings(use_empty=True)
if path.lower().endswith(".fbx"):
    bpy.ops.import_scene.fbx(filepath=path)
else:
    bpy.ops.import_scene.gltf(filepath=path)
arm = next(o for o in bpy.data.objects if o.type == "ARMATURE")
mesh = next((o for o in bpy.data.objects if o.type == "MESH"), None)
bones = list(arm.data.bones)
index = {b.name: i for i, b in enumerate(bones)}
mw = arm.matrix_world
# Blender is Z-up; RigForge aligns frames itself, so values are passed through in Blender world space.
out = {"joints": [{"name": b.name, "parent": index[b.parent.name] if b.parent else None,
                   "head": list(mw @ b.head_local), "tail": list(mw @ b.tail_local)} for b in bones], "vertices": []}
if mesh:
    mm = mesh.matrix_world
    out["vertices"] = [c for v in mesh.data.vertices for c in (mm @ v.co)]
    groups = {g.index: g.name for g in mesh.vertex_groups}
    idx, wts = [], []
    for v in mesh.data.vertices:
        pairs = sorted(((g.weight, index[groups[g.group]]) for g in v.groups if groups.get(g.group) in index), reverse=True)[:4]
        s = sum(w for w, _ in pairs) or 1.0
        idx.append([i for _, i in pairs])
        wts.append([round(w / s, 5) for w, _ in pairs])
    out["skin"] = {"index": idx, "weight": wts}
print(json.dumps(out))
