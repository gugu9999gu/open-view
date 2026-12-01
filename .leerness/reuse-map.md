---
leernessRole: reuse-map
readWhen:
  - 새 컴포넌트/API/helper 생성 전
  - 중복 기능 감지
updateWhen:
  - 재사용 가능한 요소 추가
doNotStore:
  - 실제 토큰
  - 비밀번호
  - 운영 쿠키
  - 민감한 개인정보 원문
---
<!-- leerness:managed -->
# Reuse Map

| Capability | Existing Element | Reuse Method | Notes |
|---|---|---|---|
| TS/JSX/API/DB/Env 정적 스캐너 | `lib/scanner.mjs` (`scanProject`, `routePattern`, `apiRoutePattern`) | 직접 import 및 AST 결과 재사용 | `.env*` 파일 미열람, `tsconfig.json` `@/*` 해석 지원 |
| 안전 소스 리더 + 환경변수 마스킹 | `lib/source-reader.mjs` (`readProjectSource`, `inspectEnvMetadata`, `maskEnvValue`) | `/api/source` · `/api/env`에서 재사용 | 경로 탈출/숨김 파일 차단 및 URL credential 제거 |
| 실시간 이벤트·트랜잭션·레이스 허브 | `lib/trace-hub.mjs` (`TraceHub`, `sanitizeObject`) | 프록시·`/api/events`·`/api/ingest`·SSE 공용 사용 | 민감 키 `[REDACTED]`, 유한 링버퍼 |
| 루프백 리버스 프록시 + DOM/React 브릿지 | `lib/proxy.mjs` (`createTargetProxy`, `isLoopbackTarget`, `buildBridgeScript`) | `server.mjs` `/api/target` 및 CLI `--target`에서 재사용 | 루프백 전용 SSRF 차단, gzip/br 복원, WS HMR 터널링 |
| 선택적 서버/DB 계측 SDK | `lib/trace-sdk.mjs` (`createOpenViewTracer`) | 백엔드 `tx`/SQL/함수를 `POST /api/ingest`로 전송 | 루프백 전용, fail-open |
| 프론트엔드 단일 패스 구문 하이라이터 | `public/index.html` (`highlightLine`, `tokenizeSinglePass`) | 소스 뷰어, 콜 트리, DB SQL, 블루프린트 노드 공용 | XSS-safe HTML 이스케이프 |
