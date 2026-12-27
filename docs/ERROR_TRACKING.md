# Error tracking and debugging

Open [Errors](http://127.0.0.1:5173/errors) after signing in to the [local stack](LOCAL_RUN.md). Select a group, then select a recent occurrence to see its message, stack frames, release and linked requests. Pick a bar to inspect the count for a time interval. The page refreshes every 15 seconds.

## Try the local demo

Run this command from the repository root after starting the stack.

```powershell
node --env-file=.env.pwlocal scripts/verify-local.mjs --errors
```

The check sends one successful request and two simulated PostgreSQL timeouts with a shared request ID. It checks that the two errors form one group, affect one known user and link to all three requests. It prints the ID for the **Correlation ID** filter. The events remain visible in the local dashboard and affect local request and error statistics. Repeating the check adds another set.

The [demo error endpoint](http://127.0.0.1:3002/api/demo/diagnostic-error) intentionally returns HTTP 500. It is enabled only by the local Compose setting `PW_LOCAL_ONLY=1`. It simulates a failure without taking a database offline.

## Connect an Express application

Use the [demo middleware](../demo/code_architecture/monitoring.js) with Axios, or copy the self-contained example on the dashboard welcome page. Keep the API key server-side in `PULSEWATCH_API_KEY`. Set `PULSEWATCH_URL`, `PULSEWATCH_SERVICE_NAME`, `PULSEWATCH_RELEASE` and `PULSEWATCH_VERSION` in the monitored application.

```js
const monitor = require('./monitoring');
app.use(monitor({ ignore: ['/api/health', '/api/hit'] }));
// Register application routes and forward failures with next(error).
app.use(monitor.captureError);
// Register the application's final Express error handler here.
```

Use an opaque `req.user.id` to count distinct affected users. Propagate the same `X-Correlation-ID` or `X-Request-ID` between services to link their requests. The middleware supplies a random fallback and returns `X-Correlation-ID`. The demo captures a scrubbed exception summary. The welcome-page example uses an optional `err.publicMessage` for text explicitly approved by the application.

## Send a hit directly

Post JSON to `/api/hit` with the ingest key in the `x-api-key` header. A successful enqueue returns HTTP 202 with an event ID and a correlation ID. Each POST creates a new event. Redelivery of that event by the queue uses the existing event ID.

```json
{
  "serviceName": "orders",
  "endpoint": "/orders/42",
  "method": "GET",
  "statusCode": 500,
  "latencyMs": 105,
  "correlationId": "req-009",
  "release": "blue",
  "version": "1.5.0",
  "userId": "customer-17",
  "error": {
    "name": "DatabaseTimeoutError",
    "message": "Order lookup timed out",
    "code": "57014",
    "stack": "at getOrder (orders.js:72:9)"
  }
}
```

- An explicit `error` object records a handled exception even on a successful response. Existing HTTP metrics still use the response status. Without an exception, HTTP 400 through 599 generate HTTP error groups.
- The ingest service reads the body correlation ID first, then the two headers, then falls back to the event ID. Use short non-secret identifiers. Tags support up to 100 letters, digits, dots, underscores, colons, plus signs and hyphens, starting with a letter or digit.
- Before publishing to RabbitMQ, the collector removes endpoint queries and fragments, scrubs common credentials, email addresses and SQL, and reduces stack traces to up to 24 Node/V8 frames with file basenames. It hashes the user ID with the client ID for counting and omits the hash from the errors API. Redaction is pattern-based. Avoid sending sensitive messages, personal identifiers, secrets, raw SQL or request bodies. The collector receives supplied fields before it can sanitize them.
- The worker stores diagnostics on the original MongoDB hit. Existing hits have no backfilled exceptions. Raw hits expire under the existing 30-day retention policy. Assignment and status are stored separately and persist until changed.

## Interpret the data

Groups use the client, service, HTTP method, normalized route, status, category, exception identity and top frame. Without a frame, the normalized message contributes to the group. Line shifts and deployment tags do not split a group. Numeric, UUID and MongoDB ObjectId path segments group as `:id`. Long numeric and identifier segments may also appear as `:id` in endpoint metrics. Review exact endpoint alert rules that include dynamic IDs.

Database labels use exception names, codes and message patterns for PostgreSQL, MongoDB, MySQL, Redis and generic database failures. Treat them as diagnostic clues. An HTTP 500 by itself does not identify the database.

Counts, first and last occurrence, 24 frequency buckets and release totals reflect the filtered window. Anonymous events count toward occurrences only. Related requests include successes and span the client's retained history. A shared ID links requests but does not establish causality.

## Authenticated API

Use a dashboard session with analytics access. Super administrators must select an active client using `clientId`. Client users are restricted to their own client.

| Method and route | Result |
| --- | --- |
| GET `/api/errors` | Latest groups, 25 per page, and available team members |
| GET `/api/errors/:groupId` | Latest 30 occurrences, 24 time buckets and top 20 release/version pairs |
| GET `/api/errors/requests/:correlationId` | First 100 related requests in chronological order |
| PATCH `/api/errors/:groupId` | Administrators can set `status` or `assigneeId` or both |

List and detail accept `range` of `1h`, `24h` (default), `7d` or `30d`, plus exact `category`, `serviceName`, `release`, `version` and `correlationId` filters. List pagination starts at `page=1`. Categories are `Database`, `Exception`, `Client HTTP` and `Server HTTP`.

Assign an active, approved team member with analytics access. Pass `null` to clear the assignment. Status is manually set to `open`, `investigating` or `resolved`. A further occurrence retains the chosen status. A viewer can inspect assigned errors but cannot change them.
