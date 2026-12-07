# Elevenward client compatibility

Flutter 1.x and Unity 2.x devices can share one account. The server makes sure a
client never downloads, continues or overwrites a career saved under rules or a
schema it cannot execute, and that public boards stay simulation-only.

## Career identifiers

Career IDs are canonical UUIDs everywhere a career ID appears (sync snapshots,
archives, board submissions and the `careerId` board query), exactly as before:
`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`, any
case, stored lowercase in `uuid` columns. Flutter generates UUIDv4 IDs; Unity
generates UUIDv4 IDs for new careers and re-identifies careers saved by earlier
Unity builds (`"career-" + seed.ToString("x")`) on the device, once, before any
upload. The `career-<hex>` format is refused: it repeats the career's seed, and
public boards return career IDs. Flutter snapshots carry the ID in `id`, the Unity
core in `careerId`; either is read.

Both Unity forms are handled end to end. New careers (Unity `CareerFlow.Create`
since `b331204`: `CareerIds.NewUuidV4()`, seed `CareerIds.UuidSeed(id)`) and
re-identified ones (`CareerSaveStore.ReIdentifyLegacyCareers`: only `careerId`
changes, the seed and everything scored stay) are accepted on sync, conflict
resolution, archives and private scoring. A refusal caused by a `career-<hex>` ID
(`"career-"` plus 1-16 lowercase hex digits, the C# `CareerIds.IsLegacyUnityId`
form) keeps its status and `error` and adds `"reason": "career_id_requires_reid"`:
400 on `PUT /career-slots/:i/sync`, `POST /leaderboards/submissions`,
`GET /leaderboards?careerId=` and `DELETE /career-archives/:careerId`; 422 on
`POST /career-archives` and a resolve-local snapshot. The client then runs the
re-identification and retries. The reason means re-identification is needed, not
that the rest of the request is valid. Nothing reaches the database for such a
request. `test/fixtures/unity-career-ids.jsonl.gz` holds both forms as the real
Unity core wrote them (generator beside it); `test/elevenwardCareerIdForms.test.js`
and `scripts/verifyElevenwardUnityCareers.js` check them.

## Rules identifiers

Only `2026.1`–`2026.8` are accepted as Career rules IDs on sync, archives, board
submissions and board queries. Unknown labels receive a 400/422.
`2026.5`–`2026.8` use the role-specific legacy score. `2026.6`–`2026.8` may record played weeks (`metrics.mode` of
`whole` or `moments` on a match journal entry). Played weeks use reviewed
transport bounds (up to 99 goals, assists and counted role stats per match, one
clean sheet and one player-of-the-match award, scores up to 100 including a
shootout winner's extra goal, shot counts up to 999); simulated weeks keep the
simulation bounds. On `2026.7` and `2026.8` the `career.perks.v1` story flag must be a valid
policy-v1 value for the player's archetype and appearances.

## Ranked boards (simulation-only)

Careers on `2026.6`–`2026.8`, or any snapshot that records a played week, never
publish to a public board: not on sync, conflict resolution, direct submission or
re-enabling sharing. `POST /leaderboards/submissions` answers 422
`ranked_simulation_only`; `GET /leaderboards` for those rules returns an empty
board. Every board read (list, total, my rank, nearby) also excludes rows whose
owning career has moved to played-match rules. Private archives and friend
comparisons still score these careers.

## Request headers

```
x-elevenward-client: <flutter|unity>; version=<semver|unknown>; build=<int>; platform=<ios|android|...>
x-elevenward-save-capabilities: rules=<comma list or a..b range>; schema=<min>-<max>; franchise=<comma list or a..b range>
```

Unknown keys and unknown rules IDs are ignored. A request without the
capabilities header, or with an unreadable one, is treated as Flutter <= 1.2.0:
rules `2026.1`-`2026.5`, schema up to 14.

`franchise` lists the Franchise rules the client executes (`franchise.2026.1`-
`franchise.2026.5`, for example `franchise=franchise.2026.1..franchise.2026.5`).
It is independent of the Career keys; without it a client executes no Franchise
save, so every Franchise slot is withheld from it. Franchise storage, conflicts
and provenance are in `docs/ELEVENWARD_FRANCHISE_SYNC.md`.

## Save-capability gating

- `GET /career-slots` omits slots the client cannot execute and lists their
  indexes in `withheldSlots`.
- `GET /career-slots/:i/conflicts` omits conflicts with an unsupported side;
  `GET /career-archives` omits unsupported archives.
- `PUT /career-slots/:i/sync`, `DELETE /career-slots/:i` and conflict resolution
  on a slot (or pending conflict) holding an unsupported career answer
  `{"code":"slot_requires_newer_client"}` with no `conflict` object. The stored
  career is untouched and no conflict is created.
- `DELETE /career-archives/:careerId` for a stored archive the client cannot
  execute answers `{"code":"archive_requires_newer_client"}`; the archive stays.
- Writing an older-rules copy of the same career over its newer continuation (for
  example `2026.5` over `2026.6`), on sync or by resolving a conflict to the local
  copy, answers `409 {"code":"career_rules_downgrade"}`. A stale copy at an older
  revision still gets an ordinary conflict, where choosing the cloud career works.

Status codes for these refusals: clients that send the capabilities header get
`409`. Clients that send none (Flutter <= 1.2.0) get `412` with the same body,
because Flutter 1.2.0 treats every `409` from a slot write as a conflict and reads
`body.conflict`; `412` reaches its ordinary request-failure path instead. Either
way Flutter 1.2.0 stops that sync pass at the refused slot (it has no per-slot
error handling), so slots after it, cloud-only downloads and pending archive
uploads wait for a later pass; nothing is overwritten.

A sync that would save a career already stored in another slot of the account
answers `422 {"code":"career_in_other_slot"}` (before, a 500).

## Update notices

Optional settings, each with `_IOS`/`_ANDROID` overrides:
`ELEVENWARD_CLIENT_MINIMUM_VERSION`, `ELEVENWARD_CLIENT_LATEST_VERSION`,
`ELEVENWARD_CLIENT_UPDATE_NOTICE` (`off|available|required`). A client that
declares a version below the minimum gets `426 {"code":"client_update_required"}`
on online endpoints (career slots, archives, boards, reports, friends, challenges
and account changes), never on account deletion, sign-out or feedback. Clients
that send no header, or report `version=unknown`, are never forced; they are
protected by withholding instead. Responses to versioned clients carry
`x-elevenward-update`, `x-elevenward-latest-version` and
`x-elevenward-minimum-version` when configured.
