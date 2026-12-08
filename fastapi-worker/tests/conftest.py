import json
import os
import subprocess
from pathlib import Path

import pytest

WORKER_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = WORKER_DIR.parent

# Test modules import the generated catalog, so build it before collection.
subprocess.run(["node", str(WORKER_DIR / "scripts" / "generate-catalog.mjs")], check=True)


def _row(**overrides):
    """A game.stages row as both repositories return it."""
    row = {
        "id": "stage_01_ruins",
        "name": "DB 이름",
        "description": "DB 설명",
        "sequence": 1,
        "entryRequirement": "none",
        "durationSeconds": 200,
        "recommendedPower": 11,
        "enemySet": '["a","b"]',
        "bossTimings": "[100,150]",
        "maxKills": 1,
        "maxCoreEnergy": 2,
        "corePerKill": 3,
        "scrapPerKill": 4,
        "enabled": 1,
    }
    row.update(overrides)
    return row


def _without(row, *fields):
    return {key: value for key, value in row.items() if key not in fields}


DB_CASES = {
    "ordering_with_ties": [
        _row(id="stage_04_core", sequence=4, entryRequirement="stage_03_lab"),
        _row(id="tie_b", sequence=2),
        _row(id="stage_01_ruins", sequence=1),
        _row(id="tie_a", sequence=2),
        _row(id="zero", sequence=0),
    ],
    "unlock_and_enabled": [
        _row(id="first_with_requirement", sequence=1, entryRequirement="stage_x"),
        _row(id="locked", sequence=2, entryRequirement="stage_01_ruins"),
        _row(id="clear_prefix", sequence=3, entryRequirement="clear_stage_01_ruins"),
        _row(id="bare_prefix", sequence=4, entryRequirement="clear_"),
        _row(id="empty_requirement", sequence=5, entryRequirement=""),
        _row(id="disabled", sequence=6, enabled=0),
    ],
    "array_columns": [
        _row(id="stage_01_ruins", enemySet="not json", bossTimings='{"a":1}'),
        _row(id="stage_02_factory", sequence=2, enemySet="[NaN]", bossTimings=""),
        _row(id="unknown", sequence=3, enemySet="null", bossTimings="[Infinity]"),
        _row(id="numbers", sequence=4, enemySet="[]", bossTimings="[1.0,1.5,1e2,1e400,-0]"),
        _row(id="surrogate", sequence=5, enemySet='["\\ud800","\\u2028","😀"]'),
    ],
    "legacy_and_unknown_ids": [
        _row(id="stage_02_canyon", sequence=2),
        _row(id="stage_03_furnace", sequence=3),
        _row(id="stage_04_fortress", sequence=4),
        _row(id="stage_99_new", sequence=5),
    ],
    "null_values": [
        _row(
            id="stage_02_factory",
            description=None,
            entryRequirement=None,
            enemySet=None,
            bossTimings=None,
            maxKills=None,
            maxCoreEnergy=None,
            corePerKill=None,
            scrapPerKill=None,
            enabled=None,
        ),
        _row(id="unknown", sequence=2, maxKills=None, maxCoreEnergy=None, corePerKill=0, scrapPerKill=None),
    ],
    "missing_values": [
        _without(
            _row(id="unknown"),
            "name",
            "description",
            "entryRequirement",
            "enemySet",
            "maxKills",
            "enabled",
        ),
    ],
}


@pytest.fixture(scope="session")
def hono(tmp_path_factory):
    """Responses of the real TypeScript route; needs `npm ci` at the repo root."""
    tsx = REPO_ROOT / "node_modules" / "tsx" / "dist" / "cli.mjs"
    if not tsx.is_file():
        pytest.fail("Run `npm ci` at the repository root: the parity tests execute the Hono route.")
    work_dir = tmp_path_factory.mktemp("hono")
    output = work_dir / "baseline.json"
    env = {
        **os.environ,
        "DB_DRIVER": "json",
        "NODE_ENV": "test",
        "LOG_LEVEL": "silent",
    }
    env.pop("DATABASE_URL", None)
    subprocess.run(
        ["node", str(tsx), str(WORKER_DIR / "tests" / "hono_baseline.mjs"), str(output)],
        input=json.dumps({"db_empty": [], "json_mode": None, **DB_CASES}),
        encoding="utf-8",
        cwd=work_dir,  # the JSON stores write relative to the working directory
        env=env,
        check=True,
        timeout=120,
    )
    return json.loads(output.read_text(encoding="utf-8"))
