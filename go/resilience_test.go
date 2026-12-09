package likyly

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// The shared resilience cases C1-C14 of docs/RESILIENCE.md, plus what the Go SDK adds around them.

var placementBody = map[string]any{"recommendation_id": "rec_1", "placement": "pdp", "strategy_used": "similar", "items": []any{map[string]any{"item_id": "b"}}}

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func newFakeClock() *fakeClock { return &fakeClock{t: time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)} }

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// newBreakerHarness: a client on a fake clock, with a short explicit timeout so a hanging request ends fast.
func newBreakerHarness(t *testing.T, steps []step, opts ...Option) (*harness, *fakeClock) {
	t.Helper()
	clk := newFakeClock()
	all := append([]Option{withClock(clk.now), WithTimeout(20 * time.Millisecond)}, opts...)
	return newHarness(t, steps, all...), clk
}

func recommend(h *harness) (*PlacementResponse, error) {
	return h.client.Placements.Recommend(ctx, PlacementRequest{Placement: "pdp", Context: &PlacementContext{ItemID: "a"}})
}

func wantOpen(t *testing.T, err error) *CircuitOpenError {
	t.Helper()
	if !errors.Is(err, ErrCircuitOpen) {
		t.Fatalf("got %v, want ErrCircuitOpen", err)
	}
	return wantErr[*CircuitOpenError](t, err)
}

// assertOpenFor checks that the breaker stays open just under pause and lets the next call through at pause.
func assertOpenFor(t *testing.T, h *harness, clk *fakeClock, pause time.Duration) {
	t.Helper()
	before := h.fake.count()
	clk.advance(pause - time.Millisecond)
	if _, err := recommend(h); !errors.Is(err, ErrCircuitOpen) {
		t.Fatalf("still within the pause of %s: got %v", pause, err)
	}
	if h.fake.count() != before {
		t.Fatalf("a request was sent while the breaker was open")
	}
	clk.advance(time.Millisecond)
	_, _ = recommend(h)
	if h.fake.count() != before+1 {
		t.Fatalf("after %s the next call must be sent (%d requests)", pause, h.fake.count()-before)
	}
}

func TestResilienceC1Timeout(t *testing.T) {
	h, clk := newBreakerHarness(t, []step{{hang: true}})
	_, err := recommend(h)
	wantErr[*TimeoutError](t, err)
	clk.advance(10 * time.Second)
	_, err = recommend(h)
	if open := wantOpen(t, err); open.RetryAfter != 20*time.Second {
		t.Errorf("RetryAfter = %v, want 20s", open.RetryAfter)
	}
	if h.fake.count() != 1 {
		t.Errorf("a second call within 30 s sent a request (%d requests)", h.fake.count())
	}
}

func TestResilienceC2NetworkError(t *testing.T) {
	h, clk := newBreakerHarness(t, []step{{fail: errors.New("connection refused")}})
	_, err := recommend(h)
	wantErr[*NetworkError](t, err)
	_, err = recommend(h)
	wantOpen(t, err)
	if h.fake.count() != 1 {
		t.Errorf("%d requests", h.fake.count())
	}
	assertOpenFor(t, h, clk, 30*time.Second)
}

func TestResilienceC3ServerErrors(t *testing.T) {
	for _, status := range []int{500, 502, 503} {
		h, clk := newBreakerHarness(t, []step{{status: status, body: map[string]any{"detail": "down"}}})
		_, err := recommend(h)
		if api := wantErr[*APIError](t, err); api.StatusCode != status {
			t.Errorf("status %d: got %d", status, api.StatusCode)
		}
		_, err = recommend(h)
		wantOpen(t, err)
		if h.fake.count() != 1 {
			t.Errorf("status %d: %d requests (no retry, then nothing while open)", status, h.fake.count())
		}
		assertOpenFor(t, h, clk, 30*time.Second)
	}
}

func TestResilienceC4RateLimitedWithoutRetryAfter(t *testing.T) {
	h, clk := newBreakerHarness(t, []step{{status: 429, body: map[string]any{"detail": "slow down"}}})
	_, err := recommend(h)
	wantErr[*RateLimitError](t, err)
	assertOpenFor(t, h, clk, 30*time.Second)
}

func TestResilienceC5RetryAfterSetsThePauseWithinBounds(t *testing.T) {
	h, clk := newBreakerHarness(t, []step{
		{status: 429, headers: map[string]string{"Retry-After": "120"}, body: map[string]any{"detail": "x"}},
		{status: 503, headers: map[string]string{"Retry-After": "3600"}, body: map[string]any{"detail": "x"}},
		{body: placementBody},
	})
	_, _ = recommend(h)
	assertOpenFor(t, h, clk, 120*time.Second) // the call at 120 s gets the 503 with Retry-After: 3600
	assertOpenFor(t, h, clk, 300*time.Second)

	// An HTTP date counts too; one in the past still pauses 1 s.
	h, clk = newBreakerHarness(t, []step{{status: 503, headers: map[string]string{"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"}, body: map[string]any{"detail": "x"}}, {body: placementBody}})
	_, _ = recommend(h)
	assertOpenFor(t, h, clk, time.Second)
}

func TestResilienceC6ClientErrorsNeverOpenTheBreaker(t *testing.T) {
	for _, status := range []int{400, 401, 403, 404, 422} {
		h, _ := newBreakerHarness(t, []step{{status: status, body: map[string]any{"detail": "bad setup"}}, {body: placementBody}})
		_, err := recommend(h)
		if err == nil || errors.Is(err, ErrCircuitOpen) {
			t.Fatalf("status %d: got %v, want the API's error", status, err)
		}
		if api, ok := errAs[*APIError](err); !ok || api.StatusCode != status {
			t.Errorf("status %d: got %v", status, err)
		}
		if _, err := recommend(h); err != nil {
			t.Fatalf("status %d: the next call should reach LIKYLY: %v", status, err)
		}
		if h.fake.count() != 2 {
			t.Errorf("status %d: %d requests", status, h.fake.count())
		}
	}
}

func TestResilienceC7DegradedAnswerIsASuccess(t *testing.T) {
	h, _ := newBreakerHarness(t, []step{{headers: map[string]string{"X-Likyly-Cache": "DEGRADED"}, body: placementBody}})
	res, err := recommend(h)
	if err != nil || res.RecommendationID != "rec_1" || len(res.Items) != 1 {
		t.Fatalf("%v %+v", err, res)
	}
	if _, err := recommend(h); err != nil || h.fake.count() != 2 {
		t.Errorf("the breaker must stay closed: %v, %d requests", err, h.fake.count())
	}
}

func TestResilienceC8PauseOverAndLikylyAnswers(t *testing.T) {
	h, clk := newBreakerHarness(t, []step{{status: 500, body: map[string]any{"detail": "x"}}, {body: placementBody}})
	_, _ = recommend(h)
	clk.advance(30 * time.Second)
	if _, err := recommend(h); err != nil {
		t.Fatal(err)
	}
	if h.fake.count() != 2 {
		t.Errorf("one request after the pause, got %d in all", h.fake.count())
	}
	if _, err := recommend(h); err != nil || h.fake.count() != 3 {
		t.Errorf("the breaker should be closed: %v, %d requests", err, h.fake.count())
	}
}

func TestResilienceC9PauseOverAndLikylyFailsAgain(t *testing.T) {
	h, clk := newBreakerHarness(t, []step{{status: 500, body: map[string]any{"detail": "x"}}})
	_, _ = recommend(h)
	clk.advance(30 * time.Second)
	_, err := recommend(h)
	wantErr[*APIError](t, err)
	_, err = recommend(h)
	if open := wantOpen(t, err); open.RetryAfter != 30*time.Second {
		t.Errorf("a new pause of 30 s, got %v", open.RetryAfter)
	}
	if h.fake.count() != 2 {
		t.Errorf("%d requests", h.fake.count())
	}
}

func TestResilienceC10ClientsSharingAStoreShareTheBreaker(t *testing.T) {
	store := NewMemoryCircuitStore()
	a := newHarness(t, []step{{status: 503, body: map[string]any{"detail": "x"}}}, WithCircuitStore(store), WithTimeout(20*time.Millisecond))
	b := newHarness(t, []step{{body: placementBody}}, WithCircuitStore(store))
	_, _ = recommend(a)
	_, err := recommend(b)
	wantOpen(t, err)
	if res, err := b.client.Events.View(ctx, EventInput{UserID: "u", ItemID: "i"}); err != nil || !res.Skipped {
		t.Errorf("%v %+v", err, res)
	}
	if b.fake.count() != 0 {
		t.Errorf("the second client sent %d requests", b.fake.count())
	}
	// Another LIKYLY address has its own breaker.
	c := newHarness(t, []step{{body: placementBody}}, WithCircuitStore(store), WithBaseURL("https://other.example.test"))
	if _, err := recommend(c); err != nil || c.fake.count() != 1 {
		t.Errorf("%v, %d requests", err, c.fake.count())
	}
}

// deadlineDoer answers after delay and records how much time each request had left when it was sent.
type deadlineDoer struct {
	mu    sync.Mutex
	delay time.Duration
	left  []time.Duration
}

func (d *deadlineDoer) Do(req *http.Request) (*http.Response, error) {
	deadline, ok := req.Context().Deadline()
	d.mu.Lock()
	if ok {
		d.left = append(d.left, time.Until(deadline))
	} else {
		d.left = append(d.left, -1)
	}
	d.mu.Unlock()
	time.Sleep(d.delay)
	return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"recommendation_id":"r","placement":"pdp","strategy_used":"s","items":[]}`)), Request: req}, nil
}

func TestResilienceC11TheTimeLimitStartsWhenTheCallIsSent(t *testing.T) {
	d := &deadlineDoer{delay: 300 * time.Millisecond}
	c, err := New("k", WithHTTPClient(d), WithBaseURL("https://api.example.test"))
	if err != nil {
		t.Fatal(err)
	}
	// The second block waits for the first one, then sends its own call: it still gets the whole 2 s.
	for i := 0; i < 2; i++ {
		if _, err := c.Placements.Recommend(ctx, PlacementRequest{Placement: "pdp"}); err != nil {
			t.Fatal(err)
		}
	}
	for i, left := range d.left {
		if left <= 1900*time.Millisecond || left > pageCallTimeout {
			t.Errorf("call %d had %v left when sent, want about 2s", i+1, left)
		}
	}
}

func TestResilienceTimeLimitDefaults(t *testing.T) {
	d := &deadlineDoer{}
	c, _ := New("k", WithHTTPClient(d), WithBaseURL("https://api.example.test"))
	_, _ = c.Recommendations.Popular(ctx, PopularOptions{})
	_, _ = c.Events.View(ctx, EventInput{UserID: "u", ItemID: "i"})
	_, _ = c.Items.Get(ctx, "a") // not a page call: keeps the 10 s default
	_, _ = c.Placements.Recommend(ctx, PlacementRequest{Placement: "pdp"}, WithRequestTimeout(5*time.Second))
	want := []time.Duration{2 * time.Second, 2 * time.Second, 10 * time.Second, 5 * time.Second}
	for i, left := range d.left {
		if left > want[i] || left < want[i]-500*time.Millisecond {
			t.Errorf("call %d: %v left, want about %v", i+1, left, want[i])
		}
	}

	// A timeout chosen for the client applies to page calls too.
	d = &deadlineDoer{}
	c, _ = New("k", WithHTTPClient(d), WithBaseURL("https://api.example.test"), WithTimeout(7*time.Second))
	_, _ = c.Placements.Recommend(ctx, PlacementRequest{Placement: "pdp"})
	if d.left[0] > 7*time.Second || d.left[0] < 6*time.Second {
		t.Errorf("%v left, want about 7s", d.left[0])
	}
}

func TestResilienceC12EventsAreSkippedWhileOpen(t *testing.T) {
	h, _ := newBreakerHarness(t, []step{{status: 502, body: map[string]any{"detail": "x"}}})
	// An event failure opens the breaker too (one breaker per API address), and is returned as before.
	_, err := h.client.Events.View(ctx, EventInput{UserID: "u", ItemID: "i"})
	wantErr[*APIError](t, err)

	start := time.Now()
	res, err := h.client.Events.Click(ctx, EventInput{UserID: "u", ItemID: "i"})
	if err != nil || !res.Skipped {
		t.Errorf("track: %v %+v", err, res)
	}
	batch, err := h.client.Events.TrackMany(ctx, []TypedEvent{{Type: "view", EventInput: EventInput{UserID: "u", ItemID: "i"}}})
	if err != nil || !batch.Skipped || batch.Received != 1 || batch.Accepted != 0 {
		t.Errorf("trackMany: %v %+v", err, batch)
	}
	id, err := h.client.Events.Identify(ctx, IdentifyInput{UserID: "u", SessionID: "s"})
	if err != nil || !id.Skipped {
		t.Errorf("identify: %v %+v", err, id)
	}
	_, err = recommend(h)
	wantOpen(t, err)
	if h.fake.count() != 1 {
		t.Errorf("%d requests while open", h.fake.count()-1)
	}
	if time.Since(start) > 100*time.Millisecond {
		t.Error("skipping must not delay the page")
	}
	// Other methods are not covered: they are still sent.
	if _, err := h.client.Items.Get(ctx, "a", WithRequestMaxRetries(0)); err == nil || h.fake.count() != 2 {
		t.Errorf("items.get: %v, %d requests", err, h.fake.count())
	}
}

func TestResilienceC13LastGoodAnswerYoungerThan24h(t *testing.T) {
	h, clk := newBreakerHarness(t, []step{{body: placementBody}, {status: 500, body: map[string]any{"detail": "x"}}}, WithLastGoodFallback(true))
	if _, err := recommend(h); err != nil {
		t.Fatal(err)
	}
	clk.advance(23 * time.Hour)
	res, err := recommend(h) // the failing call itself
	if err != nil || res.RecommendationID != "rec_1" || len(res.Items) != 1 {
		t.Fatalf("the last good answer, got %v %+v", err, res)
	}
	res, err = recommend(h) // while open, without a request
	if err != nil || res.RecommendationID != "rec_1" || h.fake.count() != 2 {
		t.Fatalf("%v %+v, %d requests", err, res, h.fake.count())
	}
	// Another request (other context) has no last good answer.
	_, err = h.client.Placements.Recommend(ctx, PlacementRequest{Placement: "pdp", Context: &PlacementContext{ItemID: "z"}})
	wantOpen(t, err)
	// Older than 24 h: not used. The pause is over, so the call is sent; it fails, and LIKYLY's error is returned.
	clk.advance(time.Hour)
	_, err = recommend(h)
	wantErr[*APIError](t, err)
	_, err = recommend(h)
	wantOpen(t, err)
}

func TestResilienceC14NoLastGoodAnswer(t *testing.T) {
	h, _ := newBreakerHarness(t, []step{{hang: true}}, WithLastGoodFallback(true))
	_, err := recommend(h)
	wantErr[*TimeoutError](t, err) // the call that failed: LIKYLY's error
	_, err = h.client.Recommendations.Get(ctx, RecommendationRequest{ItemID: "a"})
	wantOpen(t, err) // then the dedicated error: the caller shows its own products, or hides the block
	// Without the option, nothing is kept.
	h, clk := newBreakerHarness(t, []step{{body: placementBody}, {status: 500, body: map[string]any{"detail": "x"}}})
	_, _ = recommend(h)
	clk.advance(time.Minute)
	_, err = recommend(h)
	wantErr[*APIError](t, err)
}

func TestResilienceClientErrorsNeverUseTheLastGoodAnswer(t *testing.T) {
	h, _ := newBreakerHarness(t, []step{{body: placementBody}, {status: 404, body: map[string]any{"detail": "no placement"}}}, WithLastGoodFallback(true))
	_, _ = recommend(h)
	_, err := recommend(h)
	wantErr[*NotFoundError](t, err)
}

func TestResilienceBreakerOffKeepsTheRetries(t *testing.T) {
	h, _ := newBreakerHarness(t, []step{{status: 503, body: map[string]any{"detail": "x"}}, {body: placementBody}}, WithCircuitBreaker(false))
	if _, err := recommend(h); err != nil || h.fake.count() != 2 {
		t.Fatalf("%v, %d requests", err, h.fake.count())
	}
	h, _ = newBreakerHarness(t, []step{{status: 503, body: map[string]any{"detail": "x"}}}, WithCircuitBreaker(false), WithMaxRetries(0))
	_, _ = recommend(h)
	if _, err := recommend(h); errors.Is(err, ErrCircuitOpen) || h.fake.count() != 2 {
		t.Errorf("%v, %d requests", err, h.fake.count())
	}
}

func TestResilienceCallerCancellationDoesNotOpenTheBreaker(t *testing.T) {
	h, _ := newBreakerHarness(t, []step{{hang: true}, {body: placementBody}}, WithTimeout(5*time.Second))
	c, cancel := context.WithCancel(ctx)
	go func() { time.Sleep(20 * time.Millisecond); cancel() }()
	_, err := h.client.Placements.Recommend(c, PlacementRequest{Placement: "pdp"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
	if _, err := recommend(h); err != nil {
		t.Errorf("the breaker should be closed: %v", err)
	}
}

type panickyStore struct{}

func (panickyStore) Get(string) (string, bool)         { panic("store down") }
func (panickyStore) Set(string, string, time.Duration) { panic("store down") }

func TestResilienceAFailingStoreNeverBreaksACall(t *testing.T) {
	h, _ := newBreakerHarness(t, []step{{body: placementBody}}, WithCircuitStore(panickyStore{}), WithLastGoodFallback(true))
	if _, err := recommend(h); err != nil {
		t.Fatal(err)
	}
}

func TestResilienceMemoryStoreHonoursTTLAndStaysBounded(t *testing.T) {
	clk := newFakeClock()
	s := newMemoryStore(clk.now)
	s.Set("a", "1", time.Second)
	if v, ok := s.Get("a"); !ok || v != "1" {
		t.Fatalf("%q %v", v, ok)
	}
	clk.advance(time.Second)
	if _, ok := s.Get("a"); ok {
		t.Error("an expired key must be gone")
	}
	for i := 0; i < memoryStoreCap+10; i++ {
		s.Set("k"+time.Duration(i).String(), "v", time.Hour)
	}
	if len(s.entries) > memoryStoreCap {
		t.Errorf("%d entries", len(s.entries))
	}
	if _, ok := s.Get("k0s"); ok {
		t.Error("the oldest entry should have been dropped")
	}
}
