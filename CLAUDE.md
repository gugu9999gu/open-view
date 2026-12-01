<!-- leerness:managed -->
# Claude Code Instructions

@AGENTS.md

컨텍스트 읽기 범위(주 세션 담당자와 위임 작업자·검수자의 구분)는 AGENTS.md의 같은 절을 따른다.

Follow AGENTS.md. The main session owner may use `leerness handoff .` and `leerness session close .` as needed; these are not universal gates.

**문맥 확인**: 필요한 작업·규칙만 확인하고 자동 `drift check --auto-fix`는 실행하지 않습니다.

**완료 주장 전**: 실제 요구·검사 근거를 확인합니다. `leerness verify-claim <T-ID>`는 선택 도구입니다.

Protected files must not be deleted. Consult relevant quality rules if needed; completion requires actual evidence.

## 자연어 영구 룰
사용자가 영구 규칙 등록을 명시적으로 요청한 경우에만 leerness rule add를 사용하고, 그 외 지시는 현재 작업 맥락에 맞게 처리합니다.

자세한 매핑은 AGENTS.md의 "자연어 룰 처리" 표를 참고하세요.

검수자가 지정된 작업은 AGENTS.md의 검수 절차를 따른다.

---
<!-- leerness:migration-preserved -->
## Preserved previous content

> 이전 버전에서 이어진 사용자/프로젝트 커스텀 내용 — 마이그레이션마다 자동 이월됩니다. 전체 원본 백업: `.leerness/archive/leerness-2.0.0-2026-12-01T04-12-13-149Z`

<!-- leerness:managed -->
# Claude Code Instructions

@AGENTS.md

컨텍스트 읽기 범위(주 세션 담당자와 위임 작업자·검수자의 구분)는 AGENTS.md의 같은 절을 따른다.

Follow AGENTS.md. The main session owner runs `leerness handoff .` at the start and `leerness session close .` before ending a session.

**매 세션 첫 행동**: `.leerness/session-workflow.md`의 6단계 워크플로(요청분석→계획→분배→sub-agent→종합검증→마감)를 따라야 함. drift critical 시 `leerness drift check --auto-fix`로 자동 회복.

**완료 주장 전**: `leerness verify-claim <T-ID>` — 증거 없이 "완료" 라고 말하지 않는다.

Protected files must not be deleted. Read .leerness/anti-lazy-work-policy.md before claiming completion.

## 자연어 영구 룰
사용자가 "매 X마다 Y를 해줘" 같은 자연어 룰을 말하면 즉시 `leerness rule add "Y" --trigger every-X`로 등록하세요. 등록된 룰은 매 세션 `handoff`가 자동 출력하고, `session close`가 자동 검증해 보고합니다. 사용자가 "중지" / "그만" / "끄기"를 명시할 때만 `rule pause/remove`를 호출합니다.

자세한 매핑은 AGENTS.md의 "자연어 룰 처리" 표를 참고하세요.

검수자가 지정된 작업은 AGENTS.md의 검수 절차를 따른다.
