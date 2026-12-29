# Adaptive playback for SFTPGo WebClient on macOS

Click a video filename and choose **Play**, **Download original**, or **Cancel**. Use Up and Down to move through the choices and Enter to activate one. The Play button in the row goes straight to the player. Escape closes the player when it is outside full screen. A folder named `Videos.mp4` still opens normally.

The viewer uses the existing SFTPGo sign-in. A Python helper requests permitted byte ranges from SFTPGo and uses FFmpeg to generate four-second HLS segments. It requires no filesystem access to the shared video library. Native HLS or a local hls.js build handles playback. Each new video starts on Auto. You can change quality while paused and stay at the same position. Retry keeps the position and selected resolution when available. Closing the player discards that state. If the preparation request or its response stalls for a minute, choose Retry. A stalled player script gets 30 seconds before the browser tries native playback or offers Retry. The helper uses H.264 with VideoToolbox and AAC stereo when audio exists. This standalone helper streams the default audio track. It does not extract embedded subtitles or alternate audio tracks.

Choose **Subtitle settings → Open SRT or VTT** to display a local UTF-8 subtitle file up to 4 MiB and 20,000 cues. The browser reads it locally. Use **Earlier** or **Later** to shift subtitles in 0.1-second steps, or **Reset** to restore their original timing. Caption style and size depend on browser support, especially in native fullscreen. Closing the player clears the subtitles.

Use **Speed** to adjust the playback rate and **Loop** to repeat the video. With focus in the player, **J** and **L** skip ten seconds, **K** plays or pauses and **M** toggles mute. These shortcuts leave dropdowns and text inputs alone.

For 4K playback, an idle helper can prepare the next four-second segment while the browser downloads the current one. It checks file access again, shares work with a matching request and never starts a second prefetch from the first. Switching quality or seeking can leave one unused conversion in progress. Resolutions up to 2560 × 1440 stay on demand.

This is an independent extension for [SFTPGo](https://github.com/drakkan/sftpgo) by Nicola Murino and contributors. Keep the upstream credits, source link, [license](../LICENSE) and [notice](../NOTICE) in place. These additions are separate from the upstream WebClient templates. The preparation step uses the templates from the release being installed.

## Prepare an update

Keep the current working package, configuration and helper available for rollback. Work on an update branch from `video-streaming`, merge the desired upstream release tag, then run these checks from the repository root. Use matching package and repository versions.

```sh
python3 video-streaming/test_prepare.py -v
python3 video-streaming/test_prefetch.py -v
stage=$(mktemp -d)
python3 video-streaming/prepare.py "$package/share/sftpgo/templates" "$stage/candidate"
```

Set `package` to the absolute path of the unpacked SFTPGo package containing `bin/sftpgo` and `share/sftpgo`. The generator writes a new directory containing `templates/`, `player.js` and `stream.py`. It refuses to overwrite an existing destination. If the page structure changes, review the new WebClient markup and update the hooks before deploying. Never copy a complete template tree from an older release over a new package.

## Check playback before deploying

Use Python 3.9 or newer, macOS with FFmpeg and FFprobe supporting VideoToolbox, and a local hls.js distribution. Set `media_bin` to a directory containing `ffmpeg`, `ffprobe` and `hls.min.js`. For the browser test provide Node.js 20 or newer, the Playwright module, installed Chrome and Playwright WebKit. Run these commands in the same shell as the preparation step.

```sh
umask 077
python3 -I video-streaming/sample.py "$package" "$stage/candidate" "$media_bin" > "$stage/sample.json"
node video-streaming/check.cjs "$stage/sample.json" chromium webkit
node video-streaming/check-retry.cjs
```

The first command uses temporary accounts, a fresh SQLite database, a generated nine-second clip and loopback ports 19080–19082. It checks sign-in, Range reads via the helper, playlists, multiple qualities, actual segment generation and rejection of anonymous stream requests. It also checks packet timing and decodes a continuous tone across the four- and eight-second joins to catch short audio gaps. The second replays the test fixture on loopback in Chrome and a phone-sized WebKit window. It checks click and tap, keyboard cancellation, playback progress without an original-file request, explicit download, sorting, direct Play, two rapid quality changes while paused, resuming playback and folder navigation. The retry check simulates a stream failure, an unsuccessful restart and a reordered quality list in both playback modes. It also uses a simulated clock to check startup timeouts and closing during a pending request. Keep the generated fixture out of Git.

## Integrate with a private installation

1. Keep the candidate outside the package directory. Put trusted media tools and hls.js in its `bin/` directory or link that directory to existing dependencies. Copy `watch.example.json` to `watch.json` beside `stream.py`, customize it locally, and restrict access to the service owner. The example permits only loopback.
2. Set `host` to the host and optional port seen by the helper and accepted by the SFTPGo HTTP binding. Set `client_networks` to the intended client subnets. Keep the three ports distinct. `web_port` is the loopback WebClient, `watch_port` serves the player and `reader_port` is exclusively for FFmpeg.
3. Run `python3 -I stream.py` under a supervisor. Use a private HTTPS reverse proxy. Restrict both routes to approved clients. Send `/web/client/watch/*` to the helper and other WebClient requests to SFTPGo. Keep cookies and request bodies intact. Replace untrusted forwarding headers with the actual client address and HTTPS scheme. Preserve the expected Host and same-site Origin. SFTPGo should trust only the local proxy for client IPs. Never expose the reader port or admin endpoints.
4. Before switching, verify a restorable backup of the database and configuration and check for active transfers. Point SFTPGo's `httpd.templates_path` at the candidate's `templates` directory. Keep the executable, static files, OpenAPI files and email templates on the same upstream release. Switch services during a maintenance window, verify with a real sign-in and keep the previous release until both playback and downloads pass. Account for any database migrations when rolling back.

## Verification record

SFTPGo 2.8.0 (`bf7454b8`) passed the isolated playback and browser checks with hls.js 1.7.5. The stage tests also rejected missing or ambiguous template hooks and a previously patched input. Template generation alone was checked against upstream commit `937f73040124`. Future versions still need their own playback check.
