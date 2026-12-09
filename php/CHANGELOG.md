# Changelog

## [1.1.0](https://github.com/Likyly/sdks/compare/php-v1.0.4...php-v1.1.0) (2026-12-09)


### Features

* **php:** resilience contract - 2 s recommendations and events by default, a circuit breaker with a pluggable shared store, and the last good answer as a fallback ([4792b7f](https://github.com/Likyly/sdks/commit/4792b7f4ec0e349a72bfa550a224ffd62bfd32fe))
* placement context exclude_item_ids in every SDK - a product never twice on one page ([26daea9](https://github.com/Likyly/sdks/commit/26daea9001bbad8847f8fad29e4690b0e942e7e3))


### Documentation

* "When LIKYLY is slow or down" in every generated README - time limit, circuit breaker, fallback and shared state with each SDK's own option and error names (sdks.json resilience + errors.paused), config rows for the new options; TypeScript and PHP READMEs back in sync with the generator ([5a62103](https://github.com/Likyly/sdks/commit/5a62103828c276846e7a422cffbd281beb4e3c7c))

## [1.0.4](https://github.com/Likyly/sdks/compare/php-v1.0.3...php-v1.0.4) (2026-11-20)


### Documentation

* every SDK README says LIKYLY keeps visitor data 13 months, and an anonymous id should live 13 months at most ([a71669d](https://github.com/Likyly/sdks/commit/a71669d34758d5b0326ed254ce548821891a5382))

## [1.0.3](https://github.com/Likyly/sdks/compare/php-v1.0.2...php-v1.0.3) (2026-11-10)


### Documentation

* a picture of what LIKYLY shows on every SDK README (product page with two recommendation blocks), hosted in the repo and linked by absolute URL so PyPI, npm, crates.io and NuGet display it ([66253b0](https://github.com/Likyly/sdks/commit/66253b0362ec663b59b47b6c27fe045882762789))
* package descriptions, keywords and READMEs as published ([cb1796c](https://github.com/Likyly/sdks/commit/cb1796c372a881338e77f647c0482ae06a708ed7))

## [1.0.2](https://github.com/Likyly/sdks/compare/php-v1.0.0...php-v1.0.2) (2026-11-07)


### Bug Fixes

* **php:** accept Guzzle 8, which Laravel 13 ships ([b492ac3](https://github.com/Likyly/sdks/commit/b492ac3133fab4e512209c6907c6a1aba5d5c8c2))


### Miscellaneous Chores

* **php:** release 1.0.2 ([8daa46c](https://github.com/Likyly/sdks/commit/8daa46c2992213521d28853ea495e1e07b8dccd3))
