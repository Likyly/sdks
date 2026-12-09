# LIKYLY SDK for Ruby

[LIKYLY](https://likyly.com) shows each visitor of your site the products they are most likely to want:
"You may also like" on a product page, "Recommended for you" on the home page, "Complete your order" in
the cart. It learns from what visitors actually do, and gets better as they do it.

![Two LIKYLY recommendation blocks on a product page: "You may also like" (similar products) and "Customers also liked" (products bought by the same visitors)](https://raw.githubusercontent.com/Likyly/sdks/main/docs/images/recommendations.jpg)

This is the official Ruby client for the LIKYLY API. Your code uses it to:

1. **Send your catalog**: the products, articles or films you want recommended.
2. **Report what visitors do**: they view a product, add it to their cart, sometimes buy it. Browsing
   alone is useful: a visitor who never buys still teaches LIKYLY what goes together, and still gets
   recommendations.
3. **Ask what to show**: the products to recommend on a page, for a visitor, or both.
4. **Report what happened to the recommendations**: which ones were shown and which were clicked. LIKYLY
   learns which recommendations work, and you can measure what they bring in.

## Install

```sh
gem install likyly
# or in your Gemfile:
gem "likyly"
```

Ruby 3.0 or later. No dependency (standard library `net/http` and `json`), no Rails required. Thread-safe.

## Quick start

### Initialize

Create one client and reuse it. Use your **secret** key on your server (see [Which key?](#which-key)).

```ruby
require "likyly"

# Backend only: the secret key gives access to your catalog and your users.
likyly = Likyly::Client.new(
  api_key: ENV.fetch("LIKYLY_SECRET_KEY")
)
```

### Send your catalog

```ruby
# Send your catalog once (and whenever it changes). Ids are YOUR ids: SKUs, UUIDs, Shopify gids...
likyly.items.upsert_many([
  { item_id: "SKU-1", title: "Nike Air Max", description: "Running shoe with air cushioning",
    properties: { "category" => "shoes", "brand" => "Nike", "price" => 129.9 } },
  { item_id: "SKU-2", title: "Adidas Ultraboost", description: "Responsive running shoe",
    properties: { "category" => "shoes", "brand" => "Adidas", "price" => 149 } },
  { item_id: "SKU-3", title: "Nike Pegasus", description: "Everyday running shoe",
    properties: { "category" => "shoes", "brand" => "Nike", "price" => 119 } }
])

# Users are optional: describe them if you want the profile to travel with their events.
likyly.users.upsert("user_123", properties: { "country" => "FR", "segment" => "premium" })
```

Ids are your own: any string (`SKU-123`, a UUID, `gid://shopify/Product/123`). `properties` is free-form; `category` and `description` improve similarity, everything else is stored as is.

### Track events

```ruby
# Tell LIKYLY what your visitors do.
likyly.events.view(user_id: "user_123", item_id: "SKU-1")

# Purchases carry an event_id: replaying the call can never count the sale twice.
likyly.events.purchase(
  event_id: "purchase_order_9281_SKU-1",
  user_id: "user_123",
  item_id: "SKU-1",
  quantity: 1,
  properties: { "price" => 129.9, "currency" => "EUR", "orderId" => "order_9281" }
)
```

### Get recommendations

```ruby
# Ask what to show. You never pick an algorithm: LIKYLY chooses the best strategy for what it knows.
recs = likyly.recommendations.get(user_id: "user_123", placement: "homepage", limit: 3)

puts "strategy: #{recs.strategy}"
recs.items.each { |item| puts "#{item.item_id} #{item.title}" }
```

You never choose an algorithm: LIKYLY picks the best strategy for what it knows about the visitor and tells you which one it used (`strategy`: `hybrid`, `content`, `collaborative`, `session` or `popular`). With no user, no session and no item you still get a useful answer: what is popular.

### Placements: the recommended way

```ruby
# The recommended way: a placement ("pdp-related"...) is configured once in LIKYLY - strategy,
# fallback, filters - and your page only says where it is and what it knows.
related = likyly.placements.recommend(placement: "pdp-related", context: { item_id: "SKU-123", session_id: "sess_abc" }, limit: 4)
puts "strategy used: #{related.strategy_used}"

# When an anonymous visitor signs in, attach their session's history to their account.
linked = likyly.events.identify(user_id: "user_123", session_id: "sess_abc")
puts "linked: #{linked.linked_interactions}"
```

A placement (`pdp-related`, `home-for-you`, `cart-cross-sell`...) is configured once in LIKYLY, by your coding assistant through the MCP server or in the console: strategy, fallback, filters, how many items. Your code only names it and passes what it knows (`itemId`, `userId`, `sessionId`, ...); change the configuration later without redeploying. `identify` attaches an anonymous visitor's history to their account the moment they sign in, so their recommendations stay personal.

### Close the loop

```ruby
# Send the recommendation_id back: LIKYLY measures which recommendations get seen, clicked and bought.
first = recs.items.first
likyly.events.impression(user_id: "user_123", item_id: first.item_id, recommendation_id: recs.recommendation_id, placement: "homepage")
likyly.events.click(user_id: "user_123", item_id: first.item_id, recommendation_id: recs.recommendation_id, placement: "homepage")
```

Send the recommendation id back on the events that follow (`impression` when it is displayed, `click`, `add_to_cart`, `purchase`) and LIKYLY can measure which recommendations actually convert.

## Which key?

| | Secret key | Public key |
|---|---|---|
| Where | your server only | anywhere, including a web page |
| Recommendations | yes | yes |
| Record events | yes | yes |
| Items and users (create, read, delete) | yes | no (`Likyly::PermissionDeniedError`) |
| `debug` explanations | yes | no |

The public key can only read recommendations and write events, so it is safe to expose. **Never put the secret key in code that ships to a browser or a mobile app.**

```ruby
# Where the code is exposed to visitors, use the PUBLIC key: it can only read recommendations and record events.
front = Likyly::Client.new(
  api_key: ENV.fetch("LIKYLY_PUBLIC_KEY")
)

# A visitor who is not logged in: use an anonymous session id (any string you generate and keep in a cookie).
front.events.view(session_id: "sess_abc", item_id: "SKU-2")
for_visitor = front.recommendations.get(session_id: "sess_abc", viewed_item_ids: ["SKU-2"], placement: "product_page", limit: 3)
```

## Events

`track` is the one mechanism; `impression`, `view`, `click`, `add_to_cart`, `remove_from_cart` and `purchase` are shortcuts that call it with the matching type. Event types are **open strings**: use your own (`favorite`, `share`, `video_played`, ...) as freely as the official ones.

```ruby
# Any string is a valid event type: track what matters to your business.
likyly.events.track("favorite", user_id: "user_123", item_id: "SKU-2", properties: { "list" => "wishlist" })

# Up to 1000 events per call, each with its own type.
likyly.events.track_many([
  { type: "view", user_id: "user_123", item_id: "SKU-3" },
  { type: "add_to_cart", user_id: "user_123", item_id: "SKU-3", quantity: 1 }
])
```

- An event needs an item and a user, a session, or both (both ties the anonymous session to the user once they log in).
- Anonymous visitors: generate a random session id and keep it in a first-party cookie or storage; no login needed. Give it 13 months at most from its creation, never extended by later visits (the TypeScript SDK's `LikylySession` does this for you).
- **Retention: 13 months.** LIKYLY deletes events, recommendation traces and inactive signed-in users once they are 13 months old, for every account.
- `properties` is a free-form object (price, currency, order id, ...). Its keys are stored exactly as you send them and are never renamed by the SDK.
- `event_id` (idempotency key): replaying an event with the same id records nothing and returns `duplicate: true`. Set it on purchases, for example `purchase_<orderId>_<itemId>`.
- `placement` is a free-form label of where something happened or will be displayed (`homepage`, `product_page`, `cart`, ...).

## Advanced recommendations

`recommendations.get` is the normal way. When you want to pick the strategy yourself:

```ruby
# Advanced Recommendations: one strategy at a time, when you want to choose.
similar = likyly.recommendations.similar(item_id: "SKU-1", limit: 3)
hybrid = likyly.recommendations.hybrid(user_id: "user_123", item_id: "SKU-1", alpha: 0.7, limit: 3)
session = likyly.recommendations.session(viewed_item_ids: %w[SKU-1 SKU-2], limit: 3)
```

| Strategy | What it does |
|---|---|
| `popular` | The most popular items: the fallback for a visitor with no history |
| `similar` | Items similar to one item (content similarity), no user needed |
| `collaborative` | What users with similar histories liked. Needs a trained model, otherwise a not-found error |
| `hybrid` | Similar items personalised for a user; `alpha` (0 to 1) weighs collaborative against content |
| `session` | Recency-weighted, from `viewed item ids` or from a user's own view history (exactly one) |

These endpoints carry ids in the URL path, so ids containing `/` (such as `gid://shopify/Product/1`) or, for the session list, `,` are refused with a validation error: use `recommendations.get`, which takes ids in the request body.

## Errors

Errors are typed (every one is a `Likyly::Error`). Catch the specific ones you care about:

| Error | When |
|---|---|
| `Likyly::ValidationError` | The request is invalid: caught by the SDK before anything is sent, or a 422 from the API (the message names the offending fields) |
| `Likyly::AuthenticationError` | 401: missing, invalid or revoked API key |
| `Likyly::PermissionDeniedError` | 403: for example a public key used for a secret-key operation, or a plan limit |
| `Likyly::NotFoundError` | 404 |
| `Likyly::RateLimitError` | 429: see the retry-after value |
| `Likyly::ApiError` | Any other error status from the API (the four rows above are its subtypes) |
| `Likyly::NetworkError` | No HTTP response: DNS, connection reset, TLS |
| `Likyly::TimeoutError` | The request timed out |
| `Likyly::CircuitOpenError` | LIKYLY failed moments ago, so nothing was sent (see "When LIKYLY is slow or down") |

Errors that come from the API carry `#status_code`, `#request_id`, `#retry_after` (seconds), `#body`. Quote the request id when you contact support.

```ruby
begin
  likyly.items.get("does-not-exist")
rescue Likyly::NotFoundError => e
  puts "no such item, request #{e.request_id}"
rescue Likyly::RateLimitError => e
  puts "slow down, retry in #{e.retry_after} s"
end
```

## Retries and timeouts

The SDK retries transient failures for you (2 retries by default, exponential backoff from 0.5 s capped at 8 s, with full jitter):

- **429**: always retried, honouring `Retry-After`. A `Retry-After` longer than 60 s is not waited for: the rate-limit error is returned instead.
- **502, 503, 504, dropped connections and timeouts**: retried only when replaying the call is harmless: reads, upserts, deletes, events that carry an `event_id`, and batches where every event has one.
- An event **without** an `event_id` is never retried after an ambiguous failure, so a flaky network can never record a purchase twice. Set `event_id` on events you care about and they become safe to retry.
- Other 4xx errors are never retried.
- **Recommendations and events are not retried** while the circuit breaker is on: a page does not wait on a second attempt. Turn the circuit breaker off to get them back.

## When LIKYLY is slow or down

LIKYLY never blocks your store ([resilience contract](https://github.com/Likyly/sdks/blob/main/docs/RESILIENCE.md)). This covers recommendations and events; every other call keeps the timeout and retries above.

- **Time limit**: recommendations and events get 2 s, or the `timeout:` you set, counted from the moment the call is sent.
- **Circuit breaker**: after a timeout, a network error, a 5xx or a 429, recommendations and events are not sent for 30 seconds, or for the `Retry-After` of a 429 or 503 (between 1 s and 300 s). Recommendations then raise `Likyly::CircuitOpenError` at once (`retry_after` = seconds left); events send nothing and return a result with `skipped` true. Other 4xx errors (a setup problem) never pause it; any 2xx, including an `X-Likyly-Cache: DEGRADED` answer, closes it. `circuit_breaker: false` turns it off and brings the retries back.
- **Fallback**: off by default. With `last_good_fallback: true`, a recommendation that fails or is paused returns the last good answer of the same call (same placement and context), up to 24 hours old; never after an ordinary 4xx. Otherwise, show your own products, or nothing.
- **Shared state**: in memory per client (at most 1,000 entries, thread-safe). Pass a `circuit_store:` (anything answering `get(key)` and `set(key, value, ttl)`) over Redis or your cache to share it between processes. A failing store never fails a call.

## Configuration

| Setting | Option | Default |
|---|---|---|
| API key | `api_key:` | required |
| Base URL | `base_url:` | `https://api.likyly.com` |
| Catalog | `catalog:` | your only catalog |
| Timeout | `timeout:` (seconds) | 10 (2 for recommendations and events, unless set) |
| Retries | `max_retries:` | 2 |
| User-Agent suffix | `user_agent:` | none |
| Custom HTTP | `transport:` (anything answering `call(method, url, headers, body, timeout)`) | `Net::HTTP` |
| Circuit breaker | `circuit_breaker:` | `true` |
| Shared state | `circuit_store:` | in memory, per client |
| Last good answer | `last_good_fallback:` | `false` |

```ruby
tuned = Likyly::Client.new(
  api_key: ENV.fetch("LIKYLY_SECRET_KEY"),
  timeout: 5, # seconds per socket operation (default 2 for recommendations and events, 10 for the rest)
  max_retries: 3, # automatic retries on 429 / 502 / 503 / 504 / network errors (default 2, 0 disables)
  user_agent: "my-shop/1.4", # appended to the SDK's User-Agent
)
```

Every method also accepts `timeout:` and `max_retries:` keywords.

## API reference

`key` says which API key may call it: **S** = secret key only, **P** = public or secret key.

| Method | What it does | Key |
|---|---|---|
| `likyly.items.get` | One item by your own id | S |
| `likyly.items.list` | One page of the catalog (`limit` / `offset`), with the catalog's total | S |
| `likyly.items.upsert` | Create or replace an item (idempotent) | S |
| `likyly.items.delete` | Remove an item (events already recorded for it are kept) | S |
| `likyly.items.upsert_many` | Batch upsert, 1 to 1000 items | S |
| `likyly.items.import` | Alias of the batch upsert above (JSON batch) | S |
| `likyly.items.delete_many` | Batch delete, 1 to 1000 ids; unknown ids are reported, not raised | S |
| `likyly.users.get` | One user profile | S |
| `likyly.users.list` | One page of users (`limit` / `offset`) | S |
| `likyly.users.upsert` | Create or replace a profile (free-form `properties`) | S |
| `likyly.users.delete` | Erase the profile **and every event recorded for that user** | S |
| `likyly.users.import` | Batch upsert of users, 1 to 1000 | S |
| `likyly.events.track` | Record an event of any type (open string) | P |
| `likyly.events.track_many` | Up to 1000 events in one call, each with its own type | P |
| `likyly.events.impression` | The item was displayed to the visitor | P |
| `likyly.events.view` | The visitor looked at the item | P |
| `likyly.events.click` | The visitor clicked the item | P |
| `likyly.events.add_to_cart` | The visitor added the item to their cart | P |
| `likyly.events.remove_from_cart` | The visitor removed the item from their cart | P |
| `likyly.events.purchase` | The visitor bought the item (set an event id) | P |
| `likyly.events.identify` | An anonymous visitor signed in: attach their session's history to their user id | P |
| `likyly.placements.recommend` | Recommendations for a named placement configured in LIKYLY (the recommended way) | P |
| `likyly.recommendations.get` | Recommendations with the automatic strategy: user, session, item or viewed items | P |
| `likyly.recommendations.popular` | Advanced: the most popular items | P |
| `likyly.recommendations.similar` | Advanced: items similar to one item | P |
| `likyly.recommendations.collaborative` | Advanced: what similar users liked (needs a trained model) | P |
| `likyly.recommendations.hybrid` | Advanced: similar items personalised for a user (`alpha`) | P |
| `likyly.recommendations.session` | Advanced: from viewed items or a user's view history | P |

Lists are paginated with `limit` and `offset` (the API's default page is 100 items); the total is reported next to the page. Users have a batch `import` but no batch delete: the API has no such endpoint. `import` on items is an alias of the batch upsert (the CSV import is a dashboard feature).

## Notes for Ruby

- Rails: create one client in an initializer (`LIKYLY = Likyly::Client.new(api_key: Rails.application.credentials.likyly_secret_key)`); nothing in the gem depends on Rails.
- Fields are `snake_case` keywords (`item_id:`, `recommendation_id:`); the keys inside `properties` are yours and are never renamed. Results are `Struct`s (`recs.items.first.item_id`).

## Documentation and support

- Documentation: <https://likyly.com/docs/sdk/ruby>
- REST API reference (OpenAPI): <https://api.likyly.com/docs>
- Package: likyly on RubyGems

MIT licensed.
