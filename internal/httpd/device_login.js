(function () {
    'use strict';
    var phone = /\/approve$/.test(location.pathname);
    var id = phone ? location.hash.slice(1) : '';
    var $ = function (name) { return document.getElementById(name); };
    var deadline, timer, pollTimer, active = true, csrf, code;
    if (phone) {
        if (location.hash) history.replaceState(null, '', location.pathname);
        // A phone may reuse the previous approval tab when scanning again.
        window.addEventListener('hashchange', function () {
            if (location.hash) location.reload();
        });
    }

    // Keep the approval reference out of HTTP request URLs, history and referrers.
    function post(action, data) {
        var headers = {'Content-Type':'application/json','X-Device-Action':'1'};
        if (action === 'decide') headers['X-CSRF-TOKEN'] = csrf;
        return fetch(action, {
            method:'POST', credentials:'same-origin', cache:'no-store', headers:headers,
            body:JSON.stringify(data)
        });
    }

    function finish(title, text, destination, link, retry) {
        active = false;
        clearInterval(timer);
        clearTimeout(pollTimer);
        $('panel').className = '';
        ['scan','match','approve','reject','device','scope'].forEach(function (key) { $(key).hidden = true; });
        $('qr').removeAttribute('src');
        $('title').textContent = title;
        $('message').textContent = text;
        $('again').hidden = !retry;
        $('back').href = destination;
        $('back').textContent = link;
        $('back').hidden = false;
    }
    function expired() {
        if (phone) finish('Request ended', 'Get a fresh QR code on the other device and scan it again.', '../files', 'Back to files');
        else finish('Code expired', 'Get a fresh code to try again.', '../login', 'Use password instead', true);
    }
    function failed() {
        finish('Could not connect', 'Check your connection and try again with a new QR code.',
            phone ? '../files' : '../login', phone ? 'Back to files' : 'Use password instead', !phone);
    }
    function match(info) {
        code = info.code;
        $('code').textContent = code.slice(0, 3) + ' ' + code.slice(3);
        deadline = Date.now() + info.seconds * 1000;
        $('match').hidden = false;
        function tick() {
            var left = Math.ceil((deadline - Date.now()) / 1000);
            if (left <= 0) return expired();
            $('clock').textContent = 'Expires in ' + Math.floor(left / 60) + ':' + ('0' + (left % 60)).slice(-2);
        }
        timer = setInterval(tick, 500);
        tick();
    }
    function poll() {
        if (!active) return;
        post('poll', {id:id}).then(function (r) {
            if (!active) return;
            if (r.redirected) {
                var dest = new URL(r.url);
                if (dest.origin !== location.origin) return failed();
                location.replace(dest.href);
                return;
            }
            if (r.status === 202) pollTimer = setTimeout(poll, 2000);
            else if (r.status === 410) expired();
            else if (r.status === 403) finish('Sign-in declined', 'This request has ended.', '../login', 'Use password instead', true);
            else failed();
        }).catch(function () {
            if (active) pollTimer = setTimeout(poll, 3000);
        });
    }
    function display() {
        post('start', {}).then(function (r) {
            if (r.status === 429) return finish('Please wait', 'Try again in two minutes.', '../login', 'Use password instead', true);
            if (!r.ok) throw Error();
            return r.json();
        }).then(function (info) {
            if (!info) return;
            id = info.id;
            $('panel').className = 'showQR';
            $('title').textContent = 'Scan to sign in';
            $('message').textContent = 'Use the camera on a phone already signed in. Check that the numbers match, then approve on your phone.';
            $('qr').src = info.qr;
            $('scan').hidden = $('back').hidden = false;
            $('back').onclick = function () {
                active = false;
                post('cancel', {id:id}).catch(function () {});
            };
            match(info);
            pollTimer = setTimeout(poll, 1500);
        }).catch(failed);
    }
    function needLogin() {
        finish('Sign in on this phone', 'Sign in here first. Then scan the code again using this browser.', '../login', 'Sign in');
    }
    function decide(decision) {
        if (!active) return;
        $('approve').disabled = $('reject').disabled = true;
        post('decide', {id:id, code:code, decision:decision}).then(function (r) {
            if (r.redirected) return needLogin();
            if (r.status === 410) return expired();
            if (r.status !== 204) return failed();
            if (decision === 'approve') finish('Sign-in approved', 'Look at the other screen to finish signing in. You can close this page.', '../files', 'Back to files');
            else finish('Request declined', 'No access was granted.', '../files', 'Back to files');
        }).catch(failed);
    }
    function review() {
        if (!/^[A-Z2-7]{20,64}$/.test(id)) return expired();
        post('review', {id:id}).then(function (r) {
            if (r.redirected || r.status === 401) return needLogin();
            if (r.status === 410) return expired();
            if (!r.ok) throw Error();
            return r.json();
        }).then(function (info) {
            if (!info) return;
            csrf = info.csrf;
            $('title').textContent = 'Approve sign-in?';
            $('message').textContent = 'Only approve if you started this sign-in and see the same number on the other screen.';
            $('device').textContent = info.device + ' · ' + info.ip + ' · ' + info.account;
            $('device').hidden = $('scope').hidden = $('approve').hidden = $('reject').hidden = false;
            $('approve').onclick = function () { decide('approve'); };
            $('reject').onclick = function () { decide('reject'); };
            match(info);
        }).catch(failed);
    }
    $('again').onclick = function () { location.reload(); };
    if (phone) review(); else display();
}());
