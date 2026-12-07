# Elevenward PvP HTTP contract

The API uses the existing Elevenward account session. The relay runs protocol 1
over `wss://<relay-host>/v1/pvp`. PvP availability starts at `off` and requires
an active UTC season with rules shared by the client, plus a healthy configured
relay. An active season includes its start instant and runs up to its end instant.

## Player requests

Use HTTPS with base path `/v1/elevenward/pvp` and the normal account bearer token.
Use `Content-Type: application/json` for request bodies. PvP JSON is limited to
16 KiB and validation rejects unrecognized properties, including nested fields.
An invalid body usually returns `400 invalid_pvp_request`. An oversized body
returns `413 pvp_payload_too_large`. Authenticated responses are non-cacheable.

Reuse the existing Unity `ApiClientIdentity` header for build checks. For example:

```http
x-elevenward-client: unity; version=1.0.0; build=12; platform=ios
```

The configured minimum is an integer. A missing header is treated as build zero.
A build below the minimum or a malformed header returns `426 update_required`
with `minBuild` on build-gated routes. Per-account limits apply after account
authentication and are independent of the shared API's IP limit. A limit
response is `429 rate_limited` with `retryInMs`.
Each 15-minute window permits 30 ticket requests, 20 invitation mutations,
10 match-result submissions, and 10 combined block and report mutations.
The counters live in the API instance, matching the current single-replica
deployment. The database enforces account and match invariants across replicas.

| Method and path | Input | Success |
| --- | --- | --- |
| `GET /status` | Build header | `200` with `mode`, `protocol`, `minBuild`, `regions`, `ageBand`, `pvpAllowed`, `cooldownUntil`, `season`, `tier`, `activeMatchId` |
| `PUT /profile` | `{ageBand}` | `200 {pvpAllowed}` |
| `POST /queue-tickets` | `{mode, compat, regionRtts, inviteId?}`, build header | `200 {ticket, relayUrl, region, expiresInMs}` |
| `POST /invites` | `{friendProfileId}`, build header | `201 {inviteId, expiresInMs}` |
| `GET /invites` | — | `200 {invites}` |
| `POST /invites/:id/respond` | `{accept: boolean}` | `200 {inviteStatus}` |
| `DELETE /invites/:id` | Outgoing invite ID | `204` |
| `POST /matches/:id/reports` | Client report and `Idempotency-Key` | `202` |
| `GET /matches/:id` | Own match ID | `200` with the match object |
| `GET /history?limit=20` | Optional limit from 1 to 100, default 20 | `200 {matches}` |
| `POST /reports` | `{matchId, reason}` | `201 {reportId}` |
| `POST /blocks` | `{matchId}` | `204` |

### Profile, availability and pairing

- Status `mode` is `off`, `friends`, `quick`, or `ranked`. Queue `mode` is
  `friendly`, `quick`, or `ranked`. Each enabled mode includes the preceding
  modes. Ranked also requires the separate operator approval switch.
- A known age band is `under13`, `13to17`, or `18plus`. `unknown` is ineligible.
  All PvP names are generated. The age band on the status response belongs to the
  caller. No date of birth or custom display text is accepted.
- Each status region is `{id, relayUrl, healthUrl}`. Probe the health URLs
  before requesting a ticket. Send integer round-trip times in milliseconds as
  an object keyed by region ID, for example `{"sfo": 44}`. Supply 1–8 entries
  in the range 0–10000 ms. The API prefers the eligible healthy region with the
  lowest reported time. It returns `503 pvp_busy` at configured capacity and
  `503 pvp_unavailable` when play or a matching relay is unavailable.
- Compatibility is the literal string
  `1|simCompat|rulesHash|contentVersion|animTableHash`. Both hashes use 64
  lowercase hex characters. Simulation compatibility and content version use
  1–64 ASCII letters, digits, dots, underscores, or hyphens. A rules-hash
  mismatch returns `426 update_required`. Both Unity builds must compute and
  check the same pinned hash and use the same animation mapping.
- A season is `{id, startsAt, endsAt, rulesHash}` or null. Dates are ISO 8601
  UTC. `cooldownUntil`, `activeMatchId`, and `tier` may be null. Eligibility
  can be true while availability is off. Active matches return
  `409 already_in_match` with the caller's `matchId`. Resume also requires the
  locally held relay credential. Other ticket denials include
  `403 not_eligible` with `reason` of `age_band` or `sanction`, and
  `429 cooldown` with `retryInMs`.
- The ticket expires after 120 seconds. Pass it as the first WSS message in
  `{"type":"hello","protocol":1,"ticket":"…"}`. Keep tickets, session tokens,
  resume credentials, and payloads out of logs, links, and URLs.

### Friends, reporting, and results

- `friendProfileId` is the public UUID of an accepted, unblocked friend.
  Invitations last five minutes and are single-match. Each listed invitation
  contains `inviteId`, `status`, `direction` (`incoming` or `outgoing`),
  `friendProfileId`, nullable `friendName`, and `expiresInMs`. For
  `friendly`, both players request a ticket with the same accepted invite
  UUID. Omit `inviteId` in quick and ranked requests.
- Client reports require `seat` (`home` or `away`), `homeScore` and
  `awayScore` (integers 0–40), `eventHash` (64 lowercase hex characters), and
  `endReason` (`fulltime`, `forfeit_home`, `forfeit_away`, `abandoned`,
  `relay_lost`, or `no_start`). Store the body durably before attempting the
  first upload. Send the same body and the same
  `Idempotency-Key: <lowercase-match-uuid>:<seat>` for every retry. A changed
  report for the same seat returns `409 idempotency_conflict`.
- Optional `connectionLog` is a nondecreasing array of up to 32
  `{kind, atMs}` entries, with relative milliseconds from match creation
  (0–7200000). Kinds are `connected`, `away`, `resumed`, `timeout`,
  `left`, `loaded`, and `afk`. Optional `deviceSummary` contains any of
  `build` (nonnegative integer), `performance` (0–3), `thermal` (0–3),
  and `lowPower` (Boolean). Keep device identifiers, model strings, and
  network addresses out of reports.
- Match object keys are `matchId`, `mode`, `status`, `seat`,
  `opponentName`, `homeScore`, `awayScore`, `outcome`, `endReason`,
  `ratingChange`, `createdAt`, and `endedAt`. Result fields can be null
  while status is `starting` or `live`. Terminal statuses are `finalized`
  and `void`. `ratingChange`, when present, contains the caller's ranked
  `before` and `after` tiers. Display a pending result if it is still
  unresolved after ten seconds of polling. A later status request can recover
  the outcome.
- Player report reasons are `offensive_name`, `cheating`, `unsporting`,
  and `other`. Block and report resolve the opponent from the caller's match
  membership. The public match result contains the opponent's generated name
  or the deleted-player placeholder.

Unity already sends the build header. The PvP client still needs a narrowly
scoped way to attach the report idempotency header and construct the bounded
history query through `ServiceApi`. It also needs the actual season compatibility
values, WSS session messages, and durable retry storage. No Unity code ships with
this API change.

## Relay requests

Base path `/internal/elevenward/pvp`, with the shared relay service bearer token.
This credential is separate from player sessions and staff credentials. The
relay uses HTTPS or Railway's configured private origin. The API accepts
IPv4 and IPv6 connections through its dual-stack listener.

| Method and path | Input | Success |
| --- | --- | --- |
| `GET /relay-config?region=<id>` | Configured region ID | `200 {mode,maxMatches,season,rulesHash,activeMatches,minBuild}` |
| `POST /matches` | `{a:{pid,jti}, b:{pid,jti}, hostPid, requestId, mode, region, compat, inviteId?}` | `201` with relay match state, `200` for an exact retry |
| `GET /matches/:id/relay-state` | Match UUID | `200` with recoverable relay match state |
| `POST /matches/:id/started` | `{hostSeat, homeEpoch, awayEpoch}` | `204` |
| `POST /matches/:id/checkpoint` | `{eventSeq,eventHash,homeScore,awayScore,simTimeMs,integrityFlags,fullTime?,homeEpoch,awayEpoch}` | `204` |
| `POST /matches/:id/relay-resume` | `{seat,pid,epoch,requestId}` | `200 {epoch}` with the new epoch |
| `POST /matches/:id/relay-report` | Relay report and both epoch fields | `202` |

- Ticket claims follow `elevenward-api` issuer, region-scoped
  `elevenward-rt:<region>` audience, and Ed25519 JWS signing. The JWT has
  `pid`, `dn`, `generated`, `generatedOnly`, `kit`, `mmr`, `mode`,
  `compat`, `blk`, `recent`, `flagged`, `jti`, `iat`, and `exp`.
  Friendly tickets include `inv`. `blk` and `recent` are arrays of the
  first 32 lowercase hex characters of SHA-256 of the exact lowercase public
  UUID. The limits are 200 block hashes and 3 recent-opponent hashes.
- Relay match state includes `matchId`, `mode`, `region`, `compat`,
  `seed`, `onlineRules`, `rulesHash`, `homePid`, `awayPid`,
  `hostPid`, `hostSeat`, `homeEpoch`, `awayEpoch`, `createdAt`,
  `startedAt`, `inviteId`, and `checkpoint`. Create responses use
  `matchStatus` and recovery uses `status`. Counters start at zero.
  Use the same request UUID for retries of a pair creation or resume operation.
- Checkpoints preserve the forwarded event chain and observer state across
  relay restarts. The relay computes SHA-256 over the prior 32 digest bytes
  followed by the exact binary event frame, starting from 32 zero bytes.
  The API fences checkpoint, start, and report writes using each seat's
  current epoch and returns `409 relay_epoch_conflict` for a stale writer.
- Relay reports use the client report score, hash, and end-reason fields,
  with `connectionLog: {home: [...], away: [...]}` and
  `integrityFlags: [...]`. Omit the client-only `seat` and
  `deviceSummary`. Optionally supply `leaveKind` (`left`, `timeout`, or
  `afk`) for forfeits, or `unloadedSeat` for `no_start`. The observer
  flags accepted by the API are listed in `src/elevenwardPvpValidation.js`.
- Disabling matchmaking stops new pair creation. Authorized relays can still
  recover, checkpoint, and finalize already-created matches. Existing client
  result and safety uploads also remain available.

## Staff HTTP routes

Use the existing staff authentication under `/v1/elevenward/admin/pvp`.
Requests are audited under resource type `pvp` with a hashed staff actor.

| Method and path | Input | Success |
| --- | --- | --- |
| `GET /overview` | — | `200 {activeMatches,openReports,flaggedMatches}` |
| `GET /reports` | `status=open|actioned|dismissed` and optional `limit=1..100` | `200 {reports}` |
| `POST /sanctions` | `{reportedProfileId,kind,reason,expiresInMs?}` | `201 {sanctionId}` |

Sanction kinds are `ranked_ban`, `online_ban`, and `name_reset`. Staff
reason codes include the player report reasons plus `repeat_leaves` and
`policy_violation`. Expiry is optional, with a maximum of 365 days when set.
