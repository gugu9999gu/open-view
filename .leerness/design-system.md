---
leernessRole: design-system
readWhen:
  - UI 변경
  - 컴포넌트 추가
  - designguide 병합
updateWhen:
  - 디자인 기준 변경
  - 재사용 패턴 발견
doNotStore:
  - 실제 토큰
  - 비밀번호
  - 운영 쿠키
  - 민감한 개인정보 원문
---
<!-- leerness:managed -->
# Design System

## Canonical File
`public/index.html`은 `heydamir/unslop` 원칙 기반의 순수 CSS 토큰 계약(`:root` 다크 Graphite 기본 + 라이트 모드)을 사용한다.

## Tokens
| Token | Value | Notes |
|---|---|---|
| `--deepest` / `--bg` / `--card` / `--sidebar` / `--raised` | 다크 `#0f0f10` / `#141415` / `#19191b` / `#161618` / `#232325` | Graphite 무채색 표면 계층 |
| `--ink` / `--sub` / `--muted` | 다크 `#ededed` / `#a1a1aa` / `#71717a` (라이트 `#18181b` / `#52525b`) | 본문, 보조 설명, 1px hairline 위계 |
| `--line` / `--line-strong` | 다크 `#27272a` / `#3f3f46` | 조용한 1px 경계선 및 리사이저 구분 |
| `--accent` / `--accent-fg` | `#38bdf8` / `#09090b` (라이트 `#0284c7` / `#ffffff`) | 단일 억제 강조색 (활성 탭, 연결 액션, 노드 좌측 보더) |
| `--success` / `--warning` / `--error` | `#22c55e` / `#f59e0b` / `#ef4444` | 커밋·락·차단 상태 표시 (의미론적 색만 허용) |
| `--code` | `#d4d4d8` (라이트 `#27272a`) | 파일 경로 및 `tabular-nums` 수치 텍스트 |
| 코드 뷰어 테마 | `vs-dark`, `tokyo-night`, `github-light` | `data-code-theme` 스코프 변수 |

## Reusable Patterns
| Pattern | Where | Reuse Rule |
|---|---|---|
| 순수 CSS 유틸리티 + `.ov-hidden` | `public/index.html` `<style>` | 외부 CDN/Tailwind 없이 독립 동작, 단일 `<script>` 블록 유지 |
| 헤더 + 팝오버(`#ov-target-popover`, `#snap-popover`, `#ov-settings-popover`) | `public/index.html` | `DEMO`/`시연 체험` UI 없음, 스냅샷(`#snap=` + JSON)·연결·가이드·초기화만 배치 |
| 자유 너비·높이 리사이저(`#split-resizer`, `#workspace-height-resizer`, `#vp-stage-height-resizer`, `#source-height-resizer`, `#bp-height-resizer`, E/S/SE) + 듀얼 뷰포트(`#vp-dual-wrap`) | `public/index.html` | 모든 뷰어/인스펙터 패널 드래그 조절, Fill 상태에서도 즉시 E/S/SE 드래그 전환 |
| 시맨틱 줌 블루프린트 보드 (`#bp-viewport`, `#bp-labels-svg`, `#bp-ref-inspector`) | `public/index.html` | 그라디언트 헤더 금지 (`background: var(--raised)` + `border-left: 3px solid var(--accent)`), `0.78` 미만 컴팩트 모드 |
| 마스킹 환경변수 + DB 스윔레인 + Replay (`#db-tx-tracker`, `#replay-bar`) | `public/index.html` | 원문 시크릿 절대 노출 금지, `LIVE` / `STATIC` 출처 분리, 변경성 메서드 Replay 확인 필수 |

## 정보 표시 품질
UI 영역마다 출처(`LIVE PROXY`, `LIVE SERVER`, `STATIC AST`)를 명시적으로 구분하며, DEMO 예시·가짜 지표를 섞지 않는다.
