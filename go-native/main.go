// Command idle-game-go-native serves the anonymous GET /api/stages on loopback only,
// for a local comparison with the native Axum and Hono servers.
//
// Environment (all required): DATABASE_URL, PORT, CATALOG_PATH.
// With EQUAL_BENCH=1 it serves the bench routes instead (see README.md).
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Same body as the Axum servers.
const unavailable = `{"error":"서버에 연결할 수 없습니다.","code":"DATABASE_UNAVAILABLE"}`

func newHandler(c *catalog, fetch func(context.Context) ([]row, error)) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/stages", func(w http.ResponseWriter, r *http.Request) {
		status := http.StatusOK
		var body []byte
		rows, err := fetch(r.Context())
		if err == nil {
			body, err = encode(c.build(rows))
		}
		if err != nil {
			status, body = http.StatusServiceUnavailable, []byte(unavailable)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(status)
		_, _ = w.Write(body) // a failed write means the client has gone
	})
	return mux
}

func required(name string) (string, error) {
	value := os.Getenv(name)
	if value == "" {
		return "", errors.New(name + " is required")
	}
	return value, nil
}

func run() error {
	if os.Getenv("EQUAL_BENCH") == "1" {
		return runBench() // bench.go
	}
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
	catalogPath, err := required("CATALOG_PATH")
	if err != nil {
		return err
	}
	stages, err := loadCatalog(catalogPath)
	if err != nil {
		return fmt.Errorf("CATALOG_PATH: %w", err)
	}
	config, err := poolConfig(databaseURL)
	if err != nil {
		return err
	}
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
		Handler: newHandler(stages, func(ctx context.Context) ([]row, error) {
			rows, err := fetchRows(ctx, pool)
			if err != nil {
				log.Printf("stage query failed: %v", err)
			}
			return rows, err
		}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	return server.Serve(listener)
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
