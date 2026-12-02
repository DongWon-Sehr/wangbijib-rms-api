# Wangbijib RMS — 예약 및 관리 API 명세서

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** REST API 상세설계  
**버전:** Draft 0.21  
**최근작성일:** 2026.12.02 22:42:00  
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [backend-architecture.md](../architecture/backend-architecture.md) · [data-model.md](../architecture/data-model.md) · [reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) · [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) · [notification-and-template-policy.md](../policies/notification-and-template-policy.md) · [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md)

---

## 1. API 공통 규약

### 1.1 Base URL 및 경로 체계

| 구분 | Base URL / 경로 | 용도 |
|---|---|---|
| 비즈니스 API | `https://api.wangbijib-restaurant.com/api/v1` | 고객 예약(`/public/*`) 및 관리자 콘솔(`/admin/*`) |
| 시스템 헬스체크 | `https://api.wangbijib-restaurant.com/health` | 업타임 모니터링 및 배포 검증 |
| 외부 Webhook | `https://api.wangbijib-restaurant.com/webhooks/*` | PayPal · 이메일(Brevo) 비동기 콜백 |

### 1.2 데이터 및 시간 포맷

- **Content-Type:** 기본 `application/json; charset=utf-8` (실시간 SSE 스트림 `/api/v1/admin/events`는 `text/event-stream; charset=utf-8`)
- **필드 명명:** 요청·응답 JSON 키는 모두 `camelCase`를 사용한다. (DB 컬럼 `snake_case`와 API 계층에서 매핑)
- **식별자(ID):** 엔티티 ID(`id`, `branchId`, `templateId`, `groupId` 등)는 표준 **UUID** 문자열(예: `"550e8400-e29b-41d4-a716-446655440000"`)을 사용한다. 단, `slot_masters`는 `slotTime` (`HH:mm`, 예: `"11:30"`)을 자연키로 사용한다.
- **전화번호:** `guestPhone`은 하이픈·공백이 없는 엄격 **E.164** 포맷(예: `"+14155550199"`)으로 송수신한다.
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
      "branchSlug": "myeongdong-central",
      "reservedDate": "2026-12-24",
      "slotTime": "18:30"
    }
  }
}
```

### 1.4 기술 스택 및 OpenAPI 3.1 계약 관리

- **API 스택:** **Fastify + Zod (`fastify-type-provider-zod` + `@fastify/swagger`)** 기반으로 요청·응답 스키마 검증과 **OpenAPI 3.1 스펙(`openapi.json`)** 자동 생성을 단일 소스(SSOT)로 결합한다.
- **프론트엔드 계약 동기화:** `wangbijib-rms-booking`과 `wangbijib-rms-console`은 `wangbijib-rms-api`가 생성한 OpenAPI 3.1 스펙에서 TypeScript 타입을 자동 생성한다.
- **트랜잭션 이메일 제공사:** **Brevo** (API 발송 + `/webhooks/brevo` 도달·바운스 연동).

### 1.5 `Idempotency-Key` 공통 규약

중복 클릭·네트워크 재시도로 인한 중복 예약·중복 결제·중복 메일 발송을 방지하기 위해 주요 상태 변경 엔드포인트는 요청 헤더 `Idempotency-Key`(UUID)를 지원한다.

- **적용 대상:**
  - 고객 Public API: `POST /public/reservations`, `POST /public/reservations/:code/paypal/authorize`, `POST /public/manage/:token/paypal/authorize-additional`, `POST /public/manage/:token/cancel`, `POST /public/manage/resend-link`
  - 관리자 보증금 API: `POST /admin/reservations/:id/deposit/void`, `POST /admin/reservations/:id/deposit/capture`, `POST /admin/reservations/:id/deposit/refund`
- **보관 TTL:** **24시간** (`idempotency_keys` 저장소)
- **응답 규칙:**
  - **동일 키 + 동일 payload 재시도:** 이미 완료된 경우 최초 성공 응답(`200`/`201`)과 동일한 본문을 재반환한다.
  - **동일 키 + 상이한 payload:** `409 IDEMPOTENCY_MISMATCH`를 반환한다.
  - **동일 키 요청이 아직 처리 중(in-flight):** `409 CONFLICT`를 반환한다.

---

## 2. 도메인 Enum 및 예약·보증금 정책

모든 Enum 값과 정책은 `data-model.md` 및 `docs/policies/*.md`와 정확히 일치한다.

### 2.1 공통 Enum

| 필드 | 허용 값 | 설명 |
|---|---|---|
| `status` | `PENDING_PAYMENT` \| `CONFIRMED` \| `NO_SHOW` \| `CANCELLED` \| `EXPIRED` | 예약 진행 상태 ( **방문 마킹(`VISITED`) 없음** — 정상 방문은 `CONFIRMED` 유지, 방문일 기준 3일 이내(D+0 ~ D+2) 노쇼만 수동 마킹, +3일 미처리 보증금은 정상 방문 판단 자동 `Void`; 15분 결제 TTL 만료는 `EXPIRED`) |
| `bookingMode` | `ONLINE` \| `WALK_IN_ONLY` \| `HIDDEN` | 지점 예약 노출 모드 (`ONLINE`: 온라인 예약 가능, `WALK_IN_ONLY`: 워크인 전용 안내 노출, `HIDDEN`: 고객 화면 비노출) |
| `depositStatus` | `NA` \| `PENDING` \| `AUTHORIZED` \| `CAPTURED` \| `VOIDED` \| `EXPIRED` \| `PARTIALLY_REFUNDED` \| `REFUNDED` | 예약 보증금 상태 (`PARTIALLY_REFUNDED`: 50% 사후 부분 환불, `REFUNDED`: 100% 전액 환불) |
| `paymentStatus` | `CREATED` \| `AUTHORIZED` \| `CAPTURED` \| `VOIDED` \| `EXPIRED` \| `PARTIALLY_REFUNDED` \| `REFUNDED` \| `FAILED` | 결제 트랜잭션 상태 (`PARTIALLY_REFUNDED`: 50% 사후 부분 환불, `REFUNDED`: 100% 전액 환불) |
| `paymentKind` | `INITIAL` \| `INCREMENTAL` | 결제 건 구분 (`INITIAL`: 최초 예약 가승인, `INCREMENTAL`: 인원 증가 차액 추가 가승인) |
| `telegramStatus` | `PENDING` \| `SENT` \| `PARTIAL_FAILED` \| `FAILED` \| `SKIPPED` | 매장·본사 텔레그램 알림 발송 상태 |
| `templateType` | `SYSTEM` \| `CUSTOM` | 메일 템플릿 유형 (`SYSTEM`: 시스템 자동 발송용 `code !== null`, `CUSTOM`: 매장 일반 안내용 `code === null`) |
| `duplicateGroupType` | `AUTO` \| `MANUAL` | 중복 그룹 생성 유형 |
| `duplicateGroupStatus` | `ACTIVE` \| `CLEARED` | 중복 의심 활성 / 해제 여부 |
| `role` | `ADMIN` \| `MANAGER` \| `VIEWER` | 관리자 권한 등급 |
| `locale` | `en` \| `ko` \| `ja` \| `zh` | 고객 UI 및 이메일 언어 |

### 2.2 예약 마감 · 사전예약 기간 · 단체 보증금 정책

- **마감 시간 분리:**
  - **신규 예약 마감 (`bookingCutoffHours`, 기본 `6`시간 전):** 방문 시각 6시간 전까지 신규 예약 가능. 고객 셀프 예약 변경 시 **새로 이동하려는 대상 슬롯** 에도 동일하게 적용된다.
  - **고객 셀프 변경 마감 (`modifyCutoffMinutes`, 기본 `30`분 전):** 기존 예약 방문 시각 30분 전까지 고객 셀프 변경 가능.
  - **고객 셀프 취소 마감 (`cancelCutoffMinutes`, 기본 `1`분 전):** 기존 예약 방문 시각 1분 전까지 고객 셀프 취소 가능.
- **최대 사전예약 기간 (`maxAdvanceDays`, 기본 `21`일):** 전 인원(1~79인) 공통으로 KST 오늘 기준 최대 21일(3주) 후까지 예약 가능. 과거 일자 또는 `maxAdvanceDays` 초과 요청은 `400 DATE_OUT_OF_RANGE`를 반환한다.
- **보증금(`AUTHORIZED`) 예약 날짜 연기 시 홀드 만료 보호:** `depositStatus === "AUTHORIZED"` 예약을 고객 또는 관리자가 뒤로 연기할 때, 새 방문 시각(`reservedAt`)이 활성 가승인 건들 중 가장 빠른 만료 안전선(`earliestExpiresAt - 24h`, 즉 `MIN(expires_at) - 24h`)을 초과하면 **`409 DEPOSIT_EXPIRY_EXCEEDED`** 로 차단한다.
- **단체 예약 보증금 적용 기준 및 산출 공식:** 인원(`pax`) **9인 이상** 예약 시 USD 기준 카드 가승인(`AUTHORIZE`) 필수
  - `1 ~ 8명`: 보증금 없음 (`depositStatus = "NA"`, `totalAuthorizedAmountUsd = 0`)
  - `9 ~ 19명`: `$100 USD`
  - `20 ~ 79명`: `$100 + ceil((pax - 19) / 10) * $100` (예: 20명 `$200`, 30명 `$300`, 79명 `$700`)
  - `80명 이상`: 요청 거부 (`400 MAX_PAX_EXCEEDED`)
- **지점별 상한:** 전역 상한(79명)과 별개로 지점의 `maxPax`를 초과하면 `400 MAX_PAX_EXCEEDED`를 반환한다.
- **결제 대기 TTL (15분):**
  - 신규 9인 이상 예약 생성 시 `PENDING_PAYMENT` 상태로 15분간 슬롯을 임시 점유하며, 15분 내 `authorize`가 완료되지 않으면 `status = "EXPIRED"`, `depositStatus = "EXPIRED"`로 자동 만료(슬롯 반환)된다.
  - 확정 예약에서 인원 증가로 보증금 구간이 상승할 때 생성되는 차액 추가 가승인(`paymentKind = "INCREMENTAL"`) 주문도 15분 TTL(`pendingExpiresAt`)이 적용되며, 이탈·만료 시 추가 주문만 `EXPIRED` 처리되고 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손되지 않고 유지** 된다.
- **인원 증감 및 보증금(`AUTHORIZED`) 4단계 취소·노쇼 위약금 정책 (`Asia/Seoul` KST 달력 일수 `daysUntilVisit = reserved_date_kst - today_kst` 기준):**
  - **인원 증가 (구간 상승 — 8인 이하→9인+ 및 9인+→상위 구간):** `/r/:token`에서 차액(`additionalAmountUsd = calcDeposit(newPax) - currentAuthorizedTotalUsd`)만 추가 PayPal 가승인(`1:N`)하여 변경 마감(30분 전)까지 셀프 증원 가능.
  - **인원 축소 (9인+ 구간 내 축소 및 9인+→8인 이하 축소 모두):** **보증금 감액·자동 `Void` 없이 원래 가승인 총액 그대로 유지.** 따라서 D-2 이후에도 변경 마감(30분 전)까지 셀프 인원 축소가 허용되며, 정상 방문 시 원래 가승인 전체 `Void`, 늦은 취소·노쇼 시 원래 총 가승인액 기준으로 50%/100% 매입.
  - `daysUntilVisit >= 3` (D-3 23:59 KST까지): 위약금 **0%** → 모든 활성 `AUTHORIZED` 건 순회 PayPal **`Void`** (`$0` 청구, 수수료 `$0`)
  - `daysUntilVisit === 2` (D-2 00:00~23:59 KST): 위약금 **50%** → 모든 활성 `AUTHORIZED` 건 순회 PayPal **`Partial Capture`** (각 건 `authorizedAmountUsd × 50%` + `final_capture: true`, 잔여 50% 자동 해제)
  - `daysUntilVisit === 1` (D-1 00:00~23:59 KST) 또는 `daysUntilVisit <= 0` (당일 방문 1분 전까지 취소 / `NO_SHOW`): 위약금 **100%** → 원래 총 가승인액 기준으로 모든 활성 `AUTHORIZED` 건 순회 PayPal **`Full Capture`** (`final_capture: true`)
  - **D-2 이후 위약금 구간 날짜 연기 차단 (`daysUntilVisit <= 2`):** `depositStatus === "AUTHORIZED"` 예약은 고객 셀프 **날짜 변경(연기)** 만 차단(`409 MODIFY_RESTRICTED_PENALTY_WINDOW`)하며, 동일 날짜 내 시간 변경(새 슬롯 6시간 전 충족 시)·요청사항(`notes`) 수정·인원 축소(원래 가승인 유지)·인원 증가(구간 상승 시 차액 추가 가승인)는 변경 마감(30분 전)까지 허용한다.
  - **정상 방문 자동 릴리즈 (`Auto-Void`, 방문일 +3일):** 방문 여부(`VISITED`)를 별도 마킹하지 않으며, 매장 직원은 **방문일 기준 3일 이내(방문 당일 D+0 ~ D+2)** 에만 노쇼를 수동 마킹(`NO_SHOW` + `Capture`)한다. 매일 `04:00 KST` 자동 릴리즈 배치(`auto-void-visited-deposits`)가 `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= today_kst - INTERVAL '3 days'` 예약의 모든 활성 `AUTHORIZED` 건을 정상 방문으로 판단해 자동 `Void`(수수료 `$0`)한다(현장 요청 시 콘솔 수동 즉시 `Void` 병행 가능).
  - **Capture 발생 경로 및 본사→지점 정산 흐름 (수수료 지점 부담):** 노쇼 확정(100%), 고객 늦은 취소 자동 매입(D-2 50% / D-1·당일 100%), 관리자 취소 선택 매입(`CAPTURE_50`/`CAPTURE_100`)으로 발생한 모든 `Capture` 금액은 **본사 PayPal 계정으로 매입** 되며, 본사는 PayPal `seller_receivable_breakdown`에서 추출한 `paypal_fee`를 제외한 순수령액(`net_amount = captured_amount - paypal_fee`) 기준으로 각 지점에 정산한다(PayPal 수수료는 지점 부담).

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
| `GET` | `/public/branches` | 없음 | 공개 지점 목록 및 예약 정책 조회 (`ONLINE` · `WALK_IN_ONLY` 지점 반환, `HIDDEN` 제외) |
| `GET` | `/public/branches/:slug/availability` | 없음 | 특정 날짜·인원 기준 시간대별 잔여 슬롯 조회 |
| `POST` | `/public/reservations` | Turnstile + Rate Limit + `Idempotency-Key` | 신규 예약 생성 (<9인 즉시 확정, >=9인 결제 대기) |
| `POST` | `/public/reservations/:code/paypal/authorize` | Rate Limit + `Idempotency-Key` | PayPal 가승인 완료 및 예약 확정 |
| `GET` | `/public/manage/:token` | Manage Token | 비회원 전용 관리 링크로 예약 상세 및 `1:N` 결제 현황 조회 |
| `PATCH` | `/public/manage/:token` | Manage Token | 고객 셀프 예약 변경 (날짜·시간·인원·요청사항; 보증금 구간 상승 시 차액 추가 PayPal 주문 반환) |
| `POST` | `/public/manage/:token/paypal/authorize-additional` | Manage Token + `Idempotency-Key` | 인원 증가 차액 추가 가승인(`INCREMENTAL`) 확정 및 보류 변경사항 원자적 반영 |
| `POST` | `/public/manage/:token/cancel` | Manage Token + `Idempotency-Key` | 고객 셀프 예약 취소 (보증금 `AUTHORIZED` 시 활성 `1:N` 건 순회 KST D-Day 4단계 위약금) |
| `POST` | `/public/manage/resend-link` | Turnstile + Rate Limit + `Idempotency-Key` | 관리 링크 분실 시 새 관리 토큰 재발급 및 Magic Link 발송 |

### 4.1 `GET /public/branches`
예약 화면 표시 순서(`displayOrder`) 기준으로 **공개 지점 목록(`bookingMode`: `"ONLINE"` 및 `"WALK_IN_ONLY"`, `"HIDDEN"` 지점 제외)** 과 예약 정책·요일별 영업시간을 반환한다. 프론트엔드는 `bookingMode: "WALK_IN_ONLY"` 지점(예: `myeongdong-main`)을 워크인 전용(`Not Available`) 카드로 표시하고 온라인 예약 선택을 비활성화한다.

**Response `200 OK`**
```json
{
  "data": [
    {
      "id": "11111111-1111-4111-8111-111111111101",
      "slug": "myeongdong-central",
      "displayOrder": 1,
      "bookingMode": "ONLINE",
      "isNew": false,
      "nameI18n": { "en": "Wangbijib Myeongdong Central Branch", "ko": "왕비집 명동 센터점" },
      "descriptionI18n": { "en": "...", "ko": "..." },
      "address": "2nd Floor, 45 Myeongdong 8na-gil, Jung District, Seoul",
      "googleMapLink": "https://maps.google.com/?q=...",
      "maxPax": 38,
      "bookingCutoffHours": 6,
      "modifyCutoffMinutes": 30,
      "cancelCutoffMinutes": 1,
      "maxAdvanceDays": 21,
      "promoTextI18n": {
        "en": "🧀 Free Grilling Cheese on BBQ meat orders",
        "ko": "🧀 BBQ 고기 주문 시 구워먹는 치즈 무료 제공"
      },
      "operatingHours": [
        { "dayOfWeek": 0, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
        { "dayOfWeek": 1, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
        { "dayOfWeek": 2, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
        { "dayOfWeek": 3, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
        { "dayOfWeek": 4, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
        { "dayOfWeek": 5, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
        { "dayOfWeek": 6, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null }
      ]
    }
  ]
}
```
- `nameI18n`, `descriptionI18n`, `promoTextI18n`: 지점 다국어 필드는 모두 `Record<Locale, string>`(`en`, `ko`, `ja`, `zh`) 형식으로 통일한다. 프로모션이 없는 지점의 `promoTextI18n`은 `null`을 반환한다.
- `bookingMode`: `"ONLINE"` | `"WALK_IN_ONLY"` (관리자 전용 `"HIDDEN"` 지점은 공개 목록 응답에서 제외).
- `operatingHours`: `branch_operating_hours` 기반 요일별(`dayOfWeek`: `0`=일 ~ `6`=토) 영업시간·브레이크타임 배열(항상 7개, 오름차순). 브레이크타임이 없는 요일은 `breakStartTime`, `breakEndTime`이 모두 `null`이다.

### 4.2 `GET /public/branches/:slug/availability?date=YYYY-MM-DD&pax=N`
지점 슬롯 마스터·요일별 영업시간(`branch_operating_hours`)·일자별 오버라이드(`slot_overrides`)·기본 정원(`slot_defaults`)·신규 예약 마감(`bookingCutoffHours`) 및 현재 확정/결제대기 예약 팀 수를 합산해 시간대별 가용 상태를 반환한다.

- **Query Params:** `date` (필수, `YYYY-MM-DD`, 오늘 ~ `+maxAdvanceDays`), `pax` (필수, 정수 `1..79`)
- **주요 에러:** `400 DATE_OUT_OF_RANGE`, `400 MAX_PAX_EXCEEDED`, `404 NOT_FOUND` (지점 없음 또는 `HIDDEN` 지점), `409 BRANCH_CLOSED` (`WALK_IN_ONLY` 지점)

**Response `200 OK`**
```json
{
  "data": {
    "branchSlug": "jongno",
    "date": "2026-12-24",
    "pax": 10,
    "depositRequired": true,
    "depositAmountUsd": 100,
    "operatingHours": {
      "dayOfWeek": 4,
      "isClosed": false,
      "openTime": "11:30",
      "closeTime": "21:00",
      "breakStartTime": "14:00",
      "breakEndTime": "17:00"
    },
    "slots": [
      { "slotTime": "11:30", "remainingTeams": 3, "status": "AVAILABLE" },
      { "slotTime": "15:00", "remainingTeams": 0, "status": "BREAK_TIME" },
      { "slotTime": "18:30", "remainingTeams": 0, "status": "FULL" },
      { "slotTime": "20:30", "remainingTeams": 0, "status": "CLOSED" }
    ]
  }
}
```
- `operatingHours`: 조회한 `date`의 KST 요일(`dayOfWeek`: `0`=일 ~ `6`=토)에 해당하는 `branch_operating_hours` 객체.
- `slots` 필터링: `operatingHours.isClosed === true`인 정기 휴무일은 빈 배열(`[]`)을 반환한다. 영업일에도 `slotTime < openTime` 또는 `slotTime > closeTime`인 영업시간 외 슬롯은 응답에서 제외(미노출)한다.
- `slots[].status`: `AVAILABLE` | `FULL` | `BREAK_TIME` | `CLOSED`
  - `BREAK_TIME`: `breakStartTime <= slotTime < breakEndTime` 구간 슬롯. 서버는 하드코딩된 영문 라벨(`label`)을 내려주지 않으며, 다국어 브레이크타임 표기는 프론트엔드 i18n에서 렌더링한다.
  - `CLOSED`: 신규 예약 마감(`bookingCutoffHours`) 경과 슬롯, `slot_overrides` 정원 `0`, 또는 `slot_defaults` 정원 `0` 슬롯.

### 4.3 `POST /public/reservations`
트랜잭션 내 PostgreSQL 슬롯 단위 Advisory Lock(`pg_advisory_xact_lock`, `data-model.md` 5.2절 참조)으로 오버부킹을 방지한다. 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다.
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
  "guestPhone": "+14155550199",
  "notes": "Window seat if possible",
  "locale": "en",
  "policyAgreed": true,
  "policyVersion": "2026-12-v1",
  "turnstileToken": "0.xxx..."
}
```
- `policyAgreed` (필수, 반드시 `true`) 및 `policyVersion` (필수, 고객이 동의한 약관·개인정보·보증금 정책 버전)이 누락되거나 `policyAgreed !== true`이면 `400 VALIDATION_ERROR`를 반환한다.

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
- `pax < 9`인 경우 `status: "CONFIRMED"`, `depositStatus: "NA"`, `paypal: null`을 반환한다. (보안상 `manageToken` 원문은 응답에 노출하지 않고 확인 이메일로만 전달한다.)
- **주요 에러:** `400 VALIDATION_ERROR`, `400 MAX_PAX_EXCEEDED`, `400 DATE_OUT_OF_RANGE`, `400 TURNSTILE_FAILED`, `409 CUTOFF_EXCEEDED` (`bookingCutoffHours` 경과), `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `409 IDEMPOTENCY_MISMATCH` (`Idempotency-Key` payload 불일치), `409 CONFLICT` (in-flight `Idempotency-Key`), `429 RATE_LIMITED`, `502 PAYMENT_PROVIDER_ERROR`

### 4.4 `POST /public/reservations/:code/paypal/authorize`
프론트엔드 PayPal JS SDK 승인 완료 후 호출한다. 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다. 백엔드가 PayPal `POST /v2/checkout/orders/{orderId}/authorize`를 실행하고 결과를 검증한 뒤 `PENDING_PAYMENT` → `CONFIRMED`, `depositStatus = "AUTHORIZED"`로 전이하고 확인 이메일을 발송한다.
- **TTL 만료 경합 방어:** 15분 TTL 만료 직후 요청이 도착해 이미 `EXPIRED`(또는 `CANCELLED`) 상태인 경우(또는 PayPal 승인이 뒤늦게 성사된 경우), 백엔드는 해당 `authorizationId`에 대해 즉시 PayPal `Void` API를 호출해 카드 홀드를 자동 해제하고 `409 PAYMENT_TTL_EXPIRED`를 반환한다.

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
      "currency": "USD",
      "authorizedAmountUsd": 100,
      "status": "AUTHORIZED",
      "expiresAt": "2026-12-29T06:05:00.000Z"
    }
  }
}
```
- **주요 에러:** `404 NOT_FOUND`, `409 PAYMENT_TTL_EXPIRED`, `409 IDEMPOTENCY_MISMATCH`, `409 CONFLICT`, `422 PAYMENT_AUTHORIZATION_FAILED`, `502 PAYMENT_PROVIDER_ERROR`

### 4.5 `GET /public/manage/:token`
URL의 불투명 관리 토큰을 SHA-256 해싱해 `reservations.manage_token_hash`와 매칭한다. 다중(`1:N`) 가승인을 보유할 수 있으므로 결제 내역을 `payments[]` 배열과 집계 필드(`totalAuthorizedAmountUsd`, `earliestExpiresAt`)로 반환한다.

**Response `200 OK`**
```json
{
  "data": {
    "reservationCode": "WBJ-20261224-8K3P",
    "branch": {
      "id": "11111111-1111-4111-8111-111111111101",
      "slug": "myeongdong-central",
      "nameI18n": { "en": "Wangbijib Myeongdong Central Branch", "ko": "왕비집 명동 센터점" },
      "address": "2nd Floor, 45 Myeongdong 8na-gil, Jung District, Seoul",
      "googleMapLink": "https://maps.google.com/?q=...",
      "maxPax": 38,
      "bookingCutoffHours": 6,
      "modifyCutoffMinutes": 30,
      "cancelCutoffMinutes": 1,
      "maxAdvanceDays": 21
    },
    "reservedDate": "2026-12-24",
    "slotTime": "18:30",
    "pax": 22,
    "guestName": "Jane Doe",
    "guestEmail": "jane.doe@example.com",
    "guestPhone": "+14155550199",
    "notes": "Window seat if possible",
    "locale": "en",
    "status": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "totalAuthorizedAmountUsd": 200,
    "earliestExpiresAt": "2026-12-29T06:05:00.000Z",
    "payments": [
      {
        "id": "44444444-4444-4444-8444-444444444401",
        "paymentKind": "INITIAL",
        "currency": "USD",
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "status": "AUTHORIZED",
        "expiresAt": "2026-12-29T06:05:00.000Z"
      },
      {
        "id": "44444444-4444-4444-8444-444444444402",
        "paymentKind": "INCREMENTAL",
        "currency": "USD",
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "status": "AUTHORIZED",
        "expiresAt": "2027-01-03T11:20:00.000Z"
      }
    ],
    "cancellationPreview": {
      "tier": "D3_OR_EARLIER",
      "penaltyRate": 0,
      "penaltyAmountUsd": 0,
      "releaseAmountUsd": 200
    },
    "canModify": true,
    "canCancel": true,
    "modifyCutoffAt": "2026-12-24T09:00:00.000Z",
    "cancelCutoffAt": "2026-12-24T09:29:00.000Z"
  }
}
```
- `modifyCutoffAt` / `cancelCutoffAt`: 각각 **고객 셀프 변경 마감(`modifyCutoffMinutes`, 기본 30분 전)** 과 **고객 셀프 취소 마감(`cancelCutoffMinutes`, 기본 1분 전)** 기준 UTC 시각이다. (예: `2026-12-24 18:30 KST` = `09:30Z` 기준 30분 전은 `2026-12-24T09:00:00.000Z`, 1분 전은 `2026-12-24T09:29:00.000Z`. 참고로 신규 예약 및 변경 시 새 대상 슬롯에 적용되는 `bookingCutoffHours` 6시간 전은 `2026-12-24T03:30:00.000Z`.) `canModify`·`canCancel`은 각각 `modifyCutoffAt`·`cancelCutoffAt` 및 예약 상태를 반영한 가능 여부다.
- `payments[]` / `totalAuthorizedAmountUsd` / `earliestExpiresAt`:
  - `payments[]`는 해당 예약의 `1:N` 결제 이력 목록(`INITIAL` + `INCREMENTAL`)이며, 보증금 결제가 없는 예약은 빈 배열(`[]`)을 반환한다.
  - `totalAuthorizedAmountUsd`는 현재 활성 `AUTHORIZED` 결제 건들의 `authorizedAmountUsd` 총합이다(인원 축소 시에도 감액되지 않고 원래 총액 유지).
  - `earliestExpiresAt`는 활성 `AUTHORIZED` 결제 건들 중 가장 빠른 만료 시각(`MIN(expires_at)`)이며, 활성 가승인이 없으면 `null`이다. 날짜 연기 안전선(`earliestExpiresAt - 24h`) 검증 기준으로 사용한다.
- `cancellationPreview`: 현재 KST 달력 일수(`daysUntilVisit = reserved_date_kst - today_kst`) 기준으로 지금 취소할 때 적용되는 보증금 위약금 사전 안내 객체다. (`depositStatus === "AUTHORIZED"`인 `CONFIRMED` 예약에 반환, 보증금 홀드가 없으면 `null`)
  - `tier`: `"D3_OR_EARLIER"` (`daysUntilVisit >= 3`, 0%) | `"D2"` (`daysUntilVisit === 2`, 50%) | `"D1"` (`daysUntilVisit === 1`, 100%) | `"SAME_DAY"` (`daysUntilVisit <= 0`, 100%)
  - `penaltyRate`: `0` | `50` | `100` (%)
  - `penaltyAmountUsd`: 실제 매입 예정 위약금 (`totalAuthorizedAmountUsd × penaltyRate / 100`)
  - `releaseAmountUsd`: 해제 예정 가승인 금액 (`totalAuthorizedAmountUsd - penaltyAmountUsd`)
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`

### 4.6 `PATCH /public/manage/:token`
`CONFIRMED` 예약에 대해 날짜·시간·인원·요청사항을 변경한다.
- **마감 및 기간 검증:**
  - 기존 예약 기준: `modifyCutoffMinutes`(기존 방문 30분 전) 이내여야 변경 가능 (`409 CUTOFF_EXCEEDED`).
  - 새 대상 슬롯 기준: 날짜·시간 변경 시 새 슬롯도 `bookingCutoffHours`(신규 예약 마감 6시간 전) 이전이어야 하며(`409 CUTOFF_EXCEEDED`), `maxAdvanceDays`(21일) 범위 내여야 한다(`400 DATE_OUT_OF_RANGE`).
  - **보증금 예약 위약금 구간 날짜 연기 차단 (`daysUntilVisit <= 2`, D-2 00:00 KST 이후):** `depositStatus === "AUTHORIZED"` 예약이 KST 기준 D-2 이후 위약금 구간에 진입하면 **날짜 변경(연기)** 을 **`409 MODIFY_RESTRICTED_PENALTY_WINDOW`** 로 차단한다. 동일 날짜 내 시간 변경(가능 시·새 슬롯 6시간 전 마감 충족), 요청사항(`notes`) 수정, **인원 축소** (원래 가승인 유지), **인원 증가** (보증금 구간 상승 시 차액 추가 가승인)는 변경 마감(30분 전)까지 허용하며, 날짜 연기는 매장 직접 문의(`wangbijib@gmail.com`)를 안내한다.
  - **보증금 예약 날짜 연기 시 홀드 만료 검증 (D-3 이전 `daysUntilVisit >= 3`):** `depositStatus === "AUTHORIZED"`인 예약의 새 방문 시각(`reservedAt`)이 활성 가승인 건들 중 가장 빠른 만료 안전선(`earliestExpiresAt - 24h`, 즉 `MIN(expires_at) - 24h`)을 초과하면 **`409 DEPOSIT_EXPIRY_EXCEEDED`** 를 반환한다.
- **동시성 제어:** 날짜/시간 변경 시 단일 트랜잭션 내에서 변경 전/후 슬롯 키를 정렬 순서대로 `pg_advisory_xact_lock` 획득 후 신규 슬롯 정원을 원자적으로 검증한다(신규 슬롯 마감 시 롤백되어 기존 슬롯이 유지됨).
- **보증금 차액 처리 규칙:**
  - **인원 증가로 보증금 구간 상승 (`8인 이하 → 9인+` 및 `9인+ → 상위 구간`, `additionalAmountUsd = calcDeposit(newPax) - currentAuthorizedTotalUsd > 0`):**
    - 기존 확정 예약(`reservations`)을 즉시 덮어쓰지 않고, `reservation_payments`에 `payment_kind = 'INCREMENTAL'`, `status = 'CREATED'`, `authorized_amount = additionalAmountUsd`, `pending_changes_json`(변경 예정 `pax`/`reservedDate`/`slotTime`/`notes`), `pending_expires_at = NOW() + 15분`으로 추가 PayPal Order를 생성한다.
    - 응답으로 `requiresAdditionalDeposit: true`, `additionalAmountUsd`, `paymentExpiresAt`, `paypal: { orderId, currency: "USD", amount }`를 반환한다. 고객이 결제 중 이탈하거나 15분 TTL이 초과되면 추가 주문만 `EXPIRED` 처리되며 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손되지 않고 유지** 된다.
  - **동일 구간 / 기가승인 한도 내 증원 (`additionalAmountUsd <= 0`):** 추가 가승인 없이 즉시 변경 확정 (`requiresAdditionalDeposit: false`).
  - **인원 축소 (`9인+ 구간 내 축소` 및 `9인+ → 8인 이하 축소` 모두, D-3 이전·D-2 이후 공통):** **보증금 감액 없음, 자동 `Void` 없음.** 원래 가승인 총액과 `depositStatus = "AUTHORIZED"`를 그대로 유지한 채 `pax` 등 변경사항만 즉시 반영한다(`requiresAdditionalDeposit: false`). 정상 방문 시 원래 가승인 전체 `Void`, 늦은 취소·노쇼 시 원래 총 가승인액 기준 50%/100% 매입.

**Request**
```json
{
  "reservedDate": "2026-12-25",
  "slotTime": "19:00",
  "pax": 22,
  "notes": "Allergic to peanuts"
}
```
- **Response `200 OK` (Case A — 즉시 반영: 추가 보증금 불필요, 인원 축소 포함):**
  `requiresAdditionalDeposit: false`와 함께 갱신된 예약 상세(`GET /public/manage/:token`과 동일 구조) 반환 + 변경 안내 이메일 발송.
- **Response `200 OK` (Case B — 보증금 구간 상승으로 차액 추가 가승인 필요, 예: 12인 `$100` → 22인 `$200`):**
```json
{
  "data": {
    "requiresAdditionalDeposit": true,
    "reservationCode": "WBJ-20261224-8K3P",
    "currentAuthorizedTotalUsd": 100,
    "targetDepositAmountUsd": 200,
    "additionalAmountUsd": 100,
    "paymentExpiresAt": "2026-12-02T12:00:00.000Z",
    "pendingChanges": {
      "reservedDate": "2026-12-25",
      "slotTime": "19:00",
      "pax": 22,
      "notes": "Allergic to peanuts"
    },
    "paypal": {
      "orderId": "7K290127TN364799X",
      "currency": "USD",
      "amount": "100.00"
    }
  }
}
```
- **주요 에러:** `400 MAX_PAX_EXCEEDED`, `400 DATE_OUT_OF_RANGE`, `404 INVALID_MANAGE_TOKEN`, `409 CUTOFF_EXCEEDED`, `409 MODIFY_RESTRICTED_PENALTY_WINDOW`, `409 DEPOSIT_EXPIRY_EXCEEDED`, `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `502 PAYMENT_PROVIDER_ERROR`

### 4.7 `POST /public/manage/:token/paypal/authorize-additional`
`PATCH /public/manage/:token`에서 `requiresAdditionalDeposit: true`로 발급된 `INCREMENTAL` PayPal Order를 고객이 PayPal JS SDK에서 승인 완료한 뒤 호출한다. 요청 헤더 **`Idempotency-Key`** (UUID, 1.5절 규약)가 필수다.
- **원자적 확정 흐름:**
  1. 대상 예약과 `payment_kind = 'INCREMENTAL'`, `status = 'CREATED'` 결제 행 및 `pending_expires_at > NOW()`를 검증한다.
  2. 트랜잭션 외부에서 PayPal `POST /v2/checkout/orders/{orderId}/authorize`를 실행하고 반환된 승인 금액(`authorized_amount`)·통화(`USD`)·만료 시각(`expires_at = authorized_at + 29 days`)을 검증한다.
  3. 단일 DB 트랜잭션(일시 변경 포함 시 변경 전/후 슬롯 키 정렬 Advisory Lock 획득 및 새 슬롯 정원 재검증) 내에서 해당 결제 행을 `status = 'AUTHORIZED'`로 확정하고, `pending_changes_json`의 `pax`/`reservedDate`/`slotTime`/`notes` 및 `reservations.deposit_status = 'AUTHORIZED'`를 원자적으로 반영한 뒤 변경 확인 이메일 및 텔레그램 알림을 발송한다.
- **TTL 만료 / 슬롯 마감 경합 방어:** 15분 TTL이 경과(`PAYMENT_TTL_EXPIRED`)했거나 결제 대기 중 새 대상 슬롯이 마감(`SLOT_FULL`)된 경우, 방금 승인된 추가 `authorizationId`에 대해 즉시 PayPal `Void` API를 호출해 카드 홀드를 자동 해제하고 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손하지 않은 채** `409 PAYMENT_TTL_EXPIRED` 또는 `409 SLOT_FULL`을 반환한다.

**Request**
```json
{
  "orderId": "7K290127TN364799X"
}
```

**Response `200 OK`**
```json
{
  "data": {
    "reservationCode": "WBJ-20261224-8K3P",
    "status": "CONFIRMED",
    "reservedDate": "2026-12-25",
    "slotTime": "19:00",
    "pax": 22,
    "depositStatus": "AUTHORIZED",
    "totalAuthorizedAmountUsd": 200,
    "earliestExpiresAt": "2026-12-29T06:05:00.000Z",
    "addedPayment": {
      "id": "44444444-4444-4444-8444-444444444402",
      "paymentKind": "INCREMENTAL",
      "authorizationId": "9AB52814937998099",
      "currency": "USD",
      "authorizedAmountUsd": 100,
      "status": "AUTHORIZED",
      "expiresAt": "2027-01-03T11:20:00.000Z"
    },
    "payments": [
      {
        "id": "44444444-4444-4444-8444-444444444401",
        "paymentKind": "INITIAL",
        "currency": "USD",
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "status": "AUTHORIZED",
        "expiresAt": "2026-12-29T06:05:00.000Z"
      },
      {
        "id": "44444444-4444-4444-8444-444444444402",
        "paymentKind": "INCREMENTAL",
        "currency": "USD",
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "status": "AUTHORIZED",
        "expiresAt": "2027-01-03T11:20:00.000Z"
      }
    ]
  }
}
```
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`, `404 NOT_FOUND`, `409 PAYMENT_TTL_EXPIRED`, `409 SLOT_FULL`, `409 CUTOFF_EXCEEDED`, `409 IDEMPOTENCY_MISMATCH`, `409 CONFLICT`, `422 PAYMENT_AUTHORIZATION_FAILED`, `502 PAYMENT_PROVIDER_ERROR`

### 4.8 `POST /public/manage/:token/cancel`
`cancelCutoffMinutes`(기존 방문 1분 전) 이내의 `CONFIRMED` 예약을 `CANCELLED`로 변경한다. 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다. `depositStatus === "AUTHORIZED"`인 예약(추후 인원을 8인 이하로 축소한 예약 포함)은 KST 달력 일수(`daysUntilVisit = reserved_date_kst - today_kst`) 기준 4단계 위약금 정책에 따라 **모든 활성 `AUTHORIZED` 결제 건(`1:N`)을 순회** 하며 원래 총 가승인액 기준으로 PayPal API를 자동 실행하고, 위약금·해제 금액이 명시된 취소 확인 이메일(`BOOKING_CANCELLED`)을 발송한다.
- **`daysUntilVisit >= 3` (D-3 이전):** 위약금 **0%** → 각 활성 건 PayPal **`Void`** (`depositStatus = "VOIDED"`, `penaltyRate = 0`, 수수료 `$0`).
- **`daysUntilVisit === 2` (D-2):** 위약금 **50%** → 각 활성 건 PayPal **`Partial Capture`** (건별 `authorizedAmountUsd × 50%` + `final_capture: true`, 잔여 50% 자동 해제, `depositStatus = "CAPTURED"`, `penaltyRate = 50`, `capture_reason = "LATE_CANCEL_50"`).
- **`daysUntilVisit <= 1` (D-1 또는 방문 당일 1분 전까지):** 위약금 **100%** → 각 활성 건 PayPal **`Full Capture`** (건별 `authorizedAmountUsd × 100%` + `final_capture: true`, `depositStatus = "CAPTURED"`, `penaltyRate = 100`, `capture_reason = "LATE_CANCEL_100"`).
- **다중 건 부분 실패 처리:** 복수 가승인 건 순회 중 일부만 성공하고 일부가 실패한 경우, 성공한 결제 건은 DB에 즉시 반영하고 미처리 건은 `AUTHORIZED` 상태로 보존한 채 취소 확정을 보류하고 건별 처리 결과(`paymentResults`)를 포함한 **`502 PAYMENT_PROVIDER_ERROR`** 를 반환한다(고객 재시도 또는 콘솔에서 미처리 건만 재실행 가능).

**Request** (선택)
```json
{
  "reason": "Schedule changed"
}
```
**Response `200 OK` (예: `$100 + $100` 다중 가승인 보유 예약 D-2 취소 50% 부분 매입 시)**
```json
{
  "data": {
    "reservationCode": "WBJ-20261224-8K3P",
    "status": "CANCELLED",
    "depositStatus": "CAPTURED",
    "penaltyRate": 50,
    "capturedAmountUsd": 100,
    "releasedAmountUsd": 100,
    "cancelledAt": "2026-12-22T06:10:00.000Z"
  }
}
```
- D-3 이전 취소(`Void`) 시 `depositStatus: "VOIDED"`, `penaltyRate: 0`, `capturedAmountUsd: 0`, `releasedAmountUsd: 200`(원래 총 가승인액 전액)을 반환한다. 보증금이 없는 예약은 `depositStatus: "NA"`, `penaltyRate: 0`, `capturedAmountUsd: 0`, `releasedAmountUsd: 0`을 반환한다.
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`, `409 CUTOFF_EXCEEDED`, `409 IDEMPOTENCY_MISMATCH`, `409 CONFLICT`, `502 PAYMENT_PROVIDER_ERROR`

### 4.9 `POST /public/manage/resend-link`
관리 링크 분실 시 예약번호와 이메일이 일치하면 **새 관리 토큰을 재발급(회전)** 하여 이메일로 발송한다. 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다.
- **토큰 회전 정책:** DB에는 `manage_token_hash`(SHA-256 해시)만 보관해 원본 토큰을 복원할 수 없으므로, 일치하는 예약에 대해 새 CSPRNG 토큰을 생성해 `manage_token_hash`를 교체한다( **기존 관리 링크 즉시 무효화** ).
- **계정 열거(Enumeration) 방지:** 일치 여부와 무관하게 동일한 `200 OK` 메시지를 반환한다.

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
- **주요 에러:** `400 TURNSTILE_FAILED`, `409 IDEMPOTENCY_MISMATCH`, `409 CONFLICT`, `429 RATE_LIMITED`

---

## 5. 관리자 인증 및 권한 (`/api/v1/admin/auth/...`)

### 5.1 Google · Kakao 간편가입 → 관리자 승인 워크플로우

1. **OAuth `state` 서버 발급:** 콘솔이 `GET /admin/auth/oauth/:provider/start?redirectUri=...`를 호출한다. 서버는 `redirectUri`가 `.env` 화이트리스트와 정확히 일치하는지 검증한 뒤 일회성 CSRF `state`(단기 TTL, HttpOnly 쿠키 또는 서버 저장소 바인딩)와 OAuth 인가 URL(`authorizeUrl`)을 반환한다.
2. **간편 로그인 / 가입 신청:** 직원이 Google 또는 Kakao 인증을 완료하고 인가 코드(`code`, `redirectUri`, `state`)를 `POST /admin/auth/google` 또는 `POST /admin/auth/kakao`로 전달한다. 서버는 `state`와 `redirectUri` 화이트리스트를 검증한다.
3. **계정 조회 / 자동 가입 신청:**
   - `user_oauth_accounts(provider, provider_user_id)`로 기존 계정을 우선 조회한다.
   - 미연동 시 제공자가 **인증 완료된 이메일** (Google `email_verified === true`, Kakao `is_email_verified === true && is_email_valid === true`)을 반환한 경우에만 동일 `email`의 기존 `admin_users`와 자동 연결한다(미인증 이메일 기준 자동 연결 금지).
   - Kakao가 이메일을 제공하지 않으면 `email: null`인 신규 `PENDING` 계정을 생성해 `(provider='kakao', provider_user_id)`로 식별한다.
   - 미등록 신규 사용자라면 `admin_users`에 `approval_status = 'PENDING'`, `role = 'VIEWER'`로 자동 생성하고 OAuth 계정을 연결한다. (단, 환경변수 `BOOTSTRAP_ADMIN_EMAIL`과 일치하는 인증된 이메일의 최초 슈퍼 관리자는 즉시 `APPROVED` + `ADMIN`으로 자동 승인)
4. **승인 상태별 응답:**
   - `APPROVED`: `admin_sessions` 레코드 생성 및 `HttpOnly` 세션 쿠키 발급 → 콘솔 정상 진입
   - `PENDING`: 세션 미발급, `403 ACCOUNT_PENDING_APPROVAL` 반환 → 프론트엔드는 `/pending`(승인 대기 안내) 표시, `ADMIN` 상단 알림(Bell)에 승인 대기 건수 노출
   - `REJECTED` / `DISABLED`: 세션 미발급, `403 ACCOUNT_REJECTED` 또는 `403 ACCOUNT_DISABLED` 반환 → `/denied` 표시
5. **세션 보안 및 즉시 무효화:**
   - 쿠키 속성: `HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.wangbijib-restaurant.com` (쿠키명: 운영 `wbj_sid`, 개발 `wbj_dev_sid`로 분리)
   - DB `admin_sessions` 테이블에 세션 토큰 해시(`token_hash`)를 보관하며, `ADMIN`이 계정을 `DISABLED` 처리하거나 **역할(`role`)·지점 권한(`branchIds`)을 변경** 하면 해당 사용자의 모든 활성 세션을 즉시 `revoked_at = NOW()`로 무효화한다. 만료/폐기 후 30일이 지난 세션 행은 일일 배치로 정리한다.
   - **마지막 `ADMIN` 보호:** 시스템 내 마지막 활성(`APPROVED`) `ADMIN` 계정을 `DISABLED` 전환하거나 `MANAGER`/`VIEWER`로 강등하려는 요청은 **`409 LAST_ADMIN_PROTECTED`** 로 차단한다.
   - 상태 변경 요청(`POST`/`PATCH`/`PUT`/`DELETE`)은 `Origin`/`Referer` 화이트리스트 검증으로 CSRF를 차단한다.

### 5.2 RBAC (역할 및 지점 권한)

| 역할 (`role`) | 허용 범위 |
|---|---|
| `ADMIN` | 전 지점 조회·수정, 지점 생성, `SYSTEM` 메일 템플릿 수정, `NO_SHOW` → `CONFIRMED` 예외 복구, 가입 승인·거절 및 사용자·권한 관리, 감사 로그 조회 등 모든 기능 |
| `MANAGER` | `user_branch_permissions`에 할당된 지점의 예약·보증금(`void`/`capture`/`refund` — 100%·50% 사후 수동 환불 및 0~2일 전 취소 시 `VOID`·`CAPTURE_50`·`CAPTURE_100` 예외 선택 포함)·슬롯·중복·`CUSTOM` 메일 템플릿(`code === null`) 조회 및 수정, 텔레그램 알림 실패 확인 및 재발송 |
| `VIEWER` | `user_branch_permissions`에 할당된 지점의 데이터 **읽기 전용** (예외: 본인 개인 열람 상태 기록 `POST /admin/reservations/:id/read` 허용, 그 외 모든 예약·운영 데이터 변경 요청 `403 FORBIDDEN`) |

- **비공개 메모(`privateNotes`) 권한:** 관리자 등급별 별도 분기 없이 `ADMIN`·`MANAGER`·`VIEWER` 모두 열람 가능하다(`VIEWER`는 읽기 전용, 수정은 `ADMIN`·`MANAGER`만 가능; 고객 및 매장 텔레그램 알림에는 노출하지 않음).
- **지점 범위 위반:** 할당되지 않은 지점의 리소스에 접근하면 `403 FORBIDDEN_BRANCH`를 반환한다.

### 5.3 엔드포인트

| Method | Path | 인증 | 설명 |
|---|---|---|---|
| `GET` | `/admin/auth/oauth/:provider/start` | 없음 | OAuth CSRF `state` 서버 발급 및 인가 URL 반환 (`provider`: `google` \| `kakao`, `redirectUri` `.env` 화이트리스트 검증) |
| `POST` | `/admin/auth/google` | 없음 | Google OAuth `code`·`state` 검증 → 승인 계정은 세션 쿠키 발급, 신규 계정은 `PENDING` 가입 신청 생성 |
| `POST` | `/admin/auth/kakao` | 없음 | Kakao OAuth `code`·`state` 검증 → 승인 계정은 세션 쿠키 발급, 신규 계정은 `PENDING` 가입 신청 생성 (`email: null` 허용) |
| `POST` | `/admin/auth/logout` | Admin 세션 | 현재 `admin_sessions` 레코드 무효화(`revoked_at`) 및 쿠키 제거 |
| `GET` | `/admin/auth/me` | Admin 세션 | 로그인 사용자 정보, `role`, `approvalStatus`, 허용 `branchIds` 조회 |

**`GET /admin/auth/oauth/:provider/start?redirectUri=...` Response `200 OK`**
```json
{
  "data": {
    "provider": "google",
    "state": "8f2c1b0e-7a91-4d3f-9d11-6a5e4c2b8f01",
    "authorizeUrl": "https://accounts.google.com/o/oauth2/v2/auth?client_id=...&redirect_uri=...&state=8f2c1b0e-7a91-4d3f-9d11-6a5e4c2b8f01&..."
  }
}
```

**`GET /admin/auth/me` Response `200 OK`**
```json
{
  "data": {
    "id": "22222222-2222-4222-8222-222222222201",
    "email": "manager@wangbijib.com",
    "name": "김매니저",
    "role": "MANAGER",
    "approvalStatus": "APPROVED",
    "providers": ["google"],
    "branchIds": [
      "11111111-1111-4111-8111-111111111101",
      "11111111-1111-4111-8111-111111111107"
    ]
  }
}
```
- `email`: `string | null` (Kakao 이메일 미제공 계정은 `null`)

---

## 6. 관리자 실시간 이벤트·예약·캘린더·보증금 관리 API (`/api/v1/admin/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/events` | `VIEWER` | Fastify SSE 실시간 캐시 무효화 이벤트 스트림 (`text/event-stream`, 지점 권한 스코프 필터링) |
| `GET` | `/admin/notifications/counts` | `VIEWER` | GNB 실시간 알림(Bell) 전체 배지 수 및 카테고리별 카운트 조회 |
| `GET` | `/admin/notifications/items` | `VIEWER` | GNB 실시간 알림(Bell) 카테고리별 항목 리스트 조회 (`?category=`) |
| `GET` | `/admin/calendar` | `VIEWER` | 월간(`month`)·주간(`week`)·일간(`day`) 캘린더용 날짜·지점·슬롯별 예약 집계 및 예약 칩 조회 |
| `GET` | `/admin/reservations` | `VIEWER` | 예약 목록 필터·검색·정렬·페이지네이션 조회 (`isRead`는 로그인 사용자별 `reservation_reads` 기준) |
| `GET` | `/admin/reservations/:id` | `VIEWER` | 예약 상세 + 결제·중복그룹·이메일 로그·텔레그램 로그 조회 |
| `PATCH` | `/admin/reservations/:id` | `MANAGER` | 예약 정보(`branchId`·일시·인원·`guestName`·`guestPhone`·`internalNotes`·`privateNotes`) 수정 (`notes` 수정 불가, `version` 낙관적 락 필수) |
| `PATCH` | `/admin/reservations/:id/status` | `MANAGER` | 예약 상태 변경 (`CONFIRMED`/`NO_SHOW`/`CANCELLED`) |
| `POST` | `/admin/reservations/:id/read` | `VIEWER` | 로그인 사용자 개인 예약 읽음(`isRead = true`) 멱등 처리 (`reservation_reads`, `VIEWER` 이상 전원 허용) |
| `POST` | `/admin/reservations/:id/notify/telegram` | `MANAGER` | 해당 예약의 지점·본사 텔레그램 알림 수동 재발송 (`telegram_logs` 기준 60초 쿨다운, `internalNotes` 포함 · `privateNotes` 제외) |
| `POST` | `/admin/reservations/:id/deposit/void` | `MANAGER` | PayPal 보증금 가승인 홀드 수동 즉시 해제 (`Void` — 현장 요청 시 즉시 해제, 정상 방문 미처리 건은 방문일 +3일 자동 `Void`) |
| `POST` | `/admin/reservations/:id/deposit/capture` | `MANAGER` | 노쇼 확정 시 PayPal 보증금 전액/부분 매입 (`Capture`) |
| `POST` | `/admin/reservations/:id/deposit/refund` | `MANAGER` | 매입 완료(`CAPTURED`) 보증금 사후 수동 환불 (`Refund` — 100% 전액 / 50% 부분 환불 선택, 이중 확인 및 사유 필수) |
| `POST` | `/admin/reservations/:id/email/correct-and-resend` | `MANAGER` | 바운스/오타 이메일 교정 + 새 관리 토큰 재발급(회전) + 확인 메일 재발송 |
| `POST` | `/admin/reservations/:id/email/send-template` | `MANAGER` | 템플릿 기반 고객 안내 메일 발송 (`SYSTEM` · `CUSTOM` 템플릿 모두 지원) |

### 6.1 `GET /admin/events` (실시간 SSE 스트림)
관리자 콘솔의 예약 목록·캘린더·알림 배지·슬롯 현황을 실시간 동기화하기 위한 **Fastify SSE (`text/event-stream`)** 엔드포인트다.
- **인증 및 스코프:** `HttpOnly` Admin 세션 쿠키 기반 인증(`VIEWER` 이상). `ADMIN`은 전 지점 이벤트와 `USER_APPROVAL_CHANGED`를 수신하며, `MANAGER`/`VIEWER`는 본인에게 할당된 지점(`user_branch_permissions`) 관련 이벤트만 필터링해 수신한다.
- **전송 형식:** 응답 헤더 `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `Connection: keep-alive`. 연결 유지를 위해 30초마다 `: keep-alive` 주석 프레임을 전송한다.
- **발행 이벤트 (Invalidation Signal, PII 미포함):**
  - `RESERVATION_CHANGED`: 예약 생성·수정·상태 변경·취소·만료
  - `PAYMENT_CHANGED`: 보증금 가승인·추가 가승인·해제(`Void`)·매입(`Capture`)·환불(`Refund`)·만료
  - `NOTIFICATION_CHANGED`: 이메일 바운스·교정, 텔레그램 발송 실패·재발송
  - `SLOT_CHANGED`: 지점 영업시간·기본 정원·일자별 슬롯 오버라이드 변경
  - `DUPLICATE_CHANGED`: 중복 의심 그룹 자동 감지·수동 생성·해제·멤버 제외
  - `USER_APPROVAL_CHANGED`: 신규 직원 가입 신청(`PENDING`)·승인·거절 (`ADMIN` 전용 전달)

**SSE 프레임 예시**
```text
event: RESERVATION_CHANGED
data: {"branchId":"11111111-1111-4111-8111-111111111101","reservationId":"33333333-3333-4333-8333-333333333301","occurredAt":"2026-12-01T08:15:00.000Z"}

: keep-alive
```

### 6.2 `GET /admin/notifications/counts` 및 `GET /admin/notifications/items`
권한 내 지점을 기준으로 GNB 알림(Bell) 배지 카운트 조회와 드롭다운 항목 리스트 조회를 분리해 제공한다. 결제 대기(`PENDING_PAYMENT`) 예약은 알림(Bell)에 포함하지 않고 예약 목록의 상태 필터로 관리한다. `pendingApprovalUsers`는 `ADMIN`에게만 노출한다(비 `ADMIN`은 카운트 `0`, 항목 조회 시 빈 배열 반환).

#### `GET /admin/notifications/counts`
**Response `200 OK`**
```json
{
  "data": {
    "totalBadgeCount": 9,
    "counts": {
      "activeDuplicateGroups": 2,
      "bouncedEmails": 1,
      "failedTelegram": 1,
      "expiringDeposits": 1,
      "upcomingVisits": 3,
      "pendingApprovalUsers": 1
    }
  }
}
```

#### `GET /admin/notifications/items?category=...`
- **Query Params:**
  - `category` (선택): `activeDuplicateGroups` | `bouncedEmails` | `failedTelegram` | `expiringDeposits` | `upcomingVisits` | `pendingApprovalUsers` (생략 시 권한 내 전체 카테고리 최신순 통합 반환)
  - `limit` (선택): 기본 `20`, 최대 `50`

**Response `200 OK`**
```json
{
  "data": {
    "items": [
      {
        "id": "77777777-7777-4777-8777-777777777701",
        "category": "activeDuplicateGroups",
        "reservationId": null,
        "reservationCode": null,
        "branchId": "11111111-1111-4111-8111-111111111101",
        "branchNameKo": "왕비집 명동 센터점",
        "summary": "DUP-12 · 2026-12-24 중복 의심 예약 2건 (Jane Doe)",
        "occurredAt": "2026-12-01T08:10:00.000Z"
      },
      {
        "id": "33333333-3333-4333-8333-333333333302",
        "category": "bouncedEmails",
        "reservationId": "33333333-3333-4333-8333-333333333302",
        "reservationCode": "WBJ-20261224-9M2Q",
        "branchId": "11111111-1111-4111-8111-111111111101",
        "branchNameKo": "왕비집 명동 센터점",
        "summary": "이메일 반송 — John Smith (john@gmial.com)",
        "occurredAt": "2026-12-01T08:15:00.000Z"
      }
    ]
  }
}
```
- `reservationId`, `reservationCode`, `branchId`, `branchNameKo`: 카테고리 특성에 따라 해당 값이 없는 항목(예: `pendingApprovalUsers` 또는 다중 예약 묶음 `activeDuplicateGroups`)은 `null` 또는 생략될 수 있다.

### 6.3 `GET /admin/calendar`
월간(`month`)·주간(`week`)·일간(`day`) 캘린더 화면에서 `GET /admin/reservations`(`pageSize <= 200`) 페이지네이션 한계 없이 날짜·지점별 집계 및 슬롯 단위 예약 칩을 조회하는 전용 API다.

- **Query Params:**
  - `view`: `month` (기본) | `week` | `day`
  - `dateFrom`, `dateTo`: `YYYY-MM-DD` (필수; 허용 범위: `month` 최대 42일, `week` 최대 7일, `day` 단일 1일 — 초과 시 `400 VALIDATION_ERROR`)
  - `branchIds`: 콤마 구분 지점 ID 다중 필터 (생략 시 권한 내 전체 지점, 단일 `branchId` 별칭 허용)
  - `status`: 콤마 구분 다중 필터 (기본 `CONFIRMED,PENDING_PAYMENT,NO_SHOW`)

**Response `200 OK` (`view=month` — 일자별 총계 및 지점별 슬롯 점유율)**
```json
{
  "data": {
    "view": "month",
    "dateFrom": "2026-12-01",
    "dateTo": "2026-12-31",
    "days": [
      {
        "date": "2026-12-24",
        "totalReservations": 34,
        "totalPax": 128,
        "byBranch": [
          {
            "branchId": "11111111-1111-4111-8111-111111111101",
            "branchNameKo": "왕비집 명동 센터점",
            "confirmedCount": 14,
            "pendingPaymentCount": 1,
            "noShowCount": 0,
            "cancelledCount": 2,
            "totalPax": 54,
            "authorizedDepositCount": 3,
            "bookedTeams": 15,
            "slotCapacity": 30,
            "hasSlotOverride": true
          }
        ]
      }
    ]
  }
}
```

**Response `200 OK` (`view=week` / `view=day` — 슬롯별 점유 현황 및 예약 칩 목록)**
```json
{
  "data": {
    "view": "week",
    "dateFrom": "2026-12-21",
    "dateTo": "2026-12-27",
    "days": [
      {
        "date": "2026-12-24",
        "totalReservations": 15,
        "totalPax": 54,
        "slots": [
          {
            "slotTime": "18:30",
            "effectiveCapacity": 6,
            "bookedTeams": 2,
            "source": "OVERRIDE",
            "reservations": [
              {
                "id": "33333333-3333-4333-8333-333333333301",
                "reservationCode": "WBJ-20261224-8K3P",
                "branchId": "11111111-1111-4111-8111-111111111101",
                "branchNameKo": "왕비집 명동 센터점",
                "guestName": "Jane Doe",
                "pax": 10,
                "status": "CONFIRMED",
                "depositStatus": "AUTHORIZED",
                "hasDuplicate": false,
                "isRead": true
              }
            ]
          }
        ]
      }
    ]
  }
}
```

### 6.4 `GET /admin/reservations`
- **Query Params:**
  - `branchIds`: 콤마 구분 지점 ID 다중 필터 (생략 시 권한 내 전체 지점, 단일 `branchId` 별칭 허용)
  - `dateType`: `reserved` (기본, 방문일 기준) | `created` (예약생성일 기준)
  - `dateFrom`, `dateTo`: `YYYY-MM-DD` (날짜 범위)
  - `status`: 콤마 구분 다중 필터 (예: `CONFIRMED,PENDING_PAYMENT,NO_SHOW`)
  - `depositStatus`: 콤마 구분 다중 필터
  - `emailBounceStatus`: `NONE` | `BOUNCED` | `CORRECTED`
  - `hasDuplicate`: `true` | `false` (활성 중복 그룹 소속 여부)
  - `search`: 예약번호, 고객명, 이메일, 전화번호, 메모 부분 일치 검색
  - `unreadOnly`: `true` | `false` (로그인 사용자 개인 `reservation_reads` 기준 미열람 예약만 필터)
  - `sortBy`: `reservedAt` (기본) | `createdAt` | `pax`
  - `sortOrder`: `asc` | `desc` (기본 `desc`)
  - `page` (기본 `1`), `pageSize` (기본 `50`, 최대 `200`)

**Response `200 OK`**
```json
{
  "data": [
    {
      "id": "33333333-3333-4333-8333-333333333301",
      "reservationCode": "WBJ-20261224-8K3P",
      "branchId": "11111111-1111-4111-8111-111111111101",
      "branchNameKo": "왕비집 명동 센터점",
      "reservedDate": "2026-12-24",
      "slotTime": "18:30",
      "pax": 10,
      "guestName": "Jane Doe",
      "guestEmail": "jane.doe@example.com",
      "guestPhone": "+14155550199",
      "guestCountryCode": "US",
      "locale": "en",
      "status": "CONFIRMED",
      "depositStatus": "AUTHORIZED",
      "totalAuthorizedAmountUsd": 200,
      "earliestExpiresAt": "2026-12-29T06:05:00.000Z",
      "isRead": true,
      "hasDuplicate": false,
      "emailBounceStatus": "NONE",
      "telegramStatus": "SENT",
      "telegramLastSentAt": "2026-12-23T09:00:00.000Z",
      "version": 1,
      "createdAt": "2026-11-30T06:04:15.000Z",
      "updatedAt": "2026-11-30T06:05:10.000Z"
    }
  ],
  "meta": {
    "page": 1,
    "pageSize": 50,
    "total": 142,
    "totalPages": 3
  }
}
```
- `isRead`: `reservation_reads` 테이블에서 현재 로그인 사용자(`admin_users.id`)의 열람 레코드 존재 여부로 개인별 산출한다.
- `telegramLastSentAt`: `telegram_logs` 기준 해당 예약의 마지막 텔레그램 발송 시각(미발송 시 `null`).

### 6.5 `GET /admin/reservations/:id`
예약 본체와 함께 다중(`1:N`) 결제 이력(`payments[]`) 및 집계 필드(`totalAuthorizedAmountUsd`, `earliestExpiresAt`), 소속 중복 그룹(`duplicateGroup`), 발송/바운스 이력(`emailLogs[]`), 텔레그램 발송 이력(`telegramLogs[]`)을 한 번에 반환한다. `isRead`는 로그인 사용자의 `reservation_reads` 기준으로 산출되며, `privateNotes`는 권한 등급 구분 없이 `ADMIN`·`MANAGER`·`VIEWER` 모두 열람 가능하다.

**Response `200 OK`**
```json
{
  "data": {
    "id": "33333333-3333-4333-8333-333333333301",
    "reservationCode": "WBJ-20261224-8K3P",
    "branchId": "11111111-1111-4111-8111-111111111101",
    "branchNameKo": "왕비집 명동 센터점",
    "reservedDate": "2026-12-24",
    "slotTime": "18:30",
    "pax": 22,
    "guestName": "Jane Doe",
    "guestEmail": "jane.doe@example.com",
    "guestPhone": "+14155550199",
    "guestCountryCode": "US",
    "locale": "en",
    "status": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "totalAuthorizedAmountUsd": 200,
    "earliestExpiresAt": "2026-12-29T06:05:00.000Z",
    "notes": "Window seat if possible",
    "internalNotes": "VIP 소개",
    "privateNotes": "",
    "isRead": true,
    "emailBounceStatus": "NONE",
    "telegramStatus": "SENT",
    "telegramLastSentAt": "2026-12-23T09:00:00.000Z",
    "version": 2,
    "createdAt": "2026-11-30T06:04:15.000Z",
    "updatedAt": "2026-11-30T06:05:10.000Z",
    "payments": [
      {
        "id": "44444444-4444-4444-8444-444444444401",
        "provider": "paypal",
        "paymentKind": "INITIAL",
        "currency": "USD",
        "orderId": "5O190127TN364715T",
        "authorizationId": "0VF52814937998046",
        "captureId": null,
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "refundedAmountUsd": null,
        "paypalFeeUsd": null,
        "netAmountUsd": null,
        "penaltyRate": null,
        "captureReason": null,
        "status": "AUTHORIZED",
        "expiresAt": "2026-12-29T06:05:00.000Z",
        "pendingExpiresAt": null
      },
      {
        "id": "44444444-4444-4444-8444-444444444402",
        "provider": "paypal",
        "paymentKind": "INCREMENTAL",
        "currency": "USD",
        "orderId": "7K290127TN364799X",
        "authorizationId": "9AB52814937998099",
        "captureId": null,
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "refundedAmountUsd": null,
        "paypalFeeUsd": null,
        "netAmountUsd": null,
        "penaltyRate": null,
        "captureReason": null,
        "status": "AUTHORIZED",
        "expiresAt": "2027-01-03T11:20:00.000Z",
        "pendingExpiresAt": null
      }
    ],
    "duplicateGroup": null,
    "emailLogs": [
      {
        "id": "55555555-5555-4555-8555-555555555501",
        "templateId": "66666666-6666-4666-8666-666666666601",
        "recipientEmail": "jane.doe@example.com",
        "subject": "Reservation Confirmed — Wangbijib",
        "provider": "brevo",
        "status": "DELIVERED",
        "errorMessage": null,
        "sentAt": "2026-11-30T06:05:10.000Z",
        "bouncedAt": null
      }
    ],
    "telegramLogs": [
      {
        "id": "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101",
        "target": "BRANCH",
        "eventType": "BOOKING_CONFIRMED",
        "status": "SENT",
        "errorMessage": null,
        "sentAt": "2026-12-23T09:00:00.000Z"
      },
      {
        "id": "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a102",
        "target": "HQ",
        "eventType": "BOOKING_CONFIRMED",
        "status": "SENT",
        "errorMessage": null,
        "sentAt": "2026-12-23T09:00:00.000Z"
      }
    ]
  }
}
```
- `totalAuthorizedAmountUsd`: 현재 활성 `AUTHORIZED` 결제 건들의 `authorizedAmountUsd` 총합.
- `earliestExpiresAt`: 활성 `AUTHORIZED` 결제 건들 중 가장 빠른 만료 시각 (`MIN(expires_at)`, 활성 가승인이 없으면 `null`).
- `payments[].refundedAmountUsd`: 매입 완료(`CAPTURED`) 건에 대해 사후 수동 환불(100% 전액 또는 50% 부분 환불)된 금액(USD, 미환불 시 `null`).
- `payments[].paypalFeeUsd` / `payments[].netAmountUsd`: PayPal `Capture` 응답의 `seller_receivable_breakdown`에서 추출한 결제 수수료(지점 부담) 및 본사 계정 순수령액(`capturedAmountUsd - paypalFeeUsd`, 본사→지점 정산 기준액). `Capture` 이전(`AUTHORIZED`·`VOIDED` 등)에는 `null`을 반환한다.
- `telegramLastSentAt` / `telegramLogs[]`: `telegram_logs` 테이블에서 조회한 최근 발송 시각 및 타깃별(`BRANCH` / `HQ`) 발송 이력.

### 6.6 `PATCH /admin/reservations/:id`
예약 지점(`branchId`)·날짜(`reservedDate`)·시간(`slotTime`)·인원(`pax`)·고객명(`guestName`)·전화번호(`guestPhone`, E.164)·내부 메모(`internalNotes`)·비공개 메모(`privateNotes`)를 부분 수정한다. 변경 필드 diff는 `activity_logs.changes_json`에 자동 기록된다.
- **고객 원문 요청사항(`notes`) 수정 불가:** `notes`는 고객이 직접 입력한 원문 보존을 위해 읽기 전용이며, 요청 본문에 `notes`가 포함되면 `400 VALIDATION_ERROR`를 반환한다. (매장 추가 전달사항은 `internalNotes`에 기록한다.)
- **낙관적 락(`version`):** 요청 본문에 현재 `version`(정수)이 필수이며, DB의 최신 `version`과 불일치하면 **`409 VERSION_CONFLICT`** 를 반환한다. 성공 시 `version`이 `+1` 증가한다.
- **지점·일시 변경 검증:** 변경 전/후 슬롯 키를 정렬 순서로 `pg_advisory_xact_lock` 획득하며, `branchId` 변경 시 호출자가 대상 지점 권한을 보유해야 한다(`403 FORBIDDEN_BRANCH`). `depositStatus === "AUTHORIZED"` 예약의 날짜 연기가 `earliestExpiresAt - 24h`(`MIN(expires_at) - 24h`)를 초과하면 **`409 DEPOSIT_EXPIRY_EXCEEDED`** 를 반환한다.
- **인원 변경 및 보증금 규칙:** 인원 축소 시 보증금 감액·자동 `Void` 없이 원래 가승인을 그대로 유지한다. 보증금 구간 상승이 필요한 증원은 고객에게 관리 링크(`/r/:token`)를 통한 셀프 차액 추가 가승인을 안내한다.
- **이메일 변경:** 고객 이메일 수정 및 재발송은 전용 엔드포인트 `POST /admin/reservations/:id/email/correct-and-resend`를 사용한다.
- **주요 에러:** `400 VALIDATION_ERROR`, `403 FORBIDDEN_BRANCH`, `409 VERSION_CONFLICT`, `409 DEPOSIT_EXPIRY_EXCEEDED`, `409 SLOT_FULL`

**Request**
```json
{
  "version": 1,
  "branchId": "11111111-1111-4111-8111-111111111101",
  "reservedDate": "2026-12-25",
  "slotTime": "19:00",
  "pax": 10,
  "guestName": "Jane Doe",
  "guestPhone": "+14155550199",
  "internalNotes": "VIP 소개 — 안쪽 룸 배정",
  "privateNotes": "본사 확인 완료"
}
```

### 6.7 `PATCH /admin/reservations/:id/status`
예약 상태를 변경한다. **정상 방문은 별도 방문 마킹(`VISITED`) 없이 `CONFIRMED` 상태를 유지** 하며, 매장 직원은 **방문일 기준 3일 이내(방문 당일 D+0 ~ D+2)** 에 노쇼가 발생한 경우에만 `NO_SHOW`로 수동 마킹한다. 방문일 +3일까지 노쇼 미처리된 `CONFIRMED` + `AUTHORIZED` 예약은 매일 `04:00 KST` 자동 릴리즈 배치(`auto-void-visited-deposits`)가 정상 방문으로 판단해 자동 `Void` 처리하며, 고객이 현장 즉시 해제를 요청하는 경우 `POST /admin/reservations/:id/deposit/void`를 수동 호출할 수 있다.
- 보증금 홀드(`AUTHORIZED`)가 있는 예약은 `depositAction` 옵션으로 상태 변경과 다중(`1:N`) 결제 순회 처리를 묶거나, 별도 `/deposit/void`, `/deposit/capture` 엔드포인트를 명시적으로 호출할 수 있다.
- **관리자 취소 시 위약금 예외 선택 규칙 (`status = "CANCELLED"` + `depositStatus === "AUTHORIZED"`):**
  - 기본 선택값은 현재 KST D-Day 4단계 정책대로 자동 제안된다 (`D-3+`: `VOID`, `D-2`: `CAPTURE_50`, `D-1`·당일: `CAPTURE_100`).
  - **`MANAGER` 이상 (`ADMIN` 및 할당 지점 `MANAGER`)** 은 0~2일 전(`daysUntilVisit <= 2`) 구간에서도 예외 사유(`reason`) 입력 후 선택사항에 따라 **전체 해제(`VOID`, 100% 환불)**, **50% 해제(`CAPTURE_50`, 50% 환불)**, 또는 **환불 불가(`CAPTURE_100`)** 를 선택할 수 있으며 감사 로그에 기록된다.

**Request**
```json
{
  "version": 1,
  "status": "NO_SHOW",
  "depositAction": "CAPTURE_100",
  "reason": "예약 시각 30분 경과 연락 두절 — 노쇼 확정"
}
```
- `version` (필수): 낙관적 락 버전 (`409 VERSION_CONFLICT`)
- `status`: `CONFIRMED` | `NO_SHOW` | `CANCELLED`
- `depositAction` (선택 — 대상 예약의 **모든 활성 `AUTHORIZED` 건을 순회 실행** ):
  - `NONE` (기본): 보증금 처리 미동반
  - `VOID`: 모든 활성 가승인 건 전액 해제 (`penaltyRate = 0`, D-3 이전 취소 또는 D-2~당일 관리자 예외 면제)
  - `CAPTURE_50`: 각 활성 건 `authorizedAmountUsd × 50%` 부분 매입 (`final_capture: true`, 잔여 50% 자동 해제, `penaltyRate = 50`, `captureReason = "LATE_CANCEL_50"` 또는 `"ADMIN_MANUAL"`)
  - `CAPTURE_100`: 각 활성 건 `authorizedAmountUsd × 100%` 원래 총 가승인액 전액 매입 (`final_capture: true`, `penaltyRate = 100`, `captureReason = "LATE_CANCEL_100"` 또는 `"NO_SHOW"`)
  - `CAPTURE`: `amountUsd` 명시 수동 매입 (`amountUsd` 생략 시 잔여 활성 가승인 총액 전액, 활성 건 순차 할당 `final_capture: true`, `captureReason = "NO_SHOW"` 또는 `"ADMIN_MANUAL"`)
- `reason`: `CANCELLED` 시 위약금 구간(`daysUntilVisit <= 2`)에서 `depositAction`을 지정하거나 `NO_SHOW`→`CONFIRMED` 복구 시 필수 입력 (감사 로그 기록)
- **주요 에러:** `400 VALIDATION_ERROR`, `409 VERSION_CONFLICT`, `409 CONFLICT`, `502 PAYMENT_PROVIDER_ERROR`

### 6.8 `POST /admin/reservations/:id/read`
현재 로그인한 관리자(`admin_users.id`)의 개인 예약 읽음 상태를 `reservation_reads` 테이블에 멱등(upsert) 기록한다.
- **권한:** **`VIEWER` 이상 모든 인증된 콘솔 사용자** 에게 허용된다(단, 대상 예약의 지점에 대한 조회 권한은 검증하며 미허용 지점은 `403 FORBIDDEN_BRANCH`).
- **개인별 독립 상태:** 한 사용자가 읽음 처리해도 다른 사용자의 `isRead`에는 영향을 주지 않으며, `activity_logs` 감사 대상에는 포함하지 않는다.

**Response `200 OK`**
```json
{
  "data": {
    "reservationId": "33333333-3333-4333-8333-333333333301",
    "isRead": true,
    "readAt": "2026-12-01T08:20:00.000Z"
  }
}
```

### 6.9 보증금 처리 API (`.../deposit/void`, `.../capture`, `.../refund`)

세 엔드포인트 모두 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다. 다중(`1:N`) 가승인 건이 존재하는 예약의 경우 **모든 대상 결제 건을 순회** 하여 PayPal API를 각각 실행한다.

- **`POST /admin/reservations/:id/deposit/void` (`MANAGER` 이상):**
  - 정상 방문 시 현장 즉시 해제 요청(`CONFIRMED` 상태 유지 — 8인 이하로 축소된 예약이라도 `depositStatus === "AUTHORIZED"`이면 동일하게 해제 대상) 또는 취소 시 해당 예약의 **모든 활성 `AUTHORIZED` 결제 건을 순회** 하며 각각 PayPal `POST /v2/payments/authorizations/{authorizationId}/void` 호출 (`PayPal-Request-Id: void:{paymentId}`). (수동 해제하지 않은 정상 방문 예약은 방문일 +3일 `04:00 KST` 자동 릴리즈 배치가 동일하게 자동 `Void` 처리한다.)
  - 성공한 각 건에 `payment.status = "VOIDED"`, `payment.penalty_rate = 0` 기록. 모든 활성 건이 해제되면 `reservation.depositStatus = "VOIDED"` 확정. (실제 매입 없음, 수수료 0원, 카드사 실제 해제 3~7영업일 소요 가능)
- **`POST /admin/reservations/:id/deposit/capture` (`MANAGER` 이상):**
  - 노쇼 확정 또는 위약금 취소 매입 시 해당 예약의 **모든 활성 `AUTHORIZED` 결제 건을 순회** 하며 각각 PayPal `POST /v2/payments/authorizations/{authorizationId}/capture` (`final_capture: true`, `PayPal-Request-Id: capture:{paymentId}`) 호출. 모든 `Capture` 금액은 **본사 PayPal 계정으로 매입** 되며 본사는 PayPal 수수료를 제외한 순수령액 기준으로 각 지점에 정산한다.
  - **금액 규칙:**
    - D-2 50% 취소(`penaltyRate: 50` / `captureReason: "LATE_CANCEL_50"`): 각 활성 건에 대해 `authorizedAmountUsd × 50%` + `final_capture: true` 실행.
    - 노쇼(`NO_SHOW`) 및 D-1·당일 취소(`LATE_CANCEL_100`): 인원 축소 여부와 무관하게 **원래 총 가승인액 기준 100%** 를 각 활성 건 전액 매입 (`final_capture: true`).
    - 관리자 수동 부분 매입(`amountUsd` 명시 시): `0 < amountUsd <= currentAuthorizedTotalUsd` 범위에서 활성 건을 순차 할당하여 `final_capture: true`로 매입 (`amountUsd` 생략 시 잔여 활성 가승인 총액 100% 매입).
  - 성공한 각 건에 PayPal 응답 `seller_receivable_breakdown`에서 추출한 `payment.paypal_fee`, `payment.net_amount`와 함께 `payment.status = "CAPTURED"`, `payment.captured_amount`, `payment.penalty_rate`, `payment.capture_reason`을 기록하고, 모든 활성 건 처리가 완료되면 `reservation.depositStatus = "CAPTURED"` 확정.
- **`POST /admin/reservations/:id/deposit/refund` (`MANAGER` 이상 — `ADMIN` 및 할당 지점 `MANAGER`):**
  - 0~2일 전 취소 매입 건·노쇼 매입 건·오조작 매입 건 등 매입 완료(`CAPTURED`) 보증금의 사후 수동 환불을 위해 해당 예약의 **모든 `CAPTURED` 결제 건을 순회** 하며 각각 PayPal `POST /v2/payments/captures/{capture_id}/refund` (`PayPal-Request-Id: refund:{paymentId}`)를 호출한다. (이중 확인 + `reason` 사유 필수 + 감사 로그 기록 + 본사 텔레그램 경보)
  - **Request 본문:** `{ "refundRate": 50, "reason": "고객 불가항력 사정 확인 — 50% 사후 부분 환불" }`
    - `refundRate` ( **필수, 기본값 없음 — 명시 선택 필수** ): `100` (전체 환불 100%) \| `50` (부분 환불 50%). 누락 또는 허용 외 값이면 `400 VALIDATION_ERROR`를 반환한다.
    - `reason` (필수): 환불 사유 (최소 5자 이상, 감사 로그 기록).
  - **PayPal 호출 및 상태 갱신:**
    - `refundRate === 100`: 각 `CAPTURED` 건의 `capturedAmountUsd` 전액을 환불하고 `payment.refunded_amount = captured_amount`, `payment.status = "REFUNDED"`, `payment.refunded_at = NOW()`를 기록한다. 모든 `CAPTURED` 건 완료 시 `reservation.depositStatus = "REFUNDED"`로 확정한다.
    - `refundRate === 50`: 각 `CAPTURED` 건 호출 시 PayPal 요청 본문에 `amount: { value: (captured_amount * 0.50).toFixed(2), currency_code: "USD" }`를 지정해 50% 부분 환불하고, `payment.refunded_amount = captured_amount * 0.50`, `payment.status = "PARTIALLY_REFUNDED"`, `payment.refunded_at = NOW()`를 기록한다. 모든 `CAPTURED` 건 완료 시 `reservation.depositStatus = "PARTIALLY_REFUNDED"`로 확정한다.
  - **Response `200 OK` (예: `$200` 매입 건 50% 사후 부분 환불 시):**
    ```json
    {
      "data": {
        "reservationId": "33333333-3333-4333-8333-333333333301",
        "depositStatus": "PARTIALLY_REFUNDED",
        "refundRate": 50,
        "refundedAmountUsd": 100,
        "payments": [
          {
            "id": "44444444-4444-4444-8444-444444444401",
            "status": "PARTIALLY_REFUNDED",
            "capturedAmountUsd": 100,
            "refundedAmountUsd": 50,
            "refundedAt": "2026-12-25T05:00:00.000Z"
          },
          {
            "id": "44444444-4444-4444-8444-444444444402",
            "status": "PARTIALLY_REFUNDED",
            "capturedAmountUsd": 100,
            "refundedAmountUsd": 50,
            "refundedAt": "2026-12-25T05:00:00.000Z"
          }
        ]
      }
    }
    ```
- **다중(`1:N`) 건 순회 중 부분 실패 복구 (Partial Failure Reconciliation):**
  - 복수 가승인 건 중 일부만 성공하고 일부가 실패한 경우, **성공한 건은 DB에 즉시 최종 상태로 반영하고 미처리 건은 `AUTHORIZED`(환불 시 `CAPTURED`) 상태로 보존** 한 채 건별 처리 결과(`paymentResults`)를 포함한 **`502 PAYMENT_PROVIDER_ERROR`** 를 반환한다.
  - 이후 관리자가 콘솔에서 동일 액션을 재실행(새 `Idempotency-Key`)하면 이미 완료된 건은 건너뛰고 **미처리 건만 선택적으로 재실행(Reconciliation)** 하여 전체를 완결한다.

**부분 실패 시 `502 PAYMENT_PROVIDER_ERROR` 응답 예시 (`details.paymentResults`)**
```json
{
  "error": {
    "code": "PAYMENT_PROVIDER_ERROR",
    "message": "일부 보증금 결제 건 처리에 실패했습니다. 미처리 건을 재시도해 주세요.",
    "details": {
      "partialSuccess": true,
      "paymentResults": [
        { "paymentId": "44444444-4444-4444-8444-444444444401", "paymentKind": "INITIAL", "status": "VOIDED", "succeeded": true },
        { "paymentId": "44444444-4444-4444-8444-444444444402", "paymentKind": "INCREMENTAL", "status": "AUTHORIZED", "succeeded": false, "errorMessage": "PayPal upstream timeout" }
      ]
    }
  }
}
```
- **멱등성 vs `409 CONFLICT` 구분:**
  - **동일한 `Idempotency-Key` + 동일 payload 재시도:** 네트워크 타임아웃 복구 등 동일 요청 재전송은 **`200 OK`** 와 최초 처리 결과를 멱등하게 반환한다.
  - **동일한 `Idempotency-Key` + 상이한 payload:** **`409 IDEMPOTENCY_MISMATCH`** 를 반환한다.
  - **상이한 요청(신규 키)의 상태 충돌:** 예약의 모든 대상 결제 건이 이미 `VOIDED`/`CAPTURED`/`PARTIALLY_REFUNDED`/`REFUNDED` 완료되었거나 허용되지 않는 상태에서 호출하면 **`409 CONFLICT`** 를 반환한다. (부분 실패로 미처리 `AUTHORIZED`/`CAPTURED` 건이 남아 있는 경우는 재실행 허용)

### 6.10 `POST /admin/reservations/:id/notify/telegram`
예약의 매장 텔레그램 채널 및 본사 통합 채널 알림을 수동 재발송하고 결과를 `telegram_logs`에 기록한다. `internalNotes`는 포함하되 `privateNotes`는 제외한다.
- **60초 쿨다운 (`telegram_logs` 기준):** `telegram_logs`에서 동일 예약의 직전 발송 시도로부터 60초 이내 재요청 시 `429 RATE_LIMITED` (`Retry-After` 헤더 포함)를 반환한다.
- **`MANAGER` 실패 확인:** `MANAGER`는 권한 내 지점 예약의 `telegramStatus`(`PARTIAL_FAILED`/`FAILED`)와 `telegramLogs[]`의 상세 실패 사유를 알림 항목·예약 상세에서 확인하고 재발송할 수 있다.

**Request** (선택)
```json
{
  "targets": ["BRANCH", "HQ"]
}
```
- `targets`: `Array<"BRANCH" | "HQ">` (생략 시 기본 `["BRANCH", "HQ"]`, 지점 `telegram_chat_id` 미설정 시 `BRANCH`는 `SKIPPED`).

**Response `200 OK`**
```json
{
  "data": {
    "reservationId": "33333333-3333-4333-8333-333333333301",
    "telegramStatus": "PARTIAL_FAILED",
    "telegramLastSentAt": "2026-12-23T09:05:00.000Z",
    "results": [
      { "logId": "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a103", "target": "BRANCH", "status": "FAILED", "errorMessage": "Forbidden: bot was kicked from the group chat" },
      { "logId": "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a104", "target": "HQ", "status": "SENT", "errorMessage": null }
    ]
  }
}
```
- **주요 에러:** `400 VALIDATION_ERROR`, `403 FORBIDDEN_BRANCH`, `429 RATE_LIMITED`

### 6.11 `POST /admin/reservations/:id/email/correct-and-resend`
바운스 또는 도메인 오타(`gmial.com` 등) 이메일을 교정하고 확인 메일을 재발송한다.
- **관리 토큰 회전(재발급):** 기존 잘못된 이메일 주소(타인 수신 가능성)로 발급된 관리 링크를 무효화하기 위해, 이메일 교정 시 **새 CSPRNG 관리 토큰을 발급해 `manage_token_hash`를 교체** 한 뒤 새 관리 링크가 포함된 확인 메일을 발송한다.
- 이메일 주소 갱신, `emailBounceStatus = "CORRECTED"` 전환 및 `email_logs` 기록을 일관되게 처리한다.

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
    "reservationId": "33333333-3333-4333-8333-333333333301",
    "guestEmail": "jane.doe@gmail.com",
    "manageTokenRotated": true,
    "emailLogId": "55555555-5555-4555-8555-555555555502"
  }
}
```
- **주요 에러:** `400 VALIDATION_ERROR`, `403 FORBIDDEN_BRANCH`

### 6.12 `POST /admin/reservations/:id/email/send-template`
선택한 메일 템플릿으로 고객에게 안내 메일을 발송한다. **`SYSTEM` 템플릿과 `CUSTOM` 템플릿 모두 지원** 하며, 선택된 템플릿의 `requiresAltBranch === true`인 경우 `altBranchId`가 필수다(누락 또는 지점 주소·구글맵 링크 등 필수 정보 미충족 시 `400 VALIDATION_ERROR`).
- **치환 변수(`[[...]]`):** `[[customer_name]]`, `[[pax]]`, `[[reservation_date]]`, `[[reservation_time]]`, `[[branch_name_en]]`, `[[branch_address]]`, `[[branch_google_link]]`, `[[deposit_amount]]`, `[[alt_branch_name_en]]`, `[[alt_branch_address]]`, `[[alt_branch_google_link]]`, `[[duplicate_reservation_list]]`, `[[duplicate_count]]`, `[[reservation_code]]`, `[[manage_url]]`을 지원한다.

**Request**
```json
{
  "templateId": "66666666-6666-4666-8666-666666666602",
  "altBranchId": "11111111-1111-4111-8111-111111111107",
  "variables": {
    "customNote": "2호점은 도보 3분 거리입니다."
  }
}
```

---

## 7. 관리자 지점·슬롯 API

> **공휴일·임시 휴무 운영 정책:** 별도의 전역 공휴일 테이블(`/admin/holidays`)을 운영하지 않는다. 지점별 공휴일 영업 변경·임시 휴무·특별 정원 조정은 모두 지점 단위 **`slot_overrides`** 로 관리한다.

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/branches` | `VIEWER` | 지점 목록(`bookingMode`, `nameI18n`, `descriptionI18n`, `promoTextI18n`) 및 요일별 영업시간(`operatingHours`) 조회 (권한 범위 내) |
| `POST` | `/admin/branches` | `ADMIN` | 신규 지점 등록 (기본 7일 `branch_operating_hours` 자동 시드 포함) |
| `PATCH` | `/admin/branches/:id` | `MANAGER` | 지점 정보·정책(`nameI18n`, `descriptionI18n`, `promoTextI18n`, `bookingMode`, `maxPax`, `bookingCutoffHours`, `modifyCutoffMinutes`, `cancelCutoffMinutes`, `maxAdvanceDays`, `telegramChatId`, 주소) 수정 |
| `PUT` | `/admin/branches/:id/operating-hours` | `MANAGER` | 지점 요일별 영업시간·브레이크타임(`branch_operating_hours`) 7일 전체 원자적 교체 |
| `GET` | `/admin/slots/masters` | `VIEWER` | 표준 시간대 마스터 목록 조회 (`slotTime` 자연키 기준, 예: `"11:30"`, `"12:00"`) |
| `POST` | `/admin/slots/masters` | `ADMIN` | 시간대 마스터 추가 (`slotTime` 자연키) |
| `PATCH` | `/admin/slots/masters/:slotTime` | `ADMIN` | 시간대 마스터 수정/활성 전환 |
| `GET` | `/admin/slots/defaults` | `VIEWER` | 지점별 기본 슬롯 정원 조회 (`?branchId=`, `capacity >= 0`, `0` = 마감) |
| `PUT` | `/admin/slots/defaults` | `MANAGER` | 지점별 기본 슬롯 정원 일괄 저장 (`slotTime`, `capacity >= 0`, `0` = 마감) |
| `GET` | `/admin/slots/overrides` | `VIEWER` | 지점·기간의 일자별 슬롯 오버라이드 조회 (`?branchIds=&dateFrom=&dateTo=`, 단일 `branchId` 별칭 허용) |
| `PATCH` | `/admin/slots/overrides` | `MANAGER` | 단일·복수 일자(`dates[]`) 슬롯 오버라이드 일괄 반영 (`capacity: 0` 마감, `capacity: null` 또는 기본값 동일 시 오버라이드 삭제) |
| `GET` | `/admin/slots/effective` | `VIEWER` | 다중 지점·기간 기준 최종 유효 정원(`slot_overrides` > `slot_defaults` > `slot_masters` + `branch_operating_hours`) 및 현재 점유 팀 수 조회 (`?branchIds=&dateFrom=&dateTo=`) |

### 7.1 `PUT /admin/branches/:id/operating-hours`
지점의 요일별 영업시간·정기 휴무·브레이크타임(`branch_operating_hours`) **7일(`dayOfWeek: 0..6`) 전체를 단일 트랜잭션으로 원자적 교체** 한다. `MANAGER` 이상 권한과 해당 지점 스코프가 필요하며, 변경 diff를 `activity_logs.changes_json`(`BRANCH_OPERATING_HOURS_UPDATE`)에 기록한다.

- **Zod 검증 규칙:**
  - `operatingHours` 배열은 정확히 7개 요소여야 하며, `dayOfWeek` `0`~`6`이 중복 없이 모두 포함되어야 한다.
  - 각 요일의 `openTime`, `closeTime`은 `HH:mm` 형식이며 반드시 **`openTime < closeTime`** 을 충족해야 한다.
  - `breakStartTime`, `breakEndTime`은 둘 다 `null`이거나, 둘 다 `HH:mm`이면서 **`openTime < breakStartTime < breakEndTime <= closeTime`** 을 충족해야 한다. 위반 시 `400 VALIDATION_ERROR`를 반환한다.

**Request**
```json
{
  "operatingHours": [
    { "dayOfWeek": 0, "isClosed": false, "openTime": "17:00", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
    { "dayOfWeek": 1, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
    { "dayOfWeek": 2, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
    { "dayOfWeek": 3, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
    { "dayOfWeek": 4, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
    { "dayOfWeek": 5, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
    { "dayOfWeek": 6, "isClosed": false, "openTime": "17:00", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null }
  ]
}
```

**Response `200 OK`**
```json
{
  "data": {
    "branchId": "11111111-1111-4111-8111-111111111105",
    "operatingHours": [
      { "dayOfWeek": 0, "isClosed": false, "openTime": "17:00", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null },
      { "dayOfWeek": 1, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
      { "dayOfWeek": 2, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
      { "dayOfWeek": 3, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
      { "dayOfWeek": 4, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
      { "dayOfWeek": 5, "isClosed": false, "openTime": "11:30", "closeTime": "21:00", "breakStartTime": "14:00", "breakEndTime": "17:00" },
      { "dayOfWeek": 6, "isClosed": false, "openTime": "17:00", "closeTime": "21:00", "breakStartTime": null, "breakEndTime": null }
    ]
  }
}
```

### 7.2 `PATCH /admin/slots/overrides` 동작 규칙
1개 또는 복수 일자(`dates[]`)에 대해 지점·시간대(`branchId`, `slotTime`)별 정원(`capacity`) 및 사유(`reason`)를 일괄 반영한다. `slot_overrides`와 `slot_defaults` 모두 별도의 `enabled` 플래그를 두지 않고 `capacity` 단일 값으로 제어한다.
- **`capacity: 0`:** 해당 시간대를 마감(예약 불가) 처리한다.
- **`capacity: null` 또는 `slot_defaults`와 동일한 값:** 해당 오버라이드 행을 테이블에서 자동 삭제하여 지점 기본 정원(`slot_defaults`)으로 복원한다.
- **권한 검증:** `items`에 포함된 모든 `branchId`는 호출자의 지점 권한 범위 내에 있어야 하며, 미허용 지점이 포함되면 `403 FORBIDDEN_BRANCH`를 반환한다.

**Request**
```json
{
  "dates": ["2026-12-24", "2026-12-25"],
  "items": [
    { "branchId": "11111111-1111-4111-8111-111111111101", "slotTime": "18:00", "capacity": 6, "reason": "크리스마스 증원" },
    { "branchId": "11111111-1111-4111-8111-111111111101", "slotTime": "18:30", "capacity": 0, "reason": "단체 대관 마감" },
    { "branchId": "11111111-1111-4111-8111-111111111101", "slotTime": "19:00", "capacity": null }
  ]
}
```

### 7.3 `GET /admin/slots/effective`
캘린더·슬롯 관리 화면에서 다중 지점의 특정 기간(최대 42일) 최종 유효 정원과 현재 점유 팀 수를 일괄 조회한다.

**Response `200 OK`**
```json
{
  "data": [
    {
      "branchId": "11111111-1111-4111-8111-111111111101",
      "date": "2026-12-24",
      "slots": [
        {
          "slotTime": "18:00",
          "effectiveCapacity": 6,
          "bookedTeams": 4,
          "source": "OVERRIDE",
          "reason": "크리스마스 증원"
        }
      ]
    }
  ]
}
```
- `source`: `OVERRIDE` | `DEFAULT` | `MASTER` | `OPERATING_HOURS`

---

## 8. 관리자 중복 예약·메일 템플릿·바운스·사용자·감사 로그·통계 API

### 8.1 중복 예약 그룹 (`/api/v1/admin/duplicates/...`)

중복 예약 탐지는 예약 생성·수정 시 **즉시 이벤트 기반으로 실행** 된다. 동일 이메일 또는 동일 전화번호 매칭을 기본으로 하며, **고객명 단독 일치의 경우 방문일 `±2일` 이내 인접 예약** 에 한해 중복 의심 그룹(`AUTO`)으로 묶는다. 각 그룹은 순차 정수 번호 **`groupNo`** 를 가지며, 관리자 콘솔 UI는 `DUP-{groupNo}` 형식(예: `DUP-12`)으로 표시한다.

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/duplicates` | `VIEWER` | 중복 의심 그룹 목록 조회 (`?status=ACTIVE&branchIds=&search=&includePast=false&page=1&pageSize=50`) |
| `POST` | `/admin/duplicates/manual` | `MANAGER` | 예약 ID 목록을 수동 중복 그룹(`MANUAL`)으로 묶기 |
| `POST` | `/admin/duplicates/:groupId/clear` | `MANAGER` | 중복 아님 처리 (`status = "CLEARED"`) |
| `DELETE` | `/admin/duplicates/:groupId/members/:reservationId` | `MANAGER` | 그룹에서 특정 예약 제외 (잔여 멤버 1건 이하 시 그룹 자동 정리) |
| `POST` | `/admin/duplicates/:groupId/send-mail` | `MANAGER` | 고객에게 중복 확인 안내 메일 발송 및 `mailSentAt` 기록 |

- **`GET /admin/duplicates` Query Params:**
  - `status`: `ACTIVE` (기본) | `CLEARED`
  - `branchIds`: 콤마 구분 다중 지점 필터 (단일 `branchId` 별칭 허용, 생략 시 권한 내 전체 지점)
  - `search`: 예약번호, 고객명, 이메일, 전화번호 부분 일치 검색
  - `includePast`: `true` | `false` (기본 `false`, `false`면 오늘 이후 방문 예정 예약이 포함된 그룹만 반환)
  - `page` (기본 `1`), `pageSize` (기본 `50`, 최대 `200`)

**`GET /admin/duplicates` Response `200 OK`**
```json
{
  "data": [
    {
      "id": "77777777-7777-4777-8777-777777777701",
      "groupNo": 12,
      "type": "AUTO",
      "status": "ACTIVE",
      "matchReason": "EMAIL_MATCH",
      "mailSentAt": null,
      "createdAt": "2026-12-01T08:10:00.000Z",
      "members": [
        {
          "reservationId": "33333333-3333-4333-8333-333333333301",
          "reservationCode": "WBJ-20261224-8K3P",
          "branchId": "11111111-1111-4111-8111-111111111101",
          "branchNameKo": "왕비집 명동 센터점",
          "reservedDate": "2026-12-24",
          "slotTime": "18:30",
          "pax": 4,
          "guestName": "Jane Doe",
          "guestEmail": "jane.doe@example.com",
          "status": "CONFIRMED"
        }
      ]
    }
  ],
  "meta": {
    "page": 1,
    "pageSize": 50,
    "total": 2,
    "totalPages": 1
  }
}
```

**`POST /admin/duplicates/manual` Request**
```json
{
  "reservationIds": [
    "33333333-3333-4333-8333-333333333301",
    "33333333-3333-4333-8333-333333333302"
  ]
}
```

**`POST /admin/duplicates/:groupId/send-mail` Request**
```json
{
  "recipientEmail": "jane.doe@example.com",
  "templateId": "66666666-6666-4666-8666-666666666603"
}
```
- `recipientEmail` (선택): 그룹 멤버 간 이메일이 다를 경우 수신 대상을 명시 지정(생략 시 그룹 내 대표 예약의 `guestEmail` 사용).
- `templateId` (선택): 생략 시 시스템 중복 확인 안내 템플릿 사용.

**`POST /admin/duplicates/:groupId/send-mail` Response `200 OK`**
```json
{
  "data": {
    "groupId": "77777777-7777-4777-8777-777777777701",
    "groupNo": 12,
    "recipientEmail": "jane.doe@example.com",
    "mailSentAt": "2026-12-01T08:30:00.000Z",
    "emailLogId": "55555555-5555-4555-8555-555555555509"
  }
}
```

### 8.2 메일 템플릿 (`/api/v1/admin/mail-templates/...`)

메일 템플릿은 **`SYSTEM`** (시스템 자동 발송용, `code !== null`)과 **`CUSTOM`** (매장 일반 안내용, `code === null`) 2트랙으로 분리 운영하며, 대체 지점 선택이 필요한 템플릿은 `requiresAltBranch: true` 플래그로 표시한다.

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/mail-templates` | `VIEWER` | 메일 템플릿 전체 조회 (`templateType`, `code`, `requiresAltBranch` 포함) |
| `POST` | `/admin/mail-templates` | `MANAGER` | 신규 `CUSTOM` 템플릿 생성 (`templateType = "CUSTOM"`, `code = null`) |
| `PATCH` | `/admin/mail-templates/:id` | `MANAGER` (`SYSTEM` 템플릿은 `ADMIN` 전용) | 템플릿 제목·본문·언어·`requiresAltBranch` 수정 |
| `DELETE` | `/admin/mail-templates/:id` | `MANAGER` (`SYSTEM` 템플릿 삭제 불가) | `CUSTOM` 템플릿 삭제 |

- **`SYSTEM` 템플릿(`templateType = "SYSTEM"`, `code !== null`) 보호 규칙:**
  - `BOOKING_CONFIRMED`, `DEPOSIT_PENDING`, `BOOKING_MODIFIED`, `BOOKING_CANCELLED` 등 `SYSTEM` 템플릿은 **`ADMIN` 조회·수정 전용** 이다. `POST`로 `SYSTEM` 템플릿을 생성하거나 `MANAGER`가 `SYSTEM` 템플릿 수정·삭제를 시도하면 `403 FORBIDDEN`을 반환한다.
  - `ADMIN`을 포함해 `SYSTEM` 템플릿의 삭제(`DELETE`) 및 비활성화(`enabled: false`)는 `409 CONFLICT`로 차단한다.
- **`CUSTOM` 템플릿(`templateType = "CUSTOM"`, `code === null`) 관리 규칙:**
  - `MANAGER` 이상이 자유롭게 생성(`POST`)·수정(`PATCH`)·삭제(`DELETE`)할 수 있다.

**`GET /admin/mail-templates` Response `200 OK`**
```json
{
  "data": [
    {
      "id": "66666666-6666-4666-8666-666666666601",
      "templateType": "SYSTEM",
      "code": "BOOKING_CONFIRMED",
      "locale": "en",
      "name": "Reservation Confirmation (EN)",
      "subject": "Reservation Confirmed — Wangbijib",
      "body": "Hello [[customer_name]], ...",
      "requiresAltBranch": false,
      "enabled": true,
      "updatedAt": "2026-11-30T06:00:00.000Z"
    },
    {
      "id": "66666666-6666-4666-8666-666666666602",
      "templateType": "CUSTOM",
      "code": null,
      "locale": "en",
      "name": "Alternative Branch Guidance",
      "subject": "Alternative Branch Available — Wangbijib",
      "body": "We can accommodate your party at [[alt_branch_name_en]]...",
      "requiresAltBranch": true,
      "enabled": true,
      "updatedAt": "2026-11-30T06:00:00.000Z"
    }
  ]
}
```

### 8.3 바운스 이메일 조회 (`/api/v1/admin/emails/bounced`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/emails/bounced` | `VIEWER` | 반송(Bounce)·발송 실패 예약 목록 및 오타 교정 추천 도메인 조회 (`?branchIds=&resolved=false`, 단일 `branchId` 별칭 허용) |

### 8.4 사용자 및 가입 승인·지점 권한 관리 (`/api/v1/admin/users/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/users` | `ADMIN` | 관리자 계정 및 지점 권한 목록 조회 (`?approvalStatus=PENDING\|APPROVED\|REJECTED\|DISABLED`) |
| `POST` | `/admin/users` | `ADMIN` | 사전 등록 관리자 계정 생성 (`email`, `name`, `role`, `branchIds` — 즉시 `APPROVED`) |
| `POST` | `/admin/users/:id/approve` | `ADMIN` | `PENDING` 가입 신청 승인 (`role`, `branchIds` 지정 → `APPROVED`) |
| `POST` | `/admin/users/:id/reject` | `ADMIN` | `PENDING` 가입 신청 거절 (`REJECTED`) |
| `PATCH` | `/admin/users/:id` | `ADMIN` | 역할·지점 권한·상태 수정 (역할/권한 변경 또는 `DISABLED` 전환 시 활성 세션 즉시 무효화; 마지막 `ADMIN` 보호 `409 LAST_ADMIN_PROTECTED`) |

**`POST /admin/users/:id/approve` Request**
```json
{
  "role": "MANAGER",
  "branchIds": ["11111111-1111-4111-8111-111111111101"]
}
```

### 8.5 활동 감사 로그 (`/api/v1/admin/activity-logs`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/activity-logs` | `ADMIN` | 작업 이력 필터 조회 (`?actorType=&actorId=&targetType=&targetId=&action=&status=&search=&dateFrom=&dateTo=&page=&pageSize=`) |

**표준 `targetType` Enum:**
`RESERVATION` | `PAYMENT` | `BRANCH` | `SLOT_MASTER` | `SLOT_DEFAULT` | `SLOT_OVERRIDE` | `DUPLICATE_GROUP` | `MAIL_TEMPLATE` | `ADMIN_USER` | `EMAIL` | `TELEGRAM`

**표준 `action` Enum:**
- 예약: `RESERVATION_CREATE`, `RESERVATION_UPDATE`, `RESERVATION_STATUS_CHANGE`, `RESERVATION_CANCEL`, `RESERVATION_EXPIRE`
- 보증금: `DEPOSIT_AUTHORIZE`, `DEPOSIT_VOID`, `DEPOSIT_AUTO_VOID`, `DEPOSIT_CAPTURE`, `DEPOSIT_REFUND`
- 알림·이메일: `EMAIL_SEND`, `EMAIL_CORRECT_RESEND`, `EMAIL_BOUNCE`, `TELEGRAM_SEND`, `TELEGRAM_RESEND`
- 지점·슬롯: `BRANCH_CREATE`, `BRANCH_UPDATE`, `BRANCH_OPERATING_HOURS_UPDATE`, `SLOT_MASTER_CREATE`, `SLOT_MASTER_UPDATE`, `SLOT_DEFAULT_UPDATE`, `SLOT_OVERRIDE_UPDATE`
- 중복·템플릿: `DUPLICATE_MANUAL_CREATE`, `DUPLICATE_CLEAR`, `DUPLICATE_MEMBER_REMOVE`, `MAIL_TEMPLATE_CREATE`, `MAIL_TEMPLATE_UPDATE`, `MAIL_TEMPLATE_DELETE`
- 사용자·인증: `USER_CREATE`, `USER_APPROVE`, `USER_REJECT`, `USER_UPDATE`, `AUTH_LOGIN`, `AUTH_LOGOUT`

**`GET /admin/activity-logs` Response `200 OK`**
```json
{
  "data": [
    {
      "id": "99999999-9999-4999-8999-999999999901",
      "createdAt": "2026-12-24T10:15:00.000Z",
      "actorType": "ADMIN",
      "actorId": "22222222-2222-4222-8222-222222222201",
      "actorEmail": "manager@wangbijib.com",
      "actorName": "김매니저",
      "ip": "203.0.113.10",
      "action": "DEPOSIT_CAPTURE",
      "targetType": "PAYMENT",
      "targetId": "44444444-4444-4444-8444-444444444401",
      "targetSummary": "WBJ-20261224-8K3P / Jane Doe (10)",
      "changesJson": {
        "depositStatus": { "before": "AUTHORIZED", "after": "CAPTURED" },
        "capturedAmountUsd": { "before": null, "after": 100 }
      },
      "details": "예약 시각 30분 경과 노쇼 확정",
      "status": "SUCCESS"
    }
  ],
  "meta": {
    "page": 1,
    "pageSize": 50,
    "total": 412,
    "totalPages": 9
  }
}
```
- `changesJson`: 변경된 필드별 `{ before, after }` diff 객체 (`Record<string, { before: unknown, after: unknown }>`). 변경 필드가 없는 이벤트는 `null` 또는 `{}`을 반환한다.

### 8.6 예약 통계 (`/api/v1/admin/analytics`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/analytics/overview` | `VIEWER` | 기간·지점별 예약율(슬롯 점유율), 노쇼율·취소율, 전화번호 국가코드 기준 국가별 예약 분포, 시계열 추이 조회 (`?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD&branchIds=&groupBy=day\|week\|month`, 단일 `branchId` 별칭 허용) |

- **조회 기간 상한:** `dateFrom` ~ `dateTo` 기간은 **최대 366일** 까지 허용하며, 초과 시 `400 VALIDATION_ERROR`를 반환한다.
- **권한 필터링:** `MANAGER`/`VIEWER`는 본인에게 허용된 지점(`user_branch_permissions`) 범위로 자동 필터링되며, 미허용 지점이 `branchIds`에 포함되면 `403 FORBIDDEN_BRANCH`를 반환한다.
- **산출 기준 (분모가 `0`인 비율 지표는 `null` 반환, `PENDING_PAYMENT`·`EXPIRED` 제외):**
  - `bookingRate` (예약율): `(CONFIRMED + NO_SHOW) ÷ totalSlotCapacity` (기간 내 가용 슬롯 총합은 `slot_overrides` > `slot_defaults` > `slot_masters` 기준, `branch_operating_hours` 정기 휴무·영업시간 외·브레이크타임 제외)
  - `noShowRate` (노쇼율): `NO_SHOW ÷ (과거 도래한 CONFIRMED + NO_SHOW)` (방문 시각 `reserved_at <= NOW()`가 경과한 예약 기준)
  - `cancelRate` (취소율): `CANCELLED ÷ (CONFIRMED + NO_SHOW + CANCELLED)` (`EXPIRED` 제외)
  - `depositCapturedUsd` (순 보증금 매입액, Net Captured USD): 기간 내 `NO_SHOW` 및 위약금 구간 취소(D-2 50% / D-1·당일 100%)로 매입된 보증금(`captured_amount`) 합계에서 사후 환불 완료 금액(`COALESCE(refunded_amount, 0)`)을 차감한 순 매입액 (`SUM(captured_amount - COALESCE(refunded_amount, 0))` — 100% 전액 환불 `REFUNDED` 및 50% 부분 환불 `PARTIALLY_REFUNDED` 모두 정확 반영)
  - `depositNetSettlementUsd` (수수료 차감 기준 지점 순정산액, Net Settlement USD): 기간 내 매입 건의 순수령액(`net_amount = captured_amount - paypal_fee`)에서 사후 환불액(`COALESCE(refunded_amount, 0)`)을 차감 반영한 순정산액 (100% 전액 환불 `REFUNDED` 건 제외 및 50% 부분 환불 `PARTIALLY_REFUNDED` 시 `net_amount - refunded_amount` 반영 — PayPal 결제 수수료는 지점 부담이며 환불 시 미반환)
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
      "bookedTeams": 1242,
      "bookingRate": 0.591,
      "confirmedCount": 1180,
      "noShowCount": 62,
      "cancelledCount": 178,
      "noShowRate": 0.050,
      "cancelRate": 0.125,
      "depositCapturedUsd": 400,
      "depositNetSettlementUsd": 384.5
    },
    "byBranch": [
      {
        "branchId": "11111111-1111-4111-8111-111111111105",
        "branchNameKo": "왕비집 종로점",
        "bookedTeams": 310,
        "slotCapacity": 420,
        "bookingRate": 0.738,
        "noShowRate": 0.042,
        "depositCapturedUsd": 200,
        "depositNetSettlementUsd": 192.25
      }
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
      {
        "bucket": "2026-11-01",
        "reservations": 48,
        "pax": 176,
        "confirmed": 41,
        "noShow": 2,
        "cancelled": 5,
        "slotCapacity": 63,
        "bookingRate": 0.683
      }
    ]
  }
}
```

---

## 9. 외부 Webhook API (`/webhooks/...`)

Webhook 엔드포인트는 외부 서비스의 비동기 재전송을 고려해 **이벤트 ID 기준 멱등성(Idempotency)** 을 보장한다.

| Method | Path | 검증 방식 | 처리 내용 |
|---|---|---|---|
| `POST` | `/webhooks/paypal` | PayPal Webhook 서명 헤더 검증 (`PAYPAL-TRANSMISSION-SIG` 등 + `PAYPAL_WEBHOOK_ID`) | 결제 상태 비동기 동기화 |
| `POST` | `/webhooks/brevo` | Brevo Webhook Secret / IP 화이트리스트 검증 | 이메일 도달/바운스 상태 반영 |

> **매장 직원 텔레그램 자동 알림 (Outbound Bot API):** 백엔드에서 Telegram Bot API(`sendMessage`)로 매장·본사 직원 채널에 비동기 자동 발송하고 모든 시도를 `telegram_logs`에 기록한다.
> - **예약 이벤트 (신규 확정·변경·취소·보증금 상태 변경):** 해당 지점 채널(`branches.telegram_chat_id`) + 본사 통합 채널(`TELEGRAM_CHAT_ID_HQ`) **2곳 동시 발송** (지점 채널 미설정 시 본사 채널 단독 발송)
> - **운영 이슈 (이메일 바운스·중복 예약 감지·직원 가입 승인 대기):** 본사 통합 채널(`TELEGRAM_CHAT_ID_HQ`) 단독 발송
> - 알림 발송 실패가 예약 트랜잭션을 롤백하지 않으며, 실패 시 `telegram_logs`·`telegramStatus` 및 `activity_logs`에 기록 후 콘솔에서 `POST /admin/reservations/:id/notify/telegram`으로 재발송할 수 있다.

### 9.1 `POST /webhooks/paypal`
처리 대상 이벤트 (`1:N` 다중 가승인 구조에서는 해당 `reservation_payments` 행을 갱신한 뒤 예약 전체의 활성 결제 집계 상태에 따라 `reservations.deposit_status`를 동기화):
- `PAYMENT.AUTHORIZATION.CREATED` → 대상 예약(`PENDING_PAYMENT`) 또는 추가 가승인 주문(`INCREMENTAL`)이 이미 TTL 만료(`EXPIRED`)·취소(`CANCELLED`)된 경우 카드 홀드 방치 방지를 위해 즉시 PayPal `Void` API를 호출해 해제하고 감사 로그 기록(추가 주문 지연 승인 해제 시 기존 확정 예약 영향 없음)
- `PAYMENT.AUTHORIZATION.VOIDED` → 해당 `reservation_payments.status = "VOIDED"` 반영, 활성 `AUTHORIZED` 건이 모두 해제된 경우 `reservations.deposit_status = "VOIDED"`
- `PAYMENT.CAPTURE.COMPLETED` → 해당 `reservation_payments.status = "CAPTURED"` 및 `seller_receivable_breakdown` 기반 `paypal_fee`·`net_amount` 반영, 잔여 `AUTHORIZED` 건이 없으면 `reservations.deposit_status = "CAPTURED"`
- `PAYMENT.CAPTURE.REFUNDED` → 수신한 환불 금액을 `reservation_payments.refunded_amount`에 반영하고 전액 환불(`refunded_amount >= captured_amount`) 시 `status = "REFUNDED"`, 50% 등 부분 환불(`0 < refunded_amount < captured_amount`) 시 `status = "PARTIALLY_REFUNDED"`로 동기화한 뒤, 예약 내 매입 건 집계 결과에 따라 `reservations.deposit_status`를 `"REFUNDED"` 또는 `"PARTIALLY_REFUNDED"`로 갱신
- `PAYMENT.AUTHORIZATION.EXPIRED` → 해당 `reservation_payments.status = "EXPIRED"` 반영, 활성 `AUTHORIZED` 건이 모두 소진된 경우 `reservations.deposit_status = "EXPIRED"` (29일 만료 시 본사 경보)

이미 처리된 `event.id`는 재처리 없이 `200 OK`를 반환한다. 서명 검증 실패 시 `401 UNAUTHORIZED`를 반환한다.

### 9.2 `POST /webhooks/brevo`
**Brevo** 의 `delivered`, `hard_bounce`, `soft_bounce`, `blocked` 이벤트를 수신해 `email_logs`를 갱신한다. 바운스 발생 시 해당 예약의 `reservations.email_bounce_status`를 `BOUNCED`로 업데이트해 관리자 콘솔 바운스 목록 및 상단 알림(Bell)에 즉시 노출되도록 한다.

---

## 10. 표준 에러 코드 및 HTTP 상태 코드

| Error Code | HTTP | 발생 상황 |
|---|---|---|
| `VALIDATION_ERROR` | `400` / `422` | 필수 파라미터 누락(`policyAgreed`, `requiresAltBranch` 시 `altBranchId` 등), 날짜/이메일/E.164 형식 오류, `notes` 수정 시도, 조회 기간 상한(366일/42일/7일) 초과 |
| `MAX_PAX_EXCEEDED` | `400` | 전역 상한(79명) 또는 지점 `maxPax` 초과 |
| `DATE_OUT_OF_RANGE` | `400` | 과거 일자 또는 최대 사전예약 기간(`maxAdvanceDays`, 기본 21일) 초과 날짜 요청 |
| `TURNSTILE_FAILED` | `400` | Cloudflare Turnstile 봇 검증 토큰 누락 또는 실패 |
| `UNAUTHORIZED` | `401` | 관리자 미로그인, 세션 만료/무효화, Webhook 서명 검증 실패 |
| `FORBIDDEN` | `403` | 역할 권한 부족 (`VIEWER`의 운영 데이터 변경 요청 — 본인 개인 읽음 `POST /admin/reservations/:id/read` 제외, 비 `ADMIN`의 사용자 관리·`SYSTEM` 템플릿 생성/수정/삭제·`NO_SHOW` → `CONFIRMED` 예외 복구) |
| `FORBIDDEN_BRANCH` | `403` | 할당되지 않은 지점의 예약/슬롯/통계 접근 시도 |
| `ACCOUNT_PENDING_APPROVAL` | `403` | 간편가입 신청 완료 후 본사 관리자 승인 대기 중 (`PENDING`) |
| `ACCOUNT_REJECTED` | `403` | 가입 신청이 거절된 계정 (`REJECTED`) |
| `ACCOUNT_DISABLED` | `403` | 관리자에 의해 비활성화된 계정 (`DISABLED`) |
| `NOT_FOUND` | `404` | 존재하지 않는 지점(`HIDDEN` 지점의 Public 조회 포함)·예약·템플릿·중복 그룹 |
| `INVALID_MANAGE_TOKEN` | `404` | 유효하지 않거나 회전(재발급)으로 폐기된 고객 관리 토큰 |
| `SLOT_FULL` | `409` | 해당 시간대 잔여 예약 가능 팀 수 소진 |
| `BRANCH_CLOSED` | `409` | `bookingMode !== "ONLINE"` 지점(`WALK_IN_ONLY` 등), 정기 휴무(`branch_operating_hours`), `slot_overrides`/`slot_defaults` 정원 `0` 마감, 브레이크타임/영업 외 시간대 예약 시도 |
| `CUTOFF_EXCEEDED` | `409` | 신규 예약 마감(`bookingCutoffHours`, 기본 6시간 전), 고객 셀프 변경 마감(`modifyCutoffMinutes`, 기본 30분 전), 또는 고객 셀프 취소 마감(`cancelCutoffMinutes`, 기본 1분 전) 경과 |
| `MODIFY_RESTRICTED_PENALTY_WINDOW` | `409` | 보증금(`AUTHORIZED`) 보유 예약이 D-2 이후 위약금 구간(`daysUntilVisit <= 2`, KST)에 진입하여 고객 셀프 날짜 변경(연기) 차단 |
| `DEPOSIT_EXPIRY_EXCEEDED` | `409` | 보증금(`AUTHORIZED`) 보유 예약 날짜 연기 시 새 방문 시각이 PayPal 29일 가승인 최빠른 만료 안전선(`earliestExpiresAt - 24h`, 즉 `MIN(expires_at) - 24h`) 초과 |
| `PAYMENT_TTL_EXPIRED` | `409` | 15분 결제 대기 시간 초과로 신규 `PENDING_PAYMENT` 예약 또는 인원 증가 `INCREMENTAL` 추가 가승인 주문 만료(`EXPIRED`) |
| `IDEMPOTENCY_MISMATCH` | `409` | 동일 `Idempotency-Key` 헤더로 최초 요청과 상이한 payload 재전송 |
| `VERSION_CONFLICT` | `409` | 낙관적 락 `version` 불일치 (다른 관리자가 먼저 수정함) |
| `LAST_ADMIN_PROTECTED` | `409` | 시스템 내 마지막 활성 `ADMIN` 계정의 비활성화 또는 역할 강등 시도 |
| `CONFLICT` | `409` | 이미 취소·만료된 예약 변경, 이미 모든 대상 건이 완료된 Void/Capture/Refund의 신규 키 재호출, 동일 `Idempotency-Key` 처리 중(in-flight), `SYSTEM` 템플릿 삭제·비활성화 시도 |
| `PAYMENT_AUTHORIZATION_FAILED` | `422` | PayPal 카드 가승인 거절 또는 결제 금액 불일치 |
| `RATE_LIMITED` | `429` | IP·세션·엔드포인트별 호출 한도 또는 `telegram_logs` 기준 텔레그램 재발송 60초 쿨다운 초과 (`Retry-After` 헤더 포함) |
| `INTERNAL_ERROR` | `500` | 예기치 못한 서버 내부 오류 |
| `PAYMENT_PROVIDER_ERROR` | `502` | PayPal API 장애·타임아웃 등 외부 결제 제공사 오류 (다중 `1:N` 건 순회 중 부분 실패 시 `details.paymentResults` 포함) |

---

## 11. 보안 및 Rate Limiting 정책

### 11.1 보안 원칙

- **CORS:** 운영 `https://booking.wangbijib-restaurant.com`·`https://admin.wangbijib-restaurant.com`(개발 `dev-booking.`·`dev-admin.`) Origin만 명시적으로 허용한다.
- **비회원 관리 토큰:** 최소 32바이트 CSPRNG 토큰을 발급하며 DB에는 SHA-256 해시(`manage_token_hash`)만 저장한다. 링크 재발송 및 이메일 교정 시 새 토큰으로 회전(기존 링크 무효화)하며, 예약번호 단독으로 조회·변경·취소할 수 없다.
- **동시성 제어:** 예약 생성·변경 시 PostgreSQL 트랜잭션과 슬롯 단위 Advisory Lock(`pg_advisory_xact_lock`)으로 오버부킹을 원천 차단하고, 관리자 동시 수정은 `version` 낙관적 락으로 보호한다.
- **감사 추적:** 관리자 변경 요청(예약 수정, 상태/보증금 변경, 슬롯/지점/사용자 설정, 메일·텔레그램 발송)은 `activity_logs`에 수행자(`actor_id`)와 변경 diff(`changesJson`)를 함께 기록한다.
- **개인정보 보호:** 공개 API 에러 메시지나 Magic Link 재발송 응답에서 타인의 이메일·예약 존재 여부를 추론할 수 없도록 응답을 일관화한다.

### 11.2 Rate Limiting 기준

| 대상 엔드포인트 | 기본 한도 (IP 기준) | 추가 보호 |
|---|---|---|
| `GET /public/branches*` | 120 req / 1분 | - |
| `POST /public/reservations` | 10 req / 10분 | Cloudflare Turnstile + `Idempotency-Key` |
| `POST /public/reservations/:code/paypal/authorize` | 15 req / 10분 | 예약 코드·상태 검증 + `Idempotency-Key` |
| `GET/PATCH/POST /public/manage/:token*` | 30 req / 5분 | 불투명 토큰 검증 (`paypal/authorize-additional`, `cancel`은 `Idempotency-Key`) |
| `POST /public/manage/resend-link` | 5 req / 15분 (IP 및 예약번호 기준) | Cloudflare Turnstile + `Idempotency-Key` |
| `GET /admin/auth/oauth/:provider/start` | 30 req / 5분 | `redirectUri` `.env` 화이트리스트 검증 |
| `POST /admin/reservations/:id/notify/telegram` | 예약당 1 req / 60초 쿨다운 (`telegram_logs` 기준) | Admin 세션 + RBAC |
| `GET /admin/events` | 세션당 동시 SSE 연결 제한 | Admin 세션 + 지점 스코프 필터링 |
| `/api/v1/admin/*` | 300 req / 1분 (세션 기준) | Google·Kakao OAuth + RBAC |
