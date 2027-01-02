"""Checks unreal/agr2fx against a synthetic AGR2 v11 recording (run by test/agr2fx.test.js)."""
import math
import os
import struct
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'unreal', 'agr2fx'))
import agr2_shots as A  # noqa: E402
import agr2_weapon_fx as FX  # noqa: E402

SHOOTER, VICTIM, GUN, VM = 0x100, 0x200, 0x300, 0x400


def entity(tid, handle, etype, model, name, pos, owner=0, flags=1, bones=(), bone_names=None):
    names = b''
    if bone_names:
        names = struct.pack('<I', len(bone_names)) + b''.join(struct.pack('<I', i) + n.encode() + b'\0' for i, n in bone_names.items())
    m, n = model.encode(), name.encode()
    root = struct.pack('<8I3f4f2IQIBII', tid, handle, etype, 0, 0, 0, len(m), len(n), *pos, 0, 0, 0, 1,
                       flags, len(bones), 0, owner, 1, len(names), 0)
    body = b''.join(struct.pack('<I3f4fI', i, *p, 0, 0, 0, 1, 1) for i, p in bones)
    return root + m + n + names + body


def event(etype, t, tick, payload):
    return struct.pack('<IIfi', etype, len(payload), t, tick) + payload


def write(path):
    frames = []
    for i in range(30):  # 0.5s at 60 fps
        t = i / 60
        ents = [
            entity(1, SHOOTER, 1, 'characters/ct.vmdl', 'Shooter', (0, 0, 0), bones=[(6, (0, 0, 62))], bone_names={6: 'head_0'} if i == 0 else None),
            entity(2, VICTIM, 1, 'characters/t.vmdl', 'Victim', (300, 0, 0), bones=[(6, (300, 0, 62)), (3, (300, 0, 40))],
                   bone_names={6: 'head_0', 3: 'spine_2'} if i == 0 else None),
            entity(3, GUN, 2, 'weapons/models/ak47/weapon_rif_ak47.vmdl', '', (10, -6, 50), owner=SHOOTER),
            entity(4, VM, 3, 'weapons/models/ak47/v_rif_ak47.vmdl', '', (2, -4, 60), owner=SHOOTER, flags=5),
        ]
        cam = struct.pack('<3I3f3ff2I', 0, 0, 5, 0, 0, 65, 0, 0, 0, 90, 1920, 1080)
        evts = []
        if i == 10:
            evts.append(event(2, t, 1010, struct.pack('<3I3f', GUN, 0, SHOOTER, 300, 2, 61)))  # headshot
        if i == 20:
            evts.append(event(2, t, 1020, struct.pack('<3I3f', GUN, 0, SHOOTER, 600, 100, 40)))  # a wall
            evts.append(event(10, t, 1020, struct.pack('<IBI', 1, 3, 6) + b'Victim'))
            evts.append(event(8, t, 1020, struct.pack('<4IiI', 2, 0, 1, 1, 0, 4) + b'ak47'))
            evts.append(event(77, t, 1020, b'unknown!'))  # skipped by size
        payload = b''.join(ents) + cam
        if evts:
            payload += b'EVT2' + struct.pack('<I', len(evts)) + b''.join(evts)
        frames.append(b'FRM2' + struct.pack('<IIffII', len(payload), i, t, 1 / 60, len(ents), 1) + payload)
    header = b'AGR2' + struct.pack('<HHIfIiif', 11, 0, 32, 60.0, len(frames), 1000, 1030, 64.0)
    with open(path, 'wb') as f:
        f.write(header + b''.join(frames))


def close(a, b, tol=1e-3):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


def main():
    path = os.path.join(tempfile.mkdtemp(), 'clip.agr2')
    write(path)
    rec = A.read(path)
    assert rec.version == 11 and rec.start_tick == 1000 and abs(rec.duration - 0.5) < 1e-6, vars(rec)
    assert len(rec.tracks) == 4 and rec.tracks[2].bone_names == {6: 'head_0', 3: 'spine_2'}
    assert len(rec.impacts) == 2 and len(rec.camera) == 30
    assert rec.deaths == [{'t': rec.deaths[0]['t'], 'tick': 1020, 'attacker': 2, 'victim': 1, 'weapon': 'ak47', 'headshot': True}]
    assert rec.players == {1: 'Victim'}

    head, wall = A.analyze(rec)
    assert head.hit == 'player' and head.victim == 'Victim' and head.headshot and head.hit_bone == 'head_0'
    assert head.pov, 'the camera is in the shooter\'s head'
    assert head.shooter == 'Shooter' and close(head.origin, (0, 0, 65))
    # POV: the flash is in front of the camera (the first-person gun has no muzzle bone here)
    assert close(head.muzzle, (26, -5, 61)), head.muzzle
    assert wall.hit == 'world' and wall.victim is None
    assert abs(A.length(wall.direction) - 1) < 1e-6

    # not POV: the flash is in front of the world gun, along the shot
    rec.camera = [(c[0], (900, 900, 900), c[2], c[3]) for c in rec.camera]
    third = A.analyze(rec)[1]
    assert not third.pov
    assert close(third.muzzle, A.add((10, -6, 50), A.mul(third.direction, 24)))

    # CS2 -> UE as the importer does it: (x, -y, z) * Models Scale, read back from the imported camera
    space23 = FX.Space()
    assert space23.scale == 2.3 and close(space23.pos((10, 20, 30)), (23, -46, 69))
    raw = [(i / 60, (math.cos(i) * 200, math.sin(i) * 150, 60 + i), (0, 0, 0), 90) for i in range(20)]
    keys = [(c[0] + 0.001, space23.pos(c[1])) for c in raw]
    assert abs(FX.scale_from_camera(raw, keys) - 2.3) < 1e-6
    assert FX.scale_from_camera(raw, [(t, (p[0], p[1], p[2] + 500)) for t, p in keys]) is None, 'not this recording'
    assert FX.scale_from_camera(raw, []) is None
    assert [e.kind for e in FX.plan([head], space23, {'muzzle': False})] == [], 'muzzle off, no map: nothing to place'

    # effects: a wall 40 units behind the victim, the floor at z=0, the wall at x=600
    space = FX.Space(2.0)
    def trace(start, end):
        for plane_x in (680.0, 1200.0):  # UE x of the walls (victim at x 600 UE)
            if (start[0] - plane_x) * (end[0] - plane_x) < 0:
                k = (plane_x - start[0]) / (end[0] - start[0])
                return tuple(s + k * (e - s) for s, e in zip(start, end)), (-1.0, 0.0, 0.0)
        if start[2] > 0 >= end[2]:
            k = start[2] / (start[2] - end[2])
            return tuple(s + k * (e - s) for s, e in zip(start, end)), (0.0, 0.0, 1.0)
        return None
    effects = FX.plan([head, wall], space, {'offset': 2.0, 'muzzle_flash': '/Game/NS_Flash'}, trace=trace, duration=0.5)
    kinds = [e.kind for e in effects]
    assert kinds == ['blood', 'muzzle_light', 'niagara', 'bullet_hole', 'muzzle_light', 'niagara'], kinds
    blood, light, flash, hole = effects[0], effects[1], effects[2], effects[3]
    assert abs(blood.location[0] - 680) < 1e-6 and blood.direction == (1.0, -0.0, -0.0)
    assert blood.start > 2.0 + head.t and blood.end == 2.5, 'a moment after the hit, stays to the end'
    assert 14 * 1.4 * 0.7 * 2 <= blood.radius <= 26 * 1.4 * 1.3 * 2
    assert abs(light.start - (2.0 + head.t - 0.005)) < 1e-9 and light.end - light.start < 0.05
    assert flash.asset == '/Game/NS_Flash' and close(flash.location, space.pos(head.muzzle))
    assert abs(hole.location[0] - 1200) < 1e-6 and hole.end == 2.5
    assert 2.8 * 0.85 * 2 <= hole.radius <= 2.8 * 1.2 * 2

    # the shot grazes a door frame's corner: the blood goes on the wall beside it
    def corner(start, end):
        hit = trace(start, end)
        return (hit[0], (-0.3, 0.954, 0.0)) if hit and abs(end[1] - start[1]) < 1e-6 else hit
    splat = FX.plan([head], space, {'muzzle': False}, trace=corner, duration=0.5)[0]
    assert splat.kind == 'blood' and close(splat.direction, (1, 0, 0)) and abs(splat.location[0] - 680) < 1e-6

    # a backlog (many bullets from one gun in one tick) is left out; a shotgun's pellets aren't
    gun = next(tr for tr in rec.tracks.values() if tr.type == A.WEAPON)
    t, tick, _, shooter, at = rec.impacts[0]
    real = list(rec.impacts)
    rec.impacts = real + [(t, tick + 7, gun.handle, shooter, at)] * 8
    assert A.fired_shots(rec) == real
    gun.model = 'weapons/models/nova/weapon_shot_nova.vmdl'
    assert len(A.fired_shots(rec)) == len(real) + 8

    # no map in the level: holes stay at the recorded impact facing along the shot, blood can't be placed
    bare = FX.plan([head, wall], space, {'pov_only': True}, duration=0.5)
    assert [e.kind for e in bare] == ['muzzle_light', 'bullet_hole', 'muzzle_light']
    assert close(bare[1].location, space.pos(wall.impact))
    print('ok')


if __name__ == '__main__':
    main()
