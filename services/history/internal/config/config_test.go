package config

import (
	"testing"
	"time"
)

func env(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestDefaults(t *testing.T) {
	c, err := FromEnv(env(map[string]string{"DATABASE_URL": "postgres://x"}))
	if err != nil {
		t.Fatal(err)
	}
	if c.HTTPAddr != ":8080" || c.StreamKey != "chat:messages" || c.ConsumerGroup != "history" {
		t.Fatalf("unexpected defaults: %+v", c)
	}
	if c.BatchSize != 100 || c.MaxDeliveries != 5 || c.ClaimIdle != 30*time.Second {
		t.Fatalf("unexpected numeric defaults: %+v", c)
	}
	if c.ConsumerName == "" {
		t.Fatal("consumer name must default to something")
	}
}

func TestRequiresDatabaseURL(t *testing.T) {
	if _, err := FromEnv(env(nil)); err == nil {
		t.Fatal("expected error")
	}
}

func TestOverridesAndValidation(t *testing.T) {
	c, err := FromEnv(env(map[string]string{
		"DATABASE_URL": "postgres://x", "STREAM_BATCH_SIZE": "7", "STREAM_CLAIM_IDLE_MS": "250",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if c.BatchSize != 7 || c.ClaimIdle != 250*time.Millisecond {
		t.Fatalf("overrides not applied: %+v", c)
	}
	for _, bad := range []string{"0", "-1", "abc"} {
		if _, err := FromEnv(env(map[string]string{"DATABASE_URL": "x", "STREAM_MAX_DELIVERIES": bad})); err == nil {
			t.Errorf("STREAM_MAX_DELIVERIES=%q should be rejected", bad)
		}
	}
}
