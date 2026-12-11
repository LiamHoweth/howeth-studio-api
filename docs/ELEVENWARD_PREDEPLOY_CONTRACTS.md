# Elevenward pre-deploy client contracts

Installed apps cannot be updated by a deploy: every Flutter 1.x build in the field,
and Unity 2.0 later, keeps talking to whatever the API becomes. Before a backend
change reaches production, `scripts/contractSuite.js` replays recorded client
request/response transcripts from each client generation against **one build** of
the API on a disposable PostgreSQL. It is the pre-deploy check this repository can
run without a staging environment; a staging environment adds a deployed copy to
run it against (see the end of this file).

## What it replays

| Set | Client | Headers | Source of the requests |
| --- | --- | --- | --- |
| `flutter-1.2.0` | Flutter 1.2.0 (the release in the App Store) | none (only `accept`, `content-type`, `authorization`) | Flutter `elevenward_api.dart` and `api_models.dart` at the 1.2.0 commit |
| `flutter-1.2.1` | Flutter 1.2.1 | `x-elevenward-client` and `x-elevenward-save-capabilities` (rules 2026.1-2026.5, schema 1-14) | Flutter `elevenward_api.dart`, `client_version_gate.dart` and `save_compatibility.dart` |
| `unity-2.0` | Unity 2.0 | both headers, rules up to 2026.7 and the `franchise` key | **Provisional**: built from this repository's contract docs and real Unity core output (`test/fixtures`). Covers careers and Franchise saves, the session lifecycle (issue, refresh, install binding, reinstall, sign-out, provider switch), the consent replay after the Flutter migration, the Hall of Fame transport and `franchise.2026.5`. Replace with a recording from the Unity services harness when it exists. |
| `mixed` | one account used from Flutter 1.2.0, Flutter 1.2.1 and Unity 2.0 | per step | the save-capability refusal contract (`docs/ELEVENWARD_CLIENT_COMPATIBILITY.md`), and a Flutter 1.2.0 session adopted and bound by Unity (`docs/ELEVENWARD_SESSIONS.md`) |
| `origins` | any client | none | both API hostnames serve the API; each manifest names content on the hostname asked through (clients require same-origin content) |
| `setup` | staff | break-glass key | publishes the launch content release so clients have a manifest |

The two Flutter sets cover every request the shipped 1.x API client can send
(`ElevenwardApi`, the same endpoint set at 1.2.0 and 1.2.1): guest content and
feedback; Apple and Google sign-in, account, username, leaderboard and friend
sharing, sign-out; slot list, sync, conflict resolve and slot delete; career
archives; leaderboard submission and both board reads; friends, invites,
requests, block, unblock, remove and username reports; the weekly challenge
(enrol, and a submission, which fails closed with `challenge_verifier_unavailable`
because the suite runs no Dart replay engine: `scripts/verifyWeeklyChallenge.js`
covers real replays in CI); consent and analytics events; in-app deletion, the web
deletion code and its confirmation (the web page's request). Unit tests require
coverage of every shipped endpoint and a successful retired-career archive and
restore in both Flutter sets. The archive lifecycle also checks an idempotent
retry, deletion and an empty list after deletion.

Career snapshots in the Flutter transcripts come from the 1.2.0 Dart core.
The regular snapshots and the retired career are separately pinned by SHA-256
in `test/contracts/fixtures`. The retired fixture uses the simulator and career
engine through a full 16-season career and records its retirement legacy score.
The Unity careers and Franchise saves come from the C# core fixtures already
pinned in `test/fixtures`.

Each transcript is a list of steps: which client sends it, method, path, optional
`host`, bearer token, body, the expected status, a body matcher and captures for
later steps. Matchers are subsets for objects and exact for arrays, plus `$type`,
`$match`, `$in`, `$absent`, `$length`, `$contains`, `$each` and `$not`. A step
references a fixture with `{"$fixture": "file#name"}` and a captured or run value
with `${name}` (`${now}` is the transcript's start time, for client clock stamps).
Each transcript signs in to its own fresh accounts. Content objects are kept in
memory for the run; nothing is written to disk.

## Running it

```bash
# A disposable, migrated, loopback PostgreSQL for the build under test:
DATABASE_URL=$URL node scripts/migrate.js
TASK_TEST_DATABASE_URL=$URL node scripts/contractSuite.js
# Another checkout (for example the commit now in production), with its own migrations applied:
TASK_TEST_DATABASE_URL=$URL node scripts/contractSuite.js --app /path/to/that/checkout
```

`npm test` checks the matcher, every transcript's references and variables, the
fixture pins and the client headers; with `TASK_TEST_DATABASE_URL` it also replays
the transcripts. CI replays them against the production Linux image.

## Rules for changing it

- A transcript records what a shipped client sends and needs. Never edit a
  `flutter-1.2.0` or `flutter-1.2.1` expectation to make a backend change pass: a
  failure means installed apps would break. Add a new transcript for new behaviour.
- When a new client version ships, add a set for it (copy the headers from its
  source, cite the commit) and keep the old sets.
- Replace the provisional Unity set with recorded requests from the Unity client,
  keeping the same scenarios.

## A staging environment

The suite proves contracts against a build before deploy. It does not prove the
deployed configuration (custom domains, certificates, environment variables,
object storage, provider credentials). A staging environment closes that gap: a
second API service and database with the same image, its own secrets and test
provider configuration, migrated by the same release command. Before every
production promotion the suite runs against that image (it runs the build
in-process, because sign-in uses a test identity provider), and
`scripts/elevenwardMonitorProbe.js` plus `scripts/checkElevenwardIsolation.js` run
against the deployed staging service. Creating it is an account and cost decision
for the owner.
