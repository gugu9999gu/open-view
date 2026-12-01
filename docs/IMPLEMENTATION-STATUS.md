# 구현 상태 — 0.3 (Next Stage + Unslop Graphite Studio + Zero-Mod Preload DB)

## 구현된 것

- **TS/JS/JSX AST 정적 및 증분 스캔 (`lib/scanner.mjs`)**:
  - 상대 import 및 `tsconfig.json` / `jsconfig.json` `compilerOptions.paths`(`@/*`) 해석.
  - App Router(`app/**/page.tsx`, `app/api/**/route.ts`) 및 Pages Router(`pages/**`, `pages/api/**`) 라우트·HTTP 메서드 추출.
  - `useState` / `useReducer` 상태 노드(`state`), `fetch(...)` → API 엣지(`fetches-api`), Drizzle/PostgreSQL/Supabase/Redis/Prisma 등 SDK 리소스 및 DB 작업 노드(`db-op`: `transaction`, `.for('update')` 행 잠금 힌트), JSX UI 요소(`uiElements`), `process.env` / `import.meta.env` 참조 위치(`envRefs`) 추출.
  - `scanSingleFileUpdate` 및 `POST /api/graph/refresh-file`로 단일 변경 파일 증분 재스캔 지원.
  - `.env*` 및 심볼릭 링크·숨김 파일은 정적 스캐너가 절대 열람하지 않음 (`symlink-skipped` 기록).
- **정확한 소스 태깅 로더 (`lib/source-loader.mjs`, `lib/vite-plugin.mjs`)**:
  - Webpack/Next.js 및 Vite 개발 빌드용 무의존 AST `data-ov-src="file:line"` 주입기 (Fragment 제외).
- **무의존 Source Map v3 VLQ 디코더 (`lib/sourcemap.mjs`, `POST /api/sourcemap/resolve`)**:
  - Base64-VLQ 디코딩으로 번들 스택 트레이스를 원본 TSX/TS 파일·줄·열·심볼로 역매핑 (`127.0.0.1`/`localhost` 프록시 `.map` 전용).
- **무수정 Node/PostgreSQL 자동 계측 프리로드 (`lib/preload.mjs`)**:
  - `NODE_OPTIONS="--import .../lib/preload.mjs"`만으로 `http.Server` 요청별 `AsyncLocalStorage`(`x-open-view-trace`)를 전파하고 `postgres.js` (`Module._load` 및 Next.js webpack `vendor-chunks/postgres.js`)와 `pg` 쿼리의 `PendingQuery.values()`, `sql.begin()`(`BEGIN`/`FOR UPDATE`/`INSERT`/`UPDATE`/`COMMIT`/`ROLLBACK`), 커밋 후 외부 실행(`isOutsideTx`)을 `/api/ingest`로 자동 전송.
- **안전 소스 리더 및 환경변수 마스킹 (`lib/source-reader.mjs`)**:
  - `GET /api/source?file=...`: `..`·숨김 세그먼트(`.env`, `.git`)·심볼릭 링크·비허용 확장자 차단, 1-based 줄 번호 반환.
  - `GET /api/env`: `.env*` 존재 여부 및 DB 연결 URL 자격증명/쿼리 제거 마스킹(`postgres://***@host:port/db`, `***.supabase.co`), 그 외 시크릿 원문 비노출.
- **루프백 리버스 프록시 + 스트리밍 브릿지 + Replay 캐시 (`lib/proxy.mjs`, `server.mjs`)**:
  - `127.0.0.1` / `localhost` / `::1` 전용 리버스 프록시 (SSRF 차단).
  - 비압축 청크 HTML용 `createHtmlBridgeInjectorStream` `Transform` 스트림(경계 24바이트 꼬리 버퍼) 및 압축 응답(`gzip`/`br`/`deflate`) 브릿지 주입, `data-ov-src` 우선 추출, 50건 `replayCache`.
  - `POST /api/replay`로 1–5회 단건·동시 재실행 지원 (`POST`/`PUT`/`PATCH`/`DELETE`는 `confirmed: true` 필수).
- **프론트엔드 UI (`public/index.html`, Unslop Graphite Studio)**:
  - 외부 CDN 없는 순수 CSS + 단일 `<script>` 블록, `heydamir/unslop` 기반 Graphite 무채색 램프(`#0f0f10` / `#141415` / `#19191b` / `#232325`), 단일 억제 강조색(`#38bdf8`), 단색 플랫 헤더 블루프린트 노드(`tabular-nums`), `DEMO` 시연 UI 완전 제거.
  - 좌/우 분할(`#split-resizer`) 및 뷰어·작업공간·소스·블루프린트 높이/너비 자유 조절(`#workspace-height-resizer`, `#vp-stage-height-resizer`, `#source-height-resizer`, `#bp-height-resizer`, Fill 모드 포함 E/S/SE 뷰포트 핸들), 프리셋(`채우기`, `모바일 390`, `태블릿 820`, `노트북 1366`, `PC 1920`, `나란히 (모바일+PC)`).
  - `#snap=` 북마크 URL 복사 + 마스킹 JSON 스냅샷 내보내기, `Replay` 컨트롤 바, `LIVE PROXY` / `STATIC AST` / `LIVE SERVER` 구분 유지.

## 아직 구현하지 않은 것

Three.js/WebGL/게임엔진 3D 장면 추적, 순수 ESM `import` 그래프만 사용하는 별도 번들러용 `module.registerHooks` 계측, 다중 프로젝트 동시 워크스페이스, 운영 배포.

## 검증 범위

- `npm test` (`test/scanner.test.mjs`, `test/server-proxy.test.mjs`, `test/next-stage.test.mjs`): 단위 + E2E 17건 전부 통과 (`txId` 없는 자동 커밋 조회 그룹을 `active` 대신 `autocommit`으로 표시하는 회귀 테스트 포함).
- 실제 Next.js 서비스 앱(대상 앱 수정 없음)을 Open View로 띄운 브라우저 확인: 로그인·호버 소스 매칭·입력(`INPUT`/`CHANGE`) 상태 추적·Replay 실행과 실시간 DB 트랜잭션 스윔레인 포착을 확인했다.
- 신뢰성 대조 테스트 (2026-12-01): 일회용 Postgres 18(모든 문장 로그) + Next.js 15·Drizzle·postgres.js 대상 앱을 Open View로 띄워, Postgres가 실제로 실행한 기록과 Open View 표시를 비교했다. SQL 문장·순서, 트랜잭션 결과(커밋·롤백), `FOR UPDATE` 잠금 대기, 동시 요청 20건의 요청별 귀속, 커밋 후 쿼리, 전체 문장 수(70=70)가 일치했다. 프록시 투명성(3MB 다운로드·2MB 업로드 바이트 동일, Set-Cookie, SSE 비버퍼링, 리다이렉트), 비밀값 비노출, 실제 마우스 호버·입력·체크박스 상태 기록도 정답과 일치했다. 이 과정에서 고친 결함은 리다이렉트 이탈(`localhost` 별칭), 토큰 불일치 시 DB 기록 무음 누락, 목록·표 요소 줄 번호 누락, 경로 이벤트 이름 표시(`<undefined>`)다. 대조 스크립트는 로컬 경로에 의존해 저장소에 넣지 않았다.
- 주의: 대상 개발서버의 `.env.local`이 운영 DB를 가리킬 수 있다. Studio 조작은 대상 앱에 그대로 전달되므로, 쓰기가 일어나는 E2E는 운영과 분리된 로컬 스택(일회용 Postgres)에서만 진행한다.
