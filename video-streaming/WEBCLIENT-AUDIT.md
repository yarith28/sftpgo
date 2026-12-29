# WebClient audit log

The WebClient can write one JSON object per line to a separate log. It is disabled by default. Set `SFTPGO_WEBCLIENT_AUDIT_DIR` to a dedicated absolute path outside all served directories. Use a trusted parent directory, a service-owned folder with permissions 0700 and one server process per directory. Restart the service for the change to take effect. Multiple WebClient bindings in the same process share the writer.

Test first with a disposable account. A successful login, file transfer and logout should leave corresponding entries in `home.jsonl`. Confirm the IP from a known client. Behind a reverse proxy, configure the existing trusted proxy settings and overwrite the client IP header at the trusted edge. Network address translation can hide a device's address.

## Interpreting the records

Each entry includes UTC time, a generated event ID, area, action, outcome, HTTP status and elapsed milliseconds. It can include a parsed client IP, authenticated account and a short reason. The account is omitted when unverified. Treat IP addresses and account names as sensitive.

- Check the outcome as well as HTTP status. Rejected sign-in forms can return 200. A password or QR response of `mfa_required` still needs a second factor.
- Follow a QR sign-in using `flow`. It links the start, review, decision and redemption using a log ID independent of the scan and browser proofs. Successful waiting polls are omitted.
- Match `accepted` background copy, move and folder deletion events to their final result by `id`. A missing final record leaves the result unknown. A successful response alone cannot prove that a client saved the file.
- The log also distinguishes uploads, downloads, previews, folder listings, account changes, sign-out, interruptions and request errors. Successful generic requests and task polling are omitted.
- The audit writer excludes paths, filenames, query strings, attempted usernames, bodies, cookies, authentication codes, raw headers and raw error messages. Other loggers, including existing application and proxy logs, have independent settings.

## Retention and limitations

The active file is created with permissions 0600. It rotates at 10 MiB and retains five previous files. Restrict access to the directory and its backups. Leave rotation to the server. An invalid audit location can prevent WebClient startup. If a write fails during operation the request continues. A warning goes to the application log, and the next successful record in the same process includes `prior_write_failures`. A crash or restart can lose unrecorded events.

Coverage is limited to requests reaching WebClient middleware. Other protocols, the REST API, actions on the underlying disk and upstream proxy rejections need separate monitoring. These local files have no protection against modification by a host administrator.
