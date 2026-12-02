# Wangbijib RMS — 보안, RBAC 및 개인정보 보호 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인·시스템 정책 (Canonical Policy)  
**버전:** Draft 0.6  
**최근작성일:** 2026.12.02 22:42:00  
**적용 범위:** 관리자 인증·인가, 비회원 관리 토큰, 개인정보 보호(PIPA/GDPR), 감사 로그, 인프라·백업·CI/CD 보안 (`wangbijib-rms-api`, `wangbijib-rms-booking`, `wangbijib-rms-console`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [infrastructure.md](../architecture/infrastructure.md) · [reservation-api.md](../api/reservation-api.md) · [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) · [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) · [notification-and-template-policy.md](./notification-and-template-policy.md)

---

## 1. 관리자 OAuth 2.0 인증, 가입 승인 및 세션 정책

### 1.1 OAuth 2.0 인증 흐름 (Google · Kakao)

1. **서버 측 일회성 `state` 발급 및 CSRF 검증:**
   - 클라이언트는 직접 OAuth URL을 임의 조립하지 않고 **`GET /admin/auth/oauth/:provider/start`** (`provider`: `google` | `kakao`)를 호출한다.
   - 서버는 최소 32바이트 암호학적 난수 `state`를 생성해 단기 `HttpOnly; Secure; SameSite=Lax` 쿠키(또는 서버 저장소, **TTL 10분** )에 해시/서명 바인딩한 뒤 OAuth 인가 URL을 반환(또는 리다이렉트)한다.
   - 콜백 교환(`POST /admin/auth/google` 또는 `POST /admin/auth/kakao`) 시 전달된 `state`가 서버 바인딩 값과 일치하는지 검증하고 **1회 사용 즉시 폐기** 한다. 불일치·만료·재사용 시 `401 UNAUTHORIZED`로 거부한다.
2. **`redirectUri` `.env` 화이트리스트 대조:**
   - 콜백 요청의 `redirectUri`는 반드시 서버 환경변수 `OAUTH_ALLOWED_REDIRECT_URIS`(콤마 구분 정확한 URI 목록)에 등록된 값과 완전 일치해야 한다. 불일치 시 `400 VALIDATION_ERROR`로 즉시 차단하여 Open Redirect 및 인가 코드 탈취를 방어한다.
3. **계정 매칭 및 Kakao `email = NULL` 허용:**
   - **1순위:** `user_oauth_accounts(provider, provider_user_id)`로 기존 연동 계정 조회.
   - **2순위:** 제공자가 **인증 완료된 이메일** (Google `email_verified === true`, Kakao `is_email_verified === true && is_email_valid === true`)을 반환한 경우에만 기존 `admin_users.email`과 자동 연결한다. 미인증 이메일 기반 자동 계정 병합은 원천 금지한다.
   - **Kakao 이메일 미제공 처리:** Kakao 계정 정책상 이메일을 제공하지 않는 경우 `admin_users.email = NULL`을 허용하며 `(provider = 'kakao', provider_user_id)` 조합으로 고유 식별한다.

### 1.2 가입 승인 상태 머신 및 `ADMIN` 승인 절차

| 상태 (`approval_status`) | 의미 | 로그인 및 세션 발급 |
|---|---|---|
| `PENDING` | OAuth 최초 가입 신청 완료, 본사 `ADMIN` 승인 대기 (기본 `role = 'VIEWER'`) | 세션 미발급, `403 ACCOUNT_PENDING_APPROVAL` |
| `ACTIVE` | 본사 `ADMIN` 승인 완료, 정상 활성 계정 | 정상 세션 쿠키 발급 및 콘솔 접근 |
| `REJECTED` | 가입 신청 거절 | 세션 미발급, `403 ACCOUNT_REJECTED` |
| `DISABLED` | 퇴사·보안 사유로 운영 중 비활성화 | 세션 미발급 + **기존 전 세션 즉시 무효화**, `403 ACCOUNT_DISABLED` |

- **최초 슈퍼 관리자 부트스트랩:** 환경변수 `BOOTSTRAP_ADMIN_EMAIL`과 일치하는 인증 완료 이메일로 최초 로그인한 계정은 즉시 `approval_status = 'ACTIVE'`, `role = 'ADMIN'`으로 자동 승인한다.
- **`ADMIN` 승인 및 지점 권한 모델 (`user_branch_permissions`):** `POST /admin/users/:id/approve` 호출 시 반드시 `role`과 허용 지점 `branchIds`(단, `ADMIN`은 전 지점 자동 허용)를 지정해 `ACTIVE`로 전환하며, `approved_by`·`approved_at` 및 감사 로그를 기록한다. `user_branch_permissions`는 **복합 PK `(user_id, branch_id)`** 를 사용하며 별도 `enabled` 플래그를 두지 않는다. 지점 권한 회수는 행 **`DELETE`** 로 수행하고 변경 내역을 `activity_logs`에 기록한다.

### 1.3 세션 수명, 즉시 무효화, SSE 스트림 인증 및 마지막 `ADMIN` 보호

- **쿠키 보안 속성:** `HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.wangbijib-restaurant.com` (쿠키명 분리: 운영 `wbj_sid`, 개발 `wbj_dev_sid`). DB `admin_sessions`에는 토큰 원문이 아닌 **SHA-256 해시(`token_hash`)** 만 저장한다.
- **이중 만료 정책 (7일 슬라이딩 + 30일 절대 만료):**
  - **슬라이딩 만료 (`expires_at`):** 마지막 유효 요청 시각으로부터 **7일** 연장.
  - **절대 만료 (`absolute_expires_at`):** 최초 로그인 시각(`created_at`)으로부터 **최대 30일** 고정 (`expires_at = MIN(NOW() + 7 days, absolute_expires_at)`). 30일 도래 시 반드시 재인증한다.
- **즉시 전 세션 무효화:** 관리자의 `role` 변경, `user_branch_permissions` 변경, 또는 `approval_status = 'DISABLED'` 전환 시 동일 트랜잭션 내에서 해당 `user_id`의 모든 활성 `admin_sessions`를 **`revoked_at = NOW()`** 로 즉시 무효화한다.
- **SSE 실시간 스트림 인증 및 종료 (`GET /api/v1/admin/events`):** 활성 세션 쿠키 인증을 필수로 요구하며, 세션 사용자의 허용 지점(`branchIds`)에 속한 이벤트만 필터링해 전송한다. 세션 무효화(`revoked_at IS NOT NULL`) 또는 계정 `DISABLED` 전환 시 열려 있는 SSE 스트림을 즉시 종료한다.
- **CSRF 방어:** 세션 쿠키 인증이 필요한 모든 상태 변경 요청(`POST`, `PATCH`, `PUT`, `DELETE`)은 `Origin` / `Referer` 헤더를 허용 콘솔 Origin 화이트리스트와 대조 검증한다.
- **마지막 `ADMIN` 보호 불변식:** 시스템에 활성(`ACTIVE`) 상태인 `ADMIN` 계정이 **1명뿐** 인 경우, 해당 계정을 `DISABLED` 처리하거나 `MANAGER`/`VIEWER`로 강등하는 요청을 API 및 DB 트랜잭션(행 잠금/집계 검증)에서 원천 차단하고 **`409 LAST_ADMIN_PROTECTED`** 를 반환한다.

---

## 2. RBAC 권한 매트릭스 및 지점 스코프

### 2.1 역할별 기능 권한 매트릭스

| 기능 영역 | 세부 작업 / 엔드포인트 | `ADMIN` | `MANAGER` | `VIEWER` | 비고 |
|---|---|:---:|:---:|:---:|---|
| **예약 조회** | 목록·상세·알림 요약·바운스 목록 조회 (`GET`) | 전 지점 | 할당 지점 | 할당 지점 | 미할당 지점 접근 시 `403 FORBIDDEN_BRANCH` |
| **실시간 이벤트 구독 (SSE)** | `GET /api/v1/admin/events` | 전 지점 | 할당 지점 | 할당 지점 | 활성 세션 쿠키 필수, `branchIds` 스코프 필터링, 세션 무효화·`DISABLED` 시 즉시 종료 |
| **예약 수정 / 상태** | 일시·인원·연락처·상태(`NO_SHOW`/`CANCELLED`) 변경 | 전 지점 | 할당 지점 | **불가** (`403`) | `AUTHORIZED` 0~2일 전 취소 시 `VOID` / `CAPTURE_50` / `CAPTURE_100` 예외 선택(`reason` 필수)은 `MANAGER` 이상 허용; `NO_SHOW` → `CONFIRMED` 예외 복구는 `ADMIN` 전용 |
| **개인 읽음 처리** | `POST /admin/reservations/:id/read` | 허용 | 허용 | **허용 (본인 시점 한정)** | `reservation_reads(user_id, reservation_id, read_at)` 개인별 독립 저장 |
| **`notes` (고객 요청)** | 고객 요청 원문 열람 / 수정 | **열람만 (수정 불가)** | **열람만 (수정 불가)** | **열람만 (수정 불가)** | 고객 원문 보존 원칙 |
| **`internal_notes` / `private_notes`** | 직원 공유 메모 / 내부 전용 비공개 메모 | 열람 · 수정 | 열람 · 수정 | **열람만 (읽기 전용)** | **`private_notes`는 관리자 간 열람 분기 없음** |
| **보증금 해제 / 매입** | `POST .../deposit/void`, `.../capture` | 전 지점 | 할당 지점 | **불가** | `Idempotency-Key` 필수 |
| **보증금 환불** | `POST .../deposit/refund` (매입 완료 건 100% / 50% 사후 수동 환불) | 전 지점 | 할당 지점 | **불가** | `refundRate` (`100` \| `50`) 명시 선택 + 이중 확인 + `reason` 사유 필수 + 감사 로그 + 본사 텔레그램 경보 |
| **알림 / 메일 발송** | 텔레그램 재발송, 오타 교정 재발송, 수동 메일 발송 (`send-template`) | 전 지점 | 할당 지점 | **불가** | 텔레그램 재발송 60초 쿨다운, 수동 발송은 `SYSTEM`·`CUSTOM` 모두 선택 가능 |
| **지점 관리** | 지점 생성 (`POST /admin/branches`) | **전용** | **불가** | **불가** | - |
| **지점 정책 · 영업시간 수정** | 지점 정보·정책(`PATCH /admin/branches/:id`), 요일별 영업시간·브레이크타임(`PUT /admin/branches/:id/operating-hours`) 수정 | 전 지점 | 할당 지점 | **불가** | - |
| **슬롯 관리** | 시간대 마스터 (`slot_masters`) 생성·수정 | **전용** | **불가** | **불가** | 전 지점 공통 마스터 |
| **슬롯 정원 / 오버라이드** | `slot_defaults`, `slot_overrides` 조회·저장 | 전 지점 | 할당 지점 | 조회만 | - |
| **중복 예약 관리** | 조회 / 수동 묶음·해제·제외·안내 메일 | 전 지점 | 할당 지점 *(교차 지점 제한)* | 조회만 | 2.4절 교차 지점 규칙 적용 |
| **시스템 메일 템플릿 (`SYSTEM`)** | `template_type = 'SYSTEM'` (`code IS NOT NULL`) 조회·수정 *(생성·삭제·비활성화 전원 금지)* | **조회·수정 전용** | 조회만 | 조회만 | 수동 발송(`send-template`) 선택은 `ADMIN`/`MANAGER` 가능 |
| **수동 메일 템플릿 (`CUSTOM`)** | `template_type = 'CUSTOM'` (`code IS NULL`) 생성·수정·삭제 | 허용 | 허용 | 조회만 | - |
| **예약 통계** | `GET /admin/analytics/overview` | 전 지점 | 할당 지점 | 할당 지점 | 최대 조회 366일 |
| **사용자·권한·승인** | `/admin/users/*` (가입 승인·거절·역할·지점·비활성화) | **전용** | **불가** | **불가** | `user_branch_permissions(user_id, branch_id)` `DELETE` 회수 + 마지막 `ADMIN` 보호 |
| **감사 로그** | `GET /admin/activity-logs` | **전용** | **불가** | **불가** | - |

### 2.2 메모 필드 접근 및 노출 정책

| 컬럼 | 고객 화면 / 이메일 | 텔레그램 알림 | 콘솔 `ADMIN` / `MANAGER` | 콘솔 `VIEWER` |
|---|:---:|:---:|:---:|:---:|
| `notes` | 고객 입력·수정 가능 | 포함 | **읽기 전용** | **읽기 전용** |
| `internal_notes` | 비공개 | 포함 | 열람 · 수정 | 읽기 전용 |
| `private_notes` | **비공개** | **비공개 (절대 제외)** | 열람 · 수정 | **열람 가능 (읽기 전용)** |

> **`private_notes` 열람 정책:** `private_notes`는 외부(고객·텔레그램)로부터 완전히 격리된 콘솔 내부 전용 메모이며, **콘솔에 승인 로그인한 관리자(`ADMIN`, `MANAGER`, `VIEWER`) 간에는 별도 열람 권한 분기를 두지 않고 모두 열람 가능** 하다. (`VIEWER`는 수정 불가)

### 2.3 `VIEWER` 읽기 전용 원칙 (개인 읽음 처리 예외)

- `VIEWER` 역할은 모든 공유 도메인 데이터(예약·슬롯·보증금·이메일·텔레그램·템플릿·사용자)를 변경하는 상태 변경 API(`POST`/`PATCH`/`PUT`/`DELETE`)를 호출할 수 없으며, 백엔드 인가 미들웨어가 일괄 `403 FORBIDDEN`으로 차단한다.
- **유일한 예외 — 개인별 읽음 처리 (`POST /admin/reservations/:id/read`):** 읽음 상태는 전역 공유 플래그가 아니라 사용자별 개인 테이블 **`reservation_reads(user_id, reservation_id, read_at)`** 로 독립 관리되므로, **`VIEWER`도 할당 지점 예약에 한해 본인 시점의 읽음 마킹을 수행할 수 있다.** 이는 다른 관리자의 미확인 표시나 공유 예약 데이터에 영향을 주지 않는다.

### 2.4 교차 지점 중복 그룹 RBAC 경계

한 고객이 서로 다른 지점(예: 명동 센터점 + 종로점)에 중복 예약하여 교차 지점 중복 그룹이 형성된 경우, 지점 스코프와 업무 가시성의 균형을 아래와 같이 강제한다.

- **소속(할당) 지점 예약:** `MANAGER`/`VIEWER`는 본인에게 할당된 지점의 예약에 대해 전체 상세 정보 열람 및 조치(`MANAGER`: 개별 제외, 예약 취소, 메모 작성)를 수행할 수 있다.
- **미할당 타 지점 예약:** 타 지점 예약의 고객 PII(이메일·전화번호·상세 메모 등)와 수정 권한은 차단하되, 중복 여부 판단에 필요한 **최소 정보(지점명, 방문 일시, 인원, 예약 상태)** 만 읽기 전용 요약 카드로 표시한다.
- **통합 처리 경계:** 타 지점 예약의 직접 취소·변경이나 교차 지점 그룹 전체의 통합 조정이 필요한 경우, 본사 **`ADMIN`** 이 전 지점 권한으로 일괄 처리한다.

---

## 3. 비회원 셀프 관리 토큰(`/r/:token`) 보안 정책

1. **토큰 생성 및 해시 저장:**
   - 최소 **32바이트(256-bit) CSPRNG** 불투명 URL-safe 토큰을 생성한다.
   - 원문 토큰은 확인 이메일 발송 직후 메모리에서 폐기하고, DB(`reservations.manage_token_hash`)에는 **SHA-256 해시값만 저장** 한다. 예약번호 단독으로 조회·변경·취소는 절대 불가하다.
2. **토큰 회전(Rotation) 및 즉시 무효화:**
   - 아래 두 이벤트 발생 시 **반드시 새 토큰을 재발급하여 `manage_token_hash`를 덮어쓰고 기존 관리 링크를 즉시 무효화** 한다.
     1. 고객의 관리 링크 재발송 (`POST /public/manage/resend-link`)
     2. 관리자의 이메일 오타 교정 및 재발송 (`POST /admin/reservations/:id/email/correct-and-resend`)
   - 무효화된 구 토큰으로 접근 시 `404 INVALID_MANAGE_TOKEN`을 반환한다.
3. **링크 무효화 DoS 및 계정 열거(Enumeration) 방어:**
   - 제3자가 타인의 예약번호와 이메일을 추측·반복 전송해 정상 사용자의 관리 링크를 무효화하는 DoS 공격을 방어하기 위해 `POST /public/manage/resend-link`에 아래 3중 방어를 강제한다.
     - **Cloudflare Turnstile** 봇 검증 필수
     - **엄격 Rate Limit:** IP 기준 및 `reservationCode` 기준 각각 **5 req / 15분** 제한 + 동일 예약 재발송 쿨다운(예: 3분)
     - **존재 여부 비노출:** 예약번호·이메일 일치 여부, 쿨다운 여부와 무관하게 외부 응답은 항상 동일한 **`200 OK`** 메시지를 반환한다.
4. **HTTP 보안 응답 헤더:**
   - 백엔드 `/api/v1/public/manage/*` 응답과 프론트엔드 `/r/:token` 라우트에는 반드시 아래 헤더를 포함한다.
     - `Referrer-Policy: no-referrer` (외부 Google Maps 링크 클릭 시 Referer를 통한 URL 토큰 유출 차단)
     - `Cache-Control: no-store` (공용 PC·프록시 캐시에 개인 예약 정보 잔존 방지)

---

## 4. 개인정보 보호(PIPA / GDPR) 및 감사 로그 정책

### 4.1 수집 최소화 및 동의 증빙

- **수집 항목 최소화:** 예약 운영에 필수적인 `guest_name`, `guest_email`, `guest_phone` 3종과 선택 입력 `notes`만 수집한다. 신용카드 번호·CVC 등 민감 결제정보는 PayPal JS SDK가 직접 처리하며 당사 서버·DB를 통과하거나 저장되지 않는다.
- **약관 및 개인정보 수집·이용 동의 증빙:** 예약 생성(`POST /public/reservations`) 시 이용약관·보증금 정책·개인정보처리방침 동의를 필수로 검증하고, DB `reservations` 테이블에 **`policy_version`** (API 필드 `policyVersion`, 형식 예: `"2026-12-v1"`)과 **`policy_agreed_at`** (`TIMESTAMPTZ`)을 영구 증빙으로 저장한다.

### 4.2 1년 자동 비식별화 배치 정책

개인정보보호법(PIPA) 및 GDPR 보관 제한 원칙에 따라 일일 비식별화 배치를 실행한다.

- **대상 조건:** **`reserved_date < (CURRENT_DATE AT TIME ZONE 'Asia/Seoul')::date - INTERVAL '1 year' AND anonymized_at IS NULL`**
  - 예약 **상태와 무관** 하게(`CONFIRMED`, `NO_SHOW`, `CANCELLED`, `EXPIRED` 전체 및 과거 이관 이력 포함) 방문일로부터 1년이 경과한 모든 종료 예약을 대상으로 한다.
- **마스킹 처리 항목:**
  - `reservations`: `guest_name = 'MASKED'`, `guest_email = 'masked@deleted.local'`, `guest_phone = ''`, `notes = NULL`, `manage_token_hash = NULL`, **`anonymized_at = NOW()`** 기록.
  - *(유지 항목)* 기간별 경영 통계를 위해 비식별 속성인 `branch_id`, `reserved_date`, `slot_time`, `pax`, `guest_country_code`, `status`, `deposit_status`, `deposit_amount`는 유지한다.
  - `email_logs`: 대상 예약에 연결된 로그의 `recipient_email = 'masked@deleted.local'`, `subject` 내 고객명 마스킹.
  - **`activity_logs` `changes_json` PII 마스킹:** 대상 예약(`target_type = 'RESERVATION'`, `target_id = reservation.id`)의 `target_summary` 내 고객명을 마스킹하고, 변경 필드 diff만 보관하는 **`changes_json`** JSONB 내부에 PII 키(`guest_name`, `guest_email`, `guest_phone`, `notes`, `guestName`, `guestEmail`, `guestPhone`)가 포함된 경우에만 해당 값을 `"[MASKED]"`로 재귀 치환한다. (전체 스냅샷 대신 변경 diff만 저장하므로 PII 마스킹 범위와 저장량이 크게 축소된다.)

### 4.3 결제 증빙 5년 분리 보관

- 전자상거래 등에서의 소비자보호에 관한 법률 및 국세기본법 증빙 보관 요건에 따라 결제 이력(`reservation_payments`)은 **5년간 보관** 한다.
- **`ON DELETE RESTRICT` 강제:** `reservation_payments.reservation_id` 외래키는 `ON DELETE RESTRICT`로 설정하여 결제 증빙이 연결된 예약의 물리 삭제(Hard Delete)를 DB 레벨에서 원천 차단한다.
- 1년 경과 비식별화 시에도 거래 식별자(`order_id`, `authorization_id`, `capture_id`), `authorized_amount`, `captured_amount`, `refunded_amount`, `currency`, `status`, 결제 시각 컬럼은 5년간 보존하며, `raw_payload` JSONB에 포함된 불필요한 고객 PII(이메일·성명·청구주소 등)만 1년 시점에 마스킹(또는 초기 저장 시 최소 필드만 발췌)한다.

### 4.4 감사 로그(`activity_logs`) 표준 규약

- **표준 `target_type` Enum:**
  `RESERVATION` | `PAYMENT` | `BRANCH` | `SLOT_MASTER` | `SLOT_DEFAULT` | `SLOT_OVERRIDE` | `DUPLICATE_GROUP` | `MAIL_TEMPLATE` | `ADMIN_USER` | `SYSTEM_BATCH`
- **표준 `action` Enum:**
  - 예약: `RESERVATION_CREATE`, `RESERVATION_UPDATE`, `RESERVATION_STATUS_CHANGE`, `RESERVATION_CANCEL`, `RESERVATION_EXPIRE`
  - 결제: `PAYMENT_AUTHORIZE`, `PAYMENT_VOID`, `PAYMENT_CAPTURE`, `PAYMENT_REFUND`, `PAYMENT_EXPIRE`, `PAYMENT_LATE_AUTH_VOIDED`, `PAYMENT_RECONCILE`
  - 알림/메일: `EMAIL_CORRECT_RESEND`, `EMAIL_SEND_TEMPLATE`, `TELEGRAM_RESEND`, `MAIL_TEMPLATE_CREATE`, `MAIL_TEMPLATE_UPDATE`, `MAIL_TEMPLATE_DELETE`
  - 운영/슬롯/중복: `BRANCH_CREATE`, `BRANCH_UPDATE`, `BRANCH_OPERATING_HOURS_UPDATE`, `SLOT_MASTER_UPSERT`, `SLOT_DEFAULT_UPSERT`, `SLOT_OVERRIDE_UPSERT`, `DUPLICATE_MANUAL_CREATE`, `DUPLICATE_CLEAR`, `DUPLICATE_MEMBER_EXCLUDE`
  - 계정/보안/배치: `USER_SIGNUP_PENDING`, `USER_APPROVE`, `USER_REJECT`, `USER_UPDATE`, `USER_DISABLE`, `SESSION_REVOKE_ALL`, `PII_ANONYMIZE`
- **변경 Diff 전용 저장 (`changes_json JSONB`):** 감사 로그는 전체 레코드 스냅샷 대신 **실제로 변경된 필드의 diff만 단일 `changes_json` 컬럼에 기록** 한다. 불필요한 PII 중복 저장을 제거하고 1년 비식별화 마스킹 범위를 최소화한다.
- **기록 시점 제외 민감 키 목록:** `changes_json` 생성 유틸리티는 아래 키를 DB 기록 시점에 자동 제외(또는 `[REDACTED]` 치환)해야 한다.
  - `manage_token_hash`, `manageToken`, `token_hash`, `raw_payload`, `turnstileToken`, `authorization`, `cookie`, `access_token`, `refresh_token`, `state`

---

## 5. 운영 보안, 백업 및 CI/CD 보안 정책

| 영역 | 필수 보안 기준 |
|---|---|
| **`APP_SECRET` 및 `TRUST_PROXY`** | - `APP_SECRET`: 최소 32바이트 이상 암호학적 랜덤 키 (쿠키/OAuth `state` 서명용, `prod`/`dev` 분리). 미설정 시 부팅 실패.<br>- `TRUST_PROXY`: 리버스 프록시(Caddy) 홉 수(예: `1` 또는 Docker 내부 신뢰 서브넷)를 명시적으로 설정하여 클라이언트의 `X-Forwarded-For` 헤더 스푸핑 및 Rate Limit 우회를 차단 |
| **Pino 구조화 로그 PII 레닥션** | `pino` 로거의 `redact` 옵션으로 `req.headers.cookie`, `req.headers.authorization`, `*.guestEmail`, `*.guestPhone`, `*.guestName`, `*.manageToken`, `*.turnstileToken`, `*.token`, `*.email`, `*.phone` 경로를 자동 `[Redacted]` 처리하여 평문 PII·토큰이 컨테이너 로그 파일에 남지 않도록 강제 |
| **운영 `/openapi.json` 차단** | `APP_ENV === 'production'` 환경에서는 `/openapi.json` 및 OpenAPI 문서 UI 라우트를 등록하지 않음(`404 NOT_FOUND`)으로써 내부 API 스키마 노출을 차단. (`local`·`dev` 환경에서만 계약 생성·검증용으로 활성화) |
| **CI/CD Tailscale SSH** | OCI VM의 SSH 포트(`22/tcp`)는 공용 인터넷(`0.0.0.0/0`)에 개방하지 않는다. GitHub Actions 배포 파이프라인은 **Tailscale Ephemeral Auth Key** 를 사용해 프라이빗 메시 네트워크에 임시 합류한 뒤 **Tailscale SSH** 로만 접속해 이미지를 풀·배포한다. (`prod`/`dev` GitHub Environments 및 `.env` 권한 `chmod 600` 분리) |
| **암호화 R2 백업 (RPO 24h) 및 복구 점검** | - **주기:** 매일 새벽 `04:00 KST` (`postgres-prod` `pg_dump --format=custom`, **RPO 24시간** ).<br>- **암호화 전송:** 덤프 직후 외부 업로드 전 로컬에서 **`age` 또는 `gpg`로 암호화** 한 파일만 Cloudflare R2에 업로드한다(복호화 키는 VM 외부 오프라인 시크릿 저장소에 별도 보관).<br>- **보관:** R2 Lifecycle 규칙으로 최근 30일 보관 후 자동 삭제.<br>- **복구 리허설:** 서비스 전환 전 1회 필수 및 이후 **분기 1회** 격리된 임시 PostgreSQL 컨테이너에 암호화 백업을 복호화·복원하여 스키마·행 수·무결성을 점검하고 결과를 기록한다. |
