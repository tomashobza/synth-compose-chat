package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/compose-chat/compose-chat/services/history/internal/cursor"
	"github.com/compose-chat/compose-chat/services/history/internal/model"
)

const (
	token   = "tok"
	channel = "00000000-0000-4000-8000-00000000000c"
	alice   = "00000000-0000-4000-8000-0000000000a1"
	bob     = "00000000-0000-4000-8000-0000000000b0"
)

var base = time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)

func msgID(i int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", i) }

type harness struct {
	t     *testing.T
	store *memStore
	srv   *httptest.Server
}

func newHarness(t *testing.T, messages int) *harness {
	t.Helper()
	st := newMemStore()
	for i := 1; i <= messages; i++ {
		st.add(model.Message{
			ID: msgID(i), ChannelID: channel, AuthorID: alice,
			Body: fmt.Sprintf("message %d", i), CreatedAt: base.Add(time.Duration(i) * time.Second),
		})
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(New(st, fakeConsumer{healthy: true}, token, logger).Handler())
	t.Cleanup(srv.Close)
	return &harness{t: t, store: st, srv: srv}
}

func (h *harness) do(method, path, body string) (int, map[string]any) {
	h.t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, h.srv.URL+path, rd)
	if err != nil {
		h.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		h.t.Fatalf("%s %s: decode: %v", method, path, err)
	}
	return res.StatusCode, out
}

func errorCode(body map[string]any) string {
	e, _ := body["error"].(map[string]any)
	code, _ := e["code"].(string)
	return code
}

func bodies(body map[string]any) []string {
	var out []string
	for _, m := range body["messages"].([]any) {
		out = append(out, m.(map[string]any)["body"].(string))
	}
	return out
}

func TestAuthRequired(t *testing.T) {
	h := newHarness(t, 0)
	res, err := http.Get(h.srv.URL + "/v1/channels/" + channel + "/messages")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status %d", res.StatusCode)
	}
	res, err = http.Get(h.srv.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("healthz status %d", res.StatusCode)
	}
}

func TestReadyz(t *testing.T) {
	h := newHarness(t, 0)
	if code, _ := h.do("GET", "/readyz", ""); code != 200 {
		t.Fatalf("ready status %d", code)
	}
	h.store.pingErr = errors.New("down")
	code, body := h.do("GET", "/readyz", "")
	if code != http.StatusServiceUnavailable || body["postgres"] != "down" {
		t.Fatalf("got %d %v", code, body)
	}
}

func TestStats(t *testing.T) {
	h := newHarness(t, 0)
	_, body := h.do("GET", "/v1/stats", "")
	if body["inserted"] != float64(3) {
		t.Fatalf("stats %v", body)
	}
}

func TestLatestPage(t *testing.T) {
	h := newHarness(t, 5)
	code, body := h.do("GET", "/v1/channels/"+channel+"/messages?limit=2", "")
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	if got := bodies(body); strings.Join(got, ",") != "message 4,message 5" {
		t.Fatalf("got %v", got)
	}
	if body["olderCursor"] == nil || body["newerCursor"] != nil {
		t.Fatalf("cursors %v %v", body["olderCursor"], body["newerCursor"])
	}
}

func TestPaginateBackwardsThroughEverything(t *testing.T) {
	h := newHarness(t, 7)
	var seen []string
	path := "/v1/channels/" + channel + "/messages?limit=3"
	for range 5 {
		_, body := h.do("GET", path, "")
		seen = append(bodies(body), seen...)
		older, ok := body["olderCursor"].(string)
		if !ok {
			break
		}
		path = "/v1/channels/" + channel + "/messages?limit=3&before=" + older
	}
	if len(seen) != 7 || seen[0] != "message 1" || seen[6] != "message 7" {
		t.Fatalf("got %v", seen)
	}
}

func TestAfterAndAfterID(t *testing.T) {
	h := newHarness(t, 5)
	_, body := h.do("GET", "/v1/channels/"+channel+"/messages?afterId="+msgID(2)+"&limit=2", "")
	if got := strings.Join(bodies(body), ","); got != "message 3,message 4" {
		t.Fatalf("got %v", got)
	}
	newer, ok := body["newerCursor"].(string)
	if !ok {
		t.Fatal("expected newerCursor")
	}
	_, body = h.do("GET", "/v1/channels/"+channel+"/messages?after="+newer, "")
	if got := strings.Join(bodies(body), ","); got != "message 5" {
		t.Fatalf("got %v", got)
	}
	if body["newerCursor"] != nil {
		t.Fatal("no more newer messages expected")
	}
}

func TestAfterIDUnknown(t *testing.T) {
	h := newHarness(t, 1)
	code, body := h.do("GET", "/v1/channels/"+channel+"/messages?afterId="+msgID(99), "")
	if code != 404 || errorCode(body) != "not_found" {
		t.Fatalf("got %d %v", code, body)
	}
}

func TestListValidation(t *testing.T) {
	h := newHarness(t, 0)
	cases := []string{
		"/v1/channels/not-a-uuid/messages",
		"/v1/channels/" + channel + "/messages?limit=0",
		"/v1/channels/" + channel + "/messages?limit=101",
		"/v1/channels/" + channel + "/messages?before=***",
		"/v1/channels/" + channel + "/messages?before=a&after=b",
		"/v1/channels/" + channel + "/messages?afterId=nope",
	}
	for _, path := range cases {
		if code, body := h.do("GET", path, ""); code != 400 || errorCode(body) != "invalid_request" {
			t.Errorf("%s: got %d %v", path, code, body)
		}
	}
}

func TestBeforeCursorIsPassedThrough(t *testing.T) {
	h := newHarness(t, 3)
	tok := cursor.Cursor{CreatedAt: base.Add(3 * time.Second), ID: msgID(3)}.Encode()
	_, body := h.do("GET", "/v1/channels/"+channel+"/messages?before="+tok, "")
	if got := strings.Join(bodies(body), ","); got != "message 1,message 2" {
		t.Fatalf("got %v", got)
	}
	if h.store.lastPage.Before == nil || h.store.lastPage.Before.ID != msgID(3) {
		t.Fatalf("page %+v", h.store.lastPage)
	}
	if body["newerCursor"] == nil {
		t.Fatal("before-pages always have newer messages")
	}
}

func TestEditFlow(t *testing.T) {
	h := newHarness(t, 1)
	path := "/v1/messages/" + msgID(1)
	code, body := h.do("PATCH", path, `{"actorId":"`+alice+`","body":"fixed","flagged":false}`)
	if code != 200 || body["body"] != "fixed" || body["editedAt"] == nil {
		t.Fatalf("edit: %d %v", code, body)
	}
	code, body = h.do("PATCH", path, `{"actorId":"`+bob+`","body":"hijack"}`)
	if code != 403 || errorCode(body) != "forbidden" {
		t.Fatalf("foreign edit: %d %v", code, body)
	}
	_, body = h.do("GET", path+"/edits", "")
	edits := body["edits"].([]any)
	if len(edits) != 1 || edits[0].(map[string]any)["previousBody"] != "message 1" {
		t.Fatalf("edits %v", edits)
	}
}

func TestEditValidation(t *testing.T) {
	h := newHarness(t, 1)
	path := "/v1/messages/" + msgID(1)
	for _, body := range []string{
		`{"actorId":"x","body":"a"}`,
		`{"actorId":"` + alice + `","body":"   "}`,
		`{"actorId":"` + alice + `","body":"a","extra":1}`,
		`not json`,
	} {
		if code, _ := h.do("PATCH", path, body); code != 400 {
			t.Errorf("%s: status %d", body, code)
		}
	}
}

func TestDeleteFlow(t *testing.T) {
	h := newHarness(t, 2)
	code, body := h.do("DELETE", "/v1/messages/"+msgID(1)+"?actorId="+bob, "")
	if code != 403 {
		t.Fatalf("foreign delete: %d %v", code, body)
	}
	code, body = h.do("DELETE", "/v1/messages/"+msgID(1)+"?actorId="+bob+"&privileged=true", "")
	if code != 200 || body["deletedAt"] == nil || body["body"] != "" {
		t.Fatalf("privileged delete: %d %v", code, body)
	}
	code, body = h.do("PATCH", "/v1/messages/"+msgID(1), `{"actorId":"`+alice+`","body":"zombie"}`)
	if code != 409 || errorCode(body) != "message_deleted" {
		t.Fatalf("edit deleted: %d %v", code, body)
	}
	if code, _ := h.do("DELETE", "/v1/messages/"+msgID(2), ""); code != 400 {
		t.Fatalf("missing actorId: %d", code)
	}
	if code, _ := h.do("GET", "/v1/messages/"+msgID(42), ""); code != 404 {
		t.Fatalf("unknown message: %d", code)
	}
}

func TestReactions(t *testing.T) {
	h := newHarness(t, 1)
	path := "/v1/messages/" + msgID(1) + "/reactions"
	h.do("PUT", path, `{"userId":"`+alice+`","emoji":"👍"}`)
	code, body := h.do("PUT", path, `{"userId":"`+bob+`","emoji":"👍"}`)
	if code != 200 {
		t.Fatalf("status %d %v", code, body)
	}
	rs := body["reactions"].([]any)
	if len(rs) != 1 || rs[0].(map[string]any)["count"] != float64(2) {
		t.Fatalf("reactions %v", rs)
	}
	_, body = h.do("DELETE", path+"?userId="+alice+"&emoji=%F0%9F%91%8D", "")
	rs = body["reactions"].([]any)
	if rs[0].(map[string]any)["count"] != float64(1) {
		t.Fatalf("after removal %v", rs)
	}
	if code, _ := h.do("PUT", path, `{"userId":"`+alice+`","emoji":"a b"}`); code != 400 {
		t.Fatalf("bad emoji accepted: %d", code)
	}
	h.do("DELETE", "/v1/messages/"+msgID(1)+"?actorId="+alice, "")
	if code, _ := h.do("PUT", path, `{"userId":"`+alice+`","emoji":"🎉"}`); code != 409 {
		t.Fatalf("reaction on deleted: %d", code)
	}
}

func TestSearch(t *testing.T) {
	h := newHarness(t, 5)
	code, body := h.do("GET", "/v1/search?q=message&channelId="+channel+"&limit=2", "")
	if code != 200 {
		t.Fatalf("status %d %v", code, body)
	}
	results := body["results"].([]any)
	if len(results) != 2 || results[0].(map[string]any)["body"] != "message 5" {
		t.Fatalf("results %v", results)
	}
	next, ok := body["nextCursor"].(string)
	if !ok {
		t.Fatal("expected nextCursor")
	}
	_, body = h.do("GET", "/v1/search?q=message&channelId="+channel+"&limit=10&before="+next, "")
	if n := len(body["results"].([]any)); n != 3 {
		t.Fatalf("second page has %d results", n)
	}
	_, body = h.do("GET", "/v1/search?q=message", "")
	if n := len(body["results"].([]any)); n != 0 {
		t.Fatalf("no channels should mean no results, got %d", n)
	}
}

func TestSearchValidationAndErrors(t *testing.T) {
	h := newHarness(t, 0)
	for _, path := range []string{
		"/v1/search",
		"/v1/search?q=" + strings.Repeat("x", 257),
		"/v1/search?q=a&channelId=bad",
	} {
		if code, _ := h.do("GET", path, ""); code != 400 {
			t.Errorf("%s: status %d", path, code)
		}
	}
	code, body := h.do("GET", "/v1/search?q=explode&channelId="+channel, "")
	if code != 500 || errorCode(body) != "internal" {
		t.Fatalf("got %d %v", code, body)
	}
}

func TestUppercaseIDsAreNormalized(t *testing.T) {
	h := newHarness(t, 1)
	code, body := h.do("GET", "/v1/messages/"+strings.ToUpper(msgID(1)), "")
	if code != 200 || body["id"] != msgID(1) {
		t.Fatalf("got %d %v", code, body)
	}
}
