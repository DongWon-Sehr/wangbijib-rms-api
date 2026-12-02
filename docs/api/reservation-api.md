# Wangbijib RMS — 예약 및 관리 API 명세서

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** REST API 상세설계  
**버전:** Draft 0.11  
**최근작성일:** 2026.12.02 17:35:00  
**상위 문서:** [README.md](../../README.md)

---

## 1. API 공통 규약

### 1.1 Base URL 및 경로 체계

| 구분 | Base URL / 경로 | 용도 |
|---|---|---|
| 비즈니스 API | `https://api.wangbijib-restaurant.com/api/v1` | 고객 예약(`/public/*`) 및 관리자 콘솔(`/admin/*`) |
| 시스템 헬스체크 | `https://api.wangbijib-restaurant.com/health` | 업타임 모니터링 및 배포 검증 |
| 외부 Webhook | `https://api.wangbijib-restaurant.com/webhooks/*` | PayPal · 이메일(Brevo) 비동기 콜백 |

### 1.2 데이터 및 시간 포맷

- **Content-Type:** `application/json; charset=utf-8`
- **필드 명명:** 요청·응답 JSON 키는 모두 `camelCase`를 사용한다. (DB 컬럼 `snake_case`와 API 계층에서 매핑)
- **예약 날짜/시간 (매장 현지 시각 `Asia/Seoul, KST` 기준):**
  - `reservedDate`: `YYYY-MM-DD` (예: `"2026-12-24"`)
  - `slotTime`: `HH:mm` 24시간제 (예: `"18:30"`)
- **시스템 타임스탬프:** `ISO 8601 UTC` (`YYYY-MM-DDTHH:mm:ss.sssZ`, 예: `"2026-11-30T06:04:15.000Z"`)

### 1.3 표준 응답 봉투 (Envelope)

#### 성공 응답
```json
{
  "data": { ... }
}
```
목록 조회 시 페이지네이션 메타데이터(`meta`)를 함께 반환한다.
```json
{
  "data": [ ... ],
  "meta": {
    "page": 1,
    "pageSize": 50,
    "total": 142,
    "totalPages": 3
  }
}
```

#### 실패 응답
```json
{
  "error": {
    "code": "SLOT_FULL",
    "message": "선택하신 시간대의 예약 가능 팀 수가 모두 마감되었습니다.",
    "details": {
      "branchSlug": "myeongdong-main",
      "reservedDate": "2026-12-24",
      "slotTime": "18:30"
    }
  }
}
```

### 1.4 OpenAPI 3.1 계약 관리

- `wangbijib-rms-api`에서 라우트·스키마 정의(Zod/TypeBox 등)로부터 **OpenAPI 3.1 스펙(`openapi.json`)**을 자동 생성한다.
- 프론트엔드 레포(`wangbijib-rms-booking`, `wangbijib-rms-console`)는 해당 OpenAPI 스펙에서 TypeScript 타입을 자동 생성해 API 계약을 단일 기준(Single Source of Truth)으로 유지한다.

---

## 2. 도메인 Enum 및 보증금 정책

모든 Enum 값은 `data-model.md`와 정확히 일치한다.

### 2.1 공통 Enum

| 필드 | 허용 값 | 설명 |
|---|---|---|
| `status` | `PENDING_PAYMENT` \| `CONFIRMED` \| `VISITED` \| `CANCELLED` \| `NO_SHOW` | 예약 진행 상태 |
| `depositStatus` | `NA` \| `PENDING` \| `AUTHORIZED` \| `CAPTURED` \| `VOIDED` \| `EXPIRED` \| `REFUNDED` | 예약 보증금 상태 |
| `paymentStatus` | `CREATED` \| `AUTHORIZED` \| `CAPTURED` \| `VOIDED` \| `EXPIRED` \| `REFUNDED` \| `FAILED` | 결제 트랜잭션 상태 |
| `duplicateGroupType` | `AUTO` \| `MANUAL` | 중복 그룹 생성 유형 |
| `duplicateGroupStatus` | `ACTIVE` \| `CLEARED` | 중복 의심 활성 / 해제 여부 |
| `role` | `ADMIN` \| `MANAGER` \| `VIEWER` | 관리자 권한 등급 |
| `locale` | `en` \| `ko` \| `ja` \| `zh` | 고객 UI 및 이메일 언어 |

### 2.2 단체 예약 보증금 정책

- **적용 기준:** 인원(`pax`) **9인 이상** 예약 시 USD 기준 카드 가승인(`AUTHORIZE`) 필수
- **산출 공식:**
  - `1 ~ 8명`: 보증금 없음 (`depositStatus = "NA"`, `depositAmountUsd = 0`)
  - `9 ~ 19명`: `$100 USD`
  - `20 ~ 79명`: `$100 + ceil((pax - 19) / 10) * $100` (예: 20명 `$200`, 30명 `$300`, 79명 `$700`)
  - `80명 이상`: 요청 거부 (`400 MAX_PAX_EXCEEDED`)
- **지점별 상한:** 전역 상한(79명)과 별개로 지점의 `maxPax`를 초과하면 `400 MAX_PAX_EXCEEDED`를 반환한다.
- **결제 대기 TTL:** 9인 이상 예약 생성 시 `PENDING_PAYMENT` 상태로 15분간 슬롯을 임시 점유하며, 15분 내 `authorize`가 완료되지 않으면 자동 만료(슬롯 반환)된다.

---

## 3. 시스템 / 헬스체크

### `GET /health`
- **인증:** 없음 (Public)
- **용도:** API 프로세스 및 PostgreSQL 연결 상태 점검 (배포 후 검증 및 UptimeRobot 모니터링)

**Response `200 OK`**
```json
{
  "data": {
    "status": "ok",
    "db": "connected",
    "timestamp": "2026-11-30T06:04:15.000Z"
  }
}
```
DB 연결 실패 시 `503 Service Unavailable`을 반환한다.

---

## 4. 고객용 예약 API (`/api/v1/public/...`)

| Method | Path | 인증 / 보호 | 설명 |
|---|---|---|---|
| `GET` | `/public/branches` | 없음 | 활성 지점 목록 및 예약 정책 조회 |
| `GET` | `/public/branches/:slug/availability` | 없음 | 특정 날짜·인원 기준 시간대별 잔여 슬롯 조회 |
| `POST` | `/public/reservations` | Turnstile + Rate Limit | 신규 예약 생성 (<9인 즉시 확정, >=9인 결제 대기) |
| `POST` | `/public/reservations/:code/paypal/authorize` | Rate Limit | PayPal 가승인 완료 및 예약 확정 |
| `GET` | `/public/manage/:token` | Manage Token | 비회원 전용 관리 링크로 예약 상세 조회 |
| `PATCH` | `/public/manage/:token` | Manage Token | 고객 셀프 예약 변경 (날짜·시간·인원·요청사항) |
| `POST` | `/public/manage/:token/cancel` | Manage Token | 고객 셀프 예약 취소 (가승인 자동 Void) |
| `POST` | `/public/manage/resend-link` | Turnstile + Rate Limit | 관리 링크 분실 시 Magic Link 재발송 |

### 4.1 `GET /public/branches`
예약 화면 표시 순서(`displayOrder`) 기준으로 전체 공개 지점 목록과 예약 정책을 반환한다. 온라인 예약 비활성 지점(`enabled: false`, 예: `myeongdong-main`)도 포함해 프론트엔드에서 워크인 전용(`Not Available`) 카드로 안내할 수 있도록 한다.

**Response `200 OK`**
```json
{
  "data": [
    {
      "id": "br_myeongdong_central",
      "slug": "myeongdong-central",
      "displayOrder": 1,
      "enabled": true,
      "isNew": false,
      "name": { "en": "Wangbijib Myeongdong Central Branch", "ko": "왕비집 명동 센터점" },
      "description": { "en": "...", "ko": "..." },
      "address": "2nd Floor, 45 Myeongdong 8na-gil, Jung District, Seoul",
      "googleMapLink": "https://maps.google.com/?q=...",
      "maxPax": 38,
      "cutoffHours": 6,
      "maxAdvanceDays": 21,
      "promoText": "🧀 Free Grilling Cheese on BBQ meat orders"
    }
  ]
}
```

### 4.2 `GET /public/branches/:slug/availability?date=YYYY-MM-DD&pax=N`
지점 슬롯 마스터·기본 정원·일자별 오버라이드·휴무일 및 현재 확정/결제대기 예약 팀 수를 합산해 시간대별 가용 상태를 반환한다.

- **Query Params:** `date` (필수, `YYYY-MM-DD`), `pax` (필수, 정수 `1..79`)
- **주요 에러:** `400 MAX_PAX_EXCEEDED`, `404 NOT_FOUND` (지점 없음)

**Response `200 OK`**
```json
{
  "data": {
    "branchSlug": "myeongdong-main",
    "date": "2026-12-24",
    "pax": 10,
    "isHoliday": false,
    "depositRequired": true,
    "depositAmountUsd": 100,
    "slots": [
      { "slotTime": "11:30", "remainingTeams": 3, "status": "AVAILABLE" },
      { "slotTime": "15:00", "remainingTeams": 0, "status": "BREAK_TIME" },
      { "slotTime": "18:30", "remainingTeams": 0, "status": "FULL" },
      { "slotTime": "21:30", "remainingTeams": 0, "status": "CLOSED" }
    ]
  }
}
```
- `slots[].status`: `AVAILABLE` | `FULL` | `BREAK_TIME` | `CLOSED`

### 4.3 `POST /public/reservations`
트랜잭션 내 PostgreSQL 슬롯 단위 Advisory Lock(`pg_advisory_xact_lock`, `data-model.md` 5.2절 참조)으로 오버부킹을 방지한다. 중복 클릭·네트워크 재시도 방지를 위해 요청 헤더 `Idempotency-Key`(UUID)를 지원한다.
- **`pax < 9`:** 즉시 `status = "CONFIRMED"`, `depositStatus = "NA"`로 저장하고 확인 이메일(관리 링크 포함) 발송.
- **`pax >= 9`:** `status = "PENDING_PAYMENT"`, `depositStatus = "PENDING"`으로 생성(15분 TTL)하고 PayPal Order(`intent: "AUTHORIZE"`)를 생성해 `paypal.orderId` 반환.

**Request**
```json
{
  "branchSlug": "myeongdong-central",
  "reservedDate": "2026-12-24",
  "slotTime": "18:30",
  "pax": 10,
  "guestName": "Jane Doe",
  "guestEmail": "jane.doe@example.com",
  "guestPhone": "+1-415-555-0199",
  "notes": "Window seat if possible",
  "locale": "en",
  "turnstileToken": "0.xxx..."
}
```

**Response `201 Created` (`pax >= 9` 예시)**
```json
{
  "data": {
    "reservationCode": "WBJ-20261224-8K3P",
    "status": "PENDING_PAYMENT",
    "depositStatus": "PENDING",
    "depositAmountUsd": 100,
    "paymentExpiresAt": "2026-11-30T06:19:15.000Z",
    "paypal": {
      "orderId": "5O190127TN364715T",
      "currency": "USD",
      "amount": "100.00"
    }
  }
}
```
- `pax < 9`인 경우 `status: "CONFIRMED"`, `depositStatus: "NA"`, `paypal: null`을 반환한다. (보안상 `manageToken` 원문은 응답에 노출하지 않고 확인 이메일로만 전달하거나, 최초 완료 화면 조회용 단기 세션에 한해 제한적으로 처리한다.)
- **주요 에러:** `400 VALIDATION_ERROR`, `400 MAX_PAX_EXCEEDED`, `400 TURNSTILE_FAILED`, `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `429 RATE_LIMITED`

### 4.4 `POST /public/reservations/:code/paypal/authorize`
프론트엔드 PayPal JS SDK 승인 완료 후 호출한다. 백엔드가 PayPal `POST /v2/checkout/orders/{orderId}/authorize`를 실행하고 결과를 검증한 뒤 `PENDING_PAYMENT` → `CONFIRMED`, `depositStatus = "AUTHORIZED"`로 전이하고 확인 이메일을 발송한다.
- **TTL 만료 경합 방어:** 15분 TTL 만료 직후 요청이 도착해 이미 `CANCELLED`/`EXPIRED` 상태인 경우(또는 PayPal 승인이 뒤늦게 성사된 경우), 백엔드는 해당 `authorizationId`에 대해 즉시 PayPal `Void` API를 호출해 카드 홀드를 자동 해제하고 `409 PAYMENT_TTL_EXPIRED`를 반환한다.

**Request**
```json
{
  "orderId": "5O190127TN364715T"
}
```

**Response `200 OK`**
```json
{
  "data": {
    "reservationCode": "WBJ-20261224-8K3P",
    "status": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "payment": {
      "authorizationId": "0VF52814937998046",
      "amountUsd": 100,
      "status": "AUTHORIZED",
      "expiresAt": "2026-12-29T06:05:00.000Z"
    }
  }
}
```
- **주요 에러:** `404 NOT_FOUND`, `409 PAYMENT_TTL_EXPIRED`, `422 PAYMENT_AUTHORIZATION_FAILED`

### 4.5 `GET /public/manage/:token`
URL의 불투명 관리 토큰을 SHA-256 해싱해 `reservations.manage_token_hash`와 매칭한다.

**Response `200 OK`**
```json
{
  "data": {
    "reservationCode": "WBJ-20261224-8K3P",
    "branch": { "slug": "myeongdong-central", "name": { "en": "Wangbijib Myeongdong Central Branch", "ko": "왕비집 명동 센터점" } },
    "reservedDate": "2026-12-24",
    "slotTime": "18:30",
    "pax": 10,
    "guestName": "Jane Doe",
    "guestEmail": "jane.doe@example.com",
    "guestPhone": "+1-415-555-0199",
    "notes": "Window seat if possible",
    "locale": "en",
    "status": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "depositAmountUsd": 100,
    "canModify": true,
    "canCancel": true,
    "cutoffAt": "2026-12-24T07:30:00.000Z"
  }
}
```
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`

### 4.6 `PATCH /public/manage/:token`
마감 시간(`cutoffHours`) 이내의 `CONFIRMED` 예약에 대해 날짜·시간·인원·요청사항을 변경한다.
- 날짜/시간 변경 시 단일 트랜잭션 내에서 변경 전/후 슬롯 키를 정렬 순서대로 `pg_advisory_xact_lock` 획득 후 신규 슬롯 정원을 원자적으로 검증한다(신규 슬롯 마감 시 롤백되어 기존 슬롯이 유지됨).
- **보증금 차액 처리 규칙:**
  - **구간 상승** (예: 8인→10인, 10인→20인): 추가 가승인이 필요하므로 `409 DEPOSIT_REQUIRED`를 반환한다(기존 예약 취소 후 재예약 유도).
  - **9인 이상 구간 내 축소** (예: 25인 `$200` → 12인 `$100`): PayPal 가승인은 부분 해제가 불가하므로 기존 홀드를 유지하되 `reservations.deposit_amount`를 변경 인원 기준으로 갱신한다(정상 방문 시 전액 `Void` 수수료 0원, 노쇼 시 변경된 보증금 금액만 부분 매입 가능).
  - **9인 이상 → 8인 이하 축소:** 기존 `AUTHORIZED` 홀드를 PayPal `Void` API로 자동 해제(`depositStatus = "VOIDED"`)한 뒤 변경을 확정한다(`Void` 실패 시 변경을 커밋하지 않고 에러 반환).

**Request**
```json
{
  "reservedDate": "2026-12-25",
  "slotTime": "19:00",
  "pax": 10,
  "notes": "Allergic to peanuts"
}
```
- **Response `200 OK`:** 갱신된 예약 상세(`GET /public/manage/:token`과 동일 구조) + 변경 안내 이메일 발송.
- **주요 에러:** `400 MAX_PAX_EXCEEDED`, `404 INVALID_MANAGE_TOKEN`, `409 CUTOFF_EXCEEDED`, `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `409 DEPOSIT_REQUIRED`

### 4.7 `POST /public/manage/:token/cancel`
마감 시간 이내의 예약을 `CANCELLED`로 변경한다. `depositStatus === "AUTHORIZED"`인 경우 PayPal `Void` API를 자동 호출해 홀드를 즉시 해제(`depositStatus = "VOIDED"`)하고 취소 확인 이메일을 발송한다.

**Request** (선택)
```json
{
  "reason": "Schedule changed"
}
```
**Response `200 OK`**
```json
{
  "data": {
    "reservationCode": "WBJ-20261224-8K3P",
    "status": "CANCELLED",
    "depositStatus": "VOIDED",
    "cancelledAt": "2026-11-30T06:10:00.000Z"
  }
}
```
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`, `409 CUTOFF_EXCEEDED`

### 4.8 `POST /public/manage/resend-link`
관리 링크 분실 시 예약번호와 이메일이 일치하면 관리 링크를 재발송한다. 계정 열거(Enumeration) 방지를 위해 일치 여부와 무관하게 동일한 `200 OK` 메시지를 반환한다.

**Request**
```json
{
  "reservationCode": "WBJ-20261224-8K3P",
  "guestEmail": "jane.doe@example.com",
  "turnstileToken": "0.xxx..."
}
```
**Response `200 OK`**
```json
{
  "data": {
    "message": "If a matching reservation exists, a management link has been sent to the email address."
  }
}
```
- **주요 에러:** `400 TURNSTILE_FAILED`, `429 RATE_LIMITED`

---

## 5. 관리자 인증 및 권한 (`/api/v1/admin/auth/...`)

### 5.1 Google · Kakao 간편가입 → 관리자 승인 워크플로우

1. **간편 로그인 / 가입 신청:** 직원이 `admin.wangbijib-restaurant.com/login`에서 **Google** 또는 **Kakao** OAuth 인증(일회성 `state` CSRF 검증 포함)을 완료하고 인가 코드(`code`, `redirectUri`, `state`)를 `POST /admin/auth/google` 또는 `POST /admin/auth/kakao`로 전달한다.
2. **계정 조회 / 자동 가입 신청:**
   - `user_oauth_accounts(provider, provider_user_id)`로 기존 계정을 우선 조회한다.
   - 미연동 시 제공자가 **인증 완료된 이메일**(Google `email_verified === true`, Kakao `is_email_verified === true && is_email_valid === true`)을 반환한 경우에만 동일 `email`의 기존 `admin_users`와 자동 연결한다(미인증 이메일 기준 자동 연결 금지).
   - Kakao가 이메일을 제공하지 않으면 `email = NULL`인 신규 `PENDING` 계정을 생성해 `(provider='kakao', provider_user_id)`로 식별한다.
   - 미등록 신규 사용자라면 `admin_users`에 `approval_status = 'PENDING'`, `role = 'VIEWER'`로 자동 생성하고 OAuth 계정을 연결한다. (단, 환경변수 `BOOTSTRAP_ADMIN_EMAIL`과 일치하는 인증된 이메일의 최초 슈퍼 관리자는 즉시 `APPROVED` + `ADMIN`으로 자동 승인)
3. **승인 상태별 응답:**
   - `APPROVED`: `admin_sessions` 레코드 생성 및 `HttpOnly` 세션 쿠키 발급 → 콘솔 정상 진입
   - `PENDING`: 세션 미발급, `403 ACCOUNT_PENDING_APPROVAL` 반환 → 프론트엔드는 `/pending`(승인 대기 안내) 표시, `ADMIN` 상단 알림(Bell)에 승인 대기 건수 노출
   - `REJECTED` / `DISABLED`: 세션 미발급, `403 ACCOUNT_REJECTED` 또는 `403 ACCOUNT_DISABLED` 반환 → `/denied` 표시
4. **세션 보안:**
   - 쿠키 속성: `HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.wangbijib-restaurant.com` (쿠키명: 운영 `wbj_sid`, 개발 `wbj_dev_sid`로 분리)
   - DB `admin_sessions` 테이블에 세션 토큰 해시(`token_hash`)를 보관하며, `ADMIN`이 계정을 `DISABLED` 처리하거나 권한을 변경하면 해당 사용자의 활성 세션을 즉시 `revoked_at = NOW()`로 무효화한다. 만료/폐기 후 30일이 지난 세션 행은 일일 배치로 정리한다.
   - 상태 변경 요청(`POST`/`PATCH`/`PUT`/`DELETE`)은 `Origin`/`Referer` 화이트리스트 검증으로 CSRF를 차단한다.

### 5.2 RBAC (역할 및 지점 권한)

| 역할 (`role`) | 허용 범위 |
|---|---|
| `ADMIN` | 전 지점 조회·수정, 지점 생성, 가입 승인·거절 및 사용자·권한 관리, 감사 로그 조회 등 모든 기능 |
| `MANAGER` | `user_branch_permissions`에 할당된 지점의 예약·보증금·슬롯·중복·메일 템플릿 조회 및 수정 |
| `VIEWER` | `user_branch_permissions`에 할당된 지점의 데이터 **조회(GET) 전용** (모든 변경 요청 `403 FORBIDDEN`) |

할당되지 않은 지점의 리소스에 접근하면 `403 FORBIDDEN_BRANCH`를 반환한다.

### 5.3 엔드포인트

| Method | Path | 인증 | 설명 |
|---|---|---|---|
| `POST` | `/admin/auth/google` | 없음 | Google OAuth `code` 검증 → 기존 승인 계정은 세션 쿠키 발급, 신규 계정은 `PENDING` 가입 신청 생성 |
| `POST` | `/admin/auth/kakao` | 없음 | Kakao OAuth `code` 검증 → 기존 승인 계정은 세션 쿠키 발급, 신규 계정은 `PENDING` 가입 신청 생성 |
| `POST` | `/admin/auth/logout` | Admin 세션 | 현재 `admin_sessions` 레코드 무효화(`revoked_at`) 및 쿠키 제거 |
| `GET` | `/admin/auth/me` | Admin 세션 | 로그인 사용자 정보, `role`, `approvalStatus`, 허용 `branchIds` 조회 |

**`GET /admin/auth/me` Response `200 OK`**
```json
{
  "data": {
    "id": "usr_01",
    "email": "manager@wangbijib.com",
    "name": "김매니저",
    "role": "MANAGER",
    "approvalStatus": "APPROVED",
    "providers": ["google"],
    "branchIds": ["br_myeongdong_1", "br_myeongdong_2"]
  }
}
```

---

## 6. 관리자 예약 관리 API (`/api/v1/admin/reservations/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/notifications/summary` | `VIEWER` | GNB 실시간 알림(Bell) 배지 카운트 요약 조회 (중복·바운스·결제대기·만료임박·방문임박·`ADMIN` 전용 가입대기) |
| `GET` | `/admin/reservations` | `VIEWER` | 예약 목록 필터·검색·페이지네이션 조회 |
| `GET` | `/admin/reservations/:id` | `VIEWER` | 예약 상세 + 결제·중복그룹·이메일 로그 조회 |
| `PATCH` | `/admin/reservations/:id` | `MANAGER` | 예약 정보(일시·인원·메모·이메일) 수정 |
| `PATCH` | `/admin/reservations/:id/status` | `MANAGER` | 예약 상태 변경 (`CONFIRMED`/`VISITED`/`CANCELLED`/`NO_SHOW`) |
| `PATCH` | `/admin/reservations/:id/read` | `MANAGER` | 예약 읽음(`isRead = true`) 처리 |
| `POST` | `/admin/reservations/:id/notify/telegram` | `MANAGER` | 해당 예약의 매장 텔레그램 채널 알림 수동 재발송 (`messageSentAt = NOW()` 갱신, `internalNotes` 포함 · `privateNotes` 제외) |
| `POST` | `/admin/reservations/:id/deposit/void` | `MANAGER` | PayPal 보증금 가승인 홀드 해제 (`Void`) |
| `POST` | `/admin/reservations/:id/deposit/capture` | `MANAGER` | 노쇼 확정 시 PayPal 보증금 매입 (`Capture`) |
| `POST` | `/admin/reservations/:id/email/correct-and-resend` | `MANAGER` | 바운스/오타 이메일 교정 및 확인 메일 재발송 |
| `POST` | `/admin/reservations/:id/email/send-template` | `MANAGER` | 템플릿 기반 고객 안내 메일 발송 |

### 6.1 `GET /admin/reservations`
- **Query Params:**
  - `branchIds`: 콤마 구분 지점 ID 다중 필터 (생략 시 권한 내 전체 지점, 단일 `branchId` 별칭 허용)
  - `dateType`: `reserved` (기본, 방문일 기준) | `requested` (예약요청일 기준)
  - `dateFrom`, `dateTo`: `YYYY-MM-DD` (날짜 범위)
  - `status`: 콤마 구분 다중 필터 (예: `CONFIRMED,PENDING_PAYMENT`)
  - `depositStatus`: 콤마 구분 다중 필터
  - `emailBounceStatus`: `NONE` | `BOUNCED` | `CORRECTED`
  - `hasDuplicate`: `true` | `false` (활성 중복 그룹 소속 여부)
  - `search`: 예약번호, 고객명, 이메일, 전화번호, 메모 부분 일치 검색
  - `unreadOnly`: `true` | `false`
  - `page` (기본 `1`), `pageSize` (기본 `50`, 최대 `200`)

### 6.2 `GET /admin/reservations/:id`
예약 본체와 함께 연관 결제 이력(`payments`), 소속 중복 그룹(`duplicateGroup`), 발송/바운스 이력(`emailLogs`)을 한 번에 반환한다.

**Response `200 OK`**
```json
{
  "data": {
    "id": "res_01HZX...",
    "reservationCode": "WBJ-20261224-8K3P",
    "branchId": "br_myeongdong_central",
    "reservedDate": "2026-12-24",
    "slotTime": "18:30",
    "bookingRequestedAt": "2026-11-30T06:04:15.000Z",
    "pax": 10,
    "guestName": "Jane Doe",
    "guestEmail": "jane.doe@example.com",
    "guestPhone": "+1-415-555-0199",
    "guestCountryCode": "US",
    "locale": "en",
    "status": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "depositAmountUsd": 100,
    "notes": "Window seat if possible",
    "internalNotes": "VIP 소개",
    "privateNotes": "",
    "isRead": true,
    "emailBounceStatus": "NONE",
    "messageSentAt": "2026-12-23T09:00:00.000Z",
    "payments": [
      {
        "id": "pay_01",
        "provider": "paypal",
        "orderId": "5O190127TN364715T",
        "authorizationId": "0VF52814937998046",
        "amountUsd": 100,
        "status": "AUTHORIZED",
        "expiresAt": "2026-12-29T06:05:00.000Z"
      }
    ],
    "duplicateGroup": null,
    "emailLogs": [
      {
        "id": "eml_01",
        "templateId": "tpl_confirm",
        "recipientEmail": "jane.doe@example.com",
        "subject": "Reservation Confirmed — Wangbijib",
        "provider": "brevo",
        "status": "DELIVERED",
        "errorMessage": null,
        "sentAt": "2026-11-30T06:05:10.000Z",
        "bouncedAt": null
      }
    ]
  }
}
```

### 6.3 `PATCH /admin/reservations/:id`
예약 날짜·시간·인원·고객 이메일·요청사항(`notes`)·내부 메모(`internalNotes`)·비공개 메모(`privateNotes`)를 부분 수정한다. 변경 전/후 diff는 `activity_logs`에 자동 기록된다.

### 6.4 `PATCH /admin/reservations/:id/status`
예약 상태를 변경한다. 보증금 홀드(`AUTHORIZED`)가 있는 예약은 `depositAction` 옵션으로 상태 변경과 동시에 결제 처리를 묶거나, 별도 `/deposit/void`, `/deposit/capture` 엔드포인트를 명시적으로 호출할 수 있다.

**Request**
```json
{
  "status": "VISITED",
  "depositAction": "VOID",
  "reason": "정상 방문 완료"
}
```
- `status`: `CONFIRMED` | `VISITED` | `CANCELLED` | `NO_SHOW`
- `depositAction` (선택): `NONE` (기본) | `VOID` (`VISITED`/`CANCELLED` 시) | `CAPTURE` (`NO_SHOW` 시)

### 6.5 `POST /admin/reservations/:id/deposit/void` & `.../capture`
- **`.../deposit/void`:** PayPal `POST /v2/payments/authorizations/{authorizationId}/void` 호출 → `payment.status = "VOIDED"`, `reservation.depositStatus = "VOIDED"`. (실제 매입 없음, 수수료 0원)
- **`.../deposit/capture`:** PayPal `POST /v2/payments/authorizations/{authorizationId}/capture` 호출 → `payment.status = "CAPTURED"`, `reservation.depositStatus = "CAPTURED"`.
- 두 엔드포인트 모두 멱등하게 동작하며, 이미 동일 상태로 처리된 경우 `409 CONFLICT`를 반환한다.

### 6.6 `POST /admin/reservations/:id/email/correct-and-resend`
바운스 또는 도메인 오타(`gmial.com` 등) 이메일을 교정하고 확인 메일(기존 관리 링크 포함)을 재발송한다. 이메일 주소 갱신, `emailBounceStatus = "CORRECTED"` 전환 및 발송 로그 기록을 일관되게 처리한다.

**Request**
```json
{
  "newEmail": "jane.doe@gmail.com"
}
```
**Response `200 OK`**
```json
{
  "data": {
    "reservationId": "res_01HZX...",
    "guestEmail": "jane.doe@gmail.com",
    "emailLogId": "eml_02"
  }
}
```

### 6.7 `POST /admin/reservations/:id/email/send-template`
선택한 메일 템플릿으로 고객에게 안내 메일을 발송한다. 대체 지점 안내(`altBranchId`) 지정 시 백엔드가 해당 지점의 영문명·주소·구글맵 링크를 검증·주입하며 필수 정보가 누락된 경우 `400 VALIDATION_ERROR`를 반환한다.
- **치환 변수(`[[...]]`) 호환성:** 레거시 시트에서 이관된 기존 템플릿이 그대로 동작하도록 `[[customer_name]]`, `[[pax]]`, `[[reservation_date]]`, `[[reservation_time]]`, `[[branch_name_en]]`, `[[branch_address]]`, `[[branch_google_link]]`, `[[deposit_amount]]`, `[[alt_branch_name_en]]`, `[[alt_branch_address]]`, `[[alt_branch_google_link]]`, `[[duplicate_reservation_list]]`, `[[duplicate_count]]`를 기본 지원하고, 신규 시스템 변수 `[[reservation_code]]`, `[[manage_url]]`을 추가 지원한다.

**Request**
```json
{
  "templateId": "tpl_alt_branch",
  "altBranchId": "br_myeongdong_2",
  "variables": {
    "customNote": "2호점은 도보 3분 거리입니다."
  }
}
```

---

## 7. 관리자 지점·휴무·슬롯 API

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/branches` | `VIEWER` | 지점 목록 조회 (권한 범위 내) |
| `POST` | `/admin/branches` | `ADMIN` | 신규 지점 등록 |
| `PATCH` | `/admin/branches/:id` | `MANAGER` | 지점 정보·정책(`maxPax`, `cutoffHours`, `maxAdvanceDays`, `telegramChatId`, 주소, 프로모션) 수정 |
| `GET` | `/admin/holidays` | `VIEWER` | 대한민국 공휴일(`public_holidays`) 목록 조회 (`?year=YYYY` 또는 `?from=&to=`) |
| `POST` | `/admin/holidays` | `MANAGER` | 공휴일 등록 (`{ holidayDate: "YYYY-MM-DD", name: "설날" }`) |
| `DELETE` | `/admin/holidays/:date` | `MANAGER` | 공휴일 삭제 (`:date`는 `YYYY-MM-DD`, `public_holidays` PK) |
| `GET` | `/admin/slots/masters` | `VIEWER` | 표준 시간대 마스터 목록 조회 (`11:30`, `12:00` 등) |
| `POST` | `/admin/slots/masters` | `ADMIN` | 시간대 마스터 추가 |
| `PATCH` | `/admin/slots/masters/:id` | `ADMIN` | 시간대 마스터 수정/활성 전환 |
| `GET` | `/admin/slots/defaults` | `VIEWER` | 지점별 기본 슬롯 정원 조회 (`?branchId=`) |
| `PUT` | `/admin/slots/defaults` | `MANAGER` | 지점별 기본 슬롯 정원 일괄 저장 |
| `GET` | `/admin/slots/overrides` | `VIEWER` | 특정 지점·기간의 일자별 슬롯 오버라이드 조회 (`?branchId=&dateFrom=&dateTo=`) |
| `PUT` | `/admin/slots/overrides` | `MANAGER` | 특정 일자 슬롯 오버라이드 일괄 저장 (지점별 임시 휴무는 `capacity: 0, enabled: true`로 처리) |

### 7.1 `PUT /admin/slots/overrides` 동작 규칙
특정 지점·날짜의 시간대별 정원(`capacity`)·적용 여부(`enabled`)·사유(`reason`)를 일괄 갱신한다. 기존 `wangbijib-rms-admin`의 최적화 규칙을 계승하여, **요청된 값이 해당 지점의 기본 슬롯(`slot_defaults`)과 동일한 항목은 오버라이드 테이블에서 자동 삭제**한다.
- **마감 vs 폴백 주의 (`data-model.md` 5.1절 일치):** 특정 시간대를 마감하려면 `capacity: 0, enabled: true`로 저장한다. `enabled: false`는 오버라이드를 무시하고 `slot_defaults`로 폴백한다.

**Request**
```json
{
  "branchId": "br_myeongdong_central",
  "overrideDate": "2026-12-24",
  "slots": [
    { "slotMasterId": "sm_1800", "capacity": 6, "enabled": true, "reason": "크리스마스 증원" },
    { "slotMasterId": "sm_1830", "capacity": 0, "enabled": true, "reason": "단체 대관 마감" }
  ]
}
```

---

## 8. 관리자 중복 예약·메일 템플릿·바운스·사용자·감사 로그 API

### 8.1 중복 예약 그룹 (`/api/v1/admin/duplicates/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/duplicates` | `VIEWER` | 중복 의심 그룹 목록 조회 (`?status=ACTIVE&branchId=`) |
| `POST` | `/admin/duplicates/manual` | `MANAGER` | 예약 ID 목록을 수동 중복 그룹(`MANUAL`)으로 묶기 |
| `POST` | `/admin/duplicates/:groupId/clear` | `MANAGER` | 중복 아님 처리 (`status = "CLEARED"`) |
| `DELETE` | `/admin/duplicates/:groupId/members/:reservationId` | `MANAGER` | 그룹에서 특정 예약 제외 (잔여 멤버 1건 이하 시 그룹 자동 정리) |
| `POST` | `/admin/duplicates/:groupId/send-mail` | `MANAGER` | 고객에게 중복 확인 안내 메일 발송 및 `mailSentAt` 기록 |

**`POST /admin/duplicates/manual` Request**
```json
{
  "reservationIds": ["res_01", "res_02"]
}
```

### 8.2 메일 템플릿 (`/api/v1/admin/mail-templates/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/mail-templates` | `VIEWER` | 메일 템플릿 전체 조회 |
| `POST` | `/admin/mail-templates` | `MANAGER` | 신규 템플릿 생성 |
| `PATCH` | `/admin/mail-templates/:id` | `MANAGER` | 템플릿 제목·본문·언어 수정 |
| `DELETE` | `/admin/mail-templates/:id` | `MANAGER` | 템플릿 삭제 |

### 8.3 바운스 이메일 조회 (`/api/v1/admin/emails/bounced`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/emails/bounced` | `VIEWER` | 반송(Bounce)·발송 실패 예약 목록 및 오타 교정 추천 도메인 조회 (`?branchId=&resolved=false`) |

### 8.4 사용자 및 가입 승인·지점 권한 관리 (`/api/v1/admin/users/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/users` | `ADMIN` | 관리자 계정 및 지점 권한 목록 조회 (`?approvalStatus=PENDING\|APPROVED\|REJECTED\|DISABLED`) |
| `POST` | `/admin/users` | `ADMIN` | 사전 등록 관리자 계정 생성 (`email`, `name`, `role`, `branchIds` — 즉시 `APPROVED`) |
| `POST` | `/admin/users/:id/approve` | `ADMIN` | `PENDING` 가입 신청 승인 (`role`, `branchIds` 지정 → `APPROVED`) |
| `POST` | `/admin/users/:id/reject` | `ADMIN` | `PENDING` 가입 신청 거절 (`REJECTED`) |
| `PATCH` | `/admin/users/:id` | `ADMIN` | 역할·지점 권한·상태(`DISABLED` 전환 시 활성 세션 즉시 무효화) 수정 |

**`POST /admin/users/:id/approve` Request**
```json
{
  "role": "MANAGER",
  "branchIds": ["br_myeongdong_1"]
}
```

### 8.5 활동 감사 로그 (`/api/v1/admin/activity-logs`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/activity-logs` | `ADMIN` | 작업 이력 필터 조회 (`?actorType=&actorId=&targetType=&targetId=&action=&status=&search=&dateFrom=&dateTo=&page=&pageSize=`) |

### 8.6 예약 통계 (`/api/v1/admin/analytics`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/analytics/overview` | `VIEWER` | 기간·지점별 예약율(슬롯 점유율), 노쇼율·방문율·취소율, 전화번호 국가코드 기준 국가별 예약 분포, 시계열 추이 조회 (`?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD&branchId=&groupBy=day\|week\|month`) |

- `MANAGER`/`VIEWER`는 본인에게 허용된 지점(`user_branch_permissions`) 범위로 자동 필터링되며, 미허용 `branchId` 지정 시 `403 FORBIDDEN_BRANCH`를 반환한다.
- **산출 기준:**
  - `bookingRate` (예약율): 기간 내 활성 예약 팀 수(`CONFIRMED`+`VISITED`+`NO_SHOW`) ÷ 기간 내 가용 슬롯 총합(`slot_overrides` > `slot_defaults` > `slot_masters` 기준, `time_rules` 휴무/브레이크타임 제외)
  - `noShowRate` (노쇼율): `NO_SHOW` ÷ (`VISITED` + `NO_SHOW`) (방문 결과 확정 건 기준)
  - `byCountry`: 예약 생성·수정·마이그레이션 시 `guest_phone`을 `libphonenumber-js`로 파싱(`+1` 등 공통 국가번호는 지역번호 기준 구분)해 저장한 `guest_country_code`(ISO 3166-1 alpha-2) 기준 집계. 국가 식별 불가·비정상 번호는 기본 국가 추정 없이 `UNKNOWN`(이상 데이터)으로 분류

**`GET /admin/analytics/overview` Response (`200 OK`)**
```json
{
  "data": {
    "period": { "dateFrom": "2026-11-01", "dateTo": "2026-11-30", "groupBy": "day" },
    "summary": {
      "totalReservations": 1420,
      "totalPax": 5180,
      "totalSlotCapacity": 2100,
      "bookingRate": 0.676,
      "visitedCount": 1180,
      "noShowCount": 62,
      "cancelledCount": 178,
      "noShowRate": 0.050,
      "cancelRate": 0.125,
      "depositCapturedUsd": 400
    },
    "byBranch": [
      { "branchId": "br_jongno", "branchNameKo": "종로점", "bookedTeams": 310, "slotCapacity": 420, "bookingRate": 0.738, "noShowRate": 0.042 }
    ],
    "bySlotTime": [
      { "slotTime": "18:00", "bookedTeams": 290, "slotCapacity": 320, "bookingRate": 0.906 }
    ],
    "byCountry": [
      { "countryCode": "US", "reservations": 380, "pax": 1420, "share": 0.268 },
      { "countryCode": "TW", "reservations": 295, "pax": 1110, "share": 0.208 },
      { "countryCode": "JP", "reservations": 240, "pax": 780, "share": 0.169 },
      { "countryCode": "UNKNOWN", "reservations": 45, "pax": 150, "share": 0.032 }
    ],
    "trend": [
      { "bucket": "2026-11-01", "reservations": 48, "pax": 176, "visited": 41, "noShow": 2, "cancelled": 5, "bookingRate": 0.686 }
    ]
  }
}
```

---

## 9. 외부 Webhook API (`/webhooks/...`)

Webhook 엔드포인트는 외부 서비스의 비동기 재전송을 고려해 **이벤트 ID 기준 멱등성(Idempotency)**을 보장한다.

| Method | Path | 검증 방식 | 처리 내용 |
|---|---|---|---|
| `POST` | `/webhooks/paypal` | PayPal Webhook 서명 헤더 검증 (`PAYPAL-TRANSMISSION-SIG` 등 + `PAYPAL_WEBHOOK_ID`) | 결제 상태 비동기 동기화 |
| `POST` | `/webhooks/email` | Brevo/Resend Webhook 서명 또는 Secret 검증 | 이메일 도달/바운스 상태 반영 |

> **매장 직원 텔레그램 자동 알림 (Outbound Bot API):** 기존 GAS의 반자동 카카오톡 단톡방 공유(`Kakao.Share`) 및 `/webhooks/alimtalk` 콜백을 제거하고, 백엔드에서 Telegram Bot API(`sendMessage`)로 비동기 자동 발송한다.
> - **예약 이벤트 (신규 확정·변경·취소·보증금 상태 변경):** 해당 지점 채널(`branches.telegram_chat_id`) + 본사 통합 채널(`TELEGRAM_CHAT_ID_HQ`) **2곳 동시 발송** (지점 채널 미설정 시 본사 채널 단독 발송)
> - **운영 이슈 (이메일 바운스·중복 예약 감지·직원 가입 승인 대기):** 본사 통합 채널(`TELEGRAM_CHAT_ID_HQ`) 단독 발송
> - 알림 발송 실패가 예약 트랜잭션을 롤백하지 않으며, 실패 시 `activity_logs`에 기록 후 콘솔에서 `POST /admin/reservations/:id/notify/telegram`으로 재발송할 수 있다.

### 9.1 `POST /webhooks/paypal`
처리 대상 이벤트:
- `PAYMENT.AUTHORIZATION.CREATED` → 대상 예약이 이미 TTL 만료(`CANCELLED`/`EXPIRED`)된 경우 카드 홀드 방치 방지를 위해 즉시 PayPal `Void` API를 호출해 해제하고 감사 로그 기록
- `PAYMENT.AUTHORIZATION.VOIDED` → `reservation_payments.status = "VOIDED"`, `reservations.deposit_status = "VOIDED"`
- `PAYMENT.CAPTURE.COMPLETED` → `reservation_payments.status = "CAPTURED"`, `reservations.deposit_status = "CAPTURED"`
- `PAYMENT.AUTHORIZATION.EXPIRED` → `reservation_payments.status = "EXPIRED"`, `reservations.deposit_status = "EXPIRED"` (29일 만료 시 관리자 확인용 상태 반영)

이미 처리된 `event.id`는 재처리 없이 `200 OK`를 반환한다. 서명 검증 실패 시 `401 UNAUTHORIZED`를 반환한다.

### 9.2 `POST /webhooks/email`
Brevo 또는 Resend의 `delivered`, `hard_bounce`, `soft_bounce`, `blocked` 이벤트를 수신해 `email_logs`를 갱신한다. 바운스 발생 시 해당 예약의 `reservations.email_bounce_status`를 업데이트해 관리자 콘솔 바운스 목록에 즉시 노출되도록 한다.


---

## 10. 표준 에러 코드 및 HTTP 상태 코드

| Error Code | HTTP | 발생 상황 |
|---|---|---|
| `VALIDATION_ERROR` | `400` | 필수 파라미터 누락, 날짜/이메일 형식 오류, 대체 지점 필수 정보 누락 |
| `MAX_PAX_EXCEEDED` | `400` | 전역 상한(79명) 또는 지점 `maxPax` 초과 |
| `TURNSTILE_FAILED` | `400` | Cloudflare Turnstile 봇 검증 토큰 누락 또는 실패 |
| `UNAUTHORIZED` | `401` | 관리자 미로그인, 세션 만료, Webhook 서명 검증 실패 |
| `FORBIDDEN` | `403` | 역할 권한 부족 (예: `VIEWER`의 수정 요청, 비 `ADMIN`의 사용자 관리) |
| `FORBIDDEN_BRANCH` | `403` | 할당되지 않은 지점의 예약/슬롯 접근 시도 |
| `ACCOUNT_PENDING_APPROVAL` | `403` | 간편가입 신청 완료 후 본사 관리자 승인 대기 중 (`PENDING`) |
| `ACCOUNT_REJECTED` | `403` | 가입 신청이 거절된 계정 (`REJECTED`) |
| `ACCOUNT_DISABLED` | `403` | 관리자에 의해 비활성화된 계정 (`DISABLED`) |
| `NOT_FOUND` | `404` | 존재하지 않는 지점·예약·템플릿·중복 그룹 |
| `INVALID_MANAGE_TOKEN` | `404` | 유효하지 않거나 폐기된 고객 관리 토큰 |
| `SLOT_FULL` | `409` | 해당 시간대 잔여 예약 가능 팀 수 소진 |
| `BRANCH_CLOSED` | `409` | 휴무일 또는 브레이크타임/영업 마감 시간대 예약 시도 |
| `CUTOFF_EXCEEDED` | `409` | 지점 `cutoffHours` 경과로 고객 셀프 변경/취소 불가 |
| `DEPOSIT_REQUIRED` | `409` | 예약 변경으로 보증금 구간 상승(추가 가승인 필요) |
| `PAYMENT_TTL_EXPIRED` | `409` | 15분 결제 대기 시간 초과로 `PENDING_PAYMENT` 예약 만료 |
| `CONFLICT` | `409` | 이미 취소/방문 완료된 예약 변경, 이미 처리된 Void/Capture 재호출 |
| `PAYMENT_AUTHORIZATION_FAILED` | `422` | PayPal 카드 가승인 거절 또는 결제 금액 불일치 |
| `RATE_LIMITED` | `429` | IP 또는 엔드포인트별 호출 한도 초과 (`Retry-After` 헤더 포함) |
| `INTERNAL_ERROR` | `500` | 예기치 못한 서버 내부 오류 |

---

## 11. 보안 및 Rate Limiting 정책

### 11.1 보안 원칙

- **CORS:** 운영 `https://booking.wangbijib-restaurant.com`·`https://admin.wangbijib-restaurant.com`(개발 `dev-booking.`·`dev-admin.`) Origin만 명시적으로 허용한다.
- **비회원 관리 토큰:** 최소 32바이트 CSPRNG 토큰을 발급하며 DB에는 SHA-256 해시(`manage_token_hash`)만 저장한다. 예약번호 단독으로 조회·변경·취소할 수 없다.
- **동시성 제어:** 예약 생성·변경 시 PostgreSQL 트랜잭션과 슬롯 단위 Advisory Lock(`pg_advisory_xact_lock`)으로 오버부킹을 원천 차단한다.
- **감사 추적:** 관리자 변경 요청(예약 수정, 상태/보증금 변경, 슬롯/지점/사용자 설정, 메일 발송)은 `activity_logs`에 수행자(`actor_id`), 변경 전/후 스냅샷과 함께 기록한다.
- **개인정보 보호:** 공개 API 에러 메시지나 Magic Link 재발송 응답에서 타인의 이메일·예약 존재 여부를 추론할 수 없도록 응답을 일관화한다.

### 11.2 Rate Limiting 기준

| 대상 엔드포인트 | 기본 한도 (IP 기준) | 추가 보호 |
|---|---|---|
| `GET /public/branches*` | 120 req / 1분 | - |
| `POST /public/reservations` | 10 req / 10분 | Cloudflare Turnstile 필수 |
| `POST /public/reservations/:code/paypal/authorize` | 15 req / 10분 | 예약 코드·상태 검증 |
| `GET/PATCH/POST /public/manage/:token*` | 30 req / 5분 | 불투명 토큰 검증 |
| `POST /public/manage/resend-link` | 5 req / 15분 (IP 및 예약번호 기준) | Cloudflare Turnstile 필수 |
| `/api/v1/admin/*` | 300 req / 1분 (세션 기준) | Google·Kakao OAuth + RBAC |
