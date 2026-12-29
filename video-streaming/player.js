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
