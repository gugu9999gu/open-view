# Open View

내 웹·모바일 개발서버나 로컬 모바일 기기·에뮬레이터를 그대로 띄워 놓고, 화면의 요소를 가리키거나 누르면 **어떤 코드가 실행되고 어떤 API·DB 처리로 이어지는지** 바로 보여 주는 로컬 개발 도구입니다. 모든 것이 내 컴퓨터(127.0.0.1) 안에서만 돌아갑니다.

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
| Claude Code | `/open-view` 입력. 새 세션에서는 입력창 위 `Open View` 띠의 `Start Studio`(Studio만)와 `Start dev server`(개발서버만)를 따로 눌러도 됩니다. |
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

Node 서버에서 `postgres`(postgres.js·Drizzle)나 `pg`로 PostgreSQL을 쓰는 앱이라면(Prisma·mysql2·SQLite·Redis·MongoDB·Neon도 같은 방법), 앱 코드를 고치지 않고도 요청마다 실행된 쿼리·트랜잭션·잠금을 볼 수 있습니다.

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
| `--mobile` | 모바일 프로젝트에서 Expo Web / Flutter Web / Ionic Serve 또는 Metro 실행을 우선 선택 |
| `--device <기기 ID>` | 연결할 로컬 Android 시리얼 또는 iOS 시뮬레이터 UDID 미리 선택 |
| `--no-dev` | Studio만 켜기 (개발서버는 켜지 않음) |
| `--dev-only` | 개발서버만 켜기 (Studio가 켜져 있으면 거기에 연결) |
| `--stop` | 이 프로젝트의 Studio와 Open View가 켠 개발서버 끄기 |
| `--status` | 켜져 있는지 확인만 하기 |
| `--port <번호>` | Studio 포트 (기본 4317, 쓰는 중이면 다음 빈 포트) |
| `--project <폴더>` | 현재 폴더가 아닌 다른 프로젝트 열기 |
| `--json` | 결과를 JSON 한 줄로 출력 |
| `--mcp` | 읽기 전용 MCP 서버(stdio)로 실행. AI 에이전트가 상태·런타임 오류·트레이스·DB 트랜잭션·Race·출처 의심·미사용 코드·디자인 중복·모바일 상태/기기/UI 트리/로그·페이지 흐름/접근 권한·실시간 실행/감시값·git 브랜치/워크트리(19개 도구)를 마스킹된 형태로 조회 |
| `--inspect <주제> [--json]` | MCP 없이 터미널에서 한 번 조회. 주제: `status`, `issues`, `focus`, `traces`, `db`, `race`, `provenance`, `unused`, `design`, `mobile`, `devices`, `screen`, `mobile-logs`, `flow`, `flow-issues`, `access`, `live`, `watches`, `git` (Studio가 꺼져 있으면 정적 분석 결과) |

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

### 0.7.0에서 추가된 것

- **AI 에이전트 연동**: `--mcp`(읽기 전용 MCP 서버)와 `--inspect`(터미널 조회), Studio의 `AI 컨텍스트 복사`(현재 요소·실행 경로·런타임 오류·DB 트랜잭션을 마스킹한 마크다운, 최대 8KB).
- **IDE에서 열기 ↗**: 보고 있는 파일·줄을 VS Code / Cursor로 엽니다. 프로젝트 밖·숨김 파일·심볼릭 링크는 거부하고, 에디터 URI만 돌려줄 뿐 프로세스를 직접 실행하지 않습니다.
- **출처 의심 · 침묵 폴백 탐지**: 실행 로그 `출처 의심` 필터에서 catch 폴백·샘플/목 데이터 후보(정적)와 DB `ROLLBACK`/오류 뒤 2xx 응답·MSW 가로채기(관측)를 구분해 보여 줍니다.
- **DB/ORM 어댑터 6종 + 쿼리 진단**: PostgreSQL 외에 Prisma, mysql2, SQLite(`better-sqlite3`·`node:sqlite`), Redis(`ioredis`·`redis`), MongoDB/mongoose, Neon serverless를 앱 수정 없이 기록합니다(바인드 값 비노출). 요청마다 N+1·중복 쿼리·Slow 쿼리를 자동 진단하고, 클릭 한 번의 흐름을 Waterfall 시간축으로 보여 줍니다.
- **오류·지연 주입(Chaos)**: 상단 `오류·지연 주입`에서 경로·메서드별 지연, HTTP 500/503/429/401, 연결 강제 종료를 메모리 전용 규칙(최대 10분, 횟수 상한)으로 넣습니다. 활성 중에는 상단 배너가 뜨고, 배너를 누르면 전부 해제됩니다.
- **스트림 (SSE/WS)**: 실행 로그 `스트림 (SSE/WS)` 필터에서 SSE 이벤트와 WebSocket 텍스트 프레임을 실시간으로 봅니다(HMR 제외, 마스킹).
- **세션 저장 · 전/후 Diff (선택)**: `스냅샷` 팝오버에서 직접 저장할 때만 `<프로젝트>/.open-view/traces.sqlite`를 만들고(자동 `.gitignore`, 원문 바디 미저장), 저장한 기준점과 현재 상태의 라우트별 SQL 수·소요 시간·이슈 변화를 비교합니다.
- **환경변수 보안 진단**: 브라우저로 노출되는 비밀 키, 클라이언트 코드의 서버 전용 변수 사용, 필수 변수 누락을 경고합니다.
- **프레임워크 확장**: Next.js Server Actions, React Router v7/Remix, TanStack Router, Express/Fastify/Hono 라우트, Vue·Svelte·Astro 호버 소스 매핑.
- **표시 언어 전환 (한국어 · English · 日本語 · 中文)**: 상단 언어 선택기와 설정 팝오버에서 새로고침 없이 즉시 전환하며 `localStorage`와 `#snap=` 북마크 URL에 저장됩니다.

### 0.7.0 이후 추가된 것

- **페이지 흐름 노드맵**: `pages` 탭에서 페이지·허브·이동 경로를 노드맵으로 보고, 하단 흐름 로그 터미널에서 실제 이동·접근 결과(관측)를 확인합니다. 페르소나 렌즈(`all`/`anon`/`user`/`role:<이름>`)로 접근 권한을 비교합니다.
- **실시간 실행 시각화 (`LIVE`)**: Live Dock에서 FPS·프레임 시간·활성 소스·자주 호출되는 함수·감시값을 보고, 블루프린트/소스 보기에 실행 빈도(heat)를 겹쳐 표시하며, 실행 로그 터미널로 최근 이벤트를 봅니다. 함수 호출 계측은 `instrument` 옵션을 켤 때만 동작합니다(예제: `examples/realtime-demo/`).
- **git 브랜치·워크트리 표시와 개발서버 전환**: 상단 브랜치 버튼에 현재 브랜치·워크트리·미커밋 변경 표시가 나오고, 팝오버에서 다른 워크트리나 로컬 브랜치로 전환합니다. 워크트리 전환 시 그 워크트리의 개발서버를 빈 루프백 포트로 시작(또는 이미 실행 중인 서버에 연결)해 프록시를 옮기고, Studio를 끌 때 함께 종료합니다. 같은 저장소의 `git worktree list` 경로만 허용하고(그 외 403), 미커밋 변경이 있으면 브랜치 전환을 거부합니다(409 `DIRTY_WORKTREE`). API: `GET /api/git`, `POST /api/git/switch`.

### 모바일 앱 지원 (`MOBILE LIVE` · 정적/디바이스 통합)

- **모바일 스택 자동 감지 및 정적 스캔**: React Native / Expo (Expo Router · React Navigation · JSX `testID`/`accessibilityLabel`), Flutter (`.dart` 화면·위젯·라우트·`String.fromEnvironment`), Capacitor / Ionic, Native Android (`AndroidManifest.xml` · Kotlin/Java Activity/Fragment/`@Composable` · Layout XML `@+id/` · `BuildConfig`), Native iOS (SwiftUI `View` / `UIViewController` · `ProcessInfo.environment`)를 추가 npm 의존성 없이 스캔해 블루프린트 `SCREEN` 노드와 소스 뷰어에 연결합니다.
- **웹 프리뷰 + 디바이스 라이브 뷰 (`MOBILE LIVE`)**: Expo Web / Flutter Web / Ionic Serve는 기존 웹 프록시(`LIVE PROXY`)와 모바일 390×844 뷰포트로 즉시 띄우고, 네이티브/기기 화면은 왼쪽 뷰어의 **디바이스(모바일)** 탭에서 로컬 `adb`(Android 에뮬레이터/USB 실시간 화면, 터치·스와이프·Back/Home·ASCII 텍스트 입력, UI 트리 오버레이 → 3단계 소스 파일 매칭, `adb logcat` 마스킹 스트리밍, `adb reverse`) 또는 macOS `xcrun simctl`(iOS 시뮬레이터 화면 보기 전용)로 확인합니다.
- **우아한 폴백 및 보안 경계**: `adb`/`xcrun`/`flutter`가 설치되지 않은 PC에서도 오류 없이 안내 패널과 정적 분석·블루프린트·소스 보기가 정상 동작합니다. 외부 명령은 `execFile`/`spawn`(`shell: false`) 화이트리스트만 허용하고, `/api/mobile/screen` 화면 픽셀은 Studio 세션 쿠키 전용(MCP/CLI 비노출), 네트워크 `adb`(TCP) 기기는 기본 읽기 전용, 모바일 앱용 `/api/ingest`는 Studio 세션 토큰과 분리된 전용 `ingestToken`으로 보호합니다.
- **MCP & CLI 확장**: 읽기 전용 MCP 도구 4종(`get_mobile_status`, `get_mobile_devices`, `get_mobile_ui_tree`, `get_mobile_logs`, 총 13개)과 `--inspect mobile|devices|screen|mobile-logs`를 지원합니다.

`public/index.html`은 외부 리소스 없는 순수 CSS(`public/styles.css`)와 ES 모듈(`public/js/*.mjs`) UI입니다.

## 지원 언어·스택

| 대상 | 지원 수준 | 볼 수 있는 것 |
|---|---|---|
| TypeScript · JavaScript (JSX/TSX) — React, Next.js App/Pages Router, Vite(React), Node.js 서버 | 전체 지원 | 호버 소스 줄, 핸들러·상태·API·서버 경로, 미사용 코드 |
| React Native · Expo · Capacitor / Ionic | 전체/부분 지원 | 웹 프리뷰(Expo Web / Ionic Serve) 시 전체 라이브 호버·트레이스, 네이티브 빌드 시 정적 화면·컴포넌트 AST + 로컬 `adb` 기기 화면·UI 트리 소스 매칭·`logcat` |
| Flutter (Dart) | 부분 지원 | Dart 화면·위젯·라우트 휴리스틱 스캔, Flutter Web 프리뷰, 로컬 `adb`/iOS 시뮬레이터 화면, VM Service(`127.0.0.1`) 조회 |
| Native Android (Kotlin · Java · Layout XML) | 부분 지원 | `AndroidManifest.xml`·Activity/Composable·`@+id/` 정적 스캔, 로컬 `adb` 실시간 화면·터치·UI 트리 3단계 소스 매칭·`logcat`·`adb reverse` |
| Native iOS (Swift · SwiftUI) | 부분 지원 | SwiftUI `View`/`UIViewController` 정적 스캔, macOS 로컬 `xcrun simctl` 시뮬레이터 화면 보기 전용 (Windows/Linux는 정적 분석) |
| PostgreSQL — postgres.js, pg, Drizzle | 전체 지원 | 대상 앱 수정 없이 요청별 쿼리·트랜잭션·잠금 |
| Prisma · mysql2 · SQLite · Redis · MongoDB/mongoose · Neon | 지원 | 대상 앱 수정 없이 요청별 쿼리(값 비노출)·N+1/중복/Slow 진단 |
| HTML · CSS · SCSS | 화면 표시 | 프록시된 화면 위 요소 호버·위치 |
| Vue · Svelte · Astro | 부분 지원 | 화면·요청·콘솔, 호버 소스 매핑과 `.vue`/`.svelte`/`.astro` 소스 열람 |
| Python · Go · Ruby · PHP · Java · C# 웹 서버 | 프록시 수준 | 화면·요청·콘솔. 서버·DB 기록은 `/api/ingest`로 직접 보내면 표시 |
| 게임 엔진 · 비HTTP 데스크톱 앱 | 미지원 | 웹·모바일 개발용 도구 |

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

Studio에서의 클릭·입력은 대상 앱과 그 DB에 그대로 반영됩니다. 운영 DB에 연결된 개발서버라면 운영 데이터가 바뀌며, 그 반영 결과를 Studio에서 바로 확인할 수 있습니다.
## 라이선스

[MIT](LICENSE)
