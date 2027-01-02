"""Bullet holes, blood and muzzle flashes for an AGR2 recording imported into a Level Sequence.

Run it in the Unreal Editor (Output Log, Python), with the imported clip's sequence open:

    py "C:/path/to/cs2-reel/unreal/agr2fx/agr2_weapon_fx.py" --agr2 "C:/path/to/clip_01.agr2"

It reads the shots from the .agr2 file (agr2_shots.py) and adds a folder "AGR2 Weapon FX" to the
sequence, with one spawnable per effect, spawned at the moment of the shot:
  - bullet holes: a decal where each bullet hit the map, snapped to the surface with a line trace
  - blood: a splatter decal on the wall or floor behind whoever got hit (and a Niagara burst, if given)
  - muzzle flashes: a short point light at the muzzle (and a Niagara flash, if given)
Running it again replaces the folder, so it can be tuned and re-run.

The map has to be in the level (with collision) for the decals to find its surfaces; without it
they're placed at the recorded impact facing the shooter.

Options (all optional):
  --sequence /Game/...         the Level Sequence (default: the one open in Sequencer)
  --scale 2.3                  the importer's Models Scale (default: read from the imported camera,
                               else 2.3, the importer's default)
  --offset 0                   sequence seconds of the recording's first frame (the importer starts
                               the sequence at recording time 0)
  --muzzle-flash /Game/...     a Niagara system for the muzzle flash (points along +X)
  --blood /Game/...            a Niagara system for the blood burst (points along +X)
  --impact /Game/...           a Niagara system for bullet impacts on the map (points along the normal)
  --bullet-hole-material /Game/...   decal materials (default: simple ones are made in
  --blood-material /Game/...         /Game/AGR2WeaponFX)
  --pov-only                   muzzle flashes for the POV player only
  --no-muzzle-light            Niagara flashes only, no lights
  --muzzle                     muzzle flashes even when the importer's WeaponSystem is in the sequence
                               (by default they're left to it)
"""
import argparse
import math
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agr2_shots as A  # noqa: E402

FOLDER = 'AGR2 Weapon FX'
MATERIAL_FOLDER = '/Game/AGR2WeaponFX'

DEFAULTS = {
    'scale': None,
    'offset': None,
    'muzzle_flash': None,
    'blood': None,
    'impact': None,
    'bullet_hole_material': None,
    'blood_material': None,
    'pov_only': False,
    'muzzle_light': True,
    # sizes in CS2 units (inches), scaled with the scene
    'bullet_hole_radius': 1.6,
    'blood_radius': (14.0, 26.0),  # wall splatter, random in this range (x1.4 for headshots)
    'floor_blood_radius': (9.0, 16.0),
    'blood_reach': 110.0,  # how far behind the victim blood can land on a wall
    'muzzle_light_seconds': 0.035,
    'muzzle_light_intensity': 600.0,  # candela
    'muzzle_light_radius': 220.0,
    'muzzle_flash_seconds': 0.2,
    'blood_burst_seconds': 1.0,
    'impact_seconds': 1.5,
    'max_effects': 1500,
}


# ---------- CS2 -> Unreal space ----------

IMPORTER_SCALE = 2.3  # AGR2ImportConfig.root_scale


class Space:
    """CS2 position -> Unreal, as the AGR2 importer does it: (x, -y, z) * Models Scale (FAGR2Reader CS2ToUEPos)."""

    def __init__(self, scale=IMPORTER_SCALE, signs=(1, -1, 1), offset=(0.0, 0.0, 0.0)):
        self.scale, self.signs, self.offset = scale, signs, offset

    def pos(self, p):
        s = self.scale
        return tuple(s * self.signs[i] * p[i] + self.offset[i] for i in range(3))

    def vec(self, v):
        """A direction (unit length kept)."""
        return A.norm(tuple(self.signs[i] * v[i] for i in range(3)))

    def length(self, inches):
        return inches * self.scale


def scale_from_camera(raw_cam, ue_keys):
    """
    The Models Scale the sequence was imported with: the imported camera's keys (t, (x, y, z) in UE)
    against the recorded camera (CS2). None if they don't agree on one scale.
    """
    times = [c[0] for c in raw_cam]
    num = den = 0.0
    pairs = []
    for t, ue in ue_keys:
        if not times:
            break
        i = A.frame_at(times, t)
        if abs(times[i] - t) > 0.01:
            continue
        raw = raw_cam[i][1]
        r = (raw[0], -raw[1], raw[2])
        num += sum(a * b for a, b in zip(r, ue))
        den += sum(a * a for a in r)
        pairs.append((r, ue))
    if len(pairs) < 2 or den < 1e-6:
        return None
    s = num / den
    if s <= 0:
        return None
    err = max(A.length(A.sub(A.mul(r, s), ue)) for r, ue in pairs)
    return s if err <= 0.02 * s * max(1.0, max(A.length(r) for r, _ in pairs)) else None


# ---------- what to place ----------

class Effect:
    def __init__(self, kind, name, start, end, location, direction=None, radius=None, asset=None, roll=0.0):
        self.kind, self.name, self.start, self.end = kind, name, start, end
        self.location, self.direction, self.radius, self.asset, self.roll = location, direction, radius, asset, roll

    def __repr__(self):
        return f'Effect({self.kind} {self.name} @{self.start:.3f})'


def plan(shots, space, opts, trace=None, duration=None, seed=0):
    """
    The effects for a list of shots, in Unreal space and sequence seconds.
    trace(start, end) -> (point, normal) or None finds the map's surfaces (None: no map in the level).
    """
    o = {**DEFAULTS, **opts}
    if o.get('muzzle') is False:
        o['muzzle_light'] = False
        o['muzzle_flash'] = None
    rnd = random.Random(seed)
    offset = o['offset'] or 0.0
    end_of_clip = None if duration is None else offset + duration
    out = []
    holes = blood = flashes = 0

    def surface(point, direction, back=6.0, ahead=10.0):
        """Snaps a recorded impact to the map surface along the shot: (point, normal into the surface)."""
        if trace is None or direction is None:
            return None
        start = A.sub(point, A.mul(direction, space.length(back)))
        end = A.add(point, A.mul(direction, space.length(ahead)))
        return trace(start, end)

    for s in shots:
        t = offset + s.t
        impact = space.pos(s.impact)
        direction = space.vec(s.direction) if s.direction else None
        if s.hit == 'world':
            holes += 1
            hit = surface(impact, direction)
            point, into = (hit[0], A.mul(hit[1], -1)) if hit else (impact, direction or (0, 0, -1))
            out.append(Effect('bullet_hole', f'BulletHole_{holes:03d}', t, end_of_clip, point, into,
                              space.length(o['bullet_hole_radius'] * rnd.uniform(0.85, 1.2)),
                              o['bullet_hole_material'], rnd.uniform(0, 360)))
            if o['impact']:
                out.append(Effect('niagara', f'Impact_{holes:03d}', t, t + o['impact_seconds'], point,
                                  A.mul(into, -1), asset=o['impact']))
        else:
            blood += 1
            if o['blood'] and direction:
                out.append(Effect('niagara', f'BloodBurst_{blood:03d}', t, t + o['blood_burst_seconds'], impact,
                                  direction, asset=o['blood']))
            # the splatter: on a wall behind the victim, else on the floor under them
            lo, hi = o['blood_radius']
            size = rnd.uniform(lo, hi) * (1.4 if s.headshot else 1.0)
            placed = None
            if trace and direction:
                wall = trace(impact, A.add(impact, A.mul(direction, space.length(o['blood_reach']))))
                if wall:
                    gap = A.length(A.sub(wall[0], impact)) / space.scale
                    placed = (wall, size * (0.7 + 0.6 * min(gap, o['blood_reach']) / o['blood_reach']), gap)
                else:
                    floor = trace(impact, A.add(impact, (0.0, 0.0, -space.length(120.0))))
                    if floor:
                        lo, hi = o['floor_blood_radius']
                        placed = (floor, rnd.uniform(lo, hi), A.length(A.sub(floor[0], impact)) / space.scale)
            if placed:
                (point, normal), radius, gap = placed
                delay = min(0.25, gap / 900.0)  # blood takes a moment to get there
                out.append(Effect('blood', f'Blood_{blood:03d}', t + delay, end_of_clip, point, A.mul(normal, -1),
                                  space.length(radius), o['blood_material'], rnd.uniform(0, 360)))
        if s.muzzle and s.shooter_handle and (s.pov or not o['pov_only']):
            flashes += 1
            muzzle = space.pos(s.muzzle)
            if o['muzzle_light']:
                out.append(Effect('muzzle_light', f'MuzzleLight_{flashes:03d}', t - 0.005, t + o['muzzle_light_seconds'],
                                  muzzle, radius=space.length(o['muzzle_light_radius'])))
            if o['muzzle_flash'] and direction:
                out.append(Effect('niagara', f'MuzzleFlash_{flashes:03d}', t - 0.005, t + o['muzzle_flash_seconds'],
                                  muzzle, direction, asset=o['muzzle_flash'], roll=rnd.uniform(0, 360)))
    return out


# ---------- Unreal ----------

def _ue():
    import unreal  # only inside the editor
    return unreal


def imported_camera_keys(seq):
    """[(t, (x, y, z))] from the Location keys of the imported CineCamera's transform track (UE space)."""
    unreal = _ue()
    tick = seq.get_tick_resolution()
    for binding in seq.get_bindings():
        cls = binding.get_possessed_object_class()
        if not cls or not unreal.MathLibrary.class_is_child_of(cls, unreal.CineCameraActor):
            continue
        for track in binding.find_tracks_by_exact_type(unreal.MovieScene3DTransformTrack):
            for section in track.get_sections():
                channels = section.get_all_channels()[:3]
                keys = [list(ch.get_keys()) for ch in channels]
                if not keys[0] or len(keys[0]) != len(keys[1]) or len(keys[0]) != len(keys[2]):
                    continue
                out = []
                for kx, ky, kz in list(zip(*keys))[:400]:
                    ft = kx.get_time(unreal.MovieSceneTimeUnit.TICK_RESOLUTION)
                    t = (ft.frame_number.value + ft.sub_frame) * tick.denominator / tick.numerator
                    out.append((t, (kx.get_value(), ky.get_value(), kz.get_value())))
                if out:
                    return out
    return []


def has_weapon_system(seq):
    """True if the importer's WeaponSystem (muzzle flashes, tracers) is in the sequence."""
    return any(str(f.get_folder_name()) == 'WeaponSystem' for f in seq.get_root_folders_in_sequence())


def make_decal_material(name, color, roughness, hardness, noisy):
    unreal = _ue()
    path = f'{MATERIAL_FOLDER}/{name}'
    if unreal.EditorAssetLibrary.does_asset_exist(path):
        return unreal.load_asset(path)
    mel = unreal.MaterialEditingLibrary
    mat = unreal.AssetToolsHelpers.get_asset_tools().create_asset(name, MATERIAL_FOLDER, unreal.Material, unreal.MaterialFactoryNew())
    mat.set_editor_property('material_domain', unreal.MaterialDomain.MD_DEFERRED_DECAL)
    mat.set_editor_property('blend_mode', unreal.BlendMode.BLEND_TRANSLUCENT)

    def node(cls, x, y, **props):
        e = mel.create_material_expression(mat, cls, x, y)
        for k, v in props.items():
            e.set_editor_property(k, v)
        return e

    def link(a, b, pin=''):
        if not mel.connect_material_expressions(a, '', b, pin):
            unreal.log_warning(f'{name}: could not connect {a.get_class().get_name()} to {b.get_class().get_name()}.{pin}')

    col = node(unreal.MaterialExpressionConstant3Vector, -300, -200, constant=unreal.LinearColor(*color, 1.0))
    mel.connect_material_property(col, '', unreal.MaterialProperty.MP_BASE_COLOR)
    rough = node(unreal.MaterialExpressionConstant, -300, -60, r=roughness)
    mel.connect_material_property(rough, '', unreal.MaterialProperty.MP_ROUGHNESS)
    # opacity: a disc, 1 in the middle fading out at the edge (ragged edge for blood)
    uv = node(unreal.MaterialExpressionTextureCoordinate, -1100, 100)
    center = node(unreal.MaterialExpressionConstant2Vector, -1100, 220, r=0.5, g=0.5)
    dist = node(unreal.MaterialExpressionDistance, -900, 140)
    link(uv, dist, 'A')
    link(center, dist, 'B')
    d = dist
    if noisy:
        noise = node(unreal.MaterialExpressionNoise, -900, 300, scale=0.15, output_min=0.55, output_max=1.35)
        rag = node(unreal.MaterialExpressionMultiply, -720, 180)
        link(dist, rag, 'A')
        link(noise, rag, 'B')
        d = rag
    twice = node(unreal.MaterialExpressionMultiply, -560, 160, const_b=2.0)
    link(d, twice, 'A')
    inv = node(unreal.MaterialExpressionOneMinus, -420, 160)
    link(twice, inv)
    hard = node(unreal.MaterialExpressionMultiply, -300, 160, const_b=hardness)
    link(inv, hard, 'A')
    sat = node(unreal.MaterialExpressionSaturate, -160, 160)
    link(hard, sat)
    mel.connect_material_property(sat, '', unreal.MaterialProperty.MP_OPACITY)
    mel.recompile_material(mat)
    unreal.EditorAssetLibrary.save_loaded_asset(mat)
    return mat


class Builder:
    def __init__(self, seq):
        unreal = self.unreal = _ue()
        self.seq = seq
        self.actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
        rate = seq.get_display_rate()
        self.fps = rate.numerator / rate.denominator

    def frame(self, seconds):
        f = seconds * self.fps
        whole = math.floor(f)
        return self.unreal.FrameNumber(int(whole)), f - whole

    def clear(self, name):
        for folder in list(self.seq.get_root_folders_in_sequence()):
            if str(folder.get_folder_name()) == name:
                for b in folder.get_child_object_bindings():
                    b.remove()
                self.seq.remove_root_folder_from_sequence(folder)
        self.folder = self.seq.add_root_folder_to_sequence(name)

    def rotation(self, direction, roll=0.0):
        unreal = self.unreal
        if direction is None:
            return unreal.Rotator(0, 0, 0)
        r = unreal.MathLibrary.make_rot_from_x(unreal.Vector(*direction))
        return unreal.Rotator(roll=roll, pitch=r.pitch, yaw=r.yaw)

    def add(self, actor_class, effect, setup):
        unreal = self.unreal
        loc = unreal.Vector(*effect.location)
        rot = self.rotation(effect.direction, effect.roll)
        actor = self.actors.spawn_actor_from_class(actor_class, loc, rot)
        try:
            setup(actor)
            binding = self.seq.add_spawnable_from_instance(actor)
        finally:
            self.actors.destroy_actor(actor)
        binding.set_display_name(effect.name)
        self.folder.add_child_object_binding(binding)
        # where: constant transform
        section = binding.add_track(unreal.MovieScene3DTransformTrack).add_section()
        section.set_start_frame_bounded(False)
        section.set_end_frame_bounded(False)
        for ch, v in zip(section.get_all_channels(), [loc.x, loc.y, loc.z, rot.roll, rot.pitch, rot.yaw, 1.0, 1.0, 1.0]):
            ch.set_default(v)
        # when: spawned from the shot on (until the end, or for a moment)
        spawn = binding.add_track(unreal.MovieSceneSpawnTrack).add_section()
        spawn.set_start_frame_bounded(False)
        spawn.set_end_frame_bounded(False)
        ch = spawn.get_all_channels()[0]
        ch.set_default(False)
        f, sub = self.frame(max(0.0, effect.start))
        ch.add_key(f, True, sub)
        if effect.end is not None:
            f, sub = self.frame(effect.end)
            ch.add_key(f, False, sub)
        return binding

    def decal(self, effect, material):
        unreal = self.unreal
        r = effect.radius

        def setup(actor):
            actor.set_decal_material(material)
            comp = actor.get_editor_property('decal')
            comp.set_editor_property('decal_size', unreal.Vector(max(r, 4.0), r, r))
            comp.set_editor_property('fade_screen_size', 0.0)
        return self.add(unreal.DecalActor, effect, setup)

    def light(self, effect, intensity):
        unreal = self.unreal

        def setup(actor):
            comp = actor.get_editor_property('point_light_component')
            comp.set_editor_property('intensity_units', unreal.LightUnits.CANDELAS)
            comp.set_intensity(intensity)
            comp.set_light_color(unreal.LinearColor(1.0, 0.72, 0.38, 1.0))
            comp.set_attenuation_radius(effect.radius)
            comp.set_cast_shadows(False)
        return self.add(unreal.PointLight, effect, setup)

    def niagara(self, effect, system):
        def setup(actor):
            comp = actor.get_editor_property('niagara_component')
            comp.set_asset(system)
            comp.set_editor_property('auto_activate', True)
        return self.add(self.unreal.NiagaraActor, effect, setup)


def editor_trace(unreal):
    world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()
    # the imported players and weapons stand at their rest pose in the editor: hit only the map
    ignore = [a for a in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors()
              if isinstance(a, unreal.SkeletalMeshActor)]

    def trace(start, end):
        result = unreal.SystemLibrary.line_trace_single(
            world, unreal.Vector(*start), unreal.Vector(*end), unreal.TraceTypeQuery.TRACE_TYPE_QUERY1,
            True, ignore, unreal.DrawDebugTrace.NONE, True)
        hit = result[0] if isinstance(result, tuple) else result
        if hit is None or (isinstance(result, tuple) and len(result) > 1 and result[1] is False):
            return None
        parts = hit.to_tuple()
        if not parts[0]:
            return None
        point, normal = parts[5], parts[7]
        return (point.x, point.y, point.z), (normal.x, normal.y, normal.z)
    return trace


def run(agr2, sequence=None, **opts):
    unreal = _ue()
    o = {**DEFAULTS, **{k: v for k, v in opts.items() if v is not None}}
    seq = unreal.load_asset(sequence) if sequence else unreal.LevelSequenceEditorBlueprintLibrary.get_current_level_sequence()
    if seq is None:
        raise RuntimeError('No Level Sequence: open the imported clip in Sequencer, or pass --sequence /Game/...')
    rec = A.read(agr2)
    shots = A.analyze(rec)

    if o['scale']:
        scale, how = float(o['scale']), f'--scale {o["scale"]}'
    else:
        scale = scale_from_camera(rec.camera, imported_camera_keys(seq))
        how = f'scale {scale:.3f}, read from the imported camera' if scale else None
        if not scale:
            scale, how = IMPORTER_SCALE, f'scale {IMPORTER_SCALE} (the importer default; pass --scale if you changed Models Scale)'
    space = Space(scale)
    if o['offset'] is None:
        o['offset'] = 0.0
    if not o.get('muzzle') and has_weapon_system(seq):
        o['muzzle'] = False
        unreal.log('AGR2 weapon FX: the WeaponSystem handles muzzle flashes here (--muzzle to add them anyway)')

    def load(key, fallback=None):
        if not o[key]:
            return fallback() if fallback else None
        asset = unreal.load_asset(o[key])
        if asset is None:
            raise RuntimeError(f'--{key.replace("_", "-")} {o[key]}: no such asset')
        return asset

    hole_mat = load('bullet_hole_material', lambda: make_decal_material('M_AGR2_BulletHole', (0.015, 0.013, 0.012), 0.85, 5.0, False))
    blood_mat = load('blood_material', lambda: make_decal_material('M_AGR2_Blood', (0.16, 0.004, 0.003), 0.3, 3.0, True))
    systems = {k: load(k) for k in ('muzzle_flash', 'blood', 'impact')}

    effects = plan(shots, space, o, trace=editor_trace(unreal), duration=rec.duration, seed=len(shots))
    if len(effects) > o['max_effects']:
        unreal.log_warning(f'{len(effects)} effects, keeping the first {o["max_effects"]} (max_effects)')
        effects = effects[:o['max_effects']]

    b = Builder(seq)
    counts = {}
    with unreal.ScopedSlowTask(len(effects), 'AGR2 weapon effects') as task:
        task.make_dialog(True)
        b.clear(FOLDER)
        for e in effects:
            if task.should_cancel():
                break
            task.enter_progress_frame(1, e.name)
            if e.kind == 'bullet_hole':
                b.decal(e, hole_mat)
            elif e.kind == 'blood':
                b.decal(e, blood_mat)
            elif e.kind == 'muzzle_light':
                b.light(e, o['muzzle_light_intensity'])
            elif e.kind == 'niagara':
                key = 'muzzle_flash' if e.name.startswith('Muzzle') else 'blood' if e.name.startswith('Blood') else 'impact'
                b.niagara(e, systems[key])
            counts[e.kind] = counts.get(e.kind, 0) + 1
    unreal.EditorAssetLibrary.save_loaded_asset(seq)
    unreal.LevelSequenceEditorBlueprintLibrary.refresh_current_level_sequence()
    hits = sum(s.hit == 'player' for s in shots)
    summary = (f'AGR2 weapon FX: {len(shots)} shots ({hits} on players) -> '
               + ', '.join(f'{v} {k.replace("_", " ")}' for k, v in counts.items()) + f'; positions {how}')
    unreal.log(summary)
    return summary


def main(argv):
    p = argparse.ArgumentParser(prog='agr2_weapon_fx.py', description=__doc__.split('\n\n')[0])
    p.add_argument('--agr2', required=True)
    p.add_argument('--sequence')
    p.add_argument('--scale', type=float)
    p.add_argument('--offset', type=float)
    for name in ('muzzle-flash', 'blood', 'impact', 'bullet-hole-material', 'blood-material'):
        p.add_argument(f'--{name}')
    p.add_argument('--pov-only', action='store_true')
    p.add_argument('--no-muzzle-light', dest='muzzle_light', action='store_false')
    p.add_argument('--muzzle', action='store_true')
    a = vars(p.parse_args(argv))
    agr2, sequence = a.pop('agr2'), a.pop('sequence')
    if not a['pov_only']:
        a.pop('pov_only')
    if a['muzzle_light']:
        a.pop('muzzle_light')
    if not a['muzzle']:
        a.pop('muzzle')
    run(agr2, sequence, **a)


if __name__ == '__main__':
    main(sys.argv[1:])
