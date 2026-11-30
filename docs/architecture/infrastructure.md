# Wangbijib RMS — 인프라 상세설계

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 인프라 상세설계  
**버전:** Draft 0.10  
**최근작성일:** 2026.11.30 15:23:10  
**상위 문서:** [README.md](../../README.md)

---

## 1. 인프라 구성 개요

기존 Squarespace 홈페이지(`https://www.wangbijib-restaurant.com/`)와 Squarespace Domains DNS를 그대로 유지하면서, 신규 예약 시스템은 **프론트엔드(Cloudflare Pages) + 백엔드/DB(Oracle Cloud 단일 VM)** 분리 구조로 구축한다.

```mermaid
flowchart LR
    subgraph DNS["Squarespace Domains DNS (wangbijib-restaurant.com)"]
        D_Root["www / @ (기존 유지)"]
        D_Book["booking. (CNAME)"]
        D_Admin["admin. (CNAME)"]
        D_Api["api. (A Record)"]
        D_Mail["TXT (SPF / DKIM / DMARC)"]
    end

    subgraph CF["Cloudflare Pages"]
        BookWeb["wangbijib-rms-booking (고객 예약)"]
        AdminWeb["wangbijib-rms-console (관리자)"]
    end

    subgraph OCI["Oracle Cloud VM (Ubuntu LTS)"]
        Caddy["Caddy (HTTPS / Reverse Proxy)"]
        Api["Node.js API (localhost:3000)"]
        PG[("PostgreSQL (127.0.0.1:5432)")]
    end

    ExtEmail["트랜잭션 이메일 API (Brevo / Resend)"]
    PayPal["PayPal Business API (가승인 홀드 / Webhook)"]
    R2[("외부 백업 스토리지 (Cloudflare R2)")]

    D_Book --> BookWeb
    D_Admin --> AdminWeb
    D_Api --> Caddy

    BookWeb -->|"HTTPS API"| Caddy
    BookWeb -.->|"JS SDK 인라인 카드 폼"| PayPal
    AdminWeb -->|"HTTPS API"| Caddy
    Caddy --> Api
    Api --> PG
    Api --> ExtEmail
    Api -->|"Authorize / Void / Capture"| PayPal
    PayPal -.->|"Webhook"| Caddy
    PG -.->|"일일 pg_dump"| R2
```

---

## 2. 도메인 및 DNS 설계 (Squarespace Domains)

기존 네임서버(Squarespace Domains)를 유지하고 `Custom Records`에 서브도메인 및 이메일 인증 레코드만 추가한다.

현재 `wangbijib-restaurant.com` DNS에는 `Squarespace Defaults`(`A @`, `CNAME www`, `HTTPS @`)만 존재하며 별도의 메일 서버(MX)나 SPF 레코드가 없다. 기존 `Squarespace Defaults`는 수정하지 않고 그대로 유지한다.

### 2.1 신규 추가 레코드

| 호스트(Host) | 타입 | 대상(Value) | 용도 |
|---|---|---|---|
| `booking` | `CNAME` | `<booking-project>.pages.dev` | 고객용 예약 웹사이트 |
| `admin` | `CNAME` | `<admin-project>.pages.dev` | 관리자 대시보드 |
| `api` | `A` | `<Oracle VM 공인 IPv4>` | 백엔드 REST API |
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
| Custom Domain | `booking.wangbijib-restaurant.com` | `admin.wangbijib-restaurant.com` |
| Root Directory | `/` (레포 루트) | `/` (레포 루트) |
| Build Command | `pnpm build` (또는 `npm run build`) | `pnpm build` (또는 `npm run build`) |
| Build Output Directory | `dist` | `dist` |
| 주요 환경변수 | `VITE_API_BASE_URL=https://api.wangbijib-restaurant.com`, `VITE_PAYPAL_CLIENT_ID` | `VITE_API_BASE_URL=https://api.wangbijib-restaurant.com` |
| 배포 트리거 | `main` 브랜치 푸시 시 자동 배포 (PR Preview 활성화) | `main` 브랜치 푸시 시 자동 배포 |

- SPA 라우팅(`/r/:token` 등) 지원을 위해 빌드 출력에 `_redirects` (`/* /index.html 200`)를 포함한다.

---

## 4. 백엔드 및 DB 서버 (Oracle Cloud Infrastructure)

### 4.1 서버 스펙 및 기본 환경

- **인스턴스:** Oracle Cloud Always Free `VM.Standard.A1.Flex` (ARM, 예: 2 OCPU / 12GB RAM 기준 여유 구성) 우선 검토
  - 리전 가용성 문제로 ARM 생성이 지연될 경우 리전/가용성 도메인(AD) 확인 또는 유료 Pay-As-You-Go 전환(Always Free 범위 내 과금 없음) 검토
- **OS:** Ubuntu 24.04 LTS
- **리전:** `ap-tokyo-1` (도쿄, 홈 리전 확정 — 서울 기준 약 30~35ms, 해외 고객 접속 안정적)
- **고정 IP:** OCI Reserved Public IP 할당 (재부팅 시 IP 변경 방지)

### 4.2 네트워크 및 방화벽 정책

OCI Security List(또는 NSG)와 서버 내부 `ufw` 양쪽에서 최소 포트만 개방한다.

| 포트 | 프로토콜 | 허용 대상 | 용도 |
|---|---|---|---|
| `80` | TCP | `0.0.0.0/0` | HTTP → HTTPS 리다이렉트 및 ACME 인증 |
| `443` | TCP | `0.0.0.0/0` | HTTPS (`api.wangbijib-restaurant.com`) |
| `22` | TCP | 관리자 고정 IP (또는 Tailscale/VPN) | SSH 접속 (패스워드 로그인 비활성화, 키 인증만 허용) |
| `3000` | TCP | `127.0.0.1` 전용 (외부 차단) | Node.js API 프로세스 |
| `5432` | TCP | `127.0.0.1` 전용 (외부 차단) | PostgreSQL |

### 4.3 리버스 프록시 (Caddy)

Nginx 대비 Let's Encrypt HTTPS 인증서 자동 발급·갱신이 단순한 **Caddy**를 사용한다.

```caddyfile
api.wangbijib-restaurant.com {
    encode gzip zstd

    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        -Server
    }

    reverse_proxy 127.0.0.1:3000
}
```

- CORS 허용 Origin은 Node.js API에서 `https://booking.wangbijib-restaurant.com`과 `https://admin.wangbijib-restaurant.com`만 명시적으로 허용한다.
- Rate Limiting은 API 애플리케이션 레벨(IP/엔드포인트별 제한)과 필요 시 Cloudflare Turnstile(예약 생성·관리 링크 재발송 폼)을 조합한다.

### 4.4 API 프로세스 운영 (`systemd`)

- Node.js API는 `systemd` 서비스(`wangbijib-api.service`)로 등록해 장애 시 자동 재시작(`Restart=always`)되도록 한다.
- 환경변수(`.env`)는 서버 내 전용 권한(`chmod 600`) 파일로 관리하며 Git 저장소에 커밋하지 않는다. (DB 접속 정보, 이메일 API 키, `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` / `PAYPAL_WEBHOOK_ID` 포함)
- PayPal Webhook 엔드포인트(`POST https://api.wangbijib-restaurant.com/webhooks/paypal`)는 PayPal 서명 검증을 필수로 수행한다.
- 로그는 `journald`로 수집하고 보관 용량 상한(`SystemMaxUse`)을 설정해 디스크 고갈을 방지한다.

---

## 5. PostgreSQL 운영 및 백업

### 5.1 기본 설정

- Oracle VM 로컬에 PostgreSQL 16+ 설치, `listen_addresses = 'localhost'`로 외부 접속 차단
- 애플리케이션 전용 DB 계정 생성 (슈퍼유저 사용 금지)
- DB 타임존은 UTC(`TIMESTAMPTZ`) 기준 저장, 예약 날짜·슬롯 시간은 `Asia/Seoul (KST)` 비즈니스 기준으로 처리

### 5.2 자동 백업 및 복구

단일 VM 장애 시 데이터 유실을 막기 위해 외부 오브젝트 스토리지(Cloudflare R2 무료 티어 등)로 일일 백업을 전송한다.

- **백업 주기:** 매일 새벽 `04:00 KST` (`cron` 또는 `systemd timer`)
- **백업 방식:** `pg_dump --format=custom` → 압축 → 외부 스토리지 업로드 (`s3` 호환 CLI / `rclone`)
- **보관 정책:** 최근 30일 보관 후 자동 삭제 (Lifecycle Rule)
- **복구 검증:** 분기 1회(최초 전환 전 1회 필수) 임시 DB에 덤프를 복원해 무결성 확인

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
- **제약사항:** Authorization 홀드는 최대 29일(자금 보증 3일) 유지되며, 한국 PayPal Business 계정은 USD·해외 발급 카드 기준으로 동작한다(30일 이상 장기 예약 재승인/안내 및 국내 고객 단체예약 계좌이체 분기 필요).
- **확장성:** 백엔드에 `PaymentProvider` 인터페이스를 추상화해 향후 한국 해외PG(Eximbay / PortOne 등) 기반 WeChat Pay·Alipay·Line Pay·카드 빌링키로 확장·교체 가능하도록 설계한다.

### 6.3 3-Repo 계약 관리 (OpenAPI 3.1)

- `wangbijib-rms-api`에서 OpenAPI 3.1 스펙(`/openapi.json`)을 자동 생성해 단일 계약 기준(SSOT)으로 삼고, `wangbijib-rms-booking`과 `wangbijib-rms-console`은 `openapi-typescript`로 타입을 동기화한다.

---

## 7. 배포 파이프라인 및 모니터링

### 7.1 배포 방식

- **프론트엔드 (`wangbijib-rms-booking`, `wangbijib-rms-console`):** 각 Repository에 연결된 Cloudflare Pages에서 `main` 머지 시 자동 배포
- **백엔드 (`wangbijib-rms-api`):** GitHub Actions 워크플로우에서 `main` 머지 시 테스트/빌드 후 SSH로 Oracle VM 배포 → DB 마이그레이션 실행 → `systemctl restart wangbijib-api` → `/health` 응답 검증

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
