// SPDX-License-Identifier: AGPL-3.0-only
// Exercise the actual WebClient scripts with synthetic, browser-local responses.
// Every route is intercepted. No NAS, sign-in credentials or account are needed.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const origin = 'https://files.example.test';
const base = origin + '/web/client/';
const assets = path.join(__dirname, '..', 'internal', 'httpd');
const files = new Map([
    ['device/sign-in', 'device_login.html'],
    ['device/approve', 'device_login.html'],
    ['device/screen.js', 'device_login.js'],
    ['device/screen.css', 'device_login.css'],
    ['device/sign-in.js', 'login_tabs.js'],
]);
const login = `<form id="sign_in_form" action="login" method="post">
    <input name="_form_token" value="sample" type="hidden">
    <input name="password" type="password" required>
    <div><button type="submit" id="sign_in_submit">Sign in</button></div>
    <script defer src="device/sign-in.js"></script></form>`;

async function check(browser, scenario) {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    let submitted = 0;
    page.on('pageerror', err => errors.push(err.message));
    const visibility = hidden => page.evaluate(hidden => {
        Object.defineProperty(document, 'hidden', {configurable:true, value:hidden});
        document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await page.route('**/*', route => {
        const request = route.request();
        if (!request.url().startsWith(base)) return route.abort();
        const name = request.url().slice(base.length).split('#')[0];
        if (name === 'login') {
            if (request.method() === 'POST') submitted++;
            return route.fulfill({contentType:'text/html', body:login});
        }
        if (scenario === 'no-script' && name === 'device/screen.js') return route.abort();
        if (!files.has(name)) return route.abort();
        return route.fulfill({path:path.join(assets, files.get(name))});
    });
    await page.addInitScript(mode => {
        if (mode === 'no-storage') Object.defineProperty(window, 'sessionStorage', {
            get() { throw new Error('Storage disabled'); }
        });
        if (mode === 'old-tv') window.AbortController = undefined;
        let offset = 0;
        const now = Date.now;
        Date.now = () => now() + offset;
        window.calls = [];
        // A tiny decodable PNG isolates browser image loading from QR generation.
        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
        window.fetch = async function (url) {
            const action = String(url).split('/').pop();
            window.calls.push(action);
            if (mode === 'resume') {
                // The completion runs before delayed timers on wake.
                offset = 12000;
                return {ok:true, status:200, json:async () => ({token:'renewed'})};
            }
            if (mode === 'old-tv') return new Promise(() => {});
            const info = {seconds:120, code:'123456', csrf:'example', device:'TV', account:'demo', ip:'example'};
            if (mode === 'no-storage' || mode.startsWith('phone-return')) {
                if (mode === 'no-storage' || !sessionStorage.getItem('test-signed-in')) return {status:401};
                return {ok:true, status:200, json:async () => info};
            }
            if (mode === 'reconnect') {
                if (action === 'start') return {ok:true, status:200, json:async () => ({...info, id:'example', qr:png})};
                if (window.calls.length === 2) return {ok:false, status:503};
                return new Promise(resolve => { window.release = () => resolve({ok:true, status:202}); });
            }
            if (mode === 'sending-approve' || mode === 'sending-reject') {
                if (action === 'review') return {ok:true, status:200, json:async () => info};
                return new Promise(resolve => { window.release = () => resolve({ok:true, status:204}); });
            }
            if (mode === 'switch-request') {
                if (action === 'start') return {ok:true, status:200, json:async () => ({...info, id:'example', qr:png})};
                return new Promise(resolve => { window.release = () => resolve({ok:false, status:410}); });
            }
            if (mode === 'hidden-submit') {
                return new Promise(resolve => {
                    window.release = () => resolve({ok:true, status:200, json:async () => ({token:'renewed'})});
                });
            }
            if (mode === 'offline-retry' || mode === 'image-error') {
                if (action === 'cancel') return {ok:true, status:204};
                if (mode === 'offline-retry' && window.calls.length < 3) throw Error('Offline');
                const qr = mode === 'image-error' && window.calls.length === 1 ? 'data:image/png;base64,AA==' : png;
                return {ok:true, status:200, json:async () => ({...info, id:'example', qr})};
            }
            if (mode === 'finishing' || mode === 'last-poll' || mode === 'hidden-expiry') {
                if (action === 'review' || action === 'start') {
                    return {ok:true, status:200, json:async () => ({
                        ...info, id:'example', seconds:6, qr:png
                    })};
                }
                // Cross the displayed deadline with just this reply pending.
                // Stay inside the separate ten-second network timeout.
                return new Promise(resolve => {
                    window.release = status => resolve({ok:status < 300, status});
                    offset = 6500;
                });
            }
            if (mode === 'return-review') {
                if (window.calls.length > 1) return {ok:false, status:410};
                return {ok:true, status:200, json:async () => info};
            }
            if (mode === 'rescan' && action === 'decide') {
                return new Promise(resolve => {
                    window.finishDecision = () => resolve({ok:true, status:204});
                });
            }
            if (mode === 'rescan' && window.calls.length > 2) info.code = '456789';
            if (window.calls.length === 1) {
                // Headers reached the phone, but reading the body stalled.
                return {ok:true, status:200, json:() => new Promise(resolve => {
                    window.release = () => resolve({...info, code:'654321'});
                })};
            }
            return {ok:true, status:200, json:async () => info};
        };
    }, scenario);
    try {
        if (scenario.startsWith('phone-return') || scenario === 'no-storage') {
            const id = 'P'.repeat(26);
            await page.goto(base + 'device/approve#' + id);
            await page.getByText('Sign in on this phone').waitFor();
            const link = new URL(await page.locator('#back').getAttribute('href'), page.url());
            assert.equal(link.pathname, '/web/client/login');
            assert(!link.href.includes(id));
            assert(!page.url().includes(id));
            if (scenario === 'no-storage') {
                assert.equal(link.search, '');
                await page.getByText(/scan again/).waitFor();
            } else {
                const next = link.searchParams.get('next');
                assert.match(next, /^\/web\/client\/device\/approve#resume=[a-f0-9]{32}$/);
                await page.goto(base + 'login');
                await page.evaluate(() => sessionStorage.setItem('test-signed-in', '1'));
                if (scenario === 'phone-return-stale') {
                    await page.goto(origin + next + '0');
                    await page.getByText('Request ended').waitFor();
                    assert.deepEqual(await page.evaluate(() => window.calls), []);
                }
                await page.goto(origin + next);
                await page.locator('#approve').waitFor();
                assert.equal(page.url(), base + 'device/approve');
                assert.deepEqual(await page.evaluate(() => window.calls), ['review']);
                await page.reload();
                await page.getByText('Request ended').waitFor();
                assert.deepEqual(await page.evaluate(() => window.calls), []);
            }
        } else if (scenario === 'no-script') {
            await page.goto(base + 'device/sign-in');
            await page.getByText('Use password instead').click();
            await page.waitForURL(base + 'login');
        } else if (scenario === 'offline-retry' || scenario === 'image-error') {
            await page.goto(base + 'device/sign-in');
            const again = page.locator('#again');
            await again.waitFor();
            assert(await page.locator('#match').isHidden());
            if (scenario === 'offline-retry') {
                await again.click();
                await again.waitFor();
                assert.deepEqual(await page.evaluate(() => window.calls), ['start', 'start']);
            } else {
                assert.equal(await page.locator('#title').textContent(), 'Could not display the code');
                assert.deepEqual(await page.evaluate(() => window.calls), ['start', 'cancel']);
            }
            await again.click();
            await page.locator('#qr').waitFor();
            assert.equal(await page.locator('#code').innerText(), '123 456');
            assert.equal(await page.evaluate(() => window.calls.filter(x => x === 'start').length),
                scenario === 'offline-retry' ? 3 : 2);
        } else if (scenario === 'finishing') {
            await page.goto(base + 'device/approve#' + 'A'.repeat(26));
            await page.locator('#approve').click();
            await page.getByText('Checking result…').waitFor();
            assert(await page.locator('#approve').isHidden());
            assert.equal(await page.locator('#code').textContent(), '');
            await page.evaluate(() => window.release(204));
            await page.getByText('Sign-in approved').waitFor();
            assert.deepEqual(await page.evaluate(() => window.calls), ['review', 'decide']);
        } else if (scenario === 'hidden-submit') {
            await page.goto(base + 'login');
            const password = page.locator('input[name=password]');
            await password.fill('synthetic');
            await page.locator('#sign_in_submit').click();
            await page.waitForFunction(() => !!window.release);
            await visibility(true);
            await visibility(false);
            await page.evaluate(() => window.release());
            await page.getByText(/Sign-in paused/).waitFor();
            assert.equal(submitted, 0);
            assert.equal(await password.inputValue(), '');
            assert(await page.locator('#sign_in_submit').isEnabled());
        } else if (scenario === 'reconnect') {
            await page.goto(base + 'device/sign-in');
            await page.locator('#qr').waitFor();
            const original = await page.locator('#code').innerText();
            await page.getByText(/Reconnecting/).waitFor();
            assert(await page.locator('#scan').isHidden());
            await page.waitForFunction(() => !!window.release);
            assert(await page.locator('#match').isHidden());
            await page.evaluate(() => window.release());
            await page.locator('#qr').waitFor();
            assert.equal(await page.locator('#code').innerText(), original);
            assert.deepEqual(await page.evaluate(() => window.calls), ['start', 'poll', 'poll']);
        } else if (scenario === 'sending-approve' || scenario === 'sending-reject') {
            const approve = scenario === 'sending-approve';
            await page.goto(base + 'device/approve#' + 'A'.repeat(26));
            await page.locator(approve ? '#approve' : '#reject').click();
            await page.getByText(approve ? 'Sending approval…' : 'Sending decline…').waitFor();
            assert.equal(await page.locator('#device').textContent(), '');
            assert.equal(await page.locator('#code').textContent(), '');
            await visibility(true);
            await visibility(false);
            assert(await page.locator('#approve').isHidden());
            assert(await page.locator('#reject').isHidden());
            await page.evaluate(() => window.release());
            await page.getByText(approve ? 'Sign-in approved' : 'Request declined').waitFor();
            assert.deepEqual(await page.evaluate(() => window.calls), ['review', 'decide']);
        } else if (scenario === 'switch-request') {
            await page.goto(base + 'device/sign-in');
            await page.locator('#qr').waitFor();
            await visibility(true);
            assert(await page.locator('#qr').isHidden());
            await visibility(false);
            await page.waitForFunction(() => !!window.release);
            assert(await page.locator('#match').isHidden());
            await page.evaluate(() => window.release());
            await page.getByText('Code expired or replaced').waitFor();
            assert.deepEqual(await page.evaluate(() => window.calls), ['start', 'poll']);
        } else if (scenario === 'last-poll' || scenario === 'hidden-expiry') {
            await page.goto(base + 'device/sign-in');
            await page.getByText('Checking result…').waitFor();
            assert(await page.locator('#scan').isHidden());
            if (scenario === 'hidden-expiry') {
                await visibility(true);
                await page.evaluate(() => window.release(503));
                await visibility(false);
            } else {
                await page.evaluate(() => window.release(202));
            }
            await page.getByText('Code expired or replaced').waitFor();
            assert(await page.locator('#again').isVisible());
            assert.deepEqual(await page.evaluate(() => window.calls), ['start', 'poll']);
        } else if (scenario === 'return-review') {
            await page.goto(base + 'device/approve#' + 'A'.repeat(26));
            await page.locator('#approve').waitFor();
            await visibility(true);
            assert(await page.locator('#approve').isHidden());
            assert.equal(await page.locator('#code').textContent(), '');
            await visibility(false);
            await page.getByText('Request ended').waitFor();
            assert(await page.locator('#approve').isHidden());
            assert.deepEqual(await page.evaluate(() => window.calls), ['review', 'review']);
        } else if (scenario === 'rescan') {
            await page.goto(base + 'device/approve#' + 'A'.repeat(26));
            await page.waitForFunction(() => !!window.release);
            await page.evaluate(() => { location.hash = 'B'.repeat(26); });
            await page.locator('#approve').waitFor();
            await page.evaluate(() => window.release());
            await page.waitForTimeout(100);
            assert.equal(await page.locator('#code').innerText(), '123 456');
            await page.locator('#reject').click();
            await page.waitForFunction(() => !!window.finishDecision);
            await page.evaluate(() => { location.hash = 'C'.repeat(26); });
            await page.getByText('456 789').waitFor();
            await page.evaluate(() => window.finishDecision());
            await page.waitForTimeout(100);
            assert.equal(await page.locator('#code').innerText(), '456 789');
            assert(await page.locator('#approve').isEnabled());
            assert.equal(new URL(page.url()).hash, '');
            assert.deepEqual(await page.evaluate(() => window.calls), ['review', 'review', 'decide', 'review']);
        } else if (scenario === 'resume') {
            await page.goto(base + 'login');
            await page.locator('input[name=password]').fill('synthetic');
            await page.locator('#sign_in_submit').click();
            await page.getByText(/Could not check this form/).waitFor();
            assert.equal(submitted, 0);
            assert(await page.locator('#sign_in_submit').isEnabled());
        } else {
            const phone = scenario === 'stalled-body';
            await page.goto(base + (phone ? 'device/approve#' + 'A'.repeat(26) : 'device/sign-in'));
            await page.locator('#again').waitFor();
            assert.equal(await page.locator('#title').innerText(), 'Could not connect');
            if (!phone) {
                for (const [key, id] of [['ArrowDown', 'again'], ['ArrowDown', 'back'], ['ArrowUp', 'again']]) {
                    await page.keyboard.press(key);
                    assert.equal(await page.evaluate(() => document.activeElement.id), id);
                }
            } else {
                await page.locator('#again').click();
                await page.locator('#approve').waitFor();
                await page.evaluate(() => window.release());
                await page.waitForTimeout(100);
                assert.equal(await page.locator('#code').innerText(), '123 456');
                assert.deepEqual(await page.evaluate(() => window.calls), ['review', 'review']);
            }
        }
        assert.deepEqual(errors, []);
        console.log(browser.browserType().name(), scenario, 'passed');
    } finally {
        await page.close();
    }
}

(async () => {
    for (const engine of [chromium, webkit]) {
        const options = engine === chromium && process.env.CHROME_CHANNEL ? {channel:process.env.CHROME_CHANNEL} : {};
        const browser = await engine.launch(options);
        try {
            const cases = ['phone-return', 'phone-return-stale', 'no-storage', 'old-tv', 'stalled-body', 'resume', 'rescan', 'return-review',
                'reconnect', 'sending-approve', 'sending-reject', 'switch-request',
                'hidden-submit', 'hidden-expiry', 'finishing', 'last-poll', 'offline-retry', 'image-error', 'no-script'];
            await Promise.all(cases.map(mode => check(browser, mode)));
        } finally {
            await browser.close();
        }
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
