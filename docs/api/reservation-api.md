# Wangbijib RMS — 예약 및 관리 API 명세서

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** REST API 상세설계  
**문서버전:** Draft 0.112
**최근작성일:** 2027.01.02 12:59:21
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [backend-architecture.md](../architecture/backend-architecture.md) · [data-model.md](../architecture/data-model.md) · [reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) · [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) · [notification-and-template-policy.md](../policies/notification-and-template-policy.md) · [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md)

---

## 1. API 공통 규약

### 1.1 Base URL 및 경로 체계

| 구분 | Base URL / 경로 | 용도 |
|---|---|---|
| 비즈니스 API | `https://api.wangbijib-restaurant.com/api/v1` | 고객 예약(`/public/*`) 및 관리자 콘솔(`/admin/*`) |
| 시스템 헬스체크 | `https://api.wangbijib-restaurant.com/health` | 업타임 모니터링 및 배포 검증 |
| 외부 Webhook | `https://api.wangbijib-restaurant.com/api/v1/webhooks/*` | PayPal · 이메일(Brevo) 비동기 콜백 |

### 1.2 데이터 및 시간 포맷

- **Content-Type:** 기본 `application/json; charset=utf-8` (실시간 SSE 스트림 `/api/v1/admin/events`는 `text/event-stream; charset=utf-8`)
- **필드 명명:** 요청·응답 JSON 키는 모두 `camelCase`를 사용한다. (DB 컬럼 `snake_case`와 API 계층에서 매핑)
- **식별자(ID):** 엔티티 ID(`id`, `branchId`, `templateId` 등)는 표준 **UUID** 문자열(예: `"550e8400-e29b-41d4-a716-446655440000"`)을 사용한다. 단, 지점 슬롯(`slot_defaults`·`slot_overrides`)은 `branchId` + `slotTime` (`HH:mm`, 예: `"11:30"`)을 자연키로 사용한다.
- **전화번호:** `guestPhone`은 하이픈·공백이 없는 엄격 **E.164** 포맷(예: `"+14155550199"`)으로 송수신한다.
- **고객명 (`guestName`, 영문 고정):** 직원이 읽을 수 있도록 영문만 허용한다. 앞뒤 공백 제거·연속 공백 1칸 정규화 후 2~50자, 정규식 `^[A-Za-z][A-Za-z .'-]*$`(영문 대소문자·공백·점·하이픈·아포스트로피, 첫 글자는 영문 — 예: `Jane Doe`, `John Smith Jr.`, `Mary-Jane O'Brien`)를 통과해야 하며 위반 시 `400 VALIDATION_ERROR`(`field: "guestName"`). 악센트·한글·일본어 등은 자동 변환하지 않고 거부한다. 고객 예약 생성(4.3절)·관리자 예약 생성(6.5.1절)·관리자 수정(6.6절)에 동일 적용하며, 고객은 이름을 수정할 수 없다(4.6절). **레거시 이관 예약** 은 원문 그대로 유지하고, 이름을 새로 입력·변경하는 요청에만 검증한다(이름 외 필드만 바꾸는 수정은 기존 이름을 검증하지 않음).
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
    },
    "requestId": "req-1a2b"
  }
}
```
- `requestId`: 요청 추적 ID(항상 포함). 스키마 검증 실패(`400 VALIDATION_ERROR`)의 `details`는 `{ "issues": [{ "field": "...", "message": "..." }] }` 형태다.

### 1.4 기술 스택 및 OpenAPI 3.1 계약 관리

- **API 스택:** **Fastify + Zod (`fastify-type-provider-zod` + `@fastify/swagger`)** 기반으로 요청·응답 스키마 검증과 **OpenAPI 3.1 스펙(`openapi.json`)** 자동 생성을 단일 소스(SSOT)로 결합한다.
- **프론트엔드 계약 동기화:** `wangbijib-rms-booking`과 `wangbijib-rms-console`은 `wangbijib-rms-api`가 생성한 OpenAPI 3.1 스펙에서 TypeScript 타입을 자동 생성한다.
- **트랜잭션 이메일 제공사:** **Brevo** (API 발송 + `/api/v1/webhooks/brevo` 도달·바운스 연동).

### 1.5 `Idempotency-Key` 공통 규약

중복 클릭·네트워크 재시도로 인한 중복 예약·중복 결제·중복 메일 발송을 방지하기 위해 주요 상태 변경 엔드포인트는 요청 헤더 `Idempotency-Key`(UUID)를 지원한다.

- **적용 대상:**
  - 고객 Public API: `POST /public/reservations`, `POST /public/reservations/:code/payment/authorize`, `POST /public/manage/:token/payment/authorize-additional`, `POST /public/manage/:token/cancel`
  - 관리자 예약금 API: `POST /admin/reservations/:id/deposit/void`, `POST /admin/reservations/:id/deposit/capture`, `POST /admin/reservations/:id/deposit/refund`, `POST /admin/reservations/:id/deposit/legacy-refunded`, `POST /admin/reservations/:id/deposit/legacy-paid`
  - 관리자 예약 생성·지점 이동 API: `POST /admin/reservations`, `POST /admin/reservations/:id/transfer`
  - (총 9종 — [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 6.1절)
- **보관 TTL:** **24시간** (`idempotency_keys` 저장소)
- **응답 규칙:**
  - **동일 키 + 동일 payload 재시도:** 이미 완료된 경우 최초 성공 응답(`200`/`201`)과 동일한 본문을 재반환한다.
  - **동일 키 + 상이한 payload:** `409 IDEMPOTENCY_MISMATCH`를 반환한다.
  - **동일 키 요청이 아직 처리 중(in-flight):** `409 IDEMPOTENCY_IN_PROGRESS`를 반환한다.
  - **처리 실패(오류 응답):** 오류 응답(`4xx`/`5xx`)은 저장·재반환하지 않는다. 키는 `FAILED`로 남고, 같은 키로 다시 보내면(payload가 달라도) 새 요청으로 처음부터 다시 실행한다 — 검증 오류를 고친 재시도나 일시 장애 후 재시도를 같은 키로 허용하기 위함이며, 도메인 변경은 트랜잭션 롤백으로 남지 않으므로 중복이 생기지 않는다.

---

## 2. 도메인 Enum 및 예약·예약금 정책

모든 Enum 값과 정책은 `data-model.md` 및 `docs/policies/*.md`와 정확히 일치한다.

### 2.1 공통 Enum

| 필드 | 허용 값 | 설명 |
|---|---|---|
| `status` | `PENDING_PAYMENT` \| `CONFIRMED` \| `NO_SHOW` \| `CANCELLED` \| `EXPIRED` | 예약 진행 상태 ( **방문 마킹(`VISITED`) 없음** — 정상 방문은 `CONFIRMED` 유지, 방문일 기준 2일 이내(D+0 ~ D+1) 노쇼만 수동 마킹, +2일 미처리 예약금은 정상 방문 판단 자동 `Void`; 10분 결제 TTL 만료는 `EXPIRED`) |
| `bookingMode` | `ONLINE` \| `WALK_IN_ONLY` \| `HIDDEN` | 지점 예약 노출 모드 (`ONLINE`: 온라인 예약 가능, `WALK_IN_ONLY`: 워크인 전용 안내 노출, `HIDDEN`: 고객 화면 비노출) |
| `displayStatus` | `CONFIRMED` \| `VISITED` \| `NO_SHOW` \| `CANCELLED` | 관리자 응답 전용 표시 상태 (v0.12.0, DB 저장 없음). `VISITED`(방문완료) = `status` 가 `CONFIRMED` 이고 방문 시각 + 10분(`VISIT_DONE_AFTER_MS`, 노쇼 처리 가능 시작 시각과 같음)이 지난 예약. 그 외에는 `status` 와 같다. 노쇼 확정·취소·예약금 처리는 `status` 기준 그대로 |
| `depositStatus` | `NA` \| `PENDING` \| `AUTHORIZED` \| `CAPTURED` \| `VOIDED` \| `EXPIRED` \| `PARTIALLY_REFUNDED` \| `REFUNDED` \| `CAPTURE_DECLINED` \| `TRANSFERRED` \| `CARD_SAVED` \| `AUTH_FAILED` \| `DEPOSIT_PENDING` | 예약의 예약금 상태 (`DEPOSIT_PENDING`: 결제 대기 — 예약금을 내지 않은 예약금 대상 인원 예약(직원 생성·증원, 레거시 이관. v1.2.0 까지 `LEGACY_PENDING`) — 결제 기한 전이면 관리 화면에서 `DEPOSIT_RETRY` 로 결제, 관리 화면 응답 `depositRetryDeadline` 은 그 예약의 기한(`deposit_due_at` — 직원 요청은 요청 후 1시간, 이관 예약은 방문 2일 전 00:00 KST), [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절·[data-model.md](../architecture/data-model.md) 8.2절; `PARTIALLY_REFUNDED`: 50% 사후 부분 환불, `REFUNDED`: 100% 전액 환불, `CAPTURE_DECLINED`: 위약금 승인 거절 — 매장 손실 처리, `TRANSFERRED`: 지점 이동으로 가승인을 새 예약으로 이전한 원래 예약 — 승인·정산·통계 제외) |
- `staffPaxRequest` (api 1.12.0): 직원이 늘린 인원의 결제 요청 — `{ pax, newDepositAmountUsd, expiresAt, cancelsIfUnpaid }` 또는 `null` (`cancelsIfUnpaid`: 기한까지 미결제면 예약 전체가 자동 취소되는지 — 자동 취소 대상 미납 예약만 `true`). 고객이 `{ version, pax }` 로 `PATCH` 하면 증원 재가승인 응답(`requiresAdditionalDeposit: true`, `paymentExpiresAt` = 이 `expiresAt`)이 온다. 미결제로 기한이 지나면 예약은 그대로다(payment-and-deposit-policy.md 3.4.1절). 결제 대기·가승인 실패 예약의 요청(`expiresAt` = 원래 결제 기한 `depositRetryDeadline`)은 미결제면 예약이 자동 취소되고, 열려 있는 동안 이전 금액 재결제(`{ version }` 또는 요청보다 적은 인원)는 `409 STAFF_PAX_REQUEST_OPEN` 이다. 요청 인원으로의 결제는 공개 최대 인원(지점 `maxPax`·79명) 검사를 하지 않는다(직원 초과 예약 인원).
| `paymentStatus` | `CREATED` \| `AUTHORIZED` \| `CAPTURED` \| `VOIDED` \| `EXPIRED` \| `PARTIALLY_REFUNDED` \| `REFUNDED` \| `FAILED` \| `CAPTURE_DECLINED` \| `VOID_PENDING` | 결제 트랜잭션 상태 (`PARTIALLY_REFUNDED`: 50% 사후 부분 환불, `REFUNDED`: 100% 전액 환불, `VOID_PENDING`: 증원 재가승인으로 교체되어 해제 대기 중) |
| `paymentKind` | `INITIAL` \| `INCREMENTAL` | 결제 건 구분 (`INITIAL`: 최초 예약 가승인, `INCREMENTAL`: 증원 재가승인(교체) — 현재 구간 금액이 더 큰 인원 증가 시 새 전체 예약금액으로 받은 교체 가승인) |
| `telegramStatus` | `PENDING` \| `SENT` \| `PARTIAL_FAILED` \| `FAILED` \| `SKIPPED` | 매장·본사 예약 채널 텔레그램 알림 발송 상태 (DB 컬럼 없이 `telegram_logs`에서 조회 시 계산, 6.4절) |
| `systemTemplate` | `BOOKING_CONFIRMED` \| `BOOKING_MODIFIED` \| `BOOKING_CANCELLED` \| `DEPOSIT_VOIDED` \| `DEPOSIT_CAPTURED` \| `DEPOSIT_REFUNDED` \| `MANAGE_LINK_RESEND` \| `PAYMENT_EXPIRED_VOIDED` \| `BOOKING_TRANSFERRED` \| `VISIT_REMINDER` | 자동 발송 메일 코드 (`mail_templates.system_code` 행의 영문 1벌, `ADMIN` 콘솔 수정, 언어 개념 없음, 8.1.1절) |
| `role` | `ADMIN` \| `MANAGER` \| `VIEWER` | 관리자 권한 등급 |

### 2.2 예약 마감 · 예약 가능 기간 · 단체 예약금 정책

- **전 지점 공통 (2026.12.17):** 아래 세 마감과 예약 가능 기간은 지점별 값이 아닌 전 지점 공통 예약 정책(`booking_policy`)이다. 조회 `GET /public/booking-policy`, 수정 `PATCH /admin/booking-policy`(`ADMIN`, 7장). `GET /public/branches` 와 관리 페이지 `branch` 블록은 호환을 위해 같은 값을 지점마다 그대로 내려준다. 같은 행의 예약금 구간표 `depositTiers`(아래 예약금 기준, 2026.12.26)도 같은 공개 조회로 내려주고 같은 `PATCH` 로 수정한다.
- **마감 시간 분리:**
  - **신규 예약 마감 (`bookingCutoffHours`, 기본 `6`시간 전):** 방문 시각 6시간 전까지 신규 예약 가능. 고객 예약 변경 시 **새로 이동하려는 대상 슬롯** 에도 동일하게 적용된다.
  - **고객 변경 마감 (`modifyCutoffMinutes`, 기본 `30`분 전):** 기존 예약 방문 시각 30분 전까지 고객 변경 가능.
  - **고객 취소 마감 (`cancelCutoffMinutes`, 기본 `1`분 전):** 기존 예약 방문 시각 1분 전까지 고객 취소 가능.
- **예약 가능 기간 (`maxAdvanceDays`, 기본 `21`일):** 전 인원(1~79인) 공통으로 KST 오늘 기준 `maxAdvanceDays` 일 후까지 예약 가능(전 지점 공통 1~30, PayPal 사용 중에는 21 이하). 과거 일자 또는 `maxAdvanceDays` 초과 요청은 `400 DATE_OUT_OF_RANGE`를 반환한다.
- **예약금(`AUTHORIZED`) 예약 날짜 연기 시 필요할 때만 재가승인:** `depositStatus === "AUTHORIZED"` 예약의 새 방문일이 `newReservedDate + 2일 <= depositExpiresAt`(노쇼 처리 D+0~D+1와 `D+2` 자동 `Void`가 만료 전에 끝남)이면 결제 절차 없이 변경한다. 초과하면 고객 변경(`PATCH /public/manage/:token`)은 증원과 동일한 재가승인(교체) 흐름(`requiresAdditionalDeposit: true`, `reauthorizationReason: "DATE_EXPIRY"` 또는 `"BOTH"`)으로 처리하고, 관리자 변경(`PATCH /admin/reservations/:id`)·지점 이동(`POST /admin/reservations/:id/transfer`)은 카드를 새로 승인받을 수 없으므로 **`409 REAUTHORIZATION_REQUIRED`** 로 거절한다. 새 가승인은 29일 홀드 기간을 새로 시작하고 가승인 시점을 방문일에 더 가깝게 옮긴다.
- **단체 예약금 적용 기준 및 산출 공식:** **예약금 대상 인원** (2026.12.26 — 기본 5인 이상, 이전 9인 이상) 예약 시 USD 기준 카드 가승인(`AUTHORIZE`) 필수. 인원별 금액은 전 지점 공통 `booking_policy` 의 예약금 구간표 `depositTiers`(`{ minPax, maxPax, amountUsd }` 행 목록, `ADMIN` 이 콘솔에서 표 전체를 편집)로 정한다. 예약금 = 인원이 들어가는 구간의 `amountUsd`, 어느 구간에도 없으면(첫 구간 미만·구간 사이 빈 인원·빈 표) `$0`. 금액은 서버가 `calcDepositUsd(pax, 현재 구간표)` 로만 계산하며 구간표 변경은 기존 예약에 소급하지 않는다(새 예약·인원 변경·직원 예약금 요청 시점의 표, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 2.1절, 인원 변경 규칙은 3.4.0절). 아래에서 9인 이상 예약금 흐름으로 적힌 규칙은 모두 예약금 대상 인원(현재 구간 금액 > 0)에 똑같이 적용된다. 기본 구간표:
  - `1 ~ 4명` (구간 없음): 예약금 없음 (`depositStatus = "NA"`, `totalAuthorizedAmountUsd = 0`)
  - `5 ~ 8명`: `$50 USD`
  - `9 ~ 19명`: `$100 USD`
  - `20 ~ 29명` `$200`, `30 ~ 39명` `$300`, `40 ~ 49명` `$400`, `50 ~ 59명` `$500`, `60 ~ 69명` `$600`, `70 ~ 79명` `$700`
  - `80명 이상`: 요청 거부 (`400 MAX_PAX_EXCEEDED`)
  - *(실카드 테스트 전용)* 게스트 이메일이 `PAYMENT_TEST_EMAILS`에 있으면 예약금 대상 인원 예약금을 `PAYMENT_TEST_DEPOSIT_USD`(기본 `$2`)로 대체한다. 생성·홀드 재사용·증원 재가승인 응답의 `depositAmountUsd`/`newDepositAmountUsd`에 반영되며, 공개 가용성 응답은 구간 금액을 유지한다([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 2.1.1절).
- **지점별 상한:** 전역 상한(79명)과 별개로 지점의 `maxPax`를 초과하면 `400 MAX_PAX_EXCEEDED`를 반환한다.
- **결제 대기 TTL (10분):**
  - 신규 예약금 대상 인원 예약 생성 시 `PENDING_PAYMENT` 상태로 10분간 슬롯을 임시 점유하며, 10분 내 `authorize`가 완료되지 않으면 `status = "EXPIRED"`, `depositStatus = "EXPIRED"`로 자동 만료(슬롯 반환)된다.
  - 확정 예약에서 인원 증가로 현재 구간 금액이 기존 예약금보다 커질 때 생성되는 증원 재가승인(교체, `paymentKind = "INCREMENTAL"`) 주문도 10분 TTL(`pendingExpiresAt`)이 적용되며, 이탈·만료·가승인 실패 시 새 주문만 `EXPIRED` 처리되고 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손되지 않고 유지** 된다.
- **인원 증감 및 예약금(`AUTHORIZED`) 4단계 취소·노쇼 위약금 정책 (`Asia/Seoul` KST 달력 일수 `daysUntilVisit = reserved_date_kst - today_kst` 기준):**
  - **인원 증가 (현재 구간 금액이 더 큰 인원 증가 — 예약금 비대상→대상 포함, 규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절):** `/r/:token`에서 새 전체 예약금액(`newDepositAmountUsd = calcDeposit(newPax)`, 차액 아님)으로 새 PayPal 주문을 승인받아 변경 마감(30분 전)까지 고객 증원 가능. 재가승인 성공 시 같은 DB 트랜잭션에서 새 결제 건이 `AUTHORIZED`가 되고 변경사항이 반영되며, 기존 가승인은 `PAYMENT_VOID` outbox 작업으로 해제된다(예약당 활성 `AUTHORIZED` 결제 건은 항상 최대 1건. 고객 카드에 잠시 두 건의 홀드가 보일 수 있고 기존 홀드 해제에 영업일 3~7일이 걸릴 수 있음을 고객에게 안내).
  - **인원 축소 (예약금 구간 내 축소 및 예약금 대상→하위 구간·비대상 축소 모두):** **예약금 감액·자동 `Void` 없이 원래 가승인 금액 그대로 유지.** 따라서 D-2 이후에도 변경 마감(30분 전)까지 고객 인원 축소가 허용되며, 정상 방문 시 원래 가승인 전체 `Void`, 늦은 취소·노쇼 시 원래 가승인액 기준으로 50%/100% 승인.
  - `daysUntilVisit >= 3` (D-3 23:59 KST까지): 위약금 **0%** → 활성 `AUTHORIZED` 결제 건 PayPal **`Void`** (`$0` 청구, 수수료 `$0`)
  - `daysUntilVisit === 2` (D-2 00:00~23:59 KST): 위약금 **50%** → 활성 `AUTHORIZED` 결제 건 PayPal **`Partial Capture`** (`authorizedAmountUsd × 50%` + `final_capture: true`, 잔여 50% 자동 해제)
  - `daysUntilVisit === 1` (D-1 00:00~23:59 KST) 또는 `daysUntilVisit <= 0` (당일 방문 1분 전까지 취소 / `NO_SHOW`): 위약금 **100%** → 활성 `AUTHORIZED` 결제 건의 가승인액 전체 PayPal **`Full Capture`** (`final_capture: true`)
  - **D-2 이후 위약금 구간 날짜 연기 차단 (`daysUntilVisit <= 2`):** `depositStatus === "AUTHORIZED"` 예약은 고객 **날짜 변경(연기)** 만 차단(`409 MODIFY_RESTRICTED_PENALTY_WINDOW`)하며, 동일 날짜 내 시간 변경(새 슬롯 6시간 전 충족 시)·요청사항(`notes`) 수정·인원 축소(원래 가승인 유지)·인원 증가(현재 구간 금액이 더 큰 인원 증가 시 증원 재가승인(교체))는 변경 마감(30분 전)까지 허용한다.
  - **정상 방문 자동 릴리즈 (`Auto-Void`, 방문일 +2일):** 방문 여부(`VISITED`)를 별도 마킹하지 않으며, 매장 직원은 **방문일 기준 2일 이내(방문 당일 D+0 ~ D+1)** 에만 노쇼를 수동 마킹(`NO_SHOW` + `Capture`)한다. 매시간(방문일 +2일 `00:00 KST` 이후 대상) 자동 릴리즈 배치(`auto-void-visited-deposits`)가 `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= today_kst - INTERVAL '2 days'` 예약의 활성 `AUTHORIZED` 결제 건을 정상 방문으로 판단해 자동 `Void`(수수료 `$0`)한다(현장 요청 시 콘솔 수동 즉시 `Void` 병행 가능).
  - **Capture 발생 경로 및 본사→지점 정산 흐름 (수수료 지점 부담):** 노쇼 확정(100%), 고객 늦은 취소 자동 승인(D-2 50% / D-1·당일 100%), 관리자 취소 선택 승인(`CAPTURE_50`/`CAPTURE_100`)으로 발생한 모든 `Capture` 금액은 **사용 중인 결제사(PayPal·Stripe)로 매입** 되며, 본사는 PayPal `seller_receivable_breakdown`에서 추출한 `provider_fee`를 제외한 순수령액(`net_amount = captured_amount - provider_fee`) 기준으로 각 지점에 정산한다(PayPal 수수료는 지점 부담).

---

## 3. 시스템 / 헬스체크

### `GET /health`
- **인증:** 없음 (Public)
- **용도:** API 프로세스 및 PostgreSQL 연결 상태 점검 (배포 후 검증 및 UptimeRobot 모니터링), 배포된 API 앱 버전 확인(`version` — `package.json` 의 `version`, 콘솔 로고 옆 버전 표기의 툴팁에 사용)

**Response `200 OK`**
```json
{
  "data": {
    "version": "0.2.0",
    "status": "ok",
    "db": "connected",
    "timestamp": "2026-11-30T06:04:15.000Z"
  }
}
```
DB 연결 실패 시 `503 Service Unavailable`과 같은 형태의 본문(`"status": "error"`, `"db": "disconnected"`)을 반환한다(에러 Envelope가 아님 — 모니터링이 본문 상태값을 그대로 읽도록).

---

## 4. 고객용 예약 API (`/api/v1/public/...`)

| Method | Path | 인증 / 보호 | 설명 |
|---|---|---|---|
| `GET` | `/public/branches` | 없음 | 공개 지점 목록 및 예약 정책 조회 (`ONLINE` · `WALK_IN_ONLY` 지점 반환, `HIDDEN` 제외) |
| `GET` | `/public/booking-policy` | 없음 | 전 지점 공통 예약 정책 조회 (4.1절 끝) |
| `POST` | `/public/booking-session` | Turnstile + Rate Limit | 예약 흐름 진입 시 봇 검증 후 30분 예약 세션 토큰 발급 |
| `GET` | `/public/branches/:slug/availability` | **예약 세션 토큰** (`X-Booking-Session`) + Rate Limit (관리 페이지는 선택 `X-Manage-Token`) | 특정 날짜·인원 기준 시간대별 잔여 슬롯 조회 |
| `POST` | `/public/reservations` | **예약 세션 토큰** + Turnstile + Rate Limit + `Idempotency-Key` | 신규 예약 생성 (예약금 비대상 즉시 확정, 예약금 대상 결제 대기; 동일 고객의 방문 예정 활성 예약이 있으면 `409 ACTIVE_RESERVATION_EXISTS`) |
| `POST` | `/public/reservations/:code/release` | `pendingToken` + Rate Limit | 결제 대기(`PENDING_PAYMENT`) 홀드 즉시 해제 (결제 화면 이탈, 멱등 `204`, 확정 예약은 `409`) |
| `POST` | `/public/reservations/:code/payment/authorize` | Rate Limit + `Idempotency-Key` | PayPal 가승인 완료 및 예약 확정 |
| `GET` | `/public/manage/:token` | Manage Token | 비회원 전용 관리 링크로 예약 상세 및 결제 현황 조회 |
| `PATCH` | `/public/manage/:token` | Manage Token | 고객 예약 변경 (날짜·시간·인원·요청사항·이메일; 현재 구간 금액이 더 큰 인원 증가 시 새 전체 예약금액 PayPal 주문 반환, 이메일 변경 시 새 `manageToken` 반환) |
| `POST` | `/public/manage/:token/payment/authorize-additional` | Manage Token + `Idempotency-Key` | 증원 재가승인(교체, `INCREMENTAL`) 확정, 보류 변경사항 원자적 반영 및 기존 가승인 해제 |
| `POST` | `/public/manage/:token/cancel` | Manage Token + `Idempotency-Key` | 고객 예약 취소 (예약금 `AUTHORIZED` 시 활성 결제 건에 KST D-Day 4단계 위약금) |
| `POST` | `/public/manage/resend-link` | Turnstile + Rate Limit | 이메일만으로 관리 링크 복구 — 해당 이메일의 방문 전 `CONFIRMED` 예약(방문 시각 + 10분 전, 고객당 1건, 없으면 `404 RESERVATION_LOOKUP_FAILED`, 예약 상세 + 현재 관리 링크, 토큰 버전 유지·무효화 없음)을 그 이메일로만 발송 |
| `POST` | `/public/manage/lookup` | Turnstile + Rate Limit | 예약 조회 (예약번호 + 이메일 또는 전화번호 2요소 일치 시 `manageToken`·`manageUrl` 즉시 반환) |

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
      "googleMapEmbedUrl": "https://www.google.com/maps/embed?pb=...",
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
- `bookingCutoffHours`·`modifyCutoffMinutes`·`cancelCutoffMinutes`·`maxAdvanceDays`: 전 지점 공통 예약 정책(`booking_policy`) 값이며 모든 지점에 같은 값이 들어간다(2026.12.17).

**`GET /public/booking-policy`** (인증 없음, 2026.12.17): 전 지점 공통 예약 정책. Response `200` `{ "data": { "bookingCutoffHours": 6, "modifyCutoffMinutes": 30, "cancelCutoffMinutes": 1, "maxAdvanceDays": 21, "depositTiers": [ { "minPax": 5, "maxPax": 8, "amountUsd": 50 }, { "minPax": 9, "maxPax": 19, "amountUsd": 100 }, …, { "minPax": 70, "maxPax": 79, "amountUsd": 700 } ] } }`. `depositTiers`(예약금 구간표, `minPax` 오름차순, 빈 배열이면 예약금 없음)는 2026.12.26 추가 — 예약 사이트가 가용성 조회 전 예약금 예상 안내에 쓴다(인원별 금액은 가용성 응답으로 이미 공개되는 값이라 인증 없이 내려준다). 최종 금액은 서버 계산(가용성 `depositAmountUsd`·생성 응답)이다.

### 4.1.1 `POST /public/booking-session` (예약 흐름 봇 검증)
고객이 예약 화면 2단계(날짜·시간·인원 선택)에 진입할 때, 또는 관리 링크(`/r/:token`)에서 변경 폼을 열 때 1회 호출한다. Cloudflare Turnstile 토큰을 서버에서 검증한 뒤 **30분짜리 예약 세션 토큰** 을 발급한다.
- **토큰 형식:** `base64url(expiresAt) + "." + base64url(HMAC-SHA256(APP_SECRET, "booking-session:" + expiresAt + ":" + nonce))` 형태의 무상태 서명 토큰이며 DB에 저장하지 않는다. IP에는 묶지 않는다(모바일 망 전환 대응).
- **사용처:** `GET /public/branches/:slug/availability`와 `POST /public/reservations`는 요청 헤더 `X-Booking-Session`이 필수다. 누락·위조·만료 시 `401 BOOKING_SESSION_REQUIRED`를 반환하고, 프론트엔드는 Turnstile을 다시 실행해 토큰을 재발급받은 뒤 1회 재시도한다.
- **예약 제출 시 추가 검증:** 세션 토큰이 유출되어도 대량 예약을 막기 위해 `POST /public/reservations`는 기존대로 `turnstileToken`도 함께 검증한다(보이지 않는 모드라 고객 추가 조작 없음).
- `GET /public/branches`(지점 목록)는 공개로 유지한다.

**Request**
```json
{ "turnstileToken": "0.xxx..." }
```
**Response `200 OK`**
```json
{ "data": { "bookingSessionToken": "MTc2NDc0...", "expiresAt": "2026-12-03T01:30:00.000Z" } }
```
- **주요 에러:** `400 TURNSTILE_FAILED`, `429 RATE_LIMITED`

### 4.2 `GET /public/branches/:slug/availability?date=YYYY-MM-DD&pax=N`
- **인증:** 요청 헤더 `X-Booking-Session` 필수 (4.1.1절, 없거나 만료 시 `401 BOOKING_SESSION_REQUIRED`)
지점 슬롯 목록·기본 정원(`slot_defaults`)·요일별 영업시간(`branch_operating_hours`)·공휴일(`public_holidays`, 일요일 영업시간 적용)·일자별 오버라이드(`slot_overrides`)·신규 예약 마감(`bookingCutoffHours`) 및 현재 확정/결제대기 예약 팀 수를 합산해 시간대별 가용 상태를 반환한다.

- **Query Params:** `date` (필수, `YYYY-MM-DD`, 오늘 ~ `+maxAdvanceDays`), `pax` (필수, 정수 `1..79`)
- **예약금 표시 (2026.12.26):** `depositRequired`·`depositAmountUsd` 는 서버가 현재 예약금 구간표로 `calcDepositUsd(pax)` 를 계산한 값이다(기본 구간표에서 `pax = 6` 이면 `true`·`50`, `pax = 3` 이면 `false`·`0`). 예약 사이트는 가용성 조회 전 예상 안내에는 `GET /public/booking-policy` 의 `depositTiers` 를 쓰고(자체 상수 `DEPOSIT_MIN_PAX` 대신), 금액은 이 값과 생성 응답(서버 계산)이 최종이다.
- **관리 페이지 (선택 헤더 `X-Manage-Token`, 2026.12.17):** 유효한 관리 토큰이고 `date` 가 그 예약(`CONFIRMED`, 같은 지점)의 방문일이면 그 날짜는 예약 가능 기간 범위 밖이어도 조회된다(기간이 줄어도 같은 날짜 안에서 시간·인원 변경, 4.6절). 다른 날짜·토큰 없음·무효 토큰은 평소대로 `DATE_OUT_OF_RANGE`.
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
    "isPublicHoliday": false,
    "holidayName": null,
    "operatingHours": {
      "dayOfWeek": 4,
      "isClosed": false,
      "openTime": "11:30",
      "closeTime": "21:00",
      "breakStartTime": "14:00",
      "breakEndTime": "17:00"
    },
    "slots": [
      { "slotTime": "11:30", "remainingTeams": 1, "status": "AVAILABLE" },
      { "slotTime": "15:00", "remainingTeams": 0, "status": "BREAK_TIME" },
      { "slotTime": "18:30", "remainingTeams": 0, "status": "FULL" },
      { "slotTime": "20:30", "remainingTeams": 0, "status": "CLOSED" }
    ]
  }
}
```
- `isPublicHoliday` / `holidayName`: 조회한 `date`가 활성 공휴일(`public_holidays.is_active = true`)이면 `true`와 공휴일명(`public_holidays.name`, 예: `"성탄절"`)을, 아니면 `false`와 `null`을 반환한다. 예약 화면은 날짜 선택기에 작은 "Public holiday" 라벨을 표시한다.
- `operatingHours`: 조회한 `date`의 KST 요일(`dayOfWeek`: `0`=일 ~ `6`=토)에 해당하는 `branch_operating_hours` 객체. 단, 활성 공휴일이면 전 지점 일요일(`dayOfWeek: 0`) 행을 반환·적용한다. `slot_overrides`는 그 뒤에 그대로 적용된다(`data-model.md` 5.1절).
- `slots` 필터링: `operatingHours.isClosed === true`인 정기 휴무일은 빈 배열(`[]`)을 반환한다. 영업일에도 `slotTime < openTime` 또는 `slotTime > closeTime`인 영업시간 외 슬롯은 응답에서 제외(미노출)한다.
- `slots[].status`: `AVAILABLE` | `FULL` | `BREAK_TIME` | `CLOSED`
  - `BREAK_TIME`: `breakStartTime <= slotTime < breakEndTime` 구간 슬롯. 서버는 하드코딩된 영문 라벨(`label`)을 내려주지 않으며, 다국어 브레이크타임 표기는 프론트엔드 i18n에서 렌더링한다.
  - `CLOSED`: 신규 예약 마감(`bookingCutoffHours`) 경과 슬롯, `slot_overrides` 정원 `0`, 또는 `slot_defaults` 정원 `0` 슬롯.

### 4.3 `POST /public/reservations`
트랜잭션 내 PostgreSQL 슬롯 단위 Advisory Lock(`pg_advisory_xact_lock`, `data-model.md` 5.2절 참조)으로 오버부킹을 방지한다. 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다.
- **예약금 비대상 (`calcDepositUsd(pax) = 0`):** 즉시 `status = "CONFIRMED"`, `depositStatus = "NA"`로 저장하고 확인 이메일(관리 링크 포함) 발송.
- **예약금 대상 인원 (`calcDepositUsd(pax) > 0`, 기본 5인 이상):** `status = "PENDING_PAYMENT"`, `depositStatus = "PENDING"`으로 생성(10분 TTL)하고 PayPal Order(`intent: "AUTHORIZE"`)를 생성해 `paypal.orderId`와 홀드 재사용·해제용 `pendingToken`을 반환한다. 결제 단계에서 뒤로 가 다시 제출할 때 `resumePendingToken`을 보내면 같은 홀드를 재사용한다(4.3.1절).
- **고객당 방문 예정 활성 예약 1건 제한:** 동일 고객(정규화 이메일 일치 **또는** E.164 전화번호 일치)에게 방문 예정 활성 예약(`status = 'CONFIRMED' AND reserved_at > NOW()` 또는 `status = 'PENDING_PAYMENT' AND pending_expires_at > NOW()`)이 지점·날짜와 무관하게 이미 있으면 **`409 ACTIVE_RESERVATION_EXISTS`** 로 거부한다(단, 결제 대기 건만 있는 경우는 아래 재제출 규칙). 메시지는 기존 예약 정보를 노출하지 않는 일반 안내(이미 방문 예정 예약이 있음 → 관리 링크 또는 예약 조회(예약번호 + 이메일 또는 전화번호, 4.10절)로 변경하거나, 이메일로 관리 링크 받기(4.9절))이며, 예약 UI는 `/manage/find` 이동 버튼을 표시한다.
  - **결제 대기 건 재제출:** 충돌하는 동일 고객의 활성 예약이 `PENDING_PAYMENT`뿐이면(확정 `CONFIRMED` 없음) 거부하지 않는다. `resumePendingToken`으로 재사용하는 본인 홀드(4.3.1절)는 이 검사에서 제외하고, 그 밖의 결제 대기 예약은 같은 트랜잭션에서 `status = "EXPIRED"`, `depositStatus = "EXPIRED"`, `pending_expires_at = NULL`로 전환(슬롯 반환)한 뒤 진행한다. `PENDING_PAYMENT` 예약에는 가승인이 존재하지 않으므로(authorize가 확정과 원자적으로 처리) 해제할 홀드가 없고, 만료 후 뒤늦게 성사된 가승인은 Webhook 지연 승인 안전망(9.1절)이 `PAYMENT_VOID` outbox로 해제한다. 방문 예정 `CONFIRMED` 예약이 있으면 기존대로 `409 ACTIVE_RESERVATION_EXISTS`.
  - 방문 시각이 지났거나(`reserved_at <= NOW()`) 기존 예약이 `CANCELLED`/`EXPIRED`/`NO_SHOW`이면 신규 예약을 허용한다. 기존 예약의 날짜·시간 변경(4.6절)은 같은 예약이므로 영향이 없다.
  - 마이그레이션된 레거시 예약도 기존 예약으로 계산한다. 관리자 수동 생성(`POST /admin/reservations`, 6.5.1절)도 같은 규칙으로 막되, 결제 대기 건도 차단하고 만료시키지 않는다.
  - **동시성:** 생성 트랜잭션 안에서 슬롯 키와 함께 `hashtextextended('cust-email:' || email, 0)`, `hashtextextended('cust-phone:' || phone, 0)` 고객 식별 Advisory Lock을 바이트 순서로 정렬해 `pg_advisory_xact_lock` 획득한 뒤 검사하므로, 같은 고객의 동시 제출 2건이 모두 통과할 수 없다(`data-model.md` 5.2절).
  - 이메일 오타로 예약했지만 전화번호가 같은 고객은 차단되며 예약 조회(예약번호 + 전화번호)로 진입한 뒤 4.6절 `guestEmail`로 이메일을 수정한다. 예약번호도 잃어버린 경우 매장에 문의한다. 중복 예약은 이 규칙으로 예약 단계에서만 막으며, 백오피스 중복 관리 기능은 두지 않는다.
- **PayPal Order 생성 실패:** `PENDING_PAYMENT` 행을 삭제하지 않고 `status = "EXPIRED"`, `depositStatus = "EXPIRED"`, `pending_expires_at = NULL`로 전환(슬롯 반환)한 뒤 감사 로그를 남기고 `502 PAYMENT_PROVIDER_ERROR`를 반환한다.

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
  "policyAgreed": true,
  "policyVersion": "2027-01-v5",
  "turnstileToken": "0.xxx...",
  "resumePendingToken": null
}
```
- `resumePendingToken` (선택, `string | null`): 직전 `201` 응답의 `pendingToken`. 재사용 규칙은 4.3.1절.
- `paymentProvider` (선택, `"paypal" | "stripe"`, 2026.12.14): 예약금 대상 인원 예약금을 받을 결제사. 켜져 있지 않은 값은 `400 VALIDATION_ERROR`. 생략하면 켜진 결제사를 쓴다. 결제사는 한 번에 한 곳만 켜지므로(7.6절) 예약 사이트는 이 값을 보내지 않는다. 켜진 목록은 `GET /public/payment-providers` → `{ "data": { "providers": ["paypal", "stripe"] } }`.
- **결제사별 응답:** `PENDING_PAYMENT` 응답은 `paypal`(`{ orderId, currency, amount }`) 또는 `stripe`(`{ paymentIntentId, clientSecret, currency, amount, holdAt }`) 중 하나만 채우고 다른 쪽은 `null` 이다(`CONFIRMED` 는 둘 다 `null`). Stripe 는 브라우저가 `clientSecret` 으로 Stripe.js 카드 확인을 마친 뒤, PayPal 과 같은 `POST /public/reservations/:code/payment/authorize` 에 `orderId` = `paymentIntentId` 로 호출한다(경로 이름은 호환을 위해 그대로). Stripe 홀드는 `clientSecret` 을 저장하지 않으므로 4.3.1절의 재사용 대상이 아니며 재제출 시 새 PaymentIntent 를 만든다. `PATCH /public/manage/:token` 의 재가승인 응답도 같은 `paypal`/`stripe` 형태이고, 요청 `paymentProvider` 를 생략하면 현재 예약금을 잡고 있는 결제사를 쓴다.
- **`locale` 없음:** 메일에는 언어 개념이 없어 예약에 언어를 저장하지 않는다(notification 정책 4.1절). 하위 호환을 위해 이전 클라이언트가 보내는 `locale` 등 정의되지 않은 필드는 무시(strip)하며 `400`을 반환하지 않는다. 관리자 수동 생성(`POST /admin/reservations`)도 같다.
- `policyAgreed` (필수, 반드시 `true`) 및 `policyVersion` (필수, 고객이 동의한 약관·개인정보·예약금 정책 버전)이 누락되거나 `policyAgreed !== true`이면 `400 VALIDATION_ERROR`를 반환한다.

**Response `201 Created` (예약금 대상 인원 예시)**
```json
{
  "data": {
    "reservationCode": "WBJ-8K3P2M",
    "status": "PENDING_PAYMENT",
    "depositStatus": "PENDING",
    "depositAmountUsd": 100,
    "paymentExpiresAt": "2026-11-30T06:19:15.000Z",
    "paypal": {
      "orderId": "5O190127TN364715T",
      "currency": "USD",
      "amount": "100.00"
    },
    "pendingToken": "MmY0Y2E...Q.k3J9xV...",
    "manageToken": null
  }
}
```
- `pendingToken`: 이 결제 대기 홀드에 묶인 HMAC 서명 토큰(`APP_SECRET`, 예약 ID 바인딩, 토큰 자체 만료 없음 — 홀드가 살아 있는 동안만 유효). 예약 앱은 결제 화면 동안 메모리(또는 `sessionStorage`)에만 보관하고 재제출(4.3.1절)·이탈 해제(4.3.2절)에 사용한다.
- 예약금 비대상인 경우 `status: "CONFIRMED"`, `depositStatus: "NA"`, `paypal: null`, `pendingToken: null`을 반환한다.
- `manageToken` (`string | null`, v0.10.0~): `CONFIRMED` 이면 확인 메일의 관리 링크와 **같은** 관리 토큰(`MANAGE_TOKEN_SECRET`, 현재 `manage_token_version` — 4.5절 형식), `PENDING_PAYMENT` 면 `null`(결제 확정 후 4.4절 응답으로 받음). 예약 웹 완료 화면의 "내 예약 조회하기"가 메일 링크처럼 `/r/:token` 을 바로 연다. 이 응답은 예약을 방금 만든 브라우저에만 돌아가며, 서버는 토큰을 로그에 남기지 않는다(멱등 재생용 응답 저장은 `pendingToken` 과 같음).
- **주요 에러:** `400 VALIDATION_ERROR`, `400 MAX_PAX_EXCEEDED`, `400 DATE_OUT_OF_RANGE`, `400 TURNSTILE_FAILED`, `409 CUTOFF_EXCEEDED` (`bookingCutoffHours` 경과), `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `409 ACTIVE_RESERVATION_EXISTS` (동일 고객의 방문 예정 활성 예약 존재), `409 IDEMPOTENCY_MISMATCH` (`Idempotency-Key` payload 불일치), `409 IDEMPOTENCY_IN_PROGRESS` (in-flight `Idempotency-Key`), `429 RATE_LIMITED`, `502 PAYMENT_PROVIDER_ERROR`

### 4.3.1 결제 대기 홀드 재사용 (`resumePendingToken`)
결제 단계(Step 4)에서 뒤로 가 고객 정보(Step 3)를 다시 제출할 때 새 예약·새 PayPal 주문을 만들지 않고 기존 홀드를 재사용한다. 요청은 4.3절과 같고(새 `Idempotency-Key`, 새 `turnstileToken`, 예약 세션 토큰 필수) `resumePendingToken`만 추가한다.
- **재사용 조건:** 토큰 서명이 유효하고, 대상 예약이 `PENDING_PAYMENT`이며 `pending_expires_at > NOW()`이고, 같은 지점이며 새 `pax` 가 예약금 대상 인원일 때. 대상 행은 `SELECT ... FOR UPDATE`로 잠근다.
- **변경 없음(지점·날짜·시간·인원 동일):** 고객 필드(이름·이메일·전화·요청사항·약관 동의 버전/시각)만 제자리 갱신하고 **같은 `reservationCode`, 같은 `paypal.orderId`, 같은 `paymentExpiresAt`** 을 반환한다. TTL은 **연장하지 않는다**.
- **날짜·시간·인원 변경:** 정원을 **본인 홀드를 제외하고** 다시 검사(`SLOT_FULL` 등 4.3절 검사 동일)한 뒤 같은 행을 갱신한다. 예약금액이 바뀌면 새 PayPal 주문을 만들고 이전 `CREATED` 주문은 `EXPIRED`로 버린다(승인만 된 `AUTHORIZE` 주문은 홀드가 없으며, 뒤늦은 가승인은 9.1절 안전망이 `Void`). 금액이 같으면 기존 주문을 그대로 반환한다. `pending_expires_at`은 원래 값을 유지한다. 정원 초과 시 `409 SLOT_FULL`이며 홀드는 원래 슬롯에 그대로 남는다.
- **지점 변경 또는 예약금 비대상 인원으로 변경:** 기존 홀드를 `EXPIRED`로 해제하고 4.3절 일반 생성으로 새 예약을 만든다.
- **토큰 무효·위조·만료(홀드가 이미 `EXPIRED`/`CONFIRMED`):** 오류 없이 4.3절 일반 생성으로 처리한다. 확정된 본인 예약이 있으면 일반 규칙대로 `409 ACTIVE_RESERVATION_EXISTS`.
- 교체되어 `EXPIRED`가 된 이전 주문으로 4.4절 authorize를 호출하면 `409 PAYMENT_ORDER_SUPERSEDED`를 반환한다. 예약 앱은 항상 마지막 `201` 응답의 `paypal.orderId`를 사용한다.
- 응답은 4.3절과 같은 `201 Created` 형식이다.

### 4.3.2 `POST /public/reservations/:code/release`
고객이 결제 화면을 떠날 때(뒤로 가기·탭 닫기·취소) 결제 대기 홀드를 즉시 해제해 좌석을 반환한다. 예약 세션 토큰·Turnstile·`Idempotency-Key`는 요구하지 않고 `pendingToken`만으로 인가한다(이탈 중 호출이므로 `fetch(..., { keepalive: true })` 권장). Rate Limit은 IP 기준 15 req / 10분(11.2절).

**Request**
```json
{
  "pendingToken": "MmY0Y2E...Q.k3J9xV..."
}
```
- **처리:** `PENDING_PAYMENT` → `EXPIRED`(`depositStatus = "EXPIRED"`, `pending_expires_at = NULL`), `CREATED` 결제 행은 `EXPIRED`. 10분 TTL 만료와 같은 전이이며 감사 로그 `RESERVATION_EXPIRE`(actor `GUEST`), SSE `RESERVATION_CHANGED`(`changeType: "CANCELLED"`)를 발행한다. 결제 대기 예약에는 가승인이 없으므로 `PAYMENT_VOID`는 만들지 않고, 뒤늦은 가승인은 9.1절 안전망이 해제한다.
- **Response:** `204 No Content` (이미 `EXPIRED`인 경우도 `204`, 멱등).
- **주요 에러:** `404 INVALID_PENDING_TOKEN` (토큰 위조·예약번호 불일치), `409 RESERVATION_ALREADY_CONFIRMED` (이미 확정·노쇼·취소된 예약은 절대 변경하지 않음), `400 VALIDATION_ERROR`, `429 RATE_LIMITED`

### 4.4 `POST /public/reservations/:code/payment/authorize`

> **경로 (api 1.4.0):** PayPal·Stripe 공통 결제사 중립 경로. 옛 경로 `POST /public/reservations/:code/paypal/authorize` 는 api 1.4.1(릴리스 2)에서 제거했다(`404`, [data-model.md](../architecture/data-model.md) 10절). 멱등 범위(scope) 문자열은 옛 경로 시절 그대로다.
프론트엔드 PayPal JS SDK 승인 완료 후 호출한다. 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다. 백엔드가 PayPal `POST /v2/checkout/orders/{orderId}/authorize`를 실행하고 결과를 검증한 뒤 `PENDING_PAYMENT` → `CONFIRMED`, `depositStatus = "AUTHORIZED"`로 전이하고 확인 이메일을 발송한다.
- **서버 측 완결과의 수렴:** 고객이 승인 후 이 호출을 보내지 못한 경우 백엔드가 `CHECKOUT.ORDER.APPROVED` Webhook으로 같은 처리를 먼저 완료할 수 있다(9.1절). 이미 같은 `orderId`로 확정된 예약이면 PayPal을 재호출하지 않고 확정 결과를 `200 OK`로 그대로 반환한다.
- **authorize 진행 중 경합:** PayPal authorize 호출 도중 해제(4.3.2절)·TTL 만료·주문 교체가 먼저 반영되면 확정 갱신(조건부: 결제 행 `CREATED`, 예약 `PENDING_PAYMENT` + `pending_expires_at > NOW()`)이 0행이 되어 롤백되고, 방금 생긴 가승인은 `PAYMENT_VOID` outbox로 해제한 뒤 `409 PAYMENT_TTL_EXPIRED`를 반환한다. 예약은 확정되지 않는다.
- **TTL 만료 경합 방어:** 예약이 이미 `EXPIRED`·`CANCELLED`이거나 `pending_expires_at <= NOW()`이면 PayPal authorize를 **호출하지 않고** (승인만 된 `AUTHORIZE` 주문은 카드 홀드가 없음) 예약·결제 행을 `EXPIRED`로 정리(감사 로그 `PAYMENT_EXPIRE`)한 뒤 `409 PAYMENT_TTL_EXPIRED`를 반환한다. `PAYMENT_VOID`·고객 메일은 만들지 않는다. 그래도 만료 주문에 가승인이 뒤늦게 성사되면 `PAYMENT.AUTHORIZATION.CREATED` Webhook(9.1절)이 안전망으로 자동 `Void`한다.
  - **Stripe 예외 (v0.14.0):** Stripe 는 브라우저(Stripe.js)가 확정 호출 전에 이미 카드를 홀드하므로, 만료 후 도착한 Stripe 주문(`pi_…`)은 제공사에 홀드 여부를 조회해 홀드가 있으면 바로 `VOID_PENDING` + 해제 outbox(`PAYMENT_LATE_AUTH_VOIDED` 감사 로그, `INITIAL` 이면 `PAYMENT_EXPIRED_VOIDED` 메일)를 만든다. 조회가 실패하면 Webhook 이 같은 일을 한다(조건부 갱신이라 두 경로가 중복 해제하지 않음). 4.7절 교체 주문의 TTL 만료도 같다.
- **PayPal 가승인 상태 확인 (v0.14.0):** authorize 응답의 `authorizations[0].status` 가 `CREATED` 가 아니면(예: PayPal 심사 중 `PENDING`, `DENIED`) 홀드로 보지 않는다 — 예약을 확정하지 않고 `422 PAYMENT_AUTHORIZATION_FAILED`, 시스템알림에 경보(`PAYMENT_AUTH_NOT_HELD`). 결제 행은 `CREATED` 로 남아 TTL 배치가 만료시키며, `PENDING` 이 나중에 승인되면 지연 승인 Webhook 이 해제한다.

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
    "reservationCode": "WBJ-8K3P2M",
    "status": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "totalAuthorizedAmountUsd": 100,
    "depositExpiresAt": "2026-12-29T06:05:00.000Z",
    "depositHoldAt": null,
    "manageToken": "2f4ca1...3.Xk9..."
  }
}
```
- `manageToken` (`string`, v0.10.0~): 확인 메일의 관리 링크와 같은 관리 토큰(4.3절 `manageToken` 과 같은 규칙). PayPal 가승인, Stripe 가승인, Stripe 카드 저장 확정 모두 이 응답으로 받으며, 이미 확정된 같은 `orderId` 재호출에도 같은 토큰을 돌려준다.
- **주요 에러:** `404 NOT_FOUND`, `409 PAYMENT_TTL_EXPIRED`, `409 PAYMENT_ORDER_SUPERSEDED` (4.3.1절 재사용으로 교체된 이전 주문), `409 IDEMPOTENCY_MISMATCH`, `409 IDEMPOTENCY_IN_PROGRESS`, `422 PAYMENT_AUTHORIZATION_FAILED`, `502 PAYMENT_PROVIDER_ERROR`

### 4.5 `GET /public/manage/:token`
URL의 관리 토큰(`reservation_id.version.HMAC`)을 파싱해 예약을 조회하고, `manage_token_version` 일치와 HMAC 서명을 상수 시간 비교로 검증한다(DB에 토큰 저장 없음). 결제 이력을 `payments[]` 배열로, 현재 단일 활성 가승인 정보를 `totalAuthorizedAmountUsd`, `depositExpiresAt` 필드로 반환한다.

`promoText`(v0.23.0)는 예약할 때 적용된 지점 프로모션 문구(영문, `reservations.promo_text`)이며 없으면 `null` 이다. 관리자 예약 목록·상세(`GET /admin/reservations`, `GET /admin/reservations/:id`)도 같은 이름으로 반환한다.

**Response `200 OK`**
```json
{
  "data": {
    "reservationCode": "WBJ-8K3P2M",
    "version": 3,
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
    "status": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "totalAuthorizedAmountUsd": 200,
    "depositAmountUsd": 200,
    "depositExpiresAt": "2027-01-03T11:20:00.000Z",
    "payments": [
      {
        "id": "44444444-4444-4444-8444-444444444401",
        "paymentKind": "INITIAL",
        "currency": "USD",
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "status": "VOIDED",
        "expiresAt": "2026-12-29T06:05:00.000Z"
      },
      {
        "id": "44444444-4444-4444-8444-444444444402",
        "paymentKind": "INCREMENTAL",
        "currency": "USD",
        "authorizedAmountUsd": 200,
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
- `version`: 낙관적 락 버전. `PATCH /public/manage/:token` 요청의 `version`에 그대로 보낸다.
- `modifyCutoffAt` / `cancelCutoffAt`: 각각 **고객 변경 마감(`modifyCutoffMinutes`, 기본 30분 전)** 과 **고객 취소 마감(`cancelCutoffMinutes`, 기본 1분 전)** 기준 UTC 시각이다. (예: `2026-12-24 18:30 KST` = `09:30Z` 기준 30분 전은 `2026-12-24T09:00:00.000Z`, 1분 전은 `2026-12-24T09:29:00.000Z`. 참고로 신규 예약 및 변경 시 새 대상 슬롯에 적용되는 `bookingCutoffHours` 6시간 전은 `2026-12-24T03:30:00.000Z`.) `canModify`·`canCancel`은 각각 `modifyCutoffAt`·`cancelCutoffAt` 및 예약 상태를 반영한 가능 여부다.
- `payments[]` / `totalAuthorizedAmountUsd` / `depositExpiresAt`:
  - `payments[]`는 해당 예약의 결제 이력 목록(`INITIAL` + 증원 재가승인(교체) `INCREMENTAL`)이며, 예약금 결제가 없는 예약은 빈 배열(`[]`)을 반환한다. 예시는 인원 증가 재가승인 후 기존 `INITIAL` 가승인이 해제(`VOIDED`)되고 새 전체 금액 `INCREMENTAL` 건이 활성인 상태다. 활성 `AUTHORIZED` 건은 항상 최대 1건이다.
  - `totalAuthorizedAmountUsd`는 단일 활성 `AUTHORIZED` 결제 건의 `authorizedAmountUsd`다(인원 축소 시에도 감액되지 않고 원래 금액 유지).
  - `depositAmountUsd` (2026.12.26): 예약에 저장된 예약금(`reservations.deposit_amount`, 없으면 `0`). 가승인 실패·결제 대기(`AUTH_FAILED`·`DEPOSIT_PENDING`)에서는 고객이 낼 금액이며, 예약 사이트는 인원으로 다시 계산하지 않고 이 값을 표시한다.
  - `depositExpiresAt`는 단일 활성 `AUTHORIZED` 결제 건의 만료 시각(`expires_at`)이며, 활성 가승인이 없으면 `null`이다. 날짜 연기 시 재가승인 필요 여부(`newReservedDate + 2일 <= depositExpiresAt`이면 불필요) 판정 기준으로 사용한다.
- `cancellationPreview`: 현재 KST 달력 일수(`daysUntilVisit = reserved_date_kst - today_kst`) 기준으로 지금 취소할 때 적용되는 예약금 위약금 사전 안내 객체다. (`depositStatus === "AUTHORIZED"`인 `CONFIRMED` 예약에 반환, 예약금 홀드가 없으면 `null`)
  - `tier`: `"D3_OR_EARLIER"` (`daysUntilVisit >= 3`, 0%) | `"D2"` (`daysUntilVisit === 2`, 50%) | `"D1"` (`daysUntilVisit === 1`, 100%) | `"SAME_DAY"` (`daysUntilVisit <= 0`, 100%)
  - `penaltyRate`: `0` | `50` | `100` (%)
  - `penaltyAmountUsd`: 실제 승인 예정 위약금 (`totalAuthorizedAmountUsd × penaltyRate / 100`)
  - `releaseAmountUsd`: 해제 예정 가승인 금액 (`totalAuthorizedAmountUsd - penaltyAmountUsd`)
- **지점 이동된 원래 예약 (`transferredTo`):** 관리자 지점 이동으로 취소된 원래 예약(`status = "CANCELLED"`, `depositStatus = "TRANSFERRED"`)은 응답에 최소 정보 `transferredTo: { "branchNameI18n": { "en": "...", "ko": "..." } }`만 추가한다(새 예약번호·새 관리 토큰은 노출하지 않음 — 새 링크는 `BOOKING_TRANSFERRED` 메일로만 전달). `canModify`·`canCancel`은 `false`, `cancellationPreview`는 `null`이다. 그 외 예약은 `transferredTo: null`.
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`

### 4.6 `PATCH /public/manage/:token`
`CONFIRMED` 예약에 대해 날짜·시간·인원·요청사항·이메일을 변경한다.
- **고객 이메일 수정 (`guestEmail`, 선택):** 이메일 링크·예약 조회(4.10절) 어느 경로로 진입했든 `CONFIRMED` 예약이면 방문 시각 전까지 수정할 수 있다(이메일만 바꾸는 요청에는 30분 변경 마감을 적용하지 않는다). 변경 시 정규화(소문자·trim)·형식 검증 후 `guest_email`을 갱신하고 **`manage_token_version + 1`** (기존 링크 무효화), `version + 1`을 적용하며, 새 관리 링크를 담은 `BOOKING_CONFIRMED` 메일을 **새 주소** 로 outbox 발송하고 활동 로그 `RESERVATION_UPDATE`(actor `GUEST`, `changes_json.guestEmail` 전후 값)를 기록한다(콘솔 예약 알림 피드에 노출). 응답에 새 `manageToken`을 포함하므로 클라이언트는 URL을 `/r/:newToken`으로 교체해 현재 세션을 이어간다. 이름·전화번호는 고객이 수정할 수 없다(관리자 전용). 새 이메일로 다른 방문 예정 활성 예약이 이미 있으면 `409 ACTIVE_RESERVATION_EXISTS` (고객 잠금 안에서 검사, 기존 예약 상세 미노출).
- **마감 및 기간 검증:**
  - 기존 예약 기준: `modifyCutoffMinutes`(기존 방문 30분 전) 이내여야 변경 가능 (`409 CUTOFF_EXCEEDED`).
  - 예약금이 늘어나는 인원 증가(v1.3.0 예약금 비대상 → 대상, 2026.12.26 부터 새 인원의 현재 구간 금액이 낸 예약금·미납 청구액보다 큰 증가 전체): (변경 후) 방문까지 2시간이 안 남았으면 `422 DEPOSIT_REQUEST_TOO_LATE`(콘솔과 같은 규칙, 대표 결정 2026.12.18, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절 6항). 인원 감소, 예약금이 늘지 않는 증가는 영향 없음.
  - 새 대상 슬롯 기준: 날짜·시간 변경 시 새 슬롯도 `bookingCutoffHours`(신규 예약 마감 6시간 전) 이전이어야 하며(`409 CUTOFF_EXCEEDED`), 날짜를 바꾸면 `maxAdvanceDays` 범위 내여야 한다(`400 DATE_OUT_OF_RANGE`). 날짜를 바꾸지 않는 변경(인원·시간·요청사항)은 기간이 줄어 기존 방문일이 범위 밖이 되어도 허용한다(2026.12.17).
  - **PayPal 21일 밖 새 가승인 (2026.12.17):** PayPal 이 결제사로 켜져 있고 (새) 방문일이 KST 오늘부터 21일 넘게 남았는데 새 가승인이 필요한 변경(`reauthorizationReason` 이 생기는 경우 — 현재 구간 금액이 더 큰 인원 증가, 예약금 비대상 → 대상, 만료 범위를 넘는 날짜 연기, 거절된 저장 카드 재결제)이면 **`409 DEPOSIT_CHANGE_CONTACT_STORE`** 로 거절하고 예약은 바꾸지 않는다(메시지: 온라인으로 변경·예약금 결제 불가, 이메일로 매장 문의 안내). 예약 가능 기간 범위 검사 뒤에 판단하므로 범위 밖 날짜로 옮기는 요청은 먼저 `400 DATE_OUT_OF_RANGE`. 새 PayPal 가승인은 약 29일 유지되고 재승인하지 않아 방문 전에 만료될 수 있기 때문이다. 기간을 30일로 두고 Stripe 로 받던 예약이 PayPal 전환 후 바뀌는 경우에만 생긴다. Stripe 저장 카드 예약(`CARD_SAVED`)의 인원 증가는 새 결제를 만들지 않으므로(가승인은 방문 3일 전에 그때 금액으로) 해당 없다.
  - **예약금 예약 위약금 구간 날짜 연기 차단 (`daysUntilVisit <= 2`, D-2 00:00 KST 이후):** `depositStatus === "AUTHORIZED"` 예약이 KST 기준 D-2 이후 위약금 구간에 진입하면 **날짜 변경(연기)** 을 **`409 MODIFY_RESTRICTED_PENALTY_WINDOW`** 로 차단한다(앞당김 포함 `reservedDate` 변경 전체, 판정은 기존 방문일 기준). 동일 날짜 내 시간 변경(가능 시·새 슬롯 6시간 전 마감 충족), 요청사항(`notes`) 수정, **인원 축소** (원래 가승인 유지), **인원 증가** (현재 구간 금액이 더 큰 인원 증가 시 증원 재가승인(교체))는 변경 마감(30분 전)까지 허용하며, 날짜 연기는 매장 직접 문의(`wangbijib@gmail.com`)를 안내한다.
  - **레거시(Squarespace) 예약금 예약 (v0.14.0):** 결제 건에 `provider = 'legacy_squarespace'` 가 있는 예약은 새 예약금 결제(재가승인)가 필요한 변경 — 현재 구간 금액이 더 큰 인원 증가 등 — 을 **`409 LEGACY_CHANGE_CONTACT_STORE`** 로 거절하고 매장 문의를 안내한다(레거시 예약금은 이 시스템의 홀드가 아니어서 전체 예약금을 새로 결제하게 되기 때문). 재가승인이 필요 없는 변경(인원 축소·구간 내 증가·날짜·시간·요청사항·이메일)과 고객 취소(PG 호출 없음)는 그대로 허용한다. 관리자 수정 경로는 재가승인을 만들지 않으므로 해당 없음.
  - **예약금 예약 날짜 연기 시 만료 판정 (D-3 이전 `daysUntilVisit >= 3`):** `depositStatus === "AUTHORIZED"`인 예약의 새 방문일이 `newReservedDate + 2일 <= depositExpiresAt`이면 그대로 반영하고(비교 시각은 `(newReservedDate + 2일) 04:00 KST`), 초과하면 아래 재가승인(교체) 흐름으로 처리한다(재가승인 금액은 `MAX(calcDeposit(newPax), 현재 활성 가승인액)` — 축소 시 감액 없음 원칙 유지; `reauthorizationReason: "DATE_EXPIRY"`).
- **동시성 제어:** 날짜/시간 변경 시 단일 트랜잭션 내에서 변경 전/후 슬롯 키를 정렬 순서대로 `pg_advisory_xact_lock` 획득 후 신규 슬롯 정원을 원자적으로 검증한다(신규 슬롯 마감 시 롤백되어 기존 슬롯이 유지됨).
- **예약금 재가승인 처리 규칙:**
  - **현재 구간 금액이 더 큰 인원 증가 (`예약금 비대상 → 대상` 포함, `calcDeposit(newPax) > 현재 활성 가승인 금액`, 규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절):**
    - 기존 확정 예약(`reservations`)을 즉시 덮어쓰지 않고, `reservation_payments`에 `payment_kind = 'INCREMENTAL'`(증원 재가승인(교체)), `status = 'CREATED'`, `authorized_amount = newDepositAmountUsd`(`calcDeposit(newPax)` 새 전체 예약금액, 차액 아님), `pending_changes_json`(변경 예정 `pax`/`reservedDate`/`slotTime`/`notes`), `pending_expires_at = NOW() + 10분`으로 새 PayPal Order를 생성한다.
    - 응답으로 `requiresAdditionalDeposit: true`, `newDepositAmountUsd`, `paymentExpiresAt`, `paypal: { orderId, currency: "USD", amount }`(새 전체 금액)를 반환한다. 고객이 결제 중 이탈하거나 10분 TTL이 초과되거나 가승인이 실패하면 새 주문만 `EXPIRED` 처리되며 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손되지 않고 유지** 된다.
    - 재가승인이 성공하면(4.7절) 새 결제 건이 유일한 활성 가승인이 되고 기존 가승인은 `PAYMENT_VOID` outbox로 해제된다. 고객 카드에 잠시 두 건의 홀드가 보일 수 있고 기존 홀드 해제에 영업일 3~7일이 걸릴 수 있으므로 변경 화면·메일에서 이를 안내한다.
    - 예약당 결제 대기 재가승인 주문은 1건만 유지한다. 이미 대기 중인 주문이 있으면 `EXPIRED`로 대체한 뒤 새 주문을 만들고, 생성 시점의 `version`을 `base_version`으로 저장한다.
  - **날짜 연기로 활성 가승인 만료 범위 초과 (`newReservedDate + 2일 > depositExpiresAt`):** 인원 증가가 없어도 위와 동일한 재가승인(교체) 흐름을 사용한다. 주문 금액은 `MAX(calcDeposit(newPax), 현재 활성 가승인액)`(인원 축소 시 감액 없음 원칙 유지 — 증원 동반(`"BOTH"`) 시에는 `calcDeposit(newPax)`가 더 크므로 같은 식으로 통일)이며, 확정 시 단일 트랜잭션에서 새 결제 건 `AUTHORIZED` + 일시(·인원) 반영 + 기존 건 `VOID_PENDING`·`PAYMENT_VOID` outbox를 기록한다. 이탈·TTL 초과·실패 시 기존 예약·기존 가승인 유지.
  - **재가승인 판정 범위:** 인원 재가승인은 **인원 증가** (`newPax > pax`)이면서 `calcDeposit(newPax) > 현재 활성 가승인액`일 때만 발생한다(활성 가승인이 없는 예약은 `0`으로 계산 — 예약금 없이 등록된 예약금 대상 인원 예약(예: 구간표 변경 전에 예약금 없이 잡은 6인 예약을 7인으로 늘리는 경우)의 증원도 현재 구간표 기준 첫 가승인 필요). 구간표는 인원 순으로 금액이 늘지 않을 수 있으므로 판단은 항상 금액 비교다. 인원 축소·동일 인원 요청(`notes`·이메일만 변경 포함)은 기존 예약금 대상 예약도 추가 결제 없이 즉시 반영한다(낸 예약금 유지, 미납 청구는 새 인원 금액이 더 작으면 낮추거나 구간 밖이면 없앰 — 3.4.0절).
  - **이메일 동시 변경 제한:** 재가승인이 필요한 요청에 `guestEmail` 변경을 함께 보내면 `400 VALIDATION_ERROR`(`details.field = "guestEmail"`)를 반환한다(이메일은 별도 요청으로 변경).
  - **재가승인 사유 (`reauthorizationReason`):** `requiresAdditionalDeposit: true` 응답에 `"PAX_INCREASE"`(현재 구간 금액이 더 큰 인원 증가만) \| `"DATE_EXPIRY"`(만료 범위 초과만) \| `"BOTH"`(둘 다 — 재가승인 1회로 함께 처리) \| `"DEPOSIT_RETRY"`(`depositStatus === "AUTH_FAILED"` — 저장 카드 가승인이 거절되어 카드를 다시 받는 경우, 변경 내용이 없어도 반환)를 반환한다.
  - **Stripe 카드 저장 방식 (2026.12.14, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절):** Stripe 주문의 방문일이 가승인 시작 시각(방문 3일 전 12:00 KST)보다 멀면 `stripe.holdAt`(ISO 시각)이 채워지고 `stripe.paymentIntentId`·`clientSecret` 은 SetupIntent(`seti_…`)의 값이다. 브라우저는 카드 저장으로 확인하고 같은 확정 API 를 호출한다. 확정 응답(`authorize`, `authorize-additional`)은 `depositStatus = "CARD_SAVED"`, `totalAuthorizedAmountUsd = 0`, `depositExpiresAt = null`, `depositHoldAt`(가승인 예정 시각)을 반환한다. 관리 조회(`GET /public/manage/:token`)는 `CARD_SAVED` 일 때 `depositHoldAt`·`depositHoldAmountUsd` 를 채우고 `cancellationPreview` 는 `null` 이다. `CARD_SAVED` 상태의 증원·날짜 변경은 재가승인 없이 반영된다(`requiresAdditionalDeposit: false`). `depositStatus` 에는 `CARD_SAVED`·`AUTH_FAILED` 값이 추가됐다. 가승인 실패(`AUTH_FAILED`) 상태의 관리 상세에는 `depositRetryDeadline`(방문 2일 전 00:00 KST)이 채워지며, 그때까지 재결제가 없으면 예약이 자동 취소된다. 레거시 대기(`DEPOSIT_PENDING`, v0.16.0)도 같은 필드·같은 재결제(`DEPOSIT_RETRY`)를 쓰되 기한이 지나면 `depositRetryDeadline = null` 이고 재결제 주문을 만들지 않는다(매장 문의). 두 상태 모두 인원을 예약금 비대상으로 줄이면 `depositStatus = NA` 로 바뀐다.
  - **동일 구간 / 기가승인 한도 내 증원 (`calcDeposit(newPax) <= 현재 활성 가승인 금액` — 금액이 같거나 더 낮은 구간으로의 증가 포함, 날짜 만료 범위 내):** 재가승인 없이 즉시 변경 확정 (`requiresAdditionalDeposit: false`).
  - **인원 축소 (`예약금 구간 내 축소` 및 `예약금 대상 → 하위 구간·비대상 축소` 모두, D-3 이전·D-2 이후 공통):** **예약금 감액 없음, 자동 `Void` 없음.** 원래 가승인 금액과 `depositStatus = "AUTHORIZED"`를 그대로 유지한 채 `pax` 등 변경사항만 즉시 반영한다(`requiresAdditionalDeposit: false`). 정상 방문 시 원래 가승인 전체 `Void`, 늦은 취소·노쇼 시 원래 가승인액 기준 50%/100% 승인.

**Request**
```json
{
  "version": 3,
  "reservedDate": "2026-12-25",
  "slotTime": "19:00",
  "pax": 22,
  "notes": "Allergic to peanuts"
}
```
- `version` (필수): 마지막으로 조회한 예약 버전 (불일치 시 `409 VERSION_CONFLICT`)
- `guestEmail` (선택): 고객 이메일 수정. 다른 필드와 함께 보낼 수 있으며, 기존 값과 같으면 무시한다.
- **Response `200 OK` (Case A — 즉시 반영: 추가 예약금 불필요, 인원 축소 포함):**
  `requiresAdditionalDeposit: false`와 함께 갱신된 예약 상세(`GET /public/manage/:token`과 동일 구조) 반환 + 변경 안내 이메일 발송. `guestEmail`을 변경한 경우 `manageToken`(새 버전 토큰)을 함께 반환한다(미변경 시 `null`).
- **Response `200 OK` (Case B — 현재 구간 금액이 더 큰 인원 증가로 증원 재가승인(교체) 필요, 예: 12인 `$100` → 22인 `$200` 전체 금액 새 가승인):**
```json
{
  "data": {
    "requiresAdditionalDeposit": true,
    "reauthorizationReason": "PAX_INCREASE",
    "reservationCode": "WBJ-8K3P2M",
    "currentAuthorizedTotalUsd": 100,
    "newDepositAmountUsd": 200,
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
      "amount": "200.00"
    }
  }
}
```
- `pendingChanges`: 재가승인 확정 시 반영될 최종 값(`reservedDate`·`slotTime`(`HH:mm`)·`pax`·`notes`, 요청에 없던 필드는 현재 값)이며 항상 4개 필드를 모두 포함한다. `paymentExpiresAt`는 PATCH 시각 + 10분.
- `currentAuthorizedTotalUsd`: 현재 단일 활성 가승인 금액(활성 가승인이 없으면 `0`, 재가승인 성공 시 `PAYMENT_VOID`로 해제될 금액). `newDepositAmountUsd`: 새 전체 예약금액 `MAX(calcDeposit(newPax), currentAuthorizedTotalUsd)`이며 `paypal.amount`와 같다. `reauthorizationReason`: `"PAX_INCREASE"` \| `"DATE_EXPIRY"` \| `"BOTH"` (날짜 연기만으로 재가승인하는 경우 `newDepositAmountUsd`는 `currentAuthorizedTotalUsd`와 같거나 클 수 있으며, 작아지지 않는다).
- **주요 에러:** `400 VALIDATION_ERROR` (이메일 형식 오류 등), `400 MAX_PAX_EXCEEDED`, `400 DATE_OUT_OF_RANGE`, `404 INVALID_MANAGE_TOKEN`, `409 CUTOFF_EXCEEDED`, `409 MODIFY_RESTRICTED_PENALTY_WINDOW`, `409 STAFF_PAX_REQUEST_OPEN`(직원 인원 변경 요청이 열린 미납 예약의 이전 금액 재결제), `422 DEPOSIT_REQUEST_TOO_LATE`, `409 LEGACY_CHANGE_CONTACT_STORE` (레거시 예약금 예약의 재가승인 필요 변경), `409 DEPOSIT_CHANGE_CONTACT_STORE` (PayPal 사용 중 21일 넘게 남은 방문의 새 가승인 필요 변경), `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `409 VERSION_CONFLICT`, `409 RESERVATION_NOT_MODIFIABLE` (`CONFIRMED`가 아닌 예약), `502 PAYMENT_PROVIDER_ERROR`

### 4.7 `POST /public/manage/:token/payment/authorize-additional`

> **경로 (api 1.4.0):** PayPal·Stripe 공통 결제사 중립 경로. 옛 경로 `POST /public/manage/:token/paypal/authorize-additional` 는 api 1.4.1(릴리스 2)에서 제거했다(`404`, [data-model.md](../architecture/data-model.md) 10절).
`PATCH /public/manage/:token`에서 `requiresAdditionalDeposit: true`로 발급된 재가승인(교체, `INCREMENTAL` — 증원 및 날짜 연기 만료 범위 초과 공통) PayPal Order(새 전체 예약금액)를 고객이 PayPal JS SDK에서 승인 완료한 뒤 호출한다. 요청 헤더 **`Idempotency-Key`** (UUID, 1.5절 규약)가 필수다.
- **원자적 확정 흐름:**
  1. 대상 예약과 `payment_kind = 'INCREMENTAL'`, `status = 'CREATED'` 결제 행 및 `pending_expires_at > NOW()`, `base_version = reservations.version`을 검증한다(대기 중 다른 변경이 있었으면 PayPal을 호출하지 않고 `409 VERSION_CONFLICT`).
     - **서버 측 완결과의 수렴:** 같은 `orderId`의 `INCREMENTAL` 결제 행이 `CHECKOUT.ORDER.APPROVED` Webhook(9.1절)으로 이미 `AUTHORIZED` 확정·반영된 경우에는 PayPal을 재호출하지 않고 확정 결과를 `200 OK`로 그대로 반환한다(4.4절과 동일). `409 VERSION_CONFLICT`는 요청 `orderId`가 현재 대기 주문과 다르거나(새 주문으로 대체되어 `EXPIRED`된 주문 등) 대기 중 예약 버전이 바뀐 경우에만 반환한다(TTL 경과는 아래 `409 PAYMENT_TTL_EXPIRED`).
  2. 트랜잭션 외부에서 PayPal `POST /v2/checkout/orders/{orderId}/authorize`를 실행하고 반환된 승인 금액(`authorized_amount`)·통화(`USD`)·만료 시각(`expires_at = authorized_at + 29 days`)을 검증한다.
  3. 단일 DB 트랜잭션(일시 변경 포함 시 변경 전/후 슬롯 키 정렬 Advisory Lock 획득 및 새 슬롯 정원 재검증, `version = base_version` 재확인 — 불일치 시 방금 승인된 가승인을 `PAYMENT_VOID` outbox로 해제하고 `409 VERSION_CONFLICT`) 내에서 해당 결제 행을 `status = 'AUTHORIZED'`로 확정하고, `pending_changes_json`의 `pax`/`reservedDate`/`slotTime`/`notes` 및 `reservations.deposit_status = 'AUTHORIZED'`를 원자적으로 반영하며, 같은 트랜잭션에서 기존 활성 가승인 건을 `VOID_PENDING`으로 전환하고 PayPal 해제를 `PAYMENT_VOID` outbox 작업으로 기록한다(커밋 직후 즉시 1회 시도, 실패 시 `process-outbox` 재시도. outbox 성공 시 기존 건 `VOIDED`). 이로써 활성 `AUTHORIZED` 건은 항상 새 결제 건 1건만 남는다. 이후 변경 확인 이메일(두 홀드가 잠시 함께 보일 수 있고 기존 홀드 해제에 영업일 3~7일이 걸릴 수 있다는 안내 포함) 및 텔레그램 알림을 발송한다.
- **가승인 실패 시:** PayPal 가승인이 거절되면(제공사의 영구 오류 — 4xx, 상태가 `CREATED` 가 아닌 가승인 등, `422 PAYMENT_AUTHORIZATION_FAILED`) 새 결제 행만 `FAILED` 처리되며 기존 예약과 기존 가승인은 그대로 유지된다. 일시 오류(시간 초과·5xx·429, v0.14.0)는 제공사에서 가승인이 이미 됐을 수 있으므로 결제 행을 `CREATED` 로 두고 `500` 을 반환한다 — 같은 요청을 다시 보내면 같은 요청 ID 로 재생되고, 다시 오지 않으면 TTL 배치가 `EXPIRED` 로 만든 뒤 지연 승인 Webhook 이 홀드를 해제한다. 승인 금액·통화가 주문과 다르면 방금 승인된 가승인을 `PAYMENT_VOID` outbox로 해제하고 동일하게 `422 PAYMENT_AUTHORIZATION_FAILED`를 반환한다. 확정 시점에 변경 마감(`modifyCutoffMinutes`)이 지났으면 새 가승인을 해제하고 `409 CUTOFF_EXCEEDED`를 반환한다.
- **활동 로그:** 확정 시 `RESERVATION_UPDATE`(actor `GUEST`, `changes_json`에 일시·인원 전후 값과 `deposit` 전후 금액)를 기록한다. 교체된 기존 가승인의 `PAYMENT.AUTHORIZATION.VOIDED` Webhook은 결제 행만 `VOIDED`로 동기화하고, 다른 활성 `AUTHORIZED` 건이 있으면 `reservations.deposit_status`를 바꾸지 않는다.
- **TTL 만료 / 슬롯 마감 경합 방어:** 10분 TTL이 경과했으면 PayPal authorize를 호출하지 않고 교체 주문만 `EXPIRED`로 정리한 뒤 `409 PAYMENT_TTL_EXPIRED`를 반환한다. 결제 대기 중 새 대상 슬롯이 마감(`SLOT_FULL`)된 경우에는 방금 승인된 새 `authorizationId`를 `PAYMENT_VOID` outbox 작업으로 자동 해제하고 `409 SLOT_FULL`을 반환한다. 두 경우 모두 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손하지 않는다.**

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
    "reservationCode": "WBJ-8K3P2M",
    "status": "CONFIRMED",
    "reservedDate": "2026-12-25",
    "slotTime": "19:00",
    "pax": 22,
    "depositStatus": "AUTHORIZED",
    "totalAuthorizedAmountUsd": 200,
    "depositExpiresAt": "2027-01-03T11:20:00.000Z"
  }
}
```
- 결제 이력(`payments[]`, 기존 건 `VOID_PENDING` → `VOIDED` 진행 상태 포함)·`cancellationPreview`·새 `version`은 응답에 포함하지 않으므로 클라이언트는 확정 후 `GET /public/manage/:token`을 다시 조회한다.
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`, `404 NOT_FOUND`, `409 PAYMENT_TTL_EXPIRED`, `409 SLOT_FULL`, `409 CUTOFF_EXCEEDED`, `409 VERSION_CONFLICT`, `409 IDEMPOTENCY_MISMATCH`, `409 IDEMPOTENCY_IN_PROGRESS`, `422 PAYMENT_AUTHORIZATION_FAILED`, `502 PAYMENT_PROVIDER_ERROR`

### 4.8 `POST /public/manage/:token/cancel`
`cancelCutoffMinutes`(기존 방문 1분 전) 이내의 `CONFIRMED` 예약을 `CANCELLED`로 변경한다. 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다. `depositStatus === "AUTHORIZED"`인 예약(추후 인원을 예약금 비대상으로 축소한 예약 포함)은 KST 달력 일수(`daysUntilVisit = reserved_date_kst - today_kst`) 기준 4단계 위약금 정책에 따라 **단일 활성 `AUTHORIZED` 결제 건** 의 가승인액 기준으로 PayPal API를 자동 실행한다. 취소 확인 이메일(`BOOKING_CANCELLED`)은 바로 발송하되 예약금 결과는 적지 않고, PayPal 처리 성공 후 `DEPOSIT_VOIDED`/`DEPOSIT_CAPTURED` 로 따로 안내한다(2026.12.08 개정, 2026.12.15 구현 v0.9.1).
- **`daysUntilVisit >= 3` (D-3 이전):** 위약금 **0%** → 활성 결제 건 PayPal **`Void`** (`depositStatus = "VOIDED"`, `penaltyRate = 0`, 수수료 `$0`).
- **`daysUntilVisit === 2` (D-2):** 위약금 **50%** → 활성 결제 건 PayPal **`Partial Capture`** (`authorizedAmountUsd × 50%` + `final_capture: true`, 잔여 50% 자동 해제, `depositStatus = "CAPTURED"`, `penaltyRate = 50`, `capture_reason = "LATE_CANCEL_50"`).
- **`daysUntilVisit <= 1` (D-1 또는 방문 당일 1분 전까지):** 위약금 **100%** → 활성 결제 건 PayPal **`Full Capture`** (`authorizedAmountUsd × 100%` + `final_capture: true`, `depositStatus = "CAPTURED"`, `penaltyRate = 100`, `capture_reason = "LATE_CANCEL_100"`).
- **취소 확정과 PayPal 처리 분리 (Outbox):** 예약 `CANCELLED` 전환, 위약금 구간·금액 확정, `PAYMENT_VOID`/`PAYMENT_CAPTURE` outbox 작업 기록을 **한 트랜잭션으로 커밋** 한 뒤 PayPal 호출을 즉시 실행한다. PayPal 호출이 실패해도 취소는 이미 확정되어 있고 `process-outbox`가 자동 재시도하므로, 고객에게는 항상 `200 OK`를 반환한다(`depositProcessing: "COMPLETED" | "RETRYING"`). 취소 확인 메일에는 예약금 결과를 적지 않고, 결제사 처리가 성공한 뒤에만 `DEPOSIT_VOIDED`/`DEPOSIT_CAPTURED` 를 1통 보낸다(실패·재시도 중에는 예약금 메일 없음).

**Request** (선택)
```json
{
  "reason": "Schedule changed"
}
```
**Response `200 OK` (예: `$200` 가승인 보유 예약 D-2 취소 50% 부분 승인 시)**
```json
{
  "data": {
    "reservationCode": "WBJ-8K3P2M",
    "status": "CANCELLED",
    "depositStatus": "CAPTURED",
    "penaltyRate": 50,
    "capturedAmountUsd": 100,
    "releasedAmountUsd": 100,
    "depositProcessing": "COMPLETED",
    "cancelledAt": "2026-12-22T06:10:00.000Z"
  }
}
```
- D-3 이전 취소(`Void`) 시 `depositStatus: "VOIDED"`, `penaltyRate: 0`, `capturedAmountUsd: 0`, `releasedAmountUsd: 200`(가승인액 전액)을 반환한다. 예약금이 없는 예약은 `depositStatus: "NA"`, `penaltyRate: 0`, `capturedAmountUsd: 0`, `releasedAmountUsd: 0`을 반환한다.
- 위약금 구간·금액은 같은 시각의 `GET /public/manage/:token` `cancellationPreview`와 동일한 식(`penaltyAmountUsd` = `capturedAmountUsd`, `releaseAmountUsd` = `releasedAmountUsd`)으로 계산한다. Outbox 작업은 공용 헬퍼(`payments/deposit-actions.ts` `enqueueDepositAction`)로 `PAYMENT_VOID`(`requestKey = void:{paymentId}`) 또는 `PAYMENT_CAPTURE`(`requestKey = capture:{paymentId}`, `final_capture: true`, `capture_reason = LATE_CANCEL_50 | LATE_CANCEL_100`)를 기록하며, 같은 트랜잭션에서 결제 대기(`CREATED`) `INCREMENTAL` 재가승인 주문은 `EXPIRED` 처리한다.
- `depositProcessing: "RETRYING"`이면 PayPal 호출이 실패해 결제 건이 `AUTHORIZED`로 남은 상태이며 응답 `depositStatus`도 `"AUTHORIZED"`다(취소 자체는 확정, `process-outbox`가 재시도). 승인 거절(`CAPTURE_DECLINED`)은 재시도 대상이 아니므로 `"COMPLETED"`와 `depositStatus: "CAPTURE_DECLINED"`를 반환한다.
- 활동 로그 `RESERVATION_CANCEL`(actor `GUEST`, `changes_json.deposit`에 `penaltyRate`·`capturedAmountUsd`·`releasedAmountUsd`)을 기록한다. 메일: `BOOKING_CANCELLED`(취소 확인만, 예약금 결과 없음) + PayPal 처리 성공 시 outbox 핸들러가 0% `Void`는 `DEPOSIT_VOIDED`, 승인(50%/100%)은 `DEPOSIT_CAPTURED`를 발송한다(notification-and-template-policy.md 예약금 처리 공통 — 2026.12.08 개정, 2026.12.15 구현 v0.9.1).
- **주요 에러:** `404 INVALID_MANAGE_TOKEN`, `409 CUTOFF_EXCEEDED`, `409 ALREADY_CANCELLED`, `409 RESERVATION_NOT_CANCELLABLE` (`CONFIRMED`가 아닌 예약), `409 IDEMPOTENCY_MISMATCH`, `409 IDEMPOTENCY_IN_PROGRESS`

### 4.9 `POST /public/manage/resend-link`
예약번호 없이 **이메일만으로 관리 링크를 복구** 한다. 해당 이메일(정규화: 소문자·trim)의 방문 전 확정 예약(`CONFIRMED` + `reserved_at + 10분 > NOW()` — 방문 시각 + 10분은 콘솔 `방문완료`·노쇼 처리 시작과 같은 규칙 `isVisitDone`, v0.12.0. `PENDING_PAYMENT`·`EXPIRED`·`CANCELLED`·`NO_SHOW`·방문이 지난 예약은 대상 아님) 을 예약 상세와 **현재 유효한 관리 링크(관리 버튼)** 로 **그 이메일 주소로만** 발송한다(자동 메일 `MANAGE_LINK_RESEND`). 3분 쿨다운·Rate Limit으로 중복 발송을 막으므로 `Idempotency-Key`는 사용하지 않는다. 메일을 실제로 발송 대기열에 넣은 경우에만 감사 로그(`activity_logs`)에 `MANAGE_LINK_RESEND`(`actor_type = GUEST`, 대상 예약, 요청 IP)를 남긴다. 일치하는 예약이 없거나 쿨다운으로 발송하지 않은 요청은 남기지 않는다.
- **무효화 없음 (DoS 방지):** 관리 토큰은 `HMAC(MANAGE_TOKEN_SECRET, id:manage_token_version)`으로 재계산되므로 재발송이 기존 링크를 무효화하지 않는다(버전 변경 없음). 제3자가 반복 요청해도 정상 사용자의 링크는 유지되며, 메일은 요청한 이메일 주소로만 발송된다. 동일 이메일 재발송은 3분 쿨다운을 적용한다.
- **대상 예약이 없으면 `404 RESERVATION_LOOKUP_FAILED` (v0.12.0, 2026.12.15 사용자 결정):** 메일을 보내지 않고 4.10절 조회 실패와 같은 오류를 반환한다(예약 사이트 `예약 정보가 없습니다`). 이전의 "항상 같은 `200` 중립 응답"(이메일 열거 방지)은 고객 안내를 위해 포기했다 — 예약 유무는 이메일 단위로 드러나지만 Turnstile·IP/이메일 Rate Limit 은 그대로다.
- **쿨다운 중 재요청:** 대상 예약이 있으면 메일 없이 같은 `200` 을, 없으면 `404` 를 반환한다.

**Request**
```json
{
  "guestEmail": "jane.doe@example.com",
  "turnstileToken": "0.xxx..."
}
```
**Response `200 OK`**
```json
{
  "data": {
    "message": "The management link has been sent to this email address."
  }
}
```
- **주요 에러:** `400 TURNSTILE_FAILED`, `404 RESERVATION_LOOKUP_FAILED`(대상 예약 없음), `429 RATE_LIMITED`

### 4.10 `POST /public/manage/lookup` (예약 조회)
항공사 방식 2요소 조회다. **예약번호 + 이메일 또는 전화번호 중 정확히 하나** 가 일치하면 이메일 왕복 없이 관리 토큰을 즉시 반환하고, 클라이언트는 `/r/:token`으로 이동한다.
- **반환 토큰:** 이메일 링크와 동일한 HMAC 관리 토큰(현재 `manage_token_version`)이며 버전을 변경하지 않는다.
- **정규화:** 이메일은 소문자·trim, 전화번호는 E.164로 비교한다. `guestEmail`·`guestPhone`을 둘 다 보내거나 둘 다 생략하면 `400 VALIDATION_ERROR`를 반환한다.
- **단일 요소 조회 금지:** 이메일 단독·전화번호 단독 조회는 지원하지 않는다(개인정보·열거 방지). 이메일 단독 복구는 4.9절 메일 발송만 허용하며, 전화번호 단독 복구는 지원하지 않는다(SMS 없음).
- **불일치 응답 일관화:** 예약번호 없음·요소 불일치 등 어떤 이유든 항상 동일한 `404 RESERVATION_LOOKUP_FAILED`와 일반 메시지를 반환해 어느 요소가 틀렸는지 노출하지 않는다.
- **상태별 조회 결과 (v0.12.0):** 두 요소가 일치해도 아래처럼 고객에게 보여 줄 예약만 토큰을 준다. "방문이 지남" = 방문 시각 + 10분이 지남(콘솔 `방문완료`·노쇼 처리 시작과 같은 규칙 `isVisitDone`).
  - `CONFIRMED`·`CANCELLED` 이고 방문 전 → `200`(지금과 같음, 취소 건은 취소 상태 화면).
  - `CONFIRMED`·`CANCELLED` 이고 방문이 지남, `NO_SHOW`, `EXPIRED` → 불일치와 **똑같은** `404 RESERVATION_LOOKUP_FAILED`(예약 존재를 알리지 않음).
  - `PENDING_PAYMENT` → `409 RESERVATION_PAYMENT_INCOMPLETE`(토큰 없음) — 결제 도중 이탈해 확정된 예약이 없으니 약 10분 뒤(결제 대기 만료 후) 새로 예약하라는 안내. 예약번호와 이메일/전화번호를 둘 다 아는 사람에게만 나가는 응답이다.
- **보호:** Cloudflare Turnstile 필수, Rate Limit **IP 및 예약번호 기준 각 5 req / 15분** (11.2절). 상태를 바꾸지 않으므로 `Idempotency-Key`는 사용하지 않는다.

**Request**
```json
{
  "reservationCode": "WBJ-8K3P2M",
  "guestPhone": "+14155550199",
  "turnstileToken": "0.xxx..."
}
```
**Response `200 OK`**
```json
{
  "data": {
    "manageToken": "33333333-3333-4333-8333-333333333301.2.Xk9...",
    "manageUrl": "https://booking.wangbijib-restaurant.com/r/33333333-3333-4333-8333-333333333301.2.Xk9..."
  }
}
```
- **주요 에러:** `400 VALIDATION_ERROR`, `400 TURNSTILE_FAILED`, `404 RESERVATION_LOOKUP_FAILED`, `409 RESERVATION_PAYMENT_INCOMPLETE`, `429 RATE_LIMITED`

---

## 5. 관리자 인증 및 권한 (`/api/v1/admin/auth/...`)

### 5.1 Google · Kakao 간편가입 → 관리자 승인 워크플로우

1. **OAuth `state` 서버 발급:** 콘솔이 `GET /admin/auth/oauth/:provider/start?redirectUri=...`를 호출한다. 서버는 `redirectUri`가 `.env` 화이트리스트와 정확히 일치하는지 검증한 뒤 일회성 CSRF `state`(단기 TTL, HttpOnly 쿠키 또는 서버 저장소 바인딩)와 OAuth 인가 URL(`authorizeUrl`)을 반환한다.
2. **간편 로그인 / 가입 신청:** 직원이 Google 또는 Kakao 인증을 완료하고 인가 코드(`code`, `redirectUri`, `state`)를 `POST /admin/auth/google` 또는 `POST /admin/auth/kakao`로 전달한다. 서버는 `state`와 `redirectUri` 화이트리스트를 검증한다.
3. **계정 조회 / 자동 가입 신청:**
   - `user_oauth_accounts(provider, provider_user_id)`로 기존 계정을 우선 조회한다.
   - 미연동 시 제공자가 **인증 완료된 이메일** (Google `email_verified === true`, Kakao `is_email_verified === true && is_email_valid === true`)을 반환한 경우에만 동일 `email`의 기존 `admin_users`와 자동 연결한다(미인증 이메일 기준 자동 연결 금지).
   - Kakao가 이메일을 제공하지 않으면 `email: null`인 신규 `PENDING` 계정을 생성해 `(provider='kakao', provider_user_id)`로 식별한다.
   - 미등록 신규 사용자라면 `admin_users`에 `approval_status = 'PENDING'`, `role = 'VIEWER'`로 자동 생성하고 OAuth 계정을 연결한다. (단, 환경변수 `BOOTSTRAP_ADMIN_EMAIL`과 일치하는 인증된 이메일은 즉시 `APPROVED` + `ADMIN` + 슈퍼 관리자(`is_super_admin = true`)로 자동 승인한다. 기존 `PENDING` 계정은 승격, 플래그가 없는 `APPROVED` 계정은 플래그만 부여하며 `REJECTED`/`DISABLED`는 건드리지 않는다. 배포 마이그레이션 단계 `node dist/scripts/migrate.js`도 해당 이메일의 `APPROVED` 계정에 플래그를 부여하므로 재로그인이 필요 없다.)
4. **승인 상태별 응답:**
   - `APPROVED`: `admin_sessions` 레코드 생성 및 `HttpOnly` 세션 쿠키 발급 → 콘솔 정상 진입
   - `PENDING`: 세션 미발급, `403 ACCOUNT_PENDING_APPROVAL` 반환 → 프론트엔드는 `/pending`(승인 대기 안내) 표시, `ADMIN` 상단 알림(Bell)에 승인 대기 건수 노출
   - `REJECTED` / `DISABLED`: 세션 미발급, `403 ACCOUNT_REJECTED` 또는 `403 ACCOUNT_DISABLED` 반환 → `/denied` 표시(에러 코드별 안내 문구 분기, 거절 사유는 비노출). 거절·비활성화 안내 이메일은 발송하지 않는다.
5. **세션 보안 및 즉시 무효화:**
   - 쿠키 속성: `HttpOnly; Secure; SameSite=Lax; Path=/; Domain=.wangbijib-restaurant.com` (쿠키명: 운영 `wbj_sid`, 개발 `wbj_dev_sid`로 분리)
   - DB `admin_sessions` 테이블에 세션 토큰 해시(`token_hash`)를 보관하며, `ADMIN`이 계정을 `DISABLED` 처리하거나 **역할(`role`)·지점 권한(`branchIds`)을 변경** 하면 해당 사용자의 모든 활성 세션을 즉시 `revoked_at = NOW()`로 무효화한다. 만료/폐기 후 30일이 지난 세션 행은 일일 배치로 정리한다.
   - **마지막 `ADMIN` 보호:** 시스템 내 마지막 활성(`APPROVED`) `ADMIN` 계정을 `DISABLED` 전환하거나 `MANAGER`/`VIEWER`로 강등하려는 요청은 **`409 LAST_ADMIN_PROTECTED`** 로 차단한다.
   - 상태 변경 요청(`POST`/`PATCH`/`PUT`/`DELETE`)은 `Origin`/`Referer` 화이트리스트 검증으로 CSRF를 차단한다.

### 5.2 RBAC (역할 및 지점 권한)

| 역할 (`role`) | 허용 범위 |
|---|---|
| `ADMIN` | 전 지점 조회·수정, 지점 생성, 지점·본사 텔레그램 채널 Chat ID 관리, `NO_SHOW`·`CANCELLED` → `CONFIRMED` 예외 복구, 가입 승인·거절 및 사용자·권한 관리, 감사 로그 조회 등 모든 기능 |
| `MANAGER` | `user_branch_permissions`에 할당된 지점의 예약(수동 생성·수정·상태 변경·`internalNotes`/`privateNotes` 수정)·예약금(`void`/`capture`/`refund` — 100%·50% 사후 수동 환불 및 취소·노쇼 상태 변경 시 `depositAction` `VOID`·`CAPTURE_50`·`CAPTURE_100` 선택 포함)·슬롯·지점 정책 및 영업시간 조회 및 수정(`telegramChatId` 제외, 전 지점 공통 예약 정책 `PATCH /admin/booking-policy` 는 `ADMIN` 전용이라 제외), 이메일 오타 교정 재발송·수동 메일 발송, 직원 수동 메일 템플릿 생성·수정·삭제, 텔레그램 알림 실패 확인 |
| `VIEWER` | `user_branch_permissions`에 할당된 지점의 데이터 **읽기 전용** (예외: 본인 개인 열람 상태 기록 `POST /admin/reservations/:id/read`·`POST /admin/reservations/read-all`, 본인 헤더 알림 숨김·비우기(6.2절) 허용, 그 외 모든 예약·운영 데이터 변경 요청 `403 FORBIDDEN`) |

- **예약금 구간표 설정 권한 (2026.12.26):** 수정(`PATCH /admin/booking-policy` 의 `depositTiers`)은 `ADMIN` 이상(`ADMIN`·슈퍼 관리자, 그 외 `403 FORBIDDEN`). 조회는 인증 없는 `GET /public/booking-policy` 라 API 에서 역할로 막지 않는다(공개 값). 콘솔은 설정 화면을 `MANAGER` 이상에게만 보여 주며 `MANAGER` 는 읽기 전용, `VIEWER` 는 화면이 숨겨진다.
- **지점 텔레그램 Chat ID(`telegramChatId`) 권한:** `ADMIN` 전용이다. `GET /admin/branches`는 `MANAGER`/`VIEWER` 응답에서 `telegramChatId`를 제외하고, `PATCH /admin/branches/:id` 본문에 `telegramChatId`가 포함된 비 `ADMIN` 요청은 `403 FORBIDDEN`으로 거부한다(7장). 본문은 필드별 Zod 스키마로 검증하며(`googleMapLink`·`googleMapEmbedUrl`은 `https:` URL만, `maxPax` 0~79 등) 위반 시 `400 VALIDATION_ERROR`. 예약 마감·예약 가능 기간은 지점 수정에서 빠졌고(2026.12.17, 넣어도 무시) 전 지점 공통 `PATCH /admin/booking-policy`(`ADMIN`)로 바꾼다.
- **비공개 메모(`privateNotes`) 권한:** 관리자 등급별 별도 분기 없이 `ADMIN`·`MANAGER`·`VIEWER` 모두 열람 가능하다(`VIEWER`는 읽기 전용, 수정은 `ADMIN`·`MANAGER`만 가능; 고객 및 매장 텔레그램 알림에는 노출하지 않음).
- **지점 범위 위반:** 할당되지 않은 지점의 리소스에 접근하면 `403 FORBIDDEN_BRANCH`를 반환한다.
- **슈퍼 관리자:** 별도 역할이 아니라 `role = ADMIN` + `admin_users.is_super_admin = true`인 계정이다(`ADMIN` 권한 전부 + 아래 전용 기능). 전용 기능: 레거시 CSV 마이그레이션(8.6절), 예약 상세 알림 로그의 상세 필드(`emailLogs` 수신 주소·제목·오류 등과 `telegramLogs`, 6.5절 — 메일 로그 요약은 모든 관리자), 슈퍼 관리자 권한 부여·회수 및 슈퍼 관리자 계정 변경(8.3절).

### 5.3 엔드포인트

| Method | Path | 인증 | 설명 |
|---|---|---|---|
| `GET` | `/admin/auth/oauth/:provider/start` | 없음 | OAuth CSRF `state` 서버 발급 및 인가 URL 반환 (`provider`: `google` \| `kakao`, `redirectUri` `.env` 화이트리스트 검증) |
| `POST` | `/admin/auth/google` | 없음 | Google OAuth `code`·`state` 검증 → 승인 계정은 세션 쿠키 발급, 신규 계정은 `PENDING` 가입 신청 생성 |
| `POST` | `/admin/auth/kakao` | 없음 | Kakao OAuth `code`·`state` 검증 → 승인 계정은 세션 쿠키 발급, 신규 계정은 `PENDING` 가입 신청 생성 (`email: null` 허용) |
| `POST` | `/admin/auth/logout` | Admin 세션 | 현재 `admin_sessions` 레코드 무효화(`revoked_at`) 및 쿠키 제거 |
| `GET` | `/admin/auth/me` | Admin 세션 | 로그인 사용자 정보, `role`, `approvalStatus`, 허용 `branchIds`, 슈퍼 관리자 여부(`isSuperAdmin`) 조회 |
| `PATCH` | `/admin/auth/me` | Admin 세션 | 본인 이름(닉네임) 변경 — 콘솔 **계정 설정** (`/account`) |
| `PUT` | `/admin/auth/test-mode` | Admin 세션(실제 `ADMIN`, api 1.11.0) | 테스트 모드 켜기·바꾸기 — 이 세션을 지정 역할·지점으로 인가 (api 1.6.0) |
| `DELETE` | `/admin/auth/test-mode` | Admin 세션(실제 `ADMIN`, api 1.11.0) | 테스트 모드 끄기 (api 1.6.0) |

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
    ],
    "isSuperAdmin": false,
    "testRole": null,
    "realRole": "MANAGER",
    "realIsSuperAdmin": false
  }
}
```
- `email`: `string | null` (Kakao 이메일 미제공 계정은 `null`)
- `testRole`·`realRole`·`realIsSuperAdmin` (api 1.6.0): 테스트 모드가 켜져 있으면 `testRole` 이 그 역할(`VIEWER`·`MANAGER`·`ADMIN`·`SUPER_ADMIN`)이고 `role`·`isSuperAdmin`·`branchIds` 는 테스트 값(서버가 실제로 인가하는 값), `realRole`·`realIsSuperAdmin` 은 계정의 실제 값이다. 꺼져 있으면 `testRole = null` 이고 real 값이 `role`·`isSuperAdmin` 과 같다. 콘솔은 `realRole === 'ADMIN'` 으로 **테스트 모드** 메뉴를 표시하고, `realIsSuperAdmin` 이 `true` 일 때만 `SUPER_ADMIN` 선택지를 보여 준다(api 1.11.0).
- `isSuperAdmin`: 저장된 `admin_users.is_super_admin` 값(`role = ADMIN`일 때만 `true` 가능, DB 체크 제약). 콘솔 **마이그레이션** 메뉴·원본 알림 로그 타임라인·슈퍼 관리자 부여 UI 표시 기준. OAuth 로그인·`dev-login` 응답의 같은 프로필 객체에도 포함된다.

**`PATCH /admin/auth/me` Request**
```json
{ "name": "김매니저" }
```
- `name` (필수): 앞뒤 공백 제거 후 1~50자 (위반 시 `400 VALIDATION_ERROR`). 승인된(`APPROVED`) 모든 관리자 역할이 본인 계정에만 사용하며 CSRF(Origin) 검증 대상이다.
- 응답은 `GET /admin/auth/me`와 같은 프로필 객체다. 값이 바뀐 경우에만 `USER_UPDATE` 활동 로그(`changes.name {before, after}`)를 남긴다.

**`PUT /admin/auth/test-mode` Request** (api 1.6.0)
```json
{ "role": "MANAGER", "branchIds": ["11111111-1111-4111-8111-111111111101"] }
```
- `role` (필수): `VIEWER` \| `MANAGER` \| `ADMIN` \| `SUPER_ADMIN`. `branchIds`(선택, 기본 `[]`, 최대 100개): `VIEWER`·`MANAGER` 의 할당 지점, `ADMIN`·`SUPER_ADMIN` 은 무시(전 지점). 없는 지점 ID 는 `400 VALIDATION_ERROR`.
- 실제 계정이 `ADMIN` 이 아니면 `403 FORBIDDEN`, 실제 슈퍼 관리자가 아닌 `ADMIN` 이 `role: SUPER_ADMIN` 을 보내면 `403 FORBIDDEN_SUPER_ADMIN_ONLY`(둘 다 테스트 중인 역할과 무관하게 실제 값으로 검사, api 1.11.0). 일반 `ADMIN` 도 `branchIds` 로 어느 지점이든 고를 수 있다. 켜져 있을 때 다시 호출하면 값을 바꾼다. 현재 세션(`admin_sessions.test_role`·`test_branch_ids`)에만 저장되고 로그아웃·만료로 끝난다. CSRF(Origin) 검증 대상.
- 응답은 `GET /admin/auth/me`와 같은 프로필 객체(테스트 값 반영). 감사 로그 `AUTH_TEST_MODE`(`details: "test mode on: MANAGER (1 branches)"`, 실제 계정으로 기록).
- 켜져 있는 동안 모든 관리자 API·SSE 는 테스트 역할·지점으로 인가되고(security-rbac-and-privacy-policy.md 1.3절), 감사·활동 로그의 행위자는 실제 계정이다. SSE 는 연결 시점 권한으로 걸러지므로 콘솔은 켜기·끄기 뒤 페이지를 새로 고친다.

**`DELETE /admin/auth/test-mode`** (api 1.6.0)
- 실제 `ADMIN` 만(그 외 `403 FORBIDDEN`, api 1.11.0), 어떤 테스트 역할에서도 호출 가능. 켜져 있었으면 끄고 `AUTH_TEST_MODE`(`details: "test mode off: <역할>"`)를 남긴다. 응답은 실제 값의 프로필 객체.

---

## 6. 관리자 실시간 이벤트·예약·캘린더·예약금 관리 API (`/api/v1/admin/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/events` | `VIEWER` | Fastify SSE 실시간 캐시 무효화 이벤트 스트림 (`text/event-stream`, 지점 권한 스코프 필터링) |
| `GET` | `/admin/notifications/counts` | `VIEWER` | GNB 실시간 알림(Bell) 전체 배지 수 및 카테고리별 카운트 조회 |
| `GET` | `/admin/notifications/items` | `VIEWER` | GNB 실시간 알림(Bell) 카테고리별 항목 리스트 조회 (`?category=`) |
| `GET` | `/admin/notifications/activity` | `VIEWER` | 헤더 "예약 알림" 활동 피드 조회 (예약 생성·변경·취소, 권한 지점 범위, 최신순, `?limit=&before=`, 항목별 `isRead`·`unreadCount` 는 본인 예약 읽음 기준) |
| `DELETE` | `/admin/notifications/items/:id` | `VIEWER` | 시스템 알림 항목 1건을 본인에게서 숨김 (`id` = 항목 `id`, 예: `bounce:<uuid>`) |
| `POST` | `/admin/notifications/items/clear` | `VIEWER` | 시스템 알림 전체 비우기 (본인만) |
| `DELETE` | `/admin/notifications/activity/:id` | `VIEWER` | 예약 알림 항목 1건을 본인에게서 숨김 |
| `POST` | `/admin/notifications/activity/clear` | `VIEWER` | 예약 알림 전체 비우기 (본인만) |
| `GET` | `/admin/push/config` | `VIEWER` | 웹 푸시 VAPID 공개키 (서버에 키가 없으면 `null` — 콘솔은 푸시 켜기를 숨김, 6.14절) |
| `PUT` | `/admin/push/subscription` | `VIEWER` | 이 기기 푸시 구독 저장(현재 로그인 세션에 묶음, 6.14절) |
| `DELETE` | `/admin/push/subscription` | `VIEWER` | 이 기기 푸시 구독 삭제(본인 세션의 구독만) |
| `GET` | `/admin/calendar` | `VIEWER` | 월간(`month`)·주간(`week`)·일간(`day`) 캘린더용 날짜·지점·슬롯별 예약 집계 및 예약 칩 조회 |
| `GET` | `/admin/reservations` | `VIEWER` | 예약 목록 필터·검색·정렬·페이지네이션 조회 (`isRead`는 로그인 사용자별 `reservation_reads` 기준) |
| `GET` | `/admin/reservations/:id` | `VIEWER` | 예약 상세 + 결제·이메일 로그·텔레그램 로그 조회 |
| `POST` | `/admin/reservations` | `MANAGER` | 관리자 수동 예약 생성 (전화·현장·80인+ 대형 단체, 즉시 `CONFIRMED`, 예약금 대상 인원이면 `DEPOSIT_PENDING` + 예약금 결제 안내 메일, 1시간 안에 미결제면 자동 취소) |
| `PATCH` | `/admin/reservations/:id` | `MANAGER` | 예약 정보(일시·인원·`guestName`·`guestPhone`·`internalNotes`·`privateNotes`) 수정 (`branchId`·`notes` 수정 불가, `version` 낙관적 락 필수) |
| `POST` | `/admin/reservations/:id/transfer` | `MANAGER` | 지점 이동 — 원래 예약 취소(`BRANCH_TRANSFER`) + 대상 지점 새 예약 생성 + 가승인 이전 (원래·대상 지점 모두 권한 필요, `Idempotency-Key` 필수) |
| `DELETE` | `/admin/reservations/:id/transfer-request` | `MANAGER` | 지점 변경 문의 중 표시(`transferRequestedAt`) 해제 — 고객이 지점을 유지할 때 (6.6.2절, 멱등) |
| `PATCH` | `/admin/reservations/:id/status` | `MANAGER` | 예약 상태 변경 (`CONFIRMED`/`NO_SHOW`/`CANCELLED`) — 취소·노쇼 예약금 처리(`depositAction`: `VOID` \| `CAPTURE_50` \| `CAPTURE_100`)는 이 엔드포인트로만 수행 |
| `DELETE` | `/admin/reservations/:id` | `ADMIN` | 예약 영구 삭제(테스트 예약 등) — 결제 건·메일/텔레그램 로그·outbox·읽음까지 삭제, 목록·캘린더·통계에서 빠짐. 돈이 잡혀 있거나 남아 있으면 `409` (6.13절) |
| `POST` | `/admin/reservations/:id/read` | `VIEWER` | 로그인 사용자 개인 예약 읽음(`isRead = true`) 멱등 처리 (`reservation_reads`, `VIEWER` 이상 전원 허용) |
| `POST` | `/admin/reservations/read-all` | `VIEWER` | 로그인 사용자가 볼 수 있는 안 읽은 예약 전체를 본인 읽음 처리 (`branchIds` 로 좁힘 가능, 6.8절) |
| `POST` | `/admin/reservations/:id/deposit/void` | `MANAGER` | 예약금 가승인 홀드 수동 즉시 해제 (`Void`, PayPal·Stripe 공통 — 현장 요청 시 즉시 해제, 정상 방문 미처리 건은 방문일 +2일 자동 `Void`. `CONFIRMED` 외에 해제·승인 작업이 실패해 홀드가 남은 `CANCELLED`·`NO_SHOW` 도 대상, 예약 상태는 바꾸지 않음) |
| `POST` | `/admin/reservations/:id/deposit/capture` | `MANAGER` | 노쇼 승인 작업이 실패(`DEAD`)해 홀드가 남은 `NO_SHOW` 예약의 예약금 100% 승인을 다시 실행 (`Capture`, 예약 상태는 바꾸지 않음) |
| `POST` | `/admin/reservations/:id/deposit/refund` | `MANAGER` | 승인 완료(`CAPTURED`) 예약금 사후 수동 환불 (`Refund` — 100% 전액 / 50% 부분 환불 선택, 이중 확인 및 사유 필수) |
| `POST` | `/admin/reservations/:id/deposit/legacy-refunded` | `ADMIN` | 레거시(Squarespace) 이관 `CAPTURED` 예약금을 직원이 Squarespace 에서 환불한 뒤 `REFUNDED` 로 기록 (PG 호출·고객 메일·텔레그램 없음) |
| `POST` | `/admin/reservations/:id/deposit/legacy-paid` | `ADMIN` | 이관 표시가 있는 결제 대기(`DEPOSIT_PENDING`) 고객이 이전 Squarespace 링크로 낸 예약금을 `legacy_squarespace` `CAPTURED`(환불 필요)로 기록 (PG 호출·고객 메일·텔레그램 없음) |
| `POST` | `/admin/reservations/:id/email/correct-and-resend` | `MANAGER` | 바운스/오타 이메일 교정 + 새 관리 토큰 재발급(회전) + 확인 메일 재발송 |
| `POST` | `/admin/reservations/:id/email/send-template` | `MANAGER` | 직원 수동 템플릿(`templateId`) 기반 고객 안내 메일 발송, 또는 확인 메일 재발송(`systemTemplate: "BOOKING_CONFIRMED"`) — 둘 중 정확히 하나 |

- **직원 화면 노출 범위 (확정된 예약만):** 직원용 예약 API는 한 번이라도 `CONFIRMED` 가 된 예약(`CONFIRMED`·`NO_SHOW`·`CANCELLED`)만 다룬다. 예약금 대상 결제 대기 임시 점유(`PENDING_PAYMENT`)와 결제 미완료·실패·이탈로 끝난 예약(`EXPIRED`)은 DB와 시스템 로그(`activity_logs`·`reservation_payments`·Webhook 로그)에만 남는다.
  - `GET /admin/reservations`(목록·검색·건수), `GET /admin/calendar`, 중복 의심(`isDuplicateSuspect`·`duplicateCount`), 알림(Bell) 카운트·항목, `GET /admin/emails/bounced`에서 제외한다. `status` 필터에 `PENDING_PAYMENT`·`EXPIRED`를 넣어도 무시한다(이 값만 지정하면 결과 없음).
  - `GET /admin/reservations/:id`, `PATCH /admin/reservations/:id`, `PATCH /admin/reservations/:id/status`, `POST /admin/reservations/:id/transfer`, `DELETE /admin/reservations/:id/transfer-request`, `POST /admin/reservations/:id/read`, `DELETE /admin/reservations/:id`는 해당 예약 ID에 **`404 NOT_FOUND`** 를 반환한다. 응답 `status`는 `CONFIRMED` \| `NO_SHOW` \| `CANCELLED` 중 하나다.
  - 신규 예약 텔레그램(`신규 예약`)·SSE `RESERVATION_CHANGED`(`changeType: "CREATED"`)·활동 피드 `RESERVATION_CREATE`는 예약금 대상 예약의 경우 결제사 가승인 확정(`CONFIRMED`) 시점에만 발생한다(결제 대기 생성 시 없음). 결제 대기 만료 시의 SSE(`changeType: "CANCELLED"`)는 슬롯 잔여 수 갱신용이며 목록에는 영향이 없다.
  - **잔여 정원은 계속 임시 점유를 차감한다:** 결제 대기 건은 TTL 동안 실제로 슬롯을 막으므로 `GET /admin/slots/effective`(7.3절)의 `bookedTeams`(일간 캘린더 셀·슬롯 설정·수동 예약 시간 선택의 잔여 수)는 미만료 `PENDING_PAYMENT`를 포함한다. 반면 `GET /admin/calendar`의 `bookedTeams`는 확정(`CONFIRMED`) 예약만 센다.

### 6.1 `GET /admin/events` (실시간 SSE 스트림)
관리자 콘솔의 예약 목록·캘린더·알림 배지·슬롯 현황을 실시간 동기화하기 위한 **Fastify SSE (`text/event-stream`)** 엔드포인트다.
- **인증 및 스코프:** `HttpOnly` Admin 세션 쿠키 기반 인증(`VIEWER` 이상). `ADMIN`은 전 지점 이벤트와 `USER_APPROVAL_CHANGED`를 수신하며, `MANAGER`/`VIEWER`는 본인에게 할당된 지점(`user_branch_permissions`) 관련 이벤트만 필터링해 수신한다.
- **전송 형식:** 응답 헤더 `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `Connection: keep-alive`. 연결 유지를 위해 30초마다 `: keep-alive` 주석 프레임을 전송한다.
- **스트림 종료·연결 제한:** 서버는 keep-alive 주기(30초)마다, 그리고 `USER_APPROVAL_CHANGED`·로그아웃 직후 즉시 세션 유효성(`revoked_at`, 만료, 계정 `APPROVED`)을 다시 확인해 무효면 스트림을 닫는다(콘솔은 재연결 시 `401`을 받아 로그인으로 이동). 세션당 동시 연결은 5개까지이며 초과 시 `429 RATE_LIMITED`.
- **발행 이벤트 (Invalidation Signal, PII 미포함):**
  - `RESERVATION_CHANGED`: 예약 생성·수정·상태 변경·취소·만료. payload에 `changeType: CREATED | UPDATED | CANCELLED`를 포함해 콘솔 하이라이트 색상(신규 초록·변경 주황·취소 빨강)과 "예약 알림" 피드 갱신에 사용한다. 지점 이동은 원래 예약(`CANCELLED`)·새 예약(`CREATED`) 2건을 각각 발행한다.
  - `PAYMENT_CHANGED`: 예약금 가승인·증원 재가승인(교체)·해제(`Void`)·승인(`Capture`)·환불(`Refund`)·만료
  - `NOTIFICATION_CHANGED`: 이메일 바운스·교정, 텔레그램 발송 실패
  - `SLOT_CHANGED`: 지점 영업시간·슬롯 목록(기본 정원)·일자별 슬롯 오버라이드·공휴일(`public_holidays`) 변경·동기화
  - `USER_APPROVAL_CHANGED`: 신규 직원 가입 신청(`PENDING`)·승인·거절 (`ADMIN` 전용 전달)
- **콘솔 동기화:** 콘솔은 이벤트 수신 시 영향받는 쿼리를 다시 조회한다. SSE 자동 재연결, 창 포커스 시 재조회(`refetchOnWindowFocus`), 수동 새로고침 버튼으로 보완하며 주기적 폴링은 두지 않는다.

**SSE 프레임 예시**
```text
event: RESERVATION_CHANGED
data: {"branchId":"11111111-1111-4111-8111-111111111101","reservationId":"33333333-3333-4333-8333-333333333301","changeType":"UPDATED","occurredAt":"2026-12-01T08:15:00.000Z"}

: keep-alive
```

### 6.2 `GET /admin/notifications/counts` 및 `GET /admin/notifications/items`
권한 내 지점을 기준으로 GNB 시스템 알림(Bell, 콘솔 표기 「시스템 알림」, 구 「이슈 알림」) 배지 카운트 조회와 드롭다운 항목 리스트 조회를 분리해 제공한다. 결제 대기(`PENDING_PAYMENT`)·만료(`EXPIRED`) 예약은 알림(Bell)·예약 목록 어디에도 노출하지 않는다(6장 직원 화면 노출 범위). 반송·텔레그램 실패·예약금 미결제 카운트는 방문 예정(방문일이 오늘(KST) 이후) `CONFIRMED` 예약 기준이다. `pendingApprovalUsers`는 가입을 승인할 수 있는 역할, 즉 `POST /admin/users/:id/approve` 와 같은 `ADMIN` 이상에게만 노출한다(슈퍼 관리자 여부 무관, 비 `ADMIN`은 카운트 `0`, 항목 조회 시 빈 배열 반환). 24시간 내 방문 예정(`upcomingVisits`)은 수동 카톡 안내 시절의 누락 방지용이었으나 텔레그램 자동 알림으로 대체되어 제거했다(2026.12.06).

#### `GET /admin/notifications/counts`
**Response `200 OK`**
```json
{
  "data": {
    "totalBadgeCount": 3,
    "counts": {
      "bouncedEmails": 1,
      "failedTelegram": 1,
      "unpaidDeposits": 0,
      "pendingApprovalUsers": 1
    }
  }
}
```

#### `GET /admin/notifications/items?category=...`
- **Query Params:**
  - `category` (선택): `bouncedEmails` | `failedTelegram` | `unpaidDeposits` | `pendingApprovalUsers` (생략 시 권한 내 전체 카테고리 최신순 통합 반환)
  - `limit` (선택): 기본 `20`, 최대 `50`

**Response `200 OK`**
```json
{
  "data": {
    "items": [
      {
        "id": "bounce:33333333-3333-4333-8333-333333333302",
        "category": "bouncedEmails",
        "reservationId": "33333333-3333-4333-8333-333333333302",
        "reservationCode": "WBJ-9M2Q7H",
        "branchId": "11111111-1111-4111-8111-111111111101",
        "branchNameKo": "왕비집 명동 센터점",
        "summary": "이메일 반송 — John Smith (john@gmial.com)",
        "occurredAt": "2026-12-01T08:15:00.000Z",
        "isRead": false
      }
    ]
  }
}
```
- `id`: `bounce:<예약 ID>`(`bouncedEmails`)·`tg:<예약 ID>`(`failedTelegram`)·`deposit:<예약 ID>`(`unpaidDeposits`)·`user:<사용자 ID>`(`pendingApprovalUsers`). 숨김(`DELETE .../items/:id`)에 그대로 쓴다.
- **예약금 미결제(`unpaidDeposits`):** `deposit_status` 가 `DEPOSIT_PENDING`·`AUTH_FAILED` 인 방문 예정 `CONFIRMED` 예약. 결제(`AUTHORIZED` 등)·취소·방문일 경과 시 자동으로 빠진다. `summary` 는 자동 취소 잡(payment-and-deposit-policy.md 3.6)과 같은 규칙으로 두 가지다.
  - 고객이 아직 결제할 수 있음(기한 전 — `DEPOSIT_PENDING` 은 `deposit_due_at`(v1.3.0), `AUTH_FAILED` 는 방문 2일 전 00:00 KST — 이고, 이관 `DEPOSIT_PENDING` 은 결제 링크 메일 작업 `legacy-deposit-pending:<예약 ID>` 가 있음(직원 요청 예약은 항상), `AUTH_FAILED` 는 우리 쪽 오류로 가승인 재시도를 멈춘 건(`holdRetryStopped`)이 아님): `예약금 미결제 — {예약번호} ({고객명}) · 기한 {MM/DD HH:mm} · 미결제 시 자동 취소`. 기한은 고객 메일과 같게 KST 로 표시하고, 00:00 기한은 전날 23:59 로 표시한다.
  - 그 외(메일 미발송 레거시, 기한 경과, 재시도 중단): `예약금 미결제 — {예약번호} ({고객명}) · 직원 연락 필요`.
  - `occurredAt`: 미결제가 된 시각 — 최근 `FAILED` 결제 행의 `updated_at`(가승인 거절·재시도 중단), 없으면 결제 링크 메일 작업 생성 시각, 없으면 예약 `updated_at`(레거시 이관 시각; 이후 직원이 예약을 고치면 그 시각으로 바뀌어 숨긴 항목이 다시 보일 수 있음).
- `reservationId`, `reservationCode`, `branchId`, `branchNameKo`: 카테고리 특성에 따라 해당 값이 없는 항목(예: `pendingApprovalUsers`)은 `null` 또는 생략될 수 있다.

#### 헤더 알림 숨김·전체 비우기 (`DELETE /admin/notifications/items/:id`, `POST /admin/notifications/items/clear`, `DELETE /admin/notifications/activity/:id`, `POST /admin/notifications/activity/clear`)
- **범위:** 로그인한 관리자 본인 화면에서만 숨긴다(`VIEWER` 이상, CSRF Origin 검사 적용, 성공 시 `204 No Content`). 원본(`email_logs`·`telegram_logs`·`activity_logs`·`admin_users`·예약)은 지우지 않으며 다른 관리자에게는 그대로 보인다. 저장은 `notification_dismissals`·`admin_users.*_cleared_at`(data-model.md 3.2·3.4절).
- **개별 숨김:** 시스템 알림은 항목 `id`(`^(bounce|tg|deposit|user):<uuid>$`, 아니면 `400 VALIDATION_ERROR`), 예약 알림은 활동 항목 `id`(UUID). 다시 호출해도 `204`(멱등). 숨긴 뒤 같은 항목이 새로 발생하면(같은 예약의 새 반송·새 텔레그램 실패·새 가승인 거절, 발생 시각 `occurredAt` 이 숨긴 시각 이후) 다시 보인다.
- **전체 비우기:** 본인의 비운 시각을 기록해 그 시각 이전에 발생한 항목을 모두 숨긴다. 이후 새로 생긴 항목은 정상 노출된다.
- **배지 반영:** 숨긴 항목은 `GET /admin/notifications/items` 와 `GET /admin/notifications/counts`(`totalBadgeCount`·카테고리 카운트) 양쪽에서 빠지고, 예약 알림은 `GET /admin/notifications/activity` 의 `items`·`unreadCount` 에서 빠진다.
- **가입 승인 대기(`pendingApprovalUsers`):** 숨김은 헤더 알림만 끈다. 사용자는 계속 `PENDING` 이며 사용자 관리 화면 승인 대기 목록에는 그대로 나온다.

#### `GET /admin/notifications/activity?limit=&before=` (예약 알림 피드)
GNB 시스템 알림(Bell)과 별개인 헤더 "예약 알림" 활동 피드다. 권한 지점의 예약 생성·변경·취소(고객 변경, 결제 관련 취소 포함)를 최신순으로 반환하며, 항목 클릭 시 콘솔은 예약 상세 시트를 연다.
- **고객 작업 기록:** 고객 온라인 예약 생성(예약금 비대상은 생성 시, 예약금 대상은 결제사 가승인 확정 시), 고객 변경·이메일 수정·재가승인 확정(`RESERVATION_UPDATE`), 고객 취소(`RESERVATION_CANCEL`)는 `actorType = "GUEST"`로 기록되어 이 피드에 노출된다.
- **데이터 소스:** `activity_logs`의 `RESERVATION_CREATE` / `RESERVATION_UPDATE` / `RESERVATION_STATUS_CHANGE` / `RESERVATION_CANCEL` / `RESERVATION_TRANSFER` 액션(지점 권한 스코프 필터링 — 대상 예약의 지점이 본인 할당 지점인 행만, `limit` 적용 전에 SQL 에서 거르므로 지점이 좁은 관리자도 최대 `limit` 건을 받는다, v0.18.0). 지점 이동은 가능하면 `action = "RESERVATION_TRANSFER"`의 "지점 이동" 1건(`summary` 예: `Jane Doe · 명동 센터점 → 시청점`)으로 묶어 반환하며, 묶을 수 없으면 원래·새 예약 2건으로 반환한다.
- **Query Params:** `limit` (선택, 기본 `20`, 최대 `50`), `before` (선택, ISO 8601 UTC — 이 시각 이전 항목만 반환하는 커서)
- **읽음 상태 (v0.18.0, 예약 읽음과 동기화):** 항목별 `isRead` 는 본인 `reservation_reads.read_at`(6.8절) 기준이다. 대상 예약을 이 이벤트 이후에 연 적이 있으면(`read_at >= occurredAt`) 읽음, 아니면 읽지 않음 — 이미 읽은 예약이라도 그 뒤 새 변경 이벤트가 생기면 그 항목은 다시 읽지 않음이다. 본인이 수행한 변경(`actor_id` = 본인), 대상 예약이 없거나 직원 화면에 안 보이는 상태(`PENDING_PAYMENT`·`EXPIRED`)인 항목은 열 수 없으므로 읽음으로 본다. 예약을 열면(`POST /admin/reservations/:id/read`) 또는 전체 읽음(`POST /admin/reservations/read-all`)을 하면 해당 항목이 읽음이 된다. 다른 관리자의 읽음 상태와는 무관하다.
- **읽지 않음 배지 (`unreadCount`):** 숨김·전체 비우기·지점 범위를 적용한 뒤 읽지 않은 항목 수. 받은 `items` 안에서만 세지 않고 별도로 세며, **21에서 멈춘다** (21 = 20건 초과, 콘솔은 `20+` 로 표시). `before` 와 무관하게 전체 기준이다. 이전의 피드 열람 시각 방식(`POST /admin/notifications/activity/seen`, `admin_users.activity_feed_seen_at`)은 v0.18.0 에서 삭제했다(호출하면 `404`, 컬럼은 api 1.4.0 에서 Drizzle 스키마에서 빠졌고 릴리스 2 에서 삭제 — data-model.md 10절).

**Response `200 OK`**
```json
{
  "data": {
    "unreadCount": 1,
    "items": [
      {
        "id": "88888888-8888-4888-8888-888888888801",
        "changeType": "UPDATED",
        "action": "RESERVATION_UPDATE",
        "actorType": "GUEST",
        "reservationId": "33333333-3333-4333-8333-333333333301",
        "reservationCode": "WBJ-8K3P2M",
        "branchId": "11111111-1111-4111-8111-111111111101",
        "branchNameKo": "왕비집 명동 센터점",
        "summary": "Jane Doe · 12/25 19:00 · 22명으로 변경",
        "occurredAt": "2026-12-01T08:15:00.000Z",
        "isRead": false
      }
    ]
  }
}
```

### 6.3 `GET /admin/calendar`
월간(`month`)·주간(`week`)·일간(`day`) 캘린더 화면에서 `GET /admin/reservations`(`pageSize <= 200`) 페이지네이션 한계 없이 날짜·지점별 집계 및 슬롯 단위 예약 칩을 조회하는 전용 API다.

- **Query Params:**
  - `view`: `month` (기본) | `week` | `day`
  - `dateFrom`, `dateTo`: `YYYY-MM-DD` (필수; 허용 범위: `month` 최대 42일, `week` 최대 7일, `day` 단일 1일 — 초과 시 `400 VALIDATION_ERROR`)
  - `branchIds`: 콤마 구분 지점 ID 다중 필터 (생략 시 권한 내 전체 지점, 단일 `branchId` 별칭 허용)
  - `status`: 콤마 구분 다중 필터 `CONFIRMED` | `VISITED` | `NO_SHOW` | `CANCELLED` (기본 `CONFIRMED,VISITED,NO_SHOW`; 값의 뜻은 6.4절 목록과 같음; `PENDING_PAYMENT`·`EXPIRED`는 무시 — 6장 직원 화면 노출 범위). 슬롯 칩(`reservations[]`)에 `displayStatus`(2.1절)를 함께 내려 준다
- **월간(`view=month`) 집계 규칙:**
  - `days[]`는 예약 유무와 관계없이 `dateFrom`~`dateTo`의 **모든 날짜** 를, 각 날짜의 `byBranch[]`는 필터(권한) 내 **모든 지점** 을(`display_order` 순) 담는다. 예약이 없으면 건수·인원은 `0`이다.
  - `slotCapacity`: 그 날짜·지점의 유효 슬롯 수용 팀 수 합계 — `GET /admin/slots/effective`(7.3절)와 같은 규칙(영업시간 → 공휴일이면 일요일 영업시간 → `slot_overrides` > `slot_defaults`)의 `effectiveCapacity` 합. 휴무일·휴무 처리된 공휴일은 `0`.
  - `bookedTeams`: `CONFIRMED` 예약 수(`status` 필터 적용, 결제 대기 임시 점유 제외 — 임시 점유까지 차감한 잔여 수는 `GET /admin/slots/effective`), `hasSlotOverride`: 그 날짜·지점에 `slot_overrides` 행이 하나라도 있으면 `true`.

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
            "noShowCount": 0,
            "cancelledCount": 2,
            "totalPax": 54,
            "authorizedDepositCount": 3,
            "bookedTeams": 14,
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
            "effectiveCapacity": 1,
            "bookedTeams": 1,
            "source": "DEFAULT",
            "reservations": [
              {
                "id": "33333333-3333-4333-8333-333333333301",
                "reservationCode": "WBJ-8K3P2M",
                "branchId": "11111111-1111-4111-8111-111111111101",
                "branchNameKo": "왕비집 명동 센터점",
                "guestName": "Jane Doe",
                "pax": 10,
                "status": "CONFIRMED",
                "displayStatus": "CONFIRMED",
                "depositStatus": "AUTHORIZED",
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
  - `status`: 콤마 구분 다중 필터 `CONFIRMED` | `VISITED` | `NO_SHOW` | `CANCELLED` (생략 시 전체; `PENDING_PAYMENT`·`EXPIRED`는 무시 — 6장 직원 화면 노출 범위). 응답 `displayStatus`(2.1절) 기준이다 — `CONFIRMED` = 확정(방문 전: DB `CONFIRMED` 이고 `reserved_at + 10분 > 지금`), `VISITED` = 방문완료(DB `CONFIRMED` 이고 `reserved_at + 10분 <= 지금`), 둘 다 주면 DB `CONFIRMED` 전체. 시각 비교는 절대 시각(`timestamptz`)이라 KST 변환이 필요 없다
  - `depositStatus`: 콤마 구분 다중 필터 (모든 `depositStatus` 값 허용 — v0.16.0부터 `CARD_SAVED`·`AUTH_FAILED`·`DEPOSIT_PENDING` 포함)
  - `emailBounceStatus`: `NONE` | `BOUNCED` | `CORRECTED`
  - `telegramStatus`: 콤마 구분 다중 필터 `PENDING` | `SENT` | `PARTIAL_FAILED` | `FAILED` | `SKIPPED` (예: `FAILED,PARTIAL_FAILED` — 콘솔 `텔레그램 실패` 칩). 응답 행의 `telegramStatus`와 같은 규칙으로 판정하며, 허용 외 값은 `400 VALIDATION_ERROR`
  - `search`: 예약번호, 고객명, 이메일, 전화번호, 메모 부분 일치 검색
  - `unreadOnly`: `true` | `false` (로그인 사용자 개인 `reservation_reads` 기준 미열람 예약만 필터)
  - `transferRequested`: `true`이면 지점 변경 문의 중(`status = CONFIRMED` 이고 `transferRequestedAt` 있음) 행만 — 콘솔 `변경 문의 중` 칩(api 1.7.0)
  - `duplicatesOnly`: `true`이면 중복 의심(`isDuplicateSuspect`) 행만. 이때와 `meta.duplicateCount`는 `dateFrom`/`dateTo`를 **무시** 한다(중복 의심 자체가 방문 예정 기준이라 날짜 범위와 무관 — 콘솔 `중복 의심` 칩)
  - `sortBy`: `reservedAt` (기본) | `createdAt` | `pax`
  - `sortOrder`: `asc` | `desc` (기본 `desc`)
  - `page` (기본 `1`), `pageSize` (기본 `50`, 최대 `200`)

**Response `200 OK`**
```json
{
  "data": [
    {
      "id": "33333333-3333-4333-8333-333333333301",
      "reservationCode": "WBJ-8K3P2M",
      "branchId": "11111111-1111-4111-8111-111111111101",
      "branchNameKo": "왕비집 명동 센터점",
      "reservedDate": "2026-12-24",
      "slotTime": "18:30",
      "pax": 10,
      "guestName": "Jane Doe",
      "guestEmail": "jane.doe@example.com",
      "guestPhone": "+14155550199",
      "guestCountryCode": "US",
      "status": "CONFIRMED",
      "displayStatus": "CONFIRMED",
      "depositStatus": "AUTHORIZED",
      "totalAuthorizedAmountUsd": 200,
      "depositAmountUsd": 200,
      "depositCapturedAmountUsd": null,
      "depositExpiresAt": "2027-01-03T11:20:00.000Z",
      "isRead": true,
      "isDuplicateSuspect": false,
      "emailBounceStatus": "NONE",
      "telegramStatus": "SENT",
      "telegramLastSentAt": "2026-12-23T09:00:00.000Z",
      "transferRequestedAt": null,
      "transferRequestedBranchNameKo": null,
      "version": 1,
      "notes": "Window seat if possible",
      "internalNotes": null,
      "privateNotes": null,
      "createdAt": "2026-11-30T06:04:15.000Z",
      "updatedAt": "2026-11-30T06:05:10.000Z"
    }
  ],
  "meta": {
    "page": 1,
    "pageSize": 50,
    "total": 142,
    "totalPages": 3,
    "duplicateCount": 2,
    "bouncedCount": 1
  }
}
```
- `depositAmountUsd`: 예약의 예약금(가승인) 금액(`reservations.deposit_amount`, 예약금 없으면 `0`). `depositCapturedAmountUsd`: 결제 건 `captured_amount` 합계(승인 전 `null`). 콘솔은 두 값으로 `가승인 $200.00` · `부분 승인 ($200.00 중 $100.00)` · `승인 $200.00` 을 표시한다(상세 `GET /admin/reservations/:id` 도 동일 필드).
- `isRead`: `reservation_reads` 테이블에서 현재 로그인 사용자(`admin_users.id`)의 열람 레코드 존재 여부로 개인별 산출한다.
- `telegramLastSentAt`: `telegram_logs` 기준 해당 예약의 마지막 텔레그램 발송 시각(`MAX(sent_at)`, 미발송 시 `null`).
- `pendingPaxChange` (api 1.12.0): 고객 결제를 기다리는 증원 — `{ pax, depositAmountUsd, expiresAt }` 또는 `null`. 직원이 현재 구간 금액이 잡힌 금액보다 커지도록 인원을 늘렸을 때(`pax` 는 결제 전까지 원래 값, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.1절)와 고객이 관리 화면에서 증원 결제 중일 때 채워진다. 결제되면 `pax` 반영, 기한이 지나면 `null`(예약은 그대로). 결제 대기·가승인 실패 예약은 인원 증가로 미납액이 오를 때도 채워지고(`expiresAt` = 원래 결제 기한, `pax`·`depositAmountUsd` 는 결제 전까지 그대로), 미결제면 예약 전체가 자동 취소된다(2026.12.26).
- `transferRequestedAt` (api 1.7.0): 지점 변경 문의 중 표시 — 직원이 `requiresAltBranch` 템플릿 메일(예: `지점 변경 문의`)을 보낸 시각(`reservations.transfer_requested_at`). 예약 상태는 `CONFIRMED` 그대로이며(슬롯·리마인더·예약금 잡·고객 관리 페이지 영향 없음), `CONFIRMED` 가 아니면 항상 `null`. 6.12절 발송 시 설정, 취소·노쇼·지점 이동 시 자동 해제, 고객이 지점을 유지하면 6.6.2절로 해제. 상세·캘린더(`week`·`day` 예약 칩)에도 같은 필드가 있다.
- `transferRequestedBranchNameKo` (api 1.14.0): 지점 변경 문의 메일로 안내한 지점의 한글 이름(없으면 영문). 저장하지 않고 조회 시 `email_logs` 에서 `sent_at` 이 `transfer_requested_at` 과 같은 행의 `alt_branch_id` 로 찾는다. `transferRequestedAt` 이 `null` 이거나 그 메일에 지점 기록이 없으면(api 1.8.0 이전 발송분 등) `null` — 이전 문의의 지점을 대신 보여 주지 않는다. 안내한 지점의 권한이 없는 직원에게도 이름은 보인다. `transferRequestedAt` 이 있는 모든 응답(목록·중복 그룹·상세·캘린더 `week`·`day`)에 함께 있다.
- **파생 상태 (DB 요약 컬럼 없음):** `telegramStatus`·`telegramLastSentAt`·`emailBounceStatus`는 `reservations`에 저장하지 않고 조회 시점에 로그에서 계산한다([data-model.md](../architecture/data-model.md) 4장 파생 상태 계산 규칙).
  - `telegramStatus`: 해당 예약의 최신 이벤트 발송 묶음(`telegram_logs`) 기준 전체 `SENT` → `SENT`, 일부 `FAILED` → `PARTIAL_FAILED`, 전체 `FAILED` → `FAILED`. 로그가 없으면 해당 예약의 `TELEGRAM_SEND` outbox 작업으로 판정한다 — 작업이 없으면(지점·본사 채널 미설정 등 발송 대상 없음, 텔레그램을 보내지 않는 이벤트) `SKIPPED`, 작업이 있으면 가장 이른 작업 생성 후 1분 이내 `PENDING`, 1분이 지나도 로그가 없으면 `FAILED`(발송 지연·장애로 간주). 최신 로그가 모두 `SKIPPED`이면(비운영 `TELEGRAM_CHAT_ID_TEST` 미설정, 수동 재발송 시 지점 채널 미설정) `SKIPPED`이며 실패로 세지 않는다.
  - `emailBounceStatus`: 현재 `guestEmail`로 보낸 최신 `email_logs` 행이 `BOUNCED`이면 `BOUNCED`, 이전(다른) 주소에만 바운스가 있고 현재 주소에는 없으면 `CORRECTED`, 그 외 `NONE`.
  - `isDuplicateSuspect`: 이 행과 다른 행이 모두 `CONFIRMED`이고 방문일이 오늘(KST) 이후이며 개인정보 마스킹 전(`anonymized_at IS NULL`)일 때, 이메일(대소문자 무시) 또는 전화번호가 같으면 `true`. 빈 이메일·빈 전화번호는 일치로 보지 않는다(레거시 이관의 빈 전화번호, 마스킹 값 `masked@deleted.local`끼리 묶이는 것 방지). 비교 대상은 호출자 권한 지점. 지난 방문은 재방문 고객이므로 중복이 아니다(레거시 어드민과 같은 기준).
  - `telegramStatus`·`emailBounceStatus` 필터는 상관 서브쿼리로 구현한다 — `telegramStatus`는 `BRANCH`·`HQ` 타깃별 최신 `telegram_logs` 행(`DISTINCT ON (target_type)`, `idx_telegram_logs_res_created`)과 로그가 없을 때의 `TELEGRAM_SEND` outbox 작업(`idx_outbox_jobs_reservation`)으로 위 파생 규칙을 SQL에서 그대로 계산하고, `emailBounceStatus`는 `email_logs (reservation_id, recipient_email, created_at DESC)` 인덱스를 사용한다.

### 6.4.1 `GET /admin/reservations/duplicate-groups`

중복 의심 예약을 레거시 관리자 화면처럼 **그룹** 으로 묶어 반환한다(`VIEWER` 이상, 콘솔 `중복 의심` 칩의 기본 `그룹 보기`).

- **대상:** `duplicatesOnly`와 같은 기준 — 권한 내 전 지점의 방문 예정(KST 오늘 이후) `CONFIRMED`, 익명화(`anonymized_at`)되지 않은 예약 중 다른 예약과 이메일(대소문자 무시, 빈 값 제외) 또는 전화번호(빈 값 제외)가 같은 건. 날짜·상태·검색 필터는 받지 않는다.
- **그룹:** 이메일·전화번호 공유로 **이어지는** 예약을 한 그룹으로 묶는다(A와 B가 이메일, B와 C가 전화번호를 공유하면 A·B·C 한 그룹). 그룹 계산은 권한 내 전 지점 기준이며, `branchIds`(또는 `branchId`)는 선택 지점 예약이 하나라도 있는 그룹만 남기는 데 쓴다(다른 지점의 짝도 함께 표시).
- **Query:** `branchIds`(콤마 구분, 선택), `branchId`(단일 별칭)
- **Response `200 OK`:** `data[]` — `key`(그룹 첫 예약 ID), `matchedEmails[]`(그룹 안에서 2건 이상이 공유하는 이메일, 원문 표기), `matchedPhones[]`(공유 전화번호), `reservations[]`(6.4 목록 항목과 같은 형태, 방문 일시 오름차순; `isRead`는 `false` 고정, 이메일 반송·텔레그램 상태는 기본값). 그룹은 첫 방문 일시 순. 최대 2,000건까지 묶는다.

### 6.5 `GET /admin/reservations/:id`
예약 본체와 함께 결제 이력(`payments[]`) 및 단일 활성 가승인 필드(`totalAuthorizedAmountUsd`, `depositExpiresAt`), 예약금 결제 작업 상태(`depositJobs[]`), 발송/바운스 이력(`emailLogs[]`), 텔레그램 발송 이력(`telegramLogs[]`)을 한 번에 반환한다. `isRead`는 로그인 사용자의 `reservation_reads` 기준으로 산출되며, `privateNotes`는 권한 등급 구분 없이 `ADMIN`·`MANAGER`·`VIEWER` 모두 열람 가능하다.

**Response `200 OK`**
```json
{
  "data": {
    "id": "33333333-3333-4333-8333-333333333301",
    "reservationCode": "WBJ-8K3P2M",
    "branchId": "11111111-1111-4111-8111-111111111101",
    "branchNameKo": "왕비집 명동 센터점",
    "reservedDate": "2026-12-24",
    "slotTime": "18:30",
    "pax": 22,
    "guestName": "Jane Doe",
    "guestEmail": "jane.doe@example.com",
    "guestPhone": "+14155550199",
    "guestCountryCode": "US",
    "status": "CONFIRMED",
    "displayStatus": "CONFIRMED",
    "depositStatus": "AUTHORIZED",
    "totalAuthorizedAmountUsd": 200,
    "depositAmountUsd": 200,
    "depositCapturedAmountUsd": null,
    "depositExpiresAt": "2027-01-03T11:20:00.000Z",
    "notes": "Window seat if possible",
    "internalNotes": "VIP 소개",
    "privateNotes": "",
    "suggestedEmail": null,
    "transferredFrom": null,
    "transferredTo": null,
    "isRead": true,
    "isDuplicateSuspect": false,
    "emailBounceStatus": "NONE",
    "telegramStatus": "SENT",
    "telegramLastSentAt": "2026-12-23T09:00:00.000Z",
    "transferRequestedAt": null,
    "transferRequestedBranchNameKo": null,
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
        "refundId": null,
        "authorizedAmountUsd": 100,
        "capturedAmountUsd": null,
        "refundedAmountUsd": null,
        "providerFeeUsd": null,
        "netAmountUsd": null,
        "refundedFeeUsd": null,
        "penaltyRate": null,
        "captureReason": null,
        "status": "VOIDED",
        "authorizedAt": "2026-11-30T06:05:00.000Z",
        "expiresAt": "2026-12-29T06:05:00.000Z",
        "capturedAt": null,
        "voidedAt": "2026-12-01T03:00:01.000Z",
        "refundedAt": null,
        "createdAt": "2026-11-30T06:04:15.000Z"
      },
      {
        "id": "44444444-4444-4444-8444-444444444402",
        "provider": "paypal",
        "paymentKind": "INCREMENTAL",
        "currency": "USD",
        "orderId": "7K290127TN364799X",
        "authorizationId": "9AB52814937998099",
        "captureId": null,
        "refundId": null,
        "authorizedAmountUsd": 200,
        "capturedAmountUsd": null,
        "refundedAmountUsd": null,
        "providerFeeUsd": null,
        "netAmountUsd": null,
        "refundedFeeUsd": null,
        "penaltyRate": null,
        "captureReason": null,
        "status": "AUTHORIZED",
        "authorizedAt": "2026-12-05T11:20:00.000Z",
        "expiresAt": "2027-01-03T11:20:00.000Z",
        "capturedAt": null,
        "voidedAt": null,
        "refundedAt": null,
        "createdAt": "2026-12-05T11:15:00.000Z"
      }
    ],
    "depositJobs": [
      {
        "id": "66666666-6666-4666-8666-666666666601",
        "paymentId": "44444444-4444-4444-8444-444444444401",
        "paymentJobType": "PAYMENT_VOID",
        "status": "DONE",
        "attempts": 1,
        "nextAttemptAt": "2026-12-01T03:00:00.000Z",
        "lastError": null,
        "createdAt": "2026-12-01T03:00:00.000Z",
        "updatedAt": "2026-12-01T03:00:01.000Z"
      }
    ],
    "emailLogs": [
      {
        "id": "55555555-5555-4555-8555-555555555501",
        "templateId": null,
        "systemTemplateCode": "BOOKING_CONFIRMED",
        "altBranchId": null,
        "recipientEmail": "jane.doe@example.com",
        "subject": "Reservation Confirmed — Wangbijib",
        "provider": "brevo",
        "providerMessageId": "<202611300605.1234567890@smtp-relay.mailin.fr>",
        "status": "DELIVERED",
        "errorMessage": null,
        "sentAt": "2026-11-30T06:05:10.000Z",
        "bouncedAt": null,
        "createdAt": "2026-11-30T06:05:09.000Z"
      }
    ],
    "telegramLogs": [
      {
        "id": "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101",
        "targetType": "BRANCH",
        "eventType": "BOOKING_CONFIRMED",
        "status": "SENT",
        "errorMessage": null,
        "sentAt": "2026-12-23T09:00:00.000Z",
        "createdAt": "2026-12-23T09:00:00.000Z"
      },
      {
        "id": "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a102",
        "targetType": "HQ",
        "eventType": "BOOKING_CONFIRMED",
        "status": "SENT",
        "errorMessage": null,
        "sentAt": "2026-12-23T09:00:00.000Z",
        "createdAt": "2026-12-23T09:00:00.000Z"
      }
    ],
    "lastEmailSentAt": "2026-11-30T06:05:10.000Z",
    "lastTelegramSentAt": "2026-12-23T09:00:00.000Z",
    "branchTelegramChannelUnset": false
  }
}
```
- **알림 로그 노출 (v0.10.1):** 슈퍼 관리자(`isSuperAdmin`, 5.2절)는 `emailLogs[]`/`telegramLogs[]` 전체 필드를 받는다. 그 외 관리자(`ADMIN`·`MANAGER`·`VIEWER`)는 `emailLogs[]` 를 요약 필드 `id`·`templateId`·`systemTemplateCode`·`altBranchId`·`status`·`sentAt`·`bouncedAt`·`createdAt` 만 받고, 상세 필드 `recipientEmail`·`subject`·`provider`·`providerMessageId`·`errorMessage` 는 서버가 응답에서 뺀다(스키마상 선택 필드, 키 자체가 없음). `telegramLogs[]` 는 그 외 관리자에게 `[]` 다. 또 모든 관리자에게 요약 필드를 준다 — `lastEmailSentAt`(최신 메일 로그 `sentAt`, 없으면 `null`), `lastTelegramSentAt`(최신 텔레그램 로그 `sentAt`, 없으면 `null`), `branchTelegramChannelUnset`(최신 `BRANCH` 타깃 텔레그램 로그 상태가 `SKIPPED`이면 `true`). 콘솔은 슈퍼 관리자에게 알림 로그 타임라인 전체(수신 주소·제목·오류 포함)를, 그 외에는 메일 발송 요약 목록(메일 종류·상태·시각)과 "최근 메일 발송 / 최근 텔레그램 발송" 시각(없으면 `—`)을 표시하며 지점 채널 미설정 안내는 `branchTelegramChannelUnset`으로 판단한다. 생성·수정·상태 변경·지점 이동 응답의 상세 객체도 같은 규칙을 따른다.
- `suggestedEmail`: 현재 `guestEmail`의 도메인 오타 교정 제안(없으면 `null`).
- `totalAuthorizedAmountUsd`: 단일 활성 `AUTHORIZED` 결제 건의 `authorizedAmountUsd` (예약당 활성 가승인은 최대 1건).
- `transferredFrom` / `transferredTo`: 지점 이동 연결 예약 요약 `{ "id", "reservationCode", "branchId", "branchNameKo" }` (새 예약은 `transferredFrom`, 이동된 원래 예약은 `transferredTo`, 해당 없으면 `null`). 콘솔은 "이전 예약 WBJ-… / 이동된 예약 WBJ-…" 링크로 표시한다.
- `depositExpiresAt`: 단일 활성 `AUTHORIZED` 결제 건의 만료 시각 (`expires_at`, 활성 가승인이 없으면 `null`).
- `depositDueAt` (v1.3.0): 결제 대기(`DEPOSIT_PENDING`) 예약금의 결제 기한(ISO 시각, `reservations.deposit_due_at`). 이 시각까지 미결제면 자동 취소(이관 예약은 결제 안내 메일을 보낸 행만). 그 밖의 상태는 `null`. 목록(6.4절) 항목에도 같은 필드가 있다.
- `payments[].provider`: 예약금을 받은 결제사(`paypal` \| `stripe` \| `legacy_squarespace`). **`ADMIN` 에게만 값을 내려 주고 `MANAGER`·`VIEWER` 에게는 `null`** 이다(직원은 결제사를 구분할 필요가 없고, 정산·결제사 문의는 `ADMIN` 업무). `payments[].status` 에는 `CARD_SAVED`(Stripe 카드 저장, 방문 3일 전 가승인 예정)가 추가됐다. `payments[].cardBrand`·`payments[].cardLast4`: 예약금을 낸 카드의 브랜드(대문자)와 끝 4자리. 모든 역할에 내려 주며, 결제사가 카드 정보를 주지 않은 건(PayPal 지갑 결제, 이 필드 이전의 결제 건)은 `null` 이다.
- `emailLogs[].templateId` / `emailLogs[].systemTemplateCode`: 직원 수동 템플릿 발송은 `templateId`, 자동 발송 메일은 코드 템플릿 코드(`systemTemplateCode`)를 반환하며 나머지는 `null`이다. `emailLogs[].altBranchId`(api 1.8.0): 대체 지점 템플릿(`requiresAltBranch`)으로 보낸 메일이면 그때 고른 지점 ID, 아니면 `null`(지점 이름은 콘솔이 지점 목록에서 찾음). 감사 로그 `EMAIL_SEND_TEMPLATE` 의 `details` 에도 `alt=<지점 ID>` 를 붙인다.
- `emailLogs[].providerMessageId`: Brevo 메시지 ID(바운스 Webhook 매칭 키, 발송 실패 건은 `null`). `emailLogs[].errorMessage` / `telegramLogs[].errorMessage`: 제공사 응답 본문을 포함한 전체 오류(8KB 초과 시 `…[truncated N chars]`로 절단).
- `payments[].refundedAmountUsd`: 승인 완료(`CAPTURED`) 건에 대해 사후 수동 환불(100% 전액 또는 50% 부분 환불)된 금액(USD, 미환불 시 `null`).
- `depositJobs[]`: 이 예약의 예약금 결제 작업(`outbox_jobs` 중 `PAYMENT_VOID` / `PAYMENT_CAPTURE` / `PAYMENT_REFUND`, PayPal·Stripe 공통, **최근 갱신(`updatedAt`)순** — 첫 항목이 현재 결제 작업). 작업 종류는 `paymentJobType`(`PAYMENT_VOID` / `PAYMENT_CAPTURE` / `PAYMENT_REFUND`, api 1.4.0)이다(옛 이름 필드 `jobType` 은 api 1.4.1 에서 제거, [data-model.md](../architecture/data-model.md) 10절). `status`는 `PENDING`(대기·재시도 대기, `nextAttemptAt`에 다음 시도) / `RUNNING` / `DONE` / `DEAD`(재시도 한도 초과·영구 오류), `attempts`는 시도 횟수, `lastError`는 마지막 오류(8KB 상한, 성공 시 `null`), `updatedAt`은 마지막 시도(실패) 시각. 콘솔은 첫 항목이 `DEAD`이면 예약금 영역에 실패(작업 종류·시각·오류)와 다시 누를 원래 버튼을 안내하고(6.9절), `PENDING`/`RUNNING` 작업이 있으면 `재시도 중`(다음 시도 시각·오류)을 표시하며 결제 버튼을 막는다. `DEAD` 작업을 원래 버튼으로 다시 실행하면 같은 행이 `PENDING`으로 돌아가므로 지난 실패는 남지 않는다. 메일·텔레그램 작업은 포함하지 않는다.
- `payments[].refundId`: PayPal 환불 ID(`reservation_payments.refund_id`, 미환불 시 `null`).
- `payments[].providerFeeUsd` / `payments[].netAmountUsd`: 결제사 `Capture` 결과에서 추출한 결제 수수료(지점 부담 — PayPal `seller_receivable_breakdown`, Stripe 잔액 거래 `fee`; api 1.4.0 에서 `paypalFeeUsd` 를 이 이름으로 바꿨고 옛 필드는 1.4.1 에서 제거 — [data-model.md](../architecture/data-model.md) 10절) 및 본사 계정 순수령액(`capturedAmountUsd - providerFeeUsd`, 본사→지점 정산 기준액). `Capture` 이전(`AUTHORIZED`·`VOIDED` 등)에는 `null`을 반환한다.
- `payments[].refundedFeeUsd`: 환불 시 PayPal이 돌려준 결제 수수료 누적액(환불 응답·`PAYMENT.CAPTURE.REFUNDED`의 `seller_payable_breakdown.paypal_fee`). 최종 부담 수수료 = `providerFeeUsd - refundedFeeUsd`, 환불 후 정산액 = `netAmountUsd - refundedAmountUsd + refundedFeeUsd`. 미환불 또는 PayPal 미보고 시 `null`.
- `telegramStatus` / `telegramLastSentAt` / `emailBounceStatus`: 6.4절과 동일하게 로그에서 계산한 파생 값. `telegramLogs[]`는 `telegram_logs` 테이블의 타깃별 발송 이력(`targetType`: `BRANCH` / `HQ` / `ALERT` / `DEV` — `ALERT`·`DEV` 경보 로그는 `reservation_id = NULL` 이라 실제로는 나오지 않으며 `telegramStatus` 산출에서도 제외).

### 6.5.1 `POST /admin/reservations` (관리자 수동 예약 생성)
전화·현장 문의, 80인 이상 대형 단체 등 온라인 접수가 불가능한 예약을 콘솔에서 직접 입력한다([reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 5.3.1절).
- **권한:** `MANAGER` 이상, `branchId`는 호출자 권한 지점이어야 한다(`403 FORBIDDEN_BRANCH`). 요청 헤더 `Idempotency-Key`(1.5절)를 적용해 더블클릭 중복 생성을 막는다.
- **검증:** 과거 일시 불가. 고객용 6시간 마감·예약 가능 기간(`maxAdvanceDays`) 제한은 적용하지 않는다. 슬롯 정원·지점 `maxPax` 초과 시 `409 SLOT_FULL` / `400 MAX_PAX_EXCEEDED`이며, `allowOverbooking: true` + `reason`이 있으면 허용(최대 100인).
- **결과:** `status = "CONFIRMED"`, `createdByAdminId` 기록, 확정 메일(관리 링크 포함)·텔레그램 알림 outbox 등록. 예약금 비대상은 `depositStatus = "NA"`.
- **예약금 대상 인원 예약금 (v1.3.0 9인 이상, 대표 결정 2026.12.18 — 2026.12.26 부터 구간표 기준):** `depositStatus = "DEPOSIT_PENDING"`, `depositAmountUsd = calcDepositUsd(pax)`(온라인과 같은 구간), `depositDueAt` = 생성 시각 + 1시간(방문일 무관, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절), 미결제면 기한 후 5분 안에 자동 취소, 리마인더 없음. 확정 메일과 함께 `DEPOSIT_REQUESTED`(예약금 결제 요청) 메일 1통(이메일이 없으면 대신 지점·본사 텔레그램 `⚠️ 예약금 미결제` — 직원이 결제 링크 전달). 방문까지 2시간이 안 남았으면 `422 DEPOSIT_REQUEST_TOO_LATE`(한국어 메시지). `PATCH`(6.6절)로 예약금 비대상 → 대상이 되면(수정 전 `NA`, 현재 구간표 기준) 수정 시각 + 1시간으로 같게 처리하고 2시간 제한도 같다(이미 시작·지난 방문의 인원 정정은 예약금 없이 허용). 결제 대기 중 인원 변경은 새 인원의 현재 구간 금액으로 다시 판단하고(늘리면 더 클 때만 올리고 줄이면 더 작을 때만 내림, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절, 기한 그대로), 올라가면 `pax`·`depositAmountUsd` 는 그대로 두고 `pendingPaxChange`(새 인원·금액, `expiresAt` = 원래 `depositDueAt`)로 요청을 열어 결제 후 반영한다(3.4.1절, 예약금 변경 안내 메일 `DEPOSIT_AMOUNT_CHANGED` 1통(그 수정의 예약 변경 메일 대신)·2시간 제한, 미결제면 예약 자동 취소), 예약금 비대상이 되면 `NA`(금액 0, `depositDueAt = null`, 자동 취소 없음). 템플릿이 꺼져 있으면 메일 대신 직원 연락 텔레그램.

**Request**
```json
{
  "branchId": "11111111-1111-4111-8111-111111111105",
  "reservedDate": "2026-12-28",
  "slotTime": "18:00",
  "pax": 85,
  "guestName": "ABC Travel Group",
  "guestEmail": "ops@abctravel.example",
  "guestPhone": "+81312345678",
  "internalNotes": "전화 접수 — 2층 전체 사용",
  "allowOverbooking": true,
  "reason": "80인 이상 대형 단체 전화 예약"
}
```
- **Response `201 Created`:** `GET /admin/reservations/:id`와 동일 구조.
- **고객당 활성 예약 1건:** 동일 고객(정규화 이메일 또는 E.164 전화번호)의 방문 예정 활성 예약(`CONFIRMED` + `reserved_at > NOW()` 또는 미만료 `PENDING_PAYMENT`)이 있으면 `409 ACTIVE_RESERVATION_EXISTS` (고객 생성과 같은 고객 잠금 안에서 검사, 결제 대기 건은 만료시키지 않음).
- **주요 에러:** `400 VALIDATION_ERROR`, `400 MAX_PAX_EXCEEDED`, `403 FORBIDDEN_BRANCH`, `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `409 ACTIVE_RESERVATION_EXISTS`, `422 DEPOSIT_REQUEST_TOO_LATE`

### 6.6 `PATCH /admin/reservations/:id`
예약 날짜(`reservedDate`)·시간(`slotTime`)·인원(`pax`)·고객명(`guestName`)·전화번호(`guestPhone`, E.164)·내부 메모(`internalNotes`)·비공개 메모(`privateNotes`)를 부분 수정한다. 변경 필드 diff는 `activity_logs.changes_json`에 자동 기록된다.
- **지점(`branchId`) 변경 불가:** 지점 변경은 필드 수정이 아니라 6.6.1절 지점 이동(`POST /admin/reservations/:id/transfer`)으로만 처리한다. 요청 본문에 `branchId`가 포함되면 `400 VALIDATION_ERROR`를 반환한다.
- **고객 원문 요청사항(`notes`) 수정 불가:** `notes`는 고객이 직접 입력한 원문 보존을 위해 읽기 전용이며, 요청 본문에 `notes`가 포함되면 `400 VALIDATION_ERROR`를 반환한다. (매장 추가 전달사항은 `internalNotes`에 기록한다.)
- **낙관적 락(`version`):** 요청 본문에 현재 `version`(정수)이 필수이며, DB의 최신 `version`과 불일치하면 **`409 VERSION_CONFLICT`** 를 반환한다. 성공 시 `version`이 `+1` 증가한다.
- **일시 변경 검증:** 변경 전/후 슬롯 키를 정렬 순서로 `pg_advisory_xact_lock` 획득한다. `depositStatus === "AUTHORIZED"` 예약의 새 방문일이 `newReservedDate + 2일 > depositExpiresAt`(단일 활성 가승인 만료 범위 초과)이면 관리자는 고객 카드를 새로 승인받을 수 없으므로 **`409 REAUTHORIZATION_REQUIRED`** 를 반환한다. 콘솔은 "고객이 관리 링크에서 직접 날짜를 변경(카드 재승인)하도록 안내하세요"를 표시한다.
- **정원 초과 (`allowOverbooking`):** 새 일시·인원이 슬롯 정원 또는 지점 `maxPax`를 넘으면 기본적으로 `409 SLOT_FULL` / `400 MAX_PAX_EXCEEDED`로 막는다. 관리자 생성(6.5.1절)·지점 이동(6.6.1절)과 같이 `allowOverbooking: true` + `reason`(필수, 감사 로그 기록)이 있으면 허용하며, 이 경우에도 최대 100인이다.
- **인원 변경 및 예약금 규칙:** 인원 축소 시 예약금 감액·자동 `Void` 없이 원래 가승인을 그대로 유지한다(규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절). 현재 구간 금액이 더 큰 증원은 고객에게 관리 링크(`/r/:token`)를 통한 고객 증원 재가승인(교체, 새 전체 예약금액)을 안내한다.
- **이메일 변경:** 고객 이메일 수정 및 재발송은 전용 엔드포인트 `POST /admin/reservations/:id/email/correct-and-resend`를 사용한다.
- **고객당 방문 예정 예약 1건:** 방문 예정 `CONFIRMED` 예약의 전화번호를 바꾸거나 지난 방문을 미래로 옮기면, 고객 잠금(이메일·전화) 안에서 같은 고객의 다른 방문 예정 활성 예약(결제 대기 포함)을 검사해 있으면 `409 ACTIVE_RESERVATION_EXISTS` 를 반환한다.
- **주요 에러:** `400 VALIDATION_ERROR` (`allowOverbooking: true`인데 `reason` 누락 포함), `400 MAX_PAX_EXCEEDED` (`allowOverbooking` 없이 `maxPax` 초과 또는 100인 초과), `403 FORBIDDEN_BRANCH`, `409 VERSION_CONFLICT`, `409 REAUTHORIZATION_REQUIRED`, `409 SLOT_FULL` (`allowOverbooking` 없이 슬롯 정원 초과) · `409 ACTIVE_RESERVATION_EXISTS`, `422 DEPOSIT_REQUEST_TOO_LATE` (방문 2시간 전부터 예약금 비대상→대상 변경, v1.3.0)

**Request**
```json
{
  "version": 1,
  "reservedDate": "2026-12-25",
  "slotTime": "19:00",
  "pax": 10,
  "guestName": "Jane Doe",
  "guestPhone": "+14155550199",
  "internalNotes": "VIP 소개 — 안쪽 룸 배정",
  "privateNotes": "본사 확인 완료",
  "allowOverbooking": false,
  "reason": null
}
```
- `allowOverbooking` (선택, boolean, 기본 `false`), `reason` (`allowOverbooking: true`일 때 필수)

### 6.6.1 `POST /admin/reservations/:id/transfer` (관리자 지점 이동)
지점 변경을 **원래 예약 취소 + 대상 지점 새 예약 생성** 으로 처리한다([reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 5.3.2절). 고객은 지점을 직접 바꿀 수 없다. 기본은 취소 후 재예약이며, 지금 취소하면 위약금이 발생하는 경우에만 이메일 문의를 받아 직원이 이 API로 처리한다.
- **권한:** `ADMIN`(전 지점), `MANAGER`는 원래 지점과 `targetBranchId` **모두** 권한 보유 시만(`403 FORBIDDEN_BRANCH`). 요청 헤더 `Idempotency-Key`(1.5절) **필수**.
- **대상·검증:** `CONFIRMED` 예약만(그 외 `409 CONFLICT`), `targetBranchId`는 원래 지점과 달라야 한다(`400 VALIDATION_ERROR`). `reservedDate`·`slotTime`·`pax` 생략 시 원래 값을 사용한다. 고객용 마감(6시간/30분)·예약 가능 기간(`maxAdvanceDays`) 제한은 적용하지 않으며 과거 일시는 불가. 대상 슬롯 정원·지점 `maxPax` 초과 시 `409 SLOT_FULL` / `400 MAX_PAX_EXCEEDED`(`allowOverbooking: true` + 사유 시 허용, 최대 100인). 예약금(`AUTHORIZED`) 예약은 `newReservedDate + 2일 > depositExpiresAt`이면 `409 REAUTHORIZATION_REQUIRED`.
- **처리 (단일 트랜잭션, 원래·새 슬롯 키 정렬 2-락):**
  1. 원래 예약 → `status = "CANCELLED"`, `cancelReason = "BRANCH_TRANSFER"` (위약금 없음, PayPal 호출 없음)
  2. 대상 지점에 새 예약 생성 — 새 `reservationCode`, `CONFIRMED`, `createdByAdminId` = 행위자, 고객 정보·`notes`·`internalNotes`·`privateNotes`·약관 동의 필드 복사, `manage_token_version = 1`(새 관리 링크)
  3. `transferredFrom` / `transferredTo` 양방향 연결
  4. 활성 `AUTHORIZED` 결제 건이 있으면 그 결제 행을 새 예약으로 재연결(가승인 유지) — 새 예약 `depositStatus = "AUTHORIZED"`, 원래 예약 `depositStatus = "TRANSFERRED"`. 과거 `VOIDED`/`EXPIRED` 결제 이력은 원래 예약에 남는다. 결제 대기(`DEPOSIT_PENDING`)·가승인 실패(`AUTH_FAILED`, 거절된 결제 행도 이동하고 재시도 중단 건이 아니면 `DEPOSIT_AUTH_FAILED` 메일 재발송) 예약은 상태·예약금 금액·결제 기한(`depositDueAt`)을 새 예약으로 이어받고, 새 관리 링크로 `DEPOSIT_REQUESTED` 결제 안내 메일을 다시 보낸다(이메일이 없거나 이관 예약의 기한이 이미 지났으면 지점·본사 `⚠️ 예약금 미결제` 텔레그램, v1.3.0). 연결된 레거시 결제(`legacy_reservation_payments`)도 새 예약과 대상 지점으로 옮긴다(api 1.15.0).
- **고객당 활성 예약 1건 제한:** 적용하지 않는다(관리자 경로, 원래 예약이 같은 트랜잭션에서 취소됨).
- **부수 효과:** 감사 로그 `RESERVATION_TRANSFER`(두 예약 모두), SSE `RESERVATION_CHANGED` 2건(`CANCELLED`/`CREATED`), 텔레그램(원래 지점 `예약 취소`, 대상 지점 `신규 예약`, 본사 예약 채널 `지점 이동` 1건), 예약 알림 피드·웹 푸시는 지점 채널과 같게 원래 예약 `취소`·새 예약 `신규`(api 1.6.3), 고객 메일 `BOOKING_TRANSFERRED` 1통(새 예약번호 + 새 관리 링크; `BOOKING_CANCELLED`/`BOOKING_CONFIRMED`는 별도 발송하지 않음).

**Request**
```json
{
  "version": 3,
  "targetBranchId": "11111111-1111-4111-8111-111111111106",
  "reservedDate": "2026-12-24",
  "slotTime": "19:00",
  "pax": 22,
  "allowOverbooking": false,
  "reason": "고객 이메일 요청 — 시청점으로 이동"
}
```
- `targetBranchId` (필수), `reason` (필수, 5자 이상, 감사 로그 기록), `version` (필수, 원래 예약의 낙관적 락 버전), `reservedDate`·`slotTime`·`pax`·`allowOverbooking` (선택)
- **Response `201 Created`:** 새 예약의 `GET /admin/reservations/:id`와 동일 구조(`transferredFrom`에 원래 예약 요약 포함).
- **주요 에러:** `400 VALIDATION_ERROR`, `400 MAX_PAX_EXCEEDED`, `403 FORBIDDEN_BRANCH`, `409 CONFLICT`, `409 VERSION_CONFLICT`, `409 SLOT_FULL`, `409 BRANCH_CLOSED`, `409 REAUTHORIZATION_REQUIRED`, `409 IDEMPOTENCY_MISMATCH`, `409 IDEMPOTENCY_IN_PROGRESS`

### 6.6.2 `DELETE /admin/reservations/:id/transfer-request` (지점 변경 문의 해제, api 1.7.0)
지점 변경 문의 메일(6.12절 `requiresAltBranch` 템플릿)에 고객이 "지금 지점 유지"로 답했거나 문의를 접을 때 `transferRequestedAt` 을 지운다. 고객이 이동에 동의하면 이 API 대신 6.6.1절 지점 이동을 쓴다(원래 예약 표시는 자동 해제, 새 예약은 표시 없이 생성).
- **권한:** `MANAGER` 이상, 예약 지점 권한(`403 FORBIDDEN_BRANCH`), `VIEWER` `403`. 콘솔 `Origin` 검사 대상. 본문·`version`·`Idempotency-Key` 없음 — `version` 을 올리지 않으므로 열린 수정 화면이 `VERSION_CONFLICT` 를 받지 않는다.
- **처리:** 표시가 있으면 `NULL` + 감사 로그 `RESERVATION_TRANSFER_REQUEST_CLEAR`(`changes_json.transferRequestedAt` before/after, 예약 알림 피드에는 안 나옴) + SSE `RESERVATION_CHANGED`(`UPDATED`). 이미 없으면 아무것도 바꾸지 않고 같은 응답(멱등). 고객 메일·텔레그램 없음.
- **Response `200 OK`:** `GET /admin/reservations/:id` 와 같은 구조(`transferRequestedAt: null`). 오류: `404 NOT_FOUND`(없는 ID·`PENDING_PAYMENT`·`EXPIRED`), `403 FORBIDDEN`/`FORBIDDEN_BRANCH`.

### 6.7 `PATCH /admin/reservations/:id/status`
예약 상태를 변경한다. **정상 방문은 별도 방문 마킹(`VISITED`) 없이 `CONFIRMED` 상태를 유지** 하며, 매장 직원은 **방문일 기준 2일 이내(방문 당일 D+0 ~ D+1)** 에 노쇼가 발생한 경우에만 `NO_SHOW`로 수동 마킹한다. 방문일 D+1 23:59 KST까지 노쇼 미처리된 `CONFIRMED` + `AUTHORIZED` 예약은 매시간(방문일 +2일 `00:00 KST` 이후 대상) 자동 릴리즈 배치(`auto-void-visited-deposits`)가 정상 방문으로 판단해 자동 `Void` 처리하며, 고객이 현장 즉시 해제를 요청하는 경우 `POST /admin/reservations/:id/deposit/void`를 수동 호출할 수 있다.
- **취소·노쇼 예약금 처리는 이 엔드포인트의 `depositAction`으로만 수행** 한다(상태 변경과 단일 활성 결제 건 처리를 한 번에 묶음). 별도 승인 엔드포인트는 없으며, `/deposit/void`는 정상 방문 해제(상태 `CONFIRMED` 유지) 전용이다. `NO_SHOW`는 항상 `CAPTURE_100`이다(다른 값 지정 시 `400 VALIDATION_ERROR`). 예약금이 이미 `VOIDED`·`CAPTURED` 등으로 정리된 예약에 `depositAction`을 지정하면 `409 CONFLICT`(`details.reason: "INVALID_DEPOSIT_STATE"`).
- **관리자 취소 시 위약금 예외 선택 규칙 (`status = "CANCELLED"` + `depositStatus === "AUTHORIZED"`):**
  - 기본 선택값은 현재 KST D-Day 4단계 정책대로 자동 제안된다 (`D-3+`: `VOID`, `D-2`: `CAPTURE_50`, `D-1`·당일: `CAPTURE_100`).
  - **`MANAGER` 이상 (`ADMIN` 및 할당 지점 `MANAGER`)** 은 0~2일 전(`daysUntilVisit <= 2`) 구간에서도 예외 사유(`reason`) 입력 후 선택사항에 따라 **전액 해제(`VOID`, 청구 없음)**, **50% 승인(`CAPTURE_50`, 나머지 50% 해제)**, 또는 **100% 승인(`CAPTURE_100`)** 를 선택할 수 있으며 감사 로그에 기록된다.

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
- `status`: `CONFIRMED` | `NO_SHOW` | `CANCELLED` (`CONFIRMED`는 `NO_SHOW` 또는 `CANCELLED`에서의 복구)
- `depositAction` (대상 예약의 **단일 활성 `AUTHORIZED` 결제 건** 에 실행, `CANCELLED`·`NO_SHOW` 전환 시 생략하면 D-Day 정책 기본값 적용, 예약금 없는 예약은 무시):
  - `VOID`: 활성 가승인 전액 해제 (`penaltyRate = 0`, D-3 이전 취소 또는 D-2~당일 관리자 예외 면제)
  - `CAPTURE_50`: `authorizedAmountUsd × 50%` 부분 승인 (`final_capture: true`, 잔여 50% 자동 해제, `penaltyRate = 50`, `captureReason = "LATE_CANCEL_50"` 또는 `"ADMIN_MANUAL"`)
  - `CAPTURE_100`: `authorizedAmountUsd × 100%` 가승인액 전액 승인 (`final_capture: true`, `penaltyRate = 100`, `captureReason = "LATE_CANCEL_100"`, `"NO_SHOW"` 또는 `"ADMIN_MANUAL"`)
  - `captureReason = "ADMIN_MANUAL"`은 관리자가 취소 시 D-Day 기본값과 다른 50%/100%를 예외 선택한 경우에만 기록한다. 임의 금액(`amountUsd`) 승인은 지원하지 않는다.
- `reason`: `CANCELLED` 시 위약금 구간(`daysUntilVisit <= 2`)에서 `depositAction`을 지정하거나 `NO_SHOW`·`CANCELLED`→`CONFIRMED` 복구 시 필수 입력 (감사 로그 기록, 복구 시 누락하면 `400 VALIDATION_ERROR`)
- **복구 권한:** `NO_SHOW`→`CONFIRMED`(노쇼 복구)와 `CANCELLED`→`CONFIRMED`(취소 복구)는 `ADMIN` 전용이며 그 외 역할은 `403 FORBIDDEN`.
- **취소 복구 (`CANCELLED`→`CONFIRMED`) 규칙:**
  - 지점 이동으로 취소된 예약은 복구할 수 없다(`409 CONFLICT`, `details.reason: "TRANSFERRED"`).
  - 신규 관리자 예약과 같이 슬롯을 재검증한다 — 지난 슬롯 `400 VALIDATION_ERROR`, 휴무일 `409 BRANCH_CLOSED`, 영업시간 외·브레이크타임·정원 초과 `409 SLOT_FULL`(오버부킹 옵션 없음).
  - 고객당 방문 예정 예약 1건: 취소 후 같은 고객(이메일 또는 전화번호)이 다시 예약했으면 `409 ACTIVE_RESERVATION_EXISTS` 로 막는다(결제 대기 건 포함).
  - `cancelled_at`·`cancel_reason`을 비운다. 취소 시 이미 해제·승인된 예약금은 다시 가승인하지 않는다.
  - 활동 로그 `RESERVATION_STATUS_CHANGE`(상태 before/after)를 남긴다.
- **상태 변경별 알림** (같은 트랜잭션에서 outbox 적재 후 즉시 발송):

  | 변경 | 고객 메일 | 직원 텔레그램 (`BRANCH`+`HQ`) |
  |---|---|---|
  | 취소 (`CANCELLED`) | `BOOKING_CANCELLED` (예약금 결과 없음) + 예약금 처리 성공 후 `DEPOSIT_VOIDED`(`VOID`) / `DEPOSIT_CAPTURED`(`CAPTURE_*`) | `예약 취소` (+ 처리 성공 후 `예약 취소 / 예약금 …`) |
  | 노쇼 (`NO_SHOW`) | 없음 (예약금이 있으면 승인 성공 후 `DEPOSIT_CAPTURED`) | `노쇼` (+ 매입 성공 후 `노쇼 / 가승인 100% 매입`) |
  | 노쇼 복구 (`NO_SHOW`→`CONFIRMED`) | 없음 | 없음 |
  | 취소 복구 (`CANCELLED`→`CONFIRMED`) | `BOOKING_CONFIRMED` | `취소 복구` (eventType `BOOKING_RESTORED`) |
- **노쇼 마킹 가능 구간 (서버 강제):** `status = "NO_SHOW"`는 `reserved_at + 10분 <= NOW()`이고 `today_kst <= reserved_date + 1일`(방문일 D+1 23:59 KST까지)일 때만 허용하며, 그 외에는 `409 NO_SHOW_WINDOW_INVALID`를 반환한다.
- **승인 경로 및 정산:** 모든 `Capture` 금액은 **사용 중인 결제사(PayPal·Stripe)로 매입** 되며(PayPal `POST /v2/payments/authorizations/{authorizationId}/capture`, `final_capture: true`, `PayPal-Request-Id: capture:{paymentId}`), 성공 시 `seller_receivable_breakdown`에서 추출한 `payment.provider_fee`, `payment.net_amount`와 함께 `payment.status = "CAPTURED"`, `payment.captured_amount`, `payment.penalty_rate`, `payment.capture_reason`을 기록하고 `reservation.depositStatus = "CAPTURED"`로 확정한다. 본사는 수수료를 제외한 순수령액 기준으로 각 지점에 정산한다. 인원 축소 여부와 무관하게 활성 가승인액 기준으로 승인한다.
- **예약금 처리:** 상태 변경과 outbox 작업(`PAYMENT_VOID`/`PAYMENT_CAPTURE`)을 한 트랜잭션으로 커밋한 뒤 PayPal 호출을 실행하므로, 응답은 상태 변경 결과(예약 상세)이며, 예약금 처리(`VOID`/`CAPTURE_*`)가 실행된 경우에만 `depositProcessing: "COMPLETED" | "RETRYING"`를 포함한다(6.9절).
- **주요 에러:** `400 VALIDATION_ERROR`, `403 FORBIDDEN`, `409 VERSION_CONFLICT`, `409 NO_SHOW_WINDOW_INVALID`, `409 CONFLICT`, `409 BRANCH_CLOSED`, `409 SLOT_FULL`

### 6.8 `POST /admin/reservations/:id/read`
현재 로그인한 관리자(`admin_users.id`)의 개인 예약 읽음 상태를 `reservation_reads` 테이블에 멱등(upsert) 기록한다. 이미 읽은 예약이어도 `read_at` 을 지금(DB `NOW()`, `activity_logs.created_at` 과 같은 시계)으로 옮긴다 — 헤더 예약 알림(6.2절)은 `read_at` 이후 이벤트를 읽지 않음으로 보므로, 다시 열면 그 사이 생긴 알림도 읽음이 된다(v0.18.0, 이전에는 첫 `read_at` 유지). 콘솔은 상세 시트를 열 때마다, 열어 둔 동안 예약이 바뀔 때마다(`version` 변경) 호출한다.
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

#### `POST /admin/reservations/read-all` (전체 읽음)
현재 로그인한 관리자가 볼 수 있는 예약을 모두 그 관리자 본인의 읽음으로 기록한다(이미 읽은 건은 `read_at` 을 `NOW()` 로 갱신, 없는 건은 `INSERT … ON CONFLICT DO NOTHING` — 헤더 예약 알림도 모두 읽음이 된다, v0.18.0).
- **범위:** 목록(6.1절)과 같은 지점 범위 — 쿼리 `branchIds`(CSV, 선택)를 주면 그 지점만, 없으면 본인에게 할당된 모든 지점(`ADMIN` 은 전 지점). 권한 밖 지점을 넣으면 `403 FORBIDDEN_BRANCH`. 상태는 직원 화면에 보이는 `CONFIRMED`·`NO_SHOW`·`CANCELLED` 만(`PENDING_PAYMENT`·`EXPIRED` 제외). 날짜·검색·상태·예약금 등 다른 목록 필터는 적용하지 않는다(모두 적용하려면 목록 쿼리 전체를 다시 만들어야 해서, 지점 범위의 안 읽은 예약 전체로 정함).
- **권한·개인별 독립:** `VIEWER` 이상(6.8절과 같은 2.3 예외). 다른 관리자의 읽음 상태는 바꾸지 않으며, `activity_logs` 감사 대상이 아니다. 로그에 고객 정보를 남기지 않는다.

**Response `200 OK`** — `markedCount` 는 이번 요청으로 새로 읽음 처리된 건수(이미 모두 읽었으면 `0`).
```json
{ "data": { "markedCount": 12 } }
```

### 6.9 예약금 처리 API (`.../deposit/void`, `.../capture`, `.../refund`, `.../legacy-refunded`, `.../legacy-paid`)

네 엔드포인트 모두 요청 헤더 `Idempotency-Key`(UUID, 1.5절 규약)를 적용한다. 대상 결제 건(예약당 활성 가승인은 최대 1건)에 대한 outbox 작업(`PAYMENT_VOID`/`PAYMENT_CAPTURE`/`PAYMENT_REFUND`)을 **기록·커밋한 뒤 즉시 실행** 한다. 작업 이름은 `PAYPAL_*` 이지만 PayPal·Stripe 공통이다(결제 건 id 로 제공사를 고르는 라우터가 Stripe id(`pi_`·`ch_`)는 Stripe 로 보낸다). 취소·노쇼 승인(`Capture`)은 6.7절 `depositAction`으로 처리하고, `deposit/capture` 는 그 노쇼 승인 작업이 실패(`DEAD`)했을 때 다시 누르는 용도로만 쓴다.

- **실패한 작업은 원래 버튼으로 다시 처리:** 작업이 `DEAD`(재시도 한도 초과·영구 오류)가 되면 결제 건은 그대로(`AUTHORIZED`, 환불이면 `CAPTURED`) 남는다(해제·승인·환불 경로는 중간 상태(`VOID_PENDING` 등)를 쓰지 않으므로 되돌릴 상태가 없다). 직원은 같은 결제 버튼(`void`·`capture`·`refund`)을 다시 누르고, 서버는 같은 `request_key` 의 `DEAD` 작업을 `PENDING`(시도 횟수 0, 오류 비움)으로 되살려 새 요청 내용으로 즉시 실행한다. 이때 제공사 멱등 키는 새로 만든다(`{request_key}:{새 id}`, 작업 `payload_json.providerRequestId`) — Stripe 는 같은 `Idempotency-Key` 의 오류 응답을 24시간 그대로 돌려주기 때문이다. 대신 재실행 첫 시도도 재시도처럼 제공사 상태를 먼저 조회해 이미 처리된 건은 DB 만 맞춘다(6.4절 Split-brain 보정). 별도 재시도 엔드포인트는 없다(`deposit/retry` 삭제).
- **처리 중에는 다른 결제 작업 거절:** 같은 결제 건의 예약금(`PAYMENT_*`) 작업이 `PENDING`/`RUNNING` 이면 `void`·`capture`·`refund` 모두 **`409 DEPOSIT_JOB_IN_PROGRESS`** (`details.jobType`, api 1.4.0 부터 `PAYMENT_*` 이름)를 반환한다(해제와 승인이 동시에 나가지 않게).

- **`POST /admin/reservations/:id/deposit/void` (`MANAGER` 이상):**
  - 정상 방문 시 현장 즉시 해제 요청(`CONFIRMED` 상태 유지 — 예약금 비대상으로 축소된 예약이라도 `depositStatus === "AUTHORIZED"`이면 동일하게 해제 대상) 시 해당 예약의 **단일 활성 `AUTHORIZED` 결제 건** 에 대해 PayPal `POST /v2/payments/authorizations/{authorizationId}/void`(Stripe 는 `POST /v1/payment_intents/{id}/cancel`) 호출 (`PayPal-Request-Id`·Stripe `Idempotency-Key`: `void:{paymentId}`).
  - **허용 예약 상태:** `CONFIRMED`·`CANCELLED`·`NO_SHOW`(직원 화면에 보이는 모든 상태). `CANCELLED`·`NO_SHOW` 는 취소·노쇼 때의 해제·승인 작업이 `DEAD` 가 되어 홀드가 남은 경우다(노쇼에서 위약금 대신 해제를 고를 수도 있다). 그 밖의 상태(`PENDING_PAYMENT`·`EXPIRED`)는 `404 NOT_FOUND`. 레거시(`legacy_squarespace`) 결제 건은 `AUTHORIZED` 가 없으므로 해당 없음(`409 CONFLICT`). (수동 해제하지 않은 정상 방문 예약은 방문일 +2일 `00:00 KST` 이후 매시간 실행되는 자동 릴리즈 배치가 동일하게 자동 `Void` 처리한다.)
  - 성공 시 `payment.status = "VOIDED"`, `payment.penalty_rate = 0`, `reservation.depositStatus = "VOIDED"` 기록(예약 상태는 바꾸지 않음). 취소 시 해제는 6.7절 `depositAction: "VOID"`를 사용한다. (실제 승인 없음, 수수료 0원, 카드사 실제 해제 3~7영업일 소요 가능)
- **`POST /admin/reservations/:id/deposit/capture` (`MANAGER` 이상):**
  - `NO_SHOW` 예약의 단일 활성 `AUTHORIZED` 결제 건을 노쇼 규칙 그대로(100%, `captureReason = "NO_SHOW"`) 승인한다. 노쇼 확정(6.7절) 때의 승인 작업이 `DEAD` 가 된 뒤 다시 누르는 용도이며, 예약 상태는 바꾸지 않는다. 감사 로그 `PAYMENT_CAPTURE`.
  - **Request 본문 (선택):** `{ "reason"?: "…" }` (최대 500자, 감사 로그 `details`).
  - **Response `200 OK`:** `{ "data": { "reservationId": "…", "paymentId": "…", "captureAmountUsd": 200, "depositProcessing": "COMPLETED" } }`
  - **오류:** `409 CONFLICT`(`details.reason: "INVALID_STATUS"` — `NO_SHOW` 가 아님 / `ALREADY_PROCESSED` — 이미 `CAPTURED` / `INVALID_DEPOSIT_STATE`), `400 VALIDATION_ERROR`(활성 가승인 없음·`Idempotency-Key` 누락), `409 DEPOSIT_JOB_IN_PROGRESS`, `404 NOT_FOUND`.
  - 늦은 취소 위약금(`CAPTURE_50`/`CAPTURE_100`) 승인 작업이 `DEAD` 가 된 `CANCELLED` 예약은 이 엔드포인트 대상이 아니다(해제(`void`)만 가능 — 위약금을 다시 받으려면 개발 지원 필요).
- **`POST /admin/reservations/:id/deposit/refund` (`MANAGER` 이상 — `ADMIN` 및 할당 지점 `MANAGER`):**
  - 0~2일 전 취소 승인 건·노쇼 승인 건·오조작 승인 건 등 승인 완료(`CAPTURED`) 예약금의 사후 수동 환불을 위해 해당 예약의 `CAPTURED` 결제 건에 대해 PayPal `POST /v2/payments/captures/{capture_id}/refund` (`PayPal-Request-Id: refund:{paymentId}`)를 호출한다. (이중 확인 + `reason` 사유 필수 + 감사 로그 기록 + 지점·통합 예약알림 `예약금 환불` 메시지)
  - **Request 본문:** `{ "refundRate": 50, "reason": "고객 불가항력 사정 확인 — 50% 사후 부분 환불" }`
    - `refundRate` ( **필수, 기본값 없음 — 명시 선택 필수** ): `100` (전체 환불 100%) \| `50` (부분 환불 50%). 누락 또는 허용 외 값이면 `400 VALIDATION_ERROR`를 반환한다.
    - `reason` (필수): 환불 사유 (공백 제거 후 3~500자, 감사 로그 기록).
  - **PayPal 호출 및 상태 갱신:**
    - `refundRate === 100`: `capturedAmountUsd` 전액을 환불하고 `payment.refunded_amount = captured_amount`, `payment.status = "REFUNDED"`, `payment.refunded_at = NOW()`를 기록한 뒤 `reservation.depositStatus = "REFUNDED"`로 확정한다.
    - PayPal 승인·환불 호출은 `Prefer: return=representation`으로 보내 응답에 수수료 내역(`seller_receivable_breakdown`·`seller_payable_breakdown`)을 받고, 환불 시 돌려받은 수수료를 `payment.refunded_fee`에 기록한다.
    - `refundRate === 50`: 호출 시 PayPal 요청 본문에 `amount: { value: (captured_amount * 0.50).toFixed(2), currency_code: "USD" }`를 지정해 50% 부분 환불하고, `payment.refunded_amount = captured_amount * 0.50`, `payment.status = "PARTIALLY_REFUNDED"`, `payment.refunded_at = NOW()`를 기록한 뒤 `reservation.depositStatus = "PARTIALLY_REFUNDED"`로 확정한다.
  - **Response `200 OK` (예: `$200` 승인 건 50% 사후 부분 환불 시):**
    ```json
    {
      "data": {
        "reservationId": "33333333-3333-4333-8333-333333333301",
        "paymentId": "44444444-4444-4444-8444-444444444402",
        "refundAmountUsd": 100,
        "depositProcessing": "COMPLETED"
      }
    }
    ```
  - 갱신된 `depositStatus`·결제 건 상태는 응답에 없으므로 `GET /admin/reservations/:id`를 다시 조회한다.
  - 대상 `CAPTURED` 결제 건이 레거시 이관 건(`provider = 'legacy_squarespace'`)이면 PG 를 호출하지 않고 **`409 LEGACY_REFUND_MANUAL`** 을 반환한다(아래 `legacy-refunded` 사용).
- **`POST /admin/reservations/:id/deposit/legacy-refunded` (`ADMIN` — 슈퍼 관리자 포함, `MANAGER`·`VIEWER` 는 `403 FORBIDDEN`):**
  - 레거시 이관 예약금(`legacy_squarespace`, [data-model.md](../architecture/data-model.md) 8.2절)은 Squarespace 에서 받은 돈이라 시스템이 환불할 수 없다. 직원이 Squarespace 에서 직접 환불한 뒤 이 엔드포인트로 기록만 한다. outbox·PG 호출 없음, 고객 메일·텔레그램 자동 발송 없음(환불 안내 메일은 6.12절 `send-template` 으로 직원이 직접 발송).
  - **Request 본문 (선택):** `{ "reason"?: "Squarespace 환불 완료" }` (최대 500자, 감사 로그 `details`. 없으면 기본 문구). 헤더 `Idempotency-Key` 필수.
  - **처리:** 한 트랜잭션에서 예약 행을 잠그고, 예약 `depositStatus = "CAPTURED"` 이며 `legacy_squarespace` 결제 건이 `CAPTURED` 일 때만 결제 건 `status = "REFUNDED"`, `refunded_amount = captured_amount`, `refunded_at = NOW()`, 예약 `depositStatus = "REFUNDED"` 로 바꾸고 `activity_logs`(`PAYMENT_LEGACY_REFUND`, `target_type = 'PAYMENT'`, `changes_json` = 상태 전·후·금액)를 남긴다.
  - **Response `200 OK`** (`deposit/refund` 와 같은 모양, 항상 `COMPLETED`): `{ "data": { "reservationId": "…", "paymentId": "…", "refundAmountUsd": 120, "depositProcessing": "COMPLETED" } }`
  - **오류:** `409 LEGACY_REFUND_NOT_ALLOWED`(`CAPTURED` 레거시 결제 건이 없음 — 이미 환불했거나 PG 결제 건·`VOIDED` 등, `details.depositStatus`), `404 NOT_FOUND`, `400 VALIDATION_ERROR`(`Idempotency-Key` 누락), `403 FORBIDDEN`.
- **`POST /admin/reservations/:id/deposit/legacy-paid` (`ADMIN` — 슈퍼 관리자 포함, `MANAGER`·`VIEWER` 는 `403 FORBIDDEN`, v0.20.0):**
  - 이관 예약의 결제 대기(`DEPOSIT_PENDING` + `privateNotes` 이관 표시 `[이관] 레거시 예약`, [data-model.md](../architecture/data-model.md) 8.2절) 고객이 새 사이트 대신 이전 Squarespace 결제 링크로 예약금을 낸 경우 기록만 한다. PG 호출·고객 메일·텔레그램 없음(`legacy-refunded` 와 같음).
  - **Request 본문:** `{ "amountUsd": 200 }` (받은 금액, `0` 초과 `10000` 이하, 소수 둘째 자리로 반올림 — 콘솔 기본값은 예약 `depositAmountUsd`). 헤더 `Idempotency-Key` 필수.
  - **처리:** 한 트랜잭션에서 예약 행을 잠그고(`FOR UPDATE`), 예약 `CONFIRMED`·`depositStatus = "DEPOSIT_PENDING"`·이관 표시 있음(v1.3.0)이며 새 사이트 결제 진행·가승인(미만료 `CREATED`, `AUTHORIZED`, `CARD_SAVED` 결제 건)이 없을 때만 이관과 같은 모양의 `legacy_squarespace` `CAPTURED` 결제 건(`authorized_amount = captured_amount = amountUsd`, `captured_at = NOW()`)을 넣고 예약 `depositStatus = "CAPTURED"`(콘솔 `환불 필요`), `deposit_amount = amountUsd`, `version + 1`. 아직 나가지 않은 결제 링크·리마인더 메일 outbox 작업(`legacy-deposit-pending:<id>`, `legacy-deposit-reminder:<id>:<방문일>`)은 발송 없이 `DONE` 으로 닫는다. `activity_logs`(`PAYMENT_LEGACY_PAID`, `target_type = 'PAYMENT'`, `changes_json` = 상태 전·후·금액, 고객 PII 없음). 이후 `send-legacy-deposit-reminders`·`hold-saved-cards` 자동 취소·시스템 알림 `unpaidDeposits` 는 `DEPOSIT_PENDING` 만 보므로 대상에서 빠지고, 환불은 위 `legacy-refunded` 로 기록한다.
  - **Response `200 OK`:** `{ "data": { "reservationId": "…", "paymentId": "…", "capturedAmountUsd": 200, "depositStatus": "CAPTURED" } }`
  - **오류:** `409 LEGACY_PAID_NOT_ALLOWED`(이관 표시가 있는 확정 예약의 `DEPOSIT_PENDING` 이 아님 — 이미 기록·결제·취소, 직원 생성 결제 대기 예약(v1.3.0) 등, `details.status`·`details.depositStatus`), `409 LEGACY_PAID_CHECKOUT_ACTIVE`(새 사이트 결제 진행 중 또는 가승인·저장 카드 있음, `details.paymentId`), `404 NOT_FOUND`, `400 VALIDATION_ERROR`(금액 범위·`Idempotency-Key` 누락), `403 FORBIDDEN`.
- **PayPal 호출 실패 처리 (Outbox 자동 재시도):**
  - 즉시 실행이 실패하면 결제 건을 `AUTHORIZED`(환불 시 `CAPTURED`)로 남겨 `process-outbox`가 백오프 재시도한다. 재시도 중(`PENDING`/`RUNNING`)에는 같은 버튼을 다시 누를 수 없다(`409 DEPOSIT_JOB_IN_PROGRESS`).
  - 재시도 한도(8회)를 넘기거나 4xx 영구 오류로 `DEAD`가 된 작업은 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패` 알림 후 콘솔 예약금 영역에 실패(작업 종류·시각·마지막 오류)로 표시되고, 직원이 원래 버튼(`void`·`capture`·`refund`)을 다시 누르면 위 규칙대로 다시 실행된다.

**재시도 대기 시 `200 OK` 응답 예시 (`depositProcessing: "RETRYING"`)**
```json
{
  "data": {
    "reservationId": "33333333-3333-4333-8333-333333333301",
    "paymentId": "44444444-4444-4444-8444-444444444402",
    "depositProcessing": "RETRYING"
  }
}
```
- 재시도·실패 상태(`status`·`nextAttemptAt`·`lastError`·`updatedAt`)는 `GET /admin/reservations/:id`의 `depositJobs[]`(최근 갱신순)로 확인한다. 첫 항목이 현재 결제 작업이며, 그 `status` 가 `DEAD` 일 때만 실패로 본다(다른 버튼으로 처리가 끝났으면 더 최근 작업이 첫 항목이 된다).
- **멱등성 vs `409 CONFLICT` 구분:**
  - **동일한 `Idempotency-Key` + 동일 payload 재시도:** 네트워크 타임아웃 복구 등 동일 요청 재전송은 **`200 OK`** 와 최초 처리 결과를 멱등하게 반환한다.
  - **동일한 `Idempotency-Key` + 상이한 payload:** **`409 IDEMPOTENCY_MISMATCH`** 를 반환한다.
  - **동일한 `Idempotency-Key` 요청이 아직 처리 중(in-flight):** **`409 IDEMPOTENCY_IN_PROGRESS`** 를 반환한다.
  - **상이한 요청(신규 키)의 상태 충돌:** 대상 결제 건에 같은 처리가 이미 완료되었으면(예: `VOIDED` 건에 `void`, `REFUNDED`/`PARTIALLY_REFUNDED` 건에 `refund`) **`409 CONFLICT`** (`details.reason: "ALREADY_PROCESSED"`), 허용되지 않는 상태 전이면(예: `CAPTURED` 건에 `void`, `VOIDED`/`EXPIRED` 건에 승인) **`409 CONFLICT`** (`details.reason: "INVALID_DEPOSIT_STATE"`)를 반환한다(10절, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 6.2절). 같은 결제 건의 outbox 작업이 이미 대기·재시도 중이면 **`409 DEPOSIT_JOB_IN_PROGRESS`** 를 반환한다.

### 6.10 ~~`POST /admin/reservations/:id/notify/telegram`~~ (v0.10.1 삭제)
텔레그램은 자동 발송만 한다(outbox `TELEGRAM_SEND`, 실패는 `process-outbox` 잡이 재시도). 콘솔의 수동 재발송 버튼과 이 엔드포인트는 v0.10.1 에서 삭제했고 호출하면 `404` 다. 발송 결과는 예약 상세 `telegramLogs[]`·`telegramStatus` 로 확인한다. 이전에 남은 `telegram_logs.event_type = TELEGRAM_RESEND`·`activity_logs.action = TELEGRAM_RESEND` 행은 과거 기록으로만 남는다.

### 6.11 `POST /admin/reservations/:id/email/correct-and-resend`
바운스 또는 도메인 오타(`gmial.com` 등) 이메일을 교정하고 확인 메일을 재발송한다.
- **관리 링크 무효화(토큰 버전 +1):** 기존 잘못된 이메일 주소(타인 수신 가능성)로 발급된 관리 링크를 무효화하기 위해, 이메일 교정 시 **`manage_token_version`을 1 올려** 새 HMAC 관리 링크가 포함된 확인 메일을 발송한다.
- **고객당 방문 예정 예약 1건:** 방문 예정 `CONFIRMED` 예약이면 고객 잠금 안에서 새 이메일(또는 기존 전화번호)로 다른 방문 예정 활성 예약을 검사해 있으면 `409 ACTIVE_RESERVATION_EXISTS` 를 반환하고 아무것도 바꾸지 않는다.
- 이메일 주소 갱신과 `email_logs` 기록을 일관되게 처리한다. 예약에 바운스 상태를 따로 저장하지 않으며, 새 주소에 바운스가 없으면 `emailBounceStatus`는 자동으로 `CORRECTED`로 계산된다(6.4절).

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
고객에게 메일을 수동 발송한다. 요청 본문에 **`templateId`(DB 직원 수동 템플릿) 또는 `systemTemplate: "BOOKING_CONFIRMED"`(확인 메일 재발송 — 코드 템플릿, 현재 관리 링크 포함) 중 정확히 하나** 를 지정한다(둘 다 있거나 둘 다 없으면 `400 VALIDATION_ERROR`). 수동 템플릿의 `requiresAltBranch === true`인 경우 `altBranchId`가 필수다(누락 또는 존재하지 않는 `altBranchId`면 `400 VALIDATION_ERROR`; 비활성(`isActive = false`)·없는 템플릿은 `404 NOT_FOUND`).
- **지점 변경 문의 표시 (api 1.7.0):** `requiresAltBranch === true` 템플릿 발송이 성공하면 `CONFIRMED` 예약의 `transferRequestedAt` 을 발송 시각으로 설정한다(다시 보내면 갱신, `version` 은 그대로, SSE `RESERVATION_CHANGED` `UPDATED`). 다른 상태 예약·일반 템플릿·`systemTemplate` 은 표시하지 않는다. 해제는 6.6.2절·취소·노쇼·지점 이동.
- **치환 변수(`[[...]]`):** `[[customer_name]]`, `[[pax]]`, `[[reservation_date]]`, `[[reservation_time]]`, `[[branch_name_en]]`, `[[branch_address]]`, `[[branch_google_link]]`, `[[deposit_amount]]`, `[[alt_branch_name_en]]`, `[[alt_branch_address]]`, `[[alt_branch_google_link]]`, `[[reservation_code]]`, `[[manage_url]]`, `[[custom_note]]`(요청 `variables.customNote` 값), `[[branch_name_ko]]`, `[[notes]]`, `[[booking_url]]`, `[[deposit_status]]`을 지원한다.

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
- 확인 메일 재발송 예: `{ "systemTemplate": "BOOKING_CONFIRMED" }`

### 6.13 `DELETE /admin/reservations/:id` (예약 삭제, 2026.12.16)
테스트 예약처럼 남길 이유가 없는 예약을 영구 삭제해 목록·캘린더·통계(`GET /admin/analytics` 는 매번 `reservations`·`reservation_payments` 를 직접 집계하므로 캐시 없음)에서 뺀다. 되돌릴 수 없다.
- **권한:** **`ADMIN`** (슈퍼 관리자 포함, 전 지점). `MANAGER`·`VIEWER` 는 `403 FORBIDDEN`. 상태 변경 요청이라 콘솔 `Origin` 검사(CSRF) 대상. `Idempotency-Key` 불필요(두 번째 요청은 `404`).
- **대상:** 직원 노출 상태(`CONFIRMED`·`NO_SHOW`·`CANCELLED`)만. `PENDING_PAYMENT`·`EXPIRED`·없는 ID 는 `404 NOT_FOUND`(결제 진행 중인 임시 점유는 삭제할 수 없음, 미결제 만료 건은 `purge-abandoned-holds` 가 정리).
- **거부 (`409 CONFLICT`, `details.reason`·`details.paymentStatus`):** 한 트랜잭션에서 예약·결제 행을 잠근 뒤 `reservation_payments` 중 하나라도 `AUTHORIZED`·`CARD_SAVED`·`VOID_PENDING`(가승인·저장 카드 남음 → `DEPOSIT_HELD`), `CAPTURED`·`PARTIALLY_REFUNDED`(받은 돈이 남음 → `DEPOSIT_CAPTURED`, 레거시 `legacy_squarespace` `CAPTURED` 는 `LEGACY_REFUND_REQUIRED`), `pending_expires_at` 이 지나지 않은 `CREATED`(고객 결제 진행 중 → `CHECKOUT_IN_PROGRESS`) 면 삭제하지 않는다. 직원이 먼저 예약 취소(가승인 해제)·환불·레거시 환불 완료 처리를 해야 한다. 결제 건의 해제·승인·환불 outbox 작업이 `PENDING`·`RUNNING` 이면 `409 DEPOSIT_JOB_IN_PROGRESS`. 매입했던 신규 결제에 지점과 정산할 금액이 남아 있으면 `SETTLEMENT_PENDING`(api 1.15.0): 수수료를 모르거나, 지금 정산액이 확정·완료된 정산(8.5.2절)에 들어간 금액과 다른 건이다. 확정 뒤 환불하거나 지점을 옮겼으면 `이전 달 조정` 까지 확정해야 삭제할 수 있다. 정산액이 `0` 이면 막지 않는다. `PARTIALLY_REFUNDED` 는 남은 금액을 환불할 API 가 없으므로 실제 매출 기록으로 남는다(삭제 불가).
- **삭제 가능:** 결제 건이 없거나(`NA`·`DEPOSIT_PENDING`) 모두 `VOIDED`·`REFUNDED`(정산할 금액이 없을 때)·`EXPIRED`·`FAILED`·`CAPTURE_DECLINED`·기한 지난 `CREATED` 인 예약.
- **함께 삭제 (한 트랜잭션):** `reservation_payments`(`ON DELETE RESTRICT` 라 명시 삭제), `outbox_jobs`(FK 없음, 대기 중 메일·텔레그램도 보내지 않음), `email_logs`(`SET NULL` 대신 삭제 — 수신 주소 고아 방지), `telegram_logs`·`reservation_reads`(CASCADE). 지점 이동으로 연결된 상대 예약은 남기고 그 연결 컬럼(`transferred_from/to_reservation_id`)만 `NULL`. 연결된 레거시 결제(`legacy_reservation_payments`)는 지우지 않고 지점·방문일·인원을 옮겨 `직접 입력` 상태로 남긴다(정산 금액 유지, 8.5.1절). `webhook_events`·`idempotency_keys` 는 그대로.
- **감사 로그:** 이 예약·결제 건을 대상으로 한 기존 `activity_logs` 는 보관하되 3년 비식별화와 같은 방식으로 고객 PII 를 마스킹한다(대상 요약의 이름, `changes_json` 고객 키, 고객 수행 행의 이메일·이름·IP). 새 행 `RESERVATION_DELETE`(`target_type = 'RESERVATION'`, `target_id` = 예약 ID, `target_summary` = `예약번호 / 날짜 시간 (인원)`, `changes_json` = 예약번호·지점 ID·날짜·시간·인원·상태·예약금 상태·`payments[]`(결제사·종류·상태·통화·금액·주문/가승인/승인/환불 ID·생성 시각 — 결제 증빙, 보안 정책 4.3절)) — 고객 이름·이메일·전화는 남기지 않는다.
- **알림:** 고객 메일·텔레그램 없음(조용히 삭제). SSE `RESERVATION_CHANGED`(`branchId` 만, `reservationId`·`changeType` 없음)로 열린 콘솔이 목록·캘린더를 다시 불러온다. 활동 피드에는 나오지 않는다.
- **Response `204 No Content`.** 오류: `404 NOT_FOUND`, `403 FORBIDDEN`, `409 CONFLICT`(위 `reason`), `409 DEPOSIT_JOB_IN_PROGRESS`.

### 6.14 웹 푸시 (`/admin/push/...`, api 1.5.0)
콘솔을 휴대폰 홈 화면에 추가해 앱처럼 쓸 때, 헤더 알림(시스템 알림 🔔 + 예약 알림)이 새로 생기면 기기로 푸시를 보내고 앱 아이콘 배지 숫자를 맞춘다.
- **켜짐 조건:** 서버 `.env` 에 `VAPID_PUBLIC_KEY`·`VAPID_PRIVATE_KEY`·`VAPID_SUBJECT` 세 값이 모두 있을 때만. 없으면 `GET /admin/push/config` 가 `{ publicKey: null }`, 구독 저장은 `503 PUSH_DISABLED`, 발송 없음. 공개키가 개인키의 짝이 아니면(서로 다른 키 쌍에서 가져온 값 — 모든 푸시 서비스가 `403` 으로 거절) 키가 없을 때처럼 꺼지고 시작 때 오류 로그 `VAPID_PUBLIC_KEY is not the pair of VAPID_PRIVATE_KEY` 를 남긴다(api 1.6.1).
- **`PUT /admin/push/subscription`:** 요청 `{ endpoint, keys: { p256dh, auth } }`(브라우저 `PushSubscription.toJSON()`). `endpoint` 는 `https` 이고 브라우저 푸시 서비스 호스트(`fcm.googleapis.com`·`*.push.apple.com`·`*.push.services.mozilla.com`·`*.notify.windows.com`)만 허용(서버가 그 주소로 요청을 보내므로), 그 밖은 `400 VALIDATION_ERROR`. 같은 `endpoint` 를 다시 저장하면 지금 세션으로 옮기고 `notified_until` 을 지금으로 바꾼다(지난 알림은 보내지 않음). 콘솔은 로그인 후 앱을 열 때마다 다시 저장한다. `204`.
- **`DELETE /admin/push/subscription`:** 요청 `{ endpoint }`. 본인 세션에 묶인 구독만 지운다(없으면 아무것도 안 함). 콘솔은 로그아웃과 "푸시 알림 끄기" 때 부른다. `204`.
- **발송:** SSE 이벤트(`SLOT_CHANGED` 제외)가 오면 1.5초 모아서 한 번, 활성 세션(취소·만료 안 됨, 계정 `APPROVED`)에 묶인 구독마다 그 관리자의 헤더 알림을 6.2절과 같은 규칙으로 계산한다. 구독의 `notified_until` 보다 새 알림(읽지 않은 예약 알림, 숨기지 않은 시스템 알림)이 있으면 가장 새 알림 1건으로 푸시 1개를 보낸다. 본인이 한 변경·이미 연 예약은 읽음이라 보내지 않는다.
  - 내용: `{ title, body, url, count }` — 같은 일의 텔레그램 메시지와 같은 글(api 1.6.2). `title` = 텔레그램 첫 줄 `{이모지} [{지점 짧은 이름}] {제목}`(예: `🟢 [중앙점] 신규 예약`). 예약 알림 제목은 활동 로그로 정한다: 생성 `🟢 신규 예약`, 수정 `🟡 예약 변경`, 취소 `🔴 예약 취소`, 지점 이동은 지점 채널처럼 원래 예약 `🔴 예약 취소`(본문 끝 `- 사유: {대상 지점}으로 이동`)·새 예약 `🟢 신규 예약`(`- {원래 지점}에서 이동`) — 본사 채널의 `🔵 지점 이동` 은 쓰지 않음(api 1.6.3, 역할 구분 없음), 상태 변경 중 노쇼 `⚫ 노쇼`·취소→확정 `🟢 취소 복구`. 예약이 있는 시스템 알림은 `⚠️ [지점] {분류}`(`이메일 반송`·`텔레그램 발송 실패`·`예약금 미결제`), 예약이 없는 `가입 승인 대기` 는 분류 그대로. 비운영은 앞에 `[DEV]`/`[LOCAL]`. `body` = 텔레그램의 첫 대시 줄 4개(`- 예약번호: …`·`- 방문일: 2026-12-21 (월) 6:30 PM`·`- 이름: …`·`- 인원: N명`, 줄바꿈 구분 — 알림 세로 공간에 맞춰 연락처·예약금·메모 줄은 넣지 않음), 예약 없는 알림은 항목 요약. 여러 건이면 마지막 줄 `외 N건`.
  - iOS 홈 화면 앱 알림의 둘째 줄 `from {앱 이름}` 은 iOS 가 붙이는 줄이라 푸시 내용으로 없앨 수 없다. 앱 이름은 홈 화면에 추가할 때 정해지고, 콘솔은 `apple-mobile-web-app-title` 을 `왕비집` 으로 둬 짧게 한다(console 1.6.3, console-spec 참고). `url` = `/reservations/<id>`(예약 없으면 `/`). `count` = 헤더 배지 합계(시스템 알림 수 + 안 읽은 예약 알림 최대 20) — 앱 아이콘 배지 숫자.
  - `TTL` 24시간, `urgency: high`. 푸시 서비스가 `404`·`410` 이면 그 구독을 지우고, 그 밖의 실패는 경고 로그 `web push send failed`(상태 코드, 푸시 서비스 호스트, 푸시 서비스 응답 본문 앞 300자 — 예: Apple `BadJwtToken`, api 1.6.1)만 남긴다. 발송 실패는 알림·예약 처리에 영향을 주지 않는다.
  - 한계: 배지 숫자는 푸시가 올 때와 앱을 열어 둔 동안만 바뀐다(iOS 는 보이지 않는 푸시를 허용하지 않아, 다른 기기에서 읽어 줄어든 숫자는 다음 푸시나 앱을 열 때 맞춰짐). 이벤트 버스가 프로세스 안에 있어 API 가 여러 인스턴스면 그 인스턴스의 이벤트만 본다(SSE 와 같음).

---

## 7. 관리자 지점·슬롯 API

> **공휴일·임시 휴무 운영 정책:** 한국 공휴일은 전역 `public_holidays` 테이블(7.4절 `/admin/holidays`)로 관리하며, 공휴일에는 전 지점이 일요일(`dayOfWeek: 0`) 영업시간을 적용한다(지점별 옵션 `holidayUsesSundayHours`는 api 0.21.0 에서 삭제 — 요청에 넣어도 무시). 그 밖의 지점별 공휴일 영업 변경·임시 휴무·특별 정원 조정은 지점 단위 **`slot_overrides`** 로 관리하며, 오버라이드는 공휴일 영업시간 적용 이후에 그대로 적용된다.

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/branches` | `VIEWER` | 지점 목록(`bookingMode`, `nameI18n`, `descriptionI18n`, `promoTextI18n`) 및 요일별 영업시간(`operatingHours`) 조회 (권한 범위 내; `telegramChatId`는 `ADMIN` 응답에만 포함) |
| `POST` | `/admin/branches` | `ADMIN` | 신규 지점 등록 (`slug`, `nameI18n`(`en`·`ko` 필수), 선택 `address`·`googleMapLink`·`maxPax`·`bookingMode`; 노출 순서 `displayOrder` 는 기존 최댓값 + 1(맨 뒤); 기본 7일 `branch_operating_hours`(11:30–21:00, 브레이크 없음) 및 영업시간 기준 10분 간격 `slot_defaults`(`capacity = 1`) 자동 생성, `bookingMode` 미지정 시 `HIDDEN`, 중복 `slug`는 `409 CONFLICT`(`details.reason = "SLUG_ALREADY_EXISTS"`), 응답 `201`은 `GET /admin/branches` 항목과 같은 형태) |
| `PATCH` | `/admin/branches/:id` | `MANAGER` | 지점 정보·정책(`nameI18n`, `descriptionI18n`, `promoTextI18n`, `isNew`, `bookingMode`, `maxPax`, 주소, `googleMapLink`, `googleMapEmbedUrl`) 수정. `telegramChatId`는 `ADMIN`만 수정 가능(비 `ADMIN`이 포함하면 `403 FORBIDDEN`). `bookingCutoffHours`·`modifyCutoffMinutes`·`cancelCutoffMinutes`·`maxAdvanceDays` 는 2026.12.17 부터 무시(전 지점 공통 정책으로 이동) |
| `PATCH` | `/admin/booking-policy` | `ADMIN` | 전 지점 공통 예약 정책 수정(2026.12.17, `ADMIN` 이상 — `ADMIN`·슈퍼 관리자). 본문은 모두 선택: `bookingCutoffHours` 0~720, `modifyCutoffMinutes` 0~43200, `cancelCutoffMinutes` 0~43200, `maxAdvanceDays` 1~30(위반 `400 VALIDATION_ERROR`), `depositTiers`(2026.12.26, 예약금 구간표 **전체 교체** — `[{ minPax, maxPax, amountUsd }]` 0~20행, 모두 정수, `1 <= minPax <= maxPax <= 79`, `amountUsd` 1~10000, `minPax` 오름차순·겹침 없음, 구간 사이 빈 인원 허용. 규칙 위반은 `400 VALIDATION_ERROR` + `details.reason = "DEPOSIT_TIERS_INVALID"`(한 행이 원인이면 `details.row`, 0부터), 행에 필드가 빠지면 스키마 오류 `400 VALIDATION_ERROR` + `details.issues`). 응답 `{ "data": { bookingCutoffHours, modifyCutoffMinutes, cancelCutoffMinutes, maxAdvanceDays, depositTiers } }`(`depositTiers` 오름차순). 예약금 구간표 변경은 이미 만든 예약에 소급하지 않는다(저장된 예약금·상태 유지, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 2.1절). PayPal 이 켜져 있는데 `maxAdvanceDays` 를 21 초과로 바꾸면 `400 VALIDATION_ERROR`(`details: { reason: "PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED", maxAdvanceDays: 21 }`, 값은 그대로). 바뀐 필드만 감사 로그 `BOOKING_POLICY_UPDATE` 1건(바뀐 것이 없으면 기록 안 함, `depositTiers` 는 `changes.depositTiers.before/after` 에 표 전체), 전 지점 `SLOT_CHANGED` 이벤트. 조회는 인증 없는 `GET /public/booking-policy` |
| `PUT` | `/admin/branches/order` | `ADMIN` | 예약 사이트 지점 노출 순서 저장 (`branchIds`: 전 지점 ID를 새 순서대로 한 번씩, `HIDDEN` 포함). 한 트랜잭션에서 `displayOrder` 를 1부터 다시 매기고 감사 로그 `BRANCH_REORDER`(`changes_json` = `{ "branchOrder": { "before": [...], "after": [...] } }`, 이전·이후 지점 `slug` 순서) 1건을 남긴다. 목록이 전 지점과 다르면(누락·중복·없는 ID — 그사이 지점이 추가된 경우 등) `400 VALIDATION_ERROR`(`details.reason = "BRANCH_LIST_MISMATCH"`). 응답은 새 순서의 `GET /admin/branches` 목록. 노출 순서는 이 API 로만 바꾼다(`POST`·`PATCH` 는 받지 않음). 예약 사이트는 `ONLINE` 지점 뒤에 `WALK_IN_ONLY` 지점을 표시하고(각 묶음 안에서 이 순서), `HIDDEN` 지점은 표시하지 않는다 |
| `PUT` | `/admin/branches/:id/operating-hours` | `MANAGER` | 지점 요일별 영업시간·브레이크타임(`branch_operating_hours`) 7일 전체 원자적 교체 |
| `GET` | `/admin/slots/defaults` | `VIEWER` | 지점 슬롯 목록 및 기본 정원 조회 (`?branchId=`, 행이 있는 시각만 해당 지점에 존재, `capacity >= 0`, 기본 `1`, `0` = 마감) |
| `PUT` | `/admin/slots/defaults` | `MANAGER` | 지점 슬롯 목록 전체 교체 (`?branchId=`, 시각 추가·제거 및 `capacity` 변경, **10분 단위** 만 허용, 7.1.1절) |
| `GET` | `/admin/slots/overrides` | `VIEWER` | 지점·기간의 일자별 슬롯 오버라이드 조회 (`?branchId=&dateFrom=&dateTo=`, `branchId` 필수·단일) |
| `PATCH` | `/admin/slots/overrides` | `MANAGER` | 지점 1곳의 단일·복수 일자(`dates[]`) × 시간대(`slotTimes[]`) 슬롯 오버라이드 일괄 반영 (`capacity: 0` 마감, `capacity: 1` 오픈, `capacity: null` 오버라이드 삭제) |
| `GET` | `/admin/slots/effective` | `VIEWER` | 다중 지점·기간 기준 최종 유효 정원(`branch_operating_hours`(공휴일은 일요일 영업시간) → `slot_overrides` > `slot_defaults`) 및 현재 점유 팀 수 조회 (`?branchIds=&dateFrom=&dateTo=`) |
| `GET` | `/admin/holidays` | `VIEWER` | 연도별 공휴일 목록 조회 (`?year=YYYY`, `API`·`MANUAL` 및 비활성 행 포함, 7.4절) |
| `POST` | `/admin/holidays` | `ADMIN` | 수동(`MANUAL`) 공휴일 추가 |
| `PATCH` | `/admin/holidays/:date` | `ADMIN` | 공휴일 수정 (`MANUAL` 행: 이름·활성 여부, `API` 행: `isActive` 비활성화·재활성화만) |
| `DELETE` | `/admin/holidays/:date` | `ADMIN` | 수동(`MANUAL`) 공휴일 삭제 (`API` 행은 삭제 불가, 비활성화로 대체) |
| `POST` | `/admin/holidays/sync` | `ADMIN` | 공공데이터포털 특일정보 즉시 동기화 ("지금 동기화", 본문 `{ "year": YYYY }`, 생략 시 올해) |
| `GET` | `/admin/payment-providers` | `ADMIN` | 결제사(PayPal·Stripe) 설정 조회 (7.6절) |
| `PATCH` | `/admin/payment-providers/:code` | `ADMIN` | 결제사 켜기(연동 확인 통과 시)·끄기 (`code`: `paypal` \| `stripe`, 7.6절) |
| `PATCH` | `/admin/site-settings` | `ADMIN` | 예약 사이트 표시 옵션 켜기·끄기. 본문·응답 `{ "allLocationsMap": boolean }` (전 지점 지도, 2026.12.14). 조회는 인증 없는 `GET /public/site-settings` → `{ "data": { "allLocationsMap": false } }` 를 예약 사이트와 콘솔이 함께 쓴다. 변경은 활동 로그 `SITE_SETTING_UPDATE` 로 남는다. |
| `GET` | `/admin/telegram-channels` | `ADMIN` | 텔레그램 채널(`HQ` 통합 예약알림·`ALERT` 시스템알림) Chat ID 조회 (7.5절) |
| `PATCH` | `/admin/telegram-channels/:code` | `ADMIN` | 본사 텔레그램 채널 Chat ID 수정 (`code`: `HQ` \| `ALERT`, 7.5절) |

### 7.1 `PUT /admin/branches/:id/operating-hours`
지점의 요일별 영업시간·정기 휴무·브레이크타임(`branch_operating_hours`) **7일(`dayOfWeek: 0..6`) 전체를 단일 트랜잭션으로 원자적 교체** 한다. `MANAGER` 이상 권한과 해당 지점 스코프가 필요하며, 감사 로그 `BRANCH_OPERATING_HOURS_UPDATE`를 남긴다(변경 diff는 기록하지 않음).

- **검증 규칙:**
  - 본문 `hours` 배열은 정확히 7개 요소여야 하며(아니면 `400 VALIDATION_ERROR`), 각 요소의 `dayOfWeek`는 `0`~`6`, `openTime`·`closeTime`은 `HH:mm` 형식이다. `breakStartTime`·`breakEndTime`은 `HH:mm` 또는 `null`(생략 가능)이다.
  - `dayOfWeek` 중복 여부는 검증하지 않으며 요일별로 upsert한다(중복 요일은 뒤 요소가 적용되고, 빠진 요일은 기존 값이 유지된다).
  - `openTime < closeTime` 및 브레이크 범위(둘 다 `null`이거나 `openTime < breakStartTime < breakEndTime <= closeTime`)는 DB 체크 제약으로만 강제되어, 위반 시 현재 `500 INTERNAL_ERROR`가 반환된다.

**Request**
```json
{
  "hours": [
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
{ "ok": true }
```

### 7.1.1 `PUT /admin/slots/defaults?branchId=` (지점 슬롯 목록 교체)
지점의 슬롯 목록(`slot_defaults`)을 **요청 본문 전체로 원자적 교체** 한다. 전역 시간대 마스터는 없으며, 이 목록에 있는 시각만 해당 지점에 존재한다. `MANAGER` 이상과 해당 지점 스코프가 필요하며 `SLOT_DEFAULT_UPSERT` 감사 로그를 남긴다.
- **검증:** `slotTime`은 `HH:mm` **10분 단위** (위반 시 `400 VALIDATION_ERROR`), `capacity`는 `0`~`50` 정수다. 중복 `slotTime`은 `400 VALIDATION_ERROR`. 응답은 `{ "ok": true }`.
- **유지되는 시각:** 목록에 남는 시각은 정원만 갱신하며 그 시각의 `slot_overrides`는 그대로 유지된다.
- **시각 제거:** 목록에서 빠진 시각의 행은 삭제되며, 그 시각의 `slot_overrides`도 FK `ON DELETE CASCADE`로 함께 삭제된다(기존 예약은 유지).
- **복수 지점 적용:** 콘솔의 "선택 지점에 일괄 적용"은 같은 목록으로 지점마다 이 API를 1회씩 호출한다.

**Request**
```json
{
  "slots": [
    { "slotTime": "11:30", "capacity": 1 },
    { "slotTime": "11:40", "capacity": 1 },
    { "slotTime": "20:50", "capacity": 0 }
  ]
}
```

### 7.2 `PATCH /admin/slots/overrides` 동작 규칙
지점 1곳(`branchId`)의 1개 또는 복수 일자(`dates[]`) × 시간대(`slotTimes[]`) 조합 전체에 같은 정원(`capacity`) 및 사유(`reason`)를 일괄 반영한다. `slot_overrides`와 `slot_defaults` 모두 별도의 `enabled` 플래그를 두지 않고 `capacity` 단일 값으로 제어한다.
- **요청 범위:** 요청 1건은 지점 1곳이며 `dates[]`는 1~31개, `slotTimes[]`는 1개 이상(`HH:mm`)이다. 지점·시간대별로 다른 정원을 주려면 요청을 나눠 보낸다.
- **허용 값:** `capacity`는 `0`~`50` 정수 또는 `null`이며 범위 밖 값은 `400 VALIDATION_ERROR`를 반환한다. `reason`은 선택(200자 이하)이다. 현재 운영 기준은 슬롯당 **1팀** 이므로 콘솔은 기본적으로 `0`/`1`을 입력한다.
- **`capacity: 0`:** 해당 시간대를 마감(예약 불가) 처리한다.
- **`capacity: null`:** 해당 오버라이드 행을 삭제하여 지점 기본 정원(`slot_defaults`)으로 복원한다. 기본 정원과 같은 값을 보내면 삭제하지 않고 오버라이드 행으로 그대로 저장한다.
- **대상 시각 제한:** `slotTimes[]`의 시각은 해당 지점 `slot_defaults`에 존재해야 한다(FK `(branch_id, slot_time)`). 별도 사전 검증이 없어 `capacity`가 `null`이 아닌 요청에 없는 시각을 보내면 현재 `500 INTERNAL_ERROR`가 반환된다.
- **권한 검증:** `branchId`는 호출자의 지점 권한 범위 내에 있어야 하며, 미허용 지점이면 `403 FORBIDDEN_BRANCH`를 반환한다.
- **응답:** `{ "ok": true }`. `GET /admin/slots/overrides` 응답 행은 `{ "branchId", "overrideDate", "slotTime", "capacity", "reason" }` 형태다.

**Request**
```json
{
  "branchId": "11111111-1111-4111-8111-111111111101",
  "dates": ["2026-12-24", "2026-12-25"],
  "slotTimes": ["18:00", "18:30"],
  "capacity": 0,
  "reason": "단체 대관 마감"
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
          "effectiveCapacity": 1,
          "bookedTeams": 1,
          "source": "OVERRIDE",
          "reason": "크리스마스 특별 오픈 (기본 정원 0 슬롯)"
        }
      ]
    }
  ]
}
```
- `source`: `OVERRIDE` | `DEFAULT` | `OPERATING_HOURS`
- `slots`는 해당 지점의 `slot_defaults` 시각 전체를 반환한다. 정기 휴무·영업시간 외·브레이크타임(공휴일은 일요일 영업시간 기준) 시각은 `effectiveCapacity = 0`, `source = OPERATING_HOURS`이며 오버라이드보다 우선한다.
- `bookedTeams`: `CONFIRMED` + 결제 대기 TTL이 남은 `PENDING_PAYMENT` 예약 수(고객 가용 슬롯 조회와 같은 기준). 결제 대기 건 자체는 직원 화면에 노출하지 않지만(6장) 슬롯을 실제로 막으므로 잔여 정원에는 차감한다.
- 기간은 최대 42일(초과·역순 시 `400 VALIDATION_ERROR`), 미허용 지점 지정 시 `403 FORBIDDEN_BRANCH`.

### 7.4 공휴일 (`/api/v1/admin/holidays`)
한국 공휴일(`public_holidays`)을 관리한다. 콘솔 설정 "공휴일" 탭에서 사용하며 조회는 `VIEWER` 이상, 모든 변경·동기화는 `ADMIN` 전용이다. 공휴일 데이터는 `sync-public-holidays` 배치(매년 12월 1일 05:00 KST 다음 해 / 매월 1일 05:00 KST 당해·다음 해 재동기화)가 공공데이터포털 한국천문연구원 특일정보(`SpcdeInfoService/getRestDeInfo`, `isHoliday = Y`)에서 자동 적재한다(`backend-architecture.md` 6.2절).
- **`source`:** `API`(자동 동기화) | `MANUAL`(관리자 수동 추가). 동기화는 `API` 행만 UPSERT하며 `MANUAL` 행은 덮어쓰거나 삭제하지 않는다. 원본에서 사라진 `API` 행은 `isActive = false`로 전환하고 다시 나타나면 재활성화한다. 관리자가 `API` 행의 `isActive`를 바꾸면 `adminOverride = true`가 되어 이후 동기화가 그 값을 유지한다.
- **변경 규칙:** `POST`는 `source = 'MANUAL'` 행을 만들고 `201 { "ok": true }`를 반환한다(같은 날짜 행이 이미 있으면 이름을 덮어쓰고 `MANUAL`·`isActive = true`로 바꾼다). `PATCH`는 `MANUAL` 행의 `name`·`isActive`, `API` 행의 `isActive`(비활성화·재활성화)만 수정한다(`API` 행 `name` 수정 시 `400 VALIDATION_ERROR`, 응답 `{ "ok": true }`). `DELETE`는 `MANUAL` 행만 허용하며(`204 No Content`) `API` 행은 `400 VALIDATION_ERROR`(비활성화로 대체).
- **감사·실시간:** 추가·수정은 `HOLIDAY_UPSERT`, 삭제는 `HOLIDAY_DELETE`, 동기화(수동·배치)는 `HOLIDAY_SYNC` 액션으로 `targetType = HOLIDAY` 감사 로그를 남기고, 변경 시 `SLOT_CHANGED` SSE 이벤트를 발행한다.
- **동기화 실패:** `POST /admin/holidays/sync`에서 공공데이터포털 호출이 실패(네트워크 오류·HTTP 오류·`resultCode` ≠ `00`)하면 `502 HOLIDAY_SYNC_FAILED`(메시지에 원인 포함)를 반환하고 기존 행은 변경하지 않는다(배치 실패는 DEV 채널 `[배치] 자동 작업 - 실패` 알림 후 다음 실행에서 재시도). 서버에 `DATA_GO_KR_SERVICE_KEY`가 없으면 외부 호출 없이 `400 VALIDATION_ERROR`("not configured")를 반환한다.

**`GET /admin/holidays?year=2026` Response `200 OK`**
```json
{
  "data": [
    { "holidayDate": "2026-12-25", "name": "기독탄신일", "source": "API", "isActive": true, "adminOverride": false },
    { "holidayDate": "2026-12-31", "name": "회사 지정 휴일", "source": "MANUAL", "isActive": true, "adminOverride": false }
  ]
}
```

**`POST /admin/holidays` Request**
```json
{ "holidayDate": "2026-12-31", "name": "회사 지정 휴일" }
```

**`POST /admin/holidays/sync` (본문 `{ "year": 2027 }`, 생략 시 올해) Response `200 OK`**
```json
{ "data": { "syncedCount": 15, "deactivatedCount": 0 } }
```
- **주요 에러:** `400 VALIDATION_ERROR`, `403 FORBIDDEN`, `404 NOT_FOUND`, `502 HOLIDAY_SYNC_FAILED`

### 7.5 본사 텔레그램 채널 (`/api/v1/admin/telegram-channels`)
통합 예약알림(`HQ`)·시스템알림(`ALERT`, `[어드민]`·`[예약]` 알림)의 Chat ID를 관리한다(`telegram_channels`, 환경변수 없음 — `[서버]`·`[배치]` 등 기술 알림은 DEV 채널 환경변수 `TELEGRAM_CHAT_ID_TEST`, 미설정 시 `ALERT`). 조회·수정 모두 `ADMIN` 전용이며 비 `ADMIN`은 `403 FORBIDDEN`. 지점 채널은 `PATCH /admin/branches/:id`의 `telegramChatId`로 관리한다. 초기값은 시드 파일(`seed/telegram-channels.local.json`)에서 DB 값이 `NULL`일 때만 적재된다([data-model.md](../architecture/data-model.md) 6장).
- **런타임 규칙:** `ALERT`가 `null`이면 시스템알림 메시지를 태그를 유지한 채 `HQ`로 발송한다. `HQ`가 `null`이면 본사 발송을 생략하고 구조화 에러 로그를 남기며, 콘솔은 이 API 응답의 `HQ.chatId === null`을 보고 `ADMIN`에게 "텔레그램 채널 미설정" 배너를 표시한다.
- **감사:** 수정 시 `targetType = TELEGRAM`, `action = TELEGRAM_CHANNEL_UPDATE`로 변경 전후 `chatId`를 기록한다.

**`GET /admin/telegram-channels` Response `200 OK`**
```json
{
  "data": [
    { "code": "HQ", "chatId": "-1001234567890", "updatedAt": "2026-12-03T01:00:00.000Z" },
    { "code": "ALERT", "chatId": null, "updatedAt": "2026-12-03T01:00:00.000Z" }
  ]
}
```

**`PATCH /admin/telegram-channels/ALERT` Request**
```json
{ "chatId": "-1009876543210" }
```
- `chatId`: `string | null` (`null`이면 미설정으로 되돌림). 응답은 갱신된 채널 1건.
- **주요 에러:** `400 VALIDATION_ERROR`(`code`가 `HQ`/`ALERT` 외 값, `chatId` 형식 오류), `403 FORBIDDEN`

### 7.6 결제 연동 (`/api/v1/admin/payment-providers`, 2026.12.14)
고객이 카드 예약금을 낼 수 있는 결제사를 켜고 끈다(`payment_provider_settings`). API 키는 서버 환경변수(`PAYPAL_CLIENT_ID`·`PAYPAL_CLIENT_SECRET`, `STRIPE_SECRET_KEY`)에만 두며 이 API 로 조회·수정할 수 없다. 조회·수정 모두 `ADMIN` 전용.

**`GET /admin/payment-providers` Response `200 OK`**
```json
{
  "data": [
    { "code": "paypal", "configured": true, "enabled": true, "checkedAt": "2026-12-14T01:00:00.000Z" },
    { "code": "stripe", "configured": false, "enabled": false, "checkedAt": null }
  ]
}
```
- `configured`: 서버에 그 결제사의 키가 있는지. `checkedAt`: 마지막으로 연동 확인을 통과한 시각.

**`PATCH /admin/payment-providers/:code`** Request `{ "enabled": true }` → Response `{ "data": { ...위 항목 1개 } }`
- **켜기:** 서버가 결제사를 실제로 호출해 확인한다(PayPal 토큰 발급, Stripe `GET /v1/balance`). 키가 없으면 `409 PROVIDER_NOT_CONFIGURED`, 확인에 실패하면 `422 PROVIDER_CHECK_FAILED`(메시지에 결제사가 준 사유 앞 300자) 를 반환하고 켜지 않는다.
- **PayPal 켜기와 예약 가능 기간 (2026.12.17):** 전 지점 공통 `maxAdvanceDays`(`booking_policy`)가 21을 넘으면 PayPal 을 켜지 않고 `409 CONFLICT` 를 반환한다. `details: { reason: "PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED", maxAdvanceDays: 21 }`. `PATCH /admin/booking-policy` 로 21일 이하로 줄인 뒤 다시 켠다. 검사는 켜는 트랜잭션 안에서(PayPal 설정 행을 잠근 뒤) 하고, 예약 정책 수정은 PayPal 설정 행을 `FOR SHARE` 로 읽어 동시에 일어나도 어긋나지 않는다.
- **한 번에 한 곳 (2026.12.14 변경):** 한 결제사를 켜면 켜져 있던 다른 결제사는 같은 트랜잭션에서 꺼지고, 그 변경도 감사 로그에 따로 남는다. 마이그레이션 `0014` 는 둘 다 켜져 있던 환경에서 Stripe 를 끈다.
- **끄기:** 켜진 결제사가 그 하나뿐이면 `409 LAST_PROVIDER`. 한 곳만 켜지므로 끄기는 사실상 항상 거절되며, 결제사를 바꾸려면 다른 쪽을 켠다.
- 변경은 감사 로그 `PAYMENT_PROVIDER_UPDATE`(`target_type = 'PAYMENT_PROVIDER'`)로 남는다. 끈 뒤에도 이미 받은 예약금은 결제한 결제사에서 그대로 처리된다.
- 웹훅 비밀값(`PAYPAL_WEBHOOK_ID`, `STRIPE_WEBHOOK_SECRET`)이 맞는지는 이 확인으로 알 수 없다.

---

## 8. 관리자 메일 템플릿·바운스·사용자·감사 로그·통계 API

### 8.1 메일 템플릿 (`/api/v1/admin/mail-templates/...`)

`mail_templates`에는 **직원 수동 발송용 템플릿만** 저장한다. 자동 발송 메일 13종은 8.1.1절(`system-mail-templates`)에서 조회·수정한다. 대체 지점 선택이 필요한 템플릿은 `requiresAltBranch: true` 플래그로 표시한다. 수동 템플릿 생성·수정의 `bodyHtml` 상한은 100,000자다.

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/mail-templates` | `VIEWER` | 수동 메일 템플릿 전체 조회 (`requiresAltBranch` 포함) |
| `POST` | `/admin/mail-templates` | `ADMIN` | 수동 템플릿 생성 (`isActive` 선택, 기본 `true`) |
| `PATCH` | `/admin/mail-templates/:id` | `ADMIN` | 템플릿 이름(`name`)·제목(`subject`)·본문(`bodyHtml`)·`requiresAltBranch`·`isActive` 수정 |
| `DELETE` | `/admin/mail-templates/:id` | `ADMIN` | 수동 템플릿 삭제 |
| `POST` | `/admin/mail-templates/preview` | `VIEWER` | 저장하지 않은 초안(`subject` ≤200자, `bodyHtml` ≤100,000자, 선택 `systemCode`)을 샘플 데이터로 렌더링 — 발송·저장·감사 로그 없음 |

- **`POST /admin/mail-templates/preview`:** 실제 수동 발송과 같은 방식(저장 시와 같은 허용 목록 HTML 정리, 변수 HTML 이스케이프, 브랜드 외곽 `wrapBrandEmailHtml`)으로 렌더링해 `{ "data": { "subject": "...", "html": "<!DOCTYPE html>..." } }`를 반환한다. 샘플 값은 고객 `Jane Doe`·4명·`WBJ-SAMPLE`·오늘(KST)+7일 18:30이고, 지점 변수는 표시 순서 첫 번째 지점, 대체 지점 변수(`[[alt_*]]`)는 두 번째 지점의 실제 정보를 쓴다. 콘솔은 결과를 빈 `sandbox` iframe에 표시한다(스크립트 미실행).
- **`systemCode` (선택, 자동 메일 코드):** 지정하면 해당 자동 메일 컨텍스트로 렌더링한다(자동 메일 전용 블록 변수 포함). 샘플은 예약금 50% 일부 청구·시스템 자동 취소라 `[[deposit_notice]]`·`[[cancel_reason]]` 가 보인다.

**`GET /admin/mail-templates` Response `200 OK`**
```json
{
  "data": [
    {
      "id": "66666666-6666-4666-8666-666666666602",
      "name": "Alternative Branch Guidance",
      "subject": "Alternative Branch Available — Wangbijib",
      "bodyHtml": "We can accommodate your party at [[alt_branch_name_en]]...",
      "requiresAltBranch": true,
      "isActive": true,
      "updatedAt": "2026-11-30T06:00:00.000Z"
    }
  ]
}
```

### 8.1.1 자동 메일 템플릿 (`/api/v1/admin/system-mail-templates/...`)

자동 발송 메일 13종(`BOOKING_CONFIRMED`, `BOOKING_MODIFIED`, `BOOKING_CANCELLED`, `BOOKING_TRANSFERRED`, `VISIT_REMINDER`, `MANAGE_LINK_RESEND`, `DEPOSIT_VOIDED`, `DEPOSIT_CAPTURED`, `DEPOSIT_REFUNDED`, `PAYMENT_EXPIRED_VOIDED`, `DEPOSIT_AUTH_FAILED`, `DEPOSIT_HOLD_PLACED`, `DEPOSIT_REQUESTED`)은 `mail_templates` 의 `system_code` 행에만 저장한다(초기 문구는 시드 파일, 배포 시 없는 행만 자동 삽입). 생성·삭제 API는 없고 `isActive` 로 켜고 끌 수 있으며(꺼진 자동 메일은 발송하지 않음), 직원 템플릿 API(`/admin/mail-templates`)는 이 행을 조회·수정·삭제·발송하지 않는다(`404`). 브랜드 헤더·푸터 외곽은 저장 대상이 아니며 발송 시 코드가 붙인다([notification-and-template-policy.md](../policies/notification-and-template-policy.md) 4.1절).

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/system-mail-templates` | `VIEWER` | 자동 메일 13종 조회 (저장된 발송 값) |
| `PUT` | `/admin/system-mail-templates/:code` | `ADMIN` | 제목(`subject` 1~200자)·본문(`bodyHtml` 1~100,000자) 저장. 선택 `isActive` (생략 시 유지)로 자동 발송을 켜고 끈다. HTML은 수동 템플릿과 같이 정화. 알 수 없는 `code` 는 `400` |
| `GET` | `/admin/mail-template-presets` | `VIEWER` | 편집기 프리셋 블록 조회 `{ data: [{ key, name, html }] }` — `reservation_details`(예약 상세 표), `manage_button`(예약 관리 버튼). 인라인 변수가 든 **편집 가능한 HTML** 로, 자동 메일 시드 본문도 같은 HTML을 쓴다 |

- **응답 항목:** `code`, `id` (`mail_templates` 행 id), `name`·`description` (한글 이름·발송 시점 설명), `subject`·`bodyHtml`, `isActive`, `updatedAt`, `variables[]` (허용 치환 변수). `PUT` 은 저장 후 같은 형태의 항목 1개를 `{ "data": {...} }` 로 반환한다.
- **`isActive = false`:** 그 코드의 자동 발송을 오류 없이 건너뛴다(경고 로그만 남김). `VISIT_REMINDER` 는 예약을 선점하지 않고 끝내므로 다시 켜면 그 뒤 실행에서 발송한다. 직원이 콘솔에서 직접 보내는 메일(확정 메일 재발송 등)은 꺼져 있어도 발송한다.
- **감사 로그:** `SYSTEM_MAIL_TEMPLATE_UPDATE` (`isActive` 를 보내면 `details` 에 `Automatic sending: on|off`, `target_type = 'MAIL_TEMPLATE'`, `target_id` = 행 id, `target_summary` = `자동 메일 · <이름>`).

**`GET /admin/system-mail-templates` Response `200 OK`**
```json
{
  "data": [
    {
      "code": "VISIT_REMINDER",
      "id": "6f1c2c1e-8a0b-4d4e-9d4b-2f7a1d3e5c90",
      "name": "방문 전날 리마인더",
      "description": "방문 전날 10:00부터 다음 날 방문하는 확정 예약에 한 번씩 자동 발송합니다. ...",
      "subject": "[Wangbijib] See You Tomorrow! Reservation Reminder ([[reservation_code]])",
      "bodyHtml": "<h2 ...>See You Tomorrow</h2>\n<p ...>Dear [[customer_name]], ...</p>\n<table ...>...<tr data-if=\"notes\">...</tr></tbody></table>\n<p data-if=\"manage_url\" ...><a href=\"[[manage_url]]\" ...>Manage / Modify Reservation</a></p>",
      "isActive": true,
      "updatedAt": "2026-12-07T01:00:00.000Z",
      "variables": ["customer_name", "pax", "reservation_code", "...", "release_amount"]
    }
  ]
}
```

### 8.1.2 공용 메일 서명 (`/api/v1/admin/mail-signature`, v1.4.0)

자동·수동 템플릿 본문의 `[[signature]]` 가 이 서명으로 바뀐다(발송·`POST /admin/mail-templates/preview` 모두). 서명은 하나이며 `mail_signature` 1행에 저장한다.

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/mail-signature` | `VIEWER` | 서명 HTML 조회 |
| `PUT` | `/admin/mail-signature` | `ADMIN` | 서명 HTML 저장 (`bodyHtml` 0~100,000자, 빈 값이면 `[[signature]]` 가 빈 값). 템플릿과 같은 허용 목록 정리 후 저장, 감사 로그 `MAIL_SIGNATURE_UPDATE` |

- **Request (`PUT`):** `{ "bodyHtml": "<table>…</table>" }`
- **Response `200 OK` (둘 다):** `{ "data": { "bodyHtml": "<정리된 HTML>", "updatedAt": "2026-12-18T06:30:00.000Z" } }` — 행이 없으면 `bodyHtml: ""`, `updatedAt: null`.
- **변수 없음 (v1.4.2):** 서명은 적은 HTML 그대로 들어간다. 서명 안의 `[[...]]`·`data-if` 는 처리하지 않는다. 제목의 `[[signature]]` 는 빈 값. 자동 메일 `variables[]` 에 `signature` 가 들어 있다.
- **이미지:** api 자산 이미지는 상대 경로 `src="/api/v1/assets/brand/<파일>"` 로 저장한다. 발송·미리보기 때 환경별 `API_BASE_URL` 절대 주소로 바뀐다. 기본 서명 로고는 `/api/v1/assets/brand/wangbijib-signature-logo.jpg`. 편집 화면에서 그대로 보여 줄 때는 콘솔이 같은 접두사를 자기 API 주소로 바꿔 표시한다.

### 8.2 바운스 이메일 조회 (`/api/v1/admin/emails/bounced`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/emails/bounced` | `VIEWER` | 반송(Bounce)·발송 실패 예약 목록 및 오타 교정 추천 도메인 조회 (`?branchIds=&resolved=false`, 단일 `branchId` 별칭 허용) |

- `resolved=false`(기본): 현재 `guest_email`로 보낸 최신 메일이 `BOUNCED` 또는 `FAILED`인 예약. `PENDING_PAYMENT`·`EXPIRED` 예약(예: 지연 승인 해제 메일 `PAYMENT_EXPIRED_VOIDED` 반송)은 제외한다(6장 직원 화면 노출 범위). `resolved=true`: 이전 주소에서 반송된 뒤 교정된(`CORRECTED`) 예약.
- 응답 항목: `reservationId`, `reservationCode`, `branchId`, `branchNameKo`, `reservedDate`, `slotTime`, `reservationStatus`, `guestName`, `guestEmail`, `emailBounceStatus`(`BOUNCED` \| `FAILED` \| `CORRECTED`), `failedRecipientEmail`, `errorMessage`, `failedAt`, `suggestedEmail`(미해결 건만, 없으면 `null`). 최근 방문일 순 최대 500건.

### 8.3 사용자 및 가입 승인·지점 권한 관리 (`/api/v1/admin/users/...`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/users` | `ADMIN` | 관리자 계정 및 지점 권한 목록 조회 (`?approvalStatus=PENDING\|APPROVED\|REJECTED\|DISABLED`, `REJECTED` 행은 `rejectedReason`·`rejectedAt` 포함) |
| `POST` | `/admin/users` | `ADMIN` | 사전 등록 관리자 계정 생성 (`email`, `name`, `role`, `branchIds` 또는 `allBranches: true` — 즉시 `APPROVED`) |
| `POST` | `/admin/users/:id/approve` | `ADMIN` | `PENDING` 또는 `REJECTED` 계정 승인 — 승인 시 역할·지점 선택, 미지정 시 `VIEWER` (`role` 선택·기본 `VIEWER`, 지점 접근은 `branchIds`(선택 지점) 또는 `allBranches: true`(전 지점); `MANAGER`/`VIEWER`는 둘 중 하나 필수 → `APPROVED`; `REJECTED`에서 직접 승인 시 `reason` 필수) |
| `POST` | `/admin/users/:id/reject` | `ADMIN` | `PENDING` 가입 신청 거절 (`reason` 5자 이상 필수 → `REJECTED`, 사유는 내부 전용) |
| `POST` | `/admin/users/:id/reopen` | `ADMIN` | `REJECTED` 계정 재심사 (`reason` 필수 → `PENDING`, 감사 로그 `USER_REOPEN`) |
| `PATCH` | `/admin/users/:id` | `ADMIN` | 역할·지점 권한·상태 수정 (`role`, `branchIds` 또는 `allBranches: true`(전 지점), `approvalStatus`, `reason`; `APPROVED` → `DISABLED` 비활성화, `DISABLED` → `APPROVED` 재활성화 — 재활성화는 `reason` 필수; `isSuperAdmin` 슈퍼 관리자 부여·회수; 역할/권한 변경 또는 `DISABLED` 전환 시 활성 세션 즉시 무효화; 마지막 `ADMIN` 보호 `409 LAST_ADMIN_PROTECTED`) |

- **`POST /admin/users`:** `email`은 소문자로 저장하며 이미 등록된 이메일은 `409 CONFLICT`(`details.reason = "EMAIL_ALREADY_REGISTERED"`). 해당 이메일로 OAuth 최초 로그인 시 기존 계정에 연결된다.
- **시스템알림 (v1.2.0):** `/approve`·`/reject` 가 성공하면 시스템알림(`ALERT`)에 `[어드민] 가입 신청 - 승인`(이름·이메일·역할·지점·처리자) / `[어드민] 가입 신청 - 거절`(이름·이메일·사유·처리자)을 1건 보낸다(`telegram_logs.event_type` `USER_APPROVED`·`USER_REJECTED`, 발송 실패는 응답에 영향 없음). `/reopen`·`PATCH` 는 보내지 않는다.
- **응답:** `POST /admin/users`(`201`)·`/approve`·`/reject`·`/reopen`·`PATCH`는 `GET /admin/users` 항목과 같은 형태의 `data`(`approvedBy`·`approvedAt`·`rejectedReason`·`rejectedAt`·`branchIds` 포함)를 반환한다(`PATCH`는 기존 `ok: true`도 유지).
- **`PATCH` 상태 변경 범위:** `PATCH`의 `approvalStatus`는 `DISABLED`(비활성화, `APPROVED`에서만) 또는 `APPROVED`(재활성화, `DISABLED`에서만, `reason` 필수)만 받는다. 가입 승인·거절·재심사는 `/approve`·`/reject`·`/reopen`만 사용한다(구 콘솔 호환 경로와 `rejectedReason` 필드는 2026.12.05 제거).
- **목록 항목:** `GET /admin/users` 항목과 위 응답 `data`에 `isSuperAdmin`(boolean)을 포함한다.
- **`PATCH`의 `isSuperAdmin` (선택, boolean):** 슈퍼 관리자만 부여·회수할 수 있고, 슈퍼 관리자 계정은 슈퍼 관리자만 변경할 수 있다(그 외 `403 FORBIDDEN_SUPER_ADMIN_ONLY`). `true`는 `role = ADMIN`일 때만 허용(`400 VALIDATION_ERROR`). `ADMIN`에서 강등하거나 `DISABLED` 처리하면 플래그도 해제된다. 마지막 활성 슈퍼 관리자의 플래그를 잃게 하는 요청(회수·강등·비활성화)은 `409 LAST_SUPER_ADMIN_PROTECTED`. 변경은 `USER_UPDATE` `changesJson`의 `isSuperAdmin {before, after}`로 기록한다. 콘솔은 `{ "role": "ADMIN", "isSuperAdmin": true }`로 부여한다.
- **상태 전이 규칙:** 허용 전이는 [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md) 1.2절 표가 정본이며, 그 외 전이 요청은 `409 CONFLICT`(`details.reason = "INVALID_ACCOUNT_STATE"`)로 거부한다.

**`POST /admin/users/:id/approve` Request**
```json
{
  "role": "MANAGER",
  "branchIds": ["11111111-1111-4111-8111-111111111101"]
}
```
- `role` 생략 시 `VIEWER`. 전 지점 허용은 `{ "role": "VIEWER", "allBranches": true }`. `allBranches`는 승인 시점에 존재하는 모든 지점을 `user_branch_permissions`에 기록한다(이후 신설 지점은 자동 포함되지 않음, `ADMIN` 역할은 항상 전 지점).
- `MANAGER`/`VIEWER`인데 `branchIds`가 비어 있고 `allBranches`도 없으면 `400 VALIDATION_ERROR`(`details.field = "branchIds"`). 존재하지 않는 지점 ID는 `400 VALIDATION_ERROR`(`details.unknownBranchIds`)이며 `POST /admin/users`·`PATCH`도 같다.
- 승인 후 역할·지점 변경은 `PATCH /admin/users/:id`(`role`, `branchIds` 또는 `allBranches`)로 하며, 실제로 바뀐 경우에만 대상 사용자의 전 세션을 무효화하고 감사 로그 `USER_UPDATE`의 `changesJson`에 `role`·`branchIds`의 `{ before, after }`를 남긴다. 본인이 마지막 `ADMIN`이면 자기 강등·비활성화도 `409 LAST_ADMIN_PROTECTED`.

**`POST /admin/users/:id/reject` Request**
```json
{
  "reason": "사내 인사 정보에 없는 외부 계정"
}
```

**`POST /admin/users/:id/reopen` Request**
```json
{
  "reason": "지점장 확인 결과 신규 입사자로 재심사"
}
```

### 8.4 활동 감사 로그 (`/api/v1/admin/activity-logs`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/activity-logs` | `ADMIN` | 작업 이력 필터 조회 (`?actorType=&actorId=&targetType=&targetId=&action=&status=&search=&dateFrom=&dateTo=&page=&pageSize=`) |

**표준 `targetType` Enum:**
`RESERVATION` | `PAYMENT` | `BRANCH` | `SLOT_DEFAULT` | `SLOT_OVERRIDE` | `HOLIDAY` | `MAIL_TEMPLATE` | `ADMIN_USER` | `EMAIL` | `TELEGRAM` | `SYSTEM_BATCH` | `SETTLEMENT_CHARGE` | `SETTLEMENT_STATEMENT`

**표준 `action` Enum** (정본: [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md) 4.4절):
- 예약: `RESERVATION_CREATE`, `RESERVATION_UPDATE`, `RESERVATION_STATUS_CHANGE`, `RESERVATION_CANCEL`, `RESERVATION_EXPIRE`, `RESERVATION_PURGE`, `RESERVATION_TRANSFER`, `RESERVATION_DELETE`
- 결제·예약금: `PAYMENT_AUTHORIZE`, `PAYMENT_VOID`, `PAYMENT_AUTO_VOID`, `PAYMENT_CAPTURE`, `PAYMENT_CAPTURE_DECLINED`, `PAYMENT_REFUND`, `PAYMENT_LEGACY_REFUND`, `PAYMENT_LEGACY_PAID`, `PAYMENT_EXPIRE`, `PAYMENT_LATE_AUTH_VOIDED`, `PAYMENT_RETRY`(과거 기록만 — 재시도 API 삭제), `PAYMENT_RECONCILE`, `SETTLEMENT_CHARGE_MAPPED`, `SETTLEMENT_CONFIRMED`, `SETTLEMENT_PAID`, `SETTLEMENT_UNPAID`, `SETTLEMENT_CANCELLED`
- 알림·이메일·템플릿: `EMAIL_BOUNCE`, `EMAIL_CORRECT_RESEND`, `EMAIL_SEND_TEMPLATE`, `MANAGE_LINK_RESEND`, `TELEGRAM_RESEND`(v0.10.1 삭제된 텔레그램 수동 재발송의 과거 기록), `TELEGRAM_CHANNEL_UPDATE`, `MAIL_TEMPLATE_CREATE`, `MAIL_TEMPLATE_UPDATE`, `MAIL_TEMPLATE_DELETE`, `SYSTEM_MAIL_TEMPLATE_UPDATE`
- 지점·슬롯: `BRANCH_CREATE`, `BRANCH_UPDATE`, `BRANCH_REORDER`, `BRANCH_OPERATING_HOURS_UPDATE`, `BOOKING_POLICY_UPDATE`(전 지점 공통 예약 정책, `target_type = 'BOOKING_POLICY'`), `SLOT_DEFAULT_UPSERT`, `SLOT_OVERRIDE_UPSERT`, `HOLIDAY_UPSERT`, `HOLIDAY_DELETE`, `HOLIDAY_SYNC`
- 계정·보안·배치: `USER_SIGNUP_PENDING`, `USER_CREATE`, `USER_APPROVE`, `USER_REJECT`, `USER_REOPEN`, `USER_UPDATE`, `USER_DISABLE`, `AUTH_LOGIN`, `AUTH_LOGOUT`, `PII_ANONYMIZE`
- 이관: `LEGACY_RESERVATION_IMPORT` (성공 `SUCCESS`, 실패 `FAILURE`)
- 기록 범위: 추가·수정·삭제 작업 전부(조회·`preview`·개인 읽음 상태 제외) — 정본은 보안 정책 4.4절.

- `dateFrom`·`dateTo`는 KST 날짜(양 끝 포함), `search`는 `actorEmail`·`actorName`·`targetSummary`·`targetId`·`details` 부분 일치(대소문자 무시).
- `ip`: HTTP 요청으로 생긴 기록은 요청 클라이언트 IP를 자동 저장한다(배치 등 `SYSTEM` 기록은 `null`).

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
      "action": "PAYMENT_CAPTURE",
      "targetType": "PAYMENT",
      "targetId": "44444444-4444-4444-8444-444444444401",
      "targetSummary": "WBJ-8K3P2M / Jane Doe (10)",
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

### 8.5 예약 통계 (`/api/v1/admin/analytics/overview`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/analytics/overview` | `MANAGER` | 기간·지점별 유효 예약 수, 노쇼율·취소율, 전화번호 국가코드 기준 국가별 예약 분포, 시계열 추이 조회 (`?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD&branchIds=&groupBy=day\|week\|month`, 단일 `branchId` 별칭 허용) |
| ~~`GET`~~ | ~~`/admin/analytics/card-payments`~~ | - | **2026.12.26 삭제, 추후 네이티브 기능으로 재추가 예정** (예전: 해외 카드 결제 통계 임시 외부 페이지(Apps Script) 주소·삽입 가능 여부 반환. 콘솔 통계 `해외 카드 결제` 메뉴도 함께 삭제) |

- **조회 기간 상한:** `dateFrom` ~ `dateTo` 기간은 **최대 366일** 까지 허용하며, 초과 시 `400 VALIDATION_ERROR`를 반환한다.
- **`groupBy`:** 기본 `day`. `week`는 월요일 시작 주의 시작일(`YYYY-MM-DD`), `month`는 `YYYY-MM`을 `trend[].bucket`으로 쓴다. 비율은 소수 셋째 자리 반올림.
- **권한 필터링:** `MANAGER`/`VIEWER`는 본인에게 허용된 지점(`user_branch_permissions`) 범위로 자동 필터링되며, 미허용 지점이 `branchIds`에 포함되면 `403 FORBIDDEN_BRANCH`를 반환한다.
- **산출 기준 (분모가 `0`인 비율 지표는 `null` 반환, `PENDING_PAYMENT`·`EXPIRED` 제외):**
  - **예약율 없음:** 슬롯 정원이 운영 중 바뀌고 과거 정원 이력을 보관하지 않으므로 예약율(정원 대비)은 제공하지 않는다(2026.12.06 제거). 지점별·시간대별은 유효 예약 팀 수(`bookedTeams` = `CONFIRMED` + `NO_SHOW`)만 준다. `trend`는 예약이 없는 구간도 0으로 모두 포함한다.
  - `noShowRate` (노쇼율): `NO_SHOW ÷ (과거 도래한 CONFIRMED + NO_SHOW)` (방문 시각 `reserved_at <= NOW()`가 경과한 예약 기준)
  - `cancelRate` (취소율): `CANCELLED ÷ (CONFIRMED + NO_SHOW + CANCELLED)` (`EXPIRED` 제외, 지점 이동 원래 예약 `cancel_reason = 'BRANCH_TRANSFER'`는 분자·분모 모두 제외 — 이동된 새 예약은 정상 집계)
  - `depositCapturedUsd` (순 예약금 승인액, Net Captured USD): 기간 내 `NO_SHOW` 및 위약금 구간 취소(D-2 50% / D-1·당일 100%)로 승인된 예약금(`captured_amount`) 합계에서 사후 환불 완료 금액(`COALESCE(refunded_amount, 0)`)을 차감한 순 승인액 (`SUM(captured_amount - COALESCE(refunded_amount, 0))` — 100% 전액 환불 `REFUNDED` 및 50% 부분 환불 `PARTIALLY_REFUNDED` 모두 정확 반영, `CAPTURE_DECLINED` 건 제외)
  - `depositNetSettlementUsd` (수수료 차감 기준 지점 순정산액, Net Settlement USD): 기간 내 승인 건별 순정산액(`net_amount - (COALESCE(refunded_amount, 0) - COALESCE(refunded_fee, 0))`, `net_amount = captured_amount - provider_fee`)의 합계. 100% 전액 환불 `REFUNDED` 건도 **포함** 하며 `-(provider_fee - refunded_fee)`(PayPal이 돌려주지 않은 지점 부담 수수료)로 반영된다. 수수료를 아직 모르는 건(`net_amount` 가 `NULL`)은 이 합계에서 빠지고 `depositCapturedUsd` 에는 들어간다(api 1.15.0). `CAPTURE_DECLINED` 건 제외
  - **레거시 이관 결제 제외:** 예약금 금액 지표(`depositCapturedUsd`·`depositNetSettlementUsd`)는 `provider = 'legacy_squarespace'` 결제 건을 집계에서 제외한다. 이관 결제 건은 `VOIDED`(승인액 `NULL`) 또는 `CAPTURED`·`REFUNDED`(승인액 있음, 수수료 `NULL`)이므로 상태가 아니라 `provider` 조건으로 제외한다(`data-model.md` 8.2절). 레거시 수수료는 8.5.1절 정산 조회에서 본다. 이관 예약 자체는 예약 건수·노쇼율·취소율·국가별 집계에 포함된다.
  - `byCountry`: 예약 생성·수정·마이그레이션 시 `guest_phone`을 `libphonenumber-js`로 파싱(`+1` 등 공통 국가번호는 지역번호 기준 구분)해 저장한 `guest_country_code`(ISO 3166-1 alpha-2) 기준 집계. 국가 식별 불가·비정상 번호는 기본 국가 추정 없이 `UNKNOWN`(이상 데이터)으로 분류. 행마다 `reservations`·`pax`·`share`(이 나라 예약 / 전체 예약)와 함께 `cancelledCount`·`cancelRate`(취소 / 이 나라 예약, `summary.cancelRate` 와 같은 정의), `visitedCount`·`visitedRate`(유효 예약율: 방문 완료 = 시각이 지난 `CONFIRMED` / 이 나라 예약)를 준다. 앞으로 올 `CONFIRMED` 는 두 비율 어느 쪽에도 들어가지 않는다. 분모가 0이면 `null`

**`GET /admin/analytics/overview` Response (`200 OK`)**
```json
{
  "data": {
    "period": { "dateFrom": "2026-11-01", "dateTo": "2026-11-30", "groupBy": "day" },
    "summary": {
      "totalReservations": 1420,
      "totalPax": 5180,
      "bookedTeams": 1242,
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
        "noShowRate": 0.042,
        "depositCapturedUsd": 200,
        "depositNetSettlementUsd": 192.25
      }
    ],
    "bySlotTime": [
      { "slotTime": "18:00", "bookedTeams": 245 }
    ],
    "byCountry": [
      { "countryCode": "US", "reservations": 380, "pax": 1420, "share": 0.268, "cancelledCount": 38, "visitedCount": 300, "cancelRate": 0.1, "visitedRate": 0.789 },
      { "countryCode": "TW", "reservations": 295, "pax": 1110, "share": 0.208, "cancelledCount": 20, "visitedCount": 250, "cancelRate": 0.068, "visitedRate": 0.847 },
      { "countryCode": "JP", "reservations": 240, "pax": 780, "share": 0.169, "cancelledCount": 12, "visitedCount": 210, "cancelRate": 0.05, "visitedRate": 0.875 },
      { "countryCode": "UNKNOWN", "reservations": 45, "pax": 150, "share": 0.032, "cancelledCount": 5, "visitedCount": 38, "cancelRate": 0.111, "visitedRate": 0.844 }
    ],
    "trend": [
      {
        "bucket": "2026-11-01",
        "reservations": 48,
        "pax": 176,
        "confirmed": 41,
        "noShow": 2,
        "cancelled": 5
      }
    ]
  }
}
```

### 8.5.1 지점별 정산 (`/api/v1/admin/settlements`, api 1.15.0)

레거시와 신규 단체 예약금의 매입·환불·수수료를 지점별로 조회한다. 근거와 계산 규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 7.1절. 결정 사항은 같은 문서 7.1.5절.

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `GET` | `/admin/settlements` | `MANAGER` | `?from=YYYY-MM-DD&to=YYYY-MM-DD&branchIds=` — 지점별 합계와 건별 내역, 조회 전용 |
| `PATCH` | `/admin/settlements/charges/:chargeId` | `ADMIN` | 레거시 결제 1건의 연결·지점·제외·따로 환불한 금액·수수료 부담·지점 선지급·환불 예정·Eximbay 수수료 저장 |

- **기간:** 정산 기준일 `rows[].settlementDate`(`YYYY-MM-DD`) 기준. 연결된 예약의 방문일(`reserved_date`, 신규 결제도 같음) → 직접 입력한 `visit_date` → `charged_at` 의 KST 날짜 순으로 정한다. 노쇼·늦은 취소도 원래 방문일로 잡는다. 최대 3,660일, 넘으면 `400 VALIDATION_ERROR`.
- **대상:** 레거시는 `legacy_reservation_payments`, 신규는 `reservation_payments` 중 `provider <> 'legacy_squarespace'` 이고 `captured_at` 이 있는 건(`REFUNDED`·`PARTIALLY_REFUNDED` 포함). 매입하지 않은 가승인 해제 건은 나오지 않는다.
- **정산액:** 건별로 본점과 지점 중 누가 얼마를 내야 하는지 나눠 준다.
  - 지점 부담 수수료 = `fee - feeReturned`. `feeBearer = HQ` 면 `0`(수수료를 몰라도 계산).
  - 차액 = (`branchPaid` 면 `-refunded`, 아니면 `captured - refunded`) - 지점 부담 수수료. `refunded` 는 `manualRefund` 를 포함한다.
  - `payToBranch`(본점이 지점에 줄 금액) = 차액이 양수일 때 그 값, `dueFromBranch`(지점이 본점에 낼 금액) = 차액이 음수일 때 그 절댓값. 나머지 한쪽은 `0`.
  - 지점이 부담할 수수료를 모르면(`fee = null`) 둘 다 `null` 이다.
- **수수료 부담:** 레거시 `rows[].feeBearer` 는 `BRANCH`(기본)·`HQ`, 신규는 항상 `BRANCH`.
- **지점 선지급:** 레거시 `rows[].branchPaid` 가 `true` 면 본점이 수수료를 떼기 전 결제액을 지점에 이미 준 건이라 수수료만 남는다. 본점이 고객에게 환불했으면 환불액도 지점이 본점에 낼 금액이다(예: `$100` 환불, 수수료 전액 반환 → `dueFromBranch = 100`). 신규는 항상 `false`.
- **환불 예정:** 레거시 `rows[].refundPending` 이 `true` 면 아직 고객에게 환불하지 않은 금액을 이미 환불한 것으로 보고 계산한다. `payToBranch = 0`, `dueFromBranch` = 남을 수수료(본점 부담이면 `0`).
  - 남을 수수료 = `fee - feeReturned - 환불할 금액의 3%`(0 미만이면 `0`). 3% 는 Squarespace 가 환불할 때 돌려주는 몫이라 `stripe` 만 빼고, 다른 결제사는 더 돌아오지 않는 것으로 본다. 예: `$100`, 수수료 `7.70` → `4.70`.
  - `captured`·`refunded`·`fee`·`feeReturned` 는 실제 값 그대로다. 전액 환불되면 `false` 로 내려가고 실제 값으로 계산한다. 신규는 항상 `false`.
- **합계:** `totals` 는 통화마다 1건이고 레거시와 신규를 합친다. 다른 통화끼리 더하지 않는다. `payToBranch` 와 `dueFromBranch` 는 따로 더하고 서로 상계하지 않는다. `fee` 는 지점 부담 수수료(`fee - feeReturned`, 환불 예정 건은 남을 수수료) 합계다(`rows[].fee` 는 결제 때 나간 수수료 전체). `hqFee` 는 본점이 부담한 건의 같은 수수료 합계이고 수수료를 아는 건만 더한다. 지점 부담 수수료를 모르는 건은 `fee`·`payToBranch`·`dueFromBranch` 에서 빠지고 `feeUnknownCount` 로 세며, 매입액·환불액에는 포함한다.
- **지점:** 권한 밖 지점은 `403 FORBIDDEN_BRANCH`. `branchId = null`(`지점 미지정`)은 `ADMIN` 이 `branchIds` 없이 조회할 때만 준다. 지점 이동 원래 예약에 연결된 레거시 결제도 빼지 않는다.
- **결제사:** `rows[].source`(`stripe`·`paypal`·`eximbay`)는 `ADMIN` 에게만 주고 그 밖은 `null`(예약 상세 `payments[].provider` 와 같은 규칙).
- **연결 상태:** 레거시 `rows[]` 는 `chargeId` 와 `mapping`(`LINKED` 예약 연결 · `MANUAL` 직접 입력 · `UNMAPPED` 미연결 · `EXCLUDED` 정산 제외)을 준다. 신규는 둘 다 `null`. `EXCLUDED` 는 `ADMIN` 의 `rows` 에만 나오고 합계에서 빠지며 `finalFee`·`payToBranch`·`dueFromBranch` 는 `0` 이다. `customerName`·`customerEmail` 은 `ADMIN` 에게만 주고 그 밖은 `null`.
- **편집용 값:** 레거시 `rows[]` 의 `pax`·`note`·`manualRefund`(`{ amount, refundedAt }` 또는 `null`)는 콘솔 편집 창을 채우는 값으로 `ADMIN` 에게만 주고 그 밖은 `null`. `reservedDate` 는 연결된 예약의 방문일, 없으면 직접 입력한 방문일이다. `refunded` 는 `manualRefund` 를 포함하고 `refundedAt` 은 둘 중 늦은 시각이다.
- **최종 수수료:** `rows[].finalFee` 는 합계에 들어가는 수수료다. 돌려받은 수수료를 뺀 값이고, `환불 예정` 이면 돌려받을 금액까지 뺀 예상값이다. 본점 부담 건도 값을 주고(합계는 `hqFee`), 모르면 `null`.
- **지점 목록:** `branches` 는 조회 범위의 지점을 결제가 없어도 모두 준다(`totals: []`, 노출 순서). `지점 미지정` 은 합계가 있을 때만 맨 뒤에 붙는다.
- **정렬:** `rows` 는 정산 기준일 최신순, 같은 날이면 결제 시각 최신순. *(건수가 적어 페이지 나눔 없음)*

**`GET /admin/settlements` Response (`200 OK`)** — 금액은 형식 예시, `rows` 는 1건만 표시

```json
{
  "data": {
    "period": { "from": "2026-12-01", "to": "2026-12-31" },
    "branches": [
      {
        "branchId": "11111111-1111-4111-8111-111111111105",
        "branchNameKo": "왕비집 종로점",
        "totals": [
          { "currency": "USD", "count": 3, "captured": 400, "refunded": 200, "fee": 13.8, "hqFee": 0, "payToBranch": 190.9, "dueFromBranch": 4.7, "feeUnknownCount": 1 }
        ]
      }
    ],
    "rows": [
      {
        "kind": "NEW",
        "source": "stripe",
        "branchId": "11111111-1111-4111-8111-111111111105",
        "reservationId": "22222222-2222-4222-8222-222222222222",
        "reservationCode": "WBJ-XXXXXX",
        "reservedDate": "2026-12-25",
        "settlementDate": "2026-12-25",
        "chargedAt": "2026-12-25T12:00:00.000Z",
        "refundedAt": null,
        "captureReason": "NO_SHOW",
        "currency": "USD",
        "captured": 200,
        "refunded": 0,
        "fee": 9.1,
        "feeReturned": 0,
        "feeBearer": "BRANCH",
        "branchPaid": false,
        "refundPending": false,
        "finalFee": 9.1,
        "payToBranch": 190.9,
        "dueFromBranch": 0,
        "chargeId": null,
        "mapping": null,
        "customerName": null,
        "customerEmail": null,
        "pax": null,
        "note": null,
        "manualRefund": null
      }
    ]
  }
}
```

**`PATCH /admin/settlements/charges/:chargeId` (`ADMIN`)** — 레거시 결제 1건을 예약이나 지점에 연결한다.

| `mapping` | 필수 | 선택 | 결과 |
|---|---|---|---|
| `LINKED` | `reservationId` | `note` | 예약 연결, 지점 = 예약의 지점 |
| `MANUAL` | `branchId` | `customerName`·`visitDate`·`pax`·`note` | 예약 없이 지점만 지정 |
| `EXCLUDED` | `note` | — | 정산 합계에서 제외 |
| `UNMAPPED` | — | — | 연결 해제 |

- 모든 경우에 `manualRefund: { "amount": 100, "refundedAt": "2025-10-31" }` 또는 `null`(삭제)을 함께 보낼 수 있다. 보내지 않으면 그대로 둔다. 전체 환불액이 결제액을 넘으면 `400 VALIDATION_ERROR`.
- 모든 경우에 `feeBearer`(`BRANCH`·`HQ`)와 `branchPaid`(`true`·`false`)를 함께 보낼 수 있다. 보내지 않으면 그대로 둔다.
- 모든 경우에 `refundPending`(`true`·`false`)을 함께 보낼 수 있다. 환불할 금액이 남아 있지 않은데 `true` 로 보내거나, `branchPaid` 와 둘 다 `true` 가 되면 `400 VALIDATION_ERROR`. 보내지 않으면 그대로 둔다.
- 모든 경우에 `fee`(숫자 또는 모르면 `null`)를 함께 보낼 수 있다. API 로 수수료를 조회할 수 없는 `eximbay` 결제만 되고 그 밖은 `400 VALIDATION_ERROR`. 돌려받은 수수료(`feeReturned`) 이상, 결제액 이하여야 한다. 보내지 않으면 그대로 둔다.
- 선택 항목도 보내지 않으면 그대로 두고 `null` 이면 지운다. 다만 방문일·인원은 `MANUAL` 에만 남고 다른 상태로 바꾸면 지워진다.
- `LINKED` 는 직원 노출 상태(`CONFIRMED`·`NO_SHOW`·`CANCELLED`) 예약만 된다. 그 밖은 `404`.
- 연결을 풀면(`UNMAPPED`) 다시 적재해도 자동으로 연결하지 않는다.
- 없는 결제·예약·지점은 `404`. 응답은 갱신된 `rows[]` 1건.
- 연결할 예약은 기존 `GET /admin/reservations` 검색을 쓴다. 방문 3년이 지나 이름이 마스킹된 예약은 이름으로 찾을 수 없어 예약번호나 방문일로 찾는다.
- 감사 로그 `SETTLEMENT_CHARGE_MAPPED`(결제 ID·이전/이후 상태·지점·수수료 부담·선지급·환불 예정·수수료, 고객 이름·이메일 제외).

### 8.5.2 정산 확정·정산서·완료 (`/api/v1/admin/settlements`, api 1.15.0)

규칙은 [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 7.2절. 달은 `YYYY-MM`.

| Method | Path | 권한 | 설명 |
|---|---|---|---|
| `GET` | `/months` | `MANAGER` | 달마다 예약금 결제(`payments`, 정산 제외 건 빼고 정산 기준일로 집계)·미연결·미확정·확정·완료 건수 (월 현황판) |
| `POST` | `/confirm` | `ADMIN` | 확정. `dryRun: true` 면 저장하지 않고 같은 응답 |
| `GET` | `/statements?from=YYYY-MM&to=YYYY-MM&branchIds=` | `MANAGER` | 확정·완료된 정산과 건별 내역(정산서 원본) |
| `POST` | `/statements/pay` | `ADMIN` | 완료 처리 `{ "ids": ["<uuid>"], "paidOn": "2027-01-05", "note": null }` |
| `POST` | `/statements/unpay` | `ADMIN` | 완료 취소 `{ "ids": ["<uuid>"], "reason": "..." }` |
| `POST` | `/statements/cancel` | `ADMIN` | 확정 취소 `{ "ids": ["<uuid>"], "reason": "..." }`. `PAID` 이거나, 이후 정산에 조정이 있거나, 들어 있는 결제가 예약 삭제로 지워졌으면 `409` |

**월 현황 `GET /months`** — 기간·지점 필터 없음. `MANAGER` 는 할당 지점만 센다.

```json
{ "data": { "unmappedTotal": 32, "months": [{ "month": "2026-10", "unmapped": 2, "unconfirmed": 5, "confirmed": 0, "paid": 0, "ended": true }] } }
```

- `months`: 결제(정산 제외 건은 빼고)나 정산이 있는 첫 달부터 이번 달(KST)까지 빠짐없이. 이후 달은 미연결 결제가 있을 때만 넣어 `unmapped` 의 합이 항상 `unmappedTotal` 과 같다.
- `unmapped`·`unmappedTotal`: 정산일 기준 미연결 결제 건수(`GET /admin/settlements` 의 `unmapped.total` 과 같은 기준). `ADMIN` 이 아니면 `null`.
- `unconfirmed`: 그 달 하나만 미리보기했을 때 나오는 지점 수. 확정이 막힌 지점과 조정만 있는 지점도 센다. 끝나지 않은 달은 `0`.
- `confirmed`·`paid`: 상태가 `CONFIRMED`·`PAID` 인 정산의 지점 수. `ended`: 끝난 달인지.

**확정 요청** — `branchIds` 가 없으면 모든 지점. 이미 확정한 지점·달은 건너뛴다. `months` 가 없으면(미리보기 전용) 끝났고 확정하지 않은 달 중 금액이 있는 모든 달.

```json
{ "dryRun": false, "branchIds": ["<uuid>"], "months": [{ "month": "2026-11", "rateDate": "2026-11-30", "rates": { "USD": 1450.5 } }],
  "expected": [{ "month": "2026-11", "branchId": "<uuid>", "payToBranchKrw": 0, "dueFromBranchKrw": 27268 }] }
```

- `expected`(선택): 미리보기에서 본 `items` 의 금액. 실제 확정 때 다시 계산한 결과와 비교해 빠지거나 더 있거나 금액이 다르면 `409 SETTLEMENT_CHANGED`(`items` = 다시 계산한 결과)이고 저장하지 않는다. `dryRun` 에서는 무시한다.

**응답** — `items[].status` 는 `READY`·`BLOCKED`·`CONFIRMED`(이번에 확정됨). 원화 값은 환율이 없으면 `null`.

```json
{ "data": {
  "months": [{ "month": "2026-11", "currencies": ["USD"], "rateDate": "2026-11-30", "rates": { "USD": 1450.5 }, "unmappedCount": 0 }],
  "items": [{ "month": "2026-11", "branchId": "<uuid>", "branchNameKo": "왕비집 명동2호점", "status": "READY",
    "amounts": [{ "currency": "USD", "payToBranch": 0, "dueFromBranch": 18.8 }],
    "payToBranchKrw": 0, "dueFromBranchKrw": 27268, "count": 4, "adjustmentCount": 0,
    "blockers": [{ "reason": "FEE_UNKNOWN", "reservationCode": "WBJ-XXXXXX", "chargeId": null }] }]
} }
```

- `reason`: `FEE_UNKNOWN`·`REFUND_PENDING`. 실제 확정에서 막힌 건이 있으면 `409`(`details.items`), 끝나지 않은 달은 `400`, 이미 확정한 지점·달은 건너뛰고 남은 것이 없을 때만 `409`, `rateDate` 나 필요한 통화의 환율이 없으면 `400`. 하나라도 실패하면 아무것도 저장하지 않는다. 금액도 조정도 없는 지점·달은 건너뛴다. 조정만 있는 지점은 마지막으로 끝난 달에만 나온다.
- `details.reason`: `MONTH_NOT_ENDED`·`RATE_REQUIRED`(`month`·`currency`)·`SETTLEMENT_UNMAPPED`(`months` = `{ month, count }`, 확정하려는 달에 지점 미연결 결제가 있음)·`SETTLEMENT_BLOCKED`·`SETTLEMENT_ALREADY_CONFIRMED`(`items` = `{ branchId, month }`)·`SETTLEMENT_CHANGED`(`items`)·`SETTLEMENT_STATUS`(`status`)·`SETTLEMENT_ADJUSTED_LATER`(`month`)·`SETTLEMENT_PAYMENT_DELETED`(확정 취소: 다시 확정하면 지워진 결제의 금액이 빠지므로 거부).
- `months[].currencies` 는 환율을 입력해야 하는 통화만이다(`KRW` 와, 이전 확정 환율을 쓰는 조정은 제외). 환율은 1단위당 원화(`JPY` 도 1엔 — 콘솔은 100엔 고시 환율을 받아 100으로 나눠 보낸다), 소수 4자리까지. 미리보기에서 환율을 보내지 않으면 같은 달을 확정한 다른 지점의 환율을 채워 준다. 실제 확정에는 항상 보내야 한다.
- `/pay`·`/unpay`·`/cancel` 는 정산서 1~200건(`ids`)을 한 트랜잭션으로 처리하며 하나라도 실패하면 아무것도 바꾸지 않는다(취소는 최근 달부터). 응답은 바뀐 정산서 목록(`{ "data": [ … ] }`, 아래 형태)이다. `/cancel` 의 `status` 는 `CANCELLED` 이고, 취소한 정산은 목록에 나오지 않는다. 상태가 맞지 않으면 `409`, 없는 ID 는 `404`.
- **정산서 응답** `data[]`: `{ id, branchId, branchNameKo, month, status, rates, rateDate, amounts[], payToBranchKrw, dueFromBranchKrw, confirmedAt, confirmedByName, paidOn, paidNote, items[] }`. `items[]`: `{ kind: "CHARGE"|"ADJUSTMENT", originMonth, reservationCode, visitDate, chargedAt, refundedAt, currency, captured, refunded, fee, feeBearer, branchPaid, payToBranch, dueFromBranch, rate, payToBranchKrw, dueFromBranchKrw }`. `fee` 는 돌려받은 수수료를 뺀 최종 수수료이고, 본점 부담 건에서 모르면 `null`. `paidNote` 는 `ADMIN` 에게만 주고 그 밖은 `null`(아래 `statements[]` 도 같음). 고객 이름·이메일·결제사는 없다.
- **`GET /admin/settlements` 추가 필드:** `statements[]`(기간 안의 확정·완료 정산, 위와 같되 `items` 대신 `changedCount` — 확정 후 금액이 달라져 다음 정산에 조정될 건수), `pendingAdjustments[]`(`{ month, branchId, count }` — 지금 `month` 를 확정하면 들어갈 `이전 달 조정` 건수. `month` 는 기간이 마지막으로 끝난 달 전체를 포함하면 그 달, 아니면 기간이 끝난 달 하나 전체일 때 그 달. 확정을 막는 건 포함, 조회 범위의 지점 중 아직 확정하지 않은 곳만, 그 밖은 빈 배열), `unmapped`(`ADMIN` 만, 그 밖은 `null`): `{ "total": 32, "inPeriod": 5, "years": [{ "year": 2025, "count": 14 }] }` — `total`·`years` 는 선택한 기간과 상관없는 전체 미연결 건수(정산일 기준 연도), `inPeriod` 는 그중 정산일이 `from`~`to` 안인 건수. 모두 지점 필터와 상관없다.
- 감사 로그 `SETTLEMENT_CONFIRMED`·`SETTLEMENT_PAID`·`SETTLEMENT_UNPAID`·`SETTLEMENT_CANCELLED`.

### 8.6 레거시 예약 CSV 업로드 (`/api/v1/admin/migration/reservations`)

| Method | Path | 최소 권한 | 설명 |
|---|---|---|---|
| `POST` | `/admin/migration/reservations` | **슈퍼 관리자** (`ADMIN` + `is_super_admin = true`) | 레거시 GAS 어드민 `reservation` 시트 CSV를 미리보기(`preview`, 롤백) 또는 적재(`apply`, 커밋) |

- **권한:** 슈퍼 관리자(`role = ADMIN` + `admin_users.is_super_admin = true`, 5.2절)만 허용한다. 그 외 `ADMIN`은 `403 FORBIDDEN_SUPER_ADMIN_ONLY`, `MANAGER`/`VIEWER`는 `403 FORBIDDEN`. 부트스트랩 계정(`BOOTSTRAP_ADMIN_EMAIL`)은 로그인·배포 마이그레이션 시 자동 부여되고, 추가 슈퍼 관리자는 콘솔 사용자 관리에서 부여한다(8.3절). 콘솔은 `GET /admin/auth/me`의 `isSuperAdmin`으로 **마이그레이션** 메뉴를 표시한다. CSRF(Origin)·관리자 Rate Limit은 다른 관리자 쓰기 API와 같다.
- **요청 본문 (JSON, 라우트 본문 상한 10 MB — 기본 1 MB):** `{ "mode": "preview" | "apply", "csv": "<reservation.csv 원문 텍스트>", "krwPerUsd"?: 1400, "paxOverrides"?: { "<legacy id>": 12 } }`. 콘솔은 선택한 파일을 텍스트로 읽어 `csv`에 담는다(multipart 미사용).
  - `krwPerUsd`(선택, 양수): **실행일 기준** 원/USD 환율 1개. 원화 의심 금액(`deposit_amount >= 1000`)이 있으면 `apply`에 필수다. 모든 원화 건에 같은 환율을 적용해 `usd = round(krw / krwPerUsd, 2)`를 `reservations.deposit_amount`와 이관 `VOIDED` 결제의 `authorized_amount`에 저장하고, 관리자 메모(`internal_notes`)에 `[이관] 예약금 원화 ₩150,000 수령 (2026-12-06 기준 환율 ₩1,400/USD → $107.14)` 줄을 덧붙인다(기존 메모가 있으면 다음 줄, 날짜는 서버의 실행일 KST). 외부 환율 API는 쓰지 않는다.
  - `paxOverrides`(선택, 값은 정수 1~100): `pax` 칸에 전화번호 형식 값이 든 행(`paxNeedsInput`)의 실제 인원. 해당 행은 `pax = 입력값`으로 적재하고, 원본 값은 `phone_number`가 비어 있으면 `guest_phone`으로 옮기며(전화번호 정규화 동일) 이미 있으면 기존 전화번호를 유지한다. 관리자 메모에 `[이관] 원본 인원 칸의 전화번호 형식 값(9064206576)을 전화번호로 옮김, 인원 12명은 이관 시 입력` 또는 `[이관] 원본 인원 칸에 전화번호 형식 값(9064206576)이 있어 메모로 보존(기존 전화번호 유지), 인원 12명은 이관 시 입력` 줄을 덧붙인다.
- **컬럼 검증(파일 전체):** 헤더는 이름으로 찾는다(공백 제거, 순서 무관, 추가 컬럼 무시). 필수 `id`·`branch_id`·`reservation_date`·`customer_name`·`pax`·`status` + `booking_request_date`/`created_at` 중 1개. 선택 `phone_number`·`email`·`notes`·`internal_notes`·`private_notes`·`deposit_status`·`deposit_amount`·`created_at`·`updated_at`. 나머지(`response_id`·`email_thread_id`·`calendar_id`·`event_id`·`is_read`·`message_sent_at`·`deposit_paid_at`·`deposit_refund_at` 등)는 무시한다.
- **행 처리:** `data-model.md` 8.2~8.4절 CLI와 같은 함수다(원화 환산·`pax` 전화번호 처리는 8.3절. 메모 줄은 신규 적재 시에만 쓰므로 재업로드해도 중복되지 않음. 상태 매핑, 10분 단위가 아닌 시각은 정시로 보정해 `corrected`로 보고, 행 단위 거부, 기존 UUID 유지 `ON CONFLICT DO NOTHING`, 예약금은 새로 적재된 예약에만 `legacy_squarespace` 결제 행 생성 — 방문일이 실행일(KST) 당일 이후인 `confirm` 은 `CAPTURED`, 지난 방문의 `confirm` 과 `refund` 는 `VOIDED`). **이미 이관된 예약의 예약금 정정:** 예약이 이미 있고, DB 방문일이 실행일 당일 이후이고, CSV `deposit_status = confirm` 이고, 예약·`legacy_squarespace` 결제 건이 모두 `VOIDED` 인 행만 결제 건 `CAPTURED`(`captured_amount = authorized_amount`)·예약 `depositStatus = CAPTURED` 로 고친다. 다른 컬럼(이름·인원·메모·상태·`version`)은 건드리지 않는다(data-model.md 8.2절). **이관 표시:** 모든 이관 예약의 `private_notes` 첫 줄은 `[이관] 레거시 예약` 이다. 신규 적재는 표시 줄(+ 원문이 있으면 다음 줄에 원문), 이미 있는 예약은 현재 `private_notes` 에 그 줄이 없을 때만 맨 앞에 붙이고(콘솔에서 고친 메모 유지) `private_notes`·`updated_at` 외에는 바꾸지 않는다(`version` 그대로, 재업로드해도 한 번만). 시드는 실행하지 않으므로 `branches`에 없는 `branch_id` 행은 거부한다. 같은 파일을 다시 올리면 `inserted: 0`, 기존 건은 `existing`으로 보고한다. 고객 메일·텔레그램은 발송하지 않는다.
- **고객당 방문 예정 예약 1건:** 미래 방문의 `CONFIRMED` 로 적재될 행이 같은 고객(정규화 이메일 또는 전화번호, 빈 값 제외)의 두 번째 방문 예정 예약이 되면 행 단위로 거부한다(`rejected` 사유 `guest already has an upcoming reservation (same email or phone)`). DB에 이미 있는 방문 예정 활성 예약이 우선이고, 다음은 시트에서 먼저 나온 행이다. 같은 `id` 로 이미 적재된 예약은 자기 자신을 막지 않는다. 지난 방문·취소 행은 이력이라 검사하지 않는다.
- **`preview` / `apply`:** 둘 다 하나의 트랜잭션에서 같은 INSERT를 실행하며 `preview`는 끝에서 롤백한다(DB 제약 위반까지 미리보기에서 드러남). `apply`만 감사 로그 `LEGACY_RESERVATION_IMPORT`(`target_type = 'RESERVATION'`, `target_summary` = `레거시 예약 가져오기 · 신규 N건 · 기존 N건 · 거부 N건`, `changes_json`은 `rows`·`inserted`·`existing`·`rejected`·`paymentsInserted`·`krwConverted`·`depositCorrected`·`privateNoteMarked` 건수, 예약금 정정 예약 ID `depositCorrectedIds`·이관 표시 예약 ID `privateNoteMarkedIds`(각각 있을 때만)와 적용 환율 `krwPerUsd`만)를 같은 트랜잭션에 남긴다. `apply`가 실패하면(400·422) 트랜잭션 밖에서 `status = 'FAILURE'`, `details` = 오류 코드, `changes_json` = 오류 코드·세부값(누락 컬럼명·레거시 ID·건수, PII 없음)으로 따로 기록한다.
- **업로드 데이터 취급:** CSV는 요청 처리 중 메모리에서만 다루며 디스크(임시 파일 포함)·DB·로그에 남기지 않는다. 요청 로그는 본문을 기록하지 않고, DB 오류는 쿼리 파라미터(고객 정보)가 담긴 드라이버 메시지 대신 `422 LEGACY_IMPORT_FAILED`(`details.dbCode`·`constraint`만)로 변환한다(보안 정책 4.5절).

**`POST /admin/migration/reservations` Response `200 OK`**
```json
{
  "data": {
    "mode": "preview",
    "rows": 9,
    "inserted": 5,
    "existing": 0,
    "rejected": [{ "row": 6, "id": "aaaaaaaa-0000-4000-8000-000000000005", "reasons": ["unknown branch_id \"00000000-0000-4000-8000-000000000999\""] }],
    "paymentsInserted": 2,
    "byStatus": { "CONFIRMED": 4, "CANCELLED": 1 },
    "depositAmounts": { "count": 3, "min": 100, "max": 150000, "sum": 150220 },
    "krwSuspects": [{ "row": 5, "id": "aaaaaaaa-0000-4000-8000-000000000004", "amount": 150000 }],
    "krwRateRequired": true,
    "krwConverted": 0,
    "paxNeedsInput": [{ "row": 7, "id": "aaaaaaaa-0000-4000-8000-000000000006", "value": "9064206576" }],
    "corrected": [{ "row": 9, "id": "aaaaaaaa-0000-4000-8000-000000000008", "from": "18:15", "to": "18:00" }],
    "phoneUnparsed": 1,
    "depositCorrections": [{ "id": "aaaaaaaa-0000-4000-8000-000000000001", "reservationCode": "WBJ-7B6GTZ", "branch": "myeongdong-central", "visitDate": "2026-12-20", "amount": 120 }],
    "pastVisitDepositConfirm": 3,
    "privateNoteMarkers": [{ "id": "aaaaaaaa-0000-4000-8000-000000000002", "reservationCode": "WBJ-3KQ8MX" }]
  }
}
```
- `rows`: 빈 줄을 뺀 데이터 행 수. `rejected[].row`는 시트 행 번호(헤더 = 1행). `byStatus`는 적재 대상 행의 신규 상태별 건수, `krwSuspects`는 `deposit_amount >= 1000`(원화 의심, `amount`는 원화 원문, `krwPerUsd`를 주면 변환값 `usd` 포함), `krwRateRequired`는 원화 의심 건이 있는데 환율이 없을 때 `true`(이때 금액은 변환하지 않은 원문으로 보고하고 `apply`는 거부), `krwConverted`는 변환 건수이며 `depositAmounts`는 변환 후 USD 값 기준이다. `paxNeedsInput`은 `pax`가 전화번호 형식(정수 1~100이 아니고 전화 문자만으로 숫자 7자리 이상)인데 `paxOverrides`에 값이 없는 행(`value`는 원본 값)으로, 적재 대상·`rejected` 어디에도 넣지 않는다. 그 밖의 잘못된 `pax`(0, 500, `abc` 등)는 종전대로 `rejected`. `depositCorrections`는 이미 이관된 예약 중 예약금을 `VOIDED` → `CAPTURED` 로 고치는(`preview`) / 고친(`apply`) 건(방문일 순, `branch` 는 지점 slug, `amount` 는 USD), `pastVisitDepositConfirm`은 적재 대상 행 중 방문일이 실행일(KST) 이전인 `deposit_status = confirm` 건수(정보용, 변경 없음), `privateNoteMarkers`는 이미 이관된 예약 중 `private_notes` 에 `[이관] 레거시 예약` 줄을 붙이는(`preview`) / 붙인(`apply`) 건(ID 순, 예약 ID·예약번호만)이다. `legacyDepositPending`(v0.16.0)은 `deposit_status = pending` 인 9인 이상 확정 예약 중 결제 기한 전이라 `DEPOSIT_PENDING` + 결제 링크 메일로 바꾸는/바꾼 건(`{ id, reservationCode, branch, visitDate, amount, existing }`, 방문일 순, `existing` 은 재업로드 보정), `legacyDepositManual` 은 같은 조건이지만 방문일·기한이 지났거나 이메일이 없어 메일 없이 `DEPOSIT_PENDING` 으로만 바꾸는 건(`reason`: `PAST_VISIT`·`DEADLINE_PASSED`·`NO_EMAIL`, 자동 취소 없음)이다([data-model.md](../architecture/data-model.md) 8.2절). 응답에는 고객 이름·이메일을 넣지 않는다(`paxNeedsInput.value`는 담당자 확인용 원본 셀 값).

| 오류 | 조건 |
|---|---|
| `400 LEGACY_CSV_MISSING_COLUMNS` | 필수 헤더 누락 — `details.missingColumns: string[]` (생성 시각 컬럼 둘 다 없으면 `"booking_request_date\|created_at"`) |
| `400 LEGACY_CSV_EMPTY` | 빈 파일 또는 데이터 행 없음 |
| `400 LEGACY_KRW_RATE_REQUIRED` | `apply`인데 원화 의심 건이 있고 `krwPerUsd` 없음 — `details.count` (전체 롤백. `preview`는 `200` + `krwRateRequired: true`) |
| `400 LEGACY_PAX_INPUT_REQUIRED` | `apply`인데 `paxNeedsInput` 행이 남음 — `details.ids: string[]` (전체 롤백. `preview`는 `200`) |
| `400 VALIDATION_ERROR` | `mode`·`csv` 누락·형식 오류, `krwPerUsd`가 양수가 아님, `paxOverrides` 값이 정수 1~100 밖 |
| `403 FORBIDDEN_SUPER_ADMIN_ONLY` / `403 FORBIDDEN` | 슈퍼 관리자 아님 / `ADMIN` 미만 |
| `413` | 본문 10 MB 초과 |
| `422 LEGACY_IMPORT_FAILED` | DB 오류로 전체 롤백 — `details.dbCode`(PostgreSQL SQLSTATE)·`constraint` |

---

## 9. 외부 Webhook API (`/api/v1/webhooks/...`)

Webhook 엔드포인트는 외부 서비스의 비동기 재전송을 고려해 **이벤트 ID 기준 멱등성(Idempotency)** 을 보장한다.

| Method | Path | 검증 방식 | 처리 내용 |
|---|---|---|---|
| `POST` | `/api/v1/webhooks/stripe` | `Stripe-Signature` 원문 서명 검증 (`STRIPE_WEBHOOK_SECRET`) | 결제 상태 비동기 동기화 (Stripe) |
| `POST` | `/api/v1/webhooks/paypal` | PayPal Webhook 서명 헤더 검증 (`PAYPAL-TRANSMISSION-SIG` 등 + `PAYPAL_WEBHOOK_ID`) | 결제 상태 비동기 동기화 |
| `POST` | `/api/v1/webhooks/brevo` | Brevo Webhook Secret / IP 화이트리스트 검증 | 이메일 도달/바운스 상태 반영 |

> **매장 직원 텔레그램 자동 알림 (Outbound Bot API):** 백엔드에서 Telegram Bot API(`sendMessage`)로 매장·본사 직원 채널에 비동기 자동 발송하고 모든 시도를 `telegram_logs`에 기록한다.
> - **예약 이벤트 (신규 확정·변경·취소·정상 예약금 해제·승인):** 해당 지점 채널(`branches.telegram_chat_id`) + 본사 예약 채널(`telegram_channels.HQ`) **2곳 동시 발송** (지점 채널 미설정 시 예약 채널 단독 발송)
> - **조치 필요 경보:** 시스템알림(`telegram_channels.ALERT`, 미설정 시 통합 예약알림 폴백)으로 `[어드민]`(가입 신청 승인대기·7일째 승인대기·승인·거절)·`[예약]`(고객 메일 반송·예약금 지연 승인 자동 해제·가승인 미확정), DEV 채널(`TELEGRAM_CHAT_ID_TEST`, 운영은 `[PROD]` 접두어, 미설정 시 시스템알림)로 `[서버]`(API 시작/종료·설정 경고·호스트·DB 백업)·`[배치]`(자동 작업 실패·알림 발송 작업 최종 실패)·`[예약]`(PG·DB 불일치·가승인 만료) 발송. 제목은 `[분류] 대상 - 상태` (notification-and-template-policy.md 1.2절). 예약금 매입 거절·환불·저장 카드 가승인 재시도 중단은 지점·통합 예약알림 예약 메시지로 발송(v1.2.0) — 정본: [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 1.2·2절
> - 알림 발송 실패가 예약 트랜잭션을 롤백하지 않으며, 실패 시 `telegram_logs`(→ 파생 `telegramStatus`) 및 `activity_logs`에 기록하고 `process-outbox` 잡이 재시도한다(텔레그램 수동 재발송은 v0.10.1 에서 삭제).

### 9.1 `POST /api/v1/webhooks/paypal`
처리 대상 이벤트 (구독 필수: `CHECKOUT.ORDER.APPROVED` 및 아래 `PAYMENT.*` 이벤트; 해당 `reservation_payments` 행을 갱신한 뒤 예약의 단일 활성 결제 건 상태에 따라 `reservations.deposit_status`를 동기화하며, 증원 재가승인(교체)으로 이미 대체된 기존 결제 건의 이벤트는 그 행만 갱신하고 예약 상태는 바꾸지 않음):
- `CHECKOUT.ORDER.APPROVED` → 고객이 승인했으나 `authorize` 호출이 도착하지 않은 주문을 서버가 직접 완결한다. 대상 예약이 `PENDING_PAYMENT`(또는 `INCREMENTAL` 주문이 `CREATED`)이고 TTL 이내이면 4.4절(또는 4.7절)과 동일한 authorize·검증·확정·확정 메일 발송을 수행한다. 이미 확정되었거나 TTL이 지난 주문은 아무 처리 없이 `200 OK`를 반환한다.
- `PAYMENT.AUTHORIZATION.CREATED` → (지연 승인 안전망 — `authorize` 경로는 TTL 경과 시 PayPal authorize를 호출하지 않으므로 정상적으로는 발생하지 않음) 대상 예약(`PENDING_PAYMENT`) 또는 증원 재가승인 주문(`INCREMENTAL`)이 이미 TTL 만료(`EXPIRED`)·취소(`CANCELLED`)된 경우 카드 홀드 방치 방지를 위해 `PAYMENT_VOID` outbox 작업으로 해제하고 감사 로그 기록(재가승인 주문 지연 승인 해제 시 기존 확정 예약·기존 가승인 영향 없음)
- `PAYMENT.AUTHORIZATION.VOIDED` → 해당 `reservation_payments.status = "VOIDED"` 반영, 예약의 활성 결제 건이 해제된 경우 `reservations.deposit_status = "VOIDED"`
- `PAYMENT.CAPTURE.DENIED` → 비동기로 거절된 승인 건을 `CAPTURE_DECLINED`로 반영하고 결제 정책 4.6.0절에 따라 처리
- `PAYMENT.CAPTURE.COMPLETED` → 해당 `reservation_payments.status = "CAPTURED"` 및 `seller_receivable_breakdown` 기반 `provider_fee`·`net_amount` 반영 및 `reservations.deposit_status = "CAPTURED"`
- `PAYMENT.CAPTURE.REFUNDED` → 수신한 환불 금액을 `reservation_payments.refunded_amount`에 반영하고 전액 환불(`refunded_amount >= captured_amount`) 시 `status = "REFUNDED"`, 50% 등 부분 환불(`0 < refunded_amount < captured_amount`) 시 `status = "PARTIALLY_REFUNDED"`로 동기화한 뒤, `reservations.deposit_status`를 `"REFUNDED"` 또는 `"PARTIALLY_REFUNDED"`로 갱신
- `PAYMENT.AUTHORIZATION.EXPIRED` → 해당 `reservation_payments.status = "EXPIRED"` 반영, 예약의 활성 결제 건인 경우 `reservations.deposit_status = "EXPIRED"` (날짜 연기 재가승인 규칙상 방문·노쇼 처리 전 만료는 발생하지 않아야 하므로 이상 상황으로 DEV 채널 `[예약] 예약금 - PayPal 가승인 만료` 알림)

이미 처리된 `event.id`는 재처리 없이 `200 OK`(`duplicate: true`)를 반환한다. 서명 검증 실패 시 `401 UNAUTHORIZED`를 반환한다.

**재처리 (v0.14.0, PayPal·Stripe·Brevo 공통):** 이벤트는 `webhook_events` 에 `RECEIVED` 로 저장한 뒤 그 행을 잠근 채(`SELECT … FOR UPDATE`) 처리하고 끝나면 `PROCESSED`/`IGNORED` 로 바꾼다. 처리 중 예외가 나면 `500` 을 반환하고 행은 `RECEIVED` 로 남으므로, 제공사의 재전송이 같은 이벤트를 다시 처리한다(이전엔 `duplicate` 로 끝나 영구 누락). 같은 이벤트가 동시에 두 번 오면 뒤의 요청은 잠금을 기다렸다가 끝난 상태를 보고 `duplicate: true` 를 반환한다.

**결제 행 매칭 및 처리 세부 (구현 확정):**
- `AUTHORIZATION.CREATED`: `resource.supplementary_data.related_ids.order_id`로 결제 행을 찾는다. 이미 `authorization_id`가 기록된 행(정상 `authorize` 완료)과 TTL 이내 `CREATED` 행은 처리하지 않는다(`processed: false`, `authorize` 호출이 처리). 결제 행이 `EXPIRED`·`FAILED`(v0.14.0 — authorize 호출이 실패한 주문에 뒤늦게 생긴 홀드)이거나, `CREATED`인데 `pending_expires_at` 경과 또는 예약이 `EXPIRED`/`CANCELLED`면 `VOID_PENDING` + `PAYMENT_VOID`(예약 `deposit_status` 유지) + `PAYMENT_LATE_AUTH_VOIDED` 감사 로그. `INITIAL` 주문이면 Void 성공 후 `PAYMENT_EXPIRED_VOIDED` 메일 + 시스템알림 `[예약] 예약금 - 지연 승인 자동 해제`.
- `CAPTURE.COMPLETED` / `CAPTURE.DENIED`: `capture_id`(= `resource.id`) 또는 `related_ids.authorization_id`로 결제 행을 찾는다. `COMPLETED`는 결제 행이 아직 `AUTHORIZED`/`CAPTURE_DECLINED`일 때만 `CAPTURED`·금액·`provider_fee`·`net_amount`를 기록하고(`PAYMENT_RECONCILE`), 이미 `CAPTURED`면 비어 있는 수수료만 보충한다. `DENIED`는 `CAPTURE_DECLINED` + `PAYMENT_CAPTURE_DECLINED` + 지점·통합 예약알림 `예약금 매입 거절`.
- `CAPTURE.REFUNDED`: `resource`는 환불 객체이며 `links[rel="up"]`의 마지막 경로가 `capture_id`다. 누적 환불액은 `seller_payable_breakdown.total_refunded_amount`(없으면 기존 `refunded_amount` + 이번 금액, 같은 `refund_id`는 중복 가산하지 않음). 돌려받은 수수료 `seller_payable_breakdown.paypal_fee`는 `refunded_fee`에 누적한다(우리 환불과 같은 `refund_id`면 Outbox 기록 유지).
- `AUTHORIZATION.EXPIRED`: 결제 행이 직전까지 `AUTHORIZED`(활성 가승인)였을 때만 예약 `deposit_status = "EXPIRED"`, `PAYMENT_EXPIRE` 감사 로그.

### 9.1.1 `POST /api/v1/webhooks/stripe` (2026.12.14)
`Stripe-Signature` 헤더(`t=<초>,v1=<HMAC-SHA256>`)를 요청 **원문** 과 `STRIPE_WEBHOOK_SECRET` 으로 검증한다(허용 오차 5분). 비밀값이 없거나 서명이 틀리면 환경과 무관하게 `401`. `webhook_events`(`provider = 'stripe'`, 이벤트 ID 유니크)로 중복을 걸러 `{ ok, duplicate, processed }` 를 반환한다. 이벤트는 PayPal 과 같은 처리 단계로 옮겨 실행한다.

| Stripe 이벤트 | 처리 |
|---|---|
| `payment_intent.amount_capturable_updated` | 카드 가승인이 잡힘: TTL 이 지났거나 죽은 예약이면 즉시 해제 대기열(PayPal `AUTHORIZATION.CREATED` 지연 승인 처리와 동일), 아니면 브라우저가 확정 호출을 못 한 결제 대기 예약을 확정(PayPal `ORDER.APPROVED` 와 동일) |
| `setup_intent.succeeded` | 카드 저장이 끝남(방문 3일 전 가승인 방식): 브라우저가 확정 호출을 못 한 결제 대기 예약을 확정(`deposit_status = 'CARD_SAVED'`) |
| `payment_intent.canceled` | `cancellation_reason` 이 `automatic`(Stripe API 버전 2025-03-31.basil 이전) 또는 `expired`(그 이후) 이면 가승인 만료(`AUTHORIZATION.EXPIRED` 와 동일, `[예약] 예약금 - Stripe 가승인 만료` 알림), 그 외는 해제(`AUTHORIZATION.VOIDED` 와 동일) |
| `charge.refunded` | Stripe 대시보드에서 직접 한 환불 반영(api 1.15.0). 이벤트 금액을 쓰지 않고 결제를 다시 조회해 현재 누적 환불액으로 `refunded_amount`·상태를 맞춘다(PayPal `CAPTURE.REFUNDED` 와 같은 상태 변경). 누적 환불액이 0이거나(예전 API 버전의 부분 매입 잔액 해제) 우리 결제 건이 아니면(Squarespace 주문) 무시한다. 부분 매입인데 정산 거래(`balance_transaction`)를 아직 조회할 수 없어 해제된 잔액과 환불을 구분할 수 없으면 기록하지 않고 오류를 돌려줘 Stripe 가 다시 보내게 한다. 결제자 이름·이메일이 들어 있어 `webhook_events` 에는 결제 ID 만 저장한다. Stripe 대시보드에서 이 이벤트를 구독해야 한다([setup-checklist.md](../checklists/setup-checklist.md)) |
| 그 외 | 저장만 하고 `IGNORED` — 승인은 API 호출 결과로 바로 기록하므로 Stripe 대시보드에서 직접 한 승인은 반영되지 않는다 |

### 9.2 `POST /api/v1/webhooks/brevo`
**Brevo** 의 `delivered`, `hard_bounce`, `soft_bounce`, `blocked` 이벤트를 수신해 **`email_logs`만 갱신** 한다(`reservations`는 갱신하지 않음). 예약의 `emailBounceStatus`는 `email_logs`에서 조회 시 계산되므로(6.4절) 바운스는 관리자 콘솔 바운스 목록 및 상단 알림(Bell)에 즉시 반영되고, 이벤트 도착 순서가 뒤바뀌어도 수신 주소·시각 기준으로 자연스럽게 정합성이 유지된다.

- **인증:** `EMAIL_WEBHOOK_SECRET`이 설정되어 있으면 `X-Brevo-Webhook-Secret: <secret>` 또는 `Authorization: Bearer <secret>` 헤더가 일치해야 하며(상수 시간 비교), 없거나 다르면 `401 UNAUTHORIZED`. `APP_ENV=prod`는 `EMAIL_WEBHOOK_SECRET` 없이 부팅되지 않고, 라우트도 prod에서 시크릿이 없으면 모든 요청을 거부한다. `local`/`dev`에서 시크릿을 비우면 검증 없이 수신한다.

---

## 10. 표준 에러 코드 및 HTTP 상태 코드

| Error Code | HTTP | 발생 상황 |
|---|---|---|
| `VALIDATION_ERROR` | `400` | 필수 파라미터 누락(`policyAgreed`, `requiresAltBranch` 시 `altBranchId` 등), 날짜/이메일/E.164 형식 오류, `notes`·`branchId` 수정 시도(`PATCH /admin/reservations/:id`), 지점 이동 `reason` 5자 미만·원래 지점과 같은 `targetBranchId`, 조회 기간 상한(366일/42일/7일) 초과, 음수 슬롯 정원 |
| `MAX_PAX_EXCEEDED` | `400` | 고객 경로 전역 상한(79명) 또는 지점 `maxPax` 초과 (관리자 수동 예약은 `allowOverbooking` 없이 `maxPax` 초과 시, 또는 100명 초과 시) |
| `DATE_OUT_OF_RANGE` | `400` | 과거 일자 또는 예약 가능 기간(`maxAdvanceDays`, 기본 21일) 초과 날짜 요청 |
| `TURNSTILE_FAILED` | `400` | Cloudflare Turnstile 봇 검증 토큰 누락 또는 실패 |
| `INVALID_REDIRECT_URI` | `400` | OAuth `redirectUri`가 `.env` 화이트리스트와 불일치 |
| `INVALID_OAUTH_STATE` | `400` | OAuth `state` 위조·만료(10분) |
| `BOOKING_SESSION_REQUIRED` | `401` | 예약 세션 토큰(`X-Booking-Session`) 누락·위조·만료 — Turnstile 재실행 후 `POST /public/booking-session`으로 재발급 |
| `UNAUTHORIZED` | `401` | 관리자 미로그인, 세션 만료/무효화, Webhook 서명 검증 실패 |
| `OAUTH_EXCHANGE_FAILED` | `401` | Google·Kakao 인가 코드 교환 실패 또는 프로필 식별자 없음 |
| `FORBIDDEN` | `403` | 역할 권한 부족 (`VIEWER`의 운영 데이터 변경 요청 — 본인 개인 읽음 `POST /admin/reservations/:id/read`·`POST /admin/reservations/read-all` 제외, 비 `ADMIN`의 사용자 관리·지점 `telegramChatId` 수정·`NO_SHOW`/`CANCELLED` → `CONFIRMED` 예외 복구) |
| `FORBIDDEN_SUPER_ADMIN_ONLY` | `403` | 슈퍼 관리자 전용 기능(레거시 CSV 마이그레이션, 슈퍼 관리자 부여·회수 및 슈퍼 관리자 계정 변경)을 일반 `ADMIN`이 요청 |
| `FORBIDDEN_BRANCH` | `403` | 할당되지 않은 지점의 예약/슬롯/통계 접근 시도 |
| `ACCOUNT_PENDING_APPROVAL` | `403` | 간편가입 신청 완료 후 본사 관리자 승인 대기 중 (`PENDING`) |
| `ACCOUNT_REJECTED` | `403` | 가입 신청이 거절된 계정 (`REJECTED`) |
| `ACCOUNT_DISABLED` | `403` | 관리자에 의해 비활성화된 계정 (`DISABLED`) |
| `CSRF_ORIGIN_MISMATCH` / `CSRF_ORIGIN_REQUIRED` | `403` | 관리자 상태 변경 요청의 `Origin`/`Referer`가 허용 목록과 다르거나 없음 |
| `NOT_FOUND` | `404` | 존재하지 않는 지점(`HIDDEN` 지점의 Public 조회 포함)·예약·템플릿 |
| `INVALID_MANAGE_TOKEN` | `404` | 서명이 맞지 않거나 버전이 올라가(관리자 이메일 교정·고객 이메일 수정·PII 마스킹) 폐기된 고객 관리 토큰 |
| `INVALID_PENDING_TOKEN` | `404` | 결제 대기 홀드 해제(`POST /public/reservations/:code/release`)의 `pendingToken` 서명 불일치 또는 예약번호와 토큰의 예약 불일치 |
| `RESERVATION_LOOKUP_FAILED` | `404` | 예약 조회(`POST /public/manage/lookup`) 불일치 — 예약번호 없음·이메일/전화번호 불일치·방문이 지난 예약·노쇼·만료 등 사유와 무관하게 동일한 일반 메시지. 관리 링크 재발송(`POST /public/manage/resend-link`)에서 대상 예약이 없을 때도 같은 코드(v0.12.0) |
| `RESERVATION_PAYMENT_INCOMPLETE` | `409` | 예약 조회 대상이 결제 대기(`PENDING_PAYMENT`) — 확정된 예약 없음, 약 10분 뒤 새로 예약(v0.12.0) |
| `SLOT_FULL` | `409` | 해당 시간대 잔여 예약 가능 팀 수 소진, `slot_overrides`/`slot_defaults` 정원 `0` 마감, 브레이크타임·영업시간 외 시각, 지점 슬롯 목록에 없는 시각 |
| `BRANCH_CLOSED` | `409` | `WALK_IN_ONLY` 지점에 대한 온라인 예약·가용성 조회, 정기 휴무일(`branch_operating_hours.is_closed`, 공휴일은 일요일 행 기준) 예약 시도 |
| `ACTIVE_RESERVATION_EXISTS` | `409` | 고객 신규 예약·고객 이메일 변경, 관리자 수동 생성·전화번호 수정·취소 복구·이메일 교정 시 동일 고객(정규화 이메일 또는 E.164 전화번호 일치)의 방문 예정 활성 예약(`CONFIRMED` + `reserved_at > NOW()` 또는 미만료 `PENDING_PAYMENT`)이 이미 존재 — 기존 예약 정보 미노출 일반 메시지, 관리 링크·예약 조회·링크 재발송 안내 |
| `CUTOFF_EXCEEDED` | `409` | 신규 예약 마감(`bookingCutoffHours`, 기본 6시간 전), 고객 변경 마감(`modifyCutoffMinutes`, 기본 30분 전), 또는 고객 취소 마감(`cancelCutoffMinutes`, 기본 1분 전) 경과 |
| `MODIFY_RESTRICTED_PENALTY_WINDOW` | `409` | 예약금(`AUTHORIZED`) 보유 예약이 D-2 이후 위약금 구간(`daysUntilVisit <= 2`, KST)에 진입하여 고객 날짜 변경(연기) 차단 |
| `DEPOSIT_CHANGE_CONTACT_STORE` | `409` | PayPal 사용 중 (새) 방문일이 21일 넘게 남은 예약에 새 가승인이 필요한 고객 변경(인원 증가, 예약금 재결제, 만료 범위를 넘는 날짜 연기) — 이메일로 매장 문의 안내, 예약은 그대로. 범위 밖 날짜 이동은 `DATE_OUT_OF_RANGE` 가 먼저(2026.12.17) |
| `STAFF_PAX_REQUEST_OPEN` | `409` | 결제 대기·가승인 실패 예약에 직원 인원 변경 요청이 열려 있는데 고객이 이전 금액(인원 없이 또는 요청보다 적은 인원)으로 재결제하려 함 — 요청한 인원으로 결제해야 함(payment-and-deposit-policy.md 3.4.1절, 2026.12.26) |
| `LEGACY_CHANGE_CONTACT_STORE` | `409` | 레거시(Squarespace) 예약금 예약에 새 예약금 결제(재가승인)가 필요한 고객 변경(현재 구간 금액이 더 큰 인원 증가 등) — 매장 문의 안내(v0.14.0) |
| `NO_SHOW_WINDOW_INVALID` | `409` | 노쇼 마킹 가능 구간(방문 시각 +10분 ~ 방문일 D+1 KST) 밖에서 `NO_SHOW` 전환 시도 |
| `REAUTHORIZATION_REQUIRED` | `409` | 관리자 일시 변경(`PATCH /admin/reservations/:id`) 또는 지점 이동(`POST /admin/reservations/:id/transfer`) 시 예약금(`AUTHORIZED`) 보유 예약의 새 방문일이 단일 활성 PayPal 가승인 만료 범위 초과(`newReservedDate + 2일 > depositExpiresAt`) — 고객이 관리 링크에서 직접 변경·카드 재승인 필요 |
| `PAYMENT_TTL_EXPIRED` | `409` | 10분 결제 대기 시간 초과로 신규 `PENDING_PAYMENT` 예약 또는 인원 증가 `INCREMENTAL` 증원 재가승인(교체) 주문 만료(`EXPIRED`). PayPal authorize를 호출하지 않으므로 청구·홀드 없음 |
| `PAYMENT_ORDER_SUPERSEDED` | `409` | 결제 대기 홀드 재사용(4.3.1절)으로 예약금액이 바뀌어 교체(`EXPIRED`)된 이전 PayPal 주문으로 authorize 호출. PayPal authorize를 호출하지 않으므로 청구·홀드 없음 — 마지막 응답의 `paypal.orderId` 사용 |
| `RESERVATION_ALREADY_CONFIRMED` | `409` | 이미 확정(또는 확정 후 노쇼·취소)된 예약에 결제 대기 홀드 해제 요청 — 상태 변경 없음 |
| `RESERVATION_NOT_MODIFIABLE` | `409` | 고객 변경 대상 예약이 `CONFIRMED`가 아님 |
| `ALREADY_CANCELLED` | `409` | 이미 취소된 예약에 고객 취소 요청 |
| `RESERVATION_NOT_CANCELLABLE` | `409` | 고객 취소 대상 예약이 `CONFIRMED`·`CANCELLED`가 아님(`NO_SHOW`·`EXPIRED` 등) |
| `IDEMPOTENCY_MISMATCH` | `409` | 동일 `Idempotency-Key` 헤더로 최초 요청과 상이한 payload 재전송 |
| `VERSION_CONFLICT` | `409` | 낙관적 락 `version` 불일치 (다른 관리자가 먼저 수정함) |
| `LAST_ADMIN_PROTECTED` | `409` | 시스템 내 마지막 활성 `ADMIN` 계정의 비활성화 또는 역할 강등 시도 |
| `LAST_SUPER_ADMIN_PROTECTED` | `409` | 마지막 활성 슈퍼 관리자의 플래그 회수·강등·비활성화 시도 |
| `IDEMPOTENCY_IN_PROGRESS` | `409` | 동일 `Idempotency-Key` 최초 요청이 아직 처리 중(in-flight) |
| `CONFLICT` | `409` | 이미 취소·만료된 예약 변경·지점 이동(`CONFIRMED` 아님), 예약금 처리(6.7절 `depositAction`·6.9절) 신규 키 호출 시 대상 결제 건에 같은 Void/Refund가 이미 완료(`details.reason = "ALREADY_PROCESSED"`) 또는 허용되지 않는 예약금 상태 전이(`details.reason = "INVALID_DEPOSIT_STATE"`), 허용되지 않은 관리자 계정 상태 전이(`details.reason = "INVALID_ACCOUNT_STATE"`) |
| `DEPOSIT_JOB_IN_PROGRESS` | `409` | 같은 결제 건의 예약금 작업(해제·매입·환불 outbox)이 아직 처리 중(`PENDING`·`RUNNING`)인데 예약금 버튼을 다시 누름 또는 예약 삭제 시도 — `details.jobType` (v0.11.0) |
| `LEGACY_PAID_NOT_ALLOWED` | `409` | `deposit/legacy-paid` 대상이 이관 표시가 있는 확정(`CONFIRMED`) + `DEPOSIT_PENDING` 예약이 아님 (v0.20.0, 이관 표시 조건 v1.3.0) |
| `DEPOSIT_REQUEST_TOO_LATE` | `422` | 방문(날짜+시간, KST)까지 2시간이 안 남았는데 예약금 대상 인원 콘솔 생성(`POST /admin/reservations`) 또는 예약금 비대상→대상 변경(`PATCH /admin/reservations/:id`·`PATCH /public/manage/:token` 의 `pax`) — 예약금 결제(요청 후 1시간)가 필요하기 때문. 콘솔은 한국어 메시지, 고객 API 는 영어 메시지 (v1.3.0, 대표 결정 2026.12.18). 메시지는 "9인 이상" 같은 고정 인원 대신 "예약금 대상 인원" 으로 쓴다(기준이 설정값이므로, 2026.12.26) |
| `LEGACY_PAID_CHECKOUT_ACTIVE` | `409` | `deposit/legacy-paid` 대상 고객이 새 사이트에서 결제 진행 중이거나 가승인이 있음 — `details.paymentId` (v0.20.0) |
| `LEGACY_REFUND_MANUAL` | `409` | 레거시 Squarespace 예약금(`legacy_squarespace`)에 PG 환불(`deposit/refund`) 요청 — 시스템 밖에서 환불 후 `deposit/legacy-refunded` 사용 (v0.11.0) |
| `LEGACY_REFUND_NOT_ALLOWED` | `409` | `deposit/legacy-refunded` 대상에 `CAPTURED` 레거시 결제 건이 없음(이미 환불·PG 결제 건·`VOIDED` 등) — `details.depositStatus` (v0.11.0) |
| `LAST_PROVIDER` | `409` | 켜진 결제사 한 곳을 끄려 함 — 한 곳은 항상 켜져 있어야 하므로 다른 결제사를 켜서 전환 (v0.7.0) |
| `PROVIDER_NOT_CONFIGURED` | `409` | 켜려는 결제사의 API 키가 서버에 설정되지 않음 |
| `PAYMENT_AUTHORIZATION_FAILED` | `422` | PayPal 카드 가승인 거절 또는 결제 금액 불일치 |
| `PROVIDER_CHECK_FAILED` | `422` | 결제사를 켤 때 서버의 연동 확인 호출 실패 — 메시지에 결제사 오류 문구(키 값 미포함, 300자) |
| `LEGACY_IMPORT_FAILED` | `422` | 레거시 CSV 이관 `apply` 중 DB 오류로 전체 롤백 — `details` 는 `dbCode`·`constraint` 만(고객 정보 미포함), 감사 로그 `FAILURE` |
| `RATE_LIMITED` | `429` | IP·세션·엔드포인트별 호출 한도 초과 (Rate Limit 초과는 `Retry-After` 헤더 + `details.retryAfterSeconds`, SSE 연결 초과는 `details.maxConnections`) |
| `INTERNAL_ERROR` | `500` | 예기치 못한 서버 내부 오류 |
| `HOLIDAY_SYNC_FAILED` | `502` | 공휴일 수동 동기화(`POST /admin/holidays/sync`) 중 공공데이터포털 특일정보 API 호출 실패 (기존 `public_holidays` 행 변경 없음) |
| `OAUTH_NOT_CONFIGURED` / `OAUTH_USERINFO_FAILED` | `502` | OAuth 제공자 미설정 또는 프로필 조회 실패 |
| `PAYMENT_PROVIDER_ERROR` | `502` | PayPal 주문 생성·가승인 등 고객 결제 단계의 외부 결제 제공사 오류 (Void·Capture·Refund 실패는 outbox 자동 재시도로 처리하며 `200 OK` + `depositProcessing: "RETRYING"`으로 응답) |

---

## 11. 보안 및 Rate Limiting 정책

### 11.1 보안 원칙

- **CORS:** 운영 `https://booking.wangbijib-restaurant.com`·`https://admin.wangbijib-restaurant.com`(개발 `dev-booking.`·`dev-admin.`) Origin만 명시적으로 허용하며, 커스텀 요청 헤더 `Idempotency-Key`, `X-Booking-Session`, `X-Manage-Token`(관리 페이지 availability 조회)을 허용 헤더에 포함한다. 허용 Origin 응답에는 `Access-Control-Expose-Headers: Date`를 붙여 Booking이 서버 `Date` 헤더로 PayPal 10분 결제 카운트다운의 클라이언트 시계 오차를 보정할 수 있게 한다. SSE(`GET /admin/events`) 응답도 같은 CORS 헤더(`Access-Control-Allow-Origin`·`Access-Control-Allow-Credentials`)를 포함한다.
- **비회원 관리 토큰:** `HMAC-SHA256(MANAGE_TOKEN_SECRET, id:manage_token_version)` 기반 무상태 토큰으로 DB에 저장하지 않는다. 링크 재발송(이메일 기준 목록 발송)과 예약 조회(예약번호 + 이메일 또는 전화번호)는 같은 토큰을 다시 전달하고, 관리자 이메일 교정·고객 이메일 수정·3년 PII 마스킹 시에만 버전을 올려 기존 링크를 무효화하며, 예약번호 단독 또는 이메일·전화번호 단독으로 토큰을 얻거나 조회·변경·취소할 수 없다.
- **동시성 제어:** 예약 생성·변경 시 PostgreSQL 트랜잭션과 슬롯 단위 Advisory Lock(`pg_advisory_xact_lock`)으로 오버부킹을 원천 차단하고(고객 예약 생성은 고객 이메일·전화번호 Advisory Lock을 함께 잡아 고객당 활성 예약 1건 제한을 보장), 관리자 동시 수정은 `version` 낙관적 락으로 보호한다.
- **감사 추적:** 관리자 변경 요청(예약 수정, 상태/예약금 변경, 슬롯/지점/사용자 설정, 메일·텔레그램 발송)은 `activity_logs`에 수행자(`actor_id`)와 변경 diff(`changesJson`)를 함께 기록한다.
- **개인정보 보호:** 공개 API 에러 메시지나 예약 조회(`404 RESERVATION_LOOKUP_FAILED`)·중복 예약 제한(`409 ACTIVE_RESERVATION_EXISTS`) 응답에서 타인의 이메일·예약 존재 여부나 기존 예약 상세를 추론할 수 없도록 응답을 일관화한다. 예외: 관리 링크 재발송(4.9절)은 v0.12.0 부터 대상 예약이 없으면 `404` 를 반환한다(고객 안내 우선, 사용자 결정 2026.12.15 — Turnstile·Rate Limit 으로 대량 확인을 늦춤).

### 11.2 Rate Limiting 기준

| 대상 엔드포인트 | 기본 한도 (IP 기준) | 추가 보호 |
|---|---|---|
| `GET /public/branches` | 120 req / 1분 | - |
| `GET /public/booking-policy` | 120 req / 1분 | - |
| `POST /public/booking-session` | 10 req / 10분 | Cloudflare Turnstile |
| `GET /public/branches/:slug/availability` | 120 req / 1분 (IP) + 60 req / 1분 (세션 토큰) | 예약 세션 토큰 필수 |
| `POST /public/reservations` | 10 req / 10분 | 예약 세션 토큰 + Cloudflare Turnstile + `Idempotency-Key` |
| `POST /public/reservations/:code/release` | 15 req / 10분 | `pendingToken` HMAC 검증 |
| `POST /public/reservations/:code/payment/authorize` | 15 req / 10분 | 예약 코드·상태 검증 + `Idempotency-Key` |
| `GET/PATCH/POST /public/manage/:token*` | 30 req / 5분 | 불투명 토큰 검증 (`payment/authorize-additional`, `cancel`은 `Idempotency-Key`) |
| `POST /public/manage/resend-link` | 5 req / 15분 (IP 및 이메일 기준) | Cloudflare Turnstile + 이메일당 3분 쿨다운 |
| `POST /public/manage/lookup` | 5 req / 15분 (IP 및 예약번호 기준) | Cloudflare Turnstile + 불일치 시 동일 `404 RESERVATION_LOOKUP_FAILED` |
| `GET /admin/auth/oauth/:provider/start` | 30 req / 5분 | `redirectUri` `.env` 화이트리스트 검증 |
| `POST /admin/auth/google`, `POST /admin/auth/kakao` | 20 req / 15분 | OAuth `state`·`redirectUri` 검증 |
| `GET /admin/events` | 세션당 동시 SSE 연결 **5개** (초과 시 `429 RATE_LIMITED`, `details.maxConnections`) | Admin 세션 + 지점 스코프 필터링 |
| `/api/v1/admin/*` | 300 req / 1분 (세션 쿠키 기준, 세션 없는 요청은 IP 기준; 초과 시 `429 RATE_LIMITED` + `Retry-After`) | Google·Kakao OAuth + RBAC |
