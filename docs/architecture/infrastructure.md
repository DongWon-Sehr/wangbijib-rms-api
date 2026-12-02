# Wangbijib RMS — 인프라 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 인프라 상세설계  
**버전:** Draft 0.19  
**최근작성일:** 2026.12.02 17:32:30  
**상위 문서:** [README.md](../../README.md)

---

## 1. 인프라 구성 개요

기존 Squarespace 홈페이지(`https://www.wangbijib-restaurant.com/`)와 Squarespace Domains DNS를 그대로 유지하면서, 신규 예약 시스템은 **프론트엔드(Cloudflare Pages `main`/`dev`) + 백엔드/DB(단일 Oracle Cloud Always Free VM 내 Docker Compose `prod`/`dev` 컨테이너·DB·네트워크 분리)** 구조로 구축한다.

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
            ApiP["api-prod (:3000)"]
            PGP[("postgres-prod (:5432)")]
        end
        subgraph DEV_NET["dev_network"]
            ApiD["api-dev (:3000)"]
            PGD[("postgres-dev (:5432)")]
        end
    end

    ExtEmail["트랜잭션 이메일 API (Brevo / Resend)"]
    PayPalLive["PayPal Live API / Webhook"]
    PayPalSand["PayPal Sandbox API"]
    R2[("Cloudflare R2 (Prod 일일 백업)")]

    D_Prod --> ProdWeb
    D_Prod --> Caddy
    D_Dev --> DevWeb
    D_Dev --> Caddy

    ProdWeb -->|"HTTPS API"| Caddy
    ProdWeb -.->|"JS SDK"| PayPalLive
    Caddy -->|"api."| ApiP --> PGP
    ApiP --> ExtEmail
    ApiP --> PayPalLive
    PayPalLive -.->|"Webhook"| Caddy
    PGP -.->|"일일 pg_dump"| R2

    DevWeb -->|"HTTPS API"| Caddy
    DevWeb -.->|"JS SDK"| PayPalSand
    Caddy -->|"dev-api."| ApiD --> PGD
    ApiD --> PayPalSand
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
| `@` | `TXT` | 이메일 서비스 제공 SPF 값 | 발신 도메인 인증 (기존 SPF 없음, 바로 등록 가능) |
| `<selector>._domainkey` | `TXT` / `CNAME` | 이메일 서비스 제공 DKIM 값 | 이메일 위변조 방지 |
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
| 주요 환경변수 (Prod / Dev 분리) | `VITE_API_BASE_URL` (`api.` / `dev-api.`), `VITE_PAYPAL_CLIENT_ID` (Live / Sandbox), `VITE_TURNSTILE_SITE_KEY`, `VITE_OFFICIAL_SITE_URL` | `VITE_API_BASE_URL` (`api.` / `dev-api.`), `VITE_GOOGLE_CLIENT_ID`, `VITE_KAKAO_CLIENT_ID` |
| 배포 트리거 | `main` → Prod 자동 배포, `dev` → Dev 자동 배포 (PR Preview 활성화) | `main` → Prod 자동 배포, `dev` → Dev 자동 배포 (PR Preview 활성화) |

- SPA 라우팅(`/r/:token` 등) 지원을 위해 빌드 출력에 `_redirects` (`/* /index.html 200`)를 포함한다.

---

## 4. 백엔드 및 DB 서버 (Oracle Cloud Infrastructure)

### 4.1 서버 스펙 및 환경 분리 (단일 OCI VM 내 컨테이너 격리)

순수 Free Tier 과금 `0원`을 100% 보장하고 유휴 VM 회수 및 운영 복잡도를 없애기 위해 **OCI Always Free VM 1대**에 Docker Compose로 `prod`와 `dev` 스택(컨테이너·DB·볼륨·네트워크)을 완전 분리한다.

- **인스턴스:** `VM.Standard.A1.Flex` — **2~4 OCPU / 12~24GB RAM / 100~150GB Block Volume** (Always Free 한도 내)
- **OS / 리전:** Ubuntu 24.04 LTS / `ap-tokyo-1` (도쿄)
- **공인 IP:** OCI **Reserved Public IP 1개** (`api.`와 `dev-api.` 모두 동일 IP로 연결하고 Caddy vhost로 분기)
- **격리 원칙:** `prod_network`와 `dev_network`를 분리해 `api-dev` 컨테이너가 `postgres-prod`에 접근할 수 없도록 원천 차단하고, 각 컨테이너에 `mem_limit`을 지정해 `dev` 장애가 `prod` 리소스를 잠식하지 않도록 보호한다.

### 4.2 네트워크 및 방화벽 정책

OCI Security List(또는 NSG)와 서버 내부 `ufw` 양쪽에서 최소 포트만 개방한다.

| 포트 | 프로토콜 | 허용 대상 | 용도 |
|---|---|---|---|
| `80` | TCP | `0.0.0.0/0` | HTTP → HTTPS 리다이렉트 및 ACME 인증 (`caddy` 컨테이너 바인딩) |
| `443` | TCP | `0.0.0.0/0` | HTTPS (`api.` / `dev-api.`, `caddy` 컨테이너 바인딩) |
| `22` | TCP | 관리자 고정 IP (또는 Tailscale/VPN) | SSH 접속 (패스워드 로그인 비활성화, 키 인증만 허용) |
| `3000` | TCP | Docker 내부 네트워크 전용 (호스트 포트 미개방) | Node.js API 컨테이너 (`api:3000`) |
| `5432` | TCP | Docker 내부 네트워크 전용 (호스트 포트 미개방) | PostgreSQL 컨테이너 (`postgres:5432`) |

> Docker는 호스트 포트 매핑(`ports:`) 시 `ufw` 규칙을 우회하므로, `prod`/`dev` 서버에서는 `caddy`(`80`, `443`) 외에 `api`·`postgres`의 호스트 포트를 열지 않는다. (로컬 개발용 `docker-compose.override.yml`에서만 필요 시 `127.0.0.1:5432:5432` 바인딩)

### 4.3 리버스 프록시 (Caddy 컨테이너)

Nginx 대비 Let's Encrypt HTTPS 인증서 자동 발급·갱신이 단순한 **Caddy**를 Docker 컨테이너(`caddy:2-alpine`)로 운영한다.

```caddyfile
api.wangbijib-restaurant.com {
    encode gzip zstd
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        -Server
    }
    reverse_proxy api-prod:3000
}

dev-api.wangbijib-restaurant.com {
    encode gzip zstd
    header {
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        -Server
    }
    reverse_proxy api-dev:3000
}
```

- CORS 허용 Origin은 Node.js API에서 `https://booking.wangbijib-restaurant.com`·`https://admin.wangbijib-restaurant.com`(개발은 `dev-booking.`·`dev-admin.`)만 명시적으로 허용한다.
- Rate Limiting은 API 애플리케이션 레벨(IP/엔드포인트별 제한)과 Cloudflare Turnstile(예약 생성·관리 링크 재발송 폼)을 조합한다.

### 4.4 풀 Docker Compose 구성 (`ae-seoul-bike-analytics-api` 컨벤션 준용)

단일 VM 내에서 `caddy`(공용 1대)와 `prod`/`dev` 스택을 분리 운영한다. (`caddy`만 `prod_network`와 `dev_network` 양쪽에 참여하고, 각 API/DB 컨테이너는 자신의 네트워크에만 연결한다.)

| 서비스 | 이미지 / 빌드 | 네트워크 | `mem_limit` (12GB VM 기준) | 헬스체크 / 비고 |
|---|---|---|---|---|
| `caddy` | `caddy:2-alpine` | `prod_network`, `dev_network` | `512m` | `80`/`443` 바인딩, `Caddyfile:ro`, `caddy_data` 볼륨 |
| `postgres-prod` | `postgres:16-alpine` | `prod_network` | `4096m` | `pg_isready`, Named Volume(`pg_prod_data`), R2 일일 백업 |
| `api-prod` | `ghcr.io/dongwon-sehr/wangbijib-rms-api:<prod-tag>` | `prod_network` | `2048m` | `/health`, `env_file: .env.prod`, PayPal Live |
| `postgres-dev` | `postgres:16-alpine` | `dev_network` | `1536m` | `pg_isready`, Named Volume(`pg_dev_data`) |
| `api-dev` | `ghcr.io/dongwon-sehr/wangbijib-rms-api:<dev-tag>` | `dev_network` | `1024m` | `/health`, `env_file: .env.dev`, PayPal Sandbox |
| `migration` | `api-prod` 동일 이미지 (`profiles: ["migration"]`) | `prod_network` | `1024m` | 초기 1회 Google Sheets → PostgreSQL 이관 전용 |

- **공통 운영 규칙:**
  - 모든 상시 컨테이너에 `restart: unless-stopped`, `TZ: Asia/Seoul` 적용.
  - YAML 앵커(`x-logging: &logging-default`)로 전 컨테이너 로그 로테이션(`json-file`, `max-size: "10m"`, `max-file: "5"`)을 강제해 디스크 고갈 방지.
  - 환경변수는 Git에 `.env.example`만 추적하고, VM 내 `.env.prod` / `.env.dev`(`chmod 600`)에 DB·이메일·OAuth(`GOOGLE_*`, `KAKAO_*`, `BOOTSTRAP_ADMIN_EMAIL`)·PayPal(`PAYPAL_*`)·Telegram(`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID_HQ`) 시크릿을 완전 분리 보관.
  - PayPal Webhook 엔드포인트(`POST https://api.wangbijib-restaurant.com/webhooks/paypal`)는 PayPal 서명 검증을 필수로 수행한다.

---

## 5. PostgreSQL 운영 및 백업

### 5.1 기본 설정

- `postgres:16-alpine` 컨테이너(`postgres-prod` / `postgres-dev`) + 영속 Named Volume(`pg_prod_data` / `pg_dev_data`)으로 운영하며, 호스트 포트를 열지 않고 각 전용 네트워크(`prod_network` / `dev_network`) 내부 통신만 허용한다.
- 애플리케이션 전용 DB 계정 사용(슈퍼유저 분리) 및 `TIMESTAMPTZ`(UTC) 저장 / `Asia/Seoul (KST)` 비즈니스 기준 유지.

### 5.2 자동 백업 및 복구 (`postgres-prod`)

단일 VM 장애 시 데이터 유실을 막기 위해 운영 DB(`postgres-prod`)의 일일 백업을 외부 오브젝트 스토리지(Cloudflare R2 무료 티어 등)로 전송한다.

- **백업 주기:** 매일 새벽 `04:00 KST` (호스트 `cron` 또는 `systemd timer`)
- **백업 방식:** `docker compose exec -T postgres-prod pg_dump -U $DB_USERNAME -d $DB_DATABASE --format=custom` → 압축 → 외부 스토리지 업로드 (`rclone` / `s3` CLI)
- **보관 정책:** 최근 30일 보관 후 자동 삭제 (Lifecycle Rule)
- **복구 검증:** 분기 1회(최초 전환 전 1회 필수) 임시 컨테이너 DB에 덤프를 복원해 무결성 확인

---

## 6. 트랜잭션 이메일 및 결제 연동

### 6.1 트랜잭션 이메일 발송

- **초기 서비스:** Brevo(일 300통 무료) 또는 Resend(월 3,000통 / 일 100통 무료) 중 택1
- **확장 대안:** 발송량 증가 시 AWS SES로 전환 (백엔드 발송 계층 추상화로 코드 변경 최소화)
- **제외 대안:**
  - 기존 매장 Gmail(`wangbijib@gmail.com`) 직접 발송: 일 500통 한도, 스팸 오탐 시 업무 계정 정지 리스크, `@gmail.com` 발신 노출
  - 자체 메일 서버(Postfix 등): OCI 기본 25번 포트 차단 및 신규 IP 평판 부족으로 스팸함 직행
- **발신 / 회신 분리:**
  - `From`: `Wangbijib Reservation <noreply@wangbijib-restaurant.com>` (트랜잭션 이메일 API 발송)
  - `Reply-To`: `wangbijib@gmail.com` (고객 회신은 기존 매장 메일함으로 수신)
- **검증 절차:** 실제 배포 전 Gmail, iCloud, Outlook 계정으로 테스트 메일을 발송해 SPF/DKIM/DMARC 통과 및 받은편지함 정상 수신 여부를 확인한다.

### 6.2 결제 연동 (PayPal Business) 및 PG 추상화

- **1순위 연동:** PayPal Business REST API + JS SDK(`Debit or Credit Card` 인라인 카드 폼, `intent: "AUTHORIZE"`) — 게스트 Visa/Master 카드결제 지원(`PayPal Account Optional` 활성화 필수, 사업자 KYC 완료 필요).
- **정책 연계:** Authorization 홀드는 최대 29일 유지되며, 한국 PayPal Business 계정은 USD·해외 발급 카드 전용으로 동작한다. 본 서비스는 외국인 타겟(국내 고객은 캐치테이블·네이버예약 별도 운영)이며 최대 예약 가능 기간을 **21일(3주)**로 제한하므로 장기 재승인 및 국내 카드 분기가 불필요하다.
- **확장성:** 백엔드에 `PaymentProvider` 인터페이스를 추상화해 향후 한국 해외PG(Eximbay / PortOne 등) 기반 WeChat Pay·Alipay·Line Pay·카드 빌링키로 확장·교체 가능하도록 설계한다.

### 6.3 3-Repo 계약 관리 (OpenAPI 3.1)

- `wangbijib-rms-api`에서 OpenAPI 3.1 스펙(`/openapi.json`)을 자동 생성해 단일 계약 기준(SSOT)으로 삼고, `wangbijib-rms-booking`과 `wangbijib-rms-console`은 `openapi-typescript`로 타입을 동기화한다.

---

## 7. CI/CD 파이프라인 및 모니터링

### 7.1 브랜치 전략 및 자동 배포 (`dev` / `main`)

3개 Repository 모두 **`feature/*` → `dev` → `main`** 브랜치 흐름과 GitHub Actions / Cloudflare Pages 자동 배포를 사용한다.

| 단계 / 이벤트 | `wangbijib-rms-api` (GitHub Actions · `ubuntu-24.04-arm`) | `wangbijib-rms-booking` / `wangbijib-rms-console` |
|---|---|---|
| **PR 생성 / 업데이트** | `lint` → `typecheck` → `unit/integration test` → OpenAPI 스펙 검증 → Docker 빌드 검증 | GitHub Actions(`lint` → `typecheck` → `build`) + Cloudflare Pages PR Preview URL 자동 생성 |
| **`dev` 브랜치 머지** | 테스트 통과 후 `linux/arm64` 이미지 빌드 → GHCR 푸시(`:dev-<sha>`, `:dev`) → OCI VM SSH 접속 → `docker compose pull api-dev` → DB 마이그레이션(`docker compose run --rm api-dev pnpm db:migrate`) → `docker compose up -d api-dev` → `https://dev-api.wangbijib-restaurant.com/health` 검증 | Cloudflare Pages `dev` 브랜치 자동 빌드 및 `dev-booking.` / `dev-admin.` 배포 |
| **`main` 브랜치 머지** | 테스트 통과 후 `linux/arm64` 이미지 빌드 → GHCR 푸시(`:<sha>`, `:latest`) → OCI VM SSH 접속 → `docker compose pull api-prod` → DB 마이그레이션(`docker compose run --rm api-prod pnpm db:migrate`) → `docker compose up -d api-prod` → `https://api.wangbijib-restaurant.com/health` 검증 | Cloudflare Pages `main` 브랜치 자동 빌드 및 `booking.` / `admin.` 배포 |

- **롤백 정책 (`wangbijib-rms-api`):** 배포 전 현재 실행 중인 이미지 태그를 기록하고, `/health` 검증 실패 시 `API_PROD_TAG=<이전 태그> docker compose up -d api-prod`로 즉시 롤백한다. (`api-dev`와 `api-prod`는 독립 컨테이너이므로 상호 영향 없이 개별 배포·롤백 가능)
- **ARM 네이티브 빌드:** Public 레포지토리이므로 GitHub Actions 무료 `ubuntu-24.04-arm` 러너를 사용해 QEMU 에뮬레이션 없이 `linux/arm64` 이미지를 빠르게 빌드한다.
- **시크릿 및 배포 권한 분리:** GitHub Environments(`dev`, `prod`)에서 배포 대상 서비스(`api-dev` vs `api-prod`)·환경파일(`.env.dev` vs `.env.prod`)·SSH 배포 키를 분리해 `dev` 워크플로우가 `prod` 컨테이너나 환경설정을 건드리지 않도록 제한한다.
- **OpenAPI 계약 검증:** API PR에서 스펙 변경 시 `openapi.json` 스냅샷 diff를 검토하고, 프론트엔드 레포는 `pnpm generate:api`로 타입을 갱신한다.

### 7.2 모니터링 및 알림

- **헬스체크 엔드포인트:** `GET https://api.wangbijib-restaurant.com/health` (API 프로세스 + PostgreSQL 연결 확인)
- **외부 업타임 체크:** UptimeRobot 등 무료 모니터링으로 5분 간격 `/health` 점검 및 장애 시 이메일/메신저 알림
- **서버 자원 점검:** 디스크 사용률(80% 이상 경고) 및 백업 실패 알림 설정

---

## 8. 구축 전 확정 체크리스트

- [x] Squarespace Domains 기존 DNS 레코드 현황 확인 (`Squarespace Defaults`만 존재, MX/SPF 없음)
- [ ] Oracle Cloud `ap-tokyo-1` 리전 Always Free VM 생성 및 Reserved IP 확보
- [ ] 초기 트랜잭션 이메일 서비스 확정 (Brevo vs Resend)
- [ ] 백업용 외부 오브젝트 스토리지 확정 (Cloudflare R2 등)
- [x] 고객 회신(`Reply-To`)용 기존 매장 Gmail 주소 확정 (`wangbijib@gmail.com`)
- [ ] PayPal Business 계정 KYC 완료, `PayPal Account Optional` 활성화 및 Webhook URL(`https://api.wangbijib-restaurant.com/webhooks/paypal`) 등록
- [ ] `admin.wangbijib-restaurant.com` 추가 보호 필요 여부 검토 (기본 로그인 외 IP 제한 또는 Cloudflare Access 적용 여부)
