"""Anonymous GET /api/stages payload, mirroring src/stages.routes.ts.

Rows use the TypeScript property names. A missing key plays the role of
JavaScript `undefined` (omitted from the JSON), `None` the role of `null`.
"""

import json
import math

from stage_catalog_generated import CATALOG

_STATIC_STAGES = CATALOG["stages"]
_STATIC_BY_ID = {stage["id"]: stage for stage in _STATIC_STAGES}
_BOSSES_BY_STAGE_ID = CATALOG["bossesByStageId"]
_DEFAULTS = CATALOG["defaults"]
_BOSS_FIELDS = ("code", "name", "description", "hp", "attackPower", "patterns", "scrapBonus")


def _js_number(text):
    value = float(text)
    if not math.isfinite(value):
        return None  # JSON.stringify(Infinity) is null
    return int(value) if value.is_integer() else value


def _reject_constant(name):
    raise ValueError(name)  # JSON.parse rejects NaN and Infinity


def _parse_array(value, fallback):
    if isinstance(value, list):
        return value
    if not isinstance(value, str):
        return fallback
    try:
        parsed = json.loads(
            value,
            parse_int=_js_number,
            parse_float=_js_number,
            parse_constant=_reject_constant,
        )
    except ValueError:
        return fallback
    return parsed if isinstance(parsed, list) else fallback


def _required_stage_id(entry_requirement):
    if not entry_requirement or entry_requirement == "none":
        return None
    return entry_requirement.removeprefix("clear_")


def _stage_payload(row):
    stage_id = row.get("id")
    static = _STATIC_BY_ID.get(stage_id, {})
    payload = {}

    def copy(field):
        if field in row:
            payload[field] = row[field]

    for field in ("id", "name", "description", "sequence", "durationSeconds", "recommendedPower"):
        copy(field)
    for field in ("enemySet", "bossTimings"):
        payload[field] = _parse_array(row.get(field), static.get(field, []))
    for field in ("maxKills", "maxCoreEnergy", "corePerKill", "scrapPerKill"):
        value = row.get(field)
        if value is None:
            value = static.get(field)
        payload[field] = _DEFAULTS[field] if value is None else value
    copy("entryRequirement")

    enabled = bool(row["enabled"]) if "enabled" in row else True
    unlocked = not _required_stage_id(row.get("entryRequirement")) or row.get("sequence") == 1
    payload["enabled"] = enabled
    payload["bosses"] = [
        {field: boss[field] for field in _BOSS_FIELDS if field in boss}
        for boss in _BOSSES_BY_STAGE_ID.get(stage_id, [])
    ]
    payload["unlocked"] = unlocked
    payload["canEnter"] = enabled and unlocked
    payload["progress"] = None
    return payload


def build_catalog(db_rows):
    """Database rows, or the static catalog when there are none, by sequence."""
    rows = db_rows or _STATIC_STAGES
    # sorted() is stable, like Array.prototype.sort: ties keep database order.
    ordered = sorted(rows, key=lambda row: row.get("sequence") or 0)
    return [_stage_payload(row) for row in ordered]
