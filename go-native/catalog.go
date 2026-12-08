package main

// Port of axum-worker/src/catalog.rs (anonymous GET /api/stages). Values stay as raw
// JSON so that "absent", "null" and "present" remain distinct, as they do there.

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
)

type raw = json.RawMessage

// row is one stage keyed by API field name, from the database or the static catalog.
type row map[string]raw

// Field order of the two structs below is the response key order.
type boss struct {
	Code        raw `json:"code,omitempty"`
	Name        raw `json:"name,omitempty"`
	Description raw `json:"description,omitempty"`
	HP          raw `json:"hp,omitempty"`
	AttackPower raw `json:"attackPower,omitempty"`
	Patterns    raw `json:"patterns,omitempty"`
	ScrapBonus  raw `json:"scrapBonus,omitempty"`
}

type stage struct {
	ID               raw    `json:"id,omitempty"`
	Name             raw    `json:"name,omitempty"`
	Description      raw    `json:"description,omitempty"`
	Sequence         raw    `json:"sequence,omitempty"`
	DurationSeconds  raw    `json:"durationSeconds,omitempty"`
	RecommendedPower raw    `json:"recommendedPower,omitempty"`
	EnemySet         raw    `json:"enemySet"`
	BossTimings      raw    `json:"bossTimings"`
	MaxKills         raw    `json:"maxKills"`
	MaxCoreEnergy    raw    `json:"maxCoreEnergy"`
	CorePerKill      raw    `json:"corePerKill"`
	ScrapPerKill     raw    `json:"scrapPerKill"`
	EntryRequirement raw    `json:"entryRequirement,omitempty"`
	Enabled          bool   `json:"enabled"`
	Bosses           []boss `json:"bosses"`
	Unlocked         bool   `json:"unlocked"`
	CanEnter         bool   `json:"canEnter"`
	Progress         *any   `json:"progress"` // always null: no player on this route
}

type catalog struct {
	Stages          []row             `json:"stages"`
	BossesByStageID map[string][]boss `json:"bossesByStageId"`
	Defaults        map[string]raw    `json:"defaults"`
}

// loadCatalog reads the file written by axum-worker/scripts/generate-catalog.mjs.
func loadCatalog(path string) (*catalog, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c catalog
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	if len(c.Stages) == 0 || c.BossesByStageID == nil {
		return nil, errors.New("catalog must contain stages and bossesByStageId")
	}
	for _, key := range []string{"maxKills", "maxCoreEnergy", "corePerKill", "scrapPerKill"} {
		if isNull(c.Defaults[key]) {
			return nil, fmt.Errorf("catalog is missing defaults.%s", key)
		}
	}
	return &c, nil
}

// columns maps game.stages columns to API fields.
var columns = []struct {
	column, key string
	numeric     bool
}{
	{"id", "id", false}, {"name", "name", false}, {"description", "description", false},
	{"sequence", "sequence", true}, {"duration_seconds", "durationSeconds", true},
	{"recommended_power", "recommendedPower", true}, {"enemy_set", "enemySet", false},
	{"boss_timings", "bossTimings", false}, {"max_kills", "maxKills", true},
	{"max_core_energy", "maxCoreEnergy", true}, {"core_per_kill", "corePerKill", true},
	{"scrap_per_kill", "scrapPerKill", true}, {"entry_requirement", "entryRequirement", false},
	{"enabled", "enabled", false},
}

// parseRow converts one text-format row; a nil value is SQL NULL.
func parseRow(names []string, values [][]byte) (row, error) {
	item := make(row, len(columns))
	for _, c := range columns {
		i := slices.Index(names, c.column)
		if i < 0 || i >= len(values) {
			return nil, fmt.Errorf("column %s is missing", c.column)
		}
		value := values[i]
		switch {
		case value == nil:
			item[c.key] = raw("null")
		case c.key == "enabled":
			s := string(value)
			n, err := strconv.ParseInt(s, 10, 64)
			item[c.key] = boolean(s == "t" || s == "true" || (err == nil && n != 0))
		case c.numeric:
			if !json.Valid(value) {
				return nil, fmt.Errorf("column %s is not a number", c.column)
			}
			item[c.key] = bytes.Clone(value) // the driver reuses its read buffer
		default:
			encoded, err := encode(string(value))
			if err != nil {
				return nil, err
			}
			item[c.key] = encoded
		}
	}
	return item, nil
}

// build returns the response list. It never modifies rows or the catalog.
func (c *catalog) build(rows []row) []stage {
	if len(rows) == 0 {
		rows = c.Stages
	}
	sorted := slices.Clone(rows)
	slices.SortStableFunc(sorted, func(a, b row) int { return cmp.Compare(sequenceOf(a), sequenceOf(b)) })

	result := make([]stage, 0, len(sorted))
	for _, r := range sorted {
		id, _ := stringOf(r["id"])
		var static row // nil map when the id is not in the static catalog
		if i := slices.IndexFunc(c.Stages, func(s row) bool {
			other, ok := stringOf(s["id"])
			return ok && other == id
		}); i >= 0 {
			static = c.Stages[i]
		}
		number := func(key string) raw {
			if v := r[key]; !isNull(v) {
				return v
			}
			if v := static[key]; !isNull(v) {
				return v
			}
			return c.Defaults[key]
		}

		enabled := true
		if v, ok := r["enabled"]; ok {
			enabled = string(v) != "false" && string(v) != "null"
		}
		requirement, _ := stringOf(r["entryRequirement"])
		unlocked := strings.TrimPrefix(requirement, "clear_") == "" || requirement == "none" ||
			string(r["sequence"]) == "1"

		bosses := c.BossesByStageID[id]
		if bosses == nil {
			bosses = []boss{}
		}

		result = append(result, stage{
			ID: r["id"], Name: r["name"], Description: r["description"], Sequence: r["sequence"],
			DurationSeconds: r["durationSeconds"], RecommendedPower: r["recommendedPower"],
			EnemySet:    arrayOr(r["enemySet"], static["enemySet"]),
			BossTimings: arrayOr(r["bossTimings"], static["bossTimings"]),
			MaxKills:    number("maxKills"), MaxCoreEnergy: number("maxCoreEnergy"),
			CorePerKill: number("corePerKill"), ScrapPerKill: number("scrapPerKill"),
			EntryRequirement: r["entryRequirement"],
			Enabled:          enabled, Bosses: bosses, Unlocked: unlocked, CanEnter: enabled && unlocked,
		})
	}
	return result
}

// arrayOr accepts a JSON array or a string holding one; otherwise the static value, or [].
func arrayOr(value, fallback raw) raw {
	if isArray(value) {
		return value
	}
	if s, ok := stringOf(value); ok {
		if parsed := []byte(s); json.Valid(parsed) && isArray(parsed) {
			return parsed
		}
	}
	if fallback != nil {
		return fallback
	}
	return raw("[]")
}

func isArray(v []byte) bool {
	trimmed := bytes.TrimLeft(v, " \t\r\n")
	return len(trimmed) > 0 && trimmed[0] == '['
}

func isNull(v raw) bool { return len(v) == 0 || string(v) == "null" }

func stringOf(v raw) (string, bool) {
	if len(v) == 0 || v[0] != '"' {
		return "", false
	}
	var s string
	err := json.Unmarshal(v, &s)
	return s, err == nil
}

// sequenceOf is the sort key; anything that is not an integer counts as 0.
func sequenceOf(r row) int64 {
	n, err := strconv.ParseInt(string(r["sequence"]), 10, 64)
	if err != nil {
		return 0
	}
	return n
}

func boolean(b bool) raw { return raw(strconv.FormatBool(b)) }

// encode marshals like JSON.stringify and serde_json: no HTML escaping, no newline.
func encode(v any) (raw, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buffer.Bytes(), []byte("\n")), nil
}
