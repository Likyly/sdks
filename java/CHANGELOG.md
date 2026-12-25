# Changelog

## [1.1.1](https://github.com/Likyly/sdks/compare/java-v1.1.0...java-v1.1.1) (2026-12-25)


### Bug Fixes

* **java:** jackson-databind 2.18.13 - closes the 12 security advisories open on 2.17.2 ([2ba1b90](https://github.com/Likyly/sdks/commit/2ba1b90371b38b6e0c49d2912133e02552e2ee51))

## [1.1.0](https://github.com/Likyly/sdks/compare/java-v1.0.2...java-v1.1.0) (2026-12-14)


### Features

* **java:** resilience contract - time limit, circuit breaker and last good answer for recommendations and events ([22f3351](https://github.com/Likyly/sdks/commit/22f3351ecbdd562ba535d2ba660c4e4fb4430389))
* placement context exclude_item_ids in every SDK - a product never twice on one page ([26daea9](https://github.com/Likyly/sdks/commit/26daea9001bbad8847f8fad29e4690b0e942e7e3))


### Documentation

* "When LIKYLY is slow or down" in every generated README - time limit, circuit breaker, fallback and shared state with each SDK's own option and error names (sdks.json resilience + errors.paused), config rows for the new options; TypeScript and PHP READMEs back in sync with the generator ([5a62103](https://github.com/Likyly/sdks/commit/5a62103828c276846e7a422cffbd281beb4e3c7c))
* **java,dotnet:** READMEs back to their generated form, resilience options shown in the config samples ([5e278aa](https://github.com/Likyly/sdks/commit/5e278aa70c3a9041cad653cb26f82f893e222f7f))

## [1.0.2](https://github.com/Likyly/sdks/compare/java-v1.0.1...java-v1.0.2) (2026-11-20)


### Documentation

* every SDK README says LIKYLY keeps visitor data 13 months, and an anonymous id should live 13 months at most ([a71669d](https://github.com/Likyly/sdks/commit/a71669d34758d5b0326ed254ce548821891a5382))

## [1.0.1](https://github.com/Likyly/sdks/compare/java-v1.0.0...java-v1.0.1) (2026-11-10)


### Documentation

* a picture of what LIKYLY shows on every SDK README (product page with two recommendation blocks), hosted in the repo and linked by absolute URL so PyPI, npm, crates.io and NuGet display it ([66253b0](https://github.com/Likyly/sdks/commit/66253b0362ec663b59b47b6c27fe045882762789))
* package descriptions, keywords and READMEs as published ([cb1796c](https://github.com/Likyly/sdks/commit/cb1796c372a881338e77f647c0482ae06a708ed7))
