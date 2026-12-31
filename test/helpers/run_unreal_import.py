"""Runs tools/unreal/cs2reel_import.py against the fake unreal module and prints what it built."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "fake_unreal"))
sys.path.insert(0, os.path.join(HERE, "..", "..", "tools", "unreal"))

import unreal  # noqa: E402  (the fake)
import cs2reel_import  # noqa: E402


def channel(c):
    return {"name": c.name, "keys": c.keys}


def section(s):
    p = s.params.get_editor_property("animation")
    return {
        "bounded": [s.start_bounded, s.end_bounded],
        "range": s.range,
        "camera": s.camera.get_editor_property("guid").n if s.camera else None,
        "anim": p[1] if isinstance(p, tuple) else None,
        "rate": s.params.get_editor_property("play_rate"),
        "channels": [channel(c) for c in s.get_all_channels()],
    }


def track(t):
    return {"type": type(t).__name__, "sections": [section(s) for s in t.sections]}


def template(obj):
    out = {"type": type(obj).__name__}
    if isinstance(obj, unreal.CineCameraActor):
        comp = obj.get_cine_camera_component()
        out["focal"] = comp.get_editor_property("current_focal_length")
        out["focus"] = comp.get_editor_property("focus_settings").get_editor_property("focus_method").name
    if isinstance(obj, unreal.StaticMeshActor):
        comp = obj.get_editor_property("static_mesh_component")
        out["mesh"] = comp.mesh[1] if isinstance(comp.mesh, tuple) else None
        out["movable"] = comp.mobility == unreal.ComponentMobility.MOVABLE
        out["material"] = bool(comp.materials)
    if isinstance(obj, unreal.SkeletalMeshActor):
        mesh = obj.get_editor_property("skeletal_mesh_component").mesh
        out["mesh"] = mesh[1] if isinstance(mesh, tuple) else None
    return out


import warnings  # noqa: E402

with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("default")
    warnings.filterwarnings("ignore", message=r".*[Ss]pawnable.*", category=DeprecationWarning)
    seqs = cs2reel_import.main(sys.argv[1:])
print(json.dumps({
    "sequences": [{
        "path": s.path,
        "rate": s.display_rate.numerator,
        "playback": s.playback,
        "bindings": [{"name": b.name, "guid": b.guid.n, "template": template(b.template), "tracks": [track(t) for t in b.tracks]} for b in s.bindings],
        "tracks": [track(t) for t in s.tracks],
        "marks": [[m.get_editor_property("label"), m.get_editor_property("frame_number").value] for m in s.marks],
    } for s in seqs],
    "opened": unreal.LevelSequenceEditorBlueprintLibrary.opened.path if unreal.LevelSequenceEditorBlueprintLibrary.opened else None,
    "logs": unreal.LOGS,
    "levelActorsLeft": len(unreal.LEVEL),
}))
