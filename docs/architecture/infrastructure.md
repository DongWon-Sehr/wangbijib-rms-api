# Wangbijib RMS — 인프라 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 인프라 상세설계  
**버전:** Draft 0.25  
**최근작성일:** 2026.12.02 22:25:00  
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [백엔드 아키텍처 상세설계](./backend-architecture.md) · [데이터 모델 상세설계](./data-model.md) · [예약·슬롯 정책](../policies/reservation-and-slot-policy.md) · [결제·보증금 정책](../policies/payment-and-deposit-policy.md) · [알림·템플릿 정책](../policies/notification-and-template-policy.md) · [보안·RBAC·개인정보 정책](../policies/security-rbac-and-privacy-policy.md)

---

## 1. 인프라 구성 개요

기존 Squarespace 홈페이지(`https://www.wangbijib-restaurant.com/`)와 Squarespace Domains DNS를 그대로 유지하면서, 신규 예약 시스템은 **프론트엔드(Cloudflare Pages `main`/`dev`) + 백엔드/DB(단일 Oracle Cloud Always Free VM 내 Docker Compose `prod`/`dev` 컨테이너·DB·네트워크 분리)** 구조로 구축한다.

백엔드 API는 **Node.js + TypeScript + Fastify + Zod + Drizzle ORM** 기반으로 구축하며, 트랜잭션 이메일은 **Brevo** 를 사용한다(`EmailProviderPort` 추상화로 향후 교체 가능).

```mermaid
flowchart LR
    subgraph DNS["Squarespace Domains DNS (wangbijib-restaurant.com)"]
        D_Root["www / @ (기존 유지)"]
        D_Prod["booking. / admin. / api."]
        D_Dev["dev-booking. / dev-admin. / dev-api."]
        D_Mail["TXT (SPF / DKIM / DMARC)"]
    end

    subgraph CF["Cloudflare Pages"]
        ProdWeb["Prod: booking / console (main)"]
        DevWeb["Dev: dev-booking / dev-console (dev)"]
    end

    subgraph OCI["OCI 단일 Always Free VM (Reserved IP 1개 · Full Docker Compose)"]
        Caddy["Caddy (공용 1대 · vhost 2개)"]
        subgraph PROD_NET["prod_network"]
            ApiP["api-prod (:3000 · Fastify/Drizzle)"]
            PGP[("postgres-prod (:5432 · TZ=UTC)")]
        end
        subgraph DEV_NET["dev_network"]
            ApiD["api-dev (:3000 · Dev-Guard DI)"]
            PGD[("postgres-dev (:5432 · TZ=UTC)")]
        end
    end

    ExtEmail["Brevo API"]
    Telegram["Telegram Bot API (HQ·지점 / Dev는 TEST)"]
    PayPalLive["PayPal Live API / Webhook"]
    PayPalSand["PayPal Sandbox API"]
    R2[("Cloudflare R2 (age 암호화 일일 백업)")]

    D_Prod --> ProdWeb
    D_Prod --> Caddy
    D_Dev --> DevWeb
    D_Dev --> Caddy

    ProdWeb -->|"HTTPS API"| Caddy
    ProdWeb -.->|"JS SDK"| PayPalLive
    Caddy -->|"api."| ApiP --> PGP
    ApiP --> ExtEmail
    ApiP --> Telegram
    ApiP --> PayPalLive
    PayPalLive -.->|"Webhook"| Caddy
    PGP -.->|"일일 pg_dump + age 암호화"| R2

    DevWeb -->|"HTTPS API"| Caddy
    DevWeb -.->|"JS SDK"| PayPalSand
    Caddy -->|"dev-api."| ApiD --> PGD
    ApiD --> PayPalSand
    ApiD -.->|"Allowlist/DryRun"| ExtEmail
    ApiD -.->|"TEST 채널 전용"| Telegram
```

---

## 2. 도메인 및 DNS 설계 (Squarespace Domains)

기존 네임서버(Squarespace Domains)를 유지하고 `Custom Records`에 서브도메인 및 이메일 인증 레코드만 추가한다.

현재 `wangbijib-restaurant.com` DNS에는 `Squarespace Defaults`(`A @`, `CNAME www`, `HTTPS @`)만 존재하며 별도의 메일 서버(MX)나 SPF 레코드가 없다. 기존 `Squarespace Defaults`는 수정하지 않고 그대로 유지한다.

### 2.1 신규 추가 레코드

| 호스트(Host) | 타입 | 대상(Value) | 용도 |
|---|---|---|---|
| `booking` | `CNAME` | `<booking-project>.pages.dev` | 고객용 예약 웹사이트 (운영) |
| `admin` | `CNAME` | `<admin-project>.pages.dev` | 관리자 대시보드 (운영) |
| `api` | `A` | `<OCI VM Reserved IPv4>` | 백엔드 REST API (운영 · Caddy vhost) |
| `dev-booking` | `CNAME` | `dev.<booking-project>.pages.dev` | 고객용 예약 웹사이트 (개발) |
| `dev-admin` | `CNAME` | `dev.<admin-project>.pages.dev` | 관리자 대시보드 (개발) |
| `dev-api` | `A` | `<OCI VM Reserved IPv4>` | 백엔드 REST API (개발 · 동일 VM Caddy vhost) |
| `@` | `TXT` | Brevo 제공 SPF 값 | 발신 도메인 인증 (기존 SPF 없음, 바로 등록 가능) |
| `<selector>._domainkey` | `TXT` / `CNAME` | Brevo 제공 DKIM 값 | 이메일 위변조 방지 |
| `_dmarc` | `TXT` | `v=DMARC1; p=none; rua=mailto:...` (안정화 후 `quarantine` 전환) | DMARC 정책 |

### 2.2 Squarespace 홈페이지 연결

- 기존 메뉴(`Home`, `Menu`, `Branches`)는 변경하지 않는다.
- `Reservations` 메뉴(또는 예약 버튼)에서 Elfsight Code Block을 제거하고 전용 예약 페이지(`https://booking.wangbijib-restaurant.com`, 필요 시 `?store=<slug>` 전달)로 직접 이동하도록 연결한다.
- **자체 위젯(`iframe`) 임베드 제외 사유:** 모바일 Safari/인앱 브라우저의 이중 스크롤·높이 깨짐, 이메일 관리 링크와의 도메인 불일치, 그리고 9인 이상 단체 예약금 결제를 위한 PayPal JS SDK / 3DS 인증이 이중 `iframe`(Squarespace → Booking → PayPal) 환경에서 브라우저 보안 정책에 의해 차단될 수 있기 때문이다.

---

## 3. 프론트엔드 배포 (Cloudflare Pages)

고객용(`wangbijib-rms-booking`)과 관리자용(`wangbijib-rms-console`) Repository를 각각 별도의 Cloudflare Pages 프로젝트에 1:1로 연결해 독립 배포한다.

| 항목 | 고객용 (`wangbijib-rms-booking`) | 관리자용 (`wangbijib-rms-console`) |
|---|---|---|
| GitHub Repository | `DongWon-Sehr/wangbijib-rms-booking` | `DongWon-Sehr/wangbijib-rms-console` |
| Cloudflare Pages 프로젝트명 | `wangbijib-rms-booking` | `wangbijib-rms-console` |
| Custom Domain (Prod / Dev) | `booking.wangbijib-restaurant.com` / `dev-booking.wangbijib-restaurant.com` | `admin.wangbijib-restaurant.com` / `dev-admin.wangbijib-restaurant.com` |
| Root Directory | `/` (레포 루트) | `/` (레포 루트) |
| Build Command | `pnpm build` (또는 `npm run build`) | `pnpm build` (또는 `npm run build`) |
| Build Output Directory | `dist` | `dist` |
| 주요 환경변수 (Prod / Dev 분리) | `VITE_API_BASE_URL` (`api.` / `dev-api.`), `VITE_PAYPAL_CLIENT_ID` (Live / Sandbox), `VITE_TURNSTILE_SITE_KEY`, `VITE_OFFICIAL_SITE_URL` | `VITE_APP_ENV` (`prod` / `dev`), `VITE_API_BASE_URL` (`api.` / `dev-api.`), `VITE_BOOKING_URL` (`booking.` / `dev-booking.`) |
| 배포 트리거 | `main` → Prod 자동 배포, `dev` → Dev 자동 배포 (PR Preview 활성화) | `main` → Prod 자동 배포, `dev` → Dev 자동 배포 (PR Preview 활성화) |

- 관리자 콘솔의 Google·Kakao OAuth 로그인은 백엔드 시작 엔드포인트(`/api/v1/admin/auth/{google|kakao}/start`)로 위임하므로 프론트엔드에 OAuth Client ID 환경변수를 두지 않는다.
- SPA 라우팅(`/r/:token` 등) 지원을 위해 빌드 출력에 `_redirects` (`/* /index.html 200`)를 포함한다.

---

## 4. 백엔드 및 DB 서버 (Oracle Cloud Infrastructure)

### 4.1 서버 스펙 및 환경 분리 (단일 OCI VM 내 컨테이너 격리)

순수 Free Tier 과금 `0원`을 100% 보장하고 유휴 VM 회수 및 운영 복잡도를 없애기 위해 **OCI Always Free VM 1대** 에 Docker Compose로 `prod`와 `dev` 스택(컨테이너·DB·볼륨·네트워크)을 완전 분리한다.

- **인스턴스:** `VM.Standard.A1.Flex` — **4 OCPU / 12~24GB RAM / 100~150GB Block Volume** (Always Free 한도 내)
- **OS / 리전:** Ubuntu 24.04 LTS / `ap-tokyo-1` (도쿄)
- **공인 IP:** OCI **Reserved Public IP 1개** (`api.`와 `dev-api.` 모두 동일 IP로 연결하고 Caddy vhost로 분기)
- **격리 원칙:** `prod_network`와 `dev_network`를 분리해 `api-dev` 컨테이너가 `postgres-prod`에 접근할 수 없도록 원천 차단하고, 각 컨테이너에 `cpus`와 `mem_limit`을 지정해 `dev` 장애나 부하가 `prod` 리소스를 잠식하지 않도록 보호한다.

### 4.2 네트워크 및 방화벽 정책

OCI Security List(또는 NSG)와 서버 내부 `ufw` 양쪽에서 최소 포트만 개방한다.

| 포트 | 프로토콜 | 허용 대상 | 용도 |
|---|---|---|---|
| `80` | TCP | `0.0.0.0/0` | HTTP → HTTPS 리다이렉트 및 ACME 인증 (`caddy` 컨테이너 바인딩) |
| `443` | TCP | `0.0.0.0/0` | HTTPS (`api.` / `dev-api.`, `caddy` 컨테이너 바인딩) |
| `22` | TCP | **공인 차단 권장** (Tailscale VPN 내부망 전용, 비상 시 관리자 고정 IP만 제한 허용) | 관리자 및 CI/CD SSH 접속 (패스워드 로그인 비활성화, 키 인증만 허용) |
| `3000` | TCP | Docker 내부 네트워크 전용 (호스트 포트 미개방) | Fastify API 컨테이너 (`api:3000`) |
| `5432` | TCP | Docker 내부 네트워크 전용 (호스트 포트 미개방) | PostgreSQL 컨테이너 (`postgres:5432`) |

> **CI/CD 무인 배포를 위한 Tailscale SSH 적용:** GitHub Actions 호스티드 러너(`ubuntu-24.04-arm`)는 실행마다 동적 공인 IP를 사용하므로 22번 포트를 고정 IP 허용으로 운영할 수 없다. 이를 위해 **Tailscale Ephemeral Auth Key** (`tailscale/github-action`)를 표준으로 채택한다. GitHub Actions가 배포 Job 동안만 임시 노드로 Tailnet에 합류해 OCI VM의 Tailscale 사설 IP로 SSH 배포를 수행하고 종료 시 자동 제거되므로, 공인 22번 포트를 열지 않고도 안전한 무인 배포가 가능하다. *(대안: 배포 전용 WireGuard VPN 또는 배포 직전/직후 OCI NSG 임시 Allowlist 자동 등록·해제)*

> Docker는 호스트 포트 매핑(`ports:`) 시 `ufw` 규칙을 우회하므로, `prod`/`dev` 서버에서는 `caddy`(`80`, `443`) 외에 `api`·`postgres`의 호스트 포트를 열지 않는다. (로컬 개발용 `docker-compose.override.yml`에서만 필요 시 `127.0.0.1:5432:5432` 바인딩)

### 4.3 리버스 프록시 (Caddy 컨테이너) 및 문서 접근 제어

Nginx 대비 Let's Encrypt HTTPS 인증서 자동 발급·갱신이 단순한 **Caddy** 를 Docker 컨테이너(`caddy:2-alpine`)로 운영한다.

```caddyfile
api.wangbijib-restaurant.com {
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        -Server
    }

    handle /api/v1/admin/events {
        reverse_proxy api-prod:3000 {
            flush_interval -1
        }
    }

    handle {
        encode gzip zstd
        reverse_proxy api-prod:3000
    }
}

dev-api.wangbijib-restaurant.com {
    header {
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        -Server
    }

    handle /api/v1/admin/events {
        reverse_proxy api-dev:3000 {
            flush_interval -1
        }
    }

    handle {
        encode gzip zstd
        reverse_proxy api-dev:3000
    }
}
```

- **실시간 SSE 스트리밍 버퍼링 방지:** `/api/v1/admin/events`(`text/event-stream`) 경로는 `encode gzip zstd` 압축 버퍼링 대상에서 제외하고 `reverse_proxy`에 `flush_interval -1`을 설정해 관리자 콘솔 실시간 무효화 이벤트와 하트비트가 지연 없이 즉시 전달되도록 보장한다.
- **신뢰 프록시(`TRUST_PROXY=true`):** Fastify에서 `trustProxy: true`를 활성화해 Caddy가 전달하는 `X-Forwarded-For` 기반 실제 클라이언트 IP를 Rate Limiting 및 감사 로그(`activity_logs.ip`)에 정확히 기록한다.
- **CORS 및 봇 방어:** 허용 Origin은 `https://booking.wangbijib-restaurant.com`·`https://admin.wangbijib-restaurant.com`(개발은 `dev-booking.`·`dev-admin.`)만 명시적으로 허용하며, API 애플리케이션 Rate Limiting과 Cloudflare Turnstile을 조합한다.
- **운영 환경 `/openapi.json` · Swagger 접근 제어:** `dev` 환경(`dev-api.`)에서는 프론트엔드 개발 및 QA 편의를 위해 `/docs`(Swagger UI)와 `/openapi.json`을 개방(필요 시 Basic Auth)하지만, **운영 환경(`api.`)에서는 `/docs` 및 `/openapi.json` 라우트를 기본 비활성화** (애플리케이션 `APP_ENV === 'prod'` 기준 미등록, 필요 시 내부망/관리자 인증 한정)하여 내부 API 구조 노출을 차단한다.

### 4.4 풀 Docker Compose 구성 (`ae-seoul-bike-analytics-api` 컨벤션 준용)

단일 VM 내에서 `caddy`(공용 1대)와 `prod`/`dev` 스택을 분리 운영한다. (`caddy`만 `prod_network`와 `dev_network` 양쪽에 참여하고, 각 API/DB 컨테이너는 자신의 네트워크에만 연결한다.)

| 서비스 | 이미지 / 태그 변수 | 네트워크 | `cpus` (4 OCPU 기준) | `mem_limit` (12GB VM 기준) | 타임존 / 헬스체크 / 비고 |
|---|---|---|---:|---:|---|
| `caddy` | `caddy:2-alpine` | `prod_network`, `dev_network` | `0.5` | `512m` | `TZ: Asia/Seoul`, `80`/`443` 바인딩, `Caddyfile:ro`, `caddy_data` 볼륨 |
| `postgres-prod` | `postgres:16-alpine` | `prod_network` | `1.5` | `4096m` | **`TZ: UTC` 권장**, `pg_isready`, Named Volume(`pg_prod_data`), R2 암호화 일일 백업 |
| `api-prod` | `ghcr.io/dongwon-sehr/wangbijib-rms-api:${API_PROD_TAG}` | `prod_network` | `1.0` | `2048m` | `TZ: Asia/Seoul`, `/health`, `env_file: .env.prod`, PayPal Live · Brevo Real |
| `postgres-dev` | `postgres:16-alpine` | `dev_network` | `0.5` | `1536m` | **`TZ: UTC` 권장**, `pg_isready`, Named Volume(`pg_dev_data`) |
| `api-dev` | `ghcr.io/dongwon-sehr/wangbijib-rms-api:${API_DEV_TAG}` | `dev_network` | `0.5` | `1024m` | `TZ: Asia/Seoul`, `/health`, `env_file: .env.dev`, PayPal Sandbox · Dev-Guard DI |
| `migration` | `api-prod` 동일 이미지 (`profiles: ["migration"]`) | `prod_network` | `0.5` | `1024m` | 초기 1회 Google Sheets → PostgreSQL 과거 데이터 이관 전용 |

- **공통 운영 규칙:**
  - 모든 상시 컨테이너에 `restart: unless-stopped` 적용.
  - **타임존 정책:** PostgreSQL 컨테이너(`postgres-prod`, `postgres-dev`)는 `TIMESTAMPTZ` 일관성과 로그·백업 기준 통일을 위해 **`TZ: UTC`를 권장** 한다. 애플리케이션(`api-prod`, `api-dev`)은 모든 비즈니스 날짜·마감 계산 시 명시적으로 `Asia/Seoul`(KST)을 적용한다.
  - **구조화 로그 및 로테이션:** API는 Fastify 내장 **Pino JSON 구조화 로깅** 을 출력하며 고객 이메일·전화번호·이름·세션 쿠키·관리 토큰 등 **PII 자동 레닥션** 을 적용한다. Docker Compose에는 YAML 앵커(`x-logging: &logging-default`)로 전 컨테이너 로그 로테이션(`json-file`, `max-size: "10m"`, `max-file: "5"`)을 강제해 디스크 고갈을 방지한다.
  - **Webhook 서명 검증:** PayPal Webhook(`POST /webhooks/paypal`) 및 Brevo 바운스 Webhook(`POST /webhooks/brevo`)은 원문 바디 서명 검증과 `webhook_events` 멱등성 테이블을 필수로 통과한다.

### 4.5 백그라운드 배치 스케줄러 (Advisory Lock 리더 락 기반)

별도 워커 컨테이너나 Redis 큐 없이 `api-prod` / `api-dev` 프로세스 내장 스케줄러로 운영하며, 모든 잡은 **PostgreSQL Advisory Lock(`pg_try_advisory_lock`) 리더 락** 을 획득한 단일 인스턴스만 실행한다(상세 구현은 [백엔드 아키텍처 상세설계](./backend-architecture.md#6-백그라운드-배치-스케줄러-아키텍처) 참조).

| 배치 잡 | 실행 주기 | 처리 내용 |
|---|---|---|
| **15분 결제 TTL 만료 정리** | 매 1분 | ① 신규 예약: `reservations`의 `status = 'PENDING_PAYMENT' AND pending_expires_at <= NOW()` → `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`<br>② 증원 추가 가승인: `reservation_payments`의 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()` → `status = 'EXPIRED'` (기존 확정 예약 유지) |
| **만료 세션·멱등성 키 정리** | 매일 `03:00 KST` | 만료/철회 후 30일 경과한 `admin_sessions` 및 만료된 `idempotency_keys` 삭제 |
| **1년 경과 PII 마스킹** | 매일 `03:30 KST` | `reserved_date < today_kst - 1년 AND anonymized_at IS NULL` 예약(이관 과거 데이터 포함) + `email_logs`·`activity_logs`(`changes_json`) JSONB PII 비식별화 |
| **방문일 +3일 보증금 자동 릴리즈 (`auto-void-visited-deposits`)** | 매일 `04:00 KST` | `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= today_kst - 3일` 예약의 모든 활성 `AUTHORIZED` 결제 건을 정상 방문으로 판단해 자동 PayPal `Void`(수수료 `$0`) 실행 + `activity_logs`(`actor_type = 'SYSTEM'`, `action = 'DEPOSIT_AUTO_VOID'`) 기록. PayPal 호출 실패 시 본사 텔레그램 경고 발송 후 다음 주기에 재시도 |
| **PayPal 29일 만료 D-3 알림** | 매일 `09:00 KST` | `status = 'AUTHORIZED'`이고 `expires_at <= NOW() + 3일`인 미정산 가승인 건을 본사·지점 텔레그램 채널(`dev`는 `TELEGRAM_CHAT_ID_TEST`)로 경고 발송 + `telegram_logs` 기록 |

### 4.6 환경변수 관리 및 `dev` 오발송 차단 가드레일

Git에는 `.env.example`만 추적하고, OCI VM의 `.env.prod` / `.env.dev`(`chmod 600`)에 시크릿을 완전 분리 보관한다.

#### `dev` / `local` 오발송 차단 가드레일

- **텔레그램:** `APP_ENV=dev` 또는 `local`에서는 `DevGuardTelegramAdapter`가 모든 지점·본사 Chat ID를 무시하고 **`TELEGRAM_CHAT_ID_TEST`로 강제 리다이렉트** 한다(미설정 시 Dry-Run 로그만 출력, 운영 채널 발송 원천 차단).
- **이메일(Brevo):** `dev`/`local`에서는 `DevGuardEmailAdapter`가 `EMAIL_DRY_RUN=true`이거나 수신자가 `EMAIL_ALLOWLIST` / `EMAIL_WHITELIST_DOMAINS`에 없는 경우 실제 발송하지 않고 Dry-Run 처리한다.
- **PayPal:** `APP_ENV !== 'prod'`에서 `PAYPAL_ENV=live`가 감지되면 서버 부팅 시 즉시 Fail-Fast 종료한다.

#### 운영·배포 필수 환경변수 (`.env.example` 템플릿 동기화 기준)

| 변수명 | 적용 위치 | 설명 |
|---|---|---|
| `APP_SECRET` | `.env.prod` / `.env.dev` / `.env.local` | OAuth `state` 서명·쿠키 보호용 고엔트로피 시크릿 (32바이트 이상) |
| `TRUST_PROXY` | `.env.prod` / `.env.dev` | `true` 설정 (Caddy 리버스 프록시 뒤 실제 클라이언트 IP 판별, 로컬은 `false`) |
| `LOG_LEVEL` | `.env.prod` / `.env.dev` / `.env.local` | Pino 로그 레벨 (`prod`: `info`, `dev`/`local`: `debug`) |
| `API_PROD_TAG` / `API_DEV_TAG` | 호스트 Compose `.env` | 배포 이미지 태그 고정 및 즉시 롤백용 (`<sha>`, `dev-<sha>`) |
| `EMAIL_DRY_RUN` / `EMAIL_ALLOWLIST` / `EMAIL_WHITELIST_DOMAINS` | `.env.dev` / `.env.local` | 비운영 환경 Brevo 오발송 차단 화이트리스트·Dry-Run 제어 |
| `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | 호스트 백업 스크립트(`.env.backup`, `chmod 600`) | Cloudflare R2 일일 암호화 백업 업로드 자격증명 |
| `BACKUP_AGE_PUBLIC_KEY` | 호스트 백업 스크립트 | `pg_dump` 및 DR 설정 아카이브 암호화용 `age` 공개키(복호화 비밀키는 오프라인 안전 보관) |
| `LEGACY_SPREADSHEET_ID` / `GOOGLE_SERVICE_ACCOUNT_JSON_PATH` | 1회성 이관 컨테이너 | Google Sheets → PostgreSQL 과거 데이터 1회 이관 시 사용 |

---

## 5. PostgreSQL 운영 및 암호화 백업 · DR

### 5.1 기본 설정

- `postgres:16-alpine` 컨테이너(`postgres-prod` / `postgres-dev`) + 영속 Named Volume(`pg_prod_data` / `pg_dev_data`)으로 운영하며, 호스트 포트를 열지 않고 각 전용 네트워크(`prod_network` / `dev_network`) 내부 통신만 허용한다.
- 애플리케이션 전용 DB 계정 사용(슈퍼유저 분리), 컨테이너 `TZ: UTC` 권장, `TIMESTAMPTZ`(UTC) 저장 및 `Asia/Seoul`(KST) 비즈니스 기준 유지.

### 5.2 암호화 자동 백업 및 재해 복구(DR)

단일 VM 장애 또는 스토리지 유출 시에도 데이터 유실과 개인정보 노출을 막기 위해 운영 DB와 핵심 설정을 **암호화하여 Cloudflare R2** 로 일일 백업한다.

- **백업 주기:** 매일 새벽 `04:00 KST` (호스트 `systemd timer` 또는 `cron`)
- **DB 백업 및 암호화 방식:**
  1. `docker compose exec -T postgres-prod pg_dump -U $DB_USERNAME -d $DB_DATABASE --format=custom`으로 덤프 생성
  2. **`age` 공개키 암호화** (`age -r "$BACKUP_AGE_PUBLIC_KEY"`, 대안 `gpg`) 적용 → 암호문(`.dump.age`)을 `rclone` / AWS CLI(S3 호환)로 Cloudflare R2 업로드
  3. 로컬 임시 파일 즉시 삭제 (`shred` / `rm -f`)
- **DR 설정 백업 대상:** DB 덤프 외에 VM 재구축 시 즉시 복구할 수 있도록 **`.env.prod`(암호화), `Caddyfile`, `docker-compose.yml`** 변경 시점 스냅샷을 동일하게 `age` 암호화해 R2 `dr-config/` 경로에 버전 보관한다.
- **보관 정책:** Cloudflare R2 Lifecycle Rule로 최근 **30일** 보관 후 자동 삭제.
- **백업 실패 텔레그램 즉시 알림:** 백업 스크립트(`set -euo pipefail` + `trap` 에러 핸들러)에서 `pg_dump`, 암호화, R2 업로드 중 어느 단계라도 실패하면 **텔레그램 봇 API로 운영 알림 채널(`TELEGRAM_CHAT_ID_HQ` 또는 운영 모니터링 채널)에 실패 원인과 시각을 즉시 발송** 한다.
- **복구 검증:** 분기 1회(최초 오픈 전 1회 필수) 임시 PostgreSQL 컨테이너에 R2 암호화 덤프를 복호화·복원(`pg_restore`)해 무결성과 RTO를 검증한다.

---

## 6. 트랜잭션 이메일 및 결제 연동

### 6.1 트랜잭션 이메일 발송 (Brevo)

- **사용 서비스:** **Brevo** (일 300통 무료 티어, SPF/DKIM/DMARC 인증 및 바운스 Webhook 지원)
- **교체 가능성:** 백엔드에 `EmailProviderPort` 인터페이스를 추상화해 향후 발송량 증가나 정책 변경 시 **AWS SES / Resend** 등으로 비즈니스 로직 수정 없이 교체 가능하다.
- **제외 대안:**
  - 기존 매장 Gmail(`wangbijib@gmail.com`) 직접 발송: 일 500통 한도, 스팸 오탐 시 업무 계정 정지 리스크, `@gmail.com` 발신 노출
  - 자체 메일 서버(Postfix 등): OCI 기본 25번 포트 차단 및 신규 IP 평판 부족으로 스팸함 직행
- **발신 / 회신 분리:**
  - `From`: `Wangbijib Reservation <noreply@wangbijib-restaurant.com>` (Brevo API 발송)
  - `Reply-To`: `wangbijib@gmail.com` (고객 회신은 기존 매장 메일함으로 수신)
- **검증 절차:** 실제 배포 전 Gmail, iCloud, Outlook 계정으로 테스트 메일을 발송해 SPF/DKIM/DMARC 통과 및 받은편지함 정상 수신 여부를 확인한다.

### 6.2 결제 연동 (PayPal Business) 및 PG 추상화

- **1순위 연동:** PayPal Business REST API + JS SDK(`Debit or Credit Card` 인라인 카드 폼, `intent: "AUTHORIZE"`) — 게스트 Visa/Master 카드결제 지원(`PayPal Account Optional` 활성화 필수, 사업자 KYC 완료 필요).
- **정책 연계:** Authorization 홀드는 최대 29일 유지되며, 한국 PayPal Business 계정은 USD·해외 발급 카드 전용으로 동작한다. 본 서비스는 외국인 타겟(국내 고객은 캐치테이블·네이버예약 별도 운영)이며 전 인원 최대 예약 가능 기간을 **21일(3주)** 로 제한하므로 장기 재승인 및 국내 카드 분기가 불필요하다.
- **본사 계정 통합 매입 및 지점 정산:** 노쇼 확정(100%), 고객 늦은 취소 자동 매입(D-2 50% / D-1·당일 100%), 관리자 취소 선택 매입(`CAPTURE_50`/`CAPTURE_100`)으로 발생하는 모든 `Capture` 금액은 **본사 PayPal 비즈니스 계정으로 매입(입금)** 되며, PayPal `Capture` 응답의 `seller_receivable_breakdown`에서 추출한 `paypal_fee`와 `net_amount`를 DB에 저장해 본사가 각 지점에 **PayPal 결제 수수료를 제외한 순수령액(`net_amount`) 기준으로 정산** 한다(수수료는 지점 부담).
- **확장성:** 백엔드에 `PaymentProviderPort` 인터페이스를 추상화해 향후 한국 해외PG(Eximbay / PortOne 등) 기반 WeChat Pay·Alipay·Line Pay·카드 빌링키로 확장·교체 가능하도록 설계한다.

### 6.3 3-Repo 계약 관리 (OpenAPI 3.1)

- `wangbijib-rms-api`에서 Fastify + Zod(`fastify-type-provider-zod`, `@fastify/swagger`)로 OpenAPI 3.1 스펙(`openapi.json`)을 자동 생성해 단일 계약 기준(SSOT)으로 삼고, PR CI에서 스펙 drift를 검증한다.
- `wangbijib-rms-booking`과 `wangbijib-rms-console`은 `openapi-typescript`로 타입을 동기화한다.

---

## 7. CI/CD 파이프라인 및 모니터링

### 7.1 브랜치 전략 및 자동 배포 (`dev` / `main`)

3개 Repository 모두 **`feature/*` → `dev` → `main`** 브랜치 흐름과 GitHub Actions / Cloudflare Pages 자동 배포를 사용한다.

| 단계 / 이벤트 | `wangbijib-rms-api` (GitHub Actions · `ubuntu-24.04-arm`) | `wangbijib-rms-booking` / `wangbijib-rms-console` |
|---|---|---|
| **PR 생성 / 업데이트** | `lint` → `typecheck` → `Vitest(Unit + Testcontainers Integration)` → OpenAPI drift 검증(`pnpm openapi:check`) → Docker 빌드 검증 | GitHub Actions(`lint` → `typecheck` → `build`) + Cloudflare Pages PR Preview URL 자동 생성 |
| **`dev` 브랜치 머지** | 테스트 통과 후 `linux/arm64` 이미지 빌드 → GHCR 푸시(`:dev-<sha>`, `:dev`) → **Tailscale Ephemeral Auth Key** 로 사설망 합류 → OCI VM SSH 접속 → `docker compose pull api-dev` → DB 마이그레이션(`docker compose run --rm api-dev pnpm db:migrate`) → `API_DEV_TAG=dev-<sha> docker compose up -d api-dev` → `https://dev-api.wangbijib-restaurant.com/health` 검증 | Cloudflare Pages `dev` 브랜치 자동 빌드 및 `dev-booking.` / `dev-admin.` 배포 |
| **`main` 브랜치 머지** | 테스트 통과 후 `linux/arm64` 이미지 빌드 → GHCR 푸시(`:<sha>`, `:latest`) → **Tailscale Ephemeral Auth Key** 로 사설망 합류 → OCI VM SSH 접속 → `docker compose pull api-prod` → DB 마이그레이션(`docker compose run --rm api-prod pnpm db:migrate`) → `API_PROD_TAG=<sha> docker compose up -d api-prod` → `https://api.wangbijib-restaurant.com/health` 검증 | Cloudflare Pages `main` 브랜치 자동 빌드 및 `booking.` / `admin.` 배포 |

- **Expand-Contract 무중단 DB 마이그레이션 규율:**
  - `drizzle-kit` 마이그레이션은 기존 실행 중인 API 컨테이너가 즉시 깨지지 않도록 **Expand(신규 컬럼·테이블 추가, nullable 허용, `CREATE INDEX CONCURRENTLY`)** 단계를 먼저 배포한다.
  - 구버전 컨테이너 교체 완료 및 안정화 확인 후 후속 배포에서 **Contract(구 컬럼 제거, `NOT NULL` 제약 강화)** 를 수행한다. 이로써 배포 실패 시 이전 이미지 태그로 즉시 롤백해도 스키마 호환성이 유지된다.
- **롤백 정책 (`wangbijib-rms-api`):** 배포 전 현재 실행 중인 이미지 태그를 기록하고, `/health` 검증 실패 시 `API_PROD_TAG=<이전 태그> docker compose up -d api-prod`로 즉시 롤백한다. (`api-dev`와 `api-prod`는 독립 컨테이너이므로 상호 영향 없이 개별 배포·롤백 가능)
- **ARM 네이티브 빌드:** Public 레포지토리이므로 GitHub Actions 무료 `ubuntu-24.04-arm` 러너를 사용해 QEMU 에뮬레이션 없이 `linux/arm64` 이미지를 빠르게 빌드한다.
- **시크릿 및 배포 권한 분리:** GitHub Environments(`dev`, `prod`)에서 배포 대상 서비스(`api-dev` vs `api-prod`)·환경파일(`.env.dev` vs `.env.prod`)·Tailscale 태그 및 SSH 배포 키를 분리해 `dev` 워크플로우가 `prod` 컨테이너나 환경설정을 건드리지 않도록 제한한다.

### 7.2 모니터링 및 알림

- **헬스체크 엔드포인트:** `GET https://api.wangbijib-restaurant.com/health` (API 프로세스 + PostgreSQL 연결 확인)
- **외부 업타임 체크:** UptimeRobot 등 무료 모니터링으로 5분 간격 `/health` 점검 및 장애 시 이메일/텔레그램 알림
- **서버 자원 및 백업 점검:** 호스트 스크립트로 디스크 사용률(80% 이상 경고), 컨테이너 비정상 재시작, 일일 R2 암호화 백업 실패 시 텔레그램 즉시 알림 발송
- **구조화 로그 점검:** Pino JSON 로그(PII 레닥션 적용)를 `docker compose logs`로 조회하며 `requestId` 기준으로 요청·결제·Webhook·배치 흐름을 추적한다.

---

## 8. 구축 전 체크리스트

- [x] Squarespace Domains 기존 DNS 레코드 현황 확인 (`Squarespace Defaults`만 존재, MX/SPF 없음)
- [x] 트랜잭션 이메일 서비스 선정 ( **Brevo**, `EmailProviderPort` 추상화)
- [x] 고객 회신(`Reply-To`)용 매장 Gmail 주소 지정 (`wangbijib@gmail.com`)
- [ ] Oracle Cloud `ap-tokyo-1` 리전 Always Free VM 생성 및 Reserved IP 확보
- [ ] OCI VM Tailscale 설치 및 GitHub Actions용 Tailscale Ephemeral Auth Key 발급 (공인 22번 포트 차단)
- [ ] Cloudflare R2 버킷 생성, 30일 Lifecycle Rule 설정 및 `age` 암호화 키 발급(비밀키 오프라인 보관)
- [ ] PayPal Business 계정 KYC 완료, `PayPal Account Optional` 활성화 및 Webhook URL(`https://api.wangbijib-restaurant.com/webhooks/paypal`) 등록
- [ ] Brevo 도메인 SPF/DKIM/DMARC DNS 등록 및 바운스 Webhook URL(`https://api.wangbijib-restaurant.com/webhooks/brevo`) 등록
- [ ] `admin.wangbijib-restaurant.com` 추가 보호 필요 여부 검토 (기본 로그인 외 IP 제한 또는 Cloudflare Access 적용 여부)
