# Elevenward operations: readiness, monitoring and API origins

## Readiness probe

`GET /v1/elevenward/health` is a readiness probe for the Elevenward namespace. The
root `/health` (used by the deploy platform's own health check) is unchanged and
still pings only the database, so a content-store outage can't block a deploy.

| Check | `ok` means | Failure values |
| --- | --- | --- |
| `database` | `SELECT` on the `elevenward` schema works | `unavailable`, `timeout` |
| `migrations` | every `migrations/*.sql` file shipped in this image is recorded in `schema_migrations` | `behind`, `unknown`, `timeout` |
| `replay` | `ELEVENWARD_REPLAY_EXECUTABLE` exists and is executable (not run) | `missing`, `timeout` |
| `contentStorage` | a `HEAD` of the published content object (or the bucket when nothing is published) succeeds | `unreachable`, `unknown`, `timeout` |
| `providers` | Apple and Google sign-in, the RevenueCat webhook secret and the content signing key are all configured | `incomplete` |

HTTP 200 with `"status":"ready"` when every check passes, otherwise 503 with
`"status":"not_ready"` and the failing check names in `failing`. With
`NODE_ENV=production` (the Dockerfile sets it), `not_configured` is a failure for
every check. Outside production, unconfigured replay, content, migration records
or providers are reported but don't fail readiness. A configured dependency that
is broken always fails.

The public body also carries `build.commit` (from `ELEVENWARD_BUILD_SHA`, else the
platform's `RAILWAY_GIT_COMMIT_SHA`; only a 7–40 character hex value is shown) and
`migrations` (`expected`, `applied`, `latest`, `current`). Results are cached for
15 seconds and each dependency check is limited to 3 seconds, so the public probe
can't be used to amplify database or storage calls.

The body never contains configuration values, hostnames, driver or storage error
messages, or secrets. Tests assert this for every configured secret.

### Monitor detail

A request with `Authorization: Bearer $ELEVENWARD_MONITOR_TOKEN` (at least 32
characters; give it to the monitor only) or staff credentials also receives:

- `providers`: presence booleans, including the optional RevenueCat deletion key
  and alert webhook. Never the values.
- `traffic`: per-process counts over the last 15 minutes: `requests`,
  `serverErrors` (5xx), `authFailures` (401 from provider sign-in),
  `syncConflicts` (409 on slots and conflicts) and `clientRefusals` (412/426).
  Counters reset on restart and count one instance.
- `alerts.byCode`: alert lines raised in the last 15 minutes, by code
  (`revenuecat_webhook_failure`, `provider_revocation_failing`,
  `provider_revocation_abandoned`, `provider_revocation_worker_error`,
  `retention_purge_failed`).
- `uptimeSec`.

## External monitor

`scripts/elevenwardMonitorProbe.js` probes every configured origin:

1. `GET /v1/elevenward/health` (with the monitor token when configured): must be
   200 and `ready`, faster than the latency threshold, with 5xx, sign-in failure
   and conflict counts under their thresholds and no server alert codes.
2. `GET /v1/elevenward/content/manifest`: must be 200 and its asset URL must be on
   the origin that was probed, because clients reject content from another origin.
3. Every origin must report the same build commit.

A failing origin is retried once after 20 seconds. The script prints one line per
origin (origin, latency, short build ID, reason codes), which is safe for public CI
logs, exits 1 on any failure, and posts one summary line to
`ELEVENWARD_MONITOR_ALERT_WEBHOOK` (Slack-compatible, https only) when set.

`.github/workflows/elevenward-monitor.yml` runs it every 10 minutes from the
default branch. It does nothing until these are set in the repository settings:

| Name | Kind | Value |
| --- | --- | --- |
| `ELEVENWARD_MONITOR_ORIGINS` | variable | comma-separated https API origins, every hostname that shipped clients use |
| `ELEVENWARD_MONITOR_TOKEN` | secret | same value as the API's `ELEVENWARD_MONITOR_TOKEN` (optional; enables 5xx/alert checks) |
| `ELEVENWARD_MONITOR_ALERT_WEBHOOK` | secret | incoming-webhook URL for alerts (optional; failed runs also notify by email) |
| `ELEVENWARD_MONITOR_CHECK_CONTENT` | variable | `false` only while no content release is published |
| `ELEVENWARD_MONITOR_MAX_LATENCY_MS` | variable | optional, default 2500 |

Scheduled workflows are best-effort (runs can be delayed) and are paused after 60
days without repository activity, so pair this with an always-on uptime service
that keyword-checks `"status":"ready"` on the same URLs.

## API origins

Shipped clients compile in one API origin and require the content asset URL to
share it. Set `ELEVENWARD_API_ORIGINS` to every https origin that serves this API,
for example `https://api.<legacy-domain>,https://api.<current-domain>`. Public
content manifests requested through one listed origin then name the asset on that
origin. The signature and checksum cover the bundle bytes, not the URL, and the
object route serves the same bytes on every origin. Unlisted hosts and unlisted
asset origins are left unchanged, so a forged `Host` header can't redirect a
client. Leaving the variable unset changes nothing. Staff listings keep the stored
URL. Manifest responses send `Vary: Host`.

Never retire an API hostname while any shipped client still uses it.
