package api

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/compose-chat/compose-chat/services/history/internal/cursor"
	"github.com/compose-chat/compose-chat/services/history/internal/model"
	"github.com/compose-chat/compose-chat/services/history/internal/store"
	"github.com/compose-chat/compose-chat/services/history/internal/stream"
)

// memStore mirrors the Postgres store's semantics closely enough to test handlers.
type memStore struct {
	mu        sync.Mutex
	msgs      []model.Message
	edits     map[string][]model.Edit
	reactions map[string][]model.Reaction
	pingErr   error
	lastPage  store.Page
	lastQuery store.SearchQuery
}

func newMemStore() *memStore {
	return &memStore{edits: map[string][]model.Edit{}, reactions: map[string][]model.Reaction{}}
}

func less(a, b cursor.Cursor) bool {
	if !a.CreatedAt.Equal(b.CreatedAt) {
		return a.CreatedAt.Before(b.CreatedAt)
	}
	return a.ID < b.ID
}

func posOf(m model.Message) cursor.Cursor { return cursor.Cursor{CreatedAt: m.CreatedAt, ID: m.ID} }

func (s *memStore) add(m model.Message) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m.Reactions = []model.Reaction{}
	s.msgs = append(s.msgs, m)
	slices.SortFunc(s.msgs, func(a, b model.Message) int {
		if less(posOf(a), posOf(b)) {
			return -1
		}
		return 1
	})
}

func (s *memStore) find(id string) (*model.Message, error) {
	for i := range s.msgs {
		if s.msgs[i].ID == id {
			return &s.msgs[i], nil
		}
	}
	return nil, model.ErrNotFound
}

func (s *memStore) Ping(context.Context) error { return s.pingErr }

func (s *memStore) ListMessages(_ context.Context, channelID string, p store.Page) ([]model.Message, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastPage = p
	var in []model.Message
	for _, m := range s.msgs {
		if m.ChannelID != channelID {
			continue
		}
		if p.After != nil && !less(*p.After, posOf(m)) {
			continue
		}
		if p.Before != nil && !less(posOf(m), *p.Before) {
			continue
		}
		m.Reactions = append([]model.Reaction{}, s.reactions[m.ID]...)
		in = append(in, m)
	}
	if len(in) <= p.Limit {
		return in, false, nil
	}
	if p.After != nil {
		return in[:p.Limit], true, nil
	}
	return in[len(in)-p.Limit:], true, nil
}

func (s *memStore) CursorFor(_ context.Context, channelID, id string) (cursor.Cursor, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.find(id)
	if err != nil || m.ChannelID != channelID {
		return cursor.Cursor{}, model.ErrNotFound
	}
	return posOf(*m), nil
}

func (s *memStore) GetMessage(_ context.Context, id string) (model.Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.find(id)
	if err != nil {
		return model.Message{}, err
	}
	out := *m
	out.Reactions = append([]model.Reaction{}, s.reactions[id]...)
	return out, nil
}

func (s *memStore) EditMessage(_ context.Context, id, actor, body string, flagged bool) (model.Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.find(id)
	switch {
	case err != nil:
		return model.Message{}, err
	case m.Deleted():
		return model.Message{}, model.ErrDeleted
	case m.AuthorID != actor:
		return model.Message{}, model.ErrForbidden
	}
	now := time.Now().UTC()
	s.edits[id] = append(s.edits[id], model.Edit{PreviousBody: m.Body, EditedAt: now})
	m.Body, m.Flagged, m.EditedAt = body, flagged, &now
	return *m, nil
}

func (s *memStore) DeleteMessage(_ context.Context, id, actor string, privileged bool) (model.Message, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.find(id)
	if err != nil {
		return model.Message{}, err
	}
	if !privileged && m.AuthorID != actor {
		return model.Message{}, model.ErrForbidden
	}
	if !m.Deleted() {
		now := time.Now().UTC()
		m.Body, m.DeletedAt = "", &now
	}
	return *m, nil
}

func (s *memStore) ListEdits(_ context.Context, id string) ([]model.Edit, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.find(id); err != nil {
		return nil, err
	}
	return append([]model.Edit{}, s.edits[id]...), nil
}

func (s *memStore) react(id, user, emoji string, add bool) ([]model.Reaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.find(id)
	if err != nil {
		return nil, err
	}
	if m.Deleted() {
		return nil, model.ErrDeleted
	}
	rs := s.reactions[id]
	i := slices.IndexFunc(rs, func(r model.Reaction) bool { return r.Emoji == emoji })
	if add {
		if i < 0 {
			rs = append(rs, model.Reaction{Emoji: emoji})
			i = len(rs) - 1
		}
		if !slices.Contains(rs[i].UserIDs, user) {
			rs[i].UserIDs = append(rs[i].UserIDs, user)
			rs[i].Count++
		}
	} else if i >= 0 {
		if j := slices.Index(rs[i].UserIDs, user); j >= 0 {
			rs[i].UserIDs = slices.Delete(rs[i].UserIDs, j, j+1)
			rs[i].Count--
		}
		if rs[i].Count == 0 {
			rs = slices.Delete(rs, i, i+1)
		}
	}
	s.reactions[id] = rs
	return append([]model.Reaction{}, rs...), nil
}

func (s *memStore) AddReaction(_ context.Context, id, user, emoji string) ([]model.Reaction, error) {
	return s.react(id, user, emoji, true)
}

func (s *memStore) RemoveReaction(_ context.Context, id, user, emoji string) ([]model.Reaction, error) {
	return s.react(id, user, emoji, false)
}

func (s *memStore) Search(_ context.Context, q store.SearchQuery) ([]model.SearchHit, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastQuery = q
	if q.Query == "explode" {
		return nil, false, errors.New("boom")
	}
	var hits []model.SearchHit
	for i := len(s.msgs) - 1; i >= 0; i-- {
		m := s.msgs[i]
		if !slices.Contains(q.ChannelIDs, m.ChannelID) || m.Deleted() || !strings.Contains(m.Body, q.Query) {
			continue
		}
		if q.Before != nil && !less(posOf(m), *q.Before) {
			continue
		}
		hits = append(hits, model.SearchHit{Message: m, Headline: m.Body})
	}
	if len(hits) > q.Limit {
		return hits[:q.Limit], true, nil
	}
	return hits, false, nil
}

type fakeConsumer struct{ healthy bool }

func (c fakeConsumer) Healthy(time.Time) bool { return c.healthy }
func (c fakeConsumer) Stats() stream.Stats    { return stream.Stats{Inserted: 3} }
