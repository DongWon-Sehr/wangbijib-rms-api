# Wangbijib RMS — 프로젝트 통합 진행 현황

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 통합 진행 현황 (3개 레포)  
**문서버전:** Draft 0.115  
**최근작성일:** 2026.12.31 21:45:24
**상위 문서:** [README.md](../../README.md)

> 세 레포(`wangbijib-rms-api` · `wangbijib-rms-booking` · `wangbijib-rms-console`)의 단계별 진행·배포 환경·외부 세팅을 한 장으로 본다. 세부 작업은 각 체크리스트에서 관리하고, 이 문서는 단계가 끝나거나 환경이 바뀔 때 함께 갱신한다.
> - API·전체 단계 세부: [dev-checklist.md](dev-checklist.md) ("현재 상태 및 인수인계" 절 포함)
> - 고객 예약 화면: [booking dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-booking/blob/dev/docs/checklists/dev-checklist.md)
> - 관리자 콘솔: [console dev-checklist](https://github.com/DongWon-Sehr/wangbijib-rms-console/blob/dev/docs/checklists/dev-checklist.md)
> - 외부 계정·인프라 세팅: [setup-checklist.md](setup-checklist.md)

**레포(저장소)별 역할**

| 이름 | 무엇인가 | 사용자 | 주소 (운영) |
|---|---|---|---|
| **api** (`wangbijib-rms-api`) | 예약·예약금·알림을 처리하고 데이터를 저장하는 **서버**. 아래 두 화면이 모두 이 서버를 통해 동작한다 | (화면 뒤에서 동작) | `api.<도메인>` |
| **booking** (`wangbijib-rms-booking`) | 고객이 지점·날짜·인원을 골라 **예약하고, 예약을 조회·변경·취소하는 화면** (현재 Elfsight 예약 폼을 대체) | 고객 | `booking.<도메인>` |
| **console** (`wangbijib-rms-console`) | 직원이 **예약을 확인·관리하고 지점·슬롯·알림 등을 설정하는 관리자 화면** (현재 구글 시트 기반 어드민을 대체) | 매장·본사 직원 | `admin.<도메인>` |

**진행률 (2026.12.17 기준)**

| 구분 | 진행률 | 완료 / 전체 |
|---|---|:---:|
| **전체 개발** | `█████████░` 90% | 18 / 20 |
| api (서버) | `█████████░` 88% | 7 / 8 |
| booking (고객 예약 화면) | `████████░░` 80% | 4 / 5 |
| console (관리자 화면) | `██████████` 100% | 7 / 7 |
| 외부 세팅 (계정·서버·키) | `█████████░` 94% | 7.5 / 8 |

- **계산 방법:** 개발은 1절 표에서 각 레포가 해야 하는 단계 칸(➖ 제외)을 1로 세고 ✅ 칸 수를 나눈 값이다. 외부 세팅은 3절 표의 영역별로 ✅ = 1, 🔄 = 0.5로 센다.
- **참고:** 단계마다 작업량이 달라 실제 소요 시간과 비례하지 않는다. 0단계(뼈대·배포)는 작고, 1·4단계(예약·예약금)가 가장 크다.

상태 표기: ✅ 완료 · 🔄 진행 중 · ⬜ 대기 · ➖ 해당 없음

---

## 1. 단계별 진행 현황

| 단계 | 내용 | api | booking | console | 비고 |
|---|---|:---:|:---:|:---:|---|
| 0 | 뼈대 · 로컬 실행 · 배포 경로 | ✅ | ✅ | ✅ | api·booking·console 모두 `dev` 자동 배포 완료 (`dev-api` · `dev-booking` · `dev-admin`) |
| 1 | 고객 예약 (예약금 없는 8인 이하) | ✅ | ✅ | ➖ | api 2026.12.04 완료. booking 2026.12.05 실스택 QA 통과(예약·조회·관리 링크·변경·취소, [QA 결과](dev-checklist.md)) — dev 실제 브라우저 확인은 수동 체크리스트 |
| 2 | 관리자 로그인 · 예약 관리 | ✅ | ➖ | ✅ | api·console 2026.12.05 완료 |
| 3 | 알림 (Brevo 메일 · 텔레그램 · SSE) | ✅ | ➖ | ✅ | 메일·텔레그램·SSE·딥링크 `/reservations/:id` 실스택 QA 통과(2026.12.05). 텔레그램은 쉬운 한국어 문장(예약금 `가승인 $100.00` · `부분 승인 ($200.00 중 $100.00)` 등, 연락처 마스킹, `예약 상세보기` 링크) |
| 4 | 단체 예약금 — 예약금 대상 인원, 2026.12.26 부터 기본 5인 이상 (PayPal · Stripe) | ✅ | ✅ | ✅ | PayPal(2026.12.05 dev Sandbox 실카드 가승인·50% 부분 승인·Webhook 수신)·Stripe(2026.12.14 운영에서 켬) 모두 구현. 운영은 Stripe 사용, PayPal 꺼 둠. Stripe 운영 실카드 확인 완료 — 카드 저장·날짜 변경·자동/즉시 가승인·50% 부분 승인(2026.12.14), 환불·3-D Secure·노쇼 전액 승인(사용자 확인 2026.12.17). PayPal Sandbox 잔여 확인([해제] Void·수동 환불)은 운영이 Stripe 라 종료(사용자 결정 2026.12.17) |
| 5 | 운영 기능 (설정 · 템플릿 · 통계 · 감사 로그 · 백업) | ✅ | ➖ | ✅ | api·console 2026.12.05 완료 (호스트 백업·점검 스크립트는 6단계로 이동) |
| 6 | 데이터 이관 · 운영 배포 · 전환 | 🔄 | 🔄 | ✅ | 첫 운영 배포 2026.12.07(api #76 · booking #37 · console #48), 운영 최신 api 1.10.0 · console 1.11.0 · booking 1.0.4(2026.12.19 웹 푸시 수정·홈 화면 앱 새 빌드·푸시 글 텔레그램 형식·모션 상시 반영·알림 지우기 모션 한 번에·My 메뉴 `앱 설치`(홈 화면 앱 이름은 처음 그대로)·모션 전수 점검·지점 이동 알림 취소/신규 릴리스, 2026.12.23 지점 변경 문의 중 표시·예약 정책 읽기 전용 릴리스; 정식 1.0.0 릴리스 2026.12.17). 레거시 CSV 이관 완료(콘솔 업로드 5회 2026.12.06~12.16, 재업로드 포함, 4,224건). 공식 오픈 2026.12.16(Squarespace 헤더·모바일 메뉴 → `booking.`). prod 백업·호스트 점검 타이머 설치, 2026.12.07부터 매일 R2 업로드 정상. 남음 — api: 백업 복구 검증(`ops/restore-db.sh`), booking: Google 비즈니스 프로필 링크·Elfsight 해지(홈페이지 본문 `BOOK NOW` 버튼 4개는 2026.12.17 `booking.` 으로 교체 완료) |
| 공통 | 보안 취약점 점검 (의존성·시크릿·인증·권한·헤더·인프라) | ✅ | ✅ | ✅ | 2026.12.05 기준선·2차·3차 점검 완료 — High·Medium 수정, 3차(api #48~#57 · console #21~#35 · booking #17~#23)는 신규 High·Medium 없음, 잔여 Low는 위험 수용(S-1~S-24, [dev-checklist.md](dev-checklist.md) "보안 점검 결과") |

**최근 작업 (2026.12.31)**

- ✅ 지점별 예약금 정산 (api 1.15.0·1.15.1 · console 1.18.0·1.18.1, api #251 · console #240, dev·운영 배포 2026.12.31): 방문월 기준 지점별 정산액·수수료액, 달마다 환율을 넣어 확정 → 정산서(엑셀) → 완료, 지점 미연결 결제가 있는 달은 확정 불가. 레거시 결제 158건을 운영·dev 에 적재(2026.12.31, 예약 연결 125·미연결 32·정산 제외 1, dev 는 고객 이름·이메일 제외). 남음(사용자 확인 포함): Stripe 웹훅 `charge.refunded` 추가([setup-checklist.md](setup-checklist.md)), 미연결 결제의 지점 확인

**최근 작업 (2026.12.26)**

- [ ] 예약금 구간표 콘솔 설정 (api · console · booking, 결정 2026.12.26): 5~8인도 기본 `$50` 예약금(9인 이상과 같은 가승인·위약금 흐름). 인원별 예약금 구간표 전체(기본 5~8인 `$50`·9~19인 `$100` … 70~79인 `$700`)를 코드 고정이 아니라 `booking_policy.deposit_tiers` 에 두고 콘솔 `운영설정` 구간 표에서 `ADMIN` 이상이 수정(공개 조회 `GET /public/booking-policy`, 콘솔에서 `MANAGER` 읽기만, `VIEWER` 화면 숨김). 구간표 변경은 기존 예약에 소급하지 않음, 인원 변경 시 현재 구간표 기준으로 금액이 커질 때만 추가 결제·줄이면 낸 예약금 유지([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.0절). 문서 반영 완료, 구현 대기 ([dev-checklist.md](dev-checklist.md) 4장)

**최근 작업 (2026.12.24)**

- 🔄 테스트 모드를 일반 관리자에게도 (api 1.11.0, 오너 요청 2026.12.24 "테스트모드 슈퍼관리자 말고 일반 관리자 (어드민) 도 사용할수있게하자. 뷰어랑 지점관리자만 안보이게 하고."): 실제 `ADMIN` 이면 테스트 모드 사용, 실제 지점관리자·열람전용은 `403`. 일반 관리자는 `SUPER_ADMIN` 테스트 역할을 고를 수 없음(권한 상승 방지). api 브랜치 `feat/test-mode-for-admins`, 콘솔은 별도 작업
- 🔄 통계 국가별 취소율·유효 예약율 (api 1.9.0, 오너 요청 2026.12.24): 국가별 분포 표에 점유율 외에 `취소율`(취소 / 이 나라 예약)·`유효 예약율`(방문 완료 / 이 나라 예약) 열 추가. api 브랜치 `feat/country-rates`, 콘솔은 `feat/apple-liquid-ui` 에 함께

**최근 작업 (2026.12.23)**

- 🔄 지점 변경 문의 중 표시 (api 1.7.0, 오너 결정 2026.12.23): 지점이 꽉 차 다른 지점을 메일로 제안한 예약을 `CONFIRMED` 그대로 두고 `변경 문의 중` 으로 표시(새 예약 상태 없음). `지점 변경 문의` 같은 대체 지점 템플릿을 보내면 자동 표시, 지점 이동·취소·노쇼 시 자동 해제, 고객이 지점을 유지하면 직원이 해제. 목록 필터로 모아 보기, 기존 발송 기록으로 방문 예정 예약에 채움(마이그레이션 `0035`). api 브랜치 `feat/transfer-request-marker`, 콘솔 1.8.0 브랜치 `feat/transfer-request-and-slot-ui`(배지·필터 칩·해제 버튼)

**최근 작업 (2026.12.19)**

- ✅ 슈퍼 관리자 테스트 모드 (api 1.6.0 · console 1.5.0, 오너 요청 2026.12.19): 슈퍼 관리자가 내 메뉴 **테스트 모드** 에서 열람전용·지점관리자(지점 선택)·관리자·슈퍼관리자를 골라 본인 계정으로 그 권한의 화면을 확인. 서버도 그 권한으로 인가(쓰기 403 등), 로그인 세션 단위라 로그아웃하면 끝남, 기록은 실제 계정. 모든 페이지 상단에 "테스트 모드: ○○ 권한으로 보는 중" + 해제 — 운영 반영 2026.12.19
- 🔄 콘솔 홈 화면 앱 푸시 알림 + 앱 아이콘 배지 (api 1.5.0 · console 1.4.0, 오너 요청 2026.12.19): 헤더 알림(시스템 알림 + 예약 알림)이 새로 생기면 휴대폰으로 웹 푸시, 앱 아이콘에 헤더 배지 합계 숫자. 콘솔에 웹 앱 매니페스트·서비스 워커 추가, 내 메뉴 "푸시 알림 켜기"(iOS 16.4+ 홈 화면 앱·Android Chrome). 서버 `.env` 에 VAPID 키 3개가 있어야 켜짐(없으면 꺼짐) — dev·운영 반영 2026.12.19. 남음: dev·prod VAPID 키 등록(사용자, [setup-checklist.md](setup-checklist.md)), 실기기 확인

**최근 작업 (2026.12.18)**

- ✅ 결제사 공통 이름 + DB 스키마 정리 (결정 2026.12.18 — "나눠서 해." = 점검 시간 없는 두 번의 릴리스, 릴리스 1 = api 1.4.0 · console 1.2.0 · booking 1.0.3 (api #186 · console #150 · booking #123, dev·운영 반영 2026.12.18), 릴리스 2 = api 1.4.1 (api #189, dev·운영 반영 2026.12.18)): 결제사가 함께 쓰는 필드·값을 결제사 중립 이름으로(`provider_fee`, `PAYMENT_VOID/CAPTURE/REFUND`, `DEPOSIT_REQUESTED`, `deposit-request:` 키, `PAYMENT_AUTH_EXPIRED`, 결제 승인 경로 `/payment/authorize`). **릴리스 1** = api 1.4.0(추가 마이그레이션 `0030_provider_neutral_names`, 값 목록 `CHECK` 11개 `NOT VALID`·`idx_reservation_reads_reservation`, 두 이름 모두 처리·옛 응답 필드·옛 경로 유지) + 콘솔 전환 + 예약 사이트 전환을 같은 날 병렬 배포. **릴리스 2** = 릴리스 1 안정화 후 api 만: 운영 값 사전 확인 → `CHECK` 검증·`job_type` `CHECK` 축소, `paypal_fee`·미사용 `branches` 네 열·`activity_feed_seen_at` DROP, 옛 값 UPDATE, 옛 이름 허용·deprecated 필드·옛 경로 제거(직후 롤백은 수동 조치 필요) — [data-model.md](../architecture/data-model.md) 10절
- ✅ 공용 메일 서명 관리 (api 1.4.0 · console 1.2.0, api #186 · console #150, dev·운영 반영 2026.12.18, 오너 요청 2026.12.18): 메일 서명을 템플릿마다 넣지 않고 하나로 관리(`시스템 설정 → 서명 관리`), 템플릿에는 `[[signature]]` 변수(서명은 HTML 그대로, v1.4.2(api #192, dev·운영 반영 2026.12.18) 부터 서명 안 변수 처리 안 함). 서명 로고를 Gmail 이미지 주소에서 api 자산으로 옮겨 콘솔 미리보기의 깨진 로고 해결. 기존 `지점 변경 문의` 템플릿의 서명 표는 마이그레이션이 `[[signature]]` 로 바꿈(본문 유지). 콘솔 서명 관리 페이지·변수 칩 포함
- ✅ 텔레그램 알림 채널 재분류 + 가입 승인 완료·거절 알림 (api v1.2.0, api #180 · 릴리스 #182, dev·운영 반영 2026.12.18): 기술 경보 → DEV 방(운영 `[PROD]`), 관리자 운영 알림 → 시스템알림, 예약금 매입 거절·환불·재시도 중단 → 지점 + 통합 예약알림. 알림 제목 `[분류] 대상 - 상태`, 예약방 지점 표기 "왕비집 명동"/"왕비집" 떼기. 운영·dev 서버 .env 에 TELEGRAM_CHAT_ID_TEST(DEV 방) 이미 설정됨 — 사용자 확인 2026.12.18 ([notification-and-template-policy.md](../policies/notification-and-template-policy.md) 1.2절)
- ✅ 직원 증원 결제 후 반영 (api 1.12.0 · console 1.15.0 · booking 1.1.0, api #238 · console #225 · booking #130, dev·운영 반영 2026.12.24, 결정 2026.12.24): 콘솔에서 인원을 예약금 구간이 오르도록 늘리면(8→9+, 11→21) 고객이 1시간 안에 새 예약금을 결제해야 반영, 미결제면 원래 인원 유지(자동 취소 없음). 요청은 `INCREMENTAL` 대기 행(`pending_changes_json`), `PAX_INCREASE_REQUESTED` 메일, 관리 화면 `staffPaxRequest`, 콘솔 `pendingPaxChange` 표시 ([payment-and-deposit-policy.md](../policies/payment-and-deposit-policy.md) 3.4.1절)
- ✅ 직원 생성 9인+ 예약 예약금 결제 요청 (api 1.3.0 · console 1.1.0 · booking 1.0.2, api #183 · console #147 · booking #120, dev·운영 반영 2026.12.18, 결정 2026.12.18): 콘솔에서 9인 이상으로 만들거나 8인 이하→9인 이상으로 수정하면 결제 대기(`DEPOSIT_PENDING`, 예약은 확정) + 예약금 결제 안내 메일(템플릿 "예약금 결제 요청", 본문 첫 문장 "thank you for your reservation"), 기한 요청 후 1시간·리마인더 없음·미결제 자동 취소, 이메일 없으면 지점·본사 직원 연락 알림, 추가 결제가 생기는 변경은 방문 2시간 전까지(콘솔·고객 모두), 상태 `LEGACY_PENDING` → `DEPOSIT_PENDING`, 지점 이동 시 결제 대기 이어받기(버그 수정) — 같은 날 대표 결정으로 처음 안(방문 2일 전 00:00 기한·전날 10:00 리마인더)을 대체 ([dev-checklist.md](dev-checklist.md) 4절)

**최근 작업 (2026.12.17)**

- ✅ 정식 1.0.0 기준선 릴리스 (api 1.0.0 #176/#177 · console 1.0.0 #140/#141 · booking 1.0.0 #114/#115, dev·운영 반영 2026.12.17, 운영·dev api `/health` 1.0.0 확인 2026.12.18): 기능 변경 없는 운영 안정화 기준선. 같은 릴리스에 console 0.27.0, booking 0.13.0(개인정보 처리 위탁 목록에 Stripe 추가, `POLICY_VERSION` `2026-12-v3`) 포함
- ✅ 진행 문서 현행화(2026.12.17): 오픈(2026.12.16) 후에도 2026.12.07 기준으로 남아 있던 진행률·단계 표·외부 세팅·사용자 남은 작업을 실제 상태로 갱신
- ✅ 예약 정책 전 지점 공통 + 예약 가능 기간 30일 + PayPal 21일 안전 장치 (api 0.26.0, dev·운영 반영 2026.12.17): 예약 마감·고객 변경 마감·고객 취소 마감·예약 가능 기간을 지점별에서 전 지점 공통 1개로 옮기고 관리자(`ADMIN`)만 수정(지점에는 최대 인원만 남음). 예약 가능 기간은 30일까지 설정 가능하되 PayPal 이 결제사로 켜져 있는 동안은 21일을 넘길 수 없음(21일 초과면 PayPal 켜기 거절, PayPal 사용 중 21일 초과 수정 거절 — 오류에 `PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED`). PayPal 사용 중 21일 넘게 남은 예약의 새 예약금이 필요한 고객 변경은 이메일 문의 안내로 거절(`DEPOSIT_CHANGE_CONTACT_STORE`), 날짜를 안 바꾸는 변경은 기간이 줄어도 허용. 로컬(`APP_ENV=local`)에서는 서버 시작·종료 텔레그램을 보내지 않음. Stripe 가승인 자동 취소 사유 `expired`(API 버전 2025-03-31.basil) 도 만료로 처리. 문서 용어 "셀프" → "고객". `branches` 의 옛 네 열은 롤백 안전을 위해 남겨 둠
- [ ] 후속 2개 릴리스: branches 의 미사용 4개 컬럼 제거 (0.26.0 운영 안정화 후. 롤백 안전을 위해 ① 다음 릴리스는 Drizzle 스키마에서만 삭제, DROP 마이그레이션 없음 ② 그 다음 릴리스에서 DROP) — 다음 작업 묶음에서 진행(사용자 결정 2026.12.18)
- ✅ 예약 사이트 지점 노출 순서 편집 (api 0.25.0 · console 0.26.0 · booking 0.11.1, dev·운영 반영 2026.12.17): 콘솔 지점 목록 화면에서 `ADMIN` 이 순서 편집으로 전 지점 순서를 한 번에 바꾸면 예약 사이트 지점 목록이 그 순서로 표시(예약 사이트는 `ONLINE` 지점 뒤에 `WALK_IN_ONLY` 지점, `HIDDEN` 은 표시 안 함) — api `PUT /admin/branches/order`(전 지점 ID 한 번씩, `displayOrder` 1부터 다시 매김, 감사 로그 `BRANCH_REORDER`, 목록이 어긋나면 `400 BRANCH_LIST_MISMATCH`). 지점 수정·추가에서는 노출 순서 입력을 없애고 신규 지점은 맨 뒤. booking 은 API 타입만 재생성(화면 변화 없음)
- ✅ `[시스템] API 서버 시작/종료` 텔레그램 (api 0.24.0, api #166/#168, dev·운영 반영 2026.12.17): API 서버가 시작·종료될 때 알림 채널에 환경·버전을 담아 발송
- ✅ 예약에 적용된 프로모션 저장 (api 0.23.0 · console 0.25.0 · booking 0.11.0, api #165/#168, console #132/#134, booking #105/#107, 마이그레이션 `0026`, dev·운영 반영 2026.12.17): 온라인 예약 생성 시 지점 프로모션 문구(영문)를 `reservations.promo_text` 로 복사해 이후 지점 문구가 바뀌어도 유지, 배포 시점의 방문 예정 온라인 예약에 현재 문구를 채움. 메일 `[[promo]]`(예약 상세 표 `Promotion` 행), 텔레그램 `- 프로모션:` 줄, 콘솔 예약 상세 `프로모션 (예약 시 적용)`, 예약 사이트 관리 화면 예약 카드에 표시
- ✅ 텔레그램 예약 알림 제목·예약금 용어 정리 (api 0.22.0 · console 0.24.1 · booking 0.10.2, api #163/#164, console #130/#131, booking #103/#104, dev·운영 반영 2026.12.17): 첫 줄을 `{이모지} [{지점}] {제목}` 으로(`신규 예약`·`예약 변경`·`예약 취소`·`노쇼`·`지점 이동`·`취소 복구`, 예약금 결과는 `예약 취소 / 예약금 50% 매입` 처럼 무슨 일인지 드러나게, "예약알림"·`[태그]` 삭제). `- 예약금:` 줄 용어 `승인`→`매입`, `가승인 취소`→`환불`(지점 이동만 `가승인 취소` 유지). 저장 카드 방문 3일 전 가승인 성공 시 `💳 예약금 가승인` 텔레그램 새로 발송. 3개 레포 한국어 "보증금" → "예약금" 통일(예약 사이트 중국어 간체 押金 → 订金)

**최근 작업 (2026.12.16)**

- ✅ 공식 오픈(2026.12.16): Squarespace 헤더·모바일 메뉴 `Reservations` 를 `booking.` 으로 전환. Instagram 예약 링크·Gmail 서명 링크도 교체. 2026.12.17 홈페이지 본문 `BOOK NOW`·`Book Now` 버튼 4개도 `booking.` 으로 교체(홈페이지 예약 링크 7개 모두 `booking.`). 남음: Google 비즈니스 프로필 예약 링크(변경 안내 공지 완료 2026.12.18, 반영 확인 대기), Elfsight 구독 해지(2026.12 말까지 지켜본 뒤 해지 예정)
- ✅ 공휴일 항상 일요일 영업시간 (api 0.21.0 · console 0.24.0, 마이그레이션 `0025_branches_drop_holiday_sunday`, 2026.12.16): 지점별 "공휴일 일요일 영업시간 적용" 옵션 삭제 — 공휴일에는 전 지점이 일요일 영업시간을 따르고, 다르게 운영하는 날은 슬롯 관리 날짜 지정 오버라이드로 설정
- ✅ 레거시 대기 예약금 Squarespace 결제 기록 (api 0.20.0 · console 0.23.0, api #159 · 릴리스 #160, console #126 · 릴리스 #127, dev·운영 반영 2026.12.16): 레거시 대기(`LEGACY_PENDING`) 고객이 이전 Squarespace 결제 링크로 예약금을 낸 경우 `ADMIN` 이 전환기 박스 `[Squarespace 결제 확인]` 으로 받은 금액을 기록 — 예약금 `환불 필요` 로 바뀌고 리마인더·자동 취소·시스템 알림 미결제에서 빠짐, 이후 `[Squarespace 환불처리]`·`[환불 완료 처리]`
- ✅ 헤더 `시스템 알림` 예약금 미결제 (api 0.19.0 · console 0.21.0, api #157 · 릴리스 #158, dev·운영 반영 2026.12.16): 헤더 `이슈 알림` 을 `시스템 알림` 으로 이름 변경, 예약금 미결제 예약(레거시 대기·가승인 실패)을 항목으로 표시 — 고객이 아직 결제할 수 있으면 기한과 `미결제 시 자동 취소`, 아니면 `직원 연락 필요`. 클릭하면 예약 상세. 결제·취소·방문일이 지나면 자동으로 빠짐. 가입 승인 대기는 승인할 수 있는 `ADMIN` 에게만
- ✅ 헤더 `예약 알림` 읽음 동기화 (api 0.18.0 · console 0.20.0, api #155 · 릴리스 #156, dev·운영 반영 2026.12.16): 예약을 열거나 `전체 읽음` 하면 `예약 알림` 배지가 줄고 그 항목이 읽음(흐리게, 점 없음)으로 표시 — 읽음 기준은 본인 예약 읽음 기록, 이미 읽은 예약도 새 변경이 생기면 다시 안 읽음. 패널을 여는 것만으로는 배지가 사라지지 않음. 20건 초과는 `20+`(탭 제목 `(20+)`)
- ✅ 예약 삭제 (api 0.17.0 · console 0.19.0, api #153 · 릴리스 #154, dev·운영 반영 2026.12.16): `ADMIN` 이 상세 Danger Zone 의 `[예약 삭제]`(예약번호 입력 확인)로 테스트 예약 등을 영구 삭제 — 목록·캘린더·통계에서 빠짐. 가승인·저장 카드·받은 예약금이 남았거나 결제 진행 중이면 거부(먼저 취소·환불), 고객 메일·텔레그램 없음, 감사 로그 `RESERVATION_DELETE`
- ✅ 이메일 오타 추천 국가 코드 예외 (api 0.16.2 · booking 0.10.1, api #152 · 릴리스 #154, dev·운영 반영 2026.12.16): 마지막 라벨만 다르고 둘 다 2글자면 입력 쪽 라벨을 `Intl.DisplayNames` 국가 목록으로 확인 — 실제 국가 코드(`yahoo.com.hk`·`yahoo.com.sg`·`yahoo.co.uk`)는 제안 없음, 없는 코드(`yahoo.com.tq`)는 `yahoo.com.tw` 제안
- ✅ 방문 전날 리마인더 대상 축소 (api 0.16.1, #150 · 릴리스 #151, dev·운영 반영 2026.12.16): 방문 전날에 잡거나 방문일을 내일로 바꾼 예약은 `VISIT_REMINDER` 를 보내지 않음(확정·변경 메일을 막 받았으므로) — 방문 2일 전 이전에 잡은 예약만 발송
- ✅ 예약금 미결제 레거시 예약 `레거시 대기` (api 0.16.0 · console 0.18.0 · booking 0.10.0, dev·운영 반영 2026.12.16): 이관 CSV `deposit_status = pending` 인 9인 이상 확정 예약을 `N/A` 대신 `LEGACY_PENDING` 으로 — 기한 전이면 결제 링크 메일·전날 리마인더·예약 사이트 관리 화면 결제(5개 언어)·기한 미결제 자동 취소, 기한·방문일이 지났거나 이메일이 없으면 메일·자동 취소 없이 직원 연락. 재업로드로 기존 이관 건 보정. 콘솔 예약금 필터 6묶음(`N/A`·`대기`·`가승인`·`승인 거절`·`환불`·`매입`). 운영 CSV 재업로드 완료(2026.12.16)
- ✅ 미열람 `NEW` 배지·`전체 읽음` (api 0.15.0 · console 0.17.0, dev·운영 반영 2026.12.16): 콘솔 예약 목록의 안 읽음 표시를 레거시 `N` 모양 `NEW` 배지(예약번호 오른쪽, 데스크톱·모바일)로 바꾸고, `[전체 읽음]` 버튼 + API `POST /admin/reservations/read-all`(본인 읽음만, 지점 범위)
- ✅ 오픈 전 점검 수정 (api #144, api 0.14.0, 운영 반영 2026.12.16): 레거시(Squarespace) 예약금 예약의 재가승인 필요 변경 차단(`409 LEGACY_CHANGE_CONTACT_STORE`), 처리 중 실패한 웹훅의 재전송 재처리(PayPal·Stripe·Brevo), 만료 후 도착한 Stripe 홀드 즉시 해제, 재가승인 일시 오류 시 `FAILED` 대신 `CREATED` 유지 + 지연 승인 안전망에 `FAILED` 포함, PayPal·Stripe·Brevo 호출 15초 제한·outbox 작업별 점유 갱신, DB 오류의 고객 정보가 로그·경보·`last_error` 로 나가지 않게 함(S-23), 운영 부팅 가드(`PAYPAL_ENV=live`·Turnstile·Stripe 라이브 키·웹훅 비밀값, `PAYMENT_TEST_EMAILS` 는 경보만), PayPal 가승인 `PENDING` 은 확정하지 않음, `PAYMENT_TEST_DEPOSIT_USD` 정수만, 저장 카드 가승인이 제공사 오류로 무료 취소 기한까지 실패하면 재시도 중단·직원 경보, 관리자 라우트 지점 범위 재점검(S-24, 누락 없음)
- ✅ 콘솔 `방문완료` 표시 (api #141 · console #98, 운영 릴리스 api #142 · console #99, api 0.12.0 · console 0.14.0): 방문 시각 + 10분(노쇼 처리 시작과 같은 시각)이 지난 `CONFIRMED` 예약을 콘솔에 `방문완료` 로 표시 — DB 상태·배치·예약금 흐름은 그대로. 관리자 API `displayStatus`(`VISITED`) 와 `status` 필터 `VISITED`(필터 `CONFIRMED` 는 방문 전 확정만).
- ✅ 고객 조회·재발송 상태 제한 (api #141 · booking #94, 운영 릴리스 api #142 · booking #95, api 0.12.0 · booking 0.8.1): 같은 "방문 시각 + 10분" 규칙으로 재발송은 방문 전 확정만(없으면 `예약 정보가 없습니다`), 조회는 방문 전 확정·취소만, 결제 대기는 "약 10분 뒤 새 예약" 안내(`409 RESERVATION_PAYMENT_INCOMPLETE`).
- ✅ 레거시 예약 이관 표시 (api 0.13.0, dev·운영 반영 2026.12.16): 모든 이관 예약의 비공개 메모 첫 줄 `[이관] 레거시 예약` — 신규 적재는 표시 줄 + 원문, 같은 CSV 재업로드는 표시가 없는 기존 예약에만 한 번 추가(콘솔 수정 메모 유지), 미리보기 `privateNoteMarkers`. 콘솔 미리보기 건수 표시(console 0.15.0)·운영 CSV 재업로드(2026.12.16) 완료
- ✅ 헤더 알림 숨김·전체 비우기 (api 0.13.0 · console 0.15.0, dev·운영 반영 2026.12.16): `예약 알림`·`이슈 알림` 팝오버의 항목별 숨김과 `전체 비우기` — 관리자 본인에게만 적용(원본 데이터 유지), 배지 수도 함께 줄고 새 알림은 다시 표시

**최근 작업 (2026.12.15)**

- ✅ 레거시 예약금 정정 (api #139 · console 0.13.0, 운영 릴리스 api #140, 2026.12.15): 이관 `confirm` 중 방문 예정 건은 `CAPTURED`(Squarespace 미환불), 재업로드로 기존 이관 건 정정, 직원이 Squarespace 환불 후 `deposit/legacy-refunded`(`ADMIN`)로 `REFUNDED` 기록. 예약금 `[재시도]` 버튼·`deposit/retry` 삭제 — 실패(`DEAD`) 작업은 원래 버튼(`예약금 환불`·새 `노쇼 위약금 승인`(`deposit/capture`)·`환불`)으로 다시 처리(PayPal·Stripe 공통, 취소·노쇼 예약 포함). 운영 CSV 재업로드 완료(2026.12.16)
- ✅ 마스킹 카드 표시 + 저장 카드 삭제(2026.12.15, api 0.9.0·console 0.10.0): 카드 브랜드·끝 4자리만 보관해 콘솔에 표시, 정산이 끝난 Stripe 저장 카드는 배치가 삭제 — api #127 · console #85, 운영 반영 2026.12.15
- ✅ 취소 메일 예약금 안내 시점 변경(2026.12.08 결정 → 2026.12.15 구현, api 0.9.1, 마이그레이션 `0019_cancel_mail_reason`): 취소 메일에서 예약금 문단을 빼고, 취소와 함께 하는 0% 해제도 결제사 성공 후 `DEPOSIT_VOIDED` 발송(고객·관리자 취소 공통). 이관 예약 취소 메일의 "가승인 $0 해제" 문구 해소, 가승인 실패 자동 취소 사유는 `[[cancel_reason]]` — 운영 반영 2026.12.15
- ✅ 변경 알림 전·후 비교 + 완료 화면 관리 토큰(2026.12.15, api 0.10.0, `feat/change-diff-notice`, 마이그레이션 `0020_change_mail_summary`): `[변경]` 텔레그램은 바뀐 줄만 취소선(`<s>이전</s> → 새 값`)과 `변경 항목` 줄, 변경 메일은 `[[change_summary]]` 표; 예약 완료 응답에 메일 링크와 같은 `manageToken` — console 0.11.1 변수 칩(`change_summary`)·booking 0.7.0 완료 화면 `/r/:token` 연결과 함께 운영 반영 2026.12.15
- ✅ 변경 메일 상세 표 헤더(2026.12.15, api 0.10.1, `feat/change-mail-details-header`, 마이그레이션 `0021_change_mail_details_header`·`0022_mail_drop_kst`): `BOOKING_MODIFIED` 예약 상세 표에 `Updated reservation` 헤더 행(`What changed` 와 같은 스타일), 고객 메일 `KST` 표기 제거, 텔레그램 수동 재발송 API 삭제(콘솔 0.12.0 과 함께 배포), 메일 발송 로그 요약을 모든 역할에 공개 — console 0.12.0 · booking 0.8.0 과 함께 운영 반영 2026.12.15
- ✅ 텔레그램 지연·미도착 수정(2026.12.15, api 0.9.2): 운영 발송 실패 `fetch failed (ETIMEDOUT)` 의 원인은 텔레그램 서버까지의 연결 시간(약 250ms)이 Node 기본 연결 시도 제한(250ms)과 겹친 것. 제한을 2.5초로 늘리고 텔레그램 요청은 시도당 5초 제한, 연결 실패는 1회 즉시 재시도, Node 이미지 `node:22.24.0-alpine3.25` 고정 — 운영 반영 2026.12.15
- ✅ booking 체크리스트 항목 정리(2026.12.15, booking 0.6.3, `fix/booking-checklist-items`): CI 가 api 저장소 `dev` 브랜치의 `openapi.json` 으로 `pnpm api:check` 실행(타입 재생성: `DEPOSIT_HOLD_PLACED`), Step 4 결제 영역 전용 `ErrorBoundary`(결제 오류 안내·새로고침·뒤로, 재가승인 모달 안에서도 동작, 접근 가능한 이름용 모달 제목 유지) — 운영 반영 2026.12.15
- ✅ console 체크리스트 항목 정리(2026.12.15, console 0.11.0, `feat/console-checklist-items`): CI `api:check`(같은 기준), 지점 등록 대화상자(`POST /admin/branches`, `ADMIN` 전용), 지점 수정에 다국어 이름·소개·프로모션, 주소, 지도 링크, 노출 순서, 신규 오픈 배지, 고객 변경·취소 마감 추가(`slug` 는 읽기 전용: api `PATCH /admin/branches/:id` 가 `slug` 를 받지 않음), `MANUAL` 공휴일 이름 수정, 메일 편집기 변수 `cancel_reason` — 운영 반영 2026.12.15. 남음: 해외 카드 결제 통계 직접 구현 — 데이터가 외부 Apps Script·Google 계정에만 있고 이 시스템에는 테이블·API 가 없음

**최근 작업 (2026.12.14)**

- ✅ 앱 버전 표기 (api #96 · 릴리스 #97, console #56 · 릴리스 #57): api `package.json` `version` 단일 관리 + `GET /health` 의 `version` 응답, console 로고 옆 `v<버전>` 표기(툴팁에 api 버전) — 두 저장소 `AGENTS.md` "앱 버전" 규칙 추가
- ✅ 결제사 선택(2026.12.14, api·console·booking `feat/payment-providers`): PayPal·Stripe 를 콘솔에서 켜고 끄기(연동 확인 후, 이후 한 번에 한 곳만 켜짐) — 코드·테스트 완료, Stripe 운영 키·웹훅 설정 후 2026.12.14 운영에서 켬. 운영 실카드로 카드 저장·날짜 변경·자동 가승인·가승인 완료 메일·즉시 가승인·고객 취소 50% 부분 승인 확인. 환불·3-D Secure 카드·노쇼 전액 승인도 확인(사용자 확인 2026.12.17). 운영은 Stripe 사용, PayPal 꺼 둠
- ✅ 문서 점검에서 나온 코드 문제 수정(2026.12.14, api `fix/audit-findings`): 기본 슬롯 저장 시 날짜 오버라이드 보존, PayPal `422` 결제수단 거절 `CAPTURE_DECLINED` 기록, `prod` PayPal 키 필수, 메일 템플릿 HTML 허용 목록 정리, 1년 비식별화에 고객 수행 로그 포함
- ✅ 문서 전면 점검(2026.12.14, api #98 · console #58 · booking #53): 세 저장소 문서를 현재 코드와 대조해 어긋난 내용 정리(api `docs/sync-with-code`, console `fix/no-show-window`, booking #53) — 만들지 않은 기능은 "구현 예정"으로 표시
- ✅ 통계 탭 분리(api #99/#100 · console #59/#60/#61/#62): console 통계 메뉴를 `예약금`(`/analytics/deposits`)·`해외 카드 결제`(`/analytics/card-payments`) 탭으로 나누고, 카드 결제 탭은 임시로 Apps Script 페이지를 `iframe` 으로 표시 — api `GET /admin/analytics/card-payments` 가 삽입 가능 여부를 확인하고 안 되면 콘솔이 500 공통 화면 표시(직접 구현 전 임시)

**최근 작업 (2026.12.13)**

- ✅ api #94 · 릴리스 #95: 노쇼 마킹 구간을 방문일 D+1 23:59 KST까지로 단축, 정상 방문 예약금 자동 `Void`를 방문일 +2일 `00:00 KST` 이후 매시간 배치로 변경(날짜 연기 재가승인 판정도 `+2일` 기준) — console(`fix/no-show-window`: 노쇼 버튼·재승인 사전 경고·안내 문구)·booking #53(재가승인 사전 안내 판정·5개 언어 안내 문구)도 같은 기준으로 수정

**최근 작업 (2026.12.08)**

- ✅ 카드 폼 기본 국가·booking 화면 다듬기 (api #90 → `dev`·운영(릴리스 #93), booking #50 → `dev`): PayPal 주문에 고객 전화번호 국가를 결제자 국가(`payer.address.country_code`)로 넣어 카드 폼 국가 선택이 그 국가로 열리게 함(운영 폼에서 확인) — booking은 국기 옆 `카드 발급 국가` 안내 삭제(운영 폼 203개국 실측: 국가별로 국기 위치가 달라 어긋남), Step 4 결제 버튼 문구를 Step 3과 같은 형식으로 통일, 선택 목록 포커스 색·하단 바 인원 글씨 강조, 타이머 라벨 `Time left to pay`, GNB 메뉴명 영어 고정

**최근 작업 (2026.12.07)**

- ✅ booking Step 3·4 화면 개선 (booking #42 · #43 · #44 · #46 · #47 → `dev`, booking #49 → prod): Step 4 PayPal 로그인 버튼 제거(`fundingSource: 'card'`), 카드 폼이 펼쳐지면 국기 옆 `카드 발급 국가` 안내 표시(국가 기본값이 접속 IP로 잡히는 혼동 방지), 안내 뱃지·`남은 시간` 칸을 연한 호박색으로 변경, Step 3 제출 버튼은 Turnstile 토큰을 받은 뒤 활성화(대기 중 `보안 확인 중...`)·제출 중 전체 화면 로딩 안내, Step 4 카드 폼의 PayPal `Pay` 버튼을 숨기고 브랜드색 자체 결제 버튼으로 제출(`submitCardForm()`, 샌드박스에서 승인까지 확인), 결제 버튼 문구 `Place a $100 USD Hold`. PayPal 한국 판매자 계정은 한국 내 구매자(카드·계정) 결제가 정책상 막혀 있어 운영 `$2` 검증은 해외 카드로 해야 한다
- ✅ 첫 운영 배포: 3개 레포 `dev` → `main` 릴리스(api #76 · booking #37 · console #48) — prod `/health` 정상
- ✅ 자동 메일 편집·전날 리마인더 (api #77 · console #49 → `dev`, api #78 · console #50 → prod): 자동 메일 10종 콘솔 편집(`ADMIN`, DB 단일 소스 `mail_templates.system_code` — 초기 문구는 시드 JSON, 배포 시 없는 행만 자동 삽입), 방문 전날 10:00 KST 리마인더 `VISIT_REMINDER`(매시 잡 `send-visit-reminders`), 직원 템플릿 `지점 변경 문의`는 `seed.js` 로 dev·prod 각 1회 추가 완료(환경별 메일 템플릿 11개) — console 편집기(Jodit, 프리셋 블록·표 행/열·제목 배지, 표 행 `값 없으면 숨김` 토글 + `숨김` 표시, placeholder 겹침 수정)
- ✅ 고객당 방문 예정 예약 1건 제한 확대 (api #77 · console #49, dev·prod 배포): 관리자 생성·전화번호 수정·취소 복구·이메일 교정, 고객 이메일 변경 `409 ACTIVE_RESERVATION_EXISTS`, 레거시 CSV 이관 행 거부. 링크 재발송 메일은 예약 1건 기준(상세 표 + 관리 버튼), `[[reservation_list]]` 삭제, `data-if` 다중 변수(`a,b`)

**최근 작업 (2026.12.06)**

- ✅ 환불 수수료 표시·예약금 버튼 정리 (api `feat/refund-fee` · console `feat/deposit-actions-danger-zone`, `dev` 배포): api 환불 시 PayPal이 돌려준 수수료 저장(`refunded_fee`, 마이그레이션 `0010`)·통계 순정산액 반영, PayPal 승인·환불 `Prefer: return=representation` — console 예약금 해제·환불 버튼을 Danger Zone으로 이동(예약금 패널은 보기 전용), 환불 건에 반환 수수료·최종 부담 수수료·환불 후 정산액 표시
- ✅ 날짜·시각 표기 통일 (`dev` 배포): booking 모든 시각 12시간제 `6:30 PM`(언어 무관)·날짜 월 이름 `Wed, Dec 9`, 상단 시계 칩 "Current time Mon, Dec 7, 3:30 AM"(분 바뀌면 즉시 갱신), 지점 변경 안내 "예약 지점은 변경할 수 없습니다. 취소 후 새로 예약" — api 메일 `[[reservation_date]]` `Dec 3`(레거시 형식)·`[[reservation_time]]` `6:30 PM` — console 메일 템플릿 변수 버튼 영문 변수 이름 표시. 저장·API는 `YYYY-MM-DD`·`HH:mm` 그대로

- ✅ booking UI 피드백 (`feat/kst-wording`, booking #35, `dev` 배포): 모든 화면 상단 "한국 표준시(서울) 기준 · 현재 HH:mm" 안내 + 시각 뒤 `KST` 제거, 단체 D-2 날짜 변경 불가 안내 간결화, 지점 변경(취소 후 재예약) 안내 일반·단체 공통 강조
- ✅ 중복 의심 그룹 보기 (api #73 · console #46, `dev` 머지·배포): api `GET /admin/reservations/duplicate-groups`(이메일·전화번호로 이어지는 예약 묶음, 겹치는 값 표시) — console `중복 의심` 칩 기본 `그룹 보기`(그룹 카드·겹치는 값 강조, 클릭 시 상세) / `목록 보기` 전환
- ✅ 메일 템플릿 설정 화면 개선 (api #72 · console #45, `dev` 머지): api 초안 미리보기 `POST /admin/mail-templates/preview`(샘플 고객·실제 지점, 발송·저장 없음) — console 템플릿 목록·편집기(수정·활성 토글·삭제 확인), 변수 그룹 삽입 버튼, 실시간 미리보기(빈 `sandbox` iframe), 대체 지점 변수 사용 시 `requiresAltBranch` 자동 체크
- ✅ (api #70 · console #43, dev·prod 배포) api 콘솔 레거시 예약 CSV 업로드 `POST /admin/migration/reservations`(`preview`/`apply`, 슈퍼 관리자 전용, `me.isSuperAdmin`, CSV 메모리 전용·로그 미기록) + 10분 단위가 아닌 시각 정시 보정(`corrected`, CLI 공통) + 원화 예약금 실행일 기준 환율 USD 환산(`krwPerUsd`, 메모 기록, 환율 없는 적용 `400 LEGACY_KRW_RATE_REQUIRED`) + `pax` 전화번호 형식 행 인원 입력(`paxNeedsInput`/`paxOverrides`, `400 LEGACY_PAX_INPUT_REQUIRED`) — console 마이그레이션 메뉴(환율·인원 입력 포함)
- ✅ booking UI 언어 추가 ja·zh-Hans·zh-Hant (booking #34, dev·prod 배포)
- ✅ 통계·이슈 알림 정리 (api #70 · console #43, dev·prod 배포): 예약율 제거, 국가별 상위 5개국 색상 통일·표 더보기, 천 단위 쉼표, 이슈 알림 `방문 임박` 제거
- ✅ 감사 로그 범위 보강 (api #70, dev·prod 배포): 추가·수정·삭제 전부 기록 원칙, 레거시 이관 `apply` 실패 `FAILURE` 기록·성공 요약(`target_summary`), `RESERVATION_PURGE`(미결제 홀드 삭제 배치), `EMAIL_BOUNCE`(Brevo 반송 Webhook)
- ✅ 슈퍼 관리자·상태 변경 정리 (api #70 · console #43, dev·prod 배포): api `admin_users.is_super_admin` 저장 플래그(마이그레이션 `0009`, 부트스트랩 자동 부여·콘솔 부여/회수·마지막 슈퍼 관리자 보호), 예약 상세 원본 알림 로그 슈퍼 관리자 전용(그 외 최근 메일·텔레그램 발송 시각만), 취소 복구 `CANCELLED` → `CONFIRMED`(`ADMIN`, 슬롯 재검증, `[취소 복구]`), 본인 이름 변경 `PATCH /admin/auth/me`, 텔레그램 콘솔 링크 규칙(`consoleLinkLine`)·예약 연결 경보 링크 — console Danger Zone 상태 변경 확인 대화상자, 사용자 탭 `SUPER ADMIN` 부여, 계정 설정 `/account`, 좌측 사이드바 GNB
- ✅ console UI 피드백 (console #43, dev·prod 배포): 공통 `Select`·상태 배지·다중 선택 필터(`전체 해제`·0개 선택 시 결과 없음), 목록 기본 필터, 새로고침·텔레그램 컬럼 제거, 캘린더 조회 전용(일간 오버라이드 수정·월간 `점유` 배지 제거)
- ✅ api `feat/payment-test-deposit`: 운영 실카드 소액 검증용 `PAYMENT_TEST_EMAILS`·`PAYMENT_TEST_DEPOSIT_USD`(목록 이메일 9인+ 예약금 `$2`, 노쇼 `$2`·D-2 50% `$1` 승인) — booking·console은 서버 금액을 그대로 표시해 변경 없음
- ✅ booking #29 (Step 2~4 공용 하단 선택 바 `SelectionBar`, 입력칸 검증 스타일, 고객 문구 `Charged`·`Released (not charged)`, Step 4 제목에서 PayPal 제거) · #30 (결제 시간 만료 → Step 2 슬롯 재확인·입력 정보 유지, 단계 이동 시 맨 위로 스크롤) — `dev` 머지·배포 완료
- ✅ booking #31 (Step 4 위약금 동의 전 PayPal 버튼 비활성·클릭 시 안내, PayPal 카드 폼 z-index, 결제 완료 직후 깜빡임 수정, 공용 `CopyButton`·복사 토스트, Step 4·재가승인 화면 간소화, Step 1~3 가독성, 탭 잔여 수 제거, 홀드 재사용·이탈 해제 연동) — `dev` 머지·배포 완료
- ✅ api #65 (결제 단계 재제출 시 같은 홀드 재사용 `resumePendingToken`, 이탈 해제 `POST /public/reservations/:code/release`, 30일 후 미결제 홀드 삭제 `purge-abandoned-holds`, 가승인 경합 가드) — `dev` 머지·배포 완료
- ✅ api #64 · console #39 (결제 대기·미완료 예약 직원 화면 숨김 `STAFF_VISIBLE_STATUSES`, 텔레그램 배지 `TG` 제거) · console #40 (모바일 팝업 잘림 수정, 알림 신규·변경·취소 배지·KST 시각) — `dev` 머지·배포 완료
- ✅ console 파비콘·apple-touch-icon 추가 (booking과 같은 로고)
- ✅ 고객 메일 헤더에 왕비집 로고 (booking 호스팅 이미지, 자동·수동 템플릿 공통)

## 2. 배포 환경 현황

| 환경 | 대상 | 상태 | 배포 방식 |
|---|---|:---:|---|
| api dev 서버 | `https://dev-api.<도메인>` | ✅ 운영 중 | `dev` 머지 시 GitHub Actions 자동 배포, 결과 DEV 채널 알림(`[DEV] ✅ [배포] API - 성공`, v1.2.0 전 `[Github]`) |
| api prod 서버 | `https://api.<도메인>` | ✅ 운영 중 | `main` 머지(릴리스 PR) 시 자동 배포 — 첫 배포 2026.12.07 (#76), 운영 최신 1.10.0(2026.12.24) |
| booking dev / prod | `dev-booking.` / `booking.` | ✅ dev·prod 배포 | GitHub Actions → Cloudflare Pages (`main` 첫 배포 2026.12.07, #37, 운영 최신 1.0.4(2026.12.18)) — 고객 오픈 2026.12.16 |
| console dev / prod | `dev-admin.` / `admin.` | ✅ dev·prod 배포 | GitHub Actions → Cloudflare Pages (`main` 첫 배포 2026.12.07 #48, 운영 최신 1.9.0(2026.12.23)) |
| 외부 감시 | UptimeRobot `/health` | ✅ dev·prod | prod Monitor 등록 완료(사용자) |

## 3. 외부 세팅 요약

세부 항목과 완료 기록은 [setup-checklist.md](setup-checklist.md)에 있다.

| 영역 | 상태 | 남은 일 |
|---|:---:|---|
| OCI 서버 2대 · Tailscale · 방화벽 · DNS(`api.`·`dev-api.`) | ✅ | — (prod `.env`·시드 준비 후 첫 배포 2026.12.07) |
| GitHub (브랜치 규칙 · Environments · 배포 시크릿) | ✅ | — |
| Brevo · Google · Kakao · Turnstile · 텔레그램 · 공휴일 API 키 | ✅ | — (Brevo prod Webhook 수신 확인 2026.12.07. Turnstile 은 운영·dev 위젯 분리 — 운영은 운영 호스트만, dev 는 dev·로컬 호스트만) |
| PayPal · Stripe | ✅ | — (운영은 Stripe 사용·PayPal 꺼 둠. PayPal Live Webhook 등록 완료, Sandbox 잔여 확인은 종료) |
| Cloudflare R2 · age 백업 키 | ✅ | prod 타이머 설치·매일 R2 업로드 정상(2026.12.07~). 남음: 복구 검증(api 6단계, 사용자 결정 2026.12.18: 남은 작업 중 마지막에 실행) |
| Cloudflare Pages · DNS(`booking.`·`admin.` 등) | ✅ | — (`booking.`·`admin.` 200, DNS 확인 2026.12.15) |
| UptimeRobot | ✅ | 알림은 이메일 + 앱 푸시. 텔레그램 연동은 유료라 연결 안 함(사용자 결정 2026.12.18) |
| 운영 정책 · 약관 · 전환 준비 | 🔄 | Google 비즈니스 프로필 링크(공지 완료, 반영 확인 대기)·Elfsight 해지(2026.12 말 예정), 직원 역할 브리핑, setup-checklist 3절 (약관 결제 처리자 Stripe 추가는 booking 0.13.0 운영 반영 완료) |

## 4. 주요 이정표

| 이정표 | 상태 | 날짜 |
|---|:---:|---|
| 설계 문서 확정 · 3개 레포 브랜치 규칙(`dev`·`main` PR 전용) | ✅ | 2026.12.04 |
| API 0단계 · dev 서버 첫 자동 배포 | ✅ | 2026.12.04 |
| API 1단계 (고객 예약 API) | ✅ | 2026.12.04 |
| booking 1단계 (고객 예약 웹 · 고객 예약 관리) | ✅ | 2026.12.05 |
| booking dev 첫 배포 (Cloudflare Pages) | ✅ | 2026.12.05 |
| API 2단계 (관리자 로그인 · 예약 관리 API) | ✅ | 2026.12.05 |
| console dev 첫 배포 (Cloudflare Pages) | ✅ | 2026.12.05 |
| console 3·5단계 · API 3·5단계 완료 (`dev`), 4단계 코드 완료(Sandbox Void·환불 확인 잔여) | ✅ | 2026.12.05 |
| prod 첫 릴리스 (`dev` → `main`) | ✅ | 2026.12.07 |
| 레거시 데이터 이관(4,224건) · 공식 오픈(Squarespace 메뉴 → `booking.`) | ✅ | 이관 2026.12.06~12.16, 오픈 2026.12.16 |

## 5. 사용자 남은 작업 (2026.12.17)

코드로 할 일은 없고 계정·서버·결정이 필요한 항목이다. 세부 절차는 [setup-checklist.md](setup-checklist.md)와 [dev-checklist.md](dev-checklist.md) "사용자 수동 확인 체크리스트"에 있다.

- [ ] 백업 복구 검증: 운영자 맥에서 age 비밀키로 `ops/restore-db.sh --identity <age 비밀키> <내려받은 .dump.age>` 실행(R2 업로드·타이머는 2026.12.07부터 정상) — 사용자 결정(2026.12.18): 남은 작업 중 마지막에 실행
- [x] 홈페이지 본문 `BOOK NOW`·`Book Now` 버튼 4개 `booking.` 으로 교체 (2026.12.17 사용자 변경, 공개 HTML 확인). 옛 외부 링크용 URL 매핑 `/reservations -> https://booking.<도메인> 301` 도 2026.12.17 적용(사용자 설정·확인)
- [ ] Google 비즈니스 프로필 예약 링크 `booking.` 으로 교체 (Instagram·Gmail 서명 링크는 교체 완료) — 변경 안내 공지 완료(2026.12.18), 반영 확인 대기
- [ ] Elfsight 예약 구독 해지 (현재 유지 중) — 2026.12 말까지 지켜본 뒤 해지 예정(사용자 결정 2026.12.18)
- [ ] 직원 역할별 권한 브리핑 — 새 시스템으로 첫 일반 예약·단체(9인+) 예약이 들어오는 것을 확인한 뒤 공지 예정 — 브리핑 문서: console `docs/policies/staff-role-guide.md`(2026.12.18 작성)
- [x] ~~PayPal Sandbox: 콘솔 [해제]로 dev `WBJ-KPWHWS` 가승인 Void 확인, 승인 건 수동 환불(부분·전액) 확인~~ — 종료: 운영은 Stripe 사용(사용자 결정 2026.12.17)
- [x] 운영 실카드 소액 결제 테스트(`PAYMENT_TEST_EMAILS`, $2) — Stripe 운영 실카드로 확인(가승인·50% 부분 승인·환불·3-D Secure·노쇼 전액 승인), `PAYMENT_TEST_EMAILS` 비움
- [x] DNS `dev-admin.` CNAME 정리 및 Google·Kakao OAuth 실제 로그인 확인 — DNS 완료(`dev-admin.` → Pages CNAME, 응답 200, 2026.12.18 확인). OAuth: 사용자가 dev 콘솔에 OAuth 로 로그인해 변경사항을 계속 테스트해 옴(사용자 확인 2026.12.18)
- [x] prod 서버 `<배포 경로>/.env`: `EMAIL_WEBHOOK_SECRET`(없으면 부팅 실패), `R2_*`, `BACKUP_AGE_PUBLIC_KEY` 등 → 첫 배포 후 `sudo <배포 경로>/ops/install-systemd.sh --env prod` — prod 타이머 설치 완료(2026.12.07부터 매일 R2 업로드). dev VM 은 호스트 점검 타이머 설치(2026.12.18, `--env dev`)
- [ ] dev 실브라우저 확인: 콘솔 iOS Safari 모바일 팝업 — (탭 잔여 수 제거는 booking #31, 홀드 재사용은 api #65 통합 테스트로 확인. Sandbox 실결제는 운영 Stripe 로 종료)
- [ ] (선택) 메일 발신자 프로필 사진: BIMI — SPF 추가·DMARC `p=quarantine; pct=100` 강화 완료(2026.12.18, Gmail `DMARC: PASS` 확인). 로고 `assets/public/brand/wangbijib-bimi.svg` 는 SVG 디자인 확정(사용자 결정 2026.12.18, 원본 구름 꼬리 포함), Gmail 유료 CMC/VMC 는 미룸. 서빙은 공용 브랜드 이미지 라우트 `GET /api/v1/assets/brand/:file`(기존 PNG 라우트를 대체, `.svg` → `image/svg+xml`, 1일 캐시, `app.test.ts`)로 api v1.1.0 에 추가 — dev·운영 반영 2026.12.18(릴리스 #179), `default._bimi` TXT `v=BIMI1; l=https://api.wangbijib-restaurant.com/api/v1/assets/brand/wangbijib-bimi.svg;` 는 사용자가 2026.12.18 등록. 2026.12.19 확인: DNS TXT 조회 값 일치, 운영·dev 로고 주소 `200 image/svg+xml`(운영 `max-age=86400`), 운영 응답 SVG 가 저장소 파일과 같음(SHA-1 일치). 남은 일: 받은편지함 로고 표시는 Gmail 유료 CMC/VMC 인증서가 있어야 해서 미룸(사용자 결정) (setup-checklist)
- [x] Cloudflare Turnstile 위젯 허용 호스트 정리 — 운영·dev 는 사이트 키가 다른 별도 위젯(운영 `…GjEe1nw9mesB4zP`, dev `…GcJyYfZTgM86EI0`). 운영 위젯은 운영 호스트만(로컬 주소는 처음부터 없음), dev 위젯은 dev·로컬 호스트만(운영 호스트는 2026.12.17 제거)
- [x] 레거시 `reservation` 시트 CSV를 콘솔 **마이그레이션** 메뉴(슈퍼 관리자)에서 업로드 → 미리보기 확인 → 적재 — 5회(2026.12.06~12.16, 재업로드 포함), 4,224건
- [x] ~~한국어 고객 메일 문구 검토~~ — 종료: 메일 언어 개념 제거 결정(2026.12.06), 모든 메일은 영문 1벌·정의된 내용 그대로 발송
- [x] Dependabot 보안 알림·보안 수정 PR 활성화(S-18, 2026.12.05, 3개 레포 — 버전 업데이트 PR은 끔). 보안 수정 PR은 기본 브랜치 `main` 대상으로 올라오므로 `dev` 경유로 옮겨 처리
- [x] Squarespace 운영 `Reservations` 링크 — 헤더·모바일 메뉴를 `booking.` 으로 전환(2026.12.16, 공식 오픈). 본문 버튼 4개는 2026.12.17 교체(위 항목)
- [ ] 방문 분석: 공식 사이트 빌더(Squarespace) 쪽 분석 도구로 처리(예약 사이트 교차 도메인 분석은 보류)
- [x] 운영 실결제 검증(`$2`) — Stripe 운영 실카드로 확인, `PAYMENT_TEST_EMAILS` 비움 ([setup-checklist.md](setup-checklist.md))
- [x] `main`(운영) 배포 — 첫 릴리스 2026.12.07(api #76 · booking #37 · console #48), 이후 api 릴리스 #78 · #80 · #82 · #84 · #89 · #93 · #95 · #97 …, 운영 최신 api 1.8.0 · console 1.9.0 · booking 1.0.4(2026.12.19 웹 푸시 수정·홈 화면 앱 새 빌드·푸시 글 텔레그램 형식·모션 상시 반영·알림 지우기 모션 한 번에·My 메뉴 `앱 설치`(홈 화면 앱 이름은 처음 그대로)·모션 전수 점검·지점 이동 알림 취소/신규 릴리스, 2026.12.23 지점 변경 문의 중 표시·예약 정책 읽기 전용 릴리스; 정식 1.0.0 릴리스 2026.12.17)

## 6. 갱신 규칙

- 단계가 끝나거나 배포 환경·외부 세팅 상태가 바뀌면 해당 레포 체크리스트와 이 문서를 같은 PR에서 갱신한다. 상단 진행률(막대·퍼센트·기준일)도 함께 다시 계산한다.
- 날짜는 완료한 날(KST)을 적는다. 진행 중 단계는 🔄로 바꾸고 비고에 현재 작업을 한 줄로 적는다.
