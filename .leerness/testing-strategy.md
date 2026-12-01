---
leernessRole: testing-strategy
readWhen:
  - 검증 전
  - 릴리즈 전
updateWhen:
  - 테스트 전략 변경
doNotStore:
  - 실제 토큰
  - 비밀번호
  - 운영 쿠키
  - 민감한 개인정보 원문
---
<!-- leerness:managed -->
# Testing Strategy

- Typecheck (`tsc --noEmit` 또는 동등)
- Lint (`npm run lint` 등)
- Unit/Integration/E2E
- Manual smoke test
- Browser/UI smoke (frontend 변경 시)

## 단계별 실행
1. 실패한 테스트를 최소 명령으로 재현하고 수정 후 같은 검사를 실행한다.
2. 변경 영향이 있는 관련 검사만 넓힌다. 빠른 검사 이름을 믿기 전에 실제 script 내용을 확인한다.
3. 최종 후보에서 필수 전체 CI를 1회 실행한다. 실패 시 개별 진단으로 돌아가며 변경이나 새 근거 없이 전체 CI를 반복하지 않는다.
4. Emulator/DB/HTTP readiness와 build 입력을 먼저 확인하고 timeout/retry를 제한한다. ECONNREFUSED를 모든 테스트에서 반복 대기하지 않는다.
5. stale artifact는 생성 경로와 재생성 가능성을 확인한다. 로그에 나온 경로를 자동 삭제하지 않는다.
6. 실행 중인 동일 CI를 재사용한다. source/diff·명령·runtime·lockfile·환경이 달라지면 이전 통과를 재사용하지 않는다. 미실행 검사는 명시한다.

## Evidence Format
Each completed task must reference an evidence ID stored in .leerness/review-evidence.md.

## 읽기 전용 검사 계획
`leerness test-plan assess --stdin --json`은 명시된 실패·관련·최종 검사를 순서대로 제시합니다. `leerness test-plan probe --stdin --json`은 로컬 TCP 연결을 확인하고, `leerness test-plan http-probe --stdin --json`은 로컬 HTTP 응답을 비교합니다. `leerness test-plan firestore-probe --stdin --json`은 Firestore 규칙 검사 응답 형식을 관측하고 선택적으로 Firebase 허브의 포트 목록과 대조합니다. `leerness test-plan script-probe --stdin --json`은 지정한 npm 검사 명령의 존재를 확인하고 검증되지 않은 필터 옵션을 거부합니다. 어느 명령도 테스트를 실행하거나 실제 검사 선택·서비스 신원·최종 범위 통과를 증명하지 않으므로 실행 근거는 별도로 기록합니다.

## 명시적인 개별 검사 실행
`leerness test-run node --stdin --json`은 신뢰할 수 있는 Node 검사 파일 한 개와 정확한 검사 이름을 `execute:true`로 지정한 경우에만 코드를 실행합니다. 통제된 예제로 현재 Node의 선택 동작을 확인한 뒤 0건·복수건·건너뜀·실패·시간 초과를 통과로 처리하지 않습니다. `leerness test-run npm-script --stdin --json`은 앞서 확인한 스크립트의 해시가 일치할 때 명시한 npm 명령 한 개를 실행합니다. 종료 코드 0은 그 명령의 결과일 뿐 내부 검사 한 건의 통과를 증명하지 않습니다. `leerness test-run suite-list --stdin --json`는 신뢰하는 프로젝트 묶음 명령을 `--list`로 호출해 대상이 선택·제외·누락됐는지 보여 줍니다. 목록은 실제 실행 시의 선택이나 검사 통과를 증명하지 않습니다. 어느 경로도 서비스 준비, 전체 검사 범위, 최종 자동 검증은 증명하지 않습니다.
