# Elevenward account sessions

## Server rules

These describe current behavior. `scripts/verifyElevenwardOperations.js` checks
each one against a real migrated PostgreSQL database, and CI runs it in the Linux
image.

1. A session token is 32 random bytes (base64url). The server stores only its
   SHA-256 hash.
2. Sessions slide: every authenticated request moves `expires_at` to 90 days from
   now. There is no absolute maximum lifetime.
3. An expired session gets 401, and the lookup never extends it.
4. `POST /auth/sign-out` revokes only the presented token. Other devices stay
   signed in. Revocation is idempotent. After sign-out the token gets 401 on every
   account route, including a repeated sign-out.
5. Account deletion deletes every session of the account, so every device gets 401.
6. A new sign-in creates a new token and never revives a revoked or expired one.
7. The retention purge deletes expired sessions and sessions revoked more than 30
   days ago. A purged token stays 401.
8. The server has no client-version exception. A token issued to a 1.0 client is
   the same kind of session row: valid while unexpired, 401 once it expires or is
   revoked.

A 401 from any account route means the session is gone for good. Clients must
clear the stored token and profile and return to guest mode. They must not retry
the token.

## Client rules

### Token-only sessions (pending validation)

Flutter 1.0 stored the token without a cached profile. A stored token with no
validated profile is pending:

- The client shows a guest experience and doesn't sync, publish, link purchases,
  replay consent or accept friend actions with it.
- The only call it makes with the token is `GET /account`. A 200 adopts the
  account and caches the profile. A 401 clears the token. A network failure keeps
  the session pending and retries later.

### Reinstall

On iOS, Keychain items survive app deletion. The app's sandbox (its database,
preferences and files) doesn't. A token found in the Keychain is trusted only when
the sandbox shows the same install wrote it:

- **Same install or in-place update:** the app's local store already existed
  before this launch (for Unity 2.0 over Flutter 1.x, the Flutter SQLite database
  is present). Keep the token as pending and validate it as above.
- **Reinstall:** the local store was created fresh on this launch and the Keychain
  still holds an account token. Call `POST /auth/sign-out` with that token once
  (either 204 or 401 ends it), then delete the account token and cached profile
  whatever the result, and start as a guest. The player signs in again
  deliberately. If the device is offline, clear locally anyway. The orphaned
  session then expires after 90 days without use.
- Never read the token before the install check. Never send it to any other route
  first.

Android Keystore entries are removed with the app, so the reinstall case doesn't
arise there, but the same check is harmless.

## Install-bound sessions (migration 015)

The server can't see a reinstall by itself, so new clients tell it which install
they are:

- The client keeps a random install ID (16-128 characters of `A-Z a-z 0-9 _ -`,
  for example a UUIDv4 or 22 base64url characters from 16 random bytes) in its app
  sandbox: preferences, its database or a file. Never in the Keychain, which is
  exactly what survives a reinstall.
- It sends `x-elevenward-install: <id>` on sign-in (`POST /auth/apple`,
  `POST /auth/google`) and on every authenticated request.
- At sign-in the server stores the ID's SHA-256 with the new session (never the
  raw value; a check constraint allows only a 64-character hex digest). A malformed
  ID refuses the sign-in with 400 `invalid_install_id`.
- A bound session presented with a different, missing or malformed install ID is
  revoked on the spot and answered 401. It never comes back, even if the original
  install presents it later.
- Sessions created without the header (released clients, 1.0-era tokens) stay
  unbound and ignore the header, so nothing that works today breaks. Migration 015
  only adds a nullable column; it rewrites no row.

With this, a reinstalled client needs no local inference for sessions it created
while sending the header: its fresh sandbox has a new install ID, the surviving
Keychain token gets 401, and the existing 401 rule clears it. The reinstall rule
above still applies to unbound sessions (anything signed in before the client sent
the header).

`scripts/verifyElevenwardOperations.js` checks binding, revocation by a foreign or
missing install ID, no resurrection, unbound sessions ignoring the header and the
hash-only constraint against real PostgreSQL; `test/elevenwardInstallSessions.test.js`
covers the routes.

### Client work (not done in this repository)

- Flutter (next release after 1.2.0) and Unity 2.0: create the install ID once in
  the sandbox, send the header on sign-in and on every request, and keep today's
  401 handling.
- Both: the local reinstall check above for a Keychain token that predates the
  header (unbound).
- Owner device check: delete the app, reinstall, launch; the account must not
  appear signed in.
