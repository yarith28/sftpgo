(() => {
  'use strict';
  const base = '/web/client/watch/';
  const video = document.querySelector('#video_player');
  const toolbar = document.querySelector('#watch-controls');
  const quality = document.querySelector('#watch-quality');
  const note = document.querySelector('#watch-note');
  const raw = document.querySelector('#watch-original');
  const retry = document.querySelector('#watch-retry');
  const videoPath = /\.(mp4|m4v|mov|mkv|webm|avi|flv|mpg|mpeg|ts|mts|m2ts|mxf|wmv|asf|3gp|3g2|ogv|vob|divx|f4v|m2v|hevc|h264)$/i;

  // The stock modal uses a non-focusable close icon and ignores Escape.
  const modal = video.closest('#modal_video_player');
  const dismiss = modal?.querySelector('[data-bs-dismiss="modal"]');
  if (dismiss) {
    if (!dismiss.matches('button')) {
      dismiss.tabIndex = 0;
      dismiss.setAttribute('role', 'button');
      dismiss.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (!event.repeat) dismiss.click();
      });
    }
    modal.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.repeat || event.isComposing || event.defaultPrevented ||
          document.fullscreenElement || document.webkitFullscreenElement || video.webkitDisplayingFullscreen)
        return;
      event.preventDefault();
      event.stopPropagation();
      dismiss.click();
    }, true);
  }

  // The SFTPGo filename is a download link. Delegate so paging, sorting and
  // updating the directory never remove the choice or add duplicate handlers.
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.target.closest('#file_manager_list_body a.text-gray-800[href]');
    if (!link || link.origin !== location.origin || link.pathname !== '/web/client/files') return;
    const path = new URL(link.href).searchParams.get('path');
    const play = link.closest('tr')?.querySelector('[data-kt-filemanager-table-action="view_media"]');
    if (!play || !path || !videoPath.test(path)) return;
    event.preventDefault();
    if (document.getElementById('watch-choice')) return;

    const choice = document.createElement('dialog');
    choice.id = 'watch-choice';
    choice.className = 'bg-body text-body border-0 rounded-3 shadow-lg p-7';
    choice.style.width = 'min(30rem, 92vw)';
    choice.setAttribute('aria-labelledby','watch-heading');
    choice.setAttribute('aria-describedby','watch-filename');
    choice.innerHTML = `
      <h2 id="watch-heading" class="fs-3 fw-bold mb-3">Play or download?</h2>
      <p id="watch-filename" dir="auto" class="text-break text-gray-700 mb-6"></p>
      <div class="d-flex flex-column gap-3">
        <button type="button" class="btn btn-primary" autofocus>Play</button>
        <a class="btn btn-light-primary" download>Download original</a>
        <button type="button" class="btn btn-light">Cancel</button>
      </div>`;
    choice.querySelector('#watch-filename').textContent = link.textContent;
    const [start, cancel] = choice.querySelectorAll('button');
    const save = choice.querySelector('a');
    save.href = link.href;
    start.onclick = () => { choice.close(); play.click(); };
    save.onclick = cancel.onclick = () => choice.close();
    choice.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey ||
          !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      const actions = [start, save, cancel];
      const index = actions.indexOf(document.activeElement);
      const next = index + (event.key === 'ArrowDown' ? 1 : -1);
      event.preventDefault();
      event.stopPropagation();
      actions[Math.max(0, Math.min(next, actions.length - 1))].focus();
    });
    choice.onclose = () => choice.remove();
    document.body.appendChild(choice);
    choice.showModal();
  }, true);

  let current, pending, engine, script, active = 0, measured = '';
  function write(s) { note.textContent = s; }
  function release() {
    active++;
    if (pending) pending.abort();
    pending = null;
    if (engine) engine.destroy();
    engine = null;
    video.onresize = video.onplaying = video.onwaiting = video.onloadedmetadata = video.onerror = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    measured = '';
  }
  function stop() {
    video.dispatchEvent(new Event('watch-reset'));
    release();
    current = null;
    toolbar.hidden = true;
    quality.onchange = null;
    quality.replaceChildren();
    write('');
  }
  function library() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (!script) script = new Promise((resolve, reject) => {
      const tag = document.createElement('script');
      const timer = setTimeout(unavailable, 30000);
      function unavailable() {
        clearTimeout(timer);
        tag.onload = tag.onerror = null;
        tag.remove();
        script = null;
        reject(new Error('Player unavailable'));
      }
      tag.src = base + 'hls.min.js';
      tag.onload = () => {
        if (!window.Hls) return unavailable();
        clearTimeout(timer);
        resolve(window.Hls);
      };
      tag.onerror = unavailable;
      document.head.appendChild(tag);
    });
    return script;
  }
  // Bound both the request and the response body. A slow or interrupted
  // connection must leave Retry usable without affecting an open stream.
  async function prepare(file, seq) {
    const request = new AbortController();
    pending = request;
    const timer = setTimeout(() => request.abort(), 60000);
    try {
      const res = await fetch(base + 'start', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-NAS-Player': '1' },
        body: JSON.stringify({ path: file.path }),
        signal: request.signal,
      });
      if (seq !== active) return;
      if (!res.ok) {
        failure(res.status === 401 || res.status === 403
          ? 'Sign in again to play this file.'
          : 'Unable to prepare this video. Retry or open the original.');
        return;
      }
      return await res.json();
    } catch (err) {
      if (seq !== active) return;
      if (!request.signal.aborted) throw err;
      failure('Video preparation timed out. Check your connection and retry.');
    } finally {
      clearTimeout(timer);
      if (pending === request) pending = null;
    }
  }
  function failure(msg) {
    if (!current || !retry.hidden) return;
    current.failedAt = video.currentTime;
    retry.hidden = false;
    write(msg);
  }
  function playing() {
    // A fatal failure can leave seconds of playable buffered media. Keep
    // the retry action and its explanation until a new attempt starts.
    if (!retry.hidden) return;
    const v = video;
    const r = v.videoWidth ? v.videoWidth+' × '+v.videoHeight : measured;
    write((quality.value==='auto'?'Auto':'Selected')+(r?' · '+r:''));
  }
  // Loading a new playlist resets currentTime and paused immediately.
  // Keep the intended position until the replacement has metadata.
  function playbackState(file) {
    return file.target || { at: video.currentTime, paused: video.paused && !video.ended };
  }
  function playFrom(target, seq) {
    if (seq !== active) return;
    const { at, paused } = target;
    video.onloadedmetadata = () => {
      if (seq !== active || current.target !== target) return;
      current.target = null;
      video.onloadedmetadata = null;
      if (at > 0 && at < video.duration && Math.abs(video.currentTime - at) > 0.25)
        video.currentTime = at;
      if (paused && retry.hidden) playing();
    };
    if (paused) return;
    video.play().catch(err => {
      if (seq === active && retry.hidden && err.name === 'NotAllowedError') write('Tap play to begin');
    });
  }
  function nativeStart(url, state, seq) {
    const target = { ...state };
    current.target = target;
    retry.hidden = true;
    write('Connecting…');
    video.onerror = () => {
      if (seq === active && video.error) failure('Playback stopped. Retry or open the original.');
    };
    video.src = url;
    video.load();
    playFrom(target, seq);
  }
  async function adapt(file, from, paused = false) {
    release();
    current = file;
    file.target = { at: from, paused };
    const seq=active;
    toolbar.hidden=false;
    retry.hidden=true;
    raw.href=file.href;
    quality.disabled=true;
    quality.replaceChildren(new Option('Auto','auto'));
    quality.onchange=null;
    write('Preparing video…');
    try {
      const meta = await prepare(file, seq);
      if (seq !== active || !meta) return;
      const folder=base+meta.id+'/';
      const master=folder+'master.m3u8';
      meta.tiers.forEach(([w,h,k],i)=>quality.add(new Option(w+' × '+h+' · '+Number((k/1000).toFixed(2))+' Mbps',String(i))));
      const chosen = meta.tiers.findIndex(([w, h]) => w === file.tier?.[0] && h === file.tier?.[1]);
      if (chosen >= 0) quality.value = String(chosen);
      else file.tier = null;
      const source = () =>
        quality.value === 'auto' ? master : folder + quality.value + '/index.m3u8';
      video.onplaying=()=>{if(seq===active) playing();};
      video.onwaiting=()=>{if(seq === active && retry.hidden && !video.paused) write('Buffering…');};
      video.onresize=()=>{if(seq===active && retry.hidden && video.videoWidth && video.readyState>=2) playing();};
      write('Connecting…');
      const native = !!video.canPlayType('application/vnd.apple.mpegurl');
      const preferNative = native && /iPad|iPhone|iPod|Macintosh/.test(navigator.userAgent);
      const H = preferNative ? null : await library().catch(() => null);
      if (seq !== active) return;
      if (!H || !H.isSupported()) {
        if (!native) return failure('Could not load the video player. Retry or open the original.');
        quality.disabled = false;
        quality.onchange = () => {
          if (seq !== active) return;
          file.tier = meta.tiers[quality.value];
          const state = playbackState(file);
          nativeStart(source(), state, seq);
        };
        nativeStart(source(), file.target, seq);
        return;
      }
      const h=new H({startPosition:from||-1,startLevel:Math.min(2,meta.tiers.length-1),
        enableWorker:true,backBufferLength:20,maxBufferLength:24,maxMaxBufferLength:40,
        maxBufferSize:38*1024*1024,capLevelToPlayerSize:true,abrBandWidthFactor:0.82,
        abrBandWidthUpFactor:0.65,abrEwmaDefaultEstimate:1600000});
      engine=h;
      let ceiling=meta.tiers.length-1, fast=0, recovered=false;
      const ev=H.Events;
      h.on(ev.MANIFEST_PARSED, () => {
        if (seq !== active || !file.target) return;
        quality.disabled = false;
        if (quality.value !== 'auto') quality.onchange();
        playFrom(file.target, seq);
      });
      h.on(ev.LEVEL_SWITCHED,(_,data)=>{
        if(seq!==active)return;
        const item=h.levels[data.level];
        if(item) measured=item.width+' × '+item.height;
        if(!video.paused) playing();
      });
      // Include server preparation time in addition to the player's bandwidth measurement.
      h.on(ev.FRAG_LOADED,(_,data)=>{
        if(seq!==active || quality.value!=='auto' || data.frag.type!=='main')return;
        const frag=data.frag;
        const elapsed=(frag.stats.loading.end-frag.stats.loading.start)/1000;
        if(!frag.duration || elapsed<=0)return;
        if(elapsed>frag.duration*0.88 && frag.level>0){
          ceiling=Math.max(0,frag.level-1);fast=0;
          h.autoLevelCapping=ceiling;h.nextAutoLevel=ceiling;
        }else if(elapsed<frag.duration*0.63 && ++fast>=4){
          fast=0;ceiling=Math.min(ceiling+1,h.levels.length-1);
          if(ceiling>=h.levels.length-1) h.autoLevelCapping=-1;else h.autoLevelCapping=ceiling;
        }
      });
      quality.onchange=()=>{
        if(seq!==active)return;
        file.tier = meta.tiers[quality.value];
        const useAuto=quality.value==='auto';
        h.capLevelToPlayerSize=useAuto;
        // Request the next rendition without interrupting the current fragment.
        fast=0;
        ceiling=h.levels.length-1;
        if(useAuto){h.nextLevel=-1;return;}
        const [w,hgt]=meta.tiers[Number(quality.value)];
        const idx=h.levels.findIndex(l=>l.width===w && l.height===hgt);
        if(idx>=0){h.autoLevelCapping=-1;h.nextLevel=idx;}
      };
      h.on(ev.ERROR,(_,data)=>{
        if(seq!==active||!data.fatal)return;
        if(!recovered&&data.type===H.ErrorTypes.MEDIA_ERROR){recovered=true;h.recoverMediaError();return;}
        failure('Playback stopped. Retry or open the original.');
      });
      h.attachMedia(video);
      h.loadSource(master);
    } catch(err) {if(seq===active && err.name!=='AbortError')failure('Unable to start playback. Try again.');}
  }
  retry.onclick = () => {
    if (!current) return;
    const { at, paused } = current.target || { at: video.currentTime || current.failedAt || 0, paused: false };
    adapt(current, at, paused);
  };
  window.NASVideo={
    open(name,href){
      stop();
      const source=new URL(href,location.href);
      const path=source.searchParams.get('path');
      if(source.origin!==location.origin || !path || !videoPath.test(path)) return false;
      adapt({path,href:source.href},0);
      return true;
    },stop
  };
})();

// Extra playback controls. Keep the native timeline, volume and fullscreen
// controls. Local captions are decoded in this document and never sent out.
(() => {
  'use strict';
  const video = document.getElementById('video_player');
  const bar = document.getElementById('watch-controls');
  const modal = video?.closest('#modal_video_player');
  if (!bar || !modal || document.getElementById('watch-extras')) return;
  const style = document.createElement('style');
  if (document.currentScript?.nonce) style.nonce = document.currentScript.nonce;
  style.textContent = `
    #modal_video_player .modal-dialog { align-items:flex-start; margin-block:clamp(8px,2vh,24px) }
    #modal_video_player .modal-header { padding-block:12px }
    #modal_video_player .modal-title { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
    #modal_video_player .modal-header [data-bs-dismiss] { flex:none }
    #modal_video_player .modal-body { padding-block:14px }
    #video_player:not(:fullscreen) { display:block; aspect-ratio:auto 16/9; object-fit:contain; max-height:clamp(180px,calc(100dvh - 324px),63vh)!important }
    #watch-controls select { max-width:100% }
    #watch-extras { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:10px }
    #watch-extras :is(select,button) { font:inherit; min-height:34px; border-radius:8px; color:inherit; padding:5px 10px;
      background:var(--bs-gray-100,#8881); border:1px solid var(--bs-gray-300,#8884) }
    #watch-extras :is(select,button):hover { border-color:var(--bs-primary,#06c) }
    #watch-extras :is(select,button):focus-visible { outline:2px solid var(--bs-primary,#06c); outline-offset:1px }
    #watch-extras button[aria-pressed=true],#watch-extras button[aria-expanded=true] { background:#0764cb; color:white }
    #watch-extras #watch-caption-button { margin-inline-start:auto }
    #watch-extras #watch-caption-button::after { content:"▾"; margin-inline-start:6px }
    #watch-extras #watch-caption-button[aria-expanded=true]::after { content:"▴" }
    #watch-extras label { display:flex; align-items:center; gap:5px; margin:0 }
    #watch-extras [hidden] { display:none!important }
    #watch-extras [role=status] { overflow-wrap:anywhere; color:var(--bs-gray-700,inherit) }
    #watch-caption-options { display:flex; flex-wrap:wrap; align-items:center; gap:9px; width:100%; padding-top:8px; border-top:1px solid #8884 }
    #watch-caption-options p:empty { display:none }
    #watch-caption-options p { width:100%; margin:0; font-size:.94em }
    #watch-extras output { min-width:4.2em; font-variant-numeric:tabular-nums; text-align:center }
    #watch-extras .time-shift { display:flex; align-items:center; gap:4px }
    #watch-extras button { cursor:pointer }
    #video_player[data-caption-size=small]::cue { font-size:75% }
    #video_player[data-caption-size=large]::cue { font-size:140% }
    #video_player[data-caption-size=largest]::cue { font-size:180% }
    #video_player[data-caption-look=yellow]::cue { color:#ffeb67; background-color:#000b }
    #video_player[data-caption-look=contrast]::cue { color:white; background-color:black }
    #video_player[data-caption-look=shadow]::cue { color:white; background-color:transparent; text-shadow:0 1px 3px #000,0 0 4px #000 }
    @media(max-width:720px),(pointer:coarse) {
      #watch-extras :is(button,select) { min-height:42px; font-size:16px }
      #watch-extras .time-shift { flex-wrap:wrap }
      #watch-extras { font-size:14px }
      #watch-extras :is(button,select){ padding:6px 8px }
      #watch-extras #watch-caption-button { flex:1 1 140px }
      #watch-extras .time-shift { width:100%; justify-content:space-between }
      #watch-extras .key-hints { display:none }
      #watch-controls select { font-size:16px }
    }
    @media(max-width:380px) {
      #watch-extras label { flex:1 1 100px;justify-content:center }
      #watch-extras #watch-caption-button { flex-basis:100% }
      #watch-extras .time-shift button { padding-inline:5px }
    }`;
  document.head.append(style);
  const extra = document.createElement('div');
  extra.id = 'watch-extras';
  extra.innerHTML = `
    <button type="button" data-back aria-label="Back 10 seconds" title="Back 10 seconds (J)">−10 s</button>
    <button type="button" data-forward aria-label="Forward 10 seconds" title="Forward 10 seconds (L)">+10 s</button>
    <label>Speed<select id="watch-speed" aria-label="Playback speed">
      <option value="0.5">0.5×</option><option value="0.75">0.75×</option><option value="1" selected>1×</option>
      <option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="1.75">1.75×</option><option value="2">2×</option>
    </select></label>
    <button type="button" data-loop aria-pressed="false">Loop</button>
    <button type="button" id="watch-caption-button" aria-expanded="false" aria-controls="watch-caption-options">Subtitle settings</button>
    <div id="watch-caption-options" hidden>
      <button type="button" data-load>Open SRT or VTT…</button>
      <input type="file" accept=".srt,.vtt,text/vtt,application/x-subrip" hidden>
      <button type="button" data-remove hidden>Remove file</button>
      <label>Size<select data-size><option value="small">Small</option><option value="normal" selected>Normal</option>
        <option value="large">Large</option><option value="largest">Extra large</option></select></label>
      <label>Style<select data-look><option value="default">Default</option><option value="yellow">Yellow</option>
        <option value="contrast">High contrast</option><option value="shadow">Shadow</option></select></label>
      <div role="group" aria-label="Subtitle timing" class="time-shift">
        <button type="button" data-earlier>Earlier</button><output aria-label="Subtitle offset">0.0 s</output>
        <button type="button" data-later>Later</button><button type="button" data-zero>Reset</button>
      </div>
      <p role="status"></p>
      <p>Subtitle files stay in this browser.<span class="key-hints"> J and L skip 10 seconds. K plays or pauses. M mutes.</span></p>
    </div>`;
  bar.append(extra);
  const $ = selector => extra.querySelector(selector);
  const speed = $('#watch-speed'), loop = $('[data-loop]'), panel = $('#watch-caption-options');
  const captions = $('#watch-caption-button'), file = $('input'), remove = $('[data-remove]');
  const status = $('[role=status]'), embedded = document.getElementById('watch-subtitles');
  let serial = 0, local, offset = 0;
  const originals = new WeakMap();
  function expand(show) {
    panel.hidden = !show;
    captions.setAttribute('aria-expanded', String(show));
  }
  captions.onclick = () => expand(panel.hidden);
  function skip(seconds) {
    if (video.readyState && Number.isFinite(video.duration))
      video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
  }
  $('[data-back]').onclick = () => skip(-10);
  $('[data-forward]').onclick = () => skip(10);
  speed.onchange = () => {
    video.defaultPlaybackRate = Number(speed.value);
    video.playbackRate = video.defaultPlaybackRate;
  };
  video.addEventListener('loadedmetadata', () => {
    if (!bar.hidden) video.playbackRate = video.defaultPlaybackRate;
  });
  video.addEventListener('ratechange', () => {
    if (bar.hidden || !video.readyState) return;
    const rate = String(video.playbackRate);
    if (Array.from(speed.options).some(o => o.value === rate)) speed.value = rate;
  });
  loop.onclick = () => {
    video.loop = !video.loop;
    loop.setAttribute('aria-pressed', String(video.loop));
  };
  modal.addEventListener('keydown', event => {
    if (bar.hidden || event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey ||
        event.target.closest('input,select,textarea,[contenteditable=true]')) return;
    const key = event.key.toLowerCase();
    if (key === 'j' || key === 'l') skip(key === 'j' ? -10 : 10);
    else if (key === 'k' && !event.repeat) {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    } else if (key === 'm' && !event.repeat) video.muted = !video.muted;
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  $('[data-size]').onchange = e => { video.dataset.captionSize = e.target.value; };
  $('[data-look]').onchange = e => { video.dataset.captionLook = e.target.value; };

  // Reapply the offset from the original timestamps, never from a shifted
  // copy. Embedded cues may be replaced when the playhead crosses a block.
  function shift() {
    for (const track of Array.from(video.textTracks)) {
      if (track.kind !== 'subtitles' || track.mode === 'disabled') continue;
      for (const cue of Array.from(track.cues || [])) {
        if (!originals.has(cue)) originals.set(cue, [cue.startTime, cue.endTime]);
        const [a,b] = originals.get(cue);
        const start = Math.max(0,a + offset), end = Math.max(0,b + offset);
        if (start >= cue.endTime) cue.endTime = end;
        cue.startTime = start;
        cue.endTime = end;
      }
    }
  }
  video.addEventListener('watch-cues', shift);
  function timing(n) {
    offset = Math.max(-10, Math.min(10, Math.round(n * 10) / 10));
    $('output').textContent = (offset > 0 ? '+' : '') + offset.toFixed(1) + ' s';
    video.dataset.subtitleDelay = String(offset);
    video.dispatchEvent(new Event('watch-retime'));
    shift();
  }
  $('[data-earlier]').onclick = () => timing(offset - 0.1);
  $('[data-later]').onclick = () => timing(offset + 0.1);
  $('[data-zero]').onclick = () => timing(0);
  function clearLocal() {
    serial++;
    file.value = '';
    remove.hidden = true;
    status.textContent = '';
    if (!local) return;
    local.mode = 'hidden';
    for (const cue of Array.from(local.cues || [])) local.removeCue(cue);
    local.mode = 'disabled';
  }
  remove.onclick = clearLocal;
  embedded?.addEventListener('change', clearLocal);
  function seconds(stamp) {
    const parts = stamp.replace(',', '.').split(':').map(Number);
    if (parts.at(-1) >= 60 || parts.at(-2) >= 60) return NaN;
    return parts.reduce((t, n) => 60 * t + n, 0);
  }
  function parse(text) {
    const cues = [];
    for (const block of text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/)) {
      const lines = block.trim().split('\n');
      if (!lines[0].includes('-->')) lines.shift();
      const pair = lines.shift()?.match(/^((?:\d{1,4}:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d{1,4}:)?\d{2}:\d{2}[.,]\d{3})(?:\s|$)/);
      if (!pair || !lines.length) continue;
      const a = seconds(pair[1]), b = seconds(pair[2]);
      if (b > a) cues.push(new VTTCue(a, b, lines.join('\n')));
      if (cues.length > 20000) throw Error();
    }
    if (!cues.length) throw Error();
    return cues;
  }
  $('[data-load]').onclick = () => file.click();
  file.onchange = async () => {
    const source = file.files?.[0];
    if (!source) return;
    file.value = '';
    const ticket = ++serial;
    try {
      if (source.size > 4194304) throw Error();
      const cues = parse(new TextDecoder('utf-8', {fatal:true}).decode(await source.arrayBuffer()));
      if (ticket !== serial || bar.hidden) return;
      if (!local) local = video.addTextTrack('subtitles', 'Local subtitles');
      if (embedded?.value) {
        embedded.value = '';
        embedded.dispatchEvent(new Event('change'));
      }
      clearLocal();
      local.mode = 'hidden';
      for (const cue of cues) local.addCue(cue);
      local.mode = 'showing';
      shift();
      status.textContent = 'Local subtitles on · ' + source.name;
      remove.hidden = false;
    } catch {
      if (ticket === serial) status.textContent = 'Choose a UTF-8 SRT or WebVTT file up to 4 MiB with at most 20,000 cues.';
    }
  };
  video.addEventListener('watch-reset', () => {
    clearLocal();
    expand(false);
    delete video.dataset.captionLook;
    delete video.dataset.captionSize;
    $('[data-look]').value = 'default';
    $('[data-size]').value = 'normal';
    offset = 0;
    video.dataset.subtitleDelay = '0';
    $('output').textContent = '0.0 s';
    video.defaultPlaybackRate = video.playbackRate = 1;
    speed.value = '1';
    video.loop = false;
    loop.setAttribute('aria-pressed', 'false');
  });
})();
