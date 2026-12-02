# Open View

내 웹 개발서버를 그대로 띄워 놓고, 화면의 요소를 가리키거나 누르면 **어떤 코드가 실행되고 어떤 API·DB 처리로 이어지는지** 바로 보여 주는 로컬 개발 도구입니다. 모든 것이 내 컴퓨터(127.0.0.1) 안에서만 돌아갑니다.

## 시연 영상 · 동작 미리보기

### 사용 가이드 모션 그래픽 (42초 · 60fps · 무음 자막 포함)

![Open View 사용 가이드 모션 그래픽](docs/media/open-view-guide-motion.gif)

- [사용 가이드 HD 영상 (1280×720 · 60fps · 7씬 MP4)](docs/media/open-view-guide-motion.mp4) · [인터랙티브 웹 플레이어 (`docs/guide-motion.html`)](docs/guide-motion.html)
- **언제 쓰나요**: 화면 요소의 코드 위치를 못 찾을 때, 클릭 뒤 API·DB 흐름이 안 보일 때, 동시 요청 충돌·런타임 오류가 의심될 때
- **어떻게 시작하나요**: 작업 중인 웹 프로젝트 폴더를 첨부해 AI에게 `"Open View로 띄워줘"` 요청하거나 `node scripts/launch.mjs --project <프로젝트_폴더>` 실행 (원본 코드 수정 0줄)
- **얻는 가치**: 디버깅 시간 단축, 동시성(`FOR UPDATE`)·오류 사전 차단, 미사용 코드·환경변수(`관측됨`) 정리, `127.0.0.1` 100% 로컬 마스킹

### 실제 스튜디오 동작 시연 (PulseSeat 연동 녹화)

![Open View 시연 미리보기](docs/media/open-view-demo.gif)

- [전체 HD 스튜디오 시연 영상 보기 (MP4 · 1440×900)](docs/media/open-view-demo.mp4)

| 구간 | 시연 내용 |
| --- | --- |
| Hover → Source | 화면 요소(`<h1>`, `<button>`, `<input>`)에 마우스를 올리면 해당 TSX/소스 줄과 상태 칩을 즉시 표시 |
| 실시간 요청 · 블루프린트 | `POST /api/reservations` 실행 추적 및 블루프린트 `실행 재생` 경로 시각화 |
| 2× 동시 Race · DB 트랜잭션 | 동일 변경 요청 2배 동시 재실행 시 `FOR UPDATE` 행 잠금, 직렬화 대기 시간, `Before → After` 행 변화 확인 |
| 환경변수 · 미사용 코드 · 반응형 | 마스킹된 DB/Firebase 연결 상태(`관측됨`), 미참조 파일(`legacy-pricing.ts`), 모바일 390 프리셋 전환 |

## 빠른 시작

**준비물**: Node.js 22 이상, 그리고 `npm run dev` 같은 명령으로 로컬에서 띄울 수 있는 웹 프로젝트.

### 1단계. 설치

**Claude Code**: 입력창에 아래 한 줄을 입력합니다.

```
/plugin install open-view --marketplace gugu9999gu/open-view
```

위 명령이 안 되는 예전 버전이라면 두 줄로 설치합니다.

```
/plugin marketplace add gugu9999gu/open-view
/plugin install open-view@open-view
```

**Codex**: 터미널에서 마켓플레이스를 추가한 뒤 Codex의 `/plugins`에서 Open View를 설치합니다.

```
codex plugin marketplace add gugu9999gu/open-view
```

**플러그인 없이**: 저장소를 내려받기만 하면 됩니다.

```
git clone https://github.com/gugu9999gu/open-view.git
```

### 2단계. 내 웹 개발서버 켜기

확인할 프로젝트 폴더에서 평소처럼 개발서버를 켭니다.

```
npm run dev
```

### 3단계. Studio 열기

확인할 프로젝트 폴더에서 아래 중 하나를 합니다.

| 쓰는 도구 | 하는 일 |
|---|---|
| Claude Code | `/open-view` 입력. 새 세션에서는 입력창 위 `Open View` 띠의 `Start Studio`를 눌러도 됩니다. |
| Codex | "Open View Studio를 이 프로젝트로 실행해줘"라고 요청 |
| 플러그인 없이 | `node <open-view 폴더>/scripts/launch.mjs` 실행 |

처음 한 번은 필요한 패키지(`typescript`)를 설치하느라 조금 걸립니다. 끝나면 이런 안내가 나옵니다.

```
Open View Studio started: http://127.0.0.1:4317/#token=…
Project: C:\work\my-shop
Live dev server: http://127.0.0.1:3000 (proxied at http://127.0.0.1:52811)
```

`http://127.0.0.1:4317/#token=…` **주소 전체**를 브라우저로 엽니다. 개발서버 포트(위 예시의 3000)는 자동으로 찾습니다.

### 4단계. 써 보기

- **왼쪽 화면**의 버튼·입력칸·글자에 마우스를 올리면 그 요소의 소스 파일과 줄, 연결된 핸들러가 보입니다.
- 버튼을 누르면 **실행 경로 요약**에 실제로 거친 단계(핸들러 → API → 서버 → DB)가 결과(응답 코드, COMMIT/ROLLBACK)와 함께 나옵니다.
- **블루프린트** 탭의 `실행 재생`을 누르면 그 과정을 순서대로 다시 보여 줍니다.
- **디자인 소스** 탭에서 페이지별로 실제 렌더링된 UI 요소(캘린더·카드·필터·테이블·모달 등)를 모아 보고, `Tailwind`·`CSS Module`·`Global CSS`·`Inline` 스타일 출처와 **공통 컴포넌트 vs 개별 중복 구현**을 나란히 비교합니다.
- **미사용 코드** 탭에서 어디서도 쓰이지 않는 함수·파일을, **언어** 탭에서 프로젝트 언어 비율을 확인합니다.

### 5단계. 끄기

| 쓰는 도구 | 하는 일 |
|---|---|
| Claude Code | `/open-view --stop` 또는 띠의 `Stop` |
| Codex | "Open View 꺼줘" |
| 플러그인 없이 | `node <open-view 폴더>/scripts/launch.mjs --stop` |

## 선택: DB 트랜잭션까지 보기

Node 서버에서 `postgres`(postgres.js·Drizzle)나 `pg`로 PostgreSQL을 쓰는 앱이라면, 앱 코드를 고치지 않고도 요청마다 실행된 쿼리·트랜잭션·잠금을 볼 수 있습니다.

1. 3단계로 Studio를 먼저 엽니다. 안내 끝에 나오는 세 값(`NODE_OPTIONS`, `OPEN_VIEW_INGEST_URL`, `OPEN_VIEW_TOKEN`)을 그대로 복사합니다.
2. 켜 둔 개발서버를 끄고, 그 세 값을 넣어 다시 켭니다.

   PowerShell:

   ```powershell
   $env:NODE_OPTIONS = "--import file:///…/open-view/lib/preload.mjs"
   $env:OPEN_VIEW_INGEST_URL = "http://127.0.0.1:4317/api/ingest"
   $env:OPEN_VIEW_TOKEN = "안내에 나온 토큰"
   npm run dev
   ```

   macOS · Linux · Git Bash:

   ```bash
   NODE_OPTIONS="--import file:///…/open-view/lib/preload.mjs" \
   OPEN_VIEW_INGEST_URL="http://127.0.0.1:4317/api/ingest" \
   OPEN_VIEW_TOKEN="안내에 나온 토큰" \
   npm run dev
   ```

3. 앱에서 저장·신청 같은 동작을 하면 **DB · 트랜잭션** 탭에 기록이 쌓입니다.

- Studio를 끄고 다시 켜면 토큰이 바뀝니다. 개발서버도 새 토큰으로 다시 켜야 합니다. 옛 토큰이면 실행 로그에 경고가 뜹니다.
- Open View를 꺼도 앱은 정상 동작합니다(기록만 빠집니다).
- Supabase·Firebase처럼 **브라우저가 DB를 직접 부르는 앱**은 이 방식으로 잡히지 않습니다. 그런 호출은 실행 로그의 네트워크 요청(주소·상태·시간)으로 확인합니다.

## 문제 해결

| 증상 | 해결 |
|---|---|
| `No dev server detected` | 개발서버를 먼저 켜고 다시 실행하거나, 포트를 직접 지정합니다: `/open-view --target http://127.0.0.1:5173` |
| 엉뚱한 개발서버에 붙었다 | `--stop`으로 끈 뒤 `--target`으로 원하는 포트를 지정해 다시 엽니다. |
| Studio 위쪽에 `서버 세션 필요` 또는 `세션 인증 실패`가 보인다 | `#token=…`까지 포함한 **주소 전체**로 엽니다. Studio를 다시 켰다면 토큰이 바뀌었으니 새 주소를 열고, 이미 열려 있던 탭이면 새로고침(F5)합니다. |
| DB · 트랜잭션 탭이 비어 있다 | ① 위 세 값을 넣고 개발서버를 켰는지 ② Studio를 다시 켜서 토큰이 바뀌지 않았는지(실행 로그 경고 확인) ③ 브라우저가 DB를 직접 부르는 앱인지 확인합니다. |
| 실행 로그에 `N건이 전달되지 못했어요` | 개발서버가 컴파일 등으로 바빠 기록 일부가 빠진 것입니다. 같은 동작을 다시 하면 정상 기록됩니다. |
| PowerShell에서 넣은 값이 적용되지 않는다 | `$env:`로 넣은 값은 **그 창에서만** 유지됩니다. 같은 창에서 `npm run dev`를 실행합니다. |

## 실행기 옵션

`/open-view` 뒤나 `node scripts/launch.mjs` 뒤에 붙입니다.

| 옵션 | 뜻 |
|---|---|
| `--target http://127.0.0.1:<포트>` | 연결할 개발서버를 직접 지정 |
| `--stop` | 이 프로젝트의 Studio 끄기 |
| `--status` | 켜져 있는지 확인만 하기 |
| `--port <번호>` | Studio 포트 (기본 4317, 쓰는 중이면 다음 빈 포트) |
| `--project <폴더>` | 현재 폴더가 아닌 다른 프로젝트 열기 |
| `--json` | 결과를 JSON 한 줄로 출력 |

개발서버 포트는 `.claude/launch.json` → `package.json`의 `dev`/`start` 스크립트(`-p`, `--port`) → 프레임워크 기본 포트(Next.js 3000, Vite 5173 등) 순서로, **실제로 열려 있는 포트만** 찾습니다. 같은 프로젝트에서 다시 실행하면 이미 켜진 Studio를 그대로 씁니다.

## 할 수 있는 것

- **페이지 코드 원문**: 클릭/호버한 요소의 실제 소스 파일과 줄 번호, `tsconfig.json` `@/*` 경로를 조회하고 `Alt+클릭` 또는 조작 시 결과를 고정합니다.
- **코드 노드맵 (블루프린트 화이트보드)**: `UI · Route → State → Function → API → DB` 참조·실행 그래프를 `좌 → 우 (UE)` / `우 → 좌` 방향, 시맨틱 줌, `Ctrl+휠`로 탐색합니다.
- **환경변수 · DB 트랜잭션**: `.env*` 파일 존재 여부와 DB URL(`postgres://***@host/db`, `***.supabase.co`)을 마스킹해 표시하고, 동시 `POST/PUT/PATCH/DELETE` 요청 중첩(Race) 및 `BEGIN` / `FOR UPDATE` / `COMMIT` 스윔레인을 추적합니다.
- **실행 경로 요약**: 호버·클릭한 요소가 실제로 거치는 단계만 보여 줍니다(텍스트 3단계, 입력칸 3단계, 저장 버튼 7단계 등). 클릭한 경로에는 응답 코드·소요 시간·COMMIT/ROLLBACK이 붙습니다.
- **블루프린트 실행 재생**: 경로 노드에 실행 순번과 방향 화살표를 표시하고, `실행 재생`으로 단계 순서대로 움직임을 재생합니다. 노드를 선택하면 연결된 화면 요소가 왼쪽 페이지에서 강조됩니다.
- **디자인 소스 허브**: 방문한 페이지의 실제 렌더링된 UI 스냅샷을 샌드박스(`iframe sandbox=""`)로 모아 보여 주고, 스타일 출처(`Tailwind` · `CSS Module` · `Global CSS` · `Inline` · `:root` CSS 변수)와 위치(`파일:줄`)를 표시합니다.
  - **중복 오탐 방지**: 페이지마다 서로 다른 변수·함수·핸들러를 바인딩하는 공통 컨테이너·클래스나 공통 컴포넌트/래퍼(`shared`, `shared-wrapper`)는 중복 의심으로 판정하지 않으며, 서로 다른 파일에서 유사한 마크업과 스타일을 새로 복제한 개별 구현(`duplicate`)만 구분해 나란히 비교할 수 있습니다.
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

## 고급: 서버를 직접 실행

실행기 없이 서버만 띄울 때입니다(Open View 폴더에서).

```bash
npm install
npm start -- --project "C:/path/to/your-web-project" --port 4317 --target http://127.0.0.1:3000 --proxy-port 0
```

터미널에 나온 `http://127.0.0.1:4317/#token=...` 주소 전체를 엽니다. 상단 **개발서버 연결**에서 개발서버를 바꿀 수도 있습니다. 서버·DB 기록을 직접 보내려면 `lib/trace-sdk.mjs`를 씁니다.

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

이 프로젝트는 Leerness v2.1.0 하네스를 사용합니다. 호스트 에이전트의 계획·검토·테스트 도구를 재사용합니다. `leerness handoff`·`leerness check`·`leerness audit`·`leerness session close`는 관련이 있거나 명시적으로 선택했거나 적용되는 현재 사용자·프로젝트 규칙이 요구할 때만 사용합니다. 완료 주장에는 실제 근거가 필요하며 명령과 쓰기는 해당 범위의 승인이 필요합니다.

### 정체성 — AI 에이전트 운영 레이어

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
leerness decision list --query "키워드"
# Rules (영구 자연어 룰)
leerness rule add "매 commit마다 changelog 갱신" --trigger every-commit
leerness rule list
# Plan (milestones)
leerness plan add "M-XXXX 계획" --next "다음 단계"
leerness plan list
# Lessons (영구 교훈)
leerness lesson save "교훈 본문" --tag perf
leerness lesson list --query "키워드"
# DELETE → RESTORE
leerness memory archive list . --query "키워드"
leerness memory restore decision <date|title>
```

### MCP server (외부 AI 통합)

Leerness v2.1.0는 stdio JSON-RPC MCP server를 내장합니다 — Claude Code · Cursor · Codex CLI 등 외부 AI에 **104개 도구**를 노출:

```jsonc
// 카테고리별
// • Core: handoff / drift_check / audit / health / verify_claim / contract_verify
// • Memory READ:  task_list / decision_list / lesson_list / plan_list / rule_list / memory_status
// • Memory WRITE: task_add / decision_add / lesson_save / plan_add / rule_add
// • Memory DELETE: task_drop / decision_drop / lesson_drop / plan_remove / rule_remove
// • Skill: skill_match / skill_list / skill_search / skill_info / skill_suggest
// • Insight: lessons / brainstorm / retro / benchmark / lazy_detect
// • Workflow: session_close / agents_list / task_export / env_check / usage_stats / reuse_map / whats_new

// MCP server 실행: leerness mcp serve
// tools/list 응답: 104 도구
```

### Autonomous mode (자율 모드)

`<<autonomous-loop-dynamic>>` 신호는 적용되는 현재 규칙 안에서 범위가 정해진 개발 반복을 요청할 수 있습니다.
관련 변경과 실제 테스트를 선택합니다. 신호·테스트 통과·session close는 배포 승인이 아니며, npm 게시·Git 태그·main push·다음 라운드 예약은 해당 작업과 대상을 명시한 승인이 필요합니다.

현재 사용 중인 하네스 버전: **2.1.0**.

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

Last synced by Leerness v2.1.0: 2026-12-02
<!-- leerness:project-readme:end -->
## 라이선스

[MIT](LICENSE)
