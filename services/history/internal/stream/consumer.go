// Package stream consumes new chat messages from a Redis stream into the store.
//
// Delivery is at-least-once: entries are acknowledged only after they are
// persisted (inserts are idempotent), stuck entries are reclaimed from dead
// consumers, and entries that keep failing go to a dead-letter stream.
package stream

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/compose-chat/compose-chat/services/history/internal/model"
)

const PayloadField = "payload"

type Inserter interface {
	InsertMessage(ctx context.Context, m model.NewMessage) (bool, error)
}

type Options struct {
	Stream        string
	DeadLetter    string
	Group         string
	Consumer      string
	Batch         int64
	Block         time.Duration
	ClaimIdle     time.Duration
	ClaimInterval time.Duration
	MaxDeliveries int64
}

type Stats struct {
	Inserted     int64 `json:"inserted"`
	Duplicates   int64 `json:"duplicates"`
	DeadLettered int64 `json:"deadLettered"`
	Failures     int64 `json:"failures"`
}

type Consumer struct {
	rdb   *redis.Client
	store Inserter
	opts  Options
	log   *slog.Logger

	inserted, duplicates, deadLettered, failures atomic.Int64
	lastPoll                                     atomic.Int64
}

func NewConsumer(rdb *redis.Client, store Inserter, opts Options, log *slog.Logger) *Consumer {
	if opts.Block <= 0 {
		opts.Block = 2 * time.Second
	}
	if opts.ClaimInterval <= 0 {
		opts.ClaimInterval = opts.ClaimIdle / 2
	}
	return &Consumer{rdb: rdb, store: store, opts: opts, log: log}
}

func (c *Consumer) Stats() Stats {
	return Stats{
		Inserted:     c.inserted.Load(),
		Duplicates:   c.duplicates.Load(),
		DeadLettered: c.deadLettered.Load(),
		Failures:     c.failures.Load(),
	}
}

// Healthy reports whether the read loop has polled recently.
func (c *Consumer) Healthy(now time.Time) bool {
	last := c.lastPoll.Load()
	return last != 0 && now.Sub(time.UnixMilli(last)) < 3*c.opts.Block+5*time.Second
}

func (c *Consumer) EnsureGroup(ctx context.Context) error {
	err := c.rdb.XGroupCreateMkStream(ctx, c.opts.Stream, c.opts.Group, "0").Err()
	if err != nil && !strings.HasPrefix(err.Error(), "BUSYGROUP") {
		return fmt.Errorf("create consumer group: %w", err)
	}
	return nil
}

func (c *Consumer) Run(ctx context.Context) error {
	if err := c.EnsureGroup(ctx); err != nil {
		return err
	}
	nextClaim := time.Now()
	for ctx.Err() == nil {
		c.lastPoll.Store(time.Now().UnixMilli())
		if time.Now().After(nextClaim) {
			if err := c.Reclaim(ctx); err != nil && ctx.Err() == nil {
				c.log.Warn("reclaim failed", "err", err)
			}
			nextClaim = time.Now().Add(c.opts.ClaimInterval)
		}
		if _, err := c.Poll(ctx); err != nil && ctx.Err() == nil {
			c.log.Warn("stream read failed", "err", err)
			sleep(ctx, time.Second)
		}
	}
	return nil
}

// Poll reads and processes one batch of new entries, returning how many it saw.
func (c *Consumer) Poll(ctx context.Context) (int, error) {
	res, err := c.rdb.XReadGroup(ctx, &redis.XReadGroupArgs{
		Group:    c.opts.Group,
		Consumer: c.opts.Consumer,
		Streams:  []string{c.opts.Stream, ">"},
		Count:    c.opts.Batch,
		Block:    c.opts.Block,
	}).Result()
	if errors.Is(err, redis.Nil) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	n := 0
	for _, s := range res {
		n += len(s.Messages)
		c.handle(ctx, s.Messages)
	}
	return n, nil
}

// Reclaim takes over entries that sat unacknowledged for ClaimIdle, e.g. after
// a consumer crashed or a database write failed transiently.
func (c *Consumer) Reclaim(ctx context.Context) error {
	pending, err := c.rdb.XPendingExt(ctx, &redis.XPendingExtArgs{
		Stream: c.opts.Stream,
		Group:  c.opts.Group,
		Idle:   c.opts.ClaimIdle,
		Start:  "-",
		End:    "+",
		Count:  c.opts.Batch,
	}).Result()
	if err != nil {
		return err
	}
	var retry []string
	for _, p := range pending {
		if p.RetryCount < c.opts.MaxDeliveries {
			retry = append(retry, p.ID)
			continue
		}
		entries, err := c.rdb.XRangeN(ctx, c.opts.Stream, p.ID, p.ID, 1).Result()
		if err != nil {
			return err
		}
		reason := fmt.Sprintf("exceeded %d deliveries", c.opts.MaxDeliveries)
		if len(entries) == 0 {
			// Trimmed away; nothing left to dead-letter, just drop it from the PEL.
			c.ack(ctx, p.ID)
			continue
		}
		c.deadLetter(ctx, entries[0], reason)
	}
	if len(retry) == 0 {
		return nil
	}
	claimed, err := c.rdb.XClaim(ctx, &redis.XClaimArgs{
		Stream:   c.opts.Stream,
		Group:    c.opts.Group,
		Consumer: c.opts.Consumer,
		MinIdle:  c.opts.ClaimIdle,
		Messages: retry,
	}).Result()
	if err != nil {
		return err
	}
	c.handle(ctx, claimed)
	return nil
}

func (c *Consumer) handle(ctx context.Context, entries []redis.XMessage) {
	for _, e := range entries {
		msg, err := Decode(e.Values)
		if err != nil {
			c.deadLetter(ctx, e, err.Error())
			continue
		}
		inserted, err := c.store.InsertMessage(ctx, msg)
		switch {
		case errors.Is(err, model.ErrInvalid):
			c.deadLetter(ctx, e, err.Error())
		case err != nil:
			c.failures.Add(1)
			c.log.Warn("insert failed, will retry", "entry", e.ID, "message", msg.ID, "err", err)
		default:
			if inserted {
				c.inserted.Add(1)
			} else {
				c.duplicates.Add(1)
			}
			c.ack(ctx, e.ID)
		}
	}
}

func (c *Consumer) ack(ctx context.Context, id string) {
	if err := c.rdb.XAck(ctx, c.opts.Stream, c.opts.Group, id).Err(); err != nil {
		c.log.Warn("ack failed", "entry", id, "err", err)
	}
}

func (c *Consumer) deadLetter(ctx context.Context, e redis.XMessage, reason string) {
	payload, _ := e.Values[PayloadField].(string)
	err := c.rdb.XAdd(ctx, &redis.XAddArgs{
		Stream: c.opts.DeadLetter,
		MaxLen: 10_000,
		Approx: true,
		Values: map[string]any{"sourceId": e.ID, "reason": reason, PayloadField: payload},
	}).Err()
	if err != nil {
		// Leave it pending; the next reclaim pass will try again.
		c.log.Error("dead-letter failed", "entry", e.ID, "err", err)
		return
	}
	c.deadLettered.Add(1)
	c.log.Warn("entry dead-lettered", "entry", e.ID, "reason", reason)
	c.ack(ctx, e.ID)
}

// Decode parses and validates a stream entry produced by the gateway.
func Decode(values map[string]any) (model.NewMessage, error) {
	var m model.NewMessage
	raw, ok := values[PayloadField].(string)
	if !ok {
		return m, fmt.Errorf("entry has no %q field", PayloadField)
	}
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return m, fmt.Errorf("decode payload: %w", err)
	}
	if err := m.Validate(); err != nil {
		return m, err
	}
	return m, nil
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
