(function () {
    'use strict';
    try {
        var theme = localStorage.getItem('data-bs-theme-mode') || localStorage.getItem('data-bs-theme');
        if (theme === 'dark' || ((!theme || theme === 'system') && matchMedia('(prefers-color-scheme: dark)').matches)) {
            document.documentElement.setAttribute('data-bs-theme','dark');
        }
    } catch (_) {}
    var phone = /\/approve$/.test(location.pathname);
    var id = '', revision = 0, suspended = false;
    var $ = function (name) { return document.getElementById(name); };
    var deadline, timer, pollTimer, imageTimer, active = true, deciding = false, polling = false, csrf, code;
    var deferredFiles = false, deferredStart = false;
    var instructions = 'Scan with your phone. Sign in if asked, then compare both numbers before approving.';
    // Only the independent return tag travels through login and MFA. The QR
    // reference stays in this tab and is never put into a redirect or a cookie.
    var pendingKey = 'sftpgo.device.pending:' + location.pathname;
    function saveScan() {
        try {
            var bytes = crypto.getRandomValues(new Uint8Array(16)), tag = '';
            for (var i = 0; i < bytes.length; i++) tag += ('0' + bytes[i].toString(16)).slice(-2);
            sessionStorage.setItem(pendingKey, JSON.stringify({tag:tag, id:id, until:Date.now() + 120000}));
            return '../login?next=' + encodeURIComponent(location.pathname + '#resume=' + tag);
        } catch (_) { return ''; }
    }
    function takeScan(fragment) {
        var resuming = fragment.indexOf('resume=') === 0;
        try {
            if (!resuming) {
                sessionStorage.removeItem(pendingKey);
            } else {
                var pending = JSON.parse(sessionStorage.getItem(pendingKey));
                if (!pending) return '';
                if (pending.until <= Date.now()) {
                    sessionStorage.removeItem(pendingKey);
                    return '';
                }
                if (fragment !== 'resume=' + pending.tag) return '';
                sessionStorage.removeItem(pendingKey);
                if (typeof pending.id === 'string') return pending.id;
            }
        } catch (_) {}
        return resuming ? '' : fragment;
    }
    // Scan links can open in the same tab. Drop the old controls immediately
    // and never let its delayed review or decision update the next request.
    function scan() {
        revision++;
        suspended = false;
        stop();
        id = takeScan(location.hash.slice(1));
        if (location.hash) history.replaceState(null, '', location.pathname);
        if (window.fetch) review();
        else finish('Browser update needed', 'Use a browser that supports device sign-in.');
    }
    function suspendReview() {
        revision++;
        suspended = true;
        stop();
        $('title').textContent = 'Checking request…';
        $('message').textContent = 'Wait for the matching number.';
    }
    if (phone) {
        window.addEventListener('hashchange', scan);
        document.addEventListener('visibilitychange', function () {
            // The TV may replace or cancel a code while the phone is away.
            // Never resend a decision or revive a completed approval.
            if (document.hidden) {
                if (active && !deciding) suspendReview();
            } else if (suspended) {
                review();
            }
        });
    } else {
        // A hidden requester must not start new polls. On return, check
        // the existing code before revealing it or starting another timer.
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) {
                revision++;
                if (active && code) hideRequest();
            } else if (deferredFiles) {
                openFiles();
            } else if (deferredStart) {
                display();
            } else if (active && code) {
                clearTimeout(pollTimer);
                poll();
            }
        });
        // TV browsers do not all translate directional keys into Tab.
        // Keep Enter native and never select an approval on the phone.
        document.addEventListener('keydown', function (event) {
            if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
            var next = event.key === 'ArrowDown' || event.key === 'ArrowRight';
            if (!next && event.key !== 'ArrowUp' && event.key !== 'ArrowLeft') return;
            var choices = [$('again'), $('back')].filter(function (el) { return !el.hidden && !el.disabled; });
            if (!choices.length) return;
            var index = choices.indexOf(document.activeElement);
            if (index < 0) index = next ? 0 : choices.length - 1;
            else index = Math.max(0, Math.min(choices.length - 1, index + (next ? 1 : -1)));
            event.preventDefault();
            choices[index].focus();
        });
    }

    function post(action, data) {
        var headers = {'Content-Type':'application/json','X-Device-Action':'1'};
        if (action === 'decide') headers['X-CSRF-TOKEN'] = csrf;
        var options = {
            method:'POST', credentials:'same-origin', cache:'no-store', headers:headers,
            redirect:'manual', body:JSON.stringify(data)
        };
        if (action === 'cancel') {
            options.keepalive = true;
            return fetch(action, options);
        }
        // A fetch resolves at the headers. Keep the deadline through reading
        // the body and bound the wait even on TVs without AbortController.
        var start = Date.now(), limit = 10000, controller, timeout;
        if (window.AbortController) {
            controller = new AbortController();
            options.signal = controller.signal;
        }
        var task = fetch(action, options).then(function (r) {
            if (!r.ok || (action !== 'start' && action !== 'review')) return r;
            return r.json().then(function (info) {
                if (!info || typeof info.seconds !== 'number' || !/^[0-9]{6}$/.test(info.code) ||
                    (action === 'start' ? !info.id || !info.qr : !info.csrf)) throw Error();
                // Time spent waiting cannot extend the displayed QR lifetime.
                info.deadline = start + info.seconds * 1000;
                return {ok:true, status:r.status, info:info};
            });
        });
        var stalled = new Promise(function (_, reject) {
            timeout = setTimeout(function () {
                reject(Error());
                if (controller) controller.abort();
            }, limit);
        });
        return Promise.race([task, stalled]).then(function (result) {
            clearTimeout(timeout);
            // A suspended tab can process network events before overdue timers.
            if (Date.now() - start >= limit) throw Error();
            return result;
        }, function (err) {
            clearTimeout(timeout);
            throw err;
        });
    }
    function redirected(r) {
        return r.type === 'opaqueredirect' || r.redirected || r.status === 302;
    }
    function hideDetails() {
        ['match','approve','reject','device','scope'].forEach(function (key) { $(key).hidden = true; });
        $('code').textContent = $('device').textContent = '';
    }
    function clearMatch() {
        clearInterval(timer);
        clearTimeout(pollTimer);
        clearTimeout(imageTimer);
        $('qr').onload = $('qr').onerror = null;
        csrf = code = '';
        hideDetails();
        $('scan').hidden = true;
        $('qr').removeAttribute('src');
    }
    function stop() {
        active = false;
        clearMatch();
    }
    function cancel() {
        if (!phone && active && id) {
            stop();
            post('cancel', {id:id}).catch(function () {});
        }
    }
    window.addEventListener('pagehide', function () {
        revision++;
        suspended = deferredStart = deferredFiles = false;
        cancel();
        stop();
    });
    // A page brought back from the navigation cache must not reuse an approval.
    window.addEventListener('pageshow', function (e) {
        if (e.persisted) location.reload();
    });
    function finish(title, text, retry) {
        stop();
        $('panel').className = '';
        $('title').textContent = title;
        $('message').textContent = text;
        $('again').hidden = !retry;
        $('again').textContent = phone ? 'Check request again' : 'Get a new code';
        $('back').href = phone ? '../files' : '../login';
        $('back').textContent = phone ? 'Back to files' : 'Use password instead';
        $('back').hidden = false;
    }
    function expired() {
        if (phone) finish('Request ended', 'Check the other screen. If it still needs a sign-in, scan its current QR code.');
        else finish('Code expired or replaced', 'Get a fresh code to try again.', true);
    }
    function failed() {
        if (!active) return;
        if (phone && deciding) {
            finish('Check the other screen', 'The confirmation was interrupted. Check the request before trying again.', true);
        } else {
            finish('Could not connect', 'Check your connection and try again.', true);
        }
    }
    function match(info) {
        code = info.code;
        $('code').textContent = code.slice(0, 3) + ' ' + code.slice(3);
        deadline = info.deadline;
        $('match').hidden = false;
        function tick() {
            var left = Math.ceil((deadline - Date.now()) / 1000);
            if (left <= 0) {
                // The server may already have accepted a tap or issued the TV
                // session. Hide the code at zero, but let that one bounded
                // request finish. No new decision or poll starts after zero.
                if (!deciding && !polling) return expired();
                clearMatch();
                $('panel').className = '';
                $('title').textContent = 'Checking result…';
                $('message').textContent = 'Waiting for the server to confirm. Keep this screen open.';
                return;
            }
            $('clock').textContent = 'Expires in ' + Math.floor(left / 60) + ':' + ('0' + (left % 60)).slice(-2);
        }
        timer = setInterval(tick, 500);
        tick();
    }
    function hideRequest() {
        clearTimeout(pollTimer);
        $('scan').hidden = $('match').hidden = true;
        $('panel').className = '';
        $('title').textContent = 'Checking sign-in…';
        $('message').textContent = 'Wait for the current code.';
    }
    function revealRequest() {
        $('panel').className = 'showQR';
        $('title').textContent = 'Scan to sign in';
        $('message').textContent = instructions;
        $('scan').hidden = $('match').hidden = false;
    }
    function openFiles() {
        // Use a fixed local route. The WebClient handles any required MFA.
        stop();
        // A poll sent just before switching away may already have completed.
        deferredFiles = document.hidden;
        if (!deferredFiles) location.replace('../files');
    }
    function reconnect() {
        polling = false;
        if (!active) return;
        // At zero, the countdown has already cleared the code and timer.
        // Finish even while hidden so returning always offers a retry.
        if (Date.now() >= deadline) return expired();
        if (document.hidden) return;
        // Another tab may have replaced the code during a network outage.
        // Preserve the original expiry and reveal it only after a fresh 202.
        hideRequest();
        $('message').textContent = 'Reconnecting… Keep this screen open.';
        pollTimer = setTimeout(poll, 3000);
    }
    function poll() {
        if (!active || polling || document.hidden) return;
        var request = revision;
        if (Date.now() >= deadline) return expired();
        polling = true;
        post('poll', {id:id}).then(function (r) {
            polling = false;
            if (!active) return;
            if (r.status === 204 || r.status === 409) return openFiles();
            if (r.status === 202) {
                if (Date.now() >= deadline) return expired();
                if (document.hidden) return;
                if (request !== revision) return poll();
                revealRequest();
                pollTimer = setTimeout(poll, 2000);
            } else if (r.status >= 500 || r.status === 429) reconnect();
            else if (r.status === 410) expired();
            else if (r.status === 403) {
                if (r.headers.get('X-Device-Decision') === 'declined') {
                    finish('Sign-in declined', 'This request has ended.', true);
                } else {
                    finish('Sign-in not completed', 'Check that the phone is still signed in, then try a new code.', true);
                }
            } else failed();
        }).catch(reconnect);
    }
    function showImage(info, request) {
        var qr = $('qr');
        id = info.id;
        $('back').onclick = cancel;
        function unreadable() {
            if (!active || id !== info.id) return;
            cancel();
            finish('Could not display the code', 'Try a new code or use your password.', true);
        }
        // Hold the matching number and polling until the TV can show the QR.
        // Detach both handlers on cancellation, timeout or navigation.
        qr.onerror = unreadable;
        qr.onload = function () {
            if (!active || id !== info.id) return;
            if (!qr.naturalWidth || !qr.naturalHeight) return unreadable();
            clearTimeout(imageTimer);
            qr.onload = qr.onerror = null;
            match(info);
            if (!active) return;
            if (document.hidden) return hideRequest();
            if (request !== revision) {
                hideRequest();
                return poll();
            }
            revealRequest();
            pollTimer = setTimeout(poll, 1500);
        };
        imageTimer = setTimeout(unreadable, 8000);
        qr.src = info.qr;
    }
    function display() {
        // Keep the working page when retrying during a connection outage.
        id = '';
        active = true;
        $('again').hidden = true;
        $('title').textContent = 'Connecting…';
        $('message').textContent = 'Requesting a new sign-in code.';
        deferredStart = document.hidden;
        if (deferredStart) return;
        var request = revision;
        post('start', {}).then(function (r) {
            if (!active) return;
            if (r.status === 409) return openFiles();
            if (r.status === 429) return finish('Please wait', 'Try again in two minutes.', true);
            if (!r.ok) throw Error();
            showImage(r.info, request);
        }).catch(failed);
    }
    function needLogin() {
        var target = saveScan();
        finish('Sign in on this phone', target ?
            'Sign in here to review the same request. You’ll compare the numbers before approving.' :
            'This browser can’t save the request. Sign in here, then scan again.');
        $('back').href = target || '../login';
        $('back').textContent = 'Sign in';
    }
    function decide(decision) {
        if (!active || deciding || !code || !csrf || location.hash || document.hidden) return;
        var request = revision;
        if (Date.now() >= deadline) return expired();
        deciding = true;
        $('approve').disabled = $('reject').disabled = true;
        // Remove account details immediately, including if the phone goes
        // into the background while this one decision is still in flight.
        hideDetails();
        $('title').textContent = decision === 'approve' ? 'Sending approval…' : 'Sending decline…';
        $('message').textContent = 'Waiting for confirmation. Keep this screen open.';
        post('decide', {id:id, code:code, decision:decision}).then(function (r) {
            if (!active || request !== revision) return;
            if (redirected(r) || r.status === 401) return needLogin();
            if (r.status === 410) return expired();
            if (r.status === 403) return finish('Check your account', 'Review this request again before deciding.', true);
            if (r.status !== 204) return failed();
            if (decision === 'approve') finish('Sign-in approved', 'Check the other screen to finish signing in. You can close this page.');
            else finish('Request declined', 'No access was granted.');
        }).catch(function () { if (active && request === revision) failed(); });
    }
    function review() {
        suspended = false;
        if (document.hidden) return suspendReview();
        if (!/^[A-Z2-7]{20,64}$/.test(id)) return expired();
        var request = ++revision;
        active = true;
        deciding = false;
        $('again').hidden = $('back').hidden = true;
        $('title').textContent = 'Checking request…';
        $('message').textContent = 'Wait for the matching number.';
        post('review', {id:id}).then(function (r) {
            if (!active || request !== revision) return;
            if (redirected(r) || r.status === 401) return needLogin();
            if (r.status === 410) return expired();
            if (r.status === 403) return finish('Cannot approve here', 'Use a different browser already signed in to your account.');
            if (!r.ok) throw Error();
            return r.info;
        }).then(function (info) {
            if (!active || !info || request !== revision) return;
            csrf = info.csrf;
            $('title').textContent = 'Approve sign-in?';
            $('message').textContent = 'Only approve if you started this sign-in and both numbers match. Never approve a code someone sent you.';
            $('device').textContent = info.device + ' · ' + info.ip + ' · ' + info.account;
            $('device').hidden = $('scope').hidden = $('approve').hidden = $('reject').hidden = false;
            $('approve').disabled = $('reject').disabled = false;
            $('approve').onclick = function () { decide('approve'); };
            $('reject').onclick = function () { decide('reject'); };
            match(info);
        }).catch(function () { if (request === revision) failed(); });
    }
    // Retrying on the phone only checks status. A decision always needs a tap.
    $('again').onclick = function () {
        if (active || $('again').hidden) return;
        if (phone) review(); else display();
    };
    if (phone) scan();
    else if (!window.fetch) finish('Browser update needed', 'Use a browser that supports device sign-in.');
    else display();
}());
