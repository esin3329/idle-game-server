package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5"
)

// A synthetic catalog: the real one is generated and passed in through CATALOG_PATH.
const fixture = `{
  "stages": [
    {"id":"b","name":"B <&>","description":"d","sequence":2,"durationSeconds":9,"recommendedPower":3,
     "enemySet":["y"],"bossTimings":[2],"maxKills":20,"maxCoreEnergy":21,"corePerKill":22,"scrapPerKill":23,"entryRequirement":"a"},
    {"id":"a","name":"A","description":"d","sequence":1,"durationSeconds":9,"recommendedPower":3,
     "enemySet":["x"],"bossTimings":[1],"maxKills":10,"maxCoreEnergy":11,"corePerKill":12,"scrapPerKill":13,"entryRequirement":"none"}
  ],
  "bossesByStageId": {"a":[{"code":"c","name":"n","description":"d","hp":1,"attackPower":2,"attackSpeed":3,"patterns":["p"],"scrapBonus":4}],"b":[]},
  "defaults": {"maxKills":300,"maxCoreEnergy":300,"corePerKill":5,"scrapPerKill":1}
}`

func testCatalog(t *testing.T) *catalog {
	t.Helper()
	path := filepath.Join(t.TempDir(), "catalog.json")
	if err := os.WriteFile(path, []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := loadCatalog(path)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func get(t *testing.T, c *catalog, rows []row, failure error) (int, http.Header, string) {
	t.Helper()
	recorder := httptest.NewRecorder()
	handler := newHandler(c, func(context.Context) ([]row, error) { return rows, failure })
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/stages", nil))
	return recorder.Code, recorder.Header(), recorder.Body.String()
}

func TestStaticFallback(t *testing.T) {
	status, header, body := get(t, testCatalog(t), nil, nil)
	want := `[{"id":"a","name":"A","description":"d","sequence":1,"durationSeconds":9,"recommendedPower":3,` +
		`"enemySet":["x"],"bossTimings":[1],"maxKills":10,"maxCoreEnergy":11,"corePerKill":12,"scrapPerKill":13,` +
		`"entryRequirement":"none","enabled":true,"bosses":[{"code":"c","name":"n","description":"d","hp":1,` +
		`"attackPower":2,"patterns":["p"],"scrapBonus":4}],"unlocked":true,"canEnter":true,"progress":null},` +
		`{"id":"b","name":"B <&>","description":"d","sequence":2,"durationSeconds":9,"recommendedPower":3,` +
		`"enemySet":["y"],"bossTimings":[2],"maxKills":20,"maxCoreEnergy":21,"corePerKill":22,"scrapPerKill":23,` +
		`"entryRequirement":"a","enabled":true,"bosses":[],"unlocked":false,"canEnter":false,"progress":null}]`
	if status != http.StatusOK || header.Get("Content-Type") != "application/json" || body != want {
		t.Fatalf("status %d, headers %v\ngot  %s\nwant %s", status, header, body, want)
	}
}

var names = []string{"id", "name", "description", "sequence", "duration_seconds", "recommended_power",
	"enemy_set", "boss_timings", "max_kills", "max_core_energy", "core_per_kill", "scrap_per_kill",
	"entry_requirement", "enabled", "created_at"}

func databaseRow(t *testing.T, values ...any) row {
	t.Helper()
	raws := make([][]byte, len(names))
	for i, v := range values {
		if v != nil {
			raws[i] = []byte(v.(string))
		}
	}
	r, err := parseRow(names, raws)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestDatabaseRows(t *testing.T) {
	rows := []row{
		databaseRow(t, "a", `q"<`, "", "3", "1", "2", "not json", `{"a":1}`, nil, "0", "7", "8", "clear_", "0"),
		databaseRow(t, "zz", "Z", nil, "2", "1", "2", `[ "e" ]`, nil, nil, nil, nil, nil, "clear_a", "2"),
		databaseRow(t, "n", "N", "", nil, "1", "2", "[]", "[]", "1", "1", "1", "1", nil, nil),
	}
	status, _, body := get(t, testCatalog(t), rows, nil)
	if status != http.StatusOK {
		t.Fatal(status, body)
	}
	var got, want []map[string]any
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	bosses := `[{"code":"c","name":"n","description":"d","hp":1,"attackPower":2,"patterns":["p"],"scrapBonus":4}]`
	expected := `[
	 {"id":"n","name":"N","description":"","sequence":null,"durationSeconds":1,"recommendedPower":2,"enemySet":[],"bossTimings":[],
	  "maxKills":1,"maxCoreEnergy":1,"corePerKill":1,"scrapPerKill":1,"entryRequirement":null,"enabled":false,"bosses":[],"unlocked":true,"canEnter":false,"progress":null},
	 {"id":"zz","name":"Z","description":null,"sequence":2,"durationSeconds":1,"recommendedPower":2,"enemySet":["e"],"bossTimings":[],
	  "maxKills":300,"maxCoreEnergy":300,"corePerKill":5,"scrapPerKill":1,"entryRequirement":"clear_a","enabled":true,"bosses":[],"unlocked":false,"canEnter":false,"progress":null},
	 {"id":"a","name":"q\"<","description":"","sequence":3,"durationSeconds":1,"recommendedPower":2,"enemySet":["x"],"bossTimings":[1],
	  "maxKills":10,"maxCoreEnergy":0,"corePerKill":7,"scrapPerKill":8,"entryRequirement":"clear_","enabled":false,"bosses":` + bosses + `,"unlocked":true,"canEnter":false,"progress":null}
	]`
	if err := json.Unmarshal([]byte(expected), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got  %s\nwant %s", body, expected)
	}
}

func TestBadRows(t *testing.T) {
	if _, err := parseRow([]string{"id"}, [][]byte{[]byte("a")}); err == nil {
		t.Error("missing column accepted")
	}
	values := make([][]byte, len(names))
	values[3] = []byte("NaN")
	if _, err := parseRow(names, values); err == nil {
		t.Error("non-numeric sequence accepted")
	}
}

func TestDatabaseUnavailable(t *testing.T) {
	status, header, body := get(t, testCatalog(t), nil, errors.New("down"))
	if status != http.StatusServiceUnavailable || header.Get("Content-Type") != "application/json" || body != unavailable {
		t.Fatal(status, header, body)
	}
}

func TestPoolConfig(t *testing.T) {
	for _, name := range []string{"PGHOST", "PGSERVICE", "PGSERVICEFILE", "PGSSLMODE"} {
		t.Setenv(name, "")
	}
	for _, ok := range []string{
		"postgresql://u:p@127.0.0.1:5432/db?sslmode=disable&application_name=x",
		"postgres://u:p@localhost/db",
		"postgres://u:p@[::1]:5432/db?pool_max_conns=50",
	} {
		config, err := poolConfig(ok)
		if err != nil {
			t.Fatalf("%s: %v", ok, err)
		}
		conn := config.ConnConfig
		if config.MaxConns != 10 || conn.TLSConfig != nil || len(conn.Fallbacks) != 0 ||
			conn.DefaultQueryExecMode != pgx.QueryExecModeSimpleProtocol {
			t.Fatalf("%s: unexpected config", ok)
		}
		for _, address := range []string{"192.0.2.1:5432", "[2001:db8::1]:5432", "example.com:5432"} {
			if _, err := conn.DialFunc(context.Background(), "tcp", address); !errors.Is(err, errNotLoopback) {
				t.Fatalf("dialed %s: %v", address, err)
			}
		}
	}
	for _, bad := range []string{
		"", "host=127.0.0.1 user=u", "mysql://u@127.0.0.1/db", "postgres:///db",
		"postgres://u@db.example.com/db", "postgres://u@192.0.2.1/db", "postgres://u@0.0.0.0/db",
		"postgres://u@localhost.example.com/db", "postgres://u@127.0.0.1,db.example.com/db",
		"postgres://u@127.0.0.1:5432,db.example.com:5432/db",
		"postgres://u@127.0.0.1/db?host=192.0.2.1", "postgres://u@127.0.0.1/db?hostaddr=192.0.2.1",
		"postgres://u@127.0.0.1/db?%68ost=192.0.2.1", "postgres://u@127.0.0.1/db?service=remote",
		"postgres://u@127.0.0.1/db?servicefile=x", "postgres://u@127.0.0.1/db?a=1;host=192.0.2.1",
	} {
		if _, err := poolConfig(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestCatalogRejected(t *testing.T) {
	path := filepath.Join(t.TempDir(), "catalog.json")
	if err := os.WriteFile(path, []byte(`{"stages":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadCatalog(path); err == nil {
		t.Error("empty catalog accepted")
	}
}
