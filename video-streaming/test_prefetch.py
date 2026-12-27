"""Exercise segment scheduling with synthetic media and no network listeners."""

import ipaddress
import json
import shutil
import tempfile
import threading
import time
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch


def load_helper():
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        source = root / "stream.py"
        shutil.copyfile(Path(__file__).with_name("stream.py"), source)
        settings = dict(
            host="files.example.test",
            client_networks=["127.0.0.1/32"],
            web_port=19080,
            watch_port=19081,
            reader_port=19082,
        )
        (root / "watch.json").write_text(json.dumps(settings))
        helper = types.ModuleType("helper")
        helper.__file__ = str(source)
        exec(compile(source.read_bytes(), str(source), "exec"), helper.__dict__)
        return helper


class PrefetchTests(unittest.TestCase):
    def setUp(self):
        s = self.s = load_helper()
        self.sid = "a" * 32
        self.ip = "127.0.0.1"
        s.ALLOWED = (ipaddress.ip_network("127.0.0.1/32"),)
        self.ident = ("/sample.mp4", "unchanged", 2000, b"test")
        self.info = dict(
            tiers=[(1920, 1080, 4800), (2560, 1440, 8500), (3840, 2160, 16500)],
            duration=16,
        )
        s.SESSIONS[self.sid] = dict(
            ip=self.ip, file=self.ident, info=self.info, ts=time.monotonic()
        )
        s.identity = Mock(return_value=self.ident)
        s.render = Mock(return_value=b"video")

    def fetch(self, n, q=2, method="GET", signed=True):
        s = self.s
        req = object.__new__(s.Stream)
        req.command = method
        req.headers = {"Host": s.HOST, "X-Real-IP": self.ip}
        if signed:
            req.headers["Cookie"] = "jwt=" + "x" * 50
        req.path = f"{s.PREFIX}{self.sid}/{q}/{n}.ts"
        return req.dispatch()[2]

    def idle(self):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            with self.s.GUARD:
                if not self.s.JOBS:
                    return
            time.sleep(0.005)
        self.fail("renderer did not release its reservation")

    def rendered(self):
        return [call.args[-2:] for call in self.s.render.call_args_list]

    def test_one_ahead_and_recheck_access_on_hit(self):
        self.assertEqual(self.fetch(0), b"video")
        self.idle()
        self.assertEqual(self.rendered(), [(2, 0), (2, 1)])
        self.assertEqual(self.s.identity.call_count, 2)
        with self.assertRaises(self.s.Denied):
            self.fetch(1, signed=False)
        self.s.identity.return_value = ("/sample.mp4", "changed", 2001)
        with self.assertRaises(self.s.Denied):
            self.fetch(1)
        self.assertEqual(len(self.rendered()), 2)

    def test_no_prefetch_for_head_low_resolution_or_end(self):
        self.fetch(0, method="HEAD")
        self.fetch(1, q=0)
        self.fetch(1, q=1)
        self.fetch(3)
        self.idle()
        self.assertEqual(self.rendered(), [(2, 0), (0, 1), (1, 1), (2, 3)])

    def test_busy_renderer_skips_optional_work(self):
        with patch.dict(self.s.JOBS, {"other": object()}):
            self.assertEqual(self.fetch(0), b"video")
        self.assertEqual(self.rendered(), [(2, 0)])

    def test_no_preparation_if_access_revoked(self):
        self.s.identity.side_effect = [self.ident, self.s.Denied()]
        self.assertEqual(self.fetch(0), b"video")
        self.idle()
        self.assertEqual(self.rendered(), [(2, 0)])

    def test_seek_or_quality_change_during_conversion(self):
        blocked, release = threading.Event(), threading.Event()

        def render(key, info, q, n):
            if n == 0:
                blocked.set()
                self.assertTrue(release.wait(3))
            return b"video"

        self.s.render.side_effect = render
        with ThreadPoolExecutor(1) as workers:
            old = workers.submit(self.fetch, 0)
            try:
                self.assertTrue(blocked.wait(3))
                self.fetch(2, q=0)
            finally:
                release.set()
            self.assertEqual(old.result(timeout=4), b"video")
        self.idle()
        self.assertEqual(self.rendered(), [(2, 0), (0, 2)])

    def test_prefetch_start_failure_leaves_current_segment_playable(self):
        with patch.object(threading.Thread, "start", side_effect=RuntimeError):
            self.assertEqual(self.fetch(0), b"video")
        self.assertFalse(self.s.JOBS)
        self.assertEqual(self.rendered(), [(2, 0)])

    def join_job(self, fail, revoke=False):
        # Hold a speculative conversion until the real request joins its future.
        blocked, joined = threading.Event(), threading.Event()

        def render(key, info, q, n):
            if n == 3 and not blocked.is_set():
                blocked.set()
                if not joined.wait(3):
                    raise TimeoutError()
                if revoke:
                    self.s.identity.side_effect = self.s.Denied()
                if fail:
                    raise RuntimeError("transient encoding error")
            return b"video"

        self.s.render.side_effect = render
        self.assertEqual(self.fetch(2), b"video")
        self.assertTrue(blocked.wait(3))
        with self.s.GUARD:
            (task,) = self.s.JOBS.values()
        original = task.result

        def wait(**kwargs):
            joined.set()
            return original(**kwargs)

        with patch.object(task, "result", wait):
            if revoke:
                with self.assertRaises(self.s.Denied):
                    self.fetch(3)
            else:
                self.assertEqual(self.fetch(3), b"video")
        self.assertTrue(joined.is_set())
        self.idle()
        self.assertEqual(self.rendered(), [(2, 2)] + [(2, 3)] * (2 if fail and not revoke else 1))

    def test_revocation_prevents_foreground_retry(self):
        self.join_job(True, revoke=True)

    def test_session_removed_while_preparing(self):
        def check(key):
            if self.s.identity.call_count == 2:
                with self.s.GUARD:
                    self.s.SESSIONS.pop(self.sid)
            return self.ident

        self.s.identity.side_effect = check
        self.assertEqual(self.fetch(0), b"video")
        self.idle()
        self.assertEqual(self.rendered(), [(2, 0)])

    def test_concurrent_request_uses_same_conversion(self):
        self.join_job(False)

    def test_failed_prefetch_retries_on_demand(self):
        self.join_job(True)


if __name__ == "__main__":
    unittest.main()
