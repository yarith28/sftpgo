"""Exercise upgrade safety on this checkout's stock WebClient."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from prepare import FILES, ROOT, stage

STOCK = ROOT.parent / "templates"


class StagingTests(unittest.TestCase):
    def test_rebuild(self):
        with TemporaryDirectory() as folder:
            output = Path(folder) / "release"
            stage(STOCK, output)
            for src in STOCK.rglob("*"):
                if src.is_file() and src.relative_to(STOCK) != FILES:
                    self.assertEqual(
                        src.read_bytes(),
                        (output / "templates" / src.relative_to(STOCK)).read_bytes(),
                    )
            page = (output / "templates" / FILES).read_text()
            for marker in (
                "/web/client/watch/player.js",
                "window.NASVideo.open(",
                "window.NASVideo.stop()",
                'id="watch-quality"',
                'id="watch-original"',
            ):
                self.assertEqual(page.count(marker), 1)
            for name in ("player.js", "stream.py"):
                self.assertEqual(
                    (output / name).read_bytes(), (ROOT / name).read_bytes()
                )
            with self.assertRaises(ValueError):
                stage(output / "templates", Path(folder) / "duplicate")
            with self.assertRaises(ValueError):
                stage(STOCK, output)

    def test_incompatible_release_does_not_write(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            stock = root / "next"
            (stock / FILES).parent.mkdir(parents=True)
            original = (STOCK / FILES).read_text()
            for changed in (
                original.replace("file_manager_list_body", "new_layout"),
                original.replace('case "mp4":', 'case "movie":'),
                original.replace('case "wav":', 'case "wav": case "wav":'),
            ):
                (stock / FILES).write_text(changed)
                with self.assertRaises(ValueError):
                    stage(stock, root / "output")
                self.assertFalse((root / "output").exists())
                self.assertEqual(changed, (stock / FILES).read_text())


if __name__ == "__main__":
    unittest.main()
