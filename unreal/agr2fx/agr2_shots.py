"""Shots, bullet holes and blood hits from an AGR2 recording (the AGR2 fork of HLAE, format v9-v11).

Pure Python, no Unreal: agr2_weapon_fx.py uses it inside the editor, and it can be run on its own
to see what a recording holds:  python agr2_shots.py clip_01.agr2

Everything here is in CS2 world units (inches, Z up). The fork writes one bullet_impact per shot:
the first surface it hit, or the first player it hit if it hit one (the "blood" flag is not in the
file). So a shot is marked as a player hit when its impact lies inside a living player's body.
"""
import bisect
import math
import struct
import sys

PLAYER, WEAPON, VIEWMODEL = 1, 2, 3
EV_BULLET_IMPACT, EV_PLAYER_DEATH, EV_PLAYER_INFO = 2, 8, 10
POSE_WORLD, POSE_DEAD, POSE_VIEWMODEL = 1, 2, 4
ROOT = struct.Struct('<8I3f4f2IQIBII')  # 89 bytes
assert ROOT.size == 89


class Agr2Error(Exception):
    pass


class Track:
    def __init__(self, track_id, handle, etype, model, player_name):
        self.id, self.handle, self.type, self.model, self.player_name = track_id, handle, etype, model, player_name
        self.bone_names = {}
        self.times = []  # one entry per frame the track is in
        self.roots = []  # (x, y, z)
        self.alive = []  # living, visible player / visible item
        self.owners = []
        self.bones = []  # players and owned items: {boneIndex: (x, y, z)} of world-space bones
        self.viewmodel = False


class Recording:
    def __init__(self):
        self.version = 0
        self.fps = 0.0
        self.start_tick = self.end_tick = -1
        self.tick_rate = 0.0
        self.duration = 0.0
        self.tracks = {}
        self.camera = []  # (t, (x, y, z), (pitch, yaw, roll), fov) of the rendered camera
        self.impacts = []  # (t, tick, weaponHandle, shooterHandle, (x, y, z))
        self.deaths = []  # {t, tick, attacker, victim, weapon, headshot}
        self.players = {}  # playerId -> name


def read(path, keep_bones=True):
    """Reads the parts of an .agr2 file the weapon effects need."""
    with open(path, 'rb') as f:
        data = f.read()
    if len(data) < 32 or data[:4] != b'AGR2':
        raise Agr2Error(f'{path} is not an AGR2 recording')
    rec = Recording()
    rec.version, _flags, header_size, rec.fps, _frames, rec.start_tick, rec.end_tick, rec.tick_rate = \
        struct.unpack_from('<HHIfIiif', data, 4)
    if rec.version < 9:
        raise Agr2Error(f'{path} is AGR2 v{rec.version}; shots need v9 or newer (record with a current AGR2 fork)')
    pos = header_size
    while pos + 28 <= len(data):
        magic = data[pos:pos + 4]
        if magic != b'FRM2':
            raise Agr2Error(f'bad frame record at byte {pos}')
        payload, _index, t, frame_time, n_ent, n_cam = struct.unpack_from('<IIffII', data, pos + 4)
        end = pos + 28 + payload
        if end > len(data):
            break  # cut short (the game crashed mid-recording): keep what's complete
        p = pos + 28
        for _ in range(n_ent):
            (tid, handle, etype, _eflags, cls_n, ccls_n, model_n, name_n, x, y, z, _qx, _qy, _qz, _qw,
             pflags, n_bones, _mask, owner, visible, names_n, skin_n) = ROOT.unpack_from(data, p)
            p += 89
            p += cls_n + ccls_n
            model = data[p:p + model_n].decode('utf-8', 'replace'); p += model_n
            name = data[p:p + name_n].decode('utf-8', 'replace'); p += name_n
            tr = rec.tracks.get(tid)
            if tr is None:
                tr = rec.tracks[tid] = Track(tid, handle, etype, model, name)
            if names_n:
                (count,), q = struct.unpack_from('<I', data, p), p + 4
                for _ in range(count):
                    (bi,) = struct.unpack_from('<I', data, q)
                    z0 = data.index(b'\0', q + 4)
                    tr.bone_names[bi] = data[q + 4:z0].decode('utf-8', 'replace')
                    q = z0 + 1
            p += names_n + skin_n
            if frame_time > 0:  # not the event-only closing record
                tr.times.append(t)
                tr.roots.append((x, y, z))
                tr.alive.append(bool(visible) and not (pflags & POSE_DEAD))
                tr.owners.append(owner)
                tr.viewmodel = tr.viewmodel or bool(pflags & POSE_VIEWMODEL) or etype == VIEWMODEL
                if keep_bones:
                    bones = {}
                    for b in range(n_bones):
                        bi, bx, by, bz, _a, _b, _c, _d, bf = struct.unpack_from('<I3f4fI', data, p + b * 36)
                        if bf & POSE_WORLD:
                            bones[bi] = (bx, by, bz)
                    tr.bones.append(bones)
            p += n_bones * 36
        for _ in range(n_cam):
            _tid, _h, cflags, x, y, z, pitch, yaw, roll, fov, _w, _hh = struct.unpack_from('<3I3f3ff2I', data, p)
            p += 48
            if frame_time > 0 and cflags & 1:
                rec.camera.append((t, (x, y, z), (pitch, yaw, roll), fov))
        if p + 8 <= end and data[p:p + 4] == b'EVT2':
            (count,) = struct.unpack_from('<I', data, p + 4)
            p += 8
            for _ in range(count):
                etype, size, et, tick = struct.unpack_from('<IIfi', data, p)
                body = p + 16
                if etype == EV_BULLET_IMPACT and size >= 24:
                    weapon, _victim, shooter, ix, iy, iz = struct.unpack_from('<3I3f', data, body)
                    rec.impacts.append((et, tick, weapon, shooter, (ix, iy, iz)))
                elif etype == EV_PLAYER_DEATH and size >= 24:
                    attacker, _assister, victim, kflags, _pen, wn = struct.unpack_from('<4IiI', data, body)
                    weapon = data[body + 24:body + 24 + wn].decode('utf-8', 'replace')
                    rec.deaths.append({'t': et, 'tick': tick, 'attacker': attacker, 'victim': victim,
                                       'weapon': weapon, 'headshot': bool(kflags & 1)})
                elif etype == EV_PLAYER_INFO and size >= 9:
                    pid, _team, nn = struct.unpack_from('<IBI', data, body)
                    rec.players[pid] = data[body + 9:body + 9 + nn].decode('utf-8', 'replace')
                p = body + size
        if frame_time > 0:
            rec.duration = max(rec.duration, t + frame_time)
        pos = end
    return rec


# ---------- geometry ----------

def sub(a, b): return (a[0] - b[0], a[1] - b[1], a[2] - b[2])
def add(a, b): return (a[0] + b[0], a[1] + b[1], a[2] + b[2])
def mul(a, s): return (a[0] * s, a[1] * s, a[2] * s)
def length(a): return math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2])


def norm(a):
    n = length(a)
    return (a[0] / n, a[1] / n, a[2] / n) if n > 1e-6 else (1.0, 0.0, 0.0)


def angle_vectors(pitch, yaw, roll):
    """Source engine AngleVectors: forward, right, up (degrees, Z up)."""
    sp, cp = math.sin(math.radians(pitch)), math.cos(math.radians(pitch))
    sy, cy = math.sin(math.radians(yaw)), math.cos(math.radians(yaw))
    sr, cr = math.sin(math.radians(roll)), math.cos(math.radians(roll))
    forward = (cp * cy, cp * sy, -sp)
    right = (-sr * sp * cy + cr * sy, -sr * sp * sy - cr * cy, -sr * cp)
    up = (cr * sp * cy + sr * sy, cr * sp * sy - sr * cy, cr * cp)
    return forward, right, up


def frame_at(times, t):
    """Index of the sample nearest to t (times ascending)."""
    i = bisect.bisect_left(times, t)
    if i <= 0:
        return 0
    if i >= len(times):
        return len(times) - 1
    return i if times[i] - t < t - times[i - 1] else i - 1


# barrel length (muzzle in front of the weapon's origin), by weapon model name
BARRELS = [('pist_', 9), ('deagle', 11), ('revolver', 11), ('shot_', 26), ('smg_', 16), ('mach_', 28),
           ('snip_', 34), ('rif_', 24)]
EYE_HEIGHT = 64.0
BODY_RADIUS, BODY_HEIGHT, BONE_RADIUS = 18.0, 74.0, 11.0


def barrel_length(model):
    m = model.lower()
    for key, inches in BARRELS:
        if key in m:
            return inches
    return 20


class Shot:
    """One bullet: who fired it, from where, and what it hit."""

    def __init__(self, **kw):
        self.__dict__.update(kw)

    def to_dict(self):
        return dict(self.__dict__)


def analyze(rec):
    """The recording's shots: [Shot(t, tick, shooter, origin, muzzle, direction, impact, hit, victim, pov, headshot)]."""
    players = [tr for tr in rec.tracks.values() if tr.type == PLAYER and tr.times]
    by_handle = {tr.handle: tr for tr in players}
    items = [tr for tr in rec.tracks.values() if tr.type in (WEAPON, VIEWMODEL) and tr.times]
    cam_times = [c[0] for c in rec.camera]
    shots = []
    for t, tick, weapon_handle, shooter_handle, impact in rec.impacts:
        shooter = by_handle.get(shooter_handle)
        cam = rec.camera[frame_at(cam_times, t)] if rec.camera else None
        eye = None
        pov = False
        if shooter:
            i = frame_at(shooter.times, t)
            root = shooter.roots[i]
            eye = add(root, (0, 0, EYE_HEIGHT))
            head = shooter.bones[i].get(_bone(shooter, 'head')) if shooter.bones else None
            if head:
                eye = add(head, (0, 0, 3))
            # watching through the shooter's eyes: the camera sits in their head
            if cam and length(sub(cam[1], eye)) < 24:
                eye, pov = cam[1], True
        direction = norm(sub(impact, eye)) if eye else None

        # what it hit: a living player other than the shooter whose body holds the impact
        victim, hit_bone = None, None
        for pl in players:
            if pl is shooter:
                continue
            i = frame_at(pl.times, t)
            if abs(pl.times[i] - t) > 0.1 or not pl.alive[i]:
                continue
            best = None
            for bi, bp in (pl.bones[i].items() if pl.bones else ()):
                d = length(sub(bp, impact))
                if d < BONE_RADIUS and (best is None or d < best[0]):
                    best = (d, bi)
            root = pl.roots[i]
            inside = math.hypot(impact[0] - root[0], impact[1] - root[1]) < BODY_RADIUS and \
                root[2] - 4 < impact[2] < root[2] + BODY_HEIGHT
            if best or inside:
                victim = pl
                hit_bone = pl.bone_names.get(best[1], '') if best else ''
                break

        # muzzle: a bone called muzzle on the shooter's weapon, else in front of the gun or the camera
        muzzle = None
        if shooter:
            owned = [tr for tr in items if _owned_at(tr, shooter.handle, t)]
            if pov:
                owned.sort(key=lambda tr: not tr.viewmodel)  # the first-person gun is the one on screen
            else:
                owned = [tr for tr in owned if not tr.viewmodel]
            for tr in owned:
                i = frame_at(tr.times, t)
                mb = _bone(tr, 'muzzle') or _bone(tr, 'barrel')
                if mb is not None and tr.bones and mb in tr.bones[i]:
                    muzzle = tr.bones[i][mb]
                    break
            if muzzle is None and pov and cam:
                fwd, right, up = angle_vectors(*cam[2])
                muzzle = add(cam[1], add(mul(fwd, 26), add(mul(right, 5), mul(up, -4))))
            if muzzle is None and owned and direction:
                tr = owned[0]
                i = frame_at(tr.times, t)
                muzzle = add(tr.roots[i], mul(direction, barrel_length(tr.model)))
            if muzzle is None and eye and direction:
                muzzle = add(add(eye, (0, 0, -8)), mul(direction, 24))
        shots.append(Shot(
            t=t, tick=tick, shooter=shooter.player_name if shooter else None, shooter_handle=shooter_handle,
            origin=eye, muzzle=muzzle, direction=direction, impact=impact, hit='player' if victim else 'world',
            victim=victim.player_name if victim else None, hit_bone=hit_bone, pov=pov,
            headshot=bool(hit_bone and 'head' in hit_bone.lower()),
        ))
    return shots


def _bone(tr, word):
    for bi, name in tr.bone_names.items():
        if word in name.lower():
            return bi
    return None


def _owned_at(tr, owner, t):
    i = frame_at(tr.times, t)
    return abs(tr.times[i] - t) <= 0.1 and tr.owners[i] == owner and tr.alive[i]


def main(argv):
    if len(argv) != 2:
        print('usage: python agr2_shots.py <recording.agr2>')
        return 2
    rec = read(argv[1])
    shots = analyze(rec)
    hits = sum(s.hit == 'player' for s in shots)
    print(f'AGR2 v{rec.version}, {rec.duration:.2f}s at {rec.fps:.0f} fps, ticks {rec.start_tick}-{rec.end_tick}')
    print(f'{len(shots)} shots: {hits} hit a player, {len(shots) - hits} hit the world')
    for s in shots:
        what = f'hit {s.victim} ({s.hit_bone or "body"})' if s.hit == 'player' else 'hit the world'
        print(f'  {s.t:7.3f}s  {s.shooter or "?"}{" (POV)" if s.pov else ""}: {what}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
