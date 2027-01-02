# Wangbijib RMS — 개발 진행 체크리스트 (API · 전체 단계)

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 개발 진행 체크리스트  
**문서버전:** Draft 0.149
**최근작성일:** 2027.01.02 12:54:12
**상위 문서:** [README.md](../../README.md)

> 기능 단위로 "API 먼저 → 그 API를 쓰는 화면" 순서로 진행한다. 이 문서는 전체 단계와 `wangbijib-rms-api` 작업을 관리하며, 화면 작업은 각 레포의 체크리스트에서 관리한다.
> - 고객 예약 화면: [booking dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-booking/blob/dev/docs/checklists/dev-checklist.md)
> - 관리자 콘솔: [console dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-console/blob/dev/docs/checklists/dev-checklist.md)
> - 외부 계정·인프라 세팅: [setup-checklist.md](setup-checklist.md)
> - 3개 레포 통합 진행 현황: [project-progress.md](project-progress.md)
>
> 브랜치 규칙: `main`·`dev` 직접 push 금지(GitHub ruleset `main-pr-only`·`dev-pr-only`). `dev`에서 작업 브랜치(`feat/*`, `fix/*`, `docs/*`) 생성 → push → PR(base `dev`) → 머지(`--delete-branch`, 로컬 브랜치도 삭제) → `dev` 자동 배포. `dev` → `main` 릴리스 PR → 운영 배포.

---

## 현재 상태 및 인수인계 (2026.12.18 점검 기준)

다른 세션·에이전트가 이어서 작업할 때 이 절부터 읽는다. 저장소 규칙은 각 레포 `AGENTS.md`(문서 버전·작성일, 볼드 띄어쓰기, `gh` 계정, `.env` 수정 금지)를 따른다.

- **진행 단계:** 3개 레포 모두 `dev`·`main`(운영) 배포 완료 — 첫 운영 릴리스 2026.12.07(api #76 · booking #37 · console #48), 운영 최신은 api 1.8.0 · console 1.9.0 · booking 1.0.4(2026.12.19 웹 푸시 수정·홈 화면 앱 새 빌드·푸시 글 텔레그램 형식·모션 상시 반영·알림 지우기 모션 한 번에·My 메뉴 `앱 설치`(홈 화면 앱 이름은 처음 그대로)·모션 전수 점검 릴리스, 2026.12.23 지점 변경 문의 중 표시·예약 정책 읽기 전용 릴리스; 정식 1.0.0 릴리스 2026.12.17). 공식 오픈 2026.12.16(Squarespace 헤더·모바일 메뉴 → `booking.`) — 공식 오픈 기준으로 실제 예약 유입. Stripe(두 번째 예약금 결제사)는 2026.12.14 운영에서 켰고 현재 운영 결제사는 Stripe(PayPal 꺼 둠, 운영 실카드 확인 범위는 5절 "Stripe 실제 연동 검증"). 2026.12.15 운영 반영된 변경: api 0.9.0(#127, 마스킹 카드·정산 끝난 저장 카드 삭제, 마이그레이션 `0018`) · 0.9.1(#129, 마이그레이션 `0019`) · 0.9.2(#130) · 0.9.3 · console 0.10.0(#85) · 0.11.0(#87) · booking 문서 #83 · 0.6.3(#85) · api 0.10.1(#137, 마이그레이션 `0021`·`0022`) · api 0.11.0(#139, 릴리스 #140) · console 0.12.0 · console 0.13.0 · booking 0.8.0(버전별 내용은 [CHANGELOG.md](../CHANGELOG.md)). 1~5단계 api 코드는 남은 일 없음 — 마지막 항목인 4절 취소 메일 예약금 안내 시점 변경(2026.12.08 결정)은 2026.12.15 구현(v0.9.1, 마이그레이션 `0019_cancel_mail_reason`), 운영 반영 2026.12.15. 화면 쪽 남은 일은 console 해외 카드 통계 직접 구현(보류)뿐이다(booking Squarespace 전환은 2026.12.16·12.17 완료). 그 밖에는 사용자 작업(백업 복구 검증, BIMI 등 — [project-progress.md](project-progress.md) "5. 사용자 남은 작업")과 6단계 전환 마무리(Google 비즈니스 프로필 링크, Elfsight 해지 — 홈페이지 본문 예약 버튼은 2026.12.17 `booking.` 으로 교체 완료)이다. 레거시 CSV 이관(4,224건)·PayPal Sandbox 잔여 확인(종료)·Stripe 잔여 확인은 끝났다.
- **dev 서버:** `https://dev-api.wangbijib-restaurant.com` 운영 중(`/health` 200·1.0.0, 마이그레이션은 배포 때마다 적용 — 저장소·dev·운영 모두 `0000`~`0028`(`0026_reservation_promo_text` 는 v0.23.0, `0027_branches_max_advance_days_30`·`0028_booking_policy` 는 v0.26.0, 운영 반영 2026.12.17)). Brevo 바운스 웹훅 및 PayPal Sandbox 웹훅(`EMAIL_WEBHOOK_SECRET`, `PAYPAL_WEBHOOK_ID`, `EMAIL_DRY_RUN=false`) 설정·테스트 결제 검증 완료(`NO_SHIPPING` 적용). Sandbox 실카드(PayPal 생성 테스트 카드)로 가승인과 콘솔 50% 부분 승인(`WBJ-ETNSQ4`)을 확인했고, `webhook_events`에 `PAYMENT.AUTHORIZATION.CREATED`·`PAYMENT.CAPTURE.COMPLETED` 수신을 확인했다(남은 Sandbox 확인이던 콘솔 [해제] Void·수동 환불은 운영이 Stripe 라 종료, 2026.12.17). 고객 직접 작업·PayPal 흐름의 메일·텔레그램 발송은 정상 동작 확인. 비운영 메일은 `EMAIL_DRY_RUN`만 검사하며, 텔레그램은 레거시 알림톡 양식 + 전화번호 마스킹 + `[DEV]` 접두어로 발송(로컬 실행 API 는 `[LOCAL]`).
- **프론트 dev 현황:**
  - `booking`: `https://dev-booking.wangbijib-restaurant.com` 운영 중 (`VITE_PAYPAL_CLIENT_ID` Sandbox 반영, 9인+ 5단계 예약금 스텝바 추가).
  - `console`: `https://dev-admin.wangbijib-restaurant.com` 운영 중(응답 확인 2026.12.15). Google/Kakao OAuth 실제 로그인 확인 완료(사용자가 dev 콘솔에 OAuth 로 로그인해 변경사항을 계속 테스트해 옴, 사용자 확인 2026.12.18).
- **prod 서버:** 첫 `main` 릴리스 완료(2026.12.07, api #76 — 2026.12.17 운영 반영으로 `https://api.wangbijib-restaurant.com/health` 1.0.0, 2026.12.18 확인). prod `<배포 경로>/.env`·시드 파일 작성, Brevo·PayPal Live·Stripe 웹훅 등록, UptimeRobot prod 감시 등록 완료, `PAYMENT_TEST_EMAILS` 비움. 백업·호스트 점검 타이머 설치, 2026.12.07부터 매일 R2 업로드 정상 — 복구 검증은 아직 — 마지막에 실행 예정(6절, 사용자 결정 2026.12.18).
- **로컬 실행:** Node 22(`nvm use` / `/Users/dongwonsehr/.nvm/versions/node/v22.23.5/bin`), `pnpm install` → `pnpm db:up`(로컬 Postgres 컨테이너) → `pnpm db:migrate` → `pnpm db:seed` → `pnpm dev`. 로컬 `.env`는 `DATABASE_URL=postgresql://…@localhost:5432/…`. 로컬 API 의 배치 작업은 기동 시와 watch 재시작마다 실행되므로, Drizzle 스키마를 고친 뒤 `pnpm db:generate`/`pnpm db:migrate` 전이면 테이블 전체 열을 조회하는 작업(`auto-void-visited-deposits` `src/modules/payments/jobs.ts:103`, `hold-saved-cards` 같은 파일 `:180`)이 실패해 `[LOCAL]` 경보를 보낸다 — 서버 문제가 아니다. 생성·마이그레이션을 하거나, 스키마를 고치는 동안 로컬 API 를 멈춰 둔다.
- **검증 명령:** `pnpm typecheck`, `pnpm test`(Testcontainers라 Docker 필요), `pnpm openapi:check`(API 스키마 변경 시 `pnpm openapi:export` 후 `openapi.json` 커밋), 스키마 변경 시 `pnpm db:generate --name <이름>`.
- **배포:** `dev` 머지 시 `.github/workflows/deploy.yml`이 자동 배포, 결과는 텔레그램 테스트 채널로 알림. 서버 수동 작업은 Tailscale SSH(`ssh wangbijib-rms-dev-api`)로 `<배포 경로>`에서 `docker compose …`(`COMPOSE_FILE` 지정됨).
- **열린 결정·후속 메모:**
  - ESLint 미도입(설계 문서에 없음) — 필요 시 CI `lint` 단계와 함께 추가.
  - Swagger UI(`/docs`) 미도입 — `/openapi.json`만 제공.
  - [x] **즉시 처리 아웃박스 범위 한정 (해결):** 고객 취소·직원 예약금 처리·재시도 직후의 즉시 처리(`processOutboxBatch`)가 전역 대기 작업 중 오래된 N건만 집어, 대기 작업이 밀리면 해당 건의 PayPal Void/Capture가 처리되지 않고 `RETRYING`으로 남던 문제를 해당 예약·결제 건으로 범위를 한정해 수정했다(`manage-deposit.int.test.ts` "D-3 23:59 KST -> 0% Void"가 전체 실행 시에만 실패하던 원인).
  - 예약금 처리 공용 헬퍼 `src/modules/payments/deposit-actions.ts`: `enqueueDepositVoid` · `enqueueDepositCapture` · `enqueueDepositAction`(VOID/CAPTURE_50/CAPTURE_100 → 취소 메일용 위약금·해제 금액 반환) · `findActiveAuthorizedPayment` · `runDepositOutbox`(즉시 실행 후 `COMPLETED`/`RETRYING`) · `assertWithinAuthorizationValidity`(`409 REAUTHORIZATION_REQUIRED`) · `defaultDepositAction`. 고객 취소·수정 구현 시 재사용한다. Outbox payload의 `notify`(`DEPOSIT_VOIDED`/`DEPOSIT_CAPTURED`/`PAYMENT_EXPIRED_VOIDED`)로 PayPal 성공 후 결과 메일·텔레그램을 보낸다.
  - [x] **PayPal Sandbox 실검증 (종료):** 가승인·50% 부분 승인(`final_capture`)·Webhook 수신은 dev에서 확인 완료. 남아 있던 콘솔 [해제] Void(`WBJ-KPWHWS` 홀드)와 수동 환불(`/deposit/refund`) 확인은 운영이 Stripe 라 종료(사용자 결정 2026.12.17).
  - ~~`console` 후속 (`Idempotency-Key` 필수·`depositAction` UI)~~ — 해결(console #19).
  - **다음 세션 우선 구현 대상 (4단계 승인·예약금 처리 · 3단계 관리자 알림 · 4단계 고객 예약 관리 잔여 · 테스트 보강):**
    - ~~승인(Capture) 미연동~~ — 해결: 상태 변경 `depositAction`(생략 시 KST D-Day 기본값, `NO_SHOW`는 항상 `CAPTURE_100`)이 같은 트랜잭션에서 `PAYPAL_VOID`/`PAYPAL_CAPTURE`(`capture:{paymentId}`)를 기록하고 즉시 실행, 응답 `depositProcessing`. 승인 후 환불까지 통합 테스트로 검증.
    - ~~관리자 취소·노쇼 예약의 예약금 미해제~~ — 해결: 취소·노쇼 전환 시 `depositAction` 기본값이 항상 적용되어 `AUTHORIZED` 예약금이 남지 않는다(자동 Void 배치 대상 확장 불필요).
    - ~~관리자 작업 알림 누락~~ — 해결: 관리자 생성·수정·취소·노쇼·지점 이동이 `command-service.ts`에서 도메인 트랜잭션 안에서 고객 메일 + 지점/본사 텔레그램 Outbox를 생성한다(고객·PayPal 승인 흐름 포함 전 흐름 트랜잭셔널 아웃박스, 커밋 후 즉시 실행 — `transactional-outbox.int.test.ts`)(`admin-reservations.int.test.ts`에서 경로별 `outbox_jobs` 검증). 텔레그램 `예약 상세보기` 링크는 `{CONSOLE_ORIGIN}/reservations/<예약 UUID>`(console #14 딥링크 라우트).
    - `manage-service.ts`: 9인+ 고객 수정(`feat/manage-group-modify`)과 예약금 보유 고객 취소(`feat/manage-deposit-cancel` — KST 달력 일수 0%/50%/100%, 공용 `enqueueDepositAction`, `depositProcessing`) 모두 구현 완료. `501 NOT_IMPLEMENTED` 경로 없음.
    - ~~`booking` 관리 링크 직접 진입 `422 TURNSTILE_FAILED`·9인+ 재가승인 모달~~ — 해결(booking #11 · #15).
    - ~~테스트 보강~~ — 해결(api #43 · #49, 실스택 Live 스위트 booking #19 · console #29).
  - **테스트로 확인한 버그 — 모두 해결(`fix/test-found-bugs`, `it.fails`/`it.todo` → `it`):**
    - ~~DevGuard 텔레그램 운영 채널 오발송~~ — 해결: `TELEGRAM_CHAT_ID_TEST` 미설정 시 발송 스킵(`SKIPPED`), 원래 chat 폴백 제거. 원인: `TELEGRAM_CHAT_ID_TEST`가 비어 있으면 `DevGuardTelegramAdapter`가 원래 대상(지점·본사 운영 chat)으로 `[DEV]` 메시지를 보낸다(`src/adapters/telegram/telegram.adapter.ts:51` `this.testChatId || input.chatId`). 문서(infrastructure.md 비운영 가드레일, notification 정책 6절)는 미설정 시 발송 스킵 — `adapters.unit.test.ts`.
    - ~~PayPal 비 JSON 오류 응답~~ — 해결: `res.ok`를 먼저 확인해 HTTP 상태·4xx 영구 오류 유지. 원인: `PayPalPaymentAdapter.call()`이 `res.ok` 확인 전에 `JSON.parse`해서(`src/adapters/paypal/paypal.adapter.ts:66`) HTML/평문 오류 본문이면 `SyntaxError`가 난다. HTTP 상태와 4xx 영구 오류 → `DEAD` 규칙이 사라져 outbox가 8회 재시도한다 — `adapters.unit.test.ts`.
    - ~~Rate limit 문서 불일치 (reservation-api.md 11.2)~~ — 해결(PayPal authorize 15회/10분·관리자 300회/1분은 #44/#45에서 적용됨, 테스트 payload가 스키마 검증 400에 걸려 실패했던 것 — 수정). 원 기록: ~~OAuth start가 문서 30회/5분이 아닌 20회/15분~~ — 해결: 전용 버킷 `oauthStartIp` 30회/5분(콜백은 `adminAuthIp` 유지), `POST /public/reservations/:code/paypal/authorize` 15회/10분 미적용(`src/modules/payments/routes.ts:68`), `/api/v1/admin/*` 세션당 300회/1분 미적용 — `rate-limit.int.test.ts`.
    - ~~문서 공백~~ — 결정·반영: 멱등 실패 키는 재실행 허용으로 확정(reservation-api.md 1.5 문서화), `TELEGRAM_SEND` `DEAD`도 `[시스템]` 경보(경보는 outbox 밖 직접 발송·실패 삼킴이라 루프 없음), 자동 메일 `ko` 템플릿 구현(`reservations.locale = 'ko'`, 그 외 `en` 폴백), 메일 허용 목록은 PR #24 결정대로 두지 않음(`EMAIL_ALLOWLIST`·`EMAIL_WHITELIST_DOMAINS` 문서·`.env.example`·env 스키마에서 제거, `EMAIL_DRY_RUN`만). 원 기록: 멱등 요청 실패 시 동작(현재 `FAILED` 후 같은 키 재실행 허용) 미정의(reservation-api.md 1.5), `TELEGRAM_SEND` 작업 `DEAD` 시 `[시스템]` 경보 생략(문서는 예외 없음), 자동 메일 `ko` 로케일 미구현(notification 정책 4.1 — 현재 전부 `en` 폴백, `it.todo`), DevGuard 메일 허용 목록(`EMAIL_ALLOWLIST`) 문서 vs `EMAIL_DRY_RUN`만 검사하는 구현.
    - ~~Postgres 헬스체크 init 경합~~ — 해결: compose 3종 헬스체크 `pg_isready -h 127.0.0.1`(TCP), `ops/restore-db.sh`는 대기(`RESTORE_WAIT_SECONDS`, 기본 60초) 초과 시 종료 코드 1. 원 기록: `compose.{local,dev,prod}.yml`의 `pg_isready -U … -d …`는 소켓으로 검사하는데, 빈 볼륨 첫 기동 때 이미지 init 단계의 임시 서버(소켓 전용)에서도 성공한다. 그래서 init 재시작 직전에 `healthy`가 되어 `depends_on: service_healthy`·`pnpm db:up --wait` 직후의 첫 접속(마이그레이션 등)이 실패할 수 있다(`ops-host-scripts.int.test.ts`가 전체 테스트 부하에서 간헐 실패한 원인 — 테스트는 `-h 127.0.0.1` TCP 검사로 고침). → compose 헬스체크에 `-h 127.0.0.1` 추가 검토. 같은 이유로 `ops/restore-db.sh`는 대기 60초를 넘겨도 오류 없이 진행한다(대기 실패 시 명확한 오류 종료 검토).
  - **호스트 스크립트(6단계):** `ops/` 백업·복구 검증·호스트 점검 스크립트와 systemd 유닛 작성 완료. 배포는 `ops/`를 복사만 하며 타이머는 운영자가 서버에서 `sudo <배포 경로>/ops/install-systemd.sh --env prod|dev`로 직접 설치해야 동작한다(prod 는 설치 완료 — 2026.12.07부터 매일 R2 업로드 정상. dev VM 은 호스트 점검 타이머 설치(2026.12.18, `--env dev`)). 로컬 테스트는 Docker + `age` 필요(CI는 apt로 설치).
  - ~~사용자 승인 `PATCH` 호환 축소~~ — 해결(2026.12.05): `PATCH /admin/users/:id`의 `approvalStatus`는 비활성화·재활성화(`DISABLED`/`APPROVED`)만 허용(재활성화는 사유 필수, 역할·지점·`isSuperAdmin` 변경은 그대로 가능), 별칭 `GET /admin/analytics`와 레거시 응답 필드(`summary.depositAuthorizedUsd`, `byBranch[].count`·`pax`, `byCountry[].count`) 제거.
  - **레거시 이관(6단계):** `src/scripts/migrate-legacy.ts` + `compose.prod.yml` `migration` 서비스(프로필, `up`으로 시작 안 함) 작성 완료. 실제 `reservation` 시트 CSV 는 콘솔 마이그레이션 메뉴로 운영에 이관 완료(5회 2026.12.06~12.16, 재업로드 포함, 4,224건). 추가 이관 없음(사용자 결정 2026.12.18) — `Responses` 대조·그 외 시트 CLI 이관은 하지 않는다(CLI 코드는 data-model.md 8.4절 참고용으로 유지).
  - **prod `.env` 필수값 추가:** `APP_ENV=prod`는 `EMAIL_WEBHOOK_SECRET` 없이 부팅되지 않는다(Brevo 바운스 Webhook 시크릿 헤더 검증). dev 서버는 이미 설정되어 있다. `DEV_LOGIN_ENABLED`는 로컬 QA·E2E 전용이며 `dev`·`prod`에서 켜면 부팅 실패(README 7절).
  - ~~공휴일 동기화 보완 필요~~ — 해결: 원본에서 사라진 `API` 행은 `is_active = false`, 다시 나타나면 재활성화. 관리자가 `API` 행 `is_active`를 바꾸면 `public_holidays.admin_override = true`(마이그레이션 `0006`)로 이후 동기화가 유지한다. `resultCode !== "00"`이면 기존 행을 건드리지 않고 실패, 페이지네이션(`totalCount`) 처리. 동기화 응답 `{ syncedCount, deactivatedCount }`, 목록에 `adminOverride` 추가(`jobs.int.test.ts`).
  - **예약 상세 결제 작업 상태 · 텔레그램 실패 필터:** `GET /admin/reservations/:id`에 `depositJobs[]`(예약금 `PAYPAL_*` outbox 작업의 `jobType`·`status`(`DEAD` 포함)·`attempts`·`nextAttemptAt`·`lastError`, 최신순), `GET /admin/reservations`에 `telegramStatus` 콤마 다중 필터(행 `telegramStatus`와 같은 파생 규칙) 추가(`admin-reservations.int.test.ts`) — console #24 반영.
  - **월간 캘린더 유효 수용량:** `GET /admin/calendar?view=month`가 범위 내 모든 날짜 × 권한 지점을 반환하고(예약 없는 날 포함), `slotCapacity`를 `GET /admin/slots/effective`와 같은 공용 계산(`src/modules/slots/effective.ts` — 영업시간·공휴일·오버라이드·기본 슬롯)으로 채운다(`admin-ops-users-analytics.int.test.ts`: 오버라이드·휴무일·공휴일·예약 없는 날) — console #31 반영.
  - **`telegramStatus` 로그 없음 판정:** 로그가 없으면 `TELEGRAM_SEND` outbox 작업 유무로 판정 — 작업 없음 `SKIPPED`(채널 미설정은 정상), 작업 생성 1분 이내 `PENDING`, 이후 `FAILED`. 기존 구현은 1분 뒤 무조건 `SKIPPED`라 처리되지 않은 발송이 실패로 드러나지 않았다. 마이그레이션 `0007`(`idx_outbox_jobs_reservation`) 추가(`notifications.unit.test.ts`, `admin-reservations.int.test.ts`).
  - **알림 로그 오류 전문:** `email_logs`·`telegram_logs.error_message`와 `outbox_jobs.last_error`가 500자 절단 대신 제공사 응답 본문 전체(8KB 상한, `…[truncated N chars]`)를 저장한다. 예약 상세 `emailLogs[]`에 `providerMessageId` 추가, `emailLogs[]`·`telegramLogs[]` OpenAPI 스키마 명시 — console #24 반영.

---

## 단계 요약

| 단계 | 내용 | 레포 순서 |
|---|---|---|
| 0 | 뼈대 · 로컬 실행 · dev 서버 배포 경로 | api |
| 1 | 고객 예약 (예약금 없는 8인 이하) | api → booking |
| 2 | 관리자 로그인 · 예약 관리 | api → console |
| 3 | 알림 (Brevo 메일 · 텔레그램 · SSE) | api → console |
| 4 | 9인 이상 예약금 (PayPal · Stripe) | api → booking → console |
| 5 | 운영 기능 (설정 · 템플릿 · 통계 · 감사 로그 · 백업) | api → console |
| 6 | 데이터 이관 · 운영 배포 · 전환 | 전체 |

---

## 0. 뼈대 · 로컬 실행 · dev 서버 배포 경로

- [x] Fastify + TypeScript 프로젝트 생성(Node 22, pnpm, `.nvmrc`), 디렉터리 구조·모듈 경계 ([backend-architecture.md](../architecture/backend-architecture.md) 3절)
- [x] 환경변수 로딩·검증(Zod, 미설정 시 부팅 실패, `PAYPAL_ENV=live` 비운영 차단, prod 필수 시크릿) (2.3절)
- [x] `APP_ENV`별 Adapter DI 골격 — Port를 처음 쓰는 단계(1단계 Turnstile·Clock)에서 추가 (2.2절)
- [x] 공통 미들웨어: `DomainError`·표준 에러 Envelope, RequestContext, Pino PII 레닥션 (5.1·5.4절)
- [x] Drizzle 설정·DB 클라이언트·마이그레이션 실행기(`pnpm db:generate` / `db:migrate`), 지점·영업시간·공휴일·슬롯·텔레그램 채널 테이블 ([data-model.md](../architecture/data-model.md) 3.1절)
- [x] 나머지 테이블은 쓰는 단계에서 추가 — 예약·멱등성(1단계), 관리자·권한·세션·감사 로그(2단계, `telegram_channels.updated_by` FK 포함), 알림 로그·outbox(3단계), 결제·webhook(4단계), 메일 템플릿(3·5단계)
- [x] 시드: 지점 9개(레거시 `branch` 시트의 ID·한국어명·주소·지도 링크 유지)·운영시간·슬롯 기본값, 텔레그램 채널(`seed/telegram-channels.local.json`, 비어 있는 값만 채움) — `pnpm db:seed`
- [x] `compose.local.yml`(로컬 PostgreSQL, `127.0.0.1`만 개방, `pnpm db:up`), 로컬 실행·마이그레이션·시드 확인
- [x] `GET /health` ([reservation-api.md](../api/reservation-api.md) 3절) — 실제 DB 연결 확인, 앱 버전(`version`, `package.json` 단일 관리 — `AGENTS.md` "앱 버전") 응답
- [x] `@fastify/swagger`로 `openapi.json` 생성, `pnpm openapi:export` / `openapi:check` (backend-architecture 7.1절)
- [x] 테스트 골격: Vitest (단위·`app.inject()`)
- [x] Testcontainers PostgreSQL 통합 테스트 — 시드 멱등성·제약 조건·health (7.2절)
- [x] 인프라 커버리지 테스트 (공용 하네스 `src/test-support/harness.ts`, 빌드 제외) *(2026.12.05)*
  - `outbox.int.test.ts`: 백오프 1·2·4·8·16·32·60분, 8회 초과 `DEAD`, 4xx 즉시 `DEAD`, `DEAD` 시 `[배치] 알림 발송 작업 - 최종 실패`(`devChatId` 없으면 `ALERT` → `HQ` 폴백, 있으면 DEV·`[PROD]`), 점유(`locked_until` 120초) 만료 재처리, `SKIP LOCKED` 동시 처리, `request_key` 중복 방지
  - `idempotency.int.test.ts`: 재전송 응답 재반환, `IDEMPOTENCY_MISMATCH`(처리 중 포함), `IDEMPOTENCY_IN_PROGRESS`, 동시 중복 1회 실행, 실패 키 재실행, 24시간 만료 재사용, 스코프 분리
  - `rate-limit.int.test.ts`: 관리 토큰 30회/5분, 예약 세션당 60회/1분·IP당 120회/1분, 관리자 OAuth, 링크 재발송(이메일 기준·3분 쿨다운), 예약 조회(예약번호 기준) — `429 RATE_LIMITED` + `Retry-After`
  - `admin-access-matrix.int.test.ts`: 실제 라우트 목록(`app.swagger()`) 기준 표 — 전 관리자 상태 변경 라우트 CSRF(Origin/Referer) 거부, 미인증 `401`, 역할별 `403 FORBIDDEN`/통과(security-rbac 2.1), 미할당 지점 `403 FORBIDDEN_BRANCH`. **관리자 라우트 추가 시 이 파일의 `ROUTES`에 항목을 넣어야 테스트가 통과한다.**
  - `adapters.unit.test.ts`(PayPal·Brevo·Telegram·DevGuard, fetch mock), `templates.unit.test.ts`(자동 메일 10종 렌더링·HTML 이스케이프), `public-api-contract.int.test.ts`(공개 API 응답을 zod 스키마로 엄격 검증 + 에러 봉투)
  - 문서와 다른 동작은 `it.fails`로 고정했다(수정되면 테스트가 실패하므로 `it`으로 바꾼다). 목록은 "현재 상태"의 **테스트로 확인한 버그** 항목 참고.
  - 간헐 실패 대응: 전체 테스트 2개 동시 실행 부하에서 재현했다. Testcontainers 기반 테스트가 Vitest 기본 5초 제한을 넘겨 `vitest.config.ts` `testTimeout`을 30초로 올렸고, `ops-host-scripts.int.test.ts`는 TCP 헬스체크와 재시작 대기 확인·메모리 경보 비활성화로 고쳤다. 수정 후 2개 동시 실행은 통과했다. 남은 위험: 3개 이상 동시 실행처럼 Docker가 매우 바쁘면 기존 통합 테스트 일부(`notifications`·`payments`·`admin-ops`·`system/jobs`)의 `beforeAll` 개별 60초 제한에서 컨테이너 기동이 시간 초과될 수 있다(각 파일이 제한을 직접 지정해 전역 설정이 적용되지 않음).
- [x] `Dockerfile`(Node 22 alpine, 비루트 실행, HEALTHCHECK), `compose.dev.yml` / `compose.prod.yml`(리소스 제한·로그 로테이션), `deploy/caddy/Caddyfile.{dev,prod}` — 로컬에서 이미지로 migrate·seed·`/health` 확인(`docker compose -f compose.local.yml --profile app up --build`)
- [x] GitHub Actions 작성: `ci.yml`(PR: typecheck·test·openapi:check·docker build), `deploy.yml`(`dev`/`main` push: arm64 이미지 GHCR 푸시 → Tailscale OAuth client로 VM 접속 → compose·Caddyfile·`ops/` 동기화 → migrate → 롤아웃 → `/health` 실패 시 이전 태그로 롤백) ([infrastructure.md](../architecture/infrastructure.md) 7절)
- [x] 배포 사전 준비(setup-checklist 2절): Tailscale OAuth client(dev·prod 분리), 배포용 SSH 키(dev·prod 분리), GitHub Environments `dev`/`prod` 시크릿·변수, 배포 결과 텔레그램 알림(dev·prod 모두 테스트 채널) *(2026.12.04)*
- [x] 첫 dev 배포 수정: Postgres 헬스체크 대기(PR #5), `compose run`이 원격 스크립트 표준입력을 읽는 문제(PR #6)
- [x] dev 서버 `<배포 경로>/.env` 작성(`.env.example` 순서), 시드 실행(지점 9·영업시간 63·슬롯 522·채널 ID), `https://dev-api.<도메인>/health` 200 확인 *(2026.12.04)*
- [x] UptimeRobot dev `/health` Monitor 등록 (5분 간격, 이메일 알림, 웹 화면 오류로 API `newMonitor`로 등록) *(2026.12.04)* — prod는 첫 운영 배포 후

## 1. 고객 예약 (예약금 없는 8인 이하)

- [x] `GET /public/branches` (4.1절)
- [x] `POST /public/booking-session` — Turnstile 검증, `X-Booking-Session` 발급 (4.1.1절)
- [x] `GET /public/branches/:slug/availability` — 슬롯·정원·마감·공휴일 반영 (4.2절)
- [x] `POST /public/reservations` — Advisory Lock 동시성, 영문 이름 검증, 고객당 1건 제한 (4.3절)
- [x] 관리 링크 HMAC 토큰, `GET /public/manage/:token` (4.5절)
- [x] `PATCH /public/manage/:token` — 변경 마감·슬롯 재검증 (4.6절, 예약금 재승인은 4단계)
- [x] `POST /public/manage/:token/cancel` — `Idempotency-Key` (4.8절, 1.5절)
- [x] `POST /public/manage/resend-link`, `POST /public/manage/lookup` (4.9·4.10절)
- [x] 고객 조회·재발송 상태 제한(v0.12.0, 방문 시각 + 10분 = `isVisitDone`, 콘솔 `방문완료` 와 같은 규칙): 재발송은 방문 전 `CONFIRMED` 만(없으면 메일 없이 `404 RESERVATION_LOOKUP_FAILED`), 조회는 방문 전 `CONFIRMED`·`CANCELLED` 만 `200` — 방문이 지난 예약·`NO_SHOW`·`EXPIRED` 는 불일치와 같은 `404`, `PENDING_PAYMENT` 는 `409 RESERVATION_PAYMENT_INCOMPLETE`(`public-manage.int.test.ts` 상태별·+10분 경계·메일 미발송)
- [x] Rate Limiting (11절)
- [x] 예약 완료 응답의 `manageToken`(2026.12.15, v0.10.0 — 운영 반영 2026.12.15): `POST /public/reservations` 201(`CONFIRMED` 면 토큰, 결제 대기면 `null`)·`POST /public/reservations/:code/paypal/authorize` 200(PayPal·Stripe 가승인·카드 저장 확정)에 확인 메일 링크와 같은 관리 토큰을 실어 완료 화면 "내 예약 조회하기"가 `/r/:token` 을 바로 연다(booking 0.7.0 연동) — `public-create.int.test.ts`, `payments.int.test.ts`, `payment-providers.int.test.ts`
- [x] `openapi.json` 갱신 → booking 1단계 착수

## 2. 관리자 로그인 · 예약 관리

- [x] Google · Kakao OAuth(`state` 검증), 가입 승인 워크플로우, 세션 (5절)
- [x] RBAC: `ADMIN` / `MANAGER` / `VIEWER`, 지점 권한 (5.2절, [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md))
- [x] 예약 목록·검색·필터, 월·주·일 캘린더 (6절)
- [x] 예약 상세·수정(`PATCH`, `allowOverbooking` + `reason`), 관리자 예약 생성
- [x] 상태 변경(취소·노쇼 마킹·복구), 개인 읽음 상태(`reservation_reads`)
- [x] 전체 읽음 `POST /admin/reservations/read-all` — 본인 읽음만, 지점 범위(`branchIds` 선택)·직원 노출 상태만, `markedCount` 응답, `VIEWER` 허용(2.3 예외). 구현·테스트(`admin-reservations.int.test.ts` 다른 관리자 읽음 상태 불변, `admin-access-matrix.int.test.ts` 역할·지점 범위) 완료 — v0.15.0, console 0.17.0 과 함께 dev·prod 배포 2026.12.16
- [x] 취소 복구 `CANCELLED` → `CONFIRMED`(`ADMIN` 전용·`reason` 필수, 지점 이동 취소 `409 TRANSFERRED`, 슬롯 재검증 `BRANCH_CLOSED`/`SLOT_FULL`, `cancelled_at`·`cancel_reason` 초기화, 예약금 재가승인 없음, `BOOKING_CONFIRMED` 메일 + 텔레그램 `[취소 복구]`) — api #70, dev·prod 배포
- [x] 슈퍼 관리자 저장 플래그 `admin_users.is_super_admin`(마이그레이션 `0009_admin_users_super_admin`, 체크 `chk_admin_users_super_admin`) — `BOOTSTRAP_ADMIN_EMAIL` 로그인·`migrate.js` 자동 부여, `PATCH /admin/users/:id` `isSuperAdmin`(`403 FORBIDDEN_SUPER_ADMIN_ONLY`, `409 LAST_SUPER_ADMIN_PROTECTED`), 예약 상세 원본 알림 로그 슈퍼 관리자 전용 + `lastEmailSentAt`·`lastTelegramSentAt`·`branchTelegramChannelUnset` — api #70, dev·prod 배포
- [x] 본인 이름 변경 `PATCH /admin/auth/me`(`name` 1~50자, `USER_UPDATE`) — api #70, dev·prod 배포
- [x] 지점 이동(`POST /admin/reservations/:id/transfer`)
- [x] 예약 삭제 `DELETE /admin/reservations/:id`(v0.17.0, `ADMIN`, api #153 · 릴리스 #154, dev·운영 반영 2026.12.16) — 테스트 예약 영구 삭제로 목록·캘린더·통계에서 제외. 한 트랜잭션에서 결제 건·`outbox_jobs`·`email_logs`·`telegram_logs`·`reservation_reads` 삭제, 지점 이동 상대 예약의 연결만 해제. 가승인·저장 카드·`VOID_PENDING`·`CAPTURED`·`PARTIALLY_REFUNDED`·결제 진행 중 `CREATED` 는 `409 CONFLICT`(`reason`), 결제 작업 진행 중 `409 DEPOSIT_JOB_IN_PROGRESS`, `PENDING_PAYMENT`·`EXPIRED` 는 `404`. 감사 로그 `RESERVATION_DELETE`(PII 없음, 결제 증빙 포함), 기존 감사 로그 PII 마스킹, 메일·텔레그램 없음. 테스트 `delete-reservation.int.test.ts`·`admin-access-matrix.int.test.ts`
- [x] 개인정보 마스킹
- [x] 직원 화면 노출 범위: 한 번이라도 `CONFIRMED` 가 된 예약(`STAFF_VISIBLE_STATUSES` = `CONFIRMED`·`NO_SHOW`·`CANCELLED`)만 목록·검색·캘린더·중복 의심·Bell·반송 목록·통계에 노출, `PENDING_PAYMENT`·`EXPIRED`는 `status` 필터에서 무시하고 상세·수정·상태 변경·이동·읽음은 `404`, 관리자 취소는 `CONFIRMED`만. 캘린더 `bookedTeams`는 확정만, `GET /admin/slots/effective`는 임시 점유 계속 차감(reservation-api.md 6장) — 구현·테스트(`payments.int.test.ts`) 완료, api #64 · console #39 dev·prod 배포
- [x] 콘솔 `방문완료` 표시(v0.12.0, 표시 전용): 관리자 목록·상세·캘린더 칩·중복 그룹 응답에 `displayStatus`(`CONFIRMED`·`VISITED`·`NO_SHOW`·`CANCELLED`, `VISITED` = `CONFIRMED` 이고 `reserved_at + 10분 <= 지금`), 목록·캘린더 `status` 필터에 `VISITED` 추가 — `CONFIRMED` 는 방문 전 확정만, 둘 다 주면 DB `CONFIRMED` 전체. 10분은 노쇼 처리 시작과 같은 상수 `VISIT_DONE_AFTER_MS`. DB 상태·배치·예약금 흐름 변경 없음(`admin-reservations.int.test.ts` 경계 9분·11분, 캘린더 정확히 +10분)
- [x] 중복 의심 판정 수정: 방문 예정(오늘 KST 이후) `CONFIRMED` 끼리만, 마스킹 행·빈 이메일/전화 제외, `duplicatesOnly`·`duplicateCount`는 날짜 범위 무시 (레거시 이관 후 과거 재방문·빈 전화번호로 491건이 잡히던 문제, 로컬 기준 6건) — `admin-reservations.int.test.ts` ([reservation-api.md](../api/reservation-api.md) 6.4절)
- [x] `openapi.json` 갱신 → console 2단계 착수

## 3. 알림 (Brevo 메일 · 텔레그램 · SSE)

- [x] `outbox_jobs` 및 배치 스케줄러 리더 락 (backend-architecture 6절)
- [x] Brevo Adapter + `DevGuardEmailAdapter`, 예약 확정·변경·취소 메일 ([notification-and-template-policy.md](../policies/notification-and-template-policy.md))
- [x] 텔레그램 Adapter + `DevGuardTelegramAdapter`, `BRANCH`·`HQ`·`ALERT` 발송, `telegram_logs` (수동 재발송은 v0.10.1 에서 삭제 — 자동 발송만)
- [x] 텔레그램 알림 채널 재분류(v1.2.0, 사용자 결정 2026.12.18, api #180 · 릴리스 #182, dev·운영 반영 2026.12.18): 기술 경보(서버 시작·종료, 배치 실패, outbox `DEAD`, PG-DB 불일치, PayPal 가승인 만료, 운영 결제 테스트 이메일, 호스트 스크립트)는 DEV 방(`TELEGRAM_CHAT_ID_TEST`, `sendDevAlertTelegram`, `target_type = 'DEV'`, 운영은 `[PROD]` 접두어, 비어 있으면 시스템알림 폴백), 관리자 운영 알림(가입 승인 대기·리마인더· **가입 승인 완료/거절 신규**, 메일 반송, 지연 승인 자동 해제, 가승인 상태 이상)은 시스템알림(`ALERT`), 예약금 매입 거절·환불·저장 카드 가승인 재시도 중단은 지점 + 통합 예약알림 예약 메시지. 배치 실패 사유가 빈칸이 되지 않게 오류 코드·내부 오류로 대신(`safeErrorText`). 운영·dev 서버 .env 에 TELEGRAM_CHAT_ID_TEST(DEV 방) 이미 설정됨 — 사용자 확인 2026.12.18. 알림 제목 규칙 `[분류] 대상 - 상태`(`[예약]`·`[어드민]`·`[서버]`·`[배치]`·`[배포]`, 사용자 결정 2026.12.18 — 호스트 스크립트·배포 알림 포함)과 예약방 지점 표기(`shortBranchName`) 반영. 콘솔 채널 이름 "통합 예약알림"·"시스템알림" 은 콘솔 별도 변경
- [x] Brevo 바운스 Webhook (9절) — 배포 후 Brevo에 URL 등록 (setup-checklist)
- [x] SSE `GET /admin/events` (backend-architecture 5.5절)
- [x] 보안 보강: SSE 응답 CORS 헤더 유지, 로그아웃·계정 비활성·세션 폐기 시 스트림 종료, 세션당 동시 SSE 5개, `/api/v1/admin/*` 세션당 300회/분, Brevo Webhook 시크릿 검증(prod 필수), `Access-Control-Expose-Headers: Date`, 로컬 전용 dev-login (`security.int.test.ts`)
- [x] 관리자 생성·수정·상태 변경(취소·노쇼)·지점 이동 시 고객 메일 + 텔레그램 알림 연동 (notification-and-template-policy 2절)
- [x] 텔레그램 `예약 상세보기` 링크 예약 단위 딥링크(`{CONSOLE_ORIGIN}/reservations/<id>`)
- [x] `consoleLinkLine`(https → HTML 링크, http 로컬 → 복사 가능한 평문 URL, 그 외 생략) + 예약 연결 경보(`CAPTURE_DECLINED`·`PAYMENT_EXPIRED_VOIDED`·`DEPOSIT_REFUNDED`·`PG_DB_MISMATCH`·`EMAIL_BOUNCED`) 콘솔 예약 링크 — api #70, dev·prod 배포
- [x] 고객 메일 헤더 왕비집 로고 — booking 호스팅 `/brand/wangbijib-logo.png`, `TemplateContext.logoUrl`·`brandLogoUrl()`, 자동·수동 템플릿 공통 (notification-and-template-policy 4.4절 5)
- [x] 메일 언어 개념 제거(사용자 결정 2026.12.06) — 모든 메일은 정의된 내용 그대로, 영문 운영. 자동 메일 한국어 문구(`copyKo`)·`MailLocale`·`TemplateContext.locale` 삭제, `reservations.locale`·`mail_templates.locale` 컬럼 삭제(마이그레이션 `0008_drop_locale_columns`), 공개·관리자 생성 요청의 `locale`은 하위 호환으로 무시(strip, `400` 아님 — `public-api-contract.int.test.ts`, `transactional-outbox.int.test.ts`) (notification-and-template-policy 4.1절). 고객 메일 지점명은 영문만(자동 메일의 한글명 괄호 병기 제거). 직원 수동 템플릿은 작성한 그대로 발송 — `[[branch_name_ko]]`는 한글명 그대로 치환 — 텔레그램은 한글명 유지
- [x] 자동 메일 콘솔 편집·방문 전날 리마인더 — api #77 `dev` · #78 prod 배포(2026.12.07), 직원 템플릿 시드 dev·prod 실행 완료: 자동 메일 10종(`VISIT_REMINDER` 추가)을 DB 단일 소스 `mail_templates.system_code` 행으로 저장(마이그레이션 `0011_mail_template_system_code`, 초기 문구 `src/infra/db/seed-data/mail-templates.json` — 배포마다 `runMigrations` 가 없는 자동 메일 행만 넣고 수정본은 덮어쓰지 않음, 수정만·생성·삭제 없음), 모든 발송 경로 `renderSystemEmail(code, ctx, template)` (행 없으면 메일 건너뛰고 오류 로그), 블록 변수 `[[reservation_details]]`·`[[manage_button]]` (자동·수동 공통)·`[[deposit_notice]]` (자동 전용, `[[reservation_list]]` 는 이후 삭제), API `GET /admin/system-mail-templates` (`VIEWER`+)·`PUT /admin/system-mail-templates/:code` (`ADMIN`, 감사 `SYSTEM_MAIL_TEMPLATE_UPDATE`)·미리보기 `systemCode`, 수동 템플릿 `bodyHtml` 상한 100,000자, 매시 잡 `send-visit-reminders` (전날 10:00 KST부터, `reservations.reminder_sent_date` 선점), 레거시 템플릿은 `지점 변경 문의` 1개만 시드 스크립트(`node dist/scripts/seed.js`, 1회)로 추가 — 삭제 후 배포해도 되살아나지 않음 (`system-mail-templates.int.test.ts`, `templates.unit.test.ts`)
- [x] 자동 메일 켜기·끄기(2026.12.08): 자동 메일 행도 `is_active` 사용 — `PUT /admin/system-mail-templates/:code` 의 `isActive` (`ADMIN`), 꺼진 코드는 자동 발송을 건너뛰고 `VISIT_REMINDER` 잡은 선점 없이 종료, 직원이 직접 보내는 메일은 그대로 발송. `POST /admin/mail-templates` 도 `isActive` 를 받는다. 이관한 레거시 예약에도 리마인더가 나가므로 테스트 중에는 콘솔에서 끌 수 있다.
- [x] 방문 전날 리마인더 대상 축소(v0.16.1, api #150 · 릴리스 #151, dev·운영 반영 2026.12.16): 방문 전날(KST)에 잡은 예약(`created_at >= 오늘 00:00 KST`)과 방문 전날 방문일을 내일로 바꾼 예약(`activity_logs` `RESERVATION_UPDATE` 의 `changes_json.reservedDate`, 고객·직원·재가승인 변경 공통)은 `VISIT_REMINDER` 를 보내지 않음 — 확정·변경 메일을 막 받았으므로. 지점 이동은 새 예약이라 `created_at` 으로 걸러짐. `updated_at` 은 메모·읽음 등 다른 수정에도 바뀌어 쓰지 않음 (`system-mail-templates.int.test.ts`)
- [x] 이메일 오타 추천에서 다른 실제 국가 코드 도메인 제외(v0.16.2, booking 0.10.1 과 같은 규칙, api #152 · 릴리스 #154, dev·운영 반영 2026.12.16): 마지막 라벨만 다르고 둘 다 2글자면 입력 쪽 라벨을 `Intl.DisplayNames` 국가 목록으로 확인 — 실제 국가 코드(`yahoo.com.hk`·`yahoo.com.sg`·`yahoo.co.uk`)는 제안 없음, 없는 코드(`yahoo.com.tq`)는 `yahoo.com.tw` 제안 (`notifications.unit.test.ts`)
- [x] 관리자 수동 예약 생성 중복 차단 + 링크 재발송 1건화 — api #77 · console #49 `dev`, api #78 · console #50 prod 배포(2026.12.07): 관리자 수동 생성·전화번호 수정·취소 복구·이메일 교정, 고객 이메일 변경이 공용 `assertNoOtherActiveReservation` 으로 고객 잠금(이메일·전화) 안에서 다른 방문 예정 활성 예약(관리자 경로는 결제 대기 포함, 만료시키지 않음)을 검사해 `409 ACTIVE_RESERVATION_EXISTS`, 레거시 CSV 이관은 해당 행 거부 (`admin-reservations.int.test.ts`, `public-manage.int.test.ts`, `legacy-import.int.test.ts`). 렌더러 `data-if` 다중 변수(`a,b` — 모두 비었을 때만 숨김, `templates.unit.test.ts`). 콘솔 메일 편집기 placeholder를 Jodit 오버레이 대신 본문 CSS(`data-empty`)로 그려 테두리·불러온 내용과 겹치던 문제 수정. `MANAGE_LINK_RESEND` 는 고객의 예약 1건을 상세 표 + 관리 버튼으로 발송(제목 `Your Reservation Link ([[reservation_code]])`), 블록 변수 `[[reservation_list]]` 삭제
- [x] 변경 메일 상세 표 헤더(2026.12.15, v0.10.1, 마이그레이션 `0021_change_mail_details_header`·`0022_mail_drop_kst` — 운영 반영 2026.12.15): `BOOKING_MODIFIED` 의 예약 상세 표 첫 행에 `What changed` 와 같은 스타일의 `Updated reservation` 헤더 — 시드 본문 + 배포 본문 마이그레이션(첫 행이 `Reservation Code` 인 표만, 이미 있으면 건너뜀), `templates.unit.test.ts`. 고객 메일 `KST` 표기 제거(항목명 `Date & Time`, 푸터 `Korea time`, 가승인 기한 문장) — 시드 + `0022_mail_drop_kst`(배포 본문 문자열 치환). 텔레그램 수동 재발송 API(`POST /admin/reservations/:id/notify/telegram`) 삭제 — 자동 발송만, 콘솔 0.12.0 와 함께 배포. 예약 상세 `emailLogs` 를 모든 역할에 요약 필드로 공개(상세 필드·`telegramLogs` 는 슈퍼 관리자만, `transactional-outbox.int.test.ts`)
- [x] 변경 알림 전·후 비교(2026.12.15, v0.10.0, 마이그레이션 `0020_change_mail_summary` — 운영 반영 2026.12.15): `[변경]` 텔레그램(지점방·본사방)은 바뀐 줄만 `<s>이전</s> → 새 값` + 제목 아래 `- 변경 항목:` 줄(관리자 수정의 `변경 내역:` 줄 대체), 변경 메일 `BOOKING_MODIFIED` 는 새 변수 `[[change_summary]]`(바뀐 고객 노출 항목만 취소선 표) — `templates.unit.test.ts`, `notifications.unit.test.ts`, `admin-reservations.int.test.ts`. 콘솔 변수 칩 목록에 `change_summary`(계산 문단·본문 전용) 추가는 console 0.11.1
- [ ] 발신자 프로필 사진(BIMI) — SPF 추가·DMARC `p=quarantine; pct=100` 강화 완료(2026.12.18, Gmail `DMARC: PASS` 확인). 로고 `assets/public/brand/wangbijib-bimi.svg` 는 SVG 디자인 확정(사용자 결정 2026.12.18, 원본 구름 꼬리 포함), Gmail CMC/VMC 미룸. 서빙은 공용 브랜드 이미지 라우트 `GET /api/v1/assets/brand/:file`(기존 PNG 라우트를 대체, `.svg` → `image/svg+xml`, 1일 캐시, `app.test.ts`)로 api v1.1.0 에 추가 — dev·운영 반영 2026.12.18(릴리스 #179), `default._bimi` TXT `v=BIMI1; l=https://api.wangbijib-restaurant.com/api/v1/assets/brand/wangbijib-bimi.svg;` 는 사용자가 2026.12.18 등록. 2026.12.19 확인: DNS TXT 조회 값 일치, 운영·dev 로고 주소 `200 image/svg+xml`(운영 `max-age=86400`), 운영 응답 SVG 가 저장소 파일과 같음(SHA-1 일치). 남은 일: 받은편지함 로고 표시는 Gmail 유료 CMC/VMC 인증서가 있어야 해서 미룸(사용자 결정) (setup-checklist, 사용자 작업)

## 4. 단체 예약금 — 예약금 대상 인원 (PayPal · Stripe)

- [x] PayPal Adapter (Orders v2 `AUTHORIZE`), 10분 TTL ([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md))
- [x] `POST /public/reservations/:code/paypal/authorize` (4.4절)
- [x] 재승인 `authorize-additional` — 증원·날짜 연기, `MAX(새 예약금, 현재 가승인액)`, 기존 건 `VOID_PENDING` → `VOIDED` (4.7절)
- [x] 관리자 예약금 Void(`/deposit/void`), `details.reason` (6.7·6.9절)
- [x] 관리자 예약금 승인: `PAYPAL_CAPTURE` Outbox 생성 + 상태 변경 `depositAction` 연동 (노쇼·늦은 취소 위약금) — Sandbox 50% 부분 승인 확인(`WBJ-ETNSQ4`)
- [x] 관리자 예약금 환불 (Fake 어댑터로 승인 → 환불 검증) — Sandbox 수동 환불 확인은 사용자 작업
- [x] 환불 수수료 기록 (`feat/refund-fee`, `dev` 배포): PayPal 승인·환불 호출 `Prefer: return=representation`, 환불 응답·`PAYMENT.CAPTURE.REFUNDED`의 돌려받은 수수료 → `reservation_payments.refunded_fee`(마이그레이션 `0010`), 관리자 상세 `payments[].refundedFeeUsd`, 통계 순정산액 `net - (refunded - refunded_fee)` — 운영 실카드 소액 테스트로 실제 반환 수수료 확인 필요
- [x] 메일 날짜·시각 변수 영문 표기 (`feat/refund-fee`, `dev` 배포): `[[reservation_date]]` `Dec 3`(레거시 형식), `[[reservation_time]]` `6:30 PM` — 시스템 메일 `When` 줄·추가 예약 목록·템플릿 미리보기 공통, 저장·API는 `YYYY-MM-DD`·`HH:mm` 유지
- [x] 실카드 소액 테스트 오버라이드 `PAYMENT_TEST_EMAILS`·`PAYMENT_TEST_DEPOSIT_USD`(기본 `$2`, 9인+ 생성·홀드 재사용·증원 재가승인에 적용, 부팅 `WARN`) — `test-deposit.int.test.ts`(노쇼 `$2`·D-2 50% `$1`·증원 시 유지). 운영 검증 후 반드시 비움 ([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 2.1.1절)
- [x] 예약금 결과 알림 `DEPOSIT_VOIDED`/`DEPOSIT_CAPTURED`/`DEPOSIT_REFUNDED` 메일 + 텔레그램 `[예약금]`, 지연 승인 `PAYMENT_EXPIRED_VOIDED` + `[업무]`
- [x] 지점 이동 시 활성 가승인 행 새 예약으로 이전 + 대기 `INCREMENTAL` 만료, 관리자 일시 변경·이동 `409 REAUTHORIZATION_REQUIRED`
- [x] `deposit/void`·`capture`·`refund` `Idempotency-Key` 필수(`retry` 는 v0.11.0 에서 삭제), `ALREADY_PROCESSED`/`INVALID_DEPOSIT_STATE`, `paypal/authorize` 15회/10분 · `authorize-additional` 30회/5분 레이트 리밋
- [x] 9인+ 고객 수정(`INCREMENTAL`/재가승인) — `PAX_INCREASE`·`DATE_EXPIRY`·`BOTH`, D-2 이후 날짜 변경 `MODIFY_RESTRICTED_PENALTY_WINDOW`, 인원 축소 원예약금 유지, 확정 시 슬롯·버전·마감 재검증 및 실패 시 새 홀드 Void (`manage-deposit.int.test.ts`)
- [x] 취소 메일 예약금 안내 시점 변경(2026.12.08 결정 → 2026.12.15 구현, v0.9.1, 마이그레이션 `0019_cancel_mail_reason`): `BOOKING_CANCELLED` 에서 예약금 문단(`[[deposit_notice]]`)을 빼고, 취소와 함께 처리되는 0% `Void` 도 결제사(PayPal·Stripe) 성공 후 `DEPOSIT_VOIDED` 1통 발송(고객·관리자 취소 공통, 실패·재시도 중에는 미발송). 레거시 이관 예약(`NA`/`VOIDED`, 금액 > 0) 취소 메일의 "가승인 $0 해제" 문구도 함께 해소. 가승인 실패 자동 취소의 사유는 새 변수 `[[cancel_reason]]` 로 표시(배포된 본문은 마이그레이션이 `[[deposit_notice]]` 자리를 바꿈) — `templates.unit.test.ts`, `deposit-actions.int.test.ts`, `manage-deposit.int.test.ts`, `system-mail-templates.int.test.ts`
- [x] 텔레그램 발송 `fetch failed (ETIMEDOUT)` 수정(2026.12.15, v0.9.2): 2026.12.14부터 운영 두 채널 발송이 간헐 실패. 서버에서 `api.telegram.org` 까지 TCP 연결이 약 250ms 걸리는데 Node의 happy eyeballs 주소당 대기 기본값도 250ms라 연결이 무작위로 끊겼다(메일·Stripe는 무관, 로컬 재현 확인). 서버 시작 시 주소당 대기를 2.5초로 늘리고, 텔레그램 호출에 시도당 5초 제한과 연결 단계 실패 1회 즉시 재시도를 둔다(작업 1회 최대 약 11초) — `adapters.unit.test.ts`. 장애 기록·배포 후 확인 방법은 [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 3.1절
  - [x] Node 베이스 이미지 고정: `Dockerfile` `node:22-alpine` → `node:22.24.0-alpine3.25`, `.nvmrc`(CI `setup-node`) `22` → `22.24.0` — 올릴 때는 별도 PR로 릴리스 노트 확인([infrastructure.md](../architecture/infrastructure.md) 7.1절)
- [x] 예약금 보유 고객 취소(위약금 0% Void / 50% Partial Capture / 100% Full Capture, KST 경계·멱등성·마감·PayPal 실패 `RETRYING` 테스트) — `cancellationPreview`와 동일 계산, 예약금 결과는 결제사 처리 성공 후 `DEPOSIT_VOIDED`/`DEPOSIT_CAPTURED` 로 안내(2026.12.15부터 — 이전에는 `BOOKING_CANCELLED` 에 위약금 결과 포함)
- [x] 고객 작업 활동 로그(`actorType = GUEST`): 8인 이하 온라인 생성 · 고객 변경/이메일 수정 · 재가승인 확정 · 고객 취소 → 콘솔 예약 알림 피드 노출
- [x] 헤더 알림 숨김·전체 비우기(v0.13.0): `DELETE /admin/notifications/items/:id`·`POST .../items/clear`·`DELETE /admin/notifications/activity/:id`·`POST .../activity/clear` — 본인만(`notification_dismissals`, `admin_users.notification_items_cleared_at`·`activity_feed_cleared_at`, 마이그레이션 `0023_notification_dismissals`), 원본 데이터 유지, 목록·배지 모두 반영, 숨긴 뒤 새로 발생하면 다시 노출, 가입 승인 대기는 알림만 숨김 — `notification-dismiss.int.test.ts`
- [x] 공휴일 항상 일요일 영업시간(v0.21.0, 마이그레이션 `0025_branches_drop_holiday_sunday`, 2026.12.16): 지점별 `holidayUsesSundayHours` 옵션·`branches.holiday_uses_sunday_hours` 열 삭제, 활성 공휴일이면 전 지점 일요일 행으로 평가(`slots/policy.ts`·`reservations/policy.ts`·`slots/effective.ts`·`admin-reservations/command-service.ts`). 예외는 `slot_overrides`. `PATCH /admin/branches` 에 옛 필드가 와도 무시(`admin-ops.int.test.ts`), `slots/policy.test.ts`·`reservations/policy.test.ts`
- [x] 레거시 대기 Squarespace 결제 기록(v0.20.0, api #159 · 릴리스 #160, dev·운영 반영 2026.12.16): `POST /admin/reservations/:id/deposit/legacy-paid`(`ADMIN`, `amountUsd`) — 확정·`LEGACY_PENDING`·진행 중 결제/가승인 없음만, `legacy_squarespace` `CAPTURED` 건 추가·예약 `CAPTURED`·대기 중 결제 링크/리마인더 메일 취소, 감사 로그 `PAYMENT_LEGACY_PAID`. `legacy-pending-deposit.int.test.ts`(정상·리마인더/자동 취소/시스템 알림 제외·이후 `legacy-refunded`·`409`·`MANAGER` `403`), `admin-access-matrix`
- [x] 시스템 알림 예약금 미결제(v0.19.0, api #157 · 릴리스 #158, dev·운영 반영 2026.12.16): `GET /admin/notifications/items`·`counts` 에 `unpaidDeposits`(`deposit:<예약 ID>`) — `LEGACY_PENDING`·`AUTH_FAILED` 방문 예정 확정 예약, 자동 취소 잡 규칙(기한 전 + 레거시는 결제 링크 메일 작업 있음 + 재시도 중단 아님)이면 `기한 … · 미결제 시 자동 취소`, 아니면 `직원 연락 필요`. `pendingApprovalUsers` 는 승인 라우트와 같은 `hasRole(role, 'ADMIN')`. 콘솔 표기 `이슈 알림` → `시스템 알림`(console 0.21.0)
- [x] 예약 알림 읽음 = 예약 읽음(v0.18.0, api #155 · 릴리스 #156, dev·운영 반영 2026.12.16): `GET /admin/notifications/activity` 항목별 `isRead`(본인 `reservation_reads.read_at >= created_at`, 본인 변경·열 수 없는 항목은 읽음), `unreadCount` 별도 집계(숨김·비우기·지점 범위 적용, 21 상한 = `20+`), 지점 범위를 `limit` 전 SQL 로, `POST /admin/reservations/:id/read`·`read-all` 은 기존 행도 `read_at = NOW()`(DB 시계), `POST /admin/notifications/activity/seen` 삭제(`activity_feed_seen_at` 컬럼은 미사용으로 남김) — `activity-read-sync.int.test.ts`·`notification-dismiss.int.test.ts`
  - [x] 콘솔: 두 팝오버의 항목별 ✕ · `전체 비우기` (console 0.15.0)
- [x] 관리자 취소·노쇼 예약의 예약금 해제 (`depositAction` 기본값 적용)
- [x] 방문일 +2일 자동 Void 등 정기 배치 (backend-architecture 6.2절)
- [x] 정기 배치 9종 완비(`purge-abandoned-holds`·`send-visit-reminders` 추가 — 아래 결제 대기 홀드 항목, 방문 전날 리마인더): `cleanup-expired-sessions`(+만료 `idempotency_keys`), `purge-rejected-users`(7일 리마인더·30일 자동 거절·90일 마스킹 삭제), `anonymize-old-pii`(1년), `sync-public-holidays`(월 1회 자동), 만료 배치 `version + 1`·`INCREMENTAL` 만료 감사 로그, 리더 락 누수 수정(트랜잭션 범위 락), 배치 실패 `[시스템]` 경보, 관리자 가입 대기 `[업무]` 알림
- [x] 결제 대기 홀드 수명주기(api #65 · booking #31, dev·prod 배포): ① 생성 응답 `pendingToken`(HMAC) + 재제출 `resumePendingToken`으로 같은 홀드 재사용(같은 예약번호·주문·TTL, 날짜·시간·인원 변경 시 본인 홀드 제외 정원 재검사, 금액 변경 시 주문 교체 → 이전 주문 authorize `409 PAYMENT_ORDER_SUPERSEDED`), ② `POST /public/reservations/:code/release` 이탈 즉시 해제(멱등 `204`, 확정 `409 RESERVATION_ALREADY_CONFIRMED`, SSE `CANCELLED`, 15회/10분), ③ `purge-abandoned-holds` 배치(가승인 이력 없는 `EXPIRED` 30일 후 삭제, Pino 로그), ④ authorize 진행 중 해제·TTL 만료 경합 방어(조건부 확정, 0행이면 새 가승인 `PAYPAL_VOID` + `409 PAYMENT_TTL_EXPIRED`, `authorize-additional` 동일) — `pending-hold.int.test.ts` (api 4.3.1·4.3.2절)
- [x] PayPal Webhook + `webhook_events` 멱등성 (9절, 5.3절) — 배포 후 PayPal 앱에 URL 등록 (setup-checklist)
- [x] Webhook 이벤트 처리 확장: `AUTHORIZATION.CREATED`(TTL 경과 지연 승인 Void), `CAPTURE.COMPLETED`/`DENIED`/`REFUNDED`, `AUTHORIZATION.EXPIRED` 활성 가승인만 `deposit_status` 반영 (api 9.1절)
- [x] `paypal/authorize` 금액·통화 불일치 응답을 문서대로 `422 PAYMENT_AUTHORIZATION_FAILED`로 정정(기존 `400`), 동시 재가승인 `PATCH`의 대기 주문 유니크 충돌(`500`)을 예약 행 잠금으로 직렬화
- [x] QA 실스택 E2E 발견 수정: 관리자 예약 생성·수정 `guestName` 영문 규칙 적용(1장, 이름이 바뀌는 요청만 검증 — 기존 레거시 이름은 그대로 저장), 관리자 목록 `depositExpiresAt`이 항상 `null`이던 문제(활성 가승인 만료 시각 반환), 공휴일 즉시 동기화 외부 실패 `500` → `502 HOLIDAY_SYNC_FAILED`(7.4절, 요청 본문 `{ year }` 문서 정정)
- [x] 로컬 `FakePaymentAdapter` 주문·가승인·승인·환불 ID에 프로세스별 접두어 추가(`FAKE-ORDER-<run>-<seq>`) — API 재시작 후 첫 9인+ 예약이 `reservation_payments` 유니크 충돌로 `502 PAYMENT_PROVIDER_ERROR`가 되던 문제(QA 실스택 E2E에서 발견)
- [x] Outbox Split-brain 정합화: 재시도 작업은 PayPal 호출 전 `getAuthorization`/`getCapture`로 실제 상태 조회 후 DB만 수렴(`PAYMENT_RECONCILE`), 불일치는 `[시스템]` `PG_DB_MISMATCH` (결제 정책 6.4절)
  - [x] PayPal Sandbox 웹훅 구독·수신 확인 — dev `webhook_events`에 `PAYMENT.AUTHORIZATION.CREATED`·`PAYMENT.CAPTURE.COMPLETED` 수신(2026.12.05). `PAYMENT.CAPTURE.REFUNDED` 필드는 수동 환불 확인 때 함께 본다
- [x] 직원 생성 9인+ 예약금 결제 요청 + 상태 `DEPOSIT_PENDING` 이름 변경 + 지점 이동 결제 대기 이어받기(버그) — api v1.3.0 · console 1.1.0 · booking 1.0.2(api #183 · console #147 · booking #120, dev·운영 반영 2026.12.18, 결정 2026.12.18 · 기한·2시간 규칙은 같은 날 대표 결정으로 "방문 2일 전 00:00 / 전날 10:00 리마인더" 안을 대체). 정책: [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절, [reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 5.3.1절
  - [x] api(v1.3.0, api #183, dev·운영 반영 2026.12.18): 콘솔 9인 이상 생성·8인 이하 → 9인 이상 수정 시 예약 `CONFIRMED` + `DEPOSIT_PENDING`(금액 `calcDepositUsd`, 기한 `deposit_due_at` = 요청 + 1시간, 방문일 무관) + 결제 안내 메일(정확한 KST 기한), 리마인더 없음, 기한 지나면 `hold-saved-cards`(5분)가 자동 취소(`DEPOSIT_UNPAID`); 이메일 없음은 메일 없이 지점·본사 `⚠️ 예약금 미결제`(직원 연락 필요, 결제 링크 전달 안내) + 같은 자동 취소; 추가 결제가 생기는 변경(9인 이상 생성, 8인 이하→9인 이상, 고객의 구간 상승 19→20 등)은 방문 2시간 전부터 `422 DEPOSIT_REQUEST_TOO_LATE`(콘솔 생성·수정, 고객 `PATCH /public/manage/:token`); 상태값 `LEGACY_PENDING` → `DEPOSIT_PENDING` 마이그레이션 `0029_deposit_pending`(이관 행은 기한 방문 2일 전 00:00 KST 를 `deposit_due_at` 에 채우고 리마인더·자동 취소 규칙 그대로, 이관 구분은 비공개 메모 이관 표시); 템플릿 이름 "예약금 결제 요청"·본문 첫 문장 "thank you for your reservation"·굵은 안내 "by the payment deadline"(콘솔에서 고치지 않은 운영 행만 갱신, 코드값 `LEGACY_DEPOSIT_PENDING` 유지); 템플릿 꺼짐은 이메일 없음과 같게; 메일 키 요청마다(`legacy-deposit-pending:<id>:<기한 epoch>`); 결제 대기 중 인원 변경 시 금액 재계산·8인 이하면 `NA`; `legacy-paid` 는 이관 예약만; 콘솔 응답 `depositDueAt` 추가; OpenAPI 갱신 (`staff-deposit-request.int.test.ts`)
  - [x] api 버그(v1.3.0, api #183, dev·운영 반영 2026.12.18): 결제 대기 예약을 지점 이동하면 새 예약이 `NA` 가 되어 예약금·리마인더·자동 취소가 사라지던 문제 → 상태·금액·기한(`deposit_due_at`)을 이어받고 새 관리 링크로 결제 안내 메일 재발송. 가승인 실패(`AUTH_FAILED`) 예약도 같이 이어받음(거절 결제 행 이동, `DEPOSIT_AUTH_FAILED` 재발송)(`src/modules/admin-reservations/command-service.ts` transfer)
  - [x] console(1.1.0, console #147): 상태 이름 `레거시 대기` → `결제 대기`, 예약금 필터·배지·안내 문구, `depositDueAt` 표시, `DEPOSIT_REQUEST_TOO_LATE` 메시지 (console dev-checklist)
  - [x] booking(1.0.2, booking #120): 관리 화면 결제 대기(`DEPOSIT_PENDING`) "previous website" 문구 일반화, 기한(`depositRetryDeadline`) 시각 표시, `DEPOSIT_REQUEST_TOO_LATE` 안내 (booking dev-checklist)
- [ ] 예약금 구간표 콘솔 설정 (결정 2026.12.26 — 모든 구간을 콘솔에서 편집, 기본 구간표 5~8인 `$50`·9~19인 `$100` … 70~79인 `$700`, 인원 변경 규칙 같은 날 결정, 문서 먼저 반영: [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 2.1절·3.4.0절)
  - [ ] api: 마이그레이션 `0038_deposit_tiers` — `booking_policy.deposit_tiers`(JSONB `NOT NULL`, 기본 구간표, 기존 행은 기본값) 추가, `0037_small_group_deposit` 의 두 열·`CHECK` 삭제(0037·0038 모두 v1.13.0, 0037 열을 읽은 배포 버전 없음, [data-model.md](../architecture/data-model.md))
  - [ ] api: `calcDepositUsd` 가 현재 구간표로 계산(들어가는 구간의 금액, 없으면 `$0`, `DEPOSIT_MIN_PAX` 고정 9 대신 구간표, 빈 표면 아무도 대상 아님) — 공개 생성·홀드 재사용·가용성 `depositAmountUsd`·고객 증원 재가승인·직원 생성/증원 결제 대기·2시간 전 거부·`PAYMENT_TEST_EMAILS` 오버라이드(구간 금액 > 0 일 때만)·지점 이동이 모두 같은 기준을 쓰는지, 구간표 변경이 기존 예약에 소급하지 않는지(변경 전 6인 무료 예약 → 7인 증원 시 `$50` 결제), 구간 경계·빈 인원·빈 표·금액이 인원 순이 아닌 표 테스트. 레거시 이관은 이전 규칙 상수 유지
  - [ ] api: 인원 변경 규칙(3.4.0절) — 현재 구간표 기준, 증가는 새 금액이 더 클 때만 재가승인(고객 즉시·직원 결제 요청 1시간), 감소는 추가 결제 없음·낸 예약금 유지, 미납 청구는 증가 시 `MAX`·감소 시 `MIN`(구간 밖이면 `NA`), `CARD_SAVED` 예정 금액은 증가 시에만 올림, 2시간 전에는 예약금이 늘어나는 증가만 거부
  - [ ] api: `GET /public/booking-policy` 응답과 `PATCH /admin/booking-policy`(`ADMIN` 이상) 본문에 `depositTiers`(표 전체 교체, 0~20행·정수·`1 <= minPax <= maxPax <= 79`·`amountUsd` 1~10000·오름차순·겹침 없음, 위반 `400 VALIDATION_ERROR` `details.reason = "DEPOSIT_TIERS_INVALID"`(+`details.row`), 감사 로그 `BOOKING_POLICY_UPDATE` 에 `changes.depositTiers.before/after`, `SLOT_CHANGED`) — 새 관리자 조회 API 없음
  - [ ] api: `DEPOSIT_REQUEST_TOO_LATE` 등 "9인 이상" 고정 문구를 "예약금 대상 인원" 으로 일반화
  - [ ] console: `운영설정` 예약 정책 화면에 예약금 구간 표 편집(시작 인원·끝 인원·금액 행 추가·수정·삭제, `ADMIN` 이상 수정, `MANAGER` 읽기 전용, `VIEWER` 메뉴 숨김 — 설정 화면 `MANAGER` 이상, API 차단 아님), 9인 고정 표시·안내 문구 정리 (console dev-checklist)
  - [ ] booking: 인원별 예약금 기준 상수(`DEPOSIT_MIN_PAX`) 대신 `GET /public/booking-policy` 의 `depositTiers` 로 예상 안내, 최종 금액은 가용성 `depositAmountUsd`·생성 응답, 5~8인 결제 단계 안내 확인 (booking dev-checklist)

## 5. 운영 기능

- [x] 지점·운영시간·슬롯 오버라이드 API (7절)
- [x] 공휴일: 특일정보 API 동기화 배치·수동 동기화, 수동 공휴일 ([reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 4.1절)
- [x] 메일 템플릿·바운스·사용자 관리·감사 로그·통계 API (8절)
- [x] 사용자 관리 상태 머신: `POST /admin/users`, `/approve`, `/reject`(사유 5자+), `/reopen`, 승인 시 역할·지점 선택(미지정 시 `VIEWER`, `branchIds` 또는 `allBranches`), 미존재 지점 `400`, `409 INVALID_ACCOUNT_STATE`, 역할·지점 변경(`PATCH`) 시 세션 무효화·감사 로그 before→after, 마지막 `ADMIN` 행 잠금 보호, 감사 로그 `USER_CREATE`·`USER_APPROVE`·`USER_REJECT`·`USER_REOPEN`·`USER_DISABLE` (8.3절)
- [x] 통계 `GET /admin/analytics/overview`(구 `/admin/analytics` 별칭은 2026.12.05 제거): 노쇼율·취소율(예약율은 이후 제거 — 아래 통계 예약율 제거 항목), `groupBy` 추이, 366일 상한, `403 FORBIDDEN_BRANCH`, 레거시 결제 제외·순정산액 (8.5절)
- [x] `StripePaymentAdapter` 본체(`src/adapters/stripe/`, 2026.12.14): PaymentIntent 수동 승인 방식으로 주문·가승인 확인·해제·승인·환불·상태 조회, 웹훅 서명 검증 함수(`verifyStripeSignature`), 포트 `CreateOrderResult.clientSecret` 추가 (`stripe.adapter.unit.test.ts`)
- [x] 결제사 선택(2026.12.14): `payment_provider_settings`(마이그레이션 `0012`), `RoutingPaymentAdapter`(새 주문은 고른 결제사, 이후 호출은 ID 접두어), 콘솔 API `GET`/`PATCH /admin/payment-providers`(켤 때 연동 확인, 마지막 1곳 보호), `GET /public/payment-providers`, 예약 생성·재가승인 `paymentProvider` 와 `stripe` 응답, `POST /webhooks/stripe`(원문 서명 검증, 지연 가승인 해제·미확정 예약 확정·만료), 환경변수 `STRIPE_SECRET_KEY`·`STRIPE_WEBHOOK_SECRET` (`payment-providers.int.test.ts`)
- [x] 메일 로고를 api 가 제공(2026.12.14): `assets/public/brand/`, `GET /api/v1/assets/brand/wangbijib-logo.png`, 환경변수 `API_BASE_URL`(`/api/v1` 포함)(없으면 예약 사이트 사본) (`app.test.ts`, `templates.unit.test.ts`)
- [x] 환경변수 정리(2026.12.14): 코드 기본값 제거(필수 값 없으면 부팅 실패, `env.test.ts`), `API_PUBLIC_URL` → `API_BASE_URL`(`/api/v1` 포함) 복원, `.env.example` 그룹 제목·선택값 옵션 주석, 공개 문서·주석에서 서버 경로 제거
- [x] 메일 로고 단일화(2026.12.14): 발송·미리보기 모두 api 로고만 사용, 예약 사이트 사본으로 넘어가는 대체 로직 제거, `API_BASE_URL` 필수화 (`templates.unit.test.ts`, `env.test.ts`)
- [x] Stripe 카드 저장 후 방문 3일 전 가승인(2026.12.14, 마이그레이션 `0015_saved_card_deposit`): 방문일이 3일보다 멀면 SetupIntent 로 카드만 저장(`CARD_SAVED`), `hold-saved-cards` 배치(5분)가 방문 3일 전 12:00 KST 부터 저장 카드로 가승인, 거절 시 `AUTH_FAILED` + `DEPOSIT_AUTH_FAILED` 메일·텔레그램(예약 유지), 관리 화면 재결제(`DEPOSIT_RETRY`), 카드 저장 상태의 증원·날짜 변경은 결제 없이 반영, 지점 이동 시 저장 카드 이전, `setup_intent.succeeded` 웹훅 (`payment-providers.int.test.ts`, `stripe.adapter.unit.test.ts`)
- [x] 마스킹 카드 저장 + 저장 카드 삭제(2026.12.15, v0.9.0): `card_brand`·`card_last4`(마이그레이션 `0018`), 정산 끝난 저장 카드는 `hold-saved-cards` 배치가 Stripe 에서 삭제(`payment-providers.int.test.ts`) — #127, 운영 반영 2026.12.15
- [x] 결제 확인 경합 수정(2026.12.14, v0.8.2): 브라우저 `authorize` 와 결제사 웹훅이 겹쳐도 확정된 가승인을 해제하지 않음(`payment-providers.int.test.ts`). 아웃박스 오류 문구에 네트워크 원인(`fetch failed (ETIMEDOUT…)`) 포함
- [x] 예약 변경 직후 저장 카드 즉시 가승인 + 카드 거절은 402 만 인정(2026.12.14, v0.8.2): 권한 부족(403)·중복 요청(409)으로 고객이 `AUTH_FAILED`·자동 취소되지 않음
- [x] 카드 저장 예약 메일 안내(2026.12.14, 마이그레이션 `0017_mail_deposit_notice`): 확정·변경 메일 `[[deposit_notice]]`(가승인 일시·자동 취소 규칙, 카드 저장 예약만), 가승인 완료 메일 `DEPOSIT_HOLD_PLACED`, 자동 취소 메일의 취소 사유(2026.12.15부터 `[[cancel_reason]]`)
- [x] 가승인 실패 후 재결제 기한 자동 취소(2026.12.14, 마이그레이션 `0016_deposit_auth_failed_deadline` — 배포된 `DEPOSIT_AUTH_FAILED` 메일 본문에 기한 문구 반영): 방문 2일 전 00:00 KST 까지 가승인이 없으면 `hold-saved-cards` 가 예약 취소, 관리 상세 `depositRetryDeadline`
- [x] 예약 상세 `payments[].provider` 는 `ADMIN` 에게만 반환(2026.12.14)
- [x] 배치 스케줄러 직렬 실행(2026.12.14): 작업마다 잠금용 DB 연결을 하나 잡고 일하는 데 하나를 더 쓰므로, 연결 수(10)만큼의 작업이 기동 시 동시에 시작하면 서로 기다려 API 가 멈춘다 — 한 번에 하나씩 실행하도록 변경(`scheduler.ts`). 배치 실패 경보는 원인(`cause`)을 SQL 본문보다 앞에 표시
- [x] Stripe 실제 연동 검증(구현 완료, 2026.12.14 운영에서 켬): 운영 실카드로 확인 완료(2026.12.14) — 카드 저장(방문 3일보다 먼 예약), 날짜 변경, 배치의 저장 카드 자동 가승인, 가승인 완료 메일, 즉시 가승인(방문 2일 전 예약), 고객 취소 50% 부분 승인($1 승인 · $1 해제). 환불·3-D Secure 카드·노쇼 전액 승인도 확인(사용자 확인 2026.12.17). Stripe 대시보드에서 직접 한 승인·환불의 웹훅 반영은 별도 기록 없음
- [x] 문서 점검에서 나온 코드 문제 수정(2026.12.14): 기본 슬롯 저장 시 유지되는 시각의 날짜 오버라이드 보존 + 중복 시각 `400`, PayPal `422` 결제수단 거절 → `CAPTURE_DECLINED`, `prod` 필수 시크릿에 `PAYPAL_CLIENT_ID`·`PAYPAL_CLIENT_SECRET` 추가, 메일 템플릿 HTML 정리를 허용 목록(`sanitize-html`)으로 교체, 1년 비식별화에 고객 수행 로그의 `actor_email`·`actor_name`·`ip` 포함
- [x] 예약금 승인 거절을 500이 아닌 `422 PAYMENT_AUTHORIZATION_FAILED` 로 응답(2026.12.14): 결제사가 승인되지 않은 주문이라고 답한 경우(카드 미입력·거절) (`payments.int.test.ts`)
- [x] 예약 사이트 표시 옵션(2026.12.14): `site_settings`(마이그레이션 `0013`), `GET /public/site-settings`, `PATCH /admin/site-settings`(`ADMIN`), 활동 로그 (`payment-providers.int.test.ts`, 권한 매트릭스)
- [x] 결제사 한 번에 한 곳(2026.12.14): 켜면 다른 결제사는 같은 트랜잭션에서 꺼짐(감사 로그 2건), 켜진 한 곳은 끌 수 없음, 마이그레이션 `0014`(둘 다 켜진 환경은 PayPal 유지) (`payment-providers.int.test.ts`)
- [x] 해외 카드 결제 통계 임시 연결 `GET /admin/analytics/card-payments`: 외부(Apps Script) 페이지 주소 + 삽입 가능 여부(`available`) 확인 — 직접 구현 시 삭제 (`external-report.unit.test.ts`)
- [x] 활동 로그 필터(`actorId`·`targetType`·`targetId`·`status`·`search`·`dateFrom`·`dateTo`) 및 응답 `actorId`·`ip`·`changesJson` (8.4절), 감사 `action` 이름 정본(4.4절) 정렬, 모든 HTTP 요청 감사 로그에 `ip` 자동 기록
- [x] `POST /admin/branches`, `GET /admin/slots/effective`, `GET /admin/emails/bounced` (7·8.2절)
- [x] 텔레그램 채널 설정 API(`ADMIN`)
- [x] 예약 사이트 지점 노출 순서 저장 `PUT /admin/branches/order`(v0.25.0, `ADMIN`, 2026.12.17): 전 지점 ID 를 새 순서대로 받아 한 트랜잭션에서 `displayOrder` 1부터 다시 매김, 감사 로그 `BRANCH_REORDER`, 누락·중복·없는 ID `400 BRANCH_LIST_MISMATCH`. `POST`·`PATCH /admin/branches` 의 `displayOrder` 제거, 신규 지점은 맨 뒤 (`admin-ops-users-analytics.int.test.ts`, 권한 매트릭스)
- [x] 예약 가능 기간 상한 30 + PayPal 21일 안전 장치 + Stripe 만료 사유(v0.26.0, 2026.12.17, 마이그레이션 `0027_branches_max_advance_days_30`): `chk_branches_max_advance_days` 1..30·Zod `max(30)`. `PAYPAL_MAX_ADVANCE_DAYS = 21`(`payments/providers.ts`) — 21일 초과 지점이 있으면 PayPal 켜기 `409 CONFLICT`(`details.reason = "PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED"`, `details.branches` = `{ id, slug, nameKo, maxAdvanceDays }`), PayPal 사용 중 `PATCH /admin/branches/:id` 21 초과는 `400 VALIDATION_ERROR`(같은 `reason`, PayPal 설정 행 `FOR SHARE` 로 켜기와 직렬화). Stripe `payment_intent.canceled`·`getAuthorization` 은 `automatic`·`expired` 둘 다 `EXPIRED` (`payment-providers.int.test.ts`, `stripe.adapter.unit.test.ts`)
- [x] 예약 정책 전 지점 공통화 + PayPal 21일 밖 새 가승인 차단 + 로컬 서버 시작·종료 알림 끔(v0.26.0, 2026.12.17, 마이그레이션 `0028_booking_policy`): `booking_policy` 1행(`id boolean` PK `CHECK (id)`, 네 값 `CHECK` 0..720 / 0..43200 / 0..43200 / 1..30)을 기존 지점 값 중 가장 엄격한 값으로 채움. `branches` 의 네 열은 롤백 안전을 위해 남김(앱은 읽지 않음, Drizzle 스키마 deprecated 주석). `admin-ops/booking-policy.ts` `getBookingPolicy`·`updateBookingPolicy`(PayPal 행 `FOR SHARE` → 정책 행 `FOR UPDATE`, PayPal 켜짐 + 21 초과 `400`, 바뀐 필드만 `BOOKING_POLICY_UPDATE`, 전 지점 `SLOT_CHANGED`). `GET /public/booking-policy`, `PATCH /admin/booking-policy`(`ADMIN`). PayPal 켜기 검사는 정책 값으로(`409`, `details.branches` 삭제). 슬롯·예약 생성·관리 페이지(조회·변경·취소)·추가 가승인 확정은 정책 값을 지점에 합쳐 사용. 고객 변경: 날짜를 안 바꾸면 예약 가능 기간 범위를 기존 방문일까지 넓혀 허용, PayPal 켜짐 + (새) 방문일 21일 초과 + 새 가승인 필요 → `409 DEPOSIT_CHANGE_CONTACT_STORE`(범위 검사 뒤라 범위 밖 날짜 이동은 `DATE_OUT_OF_RANGE`). 슬롯 조회에 선택 헤더 `X-Manage-Token`: 유효한 관리 토큰 + 그 예약(`CONFIRMED`, 같은 지점)의 방문일이면 예약 가능 기간 범위를 그 날까지 넓힘. `GET /public/booking-policy` Rate Limit `publicBookingPolicyIp`(120/분). `registerLifecycleAlerts` 는 `APP_ENV=local` 이면 등록하지 않음 (`payment-providers.int.test.ts`, `manage-deposit.int.test.ts`, `admin-access-matrix.int.test.ts`, `lifecycle-alert.unit.test.ts`)
- [x] 후속 2개 릴리스 ( **① 완료** — api 1.4.0 이 Drizzle 스키마에서 제거, **② 완료** — api 1.4.1 `0032` DROP): branches 의 미사용 4개 컬럼 제거 — `booking_cutoff_hours`·`modify_cutoff_minutes`·`cancel_cutoff_minutes`·`max_advance_days` 와 `chk_branches_*` 4개 `CHECK`(0.26.0 운영 안정화 확인 후. 롤백 안전을 위해 두 릴리스로 나눔: ① 다음 릴리스는 Drizzle 스키마에서만 네 열·`CHECK` 를 지우고 DROP 마이그레이션은 만들지 않음(`drizzle-kit generate` 가 만든 DROP 은 손으로 빼거나 생성하지 않음, 0.26.0 은 지점 행 전체를 조회하므로 롤백된 0.26.0 이 깨지지 않게) ② 그 다음 릴리스에서 DROP 마이그레이션) — 다음 작업 묶음에서 진행(사용자 결정 2026.12.18)
- [x] 결제사 공통 이름 + DB 스키마 정리 **릴리스 1** — api 1.4.0 (api #186 · console #150 · booking #123, dev·운영 반영 2026.12.18, 오너 결정 2026.12.18 "나눠서 해." = 점검 시간 없는 두 번의 릴리스, 마이그레이션 `0030_provider_neutral_names`, 결정 2026.12.18 — [data-model.md](../architecture/data-model.md) 10절): `reservation_payments.provider_fee` 추가·`paypal_fee` 복사(1.4.0 은 `provider_fee` 만 읽고 씀, `paypal_fee` 는 Drizzle 스키마에서 빠짐), 예약금 작업 `PAYMENT_VOID`·`PAYMENT_CAPTURE`·`PAYMENT_REFUND`(저장은 아직 옛 `PAYPAL_*` — `paymentJobDbType`, 처리기는 두 이름 모두 실행, 모르는 유형은 `DONE` 대신 영구 오류), 자동 메일 코드 `DEPOSIT_REQUESTED`(DB 행은 옛 `LEGACY_DEPOSIT_PENDING` 그대로, 조회·저장·시드가 두 코드 인식), 직원 요청 메일 키 `deposit-request:<id>:<기한 ms>`(취소는 새·옛 접두사 모두), DEV 알림 `PAYMENT_AUTH_EXPIRED`, Rate Limit 키 `pub:payment:authorize:ip`, 코드 `createPaymentOutboxHandler`·`paymentJobHandler`·포트 `providerFeeUsd`. 관리자 예약 상세 응답 `payments[].providerFeeUsd`(+ deprecated `paypalFeeUsd`)·`depositJobs[].paymentJobType`(+ deprecated `jobType`), `409 DEPOSIT_JOB_IN_PROGRESS` `details.jobType` 은 `PAYMENT_*`. `branches` 미사용 네 열·`CHECK` 와 `admin_users.activity_feed_seen_at` 은 Drizzle 스키마에서만 제거. 값 목록 `CHECK` 11개(`NOT VALID` 만 — 운영 옛 값으로 배포가 막히지 않게, 기존 행 검사는 릴리스 2)·`idx_reservation_reads_reservation`. 고객 결제 승인 경로 `/public/reservations/:code/payment/authorize`·`/public/manage/:token/payment/authorize-additional` 추가, 옛 `/paypal/…` 는 같은 처리기·Rate Limit·멱등 범위의 deprecated 별칭(OpenAPI `deprecated`). 테스트: `deposit-dead-rerun.int.test.ts`(옛·새 작업 이름 실행, 모르는 유형 오류, 수수료 두 필드), `staff-deposit-request.int.test.ts`(옛 코드 행으로 1회 발송·시드 중복 없음·목록 새 코드, 옛 접두사 대기 메일 취소), `payments.int.test.ts`·`manage-deposit.int.test.ts`(새 경로로 승인, 옛 별칭도 동작·같은 멱등 키는 재실행 없이 같은 응답). 로컬 DB 사본에서 `0030` 2회 실행 확인 — dev 반영 전
- [x] 릴리스 1 — 콘솔 전환(console 1.2.0, console #150, 같은 날 api 1.4.0 과 병렬 dev → main): `payments[].providerFeeUsd`·`depositJobs[].paymentJobType`(`PAYMENT_*`) 사용, API 타입 재생성 — console 레포
- [x] 릴리스 1 — 예약 사이트 전환(booking 1.0.3, booking #123, 같은 날 병렬): 결제 승인 호출을 `/payment/authorize`·`/payment/authorize-additional` 로 변경, API 타입 재생성 — booking 레포
- [x] 공용 메일 서명 + `[[signature]]` (api 1.4.0, 릴리스 1, api #186, dev·운영 반영 2026.12.18, 마이그레이션 `0031_mail_signature`, 오너 요청 2026.12.18): `mail_signature` 1행, `GET /admin/mail-signature`(`VIEWER`)·`PUT`(`ADMIN`, `sanitizeTemplateHtml`, 감사 로그 `MAIL_SIGNATURE_UPDATE`), `signatureFor` 가 자동 메일 로드(`loadSystemTemplate`)·수동 발송·미리보기에서 서명 HTML 을 `[[signature]]` 값으로 그대로 넣음(v1.4.2(api #192, dev·운영 반영 2026.12.18) 부터 서명 안 변수·`data-if` 처리 안 함, api 자산 상대 `src` → `API_BASE_URL` 절대 주소), 자동 메일 `variables[]` 에 `signature`. 서명 로고 Gmail `mail-sig` → `assets/public/brand/wangbijib-signature-logo.jpg`. 마이그레이션: 저장된 템플릿의 서명 표만 `[[signature]]` 로(본문 유지·재실행 안전·중첩/경계 불명은 건너뜀+`NOTICE`), 서명 초기값은 서명을 고친 템플릿 1개면 그 서명 아니면 시드. 시드 JSON 의 `지점 변경 문의` 도 `[[signature]]` (`mail-signature.int.test.ts`)
- [x] 콘솔(console 1.2.0, console #150): `시스템 설정 → 서명 관리` 페이지(`GET`/`PUT /admin/mail-signature`, 저장은 `ADMIN`)와 템플릿 편집기의 `[[signature]]` 변수 칩 — console 레포
- [x] 릴리스 2 — api 1.4.1 (api #189, dev·운영 반영 2026.12.18, 마이그레이션 `0032_provider_neutral_contract`, data-model.md 10절): 운영·dev `CHECK` 열별 값 집계(읽기 전용, 개인정보 없음) 확인 결과 목록 밖 값 없음 → `provider_fee` 재복사·`paypal_fee` DROP, `branches` 네 열·`CHECK`·`activity_feed_seen_at` DROP, 남은 `PAYPAL_*` 작업·옛 직원 요청 키·`LEGACY_DEPOSIT_PENDING`(메일 행·`email_logs`)·`PAYPAL_AUTH_EXPIRED` UPDATE, `chk_outbox_jobs_job_type` 를 `PAYMENT_*` 만으로 좁힘, `CHECK` 11개 `VALIDATE`(재실행 안전). 코드: `PAYMENT_*` 로 저장, 옛 이름 허용(`LEGACY_PAYMENT_JOB_TYPES`·`RENAMED_SYSTEM_CODES`)·deprecated 응답 필드(`paypalFeeUsd`·`jobType`)·옛 경로 `/paypal/…` 제거. 받아들인 위험: 릴리스 2 직후 롤백은 `chk_outbox_jobs_job_type` 수동 완화 필요(1.4.0 이 `PAYPAL_*` 로 씀). 콘솔·예약 사이트 `schema.d.ts` 는 다음 PR 의 api:check 에서 차이가 나므로 재생성(런타임 영향 없음). 테스트 `migrations.0032.int.test.ts`
- [x] 콘솔 홈 화면 앱 웹 푸시 + 앱 아이콘 배지 (api 1.5.0, 오너 요청 2026.12.19, 마이그레이션 `0033_push_subscriptions`, reservation-api.md 6.14절): `push_subscriptions`(endpoint PK, 로그인 세션 FK CASCADE, `notified_until`), `GET /admin/push/config`·`PUT`/`DELETE /admin/push/subscription`(`VIEWER`, 푸시 서비스 호스트만 허용), SSE 이벤트 1.5초 모음 후 활성 세션 구독마다 헤더 알림 중 `notified_until` 이후 새 항목이면 `web-push` 발송(제목·요약·`/reservations/<id>`·배지 합계), `404`/`410` 구독 삭제, 실패는 경고 로그만. VAPID 키 3개 없으면 꺼짐. 테스트 `push.int.test.ts`(구독 저장·이동·본인만 삭제·호스트 제한, 발송 1회·로그아웃 후 없음, 410 삭제·500 유지, 이벤트 debounce, 키 없으면 꺼짐) — dev·운영 반영 2026.12.19
- [x] 웹 푸시 글을 텔레그램 예약 알림과 같게 (api 1.6.2, 오너 요청 2026.12.19, reservation-api.md 6.14절): 제목 `{이모지} [{지점 짧은 이름}] {제목}`, 본문 예약번호·방문일·이름·인원 줄. 테스트 `push.int.test.ts`(신규·변경·취소·지점 이동·노쇼·취소 복구 제목, 본문 줄)
- [x] 지점 이동 알림을 취소·신규로 (api 1.6.3, 오너 결정 2026.12.19 "웹앱 내 알림 / 앱푸쉬 노티 둘 다"): 예약 알림 피드 `changeType` 원래 예약 `CANCELLED`·새 예약 `CREATED`(예전 둘 다 `UPDATED`), 웹 푸시 제목 `🔴 예약 취소`/`🟢 신규 예약` + 지점 채널 줄(`사유: …으로 이동`/`…에서 이동`), 역할 구분 없음. 테스트 `push.int.test.ts`·`admin-reservations.int.test.ts`
- [ ] dev·prod 서버 `.env` VAPID 키 등록(사용자) 후 실기기(iPhone 홈 화면 앱·Android Chrome) 푸시·배지 확인
- [x] 슈퍼 관리자 테스트 모드 (api 1.6.0, 오너 요청 2026.12.19 "슈퍼어드민인 경우에, 테스트모드 활성화하기 해서 자기 권한을 가짜로 뷰어/지점매니저/어드민/슈퍼어드민 지정해서 볼수있게 해줘", 마이그레이션 `0034_test_mode`, security-rbac-and-privacy-policy.md 1.3절, reservation-api.md 5절): `admin_sessions.test_role`·`test_branch_ids`, `PUT`/`DELETE /admin/auth/test-mode`(실제 슈퍼 관리자만, 어떤 테스트 역할에서도 끄기 가능), 세션 로더 한 곳에서 역할·슈퍼 관리자·지점 대체(계정이 슈퍼 관리자가 아니면 무시), `me` 에 `testRole`·`realRole`·`realIsSuperAdmin`, 감사 로그 실제 계정·`AUTH_TEST_MODE`. 테스트 `test-mode.int.test.ts`(비 슈퍼 관리자 거부, `VIEWER` 쓰기 403·해제 가능, `MANAGER` 지점 제한·감사 행위자, 세션 단위·로그아웃, 슈퍼 관리자 아니면 무시) + RBAC 매트릭스 — 운영 반영 2026.12.19
- [x] 테스트 모드를 일반 관리자에게도 (api 1.11.0, 오너 요청 2026.12.24 "테스트모드 슈퍼관리자 말고 일반 관리자 (어드민) 도 사용할수있게하자. 뷰어랑 지점관리자만 안보이게 하고.", security-rbac-and-privacy-policy.md 1.3절, reservation-api.md 5절): `PUT`/`DELETE /admin/auth/test-mode` 를 실제 `ADMIN` 에게 허용(실제 `MANAGER`·`VIEWER` 는 `403 FORBIDDEN`), 일반 `ADMIN` 의 `SUPER_ADMIN` 선택은 `403 FORBIDDEN_SUPER_ADMIN_ONLY`, 세션 로더는 실제 `ADMIN` 일 때만 테스트 값 적용·저장된 `SUPER_ADMIN` 은 실제 슈퍼 관리자만, `me` 의 `realIsSuperAdmin` 은 실제 값. 테스트 `test-mode.int.test.ts`(실제 `MANAGER`·`VIEWER` 거부, 일반 `ADMIN` 사용·`SUPER_ADMIN` 거부·슈퍼 관리자 전용 API `403`, 슈퍼 관리자 `SUPER_ADMIN` 유지, 저장값 무시) + RBAC 매트릭스
- [x] 지점 변경 문의 중 표시 (api 1.7.0, 오너 결정 2026.12.23 "전부 제안한대로 수정해봐. 기존 데이터도 마이그레이션 할 수 있으면 하고.", 마이그레이션 `0035_transfer_requested_at`, reservation-api.md 6.6.2·6.12절): 예약 상태를 늘리지 않고 `reservations.transfer_requested_at` — `requiresAltBranch` 템플릿 발송 성공 시 `CONFIRMED` 예약에 설정(SSE `RESERVATION_CHANGED`, `version` 그대로), 관리자 상태 변경(취소·노쇼)·지점 이동(원래 예약)·고객 취소·예약금 미결제 자동 취소에서 `NULL`, `DELETE /admin/reservations/:id/transfer-request`(`MANAGER`, 멱등, 감사 로그 `RESERVATION_TRANSFER_REQUEST_CLEAR`), 목록 `transferRequested=true`(`CONFIRMED` 만)·목록/상세/캘린더 `transferRequestedAt`(`CONFIRMED` 아니면 `null`), 마이그레이션이 방문 예정 `CONFIRMED` 예약에 기존 발송 기록으로 채움 (`transfer-request.int.test.ts`, `admin-access-matrix.int.test.ts`)
- [x] 콘솔: `변경 문의 중` 배지·필터 칩·해제 버튼 — console 1.8.0 (브랜치 `feat/transfer-request-and-slot-ui`)
- [x] 통계 `해외 카드 결제` 임시 페이지 주소 교체 (api 1.7.1, `CARD_PAYMENT_REPORT_URL`, 예전 배포는 Apps Script 오류 페이지)
- [x] 지점 변경 문의 메일의 대체 지점 기록 (api 1.8.0, 2026.12.23 오너 결정): `email_logs.alt_branch_id`(`0036_email_log_alt_branch`), 예약 상세 `emailLogs[].altBranchId`, 감사 로그 `alt=`, 이전 발송분 1회 백필 `node dist/scripts/backfill-email-alt-branch.js --apply`(Brevo 본문, dev·prod 실행은 배포 후) (`transfer-request.int.test.ts`, `transactional-outbox.int.test.ts`, `backfill-email-alt-branch.unit.test.ts`)
- [x] 통계 국가별 취소율·유효 예약율 (api 1.9.0, 2026.12.24 오너 요청): `GET /admin/analytics/overview` `byCountry[]` 에 `cancelledCount`·`cancelRate`(취소 / 이 나라 예약), `visitedCount`·`visitedRate`(방문 완료 = 도래한 `CONFIRMED` / 이 나라 예약), 분모 0이면 `null` (`admin-ops-users-analytics.int.test.ts`) — 콘솔 국가별 표 `취소율`·`유효 예약율` 열
- [x] 지점 변경 문의 중 표시에 안내한 지점 이름 (api 1.14.0, 2026.12.29 오너 요청): 목록·상세·중복 그룹·캘린더 응답 `transferRequestedBranchNameKo`(문의 메일의 `email_logs.alt_branch_id`, 마이그레이션 없음) (`transfer-request.int.test.ts`) — 콘솔 1.17.0 배지

## 6. 데이터 이관 · 운영 배포 · 전환

- [x] 호스트 스크립트: `ops/backup-db.sh`, `ops/restore-db.sh`, `ops/check-host.sh`, `ops/install-systemd.sh`, `ops/systemd/*` ([infrastructure.md](../architecture/infrastructure.md) 5.3절) — CI `shellcheck`, `src/scripts/ops-host-scripts.int.test.ts`(백업 → 임시 컨테이너 복원 행 수 비교, 실패 경보, 디스크·재시작 경보)
  - [x] *(prod 2026.12.07 완료 — 매일 R2 업로드 정상, dev VM 은 호스트 점검 타이머 설치(2026.12.18, `--env dev`))* prod `.env`에 `R2_*`·`BACKUP_AGE_PUBLIC_KEY` 입력 후 `sudo <배포 경로>/ops/install-systemd.sh --env prod`, 첫 수동 백업으로 R2 실업로드 확인 (rclone 업로드 경로는 로컬에서 실제 R2로 검증하지 못함).
- [x] Google Sheets → PostgreSQL 1회 이관 스크립트, 드라이런 대조 리포트 ([data-model.md](../architecture/data-model.md) 8.4절) — `pnpm migrate:legacy --dry-run|--apply`, `prod` compose `migration` 서비스, 합성 CSV 테스트
  - [x] 레거시 예약금 매핑 정정(v0.11.0): `confirm` = Squarespace 예약금 미환불, `refund` = 환불 완료. 방문일이 실행일(KST) 이후인 `confirm` 은 `CAPTURED`, 지난 방문 `confirm`·`refund` 는 `VOIDED`. 이미 이관된 예약은 같은 CSV 재업로드로 4조건(기존 예약·방문일 오늘 이후·CSV `confirm`·예약과 레거시 결제 건 모두 `VOIDED`) 충족 건만 `CAPTURED` 로 정정(미리보기 `depositCorrections`·`pastVisitDepositConfirm`). `POST /admin/reservations/:id/deposit/legacy-refunded`(`ADMIN`, PG·메일·텔레그램 없음, `409 LEGACY_REFUND_NOT_ALLOWED`), PG 환불은 레거시 건 `409 LEGACY_REFUND_MANUAL`. 배치(자동 해제·저장 카드·결제 대기 만료) 미대상 확인 — `legacy-deposit.int.test.ts` ([data-model.md](../architecture/data-model.md) 8.2절, [reservation-api.md](../api/reservation-api.md) 6.9·8.6절)
  - [x] 예약금 실패 작업은 원래 버튼으로 다시 처리(v0.11.0): `POST .../deposit/retry`·`adminRetryDeposit` 삭제. 원래 버튼(`deposit/void`·`refund`·새 `deposit/capture`)을 다시 누르면 같은 `request_key` 의 `DEAD` 작업이 `PENDING` 으로 되살아나 새 제공사 키로 재실행(첫 시도부터 상태 조회). `void` 는 `CONFIRMED`·`CANCELLED`·`NO_SHOW` + `AUTHORIZED`, `capture` 는 `NO_SHOW` + `AUTHORIZED` 100%, 처리 중 작업이 있으면 `409 DEPOSIT_JOB_IN_PROGRESS`, `depositJobs[]` 최근 갱신순(첫 항목 = 현재 작업). 배치는 되살리지 않음. PayPal·Stripe 양쪽 `deposit-dead-rerun.int.test.ts` ([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 6.4절, [reservation-api.md](../api/reservation-api.md) 6.9절)
  - [x] 이관 표시(v0.13.0): 모든 이관 예약의 `private_notes` 첫 줄 `[이관] 레거시 예약`(`LEGACY_PRIVATE_NOTE_MARKER`). 신규 적재는 표시 줄 + 원문, 같은 CSV 재업로드는 표시 줄이 없는 기존 예약에만 맨 앞에 추가(콘솔 수정 메모 유지, `version` 그대로, 한 번만). 미리보기 `privateNoteMarkers`(`{ id, reservationCode }[]`), 감사 로그 `privateNoteMarked`·`privateNoteMarkedIds` — `legacy-import.int.test.ts`
  - [x] 콘솔: 마이그레이션 미리보기에 `privateNoteMarkers` 건수 표시 (console 0.15.0)
  - [x] 예약금 미결제 레거시 예약 `레거시 대기`(v0.16.0, dev·운영 반영 2026.12.16): `deposit_status` 새 값 `LEGACY_PENDING`(마이그레이션 `0024_legacy_pending_deposit`), CSV `pending` + 9인 이상 확정 예약을 신규 적재·재업로드 보정(DB `NA`·이관 표시·결제 건 없음) 모두 `LEGACY_PENDING`. 기한 전 + 이메일 → `LEGACY_DEPOSIT_PENDING` 메일 1회(새 자동 메일, 시드로 자동 추가)·전날 10:00 KST 리마인더 1회(`send-legacy-deposit-reminders`)·관리 화면 `DEPOSIT_RETRY` 결제·기한 미결제 자동 취소(`DEPOSIT_UNPAID`). 기한·방문일 지남·이메일 없음 → 메일·자동 취소 없이 표시만(`legacyDepositManual`). 8인 이하로 줄이면 `NA`(고객·직원). 관리자 목록 `depositStatus` 필터가 모든 값 허용(`CARD_SAVED`·`AUTH_FAILED` 포함) — `legacy-pending-deposit.int.test.ts`
  - [x] 운영: 배포 후 콘솔 마이그레이션에서 현재 CSV 재업로드(`preview` 로 `레거시 대기` 건수·직원 연락 대상 확인 → `apply`), 자동 메일 `레거시 예약금 결제 요청` 문구 확인 — 재업로드는 완료(2026.12.16), 메일 문구 확인 완료(사용자 확인 2026.12.18)
  - [x] 운영: 콘솔 마이그레이션 메뉴에서 같은 CSV 로 `preview` → 정정·이관 표시 대상 확인 → `apply` (콘솔 화면은 console 레포) — 2026.12.16 재업로드 완료
  - [x] 실제 레거시 `reservation` 시트 CSV 이관 — CLI 대신 콘솔 마이그레이션 메뉴(같은 `importReservations`)로 미리보기 → 적재, 5회(2026.12.06~12.16, 재업로드 포함), 4,224건
  - [x] 콘솔 레거시 예약 CSV 업로드 API `POST /admin/migration/reservations`(`preview` 롤백 / `apply` 커밋, 슈퍼 관리자(`is_super_admin`) 전용, `GET /admin/auth/me` `isSuperAdmin`, 필수 컬럼 누락 `400 LEGACY_CSV_MISSING_COLUMNS`, CSV 메모리 전용·로그 미기록, DB 오류 `422 LEGACY_IMPORT_FAILED`, 감사 로그 `LEGACY_RESERVATION_IMPORT` 건수만) — CLI와 같은 `importReservations` 함수. 10분 단위가 아닌 시각은 정시로 보정해 `corrected`로 보고(CLI 공통, 기존 거부 규칙 대체) ([reservation-api.md](../api/reservation-api.md) 8.6절, [data-model.md](../architecture/data-model.md) 8.4절) — api #70 · console #43, dev·prod 배포
  - [x] 통계 예약율 제거 — `bookingRate`·`slotCapacity`·`totalSlotCapacity` 응답 삭제(유효 슬롯 조회 제거), `trend` 빈 구간 0 포함
  - [x] 이슈 알림 `upcomingVisits`(24시간 내 방문 예정) 제거 — counts·items·OpenAPI (텔레그램 자동 알림으로 대체)
  - [x] 감사 로그 범위 보강: 이관 `apply` 실패 `FAILURE` 기록(오류 코드·세부값만)·성공 `target_summary`, `RESERVATION_PURGE`(미결제 홀드 삭제 배치, 건수만), `EMAIL_BOUNCE`(Brevo 반송 Webhook) + 통합 테스트
  - [x] 원화 예약금 USD 환산: `deposit_amount >= 1000` 건은 실행일 기준 환율 1개(`krwPerUsd`, CLI `--krw-per-usd`)로 `round(krw / rate, 2)` 변환해 `deposit_amount`·이관 결제 `authorized_amount`에 저장, `internal_notes`에 `[이관] 예약금 원화 … (YYYY-MM-DD 기준 환율 …)` 줄 추가(신규 적재 시만). 환율 없는 미리보기는 `krwRateRequired: true` + 원문 금액, 환율 없는 `apply`는 `400 LEGACY_KRW_RATE_REQUIRED`(`details.count`, CLI 오류 종료). 리포트 `krwSuspects[].usd`·`krwConverted`, `depositAmounts`는 변환 후 기준 ([data-model.md](../architecture/data-model.md) 8.3절) — api #70, dev·prod 배포
  - [x] `pax` 전화번호 형식 값(숫자 7자리 이상): 거부 대신 `paxNeedsInput` 보고 → `paxOverrides[id]`(정수 1~100)로 인원 입력 후 적재, 원본 값은 빈 `guest_phone`으로 이동(있으면 유지) + 메모 줄. 미입력 `apply`는 `400 LEGACY_PAX_INPUT_REQUIRED`(`details.ids`). 콘솔 전용 — CLI는 종전대로 거부 — api #70 · console #43, dev·prod 배포
- [x] prod 서버 `<배포 경로>/.env` 작성, 시드, `main` 배포 *(첫 운영 릴리스 2026.12.07 api #76, 직원 템플릿 시드 prod 실행 — 3절, 2026.12.17 운영 반영으로 `/health` 0.26.0)*
  - [x] prod 백업 타이머 확인 — 백업·호스트 점검 타이머 설치, 2026.12.07부터 매일 R2 업로드 정상
- [ ] 백업 복구 검증 (임시 컨테이너 복원) — 운영자 맥에서 age 비밀키로 `ops/restore-db.sh` 실행, 아직 안 함 — 사용자 결정(2026.12.18): 남은 작업 중 마지막에 실행
- 전환 절차는 [setup-checklist.md](setup-checklist.md) 3절

## QA 결과 (2026.12.05 실스택 E2E · dev 배포 점검)

기준: `api` `e1f5348` · `booking` `5830055` · `console` `3bca626` (모두 `dev`). 로컬은 목(mock) 없이 실제 API·Postgres·두 화면 dev 서버로, dev는 배포 환경에 사람 로그인·실제 카드 없이 검증한 결과다.

- **로컬 실스택 구성:** API `.env`는 `APP_ENV=local`, `DEV_LOGIN_ENABLED=true`, Turnstile·PayPal 키 비움(우회 토큰 + `FakePaymentAdapter`), `EMAIL_DRY_RUN=true`, 텔레그램 Chat ID 없음(발송 생략), **`TRUST_PROXY=true`**. 공개 API Rate Limit이 IP 기준이라 Live 스위트는 브라우저 컨텍스트마다 API 요청에 고유 `X-Forwarded-For`를 붙인다(응답은 건드리지 않는 통과 route). 로컬 전용 설정이며 dev·prod에서는 쓰지 않는다.
- **Live 스위트 (CI 제외, 로컬 수동 실행):**
  - booking: `tests/e2e-live/` + `playwright.live.config.ts`, `pnpm test:e2e:live` (`LIVE_BOOKING_URL`·`LIVE_API_URL` 선택) — 22 passed (mobile·desktop)
  - console: `tests/e2e-live/` + `playwright.live.config.ts`, `LIVE_PG_CONTAINER=<postgres 컨테이너> pnpm test:e2e:live` — 38 passed · 1 skipped
- **dev 점검 방식:** 요청 빈도를 낮게 유지하고 운영 도메인(`api.`·`booking.`·`admin.`)은 건드리지 않았다. Turnstile은 우회하지 않았다.

| 시나리오 | 로컬 | dev | 버그 · PR |
|---|:---:|:---:|---|
| `/health`, 보안 헤더(API CSP·HSTS·nosniff·DENY, Pages CSP·HSTS·Permissions-Policy) | ✅ | ✅ | — |
| CORS: `dev-booking.`·`dev-admin.`만 허용(자격증명 포함), 그 외 Origin·운영 Origin 거부, SSE 미인증 `401` | ✅ | ✅ | `*.pages.dev` 콘솔 주소는 CORS·OAuth 대상 아님(의도) |
| 지점 목록·워크인 전용 카드 비활성 | ✅ | ✅ | — |
| 2단계 진입 Turnstile → 예약 세션 → 슬롯 조회 | ✅ | ⛔ | dev 헤드리스 Chromium에는 대화형 챌린지("Verify you are human")가 떠 자동 통과 불가 — 봇 차단 정상 동작. 위조 토큰 `400 TURNSTILE_FAILED`, 세션 없는 조회 `401 BOOKING_SESSION_REQUIRED` 확인 |
| 8인 이하 예약 → 확정 → `/manage/find` 조회 → 새 컨텍스트 `/r/:token` → 일시·인원·요청사항 변경 → 이메일 변경(토큰 회전) → 취소 | ✅ | 수동 | Step 2 가용성 캐시 재조회 버그 → booking #18 |
| 9인+ 가승인(스텁) → 예약금 카드 → 증원 재가승인 모달($100→$200) | ✅ | 수동 | 재시작 후 첫 9인+ `502` (Fake ID 중복) → api #51 |
| 예약금 고객 취소 D+5 Void 0% / D+2 50% / D+1 100% (`reservation_payments`·`outbox_jobs` 확인) | ✅ | 수동 | 해제 후 "가승인 금액 $0" 표시 → booking #21 |
| 날짜 연기 재가승인(`DATE_EXPIRY`) | ⛔ | 수동 | Fake 홀드 29일 > 예약 가능 21일이라 로컬 재현 불가(목 E2E로 검증) |
| 오류: `SLOT_FULL`·`ACTIVE_RESERVATION_EXISTS`·6시간 마감 `CUTOFF_EXCEEDED`·잘못된 토큰·조회 6회차 `429` | ✅ | 잘못된 토큰 ✅ | — |
| ko/en 전환, 모달 ESC·포커스 복귀, 모바일·데스크톱 | ✅ | ✅(페이지 렌더) | — |
| 콘솔 미인증 → `/login`, 딥링크 → 로그인 이동, `/pending`·`/denied`, Google 시작 → `accounts.google.com`, 화이트리스트 외 `redirectUri` `400` | ✅ | ✅ | — |
| 역할별(ADMIN·MANAGER 지점 1개·VIEWER) 메뉴·액션·지점 범위, 로그아웃 | ✅ | 수동 | — |
| 목록 검색·필터·페이지 크기 URL 유지, 딥링크 `/reservations/:id`·ESC | ✅ | 수동 | — |
| 드로어 수정·두 직원 버전 충돌, 수동 생성 | ✅ | 수동 | 편집 중 재조회 시 덮어쓰기 → console #28 |
| 관리자 생성·수정 고객명 영문 규칙 | ✅ | — | 한글 이름 허용 → api #52 |
| 취소·노쇼 `depositAction`(Void·50%·100%·환불 50%/100%), 방문 Void, 지점 이동 시 가승인 이전 | ✅(Fake) | 수동(Sandbox) | 목록 `depositExpiresAt` 항상 `null` → api #52 |
| 메일 발송 이력·수동 템플릿 메일·이메일 교정 재발송(토큰 회전) (텔레그램 재발송은 v0.10.1 삭제) | ✅ | 수동 | 발송 이력 시각 UTC 표시 → console #28 |
| 캘린더 월·주·일, 칩 → 드로어 | ✅ | 수동 | — |
| 설정: 영업시간·기본 슬롯·오버라이드·수동 공휴일·메일 템플릿·텔레그램 HQ | ✅ | 수동 | 공휴일·템플릿 삭제 항상 `400` → console #28 |
| 공휴일 즉시 동기화 | ⛔ | 수동 | 로컬 키 없음. 외부 실패 `500` → `502 HOLIDAY_SYNC_FAILED`, 요청 본문 `{ year }` 문서 정정 → api #52 |
| 직원: 사전 등록(지점 다중 선택), 역할·지점 변경 시 세션 즉시 종료, 비활성·재활성, 거절 → 재개 → 승인 | ✅ | 수동 | — |
| 마지막 ADMIN 보호 | ⛔ | 수동 | 공유 로컬 DB에 ADMIN이 여러 명이라 스킵(목·API 테스트로 검증) |
| 활동 로그 필터 URL·상세 diff·긴 본문 | ✅ | 수동 | 빠른 연속 필터 변경 시 검색어 유실 → console #28 |
| 통계 개요 | ✅ | 수동 | — |
| SSE: 새 예약 목록·피드 실시간 반영, 다른 직원 수정 시 열린 드로어 갱신 | ✅ | 수동 | — |
| 교차: booking 예약 → 콘솔 실시간 표시, 관리자 취소·일시·인원 변경 → `/r/:token` 반영 | ✅ | 수동 | — |

✅ 통과 · ⛔ 차단(사유 기재) · 수동 = 아래 사용자 체크리스트로 확인 · — 해당 없음

**미수정 관찰 (위험 낮음)**
- `dev-login` 같은 새 이메일 동시 최초 로그인 2건 → 1건 `500`(`admin_users` 유니크 충돌). 로컬 QA 전용 라우트라 미수정(스위트가 계정을 미리 생성).
- 텔레그램 Chat ID가 없으면 `TELEGRAM_SEND` 작업이 생기지 않아 `telegramStatus`는 바로 `SKIPPED`다(api #54 이후, 작업이 있는데 1분 넘게 로그가 없으면 `FAILED`).

### 사용자 수동 확인 체크리스트 (dev)

> 2026.12.18 메모: 4~7·9(PayPal Sandbox)는 운영이 Stripe 라 종료(사용자 결정 2026.12.17). 10의 상세 텔레그램 재발송은 v0.10.1 에서 삭제(자동 발송만), 텔레그램 제목은 v0.22.0 부터 `{이모지} [{지점}] 신규 예약`·`예약 변경`·`예약 취소` 형식.

사전 준비: 승인된 ADMIN 계정(Google 또는 Kakao), PayPal Sandbox 개인(구매자) 계정 또는 Sandbox 테스트 카드, 수신 가능한 본인 메일 주소. 테스트 예약은 끝나면 취소한다.

진행 (2026.12.05): 4(Sandbox 카드 가승인)와 9의 50% 승인(`WBJ-ETNSQ4`)·Webhook 수신은 확인 완료. 남음: 9의 방문 처리 [해제] Void(`WBJ-KPWHWS` 홀드)·환불 50%/100%.

1. **고객 예약 8인 이하 (dev-booking, 일반 브라우저):** 지점 선택 → 인원 2 · D+5 이후 날짜 · 슬롯 → Turnstile 통과 → 정보 입력(영문 이름) → 확정.
   - 기대: 확정 화면에 `WBJ-XXXXXX`, 확인 메일(`[DEV]` 제목) 수신, 메일 관리 링크로 `/r/:token` 열림.
2. **관리 링크:** 메일 링크를 시크릿 창에서 열기 → 일시·인원 변경 → 저장 → 이메일 주소 변경 → 이전 링크 열기 → 취소.
   - 기대: 변경 메일 수신, 이메일 변경 후 이전 링크는 "유효하지 않은 링크" 화면, 새 주소로 링크 수신, 취소 후 상태 `Cancelled` + 취소 메일.
3. **예약 조회:** `/manage/find`에서 예약번호 + 이메일, 예약번호 + 전화번호 각각 조회, "이메일로 링크 받기".
   - 기대: 조회 성공 시 `/r/:token` 이동, 틀린 정보는 같은 일반 오류, 링크 재발송 메일 수신(3분 쿨다운).
4. **9인+ Sandbox 카드 가승인:** 인원 10 · D+5 이후 → 4단계 PayPal 카드 폼에 Sandbox 카드 입력 → 승인.
   - 기대: 확정 화면 "Authorization Hold Active $100", PayPal Sandbox 대시보드에 Authorization 생성, 확인 메일.
5. **증원 재가승인:** 4의 `/r/:token`에서 인원 22로 변경 → 모달에서 Sandbox 카드 재승인.
   - 기대: 가승인 $200, 이전 $100 홀드 Void(Sandbox 대시보드), "두 건의 홀드가 잠시 보일 수 있음" 안내.
6. **날짜 연기 재가승인(`DATE_EXPIRY`):** 가승인 만료(29일)를 넘는 날짜는 예약 범위(공통 정책 기본 21일·최대 30일, PayPal 사용 중에는 21일까지) 안에서 만들기 어렵다 — 가능할 때(오래된 홀드) 확인.
   - 기대: 저장 전 재승인 안내, 승인 후 새 29일 홀드.
7. **예약금 고객 취소 3구간:** D+5 예약 취소(0% Void), D+2 예약 취소(50% 부분 승인), D+1 예약 취소(100% 승인).
   - 기대: 취소 모달의 위약금 미리보기와 결과 금액 일치, Sandbox 대시보드 Void/Capture 금액 일치, 승인 시 `DEPOSIT_CAPTURED` 메일.
8. **콘솔 로그인:** dev-admin에서 딥링크(`/reservations/<id>`)를 먼저 연 뒤 Google 로그인, 로그아웃 후 Kakao 로그인.
   - 기대: 로그인 후 원래 딥링크로 복귀, 미승인 신규 계정은 `/pending`, 거절·비활성 계정은 `/denied`.
9. **콘솔 예약금 처리(Sandbox):** 9인+ 예약에서 노쇼(100% 승인) → 50% 환불, 다른 예약은 늦은 취소 50% 승인, 또 다른 예약은 방문 처리 Void, 지점 이동.
   - 기대: Sandbox 대시보드 Capture·Refund·Void 금액 일치, 고객 `/r/:token` 배지 반영(`Charged`·`Partially Refunded`·`Hold Released`·이동), 메일·텔레그램 `[예약금]` 수신.
10. **텔레그램:** 설정 → 텔레그램 HQ·ALERT·지점 Chat ID 확인 → 예약 생성·수정·취소 → 상세에서 재발송.
    - 기대: 채널별 `[신규]`·`[변경]`·`[취소]` 메시지, "예약 상세보기" 링크가 dev-admin 딥링크로 열림, 재발송 쿨다운.
11. **공휴일 동기화:** 설정 → 공휴일 → "지금 동기화"(올해·내년).
    - 기대: 동기화 건수 표시, 실패 시 `502 HOLIDAY_SYNC_FAILED` 메시지(키 미설정이면 `400`).
12. **마지막 ADMIN 보호:** ADMIN이 1명뿐인 상태에서 본인 역할 변경·비활성 시도.
    - 기대: 거부 메시지, 상태 변화 없음.
13. **메일 바운스 교정:** 존재하지 않는 주소(예: 본인 도메인의 없는 사용자)로 예약 → 바운스 후 콘솔에서 이메일 교정 재발송.
    - 기대: 목록 바운스 표시, 교정 후 새 주소로 관리 링크(이전 링크 무효).

## 보안 취약점 점검 (전 단계 공통)

3개 레포(`api` · `booking` · `console`)를 [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md) · [infrastructure.md](../architecture/infrastructure.md) 및 OWASP ASVS · Top 10 기준으로 점검한다. 기능 코드가 바뀌는 중에는 기준선 점검 결과를 아래 "보안 점검 결과"에 기록하고, 기능 PR 머지 후 재점검·수정한다. dev 환경 점검은 비파괴·저속(헤더·TLS·CORS 확인)으로만 하며 운영(`prod`) 대상 점검은 하지 않는다.

- [x] 의존성: `pnpm audit`(prod·전체), GitHub Dependabot 알림 — 3개 레포
- [x] 시크릿: git 히스토리 시크릿 스캔, `.gitignore`(`.env`, `seed/*.local.*`) 점검 — 3개 레포 이상 없음(아래 S-12)
- [x] 인증·세션: 쿠키 플래그(`HttpOnly` · `Secure` · `SameSite`), 슬라이딩·절대 만료, OAuth `state`(·PKCE)
- [x] CSRF: 모든 상태 변경 라우트 보호 여부
- [x] 권한: 관리자 라우트 RBAC · 지점 범위(IDOR)
- [x] 관리 링크 토큰: HMAC 강도, 타이밍 안전 비교
- [x] 입력 검증(Zod) 전 라우트, SQL 인젝션(raw `sql` 사용처), 메일·텔레그램 템플릿 HTML 인젝션, SSRF
- [x] Webhook 서명 검증(PayPal verify API, Brevo 시크릿), Rate Limit, 멱등성 키 남용
- [x] 로그 PII 레닥션(Pino), 에러 메시지 노출, CORS, API 보안 헤더
- [x] 인프라: Docker(비루트·이미지), Caddy TLS·헤더, GitHub Actions(액션 고정·권한·시크릿 노출·`pull_request_target`), 배포 스크립트 인젝션(커밋 메시지 → 셸·텔레그램)
- [x] 프론트(`booking` · `console`): XSS 싱크(`dangerouslySetInnerHTML`, 템플릿 미리보기 sanitize), `public/_headers` CSP · `frame-ancestors`, 토큰 저장 위치, 오픈 리다이렉트, 서드파티 스크립트(Turnstile · PayPal SDK)
- [x] dev 환경 HTTP 보안 헤더 · TLS · CORS (`dev-api.` · `dev-booking.` · `dev-admin.`) — 부족한 헤더는 S-2 · S-6으로 수정

### 보안 점검 결과

기준선 점검 후 심각도(High · Medium · Low)·위치·권장 수정·상태(수정 PR / 2차 수정 예정 / 위험 수용)를 기록한다.

기준선: `api` `757272a` · `booking` `e16f1fb` · `console` `812aaf3` (2026.12.05). 기능 PR이 진행 중인 파일은 수정하지 않고 2차 점검에서 처리한다.

| ID | 심각도 | 레포 | 위치 | 내용 · 권장 수정 | 상태 |
|---|---|---|---|---|---|
| S-1 | Medium | api | `src/infra/logger/pino.ts` | 요청 로그 `req.url`에 관리 토큰(`/public/manage/:token`)이 평문으로 남음 → `req` 직렬화에서 토큰 세그먼트 마스킹 | 수정 (#42) |
| S-2 | Low | api | `deploy/caddy/Caddyfile.{dev,prod}`, `deploy.yml` | API 응답에 CSP · `Referrer-Policy` 없음, dev HSTS 없음. 배포가 `Caddyfile`을 복사만 하고 reload하지 않아 헤더 변경이 반영되지 않음 → 헤더 추가 + `caddy reload` | 수정 (#42) |
| S-3 | Low | 3개 레포 | `.github/workflows/ci.yml` | 워크플로 토큰 권한 미지정(저장소 기본값 의존) → `permissions: contents: read` | 수정 (api #42, booking #14, console #18) |
| S-4 | Low | api | `.github/workflows/deploy.yml` (SSH key 단계) | `secrets.DEPLOY_SSH_KEY`를 `run` 스크립트에 직접 보간 → `env`로 전달 | 수정 (#42) |
| S-5 | Critical(dev 전용) · High | booking · console | `package.json` | `vitest` 3(tinypool 프로토타입 오염→RCE, @vitest/mocker), booking 운영 의존성 `zod` 3(메모리 고갈, 미사용)·`i18next` 25(deepExtend) → vitest 4.1.12, i18next 26, 미사용 `zod`·`@hookform/resolvers` 제거. `pnpm audit` 0건 | 수정 (booking #14, console #18) |
| S-6 | Low | booking · console | `public/_headers` | CSP에 `frame-ancestors` · `base-uri` · `object-src` · `form-action` 없음, HSTS 없음 → 추가 | 수정 (booking #14, console #18) |
| S-7 | Medium | api | `src/config/env.ts:77`, `src/modules/notifications/service.ts:956` | Brevo Webhook: `EMAIL_WEBHOOK_SECRET` 미설정 시 인증 없이 수신(fail-open)하며 prod 필수 시크릿에도 없음, 비교가 상수 시간 아님 → prod 필수 목록에 추가, 미설정이면 `local`/테스트 외 거부, `timingSafeEqual` 비교 | 수정 (#45 — prod 필수 시크릿, 상수 시간 비교. 비운영은 미설정 시 허용: dev 서버는 설정 완료) |
| S-8 | Low | api | `src/modules/payments/service.ts:684` | PayPal Webhook: `PAYPAL_WEBHOOK_ID` 미설정 시 서명 검증 생략(prod는 필수라 영향 없음) → `local`/테스트 외에는 미설정 시 거부 | 위험 수용 (prod 필수로 부팅 검증, dev 서버 설정 완료 — S-7과 같은 비운영 정책) |
| S-9 | Medium | api | `src/modules/admin-ops/routes.ts:113`, `service.ts:120` | `PATCH /admin/branches/:id` 본문이 `z.record(unknown)` — 필드별 검증 없음. `MANAGER`가 `googleMapLink`·`googleMapEmbedUrl`에 임의 값(`javascript:` 등)을 저장 가능(booking `href`·`iframe`에 사용, React 19 URL 차단·CSP `frame-src`로 완화) → strict Zod 스키마 + `https:` URL 제한 | 수정 (`fix/security-phase2` — strict Zod 스키마, 링크 `https:` 한정, 범위 검증 + 회귀 테스트) |
| S-10 | Medium | api | `src/modules/notifications/routes.ts:46` | SSE 스트림이 세션 무효화·`DISABLED` 전환 후에도 유지됨(정책 1.3절 위반) → keep-alive 주기에 세션 재검증 후 종료 | 수정 (#45 — keep-alive·세션 이벤트마다 재검증, 세션당 동시 연결 5개 제한) |
| S-11 | Low | api | `src/modules/auth/routes.ts:126`, `session.ts` | 세션 쿠키 `Max-Age`가 로그인 시 7일로 고정, 서버 슬라이딩 연장 시 쿠키를 다시 내려주지 않아 활동 중에도 7일 후 로그아웃 → 연장 시 쿠키 재발급 | 수정 (`fix/security-phase2` — 쿠키 `Max-Age`를 절대 만료 30일로, 서버 슬라이딩 7일이 실제 만료 기준) |
| S-12 | 정보 | 3개 레포 | 커밋 히스토리, `.gitignore` | 시크릿 패턴(키·토큰·PEM·DB URL) 히스토리 검색 결과 플레이스홀더 외 없음, `.env`·`*.local.*` 커밋 이력 없음 | 이상 없음 |
| S-13 | Low | api | `src/modules/auth/oauth-state.ts` | OAuth `state`가 무상태 HMAC이라 TTL(10분) 안에서 재사용 가능(정책 "1회 사용 즉시 폐기"와 차이), PKCE 미사용. 쿠키 바인딩·제공자 측 code 1회성으로 완화 | 위험 수용 (`state`는 HttpOnly 쿠키와 이중 바인딩·10분 TTL, 인가 code는 제공자에서 1회성 — 재사용하려면 피해자 쿠키와 state를 모두 탈취해야 함) |
| S-14 | Low | api | `src/modules/admin-ops` (메일 템플릿) | 수동 메일 템플릿 HTML을 서버에서 sanitize하지 않음(작성자가 임의 HTML 발송 가능, console-spec은 sanitize 요구) → 저장 시 허용 태그 화이트리스트 | 위험 수용 (승인된 `ADMIN`만 작성(2026.12.24 부터, 이전에는 `MANAGER` 도)·감사 로그 기록, 메일 클라이언트가 스크립트 차단. 콘솔 미리보기는 `<script>`·이벤트 핸들러 제거 후 빈 `sandbox` iframe에만 렌더링(스크립트·폼·동일 출처 접근 차단) — WYSIWYG 에디터 도입 시 화이트리스트 sanitize 함께 구현) |
| S-15 | Low | api | `src/infra/http/rate-limit.ts` | Rate Limit 버킷이 프로세스 메모리(재시작 시 초기화, 단일 인스턴스 전제) | 위험 수용 (단일 VM 단일 컨테이너 구성) |
| S-16 | Low | 3개 레포 | `.github/workflows/*` | 액션을 SHA가 아닌 메이저 태그로 참조, 배포 시 `ssh-keyscan` TOFU(Tailscale 사설망 내부) | 위험 수용 (공식·검증 게시자 액션, 사설망) — 호스트 키 고정은 후속 권장 |
| S-17 | Low | api | `package.json` (dev) | `drizzle-kit`→esbuild ≤0.24(개발 서버 CORS), `testcontainers`→glob·minimatch(DoS) — 개발·테스트 전용, 운영 이미지 미포함(`pnpm audit --prod` 0건) | 위험 수용 |
| S-18 | 정보 | 3개 레포 | GitHub 설정 | Dependabot alerts 비활성 → 보안 알림 + 보안 수정 PR 활성화(버전 업데이트 PR은 끔), 활성화 시점 열린 알림 0건 | 해결 (2026.12.05) |
| S-19 | Low | api | `src/modules/notifications/templates.ts:57` | `sanitizeHttpsUrl`의 로컬 예외가 접두어 비교(`startsWith('http://localhost')`)라 `http://localhost.example.com`도 통과. 입력은 `CONSOLE_ORIGIN`·`BOOKING_ORIGIN`(env)·지점 지도 링크(S-9로 `https:` 검증)뿐이라 공격자 입력 경로 없음 | 위험 수용 (후속 시 `new URL()`로 호스트 비교) |
| S-20 | 정보 | api | `src/modules/notifications/outbox.ts` (`providerErrorText`) | api #48부터 `email_logs`·`telegram_logs.error_message`·`outbox_jobs.last_error`가 제공사 오류 본문 전체(8KB 상한)를 저장하고 예약 상세(`depositJobs[].lastError`, 로그)로 `VIEWER` 이상에게 보임. PayPal·Brevo·Telegram 오류 본문에 시크릿은 없음(봇 토큰은 URL에만 있고 본문·메시지에 미포함), Brevo 오류는 수신 이메일을 담을 수 있으나 같은 예약을 보는 직원에게 이미 보이는 값 | 이상 없음 |
| S-21 | Low | api | `src/modules/notifications/outbox.ts` (DEAD 경보) | Outbox `DEAD` `[시스템]` 경보에 제공사 오류 앞 500자가 들어가 Brevo 오류의 고객 이메일이 시스템 채널에 남을 수 있음(전화번호는 포함 안 됨) | 위험 수용 (시스템 채널은 본사 관리자 전용) |
| S-22 | Low | api | `src/modules/admin-reservations/query-service.ts` (`telegramStatus` 필터) | 목록 `telegramStatus` 필터가 행마다 상관 서브쿼리로 계산됨(인증된 직원만, 값은 enum 화이트리스트·파라미터 바인딩이라 인젝션 없음). 데이터가 커지면 느려질 수 있음 | 위험 수용 (운영 데이터 규모 확인 후 필요 시 비정규화) |
| S-23 | Medium | api | `src/infra/http/errors.ts`, `src/app.ts`(배치 실패 경보), `src/modules/notifications/outbox.ts`(`last_error`) | 실패한 DB 쿼리 오류(`DrizzleQueryError`)의 메시지·`params` 에 고객 이름·이메일·전화번호가 담겨 500 오류 로그·배치 실패 텔레그램·outbox `last_error` 로 나감 → 공용 `safeErrorText`/`safeErrorLog`(`src/infra/logger/safe-error.ts`)가 Postgres 코드·메시지만 남김 | 수정 (v0.14.0) |
| S-24 | 정보 | api | 관리자 라우트 전체(`admin-ops`·`admin-reservations`·`notifications`·`payments` admin 라우트) | 지점 범위 재점검(2026.12.16): 지점 데이터를 다루는 라우트는 모두 `assertBranchAccess`·`principal.branchIds` 필터·`ADMIN` 전용 중 하나 — 누락 없음. 참고(위험 수용): 이관 예약 상세의 `transferredFrom/To` 가 권한 밖 지점의 예약번호·지점명을 보임(고객 정보 없음), `send-template` 의 `altBranchId` 는 공개 지점 정보만 읽음, 메일 템플릿은 전 지점 공용이라 `MANAGER` 수정이 모든 지점에 적용 | 이상 없음 |

확인 결과 이상 없음: 모든 관리자 라우트가 `authenticateAdminRequest`(Origin/Referer CSRF 검사 + 세션 + 역할)를 거치고 예약·결제·알림·운영 서비스가 `assertBranchAccess`로 지점 범위를 검사함, 세션 토큰 SHA-256 저장·`HttpOnly`·`Secure`·`SameSite=Lax`, 관리 토큰 HMAC-SHA256 + `timingSafeEqual`, `redirectUri` 완전 일치, 메일·텔레그램 템플릿 변수 HTML 이스케이프, `sql.raw` 미사용(Drizzle 파라미터 바인딩), CORS 명시 허용 목록, prod `/openapi.json` 미등록, Docker 비루트·API/DB 호스트 포트 미개방, 배포 텔레그램 알림은 커밋 메시지를 `env`로 받아 HTML 이스케이프(셸 인젝션 없음), console `returnTo`는 동일 출처 경로만 허용.

2차 점검 (2026.12.05, 기능 PR `api` #39~#45 · `booking` #15~#16 · `console` #17~#20 머지 후): 기준선 이후 변경분을 재점검했다. 신규 라우트 없음, 예약금 void·refund·retry에 `Idempotency-Key` 적용(#36), 공개 PayPal 승인 경로 Rate Limit 추가, `dev-login`은 `APP_ENV=local` + `DEV_LOGIN_ENABLED` 이중 조건(env 검증이 비 local에서 부팅 거부), booking 재가승인 상태는 `sessionStorage`(탭 한정, 시크릿 없음), 프론트 신규 XSS 싱크 없음, 레거시 이관 fixture는 합성 데이터(실 개인정보 없음). 3개 레포 `pnpm audit --prod` 0건, 남은 dev 의존성 권고는 S-17. 잔여 권장 작업: S-16 배포 호스트 키 고정, S-18 Dependabot 활성화(소유자 설정).

3차 점검 (2026.12.05, `api` #48~#57 · `console` #21~#35 · `booking` #17~#23 머지 후): 새 High·Medium 없음, 코드 수정 없음(Low·정보 S-19~S-22만 기록). 확인한 항목:
- **권한:** 관리자 라우트 신규 없음. `admin-access-matrix.int.test.ts`가 OpenAPI의 모든 `/api/v1/admin/*` 라우트와 `ROUTES` 표를 대조(누락·잔여 0)하고 CSRF·역할·지점 IDOR를 검사. 새 필드·필터(`depositJobs`·`depositAmountUsd`·`depositCapturedAmountUsd`·`depositExpiresAt`·`telegramStatus`)는 기존 지점 범위 쿼리 안에서만 계산되고, 월간 캘린더 유효 수용량(`loadEffectiveSlots`)은 `resolveAllowedBranchFilter` 결과 지점과 범위 상한(월 42일·`slots/effective` 42일·통계 366일)으로 제한.
- **입력 검증:** `telegramStatus` CSV는 enum 화이트리스트, 관리자 고객명 영문 규칙(api #52), 공휴일 동기화 `resultCode` 검사 후 트랜잭션 반영, 502 응답에 서비스 키 미포함.
- **텔레그램·메일 HTML:** 예약 알림(`formatReservationTelegramText`)·가입 승인 대기·7일 리마인더 모두 값마다 `escapeHtml`, 링크는 `sanitizeHttpsUrl`(따옴표 이스케이프·`https:` 한정, 승인 페이지 링크는 `https://` 원점만), 연락처는 `maskPhone`. 예약금 한글 상태(가승인·부분 승인·승인·가승인 취소·승인 거절·부분 환불·전액 환불)도 이스케이프 후 삽입. 메일 템플릿 변수·제목(`<title>`) 이스케이프 유지.
- **GitHub Actions:** 3개 레포 `deploy.yml` 텔레그램 알림은 PR 제목·커밋 메시지를 `env`·`gh api` 결과 변수로만 받고(`run:`에 `${{ github.event.* }}` 직접 보간 없음), PR 번호는 숫자만 허용, 제목은 HTML 이스케이프 후 `printf` 인자로 전달. `pull_request_target`·`workflow_run` 없음.
- **비운영 가드:** `DevGuardTelegramAdapter`가 `TELEGRAM_CHAT_ID_TEST` 미설정 시 운영 chat 폴백 없이 스킵(api #49), `dev-login`은 `APP_ENV=local` + `DEV_LOGIN_ENABLED` 이중 조건(비 local 부팅 거부).
- **돈 처리:** `deposit/void`·`refund`·`retry` `Idempotency-Key` 필수 유지, 상태 변경 `depositAction`은 낙관적 잠금(`version`)과 같은 트랜잭션의 Outbox로 기록(api #48 트랜잭셔널 아웃박스).
- **프론트:** 새 `dangerouslySetInnerHTML`·`innerHTML`(PayPal 버튼 컨테이너 비우기 제외) 없음, 활동 로그 상세 diff·긴 오류는 React 텍스트 렌더링, 외부 링크 `target="_blank"`는 모두 `rel="noopener noreferrer"`, booking 헤더·푸터 공식 사이트 링크는 빌드 상수(`VITE_OFFICIAL_SITE_URL`)·고정 URL, 글꼴은 `@fontsource` 자체 호스팅(CSP 변경 없음), `?lang`은 `en`/`ko`만 허용, console `BroadcastChannel`은 동일 출처 로그아웃·SSE 중계만.
- **시크릿:** Live E2E 설정(`playwright.live.config.ts`, `tests/e2e-live/`)은 `localhost` 기본값과 환경변수만 쓰고 토큰·비밀번호·실데이터 없음(Turnstile은 로컬 우회 토큰 패턴), 신규 diff 시크릿 패턴 검색 결과 없음.

## 지점별 정산 (설계 2026.12.31, api 1.15.0 — 운영 배포 2026.12.31, #251·#252)

설계·확인 결과: [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 7.1절.

- [x] 사용자 결정 3가지(7.1.5절, 2026.12.31): 방문일 기준(처음 정한 결제일 기준에서 변경), 레거시 수수료는 Squarespace(Stripe) 지점 부담·PayPal·Eximbay 본점 부담(api 1.15.1) + 건별 변경, `MANAGER` 는 할당 지점만
- [ ] Squarespace 주문 `#30`·`#53`·`#67` 지점 확인(사용자, Instagram DM) — 구현을 막지 않음, 확인 전까지 `지점 미지정`
- [x] 마이그레이션 `0039` `legacy_reservation_payments` (data-model 3.2절)
- [x] `src/scripts/import-legacy-charges.ts` — Stripe·PayPal 조회 전용, dry-run 기본, 재실행 안전, 금액까지 같아야 자동 연결. 테스트: 한 예약에 결제 여러 건, 이메일은 같고 금액이 다른 건(`WBJ-737NZC` 유형), 재실행 시 사람 확인 유지, 송금으로 돌려준 PayPal 건
- [x] `GET /admin/settlements` (reservation-api 8.5.1절) — 테스트: 본점이 줄 금액과 지점이 낼 금액 분리·상계 없음, 지점 선지급, 본점 부담, 수수료 `NULL` 은 `미확인`, 통화별 합계, 지점 권한·결제사 숨김
- [x] `PATCH /admin/settlements/charges/:chargeId` (reservation-api 8.5.1절) — 테스트: 상태 4가지, 재적재 후 사람이 정한 값 유지, 환불액 상한, `ADMIN` 외 `403`, 감사 로그에 고객 정보 없음
- [x] 월 정산 확정·정산서·완료 API, 마이그레이션 `0042_settlement_statements` (reservation-api 8.5.2절, 정책 7.2절) — 테스트: 진행 중인 달 거부(KST), 수수료 `미확인`·`환불 예정` 차단, 그 달에 미연결 결제가 있으면 거부(`SETTLEMENT_UNMAPPED`), 원화 반올림·합계, 중복 확정 `409`(동시 요청 포함), 일괄 확정 전부 취소, 확정 후 환불·늦은 연결·지점 이동·방문일 변경 조정, 완료·완료 취소·확정 취소, 지점 권한, 예약 삭제 후 정산서 유지, 미리보기와 금액이 다르면 거부(`expected`), 이미 확정한 지점·달 건너뛰기, 완료 메모 숨김, `pendingAdjustments`, 조회 중 확정, 지점 이동 때 레거시 결제 이동, 정산 전 예약 삭제 거부(`SETTLEMENT_PENDING`), 결제가 삭제된 정산의 취소 거부, `지점 선지급` 건의 환불
- [x] 마이그레이션 `0040_legacy_payments_eximbay` — `branch_paid` 추가, `source` 에 `eximbay` 허용
- [x] Eximbay 파일 적재(`import-legacy-charges --eximbay <json>`) — 테스트: 재실행 안전, 사람이 고친 수수료·선지급·수수료 부담·연결 유지
- [x] 마이그레이션 `0041_legacy_payments_refund_pending`, `환불 예정` 계산·본점 부담 수수료 합계(`hqFee`) — 테스트: `7.70` → `4.70`, 부분 환불, 환불 뒤 실제 값 전환
- [x] 운영·dev 에 레거시 결제 158건(Stripe 91·PayPal 33·Eximbay 34) 적재(2026.12.31, dev 는 고객 이름·이메일 제외)
- [x] `anonymize-old-pii` 에 `legacy_reservation_payments` 추가 — 처리된 건만 1년 뒤 마스킹
- [x] 신규 수수료 허점 4가지 수정(7.1.4절): 통계 `NULL` 처리, Stripe 수수료 나중 채우기, Stripe 통화 확인, Stripe 대시보드 환불 반영
- [ ] Stripe 대시보드 웹훅에 `charge.refunded` 추가(사용자, dev·prod) — [setup-checklist.md](setup-checklist.md)
- [x] 콘솔 `정산` 메뉴 (console 1.18.0·1.18.1, 운영 배포 2026.12.31)
- [ ] 운영 dry-run → 날짜 추정·미연결 건 사람 확인 → 적용. 남은 레거시 미환불 2건 환불 후 재실행 (PayPal 조회 기한 때문에 2028.07 전)
- [ ] PayPal 을 다시 켜기 전: 매입하지 않은 가승인에 요금이 붙는지 계정 요금표 확인(7.1.1절)

## 후속 검토 메모 (2026.12.26 예약금 기준표 릴리스, API 1.13.0)

> 아래 항목은 바로 착수할 작업이 아니다. 필요 여부를 먼저 검토한 뒤 진행한다.

- [ ] [검토필요] 직원 인원 증가 요청이 열린 상태에서 예약이 취소되면, 그 요청의 아직 안 나간 고객 메일(`PAX_INCREASE_REQUESTED`·`DEPOSIT_AMOUNT_CHANGED`)이 그대로 발송될 수 있다. 취소 시 `cancelUnsentStaffRequestMails`로 닫을지 검토.
- [ ] [검토필요] 고객 본인 변경이 새 결제를 여는 경우(예: 새 가승인이 필요한 날짜 변경) `createReauthorizationOrder`가 열린 직원 인원 요청을 만료시킨다. "직원 요청은 직원 취소·교체, 결제 성공, 기한 만료로만 끝난다"는 규칙과 맞지 않는다.
- [ ] [검토필요] 직원 인원 요청 결제와 날짜·시간 변경을 함께 하면 공개 최대 인원 제한(지점 `maxPax`·`MAX_PUBLIC_PAX` 79)이 그대로 적용돼, 직원이 초과 인원으로 잡은 요청이 이 경우에만 거절될 수 있다.
- [x] 개인정보 보관 기간 1년 → 3년 통일(api 1.15.2, 2026.12.31, 사용자 결정): 고객 개인정보 자동 비식별화(`anonymize-old-pii`) 기준을 방문일 1년에서 3년(1,095일, `PII_RETENTION_DAYS`)으로 변경 — 예약과 레거시 결제 모두 적용. 마이그레이션 없음
- [x] 정산 결제자 이름·이메일 5년 보관, 월 현황판 건수(api 1.16.0, 2027.01.02, 사용자 결정): 정산(레거시 결제)의 결제자 이름·이메일 보관 기간을 3년에서 5년(1,825일, `PAYER_RETENTION_DAYS`)으로 변경 — 결제 기록 5년 보관에 맞춤, 예약 개인정보는 3년 그대로. 정산 월 현황판(`GET /admin/settlements/months`)에 달마다 예약금 결제 수 `payments` 추가. 마이그레이션 없음
