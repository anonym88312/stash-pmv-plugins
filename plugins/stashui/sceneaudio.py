"""Stash UI – the sound of scenes: the part that needs the files (backend.py hands the "audio_…" modes over).

The listening itself happens in the browser (app/js/sceneaudio.js). Here:

* mode "audio_settings": the saved settings of every scene that has some.
      output: {"<scene id>": {"gain", "delay", "mono", "swap", "side", "track"}, ...}
* mode "audio_save": keeps one scene's settings (null, or nothing changed from the recording = forget them).
      args:   {"mode": "audio_save", "scene_id": "12", "settings": {...} | null}
      output: {"settings": {...} | null}
* mode "audio_scene": what is known about a scene without running anything.
      output: {"settings", "path", "probe", "loudness": {"<stream>": {...}}, "fileError", "tools": {"ffmpeg", "ffprobe"}}
* mode "audio_probe": ffprobe's list of the audio streams.
* mode "audio_loudness": EBU R128 loudness of one stream ("stream": 0 = the first). Decodes the whole file, so it takes a while.

Kept in <Stash's config folder>/stashui-audio (not the plugin folder: an update would replace it): scenes.json and
probe-<scene id>.json, which is only good for the file it was made of (path, size, time).
"""

import json
import math
import os
import re
import shutil
import subprocess
import time

LOUDNESS_TIMEOUT = 3600
PROBE_TIMEOUT = 60
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
LOW_PRIORITY = 0x00004000 if os.name == "nt" else 0  # below normal (elsewhere: nice, see loudness())

GAIN_RANGE = (-24.0, 24.0)
DELAY_RANGE = (0, 1000)


def probe_command(ffprobe, path):
    """ffprobe: every audio stream plus the container, as JSON."""
    return [ffprobe, "-v", "error", "-print_format", "json", "-show_streams", "-show_format", "-select_streams", "a", path]


def loudness_command(ffmpeg, path, stream=0):
    """ffmpeg: decodes one audio stream through the EBU R128 meter and throws the audio away."""
    return [
        ffmpeg, "-nostdin", "-nostats", "-hide_banner", "-v", "info", "-i", path,
        "-map", f"0:a:{int(stream)}", "-vn", "-sn", "-dn",
        "-filter:a", "ebur128=peak=true", "-f", "null", "-",
    ]


def _int(value):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def _float(value):
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def parse_probe(data):
    """ffprobe's JSON → {duration, streams: [...]} with one entry per audio stream, in
    stream order (so entry N is ffmpeg's `a:N`)."""
    streams = []
    for n, s in enumerate(x for x in (data.get("streams") or []) if x.get("codec_type") == "audio"):
        tags = {str(k).lower(): v for k, v in (s.get("tags") or {}).items()}
        disposition = s.get("disposition") or {}
        streams.append({
            "index": n,
            "codec": str(s.get("codec_name") or "?"),
            "profile": s.get("profile") or None,
            "channels": _int(s.get("channels")) or 0,
            "layout": s.get("channel_layout") or None,
            "sampleRate": _int(s.get("sample_rate")),
            "bitrate": _int(s.get("bit_rate")) or _int(tags.get("bps")) or _int(tags.get("bps-eng")),
            "language": (tags.get("language") or None) if tags.get("language") not in ("und", "") else None,
            "title": tags.get("title") or None,
            "default": bool(disposition.get("default")),
            "forced": bool(disposition.get("forced")),
            "duration": _float(s.get("duration")),
        })
    fmt = data.get("format") or {}
    return {"duration": _float(fmt.get("duration")), "streams": streams}


EBUR_INTEGRATED = re.compile(r"^\s*I:\s+(-?[\d.]+|-?inf)\s+LUFS", re.MULTILINE)
EBUR_RANGE = re.compile(r"^\s*LRA:\s+(-?[\d.]+|-?inf)\s+LU\b", re.MULTILINE)
EBUR_PEAK = re.compile(r"^\s*Peak:\s+(-?[\d.]+|-?inf)\s+dBFS", re.MULTILINE)


def parse_loudness(stderr):
    """The summary ffmpeg's ebur128 filter prints at the end → {integrated, range, truePeak}
    (LUFS / LU / dBTP; None when the value is missing or infinite, as for silence)."""
    text = stderr.split("Summary:")[-1] if "Summary:" in stderr else stderr

    def pick(rx):
        m = rx.search(text)
        return _float(m.group(1)) if m else None

    integrated = pick(EBUR_INTEGRATED)
    if integrated is None and "Summary:" not in stderr:
        return None
    return {"integrated": integrated, "range": pick(EBUR_RANGE), "truePeak": pick(EBUR_PEAK)}


def normalize_settings(raw):
    """A scene's saved settings, clamped; None when they're the neutral ones (nothing to keep)."""
    if not isinstance(raw, dict):
        return None
    gain = _float(raw.get("gain")) or 0.0
    gain = max(GAIN_RANGE[0], min(GAIN_RANGE[1], round(gain * 2) / 2))
    delay = _int(raw.get("delay")) or 0
    delay = max(DELAY_RANGE[0], min(DELAY_RANGE[1], delay))
    track = _int(raw.get("track"))
    if track is not None and track < 0:
        track = None
    out = {
        "gain": gain,
        "delay": delay,
        "mono": raw.get("mono") is True,
        "swap": raw.get("swap") is True,
        # one side of the file on both speakers; "both" = as recorded
        "side": raw.get("side") if raw.get("side") in ("left", "right") else "both",
        "track": track,
    }
    if out["gain"] == 0 and out["delay"] == 0 and not out["mono"] and not out["swap"] and out["side"] == "both" and out["track"] is None:
        return None
    return out


# ---------- ffmpeg / ffprobe ----------


def find_tools(stash, conn):
    """Stash's own setting first, then the copy it downloads into its config folder, then PATH; ffprobe also next to ffmpeg."""
    ext = ".exe" if os.name == "nt" else ""
    out = {}
    for name in ("ffmpeg", "ffprobe"):
        try:  # (one by one: an older Stash without the field only costs that field)
            path = stash.gql(f"query {{ configuration {{ general {{ {name}Path }} }} }}")["configuration"]["general"].get(name + "Path")
        except Exception:  # noqa: BLE001
            path = None
        spots = [path, os.path.join(config_dir(conn), name + ext)]
        if name == "ffprobe" and out["ffmpeg"]:
            spots.append(os.path.join(os.path.dirname(out["ffmpeg"]), name + ext))
        out[name] = next((p for p in spots if p and os.path.isfile(p)), None) or shutil.which(name)
    return out


# ---------- What is kept ----------


def config_dir(conn):
    c = {str(k).lower(): v for k, v in (conn or {}).items()}
    return str(c.get("dir") or "") or os.path.join(os.path.expanduser("~"), ".stash")


def replace_file(tmp, path):
    """os.replace; Windows refuses while another process is just reading the file, so it gets a few tries."""
    for last in (False,) * 20 + (True,):
        try:
            return os.replace(tmp, path)
        except PermissionError:
            if last:
                raise
            time.sleep(0.05)


class Kept:
    def __init__(self, conn):
        self.dir = os.path.join(config_dir(conn), "stashui-audio")

    def path(self, name):
        return os.path.join(self.dir, name)

    def read(self, name):
        try:
            with open(self.path(name), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def write(self, name, data):
        os.makedirs(self.dir, exist_ok=True)
        tmp = self.path(f"{name}.{os.getpid()}.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        replace_file(tmp, self.path(name))

    def scenes(self):
        return self.read("scenes.json") or {}

    def save_scene(self, sid, settings):
        """One writer at a time: every call is a process of its own, and two devices may save at the same moment."""
        os.makedirs(self.dir, exist_ok=True)
        lock = self.path("scenes.lock")
        for _ in range(100):
            try:
                os.close(os.open(lock, os.O_CREAT | os.O_EXCL))
                break
            except FileExistsError:
                try:
                    if time.time() - os.path.getmtime(lock) > 10:  # left behind by a process that was killed
                        os.remove(lock)
                        continue
                except OSError:
                    pass
                time.sleep(0.05)
            except PermissionError:  # (Windows, while the other one is just removing it)
                time.sleep(0.05)
        else:
            raise RuntimeError("The sound settings are being saved by something else – try again")
        try:
            scenes = self.scenes()
            if settings is None:
                scenes.pop(sid, None)
            else:
                scenes[sid] = settings
            self.write("scenes.json", scenes)
        finally:
            try:
                os.remove(lock)
            except OSError:
                pass


# ---------- The modes ----------


def scene_id(args):
    sid = str(args.get("scene_id") or "").strip()
    if not sid.isdigit():
        raise ValueError("scene_id is missing")
    return sid


def scene_file(stash, sid):
    """→ (path, stamp); the path comes from Stash, not from the browser."""
    s = stash.gql("query($id: ID!) { findScene(id: $id) { files { path } } }", {"id": sid}).get("findScene")
    if not s or not s.get("files"):
        raise ValueError("This scene has no file")
    path = s["files"][0]["path"]
    try:
        st = os.stat(path)
    except OSError as e:
        raise ValueError(f"The file can't be read: {e.strerror or e}") from e
    return path, {"path": path, "size": st.st_size, "mtime": int(st.st_mtime)}


def known(kept, sid, stamp):
    d = kept.read(f"probe-{sid}.json")
    return d if d and d.get("stamp") == stamp else {"stamp": stamp, "probe": None, "loudness": {}}


def scene(stash, args, conn, kept):
    sid = scene_id(args)
    out = {"settings": normalize_settings(kept.scenes().get(sid)), "path": None, "probe": None, "loudness": {}, "fileError": None, "tools": find_tools(stash, conn)}
    try:
        path, stamp = scene_file(stash, sid)
    except ValueError as e:
        out["fileError"] = str(e)
        return out
    d = known(kept, sid, stamp)
    out.update(path=path, probe=d["probe"], loudness=d["loudness"])
    return out


def probe(stash, args, conn, kept):
    sid = scene_id(args)
    ffprobe = find_tools(stash, conn)["ffprobe"]
    if not ffprobe:
        raise RuntimeError("ffprobe not found")
    path, stamp = scene_file(stash, sid)
    r = subprocess.run(probe_command(ffprobe, path), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=PROBE_TIMEOUT, creationflags=NO_WINDOW)
    if r.returncode != 0:
        raise RuntimeError(f"ffprobe: {last_line(r.stderr) or r.returncode}")
    d = known(kept, sid, stamp)
    d["probe"] = parse_probe(json.loads(r.stdout or "{}"))
    kept.write(f"probe-{sid}.json", d)
    return d["probe"]


def loudness(stash, args, conn, kept):
    sid = scene_id(args)
    stream = max(0, int(args.get("stream") or 0))
    ffmpeg = find_tools(stash, conn)["ffmpeg"]
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found – Stash normally brings its own")
    path, stamp = scene_file(stash, sid)
    if hasattr(os, "nice"):
        os.nice(10)  # this process only does the measuring: ffmpeg inherits it
    try:
        r = subprocess.run(loudness_command(ffmpeg, path, stream), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=LOUDNESS_TIMEOUT, creationflags=NO_WINDOW | LOW_PRIORITY)
    except subprocess.TimeoutExpired as e:
        raise RuntimeError("Measuring took longer than an hour and was stopped") from e
    found = parse_loudness(r.stderr or "")
    if r.returncode != 0 or found is None:
        raise RuntimeError(f"ffmpeg couldn't measure this sound: {last_line(r.stderr) or r.returncode}")
    d = known(kept, sid, stamp)  # (read again: measuring takes minutes)
    d["loudness"][str(stream)] = found
    kept.write(f"probe-{sid}.json", d)
    return found


def last_line(text):
    lines = [x.strip() for x in (text or "").splitlines() if x.strip()]
    return lines[-1] if lines else ""


def save(stash, args, conn, kept):
    sid = scene_id(args)
    settings = normalize_settings(args.get("settings"))
    kept.save_scene(sid, settings)
    return {"settings": settings}


def run(mode, stash, args, conn):
    kept = Kept(conn)
    if mode == "audio_settings":
        return kept.scenes()
    ops = {"audio_scene": scene, "audio_probe": probe, "audio_loudness": loudness, "audio_save": save}
    if mode not in ops:
        raise ValueError(f"unknown mode: {mode}")
    return ops[mode](stash, args, conn, kept)
