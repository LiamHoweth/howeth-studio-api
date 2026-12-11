# Elevenward relay validation

Run from `realtime/` after `npm ci`.

```sh
npm test
node tools/bots.mjs
node --expose-gc tools/bots.mjs --matches 300 --duration-seconds 600
```

The bots start a loopback relay, an in-memory stand-in for the internal API, and two WebSocket clients per match. They use ephemeral signing keys, friend invites, protocol 1, 20 snapshots/s with a 1 Hz keyframe, and 30 input frames/s. The tool measures relay forwarding from WebSocket message receipt through enqueue of the same frame. It separately measures loopback latency from bot send to bot receive, which includes bot scheduling and socket I/O. It also records dropped frames, event loop delay, RSS, heap samples and final reports. The stand-in doesn't exercise PostgreSQL, Railway's edge, or Unity's gameplay.

Add `--profile good-wifi`, `busy-4g`, `train`, or `far-region` to run the synthetic traffic through the TCP proxy. The `handover` and `school-wifi` profiles are useful with reconnecting or negative-test clients. Run the proxy on its own to attach two Unity clients to a development relay.

```sh
node tools/netem-proxy.mjs --profile busy-4g --port 8091 --target-port 8090
```

The proxy binds only to `127.0.0.1`. Delays are applied in both directions. It models packet loss as retransmission stalls while preserving stream bytes and ordering. `train` stalls I/O for two seconds every minute, `handover` resets each connection at 90 seconds, and `school-wifi` returns HTTP 403 for a plaintext handshake. For `drain`, use the transparent proxy and send SIGTERM to the development relay. OS-level packet effects, WSS edge behavior, NAT64, and cellular handover need separate tests.
