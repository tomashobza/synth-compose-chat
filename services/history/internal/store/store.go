// Package store persists messages, edits and reactions in Postgres.
package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/compose-chat/compose-chat/services/history/internal/cursor"
	"github.com/compose-chat/compose-chat/services/history/internal/model"
)

const (
	MaxPageSize     = 100
	DefaultPageSize = 50
)

type Store struct {
	pool *pgxpool.Pool
}

func New(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

func Connect(ctx context.Context, url string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, fmt.Errorf("parse database url: %w", err)
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("connect postgres: %w", err)
	}
	return New(pool), nil
}

func (s *Store) Close()                         { s.pool.Close() }
func (s *Store) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }

// Page selects a window of a timeline. At most one of Before/After is set;
// neither means "the latest messages".
type Page struct {
	Before *cursor.Cursor
	After  *cursor.Cursor
	Limit  int
}

func (p Page) limit() int {
	switch {
	case p.Limit <= 0:
		return DefaultPageSize
	case p.Limit > MaxPageSize:
		return MaxPageSize
	}
	return p.Limit
}

var messageColumns = prefixed("")

func scanMessage(row pgx.Row) (model.Message, error) {
	var m model.Message
	err := row.Scan(&m.ID, &m.ChannelID, &m.AuthorID, &m.Body, &m.Flagged, &m.CreatedAt, &m.EditedAt, &m.DeletedAt)
	m.CreatedAt = m.CreatedAt.UTC()
	m.Reactions = []model.Reaction{}
	return m, err
}

// InsertMessage is idempotent: redelivered stream entries report inserted=false.
func (s *Store) InsertMessage(ctx context.Context, m model.NewMessage) (bool, error) {
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO messages (id, channel_id, author_id, body, flagged, created_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (id) DO NOTHING`,
		m.ID, m.ChannelID, m.AuthorID, m.Body, m.Flagged, m.CreatedAt)
	if err != nil {
		var pgErr *pgconn.PgError
		// Foreign-key and check violations will never succeed on retry.
		if errors.As(err, &pgErr) && (pgErr.Code == "23503" || pgErr.Code == "22P02" || pgErr.Code == "23514") {
			return false, fmt.Errorf("%w: %s", model.ErrInvalid, pgErr.Message)
		}
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

func (s *Store) ListMessages(ctx context.Context, channelID string, p Page) ([]model.Message, bool, error) {
	limit := p.limit()
	var rows pgx.Rows
	var err error
	switch {
	case p.After != nil:
		rows, err = s.pool.Query(ctx, `
			SELECT `+messageColumns+` FROM messages
			WHERE channel_id = $1 AND (created_at, id) > ($2, $3::uuid)
			ORDER BY created_at, id LIMIT $4`,
			channelID, p.After.CreatedAt, p.After.ID, limit+1)
	case p.Before != nil:
		rows, err = s.pool.Query(ctx, `
			SELECT `+messageColumns+` FROM messages
			WHERE channel_id = $1 AND (created_at, id) < ($2, $3::uuid)
			ORDER BY created_at DESC, id DESC LIMIT $4`,
			channelID, p.Before.CreatedAt, p.Before.ID, limit+1)
	default:
		rows, err = s.pool.Query(ctx, `
			SELECT `+messageColumns+` FROM messages
			WHERE channel_id = $1
			ORDER BY created_at DESC, id DESC LIMIT $2`,
			channelID, limit+1)
	}
	if err != nil {
		return nil, false, err
	}
	msgs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (model.Message, error) { return scanMessage(r) })
	if err != nil {
		return nil, false, err
	}
	more := len(msgs) > limit
	if more {
		msgs = msgs[:limit]
	}
	if p.After == nil {
		for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
			msgs[i], msgs[j] = msgs[j], msgs[i]
		}
	}
	if err := s.attachReactions(ctx, msgs); err != nil {
		return nil, false, err
	}
	return msgs, more, nil
}

func (s *Store) attachReactions(ctx context.Context, msgs []model.Message) error {
	if len(msgs) == 0 {
		return nil
	}
	ids := make([]string, 0, len(msgs))
	index := make(map[string]int, len(msgs))
	for i := range msgs {
		if msgs[i].Deleted() {
			continue
		}
		ids = append(ids, msgs[i].ID)
		index[msgs[i].ID] = i
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT message_id::text, emoji, count(*), array_agg(user_id::text ORDER BY created_at)
		FROM reactions WHERE message_id = ANY($1::uuid[])
		GROUP BY message_id, emoji
		ORDER BY message_id, min(created_at), emoji`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var r model.Reaction
		if err := rows.Scan(&id, &r.Emoji, &r.Count, &r.UserIDs); err != nil {
			return err
		}
		i := index[id]
		msgs[i].Reactions = append(msgs[i].Reactions, r)
	}
	return rows.Err()
}

func (s *Store) GetMessage(ctx context.Context, id string) (model.Message, error) {
	m, err := scanMessage(s.pool.QueryRow(ctx, `SELECT `+messageColumns+` FROM messages WHERE id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return m, model.ErrNotFound
	}
	if err != nil {
		return m, err
	}
	msgs := []model.Message{m}
	if err := s.attachReactions(ctx, msgs); err != nil {
		return m, err
	}
	return msgs[0], nil
}

// CursorFor turns a message id into a timeline position, used for reconnect backfill.
func (s *Store) CursorFor(ctx context.Context, channelID, messageID string) (cursor.Cursor, error) {
	var c cursor.Cursor
	err := s.pool.QueryRow(ctx,
		`SELECT created_at, id::text FROM messages WHERE id = $1 AND channel_id = $2`,
		messageID, channelID).Scan(&c.CreatedAt, &c.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, model.ErrNotFound
	}
	return c, err
}

func (s *Store) withLockedMessage(ctx context.Context, id string, fn func(pgx.Tx, *model.Message) error) (model.Message, error) {
	var out model.Message
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		m, err := scanMessage(tx.QueryRow(ctx, `SELECT `+messageColumns+` FROM messages WHERE id = $1 FOR UPDATE`, id))
		if errors.Is(err, pgx.ErrNoRows) {
			return model.ErrNotFound
		}
		if err != nil {
			return err
		}
		if err := fn(tx, &m); err != nil {
			return err
		}
		out = m
		return nil
	})
	if err != nil {
		return out, err
	}
	msgs := []model.Message{out}
	if err := s.attachReactions(ctx, msgs); err != nil {
		return out, err
	}
	return msgs[0], nil
}

func (s *Store) EditMessage(ctx context.Context, id, actorID, body string, flagged bool) (model.Message, error) {
	return s.withLockedMessage(ctx, id, func(tx pgx.Tx, m *model.Message) error {
		switch {
		case m.Deleted():
			return model.ErrDeleted
		case m.AuthorID != actorID:
			return model.ErrForbidden
		case m.Body == body && m.Flagged == flagged:
			return nil
		}
		now := dbNow()
		if _, err := tx.Exec(ctx,
			`INSERT INTO message_edits (message_id, previous_body, edited_at) VALUES ($1, $2, $3)`,
			id, m.Body, now); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE messages SET body = $2, flagged = $3, edited_at = $4 WHERE id = $1`,
			id, body, flagged, now); err != nil {
			return err
		}
		m.Body, m.Flagged, m.EditedAt = body, flagged, &now
		return nil
	})
}

// DeleteMessage soft-deletes so timelines keep a tombstone; content and edit
// history are wiped. privileged lets channel owners remove others' messages.
func (s *Store) DeleteMessage(ctx context.Context, id, actorID string, privileged bool) (model.Message, error) {
	return s.withLockedMessage(ctx, id, func(tx pgx.Tx, m *model.Message) error {
		if !privileged && m.AuthorID != actorID {
			return model.ErrForbidden
		}
		if m.Deleted() {
			return nil
		}
		now := dbNow()
		if _, err := tx.Exec(ctx, `DELETE FROM message_edits WHERE message_id = $1`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM reactions WHERE message_id = $1`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE messages SET body = '', deleted_at = $2 WHERE id = $1`, id, now); err != nil {
			return err
		}
		m.Body, m.DeletedAt = "", &now
		return nil
	})
}

func (s *Store) ListEdits(ctx context.Context, id string) ([]model.Edit, error) {
	if _, err := s.GetMessage(ctx, id); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx,
		`SELECT previous_body, edited_at FROM message_edits WHERE message_id = $1 ORDER BY edited_at`, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (model.Edit, error) {
		var e model.Edit
		err := r.Scan(&e.PreviousBody, &e.EditedAt)
		e.EditedAt = e.EditedAt.UTC()
		return e, err
	})
}

func (s *Store) reactionsFor(ctx context.Context, id string) ([]model.Reaction, error) {
	m, err := s.GetMessage(ctx, id)
	if err != nil {
		return nil, err
	}
	return m.Reactions, nil
}

func (s *Store) checkReactable(ctx context.Context, id string) error {
	var deleted bool
	err := s.pool.QueryRow(ctx, `SELECT deleted_at IS NOT NULL FROM messages WHERE id = $1`, id).Scan(&deleted)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return model.ErrNotFound
	case err != nil:
		return err
	case deleted:
		return model.ErrDeleted
	}
	return nil
}

func (s *Store) AddReaction(ctx context.Context, id, userID, emoji string) ([]model.Reaction, error) {
	if err := s.checkReactable(ctx, id); err != nil {
		return nil, err
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)
		ON CONFLICT DO NOTHING`, id, userID, emoji); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23503" {
			return nil, fmt.Errorf("%w: unknown user", model.ErrInvalid)
		}
		return nil, err
	}
	return s.reactionsFor(ctx, id)
}

func (s *Store) RemoveReaction(ctx context.Context, id, userID, emoji string) ([]model.Reaction, error) {
	if err := s.checkReactable(ctx, id); err != nil {
		return nil, err
	}
	if _, err := s.pool.Exec(ctx,
		`DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`,
		id, userID, emoji); err != nil {
		return nil, err
	}
	return s.reactionsFor(ctx, id)
}

type SearchQuery struct {
	Query      string
	ChannelIDs []string
	Before     *cursor.Cursor
	Limit      int
}

// Search returns newest matches first; recency matters more than rank in chat.
func (s *Store) Search(ctx context.Context, q SearchQuery) ([]model.SearchHit, bool, error) {
	if len(q.ChannelIDs) == 0 {
		return []model.SearchHit{}, false, nil
	}
	limit := Page{Limit: q.Limit}.limit()
	args := []any{q.Query, q.ChannelIDs, limit + 1}
	where := ""
	if q.Before != nil {
		where = `AND (m.created_at, m.id) < ($4, $5::uuid)`
		args = append(args, q.Before.CreatedAt, q.Before.ID)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+prefixed("m.")+`,
		       ts_headline('english', m.body, query, 'StartSel=**, StopSel=**, MaxFragments=2, MaxWords=20, MinWords=5')
		FROM messages m, websearch_to_tsquery('english', $1) query
		WHERE m.channel_id = ANY($2::uuid[]) AND m.deleted_at IS NULL AND m.search @@ query `+where+`
		ORDER BY m.created_at DESC, m.id DESC
		LIMIT $3`, args...)
	if err != nil {
		return nil, false, err
	}
	hits, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (model.SearchHit, error) {
		var h model.SearchHit
		err := r.Scan(&h.ID, &h.ChannelID, &h.AuthorID, &h.Body, &h.Flagged, &h.CreatedAt, &h.EditedAt, &h.DeletedAt, &h.Headline)
		h.CreatedAt = h.CreatedAt.UTC()
		h.Reactions = []model.Reaction{}
		return h, err
	})
	if err != nil {
		return nil, false, err
	}
	more := len(hits) > limit
	if more {
		hits = hits[:limit]
	}
	return hits, more, nil
}

// dbNow matches Postgres timestamptz precision so returned values equal what a later read sees.
// note: macOS clocks are microsecond-grained anyway, so this only shows up on Linux.
func dbNow() time.Time { return time.Now().UTC().Truncate(time.Microsecond) }

func prefixed(p string) string {
	return p + `id::text, ` + p + `channel_id::text, ` + p + `author_id::text, ` + p + `body, ` +
		p + `flagged, ` + p + `created_at, ` + p + `edited_at, ` + p + `deleted_at`
}
