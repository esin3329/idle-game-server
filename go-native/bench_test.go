package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgproto3"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	testSub = "0f8fad5b-d9cb-469f-a165-70867728950e"
	testKey = "7C9E6679-7425-40DE-944B-E07FC1F90AE7"
)

var secret = []byte("bench-secret")

func sign(key []byte, header, claims string) string {
	encode := base64.RawURLEncoding.EncodeToString
	signed := encode([]byte(header)) + "." + encode([]byte(claims))
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(signed))
	return signed + "." + encode(mac.Sum(nil))
}

const (
	hs256  = `{"alg":"HS256","typ":"JWT"}`
	claims = `{"sub":"` + testSub + `","exp":4102444800}`
)

var bearer = "Bearer " + sign(secret, hs256, claims)

func send(handler http.Handler, method, path, authorization, key string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, nil)
	if authorization != "" {
		request.Header.Set("Authorization", authorization)
	}
	if key != "" {
		request.Header.Set("Idempotency-Key", key)
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func check(t *testing.T, got *httptest.ResponseRecorder, status int, body string) {
	t.Helper()
	header := got.Header()
	if got.Code != status || got.Body.String() != body || header.Get("Content-Type") != "application/json" ||
		header.Get("Cache-Control") != "no-store" || header.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("got %d %v %q, want %d %q", got.Code, header, got.Body.String(), status, body)
	}
}

func TestSubject(t *testing.T) {
	now := time.Unix(1000, 0)
	with := func(c string) string { return "Bearer " + sign(secret, hs256, c) }
	if sub, ok := subject(with(`{"sub":"`+testSub+`","exp":1000.5}`), secret, now); !ok || sub != testSub {
		t.Fatal("valid token rejected")
	}
	valid := sign(secret, hs256, claims)
	none := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`)) + "." + strings.Split(valid, ".")[1] + "."
	for name, authorization := range map[string]string{
		"empty":          "",
		"no scheme":      valid,
		"not a jwt":      "Bearer abc",
		"extra part":     "Bearer " + valid + ".x",
		"padded":         "Bearer " + valid + "=",
		"wrong key":      "Bearer " + sign([]byte("other"), hs256, claims),
		"tampered":       "Bearer " + strings.Replace(valid, ".", ".e", 1),
		"alg none":       "Bearer " + none,
		"alg HS512":      "Bearer " + sign(secret, `{"alg":"HS512"}`, claims),
		"alg name case":  "Bearer " + sign(secret, `{"ALG":"HS256"}`, claims),
		"expired":        with(`{"sub":"` + testSub + `","exp":999}`),
		"expires now":    with(`{"sub":"` + testSub + `","exp":1000}`),
		"no exp":         with(`{"sub":"` + testSub + `"}`),
		"null exp":       with(`{"sub":"` + testSub + `","exp":null}`),
		"string exp":     with(`{"sub":"` + testSub + `","exp":"4102444800"}`),
		"no sub":         with(`{"exp":4102444800}`),
		"numeric sub":    with(`{"sub":1,"exp":4102444800}`),
		"uppercase sub":  with(`{"sub":"` + strings.ToUpper(testSub) + `","exp":4102444800}`),
		"unhyphenated":   with(`{"sub":"` + strings.ReplaceAll(testSub, "-", "") + `","exp":4102444800}`),
		"not hex":        with(`{"sub":"g` + testSub[1:] + `","exp":4102444800}`),
		"null claim set": with(`null`),
	} {
		if _, ok := subject(authorization, secret, now); ok {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestBenchHandler(t *testing.T) {
	var calls []string
	var payload *string
	var failure error
	handler := newBenchHandler(secret, "R", "W", func(_ context.Context, sql string, args ...any) (*string, error) {
		call := sql
		for _, a := range args {
			call += " " + a.(string)
		}
		calls = append(calls, call)
		return payload, failure
	})

	check(t, send(handler, "GET", "/bench/read", "", ""), 401, `{"error":"unauthorized"}`)
	check(t, send(handler, "POST", "/bench/claim", "Bearer x", "bad"), 401, `{"error":"unauthorized"}`)
	for _, key := range []string{"", "abc", testKey + "0"} {
		check(t, send(handler, "POST", "/bench/claim", bearer, key), 400, `{"error":"invalid_key"}`)
	}
	if len(calls) != 0 {
		t.Fatalf("rejected requests reached the database: %v", calls)
	}

	text := `{"a":"<&>"}`
	payload = &text
	check(t, send(handler, "GET", "/bench/read", bearer, ""), 200, text)
	check(t, send(handler, "POST", "/bench/claim", bearer, testKey), 200, text)
	if want := []string{"R " + testSub, "W " + testSub + " " + testKey}; strings.Join(calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls %v, want %v", calls, want)
	}

	payload = nil
	check(t, send(handler, "GET", "/bench/read", bearer, ""), 404, `{"error":"not_found"}`)
	failure = pgx.ErrNoRows
	check(t, send(handler, "POST", "/bench/claim", bearer, testKey), 404, `{"error":"not_found"}`)
	failure = errors.New("down")
	check(t, send(handler, "GET", "/bench/read", bearer, ""), 503, `{"error":"database_unavailable"}`)

	// Routes the protocol does not define still carry the headers.
	for _, got := range []*httptest.ResponseRecorder{
		send(handler, "GET", "/api/stages", bearer, ""), send(handler, "GET", "/bench/claim", bearer, ""),
	} {
		if got.Code < 400 || got.Header().Get("Cache-Control") != "no-store" ||
			got.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Error(got.Code, got.Header())
		}
	}
}

// fakePostgres speaks just enough of the wire protocol to drive the real pool.
// It reports each statement it receives and answers according to a marker in it.
func fakePostgres(t *testing.T, statements chan<- string) string {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	serve := func(conn net.Conn) {
		defer conn.Close()
		backend := pgproto3.NewBackend(conn, conn)
		if _, err := backend.ReceiveStartupMessage(); err != nil {
			return
		}
		backend.Send(&pgproto3.AuthenticationOk{})
		backend.Send(&pgproto3.ParameterStatus{Name: "standard_conforming_strings", Value: "on"})
		backend.Send(&pgproto3.ParameterStatus{Name: "client_encoding", Value: "UTF8"})
		backend.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
		for backend.Flush() == nil {
			message, err := backend.Receive()
			query, ok := message.(*pgproto3.Query)
			if err != nil || !ok {
				return
			}
			if strings.HasPrefix(query.String, "--") && strings.Contains(query.String, "ping") {
				backend.Send(&pgproto3.EmptyQueryResponse{})
				backend.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
				continue
			}
			statements <- query.String
			backend.Send(&pgproto3.RowDescription{Fields: []pgproto3.FieldDescription{
				{Name: []byte("payload"), DataTypeOID: 25, DataTypeSize: -1, TypeModifier: -1},
			}})
			switch {
			case strings.Contains(query.String, "/*none*/"):
				backend.Send(&pgproto3.CommandComplete{CommandTag: []byte("SELECT 0")})
			case strings.Contains(query.String, "/*late-error*/"):
				backend.Send(&pgproto3.DataRow{Values: [][]byte{[]byte("{}")}})
				backend.Send(&pgproto3.ErrorResponse{Severity: "ERROR", Code: "23505", Message: "late"})
			case strings.Contains(query.String, "/*null*/"):
				backend.Send(&pgproto3.DataRow{Values: [][]byte{nil}})
				backend.Send(&pgproto3.CommandComplete{CommandTag: []byte("SELECT 1")})
			default:
				backend.Send(&pgproto3.DataRow{Values: [][]byte{[]byte(`{"ok":true}`)}})
				backend.Send(&pgproto3.CommandComplete{CommandTag: []byte("SELECT 1")})
			}
			backend.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
		}
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serve(conn)
		}
	}()
	return "postgres://u:p@" + listener.Addr().String() + "/db"
}

func TestBenchThroughPool(t *testing.T) {
	for _, name := range []string{"PGHOST", "PGSERVICE", "PGSERVICEFILE", "PGSSLMODE"} {
		t.Setenv(name, "")
	}
	statements := make(chan string, 8)
	config, err := poolConfig(fakePostgres(t, statements))
	if err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	for _, c := range []struct {
		marker string
		status int
		body   string
	}{
		{"", 200, `{"ok":true}`},
		{"/*none*/", 404, notFound},
		{"/*null*/", 404, notFound},
		{"/*late-error*/", 503, databaseError},
	} {
		handler := newBenchHandler(secret, "", "SELECT $1, $2 "+c.marker, poolQuery(pool))
		check(t, send(handler, "POST", "/bench/claim", bearer, testKey), c.status, c.body)
		// Simple protocol: one Query message with the parameters quoted in by pgx.
		statement := <-statements
		if !strings.Contains(statement, "'"+testSub+"'") || !strings.Contains(statement, "'"+testKey+"'") ||
			strings.Contains(statement, "$1") {
			t.Errorf("unexpected statement %q", statement)
		}
	}

	pool.Close()
	check(t, send(newBenchHandler(secret, "SELECT $1", "", poolQuery(pool)), "GET", "/bench/read", bearer, ""),
		503, databaseError)
}

func TestBenchSettings(t *testing.T) {
	t.Setenv("JWT_KEY", "키")
	if _, err := jwtKey(); err == nil {
		t.Error("non-ASCII key accepted")
	}
	t.Setenv("JWT_KEY", "")
	if _, err := jwtKey(); err == nil {
		t.Error("empty key accepted")
	}
	t.Setenv("BENCH_READ_SQL", t.TempDir()+"/missing.sql")
	if _, err := sqlFile("BENCH_READ_SQL"); err == nil {
		t.Error("missing SQL file accepted")
	}
}
