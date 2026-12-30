## [1.4.0](https://github.com/Lotso-trading/api/compare/v1.3.3...v1.4.0) (2026-12-30)

### ✨ Features

* **api:** release develop into main (whale scoring, period stats, telemetry & v2 positions) ([#9](https://github.com/Lotso-trading/api/issues/9)) ([b6c1c6c](https://github.com/Lotso-trading/api/commit/b6c1c6c2d3b2084db4494b6a4f17873d5f3f5c65))

## [1.3.3](https://github.com/Lotso-trading/api/compare/v1.3.2...v1.3.3) (2026-12-28)

### ⚡ Performance Improvements

* **metrics:** replace Pass 1 scan with Mongo aggregates & lazy marker hydration ([#8](https://github.com/Lotso-trading/api/issues/8)) ([c0612e3](https://github.com/Lotso-trading/api/commit/c0612e312bab80156659bd28c9b978bb19c08661))

## [1.3.2](https://github.com/Lotso-trading/api/compare/v1.3.1...v1.3.2) (2026-12-28)

### ⚡ Performance Improvements

* **metrics:** skip idle background scans and backoff dirty refreshes ([#7](https://github.com/Lotso-trading/api/issues/7)) ([71d4937](https://github.com/Lotso-trading/api/commit/71d49374d291457c4575509482f8bd1f53a3cf96))

## [1.3.1](https://github.com/Lotso-trading/api/compare/v1.3.0...v1.3.1) (2026-12-28)

### 🐛 Bug Fixes

* **security:** upgrade Debian OS packages and guard hetzner-infra dispatch ([1414a69](https://github.com/Lotso-trading/api/commit/1414a6973d28ddd05c07dd58b5cbb4615d9757ec))

## [1.3.0](https://github.com/Lotso-trading/api/compare/v1.2.0...v1.3.0) (2026-12-20)

### ✨ Features

* **config:** implement heartbeat recording with dashboard notifications ([1ee46a7](https://github.com/Lotso-trading/api/commit/1ee46a7866c0de4b07b0870b1fd6cc1339b0472e))
* **tests:** add comprehensive metrics streaming tests and update auth config ([1d86b0c](https://github.com/Lotso-trading/api/commit/1d86b0cda817291957da0123efa2f20a8555f9e3))
* **test:** update tune-semiprod tests for new configuration parameters ([dfef26e](https://github.com/Lotso-trading/api/commit/dfef26e143193ea730fefb29fdaa1d2a6caa6db7))
* **tune-semiprod:** add support for Wales targets in tuning options ([9ff829c](https://github.com/Lotso-trading/api/commit/9ff829c7dfbab05f8fc322234402fefd3528ec96))
* **whale-trades:** add whale snapshots schema and related endpoints ([707515e](https://github.com/Lotso-trading/api/commit/707515e2a19c71ba3d72d267e6bec04bc3db0be5))

### 📦 Dependencies

* **deps:** update [@nestjs](https://github.com/nestjs) packages and mongoose to latest versions ([57fecdb](https://github.com/Lotso-trading/api/commit/57fecdb56235fbd2a44e543a571a0b775b49b127))
* **deps:** update biome schema version to 2.6.11 ([cb61c8f](https://github.com/Lotso-trading/api/commit/cb61c8f455ab6b82b0c1919160c0b57c8e922378))

## [1.2.0](https://github.com/Lotso-trading/api/compare/v1.1.0...v1.2.0) (2026-12-11)

### ✨ Features

* **api:** add AES-256-GCM secrets encryption, scrypt hashing, TOTP 2FA and log sanitizer ([e468cab](https://github.com/Lotso-trading/api/commit/e468cab09289ff60c5262992bc6b1ee7751d9c56))
* **api:** add multi-user RBAC, setup wizard, 2FA TOTP and revocable sessions ([65ac627](https://github.com/Lotso-trading/api/commit/65ac627f1342e772027e21d3f24f6fa2dafeb396))
* **api:** add V2 MongoDB schemas and global LogsModule with secret sanitization ([d048957](https://github.com/Lotso-trading/api/commit/d04895748db836498e9b57ce16b5797addace61a))
* **api:** add web notifications, daily PnL summary scheduler and DB-backed Discord webhooks ([134cfff](https://github.com/Lotso-trading/api/commit/134cfff74dcb8c536648569f38f128f661d79ab9))
* **api:** enforce public read-only views, RBAC REST/WS guards and bot HMAC verification ([00c5b7b](https://github.com/Lotso-trading/api/commit/00c5b7b9b4b44db92b9450cfc34e6130fa4aa3d7))
* **api:** move dryRun to DB and persist independent per-whale rules and encrypted webhooks ([6464dd0](https://github.com/Lotso-trading/api/commit/6464dd0a7062b3e44767bf8b539a1ae24b0767a1))
* **api:** move Polymarket, RPC and Discord config to encrypted DB storage ([590111e](https://github.com/Lotso-trading/api/commit/590111e8cd41174decb5eb79cd189fe77160fa04))
* **whale-trades:** implement market resolution prioritization and deduplication ([8eb1dac](https://github.com/Lotso-trading/api/commit/8eb1dac7e833305778335d8b106a2dae1b368023))

### 🐛 Bug Fixes

* **api:** address final whole-branch review findings ([0452ea2](https://github.com/Lotso-trading/api/commit/0452ea2f2f857007adc16436b2c474d9671e29ef))
* **api:** reject VIEWER on ConfigController.updateConfig with ADMIN/OPERATOR RBAC ([659498b](https://github.com/Lotso-trading/api/commit/659498bb48cb41fa5dc2fc315c92ab6f29f5f7c8))
* **api:** resolve AuthService circular DI via ModuleRef and trustProxy IP rate-limit ([728c67c](https://github.com/Lotso-trading/api/commit/728c67c30411147357339f83f0526a685f292339))

### ♻️ Code Refactoring

* **release:** update prepareCmd to handle build versioning in deno.json ([9d849d2](https://github.com/Lotso-trading/api/commit/9d849d28d720947274b4efbf8d74cd1e947a2b32))
* **vscode:** update Deno testing arguments in settings ([1f2603c](https://github.com/Lotso-trading/api/commit/1f2603cd640b0a4a3fcb6e57231f4e320f012963))

### 📦 Dependencies

* **deps:** update @lotso-trading/shared to v1.2.0 and mongoose to v9.13.3 ([9686684](https://github.com/Lotso-trading/api/commit/9686684c8d5bf1526baf0cbf5f51af7b129959c8))
* **deps:** update @lotso-trading/shared to v1.2.1 and mongoose to v9.13.4 ([6186052](https://github.com/Lotso-trading/api/commit/6186052eda79165f94bde12019752f922427d279))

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
