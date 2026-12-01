# Open View

웹 프로젝트의 **UI 요소 → React 상태/핸들러 → API → DB 트랜잭션·환경변수** 흐름을 실시간 프록시·코드 원문·블루프린트 노드맵으로 확인하는 로컬 퍼스트 개발 도구입니다.

## 플러그인으로 설치 (Claude Code · Codex)

Node.js 22 이상이 필요합니다. 처음 실행할 때 의존성 하나(`typescript`)를 `npm ci --omit=dev`로 설치합니다.

**Claude Code**

```
/plugin install open-view --marketplace gugu9999gu/open-view
```

예전 버전에서는 `/plugin marketplace add gugu9999gu/open-view` 다음 `/plugin install open-view@open-view`를 실행합니다. 설치 후 프로젝트 폴더에서 `/open-view`를 입력하면 Studio가 열립니다(`/open-view --stop`으로 종료, `--target http://127.0.0.1:3000`으로 개발서버 지정). 웹 프로젝트에서는 입력창 위에 `Open View` 띠가 나타나 `Start Studio` · `Open Studio` · `Stop`을 바로 누를 수 있습니다.

**Codex**

```
codex plugin marketplace add gugu9999gu/open-view
```

`/plugins`에서 Open View를 설치한 뒤 "Open View Studio를 이 프로젝트로 실행해줘"처럼 요청하면 `open-view` 스킬이 Studio를 띄웁니다.

**직접 실행**

```bash
node scripts/launch.mjs            # 현재 폴더 프로젝트로 Studio 실행(개발서버 포트 자동 감지), 이미 떠 있으면 재사용
node scripts/launch.mjs --stop     # 종료
```

## 실행

Node.js 22 이상이 필요합니다.

```bash
npm install
# 1) 정적 프로젝트 스캔
npm start -- --project "C:/path/to/your-web-project" --port 4317

# 2) 로컬 웹 개발서버와 함께 프록시 모드로 바로 띄우기 (예: Next.js :3100, 프록시 포트는 0이면 빈 포트 자동 선택)
npm start -- --project "C:/path/to/your-web-project" --port 4317 --target http://127.0.0.1:3100 --proxy-port 0
```

터미널에 표시된 `http://127.0.0.1:4317/#token=...` 전체 URL을 여세요. 인증 뒤 주소에서 토큰이 제거됩니다. 상단 **개발서버 연결** 팝오버에서도 언제든 `http://127.0.0.1:3100` 등 루프백 개발서버 프록시를 연결·해제할 수 있습니다.

- **페이지 코드 원문**: 클릭/호버한 요소의 실제 소스 파일과 줄 번호, `tsconfig.json` `@/*` 경로를 조회하고 `Alt+클릭` 또는 조작 시 결과를 고정합니다.
- **코드 노드맵 (블루프린트 화이트보드)**: `UI · Route → State → Function → API → DB` 참조·실행 그래프를 `좌 → 우 (UE)` / `우 → 좌` 방향, 시맨틱 줌, `Ctrl+휠`로 탐색합니다.
- **환경변수 · DB 트랜잭션**: `.env*` 파일 존재 여부와 DB URL(`postgres://***@host/db`, `***.supabase.co`)을 마스킹해 표시하고, 동시 `POST/PUT/PATCH/DELETE` 요청 중첩(Race) 및 `lib/trace-sdk.mjs` 기반 `BEGIN` / `FOR UPDATE` / `COMMIT` 스윔레인을 추적합니다.
- **실행 경로 요약**: 호버·클릭한 요소가 실제로 거치는 단계만 보여 줍니다(텍스트 3단계, 입력칸 3단계, 저장 버튼 7단계 등). 클릭한 경로에는 응답 코드·소요 시간·COMMIT/ROLLBACK이 붙습니다.
- **블루프린트 실행 재생**: 경로 노드에 실행 순번과 방향 화살표를 표시하고, `실행 재생`으로 단계 순서대로 움직임을 재생합니다. 노드를 선택하면 연결된 화면 요소가 왼쪽 페이지에서 강조됩니다.
- **미사용 코드**: 어디에서도 호출·참조·import되지 않는 함수·컴포넌트·클래스·파일을 찾습니다(코드를 실행하지 않는 정적 분석).
- **언어 구성**: 프로젝트의 언어별 비율(%)과 각 언어에 대한 Open View 지원 수준을 보여 줍니다.

`public/index.html`은 외부 리소스 없는 순수 CSS/단일 스크립트 UI입니다.

## 지원 언어·스택

| 대상 | 지원 수준 | 볼 수 있는 것 |
|---|---|---|
| TypeScript · JavaScript (JSX/TSX) — React, Next.js App/Pages Router, Vite(React), Node.js 서버 | 전체 지원 | 호버 소스 줄, 핸들러·상태·API·서버 경로, 미사용 코드 |
| PostgreSQL — postgres.js, pg, Drizzle | 전체 지원 | 대상 앱 수정 없이 요청별 쿼리·트랜잭션·잠금 |
| HTML · CSS · SCSS | 화면 표시 | 프록시된 화면 위 요소 호버·위치 |
| Vue · Svelte · Astro | 프록시 수준 | 화면·요청·콘솔 (템플릿 소스 줄 매핑은 아직 없음) |
| Python · Go · Ruby · PHP · Java · C# 웹 서버 | 프록시 수준 | 화면·요청·콘솔. 서버·DB 기록은 `/api/ingest`로 직접 보내면 표시 |
| 모바일 네이티브 · 게임 엔진 · 비HTTP 앱 | 미지원 | 웹 개발서버용 도구 |

## DB·트랜잭션 자동 계측 (대상 앱 수정 없음)

Open View를 먼저 띄운 뒤, 대상 앱을 실행하는 터미널에서 아래 환경변수를 주고 평소처럼 개발서버를 실행합니다. `postgres`(postgres.js·Drizzle)와 `pg`의 쿼리·`BEGIN`/`FOR UPDATE`/`COMMIT`/`ROLLBACK`·커밋 후 쿼리가 HTTP 요청별로 기록됩니다.

```powershell
$env:NODE_OPTIONS = "--import file:///C:/path/to/open-view/lib/preload.mjs"
$env:OPEN_VIEW_INGEST_URL = "http://127.0.0.1:4317/api/ingest"
$env:OPEN_VIEW_TOKEN = "<Open View가 출력한 token 값>"
npm run dev
```

- Open View를 다시 시작하면 토큰이 바뀝니다. 대상 앱도 새 토큰으로 다시 시작하세요. 옛 토큰으로 보낸 기록은 거절되고 Studio 실행 로그에 경고가 표시됩니다.
- Open View가 꺼져 있어도 대상 앱은 그대로 동작합니다(기록만 빠짐).
- 직접 span을 보내려면 `lib/trace-sdk.mjs`를 쓸 수 있습니다. 미연동 시에도 프록시 HTTP 동시성 알람과 AST 힌트는 동작합니다.

## 문서

- [상세 제품 설계](docs/PRODUCT-DESIGN.ko.md)
- [구현 상태와 한계](docs/IMPLEMENTATION-STATUS.md)

## 테스트

```bash
npm test
```

## 주의

로컬 전용입니다. 외부 공개·운영 DB 편집·자동 배포는 지원하지 않습니다. 비-루프백 프록시 타겟(SSRF), 경로 탈출(`..`), 숨김 파일(`.env*`), 심볼릭 링크는 차단·제외됩니다. 원격 응답·fixture·cache·내용 진위는 `LIVE` / `STATIC`으로 분리 표시합니다.

Studio에서의 클릭·입력은 대상 앱에 그대로 전달됩니다. 대상 개발서버가 운영 DB에 연결돼 있으면 화면 조작이 운영 데이터에 기록되므로, 쓰기가 일어나는 테스트는 분리된 로컬 DB에서 하세요.

<!-- leerness:project-readme:start -->
## Leerness Project Harness

이 프로젝트는 Leerness v2.0.0 하네스를 사용합니다. 호스트 에이전트의 계획·검토·테스트 도구를 재사용합니다. `leerness handoff`·`leerness check`·`leerness audit`·`leerness session close`는 관련이 있거나 명시적으로 선택했거나 적용되는 현재 사용자·프로젝트 규칙이 요구할 때만 사용합니다. 완료 주장에는 실제 근거가 필요하며 명령과 쓰기는 해당 범위의 승인이 필요합니다.

### 정체성 — AI 에이전트 운영 레이어 (UR-0030)

Leerness 는 **실행기/코딩 에이전트가 아니라**, 어떤 AI 코딩 에이전트(Claude Code · Codex · Cursor · Goose 등) 위에도 얹는 **범용 운영 레이어**입니다. 5개 공통 계층을 제공합니다:

- **기억(Memory)** — 프로젝트 상태/결정/진행을 `.leerness/` 에 영속화
- **정책(Policy)** — 8단계 권한 등급 + enforce (read-only→publish), MCP 호출 게이트
- **인수인계(Handoff)** — 에이전트 간 컨텍스트 표준 전달 + `get_project_context` 1콜 온보딩
- **검증(Verification)** — 근거 기반 완료 검증으로 허위 완료 감지 (권고; CI 게이트 필수화 시 차단)
- **감사(Audit)** — drift/idempotency/secret/encoding 자동 감사 (self-heal: drift·idempotency --auto-fix, encoding --apply; secret 은 감지 전용)

AGENTS.md(정적 지침)을 **대체하지 않고 보완**합니다 — 정적 규칙은 AGENTS.md, 동적 상태·검증·인수인계는 leerness. 정체성 조회: `leerness about` (MCP `leerness_about`).

### Core Commands

```bash
leerness handoff .            # 세션 시작 컨텍스트 자동 로드
leerness status .             # 설치 상태
leerness verify .             # 필수 파일 검증
leerness audit .              # 일관성·계획-진행 정렬 감사
leerness scan secrets .       # 시크릿 패턴 스캔
leerness encoding check .     # UTF-8 / BOM / NUL / .bat 인코딩 검사
leerness lazy detect .        # 게으름 방지 자동 평가
leerness memory search "키"   # 결정/이력 검색
leerness session close .      # 세션 종료 + handoff 자동 작성
leerness update .             # 자동 버전 감지 + 마이그레이션
```

### Memory Surface CRUD (5 surfaces × add/list/drop)

```bash
# Tasks
leerness task add "T-9999 작업 제목"
leerness task list --json
# Decisions
leerness decision add "결정 제목" --reason "이유"
leerness decision list --query "키워드"   # 1.9.139
# Rules (영구 자연어 룰)
leerness rule add "매 commit마다 changelog 갱신" --trigger every-commit
leerness rule list
# Plan (milestones)
leerness plan add "M-XXXX 계획" --next "다음 단계"
leerness plan list
# Lessons (영구 교훈)
leerness lesson save "교훈 본문" --tag perf
leerness lesson list --query "키워드"     # 1.9.139
# DELETE → RESTORE (1.9.126~128)
leerness memory archive list . --query "키워드"   # 1.9.138
leerness memory restore decision <date|title>
```

### MCP server (외부 AI 통합)

Leerness v2.0.0는 stdio JSON-RPC MCP server를 내장합니다 — Claude Code · Cursor · Codex CLI 등 외부 AI에 **104개 도구**를 노출:

```jsonc
// 카테고리별
// • Core: handoff / drift_check / audit / health / verify_claim / contract_verify
// • Memory READ:  task_list / decision_list / lesson_list / plan_list / rule_list / memory_status
// • Memory WRITE: task_add / decision_add / lesson_save / plan_add / rule_add
// • Memory DELETE: task_drop / decision_drop / lesson_drop / plan_remove / rule_remove
// • Skill: skill_match / skill_list / skill_search / skill_info / skill_suggest
// • Insight: lessons / lessons_auto / brainstorm / retro / benchmark / lazy_detect
// • Workflow: session_close / agents_list / task_export / env_check / usage_stats / reuse_map / whats_new

// MCP server 실행: leerness mcp serve
// tools/list 응답: 104 도구
```

### Autonomous mode (자율 모드)

`<<autonomous-loop-dynamic>>` 신호는 적용되는 현재 규칙 안에서 범위가 정해진 개발 반복을 요청할 수 있습니다.
관련 변경과 실제 테스트를 선택합니다. 신호·테스트 통과·session close는 배포 승인이 아니며, npm 게시·Git 태그·main push·다음 라운드 예약은 해당 작업과 대상을 명시한 승인이 필요합니다.

현재 사용 중인 하네스 버전: **2.0.0**. 공개 릴리스 여부는 공개 저장소의 태그와 배포 기록에서 별도로 확인합니다.

### 성능 가이드

- `leerness handoff .` — 필요한 프로젝트 컨텍스트 조회
- `leerness memory status --json` — 메모리 상태 조회
- `leerness task list --json` — 작업 목록 조회
- `leerness drift check --json` — 명시적으로 선택한 정합성 진단
- MCP `tools/list` — 사용 가능한 도구 목록 조회
- 실행 시간은 데이터·환경·캐시 상태에 따라 달라집니다. 필요한 명령만 선택하고 같은 조건에서 직접 측정합니다.

### 빠른 시작

```bash
# 1. 설치 (글로벌)
npm install -g leerness

# 2. 프로젝트에 하네스 설치
cd my-project && leerness init . --yes --skills recommended

# 3. 필요한 경우 컨텍스트 읽기
leerness handoff .            # 컨텍스트 자동 로드

# 4. 기록이 필요한 경우 마감 도구 선택
leerness session close .      # 9 카테고리 + 룰 검증 + 다음 라운드 추천

# 5. release 자동화 (main 자동 push 포함)
leerness release pack --close --auto-main-push
```

### Planning Files

- `.leerness/plan.md`: 전체 목표, milestone, 제외/드랍 범위
- `.leerness/progress-tracker.md`: 요청 단위 상태와 증거
- `.leerness/current-state.md`: 지금 이어서 할 작업
- `.leerness/session-handoff.md`: 다음 세션 인수인계 (자동 작성)
- `.leerness/lessons.md` / `decisions.md` / `rules.md`: 영구 메모리 (5 surface)

Last synced by Leerness v2.0.0: 2026-12-01
<!-- leerness:project-readme:end -->

## 라이선스

[MIT](LICENSE)
