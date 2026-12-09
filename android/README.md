# LIKYLY for Android

The official Android / Kotlin client for LIKYLY: show recommendations in your app and record what visitors
do, so LIKYLY learns from it.

![Two LIKYLY recommendation blocks on a product page: "You may also like" (similar products) and "Customers also liked" (products bought by the same visitors)](https://raw.githubusercontent.com/Likyly/sdks/main/docs/images/recommendations.jpg)

- Pure Kotlin, Java 8 bytecode: works in any Android app (minSdk 21+) and on any JVM. No Android Gradle Plugin
  needed to build it.
- One dependency, `kotlinx-coroutines-core`, which your app almost certainly has already. No JSON library, no
  HTTP library: it uses `java.net.HttpURLConnection` (swap in OkHttp with your own `LikylyTransport`).
- `suspend` functions: call them from `viewModelScope`, `lifecycleScope` or any coroutine.

## Install

```kotlin
// app/build.gradle.kts
dependencies {
    implementation("com.likyly:likyly-android:1.0.0")
}
```

Your app needs the `INTERNET` permission (`<uses-permission android:name="android.permission.INTERNET" />`).

## Use the public key - never the secret key

An app runs on the visitor's phone, and anyone can extract a key from an APK. Use the **public key**
(`pk_...`, account page, "Clé publique"): it can only ask for recommendations and record events. The
constructor refuses a secret (`sk_`) or developer (`lk_`) key with a `ValidationException`, so the mistake
fails at once instead of shipping. Your catalog (items, users) is sent from your backend, with the secret key
and a server SDK.

## Quick start

Build one client and one session for the whole app:

```kotlin
class ShopApp : Application() {
    lateinit var likyly: Likyly
    lateinit var session: LikylySession

    override fun onCreate() {
        super.onCreate()
        likyly = Likyly(BuildConfig.LIKYLY_PUBLIC_KEY)
        // An anonymous visitor id, created once and kept in the app's private files.
        session = LikylySession(FileAnonymousIdStore(filesDir))
    }
}
```

Ask a placement what to show, then report what was shown and tapped, with the `recommendationId` it came with:

```kotlin
viewModelScope.launch {
    val result = try {
        likyly.recommend(
            PlacementRequest(
                placement = "pdp-related",                       // configured once in LIKYLY
                context = PlacementContext(itemId = productId, userId = userId, sessionId = session.anonymousId),
                limit = 4,
            ),
        )
    } catch (e: LikylyException) {
        null // show your own content instead (see "When LIKYLY is unavailable")
    }
    _items.value = result?.items.orEmpty()
}

// A card became visible (once per card):
likyly.events.impression(EventInput(itemId = item.itemId, sessionId = session.anonymousId,
    recommendationId = result.recommendationId, placement = "pdp-related"))

// A card was tapped:
likyly.events.click(EventInput(itemId = item.itemId, sessionId = session.anonymousId,
    recommendationId = result.recommendationId, placement = "pdp-related"))
```

Record what visitors do anywhere else too:

```kotlin
likyly.events.view(EventInput(itemId = "SKU-456", userId = userId, sessionId = session.anonymousId))
likyly.events.addToCart(EventInput(itemId = "SKU-456", sessionId = session.anonymousId, quantity = 1))
likyly.events.purchase(EventInput(itemId = "SKU-456", userId = userId, quantity = 1,
    eventId = "purchase_${orderId}_SKU-456"))           // an eventId makes retries safe
likyly.events.track("favorite", EventInput(itemId = "SKU-456", userId = userId)) // your own event types
```

When the visitor signs in, attach their anonymous history to their account (once; calling it again is harmless):

```kotlin
session.identify(likyly, userId)
```

A complete ViewModel is in [examples/RecommendationsViewModel.kt](examples/RecommendationsViewModel.kt).

## When LIKYLY is unavailable

A screen is never held by LIKYLY. The recommendation calls (`placements.recommend`, `recommendations.get`) and
the event calls (`events`) follow LIKYLY's [resilience contract](https://github.com/Likyly/sdks/blob/main/docs/RESILIENCE.md):

- **Time limit**: 2.5 s for a recommendation, 2 s for an event, counted from the moment the call is sent
  (`recommendTimeoutMillis`, `eventTimeoutMillis`).
- **Circuit breaker**: the first network error, timeout, 5xx or 429 opens it for 30 s (a 429 or 503 with
  `Retry-After` sets the pause instead, between 1 and 300 s). While it is open nothing is sent: recommendation
  calls throw `PausedException` at once, so the screen shows its own content instead of waiting, and events are
  skipped (their result has `skipped = true`). The first call after the pause is sent. Other 4xx errors never
  open it; a 2xx (even `X-Likyly-Cache: DEGRADED`) is a success. These calls are sent once, never retried.
- **Its state** is shared by every client of the app process. To keep it across launches, pass
  `circuitStore = FileCircuitStore(context.filesDir)`, or wrap your `SharedPreferences` in a `CircuitStore`
  (`get(key)`, `set(key, value, ttlMillis)`).
- **Fallback**: with `lastGoodAnswer = true`, a failed or skipped recommendation call returns the last good
  answer of the same call (same placement and context) when it is less than 24 hours old.

Placement answers are also cached in memory for one hour (same placement, limit and context), so going back to
a screen costs nothing.

```kotlin
Likyly(key, LikylyOptions(cache = RecommendCacheOptions(ttlSeconds = 600)))
Likyly(key, LikylyOptions(cache = null))                                 // no cache
Likyly(key, LikylyOptions(circuitStore = FileCircuitStore(context.filesDir), lastGoodAnswer = true))
likyly.clearRecommendationCache()                                        // forget the cached answers, end a pause
```

## Configuration

| Option | `LikylyOptions` field | Default |
|---|---|---|
| Base URL | `baseUrl` | `https://api.likyly.com` |
| Catalog | `catalog` | your only catalog |
| Timeout | `timeoutMillis` (per attempt, but recommendations and events) | 10 000 |
| Retries | `maxRetries` | 2 |
| User-Agent suffix | `userAgent` | none |
| Recommendation cache | `cache` | 1 hour |
| HTTP stack | `transport` (`LikylyTransport`) | `HttpURLConnection` |
| Recommendation time limit | `recommendTimeoutMillis` | 2 500 |
| Event time limit | `eventTimeoutMillis` | 2 000 |
| Circuit breaker | `circuitBreaker` | `true` (30 s pause, `cache.pauseSeconds`) |
| Circuit breaker state | `circuitStore` (`CircuitStore`) | in memory, shared by the app process |
| Last good answer as fallback | `lastGoodAnswer` | `false` |

Retries: outside recommendations and events, 429, 502, 503, 504 and dropped connections are retried with
backoff (a `Retry-After` up to 60 s is honoured). With `circuitBreaker = false`, recommendations and events are
retried too, except an event without `eventId` after an ambiguous failure, so it is never recorded twice.

## Errors

Every exception is a `LikylyException`; coroutine cancellation is never wrapped.

| Exception | When |
|---|---|
| `ValidationException` | invalid call, caught before sending, or a 422 (`statusCode`, `requestId`) |
| `NetworkException` | no HTTP response (offline, DNS, connection reset) |
| `TimeoutException` | the request timed out |
| `PausedException` | LIKYLY failed moments ago: the circuit breaker is open, nothing was sent; `retryInSeconds` |
| `ApiException` | any other error status: `statusCode`, `requestId`, `retryAfterSeconds`, `body` |
| `AuthenticationException` | 401 - missing, invalid or revoked key |
| `PermissionDeniedException` | 403 - e.g. an operation the public key cannot do |
| `NotFoundException` | 404 - e.g. an unknown placement |
| `RateLimitException` | 429 - see `retryAfterSeconds` |

## Methods

| Operation | Method |
|---|---|
| placements.recommend | `likyly.recommend(...)` / `likyly.placements.recommend(...)` |
| events | `track`, `trackMany`, `impression`, `view`, `click`, `addToCart`, `removeFromCart`, `purchase`, `identify` |
| recommendations (advanced) | `get`, `popular`, `similar`, `collaborative`, `hybrid`, `session` |

`items` and `users` are not in this SDK: they need the secret key, which never belongs in an app.

## Java

The API is `suspend`-only. From Java, wrap calls in a small Kotlin helper (`CoroutineScope.future { ... }`
from `kotlinx-coroutines-jdk8`, or a callback) in your app.

## ProGuard / R8

No rules needed: the SDK uses no reflection.

## Development

```sh
./gradlew test    # conformance scenarios (../conformance/scenarios.json) + behaviour tests
./gradlew jar     # build/libs/likyly-android-1.0.0.jar
```

Against a real API (a throwaway one in Docker): `../conformance/local-api.sh start`, then
`set -a; source ../conformance/.local-api.env; set +a; ./gradlew test` also runs `LiveTest` - a whole app
session (views, placement, cache, impression and click, identify, idempotent purchase, batch, errors).
