# Resilience: time limit, circuit breaker and fallback

One rule for every LIKYLY integration: **a store is never blocked by LIKYLY**. When LIKYLY is
slow or down, the page shows the last good answer, or the platform's own products, or nothing,
and it does so at once. This page is the shared contract: the SDKs, the Shopify app and the
CMS modules (WordPress, PrestaShop, Magento, Drupal) all follow it, and each one runs the test
cases listed at the end.

## Which calls it covers

Calls made while a page is built or shown:

- recommendations: `POST /placements/{slug}/recommend` (and the legacy `GET /getRec`);
- storefront events: `POST /events/{type}`, `POST /events/batch`, `POST /events/identify`.

It does **not** cover back-office calls (catalog sync and import, connecting a store, key
checks, placement edits): those must report LIKYLY's errors to the merchant as they are.

## Time limit

| Where the call runs | Recommendations | Events |
| --- | --- | --- |
| Browser (JavaScript SDK, Shopify app) | 2.5 s | 2 s, never awaited by the page |
| Store server (PHP modules, server SDKs) | 2 s | 2 s, non-blocking where the platform allows |

The limit counts from the moment this call is sent. Time a block spent waiting for another
block of the same page is not counted.

## What trips the breaker

| Outcome | Trips the breaker | What the page does |
| --- | --- | --- |
| No answer within the time limit | yes | fallback |
| Network error (DNS, refused, reset, TLS) | yes | fallback |
| HTTP 5xx | yes | fallback |
| HTTP 429 | yes | fallback |
| HTTP 400, 401, 403, 404, 409, 422 | **no**: a setup problem, a pause would not fix it | fallback; the error is logged or raised to the caller |
| HTTP 2xx, including `X-Likyly-Cache: DEGRADED` | no, it is a success | LIKYLY's answer |

## The breaker

- **Opens on the first failure.** One visitor already paid the time limit; no other one should.
- **Pause: 30 s.** When a 429 or 503 carries `Retry-After` (seconds or an HTTP date), the pause
  is that long instead, between 1 s and 300 s.
- **While open:** no request is sent. Recommendations go straight to the fallback; events are
  dropped (or kept in a local queue that is sent later, where the integration already has one).
- **After the pause:** the next call is sent. A success closes the breaker; a failure opens it
  again for a new pause.
- **One breaker per LIKYLY API address**, shared by recommendations and events.

Where its state lives, so that one failure protects everybody:

| Integration | State |
| --- | --- |
| Browser | `localStorage` key `likyly:circuit` (`{"until": <epoch ms>}`): every tab of the site |
| WordPress | a transient, `likyly_circuit_until` (object cache when the site has one) |
| PrestaShop, Magento, Drupal | the platform's cache, key `likyly_circuit_until` |
| Server SDKs | in memory per client by default, with a pluggable store (`get(key)` / `set(key, value, ttl)`) so a framework can share it across processes |

## Fallback, in this order

1. **The last good answer** for the same block and context, kept up to 24 hours (the normal
   cache keeps it a shorter time; the fallback accepts an older copy).
2. **The platform's own products**: Shopify `/recommendations/products.json` (intent `related`,
   or `complementary` for cart and bought-together blocks; blocks with no current product start
   from the last product the visitor viewed), WooCommerce related, upsell and cross-sell
   products, PrestaShop accessories and same-category products, Magento related, upsell and
   cross-sell products.
3. **Nothing**: the block stays hidden.

A shopper never sees an error. Fallback products carry no `recommendation_id`, so no LIKYLY
impression or click is sent for them.

## Shared test cases

Every integration has a test for each case, named with its id.

| Id | Given | Expect |
| --- | --- | --- |
| C1 | LIKYLY does not answer within the time limit | fallback; breaker open; a second call within 30 s sends no request |
| C2 | network error | same as C1 |
| C3 | 500, 502 or 503 | same as C1 |
| C4 | 429 without `Retry-After` | breaker open 30 s |
| C5 | 429 or 503 with `Retry-After: 120`; then with `Retry-After: 3600` | open 120 s; then 300 s |
| C6 | 400, 401, 403, 404 or 422 | fallback (or the error, for an SDK caller); breaker stays closed; the next call sends a request |
| C7 | 200 with `X-Likyly-Cache: DEGRADED` | LIKYLY's answer; breaker closed |
| C8 | the pause is over and LIKYLY answers | one request is sent; the breaker closes |
| C9 | the pause is over and LIKYLY fails again | the breaker opens for a new pause |
| C10 | a second tab, process or client sharing the same state | it sees the open breaker and sends nothing |
| C11 | a block waits for another block, then sends its call | its time limit starts when its own call is sent |
| C12 | an event while the breaker is open | no request; the page is not delayed |
| C13 | fallback with a last good answer younger than 24 h | that answer is shown |
| C14 | fallback with no last good answer | the platform's products, else the block stays hidden |
