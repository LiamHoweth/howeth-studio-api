# Elevenward realtime relay

This Node 22 service provides a single Railway replica for matchmaking, match transport, and observed results. See [protocol 1](PROTOCOL.md) for the Unity client contract and [tools](tools/README.md) for local tests, network impairment and load bots.

## Verification

Run the relay suite with `npm ci`, `npm test`, and `npm audit --audit-level=high` from this directory. Build the image with this directory as the Docker context. Keep scope to `realtime/**` in Railway's relay watch paths.

## Runtime variables

| Name | Purpose |
| --- | --- |
| `ELEVENWARD_PVP_TICKET_PUBLIC_KEY` | Ed25519 public SPKI PEM from Railway variables. The API holds the matching signing key. |
| `ELEVENWARD_RELAY_SERVICE_TOKEN` | Railway-managed credential shared with the API; keep out of the client and logs. |
| `RELAY_RESUME_SECRET` | At least 32 bytes of high-entropy material shared by successive relay deployments in the same environment. |
| `ELEVENWARD_API_ORIGIN` | Origin of the API as HTTPS, or Railway private HTTP over its encrypted network. The relay adds the internal path. |
| `RELAY_REGION` | Region slug that the API maps to this relay's public WSS domain; also the JWT audience suffix. |
| `RELAY_TRUST_EDGE` | Set to `1` for the Railway TLS edge. This trusts its `X-Real-IP` and `X-Forwarded-Proto` headers. Serve public traffic through Railway's HTTPS edge. |
| `PORT` | Railway's injected listener port, 8080 locally by default. |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | Railway process drain allowance. The application starts final migration five seconds before that deadline, defaulting to 895 seconds when the variable is absent. |

The API owns `ELEVENWARD_PVP_MODE` and `ELEVENWARD_PVP_MAX_MATCHES`. The relay refreshes those controls every 30 seconds, blocks new assignments if its config read fails, and keeps established sessions running so their results can be submitted. Start with mode `off`.

`GET /healthz` returns protocol, draining state and aggregate match count. On SIGTERM the relay announces drain to queued clients, keeps live matches through the allowance, and offers remaining clients a resumption path with close code 1012. The relay's stdout carries event names and optional match IDs. The relay keeps a salted in-memory rate-limit key for one minute.
