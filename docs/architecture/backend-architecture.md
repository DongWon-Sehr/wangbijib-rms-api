# Wangbijib RMS — 백엔드 아키텍처 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 백엔드 아키텍처 상세설계  
**문서버전:** Draft 0.46
**최근작성일:** 2026.12.31 17:12:39
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [데이터 모델 상세설계](./data-model.md) · [인프라 상세설계](./infrastructure.md) · [예약 API 명세](../api/reservation-api.md) · [예약·슬롯 정책](../policies/reservation-and-slot-policy.md) · [결제·예약금 정책](../policies/payment-and-deposit-policy.md) · [알림·템플릿 정책](../policies/notification-and-template-policy.md) · [보안·RBAC·개인정보 정책](../policies/security-rbac-and-privacy-policy.md)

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
| 트랜잭션 이메일 | **Brevo** | 일 300통 무료 티어, DKIM/DMARC 도메인 인증 및 바운스 Webhook 지원 (`EmailProviderPort`로 향후 SES/Resend 교체 가능) |
| 로깅 | **Pino** | Fastify 내장 초고속 JSON 구조화 로깅 및 선언적 PII 레닥션 |
| 테스트 | **Vitest + Testcontainers (`@testcontainers/postgresql`)** | 빠른 순수 단위 테스트 + 실제 PostgreSQL 16 컨테이너 기반 동시성·트랜잭션 통합 테스트 |

---

## 2. 아키텍처 패턴: Pragmatic Modular Monolith + Selective Ports & Adapters

본 백엔드는 **실용적 모듈러 모놀리스(Pragmatic Modular Monolith)** 를 뼈대로 삼고, 외부 연동 경계에만 **선택적 Ports & Adapters** 를 적용한다.

### 2.1 패턴 선택 근거

| 대안 패턴 | 배제 사유 | 본 프로젝트의 선택 |
|---|---|---|
| **순수 Hexagonal (Clean Architecture)** | PostgreSQL 고유 기능(`pg_advisory_xact_lock`, Partial Index, `RETURNING`, `ON CONFLICT`, 통계 집계 SQL)을 추상 Repository 뒤에 숨기면 트랜잭션 경계와 락 획득 순서가 불투명해지고 매퍼 보일러플레이트만 폭증함. 단일 팀·단일 PostgreSQL 환경에서 DB 교체 가능성은 실질적 효용이 없음. | DB 계층은 **Drizzle ORM + PostgreSQL 16을 직접 활용** 하되, 순수 비즈니스 규칙(`policy.ts`)과 데이터 접근(`repo.ts`)을 분리 |
| **단순 Layered (Controller-Service-DAO)** | 결제(PayPal·Stripe), 이메일(Brevo), 알림(Telegram), OAuth(Google/Kakao), 봇 방어(Turnstile), 시간(Clock) 등 **외부 연동 6종** 이 서비스 코드에 직접 결합되면 PG/이메일 교체 비용이 커지고, `local`/`dev` 오발송 차단 가드레일과 결정적(Deterministic) 테스트 구현이 어려워짐. | 외부 시스템 6종만 **Outbound Port 인터페이스** 로 추상화하고 Composition Root(`src/app.ts`)에서 환경별 Adapter를 DI 주입 |

```mermaid
flowchart LR
    subgraph IN["Inbound (HTTP / SSE / Webhook / Scheduler)"]
        Routes["Fastify Routes & SSE (GET /api/v1/admin/events)"]
        Webhooks["Webhook Endpoints (POST /api/v1/webhooks/paypal · /api/v1/webhooks/stripe · /api/v1/webhooks/brevo)"]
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
        P_OAuth["OAuthPort"]
        P_Bot["BotProtectionPort"]
        P_Clk["ClockPort"]
    end

    subgraph ADAPTERS["Environment-Bound Adapters (src/adapters/*)"]
        Real["Real (PayPal / Brevo / Telegram / Google·Kakao / Turnstile)"]
        Guard["Dev-Guard (Email DryRun·DEV 접두사 / TEST Chat Redirect)"]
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
| `PaymentProviderPort` | 주문 생성, 가승인(`authorize`), 승인(`capture`, 부분 승인 및 `seller_receivable_breakdown` 수수료·순수령액 추출), 해제(`void`), 환불(`refund`), Webhook 서명 검증 | `PayPalPaymentAdapter` (`PAYPAL_ENV=live`) | `PayPalPaymentAdapter` (`PAYPAL_ENV=sandbox` 강제, `live` 감지 시 Fail-Fast; `PAYPAL_CLIENT_ID`·`PAYPAL_CLIENT_SECRET` 미설정 시 `FakePaymentAdapter` — `prod`는 두 값이 없으면 부팅하지 않으므로 해당 없음; `STRIPE_SECRET_KEY` 가 있으면 `StripePaymentAdapter` 도 함께 구성, 선택 사항) | `FakePaymentAdapter` (지연/실패/만료 시나리오 시뮬레이션) |
| `EmailProviderPort` | 트랜잭션 이메일 발송, 제공사 메시지 ID 반환, 바운스 Webhook 검증 | `BrevoEmailAdapter` | `DevGuardEmailAdapter` (`EMAIL_DRY_RUN=true`면 미발송, `false`면 `[DEV]` 접두사로 실발송) | `FakeEmailAdapter` (메모리 아웃박스 수집) |
| `TelegramNotifierPort` | 지점·통합 예약알림·시스템알림·DEV 채널 발송 | `TelegramBotAdapter` | `DevGuardTelegramAdapter` (`TELEGRAM_CHAT_ID_TEST` 강제 리다이렉트) | `FakeTelegramAdapter` (발송 내역 기록) |
| `OAuthPort` | Google / Kakao 인가 코드 교환 및 사용자 프로필 조회 | `HttpOAuthAdapter` | `HttpOAuthAdapter` (개발용 OAuth 앱 자격증명) | `FakeOAuthAdapter` |
| `BotProtectionPort` | Cloudflare Turnstile 토큰 서버 검증 | `TurnstileAdapter` | `TurnstileAdapter` (테스트 키 또는 `local` 전용 `BypassBotProtectionAdapter`) | `FakeBotProtectionAdapter` |
| `ClockPort` | 현재 UTC/KST 시각 제공 | `SystemClockAdapter` | `SystemClockAdapter` | `FixedClockAdapter` (마감 6시간/30분/1분, 10분 TTL, 1년 마스킹 결정적 검증) |

> **결제사 2곳 (2026.12.14):** `createAdapters` 는 `RoutingPaymentAdapter`(`src/adapters/payment-router.ts`) 하나를 `PaymentProviderPort` 로 내보낸다. 새 주문은 호출자가 고른 결제사(`createOrder` 의 `provider`, 기본 PayPal)로 보내고, 그 뒤의 모든 호출(가승인 확인·해제·승인·환불·상태 조회)은 ID 모양으로 결제사를 찾는다(Stripe ID 는 `pi_`·`ch_`·`re_` 접두어). 그래서 서비스 코드는 결제사 분기가 없다. `StripePaymentAdapter`(`src/adapters/stripe/`)는 PaymentIntent(`capture_method=manual`)로 같은 포트를 구현한다 — 주문 ID = 가승인 ID = PaymentIntent ID, 승인 ID = charge ID, 상태 조회는 PayPal 용어(`CREATED`/`CAPTURED`/`VOIDED`/`EXPIRED`, `COMPLETED`/`DECLINED`/`PARTIALLY_REFUNDED`/`REFUNDED`)로 바꿔 돌려준다. `STRIPE_SECRET_KEY` 가 없으면 Stripe 호출은 PayPal 로 넘어가지 않고 오류가 된다. 어느 결제사를 고객에게 열지는 환경변수가 아니라 DB(`payment_provider_settings`)로 정하며 콘솔에서 켜고 끈다(켤 때 `paymentChecks` 의 연동 확인 통과 필수: PayPal 은 토큰 발급, Stripe 는 `GET /v1/balance`). 테스트 키 실호출은 아직 검증하지 못했다.

### 2.3 `local`/`dev` 오발송 원천 차단 DI 전략

비운영 환경(`APP_ENV=local | dev`)에서 실고객 이메일이나 매장 실운영 텔레그램 채널로 테스트 데이터가 오발송되는 사고를 **애플리케이션 조립 단계(Composition Root)에서 원천 차단** 한다.

1. **부팅 시점 Fail-Fast 검증 (`src/config/env.ts`):**
   - `APP_ENV !== 'prod'`인데 `PAYPAL_ENV === 'live'`이면 프로세스 즉시 종료.
   - `DEV_LOGIN_ENABLED=true`인데 `APP_ENV !== 'local'`이면 부팅 실패.
   - `APP_ENV === 'prod'`인데 `PAYPAL_ENV !== 'live'`, `TURNSTILE_SECRET_KEY` 없음, `STRIPE_SECRET_KEY` 가 라이브 키(`sk_live_`·제한 키 `rk_live_`)가 아님, `STRIPE_SECRET_KEY` 는 있는데 `STRIPE_WEBHOOK_SECRET` 없음이면 부팅 실패(v0.14.0). `PAYMENT_TEST_EMAILS` 는 오픈 전 실결제 테스트를 위해 prod 에서도 허용하되 부팅 때 `ERROR` 로그와 알림 채널 텔레그램 1건으로 알린다. `PAYMENT_TEST_DEPOSIT_USD` 는 모든 환경에서 양의 정수(달러)만 허용.
   - `APP_ENV === 'prod'`인데 필수 시크릿(`PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`, `EMAIL_API_KEY`, `EMAIL_WEBHOOK_SECRET`, `TELEGRAM_BOT_TOKEN`)이 누락되면 부팅 실패(`APP_SECRET`·`MANAGE_TOKEN_SECRET`은 모든 환경에서 32자 이상 필수). 텔레그램 채널 chat ID는 환경변수가 아닌 DB(`telegram_channels`·`branches.telegram_chat_id`) 값이므로 기동 검증 대상이 아니다. 런타임에 `ALERT`가 `NULL`이면 알림 채널 메시지를 태그 유지한 채 `HQ`로 폴백 발송하고, `HQ`가 `NULL`이면 본사 발송을 생략하고 구조화 에러 로그를 남기며 콘솔이 `ADMIN`에게 "텔레그램 채널 미설정" 배너를 표시한다.
2. **이메일 가드레일 (`DevGuardEmailAdapter`):**
   - `EMAIL_DRY_RUN=true`이면 Brevo API를 호출하지 않고 Dry-Run(로그·`email_logs` 기록만), `false`이면 제목에 `[DEV]` 접두사를 붙여 실제 발송한다(수신자 허용 목록은 두지 않음 — PR #24 결정, 실발송 점검 시에만 `false`로 잠시 전환).
3. **텔레그램 가드레일 (`DevGuardTelegramAdapter`):**
   - `APP_ENV !== 'prod'`에서는 호출자가 어떤 `chatId`(본사 `telegram_channels`의 `HQ`·`ALERT` 또는 지점별 `branches.telegram_chat_id` — 모두 환경변수 없이 DB에서만 관리)를 전달하더라도 **무조건 `TELEGRAM_CHAT_ID_TEST`로 리다이렉트** 하며, 원본 메시지 앞에 환경 접두어만 붙여 보낸다(`dev` 서버는 `[DEV]`, 로컬 실행(`APP_ENV=local`)은 `[LOCAL]`, 원래 대상·환경 줄 없음 — [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 1.3절).
   - `TELEGRAM_CHAT_ID_TEST`가 비어 있으면 발송을 생략하고(`telegram_logs.status = 'SKIPPED'`) 원래 대상 chat으로 폴백하지 않는다.

---

## 3. 디렉토리 구조 및 모듈 경계 규칙

### 3.1 표준 디렉토리 구조

```text
src/
├── app.ts                       # Fastify 앱 팩토리 + DI Composition Root + 배치 스케줄러 등록 (테스트 재사용)
├── server.ts                    # 엔트리포인트 (env 검증, listen, Graceful Shutdown)
├── config/
│   ├── env.ts                   # Zod 환경변수 스키마 검증 및 Fail-Fast 가드
│   ├── constants.ts             # 정책 상수 (TTL 10분, 최대 79인 등 — 예약금 구간표는 DB booking_policy.deposit_tiers, 계산은 modules/payments/policy.ts)
│   └── fixture-env.ts           # 테스트·OpenAPI 추출용 고정 env
├── infra/
│   ├── db/
│   │   ├── client.ts            # postgres 풀 + Drizzle 인스턴스 (createDb)
│   │   ├── migrate.ts           # runMigrations (마이그레이션 적용 + 자동 메일 13종 없는 행만 삽입)
│   │   ├── seed-mail-templates.ts  # seed-data/mail-templates.json 적재 함수
│   │   ├── seed-data/           # mail-templates.json (자동 메일 13종 + 직원 템플릿 `지점 변경 문의`)
│   │   ├── schema/              # 테이블별 Drizzle 스키마 정의
│   │   └── migrations/          # drizzle-kit 생성 SQL 마이그레이션
│   ├── lock/
│   │   └── advisory-lock.ts     # 64-bit pg_advisory_xact_lock 헬퍼 (키 정렬·중복 제거)
│   ├── logger/
│   │   └── pino.ts              # Pino 설정 + PII 자동 레닥션 경로 정의
│   ├── context/
│   │   └── request-context.ts   # AsyncLocalStorage 기반 RequestContext
│   ├── events/
│   │   └── event-bus.ts         # 프로세스 내 EventEmitter (향후 PG LISTEN/NOTIFY 교체 추상화)
│   └── http/
│       ├── errors.ts            # DomainError 계층 + 전역 Error Handler (표준 Envelope)
│       ├── idempotency.ts       # Idempotency-Key 처리
│       ├── cors.ts / csrf.ts / cookies.ts
│       ├── rate-limit.ts        # 인메모리 Rate Limiter
│       ├── booking-session.ts   # 예약 세션 토큰(X-Booking-Session)
│       ├── manage-token.ts      # 비회원 관리 링크 HMAC 토큰
│       └── pending-token.ts     # 결제 대기 홀드 재사용 토큰(pendingToken)
├── ports/                       # Outbound Ports 6종 인터페이스 및 계약 DTO
│   ├── payment.port.ts
│   ├── email.port.ts
│   ├── telegram.port.ts
│   ├── oauth.port.ts
│   ├── bot-protection.port.ts
│   └── clock.port.ts
├── adapters/                    # Port 구현체 — Real / Dev-Guard / Fake 를 같은 파일에 둔다
│   ├── index.ts                 # createAdapters(env): 환경별 어댑터 선택
│   ├── paypal/                  # PayPalPaymentAdapter, FakePaymentAdapter
│   ├── stripe/                  # StripePaymentAdapter, verifyStripeSignature
│   ├── payment-router.ts        # RoutingPaymentAdapter (PayPal + Stripe 를 한 포트로)
│   ├── email/                   # BrevoEmailAdapter, DevGuardEmailAdapter, FakeEmailAdapter
│   ├── telegram/                # TelegramBotAdapter, DevGuardTelegramAdapter, FakeTelegramAdapter
│   ├── oauth/                   # HttpOAuthAdapter, FakeOAuthAdapter
│   ├── turnstile/               # TurnstileAdapter, BypassBotProtectionAdapter
│   ├── clock/                   # SystemClockAdapter
│   └── fakes/                   # FakeBotProtectionAdapter, FixedClockAdapter
├── modules/                     # 도메인 모듈
│   ├── branches/                # 공개 지점 목록, 지점·영업시간·slot_defaults 시드(seed.ts, seed-data.ts), 지점 정책(policy.ts)
│   ├── slots/                   # 예약 세션 발급, 공개 잔여 슬롯 조회, 유효 정원 계산(공휴일은 일요일 영업시간 적용)
│   ├── reservations/            # 고객 예약 생성·결제 대기 홀드, 비회원 관리(manage-*: 조회·변경·취소·링크 재발송)
│   ├── admin-reservations/      # 관리자 예약 목록·캘린더·상세(query-service), 생성·수정·상태 변경·지점 이동·읽음(command-service)
│   ├── payments/                # PayPal 가승인·승인·해제·환불(service, deposit-actions), PayPal Webhook(POST /api/v1/webhooks/paypal), outbox 핸들러, 결제 배치(jobs.ts)
│   ├── notifications/           # 메일·텔레그램 발송과 템플릿 렌더링(templates.ts), outbox 처리(outbox.ts), Brevo Webhook(POST /api/v1/webhooks/brevo), 콘솔 SSE(GET /api/v1/admin/events)·예약 알림 피드, 배치 스케줄러(scheduler.ts), 방문 전날 리마인더(visit-reminder.ts)
│   ├── auth/                    # Google·Kakao OAuth, admin_sessions, 세션·RBAC·지점 스코프 가드(guard.ts), PII 마스킹, 로컬 dev-login
│   ├── admin-ops/               # 관리자 운영 API: 사용자 승인·거절·재심사, 지점·영업시간, slot_defaults·slot_overrides, 공휴일 CRUD·동기화, 메일 템플릿(직원·자동), 텔레그램 채널, 통계(analytics/overview), 활동 로그, 바운스 메일, 레거시 예약 CSV 업로드(legacy-import.ts)
│   ├── audit/                   # activity_logs(changes_json) 기록(activity-log.ts)
│   └── system/                  # GET /health, 브랜드 이미지 GET /api/v1/assets/brand/:file(assets/public/brand/ 의 png·svg·jpg·webp·ico, 인증 없음·1일 캐시, 확장자·폴더 밖·점 파일은 404 — assets/public/ 아래만 외부 공개; 내부용 파일은 assets/ 의 다른 폴더에), 일 단위 유지보수 잡(jobs.ts: 세션 정리·가입 대기 정리·PII 마스킹·미결제 만료 예약 삭제·공휴일 동기화)
├── scripts/
│   ├── seed.ts                  # 9개 지점·영업시간·지점별 slot_defaults 초기 시드 + seed/telegram-channels.local.json(gitignore)을 읽어 telegram_channels(HQ/ALERT)·branches.telegram_chat_id를 DB 값이 NULL일 때만 upsert + seed-data/mail-templates.json 의 메일 템플릿(자동 메일 13종 + 직원 템플릿 `지점 변경 문의`, 없는 행만 삽입)
│   ├── migrate.ts               # 배포 마이그레이션 CLI (runMigrations + BOOTSTRAP_ADMIN_EMAIL 슈퍼 관리자 부여)
│   ├── migrate-legacy.ts        # Google Sheets CSV → PostgreSQL 과거 데이터 1회 이관 CLI (--dry-run|--apply, data-model.md 8.3·8.4절)
│   ├── migrate-legacy-lib.ts    # 이관 본체(CSV 파서·정규화·적재·리포트)
│   └── export-openapi.ts        # openapi.json 추출 CLI (CI drift 검사)
└── test-support/                # 통합 테스트 하니스(harness.ts), 시드 템플릿 헬퍼
```

#### 모듈 내부 표준 파일 구성 (`src/modules/<module>/`)

| 파일 | 역할 | 허용 의존성 |
|---|---|---|
| `routes.ts` | Fastify 라우트 등록, Zod 요청/응답 스키마 바인딩, 권한 가드 부착 | `schemas.ts`, `service.ts` |
| `schemas.ts` | Zod 입력/출력 DTO 및 OpenAPI 메타데이터 | `zod` |
| `policy.ts` | **순수 도메인 정책 함수** (예약금 산정, 마감 시각 판별, 슬롯 유효 정원, 상태 전이 규칙 등) | 순수 TS만 (DB/HTTP/Port 의존 금지) |
| `service.ts` | 유스케이스 오케스트레이션, 트랜잭션 경계 제어, 타 모듈 Service 및 Outbound Port 호출 | `policy.ts`, `repo.ts`, 타 모듈 공개 `service`, `ports/*` |
| `repo.ts` | 해당 모듈 소유 테이블에 대한 Drizzle 쿼리 및 락 획득 | `infra/db`, `infra/lock` |

### 3.2 모듈 경계 규칙

1. **타 모듈 테이블 직접 쓰기 금지:** 각 테이블은 정확히 하나의 소유 모듈을 가진다. 예를 들어 `reservations` 모듈이 `reservation_payments`나 `activity_logs`에 직접 `INSERT`/`UPDATE`하지 않고, `paymentsService`·`auditService`의 공개 메서드를 호출한다(단, 원자성이 필요한 경우 호출자가 연 Drizzle `tx` 객체를 인자로 전달해 동일 트랜잭션에 참여시킨다).
2. **읽기 전용 크로스-모듈 쿼리 허용 범위:** `admin-ops` 모듈의 통계 집계(`GET /admin/analytics/overview`)나 `admin-reservations` 모듈의 관리자 예약 목록(`query-service.ts`) 복합 필터·조인은 성능상 별도 Read Repository에서 타 모듈 테이블을 **읽기 전용(`SELECT`)** 으로 조인하는 것을 허용한다.
3. **순환 참조 금지:** `notifications`·`audit`는 하위 지원 모듈로 두어 역방향 의존을 막는다. 별도 `webhooks` 모듈은 두지 않고 Webhook 라우트를 해당 도메인 모듈에 둔다(PayPal은 `payments/routes.ts`, Brevo는 `notifications/routes.ts`). 각 라우트는 자기 모듈 서비스를 단방향 호출한다.
4. **순수 도메인 정책 분리:** 날짜/시각 계산, 예약금 구간, 상태 전이 가능 여부는 반드시 `policy.ts` 순수 함수로 추출해 DB 없이 단위 테스트가 가능하도록 유지한다.

---

## 4. DB 트랜잭션 vs 외부 HTTP I/O 절대 분리 원칙

PostgreSQL 커넥션 풀 고갈, Advisory Lock 장기 점유, 외부 API 지연에 따른 연쇄 장애를 막기 위해 **DB 트랜잭션 내부에서는 어떠한 외부 HTTP I/O(PayPal, Brevo, Telegram, OAuth, Turnstile)도 호출하지 않는다.**

### 4.1 64-bit Advisory Lock 및 데드락 방지 순서

- 슬롯 경합 제어는 32-bit `hashtext`의 충돌 가능성을 제거한 **64-bit `hashtextextended(..., 0)`** 를 사용한다.
- 잠금 키 형식: `${branchId}:${reservedDate}:${slotTime}` (예: `550e8400-...:2026-12-24:18:00:00`).
- **다중 슬롯 변경 시 데드락 방지:** 예약의 날짜·시간 변경(`PATCH`)이나 관리자 지점 이동(`POST /admin/reservations/:id/transfer` — 원래 예약 취소 + 새 예약 생성 + 활성 결제 행 재연결을 한 트랜잭션으로 처리)처럼 기존 슬롯과 신규 슬롯 2개를 함께 검증·갱신할 때는 두 슬롯 키를 **사전순(`localeCompare`가 아닌 UTF-8 코드포인트 오름차순 `a < b ? -1 : 1`)으로 정렬** 하고 중복을 제거한 뒤 순차적으로 `pg_advisory_xact_lock`을 획득한다.
- **고객 식별 잠금 (고객당 방문 예정 활성 예약 1건 제한):** 고객 예약 생성(`POST /public/reservations`) 트랜잭션은 슬롯 키에 더해 `cust-email:${normalizedEmail}`, `cust-phone:${e164Phone}` 키를 **슬롯 키와 한 배열로 합쳐 같은 바이트 순서로 정렬** 한 뒤 순차 획득하고, 잠금 안에서 동일 이메일 또는 전화번호의 활성 예약(`CONFIRMED` + `reserved_at > NOW()` 또는 미만료 `PENDING_PAYMENT`)을 검사해 있으면 `409 ACTIVE_RESERVATION_EXISTS`로 롤백한다. 같은 고객의 동시 제출이 모두 통과하지 못한다. 관리자 수동 생성·전화번호 수정·취소 복구·이메일 교정과 고객 이메일 변경도 공용 `assertNoOtherActiveReservation` (`reservations/repo.ts`, 자기 예약 제외)으로 같은 잠금·검사를 하며, 관리자 경로는 결제 대기 건도 차단한다(만료시키지 않음). 고객 잠금 키는 슬롯 키와 한 배열로 정렬해 획득한다. 레거시 CSV 이관은 해당 행을 거부한다. 지점 이동은 검사하지 않는다.

```sql
SELECT pg_advisory_xact_lock(hashtextextended($1, 0));
```

### 4.2 예약금 대상 인원(기본 5인 이상) 예약 3-Phase 처리 및 보상 흐름

```mermaid
sequenceDiagram
    autonumber
    participant Client as Booking Web
    participant API as Fastify API
    participant PG as PostgreSQL 16
    participant PayPal as PayPal API
    participant Notify as Brevo / Telegram

    Client->>API: POST /api/v1/public/reservations (예약금 대상 인원, Idempotency-Key)
    Note over API: Turnstile 검증 (TX 밖)
    API->>PG: BEGIN TX + pg_advisory_xact_lock(slotKey·cust-email·cust-phone 정렬)
    API->>PG: 고객 활성 예약 검사(있으면 409 ACTIVE_RESERVATION_EXISTS) + 잔여 슬롯 확인 + INSERT PENDING_PAYMENT (TTL 10분)
    API->>PG: COMMIT (락 즉시 해제)
    API->>PayPal: Create Order (intent=AUTHORIZE, TX 밖)
    PayPal-->>API: orderId
    API->>PG: 짧은 TX: reservation_payments(CREATED) 저장
    API-->>Client: 201 Created (reservationCode, paypal.orderId, paymentExpiresAt)

    Client->>PayPal: 카드 입력 및 승인 (JS SDK)
    Client->>API: POST /api/v1/public/reservations/:code/payment/authorize (Idempotency-Key)
    API->>PG: 상태·TTL 사전 검증 (PayPal 호출 전)

    alt 10분 TTL 내 정상 상태
        API->>PayPal: Authorize Order (TX 밖)
        PayPal-->>API: authorizationId, expiresAt(+29d)
        API->>PG: BEGIN TX + version 낙관적 락 확인
        API->>PG: UPDATE reservations(CONFIRMED, AUTHORIZED, pending_expires_at=NULL)
        API->>PG: UPDATE reservation_payments(AUTHORIZED) + audit + outbox_jobs(확정 메일·텔레그램)
        API->>PG: COMMIT
        API--)Notify: process-outbox가 확정 이메일 + 직원 텔레그램 발송 (실패 시 재시도, 비롤백)
        API-->>Client: 200 OK
    else 10분 TTL 만료 후 승인 요청 도착
        Note over API,PayPal: PayPal Authorize 호출 안 함 (승인만 된 주문은 홀드 없음)
        API->>PG: 예약·결제 행 EXPIRED 정리 + audit(PAYMENT_EXPIRE)
        API-->>Client: 409 Conflict (PAYMENT_TTL_EXPIRED)
        Note over API,PayPal: 뒤늦은 PAYMENT.AUTHORIZATION.CREATED Webhook은 안전망으로 PAYMENT_VOID
    end
```

- **결제 대기 홀드 재사용·이탈 해제:** `201` 응답의 `pendingToken`(`APP_SECRET` HMAC, 예약 ID 바인딩)을 `resumePendingToken`으로 다시 보내면 같은 TX 안에서 고객 식별 락 획득 후 기존 홀드를 `FOR UPDATE`로 잠그고, 정원을 본인 홀드 제외로 재검사한 뒤 제자리 갱신한다(`pending_expires_at` 유지). 금액이 바뀐 경우에만 TX 밖에서 새 PayPal 주문을 만들고 짧은 TX로 이전 `CREATED` 주문 `EXPIRED` + 새 결제 행 INSERT. `POST /public/reservations/:code/release`는 같은 토큰으로 TTL 만료와 같은 `EXPIRED` 전이 + SSE `RESERVATION_CHANGED`(`CANCELLED`)를 즉시 수행한다([reservation-api.md](../api/reservation-api.md) 4.3.1·4.3.2절).
- **고객 승인 후 `/authorize` 호출 유실 대비 (서버 측 완결):** 고객이 PayPal에서 승인한 직후 탭을 닫거나 네트워크가 끊겨 위 `authorize` 호출이 도착하지 않을 수 있다. 백엔드는 PayPal `CHECKOUT.ORDER.APPROVED` Webhook을 수신하면 해당 주문의 예약이 아직 `PENDING_PAYMENT`(또는 `INCREMENTAL` 주문이 `CREATED`)이고 TTL 이내인 경우 **클라이언트 호출과 동일한 authorize 처리를 서버가 직접 수행** 한다. 두 경로는 같은 `PayPal-Request-Id`(`auth:{paymentId}`)와 결제 행 상태 검사로 멱등하게 수렴하며, 늦게 도착한 쪽은 이미 확정된 결과를 그대로 반환한다.

### 4.3 외부 호출 실패 및 비핵심 사이드이펙트 원칙

| 시나리오 | 처리 원칙 |
|---|---|
| **PayPal Order 생성 실패** | 선점한 `PENDING_PAYMENT` 레코드를 즉시 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`로 전환해 슬롯을 해제하고 `activity_logs`(`RESERVATION_EXPIRE`)를 기록한 뒤 `502 PAYMENT_PROVIDER_ERROR`를 반환한다(행은 삭제하지 않음, 고객은 재예약) |
| **PayPal Authorize 후 DB 갱신 실패** | 멱등 재시도 허용(`auth:{paymentId}` 동일 키). 고객 재시도가 없어도 `CHECKOUT.ORDER.APPROVED` Webhook 경로가 동일 처리로 수렴. 이미 `EXPIRED` 상태일 경우 `PAYMENT_VOID` outbox 작업으로 카드 홀드 방치 차단 |
| **PayPal Void / Capture / Refund (고객 취소·관리자·배치 액션)** | **Outbox 패턴:** 사전 상태·권한 검증 → 짧은 TX 하나에서 예약 상태 변경(예: `CANCELLED`, `NO_SHOW`)과 단일 대상 결제 건의 `outbox_jobs`(`PAYMENT_VOID`/`PAYMENT_CAPTURE`/`PAYMENT_REFUND`, `request_key = {op}:{paymentId}`)를 함께 커밋 → 커밋 직후 요청 흐름에서 즉시 1회 실행 → 성공 시 짧은 TX로 `reservation_payments`(`Capture` 시 `seller_receivable_breakdown`의 `provider_fee`·`net_amount` 포함)·`deposit_status`·`activity_logs` 반영. 실패·중단 작업은 `process-outbox`가 자동 재시도하므로 **PayPal 호출이 실패해도 예약 상태 변경은 이미 확정** 되며, 응답에는 `depositProcessing: "COMPLETED" \| "RETRYING"`을 반환 |
| **증원 재가승인(교체) 확정** | 새 주문 `Authorize`는 TX 밖에서 실행 → 성공 시 짧은 TX 하나에서 새 결제 건 `AUTHORIZED`, 기존 활성 건 `VOID_PENDING`(`PAYMENT_VOID` outbox 성공 시 `VOIDED`), `pending_changes_json` 반영, 기존 가승인 `PAYMENT_VOID` `outbox_jobs`를 함께 커밋해 예약당 활성 가승인 1건을 유지한다. 새 가승인 실패·만료 시 기존 예약·기존 가승인은 그대로 둔다 |
| **이메일(Brevo) / 텔레그램 발송** | **핵심 예약·결제 트랜잭션을 절대 롤백하지 않는다.** 발송 의도는 도메인 변경과 같은 TX에서 `outbox_jobs`(`EMAIL_SEND`/`TELEGRAM_SEND`)로 기록해 프로세스가 중단되어도 유실되지 않으며, 시도 결과는 `email_logs`·`telegram_logs`(`FAILED` + `error_message`)에 남긴다. 관리자는 콘솔에서 수동 재발송할 수 있다 |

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
| Zod 스키마 검증 실패, 인원 정책 위반(고객 경로 80인+, 지점 `max_pax` 초과) | `400` | `VALIDATION_ERROR`, `MAX_PAX_EXCEEDED` |
| 세션 없음/만료 | `401` | `UNAUTHORIZED` |
| RBAC 권한/지점 미할당, 승인 대기(`PENDING`) | `403` | `FORBIDDEN`, `ACCOUNT_PENDING_APPROVAL` |
| 리소스 없음, 관리 토큰 불일치·무효화 | `404` | `NOT_FOUND`, `INVALID_MANAGE_TOKEN` |
| 슬롯 만석, 낙관적 락(`version`) 충돌, 멱등성 해시 불일치·처리 중, TTL 만료, 마감 시간 경과(6시간/30분/1분), 노쇼 마킹 허용 구간 밖 | `409` | `SLOT_FULL`, `VERSION_CONFLICT`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS`, `PAYMENT_TTL_EXPIRED`, `CUTOFF_EXCEEDED`, `NO_SHOW_WINDOW_INVALID` |
| Rate Limit 초과 | `429` | `RATE_LIMITED` |
| PayPal 등 외부 필수 연동 오류 (outbox로 처리되는 `Void`/`Capture`/`Refund` 실패는 제외 — `200` + `depositProcessing`), 공휴일 수동 동기화 실패 | `502` / `503` | `PAYMENT_PROVIDER_ERROR`, `HOLIDAY_SYNC_FAILED` |

### 5.2 `Idempotency-Key` 미들웨어

예약 생성, 결제 가승인/승인/해제 등 중복 실행 시 이중 예약·이중 결제를 유발할 수 있는 변경 API는 `Idempotency-Key` 헤더를 지원(결제 관련 엔드포인트는 필수)한다.

1. `(key, scope)`를 `idempotency_keys`에 `INSERT ... ON CONFLICT DO NOTHING` (`status = 'IN_PROGRESS'`, `request_hash = SHA256(canonicalBody)`).
2. 이미 레코드가 존재하면:
   - `request_hash`가 다르면 `409 IDEMPOTENCY_MISMATCH` 반환.
   - `status = 'IN_PROGRESS'`이면 `409 IDEMPOTENCY_IN_PROGRESS` 반환.
   - `status = 'COMPLETED'`이면 저장된 `response_status`와 `response_body`를 그대로 재응답.
   - `status = 'FAILED'`이면 키 삭제 후 재시도를 허용하거나 정책에 따라 재실행.
3. 정상 응답 완료 시 `status = 'COMPLETED'`, `response_status`, `response_body`를 저장한다 (`expires_at = NOW() + INTERVAL '24 hours'`).

### 5.3 `webhook_events` 기반 Webhook 멱등성

PayPal(`POST /api/v1/webhooks/paypal`) 및 Brevo(`POST /api/v1/webhooks/brevo`) Webhook은 네트워크 재전송으로 동일 이벤트가 여러 번 도착할 수 있다.

1. 원문 바디(`rawBody`) 기반으로 제공사 서명 헤더를 우선 검증한다(실패 시 `401`/`400` 즉시 반환).
2. `INSERT INTO webhook_events (provider, external_event_id, event_type, payload_json, status) VALUES (...) ON CONFLICT (provider, external_event_id) DO NOTHING`.
3. 삽입된 행이 없으면 이미 처리(또는 수신)된 이벤트이므로 `200 OK`로 즉시 멱등 응답한다.
4. 신규 이벤트만 도메인 서비스로 전달해 상태 머신을 갱신하고, 완료 시 `status = 'PROCESSED'`, `processed_at = NOW()`로 마감한다.

### 5.4 `AsyncLocalStorage` RequestContext 및 Pino PII 레닥션

- **`RequestContext` (`AsyncLocalStorage`):** Fastify `onRequest` 훅에서 `requestId`, `ip`(Caddy 뒤 `TRUST_PROXY=true` 기준), `userAgent`를 저장하고, 인증 가드 통과 후 `actorType`(`GUEST`/`ADMIN`/`SYSTEM`/`WEBHOOK`), `actorId`, `actorEmail`을 주입한다. 서비스·감사 로그(`activity_logs`)·로거가 파라미터 전달 없이 컨텍스트를 자동 참조한다.
- **Pino PII 레닥션:** `redact` 설정으로 다음 경로를 로그 출력 전 `[REDACTED]`로 치환한다.
  - 경로(헤더 및 요청/응답/에러 페이로드, camelCase·snake_case 모두): `req.headers.authorization`, `req.headers.cookie`, `req.headers["x-booking-session"]`, `res.headers["set-cookie"]`, `*.guestEmail`, `*.guest_email`, `*.guestPhone`, `*.guest_phone`, `*.guestName`, `*.guest_name`, `*.email`, `*.phone`, `*.manageToken`, `*.manage_token`, `*.turnstileToken`, `*.turnstile_token`, `*.token`, `*.password`, `*.secret`, `*.apiKey`, `*.api_key` ([security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md) 5절과 동일 목록)

### 5.5 실시간 콘솔 동기화 (Fastify SSE — `GET /api/v1/admin/events`)

관리자 콘솔의 다중 탭·다중 매장 직원 화면에서 예약 접수·변경·취소·결제·알림 상태를 폴링 없이 즉시 반영하기 위해 **Fastify SSE (`text/event-stream`)** 를 제공한다.

- **엔드포인트 및 인증:** `GET /api/v1/admin/events` (HttpOnly 세션 쿠키 인증 필수, `APPROVED` 상태의 `ADMIN`·`MANAGER`·`VIEWER` 허용).
- **이벤트 버스 추상화 (`src/infra/events/event-bus.ts`):** 단일 인스턴스 환경에서는 프로세스 내 `EventEmitter`로 경량 동작하며, 향후 다중 인스턴스 수평 확장 시 동일 인터페이스를 **PostgreSQL `LISTEN/NOTIFY`** 백엔드로 교체할 수 있도록 분리한다.
- **지점 스코프 격리:** 연결 수립 시점에 로그인 관리자의 권한(`ADMIN`은 전 지점, `MANAGER`·`VIEWER`는 `user_branch_permissions` 허용 지점)을 바인딩해 허용된 `branchId`에 속한 이벤트만 스트리밍한다.
- **경량 무효화(Lightweight Invalidation) 이벤트:** SSE 스트림에는 고객 PII 원본을 싣지 않고 SSE `event` 이름(`RESERVATION_CHANGED`, `PAYMENT_CHANGED`, `NOTIFICATION_CHANGED`, `SLOT_CHANGED`, `USER_APPROVAL_CHANGED` — [reservation-api.md](../api/reservation-api.md) 6.1절)과 `branchId`, `reservationId`, `occurredAt`, `RESERVATION_CHANGED`의 `changeType`(`CREATED` | `UPDATED` | `CANCELLED`) 등 최소 메타데이터만 전달한다. 콘솔은 이벤트를 수신하면 영향받는 쿼리를 재조회하고 `changeType`으로 하이라이트 색상과 "예약 알림" 피드를 갱신한다. 콘솔의 보완 수단은 SSE 자동 재연결·창 포커스 재조회·수동 새로고침뿐이며 주기적 폴링은 두지 않는다.
- **연결 유지 및 프록시 연동:** 서버는 30초마다 `: keep-alive` 주석 프레임을 전송하고 `req.raw.on('close')` 시 리스너를 즉시 해제한다. 서버 종료(`app.close()`) 때는 열린 스트림을 서버가 먼저 끝내며(6.1절 종료 순서), 콘솔은 자동 재연결 후 데이터를 다시 불러온다. 리버스 프록시(Caddy)는 `/api/v1/admin/events` 경로에서 압축 버퍼링을 제외하고 `flush_interval -1`을 적용한다.

---

## 6. 백그라운드 배치 스케줄러 아키텍처

환경별 OCI VM 1대(`prod`·`dev` 각각) 구성에서 별도 메시지 브로커(Redis/BullMQ)를 도입해 운영 복잡도를 높이지 않고, **API 프로세스 내장 스케줄러 + PostgreSQL Advisory Leader Lock** 으로 배치 중복 실행을 원천 차단한다.

### 6.1 리더 락 실행 규율

- 각 배치 잡은 고유 64-bit 락 키(`hashtextextended('job:' || jobName, 0)`)로 **트랜잭션 범위** `pg_try_advisory_xact_lock`을 시도한다. 잡 실행 동안 트랜잭션이 커넥션 1개를 점유하므로 락 획득·해제가 항상 같은 세션에서 일어난다(세션 락 `pg_try_advisory_lock` + 별도 `pg_advisory_unlock` 호출은 풀에서 다른 커넥션에 배정되면 해제에 실패해 락이 누수되므로 사용하지 않는다).
- 배포 전환 중 일시적으로 컨테이너가 2대 떠 있거나 향후 수평 확장되더라도 락을 획득한 **단 하나의 인스턴스만** 잡을 실행하고, 나머지는 즉시 스킵한다.
- 잡 종료 시 트랜잭션 커밋·롤백과 함께 락이 자동 해제되며, `SIGTERM` Graceful Shutdown 시 진행 중인 잡의 안전한 종료를 대기한다.
- **종료 순서 (2026.12.16):** `SIGTERM` → `app.close()` 의 `preClose` 훅이 열린 SSE 스트림(5.5절)을 먼저 끝낸다(끝내지 않으면 `close()` 가 영원히 기다려 스케줄러 정지·DB 종료에 닿지 못하고 Docker 가 강제 종료). 이어 `onClose` 의 `scheduler.stop()` 이 실행 중인 잡(즉시 가승인 `holdSavedCardsNow` 포함)이 끝나기를 기다리고, 대기열에서 아직 시작하지 않은 잡은 건너뛴다. 이어 `[서버] API - 종료`(`SERVER_STOPPED`)를 보낸 뒤 DB 풀을 닫고 종료한다. 기동 시에는 `onReady` 에서 `[서버] API - 시작`(`SERVER_STARTED`)을 보낸다(기다리지 않음, 둘 다 환경·버전 표시, `src/modules/system/lifecycle-alert.ts`). `APP_ENV=local`(개발자 PC)에서는 시작·종료 알림을 보내지 않고 `dev`·`prod` 만 보낸다(2026.12.17). compose 의 `stop_grace_period: 30s` 안에 끝나야 한다([infrastructure.md](./infrastructure.md) 4절).
- **한 번에 하나씩 실행 (2026.12.14):** 스케줄러는 잡을 대기열에 넣어 순서대로 하나씩 실행한다. 잡마다 락용 커넥션 1개를 잡은 채 실제 작업에 커넥션을 더 쓰기 때문에, 커넥션 풀 크기(10)만큼의 잡이 기동 직후 동시에 시작하면 모든 커넥션이 락에 묶여 서로 영원히 기다린다(잡이 10종이 되면서 실제로 발생). 직렬 실행으로 락용 커넥션은 항상 1개다. 긴 잡이 도는 동안 매분 잡은 그만큼 늦게 시작한다.
- **실패 경보:** 잡이 예외로 끝나면 DEV 채널 `[배치] 자동 작업 - 실패`(`telegram_logs.event_type = 'BATCH_JOB_FAILED'`, `sendDevAlertTelegram`)를 보낸다. 매분 잡의 반복 실패로 인한 폭주를 막기 위해 잡별 1시간에 1회로 제한한다. 사유는 300자까지 싣되, DB 쿼리 실패는 메시지가 SQL 본문이고 실제 원인은 `cause` 에 있으므로 원인을 앞에 둔다. 메시지가 빈 오류(DB 연결 거부 `AggregateError` 등)는 오류 코드·첫 내부 오류 메시지·오류 이름으로 대신한다(`safeErrorText`, v1.2.0).
- **텔레그램 경보 함수 (v1.2.0, `notifications/outbox.ts`):** outbox 를 거치지 않는 직접 발송 경보는 두 함수로 나뉜다. `sendSystemAlertTelegram` = 시스템알림(`telegram_channels.ALERT`, 미설정 시 `HQ`) — 관리자 운영 알림(`[어드민]`·`[예약]`). `sendDevAlertTelegram` = DEV 채널(`OutboxDeps.devChatId` = `env.TELEGRAM_CHAT_ID_TEST`, `app.ts` 에서 주입) — 기술 알림(`[서버]`·`[배치]`·`[예약]`), `OutboxDeps.appEnv === 'prod'` 이면 본문 앞에 `[PROD] `, `devChatId` 가 비면 `sendSystemAlertTelegram` 경로로 폴백. 둘 다 내부 공통 함수 하나로 `telegram_logs`(`target_type` `ALERT`/`DEV`, `reservation_id = NULL`)를 남기고 실패를 호출자에게 던지지 않는다. 채널별 이벤트 목록: [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 1.2절.

- **놓친 실행 보정:** 일 단위 잡은 "실행 시각"이 아니라 "조건을 만족하는 미처리 대상"을 조회하는 멱등 쿼리로 작성한다. 배포·재시작으로 정해진 시각을 놓쳐도 서버 기동 직후 1회 즉시 실행하고 다음 주기에 남은 대상을 처리한다.

### 6.2 정기 배치 잡 12종

> **실행 주기 구현:** 스케줄러는 고정 간격만 지원하므로 아래 "매일 HH:mm KST" 잡(`cleanup-expired-sessions`, `purge-rejected-users`, `anonymize-old-pii`, `purge-abandoned-holds`)과 `sync-public-holidays`는 **기동 직후 1회 + 1시간 간격** 으로 실행하고, 모든 쿼리를 "조건을 만족하는 미처리 대상"만 고르는 멱등 쿼리로 작성한다(같은 날 여러 번 실행돼도 결과 동일). `auto-void-visited-deposits`도 기동 직후 1회 실행한다. `sync-public-holidays`는 당월 1일 `05:00 KST` 이후 `SYSTEM` 행위자의 성공한 `HOLIDAY_SYNC` 기록이 없을 때만 당해·다음 해를 동기화하며 `DATA_GO_KR_SERVICE_KEY`가 없으면 건너뛴다. `purge-rejected-users`의 7일 리마인더는 직전 리마인더 발송 시각 기준으로 "그 뒤 7일을 넘긴 계정"만 모아 1건으로 보내므로 계정당 1회가 보장된다. `anonymize-old-pii`는 `reservation_payments.raw_payload`의 `payer`·`shipping`·`payee`·`name`·`address`·`phone`·`email_address` 키 값을 `"[MASKED]"`로 치환한다(거래 ID·금액 보존).

| 잡 이름 | 실행 주기 | 대상 및 처리 로직 | 비고 |
|---|---|---|---|
| `expire-pending-payments` | 매 1분 | ① **초기 단체 예약 만료:** `reservations`에서 `status = 'PENDING_PAYMENT' AND pending_expires_at <= NOW()` 조회 → `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`, `version = version + 1` 갱신 + `activity_logs` 기록<br>② **증원 재가승인(교체) 주문 만료:** `reservation_payments`에서 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()` 조회 → 해당 결제 건만 `status = 'EXPIRED'` 전환 (기존 확정 예약의 원래 인원·기존 가승인은 그대로 유지) + `activity_logs` 기록 | 슬롯 점유 쿼리 자체도 `pending_expires_at > NOW()`를 검사하므로 실시간 해제와 배치 정리가 이중 보장됨 |
| `cleanup-expired-sessions` | 매일 `03:00 KST` | 만료(`expires_at`) 또는 철회(`revoked_at`) 후 **30일** 경과한 `admin_sessions` 물리 삭제 + 만료된 `idempotency_keys` 삭제 | 테이블 비대화 방지 |
| `purge-rejected-users` | 매일 `03:15 KST` | **가입 대기 정리 및 거절 계정 삭제:** ① `approval_status = 'PENDING' AND created_at <= NOW() - INTERVAL '7 days'`이면서 직전 `USER_PENDING_REMINDER` 발송 이후 새로 7일을 넘긴 계정을 모아 시스템알림 `[어드민] 가입 신청 - 7일째 승인대기 (N명)` 1건 발송(`telegram_logs.event_type = 'USER_PENDING_REMINDER'`, `reservation_id = NULL`, 계정당 1회)<br>② `PENDING AND created_at <= NOW() - INTERVAL '30 days'` → `approval_status = 'REJECTED'`, `rejected_reason = '가입 승인 기한 만료(30일)'`, `rejected_at = NOW()` + `activity_logs`(`actor_type = 'SYSTEM'`, `action = 'USER_REJECT'`)<br>③ `REJECTED AND rejected_at < NOW() - INTERVAL '90 days'` → 해당 사용자가 행위자인 `activity_logs`(`actor_id = user.id`)의 `actor_email`·`actor_name`과 해당 사용자가 대상인 행(`target_type = 'ADMIN_USER'`)의 `target_summary` 마스킹(`actor_id`·`target_id` 유지) 후 `admin_users` 물리 삭제(`user_oauth_accounts`·`admin_sessions` CASCADE) + `activity_logs`(`SYSTEM`, `PII_ANONYMIZE`) | 정본: [security-rbac-and-privacy-policy.md](../policies/security-rbac-and-privacy-policy.md) 1.2절 |
| `anonymize-old-pii` | 매일 `03:30 KST` | `reserved_date < (NOW() AT TIME ZONE 'Asia/Seoul')::date - INTERVAL '1 year' AND anonymized_at IS NULL`인 예약(이관 과거 데이터 포함) 마스킹(`guest_name='MASKED'`, `guest_email='masked@deleted.local'`, `guest_phone=''`, `notes=NULL`, `manage_token_version=manage_token_version+1`, `anonymized_at=NOW()`) + 연관 `email_logs`·`activity_logs`(`changes_json`) JSONB PII 키 비식별화 + 처리된 `legacy_reservation_payments` 의 고객 이름·이메일 마스킹 | `reservation_payments`는 5년 증빙 보관 보호(`raw_payload` 내 불필요 PII만 제거) |
| `purge-abandoned-holds` | 매일 (기동 직후 1회 + 1시간 간격) | `status = 'EXPIRED' AND updated_at < NOW() - 30일`(`ABANDONED_HOLD_RETENTION_DAYS`, `src/config/constants.ts`)이고 결제 행에 `authorization_id`가 없고 상태가 모두 `CREATED`/`EXPIRED`이며 지점 이동 연결이 없는 예약을 500건 단위 트랜잭션으로 삭제: `outbox_jobs`·`email_logs`·`reservation_payments` 명시 삭제 후 `reservations` 삭제(`telegram_logs`·`reservation_reads` CASCADE). 실행마다 Pino 구조화 로그 1줄(`{ job: 'purge-abandoned-holds', purged, cutoff }`) | 가승인 이력이 있으면 5년 결제 증빙 보관으로 제외. `activity_logs`·`webhook_events` 보관. 정본: [reservation-and-slot-policy.md](../policies/reservation-and-slot-policy.md) 2.4절 |
| `auto-void-visited-deposits` | 매시간(방문일 +2일 `00:00 KST` 이후 대상) | `reservations`에서 `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= (NOW() AT TIME ZONE 'Asia/Seoul')::date - INTERVAL '2 days'` 조회 → 방문일 +2일 내 노쇼 미처리 건을 정상 방문으로 판단해 해당 예약의 단일 활성 `AUTHORIZED` 결제 건에 대한 `PAYMENT_VOID` `outbox_jobs`를 기록(`request_key = void:{paymentId}` 유니크로 중복 생성 방지) + `activity_logs`(`actor_type = 'SYSTEM'`, `action = 'PAYMENT_AUTO_VOID'`) 기록 → 실제 PayPal `Void`(수수료 `$0`)와 `reservation_payments`(`VOIDED`, `penalty_rate = 0`, `voided_at`)·`deposit_status = 'VOIDED'` 반영은 `process-outbox`가 수행 | 현장 요청 시 콘솔 수동 즉시 `Void` 병행 가능. 실패 건은 `process-outbox` 백오프 재시도, `DEAD` 전환 시 DEV 채널 `[배치] 알림 발송 작업 - 최종 실패` |
| `hold-saved-cards` | 매 5분 (기동 직후 1회 포함) | Stripe 카드 저장 결제 건(`reservation_payments.status = 'CARD_SAVED'`): ① 예약이 `CONFIRMED` 가 아니면 결제 행 `VOIDED`, 예약 `deposit_status = 'VOIDED'` 로 정리 ② `CONFIRMED` 이고 가승인 시작 시각(방문 3일 전 `12:00 KST`)이 지난 건을 저장된 카드로 가승인 → 성공 시 `AUTHORIZED`, 카드 거절 시 결제 행 `FAILED` + 예약 `deposit_status = 'AUTH_FAILED'` + `DEPOSIT_AUTH_FAILED` 메일·텔레그램 `예약금 가승인 실패` ③ `CONFIRMED` + `deposit_status = 'AUTH_FAILED'`(제공사 오류로 재시도를 멈춘 건 제외) 이고 방문 2일 전 `00:00 KST` 가 지난 예약, 또는 `'DEPOSIT_PENDING'`(결제 링크 메일 outbox 행이 있는 건만) 이고 결제 기한 `deposit_due_at` 이 지난 예약(v1.3.0 — 직원 생성 예약은 기한이 요청 후 1시간이라 기한 후 최대 5분 안에 취소되며, 이관 표시가 없으면 메일 여부와 관계없이 취소)은 자동 취소(`cancel_reason = 'DEPOSIT_AUTH_FAILED'` / `'DEPOSIT_UNPAID'`, `BOOKING_CANCELLED` 메일·텔레그램 `예약 취소`) | 카드 거절은 402 만 해당, 그 밖의 오류는 다음 주기에 재시도. 예약 변경 직후에도 즉시 1회 실행. [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.6절 마지막으로, 더 쓸 일이 없는 저장 카드(결제 행 상태가 `CARD_SAVED`·`AUTHORIZED`·`VOID_PENDING` 이 아닌데 `saved_customer_id` 가 남은 건)를 Stripe 에서 삭제하고 두 식별자 컬럼을 비운다. |
| `fill-missing-stripe-fees` | 매 1시간 (기동 직후 1회 포함) | 매입된 Stripe 결제 건 중 `provider_fee IS NULL` 인 건을 다시 조회해 `provider_fee`·`net_amount` 를 채움(api 1.15.0) | USD 로 정산되지 않은 건은 `NULL`(`미확인`)로 유지 |
| `process-outbox` | 매 1분 (+ 요청 커밋 직후 즉시 1회) | `outbox_jobs`에서 `status IN ('PENDING','RUNNING') AND next_attempt_at <= NOW()`이고 점유가 만료된 작업을 `FOR UPDATE SKIP LOCKED`로 점유해 PayPal `Void`/`Capture`/`Refund`, Brevo 메일, 텔레그램 발송 실행. 성공 시 결과를 도메인 테이블·`email_logs`·`telegram_logs`에 반영하고 `DONE`, 일시 오류는 지수 백오프 재시도, 4xx 영구 오류·8회 초과는 `DEAD` + DEV 채널 `[배치] 알림 발송 작업 - 최종 실패`(`OUTBOX_JOB_DEAD`) | 점유 만료된 PayPal 작업은 재호출 전 `GET` 조회로 실제 상태를 확인해 DB를 수렴(Split-brain 보정). `DEAD` 결제 작업은 콘솔에서 원래 결제 버튼(`deposit/void`·`capture`·`refund`)을 다시 누르면 같은 행이 되살아나 재실행(새 제공사 키, 첫 시도부터 상태 조회). 텔레그램 발송은 시도당 5초 제한과 연결 단계 실패 1회 즉시 재시도 후 백오프로 넘김(서버 시작 시 happy eyeballs 주소당 대기 2.5초, [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 3.1절). [data-model.md](./data-model.md) 3.5절 |
| `send-legacy-deposit-reminders` | 매 1시간 (기동 직후 1회 포함) | `CONFIRMED` + `deposit_status = 'DEPOSIT_PENDING'` + 이관 표시(`private_notes`, 직원 요청 예약은 리마인더 없음, v1.3.0)이고 결제 기한(`deposit_due_at`)이 3일 안에 오는 예약 중 마지막 결제일(기한의 KST 날짜, 00:00 기한은 전날) 전날 `10:00 KST` 이후(놓치면 기한까지)·비익명화·이메일 보유, 결제 기한 전, 리마인더 미발송(outbox `legacy-deposit-reminder:<id>:<방문일>` 없음), 결제 링크 메일(`legacy-deposit-pending:<id>`)이 24시간 안에 나가지 않은 예약에 `DEPOSIT_REQUESTED` 메일을 다시 적재(텔레그램 없음). 템플릿이 꺼져 있으면 종료 | 예약·방문일당 1통 (`src/modules/notifications/visit-reminder.ts`) |
| `send-visit-reminders` | 매 1시간 (기동 직후 1회 포함) | 방문 전날 `10:00 KST`(`VISIT_REMINDER_KST_TIME`) 이후, 다음 날(KST) 방문하는 `status = 'CONFIRMED'`·`anonymized_at IS NULL`·`guest_email <> ''` 이고 `reminder_sent_date` 가 `NULL` 이거나 `reserved_date` 와 다르며, 오늘(KST) 이전에 만들어지고(`created_at < 오늘 00:00 KST`) 오늘 방문일이 바뀌지 않은(`activity_logs` `RESERVATION_UPDATE` 의 `changes_json` 에 `reservedDate` 가 있는 오늘 기록 없음) 예약을 조회 → 예약별 트랜잭션에서 `reminder_sent_date = reserved_date` 를 조건부 선점한 뒤 `VISIT_REMINDER` 메일을 outbox에 적재(텔레그램 없음). `VISIT_REMINDER` 템플릿이 꺼져 있으면(`is_active = false`) 선점 없이 종료 | 잡이 겹쳐도 1통, 방문일 변경 시 새 방문일 기준 재발송, 방문 전날에 잡거나 방문일을 내일로 바꾼 예약은 확정·변경 메일을 막 받았으므로 발송하지 않음(v0.16.1) (`src/modules/notifications/visit-reminder.ts`) |
| `sync-public-holidays` | 매년 12월 1일 `05:00 KST`(다음 해 적재) + 매월 1일 `05:00 KST`(당해·다음 해 재동기화 — 임시공휴일·대체공휴일 반영; 12월 1일은 1회 실행으로 겸함) | 공공데이터포털 한국천문연구원 특일정보 `SpcdeInfoService/getRestDeInfo`(`DATA_GO_KR_SERVICE_KEY`)에서 `isHoliday = Y` 항목 조회 → `public_holidays`에 `source = 'API'` 행 UPSERT(`MANUAL` 행은 덮어쓰기·삭제 금지), 원본에서 사라진 `API` 행은 `is_active = false` 전환 → 변경 시 `activity_logs`(`HOLIDAY_SYNC`) 기록 + `SLOT_CHANGED` SSE 발행 | 실패 시 기존 행 유지 + DEV 채널 `[배치] 자동 작업 - 실패`, 다음 실행에서 재시도. 콘솔 "지금 동기화"(`POST /admin/holidays/sync`)도 같은 로직 사용 |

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
- **CI Drift 검사:** `wangbijib-rms-api`의 PR CI에서 `pnpm openapi:check`를 실행해 레포 내 `openapi.json`과 diff가 발생하면 빌드를 실패시켜 문서·계약 누락을 방지한다.
- **프론트엔드 동기화:** `booking` / `console` 레포는 `pnpm generate:api`로 `openapi-typescript` 타입을 생성하며, API 계약 변경 시 프론트 타입체크에서 즉시 깨짐을 탐지한다.
- **운영 보안:** `/openapi.json`은 `dev`/`local`에서만 노출하고 `prod`에서는 등록하지 않는다(Swagger UI `/docs`는 제공하지 않음).

### 7.2 3계층 테스트 전략 (Vitest + Testcontainers)

| 테스트 계층 | 도구 / 환경 | 주요 검증 대상 |
|---|---|---|
| **1. 순수 단위 테스트 (Unit)** | Vitest (DB·네트워크 없음) | `policy.ts` 전수 검증: 예약금 산정(1~79인 기본 구간표, 구간 경계·구간 사이 빈 인원·빈 구간표·금액이 인원 순이 아닌 표, 구간표 검증 포함), 신규 마감(6시간) / 고객 변경 마감(30분) / 고객 취소 마감(1분), `booking_mode`→`branch_operating_hours`(공휴일이면 일요일 행)→`slot_overrides`→`slot_defaults` 4단계 우선순위, `telegramStatus`·`emailBounceStatus` 로그 파생 규칙, 상태 전이 규칙, `libphonenumber-js` 국가 파싱 |
| **2. DB 통합·동시성 테스트 (Integration)** | Vitest + **Testcontainers PostgreSQL 16** | 실제 Drizzle 마이그레이션 적용 후: **동시 예약 경합** (정원 1 슬롯에 10개 병렬 요청 → 정확히 1건 확정 / 9건 `409 SLOT_FULL`), 일시 교차 변경·지점 이동 데드락 없음 검증, 지점 이동 원자성(원래 `CANCELLED`/`TRANSFERRED` + 새 예약 `AUTHORIZED` 결제 행 재연결, 신규 슬롯 마감 시 전체 롤백), `version` 낙관적 락 충돌, `Idempotency-Key`·`webhook_events` 멱등성, `ON DELETE RESTRICT` 결제 보호, 예약당 활성 가승인 1건(`uq_reservation_payments_one_authorized`)·증원 재가승인 교체 원자성, 9종 배치 잡·`outbox_jobs` 재시도 |
| **3. E2E API 시나리오 테스트** | Fastify `app.inject()` + **Fake Adapters 6종** | `src/app.ts` 팩토리에 `FakePaymentAdapter`·`FakeEmailAdapter`·`FakeTelegramAdapter`·`FixedClockAdapter` 주입 → 예약금 비대상 즉시 확정, 예약금 대상(기본 구간표 5인 이상) 가승인/지연 만료 자동 Void, 방문일 +2일 정상 방문 자동 `Void`, 고객 비회원 관리 링크 변경·취소, 관리자 노쇼·위약금 승인(`captured_amount`·`provider_fee`·`net_amount`), RBAC/지점 권한 격리 검증 |
