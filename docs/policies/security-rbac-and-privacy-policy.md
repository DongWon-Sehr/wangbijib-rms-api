# Wangbijib RMS — 보안, RBAC 및 개인정보 보호 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인·시스템 정책 (Canonical Policy)  
**문서버전:** Draft 0.58
**최근작성일:** 2027.01.02 12:49:36
**적용 범위:** 관리자 인증·인가, 비회원 관리 토큰, 개인정보 보호(PIPA/GDPR), 감사 로그, 인프라·백업·CI/CD 보안 (`wangbijib-rms-api`, `wangbijib-rms-booking`, `wangbijib-rms-console`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [infrastructure.md](../architecture/infrastructure.md) · [reservation-api.md](../api/reservation-api.md) · [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) · [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) · [notification-and-template-policy.md](./notification-and-template-policy.md)

---

## 1. 관리자 OAuth 2.0 인증, 가입 승인 및 세션 정책

### 1.1 OAuth 2.0 인증 흐름 (Google · Kakao)

1. **서버 측 일회성 `state` 발급 및 CSRF 검증:**
   - 클라이언트는 직접 OAuth URL을 임의 조립하지 않고 **`GET /api/v1/admin/auth/oauth/:provider/start`** (`provider`: `google` | `kakao`)를 호출한다.
   - 서버는 16바이트 암호학적 난수 nonce와 만료 시각( **TTL 10분** )을 담아 `APP_SECRET`으로 HMAC 서명한 무상태 `state`(`provider.nonce.exp.서명`)를 생성하고, 같은 값을 단기 `HttpOnly; Secure; SameSite=Lax` 쿠키(`<세션 쿠키명>_oauth_state`)에 넣은 뒤 OAuth 인가 URL을 반환한다(서버 저장소 없음).
   - 콜백 교환(`POST /api/v1/admin/auth/google` 또는 `POST /api/v1/admin/auth/kakao`) 시 전달된 `state`가 쿠키 값과 일치하고 서명·만료가 유효한지 검증하며, 성공·실패와 무관하게 `state` 쿠키를 즉시 삭제한다(서버 측 사용 기록은 없으므로 재사용 차단은 쿠키 삭제와 10분 만료에 의존). 불일치·만료 시 `400 INVALID_OAUTH_STATE`로 거부한다.
2. **`redirectUri` `.env` 화이트리스트 대조:**
   - `start` 요청과 콜백 요청의 `redirectUri`는 반드시 제공자별 서버 환경변수 `GOOGLE_REDIRECT_URI` / `KAKAO_REDIRECT_URI`에 등록된 값과 완전 일치(exact match)해야 한다. 불일치 시 `400 INVALID_REDIRECT_URI`로 즉시 차단하여 Open Redirect 및 인가 코드 탈취를 방어한다.
3. **계정 매칭 및 Kakao `email = NULL` 허용:**
   - **1순위:** `user_oauth_accounts(provider, provider_user_id)`로 기존 연동 계정 조회.
   - **2순위:** 제공자가 **인증 완료된 이메일** (Google `email_verified === true`, Kakao `is_email_verified === true && is_email_valid === true`)을 반환한 경우에만 기존 `admin_users.email`과 자동 연결한다. 미인증 이메일 기반 자동 계정 병합은 원천 금지한다.
   - **Kakao 이메일 미제공 처리:** Kakao 계정 정책상 이메일을 제공하지 않는 경우 `admin_users.email = NULL`을 허용하며 `(provider = 'kakao', provider_user_id)` 조합으로 고유 식별한다.

### 1.2 가입 승인 상태 머신 및 `ADMIN` 승인 절차

| 상태 (`approval_status`) | 의미 | 로그인 및 세션 발급 |
|---|---|---|
| `PENDING` | OAuth 최초 가입 신청 완료, 본사 `ADMIN` 승인 대기 (기본 `role = 'VIEWER'`) | 세션 미발급, `403 ACCOUNT_PENDING_APPROVAL` |
| `APPROVED` | 본사 `ADMIN` 승인 완료, 정상 활성 계정 | 정상 세션 쿠키 발급 및 콘솔 접근 |
| `REJECTED` | 가입 신청 거절 (`ADMIN` 거절 또는 30일 미승인 자동 거절) | 세션 미발급, `403 ACCOUNT_REJECTED` |
| `DISABLED` | 퇴사·보안 사유로 운영 중 비활성화 | 세션 미발급 + **기존 전 세션 즉시 무효화**, `403 ACCOUNT_DISABLED` |

**허용 상태 전이 (이 표 외의 전이는 모두 금지):**

| 전이 | 엔드포인트 / 주체 | 필수 입력 | 감사 로그 `action` |
|---|---|---|---|
| `PENDING` → `APPROVED` | `POST /admin/users/:id/approve` (`ADMIN`) | `role`(미지정 시 `VIEWER`), `branchIds` 또는 `allBranches` | `USER_APPROVE` |
| `PENDING` → `REJECTED` | `POST /admin/users/:id/reject` (`ADMIN`) / 30일 미승인 자동 거절 (`SYSTEM`) | `reason` (5자 이상) | `USER_REJECT` |
| `APPROVED` → `DISABLED` | `PATCH /admin/users/:id` (`ADMIN`) | — | `USER_DISABLE` |
| `DISABLED` → `APPROVED` | `PATCH /admin/users/:id` (`ADMIN`, 재활성화) | `reason` | `USER_UPDATE` |
| `REJECTED` → `PENDING` | `POST /admin/users/:id/reopen` (`ADMIN`, 재심사) | `reason` | `USER_REOPEN` |
| `REJECTED` → `APPROVED` | `POST /admin/users/:id/approve` (`ADMIN`, 직접 승인) | `role`(미지정 시 `VIEWER`), `branchIds` 또는 `allBranches`, `reason` | `USER_APPROVE` |
| (계정 없음) → `APPROVED` | `POST /admin/users` (`ADMIN`, 사전 등록 — 가입 신청·승인 절차 없이 `APPROVED` 계정 생성, 이메일 중복 시 `409 CONFLICT` `EMAIL_ALREADY_REGISTERED`) | `email`, `name`, `role`, `branchIds`(선택) 또는 `allBranches` | `USER_CREATE` |

- 허용되지 않은 전이(예: `APPROVED` → `REJECTED`, `PENDING` → `DISABLED`, `DISABLED` → `REJECTED`, 동일 상태 재전이) 요청은 **`409 CONFLICT`** (`details.reason = "INVALID_ACCOUNT_STATE"`)로 거부한다. `role`·지점 변경 및 `DISABLED` 전환 시 전 세션 즉시 무효화(§1.3)와 마지막 `ADMIN` 보호는 그대로 적용한다.
- **최초 슈퍼 관리자 부트스트랩:** 환경변수 `BOOTSTRAP_ADMIN_EMAIL`과 일치하는 인증 완료 이메일로 로그인한 계정은 즉시 `approval_status = 'APPROVED'`, `role = 'ADMIN'`, `is_super_admin = true`로 자동 승인한다(`PENDING`은 승격, 슈퍼 관리자가 아닌 `APPROVED` 계정은 `role = 'ADMIN'` + 플래그 부여 — `MANAGER`/`VIEWER`였어도 `ADMIN`으로 변경, `REJECTED`/`DISABLED`는 변경하지 않음). 배포 마이그레이션 단계(`node dist/scripts/migrate.js`)도 해당 이메일의 `APPROVED` 계정을 `ADMIN` + 슈퍼 관리자로 맞추므로 재로그인이 필요 없다.
- **슈퍼 관리자:** 네 번째 역할이 아니라 `role = 'ADMIN'` + `admin_users.is_super_admin = true`인 계정이다(DB 체크 `chk_admin_users_super_admin`: `NOT is_super_admin OR role = 'ADMIN'`). `ADMIN` 권한을 모두 가지며 2.1절의 슈퍼 관리자 전용 기능을 추가로 쓴다. 추가 슈퍼 관리자는 기존 슈퍼 관리자가 콘솔 사용자 관리에서 부여한다(이전의 "이메일 = `BOOTSTRAP_ADMIN_EMAIL`" 계산 방식은 폐지).
- **`ADMIN` 승인 및 지점 권한 모델 (`user_branch_permissions`):** 승인 시 역할·지점 선택, 미지정 시 `VIEWER` — `POST /admin/users/:id/approve` 호출 시 `role`(생략 시 `VIEWER`)과 지점 접근(선택 지점 `branchIds` 또는 전 지점 `allBranches: true`; `MANAGER`/`VIEWER`는 둘 중 하나 필수, `ADMIN`은 전 지점 자동 허용)을 정해 `APPROVED`로 전환하며, `approved_by`·`approved_at` 및 감사 로그를 기록한다. `user_branch_permissions`는 **복합 PK `(user_id, branch_id)`** 를 사용하며 별도 `enabled` 플래그를 두지 않는다. 지점 권한 회수는 행 **`DELETE`** 로 수행하고 변경 내역을 `activity_logs`에 기록한다.
- **거절 사유 (내부 전용):** 거절 시 `reason`(5자 이상) 필수이며 `admin_users.rejected_reason`·`rejected_at`에 저장하고 감사 로그 `USER_REJECT`에 사유를 기록한다. `approved_by`는 승인·거절 공통 "처리자"를 뜻한다. 거절 사유는 콘솔 사용자 탭에서 `ADMIN`에게만 노출하며 신청자에게는 공개하지 않는다. `REJECTED` → `PENDING`/`APPROVED` 전환 시 `rejected_reason`·`rejected_at`은 `NULL`로 초기화한다(이력은 감사 로그에 보존).
- **신청자 안내 (이메일 미발송):** 거절·비활성화 시 이메일을 보내지 않는다. 신청자가 다음 로그인 시 콘솔 `/denied` 화면에서 `REJECTED`는 "가입이 거절되었습니다. 본사 관리자에게 문의하세요.", `DISABLED`는 별도 비활성화 안내 문구를 본다(사유 비노출).
- **가입 대기 정리 및 거절 계정 삭제 (배치 `purge-rejected-users`, 서버 기동 시 + 1시간 간격 실행 — 조건을 만족한 행만 처리하므로 반복 실행해도 결과 동일):**
  - `PENDING` 7일 경과: 시스템알림 `[어드민] 가입 신청 - 7일째 승인대기` 1회 발송(`telegram_logs.event_type = 'USER_PENDING_REMINDER'`, `reservation_id = NULL`, 계정당 1회).
  - `PENDING` 30일 경과: `SYSTEM` 행위자로 자동 `REJECTED` 전환(`rejected_reason = '가입 승인 기한 만료(30일)'`, 감사 로그 `USER_REJECT`).
  - `REJECTED` + `rejected_at < NOW() - INTERVAL '90 days'`: 해당 사용자가 행위자인 `activity_logs` 행의 `actor_email`·`actor_name`과 해당 사용자가 대상인 행(`target_type = 'ADMIN_USER'`)의 `target_summary`를 마스킹(`actor_id`·`target_id` 유지)한 뒤 `admin_users` 행을 물리 삭제한다(`user_oauth_accounts`·`admin_sessions`는 CASCADE). 감사 로그 `PII_ANONYMIZE`(`SYSTEM`)를 기록한다.

### 1.3 세션 수명, 즉시 무효화, SSE 스트림 인증 및 마지막 `ADMIN` 보호

- **쿠키 보안 속성:** `HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.wangbijib-restaurant.com` (쿠키명 분리: 운영 `wbj_sid`, 개발 `wbj_dev_sid`). `Domain`은 `COOKIE_DOMAIN` 값(`localhost`면 생략)이고 `Secure`는 `APP_ENV = local`에서만 생략한다. 쿠키 `Max-Age`는 30일(절대 만료와 동일)이며 슬라이딩 갱신 때 쿠키를 다시 내려주지 않으므로 실제 만료는 서버의 `expires_at`이 통제한다. DB `admin_sessions`에는 토큰 원문이 아닌 **SHA-256 해시(`token_hash`)** 만 저장한다.
- **이중 만료 정책 (7일 슬라이딩 + 30일 절대 만료):**
  - **슬라이딩 만료 (`expires_at`):** 유효 요청 시 `expires_at`을 `NOW() + 7일`로 연장하되, DB 쓰기를 줄이기 위해 연장 폭이 1일을 넘을 때만 갱신한다(실효 만료는 마지막 요청 후 6~7일).
  - **절대 만료 (`absolute_expires_at TIMESTAMPTZ NOT NULL`):** 세션 생성 시 `created_at + 30 days`로 고정 저장하며, 슬라이딩 갱신 때마다 `expires_at = LEAST(NOW() + INTERVAL '7 days', absolute_expires_at)`로 계산한다. 30일 도래 시 반드시 재인증한다.
- **즉시 전 세션 무효화:** 관리자의 `role` 변경, `user_branch_permissions` 변경, 또는 `approval_status`의 `DISABLED`·`REJECTED` 전환 시 동일 트랜잭션 내에서 해당 `user_id`의 모든 활성 `admin_sessions`를 **`revoked_at = NOW()`** 로 즉시 무효화한다.
- **SSE 실시간 스트림 인증 및 종료 (`GET /api/v1/admin/events`):** 활성 세션 쿠키 인증을 필수로 요구하며, 세션 사용자의 허용 지점(`branchIds`)에 속한 이벤트만 필터링해 전송한다. 세션 무효화(`revoked_at IS NOT NULL`) 또는 계정 `DISABLED` 전환 시 열려 있는 SSE 스트림을 즉시 종료한다(사용자 상태 변경·로그아웃 이벤트 시 즉시, 그 외 30초 keep-alive 주기마다 세션 재검증). 세션당 동시 SSE 연결은 5개로 제한한다(초과 `429 RATE_LIMITED`).
- **CSRF 방어:** 세션 쿠키 인증이 필요한 모든 상태 변경 요청(`POST`, `PATCH`, `PUT`, `DELETE`)은 `Origin`(없으면 `Referer`) 헤더를 `CONSOLE_ORIGIN`과 대조 검증한다. 불일치 시 `403 CSRF_ORIGIN_MISMATCH`, 두 헤더가 모두 없으면 `403 CSRF_ORIGIN_REQUIRED`.
- **마지막 `ADMIN` 보호 불변식:** 시스템에 승인 완료(`APPROVED`) 상태인 `ADMIN` 계정이 **1명뿐** 인 경우, 해당 계정을 `DISABLED` 처리하거나 `MANAGER`/`VIEWER`로 강등하는 요청을 API 및 DB 트랜잭션(행 잠금/집계 검증)에서 원천 차단하고 **`409 LAST_ADMIN_PROTECTED`** 를 반환한다.
- **마지막 슈퍼 관리자 보호:** 마지막 활성 슈퍼 관리자의 `is_super_admin` 회수, `ADMIN` 강등, `DISABLED` 처리는 **`409 LAST_SUPER_ADMIN_PROTECTED`** 로 차단한다. `ADMIN`에서 강등하거나 비활성화하면 플래그도 함께 해제된다.
- **테스트 모드 (api 1.6.0, `ADMIN` 확대 api 1.11.0):** 실제 `ADMIN`(슈퍼 관리자 포함)이 본인 계정으로 다른 역할의 화면·권한을 확인하는 기능이다. `PUT /admin/auth/test-mode`(`role`: `VIEWER`·`MANAGER`·`ADMIN`·`SUPER_ADMIN`, `VIEWER`·`MANAGER` 는 `branchIds` 로 할당 지점 지정)로 켜고 `DELETE /admin/auth/test-mode` 로 끈다. 값은 현재 로그인 세션(`admin_sessions.test_role`·`test_branch_ids`)에만 저장되어 다른 기기·탭의 다른 세션에는 영향이 없고, 로그아웃·세션 만료로 함께 끝난다. 켜져 있는 동안 서버는 세션 인증(`authenticateAdminRequest`) 한 곳에서 역할·슈퍼 관리자 여부·허용 지점을 테스트 값으로 바꿔 모든 관리자 API·SSE 를 그 권한으로 인가한다(예: `VIEWER` 는 쓰기 `403 FORBIDDEN`, `MANAGER` 는 지정 지점 밖 `403 FORBIDDEN_BRANCH`). 켜기·끄기는 **실제** 역할로 검사하므로(실제 `MANAGER`·`VIEWER` 는 `403 FORBIDDEN`) 어떤 테스트 역할에서도 끌 수 있다. `SUPER_ADMIN` 테스트 역할은 실제 슈퍼 관리자만 고를 수 있고(일반 `ADMIN` 은 `403 FORBIDDEN_SUPER_ADMIN_ONLY` — 권한 상승 방지), 일반 `ADMIN` 이 테스트 중이어도 슈퍼 관리자 전용 기능은 계속 `403` 이다. 계정이 `ADMIN` 이 아니게 되면 남은 테스트 값은 무시되고, 저장된 `SUPER_ADMIN` 테스트 값은 실제 슈퍼 관리자일 때만 적용되어 실제 권한을 넘을 수 없다. 감사 로그·활동 기록은 그대로 실제 계정으로 남고, 켜기·끄기는 감사 로그 `AUTH_TEST_MODE`(`details` 에 역할) 로 남긴다. 웹 푸시는 실제 계정 권한으로 계속 발송된다.

---

## 2. RBAC 권한 매트릭스 및 지점 스코프

### 2.1 역할별 기능 권한 매트릭스

| 기능 영역 | 세부 작업 / 엔드포인트 | `ADMIN` | `MANAGER` | `VIEWER` | 비고 |
|---|---|:---:|:---:|:---:|---|
| **예약 조회** | 목록·상세·알림 요약·바운스 목록 조회 (`GET`) | 전 지점 | 할당 지점 | 할당 지점 | 미할당 지점 접근 시 `403 FORBIDDEN_BRANCH` |
| **예약 캘린더 / 중복 의심 그룹** | `GET /admin/calendar`, `GET /admin/reservations/duplicate-groups` | 전 지점 | 할당 지점 | 할당 지점 | 조회 전용 |
| **GNB 알림(Bell)** | `GET /admin/notifications/counts`, `GET /admin/notifications/items` | 전 지점 | 할당 지점 | 할당 지점 | 조회 전용, 할당 지점 예약만 집계 |
| **예약 상세 알림 로그** | `GET /admin/reservations/:id`의 `emailLogs`/`telegramLogs` | 메일 로그 요약 전 지점, 상세·텔레그램 로그는 **슈퍼 관리자 전용** | 메일 로그 요약만 | 메일 로그 요약만 | 메일 로그 요약 = `id`·`templateId`·`systemTemplateCode`·`status`·`sentAt`·`bouncedAt`·`createdAt`(v0.10.1), 상세 `recipientEmail`·`subject`·`provider`·`providerMessageId`·`errorMessage` 와 `telegramLogs` 는 슈퍼 관리자만(그 외 키 없음·빈 배열). 또 `lastEmailSentAt`·`lastTelegramSentAt`·`branchTelegramChannelUnset` 요약만 제공 |
| **실시간 이벤트 구독 (SSE)** | `GET /api/v1/admin/events` | 전 지점 | 할당 지점 | 할당 지점 | 활성 세션 쿠키 필수, `branchIds` 스코프 필터링, 세션 무효화·`DISABLED` 시 즉시 종료 |
| **예약 수동 생성** | `POST /admin/reservations` (전화·현장·80인+ 대형 단체 예약 입력) | 전 지점 | 할당 지점 | **불가** (`403`) | 즉시 `CONFIRMED`, 예약금 대상 인원(기본 5인 이상, 2026.12.26)이면 결제 대기 `DEPOSIT_PENDING` + 예약금 결제 안내 메일(v1.3.0, [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.6절), `policy_version = NULL`, 정원·`maxPax` 초과는 `allowOverbooking` + `reason` 필수(최대 100인) |
| **예약 수정 / 상태** | 일시·인원·연락처·상태(`NO_SHOW`/`CANCELLED`) 변경, 지점 변경 문의 해제(`DELETE /admin/reservations/:id/transfer-request`, 감사 로그 `RESERVATION_TRANSFER_REQUEST_CLEAR`) | 전 지점 | 할당 지점 | **불가** (`403`) | 취소·노쇼 예약금 처리는 `PATCH /admin/reservations/:id/status`의 `depositAction`으로만 수행(`NO_SHOW`는 항상 `CAPTURE_100`); `AUTHORIZED` 0~2일 전 취소 시 `VOID` / `CAPTURE_50` / `CAPTURE_100` 예외 선택(`reason` 필수)은 `MANAGER` 이상 허용; `NO_SHOW` 마킹은 방문 시각 +10분 ~ 방문일 D+1(KST) 사이만 허용; `NO_SHOW` → `CONFIRMED` 노쇼 복구와 `CANCELLED` → `CONFIRMED` 취소 복구(지점 이동 취소 제외, 슬롯 재검증)는 `ADMIN` 전용·`reason` 필수 |
| **예약 지점 이동** | `POST /admin/reservations/:id/transfer` (원래 예약 취소 + 대상 지점 새 예약 생성) | 전 지점 | **원래 지점과 대상 지점 모두 할당된 경우만** | **불가** (`403`) | 한쪽 지점만 권한이면 `403 FORBIDDEN_BRANCH`. `reason`(5자 이상)·`Idempotency-Key` 필수, 가승인은 새 예약으로 이전(`Void` 없음), 감사 로그 `RESERVATION_TRANSFER`. `PATCH /admin/reservations/:id`로는 지점 변경 불가 |
| **예약 삭제** | `DELETE /admin/reservations/:id` (테스트 예약 등 영구 삭제, 통계에서도 빠짐) | 전 지점 | **불가** (`403`) | **불가** (`403`) | 가승인·저장 카드·받은 예약금이 남았거나 결제 진행 중이거나 지점과 정산할 금액이 남았으면 `409 CONFLICT`(먼저 취소·환불·정산 확정), 고객 메일·텔레그램 없음, 감사 로그 `RESERVATION_DELETE`(고객 PII 없음, 결제 증빙 ID·금액 포함), 기존 감사 로그는 PII 마스킹 후 보관 ([reservation-api.md](../api/reservation-api.md) 6.13절) |
| **개인 읽음 처리** | `POST /admin/reservations/:id/read`, `POST /admin/reservations/read-all`(본인이 볼 수 있는 안 읽은 예약 전체) | 허용 | 허용 | **허용 (본인 시점 한정)** | `reservation_reads(user_id, reservation_id, read_at)` 개인별 독립 저장 |
| **예약 알림 피드** | `GET /admin/notifications/activity`, 헤더 알림 숨김·전체 비우기(`DELETE /admin/notifications/{items,activity}/:id`, `POST .../{items,activity}/clear`) | 전 지점 | 할당 지점 | **허용 (본인 시점 한정)** | 할당 지점 예약 활동만 노출, 읽음 표시는 본인 `reservation_reads` 기준(v0.18.0), 숨김·비우기는 본인 `notification_dismissals`·`*_cleared_at`만 기록(원본 로그·사용자·예약 미삭제, 다른 관리자 화면 불변) |
| **`notes` (고객 요청)** | 고객 요청 원문 열람 / 수정 | **열람만 (수정 불가)** | **열람만 (수정 불가)** | **열람만 (수정 불가)** | 고객 원문 보존 원칙 |
| **`internal_notes` / `private_notes`** | 직원 공유 메모 / 내부 전용 비공개 메모 | 열람 · 수정 | 열람 · 수정 | **열람만 (읽기 전용)** | **`private_notes`는 관리자 간 열람 분기 없음** |
| **예약금 해제 / 노쇼 승인** | `POST .../deposit/void` (정상 방문 해제, 또는 해제·승인 작업이 `DEAD` 로 남은 `CANCELLED`·`NO_SHOW` 홀드 해제 — 예약 상태 유지), `.../capture` (`NO_SHOW` 승인 작업 `DEAD` 후 100% 다시 승인) | 전 지점 | 할당 지점 | **불가** | `Idempotency-Key` 필수. 실패(`DEAD`) 작업은 이 버튼을 다시 눌러 재실행(별도 재시도 API 없음). 취소·노쇼 승인 자체는 상태 변경(`depositAction`)으로만 |
| **예약금 환불** | `POST .../deposit/refund` (승인 완료 건 100% / 50% 사후 수동 환불) | 전 지점 | 할당 지점 | **불가** | `refundRate` (`100` \| `50`) 명시 선택 + 이중 확인 + `reason` 사유 필수 + 감사 로그 + 지점·통합 예약알림 `예약금 환불` 메시지(v1.2.0) |
| **레거시 예약금 환불 기록** | `POST .../deposit/legacy-refunded` (Squarespace 에서 직접 환불한 이관 `CAPTURED` 건을 `REFUNDED` 로 기록) | 전 지점 | **불가** | **불가** | `Idempotency-Key` 필수, PG 호출·고객 메일·텔레그램 없음, 감사 로그 `PAYMENT_LEGACY_REFUND` |
| **레거시 예약금 결제 기록** | `POST .../deposit/legacy-paid` (이관 표시가 있는 `DEPOSIT_PENDING` 예약 고객이 이전 Squarespace 링크로 낸 예약금을 `legacy_squarespace` `CAPTURED` 로 기록) | 전 지점 | **불가** | **불가** | `Idempotency-Key` 필수, PG 호출·고객 메일·텔레그램 없음, 감사 로그 `PAYMENT_LEGACY_PAID` |
| **알림 / 메일 발송** | 오타 교정 재발송, 수동 메일 발송 (`send-template`) — 텔레그램은 자동 발송만(수동 재발송 v0.10.1 삭제) | 전 지점 | 할당 지점 | **불가** | 수동 발송은 DB 수동 템플릿(`templateId`) 또는 확정 메일 재발송(`systemTemplate: "BOOKING_CONFIRMED"`) 중 1개 |
| **지점 관리** | 지점 생성 (`POST /admin/branches`) | **전용** | **불가** | **불가** | - |
| **지점 노출 순서** | 예약 사이트 지점 노출 순서 저장 (`PUT /admin/branches/order`) | **전용** | **불가** | **불가** | 전 지점 순서를 한 번에 바꾸므로 할당 지점만 가진 `MANAGER` 는 불가 |
| **지점 정책 · 영업시간 수정** | 지점 정보·정책(`PATCH /admin/branches/:id`), 요일별 영업시간·브레이크타임(`PUT /admin/branches/:id/operating-hours`) 수정 | 전 지점 | 할당 지점 | **불가** | `telegramChatId`는 아래 행 참고. 예약 마감·예약 가능 기간 등 **예약 정책(전 지점 공통)** 은 지점 수정에서 빠져 `ADMIN` 전용(아래 행) |
| **예약 정책 (전 지점 공통)** | 신규 예약 마감·고객 변경 마감·고객 취소 마감·예약 가능 기간 (`PATCH /admin/booking-policy`, 2026.12.17) | 수정 | **불가** | **불가** | 지점별 값이 아니므로 `MANAGER` 는 더 이상 지점 수정으로 바꿀 수 없음. 조회는 인증 없는 `GET /public/booking-policy`. PayPal 사용 중 예약 가능 기간 21 이하, 감사 로그 `BOOKING_POLICY_UPDATE` |
| **예약금 구간표 설정 (전 지점 공통)** | 인원 구간별 예약금 표(`depositTiers` — 시작 인원·끝 인원·금액 행, 콘솔 구간 표 편집) 조회 `GET /public/booking-policy`(인증 없음), 수정 `PATCH /admin/booking-policy` (2026.12.26) | 조회·수정 (슈퍼 관리자 포함) | **조회만** (읽기 전용 화면) | **콘솔 화면 숨김** | 값은 공개(예약 사이트 예약금 안내, 인원별 금액은 가용성으로도 공개)라 API 에서 `VIEWER` 를 `403` 으로 막지 않고 콘솔에서만 숨긴다(설정 화면 `MANAGER` 이상). 수정은 `ADMIN` 이상만(`403 FORBIDDEN`). 변경은 기존 예약에 소급하지 않음, 감사 로그 `BOOKING_POLICY_UPDATE`(표 변경 전·후 전체) |
| **지점 텔레그램 채널 ID** | `branches.telegram_chat_id` 조회·수정 (`GET /admin/branches`의 `telegramChatId`, `PATCH /admin/branches/:id`의 `telegramChatId`) | **전용** | **불가** | **불가** | DB가 단일 기준(지점별 환경변수 없음). `MANAGER`/`VIEWER` 응답에서는 `telegramChatId` 필드 생략, 비 `ADMIN`이 `telegramChatId`를 보내면 `403 FORBIDDEN`. 초기값은 gitignore 대상 시드 파일(`seed/telegram-channels.local.json`)에서 DB 값이 `NULL`일 때만 적재하며, 이후 변경은 `ADMIN`이 콘솔(지점 설정 또는 설정 "텔레그램" 탭)에서 수행(미설정 지점은 본사 예약 채널 단독 발송) |
| **결제 연동 (PG 선택)** | 결제사(PayPal·Stripe) 켜기·끄기 (`GET /admin/payment-providers`, `PATCH /admin/payment-providers/:code`) — API 키는 서버 환경변수에만 두고 화면·DB 에 저장하지 않음 | 조회·수정 | **불가** | **불가** | 켤 때 실제 연동 확인 통과 필수, 마지막 1곳은 끌 수 없음, 감사 로그 `PAYMENT_PROVIDER_UPDATE` |
| **예약 건의 결제사 표시** | 예약 상세 예약금 정보의 결제사(`payments[].provider`: PayPal·Stripe) — 정산·결제사 문의용 | 조회 | **불가** (`null`) | **불가** (`null`) | 직원은 예약금 상태만 보면 되므로 서버가 값을 내려 주지 않음 |
| **예약 사이트 표시 옵션** | 전 지점 지도 켜기·끄기 (`PATCH /admin/site-settings`) | 수정 | **불가** | **불가** | 조회는 인증 없는 `GET /public/site-settings` |
| **본사 텔레그램 채널 ID** | `telegram_channels`(`HQ` 통합 예약알림·`ALERT` 시스템알림) 조회·수정 (`GET /admin/telegram-channels`, `PATCH /admin/telegram-channels/:code`) | **전용** | **불가** | **불가** | 환경변수 없이 DB가 단일 기준. 초기값은 시드 파일에서 `NULL`일 때만 적재. 수정 시 감사 로그 `TELEGRAM_CHANNEL_UPDATE`(`target_type = 'TELEGRAM'`) |
| **슬롯 목록 / 정원 / 오버라이드** | `slot_defaults`(지점 슬롯 목록, `PUT /admin/slots/defaults?branchId=` 전체 교체), `slot_overrides` 조회·저장 | 전 지점 | 할당 지점 | 조회만 | 전역 시간대 마스터 없음. 콘솔 "선택 지점에 일괄 적용"은 지점별 `PUT` 호출(지점마다 권한 검사) |
| **유효 슬롯 조회** | `GET /admin/slots/effective` (지점·날짜별 유효 정원·예약 팀 수) | 전 지점 | 할당 지점 | 할당 지점 | 조회 전용, 최대 조회 42일 |
| **공휴일 조회** | `GET /admin/holidays?year=` | 허용 | 허용 | 허용 | 전 지점 공통 마스터(`public_holidays`) |
| **공휴일 관리 · 동기화** | `POST /admin/holidays`, `PATCH /admin/holidays/:date`, `DELETE /admin/holidays/:date`(`MANUAL`만), `POST /admin/holidays/sync`(본문 `{ year }` 선택, 생략 시 현재 연도) | **전용** | **불가** | **불가** | 감사 로그 `HOLIDAY_UPSERT` / `HOLIDAY_DELETE` / `HOLIDAY_SYNC`, SSE `SLOT_CHANGED` 발행 |
| **수동 메일 템플릿** | `mail_templates` 생성·수정·삭제 | **전용** | 조회만 | 조회만 | 자동 메일은 아래 행. 2026.12.24 부터 `ADMIN` 전용(지점관리자는 조회만, 콘솔 읽기 전용) |
| **메일 템플릿 미리보기 / 프리셋** | `POST /admin/mail-templates/preview`, `GET /admin/mail-template-presets` | 허용 | 허용 | 허용 | DB를 바꾸지 않는 렌더링·조회 |
| **공용 메일 서명** | `GET /admin/mail-signature` 조회, `PUT /admin/mail-signature` 수정 (v1.4.0) | **전용** | 조회만 | 조회만 | 자동 메일에도 들어가므로 자동 메일 템플릿과 같은 `ADMIN` 전용 수정. 저장 시 템플릿과 같은 허용 목록 정리, 감사 로그 `MAIL_SIGNATURE_UPDATE` |
| **자동 메일 템플릿** | `GET /admin/system-mail-templates` 조회, `PUT /admin/system-mail-templates/:code` 제목·본문 수정·자동 발송 켜기/끄기(`isActive`) | **전용** | 조회만 | 조회만 | `mail_templates.system_code` 행 13종 고정(생성·삭제 없음, 직원 템플릿 API로 접근 불가). 감사 로그 `SYSTEM_MAIL_TEMPLATE_UPDATE` |
| **예약 통계** | `GET /admin/analytics/overview` | 전 지점 | 할당 지점 | **불가** | 최대 조회 366일. 2026.12.24 부터 `VIEWER` 불가(콘솔 통계 메뉴도 숨김) |
| **지점별 정산 (api 1.15.0)** | `GET /admin/settlements` ([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 7.1절) | 전 지점 + `지점 미지정` | 할당 지점 | **불가** | 조회 전용, 최대 3,660일. 결제사(`source`)는 `ADMIN` 에게만. 고객 이름·이메일·직원 메모도 `ADMIN` 에게만 |
| **레거시 결제 연결 (api 1.15.0)** | `PATCH /admin/settlements/charges/:chargeId` — 예약 연결·직접 입력(지점 필수)·정산 제외·따로 환불한 금액·수수료 부담 주체·지점 선지급·환불 예정·Eximbay 수수료 | 전 지점 | **불가** | **불가** | PG 호출 없음, 감사 로그 `SETTLEMENT_CHARGE_MAPPED`. 저장한 고객 이름·이메일은 처리 후 5년 규칙(4.2절)으로 마스킹([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 7.1.2절) |
| **월 정산 확정·정산서 (api 1.15.0)** | `GET /admin/settlements/months`·`/statements`, `POST /admin/settlements/confirm`·`/statements/pay`·`/unpay`·`/cancel` ([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 7.2절) | 전 지점, 확정·완료·취소 | 할당 지점 현황·정산서 조회만(미연결 건수·완료 메모 제외) | **불가** | 정산서에 고객 이름·이메일·직원 메모 없음. 감사 로그 `SETTLEMENT_CONFIRMED`·`SETTLEMENT_PAID`·`SETTLEMENT_UNPAID`·`SETTLEMENT_CANCELLED` |
| ~~해외 카드 결제 통계 (임시 외부 페이지)~~ | ~~`GET /admin/analytics/card-payments`~~ | - | - | - | **2026.12.26 삭제, 추후 네이티브 기능으로 재추가 예정** |
| **사용자·권한·승인** | `/admin/users/*` (가입 승인·거절·역할·지점·비활성화) | **전용** | **불가** | **불가** | `user_branch_permissions(user_id, branch_id)` `DELETE` 회수 + 마지막 `ADMIN` 보호. `POST /admin/users`는 이메일·이름·역할·지점을 지정해 `APPROVED` 계정을 직접 생성한다(감사 로그 `USER_CREATE`, 1.2절) |
| **슈퍼 관리자 부여·회수** | `PATCH /admin/users/:id`의 `isSuperAdmin`, 슈퍼 관리자 계정의 수정·비활성화 | **슈퍼 관리자 전용** | **불가** | **불가** | 그 외 `ADMIN`은 `403 FORBIDDEN_SUPER_ADMIN_ONLY`, `role = ADMIN`만 부여 가능, 마지막 슈퍼 관리자 보호(1.3절), 감사 로그 `USER_UPDATE` `isSuperAdmin {before, after}` |
| **감사 로그** | `GET /admin/activity-logs` | **전용** | **불가** | **불가** | - |
| **본인 이름 변경** | `PATCH /admin/auth/me` (`name` 1~50자, 콘솔 **계정 설정** ) | 허용 | 허용 | **허용 (본인 한정)** | 감사 로그 `USER_UPDATE` `name {before, after}`(값이 바뀐 경우만) |
| **테스트 모드** | `PUT`/`DELETE /admin/auth/test-mode` (api 1.6.0, `ADMIN` 확대 api 1.11.0) | 사용 (`SUPER_ADMIN` 테스트 역할은 슈퍼 관리자만) | **불가** | **불가** | 실제 역할로 검사(그 외 `403 FORBIDDEN`, 일반 `ADMIN` 의 `SUPER_ADMIN` 선택은 `403 FORBIDDEN_SUPER_ADMIN_ONLY`), 테스트 역할에서도 끌 수 있음. 세션 단위, 1.3절 |
| **레거시 예약 CSV 업로드** | `POST /admin/migration/reservations` (`preview`/`apply`) | **슈퍼 관리자 전용** | **불가** | **불가** | `role = ADMIN` + `is_super_admin = true` 계정만(그 외 `ADMIN`은 `403 FORBIDDEN_SUPER_ADMIN_ONLY`). `GET /admin/auth/me`의 `isSuperAdmin`으로 콘솔 메뉴 표시. 4.5절 데이터 취급 |

### 2.2 메모 필드 접근 및 노출 정책

| 컬럼 | 고객 화면 / 이메일 | 텔레그램 알림 | 콘솔 `ADMIN` / `MANAGER` | 콘솔 `VIEWER` |
|---|:---:|:---:|:---:|:---:|
| `notes` | 고객 입력·수정 가능 | 포함 | **읽기 전용** | **읽기 전용** |
| `internal_notes` | 비공개 | 포함 | 열람 · 수정 | 읽기 전용 |
| `private_notes` | **비공개** | **비공개 (절대 제외)** | 열람 · 수정 | **열람 가능 (읽기 전용)** |

> **`private_notes` 열람 정책:** `private_notes`는 외부(고객·텔레그램)로부터 완전히 격리된 콘솔 내부 전용 메모이며, **콘솔에 승인 로그인한 관리자(`ADMIN`, `MANAGER`, `VIEWER`) 간에는 별도 열람 권한 분기를 두지 않고 모두 열람 가능** 하다. (`VIEWER`는 수정 불가)

### 2.3 `VIEWER` 읽기 전용 원칙 (개인 읽음 처리 예외)

- `VIEWER` 역할은 모든 공유 도메인 데이터(예약·슬롯·예약금·이메일·텔레그램·템플릿·사용자)를 변경하는 상태 변경 API(`POST`/`PATCH`/`PUT`/`DELETE`)를 호출할 수 없으며, 각 라우트의 최소 역할 검사(`MANAGER` 이상 또는 `ADMIN`)가 `403 FORBIDDEN`으로 차단한다.
- **예외 — 개인별 읽음 처리 (`POST /admin/reservations/:id/read`, 전체 읽음 `POST /admin/reservations/read-all`):** 읽음 상태는 전역 공유 플래그가 아니라 사용자별 개인 테이블 **`reservation_reads(user_id, reservation_id, read_at)`** 로 독립 관리되므로, **`VIEWER`도 할당 지점 예약에 한해 본인 시점의 읽음 마킹을 수행할 수 있다.** 이는 다른 관리자의 미확인 표시나 공유 예약 데이터에 영향을 주지 않는다. 헤더 예약 알림의 읽음 표시·배지도 이 본인 읽음 기록을 따른다(v0.18.0, 별도 피드 확인 API 삭제). DB를 바꾸지 않는 메일 템플릿 미리보기(`POST /admin/mail-templates/preview`)와 본인 계정 작업(`PATCH /admin/auth/me`, `POST /admin/auth/logout`), 본인 기기 웹 푸시 구독 저장·삭제(`PUT`/`DELETE /admin/push/subscription`, 본인 세션의 구독만 — 푸시 내용은 그 관리자가 헤더에서 볼 수 있는 알림뿐, api 1.5.0)도 `VIEWER`에게 허용한다.

---

## 3. 비회원 고객 예약 관리 토큰(`/r/:token`) 보안 정책

1. **토큰 형식 (HMAC 무상태 토큰, DB 미저장):**
   - 토큰 = `base64url(reservation_id) + "." + manage_token_version + "." + base64url(HMAC-SHA256(MANAGE_TOKEN_SECRET, reservation_id + ":" + manage_token_version))` (서명부 256-bit).
   - 토큰 원문·해시는 DB에 저장하지 않으며, 메일 발송 시마다 동일 값을 재계산한다. 검증은 `reservation_id`로 예약을 조회한 뒤 `manage_token_version` 일치 및 HMAC **상수 시간 비교** 로 수행한다. 예약번호 단독으로 조회·변경·취소는 절대 불가하다.
   - `MANAGE_TOKEN_SECRET`은 `APP_SECRET`과 분리한 32바이트 이상 전용 시크릿이며, 교체하면 전체 관리 링크가 무효화되므로 유출 사고 시에만 교체한다.
2. **무효화 (`manage_token_version + 1`):**
   - 아래 이벤트에서만 `manage_token_version`을 1 올려 기존 관리 링크를 즉시 무효화한다.
     1. 관리자의 이메일 오타 교정 및 재발송 (`POST /admin/reservations/:id/email/correct-and-resend`) — 오타 주소 수신자의 기존 링크 차단
     2. 고객의 이메일 직접 교정 (`PATCH /public/manage/:token`의 `guestEmail`) — 이전 주소로 발송된 기존 링크 차단
     3. 3년 경과 PII 마스킹 배치
   - 무효화된 구 토큰으로 접근 시 `404 INVALID_MANAGE_TOKEN`을 반환한다.
3. **예약 조회 (`POST /public/manage/lookup`) — 2요소 확인:**
   - 요청: `reservationCode` + `guestEmail` 또는 `guestPhone`(E.164) 중 **정확히 1개** + `turnstileToken`. 이메일은 소문자·trim, 전화번호는 E.164 숫자로 정규화해 비교한다.
   - 일치 시 `200 { manageToken, manageUrl }`을 반환한다(메일 링크와 같은 HMAC 관리 토큰, 현재 `manage_token_version`). 클라이언트는 `/r/:token`으로 이동하며 이메일 왕복은 없다.
   - 불일치 시 원인과 무관하게 항상 같은 **`404 RESERVATION_LOOKUP_FAILED`** 와 일반 메시지를 반환해 어느 요소가 틀렸는지 노출하지 않는다.
   - **상태 제한 (v0.12.0):** 일치해도 방문 시각 + 10분 전의 `CONFIRMED`·`CANCELLED` 만 토큰을 준다. 방문이 지난 예약·`NO_SHOW`·`EXPIRED` 는 불일치와 같은 `404`, 결제 대기(`PENDING_PAYMENT`)는 토큰 없이 `409 RESERVATION_PAYMENT_INCOMPLETE`(약 10분 뒤 새 예약 안내 — 두 요소를 모두 아는 사람에게만 나감).
   - **이메일 단독·전화번호 단독 조회는 허용하지 않는다** (개인정보·열거 방어). 전화번호만으로 링크를 받는 경로도 없다(SMS 미지원).
   - **방어:** Cloudflare Turnstile 필수, **Rate Limit:** IP 기준 및 `reservationCode` 기준 각각 **5 req / 15분**. `Idempotency-Key`는 불필요하다.
4. **링크 재발송 (`POST /public/manage/resend-link`) 및 메일 폭탄 방어:**
   - 요청: `guestEmail` + `turnstileToken` (예약번호 불필요).
   - 서버는 해당 이메일의 **방문 전 확정 예약** (`CONFIRMED` 이고 방문 시각 + 10분 전, v0.12.0 — 결제 대기·만료·취소·노쇼·방문이 지난 예약은 제외. 고객당 예정 예약 1건 원칙이라 방문 시각이 가장 이른 1건)의 예약번호와 현재 관리 링크를 **그 이메일 주소로만** 발송한다(`MANAGE_LINK_RESEND`). 토큰 버전을 바꾸지 않으므로 제3자가 반복 전송해도 정상 사용자의 링크는 무효화되지 않는다(링크 무효화 DoS 원천 제거).
   - 링크는 항상 예약에 저장된 이메일로만 발송되므로 요청자가 다른 주소로 링크를 받을 수 없다.
   - 메일 폭탄 방지를 위해 아래 방어를 유지한다.
     - **Cloudflare Turnstile** 봇 검증 필수
     - **Rate Limit:** IP 기준 및 이메일 기준 각각 **5 req / 15분** 제한 + 동일 이메일 재발송 쿨다운(3분)
     - **대상 예약이 없으면 `404 RESERVATION_LOOKUP_FAILED` (v0.12.0, 사용자 결정 2026.12.15):** 메일 없이 조회 실패와 같은 오류를 돌려 예약 사이트가 `예약 정보가 없습니다` 를 보여 준다. 이메일별 예약 유무가 드러나는 대신 고객 안내를 택했고, 대량 확인은 Turnstile·위 Rate Limit 으로 늦춘다(위험 수용). 쿨다운 중이면 대상이 있을 때 메일 없이 같은 `200` 을 준다.
5. **고객 이메일 직접 교정 (`PATCH /public/manage/:token`의 `guestEmail`):**
   - 이메일 링크·예약 조회 어느 경로로 들어온 관리 화면에서도 가능하며, 방문 시각 전까지 수정할 수 있다(30분 변경 마감 미적용). 성명·전화번호는 직원만 수정한다.
   - 변경 시 정규화·검증 후 `guest_email` 갱신(바운스 상태는 `email_logs`에서 조회 시 산출), **`manage_token_version + 1`** (기존 링크 무효화), 새 관리 링크가 담긴 `BOOKING_CONFIRMED`를 새 주소로 발송(outbox), 활동 로그 `RESERVATION_UPDATE`(행위자 `GUEST`, `changes_json.guestEmail` 전후 값 — 콘솔 예약 알림 피드 노출)를 기록하고 `version`도 1 올린다. `EMAIL_CORRECT_RESEND`는 관리자 이메일 교정 재발송에만 사용한다.
   - 응답에 새 `manageToken`을 포함해 현재 세션이 이어지도록 한다(클라이언트가 `/r/:newToken`으로 URL 교체).
6. **HTTP 보안 응답 헤더:**
   - 백엔드 `/api/v1/public/manage/*` 응답과 프론트엔드 `/r/:token` 라우트에는 반드시 아래 헤더를 포함한다.
     - `Referrer-Policy: no-referrer` (외부 Google Maps 링크 클릭 시 Referer를 통한 URL 토큰 유출 차단)
     - `Cache-Control: no-store` (공용 PC·프록시 캐시에 개인 예약 정보 잔존 방지)

---

### 3.1 공개 예약 흐름 봇 방어 (예약 세션 토큰)

- 고객 예약 화면 2단계(날짜·시간·인원 선택) 진입 시, 그리고 관리 링크의 변경 폼을 열 때 Cloudflare Turnstile을 1회 실행하고 서버가 검증해 **30분짜리 무상태 HMAC 예약 세션 토큰** 을 발급한다(`POST /public/booking-session`).
- 슬롯 조회(`GET /public/branches/:slug/availability`)와 예약 생성(`POST /public/reservations`)은 `X-Booking-Session` 헤더가 없으면 `401 BOOKING_SESSION_REQUIRED`로 거부한다. 예약 생성은 Turnstile 토큰도 추가로 검증한다.
- 세션 토큰 단위 Rate Limit(슬롯 조회 60 req/분)을 IP 단위와 함께 적용해, 토큰 1개로 슬롯을 대량 수집하는 행위를 막는다.

## 4. 개인정보 보호(PIPA / GDPR) 및 감사 로그 정책

### 4.1 수집 최소화 및 동의 증빙

- **수집 항목 최소화:** 예약 운영에 필수적인 `guest_name`, `guest_email`, `guest_phone` 3종과 선택 입력 `notes`만 수집한다. 신용카드 번호·CVC 등 민감 결제정보는 PayPal JS SDK(Stripe 는 Stripe.js)가 직접 처리하며 당사 서버·DB를 통과하거나 저장되지 않는다. 결제사가 알려 주는 카드 브랜드와 끝 4자리(`reservation_payments.card_brand`·`card_last4`)만 보관하고, Stripe 에 저장한 카드는 더 쓸 일이 없어지면 Stripe 에서 삭제한다([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.6절).
- **약관 및 개인정보 수집·이용 동의 증빙:** 예약 생성(`POST /public/reservations`) 시 이용약관·예약금 정책·개인정보처리방침 동의를 필수로 검증하고, DB `reservations` 테이블에 **`policy_version`** (API 필드 `policyVersion`, 형식 예: `"2026-12-v4"`)과 **`policy_agreed_at`** (`TIMESTAMPTZ`)을 영구 증빙으로 저장한다. 관리자 수동 생성 예약(`POST /admin/reservations`)은 고객 온라인 동의 절차가 없으므로 두 컬럼을 `NULL`로 둔다.

### 4.2 3년 자동 비식별화 배치 정책

개인정보보호법(PIPA) 및 GDPR 보관 제한 원칙에 따라 비식별화 배치(`anonymize-old-pii`, 서버 기동 시 + 1시간 간격)를 실행한다.

- **대상 조건:** **`reserved_date < (KST 오늘 - 1,095일) AND anonymized_at IS NULL`**
  - 예약 **상태와 무관** 하게(`CONFIRMED`, `NO_SHOW`, `CANCELLED`, `EXPIRED` 전체 및 과거 이관 이력 포함) 방문일로부터 3년이 경과한 모든 종료 예약을 대상으로 한다.
- **마스킹 처리 항목:**
  - `reservations`: `guest_name = 'MASKED'`, `guest_email = 'masked@deleted.local'`, `guest_phone = ''`, `notes = NULL`, `manage_token_version = manage_token_version + 1`, **`anonymized_at = NOW()`** 기록.
  - *(유지 항목)* 기간별 경영 통계를 위해 비식별 속성인 `branch_id`, `reserved_date`, `slot_time`, `pax`, `guest_country_code`, `status`, `deposit_status`, `deposit_amount`는 유지한다.
  - `email_logs`: 대상 예약에 연결된 로그의 `recipient_email = 'masked@deleted.local'`, `subject` 내 고객명 마스킹.
  - **`activity_logs` `changes_json` PII 마스킹:** 대상 예약(`target_type = 'RESERVATION'`, `target_id = reservation.id`)의 `target_summary` 내 고객명을 마스킹하고, 변경 필드 diff만 보관하는 **`changes_json`** JSONB 내부에 PII 키(`guest_name`, `guest_email`, `guest_phone`, `notes`, `guestName`, `guestEmail`, `guestPhone`)가 포함된 경우에만 해당 값을 `"[MASKED]"`로 재귀 치환한다. (전체 스냅샷 대신 변경 diff만 저장하므로 PII 마스킹 범위와 저장량이 크게 축소된다.)
  - **`activity_logs` 고객 수행자 정보:** 고객이 직접 한 작업(`actor_type = 'GUEST'`, 대상이 그 예약 또는 그 예약의 결제 건) 행의 `actor_email = 'masked@deleted.local'`, `actor_name = 'MASKED'`, `ip = NULL` (2026.12.14 추가).
  - `legacy_reservation_payments` (api 1.15.0): 처리된 건(예약 연결·직접 입력·정산 제외)만 방문일(연결된 예약의 방문일 → 직접 입력한 방문일 → 결제일 순)에서 **5년**(1,825일, `PAYER_RETENTION_DAYS`, 2027.01.02 사용자 결정 — 정산·결제 증빙 대조용, 4.3절)이 지나면 `customer_name = 'MASKED'`, `customer_email = 'masked@deleted.local'`. `미연결` 건은 처리할 때까지 남긴다.

### 4.2.1 미결제 만료 예약 30일 삭제 (`purge-abandoned-holds`)

- 예약금 대상 인원 결제 단계에서 이탈·TTL 만료로 끝나 **한 번도 확정되지 않은** 예약(`status = 'EXPIRED'`)은 운영상 쓸모가 없으므로 3년 비식별화를 기다리지 않고 만료 30일(`ABANDONED_HOLD_RETENTION_DAYS`) 후 행 자체를 삭제한다(보관 최소화).
- **삭제 제외:** 결제 행에 `authorization_id`가 있거나 상태가 `CREATED`/`EXPIRED` 외인 예약(실제 가승인·승인·Void·환불 이력 — 4.3절 결제 증빙), 지점 이동으로 연결된 예약.
- 함께 삭제: 미결제 `reservation_payments`, `outbox_jobs`, `email_logs`(고아 PII 방지), `telegram_logs`·`reservation_reads`(CASCADE). `activity_logs`는 감사 추적으로 보관하며(대상 요약은 예약번호뿐), 3년 비식별화 대상에서도 빠지므로 PII를 남기지 않는다.
- 실행마다 Pino 구조화 로그(`job: 'purge-abandoned-holds'`, `purged` 건수)를 남긴다. 정본: [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) 2.4절.

### 4.3 결제 증빙 5년 분리 보관

- 전자상거래 등에서의 소비자보호에 관한 법률 및 국세기본법 증빙 보관 요건에 따라 결제 이력(`reservation_payments`)과 레거시 결제(`legacy_reservation_payments`, 결제자 이름·이메일 포함)는 **5년간 보관** 한다.
- **`ON DELETE RESTRICT` 강제:** `reservation_payments.reservation_id` 외래키는 `ON DELETE RESTRICT`로 설정하여 결제 증빙이 연결된 예약의 물리 삭제(Hard Delete)를 DB 레벨에서 원천 차단한다. 예외는 4.2.1절 배치가 자금 이력 없는 미결제 주문 행(`CREATED`/`EXPIRED`, `authorization_id` 없음)을 명시 삭제하는 경우와, `ADMIN` 예약 삭제(`DELETE /admin/reservations/:id`)가 잡힌 돈도 받은 돈도 없는 결제 행(`VOIDED`·`REFUNDED`·`EXPIRED` 등)을 삭제하는 경우다. 후자는 삭제 전에 거래 식별자·금액·통화·상태·생성 시각을 감사 로그 `RESERVATION_DELETE` 의 `changes_json.payments` 에 옮겨 보관한다(감사 로그는 삭제하지 않음).
- 3년 경과 비식별화 시에도 거래 식별자(`order_id`, `authorization_id`, `capture_id`), `authorized_amount`, `captured_amount`, `refunded_amount`, `currency`, `status`, 마스킹 카드(`card_brand`, `card_last4`), 결제 시각 컬럼은 5년간 보존하며, `raw_payload` JSONB에 포함된 불필요한 고객 PII(이메일·성명·청구주소 등)만 3년 시점에 마스킹(또는 초기 저장 시 최소 필드만 발췌)한다.

### 4.4 감사 로그(`activity_logs`) 표준 규약

- **표준 `target_type` Enum:**
  `RESERVATION` | `PAYMENT` | `BRANCH` | `SLOT_DEFAULT` | `SLOT_OVERRIDE` | `MAIL_TEMPLATE` | `ADMIN_USER` | `TELEGRAM` | `HOLIDAY` | `SYSTEM_BATCH` | `SETTLEMENT_CHARGE` | `SETTLEMENT_STATEMENT`
- **표준 `action` Enum** (다른 문서는 이 목록의 이름만 사용한다):
  - 예약: `RESERVATION_CREATE`, `RESERVATION_UPDATE`, `RESERVATION_STATUS_CHANGE`, `RESERVATION_CANCEL`, `RESERVATION_EXPIRE`, `RESERVATION_PURGE` (`purge-abandoned-holds` 배치가 30일 지난 미결제 임시 점유를 삭제한 실행 1회당 1건, `actor_type = SYSTEM`, 건수만), `RESERVATION_TRANSFER` (지점 이동 — 원래·새 예약 양쪽에 기록, `changes_json`에 지점·일시·인원 전후 값과 연결 예약 ID), `RESERVATION_DELETE` (`ADMIN` 예약 삭제, `changes_json` = 예약번호·지점·일시·인원·상태·예약금 상태·결제 증빙, 고객 PII 없음)
  - 결제: `PAYMENT_AUTHORIZE`, `PAYMENT_VOID`, `PAYMENT_AUTO_VOID`, `PAYMENT_CAPTURE`, `PAYMENT_CAPTURE_DECLINED`, `PAYMENT_REFUND`, `PAYMENT_LEGACY_REFUND`, `PAYMENT_LEGACY_PAID`, `PAYMENT_EXPIRE`, `PAYMENT_LATE_AUTH_VOIDED`, `PAYMENT_RETRY`(과거 기록만 — 재시도 API 삭제), `PAYMENT_RECONCILE`, `SETTLEMENT_CHARGE_MAPPED`, `SETTLEMENT_CONFIRMED`, `SETTLEMENT_PAID`, `SETTLEMENT_UNPAID`, `SETTLEMENT_CANCELLED` (레거시 결제 연결 변경, `target_type = 'SETTLEMENT_CHARGE'`, `changes_json` = 연결 상태·지점·예약·수수료 부담·따로 환불한 금액·지점 선지급·환불 예정·수수료의 이전·이후 값, 고객 이름·이메일·메모 내용 없음)
  - 알림/메일: `EMAIL_BOUNCE` (Brevo 반송 Webhook, `actor_type = WEBHOOK`, `details` = 반송 사유; 전달 완료 이벤트는 `email_logs`에만), `EMAIL_CORRECT_RESEND`, `EMAIL_SEND_TEMPLATE`, `MANAGE_LINK_RESEND` (고객 관리 링크 재발송 — 메일이 실제 대기열에 들어간 경우만, `actor_type = GUEST`, `target_type = 'RESERVATION'`), `TELEGRAM_RESEND`(v0.10.1 삭제된 텔레그램 수동 재발송의 과거 기록), `TELEGRAM_CHANNEL_UPDATE`, `MAIL_TEMPLATE_CREATE`, `MAIL_TEMPLATE_UPDATE`, `MAIL_TEMPLATE_DELETE`, `SYSTEM_MAIL_TEMPLATE_UPDATE`
  - 운영/슬롯: `BRANCH_CREATE`, `BRANCH_UPDATE`, `BRANCH_REORDER` (예약 사이트 지점 노출 순서 저장, `target_id` 없음, `changes_json` = `branchOrder` 의 이전·이후 지점 `slug` 순서), `BRANCH_OPERATING_HOURS_UPDATE`, `BOOKING_POLICY_UPDATE` (전 지점 공통 예약 정책, `target_type = 'BOOKING_POLICY'`, `target_id` 없음, `changes_json` = 바뀐 필드만 `{ 필드: { before, after } }`, 바뀐 것이 없으면 기록 안 함), `SLOT_DEFAULT_UPSERT`, `SLOT_OVERRIDE_UPSERT`, `HOLIDAY_UPSERT`, `HOLIDAY_DELETE`, `HOLIDAY_SYNC`
  - 계정/보안/배치: `USER_SIGNUP_PENDING`, `USER_CREATE`, `USER_APPROVE`, `USER_REJECT`, `USER_REOPEN`, `USER_UPDATE`, `USER_DISABLE`, `AUTH_LOGIN`, `AUTH_LOGOUT`, `PII_ANONYMIZE`
  - 이관: `LEGACY_RESERVATION_IMPORT` (콘솔 레거시 예약 CSV `apply`, `target_type = 'RESERVATION'`, `target_summary` = `레거시 예약 가져오기 · 신규 N건 · 기존 N건 · 거부 N건`, `changes_json`은 건수만. 실패한 `apply`도 `status = 'FAILURE'`·`details` = 오류 코드로 기록하며 `changes_json`에는 오류 코드와 세부값(누락 컬럼명·레거시 ID·건수)만. `preview`는 기록하지 않음)
- **기록 범위:** 데이터를 추가·수정·삭제하는 모든 작업(관리자·고객·배치·Webhook)을 기록한다. 조회(`GET`)와 DB를 바꾸지 않는 요청(레거시 이관 `preview`, 관리 링크 조회, 예약 세션 발급)은 기록하지 않으며, 개인별 UI 상태(예약 읽음, 예약 알림 확인 시각)와 만료 세션·멱등 키 정리 같은 내부 정리 작업도 제외한다. 실패해 롤백된 작업은 원칙적으로 남지 않지만, 레거시 이관 `apply` 실패는 `status = 'FAILURE'`로 별도 기록한다. 관리 링크 재발송은 메일을 실제로 보낸 경우에만 `MANAGE_LINK_RESEND`로 기록한다(미등록 이메일·쿨다운 중 요청은 기록 없음).
- **고객 작업 (`actor_type = GUEST`):** 고객 온라인 예약 생성(`RESERVATION_CREATE`, 예약금 대상은 결제사 가승인 확정 시), 고객 변경·이메일 수정·재가승인 확정(`RESERVATION_UPDATE`), 고객 취소(`RESERVATION_CANCEL`), 관리 링크 재발송(`MANAGE_LINK_RESEND`)은 `actor_email`·`actor_name`에 예약자 정보를 담아 기록한다.
- **레거시 이관 로그:** 이관된 `activity_logs`는 원래의 `action`/`target_type` 이름을 그대로 유지한다. 신규 서비스 오픈일 이전 행은 레거시 기록이며 위 표준 목록에 없는 이름을 사용할 수 있다.
- **변경 Diff 전용 저장 (`changes_json JSONB`):** 감사 로그는 전체 레코드 스냅샷 대신 **실제로 변경된 필드의 diff만 단일 `changes_json` 컬럼에 기록** 한다. 불필요한 PII 중복 저장을 제거하고 3년 비식별화 마스킹 범위를 최소화한다.
- **기록 시점 제외 민감 키 목록:** `changes_json` 생성 유틸리티는 아래 키를 DB 기록 시점에 자동 제외한다(치환 없이 키 자체를 삭제).
  - `manageToken`, `manage_token`, `token_hash`, `tokenHash`, `raw_payload`, `rawPayload`, `turnstileToken`, `turnstile_token`, `authorization`, `cookie`, `access_token`, `accessToken`, `refresh_token`, `refreshToken`, `state`, `password`, `secret`

### 4.5 레거시 예약 CSV 업로드 데이터 취급

콘솔 **마이그레이션** 메뉴(`POST /api/v1/admin/migration/reservations`)로 올리는 레거시 `reservation` 시트 CSV는 고객 이름·연락처·메모를 담은 원본이므로 서버에 흔적을 남기지 않는다.

- **메모리 전용:** CSV는 JSON 본문의 문자열로 받아 요청 처리 중 메모리에서만 파싱한다. 디스크(임시 파일 포함)에 쓰지 않으며 multipart 업로드를 쓰지 않는다. 라우트 본문 상한은 10 MB.
- **DB 미보관:** 원문은 저장하지 않고 정규화된 예약 행만 적재한다. 감사 로그(`LEGACY_RESERVATION_IMPORT`)는 건수(`rows`·`inserted`·`existing`·`rejected`·`paymentsInserted`·`krwConverted`)와 입력한 환율(`krwPerUsd`, 입력 시)만 기록한다.
- **로그 미기록:** 요청 로그 serializer는 본문을 기록하지 않는다. 검증 오류 응답은 필드·메시지만 담고 입력값을 되돌리지 않는다. DB 드라이버 오류 메시지는 쿼리 파라미터(고객 정보)를 포함하므로 그대로 던지거나 로그로 남기지 않고 `422 LEGACY_IMPORT_FAILED`(`dbCode`·`constraint`만)로 바꾼다. `legacy-import.int.test.ts`가 오류 응답·로그에 CSV 내용이 나오지 않는지 검사한다.
- **PII 없는 리포트:** 응답은 건수·시트 행 번호·레거시 ID·거부 사유·보정 시각만 담고 고객 이름·전화·이메일을 넣지 않는다(CLI 리포트와 같은 기준).
- **권한:** 슈퍼 관리자(2.1절) 전용.

---

## 5. 운영 보안, 백업 및 CI/CD 보안 정책

| 영역 | 필수 보안 기준 |
|---|---|
| **`APP_SECRET` 및 `TRUST_PROXY`** | - `APP_SECRET`: 최소 32바이트 이상 암호학적 랜덤 키 (쿠키/OAuth `state` 서명 및 예약 세션 토큰(`X-Booking-Session`) HMAC 서명용, `prod`/`dev` 분리). 미설정 시 부팅 실패.<br>- `TRUST_PROXY`: Caddy 리버스 프록시 뒤인 서버(`prod`/`dev`)는 `true`, 로컬은 `false`로 명시적으로 설정하여 클라이언트의 `X-Forwarded-For` 헤더 스푸핑 및 Rate Limit 우회를 차단 |
| **Pino 구조화 로그 PII 레닥션** | `pino` 로거의 `redact` 옵션으로 다음 경로(camelCase·snake_case 모두)를: `req.headers.authorization`, `req.headers.cookie`, `req.headers["x-booking-session"]`, `res.headers["set-cookie"]`, `*.guestEmail`, `*.guest_email`, `*.guestPhone`, `*.guest_phone`, `*.guestName`, `*.guest_name`, `*.email`, `*.phone`, `*.manageToken`, `*.manage_token`, `*.turnstileToken`, `*.turnstile_token`, `*.token`, `*.password`, `*.secret`, `*.apiKey`, `*.api_key` — 자동 `[REDACTED]` 처리하여 평문 PII·토큰이 컨테이너 로그 파일에 남지 않도록 강제. 요청 로그의 `req.url`에 들어 있는 관리 토큰(`/public/manage/:token/...`)도 직렬화 시 `[REDACTED]`로 치환한다 |
| **DB 오류 메시지 PII 차단 (v0.14.0)** | 실패한 쿼리 오류(Drizzle `DrizzleQueryError`)는 메시지에 SQL 과 바인딩 값(고객 이름·이메일·전화번호)을, `params` 필드에 같은 값을 담는다. 오류를 밖으로 내보내는 모든 곳 — 500 오류 로그·배치 오류 로그·outbox 즉시 처리 오류 로그(`safeErrorLog`), 배치 실패 텔레그램 경보·outbox `last_error`·메일/텔레그램 로그 오류(`safeErrorText`, `src/infra/logger/safe-error.ts`) — 는 이 오류를 `Database query failed (<Postgres 코드>: <Postgres 메시지>)` 로만 바꿔 기록한다(Postgres `detail` 도 제외, 값이 담길 수 있어서). 그 밖의 오류는 메시지·원인 코드·스택을 그대로 둔다 |
| **실카드 테스트 예약금 오버라이드 (`PAYMENT_TEST_EMAILS`)** | 목록의 게스트 이메일로 예약금 대상 인원 예약 시 예약금이 `PAYMENT_TEST_DEPOSIT_USD`(기본 `$2`)로 낮아진다([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 2.1.1절). 게스트 이메일은 검증하지 않으므로 값이 설정된 동안에는 목록의 이메일을 아는 누구나 테스트 금액으로 예약할 수 있다. 운영 실결제 검증 시간에만 설정하고 그 외에는 **반드시 빈 값** 으로 둔다. 값이 있으면 부팅 시 `WARN`(이메일 수만, 주소는 기록하지 않음)을 남긴다 |
| **운영 `/openapi.json` 차단** | `APP_ENV === 'prod'` 환경에서는 `/openapi.json` 및 OpenAPI 문서 UI 라우트를 등록하지 않음(`404 NOT_FOUND`)으로써 내부 API 스키마 노출을 차단. (`local`·`dev` 환경에서만 계약 생성·검증용으로 활성화) |
| **개발용 로그인 (`DEV_LOGIN_ENABLED`)** | `POST /admin/auth/dev-login`(OAuth 없는 QA/E2E 로그인)은 `APP_ENV = local`이면서 `DEV_LOGIN_ENABLED = true`일 때만 라우트를 등록한다. `local` 외 환경에서 `true`면 부팅 실패. |
| **CI/CD 배포 접속 (Tailscale 사설망)** | OCI VM의 SSH 포트(`22/tcp`)는 공용 인터넷(`0.0.0.0/0`)에 개방하지 않는다. GitHub Actions 배포 파이프라인은 **Tailscale OAuth client** (태그 `tag:ci-prod` / `tag:ci-dev`)로 사설망에 임시 합류한 뒤, VM의 Tailscale IP로 **일반 SSH(배포 전용 키)** 접속해 이미지를 풀·배포한다. ACL은 `ci-prod`→`prod-vm:22`, `ci-dev`→`dev-vm:22`만 허용한다. (`prod`/`dev` GitHub Environments 분리, 서버 `.env` 권한 `chmod 600`) |
| **암호화 R2 백업 (RPO 24h) 및 복구 점검** | - **주기:** 매일 새벽 `04:00 KST` (`postgres-prod` `pg_dump --format=custom`, **RPO 24시간** ).<br>- **암호화 전송:** 덤프 직후 외부 업로드 전 로컬에서 **`age`로 암호화** 한 파일만 Cloudflare R2에 업로드한다(복호화 키는 VM 외부 오프라인 시크릿 저장소에 별도 보관).<br>- **보관:** R2 Lifecycle 규칙으로 최근 30일 보관 후 자동 삭제.<br>- **복구 리허설:** 서비스 전환 전 1회 필수 및 이후 **분기 1회** 격리된 임시 PostgreSQL 컨테이너에 암호화 백업을 복호화·복원하여 스키마·행 수·무결성을 점검하고 결과를 기록한다. |
| **호스트 스크립트(`ops/`) 공개 저장소 관리** | - 백업·호스트 점검·복구 스크립트(`ops/backup-db.sh`, `ops/check-host.sh`, `ops/restore-db.sh`, `ops/restart-api.sh`, `ops/install-systemd.sh`, 공통 `ops/lib.sh`, 서버 초기 설정 `ops/setup-host.sh`)와 systemd 유닛(`ops/systemd/*`)은 `wangbijib-rms-api`의 `ops/`에 커밋되어 있으며, 저장소가 공개이므로 **시크릿을 절대 포함하지 않는다.** R2 자격증명·버킷명, `BACKUP_AGE_PUBLIC_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID_TEST`(DEV 채널)·`TELEGRAM_CHAT_ID_ALERT`는 VM의 `<배포 경로>/.env`(`chmod 600`, gitignore)에서만 읽는다(템플릿 `.env.example`).<br>- 스크립트는 `set -euo pipefail`을 사용하고 `set -x`를 금지하며, 시크릿 값을 `echo`·로그·텔레그램 본문에 출력하지 않는다. 상세: [infrastructure.md](../architecture/infrastructure.md) 5.3절 |
