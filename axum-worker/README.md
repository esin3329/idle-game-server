# Experimental Axum stages Worker

This private Worker implements the anonymous `GET /api/stages` catalog. It is independent of production routing and configuration. The build generates the fallback stages and boss metadata directly from `src/data/stages.ts` and route defaults; generated files are ignored.

Requirements: Node 22.13+, Rust with `wasm32-unknown-unknown`, and a local PostgreSQL database with the `game.stages` schema. From the repository root, set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` to the local PostgreSQL connection URL and run:

```sh
npx wrangler dev --config axum-worker/wrangler.jsonc
```

The first build installs `worker-build` into `axum-worker/.tools`; it uses `worker-build --release`. No production connection is needed. The Hyperdrive ID in the private configuration is a nonsecret placeholder required by Wrangler; local development must supply the override. The Worker uses an unencrypted Worker-to-Hyperdrive socket and the PostgreSQL simple query protocol, compatible with disabled Hyperdrive query caching and local PostgreSQL. Database failures return 503 without revealing credentials.
