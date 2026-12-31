# Wangbijib RMS — 외부 계정 · 인프라 · 오픈 전 준비 체크리스트

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 세팅 · 오픈 준비 체크리스트  
**문서버전:** Draft 0.49
**최근작성일:** 2026.12.31 17:12:39
**상위 문서:** [README.md](../../README.md)

> 공개 저장소 문서이므로 API 키·비밀번호·chat ID·내부 IP·키 파일 경로 등 민감 정보는 기록하지 않는다. 실제 값은 로컬 `.env` / 서버 `<배포 경로>/.env`에만 보관한다.

---

## 1. 외부 심사 · 인증 연동

- [x] **메일 로고 주소 (2026.12.14)** — api 서버 `.env` 의 `API_BASE_URL`(필수, `/api/v1` 포함 — dev `https://dev-api.…/api/v1`, prod `https://api.…/api/v1`, 콘솔·예약 사이트의 `VITE_API_BASE_URL` 과 같은 값). dev·prod 설정 완료.
- [x] **Stripe 연동 (선택, 2026.12.14 추가)** — Stripe 로도 예약금을 받으려면: ① api 서버 `.env` 에 `STRIPE_SECRET_KEY`(`sk_…`)·`STRIPE_WEBHOOK_SECRET`(`whsec_…`) 설정 후 재시작 ② Stripe 대시보드에서 웹훅 엔드포인트 `https://<api 도메인>/api/v1/webhooks/stripe` 등록(이벤트 `payment_intent.amount_capturable_updated`, `payment_intent.canceled`, `setup_intent.succeeded` (Stripe 제한 키를 쓰면 `Customers`·`SetupIntents`·`PaymentIntents` Write, `Payment Methods` Read 권한 필요)) ③ booking 저장소 GitHub 변수 `VITE_STRIPE_PUBLISHABLE_KEY`(`pk_…`) 설정 후 재배포 ④ 콘솔 `운영설정 > 결제 연동 관리` 에서 `연동 확인 후 켜기` ⑤ 테스트 모드 키로 가승인·해제·승인·환불·웹훅을 먼저 검증 — *(2026.12.15 기준: ①~④ 운영 완료 — 웹훅은 prod·dev 엔드포인트에 이벤트 등록, 운영 예약 사이트에 라이브 공개 키 반영 확인, 2026.12.14 운영에서 켜고 실카드로 카드 저장·날짜 변경·자동 가승인·가승인 완료 메일·즉시 가승인·고객 취소 50% 부분 승인 확인. ⑤ 테스트 모드 선검증 기록은 없음. 환불·3-D Secure 카드·노쇼 전액 승인은 운영 실카드로 확인(사용자 확인 2026.12.17). 현재 운영 결제사는 Stripe, PayPal 꺼 둠 — [dev-checklist.md](dev-checklist.md) 5절)*
  - [ ] **웹훅 이벤트 `charge.refunded` 추가 (api 1.15.0, 사용자)** — Stripe 대시보드의 prod·dev 웹훅 엔드포인트에 추가한다. 추가하지 않으면 Stripe 대시보드에서 직접 한 환불이 시스템에 반영되지 않는다. 배포한 뒤에 추가한다(그 전 버전은 결제자 이름·이메일이 든 이벤트를 그대로 저장한다). Stripe 제한 키를 쓰면 `Charges`·`Balance` Read 권한도 필요하다.
- [x] **PayPal Business 계정 확인 및 앱 생성** *(2026.12.02 완료)*
  - 기존 실운영 비즈니스 계정 확인 (KYC 제한 없음, 기존 연동 앱 유지)
  - `웹사이트 기본 설정` → `PayPal 계정 선택사항(PayPal account optional)`: **켬(On)** 확인
  - Sandbox 앱 생성: `wangbijib-rms-dev`
  - Live 앱 생성: `wangbijib-rms-prod`
  - Features 설정: `Transaction search`, `JavaScript SDK` 활성화 (나머지 해제)
  - 구현 방식 확정: 한국 비즈니스 계정 기준 표준 JS SDK `Debit or Credit Card` 게스트 카드 폼 + Orders v2 `intent: "AUTHORIZE"`
  - [x] *(Sandbox 2026.12.05 · Live 운영 등록 완료 — 사용자)* Sandbox / Live 각 앱에 Webhook URL 등록 (`https://dev-api.<도메인>/api/v1/webhooks/paypal`, `https://api.<도메인>/api/v1/webhooks/paypal`) — 구독 이벤트: `Checkout order approved`, `Payment authorization created/voided/expired`, `Payment capture completed/denied/refunded`
- [x] **Kakao Developers 설정 및 비즈앱 연동** *(2026.12.02 완료)*
  - 기존 비즈앱 전환 완료된 앱 하위에 전용 플랫폼 키(REST API 키) **`wangbijib-rms-console`** 추가
  - Redirect URI 3개 등록:
    - `https://admin.<도메인>/auth/kakao/callback`
    - `https://dev-admin.<도메인>/auth/kakao/callback`
    - `http://localhost:5173/auth/kakao/callback`
  - `Client Secret` 활성화 및 `카카오 로그인` ON 확인
  - 동의항목: `닉네임`(`profile_nickname`), `프로필 사진`(`profile_image`), `카카오계정(이메일)`(`account_email`, 미등록 시 수집 후 제공 ON) — 모두 **필수 동의**
- [x] **Google Cloud Console OAuth 2.0 설정** *(2026.12.02 완료)*
  - `wangbijib@gmail.com` / 프로젝트 `wangbijib-rms` / 웹 클라이언트 `wangbijib-rms-console` 생성
  - Origins & Redirect URIs 등록 (`admin.`, `dev-admin.`, `localhost:5173`), `Branding`(`<도메인>`) 저장 및 **`In production` 게시 완료**
  - 로컬 `.env`에 Client ID / Secret 기입 준비 완료
- [x] **텔레그램 봇 생성 및 매장 직원 비공개 채널 개설** *(2026.12.02 완료)*
  - `@BotFather` 봇 생성 → `TELEGRAM_BOT_TOKEN` 발급 및 로컬 `.env` 기입 완료
  - 테스트 채널(`TELEGRAM_CHAT_ID_TEST`) · 본사 예약 채널(`HQ`) · 지점별 비공개 채널 개설, 봇 관리자 등록 및 `chat_id` 확보 → 테스트 채널만 로컬 `.env` 기입 (본사·지점 chat ID는 환경변수가 아닌 DB `telegram_channels`·`branches.telegram_chat_id`에 저장)
  - [x] 로컬: `seed/telegram-channels.local.json` 작성(`HQ`·`ALERT`·지점별 chat ID, `chmod 600`, gitignore) 및 로컬 `.env`의 예전 채널 ID 항목 삭제 *(2026.12.04 완료)*
  - [x] 로컬: `pnpm db:seed` 실행 (`src/scripts/seed.ts`) *(로컬 실스택 QA 2026.12.05 가 시드된 지점·채널로 실행됨)*
  - [x] 기존 매장 카톡 단톡방 직원들을 각 지점 텔레그램 채널로 초대 *(완료 — 사용자 확인 2026.12.18)*
  - [x] 시스템알림 채널(`ALERT`, 관리자 운영 `[어드민]`·`[예약]` 알림 — 기술 알림은 v1.2.0 부터 DEV 방) 개설, 봇 관리자 등록 및 `chat_id` 확보 → `seed/telegram-channels.local.json`의 `ALERT`에 기입 *(2026.12.04 완료)*

---

## 2. 클라우드 · 도메인 · 이메일 인프라

- [x] **Oracle Cloud (OCI) VM 2대 확보 (`prod` / `dev` 인스턴스 분리)** *(2026.12.03 완료 — PAYG 전환 후 `ap-tokyo-1` A1 용량 부족으로 1 OCPU / 6GB로 생성, [infrastructure.md](../architecture/infrastructure.md) 4.1절)*
  - 리전/OS: `ap-tokyo-1` / `Canonical Ubuntu 24.04` (ARM `aarch64`)
  - `prod`: `VM.Standard.A1.Flex` 1 OCPU / 6GB, Boot Volume `100 GB` / `10 VPU`
  - `dev`: `VM.Standard.A1.Flex` 1 OCPU / 6GB, Boot Volume `50 GB` / `10 VPU` — 처음에 Oracle Linux 이미지로 잘못 생성되어 Ubuntu 24.04로 새로 만든 뒤 기존 인스턴스 Terminate(부트 볼륨 영구 삭제) *(OS 종류가 다르면 Replace boot volume 불가)*
  - 이미지: `Canonical-Ubuntu-24.04-aarch64-2026.11.05-0` (두 VM 동일), 기본 사용자 `ubuntu`, 인스턴스 생성 시 등록한 SSH 키로 접속
  - Network: 같은 VCN `wangbijib-rms-vcn` · 퍼블릭 서브넷, VM별 **Reserved Public IP** 연결 완료 (`wangbijib-rms-prod-ip`, `wangbijib-rms-dev-ip` — VNIC → IP administration → Primary IP Edit → No public IP 저장 → 다시 Edit → Reserved public IP)
  - Security List 정리 (2026.12.03): 인바운드는 웹(`80`·`443`)만 허용, SSH는 Tailscale 경유만 사용. 생성 시도 중 남은 미사용 VCN 2개는 삭제(라우트 규칙 → 인터넷 게이트웨이 → VCN 순)
  - [x] OCI 콘솔에서 인스턴스 표시 이름 변경: `wangbijib-rms-prod-api`, `wangbijib-rms-dev-api` (VNIC 이름·내부 hostname은 그대로 둬도 무방)
  - [x] OCI Limits 확인(A1 Usage 2 OCPU / 12GB — PAYG라 한도 표시는 `Dynamic`, 무료는 합계 4 / 24) 및 예산 `wangbijib-rms-budget`(월 $1, Actual Spend 1% = $0.01 초과 시 메일, 수신 주소 확인 완료) 설정 *(2026.12.03)*
- [x] **서버 초기 설정 (`prod` / `dev` 각각)** ([infrastructure.md](../architecture/infrastructure.md) 4.1·4.2절)
  - **재구축·이전 시:** 아래 수동 작업은 `ops/setup-host.sh`로 자동화됨 — 서버에 복사 후 `sudo ./setup-host.sh --env prod|dev` → Tailscale SSH 확인 → `sudo ./setup-host.sh --env prod|dev --close-public-ssh`. 이후 Tailscale 키 만료 비활성화·클라우드 방화벽(80·443만)·DNS·`.env`의 나머지 값은 수동
  - [x] 로컬 `~/.ssh/config`에 접속 별칭 등록, 개인키 `chmod 600` *(주의: `chmod`는 반드시 키 파일 경로에만 — 2026.12.03 작업 폴더에서 잘못 실행해 하위 repo 권한이 `drw-------`로 바뀌어 `755`로 복구함)*
  - [x] OS 호스트명: `sudo hostnamectl set-hostname wangbijib-rms-prod-api` / `wangbijib-rms-dev-api`, `/etc/hosts`에 `127.0.1.1 <호스트명>`, `/etc/cloud/cloud.cfg.d/99-hostname.cfg`에 `preserve_hostname: true`
  - [x] 스왑 2GB (`/swapfile`, `/etc/fstab` 등록, `vm.swappiness=10`) — `free -h`로 `Swap: 2.0Gi` 확인
  - [x] `apt update && apt upgrade`, 시간대 `Asia/Seoul`(`timedatectl`), `unattended-upgrades` 동작 확인, 재부팅 불필요 확인
  - [x] Docker 공식 저장소로 Docker Engine·Compose 플러그인 설치, `ubuntu` 사용자 `docker` 그룹 추가, `hello-world` 확인
  - [x] **Tailscale** — tailnet 소유자는 **왕비집 계정** (`wangbijib@gmail.com`), 개인 계정은 Admin 멤버로 초대(담당자 교체 시 초대·제거만 하면 됨)
    - [x] 왕비집 계정으로 Tailscale 가입 → 개인 계정 초대 링크로 join → 왕비집에서 승인 → Mac 앱은 개인 계정 로그인 + **왕비집 tailnet 선택** *(처음 개인 tailnet에 잘못 연결해 `nodekey already exists` 오류 → 앱 Log out 후 재로그인으로 해결)*
    - [x] 서버 설치 및 승인: `prod` = `wangbijib-rms-prod-api`, `dev` = `wangbijib-rms-dev-api`
    - [x] 관리 화면에서 두 서버 **Disable key expiry**
    - [x] Mac `~/.ssh/config`의 `HostName`을 Tailscale IP로 변경, Tailscale 경로 SSH 접속 확인
    - [x] 태그 4개(`tag:prod-vm` / `tag:dev-vm` / `tag:ci-prod` / `tag:ci-dev`) 생성, ACL(grants: 멤버→전체, `ci-prod`→`prod-vm:22`, `ci-dev`→`dev-vm:22`, tests 포함) 저장, 서버 2대 태그 부착 후 접속 확인 *(2026.12.04 완료)*
    - [x] *(CI 작업 시)* GitHub Actions용 Tailscale OAuth client 발급(태그 `tag:ci-prod` / `tag:ci-dev`, 일반 Auth Key는 최대 90일 만료라 비권장)
  - [x] **호스트 방화벽 (`ufw` 미사용, OCI 기본 iptables 사용)** — 웹 포트만 허용, 공인 IP SSH 차단 확인, 영구 규칙 반영 *(`netfilter-persistent save` 사용 금지 — Tailscale 규칙까지 저장됨)*
  - [x] Tailscale SSH 접속 확인 후 **OCI Security List에서 TCP `22` 인바운드 삭제** (80·443 규칙이 없던 것도 이때 추가)
  - [x] `<배포 경로>/` 디렉터리 생성(`ubuntu`, `750`), `.env`(`600`)에 `COMPOSE_FILE` 지정 (`compose.prod.yml` / `compose.dev.yml`) *(2026.12.04 완료, prod·dev)*
  - **인수인계 대비(운영 규칙):** 서버 `~/.ssh/authorized_keys`에 등록된 키 목록 관리 — 담당자 교체 시 새 담당자 공개키 추가 후 기존 개인 키 삭제 (Tailscale 멤버 교체와 함께 진행)
- [x] **CI 배포 준비 (api 레포 `deploy.yml`)** *(2026.12.04 완료, dev 첫 배포 성공)* ([infrastructure.md](../architecture/infrastructure.md) 7.1절)
  - [x] Tailscale 콘솔 → Settings → Trust credentials(OAuth): `github-deploy-dev`(태그 `tag:ci-dev`)·`github-deploy-prod`(태그 `tag:ci-prod`) 2개, Custom scopes `Auth Keys: Write`만
  - [x] 배포 전용 SSH 키 dev·prod 분리 생성 → 공개키를 각 서버 `~ubuntu/.ssh/authorized_keys`에 `from="100.64.0.0/10"`(Tailscale 대역만) 제한으로 추가, 개인키는 GitHub 등록 후 맥에서 삭제
  - [x] GitHub api 레포 → Settings → Environments `dev`·`prod` 생성. 각각 Secrets `TS_OAUTH_CLIENT_ID`·`TS_OAUTH_SECRET`·`DEPLOY_SSH_KEY`(개인키), Variables `DEPLOY_HOST`(Tailscale 호스트명 `wangbijib-rms-dev-api` / `wangbijib-rms-prod-api`)·`PUBLIC_HOST`(`dev-api.<도메인>` / `api.<도메인>`)
  - [x] 배포 결과 알림 시크릿: `dev`·`prod` 모두 `TELEGRAM_BOT_TOKEN`, `TELEGRAM_DEPLOY_CHAT_ID`(`dev`·`prod` 모두 테스트 채널 ID — 추후 개발 알림 채널로 교체)
  - [x] GHCR 이미지 pull 확인 — dev 서버가 로그인 없이 pull 성공(별도 공개 설정 불필요)
- [x] **서버 시크릿 생성 (서버 `<배포 경로>/.env`)** *(dev 2026.12.04 완료 — 서버에서 `openssl rand`로 생성, 로컬 API 키 복사, Redirect URI는 dev 주소 / prod는 첫 운영 배포(2026.12.07) 전 완료 — prod 필수 시크릿이 없으면 부팅이 실패하므로 운영 `/health` 정상(2026.12.15 0.8.2)으로 확인)*
  - `APP_SECRET`, `MANAGE_TOKEN_SECRET`(비회원 관리 링크 HMAC 전용, 32바이트 이상, `APP_SECRET`과 분리) 각각 별도 난수로 생성
  - `EMAIL_WEBHOOK_SECRET`: prod는 **필수** (없으면 부팅 실패) — Brevo Webhook 헤더(`X-Brevo-Webhook-Secret` 또는 `Authorization: Bearer`)와 같은 값. `DEV_LOGIN_ENABLED`는 서버에 넣지 않는다
- [x] **서버별 텔레그램 채널 시드 (`prod` / `dev` OCI VM)** ([infrastructure.md](../architecture/infrastructure.md) 4.6절)
  - [x] `prod` *(운영 시드 완료)*: 운영자가 SSH로 접속해 `seed/telegram-channels.local.json`을 직접 작성(실제 `HQ`·`ALERT`·지점별 chat ID, `chmod 600`, Git·CI에 올리지 않음) → `api-prod` 컨테이너에서 `scripts/seed.ts` 실행 → 콘솔 설정 "텔레그램" 탭에서 값 확인
  - [x] `dev`: 로컬 시드 파일을 `<배포 경로>/seed/`(`ubuntu` 소유 `700`, 파일 `600`)로 복사 → `docker compose run --rm --no-deps -T --user root api-dev node dist/scripts/seed.js` 실행 *(2026.12.04)* — `seed` 폴더가 없으면 첫 배포 때 Docker가 root 소유로 만들므로 미리 만들어 둘 것
- [x] **Cloudflare 무료 계정 세팅 (Pages · R2 · Turnstile)** *(Turnstile · R2 2026.12.02 완료, Pages dev 2026.12.05 · prod 2026.12.07)*
  - [x] **Turnstile:** `wangbijib-rms-booking` 위젯 생성 (`booking.`, `dev-booking.`, `localhost`, `Managed`) → 로컬 `.env` `TURNSTILE_SECRET_KEY` 확보
    - 운영·dev 는 사이트 키가 다른 별도 위젯이다(운영 `…GjEe1nw9mesB4zP`, dev `…GcJyYfZTgM86EI0`). 운영 위젯 허용 호스트는 운영 호스트만(로컬 주소는 처음부터 없음), dev 위젯은 dev·로컬 호스트만(운영 호스트는 2026.12.17 제거). 로컬 UI 검토용 `127.0.0.1` 은 dev 위젯에만 해당
  - [x] **R2:** 백업 버킷 생성 (`APAC`, `Standard`, 전체 객체 30일 자동 삭제 규칙 적용)
  - [x] **Pages:** `wangbijib-rms-booking`, `wangbijib-rms-console` 프로젝트 생성 및 GitHub 연결 *(GitHub 연결 대신 각 레포 `deploy.yml` 이 wrangler 로 프로젝트 생성·배포 — dev·prod 프로젝트 운영 중, `booking.`·`admin.`·`dev-booking.`·`dev-admin.` 응답 확인 2026.12.15)*
  - [x] **R2 API 토큰:** Account API token(Object Read & Write, 백업 버킷 한정, TTL Forever) 발급 → `R2_ENDPOINT`·`R2_ACCESS_KEY_ID`·`R2_SECRET_ACCESS_KEY` 확보 *(2026.12.04 완료)*
  - [x] **age 키쌍:** 맥 로컬에 비밀키(`600`) 생성, 공개키를 `BACKUP_AGE_PUBLIC_KEY`로 확보 *(2026.12.04 완료)* — 비밀키는 서버에 올리지 않음
  - [x] age 비밀키 2차 보관 *(2026.12.04 완료)* — 유실 시 기존 백업 복구 불가
- [x] **호스트 스크립트용 값 (서버 `.env`에 함께 입력)** ([infrastructure.md](../architecture/infrastructure.md) 5.3절)
  - [x] 운영·dev 서버 .env 에 TELEGRAM_CHAT_ID_TEST(DEV 방) 이미 설정됨 — 사용자 확인 2026.12.18 (v1.2.0 부터 운영 서버의 기술 알림(`[PROD] [서버] …` 등)과 호스트 스크립트 알림이 이 값으로 감, 비어 있으면 `TELEGRAM_CHAT_ID_ALERT`)
  - [x] `prod` 서버 `.env`: `R2_ENDPOINT`·`R2_BUCKET`·`R2_ACCESS_KEY_ID`·`R2_SECRET_ACCESS_KEY`, `BACKUP_AGE_PUBLIC_KEY`, `TELEGRAM_CHAT_ID_ALERT`(DB `ALERT` 값과 동일). `dev` 서버 `.env`: `TELEGRAM_CHAT_ID_ALERT`만
  - [x] *(prod 설치 완료 — 백업·호스트 점검 타이머 동작, dev VM 은 호스트 점검 타이머 설치(2026.12.18, `--env dev`))* 첫 배포 후 `<배포 경로>/ops/`에 스크립트·systemd 유닛이 복사되었는지 확인 → 운영자가 SSH로 `sudo <배포 경로>/ops/install-systemd.sh --env prod`(dev VM은 `--env dev`, 호스트 점검만) 실행 → 백업(매일 `04:00 KST`)·호스트 점검(5분) 타이머 활성화 확인(`systemctl list-timers 'wangbijib-*'`). 배포는 `ops/`를 복사만 하므로 유닛 파일이 바뀐 경우에만 같은 명령을 다시 실행
  - [x] `prod` 타이머 설치 직후 수동 1회 실행(`sudo systemctl start wangbijib-backup.service` → `journalctl -u wangbijib-backup -n 20`)으로 R2 `db/`·`dr-config/` 객체 생성 확인 *(2026.12.07부터 매일 R2 업로드 정상)*
  - [ ] *(아직 안 함 — 마지막에 실행 예정)* 운영자 맥에서 `ops/restore-db.sh --identity <age 비밀키> <내려받은 .dump.age>`로 복구 검증(최초 오픈 전 필수, 이후 분기 1회 — [infrastructure.md](../architecture/infrastructure.md) 5.2절) — 사용자 결정(2026.12.18): 남은 작업 중 마지막에 실행
  - 운영 규칙: 봇 토큰 교체 또는 콘솔 `ALERT` 변경 시 서버 `.env`의 `TELEGRAM_CHAT_ID_ALERT`(호스트 스크립트 폴백)도 함께 갱신, DEV 방을 바꾸면 `TELEGRAM_CHAT_ID_TEST` 갱신
- [x] **트랜잭션 이메일 서비스 가입 (Brevo 확정)** *(2026.12.02 완료)*
  - `wangbijib@gmail.com` Free 플랜 (일 300통 무료)
  - Squarespace DNS 4개 레코드 등록(Brevo code, DKIM 1/2, DMARC) → `<도메인>` **`Authenticated`** 완료
  - Sender 등록: `Wangbijib Reservation <noreply@<도메인>>`
  - Restricted API Key(`wangbijib-rms-api`, `Transactional email: All`, `Webhooks: Read`) 발급 → 로컬 `.env` 기입 완료
  - [ ] **발신자 프로필 사진 (받은편지함 아바타, 선택)** — Brevo에는 발신자 사진 설정이 없고, 수신 메일 앱이 BIMI로 표시한다. 메일 본문 로고는 코드로 적용 완료.
    - SPF: `@` TXT `v=spf1 include:spf.brevo.com ~all` 사용자 등록(Squarespace Domains) — 권한 NS 4개·1.1.1.1·8.8.8.8 조회 확인, SPF 레코드 1개·DNS 조회 1회 *(2026.12.18)*. DMARC는 2026.12.18 `p=quarantine; pct=100` 으로 강화(아래), Brevo DKIM(`brevo1`/`brevo2` CNAME) 정렬 통과
    - [x] DMARC 강화(사용자): `_dmarc` 를 `v=DMARC1; p=quarantine; pct=100; rua=mailto:rua@dmarc.brevo.com` 로 바꾸기 전에 우리 도메인 명의로 보내는 다른 서비스가 없는지 확인 — Squarespace 폼·커머스 알림 발신자, Stripe 맞춤 이메일 도메인, Gmail "다른 주소로 메일 보내기", Elfsight. Brevo `rua` 리포트는 계정 소유자에게 보이지 않으므로(Brevo 커뮤니티 답변 2024.01.26) 위 서비스 점검 + 변경 후 Gmail "원본 보기"의 `DMARC: PASS` 로 확인한다. Brevo의 "DMARC 교체" 버튼은 누르지 않는다 — 적용 완료 2026.12.18: `p=quarantine; pct=100`(rua Brevo 유지), 다른 발신 서비스 없음 확인(발신 주소는 이번 프로젝트의 `noreply@` 하나, MX 없음 — 사용자 확인), Gmail 원본 보기 `DMARC: PASS` 확인(사용자). 권한 NS 4개·1.1.1.1·8.8.8.8 조회에서 DMARC 레코드 1개·새 값 확인. 문제 시 `p=none` 으로 되돌림, `p=reject` 는 선택
    - BIMI 로고: SVG 디자인 확정(사용자 결정 2026.12.18, 원본 구름 꼬리 포함) — `assets/public/brand/wangbijib-bimi.svg`(검토 통과: SVG Tiny PS 규격·원형 안전 영역·원본 색 `#C16E36`/배경 `#FAF4EC`, 40–48px 받은편지함 아바타에서 심볼이 작게 보이는 점은 사용자 수용). 서빙은 공용 브랜드 이미지 라우트 `GET /api/v1/assets/brand/:file`(기존 PNG 라우트를 대체, `.svg` → `image/svg+xml`, 1일 캐시, `app.test.ts`)로 api v1.1.0 에 추가 — dev·운영 반영 2026.12.18(릴리스 #179), `default._bimi` TXT `v=BIMI1; l=https://api.wangbijib-restaurant.com/api/v1/assets/brand/wangbijib-bimi.svg;` 는 사용자가 2026.12.18 등록. 2026.12.19 확인: DNS TXT 조회 값 일치, 운영·dev 로고 주소 `200 image/svg+xml`(운영 `max-age=86400`), 운영 응답 SVG 가 저장소 파일과 같음(SHA-1 일치). 남은 일: 받은편지함 로고 표시는 Gmail 유료 CMC/VMC 인증서가 있어야 해서 미룸(사용자 결정, 아래). Gmail 용 `a=<인증서 PEM 주소>` 는 유료 인증서와 함께 미룸(아래)
    - 표시 조건: Apple Branded Mail 은 한국 미지원(support.apple.com/126603), Yahoo 는 대량 발송 기준이라 로고 표시 가능성 낮음, Gmail 은 유료 CMC/VMC 인증서(연 $1,000 이상) 필요 — 유료 인증서는 미룸
  - [x] *(후속 — API 배포 후)* Brevo 바운스 Webhook 등록 (dev 2026.12.05, prod 동작 확인 — 2026.12.07 `delivered` 이벤트 수신) 및 Gmail·iCloud·Outlook 실계정 수신 테스트 *(클라이언트별 수신 테스트 기록은 따로 없음)*
- [x] **Squarespace Domains DNS 레코드 추가**
  - [x] `booking.`, `dev-booking.`, `admin.`, `dev-admin.` (`CNAME` → 각 Pages 프로젝트) *(2026.12.15 DNS 조회 확인)*
  - [x] `api.` (`A` → `prod` VM Reserved IP), `dev-api.` (`A` → `dev` VM Reserved IP) *(2026.12.03 등록)*
  - [x] Brevo 인증 레코드(`@` `brevo-code` TXT, `brevo1`/`brevo2._domainkey` DKIM CNAME, `_dmarc` TXT) *(2026.12.02 등록, 2026.12.04 DNS 조회 확인)* — SPF `v=spf1 include:spf.brevo.com ~all` 은 2026.12.18 추가(위 BIMI 항목)
- [ ] **웹 푸시 VAPID 키 등록** (api 1.5.0 · console 1.4.0, 콘솔 홈 화면 앱 푸시·아이콘 배지) — 사용자
  - 환경(`dev`·`prod`)마다 한 번: 아무 PC 에서 `npx web-push generate-vapid-keys` → 나온 `Public Key`·`Private Key` 를 그 서버 `<배포 경로>/.env` 에 `VAPID_PUBLIC_KEY=`·`VAPID_PRIVATE_KEY=`, 연락처 `VAPID_SUBJECT=mailto:wangbijib@gmail.com` 추가 → `<배포 경로>/ops/restart-api.sh` 실행(API 컨테이너를 다시 만들어 `.env` 변경 반영, 또는 다음 배포). 로컬 `.env` 는 필요할 때만
  - 확인: `GET /api/v1/admin/push/config` 가 `publicKey` 를 돌려주면 켜짐. 휴대폰은 콘솔을 홈 화면에 다시 추가(이번에 웹 앱 매니페스트가 생김) → 내 메뉴 "푸시 알림 켜기" → 다른 기기에서 예약 변경 시 푸시·아이콘 배지 확인. iOS 는 16.4 이상, 홈 화면에서 연 앱에서만 가능
- [x] **공공데이터포털 특일정보 API 활용신청·키 발급** *(2026.12.03 승인)*
  - 공공데이터포털(`data.go.kr`) 한국천문연구원 특일정보(`SpcdeInfoService`) 활용신청 → 서비스키를 `DATA_GO_KR_SERVICE_KEY`로 로컬·서버 `.env`에 기입 (`sync-public-holidays` 배치·콘솔 "지금 동기화"용)
  - [x] 서비스키(Decoding)를 로컬 `.env`에 기입 완료(로컬 테스트) *(2026.12.03)* — 서버 `.env`에는 API 첫 배포 시 기입 — 마이페이지에서 **Decoding 키** 사용(HTTP 클라이언트가 쿼리 파라미터를 다시 인코딩하므로 Encoding 키를 쓰면 이중 인코딩으로 인증 오류)
  - [x] 키 호출 확인 *(2026.12.03, 승인 후 약 1시간 뒤 정상 — 직후엔 `SERVICE_KEY_IS_NOT_REGISTERED_ERROR`)*: `getRestDeInfo?solYear=2027&_type=json` → 대체공휴일 포함 반환. 구현 메모: `locdate`는 숫자(`20270101`), **결과 1건이면 `items.item`이 배열이 아닌 객체**, `numOfRows=100`으로 `totalCount` 확인
- [x] **외부 업타임 모니터링 가입 (UptimeRobot)** *(2026.12.04 가입, 왕비집 계정 Free)*
  - [x] dev `https://dev-api.<도메인>/health` Monitor 등록(5분 간격, 이메일 알림) *(2026.12.04)* — 웹의 New monitor 화면이 열렸다 목록으로 되돌아가는 문제로 API(`POST https://api.uptimerobot.com/v2/newMonitor`, Main API key)로 등록. prod도 같은 방법 사용 가능
  - [x] *(운영 등록 완료 — 사용자)* `https://api.<도메인>/health` 5분 간격 Monitor 등록 및 장애 알림 연결(이메일)
  - [x] *(선택)* UptimeRobot 텔레그램 알림 연결 — 연결 안 함(사용자 결정 2026.12.18): 텔레그램 연동은 유료(Solo 이상). 무료인 이메일 + UptimeRobot 앱 푸시로 받음(앱 설정은 사용자)

---

## 3. 운영 정책 · 법무 · 전환(컷오버) 준비

- [x] **예약 기간 · 마감 · 타겟 고객 정책 확정** *(2026.12.02 완료)*
  - 외국인(해외 고객) 전용 서비스 확정 (국내 고객은 캐치테이블·네이버예약 별도 운영 → 국내 카드 분기 제외)
  - 최대 사전 예약 기간 `max_advance_days` 기본 21(3주)·상한 30 확정(전 지점 공통 `booking_policy`, `ADMIN` 만 수정), PayPal 사용 중에는 21 이하 → PayPal 29일 만료 대비 8일 여유 확보 (예약금 예약 날짜 연기가 만료 범위를 넘을 때만 카드 재승인)
  - 마감 기준 확정: 신규 예약 `booking_cutoff_hours = 6`(방문 6시간 전) / 고객 변경 `modify_cutoff_minutes = 30`(30분 전) / 고객 취소 `cancel_cutoff_minutes = 1`(1분 전) — 전 지점 공통(`booking_policy`)
  - 슬롯 단위 확정: **10분 단위 슬롯·기본 정원 1팀** (지점별 `slot_defaults`, `capacity` 기본 `1`)
- [x] **지점별 운영 규칙 최종 검수** — 완료(사용자 확인 2026.12.18 — 운영 콘솔 현재 설정 기준)
  - 지점별 `maxPax`, 브레이크타임, 프로모션 문구 최종 확인
- [x] **약관 · 개인정보처리방침 문구 확정 (영문 / 국문)** — 현재 예약 사이트 약관(동의 버전 `2026-12-v3`, Stripe 수탁사 포함) 문구로 확정(사용자 결정 2026.12.18)
  - 최소 개인정보 수집 고지, 보관·파기 기간(방문 1년 후 비식별화), 지각 자동 취소 없음(매장이 방문 시각 10분 후 ~ D+1(KST) 구간에서만 노쇼 수동 마킹) 및 노쇼 예약금 청구 동의
  - 현황(2026.12.18): 예약 사이트에 고객 약관 모달 있음. 결제 처리자 목록에 Stripe 추가는 booking 0.13.0 에서 완료(운영 반영 2026.12.17, `POLICY_VERSION` `2026-12-v3`). 현재 문구로 확정(사용자 결정 2026.12.18)
- [ ] **전환(컷오버) 및 레거시 종료 (Phase 5)**
  - 매장 직원 대상 신규 콘솔(`admin.`) 안내 및 Google/Kakao 가입 승인 테스트
  - [ ] *(아직 — 새 시스템으로 첫 일반 예약·단체(9인+) 예약이 들어오는 것을 확인한 뒤 공지 예정)* 직원 역할별 권한 브리핑 — 레거시 어드민은 서버에서 권한을 강제하지 않았으므로, 신규 콘솔에서 할 수 있는 일·없는 일을 역할별로 안내 (`VIEWER` 읽기 전용, `MANAGER` 할당 지점만, 예약금 처리는 `MANAGER` 이상, 복구·삭제·사용자 관리는 `ADMIN` 전용) — 브리핑 문서: console `docs/policies/staff-role-guide.md`(2026.12.18 작성)
  - [x] 마이그레이션 드라이런 대조 리포트 확인 — Elfsight 원본 `Responses` 시트와 `reservation` 시트를 대조해 이관되지 않은 행(`Group Reservation` 행, 지점명 불일치 행 등) 출력 → 추가 이관 여부 운영자 판단 ([data-model.md](../architecture/data-model.md) 8.3절) — 해당 없음: 추가 이관 없음(사용자 결정 2026.12.18), `reservation` 시트는 콘솔 업로드로 이관 완료(4,224건)
  - [x] 마이그레이션 드라이런 `deposit_amount` 분포 확인 — 원화 의심 값(예: `>= 1000`) 수동 검토 후 정제 — 해당 없음: 추가 이관 없음(사용자 결정 2026.12.18), `reservation` 시트는 콘솔 업로드로 이관 완료(4,224건)
  - [x] *(5회 2026.12.06~12.16, 재업로드 포함, 4,224건)* 예약 시트: `reservation` 시트 CSV를 내려받아 콘솔 **마이그레이션** 메뉴(슈퍼 관리자로 로그인 — `BOOTSTRAP_ADMIN_EMAIL` 계정은 로그인·배포 마이그레이션 시 자동 부여, 그 외는 콘솔 사용자 관리에서 부여)에서 업로드 → **미리보기** 리포트(거부 행·시각 보정 `corrected`·원화 의심) 확인 → **적재** → 같은 파일 재업로드 시 `inserted 0` 확인 → 내려받은 CSV는 PC에서 삭제(서버에는 남지 않음) ([reservation-api.md](../api/reservation-api.md) 8.6절)
  - [x] 그 외 시트(`branch`·`user`·`user_branch_permission`·`mail_template`·`activity_log`·`Responses`)를 이관할 경우: 시트별 CSV 내보내기 → `prod` 서버 `<배포 경로>/seed/legacy/<시트명>.csv`에 직접 업로드(`chmod 600`, 저장소·CI·채팅에 올리지 않음) — 해당 없음: 추가 이관 없음(사용자 결정 2026.12.18), `reservation` 시트는 콘솔 업로드로 이관 완료(4,224건)
  - [x] `docker compose run --rm migration --dry-run` 리포트 확인(거부 행·원화 의심·`Responses` 미적재) → 정제 → `docker compose run --rm migration --apply` → 리포트 `inserted` 건수와 시트 건수 대조 → CSV 삭제 ([data-model.md](../architecture/data-model.md) 8.4절) — 해당 없음: 추가 이관 없음(사용자 결정 2026.12.18), `reservation` 시트는 콘솔 업로드로 이관 완료(4,224건)
  - 기존 Google Sheets → PostgreSQL 1회 마이그레이션 실행 및 미래 예약 전수 검증 — 완료: 콘솔 업로드로 `reservation` 시트 이관(4,224건), 추가 이관 없음(사용자 결정 2026.12.18)
  - [x] Cloudflare Turnstile 위젯 허용 호스트 정리 — 운영·dev 위젯은 공용이 아니라 사이트 키가 다른 별도 위젯. 운영 위젯은 운영 호스트만(로컬 주소는 처음부터 없어 `127.0.0.1` 제거 불필요), dev 위젯은 dev·로컬 호스트만 남김(운영 호스트 2026.12.17 제거, 로컬 테스트용 `localhost`·`127.0.0.1` 유지)
  - [x] *(Stripe 운영 실카드로 대체 확인 — 가승인·50% 부분 승인·환불·3-D Secure·노쇼 전액 승인, `PAYMENT_TEST_EMAILS` 비움. 아래 PayPal 절차는 PayPal 을 다시 켤 때 참고)* **운영 실결제 검증 (prod 배포 직후, 고객 공개 전)** — `PAYMENT_TEST_EMAILS` 오버라이드로 예약금을 `$2`로 낮춰 본인 실제 카드로 진행한다(실제 청구 최대 `$2` + PayPal 수수료, [payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 2.1.1절). 운영 PayPal(`PAYPAL_ENV=live`) 키·운영 웹훅(`PAYMENT.AUTHORIZATION.*`, `PAYMENT.CAPTURE.*`) 등록을 먼저 확인한다. dev에서 live 키를 쓰는 방식은 dev 데이터와 실제 돈이 섞이므로 쓰지 않는다.
    1. 준비: 서버 `<배포 경로>/.env`에 `PAYMENT_TEST_EMAILS=<본인 이메일>`(필요 시 `PAYMENT_TEST_DEPOSIT_USD=2`) 설정 → API 재시작 → 로그에 `PROD WARNING: payment test deposit override active for 1 email(s)` ERROR 와 텔레그램 `[서버] 설정 경고 - 결제 테스트 이메일`(v1.2.0 부터 DEV 방, 이전 `[시스템] 운영 서버에 결제 테스트 이메일…`) 수신 확인(v0.14.0 부터 운영은 `PAYPAL_ENV=live`·`TURNSTILE_SECRET_KEY` 가 없으면 부팅하지 않고, `PAYMENT_TEST_DEPOSIT_USD` 는 정수만)
    2. 노쇼 100% 승인 (청구 $2): 그 이메일로 9인 예약 생성 → 4단계 결제 금액 `$2` 확인 → PayPal 승인 → 예약 확정·카드 홀드 $2 확인 → 방문 시각 10분 후 콘솔에서 노쇼 확정 → `$2` 승인(`승인` 표시)·`DEPOSIT_CAPTURED` 메일·웹훅 `PAYMENT.CAPTURE.COMPLETED` 수신 확인
    3. D-2 취소 50% 부분 승인 → 환불 (청구 $1 후 환불): 같은 이메일로 방문 2일 전 날짜의 9인 예약 → 결제 → 콘솔 `[예약 취소 + 예약금 처리]` → `부분 승인 (50%)` → 카드에 $1 청구·`부분 승인 ($2.00 중 $1.00)` 표시·메일·웹훅 확인 → `[예약금 환불]` 100% → `전액 환불` 표시·환불 메일·카드 환불 확인
    4. 결제 시간 초과 (비용 $0, 선택): 4단계에서 10분 카운트다운이 끝날 때까지 기다린 뒤 만료 화면 확인 → 카드에 홀드가 생기지 않았는지 확인
    5. 정리: 콘솔 활동 로그·PayPal 거래 내역·지점 정산액(`netAmountUsd`)이 서로 맞는지 확인하고, 테스트 예약은 취소/노쇼 상태로 남긴다(삭제하지 않음)
    6. **(필수, 고객 오픈 전)** `PAYMENT_TEST_EMAILS=`를 비우고 API 재시작 → 부팅 ERROR 로그·텔레그램 경보가 더는 나오지 않는지 확인 → 다른 이메일로 9인 예약 4단계까지 진행해 `$100`이 표시되는지 확인(결제하지 않고 이탈). 게스트 이메일은 검증되지 않으므로 값이 남아 있으면 그 이메일을 아는 누구나 `$2`로 예약할 수 있다.
  - [x] *(2026.12.16 헤더·모바일 메뉴 전환 = 공식 오픈, 2026.12.17 홈페이지 본문 버튼 4개 교체 · `/reservations` URL 매핑 적용으로 완료)* **Squarespace 전환 (전환 절차의 맨 마지막 단계)** — Squarespace는 미리보기 없이 저장 즉시 운영에 반영되므로, 아래 사전 검증이 모두 끝난 뒤 손님이 적은 시간대에 한 번에 적용한다.
    - [x] 사전 조건: `prod` 배포(`main`) 완료, `https://booking.<도메인>`에서 예약 생성·조회·변경·취소 직접 검증, 레거시 데이터 이관(`--apply`) 후 콘솔에서 미래 예약 확인
    - [x] 사전 준비(전환일 이전): 내비게이션 `Not Linked` 영역에 **Link** 항목 `Reservations` → `https://booking.<도메인>`("Open in new tab" 끔)을 미리 만들어 둔다
    - [x] 적용(한 번에 처리) — 2026.12.16 헤더·모바일 메뉴는 `booking.` 으로 전환, 2026.12.17 홈페이지 본문 `BOOK NOW`·`Book Now` 버튼 4개도 `booking.` 으로 직접 교체(홈페이지에 `/reservations` 링크 없음). 2026.12.17 4번 URL 매핑 `/reservations -> https://booking.<도메인> 301` 도 추가(사용자 설정·확인):
      1. 메인 내비게이션에서 기존 `Reservations` 페이지를 빼고, 준비해 둔 Link 항목을 같은 자리에 배치
      2. 헤더 버튼 `Reservations`(모바일 메뉴 상단 노출) URL을 `https://booking.<도메인>`으로 변경, "Open in new tab" 끔
      3. 기존 Reservations 페이지(Elfsight 포함)의 URL slug를 `/reservations-old`로 바꾸거나 비활성화(Disabled) — **삭제하지 않는다** (같은 주소에 페이지가 있으면 URL 매핑보다 페이지가 우선함)
      4. Settings → Developer Tools(Advanced) → **URL Mappings** 에 `/reservations -> https://booking.<도메인> 301` 추가
    - [x] 확인: 시크릿 창에서 데스크톱·모바일 메뉴 클릭과 `https://www.<도메인>/reservations` 직접 접속이 모두 같은 탭에서 `booking.`으로 이동하는지 확인 — 2026.12.17 공개 HTML 기준 홈페이지 예약 링크 7개 모두 `booking.`. `/reservations` 직접 접속도 2026.12.17 URL 매핑 적용 후 `booking.` 으로 301 이동(사용자 확인)
    - 롤백 절차(필요 시 참고): URL 매핑 한 줄 삭제 → 기존 페이지 slug `/reservations` 복원(또는 활성화) → 내비게이션 Link를 기존 페이지로 되돌림
  - [ ] 전환 후 외부 링크 교체(리다이렉트로 동작은 하지만 한 단계 줄이기 위해): Google 비즈니스 프로필(지도) 예약 링크, Instagram 등 SNS 프로필 링크, 안내 메일·템플릿 내 예약 링크 — Instagram 예약 링크·Gmail 서명 링크 교체 완료, Google 비즈니스 프로필은 아직 — 변경 안내 공지 완료(2026.12.18), 반영 확인 대기
  - [ ] 전환 안정화(수일 모니터링) 후 **Elfsight 위젯 제거 · 구독 해지** 및 기존 Google Sheets / GAS 아카이브 — Elfsight 구독은 아직 유지 중 — 2026.12 말까지 지켜본 뒤 해지 예정(사용자 결정 2026.12.18)
  - [x] ~~현재 주의: 운영 Squarespace 헤더 버튼 `Reservations`가 `https://dev-booking.<도메인>/`을 가리키고 있음(2026.12.05 확인) — 실제 고객이 dev 환경에서 예약할 수 있으므로 운영 전환 전까지 버튼을 숨기거나 기존 예약 페이지로 되돌린다~~ — 해소: 2026.12.15 공개 페이지 HTML 의 예약 링크는 모두 `/reservations`(기존 Elfsight 페이지), `dev-booking.` 링크 없음
  - [x] 메인 사이트 담당자 확인 요청: 헤더 Instagram 아이콘이 Squarespace 기본값(`instagram.com/squarespace`)으로 연결됨, 영업시간 표기 불일치(푸터 11AM / 흐르는 문구 11:30AM) — 문제 아님(사용자 확인 2026.12.18, 의도된 설정 — 예: Instagram 통계에서 유입 경로 확인용 태그). 2026.12.18 공개 HTML 기준 사이트 제목은 설정됨(`Wangbijib Seoul | …`), GA4 태그 있음
  - [ ] 교차 도메인 분석 도구 설정 여부 확인(메인 사이트 담당자)
