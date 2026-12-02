# Wangbijib RMS — 백엔드 아키텍처 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 백엔드 아키텍처 상세설계  
**버전:** Draft 0.7  
**최근작성일:** 2026.12.02 22:25:00  
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [데이터 모델 상세설계](./data-model.md) · [인프라 상세설계](./infrastructure.md) · [예약 API 명세](../api/reservation-api.md) · [예약·슬롯 정책](../policies/reservation-and-slot-policy.md) · [결제·보증금 정책](../policies/payment-and-deposit-policy.md) · [알림·템플릿 정책](../policies/notification-and-template-policy.md) · [보안·RBAC·개인정보 정책](../policies/security-rbac-and-privacy-policy.md)

---

## 1. 기술 스택

| 영역 | 사용 기술 | 채택 사유 |
|---|---|---|
| 런타임 / 언어 | **Node.js 22 LTS + TypeScript (strict)** | 프론트엔드(`booking`/`console`)와 단일 언어 생태계, 비동기 I/O 고효율 |
| 패키지 매니저 | **`pnpm`** | 엄격한 의존성 격리, 빠른 CI 캐시, 멀티레포 공통 표준 |
| HTTP 프레임워크 | **Fastify 5** | 낮은 오버헤드, 플러그인 캡슐화, Pino 내장, 타입 프로바이더 생태계 우수 |
| 스키마 검증 / API 계약 | **Zod + `fastify-type-provider-zod` + `@fastify/swagger`** | 요청·응답 검증, TypeScript 타입 추론, **OpenAPI 3.1 스펙 자동 생성(SSOT)** 단일화 |
| ORM / 마이그레이션 | **Drizzle ORM + `drizzle-kit`** | SQL-first 설계로 PostgreSQL `pg_advisory_xact_lock`, Partial Index, CTE/통계 집계 SQL을 투명하게 제어 |
| 데이터베이스 | **PostgreSQL 16** | ACID 트랜잭션, Advisory Lock, Partial Index, `pg_trgm`, `JSONB` 지원 |
| 트랜잭션 이메일 | **Brevo** | 일 300통 무료 티어, SPF/DKIM/DMARC 및 바운스 Webhook 지원 (`EmailProviderPort`로 향후 SES/Resend 교체 가능) |
| 로깅 | **Pino** | Fastify 내장 초고속 JSON 구조화 로깅 및 선언적 PII 레닥션 |
| 테스트 | **Vitest + Testcontainers (`@testcontainers/postgresql`)** | 빠른 순수 단위 테스트 + 실제 PostgreSQL 16 컨테이너 기반 동시성·트랜잭션 통합 테스트 |

---

## 2. 아키텍처 패턴: Pragmatic Modular Monolith + Selective Ports & Adapters

본 백엔드는 **실용적 모듈러 모놀리스(Pragmatic Modular Monolith)** 를 뼈대로 삼고, 외부 연동 경계에만 **선택적 Ports & Adapters** 를 적용한다.

### 2.1 패턴 선택 근거

| 대안 패턴 | 배제 사유 | 본 프로젝트의 선택 |
|---|---|---|
| **순수 Hexagonal (Clean Architecture)** | PostgreSQL 고유 기능(`pg_advisory_xact_lock`, Partial Index, `RETURNING`, `ON CONFLICT`, 통계 집계 SQL)을 추상 Repository 뒤에 숨기면 트랜잭션 경계와 락 획득 순서가 불투명해지고 매퍼 보일러플레이트만 폭증함. 단일 팀·단일 PostgreSQL 환경에서 DB 교체 가능성은 실질적 효용이 없음. | DB 계층은 **Drizzle ORM + PostgreSQL 16을 직접 활용** 하되, 순수 비즈니스 규칙(`policy.ts`)과 데이터 접근(`repo.ts`)을 분리 |
| **단순 Layered (Controller-Service-DAO)** | 결제(PayPal), 이메일(Brevo), 알림(Telegram), OAuth(Google/Kakao), 봇 방어(Turnstile), 시간(Clock) 등 **외부 연동 6종** 이 서비스 코드에 직접 결합되면 PG/이메일 교체 비용이 커지고, `local`/`dev` 오발송 차단 가드레일과 결정적(Deterministic) 테스트 구현이 어려워짐. | 외부 시스템 6종만 **Outbound Port 인터페이스** 로 추상화하고 Composition Root(`src/app.ts`)에서 환경별 Adapter를 DI 주입 |

```mermaid
flowchart LR
    subgraph IN["Inbound (HTTP / SSE / Webhook / Scheduler)"]
        Routes["Fastify Routes & SSE (GET /api/v1/admin/events)"]
        Webhooks["Webhook Endpoints (POST /webhooks/paypal · /webhooks/brevo)"]
        Jobs["Internal Cron Scheduler (Advisory Leader Lock)"]
    end

    subgraph CORE["Modular Monolith Core (src/modules/*)"]
        Services["Module Services (Orchestration & TX Boundaries)"]
        Policies["Pure Domain Policies (policy.ts — No I/O)"]
        Repos["Module Repositories (Drizzle ORM / SQL)"]
    end

    subgraph DATA["Primary Storage"]
        PG[("PostgreSQL 16 (ACID / Advisory Lock)")]
    end

    subgraph PORTS["Selective Outbound Ports (src/ports/*)"]
        P_Pay["PaymentProviderPort"]
        P_Mail["EmailProviderPort"]
        P_Tg["TelegramNotifierPort"]
        P_OAuth["OAuthProviderPort"]
        P_Bot["BotProtectionPort"]
        P_Clk["ClockPort"]
    end

    subgraph ADAPTERS["Environment-Bound Adapters (src/adapters/*)"]
        Real["Real (PayPal / Brevo / Telegram / Google·Kakao / Turnstile)"]
        Guard["Dev-Guard (Allowlist·DryRun / TEST Chat Redirect)"]
        Fake["Fake (Deterministic In-Memory for Tests)"]
    end

    Routes --> Services
    Webhooks --> Services
    Jobs --> Services
    Services --> Policies
    Services --> Repos --> PG
    Services --> PORTS --> ADAPTERS
```

### 2.2 Outbound Ports 6종 및 환경별 Adapter 매핑

| Port 인터페이스 | 책임 | `prod` (Real) | `dev` / `local` (Dev-Guard) | `test` (Fake) |
|---|---|---|---|---|
| `PaymentProviderPort` | 주문 생성, 가승인(`authorize`), 매입(`capture`, 부분 매입 및 `seller_receivable_breakdown` 수수료·순수령액 추출), 해제(`void`), 환불(`refund`), Webhook 서명 검증 | `PayPalPaymentAdapter` (`PAYPAL_ENV=live`) | `PayPalPaymentAdapter` (`PAYPAL_ENV=sandbox` 강제, `live` 감지 시 Fail-Fast) | `FakePaymentAdapter` (지연/실패/만료 시나리오 시뮬레이션) |
| `EmailProviderPort` | 트랜잭션 이메일 발송, 제공사 메시지 ID 반환, 바운스 Webhook 검증 | `BrevoEmailAdapter` | `DevGuardEmailAdapter` (화이트리스트 외 Dry-Run 차단) | `FakeEmailAdapter` (메모리 아웃박스 수집) |
| `TelegramNotifierPort` | 본사/지점 직원 채널 알림 발송 | `TelegramBotAdapter` | `DevGuardTelegramAdapter` (`TELEGRAM_CHAT_ID_TEST` 강제 리다이렉트) | `FakeTelegramAdapter` (발송 내역 기록) |
| `OAuthProviderPort` | Google / Kakao 인가 코드 교환 및 사용자 프로필 조회 | `GoogleKakaoOAuthAdapter` | `GoogleKakaoOAuthAdapter` (개발용 OAuth 앱 자격증명) | `FakeOAuthAdapter` |
| `BotProtectionPort` | Cloudflare Turnstile 토큰 서버 검증 | `TurnstileAdapter` | `TurnstileAdapter` (테스트 키 또는 `local` 전용 `BypassBotProtectionAdapter`) | `FakeBotProtectionAdapter` |
| `ClockPort` | 현재 UTC/KST 시각 제공 | `SystemClockAdapter` | `SystemClockAdapter` | `FixedClockAdapter` (마감 6시간/30분/1분, 15분 TTL, 1년 마스킹 결정적 검증) |

### 2.3 `local`/`dev` 오발송 원천 차단 DI 전략

비운영 환경(`APP_ENV=local | dev`)에서 실고객 이메일이나 매장 실운영 텔레그램 채널로 테스트 데이터가 오발송되는 사고를 **애플리케이션 조립 단계(Composition Root)에서 원천 차단** 한다.

1. **부팅 시점 Fail-Fast 검증 (`src/config/env.ts`):**
   - `APP_ENV !== 'prod'`인데 `PAYPAL_ENV === 'live'`이면 프로세스 즉시 종료.
   - `APP_ENV === 'prod'`인데 필수 시크릿(`APP_SECRET`, `PAYPAL_WEBHOOK_ID`, `EMAIL_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID_HQ`)이 누락되면 부팅 실패.
2. **이메일 가드레일 (`DevGuardEmailAdapter`):**
   - `EMAIL_DRY_RUN=true`이거나 수신자 이메일이 `EMAIL_ALLOWLIST` / `EMAIL_WHITELIST_DOMAINS`에 포함되지 않으면 Brevo API를 호출하지 않고 `[DRY-RUN]` 구조화 로그 및 `email_logs` 기록만 수행한다.
3. **텔레그램 가드레일 (`DevGuardTelegramAdapter`):**
   - `APP_ENV !== 'prod'`에서는 호출자가 어떤 `chatId`(본사 `TELEGRAM_CHAT_ID_HQ` 또는 지점별 `branches.telegram_chat_id`)를 전달하더라도 **무조건 `TELEGRAM_CHAT_ID_TEST`로 리다이렉트** 하며, 메시지 상단에 `[DEV]` / `[LOCAL]` 접두사와 원래 대상 지점명을 표기한다.
   - `TELEGRAM_CHAT_ID_TEST`가 비어 있으면 발송을 생략하고 Dry-Run 로그만 출력한다.

---

## 3. 디렉토리 구조 및 모듈 경계 규칙

### 3.1 표준 디렉토리 구조

```text
src/
├── app.ts                       # Fastify 앱 팩토리 + DI Composition Root (테스트 재사용)
├── server.ts                    # 엔트리포인트 (listen, 스케줄러 시작, Graceful Shutdown)
├── config/
│   ├── env.ts                   # Zod 환경변수 스키마 검증 및 Fail-Fast 가드
│   └── constants.ts             # 정책 상수 (보증금 구간, TTL 15분, 최대 79인 등)
├── infra/
│   ├── db/
│   │   ├── client.ts            # postgres/pg 풀 + Drizzle 인스턴스 + withTransaction()
│   │   ├── schema/              # 테이블별 Drizzle 스키마 정의
│   │   └── migrations/          # drizzle-kit 생성 SQL 마이그레이션
│   ├── lock/
│   │   └── advisory-lock.ts     # 64-bit pg_advisory_xact_lock / pg_try_advisory_lock 헬퍼
│   ├── logger/
│   │   └── pino.ts              # Pino 설정 + PII 자동 레닥션 경로 정의
│   ├── context/
│   │   └── request-context.ts   # AsyncLocalStorage 기반 RequestContext
│   ├── events/
│   │   └── event-bus.ts         # 프로세스 내 EventEmitter (향후 PG LISTEN/NOTIFY 교체 추상화)
│   └── http/
│       ├── errors.ts            # DomainError 계층 + 전역 Error Handler (표준 Envelope)
│       ├── idempotency.ts       # Idempotency-Key 플러그인/미들웨어
│       ├── auth-guards.ts       # 세션 검증, RBAC, 지점 스코프 가드
│       └── swagger.ts           # @fastify/swagger OpenAPI 3.1 설정 (prod 접근 제어)
├── ports/                       # Outbound Ports 6종 인터페이스 및 계약 DTO
│   ├── payment.port.ts
│   ├── email.port.ts
│   ├── telegram.port.ts
│   ├── oauth.port.ts
│   ├── bot-protection.port.ts
│   └── clock.port.ts
├── adapters/                    # Port 구현체 (Real / Dev-Guard / Fake)
│   ├── paypal/
│   ├── brevo/
│   ├── telegram/
│   ├── oauth/
│   ├── turnstile/
│   ├── clock/
│   ├── dev-guards/
│   └── fakes/
├── modules/                     # 도메인 모듈 (내부 구조 통일)
│   ├── branches/                # 지점 마스터(booking_mode·i18n), branch_operating_hours, 운영 설정
│   ├── slots/                   # slot_masters, slot_defaults, slot_overrides, 잔여 정원 계산
│   ├── reservations/            # 예약 생성·조회·변경·취소·노쇼, 비회원 토큰 관리
│   ├── payments/                # PayPal 가승인·매입·해제, reservation_payments 관리
│   ├── duplicates/              # 중복 의심 이벤트 기반 즉시 감지·그룹 관리·개별 제외
│   ├── notifications/           # 고객 이메일(email_logs)·직원 텔레그램(telegram_logs)·예약 열람(reservation_reads)·콘솔 SSE(GET /api/v1/admin/events)
│   ├── templates/               # mail_templates CRUD(SYSTEM/CUSTOM) 및 치환 변수 렌더링
│   ├── admin-auth/              # Google·Kakao OAuth, admin_sessions, 쿠키 인증
│   ├── admin-users/             # 가입 승인(PENDING→APPROVED), RBAC, 지점 권한
│   ├── analytics/               # 예약율·노쇼율·국가별 통계 읽기 전용 집계
│   ├── audit/                   # activity_logs(changes_json) 기록 및 조회
│   └── webhooks/                # PayPal(POST /webhooks/paypal) / Brevo(POST /webhooks/brevo) Webhook 수신·서명 검증·멱등 처리
├── jobs/                        # 내장 배치 스케줄러 (Advisory Leader Lock)
│   ├── scheduler.ts
│   ├── expire-pending-payments.job.ts
│   ├── cleanup-expired-sessions.job.ts
│   ├── anonymize-old-pii.job.ts
│   ├── auto-void-visited-deposits.job.ts
│   └── notify-expiring-authorizations.job.ts
└── scripts/
    ├── seed.ts                  # 9개 지점·시간대·시스템 메일 템플릿 초기 시드
    ├── migrate-legacy.ts        # Google Sheets → PostgreSQL 과거 데이터 1회 이관
    └── export-openapi.ts        # openapi.json 추출 CLI (CI drift 검사)
```

#### 모듈 내부 표준 파일 구성 (`src/modules/<module>/`)

| 파일 | 역할 | 허용 의존성 |
|---|---|---|
| `routes.ts` | Fastify 라우트 등록, Zod 요청/응답 스키마 바인딩, 권한 가드 부착 | `schemas.ts`, `service.ts` |
| `schemas.ts` | Zod 입력/출력 DTO 및 OpenAPI 메타데이터 | `zod` |
| `policy.ts` | **순수 도메인 정책 함수** (보증금 산정, 마감 시각 판별, 슬롯 유효 정원, 상태 전이 규칙 등) | 순수 TS만 (DB/HTTP/Port 의존 금지) |
| `service.ts` | 유스케이스 오케스트레이션, 트랜잭션 경계 제어, 타 모듈 Service 및 Outbound Port 호출 | `policy.ts`, `repo.ts`, 타 모듈 공개 `service`, `ports/*` |
| `repo.ts` | 해당 모듈 소유 테이블에 대한 Drizzle 쿼리 및 락 획득 | `infra/db`, `infra/lock` |

### 3.2 모듈 경계 규칙

1. **타 모듈 테이블 직접 쓰기 금지:** 각 테이블은 정확히 하나의 소유 모듈을 가진다. 예를 들어 `reservations` 모듈이 `reservation_payments`나 `activity_logs`에 직접 `INSERT`/`UPDATE`하지 않고, `paymentsService`·`auditService`의 공개 메서드를 호출한다(단, 원자성이 필요한 경우 호출자가 연 Drizzle `tx` 객체를 인자로 전달해 동일 트랜잭션에 참여시킨다).
2. **읽기 전용 크로스-모듈 쿼리 허용 범위:** `analytics` 모듈의 통계 집계나 관리자 예약 목록의 복합 필터·조인은 성능상 별도 Read Repository에서 타 모듈 테이블을 **읽기 전용(`SELECT`)** 으로 조인하는 것을 허용한다.
3. **순환 참조 금지:** `notifications`·`audit`는 하위 지원 모듈로 두어 역방향 의존을 막는다. Webhook 이벤트 처리(`webhooks`)는 각 도메인 서비스(`payments`, `notifications`)를 단방향 호출한다.
4. **순수 도메인 정책 분리:** 날짜/시각 계산, 보증금 구간, 상태 전이 가능 여부는 반드시 `policy.ts` 순수 함수로 추출해 DB 없이 단위 테스트가 가능하도록 유지한다.

---

## 4. DB 트랜잭션 vs 외부 HTTP I/O 절대 분리 원칙

PostgreSQL 커넥션 풀 고갈, Advisory Lock 장기 점유, 외부 API 지연에 따른 연쇄 장애를 막기 위해 **DB 트랜잭션 내부에서는 어떠한 외부 HTTP I/O(PayPal, Brevo, Telegram, OAuth, Turnstile)도 호출하지 않는다.**

### 4.1 64-bit Advisory Lock 및 데드락 방지 순서

- 슬롯 경합 제어는 32-bit `hashtext`의 충돌 가능성을 제거한 **64-bit `hashtextextended(..., 0)`** 를 사용한다.
- 잠금 키 형식: `${branchId}:${reservedDate}:${slotTime}` (예: `550e8400-...:2026-12-24:18:00:00`).
- **다중 슬롯 변경 시 데드락 방지:** 예약의 지점·날짜·시간 변경처럼 기존 슬롯과 신규 슬롯 2개를 함께 검증·갱신할 때는 두 슬롯 키를 **사전순(`localeCompare`가 아닌 UTF-8 코드포인트 오름차순 `a < b ? -1 : 1`)으로 정렬** 하고 중복을 제거한 뒤 순차적으로 `pg_advisory_xact_lock`을 획득한다.

```sql
SELECT pg_advisory_xact_lock(hashtextextended($1, 0));
```

### 4.2 9인+ 단체 예약 3-Phase 처리 및 보상 흐름

```mermaid
sequenceDiagram
    autonumber
    participant Client as Booking Web
    participant API as Fastify API
    participant PG as PostgreSQL 16
    participant PayPal as PayPal API
    participant Notify as Brevo / Telegram

    Client->>API: POST /v1/reservations (9인+, Idempotency-Key)
    Note over API: Turnstile 검증 (TX 밖)
    API->>PG: BEGIN TX + pg_advisory_xact_lock(slotKey)
    API->>PG: 잔여 슬롯 확인 + INSERT PENDING_PAYMENT (TTL 15분)
    API->>PG: COMMIT (락 즉시 해제)
    API->>PayPal: Create Order (intent=AUTHORIZE, TX 밖)
    PayPal-->>API: orderId
    API->>PG: 짧은 TX: reservation_payments(CREATED) 저장
    API-->>Client: 201 Created (reservationId, orderId, pendingExpiresAt)

    Client->>PayPal: 카드 입력 및 승인 (JS SDK)
    Client->>API: POST /v1/reservations/:id/payment/authorize (Idempotency-Key)
    API->>PG: 상태·TTL 사전 검증 (TX 밖 호출 전 확인)
    API->>PayPal: Authorize Order (TX 밖)
    PayPal-->>API: authorizationId, expiresAt(+29d)
    API->>PG: BEGIN TX + version 낙관적 락 확인

    alt 15분 TTL 내 정상 상태
        API->>PG: UPDATE reservations(CONFIRMED, AUTHORIZED, pending_expires_at=NULL)
        API->>PG: UPDATE reservation_payments(AUTHORIZED) + audit
        API->>PG: COMMIT
        API--)Notify: 확정 이메일 + 직원 텔레그램 발송 (TX 밖, 실패 비롤백)
        API-->>Client: 200 OK
    else 15분 TTL 만료 직후 지연 가승인 도착
        API->>PG: ROLLBACK (확정 불가)
        API->>PayPal: 보상 호출 Void Authorization (TX 밖)
        API->>PG: 짧은 TX: reservation_payments(VOIDED) + audit 기록
        API-->>Client: 409 Conflict (RESERVATION_EXPIRED)
    end
```

### 4.3 외부 호출 실패 및 비핵심 사이드이펙트 원칙

| 시나리오 | 처리 원칙 |
|---|---|
| **PayPal Order 생성 실패** | 선점한 `PENDING_PAYMENT` 레코드를 즉시 `EXPIRED`(또는 실패 상태 정리)로 해제하거나 재시도 안내(15분 TTL 안전망 병행) |
| **PayPal Authorize 후 DB 갱신 실패** | 멱등 재시도 허용; 재시도 불가 치명 오류 또는 이미 `EXPIRED` 상태일 경우 **즉시 PayPal `Void` 보상 호출** 로 카드 홀드 방치 차단 |
| **PayPal Capture / Void (관리자·배치 액션)** | 사전 상태·권한 검증(읽기) → TX 밖 PayPal API 호출 → 성공 후 짧은 TX로 `reservations`·`reservation_payments`( `Capture` 시 `seller_receivable_breakdown`에서 추출한 `paypal_fee`·`net_amount` 포함 )·`activity_logs` 갱신. 자동 `Void` 배치 실패 건은 `AUTHORIZED` 유지 + 본사 텔레그램 경고 후 다음 주기 재시도 |
| **이메일(Brevo) / 텔레그램 발송 실패** | **핵심 예약·결제 트랜잭션을 절대 롤백하지 않는다.** `email_logs`·`telegram_logs`(`FAILED` + `error_message`) 및 `reservations.telegram_status`와 Pino 에러 로그에 기록하고, 관리자가 콘솔에서 재발송하거나 알림을 재확인할 수 있도록 보장 |

---

## 5. 횡단 관심사 (Cross-Cutting Concerns)

### 5.1 `DomainError` 계층 및 표준 에러 Envelope

모든 비즈니스·권한·외부 연동 오류는 `DomainError` 서브클래스로 던지고, Fastify 전역 에러 핸들러가 단일 JSON 형식으로 직렬화한다.

```json
{
  "error": {
    "code": "SLOT_FULL",
    "message": "The selected time slot is no longer available.",
    "details": {
      "branchId": "550e8400-e29b-41d4-a716-446655440000",
      "reservedDate": "2026-12-24",
      "slotTime": "18:00:00"
    },
    "requestId": "req_01J..."
  }
}
```

| 에러 클래스 / 상황 | HTTP 상태 | 대표 `code` 예시 |
|---|---|---|
| Zod 스키마 검증 실패 | `400` | `VALIDATION_ERROR` |
| 세션 없음/만료, 관리 토큰 불일치 | `401` | `UNAUTHORIZED`, `INVALID_MANAGE_TOKEN` |
| RBAC 권한/지점 미할당, 승인 대기(`PENDING`) | `403` | `FORBIDDEN`, `ACCOUNT_PENDING_APPROVAL` |
| 리소스 없음 | `404` | `RESERVATION_NOT_FOUND`, `BRANCH_NOT_FOUND` |
| 슬롯 만석, 낙관적 락(`version`) 충돌, 멱등성 해시 불일치, TTL 만료 | `409` | `SLOT_FULL`, `VERSION_CONFLICT`, `IDEMPOTENCY_MISMATCH`, `RESERVATION_EXPIRED` |
| 마감 시간 경과(6시간/30분/1분), 정책 위반(80인+, 지점 `max_pax` 초과) | `422` | `BOOKING_CUTOFF_PASSED`, `MODIFY_CUTOFF_PASSED`, `CANCEL_CUTOFF_PASSED`, `MAX_PAX_EXCEEDED` |
| Rate Limit 초과 | `429` | `RATE_LIMIT_EXCEEDED` |
| PayPal 등 외부 필수 연동 오류 | `502` / `503` | `PAYMENT_PROVIDER_ERROR` |

### 5.2 `Idempotency-Key` 미들웨어

예약 생성, 결제 가승인/매입/해제 등 중복 실행 시 이중 예약·이중 결제를 유발할 수 있는 변경 API는 `Idempotency-Key` 헤더를 지원(결제 관련 엔드포인트는 필수)한다.

1. `(key, scope)`를 `idempotency_keys`에 `INSERT ... ON CONFLICT DO NOTHING` (`status = 'IN_PROGRESS'`, `request_hash = SHA256(canonicalBody)`).
2. 이미 레코드가 존재하면:
   - `request_hash`가 다르면 `409 IDEMPOTENCY_MISMATCH` 반환.
   - `status = 'IN_PROGRESS'`이면 `409 IDEMPOTENCY_IN_PROGRESS` 반환.
   - `status = 'COMPLETED'`이면 저장된 `response_status`와 `response_body`를 그대로 재응답.
   - `status = 'FAILED'`이면 키 삭제 후 재시도를 허용하거나 정책에 따라 재실행.
3. 정상 응답 완료 시 `status = 'COMPLETED'`, `response_status`, `response_body`를 저장한다 (`expires_at = NOW() + INTERVAL '24 hours'`).

### 5.3 `webhook_events` 기반 Webhook 멱등성

PayPal(`POST /webhooks/paypal`) 및 Brevo(`POST /webhooks/brevo`) Webhook은 네트워크 재전송으로 동일 이벤트가 여러 번 도착할 수 있다.

1. 원문 바디(`rawBody`) 기반으로 제공사 서명 헤더를 우선 검증한다(실패 시 `401`/`400` 즉시 반환).
2. `INSERT INTO webhook_events (provider, external_event_id, event_type, payload_json, status) VALUES (...) ON CONFLICT (provider, external_event_id) DO NOTHING`.
3. 삽입된 행이 없으면 이미 처리(또는 수신)된 이벤트이므로 `200 OK`로 즉시 멱등 응답한다.
4. 신규 이벤트만 도메인 서비스로 전달해 상태 머신을 갱신하고, 완료 시 `status = 'PROCESSED'`, `processed_at = NOW()`로 마감한다.

### 5.4 `AsyncLocalStorage` RequestContext 및 Pino PII 레닥션

- **`RequestContext` (`AsyncLocalStorage`):** Fastify `onRequest` 훅에서 `requestId`, `ip`(Caddy 뒤 `TRUST_PROXY=true` 기준), `userAgent`를 저장하고, 인증 가드 통과 후 `actorType`(`GUEST`/`ADMIN`/`SYSTEM`/`WEBHOOK`), `actorId`, `actorEmail`을 주입한다. 서비스·감사 로그(`activity_logs`)·로거가 파라미터 전달 없이 컨텍스트를 자동 참조한다.
- **Pino PII 레닥션:** `redact` 설정으로 다음 경로를 로그 출력 전 `[REDACTED]`로 치환한다.
  - 헤더: `req.headers.authorization`, `req.headers.cookie`, `res.headers["set-cookie"]`
  - 요청/응답/에러 페이로드: `*.guest_email`, `*.guest_phone`, `*.guest_name`, `*.email`, `*.phone`, `*.manage_token`, `*.token`, `*.password`, `*.secret`, `*.api_key`

### 5.5 실시간 콘솔 동기화 (Fastify SSE — `GET /api/v1/admin/events`)

관리자 콘솔의 다중 탭·다중 매장 직원 화면에서 예약 접수·변경·취소·결제·알림 상태를 폴링 없이 즉시 반영하기 위해 **Fastify SSE (`text/event-stream`)** 를 제공한다.

- **엔드포인트 및 인증:** `GET /api/v1/admin/events` (HttpOnly 세션 쿠키 인증 필수, `APPROVED` 상태의 `ADMIN`·`MANAGER`·`VIEWER` 허용).
- **이벤트 버스 추상화 (`src/infra/events/event-bus.ts`):** 단일 인스턴스 환경에서는 프로세스 내 `EventEmitter`로 경량 동작하며, 향후 다중 인스턴스 수평 확장 시 동일 인터페이스를 **PostgreSQL `LISTEN/NOTIFY`** 백엔드로 교체할 수 있도록 분리한다.
- **지점 스코프 격리:** 연결 수립 시점에 로그인 관리자의 권한(`ADMIN`은 전 지점, `MANAGER`·`VIEWER`는 `user_branch_permissions` 허용 지점)을 바인딩해 허용된 `branchId`에 속한 이벤트만 스트리밍한다.
- **경량 무효화(Lightweight Invalidation) 이벤트:** SSE 스트림에는 고객 PII 원본을 싣지 않고 `eventType` (`reservation.created`, `reservation.updated`, `reservation.cancelled`, `payment.updated`, `telegram.failed`, `reservation.read` 등), `branchId`, `reservationId`, `timestamp` 등 최소 메타데이터만 전달한다. 콘솔은 이벤트를 수신하면 해당 쿼리 캐시를 즉시 무효화·재조회한다.
- **연결 유지 및 프록시 연동:** 서버는 주기적 하트비트(`: ping\n\n`, 25초 간격)를 전송하고 `req.raw.on('close')` 시 리스너를 즉시 해제한다. 리버스 프록시(Caddy)는 `/api/v1/admin/events` 경로에서 압축 버퍼링을 제외하고 `flush_interval -1`을 적용한다.

---

## 6. 백그라운드 배치 스케줄러 아키텍처

단일 OCI VM 환경에서 별도 메시지 브로커(Redis/BullMQ)를 도입해 운영 복잡도를 높이지 않고, **API 프로세스 내장 스케줄러 + PostgreSQL Advisory Leader Lock** 으로 배치 중복 실행을 원천 차단한다.

### 6.1 리더 락 실행 규율

- 각 배치 잡은 고유 64-bit 락 키(`hashtextextended('job:' || jobName, 0)`)로 `pg_try_advisory_lock`을 시도한다.
- 배포 전환 중 일시적으로 컨테이너가 2대 떠 있거나 향후 수평 확장되더라도 락을 획득한 **단 하나의 인스턴스만** 잡을 실행하고, 나머지는 즉시 스킵한다.
- 잡 종료(`finally`) 시 `pg_advisory_unlock`을 호출하며, `SIGTERM` Graceful Shutdown 시 진행 중인 잡의 안전한 종료를 대기한다.

### 6.2 정기 배치 잡 5종

| 잡 이름 | 실행 주기 | 대상 및 처리 로직 | 비고 |
|---|---|---|---|
| `expire-pending-payments` | 매 1분 | ① **초기 단체 예약 만료:** `reservations`에서 `status = 'PENDING_PAYMENT' AND pending_expires_at <= NOW()` 조회 → `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`, `version = version + 1` 갱신 + `activity_logs` 기록<br>② **인원 증원 추가 가승인 만료:** `reservation_payments`에서 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()` 조회 → 해당 결제 건만 `status = 'EXPIRED'` 전환 (기존 확정 예약의 원래 인원·보증금은 그대로 유지) + `activity_logs` 기록 | 슬롯 점유 쿼리 자체도 `pending_expires_at > NOW()`를 검사하므로 실시간 해제와 배치 정리가 이중 보장됨 |
| `cleanup-expired-sessions` | 매일 `03:00 KST` | 만료(`expires_at`) 또는 철회(`revoked_at`) 후 **30일** 경과한 `admin_sessions` 물리 삭제 + 만료된 `idempotency_keys` 삭제 | 테이블 비대화 방지 |
| `anonymize-old-pii` | 매일 `03:30 KST` | `reserved_date < (CURRENT_DATE AT TIME ZONE 'Asia/Seoul') - INTERVAL '1 year' AND anonymized_at IS NULL`인 예약(이관 과거 데이터 포함) 마스킹(`guest_name='MASKED'`, `guest_email='masked@deleted.local'`, `guest_phone=''`, `notes=NULL`, `manage_token_hash=NULL`, `anonymized_at=NOW()`) + 연관 `email_logs`·`activity_logs`(`changes_json`) JSONB PII 키 비식별화 | `reservation_payments`는 5년 증빙 보관 보호(`raw_payload` 내 불필요 PII만 제거) |
| `auto-void-visited-deposits` | 매일 `04:00 KST` | `reservations`에서 `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= (CURRENT_DATE AT TIME ZONE 'Asia/Seoul') - INTERVAL '3 days'` 조회 → 방문일 +3일 내 노쇼 미처리 건을 정상 방문으로 판단해 해당 예약의 모든 활성 `AUTHORIZED` 결제 건을 TX 밖에서 PayPal `Void`(수수료 `$0`) 실행 → 성공 시 `reservation_payments`(`VOIDED`, `penalty_rate = 0`, `voided_at = NOW()`)·`reservations.deposit_status = 'VOIDED'` 갱신 + `activity_logs`(`actor_type = 'SYSTEM'`, `action = 'DEPOSIT_AUTO_VOID'`) 기록 | 현장 요청 시 콘솔 수동 즉시 `Void` 병행 가능. PayPal 호출 실패 건은 `AUTHORIZED` 상태 유지 + 본사 텔레그램 경고 발송 후 다음 주기에 자동 재시도 |
| `notify-expiring-authorizations` | 매일 `09:00 KST` | `reservation_payments.status = 'AUTHORIZED'` AND `expires_at <= NOW() + INTERVAL '3 days'`인 미정산 가승인 건 조회 → 본사(`TELEGRAM_CHAT_ID_HQ`) 및 해당 지점 텔레그램 채널로 D-3 만료 경고 발송 + `telegram_logs` 기록 | 중복 알림 방지를 위해 당일 `telegram_logs` 발송 이력 확인 |

---

## 7. 멀티레포 OpenAPI 3.1 계약 파이프라인 및 테스트 전략

### 7.1 3-Repo OpenAPI 3.1 계약 파이프라인 (SSOT)

```mermaid
flowchart LR
    Zod["Zod Schemas (src/modules/*/schemas.ts)"] --> Swagger["@fastify/swagger (OpenAPI 3.1)"]
    Swagger --> Spec["openapi.json (커밋 스냅샷)"]
    Spec --> DriftCI["API PR CI: pnpm openapi:check (Drift 검사)"]
    Spec --> Booking["wangbijib-rms-booking (openapi-typescript)"]
    Spec --> Console["wangbijib-rms-console (openapi-typescript)"]
```

- **단일 진실 공급원(SSOT):** `fastify-type-provider-zod`로 라우트에 선언한 Zod 스키마가 런타임 입력 검증, 응답 직렬화, OpenAPI 3.1 스펙을 동시에 생성한다.
- **CI Drift 검사:** `wangbijib-rms-api`의 PR CI에서 `pnpm openapi:export`를 실행해 레포 내 `openapi.json`과 diff가 발생하면 빌드를 실패시켜 문서·계약 누락을 방지한다.
- **프론트엔드 동기화:** `booking` / `console` 레포는 `pnpm generate:api`로 `openapi-typescript` 타입을 생성하며, API 계약 변경 시 프론트 타입체크에서 즉시 깨짐을 탐지한다.
- **운영 보안:** `/docs`(Swagger UI) 및 `/openapi.json`은 `dev`/`local`에서만 노출하고 `prod`에서는 기본 비활성화한다.

### 7.2 3계층 테스트 전략 (Vitest + Testcontainers)

| 테스트 계층 | 도구 / 환경 | 주요 검증 대상 |
|---|---|---|
| **1. 순수 단위 테스트 (Unit)** | Vitest (DB·네트워크 없음) | `policy.ts` 전수 검증: 보증금 산정(1~79인 구간), 신규 마감(6시간) / 셀프 변경 마감(30분) / 셀프 취소 마감(1분), `branch_operating_hours`·`slot_overrides`→`slot_defaults`→`slot_masters` 우선순위, 상태 전이 규칙, 중복 감지 정규화, `libphonenumber-js` 국가 파싱 |
| **2. DB 통합·동시성 테스트 (Integration)** | Vitest + **Testcontainers PostgreSQL 16** | 실제 Drizzle 마이그레이션 적용 후: **동시 예약 경합** (정원 1 슬롯에 10개 병렬 요청 → 정확히 1건 확정 / 9건 `409 SLOT_FULL`), 지점·일시 교차 변경 데드락 없음 검증, `version` 낙관적 락 충돌, `Idempotency-Key`·`webhook_events` 멱등성, `ON DELETE RESTRICT` 결제 보호, 5종 배치 잡 |
| **3. E2E API 시나리오 테스트** | Fastify `app.inject()` + **Fake Adapters 6종** | `src/app.ts` 팩토리에 `FakePaymentAdapter`·`FakeEmailAdapter`·`FakeTelegramAdapter`·`FixedClockAdapter` 주입 → 1~8인 즉시 확정, 9인+ 가승인/지연 만료 자동 Void, 방문일 +3일 정상 방문 자동 `Void`, 고객 비회원 관리 링크 변경·취소, 관리자 노쇼·위약금 매입(`captured_amount`·`paypal_fee`·`net_amount`), RBAC/지점 권한 격리 검증 |
