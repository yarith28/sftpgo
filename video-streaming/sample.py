"""Isolated playback check. No existing login, database or data drive is used."""

import array
import base64
import contextlib
import http.client
import http.cookies
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

if not __debug__:
    raise SystemExit("Run with Python assertions enabled")
os.umask(0o077)
package, build, bin_dir = (Path(a).resolve(strict=True) for a in sys.argv[1:])
settings = dict(
    host="files.example.test",
    client_networks=["127.0.0.1/32"],
    web_port=19080,
    watch_port=19081,
    reader_port=19082,
)
host = settings["host"]
for port in [settings[k] for k in ("web_port", "watch_port", "reader_port")]:
    with socket.socket() as s:
        s.bind(("127.0.0.1", port))
env = {k: v for k, v in os.environ.items() if not k.upper().startswith("SFTPGO_")}


def check_joins(parts):
    # Adjacent timestamps alone can hide a short fade or silence from
    # encoder priming. Decode the joined segments and check the tone too.
    packets = json.loads(
        subprocess.run(
            [
                bin_dir / "ffprobe", "-v", "error", "-f", "mpegts",
                "-show_entries", "packet=stream_index,pts", "-of", "json", "pipe:0",
            ],
            input=parts, capture_output=True, check=True, timeout=15,
        ).stdout
    )["packets"]
    for stream, step in ((0, 3750), (1, 1920)):  # 24 fps, AAC at 48 kHz
        pts = [int(p["pts"]) for p in packets if p["stream_index"] == stream]
        assert pts and pts[0] == 90000 and pts[-1] >= 900000 - step
        assert all(b - a == step for a, b in zip(pts, pts[1:])), stream
    samples = array.array("h")
    samples.frombytes(
        subprocess.run(
            [
                ff, "-v", "error", "-f", "mpegts", "-i", "pipe:0", "-map", "0:a:0",
                "-ac", "1", "-ar", "48000", "-f", "s16le", "pipe:1",
            ],
            input=parts, capture_output=True, check=True, timeout=15,
        ).stdout
    )
    if sys.byteorder != "little":
        samples.byteswap()
    assert len(samples) >= 9 * 48000

    def energy(i):
        return sum(x * x for x in samples[i : i + 96])  # 2 ms

    reference = energy(48000)
    assert reference > 0
    for second in (4, 8):
        center = second * 48000
        minimum = min(energy(i) for i in range(center - 2400, center + 2400, 96))
        assert minimum > reference / 4, f"audio dropout at {second}s"


@contextlib.contextmanager
def serve(cmd, port):
    p = subprocess.Popen(
        cmd,
        cwd=t,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
    )
    try:
        for _ in range(75):
            if p.poll() is not None:
                raise RuntimeError(
                    "Isolated test service stopped early on port %s" % port
                )
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=1):
                    break
            except OSError:
                time.sleep(0.12)
        else:
            raise RuntimeError("Test service not ready")
        yield
    finally:
        if p.poll() is None:
            p.terminate()
        try:
            p.wait(timeout=8)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


cookies = {}


def request(route, form=None, anonymous=False):
    origin = "https://" + host
    watch = route.startswith("watch/")
    headers = {"Host": host, "X-Forwarded-Proto": "https", "X-Real-IP": "127.0.0.1"}
    if not anonymous:
        headers["Cookie"] = "; ".join(k + "=" + m.value for k, m in cookies.items())
    body = None
    if form:
        headers.update(
            {
                "Origin": origin,
                "Referer": origin + "/web/client/login",
                "Content-Type": "application/x-www-form-urlencoded",
            }
        )
        if watch:
            body = json.dumps(form)
            headers.update({"Content-Type": "application/json", "X-NAS-Player": "1"})
        else:
            body = urllib.parse.urlencode(form)
    with contextlib.closing(
        http.client.HTTPConnection(
            "127.0.0.1", settings["watch_port" if watch else "web_port"], timeout=35
        )
    ) as c:
        c.request("POST" if form else "GET", "/web/client/" + route, body, headers)
        r = c.getresponse()
        data = r.read()
        for k, v in r.getheaders():
            if k.lower() == "set-cookie":
                jar = http.cookies.SimpleCookie()
                jar.load(v)
                cookies.update(jar)
        return r.status, data


def ok(route, form=None):
    code, body = request(route, form)
    if code != 200:
        raise RuntimeError(f"Unexpected HTTP {code} for {route.split('/')[0]}")
    return body


with tempfile.TemporaryDirectory(prefix="sample-") as temp:
    t = Path(temp)
    for sub in ("private", "sample"):
        (t / sub).mkdir()
    for name in ["stream.py", "player.js"]:
        shutil.copyfile(build / name, t / name)
    (t / "bin").symlink_to(bin_dir, target_is_directory=True)
    (t / "watch.json").write_text(json.dumps(settings))
    b = dict(
        port=settings["web_port"],
        address="127.0.0.1",
        enable_web_client=True,
        enable_web_admin=False,
        enable_rest_api=False,
        proxy_allowed=["127.0.0.1/32"],
        client_ip_proxy_header="X-Real-IP",
        security=dict(
            enabled=True,
            allowed_hosts=[host],
            https_proxy_headers=[dict(key="X-Forwarded-Proto", value="https")],
        ),
    )
    share = package / "share/sftpgo"
    conf = {
        service: dict(bindings=[dict(port=0)])
        for service in ("sftpd", "webdavd", "ftpd")
    }
    conf["smtp"] = dict(templates_path=str(share / "templates"))
    conf["telemetry"] = dict(bind_port=0)
    conf["data_provider"] = dict(
        driver="sqlite",
        users_base_dir=str(t / "private"),
        name=str(t / "temp.sqlite"),
        backups_path=str(t / "backups"),
    )
    conf["httpd"] = dict(
        bindings=[b],
        templates_path=str(build / "templates"),
        static_files_path=str(share / "static"),
        openapi_path=str(share / "openapi"),
        signing_passphrase=secrets.token_urlsafe(48),
    )
    pw = secrets.token_urlsafe(32)
    (t / "sftpgo.json").write_text(json.dumps(conf))
    (t / "init.json").write_text(
        json.dumps(
            dict(
                version=17,
                admins=[
                    dict(
                        username="test-admin",
                        status=1,
                        permissions=["*"],
                        password=secrets.token_urlsafe(32),
                        filters={"allow_list": ["127.0.0.1/32"]},
                    )
                ],
                users=[
                    dict(
                        status=1,
                        username="test-user",
                        password=pw,
                        home_dir=str(t / "sample"),
                        permissions={"/": ["list", "download"]},
                        filters={
                            "allowed_ip": ["127.0.0.1/32"],
                            "disable_fs_checks": True,
                        },
                        filesystem={"provider": 0},
                    )
                ],
            )
        )
    )
    sample = t / "sample"
    movie = sample / "Short & sweet #1.MKV"
    (sample / "Folder.mp4").mkdir()
    (sample / "hello.txt").write_text("ok")
    ff = bin_dir / "ffmpeg"
    subprocess.run(
        [
            ff,
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=997:sample_rate=48000",
            "-t",
            "9",
            "-c:a",
            "aac",
            "-ac",
            "2",
            "-c:v",
            "h264_videotoolbox",
            "-allow_sw",
            "1",
            "-pix_fmt",
            "yuv420p",
            movie,
        ],
        check=True,
        timeout=20,
    )
    subprocess.run(
        [
            ff,
            "-nostdin",
            "-v",
            "error",
            "-i",
            movie,
            "-c",
            "copy",
            sample / "Another.mp4",
        ],
        check=True,
        timeout=20,
    )
    cmd = [
        package / "bin/sftpgo",
        "serve",
        "--config-dir",
        t,
        "--config-file",
        t / "sftpgo.json",
        "--log-file-path",
        t / "log",
        "--loaddata-from",
        t / "init.json",
        "--loaddata-clean",
        "--loaddata-fail-on-error",
    ]
    with (
        serve(cmd, settings["web_port"]),
        serve([sys.executable, "-I", t / "stream.py"], settings["watch_port"]),
    ):
        token = re.search(
            'name="_form_token" value="([^"]+)"', ok("login").decode()
        ).group(1)
        code, _ = request(
            "login", dict(username="test-user", password=pw, _form_token=token)
        )
        assert code in (302, 303), code
        html = ok("files").decode()
        items = json.loads(ok("dirs?path=%2F"))
        assert len(items) == 4
        assert ok("watch/player.js") == (build / "player.js").read_bytes()
        hls = ok("watch/hls.min.js")
        start = dict(path="/" + movie.name)
        assert request("watch/start", start, anonymous=True)[0] == 403
        meta = json.loads(ok("watch/start", start))
        folder = "watch/" + meta["id"] + "/"
        streams = {"master.m3u8": ok(folder + "master.m3u8").decode()}
        assert len(meta["tiers"]) >= 2
        for q in range(len(meta["tiers"])):
            index = str(q) + "/index.m3u8"
            streams[index] = ok(folder + index).decode()
            parts = []
            for n in range(3):
                part = str(q) + "/" + str(n) + ".ts"
                data = ok(folder + part)
                assert data.startswith(b"G") and len(data) % 188 == 0
                parts.append(data)
                streams[part] = base64.b64encode(data).decode()
            check_joins(b"".join(parts))
        assert request(folder + "0/0.ts", anonymous=True)[0] == 403
        meta["id"] = "sample123"
        print(
            json.dumps(
                dict(
                    html=html,
                    items=items,
                    streams=streams,
                    meta=meta,
                    hls=base64.b64encode(hls).decode(),
                )
            )
        )
