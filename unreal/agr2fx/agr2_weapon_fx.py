"""Bullet holes, blood and muzzle flashes for an AGR2 recording imported into a Level Sequence.

Run it in the Unreal Editor (Output Log, Python), with the imported clip's sequence open:

    py "C:/path/to/cs2-reel/unreal/agr2fx/agr2_weapon_fx.py" --agr2 "C:/path/to/clip_01.agr2"

It reads the shots from the .agr2 file (agr2_shots.py) and adds a folder "AGR2 Weapon FX" to the
sequence, with one spawnable per effect, spawned at the moment of the shot:
  - bullet holes: a decal where each bullet hit the map, snapped to the surface with a line trace
  - blood: a splatter decal on the wall or floor behind whoever got hit (and a Niagara burst, if given)
  - muzzle flashes: a flash sprite (or a Niagara flash, if given) and a short point light, at the gun's
    muzzle_flash socket if the gun is in the sequence
  - tracers: a glowing streak that flies from the muzzle to the impact (not for silenced guns)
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
  --no-muzzle-light            no lights, only the flashes
  --no-muzzle-sprite           no flash sprites, only the lights
  --no-tracers                 no tracers
  --tracer-every 1             a tracer for every n-th bullet of each gun (3: one in three)
  --tracer-size 1              multiplier on the tracers' thickness and length
  --hole-size 1 --blood-size 1 --flash-size 1 --light-brightness 1
                               multipliers to tune the look (2 is twice as big or bright)
  --muzzle                     muzzle flashes even when the importer's WeaponSystem is in the sequence
                               (by default they're left to it)
"""
import argparse
import importlib
import math
import os
import random
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import agr2_shots as A  # noqa: E402
importlib.reload(A)  # the editor keeps modules between runs: pick up changes to the file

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
    'muzzle_sprite': False,  # run() turns it on when there's no Niagara flash
    # sizes in CS2 units (inches), scaled with the scene
    'bullet_hole_radius': 2.8,
    'blood_radius': (14.0, 26.0),  # wall splatter, random in this range (x1.4 for headshots)
    'floor_blood_radius': (9.0, 16.0),
    'blood_reach': 110.0,  # how far behind the victim blood can land on a wall
    'muzzle_light_seconds': 0.035,
    'muzzle_light_intensity': 22.0,  # candela
    'muzzle_light_radius': 220.0,
    'muzzle_sprite_radius': 5.5,
    'silenced': 0.35,  # size of a silenced gun's flash and reach of its light
    'muzzle_flash_seconds': 0.2,
    'tracers': False,  # run() turns them on
    'tracer_every': 1,
    'tracer_speed': 9000.0,  # units per second: slower than a bullet, or it's gone within a frame
    'tracer_length': 130.0,
    'tracer_radius': 0.9,
    'blood_burst_seconds': 1.0,
    'impact_seconds': 1.5,
    'max_effects': 1500,
    # multipliers on the above, to tune the look
    'hole_size': 1.0,
    'blood_size': 1.0,
    'flash_size': 1.0,
    'light_brightness': 1.0,
    'tracer_size': 1.0,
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
    def __init__(self, kind, name, start, end, location, direction=None, radius=None, asset=None, roll=0.0,
                 target=None):
        self.target = target  # where a tracer flies to
        self.kind, self.name, self.start, self.end = kind, name, start, end
        self.location, self.direction, self.radius, self.asset, self.roll = location, direction, radius, asset, roll

    def __repr__(self):
        return f'Effect({self.kind} {self.name} @{self.start:.3f})'


def plan(shots, space, opts, trace=None, duration=None, seed=0, muzzles=None):
    """
    The effects for a list of shots, in Unreal space and sequence seconds.
    trace(start, end) -> (point, normal) or None finds the map's surfaces (None: no map in the level).
    muzzles: {index of the shot: (x, y, z) in Unreal space}, where known better than the recording tells.
    """
    o = {**DEFAULTS, **opts}
    if o.get('muzzle') is False:
        o['muzzle_light'] = False
        o['muzzle_flash'] = None
        o['muzzle_sprite'] = False
        o['tracers'] = False
    rnd = random.Random(seed)
    offset = o['offset'] or 0.0
    end_of_clip = None if duration is None else offset + duration
    out = []
    holes = blood = flashes = tracers = 0
    fired = {}  # bullets so far, by shooter and gun

    def surface(point, direction, back=6.0, ahead=10.0):
        """Snaps a recorded impact to the map surface along the shot: (point, normal into the surface)."""
        if trace is None or direction is None:
            return None
        start = A.sub(point, A.mul(direction, space.length(back)))
        end = A.add(point, A.mul(direction, space.length(ahead)))
        return trace(start, end)

    def wall_behind(point, direction):
        """(point, normal) of the wall blood lands on. Where the shot only grazes an edge, like a door frame's
        corner, that's the nearby surface that faces it best."""
        reach = A.mul(direction, space.length(o['blood_reach']))
        best = trace(point, A.add(point, reach))
        facing = -A.dot(best[1], direction) if best else 0.0
        if best is None or facing >= 0.6:
            return best
        side = A.norm((-direction[1], direction[0], 0.0))
        for across in (-8.0, 8.0, -16.0, 16.0):
            hit = trace(point, A.add(A.add(point, reach), A.mul(side, space.length(across))))
            if hit and -A.dot(hit[1], direction) > facing + 0.1:
                best, facing = hit, -A.dot(hit[1], direction)
        return best

    for n, s in enumerate(shots):
        t = offset + s.t
        impact = target = space.pos(s.impact)
        direction = space.vec(s.direction) if s.direction else None
        if s.hit == 'world':
            hit = surface(impact, direction)
            # with a map but no surface at the impact (a corpse, a prop that's not in the level): no hole
            if hit or trace is None or direction is None:
                holes += 1
                point, into = (hit[0], A.mul(hit[1], -1)) if hit else (impact, direction or (0, 0, -1))
                target = point
                out.append(Effect('bullet_hole', f'BulletHole_{holes:03d}', t, end_of_clip, point, into,
                                  space.length(o['bullet_hole_radius'] * o['hole_size'] * rnd.uniform(0.85, 1.2)),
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
                wall = wall_behind(impact, direction)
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
                                  space.length(radius * o['blood_size']), o['blood_material'], rnd.uniform(0, 360)))
        if s.muzzle and s.shooter_handle and (s.pov or not o['pov_only']):
            flashes += 1
            muzzle = (muzzles or {}).get(n) or space.pos(s.muzzle)
            size = o['silenced'] if s.silenced else 1.0
            if o['muzzle_light']:
                out.append(Effect('muzzle_light', f'MuzzleLight_{flashes:03d}', t - 0.005, t + o['muzzle_light_seconds'],
                                  muzzle, radius=space.length(o['muzzle_light_radius'] * size)))
            if o['muzzle_sprite'] and s.camera:
                out.append(Effect('muzzle_sprite', f'MuzzleSprite_{flashes:03d}', t - 0.005, t + o['muzzle_light_seconds'],
                                  muzzle, A.norm(A.sub(space.pos(s.camera), muzzle)),
                                  space.length(o['muzzle_sprite_radius'] * o['flash_size'] * size * rnd.uniform(0.8, 1.2)),
                                  roll=rnd.uniform(0, 360)))
            if o['tracers'] and not s.silenced:
                gun = (s.shooter_handle, s.gun_index)
                fired[gun] = fired.get(gun, 0) + 1
                way = A.sub(target, muzzle)
                if (fired[gun] - 1) % max(1, int(o['tracer_every'])) == 0 and A.length(way) > space.length(20.0):
                    tracers += 1
                    out.append(Effect('tracer', f'Tracer_{tracers:03d}', t - 0.005,
                                      t + A.length(way) / space.length(o['tracer_speed']), muzzle, A.norm(way),
                                      space.length(o['tracer_radius'] * o['tracer_size']), target=target))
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


# HLSL of the materials: p is the position on the decal or sprite, -1..1 from the middle
BULLET_HOLE_HLSL = """
float2 p = UV * 2 - 1;
float a = atan2(p.y, p.x), r = length(p);
float chip = 0.82 + 0.07 * sin(a * 3 + 1.1) + 0.05 * sin(a * 7 + 0.4) + 0.04 * sin(a * 13 + 2.0);
float hole = 1 - smoothstep(0.36, 0.48, r + 0.03 * sin(a * 5));
float rim = 1 - smoothstep(chip - 0.12, chip, r);
return float2(hole, max(hole, rim * 0.75));
"""
BLOOD_HLSL = """
float2 p = UV * 2 - 1;
float fade = 1 - smoothstep(0.92, 1.0, length(p));
p *= 0.75;
p += 0.035 * float2(sin(p.y * 13 + 1.0) + sin(p.y * 29 + p.x * 11), sin(p.x * 15 + 2.0) + sin(p.x * 31 + p.y * 9));
float a = atan2(p.y, p.x), r = length(p);
float edge = 0.20 + 0.05 * sin(a * 2 + 0.7) + 0.05 * sin(a * 5 + 2.1) + 0.03 * sin(a * 11 + 4.0);
float m = 1 - smoothstep(edge - 0.04, edge, r);
for (int i = 0; i < 90; i++)
{
    float4 h = frac(sin(float4(i * 12.99 + 1.7, i * 78.23 + 3.1, i * 37.72 + 5.3, i * 53.11 + 7.9)) * 43758.5453);
    float d = 0.12 + 0.78 * h.y * sqrt(h.w);
    float turn = h.x * 6.2832 + 0.9 * sin(h.x * 6.2832 + 1.0);
    float2 out_dir = float2(cos(turn), sin(turn)), q = p - d * out_dir;
    float size = 0.007 + 0.060 * h.z * h.z * h.z * (1.15 - d);
    float stretch = lerp(1.0, 0.22, h.w * saturate(d * 1.6));
    float2 e = float2(dot(q, out_dir) * stretch, dot(q, float2(-out_dir.y, out_dir.x)));
    m = max(m, 1 - smoothstep(size * 0.75, size, length(e)));
}
return float2(saturate(1 - r * 1.6), m * fade * 0.95);
"""
MUZZLE_FLASH_HLSL = """
float2 p = UV * 2 - 1;
float a = atan2(p.y, p.x), r = length(p);
float reach = 0.50 + 0.16 * sin(a * 3 + 0.6) + 0.12 * sin(a * 5 + 2.3) + 0.08 * sin(a * 11 + 1.2);
float flame = pow(saturate(1 - r / reach), 2.0);
float core = pow(saturate(1 - r / 0.34), 1.5);
return float2(core, saturate(flame + core));
"""


TRACER_HLSL = """
return float2(0.5, 0.85);
"""


def make_material(name, hlsl, domain, blend, shading, color_pin, colors, roughness=None):
    """
    A material from a little HLSL that returns (mix of the two colors, opacity). Kept if it's already there.
    """
    unreal = _ue()
    path = f'{MATERIAL_FOLDER}/{name}'
    if unreal.EditorAssetLibrary.does_asset_exist(path):
        return unreal.load_asset(path)
    mel = unreal.MaterialEditingLibrary
    prop = unreal.MaterialProperty
    mat = unreal.AssetToolsHelpers.get_asset_tools().create_asset(name, MATERIAL_FOLDER, unreal.Material, unreal.MaterialFactoryNew())
    # the blend mode goes first: an opaque decal is an error, logged the moment the domain is set
    mat.set_editor_property('blend_mode', blend)
    mat.set_editor_property('shading_model', shading)
    mat.set_editor_property('material_domain', domain)

    def node(cls, x, y, **props):
        e = mel.create_material_expression(mat, cls, x, y)
        for k, v in props.items():
            e.set_editor_property(k, v)
        return e

    def link(a, b, pin):
        if not mel.connect_material_expressions(a, '', b, pin):
            raise RuntimeError(f'{name}: could not connect {a.get_class().get_name()} to {b.get_class().get_name()}.{pin}')

    def output(a, pin):
        if not mel.connect_material_property(a, '', pin):
            raise RuntimeError(f'{name}: could not connect {a.get_class().get_name()} to {pin}')

    uv = node(unreal.MaterialExpressionTextureCoordinate, -900, 100)
    uv_in = unreal.CustomInput()
    uv_in.set_editor_property('input_name', 'UV')
    shape = node(unreal.MaterialExpressionCustom, -720, 100, code=hlsl.strip(), inputs=[uv_in],
                 output_type=unreal.CustomMaterialOutputType.CMOT_FLOAT2, description=name)
    link(uv, shape, 'UV')
    mix = node(unreal.MaterialExpressionComponentMask, -500, 40, r=True, g=False, b=False, a=False)
    link(shape, mix, '')
    opacity = node(unreal.MaterialExpressionComponentMask, -500, 160, r=False, g=True, b=False, a=False)
    link(shape, opacity, '')
    c0, c1 = (node(unreal.MaterialExpressionConstant3Vector, -500, y, constant=unreal.LinearColor(*c, 1.0))
              for y, c in zip((-260, -120), colors))
    color = node(unreal.MaterialExpressionLinearInterpolate, -280, -100)
    link(c0, color, 'A')
    link(c1, color, 'B')
    link(mix, color, 'Alpha')
    output(color, color_pin)
    output(opacity, prop.MP_OPACITY)
    if roughness is not None:
        output(node(unreal.MaterialExpressionConstant, -280, 60, r=roughness), prop.MP_ROUGHNESS)
    errors = mel.recompile_material(mat)
    if errors:
        raise RuntimeError(f'{name} does not compile: {"; ".join(map(str, errors))}')
    unreal.EditorAssetLibrary.save_loaded_asset(mat)
    return mat


def make_decal_material(name, hlsl, colors, roughness):
    unreal = _ue()
    return make_material(name, hlsl, unreal.MaterialDomain.MD_DEFERRED_DECAL, unreal.BlendMode.BLEND_TRANSLUCENT,
                         unreal.MaterialShadingModel.MSM_DEFAULT_LIT, unreal.MaterialProperty.MP_BASE_COLOR, colors, roughness)


def make_flash_material(name, hlsl, colors):
    unreal = _ue()
    return make_material(name, hlsl, unreal.MaterialDomain.MD_SURFACE, unreal.BlendMode.BLEND_TRANSLUCENT,
                         unreal.MaterialShadingModel.MSM_UNLIT, unreal.MaterialProperty.MP_EMISSIVE_COLOR, colors)


class Builder:
    def __init__(self, seq):
        unreal = self.unreal = _ue()
        self.seq = seq
        self.actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
        self.sequencer = unreal.get_editor_subsystem(unreal.LevelSequenceEditorSubsystem)
        rate = seq.get_display_rate()
        self.fps = rate.numerator / rate.denominator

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
        if effect.kind == 'muzzle_sprite':  # a plane faces up (Z), not along X
            rot = unreal.MathLibrary.compose_rotators(unreal.Rotator(roll=0, pitch=0, yaw=effect.roll),
                                                      unreal.MathLibrary.make_rot_from_z(unreal.Vector(*effect.direction)))
        elif effect.kind == 'tracer':  # a cone, its tip (Z) trailing behind
            rot = unreal.MathLibrary.make_rot_from_z(unreal.Vector(*A.mul(effect.direction, -1)))
        actor = self.actors.spawn_actor_from_class(actor_class, loc, rot)
        try:
            setup(actor)
            binding = self.sequencer.add_spawnable_from_instance(self.seq, actor)
        finally:
            self.actors.destroy_actor(actor)
        binding.set_display_name(effect.name)
        self.folder.add_child_object_binding(binding)
        # where: constant transform
        section = self.section(binding, unreal.MovieScene3DTransformTrack)
        scale = effect.radius / 50.0 if effect.kind == 'muzzle_sprite' else 1.0  # the plane is 100 wide
        for ch, v in zip(section.get_all_channels(), [loc.x, loc.y, loc.z, rot.roll, rot.pitch, rot.yaw, scale, scale, scale]):
            ch.set_default(v)
        # when: spawned from the shot on (until the end, or for a moment), on whole frames so that a
        # flash shorter than a frame or two isn't missed. Before its first key a bool channel has that
        # key's value, so "not yet" needs a key of its own.
        ch = self.section(binding, unreal.MovieSceneSpawnTrack).get_all_channels()[0]
        ch.set_default(False)
        first = self.seq.get_playback_start()
        start = max(first, math.floor(effect.start * self.fps + 1e-3))
        if start > first:
            ch.add_key(unreal.FrameNumber(first), False)
        ch.add_key(unreal.FrameNumber(start), True)
        end = None
        if effect.kind == 'tracer':
            end = self.fly(section, effect, start)
        elif effect.end is not None:
            end = max(start + 2, math.ceil(effect.end * self.fps - 1e-3))
        if end is not None:
            ch.add_key(unreal.FrameNumber(end), False)
        return binding

    def fly(self, section, effect, start):
        """Keys a tracer's flight, frame by frame; returns the frame it has arrived."""
        unreal = self.unreal
        distance = A.length(A.sub(effect.target, effect.location))
        step = self.tracer_speed / self.fps
        frames = max(1, math.ceil(distance / step))
        channels = section.get_all_channels()
        width = effect.radius / 50.0  # the cone is 100 wide and 100 long
        for i in range(frames + 1):
            tail = min(i * step, distance)
            head = min(tail + self.tracer_length, distance)
            x, y, z = A.add(effect.location, A.mul(effect.direction, (tail + head) / 2))
            values = {0: x, 1: y, 2: z, 6: width, 7: width, 8: max(head - tail, 0.1) / 100.0}
            for c, v in values.items():
                channels[c].add_key(unreal.FrameNumber(start + i), v, interpolation=unreal.MovieSceneKeyInterpolation.LINEAR)
        return start + frames

    def section(self, binding, track_class):
        """The binding's one section of a track. A new spawnable already has a spawn track (always on):
        a second one would fight it."""
        tracks = binding.find_tracks_by_exact_type(track_class)
        track = tracks[0] if tracks else binding.add_track(track_class)
        sections = track.get_sections()
        section = sections[0] if sections else track.add_section()
        section.set_start_frame_bounded(False)
        section.set_end_frame_bounded(False)
        return section

    def decal(self, effect, material):
        unreal = self.unreal
        r = effect.radius

        def setup(actor):
            comp = actor.get_editor_property('decal')
            comp.set_decal_material(material)
            # the depth stays small, or a big splatter also lands on whatever is around the corner
            comp.set_editor_property('decal_size', unreal.Vector(min(max(r, 4.0), 5.0), r, r))
            comp.set_editor_property('fade_screen_size', 0.0)
        return self.add(unreal.DecalActor, effect, setup)

    def light(self, effect, intensity):
        unreal = self.unreal

        def setup(actor):
            comp = actor.get_editor_property('point_light_component')
            comp.set_mobility(unreal.ComponentMobility.MOVABLE)
            comp.set_editor_property('intensity_units', unreal.LightUnits.CANDELAS)
            comp.set_intensity(intensity)
            comp.set_light_color(unreal.LinearColor(1.0, 0.72, 0.38, 1.0))
            comp.set_attenuation_radius(effect.radius)
            comp.set_cast_shadows(False)
        return self.add(unreal.PointLight, effect, setup)

    def sprite(self, effect, material, mesh='/Engine/BasicShapes/Plane'):
        """A glowing mesh: a flash on a plane that faces the camera, or a tracer."""
        unreal = self.unreal

        def setup(actor):
            comp = actor.static_mesh_component
            comp.set_mobility(unreal.ComponentMobility.MOVABLE)
            comp.set_static_mesh(unreal.load_asset(mesh))
            comp.set_material(0, material)
            comp.set_collision_enabled(unreal.CollisionEnabled.NO_COLLISION)
            comp.set_cast_shadow(False)
        return self.add(unreal.StaticMeshActor, effect, setup)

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
            world, unreal.Vector(*start), unreal.Vector(*end), unreal.TraceTypeQuery.ECC_VISIBILITY,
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


def socket_muzzles(seq, shots, offset):
    """
    {index of the shot: (x, y, z)}: where the gun's muzzle socket is at the shot, for the guns that are in
    the sequence. Moves the playhead to each shot to pose the gun, then puts it back.
    """
    unreal = _ue()
    lib = unreal.LevelSequenceEditorBlueprintLibrary
    fps = seq.get_display_rate().numerator / seq.get_display_rate().denominator
    guns = {}  # entity index, at the end of the importer's names -> binding
    for binding in seq.get_bindings():
        m = re.fullmatch(r'weapon_.*_(\d+)', str(binding.get_name()))
        if m:
            guns[int(m.group(1))] = binding

    def go(frame):
        params = unreal.MovieSceneSequencePlaybackParams()
        params.set_editor_property('frame', unreal.FrameTime(unreal.FrameNumber(int(frame))))
        params.set_editor_property('position_type', unreal.MovieScenePositionType.FRAME)
        lib.set_global_position(params)

    before = lib.get_global_position().frame.frame_number.value
    out = {}
    try:
        for n, s in enumerate(shots):
            if s.gun_index not in guns:
                continue
            go(math.floor((offset + s.t) * fps + 1e-3))
            for actor in lib.get_bound_objects(seq.get_binding_id(guns[s.gun_index])):
                if not isinstance(actor, unreal.SkeletalMeshActor):
                    continue
                comp = actor.skeletal_mesh_component
                sockets = ('muzzle_flash2', 'muzzle_flash') if s.silenced else ('muzzle_flash',)
                socket = next((x for x in sockets if comp.does_socket_exist(x)), None)
                if socket:
                    p = comp.get_socket_location(socket)
                    out[n] = (p.x, p.y, p.z)
    finally:
        go(before)
    return out


def run(agr2, sequence=None, **opts):
    unreal = _ue()
    o = {**DEFAULTS, **{k: v for k, v in opts.items() if v is not None}}
    seq = unreal.load_asset(sequence) if sequence else unreal.LevelSequenceEditorBlueprintLibrary.get_current_level_sequence()
    if seq is None:
        raise RuntimeError('No Level Sequence: open the imported clip in Sequencer, or pass --sequence /Game/...')
    lib = unreal.LevelSequenceEditorBlueprintLibrary
    if lib.get_current_level_sequence() != seq:
        lib.open_level_sequence(seq)  # posing the guns needs it in Sequencer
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

    # new names: M_AGR2_BulletHole and M_AGR2_Blood are this script's older materials, maybe edited since
    hole_mat = load('bullet_hole_material', lambda: make_decal_material(
        'M_AGR2_BulletHole_V2', BULLET_HOLE_HLSL, ((0.20, 0.19, 0.18), (0.006, 0.005, 0.005)), 0.9))
    blood_mat = load('blood_material', lambda: make_decal_material(
        'M_AGR2_Blood_V2', BLOOD_HLSL, ((0.24, 0.006, 0.004), (0.10, 0.002, 0.002)), 0.3))
    systems = {k: load(k) for k in ('muzzle_flash', 'blood', 'impact')}

    muzzle_on = o.get('muzzle') is not False
    o['muzzle_sprite'] = muzzle_on and not o.get('no_sprite') and not o['muzzle_flash']
    flash_mat = make_flash_material('M_AGR2_MuzzleFlash', MUZZLE_FLASH_HLSL, ((18.0, 6.0, 1.2), (60.0, 42.0, 20.0))) \
        if o['muzzle_sprite'] else None

    o['tracers'] = muzzle_on and not o.get('no_tracers')
    tracer_mat = make_flash_material('M_AGR2_Tracer', TRACER_HLSL, ((24.0, 11.0, 3.0), (40.0, 25.0, 9.0))) \
        if o['tracers'] else None

    b = Builder(seq)
    b.tracer_speed = space.length(o['tracer_speed'])
    b.tracer_length = space.length(o['tracer_length'] * o['tracer_size'])
    b.clear(FOLDER)  # before the traces, so that they can't hit effects of the last run
    muzzles = socket_muzzles(seq, shots, o['offset']) if muzzle_on else {}
    effects = plan(shots, space, o, trace=editor_trace(unreal), duration=rec.duration, seed=len(shots), muzzles=muzzles)
    if len(effects) > o['max_effects']:
        unreal.log_warning(f'{len(effects)} effects, keeping the first {o["max_effects"]} (max_effects)')
        effects = effects[:o['max_effects']]

    counts = {}
    with unreal.ScopedSlowTask(len(effects), 'AGR2 weapon effects') as task:
        task.make_dialog(True)
        for e in effects:
            if task.should_cancel():
                break
            task.enter_progress_frame(1, e.name)
            if e.kind == 'bullet_hole':
                b.decal(e, hole_mat)
            elif e.kind == 'blood':
                b.decal(e, blood_mat)
            elif e.kind == 'muzzle_light':
                b.light(e, o['muzzle_light_intensity'] * o['light_brightness'])
            elif e.kind == 'muzzle_sprite':
                b.sprite(e, flash_mat)
            elif e.kind == 'tracer':
                b.sprite(e, tracer_mat, '/Engine/BasicShapes/Cone')
            elif e.kind == 'niagara':
                key = 'muzzle_flash' if e.name.startswith('Muzzle') else 'blood' if e.name.startswith('Blood') else 'impact'
                b.niagara(e, systems[key])
            counts[e.kind] = counts.get(e.kind, 0) + 1
    unreal.EditorAssetLibrary.save_loaded_asset(seq)
    unreal.LevelSequenceEditorBlueprintLibrary.refresh_current_level_sequence()
    hits = sum(s.hit == 'player' for s in shots)
    summary = (f'AGR2 weapon FX: {len(shots)} shots ({hits} on players) -> '
               + ', '.join(f'{v} {k.replace("_", " ")}' for k, v in counts.items()) + f'; {len(muzzles)} muzzles from sockets; positions {how}')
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
    for name in ('hole-size', 'blood-size', 'flash-size', 'light-brightness', 'tracer-size'):
        p.add_argument(f'--{name}', type=float)
    p.add_argument('--tracer-every', type=int)
    p.add_argument('--no-tracers', action='store_true')
    p.add_argument('--pov-only', action='store_true')
    p.add_argument('--no-muzzle-light', dest='muzzle_light', action='store_false')
    p.add_argument('--no-muzzle-sprite', dest='no_sprite', action='store_true')
    p.add_argument('--muzzle', action='store_true')
    a = vars(p.parse_args(argv))
    agr2, sequence = a.pop('agr2'), a.pop('sequence')
    if not a['pov_only']:
        a.pop('pov_only')
    if a['muzzle_light']:
        a.pop('muzzle_light')
    if not a['muzzle']:
        a.pop('muzzle')
    no_sprite = a.pop('no_sprite')
    run(agr2, sequence, no_sprite=no_sprite, **a)


if __name__ == '__main__':
    main(sys.argv[1:])
