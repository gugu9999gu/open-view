# 구현 상태 — 0.5 (디자인 소스 허브 + Unslop Graphite Studio + Zero-Mod Preload DB)

## 구현된 것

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

## 아직 구현하지 않은 것

Three.js/WebGL/게임엔진 3D 장면 추적, 순수 ESM `import` 그래프만 사용하는 별도 번들러용 `module.registerHooks` 계측, 다중 프로젝트 동시 워크스페이스, 운영 배포.

## 검증 범위

- `npm test` (`test/exec-path.test.mjs`, `test/launch.test.mjs`, `test/next-stage.test.mjs`, `test/scanner.test.mjs`, `test/server-proxy.test.mjs`, `test/trust-fixes.test.mjs`, `test/unused.test.mjs`, `test/fable-audit-fixes.test.mjs`, `test/design-sources.test.mjs`): 전체 **35건 통과** (`0` 실패). Claude Fable 5.2 API 전수조사 회귀 테스트 및 디자인 소스 허브(Tailwind/CSS Module/Global CSS/Inline 출처, 공통 컨테이너·래퍼·변수 차이 오탐 방지, XSS/PII 스냅샷 정화, 우선 디렉터리 스캔 및 백업 디렉터리 제외) 포함.
- **실제 운영형 프로젝트 라이브 검증 (2026-12-02, 대상 앱 수정 없음)**:
  - `hive-analytics` (Profile 32 로그인 세션): 네이버 주문 1건(`2026120155392061`) 로젠 송장 발급(`로젠택배 95172922681`, `배송대기중`) 및 `출력 미리보기` 진행, Open View 실시간 수집(`events 200`, `requests 10`, `remoteDbOps 100` Supabase/Firebase, `runtimeIssues 5`, `envItems 151`, 비밀값 노출 `0건`, 디자인 소스 `355`건 중 `shared 219` / `duplicates 4` / `liveCaptured 3`) 확인.
  - `exreview` (`admin.ops@exreview.test` 인증 세션): 주요 라우트(`/`, `/category`, `/ranking`, `/campaign/9`, `/login`, `/admin`) 순회 시 Open View 실시간 수집(`events 200`, `requests 56`, `transactions 48` PostgreSQL/Drizzle, `envItems 89`, `runtimeIssues 0`, 비밀값 노출 `0건`, 디자인 소스 `354`건 중 `shared 209` / `duplicates 5` / `Tailwind·CSS Module·Global CSS·Inline` 전체 감지) 확인.
- 실제 Next.js 서비스(`hive-analytics`, Supabase + Firebase/Firestore, 수정 없음)를 Open View 패치 버전 + `ego-browser`로 라이브 검증 (2026-12-01): `src/` 705개 파일 스캔 및 호버 → `dashboard-header.tsx` 정합 매칭, `Session Pooler` / `Firebase / Firestore` 카드 표시, `원격 Supabase · Firebase API 호출` 58건(`READ`/`WRITE` 구분) 추적, `order-reader`/`naver-gfa-stats`/`issues` `READ` 오탐 제거, 하단 Next.js `1 Issue` 배지 및 `unhandledrejection` 실시간 포착(`#runtime-issue-banner`)을 확인했다.
- 실제 Next.js 서비스 앱(대상 앱 수정 없음)을 Open View로 띄운 브라우저 확인: 로그인·호버 소스 매칭·입력(`INPUT`/`CHANGE`) 상태 추적·Replay 실행과 실시간 DB 트랜잭션 스윔레인 포착을 확인했다.
- 신뢰성 대조 테스트 (2026-12-01): 일회용 Postgres 18(모든 문장 로그) + Next.js 15·Drizzle·postgres.js 대상 앱을 Open View로 띄워, Postgres가 실제로 실행한 기록과 Open View 표시를 비교했다. SQL 문장·순서, 트랜잭션 결과(커밋·롤백), `FOR UPDATE` 잠금 대기, 동시 요청 20건의 요청별 귀속, 커밋 후 쿼리, 전체 문장 수(70=70)가 일치했다. 프록시 투명성(3MB 다운로드·2MB 업로드 바이트 동일, Set-Cookie, SSE 비버퍼링, 리다이렉트), 비밀값 비노출, 실제 마우스 호버·입력·체크박스 상태 기록도 정답과 일치했다. 이 과정에서 고친 결함은 리다이렉트 이탈(`localhost` 별칭), 토큰 불일치 시 DB 기록 무음 누락, 목록·표 요소 줄 번호 누락, 경로 이벤트 이름 표시(`<undefined>`)다. 대조 스크립트는 로컬 경로에 의존해 저장소에 넣지 않았다.
- 주의: 대상 개발서버의 `.env.local`이 운영 DB를 가리킬 수 있다. Studio 조작은 대상 앱에 그대로 전달되므로, 쓰기가 일어나는 E2E는 운영과 분리된 로컬 스택(일회용 Postgres)에서만 진행한다.
