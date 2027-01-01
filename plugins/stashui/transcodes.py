"""Stash UI – Stash's transcodes (backend.py hands the "tc_…" modes over).

A transcode is `<generated>/transcodes/<hash>.mp4`, an H.264/AAC MP4 that Stash plays instead of a file the browser
can't play. Stash uses it as soon as it exists, so there is nothing to register. They are made with ffmpeg directly
(not with Stash's Generate task) to know what happens per file: progress, speed, what is copied and what is encoded.

  tc_info          {}                            ffmpeg, encoders, folders, disk, default options
  tc_transcodes    {}                            the files in the transcodes folder
  tc_delete        {hashes?, orphans?, partials?}  deletes transcodes (orphans: only those without a scene) / unfinished files
  tc_status        {}                            the latest runs (without their scenes)
  tc_items         {batchId}                     every scene of a run
  tc_scene_status  {sceneIds}                    what the player's info bar shows of a scene
  tc_seek          {sceneId}                     why seeking in a scene's file may stall
  tc_mark_queued   {batchId, jobId, sceneIds}    a run that waits in Stash's job queue
  tc_control       {batchId, action, sceneIds?}  pause | resume | skip
  tc_run           {batchId, sceneIds, options}  as a plugin task: these scenes, one Stash job
  tc_needed        {}                            as a plugin task: every scene a browser can't play

A run is one Stash job. Its state (progress of each running file, how every scene ended) is kept in
<Stash's config folder>/stashui-transcodes, because Stash drops what a task says and marks the job finished however it ended.
"""

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import tc_ffmpeg as ff

STALE_AFTER = 20  # seconds without a heartbeat: the job is gone
KEEP_BATCHES = 30
GIB = 1024**3
BATCH_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


# --- logging (stash raw-plugin protocol: \x01 <level> \x02 <message> on stderr)

_log_lock = threading.Lock()


def log(level, msg):
    with _log_lock:
        sys.stderr.write(f"\x01{level}\x02[Stash UI] {msg}\n")
        sys.stderr.flush()


def log_progress(value):
    with _log_lock:
        sys.stderr.write(f"\x01p\x02{max(0.0, min(1.0, value)):.4f}\n")
        sys.stderr.flush()


# --- stash


class Library:
    """What is asked of Stash; `stash` is backend.py's connection."""

    def __init__(self, stash, conn):
        self.gql = stash.gql
        c = {str(k).lower(): v for k, v in (conn or {}).items()}
        self.config_dir = str(c.get("dir") or "") or os.path.join(os.path.expanduser("~"), ".stash")

    def settings(self):
        plugins = self.gql("query { configuration { plugins } }")["configuration"].get("plugins") or {}
        return plugins.get("stashui") or {}

    def general(self, basic=False):
        """The stash settings that matter here. Only the first two are certain to exist in every
        version; the others are asked one by one so a missing field costs only itself (`basic`
        skips them: enough for the paths and the hash)."""
        general = self.gql("query { configuration { general { generatedPath videoFileNamingAlgorithm } } }")[
            "configuration"
        ]["general"]
        if basic:
            return general
        for field in ("maxTranscodeSize", "transcodeInputArgs", "transcodeOutputArgs", "ffmpegPath", "ffprobePath"):
            try:
                general[field] = self.gql(f"query {{ configuration {{ general {{ {field} }} }} }}")[
                    "configuration"
                ]["general"][field]
            except Exception:  # noqa: BLE001
                general[field] = None
        return general

    SCENE_FIELDS = (
        "id title files { path format video_codec audio_codec width height duration size "
        "fingerprints { type value } }"
    )

    def scenes(self, scene_ids):
        """The scenes in the given order; missing ones are left out."""
        data = self.gql(
            f"""query($ids: [ID!]) {{
              findScenes(ids: $ids, filter: {{per_page: -1}}) {{ scenes {{ {self.SCENE_FIELDS} }} }}
            }}""",
            {"ids": [str(i) for i in scene_ids]},
        )
        by_id = {s["id"]: s for s in data["findScenes"]["scenes"]}
        return [by_id[str(i)] for i in scene_ids if str(i) in by_id]

    def all_scenes(self, per_page=500):
        page = 1
        while True:
            data = self.gql(
                f"""query($page: Int!, $per: Int!) {{
                  findScenes(filter: {{page: $page, per_page: $per, sort: "path"}}) {{
                    count scenes {{ {self.SCENE_FIELDS} }}
                  }}
                }}""",
                {"page": page, "per": per_page},
            )["findScenes"]
            yield from data["scenes"]
            if page * per_page >= data["count"] or not data["scenes"]:
                return
            page += 1

    def job_ids(self):
        """Ids of the jobs that are queued or running; None when stash can't say."""
        try:
            data = self.gql("query { jobQueue { id status } }")
        except Exception:  # noqa: BLE001
            return None
        return {str(j["id"]) for j in data.get("jobQueue") or []}


# --- settings and where things are


class Settings:
    """Settings → Transcoding and FFmpeg"""

    def __init__(self, raw):
        try:
            self.min_free = max(0.0, float(raw["tcMinFree"])) * GIB
        except (KeyError, TypeError, ValueError):
            self.min_free = 5 * GIB
        self.hevc_ok = raw.get("tcHevc") is True


def find_binary(name, *spots):
    return next((p for p in spots if p and os.path.isfile(p)), None) or shutil.which(name)


class Tools:
    """ffmpeg and ffprobe: Stash's own setting, then the copy it keeps in its config folder, then PATH; ffprobe also next to ffmpeg."""

    def __init__(self, general, config_dir):
        ext = ".exe" if os.name == "nt" else ""
        self.ffmpeg = find_binary("ffmpeg", general.get("ffmpegPath"), os.path.join(config_dir, "ffmpeg" + ext))
        beside = os.path.join(os.path.dirname(self.ffmpeg), "ffprobe" + ext) if self.ffmpeg else ""
        self.ffprobe = find_binary("ffprobe", general.get("ffprobePath"), os.path.join(config_dir, "ffprobe" + ext), beside)

    def require(self):
        if not self.ffmpeg or not self.ffprobe:
            raise RuntimeError("ffmpeg / ffprobe not found (Settings → Transcoding and FFmpeg)")


def transcodes_dir(general, create=False):
    generated = str(general.get("generatedPath") or "").strip()
    if not generated:
        raise RuntimeError("stash has no generated folder configured")
    path = os.path.join(generated, "transcodes")
    if create:
        os.makedirs(path, exist_ok=True)
    return path


def stash_args(general):
    return {"input": general.get("transcodeInputArgs"), "output": general.get("transcodeOutputArgs")}


def scene_hash(scene, algo):
    want = "md5" if str(algo).upper() == "MD5" else "oshash"
    files = scene.get("files") or []
    for fp in (files[0].get("fingerprints") or []) if files else []:
        if fp.get("type") == want and fp.get("value"):
            return fp["value"]
    return None


def disk_usage(path):
    probe = path
    while probe and not os.path.exists(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    try:
        u = shutil.disk_usage(probe)
        return {"free": u.free, "total": u.total}
    except OSError:
        return {"free": None, "total": None}


# --- state

ITEM_STATES = ("queued", "running", "done", "failed", "skipped")


def replace_file(tmp, path):
    """os.replace; Windows refuses while another process is just reading the file, so it gets a few tries."""
    for last in (False,) * 20 + (True,):
        try:
            return os.replace(tmp, path)
        except PermissionError:
            if last:
                raise
            time.sleep(0.05)


LIVE = ("running", "queued")


class StateStore:
    def __init__(self, config_dir):
        self.dir = os.path.join(config_dir, "stashui-transcodes")

    def path(self, name):
        return os.path.join(self.dir, name)

    def read(self, name):
        try:
            with open(self.path(name), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def write(self, name, data):
        try:
            os.makedirs(self.dir, exist_ok=True)
            tmp = self.path(f"{name}.{threading.get_ident()}.tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f)
            replace_file(tmp, self.path(name))
        except OSError as e:
            log("w", f"cannot save {name}: {e}")

    def remove(self, name):
        try:
            os.remove(self.path(name))
        except OSError:
            pass

    def batch_ids(self):
        try:
            names = os.listdir(self.dir)
        except OSError:
            return []
        return [n[len("batch-") : -len(".json")] for n in names if n.startswith("batch-") and n.endswith(".json") and "-items" not in n]

    def meta(self, batch_id):
        return self.read(f"batch-{batch_id}.json")

    def items(self, batch_id):
        return self.read(f"batch-{batch_id}-items.json")

    def put_meta(self, batch_id, meta):
        self.write(f"batch-{batch_id}.json", meta)

    def put_items(self, batch_id, items):
        self.write(f"batch-{batch_id}-items.json", items)

    def control(self, batch_id):
        return self.read(f"control-{batch_id}.json") or {}

    def put_control(self, batch_id, control):
        self.write(f"control-{batch_id}.json", control)

    def prune(self):
        metas = [(i, self.meta(i) or {}) for i in self.batch_ids()]
        metas = sorted((m.get("createdAt", 0), i) for i, m in metas if m.get("state") not in LIVE)  # (never one that still runs or waits)
        for _, batch_id in metas[:-KEEP_BATCHES]:
            for name in (f"batch-{batch_id}.json", f"batch-{batch_id}-items.json", f"control-{batch_id}.json"):
                self.remove(name)


class SeekCache:
    """What was found out about each file's seekability, keyed by path and valid while its size and mtime stay."""

    NAME = "seek.json"

    def __init__(self, store):
        self.store = store
        self.data = store.read(self.NAME) or {}
        self.dirty = False

    def check(self, path, kind, ffprobe=None, duration=0.0, deep=False):
        """-> {moovFirst, maxGap, keyframes, scanned, issues}. `deep` reads the whole file for its keyframes (once)."""
        st = os.stat(path)
        ent = self.data.get(path)
        if not ent or ent.get("size") != st.st_size or ent.get("mtime") != st.st_mtime:
            ent = {"size": st.st_size, "mtime": st.st_mtime, "scanned": False, "maxGap": None, "keyframes": None}
            ent["moovFirst"] = ff.mp4_layout(path) if kind in ("mp4", "mov") else None
            self.data[path] = ent
            self.dirty = True
        if deep and not ent["scanned"] and ffprobe:
            stats = ff.keyframe_stats(ffprobe, path, duration)
            ent.update(scanned=True, maxGap=stats["maxGap"], keyframes=stats["count"])
            self.dirty = True
        return {**{k: ent[k] for k in ("moovFirst", "maxGap", "keyframes", "scanned")}, "issues": ff.seek_issues(ent["moovFirst"], ent["maxGap"])}

    def save(self):
        if self.dirty:
            self.store.write(self.NAME, self.data)
            self.dirty = False


def counts_of(items):
    counts = {s: 0 for s in ITEM_STATES}
    for it in items:
        counts[it["state"]] += 1
    return counts


# --- a running batch


def _child_setup(low_priority):
    """Linux / macOS, in the new process: Stash kills a stopped job, so ffmpeg has to go with it (Linux only)."""

    try:
        import ctypes

        libc = ctypes.CDLL(None, use_errno=True)  # (loaded here: the new process does as little as possible)
    except Exception:  # noqa: BLE001
        libc = None

    def setup():
        try:
            libc.prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG
        except Exception:  # noqa: BLE001 - not Linux
            pass
        if low_priority:
            try:
                os.nice(10)
            except OSError:
                pass

    return setup


def _tie_to_us():
    """Windows' way to the same end: everything started from here is in a job object that dies with this process."""
    try:
        import ctypes
        from ctypes import wintypes

        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.CreateJobObjectW.restype = wintypes.HANDLE
        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k.GetCurrentProcess.restype = wintypes.HANDLE

        class Basic(ctypes.Structure):
            _fields_ = [("a", ctypes.c_int64), ("b", ctypes.c_int64), ("LimitFlags", wintypes.DWORD), ("c", ctypes.c_size_t), ("d", ctypes.c_size_t),
                        ("e", wintypes.DWORD), ("f", ctypes.c_size_t), ("g", wintypes.DWORD), ("h", wintypes.DWORD)]

        class Extended(ctypes.Structure):
            _fields_ = [("Basic", Basic), ("io", ctypes.c_uint64 * 6), ("m", ctypes.c_size_t * 4)]

        info = Extended()
        info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        job = k.CreateJobObjectW(None, None)
        k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
        k.AssignProcessToJobObject(job, k.GetCurrentProcess())  # (the handle stays open until this process ends)
    except Exception as e:  # noqa: BLE001
        log("d", f"ffmpeg isn't tied to this job: {e}")


CAN_PAUSE = hasattr(signal, "SIGSTOP")  # (Windows can't hold a process)


class Batch:
    """Runs scenes through ffmpeg, keeps the batch's record up to date and obeys pause/skip."""

    def __init__(self, store, batch_id, tools, general, options, min_free, job_id=None):
        self.store = store
        self.id = batch_id
        self.tools = tools
        self.general = general
        self.opts = options
        self.min_free = min_free
        self.dir = transcodes_dir(general, create=True)
        self.lock = threading.RLock()
        self.items = []
        self.by_id = {}
        self.procs = {}
        self.cancelled = set()
        self.paused = False
        self.stopping = False
        self.halt = None  # why the remaining scenes aren't run (error stop, disk full)
        self.rev = 0
        self.items_dirty = False
        self.active_seconds = 0.0
        self._last_tick = time.time()
        self._stop_tick = threading.Event()
        old = store.meta(batch_id) or {}
        self.meta = {
            "id": batch_id,
            "jobId": job_id or old.get("jobId"),
            "state": "running",
            "createdAt": old.get("createdAt") or time.time(),
            "startedAt": time.time(),
            "finishedAt": None,
            "options": options,
            "pid": os.getpid(),
            "error": None,
        }

    # records

    def snapshot(self):
        with self.lock:
            running = [dict(it) for it in self.items if it["state"] == "running"]
            media_done = sum(
                (it["duration"] if it["state"] == "done" else it["duration"] * it["progress"] if it["state"] == "running" else 0.0)
                for it in self.items
            )
            done = [it for it in self.items if it["state"] == "done"]
            mode_stats = {}
            for it in done:
                if it.get("mode") and it.get("startedAt") and it.get("finishedAt"):
                    m = mode_stats.setdefault(it["mode"], {"media": 0.0, "wall": 0.0, "n": 0})
                    m["media"] += it["duration"]
                    m["wall"] += max(0.0, it["finishedAt"] - it["startedAt"] - (it.get("pausedFor") or 0.0))
                    m["n"] += 1
            meta = {
                **self.meta,
                "paused": self.paused,
                "updatedAt": time.time(),
                "total": len(self.items),
                "counts": counts_of(self.items),
                "mediaTotal": sum(it["duration"] for it in self.items if it["state"] in ("queued", "running", "done")),
                "mediaDone": media_done,
                "activeSeconds": self.active_seconds,
                "bytesIn": sum(it["size"] for it in done),
                "bytesOut": sum(it.get("outSize") or 0 for it in done),
                "speed": sum(it.get("speed") or 0.0 for it in running),
                "modeStats": mode_stats,
                "rev": self.rev,
                "running": running,
            }
        return meta

    def flush(self, force_items=False):
        with self.lock:
            meta = self.snapshot()
            write_items = self.items_dirty or force_items
            items = [dict(it) for it in self.items] if write_items else None
            self.items_dirty = False
        self.store.put_meta(self.id, meta)
        if items is not None:
            self.store.put_items(self.id, items)
        if meta["mediaTotal"]:
            log_progress(meta["mediaDone"] / meta["mediaTotal"])

    def changed(self):
        """An item changed state (not just progress): the items file must be rewritten."""
        with self.lock:
            self.rev += 1
            self.items_dirty = True

    # control

    def _tick(self):
        """Heartbeat: apply pause/skip from the control file, save the record."""
        while not self._stop_tick.wait(0.5):
            now = time.time()
            with self.lock:
                if not self.paused:
                    self.active_seconds += now - self._last_tick
                else:
                    for it in self.items:
                        if it["state"] == "running":
                            it["pausedFor"] = (it.get("pausedFor") or 0.0) + now - self._last_tick
                self._last_tick = now
            ctl = self.store.control(self.id)
            self._apply_control(ctl)
            self.flush()

    def _apply_control(self, ctl):
        want_pause = bool(ctl.get("paused"))
        with self.lock:
            skip = set(str(i) for i in ctl.get("skip") or [])
            for scene_id in skip - self.cancelled:
                self.cancelled.add(scene_id)
                proc = self.procs.get(scene_id)
                if proc:
                    self._kill(proc)
            if want_pause != self.paused and CAN_PAUSE:
                self.paused = want_pause
                for proc in self.procs.values():
                    self._signal(proc, signal.SIGSTOP if want_pause else signal.SIGCONT)

    @staticmethod
    def _signal(proc, sig):
        try:
            proc.send_signal(sig)
        except OSError:
            pass

    @staticmethod
    def _kill(proc):
        try:
            proc.kill()
        except OSError:
            pass

    def stop(self):
        with self.lock:
            self.stopping = True
            for proc in self.procs.values():
                self._kill(proc)

    # work

    def add_scene(self, scene, algo):
        """Adds a scene as an item; one that can't be run is added as failed/skipped."""
        files = scene.get("files") or []
        f = files[0] if files else {}
        title = scene.get("title") or os.path.basename(f.get("path") or "") or f"Scene {scene['id']}"
        item = {
            "sceneId": str(scene["id"]),
            "title": title,
            "path": f.get("path") or "",
            "hash": scene_hash(scene, algo),
            "size": int(f.get("size") or 0),
            "duration": float(f.get("duration") or 0.0),
            "state": "queued",
            "mode": None,
            "progress": 0.0,
            "speed": 0.0,
            "fps": 0.0,
            "outSize": None,
            "startedAt": None,
            "finishedAt": None,
            "error": None,
            "note": None,
        }
        out = os.path.join(self.dir, f"{item['hash']}.mp4") if item["hash"] else None
        if not files:
            item.update(state="failed", error="the scene has no file")
        elif not item["hash"]:
            item.update(state="failed", error=f"the scene has no {str(algo).lower()} checksum yet (run a scan)")
        elif not self.opts["overwrite"] and os.path.exists(out):
            item.update(state="skipped", note="already transcoded", outSize=os.path.getsize(out))
        self.items.append(item)
        self.by_id[item["sceneId"]] = item

    def add_missing(self, scene_id, note="scene not found"):
        item = {
            "sceneId": str(scene_id), "title": f"Scene {scene_id}", "path": "", "hash": None, "size": 0, "duration": 0.0,
            "state": "failed", "mode": None, "progress": 0.0, "speed": 0.0, "fps": 0.0, "outSize": None,
            "startedAt": None, "finishedAt": None, "error": note, "note": None,
        }
        self.items.append(item)
        self.by_id[item["sceneId"]] = item

    def run(self):
        self._ticker = threading.Thread(target=self._tick, daemon=True)
        self._ticker.start()
        self.changed()
        self.flush(force_items=True)
        queued = [it for it in self.items if it["state"] == "queued"]
        try:
            with ThreadPoolExecutor(max_workers=self.opts["parallel"]) as pool:
                list(pool.map(self._work, queued))
        finally:
            self._stop_tick.set()
            self._ticker.join(timeout=2)
            with self.lock:
                for it in self.items:
                    if it["state"] in ("queued", "running"):
                        it.update(state="skipped", note=self.halt or "not run", progress=0.0, speed=0.0)
                self.meta["finishedAt"] = time.time()
                self.meta["state"] = "stopped" if self.stopping else "done"
                self.paused = False
            self.changed()
            self.flush(force_items=True)

    def _skip(self, item, note):
        with self.lock:
            item.update(state="skipped", note=note, progress=0.0, speed=0.0)
        self.changed()

    def _fail(self, item, error):
        with self.lock:
            item.update(state="failed", error=error, progress=0.0, speed=0.0, finishedAt=time.time())
            if self.opts["onError"] == "stop" and not self.halt:
                self.halt = "stopped after an error"
        self.changed()
        log("w", f"{item['title']}: {error}")

    def _work(self, item):
        sid = item["sceneId"]
        while self.paused and not self.stopping and not self.halt:
            time.sleep(0.3)
        if self.stopping or self.halt:
            return self._skip(item, self.halt or "stopped")
        if sid in self.cancelled:
            return self._skip(item, "skipped by you")
        final = os.path.join(self.dir, f"{item['hash']}.mp4")
        part = final + ".part"
        try:
            info = ff.probe(self.tools.ffprobe, item["path"])
            info["seek"] = self._seek(item, info)
            command, plan = ff.build_command(self.tools.ffmpeg, item["path"], part, info, self.opts, stash_args(self.general))
        except (RuntimeError, OSError) as e:
            return self._fail(item, str(e))
        free = disk_usage(self.dir)["free"]
        if free is not None and free - item["size"] < self.min_free:
            self.halt = "out of disk space"
            return self._fail(item, f"not enough free space ({free / GIB:.1f} GiB left, {self.min_free / GIB:.0f} GiB kept free)")
        with self.lock:
            item.update(state="running", mode=plan["mode"], startedAt=time.time(), progress=0.0)
            if info["duration"] and not item["duration"]:
                item["duration"] = info["duration"]
        self.changed()
        log("i", f"{plan['mode']}{' (keyframes ' + format(info['seek']['maxGap'], '.0f') + ' s apart)' if plan['reason'] else ''}: {item['path']}")
        error = self._ffmpeg(item, command, info)
        if error is None:
            try:
                out_info = ff.probe(self.tools.ffprobe, part)
                error = ff.output_ok(info, out_info)
            except RuntimeError as e:
                error = str(e)
        if sid in self.cancelled:
            self._remove(part)
            return self._skip(item, "skipped by you")
        if self.stopping:
            self._remove(part)
            return self._skip(item, "stopped")
        if error is None:
            try:
                os.replace(part, final)
            except OSError as e:
                error = f"cannot move the result into place: {e}"
        if error is not None:
            self._remove(part)
            return self._fail(item, error)
        with self.lock:
            item.update(
                state="done", progress=1.0, speed=0.0, fps=0.0, finishedAt=time.time(),
                outSize=os.path.getsize(final) if os.path.exists(final) else None,
            )
        self.changed()

    def _seek(self, item, info):
        """Where the index is and how far apart the keyframes are, when the video would be copied
        (a re-encode sets its own keyframes). A file that can't be read is just not judged."""
        kind = ff.container_kind(info["container"], item["path"])
        copies = ff.plan(info, self.opts)["videoCopy"]
        try:
            cache = SeekCache(self.store)
            found = cache.check(item["path"], kind, self.tools.ffprobe, info["duration"], deep=copies)
            cache.save()
            return found
        except (OSError, RuntimeError) as e:
            log("w", f"{item['path']}: seek check skipped: {e}")
            return {"issues": []}

    @staticmethod
    def _remove(path):
        try:
            os.remove(path)
        except OSError:
            pass

    def _ffmpeg(self, item, command, info):
        """Runs ffmpeg for one item; returns an error message or None."""
        sid = item["sceneId"]
        self._remove(command[-1])
        try:
            proc = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                preexec_fn=_child_setup(self.opts["lowPriority"]) if os.name == "posix" else None,
                creationflags=ff.NO_WINDOW | (0x00004000 if os.name == "nt" and self.opts["lowPriority"] else 0),
            )
        except OSError as e:
            return f"cannot run ffmpeg: {e.strerror}"
        errors = []
        reader = threading.Thread(target=lambda: errors.extend(l.rstrip() for l in proc.stderr if l.strip()), daemon=True)
        reader.start()
        with self.lock:
            self.procs[sid] = proc
            if self.paused:
                self._signal(proc, signal.SIGSTOP)
            if sid in self.cancelled or self.stopping:
                self._kill(proc)
        progress, meter = ff.Progress(), ff.SpeedMeter()
        duration = item["duration"] or info["duration"] or 0.0
        was_paused = False
        for line in proc.stdout:
            if self.paused != was_paused:
                was_paused = self.paused
                meter.reset()
            if not progress.feed(line):
                continue
            meter.add(time.time(), progress.seconds)
            with self.lock:
                item["progress"] = min(0.999, progress.seconds / duration) if duration else 0.0
                item["speed"] = meter.speed()
                item["fps"] = progress.fps
                item["outSize"] = progress.size
        code = proc.wait()
        reader.join(timeout=2)
        with self.lock:
            self.procs.pop(sid, None)
        if code != 0:
            return "; ".join(errors[-3:]) or f"ffmpeg exited with {code}"
        return None


# --- operations


def load_environment(stash):
    general = stash.general()
    return Settings(stash.settings()), general, Tools(general, stash.config_dir)


def encoder_probe(tools, store):
    """The H.264 encoders that really work on this machine (a test encode each), cached for an hour per ffmpeg."""
    cached = store.read("encoders.json") or {}
    if cached.get("ffmpeg") == tools.ffmpeg and time.time() - cached.get("at", 0) < 3600:
        return cached["encoders"]
    found = [{"id": "libx264", "label": "Software (x264)", "hardware": False}]
    try:
        listing = subprocess.run([tools.ffmpeg, "-hide_banner", "-encoders"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30, creationflags=ff.NO_WINDOW).stdout
    except (OSError, subprocess.TimeoutExpired):
        listing = ""
    if " libx264 " not in listing:
        found = []
    for enc, label in ff.HARDWARE_ENCODERS.items():
        if f" {enc} " not in listing:
            continue
        try:
            ok = subprocess.run(ff.encoder_test_command(tools.ffmpeg, enc), capture_output=True, timeout=30, creationflags=ff.NO_WINDOW).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            ok = False
        if ok:
            found.append({"id": enc, "label": label, "hardware": True})
    store.write("encoders.json", {"ffmpeg": tools.ffmpeg, "at": time.time(), "encoders": found})
    return found


def version_of(binary):
    try:
        out = subprocess.run([binary, "-version"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15, creationflags=ff.NO_WINDOW).stdout
        return (out.splitlines() or [""])[0].replace("ffmpeg version ", "").split(" Copyright")[0]
    except (OSError, subprocess.TimeoutExpired):
        return ""


def defaults_for(general, encoders):
    opts = ff.normalize_options({}, [e["id"] for e in encoders] or ["libx264"])
    opts["maxHeight"] = ff.MAX_SIZES.get(str(general.get("maxTranscodeSize") or "ORIGINAL").upper(), 0)
    opts["parallel"] = 1
    return opts


def op_info(stash, store, args):
    settings, general, tools = load_environment(stash)
    out = {
        "ffmpeg": None,
        "ffprobe": tools.ffprobe,
        "problem": None,
        "canPause": CAN_PAUSE,
        "encoders": [],
        "cpus": os.cpu_count() or 1,
        "namingAlgorithm": str(general.get("videoFileNamingAlgorithm") or "").upper(),
        "stash": {
            "maxTranscodeSize": general.get("maxTranscodeSize"),
            "inputArgs": ff.split_args(general.get("transcodeInputArgs")),
            "outputArgs": ff.split_args(general.get("transcodeOutputArgs")),
        },
        "minFreeBytes": int(settings.min_free),
        "hevcPlayable": settings.hevc_ok,
    }
    try:
        path = transcodes_dir(general)
        out["transcodesDir"] = path
        out["disk"] = disk_usage(path)
    except RuntimeError as e:
        out["transcodesDir"] = None
        out["disk"] = {"free": None, "total": None}
        out["problem"] = str(e)
    if tools.ffmpeg and tools.ffprobe:
        out["ffmpeg"] = {"path": tools.ffmpeg, "version": version_of(tools.ffmpeg)}
        out["encoders"] = encoder_probe(tools, store)
    elif not out["problem"]:
        out["problem"] = "ffmpeg / ffprobe not found (Settings → Transcoding and FFmpeg)"
    out["defaults"] = defaults_for(general, out["encoders"])
    return out


def live_items(store):
    """The items being worked on right now (by a batch with a fresh heartbeat), by scene id."""
    live = {}
    now = time.time()
    for batch_id in store.batch_ids():
        meta = store.meta(batch_id) or {}
        if meta.get("state") == "running" and now - meta.get("updatedAt", 0) < STALE_AFTER:
            for it in meta.get("running") or []:
                live[str(it["sceneId"])] = {**it, "batchId": batch_id, "paused": bool(meta.get("paused"))}
    return live


def active_hashes(store):
    """Hashes being written right now."""
    return {it["hash"] for it in live_items(store).values() if it.get("hash")}


def last_records(store, scene_ids):
    """Each scene's item in the newest batch that has it, with that batch's id, state and size."""
    wanted = set(scene_ids)
    found = {}
    metas = [m for m in (store.meta(i) for i in store.batch_ids()) if m]
    metas.sort(key=lambda m: m.get("createdAt", 0), reverse=True)
    for meta in metas:
        if wanted <= set(found):
            break
        for it in store.items(meta["id"]) or []:
            sid = str(it["sceneId"])
            if sid in wanted and sid not in found:
                found[sid] = {**it, "batchId": meta["id"], "batchState": meta.get("state"), "batchTotal": meta.get("total") or 0}
    return found


def op_transcodes(stash, store, args):
    general = stash.general()
    path = transcodes_dir(general)
    files, partial = [], []
    active = active_hashes(store)
    try:
        entries = list(os.scandir(path))
    except OSError:
        entries = []
    for e in entries:
        try:
            st = e.stat()
        except OSError:
            continue
        m = re.fullmatch(r"([0-9a-fA-F]+)\.mp4(\.part)?", e.name)
        if not m or not e.is_file():
            continue
        row = {"hash": m.group(1), "size": st.st_size, "mtime": st.st_mtime}
        if m.group(2):
            partial.append({**row, "active": m.group(1) in active})
        else:
            files.append(row)
    return {"dir": path, "files": files, "partial": partial, "disk": disk_usage(path)}


def op_delete(stash, store, args):
    general = stash.general()
    path = transcodes_dir(general)
    active = active_hashes(store)
    if args.get("orphans"):  # only those without a scene: asked again here, the page's list may be old
        known = {
            str(p.get("value")).lower()
            for scene in stash.all_scenes()
            for f in scene.get("files") or []
            for p in f.get("fingerprints") or []
        }
        active = active | {h for h in args.get("hashes") or [] if str(h).lower() in known}
    deleted, freed = 0, 0
    names = []
    for h in args.get("hashes") or []:
        if not isinstance(h, str) or not ff.HASH_RE.match(h):
            raise RuntimeError(f"invalid hash {h!r}")
        if h not in active:
            names.append(f"{h}.mp4")
    if args.get("partials"):
        try:
            names += [n for n in os.listdir(path) if re.fullmatch(r"[0-9a-fA-F]+\.mp4\.part", n) and n[: -len(".mp4.part")] not in active]
        except OSError:
            pass
    for name in names:
        target = os.path.join(path, name)
        try:
            size = os.path.getsize(target)
            os.remove(target)
        except OSError:
            continue
        deleted += 1
        freed += size
    return {"deleted": deleted, "freed": freed, "disk": disk_usage(path)}


def summary_of(meta):
    return {k: v for k, v in meta.items() if k != "pid"}


def reconcile(stash, store):
    """Marks batches whose job is gone as stopped (stash gives no sign when it kills one)."""
    now = time.time()
    queue = None
    for batch_id in store.batch_ids():
        meta = store.meta(batch_id)
        if not meta or meta.get("state") not in ("running", "queued"):
            continue
        gone = False
        if meta["state"] == "running":
            gone = now - meta.get("updatedAt", 0) > STALE_AFTER
        elif meta.get("jobId") and now - meta.get("createdAt", now) > 10:
            if queue is None:
                queue = stash.job_ids()
                if queue is None:  # stash can't say: leave it
                    queue = False
            gone = queue is not False and str(meta["jobId"]) not in queue
        if not gone:
            continue
        meta.update(state="stopped", finishedAt=meta.get("updatedAt") or now, running=[], paused=False)
        items = store.items(batch_id) or []
        for it in items:
            if it["state"] in ("queued", "running"):
                it.update(state="skipped", note="stopped", progress=0.0, speed=0.0)
        meta["counts"] = counts_of(items) if items else meta.get("counts")
        meta["rev"] = meta.get("rev", 0) + 1
        store.put_items(batch_id, items)
        store.put_meta(batch_id, meta)


def op_status(stash, store, args):
    reconcile(stash, store)
    store.prune()
    metas = [m for m in (store.meta(i) for i in store.batch_ids()) if m]
    metas.sort(key=lambda m: m.get("createdAt", 0), reverse=True)
    return {"batches": [summary_of(m) for i, m in enumerate(metas) if i < 20 or m.get("state") in LIVE], "now": time.time()}


def op_scene_status(stash, store, args):
    """What the scene page's panel shows: the scene's file, its transcode on disk (or an unfinished
    one), its last batch record and, while a batch works on it, the live progress."""
    ids = [str(i) for i in args.get("sceneIds") or []]
    if not ids:
        raise RuntimeError("sceneIds is required")
    reconcile(stash, store)
    general = stash.general(basic=True)
    algo = general.get("videoFileNamingAlgorithm")
    try:
        tdir = transcodes_dir(general)
    except RuntimeError:
        tdir = None
    scenes = {s["id"]: s for s in stash.scenes(ids)}
    records = last_records(store, ids)
    live = live_items(store)
    active = {it["hash"] for it in live.values() if it.get("hash")}
    out = {}
    for sid in ids:
        scene = scenes.get(sid)
        h = scene_hash(scene, algo) if scene else None
        transcode = partial = None
        if tdir and h:
            final = os.path.join(tdir, f"{h}.mp4")
            for path, is_part in ((final, False), (final + ".part", True)):
                try:
                    st = os.stat(path)
                except OSError:
                    continue
                row = {"hash": h, "size": st.st_size, "mtime": st.st_mtime}
                if is_part:
                    partial = {**row, "active": h in active}
                else:
                    transcode = row
        out[sid] = {"scene": scene, "hash": h, "transcode": transcode, "partial": partial, "record": records.get(sid), "live": live.get(sid)}
    return {"namingAlgorithm": str(algo or "").upper(), "scenes": out}


def op_batch_items(stash, store, args):
    batch_id = str(args.get("batchId") or "")
    if not BATCH_ID_RE.match(batch_id):
        raise RuntimeError("invalid batch id")
    items = store.items(batch_id)
    meta = store.meta(batch_id)
    if items is None or meta is None:
        return None
    return {"rev": meta.get("rev", 0), "items": items}


def op_mark_queued(stash, store, args):
    batch_id = str(args.get("batchId") or "")
    if not BATCH_ID_RE.match(batch_id):
        raise RuntimeError("invalid batch id")
    meta = store.meta(batch_id)
    if meta:  # the job already started: only learn its id
        if args.get("jobId") and not meta.get("jobId"):
            meta["jobId"] = str(args["jobId"])
            store.put_meta(batch_id, meta)
        return True
    ids = [str(i) for i in args.get("sceneIds") or []]
    now = time.time()
    items = [{"sceneId": i, "title": f"Scene {i}", "path": "", "hash": None, "size": 0, "duration": 0.0, "state": "queued",
              "mode": None, "progress": 0.0, "speed": 0.0, "fps": 0.0, "outSize": None, "startedAt": None,
              "finishedAt": None, "error": None, "note": None} for i in ids]
    store.put_items(batch_id, items)
    store.put_meta(batch_id, {
        "id": batch_id, "jobId": str(args["jobId"]) if args.get("jobId") else None, "state": "queued",
        "createdAt": now, "startedAt": None, "finishedAt": None, "updatedAt": now, "paused": False,
        "options": args.get("options") or {}, "error": None, "total": len(ids), "counts": counts_of(items),
        "mediaTotal": 0.0, "mediaDone": 0.0, "activeSeconds": 0.0, "bytesIn": 0, "bytesOut": 0, "speed": 0.0,
        "rev": 0, "running": [],
    })
    return True


def op_control(stash, store, args):
    batch_id = str(args.get("batchId") or "")
    if not BATCH_ID_RE.match(batch_id):
        raise RuntimeError("invalid batch id")
    action = args.get("action")
    ctl = store.control(batch_id)
    if action == "pause":
        ctl["paused"] = True
    elif action == "resume":
        ctl["paused"] = False
    elif action == "skip":
        ctl["skip"] = sorted(set(map(str, ctl.get("skip") or [])) | set(map(str, args.get("sceneIds") or [])))
    else:
        raise RuntimeError(f"unknown action {action!r}")
    store.put_control(batch_id, ctl)
    return True


def safe_batch_id(value, prefix):
    value = str(value or "")
    return value if BATCH_ID_RE.match(value) else f"{prefix}-{int(time.time())}"


def run_batch(stash, store, batch_id, scenes, missing, options_raw, job_id=None):
    settings, general, tools = load_environment(stash)
    tools.require()
    encoders = [e["id"] for e in encoder_probe(tools, store)] or ["libx264"]
    if options_raw is None:  # the task: what the page starts with
        options_raw = {**defaults_for(general, [{"id": e} for e in encoders]), "keepHevc": settings.hevc_ok}
    options = ff.normalize_options(options_raw, encoders)
    batch = Batch(store, batch_id, tools, general, options, settings.min_free, job_id)
    for scene in scenes:
        batch.add_scene(scene, general.get("videoFileNamingAlgorithm"))
    for scene_id in missing:
        batch.add_missing(scene_id)

    def on_term(signum, frame):
        batch.stop()

    if os.name == "nt":
        _tie_to_us()
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    try:
        batch.run()
    except Exception as e:  # noqa: BLE001 - the record must say what happened
        batch.meta.update(state="failed", error=str(e), finishedAt=time.time())
        batch.flush(force_items=True)
        raise
    counts = counts_of(batch.items)
    log("i", f"batch {batch_id}: {counts['done']} done, {counts['failed']} failed, {counts['skipped']} skipped")
    return counts


def op_transcode(stash, store, args):
    batch_id = safe_batch_id(args.get("batchId"), "batch")
    ids = [str(i) for i in args.get("sceneIds") or []]
    if not ids:
        raise RuntimeError("no scenes given")
    scenes = stash.scenes(ids)
    found = {s["id"] for s in scenes}
    return run_batch(stash, store, batch_id, scenes, [i for i in ids if i not in found], args.get("options"))


def op_seek_check(stash, store, args):
    """Why seeking in a scene's file may stall: the index at the end of an MP4, keyframes far apart.
    Reads the whole file for the keyframes the first time (cached while the file stays the same)."""
    ids = [str(args.get("sceneId") or "")]
    scenes = stash.scenes(ids) if ids[0] else []
    if not scenes or not scenes[0].get("files"):
        raise RuntimeError("the scene has no file")
    f = scenes[0]["files"][0]
    settings, general, tools = load_environment(stash)
    tools.require()
    cache = SeekCache(store)
    try:
        found = cache.check(f["path"], ff.container_kind(f.get("format"), f["path"]), tools.ffprobe, float(f.get("duration") or 0.0), deep=True)
    except OSError as e:
        raise RuntimeError(f"cannot read the file: {e}") from e
    except RuntimeError as e:
        raise RuntimeError(str(e)) from e
    cache.save()
    return {**found, "slowGap": ff.SLOW_GAP}


def op_transcode_needed(stash, store, args):
    settings = Settings(stash.settings())
    cache = SeekCache(store)
    batch_id = f"needed-{int(time.time())}"
    scenes = []
    for scene in stash.all_scenes():
        files = scene.get("files") or []
        if not files:
            continue
        f = files[0]
        category = ff.classify(f.get("video_codec"), f.get("audio_codec"), f.get("format"), f.get("path"), settings.hevc_ok)
        if category not in ("ok", "unknown"):
            scenes.append(scene)
        elif category == "ok" and ff.container_kind(f.get("format"), f.get("path")) == "mp4":
            # plays, but with the index at the end the browser stalls on a seek: a remux moves it (cheap: box headers only)
            try:
                if cache.check(f["path"], "mp4")["moovFirst"] is False:
                    scenes.append(scene)
            except OSError:
                pass
    cache.save()
    log("i", f"{len(scenes)} scenes need a transcode")
    if not scenes:
        return {"queued": 0, "done": 0, "failed": 0, "skipped": 0, "running": 0}
    return run_batch(stash, store, batch_id, scenes, [], None)


MODES = {
    "tc_info": op_info,
    "tc_transcodes": op_transcodes,
    "tc_delete": op_delete,
    "tc_status": op_status,
    "tc_items": op_batch_items,
    "tc_scene_status": op_scene_status,
    "tc_mark_queued": op_mark_queued,
    "tc_control": op_control,
    "tc_run": op_transcode,
    "tc_needed": op_transcode_needed,
    "tc_seek": op_seek_check,
}


def run(mode, stash, args, conn):
    if mode not in MODES:
        raise ValueError(f"unknown mode: {mode}")
    library = Library(stash, conn)
    return MODES[mode](library, StateStore(library.config_dir), args)
