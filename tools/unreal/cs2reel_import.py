"""Turns cs2-reel's Unreal export (clipNN.json, from "node src/cli.js unreal <match>") into Level
Sequences in the Unreal Editor.

Run it in the editor's Output Log, with the console set to Cmd (the Python plugin is on by default
in Unreal 5):

    py "C:/path/to/cs2-reel/tools/unreal/cs2reel_import.py" "C:/path/to/data/matches/<id>/unreal"

Give it the export folder (every clip in it) or one or more clipNN.json files. Each clip becomes
<contentPath>/<match>/clipNN, a Level Sequence with:

  - a CineCamera on your eyes, or flying cs2-reel's camera moves (fly-in, bullet cam...), and a
    camera cut to it, so Movie Render Queue renders it as is;
  - every player, moving and turning as in the demo, hidden while dead: a cylinder (blue CT,
    orange T) or, with unreal.playerMesh set, your character playing unreal.animations on the
    idle / walk / run / crouch / crouchWalk / jump stretches the export worked out;
  - the grenades in flight, as small spheres;
  - a marker on every kill, and a Play Rate track for cs2-reel's slow motion.

Open your imported map first (Source2Unreal, Adenex's S2 Maps Tool...), then open a sequence.
Importing a clip again replaces its sequence.
"""

import glob
import json
import math
import os
import sys
import warnings

import unreal

# the spawnable calls below are deprecated in newer versions (5.5+) but still work; the fallbacks
# cover them being gone, so their warnings are just noise in the Output Log
warnings.filterwarnings("ignore", message=r".*[Ss]pawnable.*", category=DeprecationWarning)

TEAM_COLORS = {"CT": (0.1, 0.35, 1.0), "T": (1.0, 0.45, 0.05)}
STATE_FALLBACKS = {
    "idle": ["idle"],
    "walk": ["walk", "run", "idle"],
    "run": ["run", "walk", "idle"],
    "crouch": ["crouch", "idle"],
    "crouchWalk": ["crouchWalk", "crouch", "walk", "idle"],
    "jump": ["jump", "run", "idle"],
}
PLAYER_HEIGHT = 72.0  # game units, standing; crouched is 54
PLAYER_WIDTH = 32.0

_TIME_UNIT = getattr(unreal, "MovieSceneTimeUnit", None) or getattr(unreal, "SequenceTimeUnit")
DISPLAY_RATE = _TIME_UNIT.DISPLAY_RATE
INTERP = unreal.MovieSceneKeyInterpolation


# ---------- small helpers that work across Unreal 5 versions ----------

def add_track(owner, cls):
    """binding.add_track / sequence.add_track (add_master_track before 5.2)."""
    for name in ("add_track", "add_master_track"):
        fn = getattr(owner, name, None)
        if fn is not None:
            return fn(cls)
    raise RuntimeError("cannot add a %s track" % cls.__name__)


def unbounded(section):
    section.set_start_frame_bounded(False)
    section.set_end_frame_bounded(False)
    return section


def channels(section):
    fn = getattr(section, "get_all_channels", None)
    if fn is not None:
        found = list(fn())
        if found:
            return found
    found = []
    for name in ("MovieSceneScriptingDoubleChannel", "MovieSceneScriptingFloatChannel", "MovieSceneScriptingBoolChannel"):
        cls = getattr(unreal, name, None)
        if cls is not None:
            found += list(section.get_channels_by_type(cls))
    return found


def channel_name(ch):
    name = None
    try:
        name = ch.get_editor_property("channel_name")
    except Exception:
        pass
    return str(name or ch.get_name())


def transform_channels(section):
    """The nine channels of a transform section by name: Location.X ... Scale.Z."""
    chans = channels(section)
    names = ["Location.X", "Location.Y", "Location.Z", "Rotation.X", "Rotation.Y", "Rotation.Z", "Scale.X", "Scale.Y", "Scale.Z"]
    by_name = {channel_name(c): c for c in chans}
    if all(n in by_name for n in names):
        return [by_name[n] for n in names]
    return chans[:9]  # the usual order


def key(ch, seconds, value, fps, interp=None):
    f = seconds * fps
    whole = int(math.floor(f))
    if isinstance(value, bool):
        ch.add_key(unreal.FrameNumber(whole), value, f - whole, DISPLAY_RATE)
    else:
        ch.add_key(unreal.FrameNumber(whole), float(value), f - whole, DISPLAY_RATE, interp or INTERP.AUTO)


def binding_id(seq, binding):
    for attempt in (
        lambda: seq.get_portable_binding_id(seq, binding),
        lambda: seq.make_binding_id(binding, unreal.MovieSceneObjectBindingSpace.LOCAL),
        lambda: seq.get_binding_id(binding),
    ):
        try:
            return attempt()
        except Exception:
            continue
    bid = unreal.MovieSceneObjectBindingID()
    bid.set_editor_property("guid", binding.get_id())
    return bid


def spawnable(seq, cls, label, setup=None):
    """A spawnable of cls, set up by setup(actor).

    The actor is made in the open level first, set up there, and turned into a spawnable (what
    Sequencer's "Convert to Spawnable" does), then removed from the level. Setting up the
    spawnable's template directly doesn't work everywhere: in Unreal 5.9 a template made from a
    class has no components yet."""
    actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    actor = actors.spawn_actor_from_class(cls, unreal.Vector(0.0, 0.0, 0.0), unreal.Rotator(0.0, 0.0, 0.0))
    if actor is not None:
        try:
            if setup is not None:
                setup(actor)
            binding = seq.add_spawnable_from_instance(actor)
        finally:
            actors.destroy_actor(actor)
    else:
        binding = seq.add_spawnable_from_class(cls)
        if setup is not None:
            setup(binding.get_object_template())
    binding.set_display_name(label)
    return binding


def component(actor, prop, cls):
    """An actor's component by its property, else by class (None if it has none)."""
    found = None
    try:
        found = actor.get_editor_property(prop)
    except Exception:
        pass
    if found is None and hasattr(actor, "get_component_by_class"):
        found = actor.get_component_by_class(cls)
    if found is None:
        raise RuntimeError("%s has no %s" % (type(actor).__name__, cls.__name__))
    return found


def soft(what, fn):
    """Runs a nice-to-have step; if this Unreal version disagrees, says so and carries on."""
    try:
        fn()
    except Exception as err:
        unreal.log_warning("cs2-reel: skipped %s (%s)" % (what, err))


def set_alive(binding, changes, fps):
    """Spawned only while alive: [[t, alive], ...]."""
    tracks = list(binding.find_tracks_by_type(unreal.MovieSceneSpawnTrack))
    track = tracks[0] if tracks else add_track(binding, unreal.MovieSceneSpawnTrack)
    sections = list(track.get_sections())
    section = unbounded(sections[0] if sections else track.add_section())
    ch = channels(section)[0]
    for t, alive in changes:
        key(ch, t, bool(alive), fps)


def load(path, what):
    if not path:
        return None
    asset = unreal.load_asset(path)
    if asset is None:
        unreal.log_warning("cs2-reel: %s %s not found in the project" % (what, path))
    return asset


def team_material(folder, team):
    """A tinted copy of the engine's basic shape material, made once per project."""
    color = TEAM_COLORS.get(team)
    if not color:
        return None
    path = "%s/MI_CS2Reel_%s" % (folder, team)
    if unreal.EditorAssetLibrary.does_asset_exist(path):
        return unreal.load_asset(path)
    try:
        parent = unreal.load_asset("/Engine/BasicShapes/BasicShapeMaterial")
        tools = unreal.AssetToolsHelpers.get_asset_tools()
        mi = tools.create_asset("MI_CS2Reel_%s" % team, folder, unreal.MaterialInstanceConstant, unreal.MaterialInstanceConstantFactoryNew())
        unreal.MaterialEditingLibrary.set_material_instance_parent(mi, parent)
        unreal.MaterialEditingLibrary.set_material_instance_vector_parameter_value(mi, "Color", unreal.LinearColor(color[0], color[1], color[2], 1.0))
        unreal.EditorAssetLibrary.save_loaded_asset(mi)
        return mi
    except Exception as err:  # colors are a nicety
        unreal.log_warning("cs2-reel: no team colors (%s)" % err)
        return None


# ---------- the parts of a sequence ----------

def add_camera(seq, data, fps):
    cam = data["camera"]

    def setup(actor):
        comp = actor.get_cine_camera_component() if hasattr(actor, "get_cine_camera_component") else None
        comp = comp or component(actor, "camera_component", unreal.CineCameraComponent)

        def lens():
            width = comp.get_editor_property("filmback").get_editor_property("sensor_width")
            comp.set_editor_property("current_focal_length", (width / 2.0) / math.tan(math.radians(cam["fov"]) / 2.0))

        def focus():
            fs = comp.get_editor_property("focus_settings")
            fs.set_editor_property("focus_method", unreal.CameraFocusMethod.DISABLE)  # game footage is sharp all over
            comp.set_editor_property("focus_settings", fs)

        soft("the camera's field of view", lens)
        soft("turning off the camera's focus", focus)

    binding = spawnable(seq, unreal.CineCameraActor, "Camera (%s)" % (", ".join(cam["moves"]) or "your eyes"), setup)

    section = unbounded(add_track(binding, unreal.MovieScene3DTransformTrack).add_section())
    ch = transform_channels(section)
    for t, x, y, z, roll, pitch, yaw in cam["keys"]:
        for c, v in zip(ch[:6], (x, y, z, roll, pitch, yaw)):
            key(c, t, v, fps)

    cut_track = add_track(seq, unreal.MovieSceneCameraCutTrack)
    cut = cut_track.add_section()
    cut.set_range_seconds(0.0, data["duration"])
    cut.set_camera_binding_id(binding_id(seq, binding))
    return binding


def add_player(seq, data, player, fps, folder):
    imp = data.get("importer") or {}
    mesh = load(imp.get("playerMesh"), "player mesh") if imp.get("playerMesh") else None
    label = "%s%s (%s)" % ("★ " if player["you"] else "", player["name"], player["team"])
    scale = data["coordinates"]["scale"]

    if mesh is not None:
        def setup(actor):
            comp = component(actor, "skeletal_mesh_component", unreal.SkeletalMeshComponent)
            if hasattr(comp, "set_skeletal_mesh_asset"):
                comp.set_skeletal_mesh_asset(mesh)
            else:
                comp.set_skeletal_mesh(mesh)

        binding = spawnable(seq, unreal.SkeletalMeshActor, label, setup)
        yaw_offset = float(imp.get("meshYawOffset", -90))
    else:
        mat = team_material(folder, player["team"])

        def setup(actor):
            comp = shape(actor, "/Engine/BasicShapes/Cylinder")
            if mat is not None:
                soft("the team color", lambda: comp.set_material(0, mat))

        binding = spawnable(seq, unreal.StaticMeshActor, label, setup)
        yaw_offset = 0.0

    section = unbounded(add_track(binding, unreal.MovieScene3DTransformTrack).add_section())
    ch = transform_channels(section)
    for t, x, y, z, yaw, pitch, duck in player["keys"]:
        if mesh is not None:
            values = (x, y, z, 0.0, 0.0, yaw + yaw_offset)
        else:
            # the engine cylinder is 100 cm tall, its pivot in the middle
            height = (PLAYER_HEIGHT - 18.0 * duck) * scale
            values = (x, y, z + height / 2.0, 0.0, 0.0, yaw)
            key(ch[8], t, height / 100.0, fps, INTERP.LINEAR)
        for c, v in zip(ch[:6], values):
            key(c, t, v, fps)
    if mesh is None:
        width = PLAYER_WIDTH * scale / 100.0
        key(ch[6], 0.0, width, fps)
        key(ch[7], 0.0, width, fps)

    set_alive(binding, player["alive"], fps)

    if mesh is not None and imp.get("animations"):
        add_locomotion(binding, player["locomotion"], imp["animations"])
    return binding


def add_locomotion(binding, segments, animations):
    assets = {}
    for state, spec in animations.items():
        asset = load(spec.get("asset"), "animation for %s" % state)
        if asset is not None:
            assets[state] = (asset, float(spec.get("speed") or 0))
    if not assets:
        return
    track = add_track(binding, unreal.MovieSceneSkeletalAnimationTrack)
    for seg in segments:
        state = next((s for s in STATE_FALLBACKS.get(seg["state"], [seg["state"]]) if s in assets), None)
        if state is None:
            continue
        asset, made_for = assets[state]
        section = track.add_section()
        section.set_range_seconds(seg["start"], seg["end"])
        params = section.get_editor_property("params")
        params.set_editor_property("animation", asset)
        if made_for > 0 and seg["speed"] > 0:
            # feet that keep up with the ground: the animation sped up or slowed to the movement
            params.set_editor_property("play_rate", max(0.5, min(1.75, seg["speed"] / made_for)))
        section.set_editor_property("params", params)


def shape(actor, mesh):
    comp = component(actor, "static_mesh_component", unreal.StaticMeshComponent)
    comp.set_mobility(unreal.ComponentMobility.MOVABLE)
    comp.set_static_mesh(unreal.load_asset(mesh))
    return comp


def add_grenade(seq, grenade, fps, end):
    binding = spawnable(seq, unreal.StaticMeshActor, "%s (%s)" % (grenade["type"], grenade["thrower"] or "?"),
                        lambda actor: shape(actor, "/Engine/BasicShapes/Sphere"))
    section = unbounded(add_track(binding, unreal.MovieScene3DTransformTrack).add_section())
    ch = transform_channels(section)
    for t, x, y, z in grenade["keys"]:
        for c, v in zip(ch[:3], (x, y, z)):
            key(c, t, v, fps, INTERP.LINEAR)
    for c in ch[6:9]:
        key(c, 0.0, 0.1, fps)  # 10 cm
    first, last = grenade["keys"][0][0], grenade["keys"][-1][0]
    changes = [[0.0, first <= 0.0]]
    if first > 0.0:
        changes.append([first, True])
    if last < end:
        changes.append([last, False])
    set_alive(binding, changes, fps)


def add_markers(seq, data):
    rate = seq.get_tick_resolution()
    per_second = float(rate.numerator) / float(rate.denominator)
    for k in data["kills"]:
        mark = unreal.MovieSceneMarkedFrame()
        hs = " (HS)" if k.get("headshot") else ""
        mark.set_editor_property("label", "%s%s → %s, %s%s" % ("★ " if k.get("yours") else "", k.get("attacker") or "?", k.get("victim") or "?", k.get("weapon") or "", hs))
        mark.set_editor_property("frame_number", unreal.FrameNumber(int(round(k["t"] * per_second))))
        seq.add_marked_frame(mark)


def add_slow_motion(seq, data, fps):
    if not data.get("slow"):
        return
    section = unbounded(add_track(seq, unreal.MovieSceneSlomoTrack).add_section())
    ch = channels(section)[0]
    key(ch, 0.0, 1.0, fps, INTERP.CONSTANT)
    for s in data["slow"]:
        key(ch, s["start"], data.get("slowSpeed") or 0.25, fps, INTERP.CONSTANT)
        key(ch, s["end"], 1.0, fps, INTERP.CONSTANT)


# ---------- one clip ----------

def import_clip(path, fps=60):
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if data.get("kind") != "cs2reel-unreal-clip":
        raise RuntimeError("%s is not a cs2-reel Unreal export" % path)
    imp = data.get("importer") or {}
    match = data.get("match") or os.path.basename(os.path.dirname(os.path.dirname(os.path.abspath(path)))) or "match"
    safe = "".join(c if c.isalnum() or c in "_-" else "_" for c in str(match))
    folder = "%s/%s" % ((imp.get("contentPath") or "/Game/CS2Reel").rstrip("/"), safe)
    name = "clip%02d" % data["clip"]["index"]
    asset_path = "%s/%s" % (folder, name)

    if unreal.EditorAssetLibrary.does_asset_exist(asset_path):
        try:
            unreal.LevelSequenceEditorBlueprintLibrary.close_level_sequence()
        except Exception:
            pass
        unreal.EditorAssetLibrary.delete_asset(asset_path)
    tools = unreal.AssetToolsHelpers.get_asset_tools()
    seq = tools.create_asset(name, folder, unreal.LevelSequence, unreal.LevelSequenceFactoryNew())
    seq.set_display_rate(unreal.FrameRate(fps, 1))
    seq.set_playback_start_seconds(0.0)
    seq.set_playback_end_seconds(data["duration"])

    with unreal.ScopedSlowTask(len(data["players"]) + len(data["grenades"]) + 2, "cs2-reel: %s" % name) as task:
        task.make_dialog(True)
        if data.get("camera"):
            add_camera(seq, data, fps)
        task.enter_progress_frame(1)
        for player in data["players"]:
            add_player(seq, data, player, fps, folder)
            task.enter_progress_frame(1)
        for grenade in data["grenades"]:
            add_grenade(seq, grenade, fps, data["duration"])
            task.enter_progress_frame(1)
        soft("the kill markers", lambda: add_markers(seq, data))
        soft("the slow motion", lambda: add_slow_motion(seq, data, fps))
        task.enter_progress_frame(1)

    unreal.EditorAssetLibrary.save_loaded_asset(seq)
    unreal.log("cs2-reel: %s (%s, round %s, %.1fs, %d players) → %s" % (
        os.path.basename(path), data["map"], data["clip"]["round"], data["duration"], len(data["players"]), asset_path))
    return seq


def files_in(args):
    found = []
    for a in args:
        if os.path.isdir(a):
            found += sorted(glob.glob(os.path.join(a, "clip*.json")))
        elif os.path.isfile(a):
            found.append(a)
        else:
            unreal.log_warning("cs2-reel: %s doesn't exist" % a)
    return found


def main(args):
    fps = 60
    rest = []
    for a in args:
        if a.startswith("--fps="):
            fps = int(a.split("=", 1)[1])
        else:
            rest.append(a)
    files = files_in(rest)
    if not files:
        unreal.log_error("cs2-reel: give the export folder or clipNN.json files, e.g. py cs2reel_import.py C:/.../data/matches/<id>/unreal")
        return []
    sequences = [import_clip(f, fps) for f in files]
    try:
        unreal.LevelSequenceEditorBlueprintLibrary.open_level_sequence(sequences[-1])
    except Exception:
        pass
    unreal.log("cs2-reel: imported %d clip(s). Open your map, then a sequence, and press play." % len(sequences))
    return sequences


if __name__ == "__main__":
    main(sys.argv[1:])
