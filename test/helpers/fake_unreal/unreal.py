"""A stand-in for Unreal's Python module, enough to run tools/unreal/cs2reel_import.py outside the
editor. It mirrors the calls the importer makes (and fails on any other), and records what was
built in ASSETS, so a test can check the sequences."""

import copy
import enum
import warnings

ASSETS = {}
LOGS = []
LEVEL = []  # actors in the open level


def log(msg):
    LOGS.append(("log", msg))


def log_warning(msg):
    LOGS.append(("warning", msg))


def log_error(msg):
    LOGS.append(("error", msg))


class _Props(object):
    _props = {}

    def __init__(self, **kw):
        self.__dict__["_values"] = dict(self._props)
        self._values.update(kw)

    def get_editor_property(self, name):
        if name not in self._values:
            raise AttributeError("%s has no property %s" % (type(self).__name__, name))
        return self._values[name]

    def set_editor_property(self, name, value):
        if name not in self._values:
            raise AttributeError("%s has no property %s" % (type(self).__name__, name))
        self._values[name] = value


class MovieSceneTimeUnit(enum.Enum):
    DISPLAY_RATE = 0
    TICK_RESOLUTION = 1


class MovieSceneKeyInterpolation(enum.Enum):
    AUTO = 0
    USER = 1
    BREAK = 2
    LINEAR = 3
    CONSTANT = 4


class CameraFocusMethod(enum.Enum):
    DO_NOT_OVERRIDE = 0
    MANUAL = 1
    TRACKING = 2
    DISABLE = 3


class ComponentMobility(enum.Enum):
    STATIC = 0
    STATIONARY = 1
    MOVABLE = 2


class Vector(object):
    def __init__(self, x=0.0, y=0.0, z=0.0):
        self.xyz = (x, y, z)


class Rotator(object):
    def __init__(self, roll=0.0, pitch=0.0, yaw=0.0):
        self.rpy = (roll, pitch, yaw)


class FrameNumber(object):
    def __init__(self, value=0):
        assert isinstance(value, int), "FrameNumber takes an int"
        self.value = value


class FrameRate(object):
    def __init__(self, numerator=24, denominator=1):
        self.numerator = numerator
        self.denominator = denominator


class LinearColor(object):
    def __init__(self, r=0.0, g=0.0, b=0.0, a=1.0):
        self.rgba = (r, g, b, a)


class Guid(object):
    _n = 0

    def __init__(self):
        Guid._n += 1
        self.n = Guid._n


class MovieSceneObjectBindingID(_Props):
    _props = {"guid": None}


class MovieSceneMarkedFrame(_Props):
    _props = {"label": "", "frame_number": None}


# ---------- channels, sections, tracks ----------

class _Channel(object):
    def __init__(self, name, kind):
        self.name = name
        self.kind = kind
        self.keys = []

    def get_name(self):
        return self.name

    def get_editor_property(self, name):
        if name == "channel_name":
            return self.name
        raise AttributeError(name)

    def add_key(self, time, new_value, sub_frame=0.0, time_unit=MovieSceneTimeUnit.DISPLAY_RATE, interpolation=MovieSceneKeyInterpolation.AUTO):
        assert isinstance(time, FrameNumber)
        assert 0.0 <= sub_frame < 1.0, sub_frame
        assert isinstance(time_unit, MovieSceneTimeUnit)
        if self.kind == "bool":
            assert isinstance(new_value, bool), "bool channel"
        else:
            assert isinstance(new_value, float), "float channel takes floats"
            assert isinstance(interpolation, MovieSceneKeyInterpolation)
        self.keys.append((time.value + sub_frame, new_value))


class MovieSceneScriptingDoubleChannel(_Channel):
    pass


class MovieSceneScriptingFloatChannel(_Channel):
    pass


class MovieSceneScriptingBoolChannel(_Channel):
    pass


class MovieSceneSkeletalAnimationParams(_Props):
    _props = {"animation": None, "play_rate": 1.0}


class _Section(object):
    channel_spec = []

    def __init__(self):
        self.start_bounded = True
        self.end_bounded = True
        self.range = None
        self.camera = None
        self.params = MovieSceneSkeletalAnimationParams()
        cls = {"double": MovieSceneScriptingDoubleChannel, "float": MovieSceneScriptingFloatChannel, "bool": MovieSceneScriptingBoolChannel}
        self._channels = [cls[k](n, k) for n, k in self.channel_spec]

    def set_start_frame_bounded(self, b):
        self.start_bounded = b

    def set_end_frame_bounded(self, b):
        self.end_bounded = b

    def set_range_seconds(self, start, end):
        assert end >= start
        self.range = (start, end)

    def get_all_channels(self):
        return list(self._channels)

    def get_channels_by_type(self, cls):
        return [c for c in self._channels if isinstance(c, cls)]

    def get_editor_property(self, name):
        if name == "params":
            return self.params
        raise AttributeError(name)

    def set_editor_property(self, name, value):
        if name != "params":
            raise AttributeError(name)
        self.params = value

    def set_camera_binding_id(self, binding_id):
        self.camera = binding_id


class _TransformSection(_Section):
    channel_spec = [(n, "double") for n in ("Location.X", "Location.Y", "Location.Z", "Rotation.X", "Rotation.Y", "Rotation.Z", "Scale.X", "Scale.Y", "Scale.Z")]


class _BoolSection(_Section):
    channel_spec = [("", "bool")]


class _FloatSection(_Section):
    channel_spec = [("", "float")]


class _Track(object):
    section_class = _Section

    def __init__(self):
        self.sections = []

    def add_section(self):
        s = self.section_class()
        self.sections.append(s)
        return s

    def get_sections(self):
        return list(self.sections)


class MovieScene3DTransformTrack(_Track):
    section_class = _TransformSection


class MovieSceneSpawnTrack(_Track):
    section_class = _BoolSection


class MovieSceneSlomoTrack(_Track):
    section_class = _FloatSection


class MovieSceneCameraCutTrack(_Track):
    pass


class MovieSceneSkeletalAnimationTrack(_Track):
    pass


# ---------- actors ----------

class _Component(_Props):
    pass


class CineCameraComponent(_Component):
    def __init__(self):
        filmback = _Props()
        filmback._values = {"sensor_width": 23.76, "sensor_height": 13.365}
        focus = _Props()
        focus._values = {"focus_method": CameraFocusMethod.MANUAL}
        super(CineCameraComponent, self).__init__()
        self._values.update({"filmback": filmback, "focus_settings": focus, "current_focal_length": 35.0})


class StaticMeshComponent(_Component):
    def __init__(self):
        super(StaticMeshComponent, self).__init__()
        self.mesh = None
        self.mobility = ComponentMobility.STATIC
        self.materials = {}

    def set_mobility(self, m):
        self.mobility = m

    def set_static_mesh(self, mesh):
        assert mesh is not None
        self.mesh = mesh

    def set_material(self, i, mat):
        self.materials[i] = mat


class SkeletalMeshComponent(_Component):
    def __init__(self):
        super(SkeletalMeshComponent, self).__init__()
        self.mesh = None

    def set_skeletal_mesh_asset(self, mesh):
        self.mesh = mesh


class _Actor(_Props):
    def get_component_by_class(self, cls):
        for v in self._values.values():
            if isinstance(v, cls):
                return v
        return None

    def without_components(self):
        """What Unreal 5.9 gives as the template of a spawnable made from a class."""
        for k in self._values:
            self._values[k] = None
        return self


class CineCameraActor(_Actor):
    def __init__(self):
        super(CineCameraActor, self).__init__()
        self._values["camera_component"] = CineCameraComponent()

    def get_cine_camera_component(self):
        return self._values["camera_component"]


class StaticMeshActor(_Actor):
    def __init__(self):
        super(StaticMeshActor, self).__init__()
        self._values["static_mesh_component"] = StaticMeshComponent()


class SkeletalMeshActor(_Actor):
    def __init__(self):
        super(SkeletalMeshActor, self).__init__()
        self._values["skeletal_mesh_component"] = SkeletalMeshComponent()


class EditorActorSubsystem(object):
    def spawn_actor_from_class(self, cls, location, rotation):
        assert isinstance(location, Vector) and isinstance(rotation, Rotator)
        actor = cls()
        LEVEL.append(actor)
        return actor

    def destroy_actor(self, actor):
        LEVEL.remove(actor)
        return True


_SUBSYSTEMS = {EditorActorSubsystem: EditorActorSubsystem()}


def get_editor_subsystem(cls):
    return _SUBSYSTEMS[cls]


class MovieSceneBindingProxy(object):
    def __init__(self, template):
        self.template = template
        self.name = ""
        self.tracks = []
        self.guid = Guid()

    def add_track(self, cls):
        t = cls()
        self.tracks.append(t)
        return t

    def find_tracks_by_type(self, cls):
        return [t for t in self.tracks if isinstance(t, cls)]

    def set_display_name(self, name):
        self.name = name

    def get_object_template(self):
        return self.template

    def get_id(self):
        return self.guid


class LevelSequence(object):
    def __init__(self, path):
        self.path = path
        self.display_rate = None
        self.playback = [None, None]
        self.bindings = []
        self.tracks = []
        self.marks = []

    def set_display_rate(self, rate):
        self.display_rate = rate

    def set_playback_start_seconds(self, s):
        self.playback[0] = s

    def set_playback_end_seconds(self, s):
        self.playback[1] = s

    def get_tick_resolution(self):
        return FrameRate(24000, 1)

    def add_spawnable_from_class(self, cls):
        warnings.warn("LevelSequence: Function 'add_spawnable_from_class' on 'MovieSceneSequenceExtensions' is deprecated: AddSpawnableFromClass is deprecated.", DeprecationWarning)
        b = MovieSceneBindingProxy(cls().without_components())
        self.bindings.append(b)
        return b

    def add_spawnable_from_instance(self, actor):
        warnings.warn("LevelSequence: Function 'add_spawnable_from_instance' is deprecated: AddSpawnableFromInstance is deprecated.", DeprecationWarning)
        assert actor in LEVEL, "the actor must be in the level"
        b = MovieSceneBindingProxy(copy.deepcopy(actor))
        self.bindings.append(b)
        return b

    def add_track(self, cls):
        t = cls()
        self.tracks.append(t)
        return t

    def add_marked_frame(self, mark):
        assert isinstance(mark.get_editor_property("frame_number"), FrameNumber)
        self.marks.append(mark)

    def get_portable_binding_id(self, root, binding):
        bid = MovieSceneObjectBindingID()
        bid.set_editor_property("guid", binding.get_id())
        return bid


class LevelSequenceFactoryNew(object):
    pass


class MaterialInstanceConstant(_Props):
    pass


class MaterialInstanceConstantFactoryNew(object):
    pass


class _AssetTools(object):
    def create_asset(self, name, folder, cls, factory):
        path = "%s/%s" % (folder, name)
        assert path not in ASSETS, "%s exists" % path
        obj = LevelSequence(path) if cls is LevelSequence else cls()
        ASSETS[path] = obj
        return obj


class AssetToolsHelpers(object):
    @staticmethod
    def get_asset_tools():
        return _AssetTools()


class EditorAssetLibrary(object):
    @staticmethod
    def does_asset_exist(path):
        return path in ASSETS

    @staticmethod
    def delete_asset(path):
        ASSETS.pop(path, None)
        return True

    @staticmethod
    def save_loaded_asset(asset):
        return True


class MaterialEditingLibrary(object):
    @staticmethod
    def set_material_instance_parent(mi, parent):
        mi.parent = parent

    @staticmethod
    def set_material_instance_vector_parameter_value(mi, name, value):
        mi.color = value.rgba


class LevelSequenceEditorBlueprintLibrary(object):
    opened = None

    @staticmethod
    def open_level_sequence(seq):
        LevelSequenceEditorBlueprintLibrary.opened = seq

    @staticmethod
    def close_level_sequence():
        LevelSequenceEditorBlueprintLibrary.opened = None


def load_asset(path):
    if "missing" in path.lower():
        return None
    return ASSETS.get(path) or ("asset", path)


class ScopedSlowTask(object):
    def __init__(self, work, desc=""):
        self.work = work

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def make_dialog(self, can_cancel=False):
        pass

    def enter_progress_frame(self, work=1.0):
        pass
