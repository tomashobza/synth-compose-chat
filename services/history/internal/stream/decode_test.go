package stream

import (
	"strings"
	"testing"
	"time"
)

func TestDecodeValid(t *testing.T) {
	m, err := Decode(map[string]any{PayloadField: `{
		"id":"0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8c",
		"channelId":"0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8d",
		"authorId":"0190f5e2-7b7a-7c1e-9f00-3c2d1e0a9b8e",
		"body":"hi","flagged":true,"createdAt":"2026-01-02T03:04:05.123Z",
		"futureField": 1
	}`})
	if err != nil {
		t.Fatal(err)
	}
	if !m.Flagged || m.Body != "hi" || !m.CreatedAt.Equal(time.Date(2026, 1, 2, 3, 4, 5, 123e6, time.UTC)) {
		t.Fatalf("decoded wrong: %+v", m)
	}
}

func TestDecodeErrors(t *testing.T) {
	cases := map[string]map[string]any{
		"no payload":   {"other": "x"},
		"wrong type":   {PayloadField: 42},
		"bad json":     {PayloadField: "{"},
		"invalid data": {PayloadField: `{"id":"x","channelId":"y","authorId":"z","body":"b","createdAt":"2026-01-01T00:00:00Z"}`},
	}
	for name, values := range cases {
		if _, err := Decode(values); err == nil {
			t.Errorf("%s: expected error", name)
		} else if strings.TrimSpace(err.Error()) == "" {
			t.Errorf("%s: empty error message", name)
		}
	}
}
