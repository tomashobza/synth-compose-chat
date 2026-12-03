//go:build integration

// Package testdb provides fixtures for integration tests against the compose Postgres and Redis.
package testdb

import (
	"context"
	"crypto/rand"
	"fmt"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func Pool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	url := env("TEST_DATABASE_URL", "postgres://chat:chat@localhost:5437/chat?sslmode=disable")
	pool, err := pgxpool.New(context.Background(), url)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	if err := pool.Ping(context.Background()); err != nil {
		t.Fatalf("postgres not reachable at %s (run `make deps-up`): %v", url, err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func Redis(t *testing.T) *redis.Client {
	t.Helper()
	opts, err := redis.ParseURL(env("TEST_REDIS_URL", "redis://localhost:6381/0"))
	if err != nil {
		t.Fatal(err)
	}
	rdb := redis.NewClient(opts)
	if err := rdb.Ping(context.Background()).Err(); err != nil {
		t.Fatalf("redis not reachable (run `make deps-up`): %v", err)
	}
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb
}

func UUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// User inserts a user row and returns its id; rows are unique per test so tests can run in parallel.
func User(t *testing.T, pool *pgxpool.Pool) string {
	t.Helper()
	id := UUID()
	_, err := pool.Exec(context.Background(),
		`INSERT INTO users (id, username, display_name, password_hash) VALUES ($1, $2, $2, 'x')`,
		id, "u-"+id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM users WHERE id = $1`, id)
	})
	return id
}

func Channel(t *testing.T, pool *pgxpool.Pool, owner string) string {
	t.Helper()
	id := UUID()
	_, err := pool.Exec(context.Background(),
		`INSERT INTO channels (id, name, created_by) VALUES ($1, $2, $3)`, id, "c-"+id, owner)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM channels WHERE id = $1`, id)
	})
	return id
}
