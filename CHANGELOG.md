## [1.1.0](https://github.com/Lotso-trading/api/compare/v1.0.0...v1.1.0) (2026-12-06)

### ✨ Features

* **config:** add liveBalanceUsdc and liveInitialCapitalUsdc to config schema ([069c856](https://github.com/Lotso-trading/api/commit/069c8567a0d95576937cfc105925c0f839382118))
* **config:** expand ConfigModel with new properties and update heartbeat handling ([6d76ed7](https://github.com/Lotso-trading/api/commit/6d76ed7c326a5b057aa0b2305c0bd0bc8403ee7a))
* **gateway:** implement Dashboard WebSocket service for real-time updates ([573da02](https://github.com/Lotso-trading/api/commit/573da021e079cfe8c532698587cd1073192684bb))
* **gateway:** implement origin resolution and enhance WebSocket origin checks ([036e570](https://github.com/Lotso-trading/api/commit/036e570df9bc7d03a7b304edfc5606c792cac3da))
* **metadata:** implement caching and background enrichment for market metadata ([98eb3c9](https://github.com/Lotso-trading/api/commit/98eb3c9cd85de01b7047e0881c84e40af0ee91b3))
* **metrics:** add performance dashboard endpoint and caching mechanism ([d2ae097](https://github.com/Lotso-trading/api/commit/d2ae097be5cac251787775a3c04a6972ecc7aec7))
* **positions:** enhance closePosition to target exact position via positionId on duplicate conditionId ([e399e7f](https://github.com/Lotso-trading/api/commit/e399e7f19e8b8a14f44473352868331a5bbe8831))
* **positions:** sanitize corrupted event slugs and backfill metadata ([52e2f81](https://github.com/Lotso-trading/api/commit/52e2f8193c1052f6c219c29d4aac9ef84c015d25))
* **system:** expose API and shared versions with build information ([47f11fb](https://github.com/Lotso-trading/api/commit/47f11fb2e3fc5805dd1356d2339b1f531de6eb7c))
* **targets:** add handling for RESOLVED_CANCELLED positions in target stats ([f423b33](https://github.com/Lotso-trading/api/commit/f423b33e64cef5435b55173891df89f3401c17c2))
* **targets:** refactor update method to handle maxUsdcPerTrade=null and preserve stats ([e06e2ea](https://github.com/Lotso-trading/api/commit/e06e2ea38cfb22098a0b6c9986e3d4cc90d3d16f))
* **whale-trades:** add groupItemTitle, eventTitle, and outcomeOptions to WhaleTrade schema ([0a11097](https://github.com/Lotso-trading/api/commit/0a110972da4364590523a805abba93bf3a9cf64c))
* **whale-trades:** add whale trades module with controller and service ([23a014e](https://github.com/Lotso-trading/api/commit/23a014ef35b9e88918cd05a04905fc8dfc5bd19e))
* **whale-trades:** implement zod validation for query parameters and body ([ff7c5a6](https://github.com/Lotso-trading/api/commit/ff7c5a6542ad7d5f9c70648d6df22f71d4a790f4))

### ♻️ Code Refactoring

* **ci:** enhance Docker image pull logic with error handling ([438e2c1](https://github.com/Lotso-trading/api/commit/438e2c15ed6acda043d0dcfbd278fa67c3e5e86e))
* **docker:** simplify Dockerfile by removing redundant chown commands ([93cc230](https://github.com/Lotso-trading/api/commit/93cc2301fc272c241ad1ae4e93bf24d3a6cfa482))
* **docker:** update healthcheck command and adjust resource limits ([51b517c](https://github.com/Lotso-trading/api/commit/51b517cecef475d9f128cb23ea8c1012a9e6f2d6))
* **positions:** change import statements to use type imports ([c8980b4](https://github.com/Lotso-trading/api/commit/c8980b40c46f2c587718cf3b449ba5952b1eb537))

### 📦 Dependencies

* **deps:** update @lotso-trading/shared import to use npm package ([41870ec](https://github.com/Lotso-trading/api/commit/41870ecc5a95f0ac548569dadd8424715fc503ab))
* **deps:** update biome schema version to 2.6.10 and mongoose to 9.13.2 ([67c68da](https://github.com/Lotso-trading/api/commit/67c68da49c0446f39054db687d19294820ed78ef))
