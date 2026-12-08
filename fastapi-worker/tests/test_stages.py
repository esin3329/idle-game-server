import copy
import json
from types import SimpleNamespace

import asyncpg
import pytest
from fastapi.testclient import TestClient

from app import app
from conftest import DB_CASES

UNAVAILABLE = {"error": "서버에 연결할 수 없습니다.", "code": "DATABASE_UNAVAILABLE"}
HYPERDRIVE = SimpleNamespace(host="db.test", port="5432", user="u", password="secret-pw", database="d")


class FakeConnection:
    def __init__(self, rows, query_error=None, close_error=None):
        self.rows, self.query_error, self.close_error = rows, query_error, close_error
        self.queries, self.closed = [], False

    async def fetch(self, query):
        self.queries.append(query)
        if self.query_error:
            raise self.query_error
        return copy.deepcopy(self.rows)

    async def close(self, *, timeout=None):
        self.closed = True
        if self.close_error:
            raise self.close_error


async def app_with_env(scope, receive, send):
    """Stands in for workers.asgi, which exposes the bindings as scope["env"]."""
    await app({**scope, "env": SimpleNamespace(HYPERDRIVE=HYPERDRIVE)}, receive, send)


@pytest.fixture
def database(monkeypatch):
    """Replaces asyncpg.connect; no test reaches a real database."""
    state = SimpleNamespace(connection=FakeConnection([]), connect_error=None, connect_args=None)

    async def connect(**kwargs):
        state.connect_args = kwargs
        if state.connect_error:
            raise state.connect_error
        return state.connection

    monkeypatch.setattr(asyncpg, "connect", connect)
    return state


def get_stages(**kwargs):
    return TestClient(app_with_env).get("/api/stages", **kwargs)


def assert_same_response(response, expected):
    assert response.status_code == expected["status"] == 200
    assert response.headers["content-type"] == "application/json"
    # Bytes, not parsed JSON: covers key order, null vs missing and number form.
    assert response.content == expected["body"].encode("utf-8")


@pytest.mark.parametrize("hono_case", ["db_empty", "json_mode"])
def test_empty_database_matches_hono(database, hono, hono_case):
    response = get_stages()

    assert_same_response(response, hono[hono_case])
    stages = response.json()
    assert stages and all(stage["bosses"] for stage in stages)


@pytest.mark.parametrize("case", DB_CASES)
def test_database_rows_match_hono(database, hono, case):
    database.connection = FakeConnection(DB_CASES[case])

    assert_same_response(get_stages(), hono[case])
    assert database.connection.closed


def test_connects_through_hyperdrive_binding(database):
    get_stages()

    args = database.connect_args
    assert (args["host"], args["port"], args["user"], args["password"], args["database"]) == (
        "db.test", 5432, "u", "secret-pw", "d",
    )
    assert args["ssl"] is False and args["timeout"] > 0 and args["command_timeout"] > 0
    assert "FROM game.stages" in database.connection.queries[0]


@pytest.mark.parametrize(
    "error",
    [OSError("secret-pw"), TimeoutError(), asyncpg.PostgresError("secret-pw"), RuntimeError("secret-pw")],
)
@pytest.mark.parametrize("stage", ["connect", "query"])
def test_database_failure_is_503(database, caplog, stage, error):
    if stage == "connect":
        database.connect_error = error
    else:
        database.connection = FakeConnection([], query_error=error)

    response = get_stages()

    assert response.status_code == 503
    assert response.headers["content-type"] == "application/json"
    assert response.content == json.dumps(UNAVAILABLE, ensure_ascii=False, separators=(",", ":")).encode()
    assert "secret-pw" not in caplog.text
    assert database.connection.closed is (stage == "query")


def test_close_failure_keeps_the_result(database):
    database.connection = FakeConnection(DB_CASES["null_values"], close_error=OSError())

    response = get_stages()

    assert response.status_code == 200
    assert len(response.json()) == 2


def test_only_the_catalog_route_exists(database):
    client = TestClient(app_with_env)

    for path in ("/api/stages/", "/api/stages/stage_01_ruins", "/docs", "/openapi.json"):
        assert client.get(path, follow_redirects=False).status_code == 404
    assert client.post("/api/stages").status_code == 405
    assert database.connect_args is None
