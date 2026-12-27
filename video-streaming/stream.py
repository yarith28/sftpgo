"""On-demand HLS for the SFTPGo web client. No direct filesystem media access."""

import collections
import contextlib
import hashlib
import http.client
import http.server
import ipaddress
import json
import math
import os
import re
import secrets
import subprocess
import threading
import time
import urllib.parse as url
from concurrent.futures import Future
from fractions import Fraction
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BIN = ROOT / "bin"
# Keep site-specific values beside the deployed helper, outside source control.
config = json.loads((ROOT / "watch.json").read_text(encoding="utf-8"))
HOST = config["host"]
if not re.fullmatch(r"[A-Za-z0-9.-]+(?::[0-9]{1,5})?", HOST):
    raise ValueError("Expected the HTTPS host and optional port")
PREFIX = "/web/client/watch/"
ALLOWED = tuple(ipaddress.ip_network(n) for n in config["client_networks"])
if not ALLOWED or any(net.prefixlen == 0 for net in ALLOWED):
    raise ValueError("Specify trusted client networks")
WEB, WATCH, READER = (config[key] for key in ("web_port", "watch_port", "reader_port"))
if len({WEB, WATCH, READER}) != 3 or not all(
    type(port) is int and 0 < port <= 65535 for port in (WEB, WATCH, READER)
):
    raise ValueError("Choose three distinct TCP ports")
EXTS = set(
    "mp4 m4v mov mkv webm avi flv mpg mpeg ts mts m2ts mxf wmv asf 3gp 3g2 ogv vob divx f4v m2v hevc h264".split()
)
SEG = 4
GUARD = threading.RLock()
SOURCE = {}
SESSIONS = collections.OrderedDict()
MEM = collections.OrderedDict()
JOBS = {}
WORK = threading.BoundedSemaphore(3)


def reply(data, status=200, mime="text/plain"):
    return (status, mime, data)


class Denied(Exception):
    pass


def upstream(key, part):
    path, real, cookie = key
    conn = http.client.HTTPConnection("127.0.0.1", WEB, timeout=12)
    target = "/web/client/files?" + url.urlencode({"path": path})
    conn.request(
        "GET",
        target,
        headers={
            "Host": HOST,
            "X-Real-IP": real,
            "X-Forwarded-Proto": "https",
            "Cookie": cookie,
            "Range": part,
            "Accept-Encoding": "identity",
        },
    )
    resp = conn.getresponse()
    if resp.status != 206:
        resp.close()
        conn.close()
        raise Denied()
    return conn, resp


def identity(key):
    c, r = upstream(key, "bytes=0-0")
    try:
        n = int(r.headers["Content-Range"].rsplit("/", 1)[-1])
        if r.read(1) == b"" or n < 1:
            raise Denied()
        # Never share cached frames between different sign-ins with matching paths.
        return (
            key[0],
            r.headers.get("Last-Modified", ""),
            n,
            hashlib.sha256(key[2].encode()).digest(),
        )
    finally:
        r.close()
        c.close()


class Quiet(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        self.request.settimeout(30)
        super().setup()

    def log_message(self, *args):
        pass

    def result(self, status, mime, data):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if self.command != "HEAD":
            self.wfile.write(data)

    def fail(self, n):
        with contextlib.suppress(Exception):
            self.result(n, "text/plain", b"Playback is not available.")


class LocalRead(Quiet):
    # Only the short-lived, randomly addressed source for one ffmpeg job is accepted.
    def do_GET(self):
        with GUARD:
            key = SOURCE.get(self.path)
        part = self.headers.get("Range", "bytes=0-")
        if not key or not re.fullmatch("bytes=[0-9]{1,18}-[0-9]{0,18}", part):
            return self.fail(404)
        try:
            c, r = upstream(key, part)
        except Exception:
            return self.fail(403)
        try:
            self.send_response(206)
            for h in [
                "Content-Type",
                "Content-Length",
                "Content-Range",
                "Last-Modified",
            ]:
                if h in r.headers:
                    self.send_header(h, r.headers[h])
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                while True:
                    b = r.read(131072)
                    if not b:
                        break
                    self.wfile.write(b)
        except (OSError, http.client.HTTPException):
            pass
        finally:
            r.close()
            c.close()
            self.close_connection = True

    do_HEAD = do_GET


@contextlib.contextmanager
def local_source(key):
    token = "/" + secrets.token_hex(24) + "." + key[0].rsplit(".", 1)[1].lower()
    with GUARD:
        SOURCE[token] = key
    try:
        yield f"http://127.0.0.1:{READER}" + token
    finally:
        with GUARD:
            SOURCE.pop(token, None)


INPUT = [
    "-protocol_whitelist",
    "http,tcp",
    "-format_whitelist",
    "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,flv,asf,ogg,mpeg,mpegts,mpegvideo,avi,mxf,hevc,h264",
    "-rw_timeout",
    "10000000",
    "-probesize",
    "5000000",
    "-analyzeduration",
    "4000000",
]


def run(args, timeout):
    return subprocess.run(
        [str(x) for x in args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        stdin=subprocess.DEVNULL,
        timeout=timeout,
        check=True,
    ).stdout


def probe(key):
    with local_source(key) as link:
        info = json.loads(
            run(
                [
                    BIN / "ffprobe",
                    "-v",
                    "error",
                    *INPUT,
                    "-show_entries",
                    "stream=index,codec_type,codec_name,time_base,width,height,sample_aspect_ratio,color_transfer,avg_frame_rate,duration:stream_disposition=attached_pic,default:stream_side_data=rotation:format=duration",
                    "-of",
                    "json",
                    link,
                ],
                20,
            )
        )
    v = next(
        s
        for s in info["streams"]
        if s["codec_type"] == "video"
        and not s.get("disposition", {}).get("attached_pic")
    )
    aud = [s for s in info["streams"] if s["codec_type"] == "audio"]
    a = next(
        (s for s in aud if s.get("disposition", {}).get("default")),
        aud[0] if aud else None,
    )
    w, h = int(v["width"]), int(v["height"])
    if not (0 < w <= 16384 and 0 < h <= 16384):
        raise ValueError()
    duration = float(info["format"].get("duration") or v["duration"])
    if not 0.02 < duration < 60 * 60 * 24 * 14:
        raise ValueError()
    try:
        sar = float(Fraction(v["sample_aspect_ratio"].replace(":", "/")))
        if 0.1 < sar < 8:
            w = round(w * sar)
    except Exception:
        pass
    if any(abs(s.get("rotation", 0)) % 180 == 90 for s in v.get("side_data_list", [])):
        w, h = h, w
    try:
        fps = float(Fraction(v["avg_frame_rate"]))
    except Exception:
        fps = 24
    fps = min((24, 25, 30, 50, 60), key=lambda f: abs(f - fps))
    tiers = []
    for edge, kbps in [
        (240, 260),
        (360, 525),
        (480, 950),
        (720, 2100),
        (1080, 4800),
        (1440, 8500),
        (2160, 16500),
    ]:
        scale = min(1, edge / min(w, h), edge * 16 / 9 / max(w, h))
        x, y = max(2, 2 * round(w * scale / 2)), max(2, 2 * round(h * scale / 2))
        if x < 16 or y < 16:
            continue
        if tiers and max(x, y) < 1.12 * max(tiers[-1][:2]):
            continue
        tiers.append([x, y, round(kbps * (1.3 if fps > 30 else 1))])
        if scale >= 1:
            break
    if not tiers:
        raise ValueError()
    return dict(
        duration=duration,
        tiers=tiers,
        v=v["index"],
        a=a["index"] if a else None,
        coarse_audio=[
            track["index"]
            for track in aud
            if track.get("time_base") == "1/1000"
            and track.get("codec_name") in ("aac", "ac3", "eac3", "mp3", "pcm_s16le")
        ],
        fps=fps,
        hw=v.get("codec_name")
        in ("h264", "hevc", "vp9", "av1", "mpeg2video", "mpeg4", "prores"),
        hdr=v.get("color_transfer") in ("arib-std-b67", "smpte2084"),
    )


def length(m, n):
    return min(float(SEG), m["duration"] - SEG * n)


def segment_audio(start, span, lead, coarse):
    # Keep packets on the same 1024-sample grid even when an HLS boundary
    # falls halfway through a 48 kHz AAC frame. Allow the decoder, resampler
    # and AAC encoder to warm up. Read a small amount past the boundary for the final frame.
    first = start * 48000
    boundary = (first + 1023) // 1024
    limit = (first + round(span * 48000) + 1023) // 1024
    count = max(1, limit - boundary)
    skip = boundary * 1024 - first
    warm = 6 if lead else 0
    # Some containers round packet times to milliseconds. With fixed-block
    # codecs, recover the sample grid from the packet end (the first packet
    # may be partially trimmed by the seek). Only adjust coarse timestamps.
    align = ""
    pad = 0
    if coarse:
        seek = start - lead / 48000
        pad = 6000
        align = (
            f"asetpts=round((PTS+NB_SAMPLES+{seek:.6f}*SR)/128)*128"
            f"-NB_SAMPLES-{seek:.6f}*SR,"
        )
    begin = pad + lead + skip - warm * 1024
    end = pad + lead + skip + (count + 2) * 1024
    offset = skip - warm * 1024
    filters = (
        f"{align}aresample=48000:async=1:first_pts={-pad},apad,"
        f"atrim=start_sample={begin}:end_sample={end},"
        f"asetpts=PTS-STARTPTS{offset:+d}"
    )
    # One priming packet plus the warm-up packets are discarded. Keep only
    # this segment's complete frames, with no extra packets from lookahead.
    first_packet = 1 + warm
    select = f"noise=drop='lt(n,{first_packet})+gte(n,{first_packet + count})'"
    return filters, select


def render(key, m, q, n):
    w, h, b = m["tiers"][q]
    start = SEG * n
    span = length(m, n)
    rate = m["fps"]
    lead = 9600 if start and m["a"] is not None else 0
    seek = start - lead / 48000
    # Trim video exactly at the advertised end. Audio needs some input
    # beyond that point for the encoder's final overlap window.
    scale = "scale=%s:%s:flags=fast_bilinear,setsar=1" % (w, h)
    with local_source(key) as src:
        for attempt in range(2):
            cmd = [
                BIN / "ffmpeg",
                "-v",
                "error",
                "-nostdin",
                "-threads",
                "4",
                "-filter_threads",
                "3",
                *INPUT,
            ]
            if not attempt and m["hw"]:
                cmd += ["-hwaccel", "videotoolbox"]
            cmd += [
                "-ss",
                "%.6f" % seek,
                "-i",
                src,
                "-t",
                "%.6f" % (span + lead / 48000 + 0.10),
                "-map",
                "0:" + str(m["v"]),
                "-map_metadata",
                "-1",
                "-map_chapters",
                "-1",
                "-sn",
                "-dn",
            ]
            vf = f"setpts=PTS-{lead}/48000/TB,fps=fps={rate}:start_time=0," + scale
            if m["hdr"]:
                vf += ",zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv"
            vf += ",format=yuv420p,tpad=stop_mode=clone:stop_duration=0.15"
            vf += ",trim=end_frame=%d" % max(1, math.ceil(span * rate - 1e-7))
            cmd += [
                "-vf",
                vf,
                "-c:v",
                "h264_videotoolbox",
                "-profile:v",
                "high",
                "-allow_sw",
                "1",
                "-realtime",
                "1",
                "-prio_speed",
                "1",
                "-bf",
                "0",
                "-b:v",
                str(b) + "k",
                "-maxrate",
                str(int(b * 1.22)) + "k",
                "-bufsize",
                str(b * 2) + "k",
                "-g",
                str(2 * rate),
                "-pix_fmt",
                "yuv420p",
                "-tag:v",
                "avc1",
            ]
            if m["a"] is not None:
                audio, packets = segment_audio(
                    start, span, lead, m["a"] in m.get("coarse_audio", ())
                )
                cmd += [
                    "-map",
                    "0:" + str(m["a"]),
                    "-c:a",
                    "aac",
                    "-ar",
                    "48000",
                    "-ac",
                    "2",
                    "-b:a",
                    "96k",
                    "-af",
                    audio,
                    "-bsf:a",
                    packets,
                ]
            else:
                cmd += ["-an"]
            cmd += [
                "-muxdelay",
                "0",
                "-muxpreload",
                "0",
                "-output_ts_offset",
                str(start + 1),
                "-mpegts_flags",
                "+resend_headers",
                "-f",
                "mpegts",
                "pipe:1",
            ]
            try:
                out = run(cmd, 30)
                if len(out) > 564 and out[:1] == b"G":
                    return out
            except subprocess.CalledProcessError:
                if attempt:
                    print("Encoder failed", flush=True)
        raise ValueError("Cannot convert")


def cached(k, fn, *, ahead=False):
    with GUARD:
        now = time.monotonic()
        for ck in [ck for ck, (ts, b) in MEM.items() if now - ts > 120]:
            MEM.pop(ck, None)
        if k in MEM:
            MEM.move_to_end(k)
            return MEM[k][1]
        # No speculative queue. Reserve the same future a real request would
        # use, so a request that arrives during prefetch joins the running job.
        if ahead and JOBS:
            return
        task = JOBS.get(k)
        owner = task is None
        if owner:
            task = JOBS[k] = Future()
        if ahead:
            try:
                threading.Thread(
                    target=fill_cache, args=(k, fn, task, True), daemon=True
                ).start()
            except RuntimeError:
                JOBS.pop(k, None)
            return

    if owner:
        fill_cache(k, fn, task, False)
    return task.result(timeout=45)


def fill_cache(k, fn, task, ahead):
    try:
        if not WORK.acquire(timeout=0 if ahead else 12):
            raise TimeoutError()
        try:
            b = fn()
        finally:
            WORK.release()
        with GUARD:
            MEM[k] = (time.monotonic(), b)
            while (
                sum(len(x[1]) for x in MEM.values()) > 128 * 1024**2 or len(MEM) > 100
            ):
                MEM.popitem(last=False)
            JOBS.pop(k, None)
            task.set_result(b)
    except Exception as exc:
        with GUARD:
            JOBS.pop(k, None)
            if ahead:
                task.set_result(None)
            else:
                task.set_exception(exc)


def segment(sid, session, key, q, n, method):
    ident = session["file"]
    m = session["info"]
    position = (q, n)
    if method == "GET":
        with GUARD:
            session["latest"] = position

    cache_key = ("ts", ident, q, n)
    data = cached(cache_key, lambda: render(key, m, q, n))
    if data is None:
        # A speculative job failed while this request was waiting. Check
        # access again before retrying once through the normal render path.
        if identity(key) != ident:
            raise Denied()
        data = cached(cache_key, lambda: render(key, m, q, n))
        if data is None:
            raise TimeoutError()
    w, h, _ = m["tiers"][q]
    if method != "GET" or w * h <= 2560 * 1440 or length(m, n + 1) <= 0:
        return data

    def prepare():
        if identity(key) != ident:
            raise Denied()
        with GUARD:
            # The viewer may have sought elsewhere or switched quality while
            # checking access. An actual request for n+1 can still use this job.
            if SESSIONS.get(sid) is not session or session["latest"] not in (
                position,
                (q, n + 1),
            ):
                raise Denied()
        return render(key, m, q, n + 1)

    with GUARD:
        if SESSIONS.get(sid) is session and session["latest"] == position:
            cached(("ts", ident, q, n + 1), prepare, ahead=True)
    return data


def playlist(m, level=None):
    out = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"]
    if level is None:
        # Start native players at a moderate rate. Every variant has identical time boundaries.
        first = min(len(m["tiers"]) - 1, 2)
        for i in [first] + [i for i in range(len(m["tiers"])) if i != first]:
            w, h, b = m["tiers"][i]
            bits = 1000 * (b + (96 if m["a"] is not None else 0))
            out += [
                "#EXT-X-STREAM-INF:BANDWIDTH=%d,AVERAGE-BANDWIDTH=%d,RESOLUTION=%dx%d,FRAME-RATE=%.3f"
                % (bits * 1.38, bits * 1.08, w, h, m["fps"]),
                str(i) + "/index.m3u8",
            ]
    else:
        out += [
            "#EXT-X-TARGETDURATION:" + str(SEG),
            "#EXT-X-PLAYLIST-TYPE:VOD",
            "#EXT-X-MEDIA-SEQUENCE:0",
        ]
        for n in range(math.ceil(m["duration"] / SEG)):
            out += ["#EXTINF:%.6f," % length(m, n), str(n) + ".ts"]
        out.append("#EXT-X-ENDLIST")
    return reply(("\n".join(out) + "\n").encode(), mime="application/vnd.apple.mpegurl")


class Stream(Quiet):
    def dispatch(self):
        raw = self.headers.get("X-Real-IP", "")
        if (
            self.headers.get("Host") != HOST
            or not raw
            or not any(ipaddress.ip_address(raw) in net for net in ALLOWED)
        ):
            raise Denied()
        if not self.path.startswith(PREFIX):
            raise Denied()
        target = self.path[len(PREFIX) :]
        if target in ("hls.min.js", "player.js") and self.command == "GET":
            return reply(
                ((BIN if target == "hls.min.js" else ROOT) / target).read_bytes(),
                mime="application/javascript",
            )
        jwt = re.search(
            r"(?:^|;\s*)jwt=([\w.\-]{40,6000})(?:;|$)", self.headers.get("Cookie", "")
        )
        if not jwt:
            raise Denied()
        cookie = "jwt=" + jwt.group(1)
        now = time.monotonic()
        if target == "start" and self.command == "POST":
            if (
                self.headers.get("Origin") != "https://" + HOST
                or self.headers.get("X-NAS-Player") != "1"
            ):
                raise Denied()
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size < 16384:
                raise Denied()
            path = json.loads(self.rfile.read(size))["path"]
            if (
                not isinstance(path, str)
                or not path.startswith("/")
                or any(s in ("", ".", "..") for s in path.split("/")[1:])
                or "\x00" in path
                or path.rsplit(".", 1)[-1].lower() not in EXTS
            ):
                raise Denied()
            key = path, raw, cookie
            ident = identity(key)
            m = cached(("meta", ident), lambda: probe(key))
            sid = secrets.token_urlsafe(24)
            with GUARD:
                for sk in [sk for sk, sv in SESSIONS.items() if now - sv["ts"] > 7200]:
                    del SESSIONS[sk]
                SESSIONS[sid] = dict(info=m, file=ident, ts=now, ip=raw)
                if len(SESSIONS) > 80:
                    SESSIONS.popitem(last=False)
            return reply(
                json.dumps(
                    dict(id=sid, duration=m["duration"], tiers=m["tiers"])
                ).encode(),
                mime="application/json",
            )
        match = re.fullmatch(
            r"([a-zA-Z0-9_-]{32})/(master\.m3u8|([0-9])/(index\.m3u8|([0-9]{1,7})\.ts))",
            target,
        )
        if not match or self.command not in ("GET", "HEAD"):
            raise Denied()
        sid = match[1]
        with GUARD:
            s = SESSIONS.get(sid)
            if not s or s["ip"] != raw or now - s["ts"] > 7200:
                raise Denied()
            s["ts"] = now
        ident = s["file"]
        key = (ident[0], raw, cookie)
        # Even cache hits must pass SFTPGo's current file download permissions.
        if identity(key) != ident:
            raise Denied()
        m = s["info"]
        if match[2] == "master.m3u8":
            return playlist(m)
        q = int(match[3])
        if q >= len(m["tiers"]):
            raise Denied()
        if match[4] == "index.m3u8":
            return playlist(m, q)
        n = int(match[5])
        if length(m, n) <= 0:
            raise Denied()
        data = segment(sid, s, key, q, n, self.command)
        return reply(data, mime="video/mp2t")

    def route(self):
        try:
            self.result(*self.dispatch())
        except Denied:
            self.fail(403)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as ex:
            print("Playback error", type(ex).__name__, flush=True)
            self.fail(503)

    do_POST = do_GET = do_HEAD = route


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 32

    def handle_error(self, *args):
        pass


if __name__ == "__main__":
    os.umask(0o077)
    source = Server(("127.0.0.1", READER), LocalRead)
    app = Server(("127.0.0.1", WATCH), Stream)
    threading.Thread(target=source.serve_forever, daemon=True).start()
    app.serve_forever()
