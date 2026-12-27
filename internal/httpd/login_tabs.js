// SPDX-License-Identifier: AGPL-3.0-only
(function () {
    'use strict';
    var form = document.getElementById('sign_in_form');
    var token = form && form.querySelector('input[name="_form_token"]');
    if (!token || !document.currentScript || !window.fetch) return;
    var endpoint = new URL('form-activity', document.currentScript.src);
    var timer, busy = false, changed = false, leaving = false;
    function refresh() {
        timer = null;
        if (!changed || busy || leaving) return;
        changed = false;
        busy = true;
        // Never serialize the form. Only its signed anti-forgery token is sent.
        fetch(endpoint.href, {
            method: 'POST', mode: 'same-origin', credentials: 'same-origin',
            redirect: 'error', cache: 'no-store',
            headers: {'Content-Type': 'application/json', 'X-Device-Action': '1'},
            body: JSON.stringify({token: token.value})
        }).then(function (res) {
            if (res.ok) return res.json();
            if (res.status === 403 && !leaving) {
                stop();
                var link = document.createElement('a');
                link.className = 'btn btn-light-primary w-100 mb-5';
                link.textContent = 'Sign-in form expired. Get a fresh form';
                link.href = form.action;
                form.insertBefore(link, form.firstChild);
                link.focus();
            }
        }).then(function (data) {
            if (data && data.token && !leaving) token.value = data.token;
        }).catch(function () {
            // A later interaction can retry. Never submit credentials here.
        }).then(function () {
            busy = false;
            if (changed && !timer) timer = setTimeout(refresh, 1000);
        });
    }
    function activity(event) {
        if (!event.isTrusted || document.hidden || leaving) return;
        changed = true;
        if (!timer && !busy) timer = setTimeout(refresh, 1000);
    }
    ['input','keydown','pointerdown','touchstart','wheel'].forEach(function (type) {
        form.addEventListener(type, activity, {passive:true});
    });
    function stop() { leaving = true; clearTimeout(timer); timer = null; }
    form.addEventListener('submit', stop);
    window.addEventListener('pagehide', stop);
    window.addEventListener('pageshow', function () { leaving = false; });
}());
