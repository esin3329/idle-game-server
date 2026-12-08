# Go native stage catalog (experiment)

`net/http` + `pgxpool` (max 10, simple protocol) serving only the anonymous
`GET /api/stages`, for a local comparison with `axum-native` and Hono. Not for
deployment; no auth, progress or rewards.

## Build and run (from the repository root)

```sh
.tools/go/bin/go.exe build -C go-native -trimpath -o ../.tools/idle-game-go-native.exe .
node axum-worker/scripts/generate-catalog.mjs
```

Required environment:

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | `postgres://` URL with a loopback host |
| `PORT` | listens on `127.0.0.1:$PORT` only |
| `CATALOG_PATH` | `axum-worker/src/catalog.generated.json` |

Test: `.tools/go/bin/go.exe test -C go-native ./...` (no database needed).

## Behaviour

- `catalog.go` ports `axum-worker/src/catalog.rs`; stage data comes only from `CATALOG_PATH`.
- A database failure returns the same 503 JSON as the Axum servers.
- `DATABASE_URL` is rejected for non-loopback hosts and for `host`, `hostaddr`,
  `service` or `servicefile` parameters. The dialer also refuses non-loopback addresses.
- Connections are plain TCP, like Axum's `NoTls`, whatever `sslmode` says.

## Differences to keep in mind when comparing

- Bytes can differ while the parsed JSON is equal: Go always escapes U+2028 and U+2029.
- `pgxpool` pings a connection that was idle for over a second before reusing it
  (library default), which adds a round trip after pauses.
- Boss lists are decoded once at startup; Axum rebuilds them per request.
