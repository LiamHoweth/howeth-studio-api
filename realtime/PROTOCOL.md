# Elevenward relay protocol 1

The game client opens `wss://<relay-host>/v1/pvp` and sends one text `hello` as its first message. The client uses the relay URL from the HTTPS queue-ticket response. Authenticate in the frame, with no URL query. Maximum message size is 16,384 bytes. The edge terminates TLS. The match uses WebSocket ordering, binary little-endian game frames, and UTF-8 JSON for controls. Each control has a string `type`. Device hints are temporary and optional.

## Client controls

| Type | Fields and behavior |
| --- | --- |
| `hello` | `protocol: 1`, `ticket` (signed queue JWT), optional `compat`, optional `device`. Device fields are `performance` 0–3, `thermal` 0–3, `lowPower` boolean, `battery` 0–100, `charging` boolean, `rttMs` 0–5000. |
| `hello` | To resume, send `protocol: 1`, `resumeToken`, optional `ackSnapSeq` and `ackEventSeq`, and a new `resumeRequestId` UUID. Reuse this UUID if transport fails before receiving the rotated token. After receiving the new token, generate a new UUID for the next reconnect. |
| `loaded` | Broadcasts the client's readiness for a newly assigned match once normalized rules are verified and the scene is ready. |
| `queue.leave` | Leaves the queue, then closes the connection. |
| `leave` | Deliberately leaves an assigned match, causing a forfeit once live. |
| `bye.background` | Tells the relay to close the socket and start the disconnect grace period. |
| `ping` | `id`, unsigned 32-bit request identifier. |
| `emote` | `emote`, integer 0–5. Per-seat interval three seconds, up to ten per match. |
| `emote.mute` | `muted` boolean, applied for the current match. |

Send no other fields on client controls. Emote IDs in order are “Good game!”, “Nice goal!”, “Wow!”, “Unlucky!”, thumbs up, and “Rematch?”. Use localized client strings for all emotes and errors.

## Relay controls

| Type | Fields and behavior |
| --- | --- |
| `queue.joined` | `mode`, `region`. |
| `queue.cpu_offer` | At 30 seconds in a Quick or Ranked queue, offer a clearly labeled offline CPU match. |
| `queue.challenge_offer` | At 90 seconds in a Quick or Ranked queue, offer a friend challenge. |
| `queue.rejoin` | `reason: "no_start"`. The loaded participant needs a fresh HTTPS queue ticket. |
| `match.assigned` | `matchId`, local `seat`, `hostSeat`, `seed`, `onlineRules`, `rulesHash`, `resumeToken`, `opponentName`, `opponentKit`, `latencyDelayMs`. Seats are `home` or `away`, which map to team IDs 0 and 1 respectively. |
| `match.start` | `matchId`, `hostSeat`. Both seats have loaded and the API acknowledged the match start. |
| `peer.away` | `seat`, `graceMs`. Use host/guest-specific presentation. |
| `match.resumed` | `matchId`, local `seat`, `hostSeat`, `seed`, `onlineRules`, `rulesHash`, rotated `resumeToken`, and `status` of `starting` or `live`. Retain the match settings and scene. For `starting`, send `loaded` again. |
| `peer.resumed` | `seat`. |
| `match.ready` | `matchId`. Both seats are attached to the recovered live match. |
| `snapshot.request` | To host only. `afterEventSeq` is the guest's latest observed acknowledgement and `observerEventSeq` is the relay's canonical chain head. Replay needed events above the smaller of the two values in their original order and byte representation, then send a keyframe. |
| `match.end` | `matchId`, `homeScore`, `awayScore`, `eventHash`, `endReason`. Final rating and recorded forfeit score come from the API. |
| `pong` | `id`, `serverMs` timestamp. |
| `emote` | `seat`, `emote` integer. |
| `server.draining` / `relay.migrate` | `retryAfterMs`. The relay closes with 1012. Queued clients acquire a new queue ticket. Live seats reconnect with their resume tokens. |
| `error` | `code`, for example `invalid_ticket`, `ticket_replayed`, `resume_rejected`, `already_in_match`, `incompatible_build`, `pvp_unavailable`, `pvp_busy`, `superseded`, or `slow_down`. |

The relay sends generated names for both seats if either receives the under-13 policy. The client receives no account UUIDs or profile IDs in control JSON. The two seats keep their role across resume. They should open replacement sockets promptly after network handover or relay restart.

## Binary input (`0x10`, guest to host)

Fixed prefix of 20 bytes. Zero to four actions follow at 17 bytes each.

```text
u8 type | u16 inputSeq | u32 guestViewSimMs | u16 ackSnapSeq | u16 ackEventSeq
i16 moveX | i16 moveZ | u8 magnitude | u8 flags | u16 cameraYaw | u8 actionCount
```

Movement is world-space XZ times 32767. Input flags bits 0–2 are sprint, jockey and skill held. Camera yaw uses an unsigned turn. Action kinds 1–7 in order are Swipe, Tap, Skill, Switch, ShotFocusTarget, Dive, RestartReceiver.

```text
u16 actionSeq | u8 kind | i16 x,y,z | u8 aimSurface | u8 receiverActorId
u8 power | i8 curl | u8 loft | u8 skillMove | u16 durationMs
```

Aim position is in 1/512 m units. Receiver actor IDs are 0–21, or 255 for none. Up to four unacknowledged actions may be repeated.

## Binary snapshot (`0x20`, host to guest)

| Offset | Field |
| --- | --- |
| 0 | `u8 type` |
| 1 | `u8 flags`, bit 0 keyframe, bit 1 sim-slow |
| 2 | `u16 snapSeq` |
| 4 | `u32 simTimeMs` |
| 8 | `u32 hostSendMs`, monotonic host milliseconds |
| 12 | `u16 ackInputSeq` |
| 14 | `u8 phase`, Unity `MatchPhase` ordinal |
| 15 | `u8 period`, Unity `MatchPeriod` ordinal |
| 16 | `u32 periodElapsedMs` |
| 20 | `u16 stoppageDs` |
| 22–25 | `u8 scoreHome, scoreAway, controlledHome, controlledAway` |
| 26 | `i8 restartTeam` |
| 27 | `u8 ballOwner` |
| 28 | `u16 ballMotionRevision` |
| 30 | `u16 lastEventSeq` |
| 32 | `u32 presentMask`, bits 0–21 |
| 36 | Four reserved zero bytes. The listed specification fields occupy 36 bytes and the fixed header occupies 40. |
| 40 | 15-byte ball record. `i16 x,y,z` in 1/512 m, `i16 vx,vy,vz` in cm/s, `i8 spinX,spinY,spinZ`. |
| 55 | Identically sized actor records in ascending set-bit order. |

Each actor starts with `i16 x,z` in 1/512 m, `u8 y` in cm, `u16 yaw`, `i8 vx,vz` in tenths of m/s, then three pairs of `u8 stateIndex,normalizedTime`, followed by the compatible animator parameter bytes and bool bitfield. The relay infers actor record length from payload size and actor count. Scores range 0–40. The keyframe includes current pose records for all active actors. After backpressure drops a delta, the relay requests a keyframe and suppresses subsequent deltas until it forwards one.

## Binary events (`0x30`, host to guest)

Header is `u8 type | u16 eventSeq | u32 simTimeMs | u8 kind`. Sequence starts at 1 and increases without wrapping for the life of a match. Store each encoded event for replay. Protocol version 1 uses these bodies.

| ID | Name | Body |
| --- | --- | --- |
| 1 | Goal | `u8 team,scorer,assist` |
| 2 | Decision | `u8 call | i8 team | u8 actor,victim | i16 x,y,z | u8 severity,card`. Enum ordinals follow Unity's `RefereeDecision`. |
| 3 | Phase | `u8 from,to` |
| 4 | Restart | `u8 phase | i8 team | i16 x,y,z | u8 taker` |
| 5 | SentOff | `u8 actor` |
| 6 | Sub | `u8 off,on` |
| 7 | Kick | `u8 actor,kind`, using the Unity `KickKind` ordinal. |
| 8 | ShootoutKick | `u8 team,kickNumber,scored`, where scored is 0 or 1. |
| 9 | HalfTime | Empty. |
| 10 | FullTime | `u8 scoreHome,scoreAway,winner,reason`, where winner is 0 home, 1 away, 2 draw, and reason is the client match-completion enum. |
| 11 | ReplayWindow | `u32 startMs,endMs | u8 scorer` |

Actor sentinels use 255. Decision and Restart points use 1/512 m. The event-chain genesis is 32 zero bytes. For each accepted new event, compute SHA-256 over the previous 32 raw hash bytes followed by the entire unchanged binary event frame. Reports use lowercase hexadecimal. Resent frames do not advance the hash twice. When a restart requires adding goal, kick or full-time frames after the latest persisted checkpoint, the relay flags the loss of its original pose observation.

## Compatibility and operational boundaries

Both clients and the API compare the signed `1|simCompat|rulesHash|contentVersion|animTableHash` key. Only the game client can validate the current Unity codec and ordered animator parameters. Match-specific state stays on the host, while the database stores the relay's bounded event-chain checkpoint and resume epochs. Recovery asks the host for reliable event replay and a keyframe. The relay rejects stale writers after another session claims a seat.

The relay observes host-provided events and poses for plausibility. Host memory edits inside the checks' limits remain possible. The observer thresholds require clean Unity match recordings and device network validation before ranked play. This protocol defines the backend-facing v1 format ahead of client acceptance. Relay region does not change mid-match.
