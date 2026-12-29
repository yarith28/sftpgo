# User-selected WebClient passwords

An installation using SFTPGo's built-in Argon2id password hashing can accept long user-selected passwords on authenticated password changes and verified user resets. Configure `data_provider.password_hashing.algo` as `argon2id` for this behavior. Preserve existing password policies. The default bcrypt configuration still has its own input restrictions.

This change removes the older 255-byte check in those owner flows. The WebClient still checks that new passwords have non-whitespace content and that both entries match. It preserves leading and trailing spaces exactly as entered. Existing group and user strength policies still apply. Admin credentials, share credentials and provisioning keep their existing rules. Sign-in, reset and password change requests have a 256 KiB form limit, including the encoded fields and form token.

When testing, use disposable local users with generated credentials. Check sign-in before changing a password. Try an empty confirmation, two different values and a long Unicode passphrase. After saving, sign out and sign in again with the full value. Confirm the previous account data is still accessible. Retest any other clients that use the same account because their input limits may differ.
