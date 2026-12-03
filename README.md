# compose-chat

A team chat backend made of several services in different languages, run together with
`docker compose`. Users register, join channels and talk over WebSockets. Messages are
moderated, fanned out to every connected client across gateway instances, persisted
asynchronously and served back with cursor pagination and full-text search.

| service      | language / stack                   | job                                                         | host port |
|--------------|------------------------------------|-------------------------------------------------------------|-----------|
| `web`        | Vite + React, served by nginx      | browser client; nginx also reverse-proxies `/api` and `/ws` | 9200      |
| `gateway`    | TypeScript, Node 26, Fastify + ws  | REST + WebSocket API, JWT auth, channels, fan-out, presence | 9201      |
| `history`    | Go 1.27, pgx, go-redis             | consumes the message stream into Postgres, serves history   | 9202      |
| `moderation` | Python 3.13, FastAPI, uv           | rule-based classification (profanity, spam, links, regex)   | 9203      |
| `postgres`   | Postgres 18                        | users, channels, memberships, messages, reactions           | 5437      |
| `redis`      | Redis 8                            | message stream, pub/sub fan-out, presence, rate limits      | 6381      |
| `migrations` | golang-migrate (one-shot job)      | applies `db/migrations` before the services start           | –         |

## Architecture

```
 browser ──► nginx (web) ──/api, /ws──► gateway ──► moderation   (POST /v1/classify, sync)
                                         │  │
                     users, channels ◄───┘  ├──► Redis stream chat:messages ──► history ──► Postgres
                     (Postgres)             ├──► Redis pub/sub chat:events ──► every gateway instance
                                            └──► history HTTP API (reads, edits, deletes, reactions, search)
```

Sending a message (`message.send` over the WebSocket or `POST /api/channels/:id/messages`):

1. The gateway checks channel membership and the per-user rate limit (Redis fixed window).
2. It asks moderation for a verdict: `allow`, `mask` (profanity replaced with `d***`),
   `flag` (delivered but marked) or `block` (rejected back to the sender with reasons, never
   stored or delivered). If moderation is down the gateway fails closed by default
   (`MODERATION_FAIL_MODE=closed`).
3. The gateway gives the message an id and timestamp, appends it to the `chat:messages`
   Redis stream and publishes `message.new` on `chat:events`. Every gateway instance is
   subscribed and delivers it to its local sockets in that channel.
4. `history` reads the stream with a consumer group, inserts idempotently and only then
   acknowledges. It reclaims entries left pending by crashed consumers. Entries that keep
   failing or can never succeed (bad payload, unknown channel) go to `chat:messages:dead`.

Reads go through the gateway, which checks membership and then calls history.
Pagination uses opaque `(created_at, id)` keyset cursors (`before`, `after`, `afterId`).
Search is Postgres full-text (`websearch_to_tsquery` over a generated `tsvector` column),
limited to the channels the caller belongs to. Deletes are soft: the message stays as a
tombstone, and its body, edit history and reactions are wiped.

Real-time features in the gateway:

- **Presence**: each user has a Redis sorted set of connection ids scored by expiry and kept
  alive by heartbeats, so a crashed gateway's connections age out. Peers get `presence`
  events when a user's first connection opens or their last one closes.
- **Typing**: `typing` frames are throttled per user and channel, and are not sent back to
  the user who is typing.
- **Reconnect**: the client sends `sync` with the last message id it saw per channel and
  gets a `backfill` with what it missed. The web client does this with jittered
  exponential backoff.
- **Back-pressure**: frames from one connection are handled in order. A connection that
  floods frames is closed (4408). A client that stops reading is dropped (1013). A user
  can hold at most `MAX_CONNECTIONS_PER_USER` sockets per instance (4429).

Service-to-service calls (gateway to history and to moderation) carry `INTERNAL_TOKEN` as a
bearer token.

### Repository layout

```
db/migrations/          SQL migrations (up + down), applied by the compose `migrations` job
services/gateway/       src/{auth,clients,realtime,repos,routes,services}, test/{unit,integration}
services/history/       cmd/history, internal/{api,config,cursor,model,store,stream,testdb}
services/moderation/    src/moderation/{checks,...}, tests/, rules.toml (default rule set)
services/web/           src/{components,...}, nginx.conf
e2e/                    vitest suite against the running stack (through nginx on :9200)
docker-compose.yml      the full stack; docker-compose.dev.yml adds hot reload
Makefile                the commands CI runs
```

### WebSocket protocol (summary)

Connect to `/ws?token=<jwt>`. Client frames: `message.send {channelId, body, clientMsgId}`,
`typing {channelId}`, `sync {channels: [{channelId, lastMessageId?}]}`, `ping`.
Server events: `hello`, `message.new`, `message.ack`, `message.rejected` (codes `blocked`,
`rate_limited`, `not_member`, `invalid`, `upstream_unavailable`), `message.updated`,
`message.deleted`, `reaction.updated`, `typing`, `presence`, `channel.joined`,
`channel.left`, `channel.updated`, `member.joined`, `member.left`, `backfill`, `error`,
`pong`. The types are defined in `services/gateway/src/protocol.ts`.

## Development

### Prerequisites

- Node 26 (`.nvmrc` in each TS project) and pnpm 12.21 (pinned via `packageManager`)
- Go 1.27.4 (pinned in `services/history/go.mod`)
- uv 0.13+ (Python 3.13 is pinned in `services/moderation/.python-version`; uv installs it)
- Docker with Compose v2 (for integration tests, e2e and image builds)

### Commands

Run everything from the repository root. CI uses these same commands.

| step | command | external services |
|------|---------|-------------------|
| setup | `make setup` | none (network access to npm, Go proxy, PyPI) |
| lint | `make lint` | none |
| format check | `make fmt-check` | none |
| typecheck | `make typecheck` | none |
| unit tests | `make test` | none |
| start Postgres + Redis + migrations | `make deps-up` | Docker |
| integration tests | `make test-integration` | Postgres on `localhost:5437`, Redis on `localhost:6381` (from `make deps-up`) |
| native builds | `make build` | none |
| image builds | `make docker-build` (`docker compose build`) | Docker |
| start the whole stack | `make up` | Docker |
| e2e tests | `make e2e` | the whole stack from `make up` (ports 9200–9203) |
| stop and wipe the stack | `make down` | Docker |

Each aggregate target also has per-service variants, for example `make test-gateway`,
`make lint-history`, `make typecheck-moderation`, `make test-history-integration` and
`make fmt-check-web`. `make check` runs lint, fmt-check, typecheck, test and build in one go.
`make fmt` rewrites formatting.

Typical full run:

```sh
make setup
make check
make deps-up && make test-integration
make up && make e2e
make down
```

The integration and e2e tests create uniquely named users and channels, so they can run
against a database that already has data in it. The connection settings can be overridden
with `TEST_DATABASE_URL` / `TEST_REDIS_URL` (integration) and `E2E_BASE_URL`,
`E2E_GATEWAY_URL`, `E2E_HISTORY_URL`, `E2E_MODERATION_URL`, `INTERNAL_TOKEN` (e2e).

### Hot reload

```sh
docker compose -f docker-compose.yml -f docker-compose.dev.yml up
```

This mounts the service sources. The gateway runs under `tsx watch`, history under `go run`,
moderation under `uvicorn --reload`, and a Vite dev server for the web client runs on
http://localhost:9204 and proxies to the gateway.

### Building behind a TLS-inspecting proxy

If `go mod download` fails inside `docker compose build` with
`x509: certificate signed by unknown authority`, give the build your proxy's CA through
the optional `extra_ca` build secret:

```sh
EXTRA_CA_PEM="$(cat /path/to/corporate-ca.pem)" docker compose build
```

CI runners don't need this.

### Configuration

The gateway reads its configuration from the environment, validated in
`services/gateway/src/config.ts`. The main variables are `DATABASE_URL`, `REDIS_URL`,
`JWT_SECRET` (at least 32 characters), `HISTORY_URL`, `MODERATION_URL`, `INTERNAL_TOKEN`,
`MODERATION_FAIL_MODE` (`open`/`closed`), `RATE_LIMIT_MESSAGES` / `RATE_LIMIT_WINDOW_MS`,
`RATE_LIMIT_LOGIN` / `RATE_LIMIT_LOGIN_WINDOW_MS` and `MAX_CONNECTIONS_PER_USER`.

History reads `DATABASE_URL`, `REDIS_URL`, `HTTP_ADDR`, `INTERNAL_TOKEN`, `STREAM_KEY`,
`CONSUMER_GROUP`, `STREAM_BATCH_SIZE`, `STREAM_MAX_DELIVERIES` and `STREAM_CLAIM_IDLE_MS`.

Moderation reads `RULES_PATH` (a TOML rule file, see `services/moderation/rules.toml`) and
`INTERNAL_TOKEN`. Rules can be reloaded without a restart with `POST /v1/rules/reload`. An
invalid rule file is rejected and the previous rules stay active.

The secrets in `docker-compose.yml` are development defaults; override them with
`JWT_SECRET` and `INTERNAL_TOKEN` in the environment.

## License

MIT
