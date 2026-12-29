// SPDX-License-Identifier: AGPL-3.0-only
(function () {
    'use strict';
    var form = document.getElementById('sign_in_form');
    var token = form && form.querySelector('input[name="_form_token"]');
    var button = document.getElementById('sign_in_submit');
    if (!token || !button || !document.currentScript || !window.fetch) return;
    var endpoint = new URL('form-activity', document.currentScript.src);
    // A phone returning from a scan should finish signing in here instead
    // of starting another device request from the QR sign-in button.
    var qrLink = document.getElementById('device_sign_in');
    var target = new URL(form.action).searchParams.get('next') || '';
    if (qrLink && target.split('#')[0] === new URL('approve', endpoint).pathname &&
        /#resume=[a-f0-9]{32}$/.test(target)) {
        var hint = document.createElement('p');
        hint.className = 'text-center text-gray-700 mb-4';
        hint.textContent = 'Sign in to review the matching number. You’ll approve the other device separately.';
        qrLink.parentNode.replaceChild(hint, qrLink);
    }
    var timer, pending, closed = false, sending = false, leaving = false;
    var notice = document.createElement('div');
    notice.setAttribute('role', 'alert');
    notice.className = 'alert alert-warning mb-5';
    notice.hidden = true;
    form.insertBefore(notice, button.parentElement);

    function cancel() {
        clearTimeout(timer);
        timer = null;
        if (!pending) return;
        clearTimeout(pending.timeout);
        if (pending.controller) pending.controller.abort();
        pending = null;
        button.disabled = false;
        form.removeAttribute('aria-busy');
    }
    function endForm(signedIn) {
        closed = true;
        cancel();
        token.value = '';
        form.querySelector('input[name="password"]').value = '';
        form.querySelectorAll('input, button[type="submit"]').forEach(function (el) {
            el.disabled = true;
        });
        var link = document.createElement('a');
        link.className = 'btn btn-primary w-100';
        link.textContent = signedIn ? 'Continue in this browser' : 'Get a fresh form';
        link.href = form.action;
        notice.textContent = signedIn ? 'Another tab started or completed sign-in. ' : 'This sign-in form expired. ';
        notice.appendChild(link);
        notice.hidden = false;
        link.focus();
    }
    function failed(job) {
        if (pending !== job) return;
        cancel();
        if (job.submit) {
            notice.textContent = 'Could not check this form. Check your connection and tap Sign in again.';
            notice.hidden = false;
        }
    }
    function stopHiddenSubmit() {
        if (!pending || !pending.submit) return;
        cancel();
        form.querySelector('input[name="password"]').value = '';
        notice.textContent = 'Sign-in paused when you switched away. Enter your password again to sign in.';
        notice.hidden = false;
    }
    function check(submit) {
        if (closed || leaving || sending || document.hidden) return;
        // Give a slow activity request time to finish while typing.
        if (!submit && pending) {
            timer = null;
            return;
        }
        cancel();
        var job = pending = {submit: submit, deadline: Date.now() + 8000};
        var options = {
            method: 'POST', mode: 'same-origin', credentials: 'same-origin',
            redirect: 'error', cache: 'no-store',
            headers: {'Content-Type': 'application/json', 'X-Device-Action': '1'},
            // Never send either credential to the renewal endpoint.
            body: JSON.stringify({token: token.value})
        };
        if (window.AbortController) {
            job.controller = new AbortController();
            options.signal = job.controller.signal;
        }
        if (submit) {
            button.disabled = true;
            form.setAttribute('aria-busy', 'true');
            notice.hidden = true;
        }
        job.timeout = setTimeout(function () { failed(job); }, 8000);
        fetch(endpoint.href, options).then(function (res) {
            if (pending !== job) return;
            if (res.status === 403 || res.status === 409) return endForm(res.status === 409);
            if (!res.ok) throw Error();
            return res.json();
        }).then(function (data) {
            if (pending !== job) return;
            if (submit && document.hidden) return stopHiddenSubmit();
            // After sleep, a network task can run before the timeout.
            // Never submit a password on the strength of a late response.
            if (Date.now() >= job.deadline) return failed(job);
            if (!data || typeof data.token !== 'string' || !data.token) throw Error();
            cancel();
            token.value = data.token;
            if (submit) {
                sending = true;
                if (form.requestSubmit) {
                    try { form.requestSubmit(button); }
                    finally { sending = false; }
                } else form.submit();
            }
        }).catch(function () { failed(job); });
    }
    function activity(event) {
        if (!event.isTrusted || document.hidden || closed || leaving || sending) return;
        if (pending && pending.submit) {
            if (event.type !== 'input') return;
            // Editing either field cancels the previous intent to sign in.
            cancel();
        }
        if (timer) return;
        var touched = Date.now();
        timer = setTimeout(function () {
            timer = null;
            if (!document.hidden && Date.now() - touched < 8000) check(false);
        }, 1000);
    }
    ['input','keydown','pointerdown','touchstart','wheel'].forEach(function (type) {
        form.addEventListener(type, activity, {passive:true});
    });
    // Check on an explicit submit too. Autofill and Enter can beat the timer.
    form.addEventListener('submit', function (event) {
        if (sending) {
            // Allow only the synchronous requestSubmit from a successful check.
            sending = false;
            leaving = true;
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!closed && !(pending && pending.submit)) check(true);
    }, true);
    document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
            stopHiddenSubmit();
            clearTimeout(timer);
            timer = null;
        }
    });
    window.addEventListener('pagehide', function () { leaving = true; cancel(); });
    window.addEventListener('pageshow', function (event) {
        leaving = false;
        if (event.persisted) {
            sending = false;
            button.disabled = closed;
            button.removeAttribute('data-kt-indicator');
        }
    });
}());
