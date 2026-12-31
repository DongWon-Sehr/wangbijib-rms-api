# 프로젝트 규칙

## 코드 및 환경 파일 수정
- 사용자가 명시적으로 코드 수정을 지시하기 전에는 임의로 코드를 수정하지 않는다.
- `.env`(로컬, 서버 `<배포 경로>/.env`) 등 실제 시크릿이 담긴 환경 파일은 절대 임의로 수정하거나 커밋하지 않는다.
- 반면 `.env.example`(환경변수 템플릿)은 설계·인프라 변경 시 관련 문서와 함께 최신 상태로 업데이트한다.

## 문서 관리
- 설계(아키텍처, 데이터 모델, 인프라, 기능 명세 등)가 수정되면 관련 문서 파일(예: `README.md`, `docs/` 하위 문서) 및 `.env.example`을 함께 업데이트한다.
- 문서를 수정할 때는 상단의 **문서버전** 과 **최근작성일** 을 반드시 갱신한다.
  - **문서버전:** 기존 표기 형식 유지 (예: `Draft 0.1` → `Draft 0.2`). **커밋 1회당 1번만** 올린다(같은 커밋에 포함될 수정을 여러 번 해도 문서버전은 한 번만 증가, 최근작성일은 수정 시마다 갱신).
  - **최근작성일:** `YYYY.MM.DD HH:mm:ss` (현재 로컬 시각 기준)
  - 문서버전·최근작성일을 스크립트로 일괄 갱신할 때는 줄 맨 앞의 헤더 줄(`^**문서버전:**`, `^**최근작성일:**`)만 바꾸고 `AGENTS.md`는 대상에서 제외한다. 갱신 후 `AGENTS.md`의 위 형식 문구가 그대로인지 확인한 뒤 커밋한다.
- 마크다운 볼드(`**...**`) 문법을 사용할 때는 시작 `**` 앞과 끝 `**` 뒤에 문자가 바로 붙지 않도록 반드시 공백(스페이스바)을 넣는다. (행 시작·행 끝·문장 끝 마침표/쉼표 제외. 예: `**예약(9인+)** 은`, `상단의 **문서버전** 과 **최근작성일** 을`, `( **참고** )`)

## 앱 버전
- 앱 버전은 `package.json` 의 `version` 한 곳에서만 관리한다(서버가 읽어 `GET /health` 의 `version` 으로 내려 주고, 콘솔이 화면에 표시한다). 콘솔(`wangbijib-rms-console`)은 자체 `package.json` 버전을 따로 가진다.
- PR 1건당 1번 올린다: 기능 추가는 가운데 자리(`0.2.0` → `0.3.0`), 수정은 끝자리(`0.2.0` → `0.2.1`). 문서만 바뀐 PR은 올리지 않는다.
- 앱 버전을 올리는 PR은 `docs/CHANGELOG.md` 맨 위에 한 줄(`- vX.Y.Z (YYYY.MM.DD): …`, 한국어, PR 본문 요약과 같은 내용)을 추가하고 끝에 ` — dev 반영, 운영 배포 전` 을 붙인다. 릴리스 PR(`dev` → `main`)은 `dev` 에 있는 커밋만 옮기므로, 릴리스 PR 을 열기 전에 그 릴리스로 나가는 버전들의 표시를 지우는 문서 커밋을 먼저 `dev` 에 넣는다(작은 문서 PR, 또는 그 릴리스의 마지막 PR 에 포함).

## PR 머지 방식
- PR 은 squash 하지 않는다. 커밋을 의미 있는 단위로 나눠 두고 머지 커밋(`gh pr merge --merge`)으로 머지해 커밋 이력을 그대로 남긴다.
- `dev` → `main` 릴리스 PR 도 머지 커밋으로 머지한다(squash·rebase 를 쓰면 `dev` 와 `main` 의 커밋이 서로 달라진다).
- 운영 배포 순서: 바뀐 저장소(api·console·booking)를 모두 `dev` 까지 병렬로 올리고(의존성이 있을 때만 순차), 모두 `dev` 배포에 성공한 뒤에 `main` 으로 올린다. `main` PR 의 필수 검사 `release-gate` 가 이를 확인한다. 한 저장소만 급히 배포할 때는 PR 에 `단독 배포` 라벨을 붙인다.

## GitHub CLI (`gh`)
- 이 프로젝트에서 `gh`를 사용할 때는 항상 `DongWon-Sehr` 계정을 사용한다.
- `gh` 명령 실행 전 `gh auth status`로 활성 계정을 확인하고, 다른 계정으로 설정되어 있으면 `gh auth switch -u DongWon-Sehr`로 전환한 뒤 작업한다.

## graphify (지식 그래프)
- `graphify-out/graph.json`이 있으면 코드·구조 질문에서 첫 grep·검색·파일 읽기 전에 `graphify query "<질문>"`을 먼저 실행한다. 관계는 `graphify path "<A>" "<B>"`, 개념은 `graphify explain "<개념>"`을 쓴다.
- 코드를 수정한 뒤에는 `graphify update .`로 그래프를 갱신한다(AST 기반, API 비용 없음). 문서만 바뀐 경우는 필요 시 `/graphify --update`.
- `graphify-out/`은 로컬 산출물이므로 커밋하지 않는다(`.gitignore` 대상). git 훅(post-commit/post-checkout/post-merge)이 자동 갱신한다.
- 도구별 설정: Claude Code는 `CLAUDE.md` + `.claude/settings.json`(PreToolUse 훅), Antigravity(agy)는 `.agents/rules/graphify.md`·`.agents/workflows/graphify.md`.
