package model

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestIsUUID(t *testing.T) {
	cases := map[string]bool{
		"0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8c": true,
		"0190F5E2-7B7A-7C1E-9F00-3C2D1E0A9B8C": true,
		"0190f5e27b7a7c1e9f003c2d1e0a9b8c":     false,
		"0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8":  false,
		"0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8g": false,
		"0190f5e2_7b7a-7c1e-9f00-3c2d1e0a9b8c": false,
		"":                                     false,
	}
	for in, want := range cases {
		if got := IsUUID(in); got != want {
			t.Errorf("IsUUID(%q) = %v, want %v", in, got, want)
		}
	}
}

func TestValidateBody(t *testing.T) {
	if err := ValidateBody("hi"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, bad := range []string{"", "   \n", strings.Repeat("é", MaxBodyLength+1)} {
		if err := ValidateBody(bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateBody(%.10q) = %v, want ErrInvalid", bad, err)
		}
	}
	if err := ValidateBody(strings.Repeat("é", MaxBodyLength)); err != nil {
		t.Errorf("body at the limit should be valid: %v", err)
	}
}

func TestValidateEmoji(t *testing.T) {
	for _, ok := range []string{"👍", ":thumbsup:", "🇨🇿"} {
		if err := ValidateEmoji(ok); err != nil {
			t.Errorf("ValidateEmoji(%q) = %v", ok, err)
		}
	}
	for _, bad := range []string{"", "a b", "a/b", strings.Repeat("x", 33), "\x00"} {
		if err := ValidateEmoji(bad); err == nil {
			t.Errorf("ValidateEmoji(%q) should fail", bad)
		}
	}
}

func TestNewMessageValidate(t *testing.T) {
	valid := NewMessage{
		ID:        "0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8c",
		ChannelID: "0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8d",
		AuthorID:  "0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8e",
		Body:      "hello",
		CreatedAt: time.Now(),
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid message rejected: %v", err)
	}
	mutations := map[string]func(*NewMessage){
		"id":        func(m *NewMessage) { m.ID = "x" },
		"channel":   func(m *NewMessage) { m.ChannelID = "" },
		"author":    func(m *NewMessage) { m.AuthorID = "nope" },
		"createdAt": func(m *NewMessage) { m.CreatedAt = time.Time{} },
		"body":      func(m *NewMessage) { m.Body = " " },
	}
	for name, mutate := range mutations {
		m := valid
		mutate(&m)
		var inv *InvalidError
		if err := m.Validate(); !errors.As(err, &inv) {
			t.Errorf("%s: expected InvalidError, got %v", name, err)
		}
	}
}
