# Approve a WebClient sign-in from another browser

This optional extension is for a single SFTPGo process using local WebClient accounts. It requires the patched executable and matching `templates/common/login.html`. It is independent of the streaming helper. The upstream executable alone does not provide these routes.

## Use

1. On the new browser choose **Sign in with QR code**.
2. Scan the QR code with your phone. If the phone asks you to sign in, tap **Sign in** and finish in that same tab, including any second factor. The phone returns to the original request.
3. Compare the six digits on both screens and check the account and device. Tap **Numbers match • Approve** only for a sign-in you started on a device in front of you. Never approve a code sent in a message.
4. The other browser receives its own WebClient session. Complete its second factor if required. The phone stays signed in. Sign out separately on shared devices.

Scanning or signing in on the phone never approves another device on its own. The original two-minute window includes time spent signing in. If it expires or the other screen replaces the request, scan the current code. If tab storage is blocked, sign in and scan again.

The return link carries a random tag. Only the original tab stores the pending scan reference, with a two-minute validity check. A matching return consumes it before a fresh server review. No password, matching number, approval or session token is stored by this step.

## Refreshes and interruptions

- On the TV, use the arrow keys to select **Get a new code** or **Use password instead**, then press Enter. The password link remains available if the QR script fails to load.
- **Get a new code** requests one code on the current page. If the connection drops, you can try again when it returns. The TV waits for the QR image to load before showing the matching number or checking for approval. If the image fails to load within eight seconds, the TV attempts to cancel that request and offers a new code or password sign-in.
- Switching away from the TV sign-in page hides the code and stops new checks. Returning checks the same request before showing the code or opening files. The two-minute deadline stays the same. A check already sent can still sign the device in, even if the page is hidden.
- If you switch away during the password form check, the browser cancels the pending submission and clears the password field. Enter your password again to continue. Leaving the page cannot recall a submission already sent.
- Scanning another code in the same phone tab clears the previous approval. A late response for an older scan cannot replace the displayed request. A decision you already sent may still finish on its original device.
- Switching away from a pending approval hides the number and buttons. When you return, the phone checks the request again. If the TV canceled or replaced it, scan the current code. Returning never sends an approval.
- The phone displays the same six digits as the new browser. Confirm them visually and tap once. The number helps you identify the screen. The server cannot tell whether you actually compared it.
- Refreshing the new browser with its current cookie replaces the previous request, even if it was approved but still waiting to be claimed. Leaving the page sends a best-effort cancellation. If the network is down, the two-minute expiry still applies.
- At zero the code and approval buttons disappear. If a reply is already on its way, **Checking result** waits for that one response within the original ten-second request timeout. The server still enforces the two-minute deadline. A pending result cannot start another poll after expiry.
- If the QR or approval screen stalls for ten seconds, use **Get a new code** on the new browser or **Check request again** on the phone. A delayed response cannot overwrite a newer review. The countdown includes the time spent waiting for the response.
- If a connection check fails, the new browser hides the QR and number while reconnecting. It shows the original code again only if the server confirms it is pending. The deadline stays the same.
- After you approve or decline, the phone clears the account details and matching number while it waits for confirmation. **Check request again** asks for the current state. It never resends a decision. If a tap was interrupted, look at the other screen first. An ended request can mean it was already claimed.
- A signed-in browser opens its existing account. Sign out first to switch accounts. Signing out on the phone before redemption invalidates the outstanding approval. The TV reports **Sign-in not completed** in that case. Only a deliberate rejection shows **Sign-in declined**. Once the new browser has its own session, sign out there separately.
- The QR service allows eight pending requests per IP and 128 on the listener. Replacements count toward a separate rolling two-minute limit of 24 QR images per IP and 384 per listener. These limits apply to the source address reported by the trusted proxy, which some clients may share.

## Password forms in multiple tabs

The HTTPS WebClient with device sign-in enabled gives each password form its own signed token. New tabs reuse a valid anonymous browser binding without replacing the account session. Even simultaneous first visits can finish in either order. Completing sign-in retires the pre-login bindings. If another tab has signed in, choose **Continue in this browser** to use the current account or complete its second factor. Sign out before switching accounts.

Each form expires after one configured cookie lifetime without activity (12 hours when `httpd.cookie_lifetime` is 720 minutes). Typing, clicking, touching or scrolling on a visible sign-in form requests renewal for that form only. The renewal request sends the hidden token with the browser's normal cookies. It never sends the username or password fields. An idle page does not send a periodic keepalive. Renewal requires JavaScript and a connection to the server before the deadline. A form that has expired or lost its browser binding needs a fresh page. Reload any login tabs left open from a previous build.

On submit, the login page checks the form token before sending credentials. If the form is stale, the page clears the password and offers a fresh form or a way to continue the existing sign-in. If the check takes eight seconds, tap **Sign in** again. A late response after a browser wakes cannot submit the password. Hiding the page cancels any scheduled activity renewal. Editing a field cancels the pending submission. When password and QR sign-ins compete in one browser, the first successful sign-in retires the other pending requests tied to that browser. Signing out also cancels a pending code in that browser.

The rule applies before password sign-in. Authenticated sessions, MFA and the two-minute QR window retain their own limits. Use the executable and matching common login template together.

## Enable

Build from the fork with the Go version specified in `go.mod` and the prerequisites for your chosen SFTPGo backends. Set `SFTPGO_DEVICE_SIGNIN_ORIGIN` only for the intended WebClient process, to the canonical HTTPS origin, for example `https://files.example.test` with no trailing slash. Leave it unset to disable this addition. It is disabled for shared mode, OIDC bindings and WebClients with form login turned off. Use a trusted reverse proxy configured for the real client address and HTTPS scheme. Reject foreign origins at the edge and preserve the same-origin checks. Keep the entire WebClient behind your intended access controls.

Under the WebClient base path the new pages are `device/sign-in` and `device/approve`. Keep these pages and endpoints on the same origin. Do not cache them or log request bodies, session data or QR images. An in-memory request is bound to a random HttpOnly browser cookie and the requesting IP. An authenticated WebClient session and its CSRF token are required for a decision. A successful poll consumes the approval once and runs the normal WebClient login checks for the new address. Pending approvals disappear on process restart. Logging out on the phone does not sign out an already-authorized browser.

## Verify before deployment

Use a disposable instance, generated credentials and two separate browser profiles. Run the device tests with the normal HTTP package test prerequisites, or run this isolated selection from the repository root on a POSIX shell.

```sh
cd internal/httpd
go test -run '^Test(Device|LoginTabs)' $(go list -f '{{join .GoFiles " "}}') device_login_test.go login_tabs_test.go
```

Run `node video-streaming/check-signin.cjs` from the repository root with Playwright, Chromium and WebKit installed. If using installed Chrome, set `CHROME_CHANNEL=chrome`. This test intercepts the browser requests locally. It tests stalled responses, a login check that finishes after sleep, a missing QR script, TV navigation, recovery after an offline retry or a broken image, switching tabs during password checks, returning to a canceled request, reconnecting with the same code, delayed approval and decline replies, replies crossing the countdown deadline on visible and hidden screens and two successive scans with late replies.

Check a successful scan, declining a request, reuse of the same phone tab, expiration, cancellation and a second attempt to claim the same request. Confirm that another browser cannot claim the QR, an unsigned visitor cannot decide, and signing out on one browser leaves the other signed in. Verify ordinary login with the feature disabled. Keep a matching executable and template pair for rollback.

Start with a signed-out phone tab. Scan once and sign in through the link. Include a failed password attempt, an extra login tab and second-factor verification where applicable. Confirm the phone returns to the same number without a rescan. The other device must still be waiting until you tap Approve. After approval, verify both sessions independently. Repeat with a replaced or expired code and confirm the old request cannot be approved.

For regression testing, replace a code while the phone still displays its confirmation page, then try the old approval. Race two decisions and confirm only one succeeds. Sign out of the approving account before the first poll. Sign in normally in a second tab while a code is pending. Confirm the existing session survives. Interrupt a review, a decision response and the polling connection separately. Test an MFA account with a fresh second factor on the new browser.

Open the password page in two tabs of one browser and submit the first. Repeat in reverse order and with simultaneous first loads. Check that opening a new login page while signed in preserves the existing session. Test expiry with a shortened cookie lifetime on a disposable instance. Leave one form untouched and interact with the other before the deadline. Only the active form should remain usable.

Submit two forms at once with two disposable accounts in the same browser. Check that only one response sets a session cookie. Sign out, then press Enter in an older tab. Verify that the page offers a fresh form without posting credentials. Interrupt the form check and confirm that reconnecting alone never submits the password. Repeat with an approved QR waiting for its last poll and a password sign-in in the same browser. Test both orders and sign out with a poll pending. A late poll must never replace an account or sign the browser back in.
