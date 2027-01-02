# Wangbijib RMS — 인프라 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 인프라 상세설계  
**문서버전:** Draft 0.76
**최근작성일:** 2027.01.02 12:49:36
**상위 문서:** [README.md](../../README.md)  
**관련 문서:** [백엔드 아키텍처 상세설계](./backend-architecture.md) · [데이터 모델 상세설계](./data-model.md) · [예약·슬롯 정책](../policies/reservation-and-slot-policy.md) · [결제·예약금 정책](../policies/payment-and-deposit-policy.md) · [알림·템플릿 정책](../policies/notification-and-template-policy.md) · [보안·RBAC·개인정보 정책](../policies/security-rbac-and-privacy-policy.md)

---

## 1. 인프라 구성 개요

기존 Squarespace 홈페이지(`https://www.wangbijib-restaurant.com/`)와 Squarespace Domains DNS를 그대로 유지하면서, 신규 예약 시스템은 **프론트엔드(Cloudflare Pages `main`/`dev`) + 백엔드/DB(Oracle Cloud A1 VM 2대 — PAYG 계정, Always Free 한도 내, `prod` VM과 `dev` VM을 인스턴스 단위로 분리, 각 VM에서 Docker Compose로 Caddy·API·PostgreSQL 운영)** 구조로 구축한다.

백엔드 API는 **Node.js + TypeScript + Fastify + Zod + Drizzle ORM** 기반으로 구축하며, 트랜잭션 이메일은 **Brevo** 를 사용한다(`EmailProviderPort` 추상화로 향후 교체 가능).

```mermaid
flowchart LR
    subgraph DNS["Squarespace Domains DNS (wangbijib-restaurant.com)"]
        D_Root["www / @ (기존 유지)"]
        D_Prod["booking. / admin. / api."]
        D_Dev["dev-booking. / dev-admin. / dev-api."]
        D_Mail["Brevo 인증 (brevo-code / SPF / DKIM / DMARC)"]
    end

    subgraph CF["Cloudflare Pages"]
        ProdWeb["Prod: booking / console (main)"]
        DevWeb["Dev: dev-booking / dev-console (dev)"]
    end

    subgraph OCI_PROD["OCI prod VM (1 OCPU / 6GB · Reserved IP)"]
        Caddy["Caddy (api.)"]
        ApiP["api-prod (:3000 · Fastify/Drizzle)"]
        PGP[("postgres-prod (:5432 · TZ=UTC)")]
    end

    subgraph OCI_DEV["OCI dev VM (1 OCPU / 6GB · Reserved IP)"]
        CaddyD["Caddy (dev-api.)"]
        ApiD["api-dev (:3000 · Dev-Guard DI)"]
        PGD[("postgres-dev (:5432 · TZ=UTC)")]
    end

    ExtEmail["Brevo API"]
    Telegram["Telegram Bot API (HQ·지점 / Dev는 TEST)"]
    PayPalLive["PayPal Live API / Webhook"]
    PayPalSand["PayPal Sandbox API"]
    R2[("Cloudflare R2 (age 암호화 일일 백업)")]
    DataGoKr["공공데이터포털 특일정보 API (공휴일)"]

    D_Prod --> ProdWeb
    D_Prod --> Caddy
    D_Dev --> DevWeb
    D_Dev --> CaddyD

    ProdWeb -->|"HTTPS API"| Caddy
    ProdWeb -.->|"JS SDK"| PayPalLive
    Caddy -->|"api."| ApiP --> PGP
    ApiP --> ExtEmail
    ApiP --> Telegram
    ApiP --> PayPalLive
    ApiP --> DataGoKr
    PayPalLive -.->|"Webhook"| Caddy
    PGP -.->|"일일 pg_dump + age 암호화"| R2

    DevWeb -->|"HTTPS API"| CaddyD
    DevWeb -.->|"JS SDK"| PayPalSand
    CaddyD -->|"dev-api."| ApiD --> PGD
    ApiD --> PayPalSand
    ApiD -.->|"DryRun / DEV 접두사"| ExtEmail
    ApiD -.->|"TEST 채널 전용"| Telegram
```

---

## 2. 도메인 및 DNS 설계 (Squarespace Domains)

기존 네임서버(Squarespace Domains)를 유지하고 `Custom Records`에 서브도메인 및 이메일 인증 레코드만 추가한다.

현재 `wangbijib-restaurant.com` DNS에는 `Squarespace Defaults`(`A @`, `CNAME www`, `HTTPS @`)만 존재하며 별도의 메일 서버(MX)나 SPF 레코드가 없었다(SPF는 2026.12.18 Brevo용으로 추가, 아래 표). 기존 `Squarespace Defaults`는 수정하지 않고 그대로 유지한다.

### 2.1 신규 추가 레코드

| 호스트(Host) | 타입 | 대상(Value) | 용도 |
|---|---|---|---|
| `booking` | `CNAME` | `<booking-project>.pages.dev` | 고객용 예약 웹사이트 (운영) |
| `admin` | `CNAME` | `<admin-project>.pages.dev` | 관리자 대시보드 (운영) |
| `api` | `A` | `<prod VM Reserved IPv4>` | 백엔드 REST API (운영 · prod VM Caddy) |
| `dev-booking` | `CNAME` | `dev.<booking-project>.pages.dev` | 고객용 예약 웹사이트 (개발) |
| `dev-admin` | `CNAME` | `dev.<admin-project>.pages.dev` | 관리자 대시보드 (개발) |
| `dev-api` | `A` | `<dev VM Reserved IPv4>` | 백엔드 REST API (개발 · dev VM Caddy) |
| `@` | `TXT` | `brevo-code:<Brevo 제공 값>` | Brevo 도메인 소유 확인 |
| `@` | `TXT` | `v=spf1 include:spf.brevo.com ~all` | SPF (2026.12.18 추가, SPF 레코드 1개·DNS 조회 1회) |
| `brevo1._domainkey`, `brevo2._domainkey` | `CNAME` | `b1.` / `b2.wangbijib-restaurant-com.dkim.brevo.com` | DKIM 서명 (이메일 위변조 방지) |
| `_dmarc` | `TXT` | `v=DMARC1; p=quarantine; pct=100; rua=mailto:rua@dmarc.brevo.com` (2026.12.18 `p=none` 에서 강화. 문제 시 `p=none` 으로 되돌림, `p=reject` 는 선택) | DMARC 정책 |

> DMARC 정렬은 Brevo DKIM으로 충족한다(Brevo 반송 주소는 Brevo 도메인이라 SPF 정렬은 아님). SPF `include:spf.brevo.com` 은 2026.12.18 추가했다 — 도메인에 SPF 레코드는 하나만 두고, 다른 발송 서비스를 붙이면 같은 레코드에 `include` 를 더한다.

### 2.2 Squarespace 홈페이지 연결

- 기존 메뉴(`Home`, `Menu`, `Branches`)는 변경하지 않는다.
- `Reservations` 메뉴(또는 예약 버튼)에서 Elfsight Code Block을 제거하고 전용 예약 페이지(`https://booking.wangbijib-restaurant.com`, 필요 시 `?store=<slug>` 전달)로 직접 이동하도록 연결한다.
- **자체 위젯(`iframe`) 임베드 제외 사유:** 모바일 Safari/인앱 브라우저의 이중 스크롤·높이 깨짐, 이메일 관리 링크와의 도메인 불일치, 그리고 단체 예약금(예약금 대상 인원) 결제를 위한 PayPal JS SDK / 3DS 인증이 이중 `iframe`(Squarespace → Booking → PayPal) 환경에서 브라우저 보안 정책에 의해 차단될 수 있기 때문이다.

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
| 주요 환경변수 (Prod / Dev 분리) | `VITE_API_BASE_URL` (`api.` / `dev-api.`), `VITE_PAYPAL_CLIENT_ID` (Live / Sandbox), `VITE_STRIPE_PUBLISHABLE_KEY` (Stripe 사용 시), `VITE_TURNSTILE_SITE_KEY`, `VITE_OFFICIAL_SITE_URL` | `VITE_APP_ENV` (`prod` / `dev`), `VITE_API_BASE_URL` (`api.` / `dev-api.`), `VITE_BOOKING_URL` (`booking.` / `dev-booking.`) |
| 배포 트리거 | `main` → Prod 자동 배포, `dev` → Dev 자동 배포 (PR Preview 활성화) | `main` → Prod 자동 배포, `dev` → Dev 자동 배포 (PR Preview 활성화) |

- 관리자 콘솔의 Google·Kakao OAuth 로그인은 백엔드 시작 엔드포인트(`GET /api/v1/admin/auth/oauth/:provider/start`, `provider`: `google`·`kakao`)로 위임하므로 프론트엔드에 OAuth Client ID 환경변수를 두지 않는다.
- SPA 라우팅(`/r/:token` 등) 지원을 위해 빌드 출력에 `_redirects` (`/* /index.html 200`)를 포함한다.

---

## 4. 백엔드 및 DB 서버 (Oracle Cloud Infrastructure)

### 4.1 서버 스펙 및 환경 분리 (prod / dev VM 인스턴스 분리)

`prod`와 `dev`를 **OCI A1 VM 2대(PAYG 계정, Always Free 한도 내)로 인스턴스 단위 분리** 한다. 각 VM은 자기 환경의 Caddy·API·PostgreSQL만 Docker Compose로 운영하므로 `dev` 테스트·마이그레이션 연습·재부팅이 `prod`의 CPU·메모리·디스크에 영향을 주지 않는다.

| 항목 | `prod` VM | `dev` VM |
|---|---|---|
| Shape | `VM.Standard.A1.Flex` **1 OCPU / 6GB** | `VM.Standard.A1.Flex` **1 OCPU / 6GB** |
| Boot Volume | **100GB** / 10 VPU (Balanced) | **50GB** / 10 VPU (Balanced) |
| 공인 IP | Reserved Public IP (`api.`) | Reserved Public IP (`dev-api.`) |
| 스왑 | 2GB swapfile | 2GB swapfile |
| 백업·호스트 경보 | R2 암호화 일일 백업 + 호스트 점검 (5.2·5.3절) | 호스트 점검만 (백업 없음) |

- **OS / 리전 / 네트워크:** Ubuntu 24.04 LTS / `ap-tokyo-1` (도쿄) / 두 VM 모두 같은 VCN(`wangbijib-rms-vcn`)·퍼블릭 서브넷, 동일 Security List(4.2절).
- **Always Free 한도:** A1 합계 2 OCPU / 12GB, 블록 스토리지 합계 150GB로 무료 한도(A1 4 OCPU / 24GB, 블록 스토리지 200GB) 안이다. (계정은 PAYG — 한도 초과분은 과금되므로 OCI 콘솔 Limits에서 확인)
- **격리 원칙:** 환경 간 네트워크 경로가 없으므로 `api-dev`가 `postgres-prod`에 접근할 수 없다. Tailscale ACL로 CI `dev` 배포 키는 `dev` VM에만, `prod` 배포 키는 `prod` VM에만 접속하도록 제한한다(7.1절).

### 4.2 네트워크 및 방화벽 정책

OCI Security List(또는 NSG)와 서버 내부 방화벽 양쪽에서 최소 포트만 개방한다. 서버 내부 방화벽은 `ufw`를 쓰지 않고 **OCI Ubuntu 이미지 기본 `iptables` 규칙(`/etc/iptables/rules.v4`, `netfilter-persistent`)** 을 수정해 사용한다(기본 규칙과 `ufw`의 충돌 방지).

- **`rules.v4` 수정 내용:** 기본 `--dport 22` 허용 줄은 주석 처리하고, 그 아래(`-A INPUT -j REJECT` 줄보다 위)에 `--dport 80`·`--dport 443` 허용 줄을 추가한다. `FORWARD`·`InstanceServices` 등 나머지 OCI 기본 규칙은 수정하지 않는다. 변경 후 `sudo iptables-restore --test < /etc/iptables/rules.v4`로 문법을 검사한다.
- **SSH 경로:** Tailscale이 자체 체인(`ts-input`)으로 `tailscale0` 인터페이스 트래픽을 허용하므로 SSH는 tailnet으로만 들어온다. `netfilter-persistent save`는 Tailscale 동적 규칙까지 파일에 저장하므로 사용하지 않고 `rules.v4`를 직접 편집한다.
- **비상 접속:** Tailscale 장애로 SSH가 불가하면 OCI 콘솔 인스턴스 **Console connection** 으로 접속해 복구한다.

| 포트 | 프로토콜 | 허용 대상 | 용도 |
|---|---|---|---|
| `80` | TCP | `0.0.0.0/0` | HTTP → HTTPS 리다이렉트 및 ACME 인증 (`caddy` 컨테이너 바인딩) |
| `443` | TCP | `0.0.0.0/0` | HTTPS (`api.` / `dev-api.`, `caddy` 컨테이너 바인딩) |
| `22` | TCP | **공인 차단** (OCI Security List 규칙 없음 + 서버 `iptables`에서 주석 처리, Tailscale `tailscale0` 전용) | 관리자 및 CI/CD SSH 접속 (패스워드 로그인 비활성화, 키 인증만 허용) |
| `3000` | TCP | Docker 내부 네트워크 전용 (호스트 포트 미개방) | Fastify API 컨테이너 (`api:3000`) |
| `5432` | TCP | Docker 내부 네트워크 전용 (호스트 포트 미개방) | PostgreSQL 컨테이너 (`postgres:5432`) |

> **CI/CD 무인 배포를 위한 Tailscale SSH 적용:** GitHub Actions 호스티드 러너(`ubuntu-24.04-arm`)는 실행마다 동적 공인 IP를 사용하므로 22번 포트를 고정 IP 허용으로 운영할 수 없다. 이를 위해 **Tailscale OAuth client** (`tailscale/github-action`, 태그 `tag:ci-prod` / `tag:ci-dev`)를 표준으로 채택한다(일반 Auth Key는 최대 90일 만료라 비권장). GitHub Actions가 배포 Job 동안만 임시(ephemeral) 노드로 Tailnet에 합류해 OCI VM의 Tailscale 사설 IP로 SSH 배포를 수행하고 종료 시 자동 제거되므로, 공인 22번 포트를 열지 않고도 안전한 무인 배포가 가능하다. *(대안: 배포 전용 WireGuard VPN 또는 배포 직전/직후 OCI NSG 임시 Allowlist 자동 등록·해제)*

> Docker는 호스트 포트 매핑(`ports:`) 시 자체 `iptables` 체인(`DOCKER`)으로 `INPUT` 규칙을 우회하므로, `prod`/`dev` 서버에서는 `caddy`(`80`, `443`) 외에 `api`·`postgres`의 호스트 포트를 열지 않는다. (로컬 개발용 `compose.local.yml`에서만 필요 시 `127.0.0.1:5432:5432` 바인딩)

### 4.3 리버스 프록시 (Caddy 컨테이너) 및 문서 접근 제어

Nginx 대비 Let's Encrypt HTTPS 인증서 자동 발급·갱신이 단순한 **Caddy** 를 Docker 컨테이너(`caddy:2-alpine`)로 **VM마다 1개** 운영한다. 아래 예시에서 `api.` 블록은 `prod` VM의 `Caddyfile`에, `dev-api.` 블록은 `dev` VM의 `Caddyfile`에만 둔다.

```caddyfile
api.wangbijib-restaurant.com {
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
        X-Robots-Tag "noindex, nofollow"
        Content-Security-Policy "default-src 'none'; frame-ancestors 'none'"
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
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
        X-Robots-Tag "noindex, nofollow"
        Content-Security-Policy "default-src 'none'; frame-ancestors 'none'"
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

- **보안 응답 헤더:** API는 JSON만 반환하므로 `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`(검색 엔진 비노출 — booking·console도 `_headers`·메타 태그로 같은 값), HSTS(`dev`·`prod` 공통)를 Caddy에서 일괄 부여한다. Caddy는 bind mount된 `Caddyfile` 변경을 감지하지 않으므로 배포 스크립트가 동기화 후 `caddy reload`를 실행한다.
- **실시간 SSE 스트리밍 버퍼링 방지:** `/api/v1/admin/events`(`text/event-stream`) 경로는 `encode gzip zstd` 압축 버퍼링 대상에서 제외하고 `reverse_proxy`에 `flush_interval -1`을 설정해 관리자 콘솔 실시간 무효화 이벤트와 하트비트(30초 간격 `: keep-alive` 주석 프레임)가 지연 없이 즉시 전달되도록 보장한다.
- **신뢰 프록시(`TRUST_PROXY=true`):** Fastify에서 `trustProxy: true`를 활성화해 Caddy가 전달하는 `X-Forwarded-For` 기반 실제 클라이언트 IP를 Rate Limiting 및 감사 로그(`activity_logs.ip`)에 정확히 기록한다.
- **CORS 및 봇 방어:** 허용 Origin은 `https://booking.wangbijib-restaurant.com`·`https://admin.wangbijib-restaurant.com`(개발은 `dev-booking.`·`dev-admin.`)만 명시적으로 허용하며, API 애플리케이션 Rate Limiting과 Cloudflare Turnstile을 조합한다. API는 Cloudflare 프록시 뒤에 있지 않으므로(Squarespace DNS → OCI 직결) Cloudflare 봇 차단 기능 대신, 예약 흐름 진입 시 Turnstile로 발급하는 30분 예약 세션 토큰(`X-Booking-Session`)으로 슬롯 조회·예약 생성을 보호한다([reservation-api.md](../api/reservation-api.md) 4.1.1절).
- **운영 환경 `/openapi.json` 접근 제어:** `dev`·`local` 환경에서는 프론트엔드 개발 및 QA 편의를 위해 `/openapi.json`을 개방하지만, **운영 환경(`api.`)에서는 라우트를 등록하지 않아** (애플리케이션 `APP_ENV === 'prod'` 기준) 내부 API 구조 노출을 차단한다. Swagger UI(`/docs`)는 제공하지 않는다.

### 4.4 풀 Docker Compose 구성 (`ae-seoul-bike-analytics-api` 컨벤션 준용)

VM별 Compose 파일을 분리한다(`compose.prod.yml` — `prod` VM, `compose.dev.yml` — `dev` VM). 각 VM의 `<배포 경로>/.env`에 `COMPOSE_FILE`을 지정해 서버에서는 `docker compose <명령>`만으로 해당 환경 파일을 사용한다. 각 VM은 단일 네트워크(`prod_network` / `dev_network`)에 `caddy`·API·DB를 연결한다.

| VM | 서비스 | 이미지 / 태그 변수 | `cpus` (1 OCPU 기준) | `mem_limit` (6GB 기준) | 타임존 / 헬스체크 / 비고 |
|---|---|---|---:|---:|---|
| `prod` | `caddy` | `caddy:2-alpine` | `0.25` | `256m` | `TZ: Asia/Seoul`, `80`/`443` 바인딩, `Caddyfile:ro`, `caddy_data` 볼륨 |
| `prod` | `postgres-prod` | `postgres:16-alpine` | `1.0` | `2048m` | **`TZ: UTC` 권장**, `pg_isready`, Named Volume(`pg_prod_data`), `shared_buffers=512MB`, R2 암호화 일일 백업 |
| `prod` | `api-prod` | `ghcr.io/dongwon-sehr/wangbijib-rms-api:${API_PROD_TAG}` | `1.0` | `1024m` | `TZ: Asia/Seoul`, `/health`, `env_file: .env`, PayPal Live · Brevo Real |
| `prod` | `migration` | `api-prod` 동일 이미지 (`profiles: ["migration"]`) | `1.0` | `1024m` | 초기 1회 Google Sheets CSV → PostgreSQL 과거 데이터 이관 전용 (한가한 시간대 실행). `up`·배포로는 시작되지 않으며 `docker compose run --rm migration --dry-run` → 리포트 확인 → `--apply`로만 실행. CSV는 `<배포 경로>/seed/legacy/`(읽기 전용 마운트, 저장소·CI에 올리지 않음, 이관 후 삭제) — [data-model.md](./data-model.md) 8.4절 |
| `dev` | `caddy` | `caddy:2-alpine` | `0.25` | `256m` | `TZ: Asia/Seoul`, `80`/`443` 바인딩, `Caddyfile:ro`, `caddy_data` 볼륨 |
| `dev` | `postgres-dev` | `postgres:16-alpine` | `1.0` | `1536m` | **`TZ: UTC` 권장**, `pg_isready`, Named Volume(`pg_dev_data`), `shared_buffers=256MB` |
| `dev` | `api-dev` | `ghcr.io/dongwon-sehr/wangbijib-rms-api:${API_DEV_TAG}` | `1.0` | `1024m` | `TZ: Asia/Seoul`, `/health`, `env_file: .env`, PayPal Sandbox · Dev-Guard DI |

- **리소스 값 기준:** Docker는 `cpus`가 호스트 CPU 수를 넘으면 컨테이너를 거부하므로 1 OCPU VM에서는 `1.0` 이하로 둔다. `mem_limit` 합계는 OS·Docker 몫(약 1.5~2GB)을 남기도록 VM당 4GB 이하로 유지하고, 순간 메모리 급증에 대비해 VM마다 2GB 스왑을 둔다.

- **공통 운영 규칙:**
  - 모든 상시 컨테이너에 `restart: unless-stopped` 적용.
  - `api-prod`·`api-dev` 는 `stop_grace_period: 30s` (Docker 기본 10초). 배포·재시작의 `SIGTERM` 뒤 SSE 스트림 종료 → 실행 중인 배치 잡 완료 → DB 종료 순으로 끝내며, 30초가 지나면 `SIGKILL` 로 잡이 중간에 끊긴다([backend-architecture.md](./backend-architecture.md) 6.1절).
  - **타임존 정책:** PostgreSQL 컨테이너(`postgres-prod`, `postgres-dev`)는 `TIMESTAMPTZ` 일관성과 로그·백업 기준 통일을 위해 **`TZ: UTC`를 권장** 한다. 애플리케이션(`api-prod`, `api-dev`)은 모든 비즈니스 날짜·마감 계산 시 명시적으로 `Asia/Seoul`(KST)을 적용한다.
  - **구조화 로그 및 로테이션:** API는 Fastify 내장 **Pino JSON 구조화 로깅** 을 출력하며 고객 이메일·전화번호·이름·세션 쿠키·관리 토큰 등 **PII 자동 레닥션** 을 적용한다. Docker Compose에는 YAML 앵커(`x-logging: &logging`)로 전 컨테이너 로그 로테이션(`json-file`, `max-size: "10m"`, `max-file: "5"`)을 강제해 디스크 고갈을 방지한다.
  - **Webhook 서명 검증:** PayPal Webhook(`POST /api/v1/webhooks/paypal`), Stripe Webhook(`POST /api/v1/webhooks/stripe`, `Stripe-Signature` + `STRIPE_WEBHOOK_SECRET`) 및 Brevo 바운스 Webhook(`POST /api/v1/webhooks/brevo`)은 원문 바디 서명 검증과 `webhook_events` 멱등성 테이블을 필수로 통과한다.

### 4.5 백그라운드 배치 스케줄러 (Advisory Lock 리더 락 기반)

별도 워커 컨테이너나 Redis 큐 없이 `api-prod` / `api-dev` 프로세스 내장 스케줄러로 운영하며, 모든 잡은 **PostgreSQL 트랜잭션 범위 Advisory Lock(`pg_try_advisory_xact_lock`) 리더 락** 을 획득한 단일 인스턴스만 실행한다(상세 구현은 [백엔드 아키텍처 상세설계](./backend-architecture.md#6-백그라운드-배치-스케줄러-아키텍처) 참조).

| 배치 잡 | 실행 주기 | 처리 내용 |
|---|---|---|
| **10분 결제 TTL 만료 정리** | 매 1분 | ① 신규 예약: `reservations`의 `status = 'PENDING_PAYMENT' AND pending_expires_at <= NOW()` → `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`, `pending_expires_at = NULL`<br>② 증원 재가승인(교체) 주문: `reservation_payments`의 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()` → `status = 'EXPIRED'` (기존 확정 예약·기존 가승인 유지) |
| **만료 세션·멱등성 키 정리 (`cleanup-expired-sessions`)** | 기동 직후 1회 + 1시간 간격 (멱등 쿼리) | 만료/철회 후 30일 경과한 `admin_sessions` 및 만료된 `idempotency_keys` 삭제 |
| **가입 대기 정리·거절 계정 삭제 (`purge-rejected-users`)** | 기동 직후 1회 + 1시간 간격 (멱등 쿼리) | `PENDING` 7일 경과 계정 시스템알림 `[어드민] 가입 신청 - 7일째 승인대기` 1회(`USER_PENDING_REMINDER`), 30일 경과 `PENDING` 자동 `REJECTED`(`SYSTEM`, `USER_REJECT`), `rejected_at` 90일 경과 `REJECTED` 계정은 `activity_logs` 수행자 이메일·이름 및 해당 계정이 대상인 행(`target_type = 'ADMIN_USER'`)의 `target_summary` 마스킹 후 `admin_users` 물리 삭제(`PII_ANONYMIZE`) |
| **3년 경과 PII 마스킹 (`anonymize-old-pii`)** | 기동 직후 1회 + 1시간 간격 (멱등 쿼리) | `reserved_date < today_kst - 3년 AND anonymized_at IS NULL` 예약(이관 과거 데이터 포함) + `email_logs`·`activity_logs`(`changes_json`) JSONB PII 비식별화 + 처리된 `legacy_reservation_payments` 의 고객 이름·이메일(5년 경과분) |
| **미결제 만료 예약 정리 (`purge-abandoned-holds`)** | 기동 직후 1회 + 1시간 간격 | `status = 'EXPIRED'`이고 30일(`ABANDONED_HOLD_RETENTION_DAYS`)이 지난 예약 중 가승인 이력이 없고 지점 이동 연결이 없는 건을 500건 단위로 삭제(`outbox_jobs`·`email_logs`·`reservation_payments` 포함), 삭제가 있으면 `activity_logs`(`RESERVATION_PURGE`) 1건 기록 |
| **방문일 +2일 예약금 자동 릴리즈 (`auto-void-visited-deposits`)** | 매시간(방문일 +2일 `00:00 KST` 이후 대상) | `status = 'CONFIRMED' AND deposit_status = 'AUTHORIZED' AND reserved_date <= today_kst - 2일` 예약의 단일 활성 `AUTHORIZED` 결제 건을 정상 방문으로 판단해 `PAYMENT_VOID` outbox 작업 등록(수수료 `$0`) + `activity_logs`(`actor_type = 'SYSTEM'`, `action = 'PAYMENT_AUTO_VOID'`) 기록. 실패 건은 `process-outbox`가 재시도 |
| **외부 호출 대기열 처리 (`process-outbox`)** | 매 1분 (+ 요청 커밋 직후 즉시 1회) | `outbox_jobs`의 PayPal `Void`/`Capture`/`Refund`, Brevo 메일, 텔레그램 발송을 실행하고 실패 건은 지수 백오프 재시도(최대 8회), 한도 초과 시 `DEAD` + DEV 채널 `[배치] 알림 발송 작업 - 최종 실패`. 재시작으로 중단된 PayPal 작업은 재호출 전 상태 조회로 DB를 수렴 |
| **방문 전날 리마인더 (`send-visit-reminders`)** | 매 1시간 | 방문 전날 `10:00 KST` 이후 다음 날 방문하는 `CONFIRMED` 예약(비익명화·이메일 보유)에 `VISIT_REMINDER` 메일 1통을 outbox로 적재. `reservations.reminder_sent_date` 선점으로 중복 방지, 방문일 변경 시 재발송. 방문 전날에 잡거나 방문일을 내일로 바꾼 예약은 제외 |
| **공휴일 동기화 (`sync-public-holidays`)** | 매년 12월 1일 `05:00 KST`(다음 해) + 매월 1일 `05:00 KST`(당해·다음 해 재동기화) | 공공데이터포털 한국천문연구원 특일정보(`SpcdeInfoService/getRestDeInfo`, `isHoliday = Y`)를 `DATA_GO_KR_SERVICE_KEY`로 조회해 `public_holidays`의 `API` 행 UPSERT(`MANUAL` 행 유지), 원본에서 사라진 `API` 행은 `is_active = false`. 실패 시 DEV 채널 `[배치] 자동 작업 - 실패` 후 다음 실행에서 재시도 |

### 4.6 환경변수 관리 및 `dev` 오발송 차단 가드레일

Git에는 `.env.example` 템플릿 하나만 추적한다. (이 문서의 `<배포 경로>` 는 각 VM 의 배포 폴더를 뜻하며, 저장소가 공개이므로 실제 경로는 문서·주석에 적지 않는다.) 서버는 VM마다 `<배포 경로>/.env`(`chmod 600`) 파일 하나에 Compose 변수(`COMPOSE_FILE`·이미지 태그)·앱 시크릿·호스트 스크립트 값을 함께 둔다. `prod`/`dev`가 VM 단위로 분리되므로 파일명으로 환경을 구분하지 않으며, Compose가 `${...}` 치환과 `env_file: .env`에 같은 파일을 쓴다. 로컬도 저장소 루트의 `.env`를 쓴다(같은 템플릿).

**코드에 기본값 없음 (2026.12.14):** api 는 설정값의 기본값을 코드에 두지 않는다. `.env.example` 의 항목 중 선택 항목(OAuth·PayPal·Stripe·메일·Turnstile·텔레그램 키, `BOOTSTRAP_ADMIN_EMAIL`, `PAYMENT_TEST_EMAILS`)만 비워 둘 수 있고, 나머지(`NODE_ENV`·`PORT`·`TZ`·`LOG_LEVEL`·`TRUST_PROXY`·`PAYPAL_ENV`·`PAYMENT_TEST_DEPOSIT_USD`·`EMAIL_DRY_RUN`·`DEV_LOGIN_ENABLED` 포함)는 값이 없거나 비어 있으면 부팅하지 않는다. 배포는 마이그레이션 단계에서 먼저 검증하므로 값이 빠지면 기존 컨테이너를 둔 채 배포만 실패한다. 서버 `.env` 는 `.env.example` 과 같은 주석·항목·순서로 유지한다.

#### `dev` / `local` 오발송 차단 가드레일

- **텔레그램:** `APP_ENV=dev` 또는 `local`에서는 `DevGuardTelegramAdapter`가 모든 지점·본사(예약·알림) Chat ID를 무시하고 **`TELEGRAM_CHAT_ID_TEST`로 강제 리다이렉트** 하고 메시지 앞에 `[DEV]`(`dev` 서버)·`[LOCAL]`(로컬 실행) 접두어를 붙인다(미설정 시 발송 생략 — `telegram_logs.status = 'SKIPPED'`, 원래 대상 chat 폴백 없음 · 운영 채널 발송 원천 차단).
- **이메일(Brevo):** `dev`/`local`에서는 `DevGuardEmailAdapter`가 `EMAIL_DRY_RUN=true`이면 Brevo API를 호출하지 않고 Dry-Run(로그·`email_logs` 기록만), `false`이면 제목에 `[DEV]` 접두사를 붙여 실제 발송한다(수신자 허용 목록은 두지 않음 — PR #24 결정, 실발송 점검 시에만 `false`로 잠시 전환).
- **PayPal:** `APP_ENV !== 'prod'`에서 `PAYPAL_ENV=live`가 감지되면 서버 부팅 시 즉시 Fail-Fast 종료한다.
- **운영 부팅 가드 (v0.14.0):** `APP_ENV=prod` 는 `PAYPAL_ENV=live`, `TURNSTILE_SECRET_KEY` 설정, (Stripe 를 쓰면) 라이브 `STRIPE_SECRET_KEY`(`sk_live_`·`rk_live_`) + `STRIPE_WEBHOOK_SECRET` 이 없으면 부팅하지 않는다. `PAYMENT_TEST_EMAILS` 가 비어 있지 않으면 부팅은 하되 `ERROR` 로그와 알림 채널 텔레그램(`PAYMENT_TEST_EMAILS_IN_PROD`)을 보낸다 — 오픈 전 실결제 테스트 뒤 비우고 재시작. 자세한 목록은 [backend-architecture.md](./backend-architecture.md) 2.3절.
- **외부 호출 시간 제한 (v0.14.0):** PayPal·Stripe·Brevo 호출은 15초, 텔레그램은 5초에서 끊고 일시 오류로 재시도한다. outbox 작업 점유(120초)는 배치가 작업을 하나씩 실행하기 직전마다 다시 잡아(아직 자기 점유일 때만), 느린 배치의 뒤 작업이 다른 배치와 두 번 실행되지 않는다.

#### 운영·배포 필수 환경변수 (`.env.example` 템플릿 동기화 기준)

| 변수명 | 적용 위치 | 설명 |
|---|---|---|
| `APP_SECRET` | `.env` (서버·로컬) | OAuth `state` 서명·쿠키 보호·예약 세션 토큰(`X-Booking-Session`) HMAC 서명용 고엔트로피 시크릿 (32바이트 이상) |
| `MANAGE_TOKEN_SECRET` | `.env` (서버·로컬) | 비회원 관리 링크 HMAC 서명 전용 시크릿 (32바이트 이상, `APP_SECRET`과 분리 — 교체 시 전체 관리 링크 무효화) |
| `TRUST_PROXY` | 서버 `.env` | `true` 설정 (Caddy 리버스 프록시 뒤 실제 클라이언트 IP 판별, 로컬은 `false`) |
| `LOG_LEVEL` | `.env` (서버·로컬) | Pino 로그 레벨 (`prod`: `info`, `dev`/`local`: `debug`) |
| `COMPOSE_FILE` / `API_PROD_TAG` / `API_DEV_TAG` | 서버 `.env` | VM별 Compose 파일 지정(`compose.prod.yml` / `compose.dev.yml`), 배포 이미지 태그 고정 및 즉시 롤백용 (`<sha>`, `dev-<sha>`) |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID_TEST` | `.env` (서버·로컬) | 텔레그램 봇 토큰(`prod` 필수 시크릿)·DEV 채널(비운영은 `DevGuardTelegramAdapter` 리다이렉트 대상, 운영은 기술 알림 `[PROD] [서버] …` 등 발송 대상(v1.2.0), DB에 의존하지 않음 — 운영·dev 서버 모두 설정됨, 사용자 확인 2026.12.18). **본사 예약(`HQ`)·알림(`ALERT`)·지점별 Chat ID는 환경변수로 두지 않으며** DB(`telegram_channels`·`branches.telegram_chat_id`)에만 저장한다(초기값은 아래 시드 파일, 이후 `ADMIN` 전용 콘솔 설정 — [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 1.2절) |
| `EMAIL_DRY_RUN` | `.env` (`dev` 서버·로컬) | 비운영 환경 Brevo 오발송 차단 Dry-Run 제어 (`true` 기본, 허용 목록 없음) |
| `DATA_GO_KR_SERVICE_KEY` | `.env` (서버·로컬) | 공공데이터포털 한국천문연구원 특일정보(`SpcdeInfoService`) 활용신청 서비스키 — `sync-public-holidays` 배치·콘솔 "지금 동기화" 공휴일 조회용 (읽기 전용 공공 API라 `dev`에서도 실제 키 사용 가능). 포털 마이페이지의 **Decoding 키** 를 넣는다(HTTP 클라이언트가 쿼리 파라미터를 인코딩하므로 Encoding 키는 이중 인코딩으로 `SERVICE_KEY_IS_NOT_REGISTERED_ERROR`). 승인 직후 약 1시간은 같은 오류가 날 수 있다 |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | `.env` (서버·로컬) | 콘솔 홈 화면 앱 웹 푸시(api 1.5.0, [reservation-api.md](../api/reservation-api.md) 6.14절). `npx web-push generate-vapid-keys` 로 만든 키 쌍과 연락처(`mailto:…` 또는 `https://…`). 세 값이 모두 있어야 켜지고 하나라도 없으면 푸시 꺼짐(오류 아님). 공개키·개인키가 한 쌍이 아니면 꺼지고 시작 로그에 오류(api 1.6.1) — 두 값은 같은 `generate-vapid-keys` 출력에서 함께 복사한다. 환경(`prod`·`dev`)마다 따로 만든다. 키를 바꾸면 기존 구독은 모두 무효가 되어 각 기기에서 다시 켜야 한다 |
| `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | `prod` 서버 `.env` | Cloudflare R2 일일 암호화 백업 업로드 자격증명·버킷명. 호스트 스크립트(`ops/backup-db.sh`)만 읽고 앱 코드는 읽지 않는다. `dev` VM은 백업하지 않으므로 비운다 (5.3절) |
| `TELEGRAM_CHAT_ID_ALERT` | 서버 `.env` | 시스템알림(DB `ALERT`) Chat ID의 **호스트 스크립트용 사본** — 호스트 스크립트 경보는 `TELEGRAM_CHAT_ID_TEST`(DEV 채널)가 있으면 그쪽으로 가고 이 값은 그것이 비었을 때의 폴백이다(v1.2.0, 앱 코드는 DB `ALERT`를 읽음). 호스트 스크립트는 DB를 읽지 않으므로 예외적으로 파일에 둔다. 봇 토큰은 같은 파일의 `TELEGRAM_BOT_TOKEN`을 그대로 쓴다. 콘솔에서 `ALERT`(비어 있으면 `HQ`) 값을 바꾸면 운영자가 이 값도 수동으로 맞춘다 |
| `BACKUP_AGE_PUBLIC_KEY` | `prod` 서버 `.env` | `pg_dump` 및 DR 설정 아카이브 암호화용 `age` 공개키(복호화 비밀키는 오프라인 안전 보관) |
| `LEGACY_CSV_DIR` | 1회성 이관 CLI (`.env` 항목 아님) | 레거시 시트별 CSV 디렉터리. CLI 기본값 `seed/legacy`, `prod` `migration` 서비스는 compose `environment`에서 `/app/seed/legacy`로 고정하므로 `.env`·`.env.example`에 두지 않는다 (Google Sheets API 직접 연동 대신 CSV 내보내기 방식 — 서비스 계정 키 불필요) |

#### 텔레그램 채널 시드 파일 (`seed/telegram-channels.local.json`)

- **형식:** `{ "HQ": "-100...", "ALERT": "-100...", "branches": { "<slug>": "-100...", ... } }`. Git에는 placeholder만 담은 `seed/telegram-channels.example.json`만 커밋하고, 실제 값이 든 `seed/*.local.*`(텔레그램 시드 JSON, 레거시 시트 CSV 등)은 `.gitignore` 대상이다.
- **작성 주체:** 서버(`prod`·`dev` OCI VM)에서는 **운영자가 SSH로 접속해 직접 작성** 한다(`chmod 600`, CI·GHCR 이미지·GitHub Secrets에 포함하지 않음). 로컬에서는 개발자가 테스트용 값으로 작성한다(`local`/`dev`는 어차피 `TELEGRAM_CHAT_ID_TEST`로 리다이렉트).
- **적용:** 파일 작성 후 해당 환경 컨테이너에서 `scripts/seed.ts`를 실행한다(파일은 컨테이너에 읽기 전용 마운트). 시드는 `telegram_channels`(`HQ`·`ALERT`)와 `branches.telegram_chat_id`(slug 기준)를 **DB 값이 `NULL`일 때만** 채우므로 재실행해도 콘솔에서 수정한 값을 덮어쓰지 않는다. 이후 변경은 `ADMIN`이 콘솔 설정 "텔레그램" 탭에서 수행한다.
- **DR:** 적용 후 값은 DB에 있으므로 일일 DB 백업으로 복구된다. 시드 파일 자체는 DR 백업 대상이 아니다.

#### 메일 템플릿 시드 (`src/infra/db/seed-data/mail-templates.json`)

- **자동 메일 13종:** 시크릿이 없으므로 Git에 커밋하고 빌드 시 `dist/infra/db/seed-data/`로 복사되어 이미지에 포함된다. 배포 시 `runMigrations`가 매번 없는 `system_code` 행만 넣으므로 별도 작업이 없다(콘솔 수정본은 덮어쓰지 않음).
- **직원 템플릿 `지점 변경 문의`:** 배포로는 넣지 않는다(삭제 후 되살아나지 않게). 환경별로 한 번 `docker compose run --rm --no-deps -T api-<env> node dist/scripts/seed.js`를 실행한다 — 시드 파일이 이미지 안에 있어 서버로 파일을 옮길 필요가 없고, 재실행해도 이미 있는 행은 건너뛴다.
  - **실행 시 주의:** ① 서버 `.env`의 이미지 태그(`API_<ENV>_TAG`)가 배포된 태그보다 오래됐을 수 있으므로 실행 중인 컨테이너의 태그를 넘긴다. ② `seed.js` 는 텔레그램 시드 파일도 읽는데 `<배포 경로>/seed/` 파일은 `ubuntu` 소유 `600`이라 컨테이너 사용자(uid 1000)가 읽지 못해 `EACCES` 로 멈춘다 — 메일 템플릿만 넣을 때는 `TELEGRAM_SEED_FILE=/nonexistent` 로 텔레그램 시드를 건너뛴다(`--user root` 불필요).

    ```bash
    cd <배포 경로>
    tag=$(docker inspect --format "{{.Config.Image}}" "$(docker compose -f compose.<env>.yml ps -q api-<env>)" | sed "s/.*://")
    API_<ENV>_TAG=$tag docker compose -f compose.<env>.yml run --rm --no-deps -T \
      -e TELEGRAM_SEED_FILE=/nonexistent api-<env> node dist/scripts/seed.js
    ```

  - **실행 이력:** dev·prod 모두 2026.12.07 실행 완료(환경별 메일 템플릿 11개 = 자동 10 + 직원 1).

---

## 5. PostgreSQL 운영 및 암호화 백업 · DR

### 5.1 기본 설정

- `postgres:16-alpine` 컨테이너(`postgres-prod` / `postgres-dev`) + 영속 Named Volume(`pg_prod_data` / `pg_dev_data`)으로 운영하며, 호스트 포트를 열지 않고 각 전용 네트워크(`prod_network` / `dev_network`) 내부 통신만 허용한다.
- 애플리케이션 전용 DB 계정 사용(슈퍼유저 분리), 컨테이너 `TZ: UTC` 권장, `TIMESTAMPTZ`(UTC) 저장 및 `Asia/Seoul`(KST) 비즈니스 기준 유지.

### 5.2 암호화 자동 백업 및 재해 복구(DR)

`prod` VM 장애 또는 스토리지 유출 시에도 데이터 유실과 개인정보 노출을 막기 위해 운영 DB와 핵심 설정을 **암호화하여 Cloudflare R2** 로 일일 백업한다.

- **백업 대상 VM:** `prod` VM에서만 실행한다. `dev` VM의 DB는 테스트 데이터이므로 백업하지 않는다.
- **백업 주기:** 매일 새벽 `04:00 KST` (호스트 `systemd timer` — `ops/systemd/`, 5.3절)
- **DB 백업 및 암호화 방식:**
  1. `docker compose exec -T postgres-prod pg_dump -U $DB_USERNAME -d $DB_DATABASE --format=custom`으로 덤프 생성
  2. 덤프를 파이프로 바로 **`age` 공개키 암호화** (`age -r "$BACKUP_AGE_PUBLIC_KEY"`) → 암호문(`db/wangbijib-<UTC 시각>.dump.age`)만 임시 디렉터리에 쓴다(평문은 디스크에 남지 않음) → `rclone` 공식 이미지(`rclone/rclone:1`, 호스트 설치 불필요, 원격 설정은 `RCLONE_CONFIG_R2_*` 환경변수로만 전달)로 Cloudflare R2 업로드
  3. 로컬 임시 디렉터리 즉시 삭제 (`trap … EXIT`)
- **DR 설정 백업 대상:** DB 덤프 외에 VM 재구축 시 즉시 복구할 수 있도록 **`<배포 경로>/.env`, `Caddyfile`, `COMPOSE_FILE`(`compose.prod.yml`)** 을 `tar`로 묶어 동일하게 `age` 암호화해 R2 `dr-config/wangbijib-config-<UTC 시각>.tar.age`로 보관한다. 30일 Lifecycle Rule이 모든 객체를 지우므로 변경 시점만 올리면 30일 뒤 사본이 사라진다 — 그래서 DB 백업과 함께 **매일** 올린다(크기가 작아 비용 영향 없음).
- **보관 정책:** Cloudflare R2 Lifecycle Rule로 최근 **30일** 보관 후 자동 삭제.
- **백업 실패 텔레그램 즉시 알림:** 백업 스크립트(`ops/backup-db.sh`, `set -euo pipefail` + `trap` 에러 핸들러)에서 `pg_dump`, 암호화, R2 업로드 중 어느 단계라도 실패하면 **텔레그램 봇 API로 DEV 채널(서버 `.env`의 `TELEGRAM_CHAT_ID_TEST`, 비어 있으면 `TELEGRAM_CHAT_ID_ALERT`, 4.6절)에 `[PROD] [서버] DB 백업 - 실패 (단계: …, 종료 코드 N)` 제목과 실패 원인·시각을 즉시 발송** 한다.
- **복구 검증:** 분기 1회(최초 오픈 전 1회 필수) 임시 PostgreSQL 컨테이너에 R2 암호화 덤프를 복호화·복원(`pg_restore`)해 무결성과 RTO를 검증한다. age 비밀키가 있는 운영자 맥에서 `ops/restore-db.sh`로 수행한다(5.3절). 덤프 내려받기 예: `docker run --rm -v "$PWD:/data" -e RCLONE_CONFIG_R2_TYPE=s3 -e RCLONE_CONFIG_R2_PROVIDER=Cloudflare -e RCLONE_CONFIG_R2_ENDPOINT=… -e RCLONE_CONFIG_R2_ACCESS_KEY_ID=… -e RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=… rclone/rclone:1 copy r2:<버킷>/db/<파일> /data` → `ops/restore-db.sh --identity <비밀키 파일> <파일>`이 테이블별 행 수와 소요 시간(RTO)을 출력한다.

### 5.3 호스트 스크립트 (`ops/`, Git 커밋)

백업·호스트 점검 스크립트와 systemd 유닛은 `wangbijib-rms-api` 저장소의 `ops/` 디렉터리에 커밋해 변경 이력을 관리한다. 모든 스크립트는 `shellcheck -S warning` 통과가 CI 조건이며, 백업→복원·경보 동작은 `src/scripts/ops-host-scripts.int.test.ts`(Docker + `age`, 업로드는 `BACKUP_LOCAL_DIR`, 텔레그램은 로컬 스텁)로 검증한다.

| 경로 | 역할 |
|---|---|
| `ops/setup-host.sh` | 새 Ubuntu 24.04 VM 초기 설정(재실행 안전): 호스트명(`wangbijib-rms-<env>-api`, `preserve_hostname`), 스왑 2GB(`swappiness=10`), `apt upgrade`·`Asia/Seoul`, Docker 공식 저장소 설치, Tailscale 설치·로그인(`TS_AUTHKEY` 지정 시 비대화식), 방화벽 80·443 허용(OCI 이미지는 `/etc/iptables/rules.v4` 수정, 그 외는 `ufw`), `<배포 경로>/.env`의 `COMPOSE_FILE`. `--close-public-ssh`는 Tailscale 연결이 확인될 때만 공인 22번을 닫는다. 사용: `sudo ./setup-host.sh --env prod\|dev [--close-public-ssh]` — Tailscale 키 만료 비활성화·클라우드 방화벽·DNS·`.env`의 나머지 값은 수동 |
| `ops/backup-db.sh` | `pg_dump`(`postgres-prod`, `--format=custom`) → `age` 공개키 암호화 → R2 `db/` 업로드, `.env`·`Caddyfile`·compose 파일 → `age` → R2 `dr-config/` 업로드 → 임시 디렉터리 삭제 (5.2절). 어느 단계든 실패하면 DEV 채널에 `[서버] DB 백업 - 실패 (단계: config\|pg_dump\|dr-config\|upload, 종료 코드 N)` 알림. 환경변수 `BACKUP_LOCAL_DIR`를 주면 R2 대신 해당 디렉터리로 복사(테스트·수동 점검), `PG_SERVICE`로 대상 서비스 변경 가능 |
| `ops/restore-db.sh` | 복구 검증 전용(운영자 맥, age 비밀키 필요): `--identity <비밀키> [--keep] <*.dump.age>` → 임시 `postgres:16-alpine` 컨테이너에 복호화·`pg_restore` → 테이블별 정확한 행 수·소요 시간 출력 → 컨테이너 삭제(`--keep`이면 유지). macOS 기본 bash 3.2 호환 |
| `ops/check-host.sh` | 루트(`/`) 디스크 사용률 **80% 이상**, 메모리 사용률 **90% 이상** (`MemAvailable` 기준), compose 컨테이너 비정상 재시작(`RestartCount` 증가), `unhealthy` 컨테이너 감지 시 DEV 채널에 `[서버] 호스트 - 경고` 텔레그램 알림(스크립트 자체 오류는 `[서버] 호스트 점검 - 스크립트 오류 (종료 코드 N)`). 디스크·메모리·unhealthy는 상태에 **진입할 때 1회만** 보내고(해소 후 재진입 시 다시 발송) 재시작은 횟수가 늘 때마다 보낸다. 상태 파일은 `<배포 경로>/.state/check-host.state`, 기준값은 환경변수 `DISK_ALERT_PERCENT`·`MEM_ALERT_PERCENT`로 변경 가능 |
| `ops/restart-api.sh` | `.env` 수정 반영용 API 재시작: `<배포 경로>/ops/restart-api.sh [--edit]` — `--edit`이면 `$EDITOR`(기본 `vi`)로 `.env`를 연 뒤, 실행 중인 이미지 태그 그대로 `api-<env>` 컨테이너를 `up -d --no-deps --force-recreate --wait`로 다시 만든다(`docker compose restart`는 `env_file`을 다시 읽지 않고, 서버 `.env`의 `API_<ENV>_TAG`는 배포된 태그보다 오래될 수 있음). Postgres·Caddy는 건드리지 않는다 |
| `ops/lib.sh` | 공통 함수: `.env`에서 필요한 키만 읽기(파일을 `source`하지 않음), 텔레그램 알림 발송(제목은 호출자가 넘기는 `[서버] …`, 같은 `.env` 의 `APP_ENV` 가 `prod` 면 `[PROD] `, `dev` 면 `[DEV] ` 접두어; 대상: `TELEGRAM_CHAT_ID_TEST`(DEV 채널), 비어 있으면 `TELEGRAM_CHAT_ID_ALERT` — `TELEGRAM_BOT_TOKEN` 이 없거나 두 Chat ID 가 모두 비면 표준 오류에만 기록) |
| `ops/install-systemd.sh` | `sudo <배포 경로>/ops/install-systemd.sh --env prod\|dev`: 유닛을 `/etc/systemd/system/`에 복사(`User=`는 sudo 사용자로 치환) → `daemon-reload` → 타이머 `enable --now`. `prod`는 백업 + 호스트 점검(없으면 `age` 설치), `dev`는 호스트 점검만. 재실행 안전 |
| `ops/systemd/wangbijib-backup.{service,timer}`, `ops/systemd/wangbijib-check-host.{service,timer}` | 백업 매일 `04:00 Asia/Seoul`(`Persistent=true`, `prod` VM만 활성화), 호스트 점검 부팅 2분 후부터 **5분** 간격(`prod`·`dev` VM 모두). `Type=oneshot`, `User=ubuntu`(앱 사용자, docker 그룹) |

- **시크릿 분리:** 스크립트에는 시크릿이 없으며 앱과 같은 VM 환경 파일(`<배포 경로>/.env`, `chmod 600`, Git 미추적)에서 `R2_*` 자격증명·버킷명, `BACKUP_AGE_PUBLIC_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID_TEST`·`TELEGRAM_CHAT_ID_ALERT`를 읽는다(템플릿은 `.env.example` 하나). `dev` VM은 백업을 하지 않으므로 `R2_*`·`BACKUP_AGE_PUBLIC_KEY`를 비운다.
- **배포:** CI 배포 잡은 `ops/`를 VM의 `<배포 경로>/ops/`로 **복사만** 한다(유닛 설치·시작 없음, 배포 계정은 sudo를 쓰지 않음). 타이머는 운영자가 최초 1회 `sudo <배포 경로>/ops/install-systemd.sh --env prod|dev`로 설치하며, 유닛 파일이 바뀐 경우에만 같은 명령을 다시 실행한다. 스크립트 본문 변경은 유닛이 `<배포 경로>/ops/*.sh`를 직접 실행하므로 다음 실행부터 자동 반영된다. `<배포 경로>/.env`는 배포 대상이 아니다.
- **공개 저장소 보안 규칙:** 저장소가 Public이므로 스크립트는 `set -euo pipefail`을 사용하고 `set -x`를 금지하며, 시크릿을 `echo`·로그·텔레그램 본문에 출력하지 않는다. 버킷명·키 등 환경 고유 값은 VM의 `<배포 경로>/.env`에만 둔다.

---

## 6. 트랜잭션 이메일 및 결제 연동

### 6.1 트랜잭션 이메일 발송 (Brevo)

- **사용 서비스:** **Brevo** (일 300통 무료 티어, DKIM/DMARC 도메인 인증 및 바운스 Webhook 지원)
- **교체 가능성:** 백엔드에 `EmailProviderPort` 인터페이스를 추상화해 향후 발송량 증가나 정책 변경 시 **AWS SES / Resend** 등으로 비즈니스 로직 수정 없이 교체 가능하다.
- **제외 대안:**
  - 기존 매장 Gmail(`wangbijib@gmail.com`) 직접 발송: 일 500통 한도, 스팸 오탐 시 업무 계정 정지 리스크, `@gmail.com` 발신 노출
  - 자체 메일 서버(Postfix 등): OCI 기본 25번 포트 차단 및 신규 IP 평판 부족으로 스팸함 직행
- **발신 / 회신 분리:**
  - `From`: `Wangbijib Reservation <noreply@wangbijib-restaurant.com>` (Brevo API 발송)
  - `Reply-To`: `wangbijib@gmail.com` (고객 회신은 기존 매장 메일함으로 수신)
- **검증 절차:** 실제 배포 전 Gmail, iCloud, Outlook 계정으로 테스트 메일을 발송해 DKIM/DMARC 통과 및 받은편지함 정상 수신 여부를 확인한다.

### 6.2 결제 연동 (PayPal Business) 및 PG 추상화

- **1순위 연동:** PayPal Business REST API + JS SDK(`Debit or Credit Card` 인라인 카드 폼, `intent: "AUTHORIZE"`) — 게스트 Visa/Master 카드결제 지원(`PayPal Account Optional` 활성화 필수, 사업자 KYC 완료 필요).
- **정책 연계:** Authorization 홀드는 최대 29일 유지되며, 한국 PayPal Business 계정은 USD·해외 발급 카드 전용으로 동작한다. 본 서비스는 외국인 타겟(국내 고객은 캐치테이블·네이버예약 별도 운영)이며 PayPal 이 결제사로 켜져 있는 동안은 전 지점 공통 최대 예약 가능 기간(`booking_policy.max_advance_days`, 기본 21일·상한 30일)을 **21일(3주) 이하** 로 제한하므로 장기 재승인 및 국내 카드 분기가 불필요하다.
- **결제사 매입 및 지점 정산:** 노쇼 확정(100%), 고객 늦은 취소 자동 승인(D-2 50% / D-1·당일 100%), 관리자 취소 선택 승인(`CAPTURE_50`/`CAPTURE_100`)으로 발생하는 모든 `Capture` 금액은 **사용 중인 결제사(PayPal·Stripe)로 매입** 되며, PayPal `Capture` 응답의 `seller_receivable_breakdown`에서 추출한 `provider_fee`와 `net_amount`를 DB에 저장해 본사가 각 지점에 **결제 수수료를 제외한 순수령액(`net_amount`) 기준으로 정산** 한다(수수료는 지점 부담).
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
| **`dev` 대상 PR 생성 / 업데이트** | (문서 전용 PR 은 `test` 잡 skip) `shellcheck`(`ops/*.sh`) → `typecheck` → `Vitest(Unit + Testcontainers Integration)` → OpenAPI drift 검증(`pnpm openapi:check`) → Docker 빌드 검증 | GitHub Actions(`lint` → `typecheck` → `build`) + Cloudflare Pages PR Preview URL 자동 생성 |
| **`dev` 브랜치 머지** | 테스트는 다시 돌리지 않고(아래 **테스트 실행 시점** ) 바로 `linux/arm64` 이미지 빌드 → GHCR 푸시(`:dev-<sha>`, `:dev`) → **Tailscale OAuth client** (`tag:ci-dev`)로 사설망 합류 → **`dev` VM** SSH 접속 → `docker compose pull api-dev` → DB 마이그레이션(`docker compose run --rm --no-deps api-dev node dist/scripts/migrate.js`) → `API_DEV_TAG=dev-<sha> docker compose up -d api-dev` → `https://dev-api.wangbijib-restaurant.com/health` 검증 | Cloudflare Pages `dev` 브랜치 자동 빌드 및 `dev-booking.` / `dev-admin.` 배포 |
| **`main` 브랜치 머지** | 테스트는 다시 돌리지 않고(아래 **테스트 실행 시점** ) `linux/arm64` 이미지 빌드 → GHCR 푸시(`:<sha>`, `:latest`) → **Tailscale OAuth client** (`tag:ci-prod`)로 사설망 합류 → **`prod` VM** SSH 접속 → `docker compose pull api-prod` → DB 마이그레이션(`docker compose run --rm --no-deps api-prod node dist/scripts/migrate.js`) → `API_PROD_TAG=<sha> docker compose up -d api-prod` → `https://api.wangbijib-restaurant.com/health` 검증 | Cloudflare Pages `main` 브랜치 자동 빌드 및 `booking.` / `admin.` 배포 |

- **테스트 실행 시점 (2026.12.18 변경, 3개 Repository 공통):** 테스트(CI, `ci.yml` 의 `test` 잡)는 `dev` 로 향하는 PR 에서만 돈다. `dev` 머지 후에는 다시 돌리지 않고 바로 배포하며(`deploy.yml` 에 테스트 잡 없음), 릴리스 PR(`dev` → `main`)과 `main` 배포에서도 돌리지 않는다. 머지 결과물이 PR 에서 검사한 코드와 같도록 `dev` 룰셋이 **필수 상태 체크(`test`) + 최신 브랜치 필수(strict)** 를 건다 — PR 브랜치가 `dev` 최신을 포함해야만 머지할 수 있어, 여러 PR 이 겹쳐도 테스트 안 된 조합이 `dev` 에 들어가지 않는다. `main` 에는 `dev` 에서 통과한 코드만 들어가므로 `main` 에 직접 올린 변경은 검사 없이 운영에 배포된다 — `main` 에는 `dev` 를 거친 것만 합친다. booking·console 레포도 같은 방식이다(PR 에서만 테스트, `changes` 잡, `dev` 배포 시 재실행 없음, `dev` 룰셋 필수 체크 + 최신 브랜치 필수).
- **운영 배포 순서 검사 (2026.12.31, 3개 Repository 공통):** `main` 대상 PR 에서 `release-gate.yml` 이 api·console·booking 을 모두 조회해, 하나라도 `dev` 대상 PR 이 열려 있거나(Dependabot 제외) 마지막 `dev` 배포가 성공이 아니면 최대 30분 기다렸다가 실패한다. `main` 룰셋의 필수 상태 체크라 통과해야 머지할 수 있다. 한 저장소만 급히 배포할 때는 PR 에 `단독 배포` 라벨을 붙이면 건너뛴다. 저장소가 공개라 기본 토큰으로 조회하며, 비공개로 바꾸면 조회용 토큰이 필요하다.
- **문서만 바뀐 변경은 건너뜀 (2026.12.18):** `ci.yml` 은 필수 체크가 대기 상태로 묶이지 않도록 모든 `dev` 대상 PR 에서 실행되고, 앞단 `changes` 잡이 PR 의 바뀐 파일(`git diff base...head`)이 전부 마크다운(`*.md`)·`docs/` 이면 `test` 잡을 skip 한다(skip 은 필수 체크 통과로 간주). `deploy.yml`(`dev`/`main` push)은 `paths-ignore: ['**/*.md', 'docs/**']` 라 문서 전용 머지는 배포(이미지 빌드·롤아웃·텔레그램 알림)를 하지 않는다. `.dockerignore` 가 `docs`·`*.md` 를 이미지에서 빼므로 런타임 변화가 없고, 코드가 `docs/` 를 읽지 않는다(`openapi.json` 은 루트라 대상 아님). 코드가 하나라도 섞이면 평소대로 전부 돈다.
- **구현 파일:** `.github/workflows/ci.yml`(PR 검증), `.github/workflows/deploy.yml`(배포·롤백), `Dockerfile`, `compose.dev.yml` / `compose.prod.yml`(VM `<배포 경로>/`로 복사), `deploy/caddy/Caddyfile.{dev,prod}`(VM `<배포 경로>/Caddyfile`로 복사). 서버 DB 접속 주소는 compose가 `DB_*` 값으로 조립하므로(`postgres-<env>` 호스트) 서버 `.env`의 `DB_PASSWORD`는 URL에 그대로 쓸 수 있는 문자(영숫자·hex)로 만든다. GitHub Environments `dev`/`prod`에 Secrets `TS_OAUTH_CLIENT_ID`·`TS_OAUTH_SECRET`·`DEPLOY_SSH_KEY`·`TELEGRAM_BOT_TOKEN`·`TELEGRAM_DEPLOY_CHAT_ID`, Variables `DEPLOY_HOST`·`PUBLIC_HOST`를 둔다.
- **배포 결과 텔레그램 알림:** `deploy.yml`의 `notify` 작업이 배포 결과(성공 / 배포 실패·롤백)를 `[배포]` 분류 제목으로 발송한다(DEV 채널 제목 규칙, [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 1.3절). 메시지(HTML)는 4줄이다: ① `[DEV] ✅ [배포] API - 성공` (운영 `[PROD]`, 실패는 `❌ [배포] API - 실패 (롤백 확인 필요)`) ② PR 제목 뒤에 `(#번호)` — 괄호는 링크에서 빼고 `#번호`에만 PR 링크 ③ `실행자: <계정> · <짧은 SHA>` ④ `실행 로그 보기`(Actions 실행 링크). PR 번호·제목은 GitHub API(`commits/<sha>/pulls`) 한 번으로 찾고, PR이 없으면(수동 실행·직접 push) 커밋 제목을 대신 쓰며 그 제목이 `(#번호)`로 끝날 때만 링크를 붙인다. 제목은 잘라내지 않고, 끝의 `(#번호)`는 링크와 겹치지 않게 떼어 내며, HTML 이스케이프한다. 제목·커밋 메시지는 환경 변수로만 넘기고 셸 코드에 끼워 넣지 않는다. booking·console 레포의 `deploy.yml`도 같은 형식이다(대상명 `Booking`·`Console`). 수신 채널은 환경별 시크릿 `TELEGRAM_DEPLOY_CHAT_ID`로 정하며, 현재는 `dev`·`prod` 모두 테스트 채널(`TELEGRAM_CHAT_ID_TEST`)이다(추후 개발자 전용 개발 알림 채널로 교체 예정, 매장·본사 채널로는 보내지 않음). 시크릿이 없으면 발송을 건너뛴다.
- **호스트 스크립트 동기화 (`api` 레포 배포 잡 공통):** 배포 잡은 `ops/`를 VM `<배포 경로>/ops/`로 복사만 하고, systemd 유닛 설치·갱신은 운영자가 `ops/install-systemd.sh`로 수동 실행한다(5.3절). 서버 전용 `<배포 경로>/.env`는 덮어쓰지 않는다.
- **Expand-Contract 무중단 DB 마이그레이션 규율:**
  - `drizzle-kit` 마이그레이션은 기존 실행 중인 API 컨테이너가 즉시 깨지지 않도록 **Expand(신규 컬럼·테이블 추가, nullable 허용, `CREATE INDEX CONCURRENTLY`)** 단계를 먼저 배포한다.
  - 구버전 컨테이너 교체 완료 및 안정화 확인 후 후속 배포에서 **Contract(구 컬럼 제거, `NOT NULL` 제약 강화)** 를 수행한다. 이로써 배포 실패 시 이전 이미지 태그로 즉시 롤백해도 스키마 호환성이 유지된다.
  - 예: `0028_booking_policy`(0.26.0)는 `booking_policy` 를 만들고 채우기만 하고, 더 이상 읽지 않는 `branches` 의 네 열(`booking_cutoff_hours`·`modify_cutoff_minutes`·`cancel_cutoff_minutes`·`max_advance_days`)은 남겨 둔다. 롤백된 0.25.x 이미지가 그 열을 조회하기 때문이다. 0.26.0 도 지점 행 전체를 조회하므로 Contract 도 두 번에 나눈다: 다음 릴리스는 Drizzle 스키마에서만 열을 지우고 DROP 마이그레이션은 만들지 않으며, 그 다음 릴리스에서 DROP 한다. (api 1.4.0 이 Drizzle 스키마에서 지웠고 DROP 은 릴리스 2 — [data-model.md](data-model.md) 10절.)
  - 이름 변경도 같은 규율이다(api 1.4.0, data-model.md 10절): 새 이름 열·값을 추가하고 새 코드가 옛 이름도 함께 읽는 릴리스 1 → 옛 이름 행을 바꾸고 옛 열·옛 이름 허용을 지우는 릴리스 2(오너 결정으로 두 번에 나눔; 릴리스 2 직후 롤백은 수동 조치 필요). 구 컨테이너가 모르는 값을 만나 조용히 넘어가는 경우(예: 1.3.0 outbox 처리기는 모르는 작업 유형을 실행 없이 `DONE` 처리)에는 새 값을 쓰기 시작하는 것도 한 릴리스 늦춘다.
- **롤백 정책 (`wangbijib-rms-api`):** 배포 전 현재 실행 중인 이미지 태그를 기록하고, `/health` 검증 실패 시 `API_PROD_TAG=<이전 태그> docker compose up -d api-prod`로 즉시 롤백한다. (`api-dev`와 `api-prod`는 서로 다른 VM에서 실행되므로 상호 영향 없이 개별 배포·롤백 가능)
- **ARM 네이티브 빌드:** Public 레포지토리이므로 GitHub Actions 무료 `ubuntu-24.04-arm` 러너를 사용해 QEMU 에뮬레이션 없이 `linux/arm64` 이미지를 빠르게 빌드한다.
- **Node 런타임 고정 (v0.9.2):** API 이미지는 정확한 버전 태그 `node:22.24.0-alpine3.25`(`Dockerfile` 빌드·실행 단계 모두)를 쓰고, CI `setup-node` 는 `.nvmrc`(`22.24.0`)를 읽어 같은 버전으로 테스트한다(`package.json` `engines` 는 `>=22 <23` 범위 유지). 떠 있는 태그(`node:22-alpine`)는 다시 빌드할 때마다 Node·Alpine이 말없이 바뀔 수 있어 쓰지 않는다. 버전은 보안 릴리스 등 필요할 때 의도적으로, 별도 PR로 `Dockerfile`·`.nvmrc` 를 함께 올리고 Node 릴리스 노트를 확인한다.
- **외부 API 연결 (v0.9.2):** 컨테이너에는 IPv6 경로가 없고, 운영 VM에서 유럽(`api.telegram.org`)까지 TCP 연결이 약 250ms 걸린다. 서버는 시작 시 Node happy eyeballs 주소당 연결 대기를 250ms에서 2.5초로 늘린다(장애 기록·텔레그램 재시도 규칙은 [notification-and-template-policy.md](../policies/notification-and-template-policy.md) 3.1절).
- **시크릿 및 배포 권한 분리:** GitHub Environments(`dev`, `prod`)에서 배포 대상 VM(Tailscale 호스트명)·서비스(`api-dev` vs `api-prod`)·Tailscale 태그(`tag:ci-dev`→`tag:dev-vm`, `tag:ci-prod`→`tag:prod-vm`만 ACL 허용) 및 SSH 배포 키를 분리해 `dev` 워크플로우가 `prod` VM에 접속할 수 없도록 제한한다.

### 7.2 모니터링 및 알림

- **헬스체크 엔드포인트:** `GET https://api.wangbijib-restaurant.com/health` (API 프로세스 + PostgreSQL 연결 확인)
- **외부 업타임 체크:** UptimeRobot 등 무료 모니터링으로 5분 간격 `/health` 점검 및 장애 시 이메일 + UptimeRobot 앱 푸시 알림(텔레그램 연동은 유료라 연결 안 함, 사용자 결정 2026.12.18)
- **서버 자원 및 백업 점검:** 호스트 스크립트(`ops/check-host.sh`·`ops/backup-db.sh`, 5.3절)로 디스크 사용률(80% 이상 경고), 컨테이너 비정상 재시작, 일일 R2 암호화 백업 실패 시 DEV 채널(서버 `.env`의 `TELEGRAM_CHAT_ID_TEST`, 비어 있으면 `TELEGRAM_CHAT_ID_ALERT`)에 `[서버]` 제목으로 즉시 알림 발송
- **구조화 로그 점검:** Pino JSON 로그(PII 레닥션 적용)를 `docker compose logs`로 조회하며 `requestId` 기준으로 요청·결제·Webhook·배치 흐름을 추적한다.

---

## 8. 구축 전 체크리스트

- [x] Squarespace Domains 기존 DNS 레코드 현황 확인 (`Squarespace Defaults`만 존재, MX/SPF 없음 — 당시 기준, SPF는 2026.12.18 추가)
- [x] 트랜잭션 이메일 서비스 선정 ( **Brevo**, `EmailProviderPort` 추상화)
- [x] 고객 회신(`Reply-To`)용 매장 Gmail 주소 지정 (`wangbijib@gmail.com`)
- [x] Oracle Cloud `ap-tokyo-1` 리전 VM 2대 생성(`prod` 1 OCPU / 6GB / 100GB, `dev` 1 OCPU / 6GB / 50GB, PAYG 계정) 및 VM별 Reserved IP 확보
- [x] 두 VM 스왑 2GB, 시간대 `Asia/Seoul`, Docker 설치
- [x] 두 VM Tailscale 설치(tailnet 소유자는 왕비집 계정, 담당자 개인 계정은 멤버 초대), 키 만료 비활성화, 서버 `iptables`(`rules.v4`) 80·443 허용 및 공인 22번 차단
- [x] OCI Security List에서 TCP `22` 인바운드 규칙 삭제, TCP `80`·`443` 허용 확인
- [x] `<배포 경로>/.env`에 `COMPOSE_FILE` 지정
- [x] DNS `api` → `prod` VM IP, `dev-api` → `dev` VM IP A 레코드 등록
- [x] Tailscale 태그 4개(`tag:prod-vm` / `tag:dev-vm` / `tag:ci-prod` / `tag:ci-dev`)·ACL 설정, 서버 2대 태그 부착
- [x] GitHub Actions용 Tailscale OAuth client 발급 (CI 작업 시)
- [x] Cloudflare R2 버킷 생성, 30일 Lifecycle Rule 설정, R2 API 토큰 및 `age` 암호화 키 발급(비밀키 오프라인 보관)
- [x] PayPal Business 계정 KYC 완료, `PayPal Account Optional` 활성화
- [x] PayPal Webhook URL(`https://api.wangbijib-restaurant.com/api/v1/webhooks/paypal`) 등록 (구독 이벤트: `CHECKOUT.ORDER.APPROVED`, `PAYMENT.AUTHORIZATION.CREATED`, `PAYMENT.AUTHORIZATION.VOIDED`, `PAYMENT.AUTHORIZATION.EXPIRED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`, `PAYMENT.CAPTURE.REFUNDED`) — PayPal Live Webhook 등록 완료(운영은 Stripe 사용, PayPal 꺼 둠)
- [x] 서버별(`prod`·`dev`) `seed/telegram-channels.local.json`을 운영자가 직접 작성(`chmod 600`) 후 `scripts/seed.ts` 실행 → 콘솔 설정 "텔레그램" 탭에서 `HQ`·`ALERT`·지점별 Chat ID 반영 확인 (미입력 지점은 본사 예약 채널 단독 발송)
- [x] 운영·dev 서버 `.env` 에 `TELEGRAM_CHAT_ID_TEST`(DEV 방) 이미 설정됨 — 사용자 확인 2026.12.18 (v1.2.0 부터 운영 서버의 기술 경보·호스트 스크립트 경보가 이 채널로 감)
- [x] `prod` VM `<배포 경로>/.env`에 `R2_*`, `BACKUP_AGE_PUBLIC_KEY`, `TELEGRAM_CHAT_ID_ALERT`(DB `ALERT` 값과 동일) 입력(`dev` VM은 `TELEGRAM_CHAT_ID_ALERT`만) 후 `sudo <배포 경로>/ops/install-systemd.sh --env prod|dev`로 `ops/systemd` 타이머 설치·활성화 확인 — prod 완료(2026.12.07부터 매일 R2 업로드). dev VM 은 호스트 점검 타이머 설치(2026.12.18, `--env dev`)
- [x] 공공데이터포털 한국천문연구원 특일정보 API 활용신청 및 서비스키(`DATA_GO_KR_SERVICE_KEY`) 발급
- [ ] 웹 푸시 VAPID 키(api 1.5.0): 환경마다 `npx web-push generate-vapid-keys` → `dev`·`prod` 서버 `<배포 경로>/.env` 에 `VAPID_PUBLIC_KEY`·`VAPID_PRIVATE_KEY`·`VAPID_SUBJECT`(`mailto:wangbijib@gmail.com`) 입력 후 `<배포 경로>/ops/restart-api.sh` 실행(API 컨테이너 재생성) — 사용자
- [x] Brevo 도메인 인증 DNS 등록 (`brevo-code`, DKIM 2개, DMARC — `Authenticated`)
- [x] Stripe Webhook URL(`https://api.wangbijib-restaurant.com/api/v1/webhooks/stripe`) 등록 (구독 이벤트: `payment_intent.amount_capturable_updated`, `setup_intent.succeeded`, `payment_intent.canceled`, 서명 비밀값 `STRIPE_WEBHOOK_SECRET`) — prod 등록 완료(2026.12.14). api 1.15.0 배포 뒤 `charge.refunded` 추가 필요([setup-checklist.md](../checklists/setup-checklist.md))
- [x] Brevo 바운스 Webhook URL(`https://api.wangbijib-restaurant.com/api/v1/webhooks/brevo`) 등록 — prod 수신 확인 2026.12.07
- [x] `admin.wangbijib-restaurant.com` 추가 보호 필요 여부 검토 (기본 로그인 외 IP 제한 또는 Cloudflare Access 적용 여부) — 적용 안 함(사용자 결정 2026.12.18): OAuth 로그인·관리자 승인·역할 권한·API 세션 검사로 충분, `admin.` 은 정적 파일만 제공
