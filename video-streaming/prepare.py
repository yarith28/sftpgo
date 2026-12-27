"""Stage the WebClient extension against the templates from one SFTPGo release."""

import argparse
import os
import shutil
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FILES = Path("webclient/files.html")


def customize(html):
    def sub(old, new):
        nonlocal html
        if html.count(old) != 1:
            raise ValueError(
                f"Expected one WebClient hook matching {old[:60]!r}. Review this release."
            )
        html = html.replace(old, new)

    # The click handler must still be able to identify file links and their Play actions.
    for hook in (
        'id="file_manager_list_body"',
        'class="text-gray-800 text-hover-primary">${data}</a>',
        "function openMediaPlayer(name, url)",
        'openMediaPlayer(rowData["name"], rowData["url"])',
    ):
        if hook not in html:
            raise ValueError(f"WebClient changed near {hook!r}. Review this release.")
    if "watch/player.js" in html:
        raise ValueError("Use unmodified release templates as input.")
    more = "m4v mkv avi flv mpg mpeg ts mts m2ts mxf wmv asf 3gp 3g2 vob divx f4v m2v hevc h264".split()
    sub('case "mp4":', " ".join('case "' + ext + '":' for ext in more) + ' case "mp4":')
    if html.count('case "wav":') != 1:
        raise ValueError("Unexpected media preview switch")
    start = html.index("previewDiv = ", html.index('case "wav":'))
    end = html.index("break;", start)
    if (
        'data-kt-filemanager-table-action="view_media"' not in html[start:end]
        or 'case "' in html[start:end]
    ):
        raise ValueError("Unexpected media preview action")
    html = (
        html[:start]
        + """previewDiv = `<div class="ms-2" data-kt-filemanger-table="view_item">
                                              <a href="#" aria-label="Play" title="Play" class="btn btn-sm btn-light-primary d-inline-flex align-items-center gap-1 py-2 px-3" data-kt-filemanager-table-action="view_media">
                                              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3 2.55c0-.89.97-1.44 1.73-.98l9.15 5.45c.74.44.74 1.52 0 1.96l-9.15 5.45c-.76.46-1.73-.09-1.73-.98z"/></svg><span class="d-none d-md-inline">Play</span></a>
                                            </div>`;
                                            """
        + html[end:]
    )
    sub(
        """        $("#video_player").attr("src", url);
        $("#video_player").get(0).load();""",
        """        if (!window.NASVideo || !window.NASVideo.open(name,url)){
            $("#video_player").attr("src",url).get(0).load();
        }""",
    )
    sub(
        """            $("#video_player").get(0).pause();""",
        """            if(window.NASVideo) window.NASVideo.stop();
            else $("#video_player").get(0).pause();""",
    )
    sub(
        """<video id="video_player" width="100%" height="auto" controls preload="metadata">""",
        """<video id="video_player" width="100%" style="background:#070a0e;max-height:63vh;min-height:150px;border-radius:.5rem" controls playsinline preload="metadata">""",
    )
    sub(
        """                </video>""",
        """                </video>
                <div id="watch-controls" hidden>
                  <div class="d-flex flex-wrap align-items-center gap-3 pt-4">
                    <label for="watch-quality" class="fw-semibold mb-0">Quality</label>
                    <select id="watch-quality" aria-label="Video quality" class="form-select form-select-sm form-select-solid" style="width:auto;max-width:100%"></select>
                    <span class="text-gray-600 fs-7" role="status" id="watch-note"></span>
                    <button class="btn btn-sm btn-primary" id="watch-retry" hidden>Retry</button>
                    <a class="ms-auto fs-7 fw-semibold" id="watch-original" download>Download original</a>
                  </div>
                </div>
                <script src="/web/client/watch/player.js" defer {{- if .CSPNonce}} nonce="{{.CSPNonce}}"{{- end}}></script>""",
    )
    return html


def stage(source, destination):
    source = source.resolve(strict=True)
    destination = destination.resolve()
    if destination.exists() or source in destination.parents:
        raise ValueError("Choose an unused output directory outside the template tree.")
    if any(item.is_symlink() for item in source.rglob("*")):
        raise ValueError("Expected a self-contained template directory.")
    html = customize((source / FILES).read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        build = Path(temp) / "candidate"
        shutil.copytree(source, build / "templates")
        output = build / "templates" / FILES
        output.unlink()
        output.write_text(html, encoding="utf-8")
        for name in ("player.js", "stream.py"):
            shutil.copyfile(ROOT / name, build / name)
        build.rename(destination)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("templates", type=Path, help="Stock SFTPGo template directory")
    parser.add_argument("destination", type=Path, help="New staging directory")
    args = parser.parse_args()
    stage(args.templates, args.destination)
