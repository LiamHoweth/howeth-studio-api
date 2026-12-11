# Elevenward analytics consent: Flutter to Unity migration

Contract `elevenward-consent-migration/1`. Test vectors:
`test/fixtures/consent-migration/vectors.json` (29 cases, status `final`). Its
SHA-256 is pinned in `vectors.manifest.json` beside it. The vectors are frozen:
never edit or remove a case. A change in meaning needs
`elevenward-consent-migration/2` and a new file. A Unity implementation copies the
file byte for byte and checks the SHA-256 before running it. A reference
projection in `test/elevenwardConsentMigration.test.js` checks the vectors and that
every replay it can produce is accepted by this server.

Getting this wrong is a privacy violation, so every uncertain case ends as
"unasked" or "denied", never "granted".

## Flutter 1.x state

Flutter keeps analytics consent in SQLite `app_preferences` (`key`, `value_json`):

| Key | Meaning |
| --- | --- |
| `analytics.consent` | the explicit device choice: JSON `true` or `false`. Absent means never asked. Flutter treats any other value as no choice. |
| `analytics.pendingConsent` | `true` while the choice hasn't been acknowledged by the server yet |
| `analytics.queue` | up to 100 allowlisted events, at most 30 days old, not yet sent |

Policy version `2026-09` is a code constant in Flutter, not stored.

## Projection into the Unity consent store

Run once inside the migration import barrier, before the analytics service is
constructed (it reads consent once at construction). Inputs: the raw `value_json`
of `analytics.consent` (null when the row is absent), the Unity consent store's
state (absent, granted, denied or unreadable) and the Unity policy version.

1. If the Unity store already holds a choice, keep it. It's newer than the Flutter
   one. Write nothing.
2. Only the exact JSON booleans count, optionally surrounded by JSON whitespace
   (space, tab, line feed, carriage return) and nothing else. That is exactly what
   Flutter's `jsonDecode` reads. `"true"` as a string, `TRUE`, `1`, `null`, an empty
   or corrupt value, an absent row, or a boolean padded with any other character
   (a no-break space, a byte order mark, a vertical tab, a Unicode line separator)
   are all unasked. Don't use a general-purpose trim: JavaScript `trim()` and C#
   `string.Trim()` strip those characters and would turn a value Flutter never read
   as a choice into a grant.
3. A Flutter denial is written as denied. It carries over under any policy version
   and also replaces an unreadable Unity store (fail closed).
4. A Flutter grant is written as granted only when the Unity store is absent and
   readable, and the Unity policy version equals `2026-09`. Otherwise write nothing,
   so the player is asked again.
5. Unasked stays unasked: write nothing. Never write an implicit default.
6. `analytics.pendingConsent` doesn't change the result. The Unity analytics
   service replays the device choice to `PUT /analytics/consent` before the first
   event of every bound session, so a pending grant or denial reaches the server
   on the first authenticated flush, and an acknowledged one is harmlessly resent.
7. `analytics.queue` is never imported and never flushed. Its raw row may be kept
   with the other raw legacy rows, but it's never interpreted. Its events used the
   Flutter taxonomy and were recorded under the old client.
8. If the consent write fails, the import must not commit. Retry the whole import.
9. Flutter 1.2.1 and later store the pending flag and clear the queue before the
   choice, so a failed write leaves the previous choice in place. A failed first
   denial (pending set, queue cleared, no choice) stays unasked. A failed withdrawal
   keeps the stored grant, because Flutter itself reads it as granted on its next
   launch. Both shapes are in the vectors.

| Flutter `analytics.consent` | Unity store before | Result |
| --- | --- | --- |
| `true` | absent, same policy | granted |
| `true` | absent, other policy | unasked |
| `true` | unreadable | unasked |
| `false` | absent or unreadable | denied |
| absent / non-boolean | absent | unasked |
| anything | granted or denied | Unity choice kept |

## Server handling

- `PUT /v1/elevenward/analytics/consent` always records a denial, whatever policy
  version it carries.
- A grant must name a listed policy version (`ELEVENWARD_ANALYTICS_POLICY_VERSIONS`,
  default `2026-09`). Otherwise it gets 422 `unsupported_policy_version` with the
  supported list, and nothing is stored.
- `POST /v1/elevenward/analytics/events` is accepted only while the account's
  stored consent is a grant under a listed version. A denial, no record, or a grant
  under a version that has since been removed from the list gets 403 and stores
  nothing.
- Consent is stored per account, last write wins. Each device replays its own
  choice after sign-in, as Flutter 1.x already does.

When the policy text changes, add the new version to the list first, ship clients
that ask under it, and remove the old version only when grants under it should
stop authorizing events.
