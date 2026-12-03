package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"time"
)

type Config struct {
	HTTPAddr        string
	DatabaseURL     string
	RedisURL        string
	InternalToken   string
	StreamKey       string
	DeadLetterKey   string
	ConsumerGroup   string
	ConsumerName    string
	BatchSize       int64
	ClaimIdle       time.Duration
	MaxDeliveries   int64
	ShutdownTimeout time.Duration
}

func FromEnv(getenv func(string) string) (Config, error) {
	host, _ := os.Hostname()
	c := Config{
		HTTPAddr:        or(getenv("HTTP_ADDR"), ":8080"),
		DatabaseURL:     getenv("DATABASE_URL"),
		RedisURL:        or(getenv("REDIS_URL"), "redis://localhost:6379/0"),
		InternalToken:   getenv("INTERNAL_TOKEN"),
		StreamKey:       or(getenv("STREAM_KEY"), "chat:messages"),
		DeadLetterKey:   or(getenv("DEAD_LETTER_KEY"), "chat:messages:dead"),
		ConsumerGroup:   or(getenv("CONSUMER_GROUP"), "history"),
		ConsumerName:    or(getenv("CONSUMER_NAME"), or(host, "history")),
		ShutdownTimeout: 10 * time.Second,
	}
	if c.DatabaseURL == "" {
		return c, errors.New("DATABASE_URL is required")
	}
	var err error
	if c.BatchSize, err = intEnv(getenv, "STREAM_BATCH_SIZE", 100); err != nil {
		return c, err
	}
	if c.MaxDeliveries, err = intEnv(getenv, "STREAM_MAX_DELIVERIES", 5); err != nil {
		return c, err
	}
	idle, err := intEnv(getenv, "STREAM_CLAIM_IDLE_MS", 30_000)
	if err != nil {
		return c, err
	}
	c.ClaimIdle = time.Duration(idle) * time.Millisecond
	return c, nil
}

func or(v, fallback string) string {
	if v == "" {
		return fallback
	}
	return v
}

func intEnv(getenv func(string) string, key string, fallback int64) (int64, error) {
	raw := getenv(key)
	if raw == "" {
		return fallback, nil
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer, got %q", key, raw)
	}
	return v, nil
}
