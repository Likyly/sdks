# LIKYLY for iOS (Swift)

The LIKYLY SDK for apps on Apple platforms: iOS / iPadOS 15+, macOS 12+, tvOS 15+, watchOS 8+.
Swift 5.9+ (Xcode 15+), `async`/`await`, no dependency.

![Two LIKYLY recommendation blocks on a product page: "You may also like" (similar products) and "Customers also liked" (products bought by the same visitors)](https://raw.githubusercontent.com/Likyly/sdks/main/docs/images/recommendations.jpg)

It runs on the visitor's device, so it covers what the **public key** allows:

| | |
|---|---|
| `likyly.placements` / `likyly.recommend(...)` | what to show, where (recommended) |
| `likyly.events` | what visitors do: `view`, `impression`, `click`, `addToCart`, `removeFromCart`, `purchase`, `track`, `trackMany`, `identify` |
| `likyly.recommendations` | what to show, strategy by strategy (advanced): `get`, `popular`, `similar`, `collaborative`, `hybrid`, `session` |
| `LikylySession` | an anonymous visitor id kept on the device, and `identify` at sign-in |

Your catalog (`items`, `users`) is synced from your backend with a server SDK and the secret key -
never from the app.

## Install

Swift Package Manager: in Xcode, *File › Add Package Dependencies…*, or in `Package.swift`:

```swift
.package(url: "https://github.com/likyly/likyly-swift", from: "1.0.0")
// target: .product(name: "Likyly", package: "likyly-swift")
```

## Quick start

```swift
import Likyly

let likyly = try Likyly(apiKey: "pk_live_xxx")   // the PUBLIC key
let session = LikylySession()                     // anonymous id, kept in UserDefaults

// What to show on a product screen (placement configured once in the LIKYLY console)
let recs = try await likyly.recommend(
    "pdp-related",
    context: PlacementContext(itemId: "SKU-456", userId: currentUser?.id, sessionId: session.anonymousId),
    limit: 8)

// What the visitor does - send recommendationId back to attribute it
try await likyly.events.impression(EventInput(itemId: recs.items[0].itemId, sessionId: session.anonymousId,
                                              recommendationId: recs.recommendationId, placement: recs.placement))
try await likyly.events.view(EventInput(itemId: "SKU-456", sessionId: session.anonymousId))

// At sign-in: the anonymous history now counts for the account
try await session.identify(likyly, userId: user.id)

// A purchase: set eventId so a retry can never count it twice
try await likyly.events.purchase(EventInput(itemId: "SKU-456", userId: user.id, eventId: "purchase_\(order.id)_SKU-456",
                                            quantity: 1, properties: ["price": 129.9, "currency": "EUR"]))
```

A complete SwiftUI screen (fetch, impressions on appear, clicks, fallback): [examples/RelatedProductsView.swift](examples/RelatedProductsView.swift).

## Configuration

```swift
let likyly = try Likyly(apiKey: "pk_live_xxx", options: LikylyOptions(
    catalog: "films",                                    // if your account has several catalogs
    timeout: 5,                                          // seconds, per attempt (default 10), but recommendations and events
    maxRetries: 2,                                       // 429, 502, 503, 504, dropped connections
    userAgent: "my-shop-ios/4.2",
    cache: RecommendCacheOptions(ttlSeconds: 3600),      // or nil
    recommendTimeout: 2.5,                               // a recommendation call's time limit (default 2.5 s)
    eventTimeout: 2,                                     // an event call's time limit (default 2 s)
    circuitBreaker: true,                                // see "When LIKYLY is slow or down" (default true)
    circuitStore: UserDefaultsCircuitStore(),            // where the breaker's state lives (default UserDefaults.standard)
    lastGoodAnswer: true                                 // the last good answer (up to 24 h old) instead of an error (default false)
))
```

Every method also takes `options: RequestOptions(timeout:maxRetries:)` for one call, and honours Task
cancellation (a cancelled `.task` throws `CancellationError`).

## Behaviour you can rely on

- **Placement answers are cached** in memory for an hour per placement, context and limit (who the
  anonymous visitor is does not count), and keep their `recommendationId`, so attribution still works.
  `await likyly.clearRecommendationCache()` forgets them.
- **When LIKYLY is slow or down**, a screen is never held by it. The recommendation calls (`placements.recommend`,
  `recommendations.get`) and the event calls (`events`) follow LIKYLY's
  [resilience contract](https://github.com/Likyly/sdks/blob/main/docs/RESILIENCE.md):
  - a **time limit** of 2.5 s for a recommendation and 2 s for an event, counted from the moment the call is sent
    (`recommendTimeout`, `eventTimeout`, or `RequestOptions(timeout:)` for one call);
  - a **circuit breaker**: the first timeout, network error, 5xx or 429 opens it for 30 s (a 429 or 503 with
    `Retry-After` sets the pause instead, between 1 and 300 s). While it is open nothing is sent:
    recommendation calls throw `LikylyError.paused` at once (show your own fallback instead of a spinner) and
    events are skipped (their result has `skipped == true`). The first call after the pause is sent. Other 4xx
    errors never open it; a 2xx (even `X-Likyly-Cache: DEGRADED`) is a success. These calls are sent once,
    never retried. Its state is kept in `UserDefaults.standard`, so it holds for the whole app and across
    launches; pass `circuitStore:` to keep it elsewhere;
  - a **fallback**: with `lastGoodAnswer: true`, a failed or skipped recommendation call returns the last good
    answer of the same call (same placement and context) when it is less than 24 hours old.
- **Retries**: the other reads are retried with exponential backoff and jitter. With `circuitBreaker: false`,
  recommendations are retried too, and an event is retried when it carries an `eventId` (a 429 is always
  retried, nothing was recorded).
- **Ids** are your own strings, sent as is (`gid://shopify/Product/9` is fine).

## Errors

Everything thrown is a `LikylyError`:

```swift
do {
    recs = try await likyly.recommend("home-personalized", context: ctx)
} catch LikylyError.paused {
    showFallback()
} catch let error as LikylyError {
    print(error.localizedDescription, error.statusCode ?? 0, error.requestId ?? "")
}
```

`validation` (before sending, or a 422) · `network` · `timeout` · `paused` · `authentication` (401) ·
`permissionDenied` (403) · `notFound` (404) · `rateLimit` (429, `retryAfter`) · `api` (other statuses).

## Security and privacy

- The constructor **refuses a secret (`sk_`) or developer (`lk_`) key**: anything in an app binary can be
  extracted. Use the public key (`pk_`, account page's "Clé publique").
- `LikylySession` is a random id stored in your app's `UserDefaults`, not the IDFA, never shared with other
  apps: no App Tracking Transparency prompt is needed. Declare *Product Interaction* data in your App
  Store privacy label. `session.reset()` at sign-out.

## Tests

```sh
swift test
```

The suite replays the request/response scenarios shared by every LIKYLY SDK
(`conformance/scenarios.json`) for the public-key operations, plus the retry, cache, pause,
encoding and session rules.

`LiveTests` plays a whole app session against a real API (views, placement, cache, impression and
click, identify, idempotent purchase, batch, errors) when `LIKYLY_TEST_URL`, `LIKYLY_TEST_SECRET_KEY`
and `LIKYLY_TEST_PUBLIC_KEY` are set; it is skipped otherwise.
