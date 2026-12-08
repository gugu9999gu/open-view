# 구현 상태 — 0.7.0 + 모바일 앱 지원 (0.9 로드맵 Phase 1~4 + Mobile M1~M3 통합 완료)

## 구현된 것

- **모바일 앱 지원 (`lib/mobile-detector.mjs`, `lib/mobile-scanner.mjs`, `lib/mobile-devices.mjs`, `lib/mobile-vm.mjs`, `lib/redact.mjs`, `public/js/panel-mobile.mjs`)**:
  - **스택 자동 감지 & 정적 스캔 (Phase M1)**: React Native / Expo (`app.json`, Expo Router `app/**`, React Navigation, JSX `testID`/`accessibilityLabel`), Flutter (`pubspec.yaml`, `.dart` 화면/위젯/라우트/`String.fromEnvironment`), Capacitor / Ionic, Native Android (`AndroidManifest.xml`, Kotlin/Java Activity/Fragment/`@Composable`, Layout XML `@+id/`, `BuildConfig`), Native iOS (SwiftUI `View`/`UIViewController`, `ProcessInfo.environment`)를 추가 npm 의존성 없이 스캔해 블루프린트 `screen` 노드·UI 요소·환경변수 참조로 병합. `.gradle`/`.gradle.kts`/`.xml`/`.yaml` 소스 조회 시 시크릿 줄 단위 마스킹 및 `.properties`/`.plist`/`.jks`/`.keystore` 열람 차단.
  - **로컬 디바이스 브리지 & `MOBILE LIVE` 뷰어 (Phase M2)**: `adb` / macOS `xcrun simctl` / `flutter` 자동 탐색 및 미설치 시 우아한 폴백(안내 패널 + 정적/블루프린트 정상 동작). `execFile`/`spawn`(`shell: false`) 화이트리스트 실행, 시리얼/UDID 정규식 검증, TCP `adb` 기본 읽기 전용(`controllable: false`), 터치/스와이프 좌표 경계·초당 10회 레이트 제한·ASCII 텍스트 전용·안전 키코드 화이트리스트, Android `uiautomator dump` 비밀번호 텍스트 공백화 + PII 마스킹 + 3단계 소스 매칭(`id`/`symbol`/`text`), `adb logcat` 1,000줄 링 버퍼 스트리밍, `adb reverse` 허용 포트 제한. `/api/mobile/screen` 픽셀 응답은 Studio 세션 쿠키 전용(`ETag` 304, MCP/CLI 비노출), 모바일 앱용 `/api/ingest`는 Studio 세션 토큰과 분리된 전용 `ingestToken` 지원.
  - **Studio UI & 4개 언어 i18n**: 왼쪽 뷰어 `웹 프리뷰` / `디바이스(모바일)` 전환(`#mobile-view-switch`), `MOBILE LIVE` 모드 배지, 터치/스와이프/Back/Home/Refresh/텍스트 전송/UI 트리 오버레이 클릭 → 소스 점프, 실행 로그 `모바일` 필터, 블루프린트 `SCREEN` 노드, 환경변수 소스 배지(`BuildConfig` 등), 언어/스택 지원 매트릭스 4행 추가, `ko`/`en`/`ja`/`zh` 4개 언어 100% 키·플레이스홀더 일치.
  - **MCP & CLI & VM 브리지 (Phase M3)**: 읽기 전용 MCP 도구 4종(`get_mobile_status`, `get_mobile_devices`, `get_mobile_ui_tree`, `get_mobile_logs`, 총 13개), `--inspect mobile|devices|screen|mobile-logs`, `scripts/launch.mjs --mobile` / `--device <id>` (Expo Web / Flutter Web / Ionic Serve / Metro 자동 실행), Android WebView `localabstract` 소켓 파서 및 Flutter VM Service (`127.0.0.1` 루프백 전용) WebSocket 클라이언트.
  - **합성 모바일 데모 픽스처**: `examples/mobile-demo/{expo,flutter,android,ios}` (`com.example.ovdemo`, 비밀값/PII 0건).

- **Phase 1 — 안정성·보안·모듈화 (`lib/watcher.mjs`, `lib/esm-hooks.mjs`, `public/bridge.js`, `public/styles.css`, `public/js/*.mjs`)**:
  - `public/index.html`을 `public/styles.css` + ES 모듈 13개(`public/js/*.mjs`, 무의존 4개 언어 `i18n.mjs` 포함) + 독립 `public/bridge.js`로 분리하고 Studio 서버에 엄격한 CSP 헤더와 화이트리스트 정적 경로 서빙(`/`, `/styles.css`, `/js/[a-z0-9-]+.mjs`)을 적용.
  - `lib/sourcemap.mjs`: `127.0.0.1` ↔ `localhost` ↔ `[::1]` 동일 포트 루프백 동치 허용(외부/타 포트 SSRF 차단), Vite `?t=...`/`.tsx` 경로 및 인라인 Base64 `data:application/json;base64,...`(디코딩 전 크기 상한)·`SourceMap`/`X-SourceMap` 헤더·`/@fs/` 경로 정규화 지원.
  - `lib/scanner.mjs` & `lib/watcher.mjs`: `scanSingleFileUpdate` 삭제 시 무관한 엣지 소실 버그 수정(`e.source`/`e.target`), 노드 ID·호출자 엣지 재연결 통일, 180ms 디바운스 `fs.watch` 실시간 증분 스캔 및 유휴 2.5초 후 미사용 코드 재동기화.
  - `lib/preload.mjs` & `lib/esm-hooks.mjs`: `Module.registerHooks`(Node 22.15+) + `Module.register` 폴백 ESM 후킹, `pg` 트랜잭션(`WeakMap<Client, txMeta>`), 콜백 쿼리·`rowCount`·`release()` 미완료 트랜잭션 정리, V8 plain `Promise` 체이닝 보정, Keep-Alive + 12ms 마이크로배치 큐(상한 256, `unref()`, `beforeExit` 플러시), 서버 `globalThis.fetch` 훅, `process.env` 키 관측 Proxy(값 비노출).
  - `lib/proxy.mjs` & `lib/trace-hub.mjs`: Strict CSP 논스 재사용/합성 논스(`unsafe-inline` 비파괴), WebSocket `upgrade` `Origin` 재작성 및 `ov_session` 쿠키 제거, 동일 출처 `traceId` 중복 로그 병합, `.env.development.local` 우선 로드, 원격 DB 연결 배지(`#remote-db-badge`) 및 쓰기 Replay 인라인 확인 + `409 REMOTE_DB_RACE_GUARD`.
  - `lib/dev-ports.mjs` & `scripts/launch.mjs`: `.env*` `PORT=` 감지, `cross-env`/`npx`/`pnpm exec`/`yarn run`/`bunx`, `react-router dev`, `remix vite:dev`, `storybook dev`, `ng serve`, `wrangler dev`, `svelte-kit dev`, 모노레포 필터/워크스페이스 포트 이동 지원.
- **Phase 2 — AI 에이전트 양방향 연동 + 데이터 출처/침묵 폴백 (`lib/mcp-stdio.mjs`, `lib/inspect-cli.mjs`, `lib/provenance.mjs`, `lib/ide-opener.mjs`, `public/js/ai-context.mjs`)**:
  - 무의존 JSON-RPC 2.0 `stdio` MCP 서버(`scripts/launch.mjs --mcp`) 및 경량 CLI(`scripts/launch.mjs --inspect <topic> [--json]`) — 읽기 전용(`readOnlyHint: true`) 9개 도구, 32KB 상한 및 민감 정보 이중 마스킹, Studio 미실행 시 정적 분석 폴백.
  - Studio `AI 컨텍스트 복사` (`<= 8KB` 이중 마스킹 마크다운) 및 `POST /api/ide-open` (Option A: 루트·확장자·숨김·심볼릭 링크 검증 후 `vscode://` / `cursor://` 안전 URI 반환, 자식 프로세스 미실행).
  - `DataProvenance` 판정기(`GET /api/provenance`): `STATIC 후보`(`fallback-catch-candidate`, `sample-candidate`, `mock-library-import`)와 `OBSERVED 관측`(`server-masked-error`: DB `ROLLBACK`/에러 후 2xx 응답, `msw-mock-intercepted`) 분리 표기 및 오탐 방지 규칙·고정 안내 문구 적용.
- **Phase 3 — 6종 DB/ORM 어댑터 + 쿼리 진단 + 단조 Waterfall (`lib/db-adapters.mjs`, `lib/query-diagnostics.mjs`, `public/js/waterfall.mjs`)**:
  - `Prisma`(v5/v6 Proxy), `mysql2`(콜백·Promise·`LOCK IN SHARE MODE`), `better-sqlite3` & `node:sqlite`(`DatabaseSync`), `ioredis` & `redis` v4(`HIT`/`MISS`, `AUTH`/값 제외), `mongodb`/`mongoose`(필터 키 구조만), `@neondatabase/serverless`(HTTP/WS) 계측 — 바인드 값 비노출(`normalizeSqlShape` + 인메모리 `hashBindParams`).
  - `traceId` 단위 자동 쿼리 진단: `n-plus-one`(동일 형태 5회 이상 + 서로 다른 파라미터 3종 이상), `duplicate-query`(동일 형태·파라미터 2회 이상, 중간 쓰기/잠금 시 제외), `slow-query`(로컬 150ms / 원격 400ms, `FOR UPDATE` 잠금 대기 제외).
  - `interactionId` 이벤트 루프 턴 스코프 + `serverOffsetMs` 기반 단조 시간축 Waterfall (`GET /api/waterfall`, `public/js/waterfall.mjs`).
- **Phase 4 — 멀티 프레임워크 + Chaos + WS/SSE + SQLite 세션 Diff + React/Env 진단 (`lib/route-adapters.mjs`, `lib/chaos.mjs`, `lib/trace-store.mjs`, `public/js/panel-sessions.mjs`)**:
  - Next.js Server Actions(`'use server'` 모듈/인라인 + `<form action>`/`useActionState` `invokes-action` 엣지 + `Next-Action` 매니페스트 매핑), React Router v7/Remix, TanStack Router, Express/Fastify/Hono(1단계 마운트 포함), Vue/Svelte/Astro 호버 소스 매핑 및 `.vue`/`.svelte`/`.astro` 소스 열람.
  - 메모리 전용 Chaos 주입(`GET/POST/DELETE /api/chaos`, 최대 10분 TTL·횟수 상한·정적 경로 예외·`#chaos-active-banner`·`[CHAOS 주입]` 배지).
  - 비버퍼링 SSE(`text/event-stream`) 실시간 프레임 탭 및 브라우저 `WebSocket` 텍스트 프레임 캡처(HMR 제외, 분당 60프레임 상한, 이중 마스킹).
  - Opt-in `node:sqlite` 세션 저장 및 전/후 Diff(`GET/POST/DELETE /api/sessions`, `GET /api/sessions/diff`, `<project>/.open-view/traces.sqlite` + 자동 `.gitignore`, 원문 바디 미저장).
  - 고정/호버 요소 한정 React Fiber Props/Hooks 마스킹 검사·과도한 리렌더 경고(`15회/초`), 환경변수 보안·누락 진단(`public-secret-exposure` 공개 키 예외 목록 포함, `server-env-in-client`, `missing-required-env`).

- **디자인 소스 허브 (`lib/design-scanner.mjs`, `lib/trace-hub.mjs`, `lib/proxy.mjs`, `GET /api/design-sources`, `POST /api/design-snapshots`)**:
  - `src`/`app`/`pages`/`components`/`styles` 우선 스캔과 백업 디렉터리(`*.bak*` 등) 자동 제외, `CSS Module` · `Global CSS` · `Tailwind` · `Inline` · CSS 변수(`:root`) 정적 추출 및 프록시 페이지의 실시간 계산 스타일 포함 안전 HTML 스냅샷(`iframe sandbox="" srcdoc` 렌더링, `<script>`/`on*`/`javascript:`/PII·입력값 마스킹) 병합.
  - 공통 컴포넌트(`shared`)·공통 래퍼(`shared-wrapper`)·일반 레이아웃 컨테이너와 페이지별 다른 변수/함수/핸들러 바인딩은 중복 의심에서 자동 제외하고, 서로 다른 파일의 실질적 중복 구현(`duplicate`)만 유사도(%)·`나란히 비교`·`화면 강조`·`소스 보기`로 제공.
- **TS/JS/JSX AST 정적 및 증분 스캔 (`lib/scanner.mjs`)**:
  - `src`/`app`/`pages`/`components`/`lib`/`server`/`api` 우선 스캔(기본 2,500파일), 빌드/배포 산출물(`out`, `_deploy`, `_migration-evidence`, `.firebase`, `functions/lib` 등) 제외, 상한 또는 깊이 제한(20단계) 도달 시 상단 배지(`#coverage-trunc-warn`) 표시.
  - 상대 import(`import './x.js'` → `.ts`/`.tsx`/`.mts`/`.cts` 매핑 포함) 및 `tsconfig.json` / `jsconfig.json` `extends`·`compilerOptions.paths`(`@/*`) 해석.
  - App Router(`app/**/page.tsx`, `app/**/route.ts`) 및 Pages Router(`pages/**`, `pages/api/**`) 라우트·HTTP 메서드 추출.
  - `useState` / `useReducer` 상태 노드(`state`), `fetch(...)` → API 엣지(`fetches-api`), Drizzle/PostgreSQL/Supabase/Firebase/Firestore/Redis/Prisma 등 SDK 리소스 및 DB 작업 노드(`db-op`: 호출 체인 범위 `FOR UPDATE` 행 잠금 힌트), JSX UI 요소(`uiElements`), `process.env` / `import.meta.env` 참조 위치(`envRefs`) 추출.
  - `scanSingleFileUpdate` 및 `POST /api/graph/refresh-file`로 단일 변경·삭제 파일의 노드/UI/envRef/핸들러 증분 갱신(API 제공; UI 자동 파일 감시 재호출은 미연결).
  - `.env*` 및 심볼릭 링크·숨김 파일은 정적 스캐너가 절대 열람하지 않음 (`symlink-skipped` 기록).
- **정확한 소스 태깅 로더 (`lib/source-loader.mjs`, `lib/vite-plugin.mjs`)**:
  - Webpack/Next.js 및 Vite 개발 빌드용 무의존 AST `data-ov-src="file:line"` 주입기 (Fragment 제외).
- **무의존 Source Map v3 VLQ 디코더 (`lib/sourcemap.mjs`, `POST /api/sourcemap/resolve`)**:
  - Base64-VLQ 디코딩으로 번들 스택 트레이스를 원본 TSX/TS 파일·줄·열·심볼로 역매핑 (`127.0.0.1`/`localhost` 프록시 `.map` 전용).
- **무수정 Node/PostgreSQL 자동 계측 프리로드 (`lib/preload.mjs`)**:
  - `NODE_OPTIONS="--import .../lib/preload.mjs"`만으로 `http.Server` 요청별 `AsyncLocalStorage`(`x-open-view-trace`)를 전파하고 `postgres.js` (`Module._load` 및 Next.js webpack `vendor-chunks/postgres.js`)와 `pg` 쿼리의 `PendingQuery.values()`, `sql.begin()`(`BEGIN`/`FOR UPDATE`/`INSERT`/`UPDATE`/`COMMIT`(resolve 이후 전송)/`ROLLBACK`), 커밋 후 외부 실행(`isOutsideTx`)을 `/api/ingest`로 자동 전송.
- **안전 소스 리더 및 환경변수 마스킹 (`lib/source-reader.mjs`)**:
  - `GET /api/source?file=...`: `..`·숨김 세그먼트(`.env`, `.git`)·심볼릭 링크·비허용 확장자 차단, 자격증명 JSON 파일 키 마스킹, 1-based 줄 번호 반환.
  - `GET /api/env`: `.env*` 존재 여부 및 DB 연결 URL 자격증명/쿼리 제거 마스킹(`#` 포함 비밀번호 안전 분리: `postgres://***@host:port/db`, `***.supabase.co`), `:6543`/`pgbouncer=true`(`Transaction Pooler`) vs `:5432 pooler`(`Session Pooler`) vs `Direct` 구분 및 Firebase/Firestore 연결 카드 생성, 관측 변수명(`observedEnvKeys`) 표시, 그 외 시크릿 원문 비노출.
- **루프백 리버스 프록시 + 스트리밍 브릿지 + 원격 API·런타임 오류 추적 (`lib/proxy.mjs`, `lib/trace-hub.mjs`, `server.mjs`, `scripts/launch.mjs`)**:
  - `127.0.0.1` / `localhost` / `::1` 전용 리버스 프록시 (SSRF 차단, `ov_session` 쿠키 업스트림/캐시 제거), `scripts/launch.mjs --proxy-port` 및 개인 상태 파일(`0700`/`0600`·심볼릭 링크 검사) 지원.
  - 비압축 청크 HTML용 `createHtmlBridgeInjectorStream` `Transform` 스트림(경계 24바이트 꼬리 버퍼) 및 압축 응답(`gzip`/`br`/`deflate`) 브릿지 주입, `data-ov-src` 우선 추출, 256KB Buffer 기준 50건 `replayCache`(초과 시 409 거부, `Promise.allSettled` 부분 결과 반환), 클라이언트 abort(`499`)·비2xx(400/401/403/404/405/422/502) 시 미완 `inFlight`/잠정 레이스 자동 정리.
  - `POST /__open_view__/events` (`x-open-view-nonce` 검증)로 단독 프록시 탭 이벤트도 수집하며, `fetch(URL)` 교차 출처 헤더 오부착 방지·원격 Supabase(`/rest/v1/*`)·Firebase(`/mcp/*`, Firestore/Auth) 호출(`remoteDbOps`)과 읽기 전용 `POST` 필터·실제 구간 교차(`host`+`queryHash`) 기반 동시 쓰기 경합, `FOR UPDATE` 관측 시 SSE `race-alert` 라이브 갱신을 지원.
  - 헤더/URL-encoded 폼/16KB 초과 JSON 본문 정규화 마스킹 및 `<nextjs-portal>` / `<vite-error-overlay>` 프레임워크 개발 이슈(해소 시 `runtime-issue-resolved` 제거), `window.error` / `unhandledrejection`, HTTP `5xx`를 집계해 `#runtime-issue-banner` 및 오류 로그로 실시간 표시.
  - `POST /api/replay`로 1–5회 단건·동시 재실행 지원 (`POST`/`PUT`/`PATCH`/`DELETE`는 `confirmed: true` 필수).
- **프론트엔드 UI (`public/index.html`, Unslop Graphite Studio)**:
  - 외부 CDN 없는 순수 CSS + 단일 `<script>` 블록, `heydamir/unslop` 기반 Graphite 무채색 램프(`#0f0f10` / `#141415` / `#19191b` / `#232325`), 단일 억제 강조색(`#38bdf8`), 단색 플랫 헤더 블루프린트 노드(`tabular-nums`), `DEMO` 시연 UI 완전 제거.
  - 브리지 `postMessage` 스키마 검증(`sanitizeBridgePayload` + `e.source` 프레임 검사 + `escapeHtml`), 수동 파일 고정 해제(`#unlock-file-btn`), SSE `hello` 재연결 재동기화 및 401 만료 안내, 대형 파일 부분 표시/전체 보기 토글, 실행 경로 요약·블루프린트 실행 재생(`bp-replay-btn`)·미사용 코드 탭·언어 탭 제공.
  - 좌/우 분할(`#split-resizer`) 및 뷰어·작업공간·소스·블루프린트 높이/너비 자유 조절(`#workspace-height-resizer`, `#vp-stage-height-resizer`, `#source-height-resizer`, `#bp-height-resizer`, Fill 모드 포함 E/S/SE 뷰포트 핸들), 프리셋(`채우기`, `모바일 390`, `태블릿 820`, `노트북 1366`, `PC 1920`, `나란히 (모바일+PC)`).
  - `#snap=` 북마크 URL 검증 복원 + 본문 제외 마스킹 JSON 스냅샷 내보내기, `Replay` 컨트롤 바, `LIVE PROXY` / `STATIC AST` / `LIVE SERVER` 구분 유지.
  - 4개 표시 언어 전환(`한국어 (ko)`, `English (en)`, `日本語 (ja)`, `中文 (zh)`): 상단 언어 선택기(`#ov-locale-select`)와 설정 팝오버(`.ui-locale-btn`)로 새로고침 없이 전 패널을 즉시 재렌더링하며 `localStorage` (`ov_ui_locale_v1`)와 `#snap=` `lang`에 저장.

- **페이지 흐름 노드맵 (`lib/flow-scanner.mjs`, `lib/flow-graph.mjs`, `public/js/panel-pageflow.mjs`, `GET /api/flow`, `/api/flow/logs`, `/api/flow/thumbnail`)**: `pages` 탭 페이지·허브·이동 경로 노드맵, 흐름 로그 터미널(관측), 페르소나 렌즈별 접근 권한 판정. MCP `get_page_flow`·`get_flow_findings`·`get_page_access`, `--inspect flow|flow-issues|access`.
- **실시간 실행 시각화 (`lib/realtime-sdk.mjs`, `public/rt-probe.js`, `public/js/panel-live.mjs`, `public/js/live-shapes.mjs`, `GET /api/live`, `POST /api/live/ingest`)**: `LIVE` 모드 Live Dock(FPS·프레임 시간·활성 소스·핫 함수·감시값), 블루프린트/소스 실행 heat, 실행 로그 터미널, opt-in `instrument` 함수 호출 계측(`lib/source-loader.mjs`, 헤더는 순환 import 시 TDZ 오류를 피하려고 `var __ovH`), 예제 `examples/realtime-demo/`. MCP `get_live_activity`·`get_live_watches`, `--inspect live|watches`.
- **git 브랜치·워크트리 표시 + 개발서버 전환 (`lib/git-worktree.mjs`, `public/js/panel-git.mjs`, `GET /api/git`, `POST /api/git/switch`)**: `/api/config`의 `git` 요약(2초 캐시), 헤더 브랜치 버튼(브랜치·워크트리·미커밋 표시)과 팝오버(워크트리 목록·실행 중 개발서버 포트·로컬 브랜치 검색). 워크트리 전환은 같은 저장소 `git worktree list` 경로와 `git-common-dir` 일치만 허용(그 외 403), 브랜치 전환은 로컬 `refs/heads` 존재·이름 검증(400)·미커밋 변경 시 409 `DIRTY_WORKTREE`, 다른 워크트리에 체크아웃된 브랜치는 그 워크트리로 이동(`preferWorktree: false`면 409 `BRANCH_IN_OTHER_WORKTREE`). `restartDev` 시 대상 워크트리의 개발서버를 빈 루프백 포트로 시작(이미 실행 중이면 연결)하고 Studio 종료 시 프로세스 트리까지 정리. git은 모두 `execFile`(셸 없음). MCP `get_git_workspace`(총 19개), `--inspect git`.

## 아직 구현하지 않은 것

Three.js/WebGL/게임엔진 3D 장면 추적, 다중 프로젝트 동시 워크스페이스, 운영 배포.

## 검증 범위

- `npm test` (전체 테스트 파일 20개, **94건 통과 / 0 실패**): 기존 78건 회귀 테스트 + 신규 모바일 6개 스위트(`test/mobile-detector.test.mjs`, `test/mobile-scanner.test.mjs`, `test/mobile-devices.test.mjs`, `test/mobile-server.test.mjs`, `test/mobile-studio.test.mjs`, `test/mobile-mcp.test.mjs`) 통과.
- 퍼블릭 릴리스 정합성 검증: `scripts/export-public-release.mjs --dry-run`으로 `PUBLIC_ALLOWLIST` 복사본에서 `PRIVACY_PATTERNS` 위반 0건(신규 `.dart`/`.kt`/`.swift`/`.xml`/`.gradle.kts` 포함), 구문 검사(`node --check`) 통과, 격리 `npm ci` + `npm test` 94/94 통과.
- 모바일 실기기/에뮬레이터 검증 상태: `adb`/`xcrun` 외부 명령 실행·화면 PNG·UI 트리 매칭·`logcat`·입력 보안 경계는 가짜 러너(`test/helpers/fake-runner.mjs`) 기반 결정적 단위·통합 테스트와 모바일 픽스처 대상 라이브 스튜디오 브라우저 점검으로 검증했으며, 실제 물리 기기·에뮬레이터 연결 E2E는 미검증(해당 기기 연결 시 확인 필요).
- Next.js + Supabase/Firebase 및 Next.js + PostgreSQL/Drizzle 기반 웹 앱(대상 앱 수정 없음) 대상 라이브 검증: 실시간 트레이스·DB 쿼리/트랜잭션(`COMMIT`, `FOR UPDATE`, 원격 `READ`/`WRITE`)·런타임 이슈·Next.js Dev Overlay 배지 포착, 환경변수 마스킹 및 비밀값 노출 0건, 디자인 소스 분류(공통 컴포넌트·래퍼 보호 vs 개별 중복 탐지) 정상 동작을 확인했다.
- 실제 Next.js 서비스 앱(대상 앱 수정 없음)을 Open View로 띄운 브라우저 확인: 로그인·호버 소스 매칭·입력(`INPUT`/`CHANGE`) 상태 추적·Replay 실행과 실시간 DB 트랜잭션 스윔레인 포착을 확인했다.
- 신뢰성 대조 테스트 (2026-12-01): 일회용 Postgres 18(모든 문장 로그) + Next.js 15·Drizzle·postgres.js 대상 앱을 Open View로 띄워, Postgres가 실제로 실행한 기록과 Open View 표시를 비교했다. SQL 문장·순서, 트랜잭션 결과(커밋·롤백), `FOR UPDATE` 잠금 대기, 동시 요청 20건의 요청별 귀속, 커밋 후 쿼리, 전체 문장 수(70=70)가 일치했다. 프록시 투명성(3MB 다운로드·2MB 업로드 바이트 동일, Set-Cookie, SSE 비버퍼링, 리다이렉트), 비밀값 비노출, 실제 마우스 호버·입력·체크박스 상태 기록도 정답과 일치했다. 이 과정에서 고친 결함은 리다이렉트 이탈(`localhost` 별칭), 토큰 불일치 시 DB 기록 무음 누락, 목록·표 요소 줄 번호 누락, 경로 이벤트 이름 표시(`<undefined>`)다. 대조 스크립트는 로컬 경로에 의존해 저장소에 넣지 않았다.
- 주의: 대상 개발서버의 `.env.local`이 운영 DB를 가리킬 수 있다. Studio 조작은 대상 앱에 그대로 전달되므로, 쓰기가 일어나는 E2E는 운영과 분리된 로컬 스택(일회용 Postgres)에서만 진행한다.
