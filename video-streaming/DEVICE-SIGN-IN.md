# Approve a WebClient sign-in from another browser

This optional extension is for a single SFTPGo process using local WebClient accounts. It requires the patched executable and matching `templates/common/login.html`. It is independent of the streaming helper. The upstream executable alone does not provide these routes.

## Use

1. Sign in to the WebClient on your phone in the browser that opens camera links.
2. On the new browser choose **Sign in with QR code** on the WebClient login page.
3. Scan the QR using the phone camera. Compare the six digits on both screens and check the account and device. Only approve a request you initiated on a device in front of you. A device label is a hint provided by the browser.
4. The new browser gets a separate WebClient session with the same account permissions. Complete any required second factor. Sign out on a shared device when finished.

A scan by itself grants no access. The reference expires after two minutes. If the phone opens a different browser, sign in there and rescan. Neither device needs to send the user's password to the other.

## Enable

Build from the fork with the Go version specified in `go.mod` and the prerequisites for your chosen SFTPGo backends. Set `SFTPGO_DEVICE_SIGNIN_ORIGIN` only for the intended WebClient process, to the canonical HTTPS origin, for example `https://files.example.test` with no trailing slash. Leave it unset to disable this addition. It is disabled for shared mode, OIDC bindings and WebClients with form login turned off. Use a trusted reverse proxy configured for the real client address and HTTPS scheme. Reject foreign origins at the edge and preserve the same-origin checks. Keep the entire WebClient behind your intended access controls.

Under the WebClient base path the new pages are `device/sign-in` and `device/approve`. Keep these pages and endpoints on the same origin. Do not cache them or log request bodies, session data or QR images. An in-memory request is bound to a random HttpOnly browser cookie and the requesting IP. An authenticated WebClient session and its CSRF token are required for a decision. A successful poll consumes the approval once and runs the normal WebClient login checks for the new address. Pending approvals disappear on process restart. Logging out on the phone does not sign out an already-authorized browser.

## Verify before deployment

Use a disposable instance, generated credentials and two separate browser profiles. Run the device tests with the normal HTTP package test prerequisites, or run this isolated selection from the repository root on a POSIX shell.

```sh
cd internal/httpd
go test -run '^TestDevice' $(go list -f '{{join .GoFiles " "}}') device_login_test.go
```

Check a successful scan, declining a request, reuse of the same phone tab, expiration, cancellation and a second attempt to claim the same request. Confirm that another browser cannot claim the QR, an unsigned visitor cannot decide, and signing out on one browser leaves the other signed in. Verify ordinary login with the feature disabled. Keep a matching executable and template pair for rollback.
