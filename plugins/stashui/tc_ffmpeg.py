"""Stash UI – the ffmpeg side of the transcodes (see transcodes.py): what a file needs, the command line that
makes it, and reading ffmpeg's -progress output. No Stash and no state in here.

A transcode in stash is `<generated>/transcodes/<hash>.mp4`: H.264 + AAC in an
MP4. Stash serves it instead of the original as soon as the file exists.
"""

import json
import os
import re
import subprocess

NO_WINDOW = 0x08000000 if os.name == "nt" else 0  # (no console window pops up on Windows)

# stash's StreamingResolutionEnum -> height in pixels (0 = keep the original size)
MAX_SIZES = {"LOW": 240, "STANDARD": 480, "STANDARD_HD": 720, "FULL_HD": 1080, "FOUR_K": 2160, "ORIGINAL": 0}
PRESETS = ("ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow")
HASH_RE = re.compile(r"^[0-9a-fA-F]{8,64}$")

# Encoders offered besides libx264, when ffmpeg has them and they pass a test encode.
HARDWARE_ENCODERS = {
    "h264_nvenc": "NVIDIA NVENC",
    "h264_qsv": "Intel Quick Sync",
    "h264_vaapi": "VAAPI (Intel/AMD on Linux)",
    "h264_amf": "AMD AMF",
    "h264_videotoolbox": "Apple VideoToolbox",
}
VAAPI_DEVICE = "/dev/dri/renderD128"

# --- what plays in a browser (app/js/transcodes.js decides the same way: keep the two alike)

VIDEO_OK = {
    "mp4": {"h264"},
    "webm": {"vp8", "vp9", "av1"},
    "matroska": {"h264", "vp8", "vp9", "av1"},
}
AUDIO_OK = {
    "mp4": {"aac", "mp3"},
    "webm": {"vorbis", "opus"},
    "matroska": {"aac", "mp3", "vorbis", "opus"},
}


def container_kind(fmt, path=""):
    """A stash `format` (its own name or ffprobe's, e.g. "mov,mp4,m4a,3gp,3g2,mj2") -> mp4, mov, webm, matroska, avi, asf, flv, mpegts, ..."""
    names = {n.strip() for n in (fmt or "").lower().split(",") if n.strip()}
    ext = os.path.splitext(path or "")[1].lower()
    if names & {"matroska", "webm", "mkv"}:
        return "webm" if ext == ".webm" else "matroska"
    if names & {"mp4", "m4v", "mov", "m4a", "3gp"}:
        return "mov" if ext == ".mov" else "mp4"
    if names & {"asf", "wmv"}:
        return "asf"
    if names & {"mpegts", "mpegtsraw", "ts"}:
        return "mpegts"
    for name in ("avi", "flv", "ogg", "mpeg", "rm"):
        if name in names:
            return name
    return next(iter(sorted(names)), "") or "unknown"


def classify(video_codec, audio_codec, fmt, path="", hevc_ok=False):
    """`ok` plays as it is; otherwise the cheapest fix: `container` (remux), `audio`
    (re-encode the sound only), `video` (full re-encode); `unknown` has no video."""
    video = (video_codec or "").lower()
    audio = (audio_codec or "").lower()
    if not video:
        return "unknown"
    kind = container_kind(fmt, path)
    hevc = {"hevc"} if hevc_ok else set()
    if kind in VIDEO_OK:
        if video not in VIDEO_OK[kind] | (hevc if kind in ("mp4", "matroska") else set()):
            return "video"
        if audio and audio not in AUDIO_OK[kind]:
            return "audio"
        return "ok"
    # a container no browser plays (avi, wmv, flv, ts, mov): a remux when the codecs fit an mp4
    if video not in VIDEO_OK["mp4"] | hevc:
        return "video"
    if audio and audio not in AUDIO_OK["mp4"]:
        return "audio"
    return "container"


# --- probing


def probe_command(ffprobe, path):
    return [ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path]


def parse_probe(data):
    """ffprobe JSON -> {container, duration, video, audio} (video/audio None when absent)."""
    streams = data.get("streams") or []
    fmt = data.get("format") or {}

    def num(v, default=0.0):
        try:
            return float(v)
        except (TypeError, ValueError):
            return default

    def rate(v):
        try:
            a, b = str(v).split("/")
            return float(a) / float(b) if float(b) else 0.0
        except (ValueError, ZeroDivisionError):
            return 0.0

    def turned(s):
        """A phone's upright video is stored lying down with a note to turn it; ffmpeg turns it before any filter."""
        angle = next((d["rotation"] for d in s.get("side_data_list") or [] if "rotation" in d), (s.get("tags") or {}).get("rotate"))
        return round(num(angle)) % 180 == 90

    video = audio = None
    for s in streams:
        kind = s.get("codec_type")
        if kind == "video" and video is None and not (s.get("disposition") or {}).get("attached_pic"):
            video = {
                "index": s.get("index", 0),
                "codec": (s.get("codec_name") or "").lower(),
                "profile": s.get("profile") or "",
                "pixFmt": s.get("pix_fmt") or "",
                "width": int(num(s.get("width"))),
                "height": int(num(s.get("height"))),
                "fps": rate(s.get("avg_frame_rate")),
                "interlaced": (s.get("field_order") or "progressive") not in ("progressive", "unknown"),
            }
            if turned(s):
                video["width"], video["height"] = video["height"], video["width"]
        elif kind == "audio":
            ch = int(num(s.get("channels")))
            # ffmpeg's own default: the audio stream with the most channels
            if audio is None or ch > audio["channels"]:
                audio = {"index": s.get("index", 0), "codec": (s.get("codec_name") or "").lower(), "channels": ch}
    duration = num(fmt.get("duration"))
    if not duration and video is not None:
        duration = max((num(s.get("duration")) for s in streams if s.get("codec_type") == "video"), default=0.0)
    return {"container": fmt.get("format_name") or "", "duration": duration, "video": video, "audio": audio}


def probe(ffprobe, path, timeout=120):
    try:
        out = subprocess.run(probe_command(ffprobe, path), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, creationflags=NO_WINDOW)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise RuntimeError(f"ffprobe failed: {e}") from e
    if out.returncode != 0:
        raise RuntimeError("ffprobe: " + (out.stderr.strip().splitlines() or ["unreadable file"])[-1])
    try:
        return parse_probe(json.loads(out.stdout or "{}"))
    except ValueError as e:
        raise RuntimeError("ffprobe returned garbage") from e


# --- seeking: where the index is and how far apart the keyframes are

# Seconds between keyframes above which a seek in the browser stalls (it decodes from the previous one).
SLOW_GAP = 10.0
# Keyframes forced into every re-encode, so a seek never has far to decode.
FORCE_KEYFRAMES = "expr:gte(t,n_forced*2)"


def mp4_layout(path):
    """Whether an MP4/MOV has its index (`moov`) before the media data (`mdat`): True = fast start,
    False = index at the end (the browser must fetch the tail before it can seek), None = unknown.
    Reads only the top-level box headers."""
    try:
        with open(path, "rb") as f:
            total = os.fstat(f.fileno()).st_size
            pos = 0
            for _ in range(64):
                f.seek(pos)
                head = f.read(8)
                if len(head) < 8:
                    return None
                size = int.from_bytes(head[:4], "big")
                kind = head[4:8]
                header = 8
                if size == 1:
                    big = f.read(8)
                    if len(big) < 8:
                        return None
                    size = int.from_bytes(big, "big")
                    header = 16
                elif size == 0:
                    size = total - pos
                if kind == b"moov":
                    return True
                if kind == b"mdat":
                    return False
                if size < header:
                    return None
                pos += size
                if pos >= total:
                    return None
    except OSError:
        return None
    return None


def keyframe_command(ffprobe, path):
    return [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,dts_time,flags", "-of", "compact=p=0", path]


def parse_keyframes(text, duration=0.0):
    """ffprobe's packet list (compact: `pts_time=1.2|dts_time=1.1|flags=K_`) -> {count, maxGap}.
    maxGap includes the stretch from the last keyframe to the end; None without a keyframe."""
    times = []
    for line in text.splitlines():
        fields = dict(part.partition("=")[::2] for part in line.strip().split("|") if "=" in part)
        if "K" not in fields.get("flags", ""):
            continue
        for key in ("pts_time", "dts_time"):
            try:
                times.append(float(fields[key]))
                break
            except (KeyError, ValueError):
                continue
    times.sort()
    if not times:
        return {"count": 0, "maxGap": None}
    gaps = [b - a for a, b in zip(times, times[1:])]
    if duration and duration > times[-1]:
        gaps.append(duration - times[-1])
    return {"count": len(times), "maxGap": max(gaps) if gaps else (duration or 0.0)}


def keyframe_stats(ffprobe, path, duration=0.0, timeout=900):
    """Reads every video packet of the file (no decoding); takes a while on a big file."""
    try:
        out = subprocess.run(keyframe_command(ffprobe, path), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, creationflags=NO_WINDOW)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise RuntimeError(f"ffprobe failed: {e}") from e
    if out.returncode != 0:
        raise RuntimeError("ffprobe: " + (out.stderr.strip().splitlines() or ["unreadable file"])[-1])
    return parse_keyframes(out.stdout, duration)


def seek_issues(moov_first, max_gap):
    """What makes seeking in this file slow: `index` (moov at the end), `keyframes` (far apart)."""
    issues = []
    if moov_first is False:
        issues.append("index")
    if max_gap is not None and max_gap > SLOW_GAP:
        issues.append("keyframes")
    return issues


# --- options


def clamp(v, lo, hi, default):
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def normalize_options(raw, encoders=("libx264",)):
    """User options from the UI (or a task) -> the full set, with every value in range."""
    raw = raw or {}
    encoder = raw.get("encoder") if raw.get("encoder") in encoders else "libx264"
    preset = raw.get("preset") if raw.get("preset") in PRESETS else "superfast"
    on_error = "stop" if raw.get("onError") == "stop" else "continue"
    return {
        "encoder": encoder,
        "crf": clamp(raw.get("crf"), 0, 51, 23),
        "preset": preset,
        "maxHeight": clamp(raw.get("maxHeight"), 0, 8640, 0),
        "audioBitrate": clamp(raw.get("audioBitrate"), 64, 640, 192),
        "forceVideo": bool(raw.get("forceVideo")),
        "keepHevc": bool(raw.get("keepHevc")),
        "overwrite": bool(raw.get("overwrite")),
        "parallel": clamp(raw.get("parallel"), 1, 4, 1),
        "onError": on_error,
        "lowPriority": raw.get("lowPriority", True) is not False,
        "useStashArgs": raw.get("useStashArgs", True) is not False,
    }


# --- plan


def plan(info, opts):
    """What to do with a probed file: copy the streams the browser can use, encode the rest."""
    video, audio = info["video"], info["audio"]
    if video is None:
        raise RuntimeError("the file has no video stream")
    height = opts["maxHeight"]
    shorter = min(video["width"], video["height"]) if video["width"] and video["height"] else 0
    scale = bool(height) and shorter > height
    h264 = video["codec"] == "h264" and video["pixFmt"] in ("yuv420p", "yuvj420p")
    hevc = opts["keepHevc"] and video["codec"] == "hevc" and video["pixFmt"] in ("yuv420p", "yuvj420p")
    video_copy = (h264 or hevc) and not scale and not opts["forceVideo"]
    # copied keyframes stay where they are: far apart, every seek stalls, so the video is re-encoded
    far = "keyframes" in ((info.get("seek") or {}).get("issues") or [])
    reason = "keyframes" if video_copy and far else None
    if reason:
        video_copy = False
    audio_copy = audio is None or audio["codec"] in ("aac", "mp3")
    mode = "encode" if not video_copy else ("remux" if audio_copy else "audio")
    return {"videoCopy": video_copy, "audioCopy": audio_copy, "scale": scale, "mode": mode, "reason": reason}


def audio_bitrate(opts, channels):
    return max(opts["audioBitrate"], 64 * channels if channels > 2 else 0)


def scale_filter(video, height):
    """Shorter side down to `height`, the other kept even."""
    return f"scale=-2:{height}" if video["width"] >= video["height"] else f"scale={height}:-2"


def video_encoder_args(opts, video, scaled):
    enc, crf = opts["encoder"], opts["crf"]
    vf = [scale_filter(video, opts["maxHeight"])] if scaled else []
    if not scaled and (video["width"] % 2 or video["height"] % 2):
        vf = ["crop=trunc(iw/2)*2:trunc(ih/2)*2"]  # (H.264 in yuv420p needs even sides)
    if enc == "libx264":
        args = ["-c:v", "libx264", "-preset", opts["preset"], "-crf", str(crf), "-profile:v", "high", "-pix_fmt", "yuv420p"]
    elif enc == "h264_nvenc":
        args = ["-c:v", enc, "-preset", "p4", "-rc", "vbr", "-cq", str(crf), "-b:v", "0", "-profile:v", "high", "-pix_fmt", "yuv420p"]
    elif enc == "h264_qsv":
        args = ["-c:v", enc, "-global_quality", str(crf), "-preset", "veryfast", "-pix_fmt", "nv12"]
    elif enc == "h264_amf":
        args = ["-c:v", enc, "-quality", "speed", "-rc", "cqp", "-qp_i", str(crf), "-qp_p", str(crf), "-pix_fmt", "yuv420p"]
    elif enc == "h264_videotoolbox":
        args = ["-c:v", enc, "-q:v", str(max(1, min(100, 100 - crf * 2))), "-pix_fmt", "yuv420p"]
    elif enc == "h264_vaapi":
        vf += ["format=nv12", "hwupload"]
        args = ["-c:v", enc, "-qp", str(crf)]
    else:
        raise RuntimeError(f"unknown encoder {enc}")
    return (["-vf", ",".join(vf)] if vf else []) + args + ["-force_key_frames", FORCE_KEYFRAMES]


def split_args(value):
    """stash stores ffmpeg arguments as a list; a plain string is split on spaces."""
    if not value:
        return []
    if isinstance(value, str):
        return value.split()
    return [str(v) for v in value if str(v) != ""]


def build_command(ffmpeg, src, dst, info, opts, stash_args=None):
    """The full ffmpeg argument list. dst is written as MP4 whatever its extension."""
    p = plan(info, opts)
    video, audio = info["video"], info["audio"]
    stash_args = stash_args or {}
    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-y", "-progress", "pipe:1", "-nostats"]
    if opts["encoder"] == "h264_vaapi" and not p["videoCopy"]:
        cmd += ["-vaapi_device", VAAPI_DEVICE]
    if opts["useStashArgs"]:
        cmd += split_args(stash_args.get("input"))
    cmd += ["-i", src, "-map", f"0:{video['index']}"]
    if audio is not None:
        cmd += ["-map", f"0:{audio['index']}"]
    cmd += ["-sn", "-dn", "-map_chapters", "-1"]
    if p["videoCopy"]:
        cmd += ["-c:v", "copy"] + (["-tag:v", "hvc1"] if video["codec"] == "hevc" else [])
    else:
        cmd += video_encoder_args(opts, video, p["scale"])
    if audio is not None and p["audioCopy"]:
        cmd += ["-c:a", "copy"]
    elif audio is not None:
        cmd += ["-c:a", "aac", "-b:a", f"{audio_bitrate(opts, audio['channels'])}k"]
    cmd += ["-movflags", "+faststart", "-f", "mp4"]
    if opts["useStashArgs"]:
        cmd += split_args(stash_args.get("output"))
    return cmd + [dst], p


def encoder_test_command(ffmpeg, encoder):
    """A 0.2 s test encode with the real argument builder, to see whether an encoder works here."""
    video = {"index": 0, "codec": "h264", "pixFmt": "yuv420p", "width": 256, "height": 256}
    opts = normalize_options({"encoder": encoder}, ("libx264", encoder))
    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-y"]
    if encoder == "h264_vaapi":
        cmd += ["-vaapi_device", VAAPI_DEVICE]
    cmd += ["-f", "lavfi", "-i", "color=c=black:s=256x256:r=10:d=0.2"]
    cmd += video_encoder_args(opts, video, False)
    return cmd + ["-f", "null", "-"]


# --- progress


class Progress:
    """Folds ffmpeg's `-progress pipe:1` lines (key=value blocks ending in progress=…) into the latest values."""

    def __init__(self):
        self.seconds = 0.0
        self.fps = 0.0
        self.size = 0
        self.ended = False

    def feed(self, line):
        """True when a block is complete (values are fresh)."""
        key, _, value = line.strip().partition("=")
        try:
            if key in ("out_time_us", "out_time_ms"):
                self.seconds = max(0.0, int(value) / 1_000_000)
            elif key == "fps":
                self.fps = float(value)
            elif key == "total_size":
                self.size = int(value)
        except ValueError:
            pass  # "N/A" before the first frame
        if key == "progress":
            self.ended = value.strip() == "end"
            return True
        return False


class SpeedMeter:
    """Media seconds encoded per wall second over a short window (so a pause or a slow
    stretch doesn't skew it the way ffmpeg's lifetime average does)."""

    def __init__(self, window=10.0):
        self.window = window
        self.samples = []

    def add(self, wall, media):
        self.samples.append((wall, media))
        while len(self.samples) > 2 and wall - self.samples[0][0] > self.window:
            self.samples.pop(0)

    def reset(self):
        self.samples = []

    def speed(self):
        if len(self.samples) < 2:
            return 0.0
        (w0, m0), (w1, m1) = self.samples[0], self.samples[-1]
        return (m1 - m0) / (w1 - w0) if w1 > w0 else 0.0


def output_ok(src_info, out_info):
    """Reject an output that has no video or is clearly cut short."""
    if out_info["video"] is None:
        return "the output has no video"
    want = src_info["duration"]
    got = out_info["duration"]
    if want > 5 and got < want * 0.97 - 1:
        return f"the output is {got:.0f}s of {want:.0f}s"
    return None
