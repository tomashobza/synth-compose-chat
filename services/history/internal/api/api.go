// Package api exposes message history over an internal HTTP/JSON API used by the gateway.
package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/compose-chat/compose-chat/services/history/internal/cursor"
	"github.com/compose-chat/compose-chat/services/history/internal/model"
	"github.com/compose-chat/compose-chat/services/history/internal/store"
	"github.com/compose-chat/compose-chat/services/history/internal/stream"
)

const maxBodyBytes = 64 << 10

type Store interface {
	Ping(ctx context.Context) error
	ListMessages(ctx context.Context, channelID string, p store.Page) ([]model.Message, bool, error)
	CursorFor(ctx context.Context, channelID, messageID string) (cursor.Cursor, error)
	GetMessage(ctx context.Context, id string) (model.Message, error)
	EditMessage(ctx context.Context, id, actorID, body string, flagged bool) (model.Message, error)
	DeleteMessage(ctx context.Context, id, actorID string, privileged bool) (model.Message, error)
	ListEdits(ctx context.Context, id string) ([]model.Edit, error)
	AddReaction(ctx context.Context, id, userID, emoji string) ([]model.Reaction, error)
	RemoveReaction(ctx context.Context, id, userID, emoji string) ([]model.Reaction, error)
	Search(ctx context.Context, q store.SearchQuery) ([]model.SearchHit, bool, error)
}

type Consumer interface {
	Healthy(now time.Time) bool
	Stats() stream.Stats
}

type Server struct {
	store    Store
	consumer Consumer
	token    string
	log      *slog.Logger
	now      func() time.Time
}

func New(s Store, c Consumer, token string, log *slog.Logger) *Server {
	return &Server{store: s, consumer: c, token: token, log: log, now: time.Now}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.healthz)
	mux.HandleFunc("GET /readyz", s.readyz)
	mux.HandleFunc("GET /v1/stats", s.auth(s.stats))
	mux.HandleFunc("GET /v1/channels/{channelId}/messages", s.auth(s.listMessages))
	mux.HandleFunc("GET /v1/messages/{id}", s.auth(s.getMessage))
	mux.HandleFunc("PATCH /v1/messages/{id}", s.auth(s.editMessage))
	mux.HandleFunc("DELETE /v1/messages/{id}", s.auth(s.deleteMessage))
	mux.HandleFunc("GET /v1/messages/{id}/edits", s.auth(s.listEdits))
	mux.HandleFunc("PUT /v1/messages/{id}/reactions", s.auth(s.addReaction))
	mux.HandleFunc("DELETE /v1/messages/{id}/reactions", s.auth(s.removeReaction))
	mux.HandleFunc("GET /v1/search", s.auth(s.search))
	return s.recover(s.logRequests(mux))
}

// apiError is the single error shape every endpoint returns.
type apiError struct {
	status  int
	code    string
	message string
}

func (e *apiError) Error() string { return e.message }

func badRequest(msg string) *apiError {
	return &apiError{http.StatusBadRequest, "invalid_request", msg}
}

func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var ae *apiError
	var inv *model.InvalidError
	switch {
	case errors.As(err, &ae):
	case errors.As(err, &inv):
		ae = badRequest(inv.Reason)
	case errors.Is(err, model.ErrInvalid):
		ae = badRequest(err.Error())
	case errors.Is(err, model.ErrNotFound):
		ae = &apiError{http.StatusNotFound, "not_found", "message not found"}
	case errors.Is(err, model.ErrForbidden):
		ae = &apiError{http.StatusForbidden, "forbidden", "not allowed to modify this message"}
	case errors.Is(err, model.ErrDeleted):
		ae = &apiError{http.StatusConflict, "message_deleted", "message has been deleted"}
	case errors.Is(err, context.Canceled):
		return
	default:
		s.log.Error("request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		ae = &apiError{http.StatusInternalServerError, "internal", "internal error"}
	}
	writeJSON(w, ae.status, map[string]any{"error": map[string]string{"code": ae.code, "message": ae.message}})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func decodeBody(w http.ResponseWriter, r *http.Request, dst any) error {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return badRequest(fmt.Sprintf("invalid JSON body: %v", err))
	}
	return nil
}

func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.token != "" {
			given := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if subtle.ConstantTimeCompare([]byte(given), []byte(s.token)) != 1 {
				s.fail(w, r, &apiError{http.StatusUnauthorized, "unauthorized", "invalid internal token"})
				return
			}
		}
		next(w, r)
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func (s *Server) logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		if r.URL.Path == "/healthz" || r.URL.Path == "/readyz" {
			return
		}
		s.log.Debug("request", "method", r.Method, "path", r.URL.Path, "status", rec.status, "duration", time.Since(start))
	})
}

func (s *Server) recover(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				s.fail(w, r, fmt.Errorf("panic: %v", v))
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func (s *Server) healthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	checks := map[string]string{"postgres": "ok", "consumer": "ok"}
	status := http.StatusOK
	if err := s.store.Ping(ctx); err != nil {
		checks["postgres"] = err.Error()
		status = http.StatusServiceUnavailable
	}
	if !s.consumer.Healthy(s.now()) {
		checks["consumer"] = "not polling"
		status = http.StatusServiceUnavailable
	}
	writeJSON(w, status, checks)
}

func (s *Server) stats(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.consumer.Stats())
}

func pathUUID(r *http.Request, name string) (string, error) {
	v := r.PathValue(name)
	if !model.IsUUID(v) {
		return "", badRequest(name + " must be a UUID")
	}
	return strings.ToLower(v), nil
}

func queryUUID(r *http.Request, name string) (string, error) {
	v := r.URL.Query().Get(name)
	if !model.IsUUID(v) {
		return "", badRequest(name + " must be a UUID")
	}
	return strings.ToLower(v), nil
}

func parseLimit(r *http.Request) (int, error) {
	raw := r.URL.Query().Get("limit")
	if raw == "" {
		return store.DefaultPageSize, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || n > store.MaxPageSize {
		return 0, badRequest(fmt.Sprintf("limit must be between 1 and %d", store.MaxPageSize))
	}
	return n, nil
}

func parseCursor(raw string) (*cursor.Cursor, error) {
	if raw == "" {
		return nil, nil
	}
	c, err := cursor.Decode(raw)
	if err != nil {
		return nil, badRequest("malformed cursor")
	}
	return &c, nil
}

type pageResponse struct {
	Messages    []model.Message `json:"messages"`
	OlderCursor *string         `json:"olderCursor"`
	NewerCursor *string         `json:"newerCursor"`
}

func cursorOf(m model.Message) *string {
	tok := cursor.Cursor{CreatedAt: m.CreatedAt, ID: m.ID}.Encode()
	return &tok
}

func (s *Server) listMessages(w http.ResponseWriter, r *http.Request) {
	channelID, err := pathUUID(r, "channelId")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	q := r.URL.Query()
	limit, err := parseLimit(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	set := 0
	for _, k := range []string{"before", "after", "afterId"} {
		if q.Get(k) != "" {
			set++
		}
	}
	if set > 1 {
		s.fail(w, r, badRequest("use only one of before, after, afterId"))
		return
	}
	page := store.Page{Limit: limit}
	if page.Before, err = parseCursor(q.Get("before")); err != nil {
		s.fail(w, r, err)
		return
	}
	if page.After, err = parseCursor(q.Get("after")); err != nil {
		s.fail(w, r, err)
		return
	}
	if afterID := q.Get("afterId"); afterID != "" {
		if !model.IsUUID(afterID) {
			s.fail(w, r, badRequest("afterId must be a UUID"))
			return
		}
		c, err := s.store.CursorFor(r.Context(), channelID, strings.ToLower(afterID))
		if err != nil {
			s.fail(w, r, err)
			return
		}
		page.After = &c
	}

	msgs, more, err := s.store.ListMessages(r.Context(), channelID, page)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if msgs == nil {
		msgs = []model.Message{}
	}
	resp := pageResponse{Messages: msgs}
	var anchor *string
	if page.After != nil {
		tok := page.After.Encode()
		anchor = &tok
	} else if page.Before != nil {
		tok := page.Before.Encode()
		anchor = &tok
	}
	switch {
	case page.After != nil:
		if more {
			resp.NewerCursor = cursorOf(msgs[len(msgs)-1])
		}
		resp.OlderCursor = anchor
		if len(msgs) > 0 {
			resp.OlderCursor = cursorOf(msgs[0])
		}
	default:
		if more {
			resp.OlderCursor = cursorOf(msgs[0])
		}
		if page.Before != nil {
			resp.NewerCursor = anchor
			if len(msgs) > 0 {
				resp.NewerCursor = cursorOf(msgs[len(msgs)-1])
			}
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) getMessage(w http.ResponseWriter, r *http.Request) {
	id, err := pathUUID(r, "id")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	m, err := s.store.GetMessage(r.Context(), id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

type editRequest struct {
	ActorID string `json:"actorId"`
	Body    string `json:"body"`
	Flagged bool   `json:"flagged"`
}

func (s *Server) editMessage(w http.ResponseWriter, r *http.Request) {
	id, err := pathUUID(r, "id")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var req editRequest
	if err := decodeBody(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if !model.IsUUID(req.ActorID) {
		s.fail(w, r, badRequest("actorId must be a UUID"))
		return
	}
	if err := model.ValidateBody(req.Body); err != nil {
		s.fail(w, r, err)
		return
	}
	m, err := s.store.EditMessage(r.Context(), id, strings.ToLower(req.ActorID), req.Body, req.Flagged)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) deleteMessage(w http.ResponseWriter, r *http.Request) {
	id, err := pathUUID(r, "id")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	actorID, err := queryUUID(r, "actorId")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	privileged := r.URL.Query().Get("privileged") == "true"
	m, err := s.store.DeleteMessage(r.Context(), id, actorID, privileged)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) listEdits(w http.ResponseWriter, r *http.Request) {
	id, err := pathUUID(r, "id")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	edits, err := s.store.ListEdits(r.Context(), id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if edits == nil {
		edits = []model.Edit{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"edits": edits})
}

type reactionRequest struct {
	UserID string `json:"userId"`
	Emoji  string `json:"emoji"`
}

func (s *Server) addReaction(w http.ResponseWriter, r *http.Request) {
	var req reactionRequest
	if err := decodeBody(w, r, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	s.react(w, r, req, s.store.AddReaction)
}

func (s *Server) removeReaction(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	s.react(w, r, reactionRequest{UserID: q.Get("userId"), Emoji: q.Get("emoji")}, s.store.RemoveReaction)
}

func (s *Server) react(w http.ResponseWriter, r *http.Request, req reactionRequest,
	op func(context.Context, string, string, string) ([]model.Reaction, error),
) {
	id, err := pathUUID(r, "id")
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if !model.IsUUID(req.UserID) {
		s.fail(w, r, badRequest("userId must be a UUID"))
		return
	}
	if err := model.ValidateEmoji(req.Emoji); err != nil {
		s.fail(w, r, err)
		return
	}
	reactions, err := op(r.Context(), id, strings.ToLower(req.UserID), req.Emoji)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if reactions == nil {
		reactions = []model.Reaction{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"messageId": id, "reactions": reactions})
}

const maxSearchChannels = 500

func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	text := strings.TrimSpace(q.Get("q"))
	if text == "" || len(text) > 256 {
		s.fail(w, r, badRequest("q must be 1-256 characters"))
		return
	}
	channels := q["channelId"]
	if len(channels) > maxSearchChannels {
		s.fail(w, r, badRequest(fmt.Sprintf("at most %d channelId values", maxSearchChannels)))
		return
	}
	for i, c := range channels {
		if !model.IsUUID(c) {
			s.fail(w, r, badRequest("channelId must be a UUID"))
			return
		}
		channels[i] = strings.ToLower(c)
	}
	limit, err := parseLimit(r)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	before, err := parseCursor(q.Get("before"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	hits, more, err := s.store.Search(r.Context(), store.SearchQuery{
		Query: text, ChannelIDs: channels, Before: before, Limit: limit,
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if hits == nil {
		hits = []model.SearchHit{}
	}
	resp := map[string]any{"results": hits, "nextCursor": nil}
	if more {
		resp["nextCursor"] = cursorOf(hits[len(hits)-1].Message)
	}
	writeJSON(w, http.StatusOK, resp)
}
