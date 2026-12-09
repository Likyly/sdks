package likyly

// Resilience: a store is never blocked by LIKYLY (docs/RESILIENCE.md in the SDK repository).
//
// The calls made while a page is built - Placements.Recommend, every Recommendations method, and the event
// calls (Events.Track and its helpers, TrackMany, Identify) - follow three rules:
//
//   - Time limit: 2 s per call unless you set one (WithTimeout, WithRequestTimeout or a shorter context
//     deadline). The limit starts when that call is sent.
//   - Circuit breaker: the first timeout, network error, 5xx or 429 opens it for 30 s (or the 429/503's
//     Retry-After, kept between 1 s and 300 s). While it is open no request is sent: recommendation calls fail
//     at once with a *CircuitOpenError (errors.Is(err, ErrCircuitOpen)) so the page shows its own fallback,
//     and events are skipped (the result has Skipped set, the error is nil). After the pause the next call is
//     sent: a success closes the breaker, a failure opens it again. Other 4xx never open it; any 2xx,
//     X-Likyly-Cache: DEGRADED included, is a success. These calls are not retried automatically while the
//     breaker is on (WithCircuitBreaker(false) restores the retries).
//   - Fallback (WithLastGoodFallback(true)): when the breaker is open or a call fails in a way that opens it,
//     a recommendation call returns the last good answer to the same request, up to 24 hours old.
//
// The breaker's state lives in memory, per client, unless you pass a CircuitStore (WithCircuitStore) shared
// by several clients or processes (Redis, memcached, ...). Every other method keeps its usual behaviour.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"sync"
	"time"
)

const (
	// pageCallTimeout is the time limit of recommendation and event calls when the client's timeout is not set.
	pageCallTimeout = 2 * time.Second
	circuitPause    = 30 * time.Second
	minCircuitPause = 1 * time.Second
	maxCircuitPause = 300 * time.Second
	lastGoodTTL     = 24 * time.Hour
	memoryStoreCap  = 1000

	circuitKeyPrefix  = "likyly:circuit:"
	lastGoodKeyPrefix = "likyly:last:"
)

// ErrCircuitOpen matches a *CircuitOpenError with errors.Is.
var ErrCircuitOpen = errors.New("likyly: circuit breaker open, LIKYLY is not called for now")

// CircuitOpenError is returned at once, without any request, by a recommendation call while the circuit
// breaker is open (LIKYLY recently timed out, could not be reached, or answered 5xx or 429). Show your own
// fallback (your platform's products, or nothing). errors.Is(err, ErrCircuitOpen) is true.
type CircuitOpenError struct {
	// RetryAfter is how long the breaker stays open; the first call after it is sent to LIKYLY.
	RetryAfter time.Duration
}

func (e *CircuitOpenError) Error() string {
	return fmt.Sprintf("likyly: circuit breaker open, LIKYLY is not called for %s", e.RetryAfter)
}

// Is makes errors.Is(err, ErrCircuitOpen) true.
func (e *CircuitOpenError) Is(target error) bool { return target == ErrCircuitOpen }

// CircuitStore keeps the circuit breaker's state (and, with WithLastGoodFallback, the last good answers).
// Share one between clients or processes (backed by Redis, memcached, your framework's cache) so that one
// failure protects them all. Values are short strings; Set must keep a value for ttl at most. Get returns
// false for a missing or expired key. Both are called during a request: keep them fast, and never let them
// block for long. A store is never asked to hold the API key.
type CircuitStore interface {
	Get(key string) (string, bool)
	Set(key, value string, ttl time.Duration)
}

// NewMemoryCircuitStore returns the in-memory CircuitStore every client uses by default. Pass the same one to
// several clients of one process to share the breaker between them. Safe for concurrent use; it keeps at most
// 1000 entries (expired ones go first, then the oldest).
func NewMemoryCircuitStore() CircuitStore { return newMemoryStore(time.Now) }

type memoryEntry struct {
	value   string
	expires time.Time
	seq     uint64
}

type memoryStore struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string]memoryEntry
	seq     uint64
}

func newMemoryStore(now func() time.Time) *memoryStore {
	return &memoryStore{now: now, entries: map[string]memoryEntry{}}
}

func (m *memoryStore) Get(key string) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.entries[key]
	if !ok {
		return "", false
	}
	if !m.now().Before(e.expires) {
		delete(m.entries, key)
		return "", false
	}
	return e.value, true
}

func (m *memoryStore) Set(key, value string, ttl time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	if _, exists := m.entries[key]; !exists && len(m.entries) >= memoryStoreCap {
		for k, e := range m.entries {
			if !now.Before(e.expires) {
				delete(m.entries, k)
			}
		}
		if len(m.entries) >= memoryStoreCap {
			oldest, first := "", true
			var oldestSeq uint64
			for k, e := range m.entries {
				if first || e.seq < oldestSeq {
					oldest, oldestSeq, first = k, e.seq, false
				}
			}
			delete(m.entries, oldest)
		}
	}
	m.seq++
	m.entries[key] = memoryEntry{value: value, expires: now.Add(ttl), seq: m.seq}
}

// WithCircuitBreaker turns the circuit breaker of recommendation and event calls on or off. Default on. Off,
// those calls are sent every time and retried like the others.
func WithCircuitBreaker(on bool) Option { return func(c *config) { c.breaker = on } }

// WithCircuitStore keeps the circuit breaker's state (and the last good answers) in your own store, e.g. one
// shared by every process of your site. Default: in memory, per client.
func WithCircuitStore(s CircuitStore) Option { return func(c *config) { c.store = s } }

// WithLastGoodFallback makes a recommendation call return the last good answer to the same request (up to
// 24 hours old) instead of an error when the breaker is open or LIKYLY fails in a way that opens it. Default off.
func WithLastGoodFallback(on bool) Option { return func(c *config) { c.lastGood = on } }

// withClock is a test hook: the breaker's clock (and the default store's).
func withClock(now func() time.Time) Option { return func(c *config) { c.now = now } }

type callKind int

const (
	kindOther callKind = iota
	kindRecommend
	kindEvent
)

func (c *core) circuitKey() string { return circuitKeyPrefix + c.baseURL }

// storeGet / storeSet: a store that panics never breaks a call (the breaker is then treated as closed).
func (c *core) storeGet(key string) (value string, ok bool) {
	defer func() {
		if recover() != nil {
			value, ok = "", false
		}
	}()
	return c.store.Get(key)
}

func (c *core) storeSet(key, value string, ttl time.Duration) {
	defer func() { _ = recover() }()
	c.store.Set(key, value, ttl)
}

func (c *core) lastGoodKey(method, target string, query []queryParam, payload []byte) string {
	sorted := append([]queryParam{}, query...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].key != sorted[j].key {
			return sorted[i].key < sorted[j].key
		}
		return sorted[i].value < sorted[j].value
	})
	h := sha256.New()
	for _, part := range []string{c.baseURL, c.catalog, method, target} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	for _, p := range sorted {
		h.Write([]byte(p.key + "=" + p.value))
		h.Write([]byte{0})
	}
	h.Write(payload)
	return lastGoodKeyPrefix + hex.EncodeToString(h.Sum(nil))
}

// guarded sends a recommendation or event call through the circuit breaker.
func (c *core) guarded(ctx context.Context, cl call, payload []byte, cfg callConfig) (*response, error) {
	lastKey := ""
	if c.lastGood && cl.kind == kindRecommend {
		lastKey = c.lastGoodKey(cl.method, cl.path, cl.query, payload)
	}
	fallback := func(err error) (*response, error) {
		if lastKey != "" {
			if raw, ok := c.storeGet(lastKey); ok {
				return &response{headers: map[string]string{}, raw: []byte(raw)}, nil
			}
		}
		return nil, err
	}

	key := c.circuitKey()
	state, hadState := c.storeGet(key)
	if hadState {
		if until, err := strconv.ParseInt(state, 10, 64); err == nil {
			if left := time.UnixMilli(until).Sub(c.now()); left > 0 {
				return fallback(&CircuitOpenError{RetryAfter: left})
			}
		}
	}

	target := c.buildURL(cl.path, cl.query)
	resp, err := c.once(ctx, cl.method, target, payload, cfg.timeout)
	if err == nil {
		if hadState && state != "0" {
			c.storeSet(key, "0", time.Second)
		}
		if lastKey != "" {
			c.storeSet(lastKey, string(resp.raw), lastGoodTTL)
		}
		return resp, nil
	}
	pause, trips := tripPause(err)
	if !trips {
		return nil, err
	}
	c.storeSet(key, strconv.FormatInt(c.now().Add(pause).UnixMilli(), 10), pause)
	return fallback(err)
}

// tripPause says whether a failure opens the breaker, and for how long.
func tripPause(err error) (time.Duration, bool) {
	var api *APIError
	if errors.As(err, &api) {
		if api.StatusCode != 429 && api.StatusCode < 500 {
			return 0, false // a setup problem: a pause would not fix it
		}
		if (api.StatusCode == 429 || api.StatusCode == 503) && api.hasRetryAfter {
			return min(max(api.RetryAfter, minCircuitPause), maxCircuitPause), true
		}
		return circuitPause, true
	}
	var netErr *NetworkError
	var timeoutErr *TimeoutError
	if errors.As(err, &netErr) || errors.As(err, &timeoutErr) || errors.Is(err, context.DeadlineExceeded) {
		return circuitPause, true
	}
	return 0, false // the caller's own cancellation, a request that could not be built, ...
}
