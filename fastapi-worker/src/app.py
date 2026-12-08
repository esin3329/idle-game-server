"""FastAPI app for the anonymous stage catalog.

Requests with an Authorization header stay on the Hono Worker; the gateway must
not send them here.
"""

import json
import logging

import asyncpg
from fastapi import FastAPI, Request, Response

from catalog import build_catalog

# Same bound as the Hono Worker's connectionTimeoutMillis.
_DB_TIMEOUT_SECONDS = 10

# No ORDER BY: like the Hono repository, ties keep the database's own order.
_STAGES_QUERY = """
SELECT id,
       name,
       description,
       sequence,
       entry_requirement AS "entryRequirement",
       duration_seconds AS "durationSeconds",
       recommended_power AS "recommendedPower",
       enemy_set AS "enemySet",
       boss_timings AS "bossTimings",
       max_kills AS "maxKills",
       max_core_energy AS "maxCoreEnergy",
       core_per_kill AS "corePerKill",
       scrap_per_kill AS "scrapPerKill",
       enabled
FROM game.stages
"""

logger = logging.getLogger(__name__)

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)


async def fetch_stage_rows(hyperdrive):
    connection = await asyncpg.connect(
        host=hyperdrive.host,
        port=int(hyperdrive.port),
        user=hyperdrive.user,
        password=hyperdrive.password,
        database=hyperdrive.database,
        ssl=False,  # the Worker-to-Hyperdrive hop; Hyperdrive does TLS to Postgres
        timeout=_DB_TIMEOUT_SECONDS,
        command_timeout=_DB_TIMEOUT_SECONDS,
        statement_cache_size=0,
    )
    try:
        return [dict(record) for record in await connection.fetch(_STAGES_QUERY)]
    finally:
        try:
            await connection.close(timeout=_DB_TIMEOUT_SECONDS)
        except Exception as error:  # a failed close must not discard the result
            logger.warning("Database close failed: %s", type(error).__name__)


def _json(content, status_code=200):
    # Byte-compatible with JSON.stringify, including escaped lone surrogates.
    body = json.dumps(content, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return Response(
        body.encode("utf-8", "backslashreplace"),
        status_code=status_code,
        media_type="application/json",
    )


@app.get("/api/stages")
async def list_stages(request: Request):
    try:
        rows = await fetch_stage_rows(request.scope["env"].HYPERDRIVE)
    except Exception as error:
        # Only the type: driver messages can carry connection details.
        logger.error("Stage query failed: %s", type(error).__name__)
        return _json(
            {"error": "서버에 연결할 수 없습니다.", "code": "DATABASE_UNAVAILABLE"},
            status_code=503,
        )
    return _json(build_catalog(rows))
