//go:build integration

package store_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/compose-chat/compose-chat/services/history/internal/cursor"
	"github.com/compose-chat/compose-chat/services/history/internal/model"
	"github.com/compose-chat/compose-chat/services/history/internal/store"
	"github.com/compose-chat/compose-chat/services/history/internal/testdb"
)

type fixture struct {
	st      *store.Store
	ctx     context.Context
	alice   string
	bob     string
	channel string
}

func setup(t *testing.T) fixture {
	t.Helper()
	pool := testdb.Pool(t)
	alice := testdb.User(t, pool)
	return fixture{
		st:      store.New(pool),
		ctx:     context.Background(),
		alice:   alice,
		bob:     testdb.User(t, pool),
		channel: testdb.Channel(t, pool, alice),
	}
}

func (f fixture) insert(t *testing.T, body string, at time.Time) model.NewMessage {
	t.Helper()
	m := model.NewMessage{
		ID: testdb.UUID(), ChannelID: f.channel, AuthorID: f.alice, Body: body, CreatedAt: at,
	}
	ok, err := f.st.InsertMessage(f.ctx, m)
	if err != nil || !ok {
		t.Fatalf("insert %q: %v %v", body, ok, err)
	}
	return m
}

func TestInsertIsIdempotent(t *testing.T) {
	f := setup(t)
	m := f.insert(t, "hello", time.Now())
	ok, err := f.st.InsertMessage(f.ctx, m)
	if err != nil || ok {
		t.Fatalf("duplicate insert: ok=%v err=%v", ok, err)
	}
}

func TestInsertUnknownChannelIsPermanent(t *testing.T) {
	f := setup(t)
	_, err := f.st.InsertMessage(f.ctx, model.NewMessage{
		ID: testdb.UUID(), ChannelID: testdb.UUID(), AuthorID: f.alice, Body: "x", CreatedAt: time.Now(),
	})
	if !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("want ErrInvalid, got %v", err)
	}
}

func TestPaginationBothDirections(t *testing.T) {
	f := setup(t)
	base := time.Now().UTC().Truncate(time.Microsecond)
	var ids []string
	for i := range 12 {
		// Two messages share each timestamp to exercise the id tie-breaker.
		ids = append(ids, f.insert(t, fmt.Sprintf("m%02d", i), base.Add(time.Duration(i/2)*time.Millisecond)).ID)
	}

	latest, more, err := f.st.ListMessages(f.ctx, f.channel, store.Page{Limit: 5})
	if err != nil || !more || len(latest) != 5 {
		t.Fatalf("latest: %d more=%v err=%v", len(latest), more, err)
	}
	var walked []model.Message
	walked = append(walked, latest...)
	before := &cursor.Cursor{CreatedAt: latest[0].CreatedAt, ID: latest[0].ID}
	for more {
		var page []model.Message
		page, more, err = f.st.ListMessages(f.ctx, f.channel, store.Page{Before: before, Limit: 5})
		if err != nil {
			t.Fatal(err)
		}
		walked = append(page, walked...)
		before = &cursor.Cursor{CreatedAt: page[0].CreatedAt, ID: page[0].ID}
	}
	if len(walked) != 12 {
		t.Fatalf("walked %d messages", len(walked))
	}
	for i := 1; i < len(walked); i++ {
		a, b := walked[i-1], walked[i]
		if b.CreatedAt.Before(a.CreatedAt) || (b.CreatedAt.Equal(a.CreatedAt) && b.ID < a.ID) {
			t.Fatalf("out of order at %d", i)
		}
	}

	c, err := f.st.CursorFor(f.ctx, f.channel, walked[3].ID)
	if err != nil {
		t.Fatal(err)
	}
	after, more, err := f.st.ListMessages(f.ctx, f.channel, store.Page{After: &c, Limit: 4})
	if err != nil || !more || len(after) != 4 || after[0].ID != walked[4].ID {
		t.Fatalf("after: %v more=%v err=%v", after, more, err)
	}
	if _, err := f.st.CursorFor(f.ctx, testdb.UUID(), walked[3].ID); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("cursor in wrong channel: %v", err)
	}
}

func TestPageSizeIsClamped(t *testing.T) {
	f := setup(t)
	f.insert(t, "only", time.Now())
	msgs, more, err := f.st.ListMessages(f.ctx, f.channel, store.Page{Limit: 10_000})
	if err != nil || more || len(msgs) != 1 {
		t.Fatalf("%v %v %v", msgs, more, err)
	}
}

func TestEditAndHistory(t *testing.T) {
	f := setup(t)
	m := f.insert(t, "frist", time.Now())
	if _, err := f.st.EditMessage(f.ctx, m.ID, f.bob, "hijack", false); !errors.Is(err, model.ErrForbidden) {
		t.Fatalf("foreign edit: %v", err)
	}
	got, err := f.st.EditMessage(f.ctx, m.ID, f.alice, "first", false)
	if err != nil || got.Body != "first" || got.EditedAt == nil {
		t.Fatalf("edit: %+v %v", got, err)
	}
	// A no-op edit must not add an edit record.
	if _, err := f.st.EditMessage(f.ctx, m.ID, f.alice, "first", false); err != nil {
		t.Fatal(err)
	}
	edits, err := f.st.ListEdits(f.ctx, m.ID)
	if err != nil || len(edits) != 1 || edits[0].PreviousBody != "frist" {
		t.Fatalf("edits: %+v %v", edits, err)
	}
	if _, err := f.st.EditMessage(f.ctx, testdb.UUID(), f.alice, "x", false); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("missing: %v", err)
	}
}

func TestDeleteIsSoftAndWipesContent(t *testing.T) {
	f := setup(t)
	m := f.insert(t, "secret", time.Now())
	if _, err := f.st.AddReaction(f.ctx, m.ID, f.bob, "👀"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.EditMessage(f.ctx, m.ID, f.alice, "secret v2", false); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.DeleteMessage(f.ctx, m.ID, f.bob, false); !errors.Is(err, model.ErrForbidden) {
		t.Fatalf("foreign delete: %v", err)
	}
	got, err := f.st.DeleteMessage(f.ctx, m.ID, f.bob, true)
	if err != nil || got.DeletedAt == nil || got.Body != "" || len(got.Reactions) != 0 {
		t.Fatalf("delete: %+v %v", got, err)
	}
	again, err := f.st.DeleteMessage(f.ctx, m.ID, f.alice, false)
	if err != nil || !again.DeletedAt.Equal(*got.DeletedAt) {
		t.Fatalf("second delete should be a no-op: %+v %v", again, err)
	}
	if edits, _ := f.st.ListEdits(f.ctx, m.ID); len(edits) != 0 {
		t.Fatalf("edits survived delete: %v", edits)
	}
	if _, err := f.st.EditMessage(f.ctx, m.ID, f.alice, "x", false); !errors.Is(err, model.ErrDeleted) {
		t.Fatalf("edit after delete: %v", err)
	}
	if _, err := f.st.AddReaction(f.ctx, m.ID, f.alice, "👍"); !errors.Is(err, model.ErrDeleted) {
		t.Fatalf("react after delete: %v", err)
	}
	msgs, _, _ := f.st.ListMessages(f.ctx, f.channel, store.Page{})
	if len(msgs) != 1 || !msgs[0].Deleted() {
		t.Fatalf("tombstone missing from timeline: %+v", msgs)
	}
}

func TestReactionsAggregate(t *testing.T) {
	f := setup(t)
	m := f.insert(t, "ship it", time.Now())
	for _, r := range []struct{ user, emoji string }{
		{f.alice, "🚀"}, {f.bob, "🚀"}, {f.bob, "🚀"}, {f.alice, "👍"},
	} {
		if _, err := f.st.AddReaction(f.ctx, m.ID, r.user, r.emoji); err != nil {
			t.Fatal(err)
		}
	}
	got, err := f.st.GetMessage(f.ctx, m.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Reactions) != 2 || got.Reactions[0].Emoji != "🚀" || got.Reactions[0].Count != 2 {
		t.Fatalf("reactions: %+v", got.Reactions)
	}
	rs, err := f.st.RemoveReaction(f.ctx, m.ID, f.alice, "🚀")
	if err != nil || rs[0].Count != 1 || rs[0].UserIDs[0] != f.bob {
		t.Fatalf("after remove: %+v %v", rs, err)
	}
	if _, err := f.st.AddReaction(f.ctx, m.ID, testdb.UUID(), "🚀"); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("unknown user: %v", err)
	}
}

func TestSearch(t *testing.T) {
	f := setup(t)
	now := time.Now()
	f.insert(t, "deploying the payments service now", now)
	f.insert(t, "lunch?", now.Add(time.Millisecond))
	f.insert(t, "the payment deploy failed", now.Add(2*time.Millisecond))
	gone := f.insert(t, "deploy notes", now.Add(3*time.Millisecond))
	if _, err := f.st.DeleteMessage(f.ctx, gone.ID, f.alice, false); err != nil {
		t.Fatal(err)
	}

	hits, more, err := f.st.Search(f.ctx, store.SearchQuery{Query: "deploy payment", ChannelIDs: []string{f.channel}, Limit: 1})
	if err != nil || !more || len(hits) != 1 || hits[0].Body != "the payment deploy failed" {
		t.Fatalf("hits=%+v more=%v err=%v", hits, more, err)
	}
	if hits[0].Headline == "" {
		t.Fatal("expected a headline")
	}
	next := &cursor.Cursor{CreatedAt: hits[0].CreatedAt, ID: hits[0].ID}
	hits, more, err = f.st.Search(f.ctx, store.SearchQuery{Query: "deploy payment", ChannelIDs: []string{f.channel}, Before: next})
	if err != nil || more || len(hits) != 1 {
		t.Fatalf("page 2: %+v %v %v", hits, more, err)
	}
	hits, _, err = f.st.Search(f.ctx, store.SearchQuery{Query: "deploy", ChannelIDs: []string{testdb.UUID()}})
	if err != nil || len(hits) != 0 {
		t.Fatalf("other channel leaked: %+v %v", hits, err)
	}
	hits, _, err = f.st.Search(f.ctx, store.SearchQuery{Query: `"unbalanced`, ChannelIDs: []string{f.channel}})
	if err != nil {
		t.Fatalf("websearch syntax must not error: %v", err)
	}
	_ = hits
}
