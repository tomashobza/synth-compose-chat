package cursor

import (
	"encoding/base64"
	"errors"
	"testing"
	"time"
)

func TestRoundTrip(t *testing.T) {
	// Postgres stores microseconds, so cursors must survive truncation to that precision.
	at := time.Date(2026, 3, 4, 5, 6, 7, 891234000, time.UTC)
	c := Cursor{CreatedAt: at, ID: "0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8c"}
	got, err := Decode(c.Encode())
	if err != nil {
		t.Fatal(err)
	}
	if !got.CreatedAt.Equal(at) || got.ID != c.ID {
		t.Fatalf("round trip mismatch: %+v vs %+v", got, c)
	}
}

func TestEncodeIsURLSafe(t *testing.T) {
	tok := Cursor{CreatedAt: time.UnixMicro(1 << 50), ID: "??>>"}.Encode()
	for _, r := range tok {
		if r == '+' || r == '/' || r == '=' {
			t.Fatalf("token %q is not URL safe", tok)
		}
	}
}

func TestDecodeRejectsGarbage(t *testing.T) {
	enc := base64.RawURLEncoding.EncodeToString
	for _, tok := range []string{
		"",
		"!!!",
		enc([]byte("no-separator")),
		enc([]byte("abc|id")),
		enc([]byte("-5|id")),
		enc([]byte("123|")),
	} {
		if _, err := Decode(tok); !errors.Is(err, ErrMalformed) {
			t.Errorf("Decode(%q) = %v, want ErrMalformed", tok, err)
		}
	}
}
