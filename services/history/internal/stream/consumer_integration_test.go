//go:build integration

package stream_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/compose-chat/compose-chat/services/history/internal/model"
	"github.com/compose-chat/compose-chat/services/history/internal/store"
	"github.com/compose-chat/compose-chat/services/history/internal/stream"
	"github.com/compose-chat/compose-chat/services/history/internal/testdb"
)

type flakyStore struct {
	*store.Store
	failures atomic.Int32
}

func (f *flakyStore) InsertMessage(ctx context.Context, m model.NewMessage) (bool, error) {
	if f.failures.Add(-1) >= 0 {
		return false, errors.New("transient")
	}
	return f.Store.InsertMessage(ctx, m)
}

type env struct {
	rdb     *redis.Client
	st      *store.Store
	opts    stream.Options
	channel string
	author  string
}

func setup(t *testing.T) env {
	t.Helper()
	pool := testdb.Pool(t)
	rdb := testdb.Redis(t)
	author := testdb.User(t, pool)
	suffix := testdb.UUID()
	opts := stream.Options{
		Stream:        "test:messages:" + suffix,
		DeadLetter:    "test:dead:" + suffix,
		Group:         "history",
		Consumer:      "c1",
		Batch:         10,
		Block:         50 * time.Millisecond,
		ClaimIdle:     20 * time.Millisecond,
		MaxDeliveries: 3,
	}
	t.Cleanup(func() { rdb.Del(context.Background(), opts.Stream, opts.DeadLetter) })
	return env{rdb: rdb, st: store.New(pool), opts: opts, channel: testdb.Channel(t, pool, author), author: author}
}

func (e env) publish(t *testing.T, payload string) string {
	t.Helper()
	id, err := e.rdb.XAdd(context.Background(), &redis.XAddArgs{
		Stream: e.opts.Stream, Values: map[string]any{stream.PayloadField: payload},
	}).Result()
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func (e env) message(t *testing.T, body string) (model.NewMessage, string) {
	m := model.NewMessage{ID: testdb.UUID(), ChannelID: e.channel, AuthorID: e.author, Body: body, CreatedAt: time.Now().UTC()}
	raw, _ := json.Marshal(m)
	return m, string(raw)
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func pendingCount(t *testing.T, e env) int64 {
	p, err := e.rdb.XPending(context.Background(), e.opts.Stream, e.opts.Group).Result()
	if err != nil {
		t.Fatal(err)
	}
	return p.Count
}

func TestConsumesAndAcks(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	c := stream.NewConsumer(e.rdb, e.st, e.opts, quiet())
	if err := c.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}
	if err := c.EnsureGroup(ctx); err != nil {
		t.Fatalf("EnsureGroup must be idempotent: %v", err)
	}
	m, raw := e.message(t, "hello stream")
	e.publish(t, raw)
	e.publish(t, raw) // duplicate delivery from a gateway retry

	if n, err := c.Poll(ctx); err != nil || n != 2 {
		t.Fatalf("poll: %d %v", n, err)
	}
	got, err := e.st.GetMessage(ctx, m.ID)
	if err != nil || got.Body != "hello stream" {
		t.Fatalf("stored: %+v %v", got, err)
	}
	if s := c.Stats(); s.Inserted != 1 || s.Duplicates != 1 {
		t.Fatalf("stats %+v", s)
	}
	if n := pendingCount(t, e); n != 0 {
		t.Fatalf("%d entries left pending", n)
	}
}

func TestPoisonEntriesAreDeadLettered(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	c := stream.NewConsumer(e.rdb, e.st, e.opts, quiet())
	if err := c.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}
	e.publish(t, "{not json")
	_, unknownChannel := e.message(t, "orphan")
	var orphan model.NewMessage
	_ = json.Unmarshal([]byte(unknownChannel), &orphan)
	orphan.ChannelID = testdb.UUID()
	raw, _ := json.Marshal(orphan)
	e.publish(t, string(raw))

	if _, err := c.Poll(ctx); err != nil {
		t.Fatal(err)
	}
	dead, err := e.rdb.XRange(ctx, e.opts.DeadLetter, "-", "+").Result()
	if err != nil || len(dead) != 2 {
		t.Fatalf("dead letters: %v %v", dead, err)
	}
	if dead[0].Values["reason"] == "" || dead[0].Values["sourceId"] == "" {
		t.Fatalf("dead letter missing metadata: %v", dead[0].Values)
	}
	if n := pendingCount(t, e); n != 0 {
		t.Fatalf("%d entries left pending", n)
	}
}

func TestTransientFailureIsRetriedByReclaim(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	flaky := &flakyStore{Store: e.st}
	flaky.failures.Store(1)
	c := stream.NewConsumer(e.rdb, flaky, e.opts, quiet())
	if err := c.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}
	m, raw := e.message(t, "eventually")
	e.publish(t, raw)
	if _, err := c.Poll(ctx); err != nil {
		t.Fatal(err)
	}
	if n := pendingCount(t, e); n != 1 {
		t.Fatalf("failed entry should stay pending, got %d", n)
	}
	time.Sleep(2 * e.opts.ClaimIdle)
	if err := c.Reclaim(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.GetMessage(ctx, m.ID); err != nil {
		t.Fatalf("not stored after reclaim: %v", err)
	}
	if n := pendingCount(t, e); n != 0 {
		t.Fatalf("%d entries left pending", n)
	}
}

func TestReclaimFromCrashedConsumerAndGiveUp(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	flaky := &flakyStore{Store: e.st}
	flaky.failures.Store(100)
	c := stream.NewConsumer(e.rdb, flaky, e.opts, quiet())
	if err := c.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}
	_, raw := e.message(t, "doomed")
	e.publish(t, raw)
	// Simulate a consumer that read the entry and died before acking.
	if err := e.rdb.XReadGroup(ctx, &redis.XReadGroupArgs{
		Group: e.opts.Group, Consumer: "crashed", Streams: []string{e.opts.Stream, ">"}, Count: 1,
	}).Err(); err != nil {
		t.Fatal(err)
	}
	for range int(e.opts.MaxDeliveries) + 1 {
		time.Sleep(2 * e.opts.ClaimIdle)
		if err := c.Reclaim(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if n := pendingCount(t, e); n != 0 {
		t.Fatalf("%d entries left pending", n)
	}
	if n, _ := e.rdb.XLen(ctx, e.opts.DeadLetter).Result(); n != 1 {
		t.Fatalf("expected 1 dead letter, got %d", n)
	}
}

func TestRunStopsOnCancel(t *testing.T) {
	e := setup(t)
	c := stream.NewConsumer(e.rdb, e.st, e.opts, quiet())
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- c.Run(ctx) }()
	m, raw := e.message(t, "via run")
	e.publish(t, raw)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := e.st.GetMessage(context.Background(), m.ID); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("message never persisted")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !c.Healthy(time.Now()) {
		t.Fatal("running consumer should be healthy")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop")
	}
}
