package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	poolMax    = 10
	stageQuery = "SELECT * FROM game.stages"
)

var errNotLoopback = errors.New("DATABASE_URL must use a loopback host without host overrides")

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

// poolConfig accepts only a postgres URL that can reach nothing but this machine.
// Errors never include the URL, which carries the password.
func poolConfig(databaseURL string) (*pgxpool.Config, error) {
	u, err := url.Parse(databaseURL)
	if err != nil {
		return nil, errors.New("DATABASE_URL is not a valid URL")
	}
	if (u.Scheme != "postgres" && u.Scheme != "postgresql") || !isLoopbackHost(u.Hostname()) {
		return nil, errNotLoopback
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return nil, errors.New("DATABASE_URL has an invalid query string")
	}
	for key := range query {
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "host", "hostaddr", "service", "servicefile":
			return nil, errNotLoopback
		}
	}

	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, errors.New("DATABASE_URL could not be parsed by pgx")
	}
	conn := &config.ConnConfig.Config
	// pgx also merges PG* variables and service files, so check what it resolved to.
	if !isLoopbackHost(conn.Host) {
		return nil, errNotLoopback
	}
	for _, fallback := range conn.Fallbacks {
		if !isLoopbackHost(fallback.Host) {
			return nil, errNotLoopback
		}
	}
	// Plain TCP like the native Axum server's NoTls; this also drops sslmode retries.
	conn.TLSConfig = nil
	conn.Fallbacks = nil
	// Last guard, on the resolved address: "localhost" must not dial anywhere else.
	dial := conn.DialFunc
	conn.DialFunc = func(ctx context.Context, network, address string) (net.Conn, error) {
		target, err := netip.ParseAddrPort(address)
		if err != nil || !target.Addr().IsLoopback() {
			return nil, errNotLoopback
		}
		return dial(ctx, network, address)
	}

	config.MaxConns = poolMax
	config.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	return config, nil
}

// fetchRows reads the stage table. In simple protocol every value arrives as text.
func fetchRows(ctx context.Context, pool *pgxpool.Pool) ([]row, error) {
	result, err := pool.Query(ctx, stageQuery)
	if err != nil {
		return nil, err
	}
	defer result.Close()

	var names []string
	for _, field := range result.FieldDescriptions() {
		names = append(names, field.Name)
	}
	var rows []row
	for result.Next() {
		item, err := parseRow(names, result.RawValues())
		if err != nil {
			return nil, err
		}
		rows = append(rows, item)
	}
	return rows, result.Err()
}
