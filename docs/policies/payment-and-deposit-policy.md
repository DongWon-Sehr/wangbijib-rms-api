# Wangbijib RMS — 단체 예약금 및 결제 운영 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인 정책 (Canonical Policy)  
**문서버전:** Draft 0.54
**최근작성일:** 2027.01.02 12:59:21
**적용 범위:** 단체 예약 결제 흐름(`wangbijib-rms-booking`), 예약금 관리(`wangbijib-rms-console`), PayPal 연동·Webhook·멱등성(`wangbijib-rms-api`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [reservation-api.md](../api/reservation-api.md) · [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) · [notification-and-template-policy.md](./notification-and-template-policy.md) · [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)

---

> **결제사 공통 이름 (api 1.4.0~1.4.1):** 결제사(PayPal·Stripe)가 함께 쓰는 필드·값은 결제사 중립 이름을 쓴다 — 수수료 `reservation_payments.provider_fee`(옛 `paypal_fee`), 예약금 outbox 작업 `PAYMENT_VOID`·`PAYMENT_CAPTURE`·`PAYMENT_REFUND`(옛 `PAYPAL_*` — 1.4.0 은 옛 이름으로 저장, 1.4.1 부터 새 이름만), DEV 알림 `PAYMENT_AUTH_EXPIRED`, 예약금 결제 요청 메일 `DEPOSIT_REQUESTED`(옛 `LEGACY_DEPOSIT_PENDING`). 한 결제사에만 의미가 있는 값(PayPal 응답 `seller_*_breakdown.paypal_fee`, PayPal 21일 제한 등)은 그대로다. 단계별 전환은 [data-model.md](../architecture/data-model.md) 10절.

## 1. 목적 및 기본 원칙

본 문서는 예약금 대상 인원(2.1절 — 기본 구간표 5인 이상, 구간표는 `ADMIN` 이 콘솔에서 설정) 예약에 적용되는 PayPal 카드 가승인(`AUTHORIZE`) 예약금의 산정 기준, 결제 라이프사이클, 인원 변경·취소·정상 방문(방문일 +2일 자동 `Void`)·노쇼·환불 처리, 본사→지점 정산 흐름, 29일 홀드 만료 관리, 멱등성 및 장애 복구 정책을 정의한다.

- **결제 방식 원칙:** 실제 선결제(`CAPTURE`)가 아닌 **카드 가승인 홀드(`AUTHORIZE`)** 방식을 사용한다. 정상 방문(방문일 +2일 자동 `Void` 또는 현장 요청 시 수동 즉시 `Void`) 또는 방문 3일 전(D-3) 이전 취소 시 `Void`로 홀드를 해제하므로 **고객 청구액 0원, 매장 결제 수수료 0원** 을 보장하며, 방문 2일 전(D-2) 이후 취소 및 노쇼 시에는 4단계 위약금 정책에 따라 PayPal `Partial Capture` / `Full Capture`(`final_capture: true`)를 수행한다. 모든 `Capture` 금액은 **사용 중인 결제사(PayPal·Stripe)로 매입** 되며, 본사는 결제 수수료를 제외한 순수령액(`net_amount`) 기준으로 각 지점에 정산한다.
- **통화 및 응답 필드 단일화:** 전액 **USD** 기준이며, 해외(외국인) 고객 전용이다. *(국내 고객은 캐치테이블·네이버예약 별도 운영)* `reservations` 테이블에는 별도 통화 컬럼을 두지 않으며 통화(`currency = 'USD'`)는 `reservation_payments` 원장에서만 관리한다. API 응답의 총 가승인 예약금 필드는 **`totalAuthorizedAmountUsd`** 로 단일화한다.
- **확장성:** 백엔드는 `PaymentProviderPort` 인터페이스를 통해 PayPal 어댑터를 격리하며, 향후 해외 간편결제(WeChat Pay·Alipay·Line Pay 등) 확장 시 도메인 로직을 유지한다. **결제사 선택 (2026.12.14):** 카드 예약금은 PayPal 과 Stripe 두 결제사로 받을 수 있다. 어느 결제사를 열지는 `ADMIN` 이 콘솔 `운영설정 > 결제 연동 관리` 에서 정한다(API 키는 서버 환경변수, 켤 때 실제 연동 확인 통과 필수, 기본값은 PayPal). **한 번에 한 곳만 켜진다(2026.12.14 변경):** 다른 결제사를 켜면 쓰던 결제사는 같은 처리 안에서 꺼지고, 켜진 한 곳은 끌 수 없다(다른 곳으로 바꿀 뿐). 고객은 결제사를 고르지 않고 켜진 결제사로 진행한다(결제사 로고·이름을 보여 주면 그 서비스 계정이 필요한 것처럼 보이기 때문). 고객 증원·날짜 변경으로 다시 가승인할 때는 현재 예약금을 잡고 있는 결제사를 그대로 쓴다(꺼져 있으면 켜진 결제사). 이미 받은 예약금의 해제·승인·환불은 설정과 관계없이 그 건을 결제한 결제사(`reservation_payments.provider`)에서 처리한다. 금액·TTL·위약금·만료 규칙은 결제사와 무관하게 같다 — 이 문서에서 PayPal 로 적힌 흐름은 Stripe 에서 PaymentIntent(수동 승인) 로 같은 단계를 밟는다다만 가승인을 거는 시점은 다르다. Stripe 가승인은 카드사 기준으로 며칠만 유지되어 PayPal(29일)처럼 예약 시점에 걸어 둘 수 없으므로, 방문일이 3일보다 멀면 예약 때는 카드만 저장하고 방문 3일 전에 서버가 가승인한다(3.6절). Stripe 테스트 키 실호출은 아직 검증하지 못했다.

---

## 2. 단체 예약금 산정 기준

### 2.1 인원별 예약금 구간 (USD)

- **예약금 구간표 (2026.12.26 변경):** 이전에는 9인 이상만 예약금을 받았고 구간은 코드에 고정돼 있었다. 이제 **인원별 예약금 구간표 전체** 를 전 지점 공통 예약 정책 `booking_policy.deposit_tiers`(JSONB, [data-model.md](../architecture/data-model.md))에 두고, 기본 구간표에 5 ~ 8명 `$50` 구간을 더했다. 구간표는 행(`minPax` 시작 인원, `maxPax` 끝 인원, `amountUsd` 정수 달러)의 목록이며 `ADMIN` 이상(`ADMIN`·슈퍼 관리자)만 콘솔 `운영설정` 예약 정책 화면의 구간 표(시작 인원·끝 인원·금액)에서 행을 추가·수정·삭제하고, `MANAGER` 는 읽기만, `VIEWER` 는 콘솔 화면이 숨겨진다(값 자체는 공개 `GET /public/booking-policy` 의 `depositTiers` 로 누구나 조회 — 예약 사이트가 금액 안내에 씀, API 에서 `VIEWER` 를 막지 않음, [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)). 저장은 표 전체 교체이며 검증 규칙은 0 ~ 20행, 모두 정수, `1 <= minPax <= maxPax <= 79`, `amountUsd` 1 ~ 10000, `minPax` 오름차순·겹침 없음(구간 사이 빈 인원은 허용)이다([reservation-api.md](../api/reservation-api.md) 7장).
- **계산 규칙:** 예약금 = 인원(`pax`)이 들어가는 구간의 `amountUsd`. 어느 구간에도 들어가지 않으면(첫 구간 시작 인원 미만, 구간 사이 빈 인원, 구간표가 비어 있음) `$0` — 예약금 없음이다. 구간표는 금액이 인원 순으로 늘어난다고 가정하지 않는다(더 많은 인원 구간이 더 싸거나 중간에 빈 인원이 있을 수 있다). 그래서 "예약금이 늘어나는지" 판단은 항상 **인원이 늘고 새 금액이 더 큰지** 로 금액을 직접 비교하며 구간 순서로 판단하지 않는다.
- **용어:** 이 문서와 관련 문서에서 **예약금 대상 인원** 은 현재 구간표 기준 예약금이 0보다 큰 인원(들어가는 구간이 있는 인원), **예약금 비대상** 은 그 밖의 인원을 뜻한다(기본 구간표에서는 5 ~ 79명이 대상, 1 ~ 4명이 비대상). 예약금 대상 인원은 금액과 관계없이 똑같은 예약금 흐름(온라인 카드 가승인·Stripe 카드 저장 후 D-3 가승인, `PENDING_PAYMENT` 10분 TTL, 4단계 위약금, 방문일 +2일 자동 `Void`, 직원 생성·증원 결제 대기와 1시간 결제 기한·방문 2시간 전 거부, 증원 재가승인, 인원 축소 원액 유지, 지점 이동, 환불, 테스트 금액 오버라이드)을 따른다. 아래에서 "9인 이상"·"8인 이하" 로 적힌 과거 결정·버전 기록은 당시 기준이며, 현재 규칙은 예약금 대상/비대상으로 읽는다.
- **구간표 변경은 소급하지 않음:** 이미 만든 예약은 저장된 예약금(`deposit_amount`)·`deposit_status` 를 그대로 둔다. 구간표는 새 예약 생성, 인원 변경, 직원 예약금 요청이 일어나는 그 시점의 표로 적용된다(인원 변경 규칙은 3.4.0절). 예: 구간표 변경 전에 예약금 없이 잡은 6인 예약을 7인으로 늘리면 현재 구간표의 7인 금액을 결제해야 하고(3.4절·3.4.1절), 예약금을 낸 예약을 비대상 인원으로 줄이면 원래 예약금을 유지한다(4.2절).
- **금액 산정은 서버 기준:** `calcDepositUsd(pax, 구간표)` 가 유일한 계산이며 공개 가용성 `depositAmountUsd` 도 현재 구간표를 반영한다. 클라이언트가 보낸 금액·기준은 쓰지 않는다.
- **이관(레거시) 예약금:** 이전 홈페이지 예약 이관(`migrate-legacy`)은 콘솔 구간표가 아니라 이전 규칙(9 ~ 19명 `$100`, 20 ~ 29명 `$200` … 70 ~ 79명 `$700`, 8명 이하 없음)을 코드 상수로 그대로 쓴다.
- **80명 이상:** 온라인 예약 불가 (`400 MAX_PAX_EXCEEDED`), 매장 별도 문의(`wangbijib@gmail.com`) 안내. 구간표의 끝 인원도 79명을 넘을 수 없다.

**기본 구간표** (마이그레이션이 넣는 값, 콘솔에서 변경 가능):

| 인원 구간 (`pax`) | 예약금 (`deposit_amount`, USD) | 처리 방식 |
|---|---:|---|
| 1 ~ 4명 (구간 없음) | `$0.00` | 무료 — 예약 신청 즉시 `CONFIRMED` |
| 5 ~ 8명 | `$50.00` | 결제사 가승인 완료 후 `CONFIRMED` |
| 9 ~ 19명 | `$100.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 20 ~ 29명 | `$200.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 30 ~ 39명 | `$300.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 40 ~ 49명 | `$400.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 50 ~ 59명 | `$500.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 60 ~ 69명 | `$600.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` |
| 70 ~ 79명 | `$700.00` | PayPal `AUTHORIZE` 완료 후 `CONFIRMED` (온라인 최대 인원) |
| 80명 이상 | 예약 불가 | 온라인 차단 (`wangbijib@gmail.com` 직접 문의 안내) |

> 지점별 `branches.max_pax`가 79명보다 작은 경우 해당 지점 상한을 초과하는 인원은 예약금 구간과 무관하게 `400 MAX_PAX_EXCEEDED`로 차단한다.
> 관리자 수동 생성 예약(`POST /admin/reservations`)은 즉시 `CONFIRMED`로 생성하며, 예약금 대상 인원이면 현재 구간표의 예약금을 결제 대기(`DEPOSIT_PENDING`)로 두고 예약금 결제 안내 메일을 보낸다(v1.3.0 9인 이상, 2026.12.26 부터 구간표 기준, 3.6절, [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) 5.3.1절). 예약금 비대상은 예약금 없음(`deposit_status = 'NA'`).

#### 2.1.1 실카드 소액 테스트 오버라이드 (`PAYMENT_TEST_EMAILS`)

운영(PayPal `live`)에서 `$100` 이상 홀드 없이 노쇼 100% 승인·D-2 취소 50% 부분 승인·환불을 실카드로 검증하기 위한 임시 장치다.

- **조건:** 예약 게스트 이메일(trim + 소문자 정규화)이 `PAYMENT_TEST_EMAILS`(쉼표 구분, 기본 빈 값) 목록에 있고 예약금 대상 인원(2.1절, 2026.12.26 전에는 `pax >= 9`)이면 예약금을 구간 금액 대신 `PAYMENT_TEST_DEPOSIT_USD`(기본 `$2`, **양의 정수 달러만** — 소수면 부팅 실패, v0.14.0)로 산정한다. 예약금 비대상은 그대로 `$0`.
- **적용 지점:** 서버가 금액을 결정하며 클라이언트가 보낸 금액은 어디에도 쓰지 않는다. 공개 예약 생성(`PENDING_PAYMENT` 홀드 + PayPal 주문 금액), `resumePendingToken` 재사용 갱신, 인원 증가 재승인 판단·금액(3.4절, 기존 가승인액 미만으로는 줄이지 않음)에 동일하게 적용된다. 위약금·승인·환불 금액은 저장된 가승인액에서 파생되므로 자동으로 따라간다(예: `$2` 홀드의 D-2 취소 50% = `$1.00`).
- **미적용:** 공개 가용성(`depositAmountUsd`)은 이메일을 알기 전이므로 구간 금액을 그대로 보여 준다(예약 화면 Step 3 예상 금액도 동일). 생성 응답·결제 단계부터는 서버의 실제 금액이 표시된다.
- **운영 수칙:** 목록이 비어 있지 않으면 부팅 시 `WARN` 로그(`payment test deposit override active for N email(s)`, 이메일 자체는 PII라 기록하지 않음)를 남긴다. `APP_ENV=prod` 에서는 오픈 전 실결제 테스트용으로 허용하되(부팅 거부 안 함) `ERROR` 수준 `PROD WARNING` 로그와 DEV 채널 `[서버] 설정 경고 - 결제 테스트 이메일` 텔레그램 1건(`PAYMENT_TEST_EMAILS_IN_PROD`, 건수·금액만)을 부팅 때마다 보낸다(v0.14.0). 게스트 이메일은 검증되지 않으므로 변수가 설정된 동안에는 목록의 이메일을 아는 누구나 테스트 금액으로 예약할 수 있다. **테스트 시간 외에는 반드시 비워 두고**, 고객 오픈 전 비운 뒤 재시작한다([setup-checklist.md](../checklists/setup-checklist.md) 운영 실결제 검증).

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

    Guest->>API: POST /public/reservations (예약금 대상 인원, Idempotency-Key)
    rect rgb(235, 245, 255)
        Note over API,DB: Step 3: 짧은 DB 트랜잭션 (락 점유 최소화)
        API->>DB: pg_advisory_xact_lock (64-bit)
        API->>DB: 슬롯 정원 확인 & INSERT PENDING_PAYMENT (10분 TTL)
        DB-->>API: COMMIT (락 즉시 해제)
    end
    Note over API,PP: TX 종료 후 외부 PG 호출
    API->>PP: POST /v2/checkout/orders (intent=AUTHORIZE)
    alt Create Order 실패
        API->>DB: 보상 트랜잭션 (예약 EXPIRED 전환 + 감사 로그, 행 삭제 금지)
        API-->>Guest: 502 PAYMENT_PROVIDER_ERROR
    else Create Order 성공
        API->>DB: INSERT reservation_payments (payment_kind=INITIAL, status=CREATED, order_id)
        API-->>Guest: 201 Created (reservationCode, paypal.orderId, paymentExpiresAt, pendingToken)
    end
    Guest->>PP: PayPal JS SDK 카드/계정 승인
    Guest->>API: POST /public/reservations/:code/payment/authorize (Idempotency-Key)
    API->>PP: POST /v2/checkout/orders/{orderId}/authorize
    API->>DB: 금액·통화·TTL 검증 → CONFIRMED / AUTHORIZED 갱신
    API-->>Guest: 200 OK (확정 완료)
```

1. **Step 3 (짧은 DB TX — 슬롯 선점):** 64-bit Advisory Lock 내에서 잔여 정원을 확인하고 `reservations`에 `status = 'PENDING_PAYMENT'`, `deposit_status = 'PENDING'`, `pending_expires_at = NOW() + INTERVAL '10 minutes'`를 INSERT 후 즉시 커밋한다.
2. **Step 3.5 (TX 외부 — PayPal Order 생성 및 보상 만료 처리):** 커밋 직후 PayPal `Create Order` (`intent: "AUTHORIZE"`)를 호출한다. 주문에는 고객 전화번호에서 뽑은 국가(`guest_country_code`, 2자리 ISO 코드일 때만)를 결제자 국가(`payer.address.country_code`)로 넣어 booking 카드 폼의 국가 선택이 그 국가로 열리게 한다(없으면 PayPal이 접속 IP 국가로 정함, 인원 증가 재승인 주문도 동일). 성공 시 `reservation_payments`에 `payment_kind = 'INITIAL'`, `status = 'CREATED'`, `order_id`, `authorized_amount = deposit_amount`를 저장한다. **PayPal 호출이 실패하면 즉시 보상 트랜잭션으로 선점한 `reservations` 레코드를 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`로 전환** 하고 감사 로그(`RESERVATION_EXPIRE`)를 남겨 유령 슬롯 점유를 막은 뒤 `502 PAYMENT_PROVIDER_ERROR`를 반환한다. 예약 행은 삭제하지 않는다.
3. **Step 4 (고객 승인 완료 — `authorize`):** 고객이 10분 내에 PayPal JS SDK 승인을 마치면 `POST /public/reservations/:code/payment/authorize`를 호출한다. 백엔드는 PayPal `Authorize Order`를 실행해 반환된 `authorizationId`, 승인 금액(`authorized_amount`), 통화(`USD`), 만료 시각(`expires_at = authorized_at + 29 days`)을 서버 측 산정 금액과 대조 검증한 뒤 `status = 'CONFIRMED'`, `deposit_status = 'AUTHORIZED'`, `pending_expires_at = NULL`로 확정한다.
4. **Step 4' (서버 측 완결 — `CHECKOUT.ORDER.APPROVED` Webhook):** 고객이 PayPal 승인 직후 탭을 닫거나 네트워크가 끊겨 Step 4 호출이 도착하지 않으면, 고객은 결제를 마쳤다고 인식하는데 예약은 10분 뒤 `EXPIRED`가 되는 사고가 생긴다. 이를 막기 위해 백엔드는 `CHECKOUT.ORDER.APPROVED` Webhook 수신 시 해당 주문 행이 `CREATED`이고 예약이 아직 `PENDING_PAYMENT`(TTL 이내)이면 **Step 4와 동일한 authorize·검증·확정을 서버가 직접 수행** 하고 확정 메일을 발송한다. 증원 재가승인(`INCREMENTAL`) 주문은 Webhook으로 확정하지 않으며 고객의 `authorize-additional` 호출로만 확정된다. 클라이언트 경로와 Webhook 경로는 같은 `PayPal-Request-Id`(`auth:{paymentId}`)와 결제 행 상태 검사로 멱등하게 수렴하며, 늦게 도착한 쪽은 이미 확정된 결과(`200 OK`)를 그대로 반환한다.

### 3.2 10분 TTL 만료 및 지연 승인(Late Authorization) 방어

- **신규 예약 (`PENDING_PAYMENT`):** 10분(`reservations.pending_expires_at`)이 경과하면 슬롯 점유는 즉시 해제되며, 정리 배치에 의해 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`로 확정된다.
- **같은 홀드 재사용 (`resumePendingToken`):** Step 4에서 뒤로 가 Step 3을 다시 제출하면 생성 응답의 `pendingToken`으로 기존 `PENDING_PAYMENT` 예약을 재사용한다. 예약금액이 같으면 **같은 PayPal 주문** 을 그대로 반환하고, 인원 변경으로 금액이 바뀌면 새 주문(`PayPal-Request-Id = order:{reservationId}:v{version}`)을 만들고 이전 `CREATED` 주문 행은 `EXPIRED`로 버린다. 이전 주문으로 authorize를 시도하면 PayPal 호출 없이 `409 PAYMENT_ORDER_SUPERSEDED`, `CHECKOUT.ORDER.APPROVED` Webhook도 `CREATED`가 아닌 행이므로 무시하며, 뒤늦게 성사된 가승인은 아래 안전망이 `Void`한다. TTL(`pending_expires_at`)은 연장하지 않는다([reservation-api.md](../api/reservation-api.md) 4.3.1절).
- **이탈 즉시 해제 (`POST /public/reservations/:code/release`):** 고객이 결제 화면을 떠나면 `pendingToken`으로 홀드를 즉시 `EXPIRED`(TTL 만료와 같은 전이)로 바꾸고 `CREATED` 결제 행도 `EXPIRED`로 정리한다. 결제 대기 예약에는 가승인이 존재하지 않으므로(authorize가 확정과 원자적으로 처리) `PAYMENT_VOID`는 만들지 않고, 뒤늦은 가승인은 아래 안전망이 해제한다. 확정 예약은 `409 RESERVATION_ALREADY_CONFIRMED`로 거부한다([reservation-api.md](../api/reservation-api.md) 4.3.2절).
- **미결제 만료 행 30일 후 삭제:** 가승인 이력(`authorization_id` 또는 `CREATED`/`EXPIRED` 외 상태)이 전혀 없는 `EXPIRED` 예약과 그 미결제 결제 행은 30일 후 `purge-abandoned-holds` 배치가 삭제한다. 가승인이 한 번이라도 성사된 예약은 결제 증빙으로 보관한다([reservation-and-slot-policy.md](./reservation-and-slot-policy.md) 2.4절).
- **증원 재가승인(교체) (`INCREMENTAL`):** 10분(`reservation_payments.pending_expires_at`)이 경과하거나 고객이 결제 중 이탈하면 해당 교체 주문 행만 `status = 'EXPIRED'`로 전환되며, **기존 확정 예약(원래 인원·일시·원래 가승인)은 전혀 훼손되지 않고 그대로 유지** 된다.
- **TTL 상수:** 결제 대기 시간은 코드 상수 `PAYMENT_TTL_MINUTES = 10`(`src/config/constants.ts`) 하나로 관리하며, 신규 예약(`pending_expires_at`)과 증원 재가승인(교체) 주문(`reservation_payments.pending_expires_at`) 생성에 공통 사용한다(환경변수 아님). Booking Step 4는 생성 응답의 `paymentExpiresAt`으로 남은 시간 카운트다운을 표시한다.
- **Booking Step 4 위약금 동의 게이팅:** 4단계 위약금 표 아래 필수 동의 체크 전에는 PayPal 버튼을 비활성화(SDK `actions.disable()`)해 결제 창이 열리지 않으며, 체크 전 클릭 시 동의 안내를 표시한다. 서버 측 검증은 바뀌지 않는다([booking-spec.md](https://github.com/DongWon-Sehr/wangbijib-rms-booking/blob/dev/docs/booking-spec.md) Step 4).
- **지연 승인 방어 (`authorize` / `authorize-additional`):** 만료 이후 고객의 승인 확정 요청이 도착하면(예약이 `EXPIRED`·`CANCELLED`이거나 `pending_expires_at <= NOW()`), 백엔드는 **PayPal `Authorize Order`를 호출하지 않는다.** `AUTHORIZE` intent 주문은 고객이 PayPal에서 승인만 하고 서버가 authorize하지 않으면 카드 홀드가 생기지 않으므로 해제할 가승인도 없다.
  1. 해당 예약은 만료 배치와 동일하게 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, 결제 행(`CREATED`)은 `EXPIRED`로 즉시 정리하고 감사 로그(`PAYMENT_EXPIRE`)를 남긴다. (증원 재가승인(교체)이면 교체 주문 행만 `EXPIRED`이며 기존 확정 예약·기존 가승인은 그대로다. 이 요청 경로에서는 감사 로그를 남기지 않고, TTL 배치가 먼저 만료시킨 경우에만 `PAYMENT_EXPIRE`가 기록된다.)
  2. `PAYMENT_VOID` 작업과 고객 안내 메일(`PAYMENT_EXPIRED_VOIDED`)은 만들지 않는다.
  3. 고객에게 **`409 PAYMENT_TTL_EXPIRED`** 를 반환하며, Booking은 *"결제 시간이 지나 예약이 완료되지 않았습니다. 청구된 금액은 없습니다."* 취지로 안내한다(카운트다운 `00:00` 도달 시도 같음). 고객이 **예약 시간 다시 확인하기** 를 누르면 결제 대기 상태를 지우고 새 `Idempotency-Key` 로 **Step 2** 에 돌아가 가용 슬롯을 다시 조회한다 — 이전 시간이 아직 `AVAILABLE` 이면 선택 유지, 마감이면 선택 해제 + `SLOT_FULL` 안내. Step 3 입력 정보(이름·이메일·전화·요청사항)는 유지되고 동의 체크는 다시 받는다(booking #30).
- **authorize 진행 중 해제·만료 경합 방어:** PayPal `Authorize Order` 호출 도중 고객 이탈 해제·TTL 만료 배치·주문 교체가 먼저 커밋될 수 있으므로, 확정 갱신은 조건부(`reservation_payments.status = 'CREATED'` 그리고 `reservations.status = 'PENDING_PAYMENT' AND pending_expires_at > NOW()`)로 실행한다. 0행이면 트랜잭션을 롤백하고 방금 생성된 가승인을 지연 승인과 같은 경로로 해제한다: 결제 행 `authorization_id` 기록 + `VOID_PENDING`(outbox 성공 시 `VOIDED`), `PAYMENT_VOID`(`void:{paymentId}`, `PAYMENT_EXPIRED_VOIDED` 안내 메일), 감사 로그 `PAYMENT_LATE_AUTH_VOIDED`, 응답 `409 PAYMENT_TTL_EXPIRED`. 예약은 **절대 `EXPIRED` → `CONFIRMED`로 바뀌지 않는다**. 증원 재가승인(`authorize-additional`)도 교체 주문 행 갱신을 `status = 'CREATED'` 조건으로 실행해, TTL 배치가 먼저 만료시켰으면 롤백 후 새 가승인을 `Void`하고 `409 PAYMENT_TTL_EXPIRED`를 반환한다(기존 확정 예약·기존 가승인 유지). TTL 만료 배치는 이미 `status = 'PENDING_PAYMENT'` 조건부 갱신이라 반대 방향 경합은 authorize 쪽 가드로 닫힌다.
- **Stripe 지연 승인 (v0.14.0):** Stripe 는 브라우저(Stripe.js)가 확정 호출 전에 카드를 홀드하므로 위의 "authorize 를 부르지 않으면 홀드 없음" 이 성립하지 않는다. 만료 후 도착한 Stripe 주문은 제공사에 PaymentIntent 상태를 조회해 홀드(`requires_capture`)가 있으면 즉시 아래 안전망과 같은 해제(`VOID_PENDING` + 해제 outbox + `PAYMENT_LATE_AUTH_VOIDED`, `INITIAL` 이면 `PAYMENT_EXPIRED_VOIDED` 메일)를 만들고 `409 PAYMENT_TTL_EXPIRED` 를 반환한다. 조회 실패 시에는 Webhook 이 처리한다(조건부 갱신으로 중복 해제 없음).
- **일시 오류는 `FAILED` 로 만들지 않음 (v0.14.0):** `authorize-additional` 의 제공사 호출이 시간 초과·5xx·429 로 실패하면 제공사에서 가승인이 이미 됐을 수 있으므로 교체 주문을 `CREATED` 로 둔다(재요청은 같은 요청 ID 로 재생, 아니면 TTL 만료 후 아래 안전망이 해제). 거절(영구 오류)만 `FAILED` 이며, 안전망은 `FAILED` 주문에 뒤늦게 생긴 가승인도 해제한다. 두 장치를 함께 둔 이유: `FAILED` 만 안전망에 넣으면 시간 초과 직후 TTL 안에 도착한 Webhook 은 여전히 "authorize 호출이 처리" 로 보고 넘기는데, `CREATED` 를 유지하면 고객 재시도가 그 가승인을 그대로 확정하고 재시도가 없으면 TTL 배치가 `EXPIRED` 로 만든 뒤 해제되기 때문이다.
- **안전망 (`PAYMENT.AUTHORIZATION.CREATED` Webhook):** 그럼에도 만료된 주문에 가승인이 뒤늦게 성사된 것이 Webhook으로 확인되면(결제 행 `EXPIRED`·`FAILED`, 또는 `CREATED`인데 TTL 경과·예약 `EXPIRED`/`CANCELLED`), 백엔드는 **`PAYMENT_VOID` outbox 작업을 기록하고 즉시 실행** 해 해당 `authorizationId`를 자동 해제하고(실패 시 `process-outbox` 재시도) 감사 로그(`PAYMENT_LATE_AUTH_VOIDED`)를 남긴다. 신규 예약(`INITIAL`) 주문이면 Void 성공 후 `PAYMENT_EXPIRED_VOIDED` 안내 메일을 발송한다.

### 3.3 `authorized_amount`, `captured_amount` 및 위약금 메타데이터 분리 관리

증원 재가승인(교체) 및 부분 승인(`Partial Capture` — D-2 50% 위약금 취소 등)의 정합성과 정산 감사 추적을 보장하기 위해 결제 금액·구분·위약금 컬럼을 역할별로 엄격히 분리한다.

| 테이블.컬럼 | 의미 | 갱신 시점 |
|---|---|---|
| `reservations.deposit_amount` | 현재 예약의 **단일 활성 `AUTHORIZED` 결제 건의 `authorized_amount`** (USD 기준, API 응답 필드 `totalAuthorizedAmountUsd`로 단일화) | 최초 가승인 확정 시 기록, 증원 재가승인(교체, `INCREMENTAL`) 확정 시 새 결제 건 금액(`calcDeposit(newPax)`)으로 교체( **인원 축소 시 감액하지 않고 원액 유지** ) |
| `reservation_payments.payment_kind` | 결제 건 구분 (`'INITIAL'` \| `'INCREMENTAL'`) | 최초 예약 주문 생성 시 `'INITIAL'`, 증원 재가승인(교체) 주문 생성 시 `'INCREMENTAL'` (인원 증가로 현재 구간 금액이 기존 가승인액보다 커질 때 새 인원 기준 예약금 전액을 가승인하는 교체 건) |
| `reservation_payments.authorized_amount` | 해당 결제 건으로 PayPal에 실제 가승인(홀드)된 원금 | `authorize` / `authorize-additional` 확정 시 기록 ( **불변** ) |
| `reservation_payments.captured_amount` | 위약금 구간 취소(D-2 50% / D-1·당일 100%) 또는 노쇼 확정 시 해당 건에서 실제 승인 완료된 금액 (`NULL` 또는 `> 0`) | `capture` 확정 시 기록 (`0 < captured_amount <= authorized_amount`) |
| `reservation_payments.refunded_amount` | 승인 완료 건에 대해 사후 수동 환불(100% 전액 또는 50% 부분 환불)된 금액 (`NUMERIC(10,2) NULL`, USD 기준) | `refund` 확정 시 기록 (`0 < refunded_amount <= captured_amount`; 전액 환불 시 `REFUNDED`, 50% 부분 환불 시 `PARTIALLY_REFUNDED`) |
| `reservation_payments.provider_fee` | PayPal `Capture` 응답의 `seller_receivable_breakdown`에서 추출한 결제 수수료 (`NUMERIC(10,2) NULL`, USD 기준, 지점 부담) | `Capture` 확정 시 기록 (`Void` 시 `NULL`) |
| `reservation_payments.refunded_fee` | 환불 시 PayPal이 돌려준 결제 수수료 누적액 (`seller_payable_breakdown.paypal_fee`, `NUMERIC(10,2) NULL`). 최종 부담 수수료 = `provider_fee - refunded_fee` | 환불 완료·`PAYMENT.CAPTURE.REFUNDED` 시 기록 |
| `reservation_payments.net_amount` | 결제사 순수령액(결제 수수료를 뺀 실제 매입금액)이자 지점 정산 기준액 (`net_amount = captured_amount - provider_fee`, `NUMERIC(10,2) NULL`, USD 기준) | `Capture` 확정 시 `seller_receivable_breakdown`에서 추출·기록 (`Void` 시 `NULL`) |
| `reservation_payments.penalty_rate` | 적용된 위약금 비율 (`0` / `50` / `100`, `%`) | `Void`(`0`) 또는 `Capture`(`50` / `100`) 확정 시 기록 |
| `reservation_payments.capture_reason` | 예약금 승인 사유 (`NO_SHOW`, `LATE_CANCEL_50`, `LATE_CANCEL_100`, `ADMIN_MANUAL`) | `Capture` 확정 시 기록 |
| `reservation_payments.pending_changes_json` | `INCREMENTAL` 재가승인(교체) 대기 중 기존 확정 예약을 덮어쓰지 않고 임시 보관하는 변경 예정 값 (`pax`, `reservedDate`, `slotTime`, `notes`) | 교체 주문 생성 시 저장, 재가승인 확정 시 예약에 원자적 반영 |
| `reservation_payments.pending_expires_at` | `INCREMENTAL` 재가승인(교체) 주문(`status = 'CREATED'`)의 결제 대기 만료 시각 (`NOW() + 10분`) | 교체 주문 생성 시 설정, 확정 또는 만료 시 정리 |

### 3.4.0 인원 변경 시 예약금 규칙 (대표 결정 2026.12.26)

예약금 구간표(2.1절)는 콘솔에서 바뀔 수 있으므로, 기존 예약의 인원이 바뀔 때 어느 표·어느 금액을 적용하는지를 아래 여섯 가지로 정한다. 고객 변경(`PATCH /public/manage/:token`, 3.4절)과 직원 변경(`PATCH /admin/reservations/:id`, 3.4.1절) 모두 같은 규칙이다.

1. **기준 구간표:** 인원 변경 시점의 **현재 구간표** 를 쓴다(예약 당시의 구간표가 아니다).
2. **인원 증가:** 새 인원의 현재 구간 금액이 이미 낸 예약금(또는 아직 내지 않은 청구액)보다 **크면** 그 금액으로 다시 가승인한다 — 고객 변경은 즉시 결제(3.4절 증원 재가승인), 직원 변경은 결제 요청 메일 + 요청 후 1시간 기한(미결제 시 늘린 인원 요청만 취소되고 예약은 원래 인원·원래 예약금 그대로, 3.4.1절). 새 금액이 **같거나 작으면** 추가 결제 없이 기존 예약금을 유지한다(낮추지 않는다). 아직 내지 않은 청구(결제 대기·가승인 실패)를 직원이 늘려 올리면 원래 결제 기한까지 결제해야 반영되고, 미결제면 기존 규칙대로 예약 전체가 자동 취소된다(3.4.1절).
3. **인원 감소:** 어떤 경우에도 추가 결제·결제 요청이 없다. 이미 낸 예약금(가승인)은 그대로 유지하며 차액을 환불·해제하지 않는다(4.2절). 아직 내지 않은 청구(결제 대기 `DEPOSIT_PENDING`·가승인 실패 `AUTH_FAILED`)는 새 인원의 현재 구간 금액으로 다시 계산해 **더 작으면 낮추고**, 새 인원이 구간 밖(예약금 비대상)이면 청구를 없앤다(`NA`, 3.6절).
4. **인원을 바꾸지 않는 변경:** 날짜·시간·메모·지점 이동 등은 예약금을 다시 계산하지 않는다(날짜 연기로 가승인 만료 범위를 벗어나 재가승인하는 경우는 5절 — 금액은 다시 계산하지 않고 현재 활성 가승인액(저장된 예약금) 그대로다).
5. **소급 없음:** 구간표를 바꿔도 기존 예약의 예약금·상태는 바뀌지 않는다. 기존 예약에는 위 1 ~ 4가 다음 인원 변경 때만 적용된다.
6. **방문 2시간 전:** 방문(날짜+시간, KST) 2시간 전부터는 **예약금이 늘어나는 인원 증가만** 막는다(`422 DEPOSIT_REQUEST_TOO_LATE`, 고객·콘솔 공통). 인원 감소와 예약금이 늘지 않는 증가는 변경 마감까지 허용한다.

- **미납 청구 금액 정리:** 아직 내지 않은 청구는 인원을 늘리면 새 금액이 더 클 때만 올리고(`MAX`), 줄이면 새 금액이 더 작을 때만 내린다(`MIN`). 즉 인원을 늘려 청구가 내려가거나 줄여 청구가 올라가는 일은 없다. 고객이 관리 화면에서 인원을 줄이면 재결제 화면 없이 바로 반영되고(청구액만 낮아지거나 없어짐), 남은 청구는 따로 결제한다. 직원이 인원을 늘려 결제 대기(`DEPOSIT_PENDING`)·가승인 실패(`AUTH_FAILED`) 청구액이 올라가면 6항의 2시간 제한을 적용하고, **늘린 인원·새 청구액은 바로 반영하지 않고 고객이 원래 결제 기한까지 새 금액을 결제해야 반영** 한다(3.4.1절 미납 예약 증원, 대표 결정 2026.12.26 — 이전의 '바로 반영' 동작을 대체). 고객에게는 **예약금 변경 안내 메일(`DEPOSIT_AMOUNT_CHANGED`) 1통** 을 보낸다(이 수정의 예약 변경 메일 `BOOKING_MODIFIED` 대신이며, 예전의 `DEPOSIT_REQUESTED`·`DEPOSIT_AUTH_FAILED` 재발송은 없앴다). 메일은 요청한 새 인원·예약금, 바뀐 항목 표, 결제 기한(결제 대기는 `deposit_due_at`, 가승인 실패는 방문 3일 전 23:59 KST — 둘 다 그대로, 두 번째 기한 없음), "결제하면 변경이 확정되고, 기한까지 결제하지 않으면 예약이 무료로 자동 취소" 안내와 `Pay Deposit` 버튼(관리 링크)을 담는다. 아직 안 나간 이전 금액 메일은 취소하고, `request_key = deposit-amount-changed:<예약 ID>:<수정 시각 epoch ms>`. 이메일이 없거나 템플릿이 꺼졌거나 결제사 오류로 재시도가 중단된 예약(`holdRetryStopped`)이면 이 메일 없이 지점·본사 텔레그램(`예약금 미결제`/`예약금 가승인 실패`, 직원 연락 필요: 인원 변경 요청·새 금액·관리 링크 전달)으로 알린다. 기한이 이미 지난 미납 예약(직원이 처리하는 이관 예약)은 요청을 열지 않고 예전처럼 인원·청구액을 바로 반영한다(`BOOKING_MODIFIED`, 인원 정정이라 6항 2시간 제한도 없음). 기한에 자동 취소되지 않는 미납 예약(결제 링크 메일을 못 받은 이관 예약, `holdRetryStopped`)은 요청 안내(활동 로그·직원 연락 텔레그램·관리 화면 `staffPaxRequest.cancelsIfUnpaid = false`)에 자동 취소 문구를 넣지 않는다. 직원이 공개 최대 인원(지점 `max_pax`·79명)을 넘겨 늘린 요청도 고객이 그 인원으로 결제할 수 있다. 청구가 내려가면 예약금 메일은 없다(재결제 없음, `BOOKING_MODIFIED` 만). 단, 고객이 받은 결제 안내가 하나도 없는 상태에서(아직 안 나간 안내 메일을 아래처럼 닫은 경우) 청구가 0보다 크게 남으면 원래 안내(결제 대기 `DEPOSIT_REQUESTED`, 가승인 실패 `DEPOSIT_AUTH_FAILED`)를 새 금액으로 다시 넣는다 — 새 결제 요청이 아니라 원래 요청의 전달이다(`request_key` `deposit-request:<예약 ID>:resend:<epoch ms>` / `deposit-auth-failed-resend:<예약 ID>:<epoch ms>`). 고객이 관리 화면에서 직접 늘리면 그 자리에서 결제하므로 이 메일도 없다. 메일 본문은 큐에 넣을 때 금액이 박히므로, 청구가 내려가거나 없어지면(고객·직원 수정 모두) 아직 안 나간 이전 금액 메일(`DEPOSIT_REQUESTED`·이관 `legacy-deposit-pending`·`DEPOSIT_AUTH_FAILED`·`DEPOSIT_AMOUNT_CHANGED`)을 같은 트랜잭션에서 보내지 않고 닫는다(`DONE`, 사유 `Cancelled: deposit amount changed`, 청구가 없어지면 `Cancelled: deposit no longer required`). 직원 증원 요청이 끝나면(직원이 인원을 다시 바꿈·지점 이동·기한 만료) 그 요청의 아직 안 나간 안내 메일(`PAX_INCREASE_REQUESTED`·`DEPOSIT_AMOUNT_CHANGED`)도 같은 방식으로 닫는다(사유 `Cancelled: staff request ended`). 직원 수정으로 끝났는데 원래 청구가 남아 있고 고객이 받은 결제 안내가 하나도 없으면 위와 같이 원래 안내를 현재 인원·금액으로 다시 넣는다(예: 결제 대기 19인 → 20인 요청 → 발송 전 12인으로 낮추면 20인·`$200` 메일은 닫히고 12인·`$100` 결제 안내가 나감). **이전 금액 결제 차단:** 메일은 관리 화면 링크라 금액은 고객이 결제 화면을 여는 시점의 청구액으로 정해진다. 직원 수정으로 청구액이 바뀌면(결제 대기·가승인 실패, 올림·내림 모두) 그 전에 열어 둔 재결제 주문(`INCREMENTAL`, `CREATED`)을 같은 트랜잭션에서 `EXPIRED` 로 바꾼다. 이전 금액 주문을 완료하면 `authorize-additional` 이 결제사 승인 없이 `409 VERSION_CONFLICT` 를 돌려주고(Stripe 에서 이미 잡힌 홀드는 지연 가승인 Webhook 이 해제), 고객은 결제 화면을 다시 열어 새 금액으로 결제한다.
- **카드 저장(`CARD_SAVED`) 예약:** 카드만 저장되고 가승인은 방문 3일 전에 걸리므로(3.6절) 결제 요청 없이 가승인 예정 금액만 정한다. 인원을 늘려 새 금액이 더 클 때만 올리고, 줄이면 기존 금액을 유지한다. 직원이 늘려 금액이 오르면 `BOOKING_MODIFIED` 대신 `DEPOSIT_AMOUNT_CHANGED` 를 보내되 결제 버튼·기한 없이 "방문 3일 전 저장된 카드로 새 금액이 가승인된다" 고만 안내한다.
- **구간 순서를 가정하지 않음:** 구간표는 인원이 많을수록 비싸지 않을 수 있으므로(2.1절), "예약금이 늘어나는 인원 증가" 는 항상 인원이 늘고 새 금액이 기존 금액보다 큰 경우로만 판단한다.

### 3.4 인원 증가 시 고객 증원 재가승인(교체) 및 단일 활성 가승인 원칙

고객은 비회원 관리 페이지(`/r/:token`)에서 변경 마감(`modify_cutoff_minutes`, 기본 30분 전)까지 **새 인원 기준 예약금 전액을 새 PayPal 주문으로 가승인** 하여 기존 예약을 취소하지 않고 직접 증원할 수 있다(증원 재가승인(교체)). 새 가승인이 확정되면 기존 가승인은 해제되어 예약에는 항상 활성 가승인 1건만 남는다.

1. **재가승인 금액 및 필요 여부 (`예약금 비대상 → 예약금 대상` 및 현재 구간 금액이 더 큰 인원 증가 공통, 3.4.0절):**
   - `newDepositAmountUsd = calcDeposit(newPax)` (단, `newPax <= MIN(79, branch.max_pax)`). 차액이 아니라 **새 인원 기준 예약금 전액** 이다.
   - `newDepositAmountUsd > totalAuthorizedAmountUsd`이면 증원 재가승인(교체) 절차를 개시하고, `newDepositAmountUsd <= totalAuthorizedAmountUsd`(동일 구간 변경, 과거 축소 후 기존 가승인 한도 내 재증원, 또는 금액이 같거나 더 낮은 구간으로의 증가)이면 추가 결제 없이 즉시 변경을 반영한다.
   - **날짜 연기로 인한 재가승인:** 인원 증가가 없더라도 새 방문일이 활성 가승인 만료 범위를 벗어나면(`new reserved_date + 2일 > expires_at`, 5절) 같은 교체 절차로 `MAX(calcDeposit(newPax), 현재 활성 가승인액)`을 재가승인한다(인원 축소 시 감액 없음 원칙 유지 — 증원 재가승인은 정의상 `calcDeposit(newPax)`가 더 크므로 재가승인 금액은 사유와 무관하게 이 식으로 통일된다). 인원 증가와 동시 발생 시 1회로 처리하며 응답의 `reauthorizationReason`(`"PAX_INCREASE"` \| `"DATE_EXPIRY"` \| `"BOTH"`)으로 사유를 구분한다.
2. **기존 확정 예약 보호 (2단계 커밋):**
   - `PATCH /public/manage/:token`에서 재가승인이 필요할 때 기존 `reservations` 레코드를 즉시 덮어쓰지 않는다.
   - `reservation_payments`에 `payment_kind = 'INCREMENTAL'`, `status = 'CREATED'`, `authorized_amount = newDepositAmountUsd`, `pending_changes_json`(변경 예정 `pax`/`reservedDate`/`slotTime`/`notes`), `pending_expires_at = NOW() + INTERVAL '10 minutes'`로 새 PayPal Order(전액)를 생성하고 `requiresAdditionalDeposit: true`, `newDepositAmountUsd`, `paypal.orderId`, `paymentExpiresAt`를 반환한다.
   - 고객이 PayPal JS SDK 승인을 완료한 뒤 `POST /public/manage/:token/payment/authorize-additional`(`Idempotency-Key` 필수)를 호출하면, PayPal `Authorize Order` 검증 후 단일 DB 트랜잭션(일시 변경 포함 시 Advisory Lock으로 새 슬롯 정원 재검증)에서 새 결제 건을 `AUTHORIZED`로 확정하고 `reservations.pax`, `reservations.deposit_amount`(새 결제 건 금액), `reservations.deposit_status = 'AUTHORIZED'` 및 `pending_changes_json`의 변경사항을 원자적으로 반영한다. **같은 트랜잭션에서 기존 활성 가승인 건은 `VOID_PENDING`(해제 대기)으로 전환하고 `PAYMENT_VOID` outbox 작업을 기록** 하며, 해제 완료 시 `VOIDED`로 전환한다(실패 시 `process-outbox` 재시도, `DEAD` 시 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패` 후 `VOID_PENDING` 유지).
   - **교체된 홀드의 Webhook 동기화:** 기존 건의 `PAYMENT.AUTHORIZATION.VOIDED` Webhook은 해당 결제 행만 `VOIDED`로 동기화하며, 예약에 다른 활성 `AUTHORIZED` 건(새 교체 건)이 있으면 `reservations.deposit_status`(`AUTHORIZED`)를 바꾸지 않는다.
   - **고객 안내:** 기존 홀드 해제가 카드사에 반영되기까지 3~7영업일이 걸릴 수 있어 고객 카드에 일시적으로 홀드 2건(기존 + 신규)이 보일 수 있다. 관리 화면 결과 안내에 이를 명시한다(`BOOKING_MODIFIED` 메일의 시드 본문에는 이 안내 문구가 없다).
   - 고객이 재가승인 결제 중 이탈하거나 10분 TTL이 경과하면 교체 주문만 `EXPIRED`, PayPal 승인 호출이 실패하면 교체 주문만 `FAILED`(`422 PAYMENT_AUTHORIZATION_FAILED`) 처리되며 **기존 확정 예약(원래 인원)과 기존 가승인은 전혀 훼손되지 않고 유지** 된다. (TTL 경과 후 승인 요청이 도착하면 PayPal authorize 없이 `409 PAYMENT_TTL_EXPIRED`를 반환하고, 대기 중 대상 슬롯이 마감된 경우에는 방금 승인된 새 `authorizationId`를 즉시 자동 `Void`한 뒤 `409 SLOT_FULL`을 반환한다. 두 경우 모두 기존 확정 예약·기존 가승인은 유지된다.)
   - **대기 주문 1건 원칙 및 버전 고정 (경합 방지):**
     - 예약당 결제 대기(`CREATED`) `INCREMENTAL` 주문은 최대 1건이다(부분 유니크 인덱스 `uq_reservation_payments_one_pending_incremental`). 대기 중 새 `PATCH`가 오면 기존 대기 주문을 `EXPIRED`로 대체한 뒤 처리한다(미승인 주문이므로 카드 홀드 없음). 동시에 도착한 여러 `PATCH`는 대기 주문 기록 트랜잭션에서 예약 행 잠금(`SELECT … FOR UPDATE`)으로 직렬화되어 모두 `200 OK`를 받고, 마지막에 기록된 주문만 `CREATED`로 남는다(유니크 인덱스 충돌로 `500`이 나지 않음).
     - 교체 주문 생성 시 현재 `reservations.version`을 `base_version`에 저장한다. 고객 변경·취소(가승인 보유 시)와 관리자 지점 이동은 대기 주문을 즉시 `EXPIRED` 처리한다. 관리자 수정·상태 변경은 대기 주문을 즉시 만료시키지 않지만, `base_version` 불일치(또는 예약이 `CONFIRMED`가 아님)로 승인 요청이 `409 VERSION_CONFLICT`가 되고 주문 행은 10분 TTL 배치가 `EXPIRED`로 바꾼다.
     - `authorize-additional` 처리 시 같은 `orderId`의 결제 행이 이미 `AUTHORIZED`로 확정·반영되었으면(같은 주문의 재호출) PayPal을 재호출하지 않고 확정 결과를 `200 OK`로 그대로 반환한다. 요청 주문이 현재 대기 주문과 다르거나(대체되어 `EXPIRED`된 주문 등) `base_version`이 현재 `version`과 다르면 PayPal `Authorize`를 호출하지 않고 `409 VERSION_CONFLICT`를 반환한다. `Authorize` 호출 후 확정 트랜잭션에서 버전 불일치가 발견되면 방금 승인된 새 가승인을 `PAYMENT_VOID` outbox 작업으로 해제하고(기존 가승인은 유지) 동일하게 `409 VERSION_CONFLICT`를 반환한다. 이로써 오래된 `pending_changes_json`이 이후 변경(예: `notes` 수정)을 덮어쓰지 않는다.
3. **단일 활성 가승인 원칙:**
   - 1개 예약은 `reservation_payments`에 **활성 `AUTHORIZED` 건을 최대 1건** 만 가진다(최초 `INITIAL` 또는 마지막으로 확정된 `INCREMENTAL` 교체 건).
   - **총 예약금 (`reservations.deposit_amount` / API `totalAuthorizedAmountUsd`):** 활성 결제 건의 `authorized_amount`.
   - **유효 만료일 (API `depositExpiresAt`):** 활성 결제 건의 `expires_at`. 날짜 연기 시 재가승인 필요 여부(`new reserved_date + 2일 <= expires_at`, 5절)를 이 값으로 판정한다. 재가승인(교체)이 확정되면 새 건의 29일 만료 기간이 새로 시작되는 이점이 있다.
   - **실행 대상:** `Void` / `Partial Capture(50%)` / `Full Capture(100%)`는 활성 `AUTHORIZED` 건 1건에, `Refund`는 승인 완료(`CAPTURED`) 건에 대해 PayPal API를 실행한다.
   - **실패 복구 (Outbox 자동 재시도):** 예약 상태 변경(취소·노쇼 등)과 결제 `outbox_jobs`를 한 트랜잭션에 커밋한 뒤 실행하므로, PayPal 호출이 실패해도 예약 상태 변경은 이미 확정되어 있다. 실패한 결제 건은 `AUTHORIZED`(환불 시 `CAPTURED`)로 남아 `process-outbox`(매 1분, 최대 1시간 간격 백오프, 최대 8회)가 자동 재시도한다. API는 `200 OK`와 함께 `depositProcessing`(성공 시 `"COMPLETED"`, 재시도 대기 시 `"RETRYING"`)을 반환하며, 최대 시도 초과·영구 오류(`DEAD`) 건은 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패` 알림과 함께 콘솔 예약금 영역에 실패(작업 종류·시각·사유)로 표시되고, 직원이 **원래 결제 버튼을 다시 눌러** 처리한다(해제 `[예약금 환불]` = `deposit/void`, 노쇼 승인 `[노쇼 위약금 승인]` = `deposit/capture`, 환불 `[환불 (Refund)]` = `deposit/refund`). 별도 `[재시도]` 버튼·API는 없다. 규칙은 6.4절 끝 **DEAD 작업 다시 처리** 참조.

### 3.4.1 직원 증원 — 결제 후 반영 (v1.12.0)

직원이 콘솔(`PATCH /admin/reservations/:id`)에서 인원을 늘려 새 인원의 현재 구간 금액이 잡힌 금액보다 커지면(예약금 비대상 → 예약금 대상 포함, 3.4.0절 2항, 기본 구간표에서 4인 → 6인·6인 → 10인, 가승인 `$100` 인 11인 → 21인 등) 늘린 인원은 **고객이 새 인원 기준 예약금을 결제해야 반영** 된다. 결정: 대표 2026.12.24("1시간 지나면 다시 원래 인원으로", 8인 → 9인 이상의 자동 취소를 대체).

- **대상:** `CONFIRMED`, 방문 전, `deposit_status` 가 `NA`(잡힌 금액 0) 또는 `AUTHORIZED`(잡힌 금액 = `deposit_amount`)이고 (미납 예약은 아래 '미납 예약 증원') `calcDepositUsd(새 인원)` 이 잡힌 금액보다 클 때. 이전 홈페이지(`legacy_squarespace`) 결제 예약은 제외(인원 바로 반영). 방문 2시간 전부터는 `422 DEPOSIT_REQUEST_TOO_LATE`(5.3.1절과 같음).
- **저장:** 예약의 `pax` 는 그대로 두고(날짜·시간·이름 등 다른 수정은 바로 반영), `reservation_payments` 에 `INCREMENTAL` · `CREATED` 행을 만든다: `order_id` 없음, `authorized_amount` = 새 예약금, `pending_changes_json` = 새 `pax`·`reservedDate`·`slotTime`·`notes`, `base_version` = 저장 후 버전, `pending_expires_at` = 요청 + 1시간(`depositRequestDeadline`), `raw_payload.requestedBy = 'STAFF'`. 열린 대기 주문은 예약당 1건(3.4절 2항)이라 이전 대기 주문은 `EXPIRED`.
- **고객 안내:** `PAX_INCREASE_REQUESTED` 메일(이름 "인원 변경 예약금 결제 요청", 새 인원·예약금·결제 기한, 인원 이전 → 새 값 표). 이메일이 없거나 템플릿이 꺼져 있으면 지점·본사 텔레그램 `⚠️ 예약금 미결제`("직원 연락 필요 … 예약 관리 링크를 전달해 주세요(미결제 시 원래 인원 유지)").
- **결제:** 관리 화면(`GET /public/manage/:token` 의 `staffPaxRequest`)에서 고객이 그 인원으로 `PATCH` 하면 3.4절 재가승인 흐름 그대로 진행한다. 이때 새 주문의 결제 기한은 10분이 아니라 직원 요청의 기한을 이어받고, 금액도 다시 계산하지 않고 요청 행에 저장된(메일로 안내한) 금액이다(그사이 구간표가 바뀌어도 같음). 확정되면 새 인원 반영, 기존 가승인 해제. 결제가 실패해도(결제사 거절·금액 불일치로 해제) 직원 요청은 끝나지 않는다 — 같은 금액·기한으로 다시 열려 메일 링크·관리 화면에서 다시 결제할 수 있다. 요청을 끝내는 것은 직원의 취소·변경, 결제 완료, 기한뿐이다(대표 결정 2026.12.26).
- **미결제:** 기한이 지나면 만료 배치(매 1분)가 요청 행만 `EXPIRED` 로 바꾼다. **예약은 원래 인원·원래 예약금 그대로이며 자동 취소하지 않는다.**
- **요청 중 직원 수정:** 인원을 건드리지 않는 수정(메모·일시 등)은 요청을 유지한다(`base_version`·날짜·시간을 새 값으로 갱신). 인원을 다시 바꾸면 요청은 `EXPIRED` 되고 새 인원 기준으로 다시 판단한다. 고객이 관리 화면에서 다른 변경(메모·이메일 등)을 바로 반영하면 고객 자신의 대기 주문만 만료되고 직원 요청은 그대로 열려 있다(요청을 끝내는 것은 직원의 취소·변경, 결제 완료, 기한뿐). 요청과 다른 인원으로 미납 청구를 결제하려는 시도는 `409 STAFF_PAX_REQUEST_OPEN` 그대로.
- **미납 예약 증원 (결제 대기 `DEPOSIT_PENDING`·가승인 실패 `AUTH_FAILED`, 대표 결정 2026.12.26):** 아직 내지 않은 청구액이 인원 증가로 올라가면(3.4.0절 미납 청구 금액 정리) 위와 같이 요청 행을 만든다 — 예약의 `pax`·`deposit_amount`·`deposit_status`·`deposit_due_at` 는 그대로(예: 6인 `$50` 결제 대기를 10인으로 늘리면 6인·`$50` 그대로, 요청은 10인·`$100`). 차이점: ① 요청 기한(`pending_expires_at`)은 1시간이 아니라 **원래 결제 기한**(`owedDepositDeadline` — 결제 대기 `deposit_due_at`, 가승인 실패 방문 2일 전 00:00 KST, 날짜를 바꾸면 새 방문일 기준으로 함께 갱신)이며 두 번째 기한은 없다. ② 안내 메일은 `PAX_INCREASE_REQUESTED` 가 아니라 `DEPOSIT_AMOUNT_CHANGED`(3.4.0절). ③ **미결제면 예약 전체가 기존 자동 취소 규칙대로 취소** 된다(`hold-saved-cards` 의 미납 자동 취소, `DEPOSIT_UNPAID`/`DEPOSIT_AUTH_FAILED` — 요청 행은 같은 시각 만료 배치 또는 자동 취소 트랜잭션이 `EXPIRED`). ④ 요청이 열려 있는 동안 관리 화면에서는 **요청한 인원·금액만 결제** 할 수 있다: 이전 금액 재결제(`DEPOSIT_RETRY` — 인원을 보내지 않거나 요청보다 적은 인원)는 `409 STAFF_PAX_REQUEST_OPEN` 으로 거부(인원을 줄이는 변경은 그대로 바로 반영되고 요청은 만료). 결제가 확정되면 3.4절 재가승인과 같이 새 인원 반영, `deposit_status = AUTHORIZED`(또는 카드 저장), `deposit_due_at = null`, `예약 변경` 텔레그램·활동 로그·`BOOKING_MODIFIED` 메일 — 이후 자동 취소 대상이 아니다. ⑤ 이관 예약 리마인더(`send-legacy-deposit-reminders`)는 요청이 열려 있는 동안 이전 금액으로 보내지 않는다. 기한이 이미 지난 미납 예약은 요청 없이 바로 반영(3.4.0절).
- **카드 저장(`CARD_SAVED`) 예약:** 잡힌 금액이 없으므로 요청 없이 인원을 바로 반영하고, 새 금액이 더 클 때만 가승인 예정 금액(`deposit_amount`·결제 행 `authorized_amount`)을 올린다(줄이면 유지, 3.4.0절, 3.6절 고객 변경과 같음).
- **직원 화면:** 목록·상세 응답의 `pendingPaxChange`(`pax`·`depositAmountUsd`·`expiresAt`, 고객 본인 증원 결제 중에도 표시)로 "인원 변경 결제 대기" 를 보여 준다.
- 콘솔 예약금 대상 인원 **생성** 은 그대로 `DEPOSIT_PENDING` + 1시간 안 미결제 시 자동 취소(3.6절)다.

### 3.5 관리자 지점 이동 시 가승인 이전 (`TRANSFERRED`)

관리자 지점 이동(`POST /admin/reservations/:id/transfer`, [reservation-and-slot-policy.md](./reservation-and-slot-policy.md) 5.3.2절)은 원래 예약 취소 + 대상 지점 새 예약 생성이지만, **예약금은 해제·재승인 없이 그대로 새 예약으로 옮긴다.**

- **가승인 재연결:** 원래 예약에 활성 `AUTHORIZED` 결제 건이 있으면 같은 DB 트랜잭션에서 그 `reservation_payments` 행의 `reservation_id`만 새 예약으로 갱신한다. PayPal 호출(`Void`·신규 `Authorize`)은 없으며 `authorization_id`·`authorized_amount`·`expires_at`은 그대로 유지된다(단일 활성 가승인 원칙 유지).
- **예약의 예약금 필드:** 새 예약 `deposit_status = 'AUTHORIZED'`, `deposit_amount` = 원래 값 복사. 원래 예약 `deposit_status = 'TRANSFERRED'`(가승인을 다른 예약으로 이전함 — 위약금·승인·환불 대상 아님).
- **이력 행:** 이미 종결된 과거 결제 행(`VOIDED`·`EXPIRED` 등)은 원래 예약에 남긴다. 결제 대기(`CREATED`) `INCREMENTAL` 주문이 있으면 `version` 변경 규칙(3.4절)에 따라 `EXPIRED` 처리된다.
- **만료 범위:** 새 방문일이 `new reserved_date + 2일 > expires_at`이면 관리자는 카드를 새로 승인받을 수 없으므로 이동을 **`409 REAUTHORIZATION_REQUIRED`** 로 거절한다(5절 2항과 동일). 이 경우 고객이 관리 링크에서 먼저 날짜를 변경(재가승인)한 뒤 이동하거나, 원래 날짜로 이동한다.
- **정산·통계:** `TRANSFERRED`는 승인·정산·예약금 통계(`depositCapturedUsd`·`depositNetSettlementUsd`) 집계 대상이 아니다. 이후 위약금·노쇼 승인·자동 `Void`는 새 예약의 활성 결제 건 기준으로 처리된다.
- **레거시 결제:** 연결된 레거시 결제(`legacy_reservation_payments`)도 새 예약과 대상 지점으로 옮긴다(api 1.15.0). 이미 확정한 달의 결제면 원래 지점에는 `이전 달 조정` 으로 되돌리고 대상 지점에 새로 잡힌다(7.2절).

---

### 3.6 Stripe 카드 저장 후 방문 3일 전 가승인 (`CARD_SAVED`)

PayPal 가승인은 29일 유지되어 예약 가능 기간(21일)과 방문 다음 날까지의 노쇼 처리 기간을 모두 덮는다. 이를 지키려고 PayPal 이 결제사로 켜져 있는 동안은 전 지점 공통 `booking_policy.max_advance_days` 를 21일 이하로 제한한다(DB 상한은 30, 2026.12.17): 21 초과이면 PayPal 켜기가 `409 CONFLICT`, PayPal 사용 중 21 초과로 바꾸면 `400 VALIDATION_ERROR`(둘 다 `details.reason = "PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED"`). 기간을 줄이기 전에(예: Stripe 30일 시절) 잡힌 21일 넘게 남은 예약은 PayPal 사용 중 **새 가승인이 필요한 고객 변경** (현재 구간 금액이 더 큰 인원 증가, 예약금 비대상 → 대상, 만료 범위를 넘는 날짜 연기, 거절된 저장 카드 재결제)을 (새) 방문일이 21일보다 많이 남은 경우 `409 DEPOSIT_CHANGE_CONTACT_STORE` 로 거절하고 이메일로 매장 문의를 안내한다(새 PayPal 가승인이 방문 전에 만료될 수 있음). 예약 가능 기간 범위 밖 날짜로 옮기는 요청은 이 검사보다 먼저 `400 DATE_OUT_OF_RANGE` 로 거절한다. 새 가승인이 필요 없는 변경과 날짜를 바꾸지 않는 변경은 그대로 허용한다. Stripe 가 가승인을 스스로 취소하면(`payment_intent.canceled`) `cancellation_reason` 이 `automatic`(API 버전 2025-03-31.basil 이전)이든 `expired`(그 이후)든 만료(`EXPIRED`)로 처리한다. Stripe 가승인은 카드사 기준으로 며칠만 유지되므로(Visa 약 4일 18시간, 그 외 7일) 같은 방식으로는 방문 전에 만료된다. 그래서 Stripe 결제 건은 가승인 시점을 뒤로 미룬다. PayPal 결제 건에는 이 절이 적용되지 않는다.

- **가승인 시작 시각:** 방문일 3일 전 12:00 KST(`savedCardHoldAt`). 이 시각에 건 가승인은 자동 해제 시각(방문일 +2일 00:00 KST, 4.5절)까지 4일 12시간이라 가장 짧은 유효기간 안에 들어온다.
- **예약 시점이 그 시각 이후:** 기존과 같이 예약 때 바로 가승인한다(PaymentIntent 수동 승인).
- **예약 시점이 그 시각 이전 (카드 저장):** 금액을 잡지 않고 카드만 저장한다(Stripe SetupIntent, 주문 ID `seti_…`). 고객이 카드 입력을 마치고 `authorize` 가 호출되면 예약은 `CONFIRMED`, `deposit_status = 'CARD_SAVED'`, 결제 행은 `status = 'CARD_SAVED'` 로 확정하고 Stripe 고객 ID 와 카드 ID 를 `saved_customer_id` / `saved_payment_method_id` 에 저장한다. `authorization_id` 와 `expires_at` 은 비워 둔다. 카드 확인(유효성·본인 인증)은 저장 단계에서 Stripe 가 처리하므로 별도의 소액 결제는 하지 않는다.
- **자동 가승인 (`hold-saved-cards` 배치, 5분 간격):** 가승인 시작 시각이 지난 `CONFIRMED` + `CARD_SAVED` 건을 저장된 카드로 가승인한다(고객 조작 없음). 성공하면 결제 행을 `AUTHORIZED` 로 바꾸고 `authorization_id`·`expires_at` 을 기록하며 예약은 `deposit_status = 'AUTHORIZED'` 가 된다. 이후 해제·승인·환불·만료 처리는 PayPal 건과 같다. 요청 식별자는 결제 행마다 고정(`savedhold:{paymentId}`)이라 응답을 못 받아 다시 시도해도 가승인이 두 번 잡히지 않는다.
- **가승인 실패 (`AUTH_FAILED`):** 카드사가 거절하거나 본인 인증을 요구하면(Stripe 402) 결제 행은 `FAILED`, 예약은 `deposit_status = 'AUTH_FAILED'` 가 된다. 예약은 그 시점에는 `CONFIRMED` 로 두고, 고객에게 `DEPOSIT_AUTH_FAILED` 메일(관리 링크에서 카드 재입력 안내 + 기한)을 보내고 지점·본사 텔레그램에 `예약금 가승인 실패` 알림을 보낸다. 이후 직원이 인원을 늘려 청구액이 오르면 이 메일을 다시 보내지 않고 예약금 변경 안내 메일(`DEPOSIT_AMOUNT_CHANGED`)을 보내며, 늘린 인원은 같은 기한까지 새 금액을 결제해야 반영된다(3.4.0·3.4.1절).
- **고객 안내 메일:** 확정 메일에 가승인 예정 일시와 실패 시 자동 취소 규칙을 적고, 가승인이 걸리면 `DEPOSIT_HOLD_PLACED` 메일을 보낸다. 예약할 때 바로 가승인되는 예약(PayPal 등)의 메일은 바뀌지 않는다([notification-and-template-policy.md](./notification-and-template-policy.md)).
- **재결제 기한과 자동 취소:** 가승인을 방문 3일 전에 거는 이유는 무료 취소 기간이 방문 3일 전 23:59 KST 까지이기 때문이다(4.1절). 고객은 그때까지 관리 화면에서 카드를 다시 입력해(같은 카드·다른 카드 모두 가능) 가승인을 걸 수 있다. **방문 2일 전 00:00 KST(`depositRetryDeadline`)까지 가승인이 걸리지 않으면 `hold-saved-cards` 배치가 예약을 자동 취소한다** (`status = 'CANCELLED'`, `cancel_reason = 'DEPOSIT_AUTH_FAILED'`, 위약금 없음, `BOOKING_CANCELLED` 메일(자동 취소 사유 `[[cancel_reason]]` 표시) + 지점 `예약 취소` 알림). 그 시각부터는 위약금이 붙는 구간인데 잡힌 금액이 없어 받을 수 없으므로, 예약금 없는 단체 예약을 남겨 두지 않는다. 열어 두고 끝내지 않은 재결제 주문(`CREATED`)은 함께 `EXPIRED` 로 닫는다. **카드 거절은 Stripe 402 만** 으로 본다. 그 밖의 오류(5xx·429 일시 장애, 시간 초과, API 키 권한 부족 403, 처리 중 중복 요청 409 등)는 우리 쪽 문제이므로 고객 상태를 바꾸지 않고 다음 배치에서 다시 시도하며 `[배치] 자동 작업 - 실패` 알림을 보낸다.
- **제공사 오류가 기한까지 계속되면 재시도 중단 (v0.14.0):** 402 가 아닌 오류로 방문 2일 전 00:00 KST(`depositRetryDeadline`)까지 가승인을 걸지 못하면 더는 시도하지 않는다. 결제 행 `FAILED`(`raw_payload.holdRetryStopped = true`, 사유 기록), 예약 `deposit_status = 'AUTH_FAILED'`, 감사 로그 `PAYMENT_AUTHORIZE_FAILED`, 지점·통합 예약알림 `⚠️ 예약금 가승인 실패` 텔레그램(`event_type = SAVED_CARD_HOLD_STOPPED`, 추가 줄 "결제사 오류로 가승인을 하지 못했습니다. 자동 취소되지 않으니 고객에게 연락해 주세요.", v1.2.0 — 이전엔 알림 채널 업무 알림). 고객 잘못이 아니므로 고객 메일은 보내지 않고 위 자동 취소 대상에서도 제외한다 — 예약은 예약금 없이 `CONFIRMED` 로 남고 직원이 고객에게 연락한다(고객은 관리 화면에서 직접 재결제할 수도 있다).
- **결제 대기 (`DEPOSIT_PENDING`, v1.3.0 — v0.16.0 ~ v1.2.0 의 `LEGACY_PENDING`·`레거시 대기`):** 예약금을 아직 내지 않은 예약금 대상 인원 예약(2026.12.26 전에는 9인 이상). 이전 홈페이지(Squarespace)에서 받아 이관한 예약([data-model.md](../architecture/data-model.md) 8.2절)과 직원이 콘솔에서 예약금 대상 인원으로 만들거나 늘린 예약(아래 v1.3.0)이 대상이며, 이관 예약인지는 비공개 메모(`private_notes`)의 이관 표시 `[이관] 레거시 예약` 으로 구분한다. 이관 예약의 결제 기한은 방문 2일 전 00:00 KST(`deposit_status` 이름 변경 때 `deposit_due_at` 에 채움). 위 `AUTH_FAILED` 와 같은 기계를 쓴다: 이관(또는 재업로드 보정) 때 결제 기한 전이고 이메일이 있으면 `DEPOSIT_REQUESTED` 결제 링크 메일 1통, 결제 기한 전날 10:00 KST 부터 같은 메일 리마인더 1통(`send-legacy-deposit-reminders`, 결제 링크 메일 후 24시간 안이면 건너뜀), 관리 화면 재결제(`DEPOSIT_RETRY`, 금액은 현재 인원 기준 `calcDepositUsd`), 기한(`deposit_due_at`)까지 미결제면 `hold-saved-cards` 가 자동 취소(`cancel_reason = 'DEPOSIT_UNPAID'`, `BOOKING_CANCELLED` 메일 `[[cancel_reason]]` 에 미결제 사유, 텔레그램 `예약 취소`). 결제 링크 메일을 보내지 않은 예약(이관 때 이미 기한·방문일이 지났거나 이메일 없음)은 자동 취소하지 않고 직원이 연락한다. 레거시 대기의 온라인 결제는 기한 전까지만 열리며(기한 뒤 `depositRetryDeadline = null`, 재결제 주문 없음) 결제 후에는 신규 예약과 같다. 레거시 결제 건(`legacy_squarespace`)이 없으므로 `LEGACY_CHANGE_CONTACT_STORE` 로 막히지 않는다. 이관 예약 고객이 새 사이트 대신 이전 Squarespace 결제 링크로 예약금을 냈으면 `ADMIN` 이 콘솔 `[Squarespace 결제 확인]`(`POST /admin/reservations/:id/deposit/legacy-paid`, 받은 금액 `amountUsd`)으로 기록한다(v0.20.0): 이관 표시가 있는 확정 예약이고(v1.3.0 — 직원 생성 결제 대기 예약은 `409 LEGACY_PAID_NOT_ALLOWED`) 새 사이트 결제 진행(`CREATED` 미만료)·가승인(`AUTHORIZED`·`CARD_SAVED`)이 없을 때만, 이관과 같은 `legacy_squarespace` `CAPTURED` 결제 건을 만들고 예약을 `CAPTURED`(콘솔 `환불 필요`)로 바꾼다. 이후 리마인더·자동 취소·시스템 알림 미결제 대상이 아니며 아래 레거시 이관 예약금과 같이 Squarespace 에서 환불 후 `legacy-refunded` 로 기록한다. 고객 메일·텔레그램 없음(아직 안 나간 결제 링크·리마인더 메일은 취소), 감사 로그 `PAYMENT_LEGACY_PAID`.
  - **직원 생성 예약금 대상 예약 결제 대기 (v1.3.0 — 당시 9인 이상, 2026.12.26 부터 구간표 기준 예약금 대상 인원 전체에 같은 규칙, 결정 2026.12.18 — 기한은 같은 날 대표 결정으로 "방문 2일 전 00:00 / 기한 전날 10:00 리마인더" 안을 "요청 후 1시간, 리마인더 없음"으로 바꿈):** ① 상태값 `LEGACY_PENDING`(레거시 대기) → `DEPOSIT_PENDING`(결제 대기)로 이름을 바꾸고 기존 이관 행도 마이그레이션했다(`0029_deposit_pending`). ② 콘솔에서 9인 이상으로 만든 예약(`POST /admin/reservations`)과 직원이 8인 이하에서 9인 이상으로 수정한 예약(`PATCH /admin/reservations/:id`, 수정 전 `NA` 인 확정 예약)은 예약 상태 `CONFIRMED` 그대로 자동으로 `DEPOSIT_PENDING` 이 된다 — 온라인과 같은 예약금 구간(`calcDepositUsd`), 예약금 결제 안내 메일(`DEPOSIT_REQUESTED` 템플릿 — 코드값은 그대로, 이름 "예약금 결제 요청", outbox `request_key` `deposit-request:<예약 id>:<기한 epoch ms>`, 메일의 `[[deposit_notice]]` 에 정확한 KST 기한 일시) 1통, 관리 화면 재결제(`DEPOSIT_RETRY`). 버튼·끄기 옵션 없음. **결제 기한은 요청 시각 + 1시간** (콘솔 생성 시각, 또는 8인 이하→9인 이상 수정 시각 기준, 방문일과 무관·당일 포함, `reservations.deposit_due_at`, `depositRequestDeadline`). 기한까지 미결제면 기존 자동 취소 경로(`hold-saved-cards`, 5분 주기 — 기한 후 최대 5분 안)로 자동 취소(`cancel_reason = 'DEPOSIT_UNPAID'`, `BOOKING_CANCELLED` 메일 + 지점·본사 `예약 취소` 텔레그램). 리마인더 없음. **방문(날짜+시간, KST) 2시간 전부터는 예약금 대상 인원 콘솔 생성과 예약금이 늘어나는 인원 증가(당시 9인 이상 생성·8인 이하→9인 이상 수정, 2026.12.26 부터 새 인원의 현재 구간 금액이 잡힌·청구된 금액보다 큰 증가 — 콘솔 `PATCH /admin/reservations/:id`, 고객 `PATCH /public/manage/:token` 의 `pax`)을 `422 DEPOSIT_REQUEST_TOO_LATE` 로 거부** 한다(3.4.0절 6항. 인원 감소·예약금이 늘지 않는 변경·예약금 비대상 예약은 영향 없음. 이미 시작·지난 방문의 콘솔 인원 정정은 예약금 없이 허용). 이미 결제 대기인 예약의 수정은 기한이 그대로이고, 인원 증가로 청구액이 올라갈 때만 그 인원·금액이 결제 후 반영되며 예약금 변경 안내 메일(`DEPOSIT_AMOUNT_CHANGED`, 3.4.0·3.4.1절)을 보낸다. 결제 안내 메일 템플릿이 꺼져 있으면 이메일 없음과 같이 처리한다(메일 없이 직원 연락 알림, 같은 자동 취소). 메일의 outbox `request_key` 는 요청마다 `deposit-request:<예약 id>:<기한 epoch ms>` 라 9→8→9 처럼 다시 요청되면 새 기한으로 새 메일이 나간다(이관 행은 기존 `legacy-deposit-pending:<예약 id>` 그대로). 결제 대기 중 직원이 인원을 바꾸면 새 인원의 현재 구간 금액으로 다시 판단하고(늘리면 더 클 때만 올리고 줄이면 더 작을 때만 내림, 3.4.0절, 기한 그대로), 올라가면 늘린 인원·새 금액은 원래 기한까지 결제해야 반영되며(3.4.1절 미납 예약 증원 — 예약금 변경 안내 메일 `DEPOSIT_AMOUNT_CHANGED`·2시간 제한, 미결제면 예약 자동 취소), 예약금 비대상으로 줄이면 `NA`·금액 0·기한 없음이 되어 자동 취소 대상에서 빠지고 아직 안 나간 결제 안내 메일은 취소된다. ③ 이메일이 없으면 메일 없이 지점·통합 예약알림 텔레그램 `⚠️ [지점] 예약금 미결제`(`event_type = DEPOSIT_PENDING_STAFF_CONTACT`, 추가 줄 "직원 연락 필요: 고객 이메일이 없어 결제 안내 메일을 보내지 못했습니다. MM/DD HH:mm까지 결제 링크를 전달해 주세요(미결제 시 자동 취소).")을 보내고, 기한이 지나면 똑같이 자동 취소한다 — v1.2.0 알림 경로 정리에 따라 매장 직원이 예약에 조치할 알림이라 `시스템알림` 방이 아니라 지점+본사로 보낸다. ④ 지점 이동 때 결제 대기 상태·예약금 금액·기한(`deposit_due_at`)을 새 예약으로 이어받는다(이전엔 새 예약이 `NA` 가 되어 예약금·리마인더·자동 취소가 사라지던 버그). 가승인 실패(`AUTH_FAILED`) 예약도 같은 버그라 함께 고쳤다 — 상태·금액과 거절된 결제 행(`FAILED`, 재시도 중단 표시 포함)을 새 예약으로 옮기고, 재시도 중단 건이 아니면 새 관리 링크로 `DEPOSIT_AUTH_FAILED` 메일을 다시 보낸다(기한은 새 방문일 기준 방문 2일 전 00:00 KST). 새 예약은 예약번호·관리 링크가 바뀌므로 결제 안내 메일을 새 예약에 다시 보낸다(이메일이 없으면 ③ 알림, 이관 예약이 이미 기한이 지났으면 "직원 연락 필요: 결제 기한이 지나 … 자동 취소되지 않으니 고객에게 연락해 주세요." 알림). ⑤ 이관 예약(`private_notes` 이관 표시)은 그대로: 기한 방문 2일 전 00:00 KST(마이그레이션이 `deposit_due_at` 에 채움), 기한 전날 10:00 KST 리마인더, 결제 링크 메일을 보낸 행만 자동 취소. 직원 요청 예약은 이관 표시가 없으므로 메일 여부와 관계없이 자동 취소하고 리마인더를 보내지 않는다.
- **예약금이 필요 없어진 경우:** `AUTH_FAILED`·`DEPOSIT_PENDING` 예약의 인원을 고객(관리 화면) 또는 직원(콘솔 수정)이 예약금 비대상 인원으로 줄이면(현재 구간표 기준) `deposit_status = 'NA'`, `deposit_amount = 0` 이 되어 자동 취소 대상에서 빠진다. 구간 안에서 줄이면 청구액을 새 금액이 더 작을 때만 낮춘다(3.4.0절 3항).
- **고객 재결제:** `AUTH_FAILED`(또는 기한 전 `DEPOSIT_PENDING`) 예약의 관리 화면에서 고객이 카드를 다시 입력한다. `PATCH /public/manage/:token` 은 변경 내용과 관계없이 재가승인 주문(`reauthorizationReason = 'DEPOSIT_RETRY'`)을 만들고, 이후는 3.4절의 재가승인 흐름과 같다(`authorize-additional`).
- **카드 정보 보관 (2026.12.15, v0.9.0):** 카드 번호는 우리 DB에 저장하지 않는다. `reservation_payments.card_brand`·`card_last4`(예: `VISA •••• 4206`)만 남겨 콘솔 예약금 패널에 보여 준다(모든 역할). Stripe 는 저장 시 결제수단 조회, 가승인 시 청구 정보에서 읽고, PayPal 은 카드로 결제한 경우에만 `payment_source.card` 에서 읽는다(PayPal 지갑 결제는 카드 정보가 오지 않아 비어 있다). 이 기능 이전의 결제 건은 비어 있다.
- **저장 카드 삭제 (2026.12.15, v0.9.0):** Stripe 에 저장한 카드(고객 + 결제수단)는 더 쓸 일이 없어지면 `hold-saved-cards` 배치가 Stripe 고객을 삭제하고 `saved_customer_id`·`saved_payment_method_id` 를 비운다. 대상은 결제 건 상태가 `CARD_SAVED`·`AUTHORIZED`·`VOID_PENDING` 이 아닌 것: 가승인 전 취소(`VOIDED`), 가승인 거절(`FAILED`), 가승인 해제·청구·환불·만료 이후. **가승인이 걸려 있는 동안에는 지우지 않는다** — 고객을 지운 뒤에도 미청구 가승인을 청구·해제할 수 있는지 Stripe 문서에 명시가 없어서다(확인되면 가승인 직후 삭제로 당긴다). 삭제 실패는 다음 주기에 재시도하고 배치 알림을 낸다. 제한 키 권한: `Customers` Write(삭제), `Payment Methods` Read(마스킹 카드 조회. 없으면 예약은 진행되고 카드 표시는 가승인 때 채워진다).
- **결제 확인이 겹칠 때 (2026.12.14):** 고객 브라우저의 `authorize` 호출과 결제사 웹훅(Stripe `payment_intent.amount_capturable_updated`·`setup_intent.succeeded`, PayPal `CHECKOUT.ORDER.APPROVED`)이 같은 주문을 동시에 확정하려 할 수 있다. 늦은 쪽은 예약을 다시 읽어, 같은 주문으로 이미 확정됐으면 성공으로 끝낸다(확정된 예약의 가승인을 "시간 초과" 로 보고 해제하지 않는다).
- **변경 직후 즉시 가승인 (2026.12.14):** 고객·직원이 예약을 바꾼 직후 `hold-saved-cards` 를 바로 한 번 실행한다. 날짜를 가승인 시작 시각 안쪽으로 당긴 예약은 5분 주기를 기다리지 않고 그 자리에서 가승인된다(배치와 같은 잠금을 쓰므로 한 카드를 두 번 잡지 않는다. 배치가 실행 중이면 건너뛰고 다음 주기에 처리).
- **Stripe 제한 키 권한:** 제한 키(Restricted key)를 쓰면 `Customers` Write(카드 저장·삭제), `SetupIntents` Write, `PaymentIntents` Write, `Payment Methods` Read(마스킹 카드 조회)가 필요하다. 앞의 셋이 없으면 주문 생성이 403 으로 거부된다.
- **카드 저장 상태에서의 변경:** 인원이 늘어 예약금이 오르면 새 결제 없이 저장된 결제 행의 `authorized_amount` 와 `reservations.deposit_amount` 만 올린다(가승인할 때 그 금액으로 잡는다). 감액하지 않는 원칙(4.2절)은 같다. 날짜 변경도 결제 없이 반영하며, 새 방문일 기준으로 가승인 시작 시각이 다시 계산된다. 잡힌 금액이 없으므로 취소는 위약금 없이 처리된다.
- **재가승인 주문의 방식:** 재가승인(3.4절)이 Stripe 로 열릴 때도 새 방문일이 가승인 시작 시각보다 멀면 카드 저장으로 진행한다. 확정 시 기존 가승인은 해제하고 새 결제 행이 `CARD_SAVED` 가 된다.
- **확정이 아닌 예약의 저장 카드:** 취소·노쇼 등으로 예약이 `CONFIRMED` 가 아니게 되면 같은 배치가 결제 행을 `VOIDED`, 예약을 `deposit_status = 'VOIDED'` 로 정리한다(결제사에 해제할 금액은 없음). 지점 이동(3.5절)에서는 가승인과 같이 저장 카드 결제 행을 새 예약으로 옮긴다.
- **웹훅:** `setup_intent.succeeded` 를 받으면 브라우저가 확정 호출을 못 한 결제 대기 예약을 확정한다(6.3절).
- **직원 화면:** 직원은 결제사를 구분할 필요 없이 예약금 상태(`카드 등록` / `가승인` / `가승인 실패`)만 본다. 결제사 이름은 `ADMIN` 에게만 표시한다([security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)).

## 4. 4단계 취소·노쇼 위약금 및 인원 변경·정상 방문·환불 처리 규칙

### 4.1 예약금(`AUTHORIZED`) 예약 취소·노쇼 4단계 정책 (KST D-Day 기준)

기존 레거시 단체 예약 환불 정책을 승계하여, 활성 예약금(`deposit_status = 'AUTHORIZED'`)을 보유한 예약(추후 인원을 예약금 비대상으로 축소한 예약 포함)의 취소 및 노쇼에 아래 **4단계 위약금 정책** 을 활성 가승인 건의 `authorized_amount` 기준으로 적용한다. 취소·노쇼의 예약금 처리는 고객 취소 또는 관리자 상태 변경(`PATCH /admin/reservations/:id/status`의 `depositAction`)으로만 실행하며, 별도 승인 엔드포인트는 두지 않는다.

- **D-Day 계산 기준:** 매장 현지 시각 **`Asia/Seoul (KST)` 달력 일수** 기준 — `daysUntilVisit = reserved_date_kst - today_kst` (시간 단위가 아닌 KST 자정 기준 달력 일수 차이).

| 구분 (KST 달력 일수 기준) | 적용 시점 | 위약금 / 해제 | PayPal REST API v2 처리 (활성 가승인 건) | `penalty_rate` / `capture_reason` | 수수료 및 비고 |
|---|---|:---:|---|---|---|
| **방문 3일 전 이전** (`daysUntilVisit >= 3`) | D-3 23:59 KST까지 | 위약금 **0%** (100% 해제) | **`Void`** (전액 해제) | `0` / `NULL` | 청구 `$0`, PayPal 수수료 `$0` |
| **방문 2일 전** (`daysUntilVisit === 2`) | D-2 00:00~23:59 KST | 위약금 **50%** (50% 해제) | **`Partial Capture`** (`authorized_amount × 50%` + `final_capture: true`) | `50` / `LATE_CANCEL_50` | 잔여 50% 홀드 자동 해제, 승인된 50%에만 PayPal 수수료 부과 |
| **방문 1일 전** (`daysUntilVisit === 1`) | D-1 00:00~23:59 KST | 위약금 **100%** (환불 불가) | **`Full Capture`** (`authorized_amount × 100%` + `final_capture: true`) | `100` / `LATE_CANCEL_100` | 원래 총 가승인액 전액 승인 |
| **방문 당일 취소 또는 노쇼 (`NO_SHOW`)** (`daysUntilVisit <= 0`) | D-Day 00:00~방문 1분 전 취소, 또는 노쇼 확정 | 위약금 **100%** (환불 불가) | **`Full Capture`** (`authorized_amount × 100%` + `final_capture: true`) | `100` / `LATE_CANCEL_100` 또는 `NO_SHOW` | 원래 총 가승인액 전액 승인 |
| **정상 방문 완료** | 방문 완료 (방문 당일 D+0 ~ D+1 내 노쇼 미마킹) | 위약금 **0%** (100% 해제) | 방문일 +2일 **자동 `Void` 배치** (`00:00 KST` 이후 매시간 실행) 또는 현장 요청 시 콘솔 **`[예약금 해제(Void)]`** (`POST .../deposit/void`) | `0` / `NULL` | `CONFIRMED` 유지, 수수료 `$0`, 카드사 실제 해제 반영 3~7영업일 소요 가능 (예약금 비대상으로 축소한 `AUTHORIZED` 예약도 동일 대상) |

> **PayPal `Partial Capture` (`final_capture: true`) 채택 사유:**
> - **Full Capture 후 50% Refund 방식의 한계:** PayPal은 부분·전액 환불 시 최초 승인(100%)에 부과된 결제 수수료를 매장에 돌려주지 않아 매장이 불필요한 수수료 손실을 부담한다.
> - **Void 후 50% 재결제 방식의 한계:** 기존 가승인을 해제한 뒤 고객에게 재결제를 요청하면 결제 이탈(먹튀) 위험이 크다.
> - **최적 해법 (`Partial Capture` + `final_capture: true`):** 활성 가승인 건에 단일 API 호출로 `authorized_amount × 50%`만 승인하고 잔여 50% 홀드를 자동 해제하므로 이탈 위험이 없고, 승인된 50% 금액에만 PayPal 수수료가 부과된다.

### 4.2 인원 축소 원예약금 유지, 위약금 구간 날짜 연기 차단 및 관리자 취소 예외

1. **인원 축소 시 예약금 원액 유지 (예약금 구간 내 축소, 더 낮은 금액 구간으로 축소, 예약금 대상 → 비대상 축소 모두 공통, 3.4.0절 3항):**
   - 인원을 축소하더라도 **예약금 감액이나 자동 `Void`를 수행하지 않고 원래 가승인 총액과 `deposit_status = 'AUTHORIZED'`를 그대로 유지** 한다(차액 환불 없음, 추가 결제·결제 요청도 없음).
   - 아직 내지 않은 청구(`DEPOSIT_PENDING`·`AUTH_FAILED`)는 원액 유지 대상이 아니다. 새 인원의 현재 구간 금액이 더 작으면 그 금액으로 낮추고, 구간 밖이면 청구를 없앤다(`NA`, 3.6절).
   - 인원 축소로는 예약금이나 위약금을 우회할 수 없으므로, **D-2 이후에도 변경 마감(기존 방문 30분 전)까지 고객 인원 축소를 허용** 한다.
   - 정상 방문 시 방문일 +2일 자동 `Void` 배치(또는 현장 요청 시 콘솔 `[예약금 해제(Void)]`)로 원래 가승인을 해제하며(예약금 비대상으로 줄어든 예약도 `deposit_status = 'AUTHORIZED'`이면 동일하게 해제 대상), 늦은 취소(D-2 50% / D-1·당일 100%) 및 노쇼(100%) 시에도 **원래 총 가승인액 기준** 으로 50% / 100%를 승인한다.
2. **위약금 구간 진입 후 고객 날짜 변경(연기) 차단 (`daysUntilVisit <= 2`, D-2 00:00 KST 이후):**
   - 고객이 D-2 이후 예약을 미래 날짜(D+4 이상)로 연기한 뒤 위약금 0%로 취소하는 어뷰징을 원천 차단한다.
   - 예약금(`AUTHORIZED`) 보유 예약이 `daysUntilVisit <= 2` 구간에 진입하면 **고객 날짜 변경(연기)을 차단** 한다 (`409 MODIFY_RESTRICTED_PENALTY_WINDOW`).
   - D-2 이후에도 **동일 날짜 내 시간 변경** (가능 시·새 슬롯 6시간 전 마감 충족), **요청사항(`notes`) 수정**, **인원 축소** (원래 가승인 유지), **인원 증가** (현재 구간 금액이 더 큰 인원 증가 시 증원 재가승인(교체))는 변경 마감(30분 전)까지 허용하며, 날짜 연기가 필요한 고객에게는 매장 직접 문의(`wangbijib@gmail.com`)를 안내한다.
3. **관리자 수동 취소 시 예외 처리 (`PATCH /admin/reservations/:id/status` → `CANCELLED`):**
   - 가승인(`AUTHORIZED`) 상태에서 관리자가 수동 취소할 때 기본 선택값은 현재 KST D-Day 4단계 정책대로 자동 제안된다 (`D-3+`: `VOID`, `D-2`: `CAPTURE_50`, `D-1`·당일: `CAPTURE_100`).
   - 관리자 취소·노쇼의 예약금 처리는 이 상태 변경 요청의 **`depositAction`** (`VOID` \| `CAPTURE_50` \| `CAPTURE_100`, 생략 시 위 D-Day 기본값)으로만 지정한다. `NO_SHOW` 전환은 항상 `CAPTURE_100`이다.
   - **`MANAGER` 이상 (`ADMIN` 및 할당 지점 `MANAGER`)** 은 0~2일 전(`daysUntilVisit <= 2`) 구간에서도 매장 귀책(임시 휴무·설비 장애 등)·불가항력·현장 예외 상황 시 사유(`reason`) 입력 후 선택사항에 따라 **전액 해제(`VOID`, 청구 없음)**, **50% 승인(`CAPTURE_50`, 나머지 50% 해제)**, 또는 **100% 승인(`CAPTURE_100`)** 를 선택할 수 있으며 모든 예외 처리는 감사 로그에 기록된다.

### 4.3 시나리오별 처리 매트릭스

| 시나리오 | 허용 여부 | PayPal API 호출 | `reservations.status` | `deposit_status` | 금액 / 비고 |
|---|:---:|---|---|---|---|
| **예약금 비대상 → 예약금 대상 증가** (기본 구간표 예: 4인 → 6인 `$50`, 6인 무료 예약(구간표 변경 전 생성) → 7인 `$50`, 4인 → 10인 `$100`) | **허용** (변경 마감 30분 전까지) | 새 인원 기준 전액 `Order` → `Authorize` (`INCREMENTAL`, 증원 재가승인) | 승인 전 기존 유지 → 승인 시 `CONFIRMED` | `AUTHORIZED` | `newDepositAmountUsd = calcDeposit(newPax)` 가승인(기존 가승인 없음). 결제 이탈·10분 TTL 만료 시 기존 확정 예약(원래 인원) 원형 유지 |
| **현재 구간 금액이 더 큰 인원 증가** (기본 구간표 예: 6인 `$50` → 10인 `$100`, 12인 `$100` → 22인 `$200`) | **허용** (변경 마감 30분 전까지) | 새 인원 기준 전액(`$200`) `Order` → `Authorize` (`INCREMENTAL`, 증원 재가승인(교체)) → 기존 `$100` 가승인 `PAYMENT_VOID` | `CONFIRMED` | `AUTHORIZED` | `newDepositAmountUsd = calcDeposit(newPax)`. 확정 후 활성 가승인은 새 `$200` 1건, 기존 `$100`은 해제(카드사 반영 3~7영업일 — 일시적 홀드 2건 안내). 이탈·만료·실패 시 기존 예약·기존 가승인 유지 |
| **9인+ 동일 구간 변경 / 기가승인 한도 내 증원** (예: 10인→15인, 25인 `$200`→12인 후 22인 재증원) | 허용 | 없음 (`newDepositAmountUsd <= totalAuthorizedAmountUsd`) | `CONFIRMED` | `AUTHORIZED` 유지 | 추가 가승인 없이 즉시 반영 |
| **9인+ 구간 내 인원 축소** (예: 25인 `$200` → 12인, D-3 이전·D-2 이후 공통) | **허용** (변경 마감 30분 전까지) | **없음** | `CONFIRMED` | `AUTHORIZED` 유지 | **예약금 감액 없음, 자동 `Void` 없음.** 원래 가승인 총액(`$200`) 그대로 유지. 정상 방문·D-3 이전 취소 시 `$200` 전액 `Void`, 늦은 취소·노쇼 시 `$200` 기준 50%/100% 승인 |
| **예약금 대상 → 비대상·하위 구간 인원 축소** (예: 12인 `$100` → 6인 또는 3인, 6인 `$50` → 3인, D-3 이전·D-2 이후 공통) | **허용** (변경 마감 30분 전까지) | **없음** *(자동 `Void` 없음)* | `CONFIRMED` | **`AUTHORIZED` 유지** | **예약금 감액·자동 `Void` 없음.** 원래 가승인(`$100`) 그대로 유지. 정상 방문 시 노쇼 미처리면 방문일 +2일 자동 전액 `Void`(고객 요청 시 직원이 콘솔 `[예약금 해제(Void)]`로 즉시 해제 가능), 늦은 취소·노쇼 시 원래 총액 기준 50%/100% 승인 |
| **D-3 이전 예약금 예약 날짜 연기 — 만료 범위 내** (`new reserved_date + 2일 <= expires_at`) | 허용 | 없음 | `CONFIRMED` | `AUTHORIZED` 유지 | 결제 절차 없이 일시만 변경 |
| **D-3 이전 예약금 예약 날짜 연기 — 만료 범위 초과** | 허용 (재가승인 필수) | `MAX(calcDeposit(newPax), 현재 활성 가승인액)` `Order` → `Authorize` (`INCREMENTAL`, 교체) → 기존 가승인 `PAYMENT_VOID` | `CONFIRMED` | `AUTHORIZED` | `reauthorizationReason: "DATE_EXPIRY"`(증원 동반 시 `"BOTH"`). 새 가승인으로 29일 재시작. 이탈·만료·실패 시 기존 예약·기존 가승인 유지. 관리자 콘솔 변경은 `409 REAUTHORIZATION_REQUIRED` |
| **D-2 이후 예약금 예약(`AUTHORIZED`) 날짜 변경(연기)** | **고객 변경 불가** (`daysUntilVisit <= 2`) | 없음 | 유지 | 유지 | **`409 MODIFY_RESTRICTED_PENALTY_WINDOW`** (동일 날짜 내 시간 변경·`notes`·인원 변경은 허용, 날짜 연기는 `wangbijib@gmail.com` 문의 안내) |
| **D-3 이전 고객 취소** (`daysUntilVisit >= 3`) | 허용 | **자동 `Void`** (활성 가승인 건) | `CANCELLED` | `VOIDED` | 위약금 `0%`, 수수료 `$0`. 취소는 즉시 확정, PayPal 처리 실패 시 outbox 자동 재시도 |
| **D-2 고객 취소** (`daysUntilVisit === 2`) | 허용 | **자동 `Partial Capture` 50%** (활성 가승인 50% + `final_capture: true`) | `CANCELLED` | `CAPTURED` | 원래 총 가승인액의 `50%` 승인 + 잔여 `50%` 자동 해제 (`penalty_rate = 50`, `capture_reason = 'LATE_CANCEL_50'`). 취소는 즉시 확정, PayPal 처리 실패 시 outbox 자동 재시도 |
| **D-1 / 당일 고객 취소** (`daysUntilVisit <= 1`, 방문 1분 전까지) | 허용 | **자동 `Full Capture` 100%** (활성 가승인 100% + `final_capture: true`) | `CANCELLED` | `CAPTURED` | 원래 총 가승인액 `100%` 전액 승인 (`penalty_rate = 100`, `capture_reason = 'LATE_CANCEL_100'`). 취소는 즉시 확정, PayPal 처리 실패 시 outbox 자동 재시도 |
| **관리자 취소** (`AUTHORIZED` 보유 시) | **`MANAGER` 이상** | `PATCH /admin/reservations/:id/status`의 `depositAction` — 기본은 KST D-Day 정책 자동 제안(`D-3+`: `VOID`, `D-2`: `CAPTURE_50`, `D-1`·당일: `CAPTURE_100`), 0~2일 전 구간에서도 `VOID`·`CAPTURE_50`·`CAPTURE_100` 명시 선택 | `CANCELLED` | `VOIDED` 또는 `CAPTURED` | `ADMIN` 및 할당 지점 `MANAGER` 허용; 0~2일 전 예외 선택 시 `reason` 사유 입력 및 감사 로그 필수 |
| **관리자 지점 이동** (`POST .../transfer`, `AUTHORIZED` 보유 시) | **`MANAGER` 이상** (원래·대상 지점 모두 권한) | **없음** — 활성 결제 행을 새 예약으로 재연결 | 원래 `CANCELLED`(`cancel_reason = 'BRANCH_TRANSFER'`) / 새 예약 `CONFIRMED` | 원래 `TRANSFERRED` / 새 예약 `AUTHORIZED` | 위약금 없음, 가승인 금액·만료일 그대로(3.5절). 새 방문일이 만료 범위 초과 시 `409 REAUTHORIZATION_REQUIRED` |
| **정상 방문 완료** (D+0 ~ D+1 노쇼 미마킹, 예약금 비대상으로 축소한 `AUTHORIZED` 건 포함) | 허용 | 방문일 +2일 자동 `Void` 배치(`00:00 KST` 이후 매시간 실행) 또는 현장 요청 시 콘솔 `[예약금 해제(Void)]` (`POST .../deposit/void`) | **`CONFIRMED` 유지** | `VOIDED` | 별도 `VISITED` 상태 없음. 수수료 `$0`, 카드사 해제 3~7영업일 소요 가능. 자동 해제 시 `activity_logs`(`PAYMENT_AUTO_VOID`) 기록 |
| **노쇼 확정** (10분 지각 등) | 허용 | 콘솔 `[노쇼 확정 + 승인(Capture)]` (`PATCH .../status`, `depositAction` 항상 `CAPTURE_100`) | `NO_SHOW` | `CAPTURED` | 위약금 `100%` — **원래 총 가승인액 기준 100%** 승인 (`final_capture: true`, `penalty_rate = 100`, `capture_reason = 'NO_SHOW'`, 인원 축소 여부 무관) |
| **승인 완료 건 사후 수동 환불** (0~2일 전 승인·노쇼·오조작 복구) | **`MANAGER` 이상** (`ADMIN` 및 할당 지점 `MANAGER`) | 콘솔 `[예약금 환불(Refund)]` (`CAPTURED` 건, `refundRate: 100 \| 50` 명시 선택 — 50% 시 `amount.value` 지정) | `NO_SHOW` / `CANCELLED` *(필요 시 `ADMIN`이 `CONFIRMED` 복구)* | `REFUNDED` 또는 `PARTIALLY_REFUNDED` | 이중 확인 + `reason` 사유 필수, `refunded_amount` 기록, 감사 로그 + 지점·통합 예약알림 `예약금 환불` 메시지 |

### 4.4 승인(`Capture`) 발생 경로, 금액 검증 및 본사→지점 정산 흐름

#### Capture 발생 경로 3종
1. **노쇼 확정 (100% Capture):** 매장 직원이 방문일 기준 2일 이내(방문 당일 D+0 ~ D+1)에 콘솔에서 `[노쇼 확정 + 예약금 승인(Capture)]`을 실행한다(`PATCH /admin/reservations/:id/status` → `NO_SHOW`, `depositAction = CAPTURE_100` 고정).
2. **늦은 취소 자동 Capture:** 고객 취소 시 `D-2` 구간은 **50% Partial Capture** (`final_capture: true`), `D-1`·당일 구간은 **100% Full Capture** 를 자동 실행한다.
3. **관리자 취소 선택 Capture:** 관리자가 위약금 구간(`daysUntilVisit <= 2`)에서 예약을 취소할 때 `PATCH /admin/reservations/:id/status`의 `depositAction`으로 `CAPTURE_50` 또는 `CAPTURE_100`을 선택해 실행한다.

#### 금액 검증 및 저장 규칙
D-2 취소 50% 자동 부분 승인, 노쇼 100% 승인 및 관리자 상태 변경(`depositAction`) 승인 시:
1. **D-2 취소 50% 승인:** 활성 `AUTHORIZED` 결제 건에 대해 `authorized_amount × 0.50` (`final_capture: true`, `penalty_rate = 50`, `capture_reason = 'LATE_CANCEL_50'`)을 실행한다. 잔여 50% 홀드는 PayPal이 자동 해제한다.
2. **D-1·당일 취소 및 노쇼 100% 승인:** 인원 축소 여부와 무관하게 **원래 총 가승인액 기준 100%** 를 활성 `AUTHORIZED` 건에서 전액 승인(`final_capture: true`, `penalty_rate = 100`, `capture_reason = 'LATE_CANCEL_100'` 또는 `'NO_SHOW'`)한다.
3. **관리자 승인 선택:** 별도 승인 엔드포인트와 임의 금액(`amountUsd`) 승인은 지원하지 않는다. 관리자는 취소·노쇼 상태 변경의 `depositAction`으로 **`CAPTURE_50`** (`authorized_amount × 50%`, `final_capture: true`) 또는 **`CAPTURE_100`** (전액)만 선택하며, `penalty_rate`는 `50` / `100`으로 기록한다. 4.2절 3항의 관리자 취소 예외 선택(KST D-Day 자동 제안과 다른 50%/100% 선택)인 경우 `capture_reason = 'ADMIN_MANUAL'`로 기록한다.
4. 승인 완료 시 PayPal `Capture` 응답의 `seller_receivable_breakdown`에서 결제 수수료(`provider_fee`)와 순수령액(`net_amount`)을 추출하여 `payment.captured_amount`, `payment.provider_fee`, `payment.net_amount`, `payment.penalty_rate`, `payment.capture_reason`, `payment.status = 'CAPTURED'`를 기록하고 `reservation.deposit_status = 'CAPTURED'`로 확정한다.

#### 자금 및 본사→지점 정산 흐름 (수수료 지점 부담)
- **결제사 매입:** 위 3개 경로로 발생하는 모든 `Capture` 금액은 **사용 중인 결제사(PayPal·Stripe)로 매입** 된다.
- **지점별 정산 조회:** 레거시 수수료를 포함한 정산 설계와 신규 수수료 기록 보완은 7.1절(api 1.15.0).
- **지점 순수령액 정산:** 본사는 각 지점에 **결제 수수료를 제외한 순수령액(`net_amount = captured_amount - provider_fee`) 기준으로 지점 정산** 을 수행한다(PayPal 결제 수수료는 지점 부담).
- **환불 반영 정산식:** 승인 건별 지점 순정산액은 `net_amount - (COALESCE(refunded_amount, 0) - COALESCE(refunded_fee, 0))` (`net_amount = captured_amount - provider_fee`)이다. PayPal은 환불 시 결제 수수료의 일부(예: 고정 수수료 제외 요율분)만 돌려줄 수 있으며, 돌려받은 금액은 환불 응답의 `seller_payable_breakdown.paypal_fee`로 `refunded_fee`에 기록한다. 전액 환불(`REFUNDED`) 건도 정산에 **포함** 되어 `-(provider_fee - refunded_fee)`(지점 부담 수수료 손실)로 반영되며, 승인 거절(`CAPTURE_DECLINED`) 건은 제외한다.
- **API 및 통계 지원:** 관리자 API의 `payments[]`에 `providerFeeUsd`, `netAmountUsd`, `refundedAmountUsd`를 노출하고, 통계 API(`GET /admin/analytics/overview`)는 순승인액 `depositCapturedUsd = SUM(captured_amount - COALESCE(refunded_amount, 0))`, 수수료 차감 순정산액 `depositNetSettlementUsd = SUM(net_amount - (COALESCE(refunded_amount, 0) - COALESCE(refunded_fee, 0)))`로 산출해 전액 환불(`REFUNDED`)과 50% 부분 환불(`PARTIALLY_REFUNDED`)을 모두 정확히 반영한다.

### 4.5 방문예정일 +2일 노쇼 미처리 시 자동 릴리즈 (`Auto-Void`, 정상 방문 판단)

방문 여부(`VISITED`)를 별도 마킹하지 않으므로, 매장 직원은 **방문일 기준 2일 이내(방문 당일 D+0 ~ D+1)** 에만 노쇼를 수동 마킹(`NO_SHOW` + `Capture`)하면 된다.

- **자동 릴리즈 배치 (`auto-void-visited-deposits`, `src/modules/payments/jobs.ts`):** **매시간** (방문일 +2일 `00:00 KST` 이후 대상) (PostgreSQL Advisory Leader Lock)에 `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= today_kst - INTERVAL '2 days'` 조건에 해당하는 예약의 활성 `AUTHORIZED` 결제 건을 **정상 방문으로 판단하여 자동 `Void`(수수료 `$0`)** 하도록 `PAYMENT_VOID` outbox 작업을 기록한다. (`today_kst = (NOW() AT TIME ZONE 'Asia/Seoul')::date`)
- **수동 즉시 해제 병행:** 고객이 매장에서 현장 즉시 해제를 요청하는 경우 직원이 콘솔에서 `[예약금 해제(Void)]`를 수동 실행할 수 있다.
- **감사 로그 및 장애 복구:** 자동 `Void` 결과는 `activity_logs`에 `actor_type = 'SYSTEM'`, `action = 'PAYMENT_AUTO_VOID'`로 기록한다. PayPal `Void` 호출이 실패한 건은 `AUTHORIZED` 상태를 유지한 채 `process-outbox`가 백오프 재시도하며, 최대 시도 초과(`DEAD`) 시 **DEV 채널 `[배치] 알림 발송 작업 - 최종 실패`** 알림을 발송한다. 배치는 `DEAD` 해제 작업을 되살리지 않으므로 직원이 콘솔 `[예약금 환불]` 로 다시 처리한다(6.4절 끝).

### 4.6.0 위약금 승인 거절 (`CAPTURE_DECLINED`) — 매장 감수 원칙

PayPal 가승인의 승인 보장(honor period)은 승인 후 3일뿐이므로, 그 이후 발생하는 늦은 취소(D-2·D-1·당일)·노쇼 승인은 고객 카드 한도·잔액, 카드사 위험 판정, 홀드 만료 등에 따라 **거절될 수 있다.** 본 서비스는 별도 재승인·재청구 없이 **거절 손실을 매장이 감수** 하는 것을 원칙으로 한다.

- **판정:** `PAYMENT_CAPTURE` outbox 작업에서 PayPal 승인 응답이 `status = DECLINED`이거나 `PAYMENT.CAPTURE.DENIED` Webhook을 수신하면, 해당 결제 건을 `reservation_payments.status = 'CAPTURE_DECLINED'`로 기록하고 outbox 작업은 재시도 없이 `DONE`으로 종료한다. PayPal이 승인 요청을 `422`로 거절한 경우(2026.12.14): 먼저 가승인 상태를 조회해 이미 `VOIDED`/`EXPIRED`이면 6.4절의 불일치 처리(`PG_DB_MISMATCH`)를 따르고, 오류 코드가 결제수단·결제자 거절(`INSTRUMENT_DECLINED`, `PAYER_CANNOT_PAY`, `TRANSACTION_REFUSED`, `PAYMENT_DENIED`)이면 위와 같이 `CAPTURE_DECLINED`로 기록한다. 그 밖의 4xx(인증·요청 오류 등 우리 쪽 문제)는 outbox 작업이 즉시 `DEAD`가 되어 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패`(`OUTBOX_JOB_DEAD`)이 나가고 결제 건은 `AUTHORIZED`로 남는다(원인을 고친 뒤 콘솔 `[노쇼 위약금 승인]`·`[예약금 환불]` 등 원래 버튼으로 다시 처리, 6.4절 끝). 재시도 작업이 PayPal 조회에서 가승인이 이미 `VOIDED`/`EXPIRED`임을 확인한 경우도 6.4절을 따른다. 일시 오류(5xx·`429`·타임아웃)는 기존대로 재시도한다.
- **예약 상태:** 이미 확정된 `CANCELLED` / `NO_SHOW`는 그대로 유지한다.
- **예약금 집계:** 활성 건의 승인이 거절되면 `deposit_status = 'CAPTURE_DECLINED'`로 확정한다. 거절 건의 `captured_amount`·`provider_fee`·`net_amount`는 `NULL`이며 통계 승인액·정산액에 포함되지 않는다.
- **알림:** 지점 채널과 통합 예약알림에 예약 메시지 `⚠️ [지점] 예약금 매입 거절`(추가 줄: 청구하지 못한 금액, 재청구 불가)을 1회 발송하고(v1.2.0, 이전엔 알림 채널 업무 알림) `activity_logs`(`PAYMENT_CAPTURE_DECLINED`, `actor_type = 'SYSTEM'`)에 기록한다. 고객에게 별도 청구 메일·재결제 요청은 보내지 않는다.
- **재시도·재청구 없음:** 콘솔에 `CAPTURE_DECLINED` 건의 재승인·재청구 버튼은 제공하지 않는다(가승인이 이미 소멸했거나 거절된 상태이며, 게스트 카드는 재결제 수단이 없다).

### 4.6 승인 완료(`CAPTURED`) 건 사후 수동 환불 (`Refund`) 절차

> **레거시(Squarespace) 이관 예약금:** 구 사이트에서 예약하고 전환 후 방문하는 고객의 예약금은 `provider = 'legacy_squarespace'` `CAPTURED` 로 이관된다([data-model.md](../architecture/data-model.md) 8.2절). 시스템이 PG 로 환불할 수 없으므로 아래 `deposit/refund` 는 `409 LEGACY_REFUND_MANUAL` 로 거부한다. 직원이 Squarespace 에서 직접 환불한 뒤 `ADMIN` 이 콘솔에서 `POST /admin/reservations/:id/deposit/legacy-refunded` 로 `REFUNDED` 를 기록하고(감사 로그 `PAYMENT_LEGACY_REFUND`, 고객 메일·텔레그램 자동 발송 없음), 환불 안내 메일은 직원이 `send-template` 으로 직접 보낸다. 이관 건은 자동 해제·저장 카드 가승인 배치와 통계 승인·정산 집계 대상이 아니다.

0~2일 전 취소 승인 건, 노쇼 승인 건, 또는 오조작 승인 건에 대해 사후 환불이 필요한 경우 **`MANAGER` 이상 (`ADMIN` 및 할당 지점 `MANAGER`)** 이 콘솔에서 100% 전액 또는 50% 부분 환불을 실행할 수 있다.

- **엔드포인트:** `POST /admin/reservations/:id/deposit/refund` ( **`MANAGER` 이상** — `ADMIN` 및 할당 지점 `MANAGER`, `Idempotency-Key` 필수)
- **필수 입력 및 안전장치:**
  - 콘솔 이중 확인 절차 필수
  - `refundRate`: **`100` \| `50`** ( **기본값 없음 — 명시 선택 필수** ; `100` = 전체 환불 100%, `50` = 부분 환불 50%)
  - `reason`: 환불 사유 (3자 이상 500자 이하 필수, 감사 로그 기록)
- **실행 흐름:**
  1. 대상 예약에 `status = 'CAPTURED'` 및 `capture_id IS NOT NULL`인 결제 건(1건) 존재 검증.
  2. 해당 `CAPTURED` 결제 건에 `PAYMENT_REFUND` outbox 작업을 기록하고 즉시 실행해 PayPal `POST /v2/payments/captures/{capture_id}/refund` 호출 (`PayPal-Request-Id: refund:{paymentId}`).
     - `refundRate === 100`: `captured_amount` 전액을 환불한다.
     - `refundRate === 50`: 요청 본문에 `amount: { value: (captured_amount * 0.50).toFixed(2), currency_code: "USD" }`를 지정해 승인액의 50%를 부분 환불한다.
  3. 성공 시 `payment.refunded_amount`와 `payment.refunded_at = NOW()`를 기록하고, `refundRate === 100`이면 `payment.status = 'REFUNDED'`, `refundRate === 50`이면 `payment.status = 'PARTIALLY_REFUNDED'`로 갱신한다. `reservation.deposit_status`를 전액 환불 시 `'REFUNDED'`, 50% 부분 환불 시 `'PARTIALLY_REFUNDED'`로 확정한다. (실패 시 결제 건은 `CAPTURED`로 남아 `process-outbox`가 자동 재시도하며, 응답은 `200 OK` + `depositProcessing: "RETRYING"`)
  4. `activity_logs`(`PAYMENT_REFUND`)에 수행자·`refundRate`·`refunded_amount`·`reason`을 기록하고, 고객에게 환불 안내 메일(`DEPOSIT_REFUNDED`) 발송 및 지점 채널·통합 예약알림에 `예약금 환불` 메시지(환불 금액 줄)를 발송한다(v1.2.0, 이전엔 지점 + 알림 채널 업무 알림).
  5. 오조작으로 `NO_SHOW` 마킹까지 함께 되었던 경우 `ADMIN`이 별도 상태 복구(`NO_SHOW` → `CONFIRMED`)를 수행한다.

---

## 5. PayPal 29일 홀드 만료 관리

PayPal `AUTHORIZE` 홀드는 결제 건의 `authorized_at`으로부터 최대 **29일** 간 유지되며, 29일이 경과하면 PayPal 측에서 자동 만료(`EXPIRED`)되어 이후 `Capture`가 불가능하다. 예약의 **유효 만료일은 단일 활성 `AUTHORIZED` 건의 `expires_at`** (API `depositExpiresAt`)이며, 증원 재가승인(교체)이 확정되면 새 건 기준으로 29일이 다시 시작된다.

1. **사전 예방 (생성):** PayPal 사용 중에는 전 지점 공통 `max_advance_days` 를 21일(3주) 이하로 제한하여(기본 21, DB 상한 30 — 3.6절) 방문일 종료 후 노쇼 정산(`Capture`)까지 최소 **8일의 여유** 를 구조적으로 보장한다.
2. **사전 예방 (변경) — 필요 시에만 재가승인:** 예약금(`AUTHORIZED`) 보유 예약의 날짜·시간을 변경할 때(고객 변경은 D-3 이전 `daysUntilVisit >= 3`에만 허용, D-2 이후 날짜 연기는 `409 MODIFY_RESTRICTED_PENALTY_WINDOW`로 차단) 아래와 같이 판정한다.
   - **`new reserved_date + 2일 <= active_payment.expires_at`** (노쇼 처리 구간 D+0~D+1와 `D+2` 자동 `Void`가 만료 전에 끝남): 결제 절차 없이 일시만 변경한다. 비교는 KST 기준 `(new reserved_date + 2일) 04:00 KST`(매시간 실행되는 자동 `Void` 배치의 여유 시각)를 `expires_at`과 비교한다.
   - **재가승인 금액:** `MAX(calcDeposit(newPax), 현재 활성 가승인액)` (인원이 그대로면 다시 계산하지 않고 현재 활성 가승인액). 인원 축소 시 감액하지 않는 원칙을 유지하며, 예약금 비대상·하위 구간으로 축소하면서 연기하는 경우에도 현재 가승인액으로 재가승인한다.
   - **그 외:** 재가승인이 필요하다. 3.4절 교체 흐름을 그대로 재사용한다 — `PATCH /public/manage/:token`이 `requiresAdditionalDeposit: true`와 위 재가승인 금액(`MAX(calcDeposit(newPax), 현재 활성 가승인액)`)의 PayPal 주문을 반환하고, 고객이 10분 내 승인 후 `POST /public/manage/:token/payment/authorize-additional`로 확정하면 단일 트랜잭션에서 새 결제 건 `AUTHORIZED` 확정 + 일시(인원 변경 포함 시 `pax`) 반영 + 기존 건 `VOID_PENDING`·`PAYMENT_VOID` outbox 기록을 수행한다. 이탈·TTL 경과·실패 시 기존 예약과 기존 가승인은 그대로 유지된다.
   - 인원 증가와 날짜 연기가 동시에 발생하면 재가승인 1회로 둘 다 처리한다. 응답에 사유 `reauthorizationReason: "PAX_INCREASE" | "DATE_EXPIRY" | "BOTH"`를 포함한다.
   - **이점:** 새 가승인은 29일 만료 기간을 새로 시작하고 가승인 시점을 방문일에 더 가깝게 옮긴다.
   - **관리자 콘솔 일시 변경(`PATCH /admin/reservations/:id`) 및 지점 이동(`POST /admin/reservations/:id/transfer`):** 관리자는 고객 카드를 새로 승인받을 수 없으므로, 새 일시가 위 조건을 위반하면 **`409 REAUTHORIZATION_REQUIRED`** 로 거절하고 고객이 관리 링크에서 직접 날짜를 변경(카드 재승인)하도록 안내한다.
3. **만료(`EXPIRED`) 발생 시 운영 대응 (이상 상황):** 위 규칙으로 방문·노쇼 처리 완료 전에 가승인이 만료되는 경우는 구조적으로 발생하지 않으므로 별도 만료 임박(D-3) 알림 배치는 두지 않는다.
   - PayPal `PAYMENT.AUTHORIZATION.EXPIRED` Webhook 수신 시 해당 `reservation_payments.status = 'EXPIRED'`로 동기화하고, 그 건이 예약의 활성 가승인이면 `reservations.deposit_status = 'EXPIRED'`로 반영한다.
   - 이상 상황으로 간주해 DEV 채널에 `[예약] 예약금 - PayPal 가승인 만료`(Stripe 는 `Stripe`) 알림을 즉시 발송한다.
   - **방문일 경과 건(자동 `Void` 재시도 실패 등 이례적 미해제 건):** 이미 홀드가 해제된 상태이므로 추가 청구 없이 정상 종결 확인.
   - **방문일 미도래 건(이례적 상황):** 본사가 고객에게 연락해 예약 유지 의사 확인 또는 재예약을 안내한다.

---

## 6. 멱등성, 웹훅 및 부분 실패 복구

### 6.1 `Idempotency-Key` 규약 (`idempotency_keys` 테이블)

네트워크 타임아웃·더블 클릭·클라이언트 재시도로 인한 중복 예약 및 중복 결제를 방지하기 위해 `Idempotency-Key` 요청 헤더(UUID 형식 필수 — 누락·형식 오류 시 `400 VALIDATION_ERROR`)를 도입한다.

- **적용 대상 엔드포인트 (9종):**
  1. `POST /public/reservations`
  2. `POST /public/reservations/:code/payment/authorize`
  3. `POST /public/manage/:token/payment/authorize-additional`
  4. `POST /public/manage/:token/cancel`
  5. `POST /admin/reservations/:id/deposit/void`
  6. `POST /admin/reservations/:id/deposit/refund`
  7. `POST /admin/reservations/:id/deposit/capture` (노쇼 승인 작업 `DEAD` 후 다시 승인)
  8. `POST /admin/reservations` (관리자 수동 예약 생성 — 더블클릭 중복 생성 방지)
  9. `POST /admin/reservations/:id/transfer` (관리자 지점 이동 — 중복 이동·중복 예약 생성 방지)
- **저장 및 TTL:** `idempotency_keys(key, scope, request_hash, status, response_status, response_body, expires_at, created_at)` 테이블(PK `(key, scope)`, `status`: `IN_PROGRESS` \| `COMPLETED` \| `FAILED`)에 저장하며 **24시간 TTL** 후 `cleanup-expired-sessions` 배치(매시간)로 정리한다.
- **동작 규칙:**

| 상황 | HTTP 상태 / 에러 코드 | 동작 |
|---|---|---|
| 최초 요청 | `2xx` / `4xx` / `5xx` | `IN_PROGRESS`로 선점 → 비즈니스 처리 완료 후 최종 응답(5xx 제외 또는 재시도 허용 정책 적용) 저장 및 반환 |
| 동일 키 + 동일 `scope` + 동일 `request_hash` + `COMPLETED` | **최초와 동일한 상태 코드** (`response_status`) | 외부 PG 재호출 없이 저장된 `response_body` 즉시 재반환 |
| 동일 키 + 동일 `scope` + **상이한 `request_hash`** | **`409 IDEMPOTENCY_MISMATCH`** | 키 오용 차단 |
| 동일 키가 현재 **`IN_PROGRESS`** (동시 처리 중) | **`409 IDEMPOTENCY_IN_PROGRESS`** | 동시 중복 실행 차단 (클라이언트는 잠시 후 동일 키로 재조회) |

### 6.2 `Void` / `Capture` / `Refund` 멱등 응답 규약

동일 요청의 네트워크 재시도(멱등 응답)와 이미 완료된 결제에 대한 중복·충돌 요청을 아래 기준에 따라 명확히 구분해 응답한다.

1. **동일 `Idempotency-Key` 재전송 (네트워크 재시도):** `idempotency_keys` 규약에 따라 저장된 **`200 OK` 응답을 그대로 재반환** 한다 (Strict Idempotency).
2. **새 요청(다른 키 또는 키 미지정)으로 이미 동일 처리가 완료된 결제 호출:**
   - 대상 결제 건이 이미 `VOIDED`된 상태에 `void`, 이미 `REFUNDED` 또는 `PARTIALLY_REFUNDED` 처리된 상태에 `refund` 요청 시 **`409 CONFLICT` (`ALREADY_PROCESSED`)** 를 반환한다. 같은 결제 건에 대한 outbox 작업이 이미 대기·재시도 중이면 `void`·`capture`·`refund` 모두 **`409 DEPOSIT_JOB_IN_PROGRESS`** 를 반환한다(해제와 승인이 겹치지 않게). 재시도 한도를 넘긴 `DEAD` 작업은 원래 버튼(같은 `request_key`)을 다시 누르면 되살아나 다시 실행된다(6.4절 끝).
3. **허용되지 않는 결제 상태 전이 호출:**
   - 예: 이미 `CAPTURED`된 건에 `void`, 이미 `VOIDED`/`EXPIRED`된 건에 승인(`depositAction: CAPTURE_50`/`CAPTURE_100`) 요청 시 **`409 CONFLICT` (`INVALID_DEPOSIT_STATE`)** 를 반환한다.
4. **PG 레벨 2중 방어:** 백엔드가 PayPal API를 호출할 때 `PayPal-Request-Id` 헤더(Stripe 는 `Idempotency-Key`)에 결정적 키(`auth:{paymentId}`, `void:{paymentId}`, `capture:{paymentId}`, `refund:{paymentId}`)를 항상 전송해 네트워크 재시도 시 PG 중복 실행을 원천 차단한다. 예외: 직원이 `DEAD` 작업을 다시 실행할 때는 `{결정적 키}:{새 id}` 를 쓴다(Stripe 가 같은 키의 오류 응답을 24시간 되돌려주므로). 이 경우 첫 시도부터 제공사 상태를 먼저 조회해 중복 실행을 막는다.

### 6.3 PayPal Webhook 검증 및 멱등성 (`webhook_events`)

- **서명 검증:** `POST /api/v1/webhooks/paypal`은 PayPal 전송 헤더(`PAYPAL-TRANSMISSION-ID`, `PAYPAL-TRANSMISSION-TIME`, `PAYPAL-CERT-URL`, `PAYPAL-AUTH-ALGO`, `PAYPAL-TRANSMISSION-SIG`)와 환경변수 `PAYPAL_WEBHOOK_ID`를 이용해 PayPal Verify Webhook Signature 검증을 수행한다(`PAYPAL_WEBHOOK_ID`는 `APP_ENV = prod`에서 부팅 필수값이며, 미설정된 비운영 환경에서는 서명 검증을 건너뛴다). 검증 실패 시 **`401 UNAUTHORIZED`** 를 반환한다.
- **이벤트 멱등성:** 수신한 `event.id`를 `webhook_events(provider, external_event_id)` (`UNIQUE (provider, external_event_id)`)에 먼저 `RECEIVED` 로 기록한 뒤 그 행을 잠근 채 처리하고 `PROCESSED`/`IGNORED` 로 바꾼다. 이미 처리된 `external_event_id`가 재수신되면 비즈니스 로직을 건너뛰고 즉시 **`200 OK`** 를 반환한다. 처리 중 예외로 `RECEIVED` 에 머문 이벤트는 `500` 을 받은 제공사의 재전송이 다시 처리한다(v0.14.0, Stripe·Brevo 동일). 같은 이벤트의 동시 수신은 잠금으로 한 번만 처리된다.
- **처리 대상 이벤트:**
  - `CHECKOUT.ORDER.APPROVED` (고객 승인 후 `authorize` 호출이 유실된 주문을 TTL 내에서 서버가 직접 `authorize`·확정 — 3.1절 Step 4'. TTL 경과 시 승인하지 않고 무시)
  - `PAYMENT.AUTHORIZATION.CREATED` (신규 `PENDING_PAYMENT` 및 증원 재가승인(교체) `INCREMENTAL` 주문의 지연 승인 방어 및 자동 `Void`)
  - `PAYMENT.AUTHORIZATION.VOIDED` (`VOIDED` 동기화)
  - `PAYMENT.CAPTURE.DENIED` (`CAPTURE_DECLINED` 반영 — 4.6.0절, 매장 감수)
  - `PAYMENT.CAPTURE.COMPLETED` (`CAPTURED` 및 `seller_receivable_breakdown` 기반 `provider_fee`·`net_amount` 동기화)
  - `PAYMENT.CAPTURE.REFUNDED` (`refunded_amount`·`refunded_fee` 누적 반영 및 전액 `REFUNDED` / 부분 `PARTIALLY_REFUNDED` 상태 동기화)
  - `PAYMENT.AUTHORIZATION.EXPIRED` (`EXPIRED` 동기화 및 이상 상황으로 DEV 채널 `[예약] 예약금 - PayPal 가승인 만료` 알림)

### 6.4 외부 PG 장애 및 부분 실패 복구 (Reconciliation)

| 장애 유형 | 시스템 대응 및 복구 절차 |
|---|---|
| **PayPal API 호출 실패 / 타임아웃 / 5xx (동기 호출: Order 생성·`authorize`)** | PayPal·Stripe·Brevo 호출은 15초(`PROVIDER_TIMEOUT_MS`) 제한이며, 시간 초과는 항상 일시 오류로 취급해 재시도한다(영구 실패로 만들지 않음, v0.14.0). DB 상태를 임의 변경하지 않고 클라이언트에게 **`502 PAYMENT_PROVIDER_ERROR`** 반환. `Void`/`Capture`/`Refund`는 outbox 경로이므로 `502` 대신 아래 부분 실패 규칙(`200 OK` + `depositProcessing`)을 따른다 (예약 생성 Step 3.5인 경우 선점 레코드를 즉시 `EXPIRED`로 보상 전환 + 감사 로그(행 삭제 금지), 증원 재가승인(교체) 주문 생성 실패 시 기존 확정 예약·기존 가승인 영향 없음) |
| **`Void` / `Capture` / `Refund` outbox 실행 실패** (증원 교체 후 기존 가승인 해제 포함) | 1. 예약 상태 변경과 결제 `outbox_jobs`가 이미 한 트랜잭션으로 커밋되어 있으므로 예약 상태(`CANCELLED`/`NO_SHOW` 등) 및 증원 변경은 확정 유지된다.<br>2. 실패한 결제 건은 기존 `AUTHORIZED`(환불 시 `CAPTURED`) 상태로 보존한 채 `process-outbox`가 백오프 재시도한다.<br>3. API는 `200 OK` + `depositProcessing: "RETRYING"`을 반환하고, `DEAD` 전환 건은 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패` 알림 후 콘솔에 실패로 표시되며 직원이 원래 결제 버튼을 다시 눌러 처리한다(아래 **DEAD 작업 다시 처리** ). |
| **PayPal 성공 직후 DB 커밋 실패 (Split-brain)** | 0. **조회 시점(구현):** 한 번이라도 점유된 작업(`attempts > 1` — 점유 만료·직전 실패 모두)과 직원이 다시 실행한 `DEAD` 작업(`payload_json.providerRequestId` 보유)은 제공사 호출 전 상태를 조회한다(PayPal·Stripe 공통). `Void`: 이미 `VOIDED`면 호출 없이 수렴, `EXPIRED`면 결제 행 `EXPIRED`, 그 외(`CAPTURED` 등)는 불일치. `Capture`: `CAPTURED`면 같은 `PayPal-Request-Id`로 재호출해 원 승인 결과를 재수신, `VOIDED`/`EXPIRED`면 결제 행과 `reservations.deposit_status`를 그 상태로 맞추고 불일치. `Refund`: `GET /v2/payments/captures/{id}`가 `REFUNDED`(부분 환불 요청은 `PARTIALLY_REFUNDED` 포함)면 호출 없이 수렴. 수렴은 `PAYMENT_RECONCILE` 감사 로그, 불일치는 DEV 채널 `[예약] 예약금 - PG·DB 불일치 (작업 종류)`(`PG_DB_MISMATCH`) 알림 후 작업 종료.<br>1. 해당 outbox 작업은 `RUNNING` 점유가 만료된 채 남는다.<br>2. `process-outbox`가 재시도 전에 PayPal `GET /v2/payments/authorizations/{id}`(환불은 `captures/{id}`)로 실제 상태를 조회해 이미 처리된 경우 DB만 수렴시키고 `DONE` 처리한다(동일 `PayPal-Request-Id` 재사용으로 중복 실행도 차단).<br>3. 비동기 **PayPal Webhook** 수신 시에도 같은 결과로 수렴한다. |

- **DEAD 작업 다시 처리 (원래 버튼, PayPal·Stripe 공통):**
  - `PAYMENT_VOID`·`PAYMENT_CAPTURE`·`PAYMENT_REFUND` 는 이름과 달리 두 제공사 공통 작업이다(`RoutingPaymentAdapter` 가 결제 id 접두어 `pi_`·`ch_`·`re_`·`seti_` 를 Stripe 로 보낸다).
  - 해제·승인·환불 경로는 중간 상태를 쓰지 않으므로 `DEAD` 후에도 결제 건은 `AUTHORIZED`(환불은 `CAPTURED`) 그대로이고, 원래 버튼이 다시 유효하다. 버튼별 허용 상태: `deposit/void` — 예약 `CONFIRMED`·`CANCELLED`·`NO_SHOW` + 활성 `AUTHORIZED`, `deposit/capture` — `NO_SHOW` + 활성 `AUTHORIZED`(100%, `NO_SHOW` 사유), `deposit/refund` — `CAPTURED`(예약 상태 무관). 레거시(`legacy_squarespace`) 결제 건은 어느 버튼도 PG 를 호출하지 않는다(8.2절 규칙 유지).
  - 서버는 같은 `request_key` 의 `DEAD` 행을 `PENDING`(시도 0, 오류 비움, 새 요청 내용, 새 제공사 키)으로 되살려 즉시 실행한다. 관리자 버튼·관리자 상태 변경만 되살리고, 배치(`auto-void-visited-deposits` 등)는 되살리지 않는다(매시간 같은 실패를 반복하지 않게).
  - 콘솔은 `depositJobs[]` 첫 항목(최근 갱신)이 `DEAD` 일 때만 실패로 표시한다. 다른 버튼으로 처리가 끝나면 그 작업이 첫 항목이 되어 지난 실패는 더는 현재 실패로 보이지 않는다.
  - 교체·지연 승인으로 생긴 이전 홀드의 해제(`VOID_PENDING` 결제 건, `keepReservationStatus`)가 `DEAD` 가 되면 원래 버튼으로는 다시 처리할 수 없다(활성 가승인이 아님). 이 홀드는 제공사 만료(PayPal 약 29일, Stripe 약 7일)로 자동 해제된다.
  - `CANCELLED` 인데 해제가 `DEAD` 로 남은 홀드는 자동 릴리즈 배치 대상(`CONFIRMED` 만)이 아니므로 직원이 `[예약금 환불]` 을 누르지 않으면 제공사 만료(PayPal 약 29일, Stripe 약 7일)까지 고객 카드에 잡혀 있다. 늦은 취소 위약금 승인(`CAPTURE_50`/`CAPTURE_100`)이 `DEAD` 가 된 `CANCELLED` 예약은 해제만 가능하다(위약금 재승인 버튼 없음).

---

## 7. 전환기 결제 운영 원칙

- **전환기 기존 선결제 건:** 신규 시스템 오픈 전 기존 Elfsight/GAS 경로로 접수되어 Squarespace에서 선결제된 9인 이상 예약은 레거시 `reservation` 시트 이관(콘솔 마이그레이션 메뉴, 2026.12.06~12.16, 4,224건)으로 신규 DB에 들어왔고, 이후 방문·환불은 **새 콘솔** 에서 처리한다(GAS 어드민 사용 안 함).
- **과거 이관 데이터 자연 구분:** 이관 예약은 별도 레거시 플래그 컬럼 없이 방문일(`reserved_date`)로 과거 이력과 구분하고, 비공개 메모 첫 줄 `[이관] 레거시 예약`(v0.13.0)으로 표시한다. PG `Void` / `Capture` / `Refund` 엔드포인트는 PayPal·Stripe 결제 건만 대상으로 한다.
- **레거시 예약금 이관 (v0.11.0·v0.16.0):** [data-model.md](../architecture/data-model.md) 8.2절이 정본이다.
  - `reservations.deposit_status`: 레거시 `confirm`(Squarespace 미환불) 중 방문일이 오늘(KST) 이후인 건은 `'CAPTURED'`(v0.11.0, 환불 필요), 지난 방문 `confirm`·`refund` 는 `'VOIDED'`, 예약금을 내지 않은 9인 이상 확정 예약(`pending`)은 `'DEPOSIT_PENDING'`(v0.16.0 `'LEGACY_PENDING'` 으로 적재, v1.3.0 에 이름 변경·기존 행 마이그레이션, 3.6절 결제 대기), 그 외 `n/a`·공란은 `'NA'`.
  - `reservation_payments`: `confirm`/`refund` 건에만 레거시 행 1건(`provider = 'legacy_squarespace'`)을 만들고 상태는 예약과 같게(`CAPTURED` 또는 `VOIDED`) 둔다. `authorized_amount` = 파싱한 레거시 `deposit_amount`, `provider_fee`·`net_amount`는 `NULL`, `penalty_rate = 0`. 같은 CSV 재업로드는 방문 예정 `confirm` 의 `VOIDED` 건을 `CAPTURED` 로 정정한다.
  - 레거시 노쇼·위약금 데이터는 직원 메모에만 있어 이관하지 않는다.
  - **신규 시스템에서의 동작:** 이관 예약금은 PG 처리 대상이 아니다 — 고객·관리자 취소, 노쇼, 방문 2일 뒤 자동 해제·저장 카드 가승인 배치 모두 PG 호출·예약금 메일(`DEPOSIT_*`)·예약금 결과 텔레그램을 만들지 않는다. 받은 레거시 예약금(`CAPTURED`)은 직원이 Squarespace 에서 환불한 뒤 `ADMIN` 이 콘솔에서 `deposit/legacy-refunded` 로 `REFUNDED` 를 기록하고(PG 환불 요청은 `409 LEGACY_REFUND_MANUAL`, 4.6절), 결제 대기(`DEPOSIT_PENDING`, v1.2.0 까지 `LEGACY_PENDING`) 이관 예약 고객이 이전 Squarespace 결제 링크로 낸 경우는 `deposit/legacy-paid` 로 `CAPTURED` 를 기록한다(v0.20.0). 취소 메일에는 예약금 문구를 넣지 않는다(v0.9.1).
  - **통계 제외:** 통계 승인·정산 합계(4.4절)는 `provider = 'legacy_squarespace'` 행을 제외한다. 레거시 수수료는 별도 정산 조회에 포함한다(7.1절).
  - **사전 검토:** 이관 미리보기(콘솔)·dry-run(CLI) 리포트는 `deposit_amount` 분포를 출력하고, 원화로 보이는 값(예: `>= 1000`)은 실행일 환율(`krwPerUsd`)로 USD 환산한다.

### 7.1 레거시 예약금 수수료 확인 결과와 지점 정산 설계 (2026.12.31)

> **상태: 운영 배포(api 1.15.0, 2026.12.31), 운영 적재 전.** 7.1.1절은 2026.12.31 운영 DB 와 운영 Stripe·PayPal 계정을 읽기 전용으로 조회해 확인한 사실이고, 7.1.2절부터는 구현된 동작이다. 결정 사항은 7.1.5절.

#### 7.1.1 확인 결과

**수수료가 나가는 경우**

- **레거시:** 예약금을 바로 결제(매입)한 뒤 환불하므로 손님이 정상 방문해도 수수료가 남는다.
- **신규 매입:** 수수료는 **매입할 때마다** 나가며 노쇼만이 아니다 — 노쇼 100%(`NO_SHOW`), 늦은 취소 50%·100%(`LATE_CANCEL_50`·`LATE_CANCEL_100`), 관리자 취소 시 선택 매입(`ADMIN_MANUAL`).
- **신규 해제(`Void`):** 운영 Stripe 계정에서는 지금까지 해제 건에 수수료가 나간 기록이 없다. 다만 항상 0원이라고 보장할 수는 없다(1절의 "매장 결제 수수료 0원 보장" 은 이 기준으로 읽는다).
  - Stripe 는 IC+ 요금제일 때 가승인마다 요금을 받는다([Stripe 안내](https://support.stripe.com/questions/understanding-ic-fees)).
  - PayPal 미국 요금표에는 일부 카드 상품에서 매입하지 않은 가승인 1건당 `$0.30` 이 있다([PayPal 요금표](https://www.paypalobjects.com/marketing/ua/pdf/US/us-merchant-fees-15-july-2026.pdf)). 우리 계정에 적용되는지는 미확인이라 **PayPal 을 다시 켜기 전에 확인한다.**
- **신규 연동 상태:** 운영의 신규 매입 2건 모두 수수료가 저장돼 있다(노쇼 `$200` → `$9.10`, 늦은 취소 50% `$1` → `$0.34`). 남은 허점은 7.1.4절.

**레거시 결제 경로와 API 조회 여부**

| 경로 | 시기 | 수수료 API 조회 | 확인된 내용 |
|---|---|---|---|
| PayPal | 조회된 입금 2025.07.30 ~ 2026.07.14 (2024.01 부터 조회) | **가능** (운영 서버의 기존 PayPal 키, Transaction Search) | 입금 33건(USD 32건, JPY 1건). `$100` → `$4.70`, `$200` → `$9.10`. **환불해도 수수료는 돌아오지 않음**(잔액 변화로 확인: 결제 `+95.30`, 환불 `-100.00`) |
| Eximbay(카페24 자사몰 결제) | 2025.11.22 ~ 2026.06.16 결제 34건 (사용자가 받은 내역 파일 기준, 2026.12.31) | **불가** — 내역 파일로 적재해 정산에 포함 (사용자 결정 2026.12.31) | 결제 34건 중 30건 취소, 4건 취소 안 함(식사 대금 차감). 34건 중 26건이 예약과 연결됨(전화번호·이름·메모). 수수료는 합계 4.95%, **환불하면 수수료가 남지 않음**(아래 Eximbay 수수료) |
| Squarespace(Stripe) | **2026.06.18 무렵부터** (예외: 2026.04.18 결제 1건) | **가능** (신규 시스템과 같은 Stripe 계정, 기존 키) | 결제 90건. 아래 표 |

- **전환 시기:** Stripe 결제가 이어지기 시작한 날은 2026.06.18 이다. 그 뒤 PayPal 결제는 2026.07.14 1건뿐이다(메모: 카드 결제 안 됨).
- **Stripe 수수료 구성:** Stripe 결제 수수료 + Squarespace 수수료. 환불하면 Squarespace 수수료만 돌아오고(부분 환불은 비율대로) Stripe 결제 수수료는 돌아오지 않는다([Squarespace 안내](https://support.squarespace.com/hc/en-us/articles/205811348-Canceling-and-refunding-Commerce-orders)). 실제 거래도 같다: `$100` 결제는 대부분 `$7.70`(Stripe `$4.70` + Squarespace `$3.00`)이 나가고 환불하면 `$3.00` 이 돌아와 **최종 `$4.70`** 이 남는다. 9건은 요율이 낮아 `$6.20` 이 나갔다.

| Squarespace(Stripe) 90건 합계 | 금액(USD) |
|---|---|
| 결제액 | 9,900.00 |
| 환불액 (88건, 미환불 2건 `$200`) | 9,700.00 |
| 결제 때 나간 수수료 | 746.10 (Stripe 449.10 + Squarespace 297.00) |
| 환불 때 돌아온 수수료 | 291.00 |
| **현재 최종 부담 수수료** | **455.10** (남은 2건을 환불하면 449.10) |

같은 Stripe 계정에 Squarespace 를 거치지 않은 레거시 결제가 1건 더 있다(2026.06, `$50`, 수수료 `$2.50`). 위 합계에는 넣지 않았다.

**예약 데이터와 1차 교차비교** (주문 파일 없이, 운영 DB `legacy_squarespace` 결제 건 150건: `VOIDED` 143 · `REFUNDED` 5 · `CAPTURED` 2)

| 구분 | 예약 수 | 비고 |
|---|---|---|
| 이메일·이름·메모의 결제자 이름으로 일치 | 69 | Stripe 결제 70건 + PayPal 3건 (한 예약에 결제가 여러 건인 경우 포함). 금액 불일치는 아래 참고 |
| 결제일·환불일·금액으로만 일치 ( **추정** ) | 9 | Stripe 7건 + PayPal 2건. 사람이 확인해야 함 |
| 못 찾음 — 메모에 자사몰·Eximbay | 18 | Eximbay 내역 파일로 적재 |
| 못 찾음 — 메모에 미입금 | 6 | 레거시 상태는 환불이지만 실제 결제가 없었던 것으로 보임 |
| 못 찾음 — 단서 없음 | 48 | 이 중 19건은 원화 예약금(자사몰 추정) |

- **Squarespace 주문 파일로 다시 대조(2026.12.31, Stripe 는 이 결과가 위 표보다 우선):** 주문 90건의 `Payment Reference` 가 Stripe 결제 90건과 모두 연결되고 금액도 같다. 이 중 **86건이 예약 82건과 연결** 됐다(메모의 주문번호, 이메일, 전화번호, 결제자 이름. `#90` 은 운영 DB 메모의 주문번호로 `WBJ-BEHTYQ` 확인). `#1` 은 테스트 결제다(사용자 확인). 남은 3건은 주문 `#30`·`#53`·`#67` 로 메모에 주문번호가 없다. 뚜렷한 후보 예약도 없어 `지점 미지정` 으로 둔다(Instagram DM 으로 결제 확인·환불한 건으로 추정, 사용자가 나중에 확인). 주문 파일에는 수수료가 없어 수수료는 Stripe API 값을 쓴다.
- **PayPal 다시 대조(2026.12.31, PayPal 은 이 결과가 위 표보다 우선):** 운영 DB 의 2025년 예약은 고객 이름이 가려져 있어 레거시 CSV 와 PayPal 결제 메시지로 다시 맞췄다. 33건 중 **11건이 예약과 연결** 됐다(수수료 합계 `$69.30`). 9건은 레거시 예약 데이터가 시작되는 2025.11.10 이전 USD 결제라 예약이 없고, 엔화 1건도 같은 시기다. 10건은 그 뒤 결제지만 확정할 예약이 없다. 나머지 2건은 예약금이 아닌 것으로 보인다: `$1,800` 선결제(항목명 `Prepayment`), 2025.12.26 `$100`(테스트 예약과 같은 이메일, 사용자 확인 필요).
- **PayPal 환불은 두 가지다:** 초기(2025.08 ~ 11)에는 환불 기능 대신 고객에게 따로 송금했다. 송금 자체에는 수수료 기록이 없어 남는 비용은 환불과 같이 처음 수수료뿐이다. 다만 엔화 건은 환전 차이가 있고(`$62.59` 로 환전, 반환 때 `$65.75` 사용), 1건은 `$1.73` 을 더 보냈다. 송금은 원래 결제와 연결된 환불(`T1107`)로 조회되지 않는다.
- **예약을 못 찾은 결제:** Stripe 3건(위, 테스트 `#1` 제외), PayPal 은 위 항목. 수수료 금액은 알 수 있지만 지점은 사람이 정해야 한다.
- **예약 1건 = 결제 1건이 아니다:** `WBJ-EW8MKV` 2건, `WBJ-FGKPRW` 2건, `WBJ-KJP27V` 3건. `WBJ-FKU37G` 는 DB 예약금이 `$0` 인데 `$100` 결제가 있다.
- **이메일만 믿으면 안 된다:** `WBJ-737NZC`(예약금 `$400`)는 이메일로는 PayPal `$1,800` 입금과 맞지만, 메모에는 2026.01.19 PayPal `$400` 으로 적혀 있고 그 날짜의 `$400` 입금이 실제로 있다. 위 69건에 들어 있으며, 구현에서는 금액까지 같아야 자동으로 연결한다.
- **DB 상태로 수수료를 계산할 수 없다:** 과거 예약금은 `VOIDED` 로 이관돼 승인액이 비어 있고, `captured_at` 은 결제일이 아니라 예약 접수 시각이다.
- **Eximbay 수수료(실제 환불 정산서 1건으로 확인):** 2025.12.15 `$100` 결제 1건 기준이다.
  - 정산 기준액 `₩146,183`, 수수료 `₩6,578`(4.5%) + 부가세 `₩658` = 합계 4.95%, 정산계좌 입금액 `₩138,947`.
  - 입금 뒤에 환불해도 Eximbay 는 입금했던 `₩138,947` 만 돌려받는다. 그래서 환불한 결제는 남는 비용이 없다(`fee` 와 `fee_returned` 가 같음).
  - 결제 34건은 결제 통화인 USD 로 기록한다.
- **Eximbay 취소하지 않은 4건:** 각 `₩150,000` = `$100`, 결제일 2026.01.19 · 03.03 · 03.04 · 03.16. 모두 환불 대신 식사 대금에서 차감한 예약과 연결된다. 메모에는 본점이 지점에 이체했다고 적혀 있어 `지점 선지급` 으로 처리한다. 수수료는 원칙적으로 지점 부담이고 지점이 나중에 본점에 돌려주기로 했지만, 금액이 작아 실제로는 받지 않았다. 그래서 이 4건은 **본점 부담** 으로 기록한다(지점이 낼 금액 `0`). 이 4건의 수수료는 정산서에서 읽은 값이 아니라 **4.95% 로 계산한 값** 이다.
- **미확인:** 레거시 CSV 의 예약금은 151건, 운영 DB 는 150건이다. 차이 1건(2026.12 접수)의 이유는 확인하지 않았다.

#### 7.1.2 레거시 결제 원장

- 실제 결제 내역은 새 테이블 `legacy_reservation_payments` 에 결제 1건당 1행으로 둔다([data-model.md](../architecture/data-model.md) 3.2절). 기존 `legacy_squarespace` 결제 건은 환불 기록 동작에 쓰이므로 바꾸지 않는다.
- 서버에서 실행하는 스크립트 1개(`src/scripts/import-legacy-charges.ts`)가 기존 Stripe·PayPal 키로 **조회만** 해서 적재한다. 기본은 dry-run 이고 `--apply` 일 때만 저장한다. 다시 실행하면 금액·환불만 갱신하고 사람이 정한 연결은 유지한다. 실행: `node dist/scripts/import-legacy-charges.js [--confirm <json>] [--apply]`(api 컨테이너 안). 출력은 거래 ID·예약번호·금액·날짜뿐이다.
- **Eximbay:** 조회할 API 가 없어 파일로 적재한다(`--eximbay <json>`). Stripe·PayPal 키가 없어도 실행되며, 이때 건너뛴 결제사를 출력의 `skippedProviders` 에 표시한다.
  - 형식은 배열이다: `{ externalId, chargedAt, refundedAt(또는 null), currency, gross, refundedAmount, fee(또는 null), feeReturned, branchPaid, feeBearer?, customerName?, reservationCode?, note? }`.
  - 다시 적재하면 결제액·환불액·돌려받은 수수료만 갱신한다. `수수료` 와 `지점 선지급` 은 처음 적재할 때만 넣고 그 뒤에는 정산 화면에서 고친다.
- 대상은 신규 시스템이 만든 결제(Stripe `metadata.reference_id` 있음)를 뺀 매입 완료 건이다.
- **PayPal 조회 제한:** 최근 3년, 한 번에 31일, 최대 3시간 늦게 반영. 가장 이른 레거시 입금(2025.07.30)은 2028.07 말부터 조회되지 않으므로 그 전에 적재한다.
- **예약 연결 순서:** 이메일 → 이름 → 메모의 결제자 이름. 모두 결제액이 예약금과 같아야 하고 후보 예약이 1건일 때만 자동 연결한다. 그 예약이 지점 이동으로 취소됐으면 마지막으로 옮겨 간 예약에 연결한다(확인 파일도 같음). 금액이 다르거나 날짜로만 맞는 건은 dry-run 에 후보로만 보여 준다.
- **사람 확인:** 확인 파일(`--confirm <json>`, 거래 ID → 예약번호·지점·제외)로 연결하거나, 예약금이 아닌 입금을 뺀다. 확인 전에는 예약·지점을 비워 저장한다. 형식은 `{ "<거래 ID>": { "reservationCode": "WBJ-…" } }`, `{ "branch": "<지점 slug>" }`, `{ "exclude": true, "note": "…" }` 중 하나이고, `"manualRefund": { "amount": 100, "refundedAt": "2025-10-31" }` 와 `"feeBearer": "HQ"`(수수료를 본점이 부담한 건, 기본 `BRANCH`)를 더할 수 있다. `feeBearer` 만 적어도 된다. 정산 화면에서 저장한 적이 있는 건의 수수료 부담은 바꾸지 않는다. 없는 거래·예약·지점이 있으면 아무것도 저장하지 않고 멈춘다. 이미 사람이 정한 건은 건너뛴다. Squarespace 건의 확인 파일은 주문 파일(`seed/local/`, git 제외)로 찾은 86건을 거래 ID 기준으로 만든다.
- **송금으로 돌려준 PayPal 건:** 나가는 송금은 자동으로 환불 처리하지 않고 dry-run 에 후보로 보여 준다. 확인 파일의 `manualRefund` 나 정산 화면으로 원래 결제에 적으면 `manual_refund_amount` 에 넣는다(`refunded_amount` 는 재적재가 덮어쓴다). 적지 않으면 본점이 지점에 줄 금액이 결제액만큼 크게 나온다.
- **정산 화면에서 연결(`ADMIN`):** 적재 뒤 남은 건은 콘솔 `정산` 탭에서 처리한다. 확인 파일은 처음 적재할 때만 쓴다.
  - `예약 연결`: 기존 예약을 찾아 연결한다. 지점은 예약의 지점을 따른다. 한 예약에 결제 여러 건을 연결할 수 있다.
  - `직접 입력`: 등록된 예약이 없는 건. **지점은 필수**, 고객명·방문일·인원·메모는 선택. 예약을 새로 만들지 않으므로 예약 목록·통계·메일에 영향이 없다.
  - `정산 제외`: 예약금이 아니거나 테스트인 건. 메모 필수.
  - 송금 등으로 돌려준 금액은 `따로 환불한 금액` 에 적는다. 환불액 = `refunded_amount + manual_refund_amount`, 결제액을 넘을 수 없다.
  - `수수료 부담`: `지점` 또는 `본점`. 적재할 때 PayPal·Eximbay 는 `본점`, Squarespace(Stripe)는 `지점` 으로 넣는다. 연결 상태와 상관없이 바꿀 수 있다.
  - `환불 예정`: 아직 고객에게 환불하지 않은 건. 환불할 금액이 남아 있어야 하고 `지점 선지급` 과 함께 쓸 수 없다.
  - `지점 선지급`: 본점이 수수료를 떼기 전 결제액을 지점에 이미 준 건. `수수료` 금액은 Eximbay 건만 고칠 수 있다(다른 결제사는 조회한 값).
  - 연결을 풀면 다시 `미연결` 이 되고, 다시 적재해도 자동으로 연결하지 않는다. 모든 변경은 감사 로그에 남기고(고객 이름·이메일 제외), 다시 적재해도 사람이 정한 값은 바뀌지 않는다.
- **개인정보:** 누구의 결제인지 알아야 연결할 수 있어 고객 이름·이메일을 저장한다(`ADMIN` 에게만 표시). 처리된 건(연결·직접 입력·제외)은 방문일(없으면 결제일)에서 5년이 지나면 기존 `anonymize-old-pii` 작업이 마스킹한다. `미연결` 건은 처리할 때까지 남긴다. 스크립트 출력·로그에는 남기지 않는다.
- 남은 레거시 미환불 2건을 환불한 뒤 한 번 더 실행한다.
- **쓰지 않는 대안:** Squarespace Transactions API([문서](https://developers.squarespace.com/commerce-apis/transactions-overview))는 새 API 키가 필요하고 현재 요금제에서 되는지 불확실하다. 같은 수수료가 Stripe 에서 이미 조회되므로 쓰지 않는다.

#### 7.1.3 지점별 정산 계산

- **기준일은 방문일이다.** 연결된 예약의 방문일 → 직접 입력한 방문일 → 결제일(KST) 순으로 정한다. 노쇼와 늦은 취소도 원래 방문일로 잡는다.
- 정산액은 부호 하나로 섞지 않고 **본점이 지점에 줄 금액** 과 **지점이 본점에 낼 금액** 으로 나눈다.
  - 지점 부담 수수료 = `수수료 - 돌려받은 수수료`. 본점 부담으로 바꾼 건은 `0`.
  - 차액 = `매입액 - 환불액 - 지점 부담 수수료`. `지점 선지급` 건은 매입액을 이미 줬으므로 `0 - 환불액 - 지점 부담 수수료`. 본점이 고객에게 환불했으면 지점이 그 금액을 돌려준다(사용자 결정 2026.12.31, 환불액은 `따로 환불한 금액` 포함).
  - `환불 예정` 건은 남은 금액을 이미 환불한 것으로 보고 **남을 수수료** 만 지점이 본점에 낼 금액으로 잡는다. Squarespace(Stripe) 는 환불액의 3% 를 돌려주므로(실제 `$9,700` 환불에 `$291.00`) 그만큼 뺀다. 예: `$100`, 수수료 `$7.70` → `$4.70`. 전액 환불된 뒤 다시 적재하면 실제 수수료로 바뀐다.
  - 차액이 양수면 본점이 지점에 줄 금액, 음수면 지점이 본점에 낼 금액이다.
- 지점별 합계는 레거시와 신규를 합치고, 두 금액을 따로 더하며 **서로 상계하지 않는다.** 본점이 부담한 수수료는 따로 합산해 보여 준다.
- 정상 방문한 레거시 예약금은 결제액과 환불액이 같으므로 최종 부담 수수료만 지점이 본점에 낼 금액이 된다. Eximbay 는 환불하면 수수료도 돌아와 `0` 이다.
- **수수료를 모르는 건은 `$0` 으로 계산하지 않는다.** `미확인` 으로 표시하고 수수료와 두 정산 금액의 합계에서 빼며 건수를 따로 보여 준다.
- 통화별로 따로 합산한다(원화·엔화를 달러와 더하지 않음).
- 레거시 결제는 연결된 예약의 지점, 신규 결제는 예약의 현재 지점으로 잡는다. 지점을 모르는 결제는 `지점 미지정` 으로 묶고, `정산 제외` 건은 합계에서 뺀다.
- 조회 API 는 `GET /admin/settlements`([reservation-api.md](../api/reservation-api.md) 8.5.1절), 화면은 콘솔 통계의 `정산` 탭이다. 통계(`/analytics/overview`)는 지금처럼 레거시를 제외한다.

#### 7.1.4 신규 수수료 기록 보완 (api 1.15.0)

코드 확인으로 찾은 허점 4가지와 고친 방법이다.

1. 통계 순정산액이 `net_amount` 가 비어 있으면 매입액을 그대로 써서(`netAmount ?? capturedAmount`) 수수료를 0으로 봤다 → 수수료를 모르는 건은 순정산액 합계에서 뺀다.
2. Stripe 매입 응답에 수수료가 없으면 `provider_fee` 가 계속 `NULL` 이다. PayPal 과 달리 나중에 채우는 경로가 없었다 → `fill-missing-stripe-fees` 배치(1시간 간격)가 결제를 다시 조회해 채운다.
3. Stripe 수수료의 통화를 확인하지 않고 USD 로 저장했다(확인한 운영 거래는 모두 USD) → USD 가 아니면 저장하지 않고 `미확인` 으로 둔다.
4. Stripe 대시보드에서 직접 환불하면 DB 에 반영되지 않았다(PayPal 은 웹훅으로 반영) → `charge.refunded` 웹훅으로 반영한다. **Stripe 대시보드에서 이 이벤트를 구독해야 동작한다**([setup-checklist.md](../checklists/setup-checklist.md)). 반영한 뒤 실패한 환불(`refund.failed`)은 되돌리지 않으므로 직접 확인한다.

#### 7.1.5 결정 사항 (사용자 결정 2026.12.31)

| 항목 | 결정 | 비고 |
|---|---|---|
| 정산 기간 기준일 | **방문일** (없으면 KST 결제일) | 지점 정산은 방문한 달이 끝난 다음 달에 한다. 그때는 예약금이 환불됐는지 매입됐는지 정해져 있다. 결제일 기준이면 1월 방문의 12월 결제가 결과가 정해지기 전에 12월에 잡힌다. 정산한 뒤에 환불하면 이미 정산한 달의 금액이 바뀐다 |
| 수수료 부담 | **Squarespace(Stripe) 결제와 신규 노쇼·취소 매입은 지점 부담, 레거시 PayPal·Eximbay 는 본점 부담** (사용자 결정 2026.12.31, 처음 정한 `모두 지점 부담` 에서 변경) | PayPal·Eximbay 수수료는 실제로 본점이 모두 부담했다. 건별로 `ADMIN` 이 정산 화면에서 바꿀 수 있고, 다시 적재해도 사람이 정한 값은 유지한다 |
| 정산 금액 표시 | 본점이 지점에 줄 금액 / 지점이 본점에 낼 금액으로 분리, 레거시·신규 합산 | 본점이 수수료를 떼기 전 금액을 먼저 준 건(주로 Eximbay 식사 대금 차감)은 수수료만 남는다(본점이 부담한 건은 `0`) |
| Eximbay | 34건 모두 포함 | 환불한 건은 수수료가 없다 |
| `MANAGER` 조회 | 할당 지점만, 결제사는 숨김 | `지점 미지정` 은 `ADMIN` 만 |

### 7.2 월 정산 확정·정산서·완료 (사용자 결정 2026.12.31, api 1.15.0, 운영 배포 2026.12.31)

지점 1곳의 한 달(방문월)이 정산 단위다. 지점과는 원화로 주고받는다.

| 상태 | 뜻 | 할 수 있는 일 |
|---|---|---|
| 진행 중 | 아직 끝나지 않은 달(KST) | 조회만. 확정·정산서·완료 불가 |
| 확정 전 | 끝난 달 | 결제 연결·수수료 부담 수정, 확정(`ADMIN`) |
| 확정 `CONFIRMED` | 금액을 고정 | 정산서 다운로드, 완료 처리, 확정 취소(사유 필수) |
| 완료 `PAID` | 실제로 주고받음 | 정산서 다운로드, 완료 취소(사유 필수, `CONFIRMED` 로 돌아감) |

- **확정을 막는 건:** 수수료 `미확인`, `환불 예정` 이 남은 건. 어떤 건인지 보여 준다. 그 달에 지점 미연결 결제가 하나라도 있으면 모든 지점의 확정을 막는다(어느 지점 것인지 몰라 금액을 확정할 수 없음, 사용자 결정 2026.12.31). 연결·직접 입력·정산 제외로 처리하면 풀린다. 확정하지 않는 달(이번 달 포함)의 미연결은 막지 않는다.
- **환율:** 달마다 통화별로 하나. `ADMIN` 이 직접 입력하고, 기준은 그 달 마지막 영업일의 매매기준율이다. 환율과 기준일을 저장하고 정산서에 적는다. 같은 달을 이미 확정한 지점이 있으면 그 환율을 기본값으로 채운다. 밀린 달도 달마다 입력한다. 콘솔은 은행 고시와 같은 단위로 입력받고 정산서에도 그렇게 적는다(`JPY`·`VND`·`IDR` 은 100단위, 나머지는 1단위, console 1.18.1). 저장은 항상 1단위당 원화(소수 4자리)다.
- **원화 계산:** 건마다 `금액 × 환율` 을 원 단위로 반올림하고, 합계는 건별 원화의 합이다.
- **고정:** 확정할 때 건별 금액을 복사해 둔다. 이후 환불·연결 변경이 있어도 확정한 정산은 바뀌지 않는다.
- **이전 달 조정:** 확정할 때, 그 지점에 이미 확정한 이전 달의 결제마다 `지금 금액 - 그 지점에 이미 확정한 금액` 을 계산해 0 이 아니면 `이전 달 조정` 으로 이번 정산에 넣는다. 뒤늦게 연결한 결제와 다른 지점으로 옮긴 결제도 같은 규칙으로 처리된다. 조정에는 원래 확정할 때 쓴 환율을 쓰고, 그 통화의 환율이 없었으면 이번 달 환율을 쓴다. 조정할 건이 수수료 `미확인` 이거나 `환불 예정` 이면 그 건도 확정을 막는다. 조정은 금액이 있는 다음 달 정산에 함께 들어가고, 조정만 있으면 마지막으로 끝난 달에만 넣는다. 확정한 뒤 방문일이 다른 달로 바뀐 결제는 새 달에 다시 넣지 않고 차액만 조정한다. 예약을 삭제하면 확정한 금액은 그대로 남는다.
- **확정 단위 (사용자 결정 2026.12.31):** 보는 기간의 끝난 달을 한 번에 확정한다(모든 지점 또는 지점 하나, 환율은 달마다 하나). 오래된 달부터 처리하고 하나라도 실패하면 모두 취소한다. 이미 확정한 지점·달은 건너뛴다. 미리보기에서 본 금액과 저장할 때 금액이 다르면 저장하지 않고 다시 확인하게 한다.
- **확정 취소:** `완료` 이거나, 이후 정산에 그 정산의 `이전 달 조정` 이 들어 있거나, 들어 있는 결제가 예약 삭제로 지워졌으면 취소할 수 없다. 취소한 기록은 지우지 않는다.
- **예약 삭제(사용자 결정 2026.12.31):** 매입했던 신규 결제에 정산할 금액이 남아 있으면 예약을 삭제할 수 없다. 수수료를 모르거나, 지금 금액이 확정·완료된 정산에 들어간 금액과 다른 경우다. 정산할 금액이 `0` 이면 삭제할 수 있다. 레거시 결제는 예약을 삭제해도 지점에 남아 정산되므로 막지 않는다.
- **여러 달 처리 (사용자 결정 2026.12.31):** 완료 처리·완료 취소·확정 취소는 한 지점의 여러 달을 한 번에 할 수 있다. 보는 기간에 미확정인 달이 있으면 정산서를 발급하거나 완료할 수 없고 확정부터 한다. 하나라도 실패하면 모두 되돌린다.
- **정산서:** 지점별 엑셀 시트 1개. 여러 달을 받으면 한 장에 달 순서로 이어 쓰고 달마다 환율과 소계, 맨 아래에 총 합계를 둔다. 위에는 정산 대상 월, 적용 환율과 기준일, 지점이 받을 정산액, 지점이 낼 수수료액(원화), 아래에는 건별 내역(예약번호, 방문일, 매입일, 환불일, 결제·환불 금액, 통화, 수수료, 외화와 원화 정산액, 비고)과 합계를 쓴다. 통화가 여럿이어도 표는 하나이고, 통화별 합계를 적은 뒤 합계 줄에는 원화만 적는다. 고객 이름·이메일은 넣지 않는다.
- **권한:** 확정·완료·취소는 `ADMIN`. `MANAGER` 는 할당 지점의 상태와 정산서를 본다(완료 메모 제외).
