# Wangbijib RMS — 단체 보증금 및 결제 운영 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인 정책 (Canonical Policy)  
**버전:** Draft 0.10  
**최근작성일:** 2026.12.02 22:42:00  
**적용 범위:** 단체 예약 결제 흐름(`wangbijib-rms-booking`), 보증금 관리(`wangbijib-rms-console`), PayPal 연동·Webhook·멱등성(`wangbijib-rms-api`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [reservation-api.md](../api/reservation-api.md) · [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) · [notification-and-template-policy.md](./notification-and-template-policy.md) · [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)

---

## 1. 목적 및 기본 원칙

본 문서는 9인 이상 단체 예약에 적용되는 PayPal 카드 가승인(`AUTHORIZE`) 보증금의 산정 기준, 결제 라이프사이클, 인원 변경·취소·정상 방문(방문일 +3일 자동 `Void`)·노쇼·환불 처리, 본사→지점 정산 흐름, 29일 홀드 만료 관리, 멱등성 및 장애 복구 정책을 정의한다.

- **결제 방식 원칙:** 실제 선결제(`CAPTURE`)가 아닌 **카드 가승인 홀드(`AUTHORIZE`)** 방식을 사용한다. 정상 방문(방문일 +3일 자동 `Void` 또는 현장 요청 시 수동 즉시 `Void`) 또는 방문 3일 전(D-3) 이전 취소 시 `Void`로 홀드를 해제하므로 **고객 청구액 0원, 매장 결제 수수료 0원** 을 보장하며, 방문 2일 전(D-2) 이후 취소 및 노쇼 시에는 4단계 위약금 정책에 따라 PayPal `Partial Capture` / `Full Capture`(`final_capture: true`)를 수행한다. 모든 `Capture` 금액은 **본사 PayPal 계정으로 매입** 되며, 본사는 PayPal 결제 수수료를 제외한 순수령액(`net_amount`) 기준으로 각 지점에 정산한다.
- **통화 및 응답 필드 단일화:** 전액 **USD** 기준이며, 해외(외국인) 고객 전용이다. *(국내 고객은 캐치테이블·네이버예약 별도 운영)* `reservations` 테이블에는 별도 통화 컬럼을 두지 않으며 통화(`currency = 'USD'`)는 `reservation_payments` 원장에서만 관리한다. API 응답의 총 가승인 보증금 필드는 **`totalAuthorizedAmountUsd`** 로 단일화한다.
- **확장성:** 백엔드는 `PaymentProviderPort` 인터페이스를 통해 PayPal 어댑터를 격리하며, 향후 해외 간편결제(WeChat Pay·Alipay·Line Pay 등) 확장 시 도메인 로직을 유지한다.

---

## 2. 단체 보증금 산정 기준

### 2.1 인원별 보증금 구간 (USD)

- **1 ~ 8명:** 보증금 없음 (`deposit_amount = 0.00`, `deposit_status = 'NA'`, 예약 즉시 `CONFIRMED`).
- **9 ~ 19명:** `$100.00 USD`
- **20 ~ 79명:** `$100 + ceil((pax - 19) / 10) * $100` (10명당 `+$100`, 최대 `$700`)
- **80명 이상:** 온라인 예약 불가 (`400 MAX_PAX_EXCEEDED`), 매장 별도 문의(`wangbijib@gmail.com`) 안내.

| 인원 구간 (`pax`) | 보증금 (`deposit_amount`, USD) | 처리 방식 |
|---|---:|---|
| 1 ~ 8명 | `$0.00` | 무료 — 예약 신청 즉시 `CONFIRMED` |
| 9 ~ 19명 | `$100.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 20 ~ 29명 | `$200.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 30 ~ 39명 | `$300.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 40 ~ 49명 | `$400.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 50 ~ 59명 | `$500.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 60 ~ 69명 | `$600.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 70 ~ 79명 | `$700.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` (온라인 최대 인원) |
| 80명 이상 | 예약 불가 | 온라인 차단 (`wangbijib@gmail.com` 직접 문의 안내) |

> 지점별 `branches.max_pax`가 79명보다 작은 경우 해당 지점 상한을 초과하는 인원은 보증금 구간과 무관하게 `400 MAX_PAX_EXCEEDED`로 차단한다.

---

## 3. PayPal 가승인(`AUTHORIZE`) 라이프사이클

### 3.1 단계별 흐름 및 트랜잭션 경계

**핵심 원칙: PostgreSQL 트랜잭션(및 Advisory Lock)을 보유한 상태에서 PayPal 외부 HTTP API를 절대 호출하지 않는다.** DB 커넥션 풀 고갈과 슬롯 락 장기 점유를 원천 차단하기 위해 아래 4단계로 분리한다.

```mermaid
sequenceDiagram
    participant Guest as 고객 (Booking Web)
    participant API as Backend API
    participant DB as PostgreSQL
    participant PP as PayPal API

    Guest->>API: POST /public/reservations (pax >= 9, Idempotency-Key)
    rect rgb(235, 245, 255)
        Note over API,DB: Step 3: 짧은 DB 트랜잭션 (락 점유 최소화)
        API->>DB: pg_advisory_xact_lock (64-bit)
        API->>DB: 슬롯 정원 확인 & INSERT PENDING_PAYMENT (15분 TTL)
        DB-->>API: COMMIT (락 즉시 해제)
    end
    Note over API,PP: TX 종료 후 외부 PG 호출
    API->>PP: POST /v2/checkout/orders (intent=AUTHORIZE)
    alt Create Order 실패
        API->>DB: 보상 트랜잭션 (선점 레코드 삭제 / 해제)
        API-->>Guest: 502 PAYMENT_PROVIDER_ERROR
    else Create Order 성공
        API->>DB: INSERT reservation_payments (payment_kind=INITIAL, status=CREATED, order_id)
        API-->>Guest: 201 Created (reservationCode, paypal.orderId, paymentExpiresAt)
    end
    Guest->>PP: PayPal JS SDK 카드/계정 승인
    Guest->>API: POST /public/reservations/:code/paypal/authorize (Idempotency-Key)
    API->>PP: POST /v2/checkout/orders/{orderId}/authorize
    API->>DB: 금액·통화·TTL 검증 → CONFIRMED / AUTHORIZED 갱신
    API-->>Guest: 200 OK (확정 완료)
```

1. **Step 3 (짧은 DB TX — 슬롯 선점):** 64-bit Advisory Lock 내에서 잔여 정원을 확인하고 `reservations`에 `status = 'PENDING_PAYMENT'`, `deposit_status = 'PENDING'`, `pending_expires_at = NOW() + INTERVAL '15 minutes'`를 INSERT 후 즉시 커밋한다.
2. **Step 3.5 (TX 외부 — PayPal Order 생성 및 보상 삭제):** 커밋 직후 PayPal `Create Order` (`intent: "AUTHORIZE"`)를 호출한다. 성공 시 `reservation_payments`에 `payment_kind = 'INITIAL'`, `status = 'CREATED'`, `order_id`, `authorized_amount = deposit_amount`를 저장한다. **PayPal 호출이 실패하면 즉시 보상 트랜잭션으로 선점한 `reservations` 레코드를 삭제** 하여 유령 슬롯 점유를 막고 `502 PAYMENT_PROVIDER_ERROR`를 반환한다.
3. **Step 4 (고객 승인 완료 — `authorize`):** 고객이 15분 내에 PayPal JS SDK 승인을 마치면 `POST /public/reservations/:code/paypal/authorize`를 호출한다. 백엔드는 PayPal `Authorize Order`를 실행해 반환된 `authorizationId`, 승인 금액(`authorized_amount`), 통화(`USD`), 만료 시각(`expires_at = authorized_at + 29 days`)을 서버 측 산정 금액과 대조 검증한 뒤 `status = 'CONFIRMED'`, `deposit_status = 'AUTHORIZED'`, `pending_expires_at = NULL`로 확정한다.

### 3.2 15분 TTL 만료 및 지연 승인(Late Authorization) 자동 `Void`

- **신규 예약 (`PENDING_PAYMENT`):** 15분(`reservations.pending_expires_at`)이 경과하면 슬롯 점유는 즉시 해제되며, 정리 배치에 의해 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`로 확정된다.
- **인원 증가 차액 추가 가승인 (`INCREMENTAL`):** 15분(`reservation_payments.pending_expires_at`)이 경과하거나 고객이 결제 중 이탈하면 해당 추가 주문 행만 `status = 'EXPIRED'`로 전환되며, **기존 확정 예약(원래 인원·일시·원래 가승인)은 전혀 훼손되지 않고 그대로 유지** 된다.
- **지연 승인 방어:** 15분 만료 직후 고객의 `authorize` / `authorize-additional` 요청이 도착하거나 PayPal `PAYMENT.AUTHORIZATION.CREATED` Webhook이 지연 수신된 경우, 이미 예약 또는 추가 주문이 `EXPIRED` 상태(또는 `pending_expires_at <= NOW()`)라면:
  1. 백엔드는 카드 홀드가 방치되지 않도록 **즉시 PayPal `Void` API를 호출** 해 해당 `authorizationId`를 자동 해제한다.
  2. 해당 `reservation_payments` 행을 `VOIDED`로 기록하고 감사 로그(`PAYMENT_LATE_AUTH_VOIDED`)를 남긴다. (추가 가승인 지연 승인인 경우에도 기존 확정 예약의 원래 가승인에는 영향을 주지 않는다.)
  3. 고객에게 **`409 PAYMENT_TTL_EXPIRED`** 에러와 함께 *"결제 대기 시간(15분)이 초과되어 결제 요청이 만료되었으며, 카드 가승인은 자동 해제(청구 없음)되었습니다."* 안내를 반환한다. (Webhook 경로로 뒤늦게 해제된 경우 `PAYMENT_EXPIRED_VOIDED` 안내 메일 발송)

### 3.3 `authorized_amount`, `captured_amount` 및 위약금 메타데이터 분리 관리

다중(`1:N`) 가승인 및 부분 매입(`Partial Capture` — D-2 50% 위약금 취소 등)의 정합성과 정산 감사 추적을 보장하기 위해 결제 금액·구분·위약금 컬럼을 역할별로 엄격히 분리한다.

| 테이블.컬럼 | 의미 | 갱신 시점 |
|---|---|---|
| `reservations.deposit_amount` | 현재 예약에 연결된 **활성 `AUTHORIZED` 결제 건들의 `authorized_amount` 총합** (USD 기준, API 응답 필드 `totalAuthorizedAmountUsd`로 단일화) | 최초 가승인 확정 시 기록, 인원 증가 차액 추가 가승인(`INCREMENTAL`) 확정 시 합산 증액( **인원 축소 시 감액하지 않고 원액 유지** ) |
| `reservation_payments.payment_kind` | 결제 건 구분 (`'INITIAL'` \| `'INCREMENTAL'`) | 최초 예약 주문 생성 시 `'INITIAL'`, 인원 증가 차액 주문 생성 시 `'INCREMENTAL'` |
| `reservation_payments.authorized_amount` | 해당 결제 건으로 PayPal에 실제 가승인(홀드)된 원금 | `authorize` / `authorize-additional` 확정 시 기록 ( **불변** ) |
| `reservation_payments.captured_amount` | 위약금 구간 취소(D-2 50% / D-1·당일 100%) 또는 노쇼 확정 시 해당 건에서 실제 매입 완료된 금액 (`NULL` 또는 `> 0`) | `capture` 확정 시 기록 (`0 < captured_amount <= authorized_amount`) |
| `reservation_payments.refunded_amount` | 매입 완료 건에 대해 사후 수동 환불(100% 전액 또는 50% 부분 환불)된 금액 (`NUMERIC(10,2) NULL`, USD 기준) | `refund` 확정 시 기록 (`0 < refunded_amount <= captured_amount`; 전액 환불 시 `REFUNDED`, 50% 부분 환불 시 `PARTIALLY_REFUNDED`) |
| `reservation_payments.paypal_fee` | PayPal `Capture` 응답의 `seller_receivable_breakdown`에서 추출한 결제 수수료 (`NUMERIC(10,2) NULL`, USD 기준, 지점 부담) | `Capture` 확정 시 기록 (`Void` 시 `NULL`) |
| `reservation_payments.net_amount` | 본사 PayPal 계정 순수령액이자 지점 정산 기준액 (`net_amount = captured_amount - paypal_fee`, `NUMERIC(10,2) NULL`, USD 기준) | `Capture` 확정 시 `seller_receivable_breakdown`에서 추출·기록 (`Void` 시 `NULL`) |
| `reservation_payments.penalty_rate` | 적용된 위약금 비율 (`0` / `50` / `100`, `%`) | `Void`(`0`) 또는 `Capture`(`50` / `100`) 확정 시 기록 |
| `reservation_payments.capture_reason` | 보증금 매입 사유 (`NO_SHOW`, `LATE_CANCEL_50`, `LATE_CANCEL_100`, `ADMIN_MANUAL`) | `Capture` 확정 시 기록 |
| `reservation_payments.pending_changes_json` | `INCREMENTAL` 추가 가승인 대기 중 기존 확정 예약을 덮어쓰지 않고 임시 보관하는 변경 예정 값 (`pax`, `reservedDate`, `slotTime`, `notes`) | 추가 주문 생성 시 저장, 추가 가승인 확정 시 예약에 원자적 반영 |
| `reservation_payments.pending_expires_at` | `INCREMENTAL` 추가 가승인 주문(`status = 'CREATED'`)의 결제 대기 만료 시각 (`NOW() + 15분`) | 추가 주문 생성 시 설정, 확정 또는 만료 시 정리 |

### 3.4 인원 증가 시 셀프 차액 추가 가승인 (`1:N`) 및 다중 가승인 관리

고객은 비회원 관리 페이지(`/r/:token`)에서 변경 마감(`modify_cutoff_minutes`, 기본 30분 전)까지 **차액만 추가 PayPal 가승인** 하여 기존 예약을 취소하지 않고 셀프 증원할 수 있다.

1. **차액 산정 공식 (`8인 이하 → 9인+` 및 `9인+ → 상위 구간` 공통):**
   - `additionalAmountUsd = calcDeposit(newPax) - totalAuthorizedAmountUsd` (단, `newPax <= MIN(79, branch.max_pax)`).
   - `additionalAmountUsd > 0`이면 차액 추가 가승인 절차를 개시하고, `additionalAmountUsd <= 0`(동일 구간 변경 또는 과거 축소 후 원래 가승인 한도 내 재증원)이면 추가 결제 없이 즉시 변경을 반영한다.
2. **기존 확정 예약 보호 (2단계 커밋):**
   - `PATCH /public/manage/:token`에서 추가 가승인이 필요할 때 기존 `reservations` 레코드를 즉시 덮어쓰지 않는다.
   - `reservation_payments`에 `payment_kind = 'INCREMENTAL'`, `status = 'CREATED'`, `authorized_amount = additionalAmountUsd`, `pending_changes_json`(변경 예정 `pax`/`reservedDate`/`slotTime`/`notes`), `pending_expires_at = NOW() + INTERVAL '15 minutes'`로 추가 PayPal Order를 생성하고 `requiresAdditionalDeposit: true`, `additionalAmountUsd`, `paypal.orderId`, `paymentExpiresAt`를 반환한다.
   - 고객이 PayPal JS SDK 승인을 완료한 뒤 `POST /public/manage/:token/paypal/authorize-additional`(`Idempotency-Key` 필수)를 호출하면, PayPal `Authorize Order` 검증 후 단일 DB 트랜잭션(일시 변경 포함 시 Advisory Lock으로 새 슬롯 정원 재검증)에서 해당 결제 건을 `AUTHORIZED`로 확정하고 `reservations.pax`, `reservations.deposit_amount`(활성 가승인 총합), `reservations.deposit_status = 'AUTHORIZED'` 및 `pending_changes_json`의 변경사항을 원자적으로 반영한다.
   - 고객이 추가 결제 중 이탈하거나 15분 TTL이 경과하면 추가 주문만 `EXPIRED` 처리되며 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손되지 않고 유지** 된다. (대기 중 대상 슬롯이 마감되었거나 TTL 경과 직후 지연 승인이 도착한 경우, 방금 승인된 추가 `authorizationId`를 즉시 자동 `Void`하고 기존 확정 예약을 유지한 채 `409 SLOT_FULL` 또는 `409 PAYMENT_TTL_EXPIRED`를 반환한다.)
3. **다중(`1:N`) 활성 가승인 관리 규칙:**
   - 1개 예약은 `reservation_payments`에 복수의 활성 `AUTHORIZED` 건(`INITIAL` 1건 + `INCREMENTAL` 0..N건, 또는 8인 이하에서 증원된 경우 `INCREMENTAL` 1..N건)을 가질 수 있다.
   - **총 보증금 (`reservations.deposit_amount` / API `totalAuthorizedAmountUsd`):** 해당 예약의 활성 `AUTHORIZED` 결제 건들의 `authorized_amount` 합계(`SUM(authorized_amount)`).
   - **유효 만료일 (`earliestExpiresAt`):** 활성 `AUTHORIZED` 결제 건들 중 **가장 빠른 만료일(`MIN(expires_at)`)** 을 기준으로 D-3 만료 임박 알림 및 날짜 연기 안전선(`MIN(expires_at) - 24h`)을 검증한다.
   - **일괄 순회 실행:** `Void` / `Partial Capture(50%)` / `Full Capture(100%)` / `Refund`는 해당 예약의 **모든 대상 활성 건을 순회** 하여 각각 PayPal API를 실행한다. (예: D-2 50% 취소 시 `$100` + `$100` 2건을 보유한 예약은 각 건에 대해 `$50` + `final_capture: true`를 각각 호출해 총 `$100` 매입 · `$100` 자동 해제)
   - **부분 실패 복구 (Reconciliation):** 다중 건 순회 중 일부만 성공하고 일부가 실패한 경우, 성공한 건은 DB에 즉시 반영하고 미처리 건은 `AUTHORIZED`(환불 시 `CAPTURED`)로 남긴 채 건별 결과를 포함한 `502 PAYMENT_PROVIDER_ERROR`를 반환한다. 이후 콘솔에서 동일 작업을 재실행하면 미처리 건만 선택적으로 재처리해 정합성을 완결한다.

---

## 4. 4단계 취소·노쇼 위약금 및 인원 변경·정상 방문·환불 처리 규칙

### 4.1 보증금(`AUTHORIZED`) 예약 취소·노쇼 4단계 정책 (KST D-Day 기준)

기존 레거시 단체 예약 환불 정책을 승계하여, 활성 보증금(`deposit_status = 'AUTHORIZED'`)을 보유한 예약(추후 인원을 8인 이하로 축소한 예약 포함)의 취소 및 노쇼에 아래 **4단계 위약금 정책** 을 적용한다. 다중(`1:N`) 활성 가승인 건이 존재하는 경우 **모든 활성 `AUTHORIZED` 건을 순회** 하여 원래 총 가승인액 기준으로 실행한다.

- **D-Day 계산 기준:** 매장 현지 시각 **`Asia/Seoul (KST)` 달력 일수** 기준 — `daysUntilVisit = reserved_date_kst - today_kst` (시간 단위가 아닌 KST 자정 기준 달력 일수 차이).

| 구분 (KST 달력 일수 기준) | 적용 시점 | 위약금 / 해제 | PayPal REST API v2 처리 (활성 건 전체 순회) | `penalty_rate` / `capture_reason` | 수수료 및 비고 |
|---|---|:---:|---|---|---|
| **방문 3일 전 이전** (`daysUntilVisit >= 3`) | D-3 23:59 KST까지 | 위약금 **0%** (100% 해제) | **`Void`** (각 활성 건 전액 해제) | `0` / `NULL` | 청구 `$0`, PayPal 수수료 `$0` |
| **방문 2일 전** (`daysUntilVisit === 2`) | D-2 00:00~23:59 KST | 위약금 **50%** (50% 해제) | **`Partial Capture`** (각 활성 건 `authorized_amount × 50%` + `final_capture: true`) | `50` / `LATE_CANCEL_50` | 잔여 50% 홀드 자동 해제, 매입된 50%에만 PayPal 수수료 부과 |
| **방문 1일 전** (`daysUntilVisit === 1`) | D-1 00:00~23:59 KST | 위약금 **100%** (환불 불가) | **`Full Capture`** (각 활성 건 `authorized_amount × 100%` + `final_capture: true`) | `100` / `LATE_CANCEL_100` | 원래 총 가승인액 전액 매입 |
| **방문 당일 취소 또는 노쇼 (`NO_SHOW`)** (`daysUntilVisit <= 0`) | D-Day 00:00~방문 1분 전 취소, 또는 노쇼 확정 | 위약금 **100%** (환불 불가) | **`Full Capture`** (각 활성 건 `authorized_amount × 100%` + `final_capture: true`) | `100` / `LATE_CANCEL_100` 또는 `NO_SHOW` | 원래 총 가승인액 전액 매입 |
| **정상 방문 완료** | 방문 완료 (방문 당일 D+0 ~ D+2 내 노쇼 미마킹) | 위약금 **0%** (100% 해제) | 방문일 +3일 **자동 `Void` 배치** (`04:00 KST`) 또는 현장 요청 시 콘솔 **`[보증금 해제(Void)]`** (활성 건 전체 해제) | `0` / `NULL` | `CONFIRMED` 유지, 수수료 `$0`, 카드사 실제 해제 반영 3~7영업일 소요 가능 (8인 이하로 축소한 `AUTHORIZED` 예약도 동일 대상) |

> **PayPal `Partial Capture` (`final_capture: true`) 채택 사유:**
> - **Full Capture 후 50% Refund 방식의 한계:** PayPal은 부분·전액 환불 시 최초 매입(100%)에 부과된 결제 수수료를 매장에 돌려주지 않아 매장이 불필요한 수수료 손실을 부담한다.
> - **Void 후 50% 재결제 방식의 한계:** 기존 가승인을 해제한 뒤 고객에게 재결제를 요청하면 결제 이탈(먹튀) 위험이 크다.
> - **최적 해법 (`Partial Capture` + `final_capture: true`):** 각 활성 가승인 건에 단일 API 호출로 `authorized_amount × 50%`만 매입하고 잔여 50% 홀드를 자동 해제하므로 이탈 위험이 없고, 매입된 50% 금액에만 PayPal 수수료가 부과된다.

### 4.2 인원 축소 원보증금 유지, 위약금 구간 날짜 연기 차단 및 관리자 취소 예외

1. **인원 축소 시 보증금 원액 유지 (9인+ 구간 내 축소 및 9인+ → 8인 이하 축소 모두 공통):**
   - 인원을 축소하더라도 **보증금 감액이나 자동 `Void`를 수행하지 않고 원래 가승인 총액과 `deposit_status = 'AUTHORIZED'`를 그대로 유지** 한다.
   - 인원 축소로는 보증금이나 위약금을 우회할 수 없으므로, **D-2 이후에도 변경 마감(기존 방문 30분 전)까지 고객 셀프 인원 축소를 허용** 한다.
   - 정상 방문 시 방문일 +3일 자동 `Void` 배치(또는 현장 요청 시 콘솔 `[보증금 해제(Void)]`)로 원래 가승인 건(들) 전체를 해제하며(8인 이하로 줄어든 예약도 `deposit_status = 'AUTHORIZED'`이면 동일하게 해제 대상), 늦은 취소(D-2 50% / D-1·당일 100%) 및 노쇼(100%) 시에도 **원래 총 가승인액 기준** 으로 50% / 100%를 매입한다.
2. **위약금 구간 진입 후 고객 셀프 날짜 변경(연기) 차단 (`daysUntilVisit <= 2`, D-2 00:00 KST 이후):**
   - 고객이 D-2 이후 예약을 미래 날짜(D+4 이상)로 연기한 뒤 위약금 0%로 취소하는 어뷰징을 원천 차단한다.
   - 보증금(`AUTHORIZED`) 보유 예약이 `daysUntilVisit <= 2` 구간에 진입하면 **고객 셀프 날짜 변경(연기)을 차단** 한다 (`409 MODIFY_RESTRICTED_PENALTY_WINDOW`).
   - D-2 이후에도 **동일 날짜 내 시간 변경** (가능 시·새 슬롯 6시간 전 마감 충족), **요청사항(`notes`) 수정**, **인원 축소** (원래 가승인 유지), **인원 증가** (보증금 구간 상승 시 차액 추가 가승인)는 변경 마감(30분 전)까지 허용하며, 날짜 연기가 필요한 고객에게는 매장 직접 문의(`wangbijib@gmail.com`)를 안내한다.
3. **관리자 수동 취소 시 예외 처리 (`PATCH /admin/reservations/:id/status` → `CANCELLED`):**
   - 가승인(`AUTHORIZED`) 상태에서 관리자가 수동 취소할 때 기본 선택값은 현재 KST D-Day 4단계 정책대로 자동 제안된다 (`D-3+`: `VOID`, `D-2`: `CAPTURE_50`, `D-1`·당일: `CAPTURE_100`).
   - **`MANAGER` 이상 (`ADMIN` 및 할당 지점 `MANAGER`)** 은 0~2일 전(`daysUntilVisit <= 2`) 구간에서도 매장 귀책(임시 휴무·설비 장애 등)·불가항력·현장 예외 상황 시 사유(`reason`) 입력 후 선택사항에 따라 **전체 해제(`VOID`, 100% 환불)**, **50% 해제(`CAPTURE_50`, 50% 환불)**, 또는 **환불 불가(`CAPTURE_100`)** 를 선택할 수 있으며 모든 예외 처리는 감사 로그에 기록된다.

### 4.3 시나리오별 처리 매트릭스

| 시나리오 | 허용 여부 | PayPal API 호출 | `reservations.status` | `deposit_status` | 금액 / 비고 |
|---|:---:|---|---|---|---|
| **8인 이하 → 9인+ 증가** | **허용** (변경 마감 30분 전까지) | 차액 추가 `Order` → `Authorize` (`INCREMENTAL`) | 승인 전 기존 유지 → 승인 시 `CONFIRMED` | `AUTHORIZED` | 차액(`calcDeposit(newPax)`) 추가 가승인. 추가 결제 이탈·15분 TTL 만료 시 기존 확정 예약(원래 인원) 원형 유지 |
| **9인+ 구간 상승** (예: 12인 `$100` → 22인 `$200`) | **허용** (변경 마감 30분 전까지) | 차액(`$100`) 추가 `Order` → `Authorize` (`1:N`, `INCREMENTAL`) | `CONFIRMED` | `AUTHORIZED` | `additionalAmountUsd = calcDeposit(newPax) - totalAuthorizedAmountUsd`. 기존 `$100` + 추가 `$100` = 총 `$200` 보유. 이탈·만료 시 기존 예약·가승인 유지 |
| **9인+ 동일 구간 변경 / 기가승인 한도 내 증원** (예: 10인→15인, 25인 `$200`→12인 후 22인 재증원) | 허용 | 없음 (`additionalAmountUsd <= 0`) | `CONFIRMED` | `AUTHORIZED` 유지 | 추가 가승인 없이 즉시 반영 |
| **9인+ 구간 내 인원 축소** (예: 25인 `$200` → 12인, D-3 이전·D-2 이후 공통) | **허용** (변경 마감 30분 전까지) | **없음** | `CONFIRMED` | `AUTHORIZED` 유지 | **보증금 감액 없음, 자동 `Void` 없음.** 원래 가승인 총액(`$200`) 그대로 유지. 정상 방문·D-3 이전 취소 시 `$200` 전액 `Void`, 늦은 취소·노쇼 시 `$200` 기준 50%/100% 매입 |
| **9인+ → 8인 이하 인원 축소** (예: 12인 `$100` → 6인, D-3 이전·D-2 이후 공통) | **허용** (변경 마감 30분 전까지) | **없음** *(자동 `Void` 없음)* | `CONFIRMED` | **`AUTHORIZED` 유지** | **보증금 감액·자동 `Void` 없음.** 원래 가승인(`$100`) 그대로 유지. 정상 방문 시 콘솔에서 `[보증금 해제(Void)]` 실행, 늦은 취소·노쇼 시 원래 총액 기준 50%/100% 매입 |
| **D-2 이후 보증금 예약(`AUTHORIZED`) 날짜 변경(연기)** | **셀프 불가** (`daysUntilVisit <= 2`) | 없음 | 유지 | 유지 | **`409 MODIFY_RESTRICTED_PENALTY_WINDOW`** (동일 날짜 내 시간 변경·`notes`·인원 변경은 허용, 날짜 연기는 `wangbijib@gmail.com` 문의 안내) |
| **D-3 이전 고객 셀프 취소** (`daysUntilVisit >= 3`) | 허용 | **자동 `Void`** (활성 건 전체 순회) | `CANCELLED` | `VOIDED` | 위약금 `0%`, 수수료 `$0`. 실패 시 취소 미커밋(`502`, 다중 건 부분 실패 시 건별 결과 반환) |
| **D-2 고객 셀프 취소** (`daysUntilVisit === 2`) | 허용 | **자동 `Partial Capture` 50%** (활성 건별 50% + `final_capture: true`) | `CANCELLED` | `CAPTURED` | 원래 총 가승인액의 `50%` 매입 + 잔여 `50%` 자동 해제 (`penalty_rate = 50`, `capture_reason = 'LATE_CANCEL_50'`). 실패 시 미커밋(`502`) |
| **D-1 / 당일 고객 셀프 취소** (`daysUntilVisit <= 1`, 방문 1분 전까지) | 허용 | **자동 `Full Capture` 100%** (활성 건별 100% + `final_capture: true`) | `CANCELLED` | `CAPTURED` | 원래 총 가승인액 `100%` 전액 매입 (`penalty_rate = 100`, `capture_reason = 'LATE_CANCEL_100'`). 실패 시 미커밋(`502`) |
| **관리자 취소** (`AUTHORIZED` 보유 시) | **`MANAGER` 이상** | 기본은 KST D-Day 정책 자동 제안(`D-3+`: `VOID`, `D-2`: `CAPTURE_50`, `D-1`·당일: `CAPTURE_100`), 0~2일 전 구간에서도 `VOID`·`CAPTURE_50`·`CAPTURE_100` 명시 선택 (활성 건 전체 순회) | `CANCELLED` | `VOIDED` 또는 `CAPTURED` | `ADMIN` 및 할당 지점 `MANAGER` 허용; 0~2일 전 예외 선택 시 `reason` 사유 입력 및 감사 로그 필수 |
| **정상 방문 완료** (D+0 ~ D+2 노쇼 미마킹, 8인 이하로 축소한 `AUTHORIZED` 건 포함) | 허용 | 방문일 +3일 자동 `Void` 배치(`04:00 KST`) 또는 현장 요청 시 콘솔 `[보증금 해제(Void)]` (활성 건 전체 순회) | **`CONFIRMED` 유지** | `VOIDED` | 별도 `VISITED` 상태 없음. 수수료 `$0`, 카드사 해제 3~7영업일 소요 가능. 자동 해제 시 `activity_logs`(`DEPOSIT_AUTO_VOID`) 기록 |
| **노쇼 확정** (10분 지각 등) | 허용 | 콘솔 `[노쇼 확정 + 매입(Capture)]` (활성 건 전체 순회) | `NO_SHOW` | `CAPTURED` | 위약금 `100%` — **원래 총 가승인액 기준 100%** 매입 (`final_capture: true`, `penalty_rate = 100`, `capture_reason = 'NO_SHOW'`, 인원 축소 여부 무관) |
| **매입 완료 건 사후 수동 환불** (0~2일 전 매입·노쇼·오조작 복구) | **`MANAGER` 이상** (`ADMIN` 및 할당 지점 `MANAGER`) | 콘솔 `[보증금 환불(Refund)]` (`CAPTURED` 건 전체 순회, `refundRate: 100 \| 50` 명시 선택 — 50% 시 `amount.value` 지정) | `NO_SHOW` / `CANCELLED` *(필요 시 `ADMIN`이 `CONFIRMED` 복구)* | `REFUNDED` 또는 `PARTIALLY_REFUNDED` | 이중 확인 + `reason` 사유 필수, `refunded_amount` 기록, 감사 로그 + 본사 텔레그램 경보 |

### 4.4 매입(`Capture`) 발생 경로, 금액 검증 및 본사→지점 정산 흐름

#### Capture 발생 경로 3종
1. **노쇼 확정 (100% Capture):** 매장 직원이 방문일 기준 3일 이내(방문 당일 D+0 ~ D+2)에 콘솔에서 `[노쇼 확정 + 보증금 매입(Capture)]`을 실행한다.
2. **늦은 취소 자동 Capture:** 고객 셀프 취소 시 `D-2` 구간은 **50% Partial Capture** (`final_capture: true`), `D-1`·당일 구간은 **100% Full Capture** 를 자동 실행한다.
3. **관리자 취소 선택 Capture:** 관리자가 위약금 구간(`daysUntilVisit <= 2`)에서 예약을 취소할 때 `CAPTURE_50` 또는 `CAPTURE_100`을 명시 선택해 실행한다.

#### 금액 검증 및 저장 규칙
D-2 취소 50% 자동 부분 매입, 노쇼 100% 매입 및 관리자 `POST /admin/reservations/:id/deposit/capture` 호출 시:
1. **D-2 취소 50% 매입:** 모든 활성 `AUTHORIZED` 건을 순회하며 각 결제 건에 대해 `authorized_amount × 0.50` (`final_capture: true`, `penalty_rate = 50`, `capture_reason = 'LATE_CANCEL_50'`)을 실행한다. 잔여 50% 홀드는 PayPal이 자동 해제한다.
2. **D-1·당일 취소 및 노쇼 100% 매입:** 인원 축소 여부와 무관하게 **원래 총 가승인액 기준 100%** 를 모든 활성 `AUTHORIZED` 건에 대해 각각 전액 매입(`final_capture: true`, `penalty_rate = 100`, `capture_reason = 'LATE_CANCEL_100'` 또는 `'NO_SHOW'`)한다.
3. **관리자 수동 매입 (`amountUsd` 명시 시):** 요청 본문의 `amountUsd`를 생략하면 잔여 활성 `AUTHORIZED` 건 전액(100%)을 매입한다. 명시 지정 시 검증 식은 **`0 < amountUsd <= totalAuthorizedAmountUsd`** (소수점 둘째 자리까지 허용, 위반 시 `400 VALIDATION_ERROR`)이며, 활성 건들을 순차 할당하여 `final_capture: true`로 매입한다.
4. 각 결제 건 완료 시 PayPal `Capture` 응답의 `seller_receivable_breakdown`에서 결제 수수료(`paypal_fee`)와 순수령액(`net_amount`)을 추출하여 `payment.captured_amount`, `payment.paypal_fee`, `payment.net_amount`, `payment.penalty_rate`, `payment.capture_reason`, `payment.status = 'CAPTURED'`를 기록하고, 모든 활성 건 처리가 완료되면 `reservation.deposit_status = 'CAPTURED'`로 확정한다.

#### 자금 및 본사→지점 정산 흐름 (수수료 지점 부담)
- **본사 계정 통합 매입:** 위 3개 경로로 발생하는 모든 `Capture` 금액은 **본사 PayPal 계정으로 매입(입금)** 된다.
- **지점 순수령액 정산:** 본사는 각 지점에 **PayPal 결제 수수료를 제외한 순수령액(`net_amount = captured_amount - paypal_fee`) 기준으로 지점 정산** 을 수행한다(PayPal 결제 수수료는 지점 부담).
- **API 및 통계 지원:** 관리자 API의 `payments[]`에 `paypalFeeUsd`, `netAmountUsd`, `refundedAmountUsd`를 노출하고, 통계 API(`GET /admin/analytics/overview`)의 순매입액(`depositCapturedUsd`) 및 수수료 차감 기준 순정산액(`depositNetSettlementUsd`) 계산 시 `refunded_amount`를 차감해 전액 환불(`REFUNDED`)과 50% 부분 환불(`PARTIALLY_REFUNDED`)을 모두 정확히 반영한다.

### 4.5 방문예정일 +3일 노쇼 미처리 시 자동 릴리즈 (`Auto-Void`, 정상 방문 판단)

방문 여부(`VISITED`)를 별도 마킹하지 않으므로, 매장 직원은 **방문일 기준 3일 이내(방문 당일 D+0 ~ D+2)** 에만 노쇼를 수동 마킹(`NO_SHOW` + `Capture`)하면 된다.

- **자동 릴리즈 배치 (`auto-void-visited-deposits.job.ts`):** 매일 **`04:00 KST`** (PostgreSQL Advisory Leader Lock)에 `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= today_kst - INTERVAL '3 days'` 조건에 해당하는 예약의 모든 활성 `AUTHORIZED` 결제 건을 **정상 방문으로 판단하여 자동 `Void`(수수료 `$0`)** 실행한다.
- **수동 즉시 해제 병행:** 고객이 매장에서 현장 즉시 해제를 요청하는 경우 직원이 콘솔에서 `[보증금 해제(Void)]`를 수동 실행할 수 있다.
- **감사 로그 및 장애 복구:** 자동 `Void` 결과는 `activity_logs`에 `actor_type = 'SYSTEM'`, `action = 'DEPOSIT_AUTO_VOID'`로 기록한다. PayPal `Void` 호출이 실패한 건은 `AUTHORIZED` 상태를 유지한 채 **본사 텔레그램 경고 발송** 후 다음 배치 주기에 자동 재시도한다.

### 4.6 매입 완료(`CAPTURED`) 건 사후 수동 환불 (`Refund`) 절차

0~2일 전 취소 매입 건, 노쇼 매입 건, 또는 오조작 매입 건에 대해 사후 환불이 필요한 경우 **`MANAGER` 이상 (`ADMIN` 및 할당 지점 `MANAGER`)** 이 콘솔에서 100% 전액 또는 50% 부분 환불을 실행할 수 있다.

- **엔드포인트:** `POST /admin/reservations/:id/deposit/refund` ( **`MANAGER` 이상** — `ADMIN` 및 할당 지점 `MANAGER`, `Idempotency-Key` 필수)
- **필수 입력 및 안전장치:**
  - 콘솔 이중 확인 절차 필수
  - `refundRate`: **`100` \| `50`** ( **기본값 없음 — 명시 선택 필수** ; `100` = 전체 환불 100%, `50` = 부분 환불 50%)
  - `reason`: 환불 사유 (최소 5자 이상 필수, 감사 로그 기록)
- **실행 흐름:**
  1. 대상 예약에 `status = 'CAPTURED'` 및 `capture_id IS NOT NULL`인 결제 건 존재 검증.
  2. 해당 `CAPTURED` 결제 건(들)을 순회하며 각각 PayPal `POST /v2/payments/captures/{capture_id}/refund` 호출 (`PayPal-Request-Id: refund:{paymentId}`).
     - `refundRate === 100`: 해당 건의 `captured_amount` 전액을 환불한다.
     - `refundRate === 50`: 요청 본문에 `amount: { value: (captured_amount * 0.50).toFixed(2), currency_code: "USD" }`를 지정해 각 매입 건의 50%를 부분 환불한다.
  3. 성공한 각 건에 `payment.refunded_amount`와 `payment.refunded_at = NOW()`를 기록하고, `refundRate === 100`이면 `payment.status = 'REFUNDED'`, `refundRate === 50`이면 `payment.status = 'PARTIALLY_REFUNDED'`로 갱신한다. 모든 `CAPTURED` 건 환불이 완료되면 `reservation.deposit_status`를 전액 환불 시 `'REFUNDED'`, 50% 부분 환불 시 `'PARTIALLY_REFUNDED'`로 확정한다. (다중 건 중 일부 실패 시 성공 건은 반영하고 미환불 건은 `CAPTURED`로 남겨 `502 PAYMENT_PROVIDER_ERROR` 반환 → 재시도 시 미환불 건만 처리)
  4. `activity_logs`(`PAYMENT_REFUND`)에 수행자·`refundRate`·`refunded_amount`·`reason`을 기록하고, 고객에게 환불 안내 메일(`DEPOSIT_REFUNDED`) 발송 및 본사 텔레그램 채널에 환불 실행 알림을 발송한다.
  5. 오조작으로 `NO_SHOW` 마킹까지 함께 되었던 경우 `ADMIN`이 별도 상태 복구(`NO_SHOW` → `CONFIRMED`)를 수행한다.

---

## 5. PayPal 29일 홀드 만료 관리

PayPal `AUTHORIZE` 홀드는 각 결제 건의 `authorized_at`으로부터 최대 **29일** 간 유지되며, 29일이 경과하면 PayPal 측에서 자동 만료(`EXPIRED`)되어 이후 `Capture`가 불가능하다. 다중(`1:N`) 활성 가승인을 보유한 예약의 **유효 만료일은 활성 `AUTHORIZED` 건들 중 가장 빠른 만료일(`MIN(expires_at)`)** 을 기준으로 관리한다.

1. **사전 예방 (생성):** 전 지점 `max_advance_days = 21`(3주)로 제한하여 방문일 종료 후 노쇼 정산(`Capture`)까지 최소 **8일의 여유** 를 구조적으로 보장한다.
2. **사전 예방 (변경):** 보증금(`AUTHORIZED`) 보유 예약의 날짜를 연기(변경)할 때(고객 셀프는 D-3 이전 `daysUntilVisit >= 3`에만 허용, D-2 이후 차단) **`new_reserved_at <= MIN(active_payments.expires_at) - INTERVAL '24 hours'`** 조건을 강제 검증한다. 만료 임박 일자로 변경 시도 시 `409 DEPOSIT_EXPIRY_EXCEEDED`를 반환하고 기존 예약 취소 후 재예약을 안내한다.
3. **만료 D-3 알림:** 일일 배치 및 콘솔 알림 API(`GET /admin/notifications/counts` · `GET /admin/notifications/items`, `expiringDeposits`)가 예약별 활성 `AUTHORIZED` 건의 **`MIN(expires_at) <= NOW() + INTERVAL '3 days'`** 조건을 탐지하여 콘솔 Bell 배지 및 본사 텔레그램에 경보를 노출한다.
4. **만료(`EXPIRED`) 발생 시 운영 대응:**
   - PayPal `PAYMENT.AUTHORIZATION.EXPIRED` Webhook 수신 또는 만료 감지 배치 실행 시 해당 `reservation_payments.status = 'EXPIRED'`로 동기화하고, 예약의 활성 `AUTHORIZED` 건이 모두 소진된 경우 `reservations.deposit_status = 'EXPIRED'`로 반영한다.
   - 본사 텔레그램에 즉시 알림을 발송한다.
   - **방문일 경과 건(자동 `Void` 재시도 실패 등 이례적 미해제 건):** 이미 홀드가 해제된 상태이므로 추가 청구 없이 정상 종결 확인.
   - **방문일 미도래 건(이례적 상황):** 본사가 고객에게 연락해 예약 유지 의사 확인 또는 재예약을 안내한다.

---

## 6. 멱등성, 웹훅 및 부분 실패 복구

### 6.1 `Idempotency-Key` 규약 (`idempotency_keys` 테이블)

네트워크 타임아웃·더블 클릭·클라이언트 재시도로 인한 중복 예약 및 중복 결제를 방지하기 위해 `Idempotency-Key` 요청 헤더(UUID v4 권장, 최대 128자)를 도입한다.

- **적용 대상 엔드포인트 (8종):**
  1. `POST /public/reservations`
  2. `POST /public/reservations/:code/paypal/authorize`
  3. `POST /public/manage/:token/paypal/authorize-additional`
  4. `POST /public/manage/:token/cancel`
  5. `POST /public/manage/resend-link`
  6. `POST /admin/reservations/:id/deposit/void`
  7. `POST /admin/reservations/:id/deposit/capture`
  8. `POST /admin/reservations/:id/deposit/refund`
- **저장 및 TTL:** `idempotency_keys(key, route, actor_scope, payload_hash, state, status_code, response_body, expires_at)` 테이블에 저장하며 **24시간 TTL** 후 일일 배치로 정리한다.
- **동작 규칙:**

| 상황 | HTTP 상태 / 에러 코드 | 동작 |
|---|---|---|
| 최초 요청 | `2xx` / `4xx` / `5xx` | `IN_PROGRESS`로 선점 → 비즈니스 처리 완료 후 최종 응답(5xx 제외 또는 재시도 허용 정책 적용) 저장 및 반환 |
| 동일 키 + 동일 경로 + 동일 `payload_hash` + `COMPLETED` | **최초와 동일한 상태 코드** | 외부 PG 재호출 없이 저장된 `response_body` 즉시 재반환 |
| 동일 키 + **상이한 `payload_hash`** (또는 다른 경로) | **`409 IDEMPOTENCY_MISMATCH`** | 키 오용 차단 |
| 동일 키가 현재 **`IN_PROGRESS`** (동시 처리 중) | **`409 IDEMPOTENCY_IN_PROGRESS`** | 동시 중복 실행 차단 (클라이언트는 잠시 후 동일 키로 재조회) |

### 6.2 `Void` / `Capture` / `Refund` 멱등 응답 규약

동일 요청의 네트워크 재시도(멱등 응답)와 이미 완료된 결제에 대한 중복·충돌 요청을 아래 기준에 따라 명확히 구분해 응답한다.

1. **동일 `Idempotency-Key` 재전송 (네트워크 재시도):** `idempotency_keys` 규약에 따라 저장된 **`200 OK` 응답을 그대로 재반환** 한다 (Strict Idempotency).
2. **새 요청(다른 키 또는 키 미지정)으로 이미 동일 처리가 완료된 결제 호출:**
   - 예약의 모든 대상 결제 건이 이미 `VOIDED`된 상태에 `void`, 모두 `CAPTURED`된 상태에 `capture`, 모두 `REFUNDED` 또는 `PARTIALLY_REFUNDED` 처리된 상태에 `refund` 요청 시 **`409 CONFLICT` (`ALREADY_PROCESSED`)** 를 반환한다. (단, 다중(`1:N`) 건 순회 중 부분 실패로 미처리 `AUTHORIZED`/`CAPTURED` 건이 남아 있는 경우 새 요청으로 미처리 건만 재실행할 수 있다.)
3. **허용되지 않는 결제 상태 전이 호출:**
   - 예: 이미 `CAPTURED`된 건에 `void`, 이미 `VOIDED`/`EXPIRED`된 건에 `capture` 요청 시 **`409 CONFLICT` (`INVALID_DEPOSIT_STATE`)** 를 반환한다.
4. **PG 레벨 2중 방어:** 백엔드가 PayPal API를 호출할 때 `PayPal-Request-Id` 헤더에 결정적 키(`auth:{paymentId}`, `void:{paymentId}`, `capture:{paymentId}`, `refund:{paymentId}`)를 항상 전송해 네트워크 재시도 시 PG 중복 실행을 원천 차단한다.

### 6.3 PayPal Webhook 검증 및 멱등성 (`webhook_events`)

- **서명 검증:** `POST /webhooks/paypal`은 PayPal 전송 헤더(`PAYPAL-TRANSMISSION-ID`, `PAYPAL-TRANSMISSION-TIME`, `PAYPAL-CERT-URL`, `PAYPAL-AUTH-ALGO`, `PAYPAL-TRANSMISSION-SIG`)와 환경변수 `PAYPAL_WEBHOOK_ID`를 이용해 PayPal Verify Webhook Signature 검증을 필수로 수행한다. 검증 실패 시 **`401 UNAUTHORIZED`** 를 반환한다.
- **이벤트 멱등성:** 수신한 `event.id`를 `webhook_events(provider, event_id)` (`UNIQUE (provider, event_id)`)에 먼저 기록한다. 이미 처리된 `event_id`가 재수신되면 비즈니스 로직을 건너뛰고 즉시 **`200 OK`** 를 반환한다.
- **처리 대상 이벤트:**
  - `PAYMENT.AUTHORIZATION.CREATED` (신규 `PENDING_PAYMENT` 및 증원 `INCREMENTAL` 주문의 지연 승인 방어 및 자동 `Void`)
  - `PAYMENT.AUTHORIZATION.VOIDED` (`VOIDED` 동기화)
  - `PAYMENT.CAPTURE.COMPLETED` (`CAPTURED` 및 `seller_receivable_breakdown` 기반 `paypal_fee`·`net_amount` 동기화)
  - `PAYMENT.CAPTURE.REFUNDED` (`refunded_amount` 누적 반영 및 전액 `REFUNDED` / 부분 `PARTIALLY_REFUNDED` 상태 동기화)
  - `PAYMENT.AUTHORIZATION.EXPIRED` (`EXPIRED` 동기화 및 본사 경보)

### 6.4 외부 PG 장애 및 부분 실패 복구 (Reconciliation)

| 장애 유형 | 시스템 대응 및 복구 절차 |
|---|---|
| **PayPal API 호출 실패 / 타임아웃 / 5xx** | DB 상태를 임의 변경하지 않고 클라이언트에게 **`502 PAYMENT_PROVIDER_ERROR`** 반환 (예약 생성 Step 3.5인 경우 선점 레코드 즉시 보상 삭제, `INCREMENTAL` 추가 주문 생성 실패 시 기존 확정 예약 영향 없음) |
| **다중(`1:N`) 가승인 건 순회 중 부분 실패** | 1. 성공한 결제 건은 즉시 DB에 최종 상태(`VOIDED` / `CAPTURED` / `REFUNDED` / `PARTIALLY_REFUNDED`)로 반영하고, 실패·미처리 건은 기존 `AUTHORIZED`(환불 시 `CAPTURED`) 상태로 보존한다.<br>2. 건별 처리 결과(`paymentResults`)를 포함한 **`502 PAYMENT_PROVIDER_ERROR`** 를 반환하고 `activity_logs`(`FAILURE`)를 기록한다.<br>3. 콘솔에서 동일 작업을 재실행하면 이미 완료된 건은 건너뛰고 **미처리 건만 선택적으로 재실행(Reconciliation)** 하여 전체를 완결한다. |
| **PayPal 성공 직후 DB 커밋 실패 (Split-brain)** | 1. 즉시 에러 로그 + `activity_logs`(`FAILURE`) 기록 + **본사 텔레그램 긴급 경보** 발송.<br>2. 비동기 **PayPal Webhook** 수신 시 최종 상태 자동 수렴.<br>3. 관리자 재요청 또는 주기적 **상태 재동기화(Reconciliation)** 배치가 PayPal `GET /v2/payments/authorizations/{id}`로 실제 상태를 조회해 DB 불일치를 보정 |

---

## 7. 전환기 결제 운영 원칙

- **전환기 기존 선결제 건:** 신규 시스템 오픈 전 기존 Elfsight/GAS 경로로 접수되어 Squarespace에서 선결제된 9인 이상 예약은 **기존 GAS 어드민 및 Squarespace 관리 화면에서 방문·환불까지 끝까지 처리** 한다.
- **과거 이관 데이터 자연 구분:** PostgreSQL로 이관된 과거 예약 데이터는 별도의 읽기 전용 레거시 플래그 없이 방문일(`reserved_date`) 기준으로 자연스럽게 과거 이력으로 구분되며, 신규 PayPal `Void` / `Capture` / `Refund` 엔드포인트는 `reservation_payments`의 PayPal 활성 결제 건(`provider = 'paypal'`)을 대상으로 동작한다.
