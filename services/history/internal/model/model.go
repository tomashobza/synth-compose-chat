// Package model holds the message domain types shared by the store, API and stream consumer.
package model

import (
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxBodyLength  = 4000
	MaxEmojiLength = 32
)

var (
	ErrNotFound  = errors.New("not found")
	ErrForbidden = errors.New("forbidden")
	ErrDeleted   = errors.New("message deleted")
	ErrInvalid   = errors.New("invalid input")
)

type Reaction struct {
	Emoji   string   `json:"emoji"`
	Count   int      `json:"count"`
	UserIDs []string `json:"userIds"`
}

type Message struct {
	ID        string     `json:"id"`
	ChannelID string     `json:"channelId"`
	AuthorID  string     `json:"authorId"`
	Body      string     `json:"body"`
	Flagged   bool       `json:"flagged"`
	CreatedAt time.Time  `json:"createdAt"`
	EditedAt  *time.Time `json:"editedAt"`
	DeletedAt *time.Time `json:"deletedAt"`
	Reactions []Reaction `json:"reactions"`
}

func (m *Message) Deleted() bool { return m.DeletedAt != nil }

type Edit struct {
	PreviousBody string    `json:"previousBody"`
	EditedAt     time.Time `json:"editedAt"`
}

type SearchHit struct {
	Message
	Headline string `json:"headline"`
}

// NewMessage is what the gateway publishes on the stream once moderation has passed.
type NewMessage struct {
	ID        string    `json:"id"`
	ChannelID string    `json:"channelId"`
	AuthorID  string    `json:"authorId"`
	Body      string    `json:"body"`
	Flagged   bool      `json:"flagged"`
	CreatedAt time.Time `json:"createdAt"`
}

func (n NewMessage) Validate() error {
	switch {
	case !IsUUID(n.ID):
		return invalid("id must be a UUID")
	case !IsUUID(n.ChannelID):
		return invalid("channelId must be a UUID")
	case !IsUUID(n.AuthorID):
		return invalid("authorId must be a UUID")
	case n.CreatedAt.IsZero():
		return invalid("createdAt is required")
	}
	return ValidateBody(n.Body)
}

func ValidateBody(body string) error {
	if strings.TrimSpace(body) == "" {
		return invalid("body must not be empty")
	}
	if utf8.RuneCountInString(body) > MaxBodyLength {
		return invalid("body is too long")
	}
	return nil
}

func ValidateEmoji(emoji string) error {
	if emoji == "" || utf8.RuneCountInString(emoji) > MaxEmojiLength {
		return invalid("emoji must be 1-32 characters")
	}
	if strings.ContainsFunc(emoji, func(r rune) bool { return r <= ' ' || r == '/' }) {
		return invalid("emoji must not contain whitespace, control characters or slashes")
	}
	return nil
}

// IsUUID accepts the canonical 8-4-4-4-12 hex form only, which is all the gateway emits.
func IsUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, c := range s {
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
				return false
			}
		}
	}
	return true
}

type InvalidError struct{ Reason string }

func (e *InvalidError) Error() string { return e.Reason }
func (e *InvalidError) Unwrap() error { return ErrInvalid }

func invalid(reason string) error { return &InvalidError{Reason: reason} }
