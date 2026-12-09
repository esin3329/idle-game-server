package main

// Bench mode (EQUAL_BENCH=1): GET /bench/read and POST /bench/claim, for the equal
// HTTP + database comparison. The SQL belongs to the harness and is read once.

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	unauthorized  = `{"error":"unauthorized"}`
	invalidKey    = `{"error":"invalid_key"}`
	databaseError = `{"error":"database_unavailable"}`
	notFound      = `{"error":"not_found"}`
)

// payloadQuery runs one statement; a nil payload with a nil error is SQL NULL.
type payloadQuery func(ctx context.Context, sql string, args ...any) (*string, error)

func poolQuery(pool *pgxpool.Pool) payloadQuery {
	return func(ctx context.Context, sql string, args ...any) (*string, error) {
		var payload *string
		// Scan closes the result first, so an error raised after the row is still returned.
		err := pool.QueryRow(ctx, sql, args...).Scan(&payload)
		return payload, err
	}
}

// isUUID accepts the 8-4-4-4-12 hexadecimal form, in either case.
func isUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := range len(s) {
		switch c := s[i]; {
		case i == 8 || i == 13 || i == 18 || i == 23:
			if c != '-' {
				return false
			}
		case !('0' <= c && c <= '9' || 'a' <= c && c <= 'f' || 'A' <= c && c <= 'F'):
			return false
		}
	}
	return true
}

// decodeSegment reads one base64url JSON object. A map keeps claim names case-sensitive.
func decodeSegment(segment string) (map[string]json.RawMessage, bool) {
	data, err := base64.RawURLEncoding.Strict().DecodeString(segment)
	if err != nil {
		return nil, false
	}
	var object map[string]json.RawMessage
	return object, json.Unmarshal(data, &object) == nil
}

// subject returns sub from a valid "Bearer <HS256 JWT>" header that has not expired.
// sub must be a canonical (lowercase) UUID.
func subject(authorization string, key []byte, now time.Time) (string, bool) {
	token, ok := strings.CutPrefix(authorization, "Bearer ")
	parts := strings.Split(token, ".")
	if !ok || len(parts) != 3 {
		return "", false
	}
	header, ok := decodeSegment(parts[0])
	if !ok {
		return "", false
	}
	if alg, ok := stringOf(header["alg"]); !ok || alg != "HS256" {
		return "", false
	}
	signature, err := base64.RawURLEncoding.Strict().DecodeString(parts[2])
	if err != nil {
		return "", false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(parts[0] + "." + parts[1]))
	if !hmac.Equal(signature, mac.Sum(nil)) { // constant time
		return "", false
	}
	claims, ok := decodeSegment(parts[1])
	if !ok {
		return "", false
	}
	var exp *float64
	if json.Unmarshal(claims["exp"], &exp) != nil || exp == nil ||
		float64(now.UnixNano())/1e9 >= *exp {
		return "", false
	}
	sub, ok := stringOf(claims["sub"])
	if !ok || !isUUID(sub) || sub != strings.ToLower(sub) {
		return "", false
	}
	return sub, true
}

func reply(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write([]byte(body)) // a failed write means the client has gone
}

func newBenchHandler(key []byte, readSQL, writeSQL string, query payloadQuery) http.Handler {
	respond := func(w http.ResponseWriter, r *http.Request, sql string, args ...any) {
		payload, err := query(r.Context(), sql, args...)
		switch {
		case errors.Is(err, pgx.ErrNoRows) || (err == nil && payload == nil):
			reply(w, http.StatusNotFound, notFound)
		case err != nil:
			log.Printf("bench query failed: %v", err)
			reply(w, http.StatusServiceUnavailable, databaseError)
		default:
			reply(w, http.StatusOK, *payload)
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /bench/read", func(w http.ResponseWriter, r *http.Request) {
		sub, ok := subject(r.Header.Get("Authorization"), key, time.Now())
		if !ok {
			reply(w, http.StatusUnauthorized, unauthorized)
			return
		}
		respond(w, r, readSQL, sub)
	})
	mux.HandleFunc("POST /bench/claim", func(w http.ResponseWriter, r *http.Request) {
		sub, ok := subject(r.Header.Get("Authorization"), key, time.Now())
		if !ok {
			reply(w, http.StatusUnauthorized, unauthorized)
			return
		}
		idempotencyKey := r.Header.Get("Idempotency-Key")
		if !isUUID(idempotencyKey) {
			reply(w, http.StatusBadRequest, invalidKey)
			return
		}
		respond(w, r, writeSQL, sub, idempotencyKey)
	})

	// Outside the mux, so its own 404 and 405 responses carry the headers too.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})
}

func jwtKey() ([]byte, error) {
	value, err := required("JWT_KEY")
	if err != nil {
		return nil, err
	}
	for i := range len(value) {
		if value[i] > 0x7f {
			return nil, errors.New("JWT_KEY must be ASCII")
		}
	}
	return []byte(value), nil
}

func sqlFile(name string) (string, error) {
	path, err := required(name)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("%s: %w", name, err)
	}
	if strings.TrimSpace(string(data)) == "" {
		return "", errors.New(name + " is empty")
	}
	return string(data), nil
}

func runBench() error {
	databaseURL, err := required("DATABASE_URL")
	if err != nil {
		return err
	}
	portText, err := required("PORT")
	if err != nil {
		return err
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		return errors.New("PORT must be a number from 0 to 65535")
	}
	key, err := jwtKey()
	if err != nil {
		return err
	}
	readSQL, err := sqlFile("BENCH_READ_SQL")
	if err != nil {
		return err
	}
	writeSQL, err := sqlFile("BENCH_WRITE_SQL")
	if err != nil {
		return err
	}
	config, err := poolConfig(databaseURL)
	if err != nil {
		return err
	}
	// Like the Axum and Hono benchmark paths, use unnamed extended queries.
	config.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeExec
	pool, err := pgxpool.NewWithConfig(context.Background(), config) // connects on demand
	if err != nil {
		return err
	}
	defer pool.Close()

	listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.FormatUint(port, 10)))
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           newBenchHandler(key, readSQL, writeSQL, poolQuery(pool)),
		ReadHeaderTimeout: 10 * time.Second,
	}
	return server.Serve(listener)
}
