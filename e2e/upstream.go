//go:build e2e

package e2e

import (
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
)

// Upstream is an in-process stub standing in for a real Upstream. It records
// every request it receives and answers with its handler, which defaults to
// an OpenAI-style API: a model list and chat completions.
type Upstream struct {
	Name string
	// URL is the base URL the Gateway container uses to reach this stub.
	URL string

	server   *httptest.Server
	mu       sync.Mutex
	handler  http.Handler
	requests []RecordedRequest
}

// RecordedRequest is one request as the stub received it.
type RecordedRequest struct {
	Method string
	Host   string
	Path   string
	Header http.Header
	Body   []byte
}

func newUpstream(name string) *Upstream {
	u := &Upstream{Name: name, handler: http.HandlerFunc(openAIStub)}
	u.server = httptest.NewServer(http.HandlerFunc(u.serve))
	u.URL = fmt.Sprintf("http://%s:%d", hostAlias, u.port())
	return u
}

func (u *Upstream) port() int { return u.server.Listener.Addr().(*net.TCPAddr).Port }

func (u *Upstream) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	r.Body = io.NopCloser(bytes.NewReader(body))
	u.mu.Lock()
	u.requests = append(u.requests, RecordedRequest{Method: r.Method, Host: r.Host, Path: r.URL.Path, Header: r.Header.Clone(), Body: body})
	h := u.handler
	u.mu.Unlock()
	h.ServeHTTP(w, r)
}

// Handle replaces the stub's response handler.
func (u *Upstream) Handle(h http.Handler) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.handler = h
}

// Requests returns a copy of every request received so far.
func (u *Upstream) Requests() []RecordedRequest {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]RecordedRequest(nil), u.requests...)
}

func (u *Upstream) close() { u.server.Close() }

// StubModel is the model the default stub handler lists and serves.
const StubModel = "stub-model"

func openAIStub(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if strings.HasSuffix(r.URL.Path, "/models") {
		_, _ = io.WriteString(w, `{"object": "list", "data": [{"id": "`+StubModel+`", "object": "model", "created": 1700000000, "owned_by": "stub"}]}`)
		return
	}
	_, _ = io.WriteString(w, `{
  "id": "chatcmpl-stub",
  "object": "chat.completion",
  "created": 1700000000,
  "model": "`+StubModel+`",
  "choices": [{"index": 0, "message": {"role": "assistant", "content": "hello from stub"}, "finish_reason": "stop"}],
  "usage": {"prompt_tokens": 1, "completion_tokens": 3, "total_tokens": 4}
}`)
}

// meridianStub answers like Meridian's Anthropic-compatible API.
func meridianStub(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if strings.HasSuffix(r.URL.Path, "/models") {
		_, _ = io.WriteString(w, `{"data": [{"type": "model", "id": "claude-sonnet-4-5", "display_name": "Claude Sonnet 4.5", "created_at": "2025-09-29T00:00:00Z"}], "has_more": false}`)
		return
	}
	_, _ = io.WriteString(w, `{
  "id": "msg_stub",
  "type": "message",
  "role": "assistant",
  "model": "claude-sonnet-4-5",
  "content": [{"type": "text", "text": "hello from meridian stub"}],
  "stop_reason": "end_turn",
  "usage": {"input_tokens": 1, "output_tokens": 4}
}`)
}
