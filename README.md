# Wangbijib RMS
## 왕비집 예약 및 관리 시스템

**프로젝트명:** `wangbijib-rms`  
**프로젝트 유형:** 음식점 예약 및 관리 시스템  
**문서버전:** Draft 0.61  
**최근작성일:** 2026.12.26 16:56:18
**상태:** 아키텍처 및 상세설계 완료

---

## 1. 프로젝트 개요

Wangbijib RMS는 왕비집(Wangbijib) 및 한식 왕비집(Hansik Wangbijib)을 방문하는 **해외(외국인) 고객** 에게 온라인 예약 서비스를 제공하고, 본사와 매장 직원이 예약을 효율적으로 관리할 수 있도록 구축하는 자체 통합 예약 플랫폼이다. *(국내 고객은 기존 캐치테이블·네이버예약 채널로 별도 운영)*

기존 외부 예약 위젯(Elfsight)을 **완전히 종료** 하고, 예약 접수부터 고객의 직접 조회·변경·취소, 단체 예약금 관리, 매장 운영 통계까지 하나의 시스템으로 전면 대체한다.

기존 브랜드 홈페이지(Squarespace)는 그대로 유지하되, 예약 화면과 관리 시스템은 자체 서비스로 전환한다. 기존 구글 시트 예약 데이터(전환기 방문 예정 예약 포함)는 초기 1회 이관(2026.12.06~12.16, 4,224건) 후 새 콘솔에서 관리하며, 별도 레거시 플래그 없이 예약 일자 기준으로 자연스럽게 구분해 통합 조회·통계에 활용한 뒤 레거시 도구를 종료한다.

### 주요 목표

- 외부 예약 위젯(Elfsight) 완전 퇴출 및 자체 예약 시스템 전면 도입
- 해외 고객이 편리하게 이용할 수 있는 다국어 온라인 예약 경험 제공
- 고객 스스로 예약을 조회·변경·취소할 수 있는 고객 예약 관리 지원
- 지점별 노출 모드(`booking_mode`), 요일별 영업시간·브레이크타임(`branch_operating_hours`), 기본 정원 및 날짜 지정 슬롯 오버라이드 실시간 관리
- 단체 예약금 가승인 자동화 — 예약금 대상 기본 5인 이상, 인원별 예약금 구간표 전체를 콘솔에서 설정 (정상 방문·D-3 이전 취소 시 수수료 0원 해제, D-2~당일 취소·노쇼 시 4단계 위약금 청구)
- 매장 운영에 필요한 예약 통계(유효 예약·노쇼율·취소율·국가별 예약 분포) 및 감사 이력 제공
- 기존 구글 시트 과거 데이터 1회 이관(일자 기준 자연 구분) 및 전환기 기존 예약 정리 후 레거시 도구 종료
- 무료 또는 저비용 클라우드 기반의 안정적 운영

---

## 2. 개발 배경

### 2.1 기존 시스템 현황

| 구성 요소 | 현재 운영 방식 |
|---|---|
| 브랜드 홈페이지 | Squarespace (`https://www.wangbijib-restaurant.com/`) |
| 사이트 구성 | Home (`/`), Menu (`/menu`), Branches (`/branches`), Reservations (`/reservations`) |
| 예약 접수 | 외부 예약 위젯 (Elfsight — 종료 대상) |
| 예약 데이터 및 관리 | Google Sheets + 자체 관리 도구 (`wangbijib-rms-admin` — 전환기 기존 예약 처리 완료 후 종료 대상) |
| 단체 예약금 처리 | 9인 이상 예약 시 수동 확인 후 결제 링크 메일 발송 → 방문 시 수동 환불 |

### 2.2 기존 시스템의 한계

1. **고객 불편 및 매장 응대 부담:** 기존 위젯은 단순 예약 접수만 가능해 고객이 직접 예약을 변경하거나 취소할 수 없다. 모든 변경·취소 문의가 이메일로 몰려 매장 직원의 반복 업무가 크다.
2. **슬롯 관리 우회 및 전 지점 동시 마감 이슈 (치명적 한계):** Elfsight 위젯 자체의 한계로 인해 예약 슬롯(정원) 마감을 Google Calendar에 이벤트를 생성·삭제하는 방식으로 우회 운영하고 있다. 이로 인해 **특정 한 지점의 시간대를 마감 처리하면 전체 지점의 동일 시간대 슬롯이 함께 막히는 치명적인 이슈** 가 발생한다.
3. **운영 정책 반영 한계:** 지점별 최대 인원, 브레이크타임, 임시 휴무 규칙 등 매장 운영 정책을 외부 위젯에 맞추기 위해 별도 우회 스크립트에 의존해야 했다.
4. **단체 예약금 수동 환불 및 수수료 손실:** 9인 이상 단체 예약금을 선결제 받은 뒤, 정상 방문 시 기존 관리 도구에서는 Squarespace 결제 페이지로 이동하는 링크 버튼만 제공해 직원이 직접 접속해 건별로 일일이 환불 처리해야 한다. 또한 환불 과정에서 매장이 결제 수수료까지 부담해 왔다.

### 2.3 신규 시스템 도입 효과

예약 접수, 고객 변경·취소, 단체 예약금 가승인, 매장 관리 및 통계를 하나의 자체 시스템으로 통합하여 고객 편의성과 매장 운영 효율을 동시에 높인다.

---

## 3. 주요 사용자 및 기능

### 3.1 고객용 예약 서비스 (`booking.wangbijib-restaurant.com`)

**대상:** 왕비집 및 한식 왕비집의 해외(외국인) 고객 *(국내 고객은 캐치테이블·네이버예약 별도 운영)*

- **지점·날짜·시간·인원 선택:** 지점별 3단계 노출 모드(`booking_mode`: `ONLINE` / `WALK_IN_ONLY` / `HIDDEN`), 요일별 영업시간·정기 휴무·브레이크타임(`branch_operating_hours`), 일자별 슬롯 오버라이드, 한국 공휴일 표시(날짜 선택기 "Public holiday" 라벨, 공휴일은 전 지점 일요일 영업시간 적용), 최대 인원 및 실시간 잔여 팀 수를 즉시 반영
- **비회원 고객 예약 관리:** 회원가입이나 로그인 없이, 예약 확인 이메일에 포함된 **전용 보안 링크** 로 본인의 예약을 조회·변경·취소·이메일 수정 (링크 분실 시 **예약 조회** (예약번호 + 이메일 또는 전화번호)로 즉시 진입하거나, 이메일만 입력해 방문 예정 예약과 관리 링크를 메일로 재수신)
- **고객당 방문 예정 예약 1건 제한:** 같은 이메일 또는 전화번호로 방문 예정 활성 예약이 이미 있으면 신규 예약을 막고 기존 예약 변경(관리 링크·예약 조회)을 안내 (방문 시각 경과·취소·만료·노쇼 후에는 새 예약 가능, 관리자 수동 예약은 예외)
- **단체 예약금 자동화 (예약금 대상 인원 — 기본 5인 이상, 2026.12.26):** 인원수별 차등 예약금(USD 기준)을 예약 화면에서 카드로 **임시 가승인(홀드)** 후 즉시 예약 확정 (확정 예약에서 현재 구간 금액이 더 큰 인원 증가 시 관리 링크에서 새 전체 예약금액으로 **증원 재가승인(교체)** 가능 — 성공 시 기존 가승인은 자동 해제되어 예약당 가승인은 항상 1건)
- **다국어 지원:** 고객 예약 화면 UI는 영어 기본 제공, 한국어 우선 지원 후 일본어·중국어로 단계적 확장. 고객 메일은 언어 개념 없이 정의된 영문 그대로 발송(영문 운영)
- **명확한 시간 표기:** 해외 고객 혼선을 막기 위해 모든 예약 일시는 한국 표준시(`Asia/Seoul, KST`) 기준으로 안내

### 3.2 관리자 서비스 (`admin.wangbijib-restaurant.com`)

**대상:** 본사 관리자 및 각 지점 직원

- **관리자 수동 예약 생성:** 전화·현장·80인 이상 대형 단체 예약을 콘솔에서 직접 입력 (즉시 확정, 예약금 대상 인원이면 예약금 결제 대기 + 결제 안내 메일)
- **예약 통합 관리 및 실시간 콘솔:** 지점·날짜·상태·예약금·사용자별 개인 미열람(`reservation_reads`) 기준 검색 및 필터, 월간·주간·일간 캘린더, **모바일 반응형 UI**, **Fastify SSE 실시간 푸시(`/api/v1/admin/events`)** 기반 예약·알림·슬롯 즉시 갱신(변경 행 하이라이트, 헤더 "예약 알림" 활동 피드, 휴대폰 홈 화면 앱 웹 푸시·앱 아이콘 배지 — 서버 VAPID 키 설정 시), 예약 상세 확인·수정, **관리자 지점 이동** (원래 예약 취소 + 대상 지점 새 예약 생성, 예약금 가승인은 새 예약으로 이전 — 고객은 취소 후 재예약, 위약금 구간만 이메일 요청 → 직원 이동), 상태 관리(확정·노쇼·취소 — **별도 방문 마킹 없이 방문 시각 10분 후 ~ D+1(KST) 구간에서만 노쇼 수동 마킹** )
- **단체 예약금 관리:** 가승인 상태 및 만료일(29일) 확인, 정상 방문(D+0 ~ D+1 노쇼 미마킹) 시 방문일 +2일 **자동 `Void` 릴리즈** (현장 요청 시 콘솔 즉시 수동 해제 병행, 수수료 0원, `CONFIRMED` 유지), 위약금 구간 취소(D-2 50% / D-1·당일 100%) 및 노쇼 확정 시 **예약금 전액/부분 청구** (관리자 취소 시 매장 귀책 등 예외 면제 선택 가능, 사용 중인 결제사(PayPal·Stripe)로 매입 후 **결제 수수료 차감 순수령액 기준 지점 정산** ), 승인 건 `MANAGER` 이상(할당 지점) 사후 환불(100%/50%) 지원
- **지점·슬롯 관리:** 지점별 3단계 노출 모드(`booking_mode`: `ONLINE` / `WALK_IN_ONLY` / `HIDDEN`), 요일별 영업시간·정기 휴무·브레이크타임(`branch_operating_hours`), **10분 단위 슬롯·기본 1팀** 지점별 슬롯 목록·기본 정원(`slot_defaults` — 전역 시간대 마스터 없이 행이 있는 시각만 존재, 영업시간 기준 자동 생성, `0`=마감 / `1`=오픈), **지점별 날짜 지정 슬롯 오버라이드(`slot_overrides`)** 로 임시 휴무·특수일 영업 조정·슬롯 오픈/마감 통합 관리, **한국 공휴일(`public_holidays`)** 공공데이터포털 특일정보 자동 동기화(매년 12월 1일(다음 해 공휴일) + 매월 1일) 및 `ADMIN` 수동 보정, 공휴일은 전 지점 일요일 영업시간 적용(다르게 운영하는 날은 `slot_overrides`)
- **운영 편의 기능:** 이메일 반송(오타) 확인 및 수정 재발송(관리 토큰 회전), **직원 수동 메일 템플릿 관리** (`ADMIN` 생성·수정·삭제, `MANAGER` 조회·발송; 자동 발송 메일 13종은 DB 시드(`mail_templates.system_code`) + `ADMIN` 콘솔 수정, 방문 전날 리마인더 포함), **매장·본사 텔레그램 자동 알림 및 발송 이력(`telegram_logs`) 추적** (지점 채널 + 통합 예약알림(`HQ`) + 시스템알림(`ALERT`, 관리자 운영 `[어드민]`·`[예약]` 알림) + DEV 채널(`TELEGRAM_CHAT_ID_TEST`, 기술 `[서버]`·`[배치]`·`[예약]`·`[배포]` 알림, 운영은 `[PROD]` 접두어); 제목은 `[분류] 대상 - 상태`; DEV 채널을 뺀 모든 Chat ID는 환경변수가 아닌 DB(`telegram_channels`·`branches.telegram_chat_id`)에 저장하고 초기값은 gitignore 대상 시드 파일 `seed/telegram-channels.local.json`에서 적재, 이후 `ADMIN` 전용 콘솔 설정; 알림·바운스 상태는 로그에서 파생 계산)
- **예약 통계 대시보드:** 기간·지점·시간대별 유효 예약 수, 노쇼율·취소율, 예약금 승인액 및 PayPal 수수료 차감 순정산액(`depositNetSettlementUsd`), 전화번호 국가코드 기준 국가별 예약 분포 조회
- **권한 및 이력 관리:** Google·Kakao 간편가입 신청 및 본사 관리자 승인 기반의 역할별(전체 관리자 / 지점 관리자 / 개인 읽음 상태를 제외한 읽기 전용 조회자)·지점별 접근 권한 분리, 모든 주요 변경 이력(`changes_json`) 기록

### 3.3 향후 확장 기능

- 해외 간편결제(WeChat Pay · Alipay · Line Pay) 연동 확장
- 상습 노쇼 관리 및 제한 정책

---

## 4. 서비스 구성 및 핵심 운영 정책

### 4.1 전체 서비스 흐름

```mermaid
flowchart LR
    Guest["고객"]
    Admin["매장 직원 / 본사 관리자"]

    Homepage["기존 홈페이지 (Squarespace)"]
    Booking["고객용 예약 페이지\nbooking.wangbijib-restaurant.com"]
    Console["관리자 대시보드\nadmin.wangbijib-restaurant.com"]
    Server["예약 통합 서버 & 데이터베이스"]
    Email["예약 안내 이메일 (Brevo)"]
    PayPal["단체 예약금 결제 (PayPal · Stripe)"]

    Guest --> Homepage --> Booking --> Server
    Booking -.->|"예약금 대상 카드 가승인"| PayPal
    Admin --> Console --> Server
    Server --> Email -.->|"확인 / 변경·취소 링크"| Guest
    Server --> PayPal
```

### 4.2 기존 홈페이지와의 연결

- 기존 Squarespace 홈페이지(`https://www.wangbijib-restaurant.com/`)의 `Home`, `Menu`, `Branches` 페이지는 그대로 유지한다.
- `Reservations` 메뉴·버튼 클릭 시 신규 전용 예약 페이지(`booking.wangbijib-restaurant.com`)로 자연스럽게 이동하도록 연결한다. (모바일 사용성과 단체 예약금 카드 결제의 안정성을 위해 홈페이지 내부 삽입 대신 전용 페이지 방식을 채택)

### 4.3 단체 예약금 및 예약 마감 운영 방식

기본 구간표(콘솔에서 변경 가능):

| 인원 | 예약금 (USD) | 처리 방식 |
|---|---|---|
| 1 ~ 4명 (구간 없음) | 없음 | 예약 신청 즉시 확정 |
| 5 ~ 8명 | $50 | 카드 가승인(임시 홀드) 후 즉시 확정 |
| 9 ~ 19명 | $100 | 카드 가승인(임시 홀드) 후 즉시 확정 |
| 20 ~ 79명 | 10명당 +$100 (최대 $700) | 카드 가승인(임시 홀드) 후 즉시 확정 |
| 80명 이상 | 별도 문의 | 온라인 접수 제한 (매장 직접 문의 안내) |

> **예약금 구간표 (2026.12.26):** 인원별 예약금 구간표 전체(시작 인원·끝 인원·금액 행, `booking_policy.deposit_tiers`)를 전 지점 공통 예약 정책에 두고 `ADMIN` 이상이 콘솔 `운영설정` 의 구간 표에서 행을 추가·수정·삭제한다(`MANAGER` 읽기만, `VIEWER` 는 콘솔 화면 숨김, 값은 공개 `GET /public/booking-policy` 의 `depositTiers`). 어느 구간에도 들어가지 않는 인원은 예약금이 없다. 예약금 대상 인원은 금액과 관계없이 같은 가승인·위약금·자동 해제 흐름을 따르며, 구간표 변경은 이미 만든 예약에 소급하지 않는다. 기존 예약의 인원이 바뀌면 그 시점의 현재 구간표로 판단해 금액이 커질 때만 추가 결제를 받고, 인원을 줄이면 추가 결제 없이 낸 예약금을 유지한다([payment-and-deposit-policy.md](docs/policies/payment-and-deposit-policy.md) 2.1절·3.4.0절).

- **단체 예약금 취소·노쇼 4단계 환불/위약금 정책 (`Asia/Seoul, KST` 달력 일수 기준):**

| 구분 (KST 기준) | 위약금 / 해제 | PayPal 처리 방식 |
|---|:---:|---|
| **방문 3일 전 이전** (`D-3` 23:59까지) | **0%** (100% 해제) | **`Void`** (청구 `$0`, 수수료 `$0`) |
| **방문 2일 전** (`D-2` 00:00~23:59) | **50%** (50% 해제) | **`Partial Capture`** (50% 승인 + `final_capture: true`, 잔여 50% 자동 해제) |
| **방문 1일 전** (`D-1` 00:00~23:59) | **100%** (환불 불가) | **`Full Capture`** (100% 승인) |
| **방문 당일 취소** (1분 전까지) / **노쇼(`NO_SHOW`)** | **100%** (환불 불가) | **`Full Capture`** (100% 승인) |
| **정상 방문 완료** (D+0 ~ D+1 노쇼 미마킹) | **0%** (100% 해제) | 방문일 +2일 **자동 `Void` 배치** (`00:00 KST` 이후 매시간 실행) 또는 현장 요청 시 콘솔 즉시 **`Void`** (`CONFIRMED` 유지, 수수료 `$0`, 카드사 해제 3~7영업일 소요 가능) |

- **방문일 +2일 예약금 자동 릴리즈 (`Auto-Void`):** 방문 여부(`VISITED`)를 별도 마킹하지 않으므로, 매장 직원은 **방문 시각 10분 후부터 D+1(KST)까지** 만 노쇼를 수동 마킹(`NO_SHOW` + `Capture`)하면 된다. 방문일 +2일(`00:00 KST` 이후 매시간 실행)까지 미처리된 `CONFIRMED` + `AUTHORIZED` 예약은 정상 방문으로 판단해 자동 `Void`(수수료 `$0`) 처리하며, 현장 요청 시 콘솔에서 즉시 수동 해제도 가능하다.
- **Capture 자금 및 본사→지점 정산 흐름 (수수료 지점 부담):** 노쇼 확정(100%), 고객 늦은 취소 자동 승인(D-2 50% / D-1·당일 100%), 관리자 취소 선택 승인(`CAPTURE_50`/`CAPTURE_100`)으로 발생한 모든 `Capture` 금액은 **사용 중인 결제사(PayPal·Stripe)로 매입** 되며, 이후 본사가 각 지점에 **결제 수수료를 제외한 순수령액(`net_amount = captured_amount - provider_fee`) 기준으로 정산** 한다(PayPal 수수료는 지점 부담).

- **인원 증감 시 예약금 운영 규칙:**
  - **인원 증가(현재 구간 금액이 더 큰 인원 증가 — 예약금 비대상→대상 포함, 규칙은 [payment-and-deposit-policy.md](docs/policies/payment-and-deposit-policy.md) 3.4.0절):** 비회원 관리 페이지(`/r/:token`)에서 변경 마감(30분 전)까지 새 전체 예약금액으로 **증원 재가승인(교체)** 을 받아 직접 증원할 수 있다. 성공 시 기존 가승인은 자동 해제되며(고객 카드에 잠시 두 홀드가 보일 수 있고 기존 홀드 해제에 영업일 3~7일 소요 가능), 결제 중 이탈·10분 TTL 초과·가승인 실패 시에는 **기존 확정 예약(원래 인원·원래 가승인)이 그대로 유지** 된다.
  - **인원 축소(예약금 구간 내 축소 및 예약금 대상→하위 구간·비대상 축소 모두):** **예약금 감액·자동 `Void` 없이 원래 가승인 금액을 그대로 유지** 한다. 예약금 우회가 불가능하므로 D-2 이후에도 변경 마감(30분 전)까지 고객 인원 축소가 허용되며, 정상 방문 시 원래 가승인 전체를 `Void`하고 늦은 취소(D-2 50% / D-1·당일 100%)·노쇼(100%) 시에도 원래 가승인액 기준으로 승인한다.
- **예약금 예약 날짜 연기 시 필요할 때만 재가승인:** D-3 이전 예약금(`AUTHORIZED`) 예약의 날짜 연기는 `새 방문일 + 2일 <= 활성 가승인 만료일`이면 결제 절차 없이 반영하고, 넘으면 증원과 같은 재가승인(교체) 흐름으로 `MAX(새 인원 기준 예약금, 현재 활성 가승인액)`(인원 축소 시 감액 없음)을 다시 가승인받아 반영한다(새 가승인으로 29일 재시작, 실패·이탈 시 기존 예약 유지). 관리자 콘솔에서는 카드 재승인이 불가하므로 `409 REAUTHORIZATION_REQUIRED`로 막고 고객 변경을 안내한다.
- **위약금 구간 날짜 연기 차단 및 관리자 예외:** D-2(00:00 KST) 이후 위약금 구간에 진입한 예약금(`AUTHORIZED`) 예약은 **고객 날짜 변경(연기)** 을 차단한다(동일 날짜 내 시간 변경·인원 증감·요청사항 수정은 허용, 날짜 연기는 매장 직접 문의 `wangbijib@gmail.com`). 관리자가 D-2~당일에 예약을 취소할 때는 정책 기본값(50%/100%)을 제안하되, 매장 귀책·불가항력 예외 시 위약금 면제(`VOID`)를 명시 선택할 수 있다.
- **예약 가능 기간 및 마감 기준:**
  - **예약 가능 기간:** 전 인원(1~79인) 공통으로 방문일 기준 전 지점 공통 `max_advance_days` 일 전부터 예약 가능하며, 기본값은 **21일(3주)** 이다. 기본값은 PayPal 카드 가승인 유효기간(29일) 대비 8일의 여유를 확보해 별도 장기 재승인 없이 안전하게 운영하기 위한 값이다. 최대 30일까지 늘릴 수 있지만, PayPal 이 결제사로 켜져 있는 동안은 21일을 넘길 수 없다(21일 초과이면 PayPal 켜기 `409`, PayPal 사용 중 21일 초과 수정 `400`, 둘 다 `details.reason = "PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED"`). 이 값과 아래 세 마감은 지점별이 아닌 **전 지점 공통 예약 정책** (`booking_policy` 1행, `ADMIN` 만 `PATCH /admin/booking-policy` 로 수정, 조회는 인증 없는 `GET /public/booking-policy`)이다.
  - **신규 예약 마감:** 기본 **방문 6시간 전** (`bookingCutoffHours: 6`). 고객이 기존 예약을 다른 일시로 변경할 때 새 대상 슬롯에도 동일하게 적용된다.
  - **고객 변경 마감:** 기본 **방문 30분 전** (`modifyCutoffMinutes: 30`).
  - **고객 취소 마감:** 기본 **방문 1분 전** (`cancelCutoffMinutes: 1`).

### 4.4 이메일 · 데이터 · 전환 운영 원칙

- **이메일 발신/회신 분리 (Brevo):** 예약 확인·변경·취소 안내 메일은 **Brevo** 를 통해 전용 발신 주소(`noreply@wangbijib-restaurant.com`)로 발송해 스팸 분류를 방지하고, 고객이 회신하면 기존 매장 메일(`wangbijib@gmail.com`)로 바로 수신되도록 연결한다.
- **단일 데이터 관리 및 백업:** 모든 예약·운영 데이터는 PostgreSQL에서 실시간으로 관리해 오버부킹을 방지하며, 매일 외부 저장소에 자동 백업한다.
- **전환기 운영 및 레거시 시트 종료:** 전환 시점에 이미 접수되어 아직 방문하지 않은 기존 예약도 신규 DB로 이관해 새 콘솔에서 관리한다(레거시 예약금은 `deposit/legacy-refunded`·`deposit/legacy-paid` 로 기록). 기존 구글 시트 과거 데이터는 신규 DB로 1회 이관·검증하며 **별도 플래그나 읽기 전용 잠금 없이 예약 일자 기준으로 자연스럽게 구분** 해 통합 조회·통계에 활용하고, 상시 동기화 없이 기존 구글 시트와 레거시 도구를 종료(보관)한다.
- **개인정보 및 보안:** 예약 운영에 필요한 최소 정보만 수집하며, 비회원 고객은 이메일로 발급된 전용 보안 링크 또는 예약 조회(예약번호 + 이메일 또는 전화번호)로 진입한 관리 화면에서만 예약을 변경·취소할 수 있다. 매장 직원은 권한이 부여된 지점 데이터만 열람·수정할 수 있다.

---

## 5. 단계별 추진 계획

| 단계 | 주요 내용 |
|---|---|
| **Phase 1 — 기획 및 설계** | 레거시 스키마·지점 규칙 분석, 백엔드 아키텍처·정책 문서·인프라·데이터 모델·API·화면 상세설계 완료 |
| **Phase 2 — 기반 환경 구축** | 운영(`prod`)/개발(`dev`) 서버 분리, 도메인 연결, PostgreSQL·일일 자동 백업, Brevo 이메일 발송 및 자동 배포(CI/CD) 구축 |
| **Phase 3 — 고객용 예약 서비스** | 실시간 예약 접수, 예약금 대상 인원 카드 가승인 홀드, 확인 메일, 비회원 조회·변경·취소, 영어/한국어 지원 |
| **Phase 4 — 관리자 대시보드** | 모바일 반응형 콘솔, Fastify SSE 실시간 푸시, 개인 읽음 상태, 월·주·일 캘린더, 예약금(`해제`/`청구`/`환불`), 지점별 슬롯 오버라이드, 예약 알림 피드, 이메일 오류, 수동 메일 템플릿, `telegram_logs` 기반 알림, 통계 대시보드 구축 |
| **Phase 5 — 데이터 이관 및 전환** | 전환기 기존 예약 GAS 마감 처리, 구글 시트 과거 데이터 1회 이관·검증(일자 기준 자연 구분), 테스트 매장 실운영 점검 후 Elfsight 및 레거시 종료 |
| **Phase 6 — 고도화** | 일본어·중국어 확장, 간편결제(WeChat Pay·Alipay·Line Pay) 검토 |

---

## 6. 주요 설계 기준 및 추가 검토사항

### 주요 설계 기준

- **백엔드 기술 스택:** **Fastify (REST + SSE 실시간 푸시) + Zod (`fastify-type-provider-zod` + `@fastify/swagger`) + Drizzle ORM + PostgreSQL 16 + Brevo**, 외부 연동 6종(결제 PayPal·Stripe·Brevo·Telegram·OAuth·Turnstile·Clock)에 한해 **선택적 Ports & Adapters** 구조 채택
- **외부 위젯 처리:** Elfsight 완전 퇴출, 자체 예약 플랫폼으로 전면 대체
- **기존 홈페이지:** Squarespace 유지 (`Home`·`Menu`·`Branches`·`Reservations`), 예약 시 전용 페이지(`booking.wangbijib-restaurant.com`)로 이동
- **예약 정책:** 지점별 3단계 노출 모드(`booking_mode`: `ONLINE` / `WALK_IN_ONLY` / `HIDDEN`), 요일별 영업시간·브레이크타임(`branch_operating_hours`), 전 지점 공통 예약 가능 기간(전 인원 공통, 기본 21일·최대 30일, PayPal 사용 중 21일 이하), 신규 예약 6시간 전 마감 / 고객 변경 30분 전 마감 / 고객 취소 1분 전 마감, 방문 마킹 없이 방문 시각 10분 후 ~ D+1(KST) 구간에서만 노쇼 수동 마킹, 한국 공휴일 전역 관리(`public_holidays`, 공공데이터포털 특일정보 자동 동기화) + 공휴일은 전 지점 일요일 영업시간 적용, 그 외 특정 일자 조정(공휴일 예외 포함)은 지점별 `slot_overrides`
- **레거시 데이터 및 전환:** 레거시 `reservation` 시트는 콘솔 마이그레이션 메뉴로 이관(2026.12.06~12.16, 4,224건), 이관 데이터는 별도 플래그 없이 예약 일자 기준으로 자연스럽게 구분해 보관 후 상시 동기화 없이 종료 (레거시 `pending`·`confirm` → `CONFIRMED`; 레거시 예약금은 방문 예정 `confirm` 은 `CAPTURED`(Squarespace 미환불, v0.11.0), 지난 방문 `confirm`·`refund` 는 `VOIDED`, 예약금 미결제 9인+ 는 `LEGACY_PENDING`(v0.16.0, v1.3.0 에 `DEPOSIT_PENDING` 으로 이름 변경); 모든 이관 예약 비공개 메모 첫 줄 `[이관] 레거시 예약`(v0.13.0). 이관 후 레거시 예약금은 GAS 어드민이 아닌 새 콘솔에서 `deposit/legacy-paid`·`deposit/legacy-refunded` 로 처리)
- **이메일 운영:** **Brevo**, 발신 `noreply@wangbijib-restaurant.com` / 고객 회신 `wangbijib@gmail.com` 분리
- **단체 예약금:** 예약금 대상 인원(기본 5인 이상, 구간표는 `booking_policy.deposit_tiers` 콘솔 설정) USD 차등 카드 가승인(결제사 PayPal·Stripe 2곳 중 콘솔에서 켠 한 곳, 운영은 Stripe — Stripe 는 방문 3일 전보다 멀면 카드 저장 후 3일 전 가승인, 현재 구간 금액이 더 큰 인원 증가 시 새 전체 금액 고객 증원 재가승인(교체, 예약당 활성 가승인 1건), 인원 축소 시 예약금 감액·자동 `Void` 없이 원래 가승인 유지, 4단계 취소·노쇼 위약금 — D-3 이전·정상 방문 0% `Void` / D-2 50% `Partial Capture` + `final_capture: true` / D-1·당일·노쇼 100% `Full Capture`, 방문일 +2일 노쇼 미처리 시 정상 방문 판단 자동 `Void` 배치, 사용 중인 결제사(PayPal·Stripe)로 매입 후 수수료 차감 순수령액 기준 지점 정산, D-2 이후 날짜 변경(연기) 차단)
- **운영 비용 방향:** 무료·저비용 클라우드 인프라(Cloudflare Pages + Oracle Cloud) 우선 활용

### 추가 검토사항 (구축 전 확인)

- PayPal 비즈니스 계정(Live) 소액 실결제(가승인→해제) 사전 검증
- 개인정보 보관·파기 기간 및 예약 화면 약관/개인정보처리방침 문구 최종 법률 검토

---

## 7. 상세 설계 문서 안내 (개발팀 참고)

> **로컬 QA·E2E용 관리자 로그인 (OAuth 없이):** `.env`에 `APP_ENV=local`과 `DEV_LOGIN_ENABLED=true`를 둘 다 설정하면 `POST /api/v1/admin/auth/dev-login`(`{ "email": "qa@wangbijib.com", "role": "ADMIN" | "MANAGER" | "VIEWER", "name"?, "branchIds"? }`, `Origin` 헤더는 `CONSOLE_ORIGIN`)이 열린다. 등록된 `APPROVED` 계정이면 그대로, 없으면 지정 역할(기본 `ADMIN`, `MANAGER`/`VIEWER`는 `branchIds` 미지정 시 전 지점)로 즉시 승인 계정을 만들어 세션 쿠키를 발급한다. `APP_ENV`가 `dev`·`prod`인데 플래그를 켜면 부팅이 실패하고, 플래그가 없으면 라우트 자체가 등록되지 않는다(OpenAPI에도 노출하지 않음).

기술 아키텍처, 정책 명세, 데이터베이스 스키마, API 명세, 화면별 구현 상세는 아래 문서에서 관리한다.

| 구분 | 문서 | 주요 내용 |
|---|---|---|
| 인프라 | [infrastructure.md](docs/architecture/infrastructure.md) | 도메인/DNS, Cloudflare Pages, Oracle Cloud 서버, 백업·호스트 스크립트(`ops/`), Brevo·PayPal 연동 상세 (서버 초기 설정 `ops/setup-host.sh`, 암호화 백업 `ops/backup-db.sh`, 복구 검증 `ops/restore-db.sh`, 호스트 점검 `ops/check-host.sh`, `.env` 반영 재시작 `ops/restart-api.sh`, systemd 타이머 설치 `ops/install-systemd.sh`) |
| 백엔드 아키텍처 | [backend-architecture.md](docs/architecture/backend-architecture.md) | Fastify + Zod + Drizzle ORM 모듈 구조, 선택적 Ports & Adapters, 트랜잭션·에러·배치 설계 |
| 데이터 모델 | [data-model.md](docs/architecture/data-model.md) | PostgreSQL 테이블 구조(`branch_operating_hours`, `public_holidays`, `booking_mode`, `telegram_logs`, `telegram_channels`, `reservation_reads`), 슬롯 동시성 제어, 9개 지점 시드, 과거 데이터 1회 이관 매핑 |
| 백엔드 API | [reservation-api.md](docs/api/reservation-api.md) | 고객·관리자 REST API, Fastify SSE 실시간 이벤트, 월·주·일 캘린더·통계 API, PayPal·Brevo Webhook, `telegram_logs`, 에러 코드 |
| 예약·슬롯 정책 | [reservation-and-slot-policy.md](docs/policies/reservation-and-slot-policy.md) | 5종 예약 상태, 마감 분리(6h/30m/1m, 전 지점 공통), 전 지점 공통 예약 가능 기간(기본 21일·최대 30일, PayPal 사용 중 21 이하), `branch_operating_hours`·지점별 슬롯 오버라이드·동시성 규칙 |
| 결제·예약금 정책 | [payment-and-deposit-policy.md](docs/policies/payment-and-deposit-policy.md) | 예약금 구간표(콘솔 설정)·인원 변경 시 예약금 규칙, 인원 증가 증원 재가승인(교체), 인원 축소 시 원예약금 유지, 4단계 취소·노쇼 위약금, 본사→지점 순수령액 정산, 방문일 +2일 자동 `Void`, D-2 날짜 연기 차단, 10분 TTL, 날짜 연기 시 필요 시 재가승인(29일 홀드 보호), 사후 `Refund` 규칙 |
| 알림·템플릿 정책 | [notification-and-template-policy.md](docs/policies/notification-and-template-policy.md) | Brevo 트랜잭션 메일, 자동 발송 메일(DB 시드 + 콘솔 수정)·직원 수동 템플릿, 바운스 교정·토큰 회전, `telegram_logs` 기반 자동·수동 알림 |
| 보안·권한·개인정보 | [security-rbac-and-privacy-policy.md](docs/policies/security-rbac-and-privacy-policy.md) | OAuth `state` 검증, 세션 즉시 무효화, RBAC(`VIEWER` 개인 읽음 제외 읽기 전용), 관리자 테스트 모드(세션 단위 역할 대체, `SUPER_ADMIN` 테스트 역할은 슈퍼 관리자만), 개인정보 마스킹 |
| 변경 이력 | [CHANGELOG.md](docs/CHANGELOG.md) | API 버전별 변경 내용(`dev` 반영일, 운영 배포 전 표시) |
| 통합 진행 현황 | [project-progress.md](docs/checklists/project-progress.md) | 3개 레포 단계별 진행 · 배포 환경 · 외부 세팅 · 이정표를 한 장으로 요약 |
| 개발 체크리스트 | [dev-checklist.md](docs/checklists/dev-checklist.md) | 단계별(0 뼈대 ~ 6 전환) 개발 순서와 API 작업 진행 상황, booking·console 체크리스트 링크 |
| 세팅 체크리스트 | [setup-checklist.md](docs/checklists/setup-checklist.md) | 외부 계정(PayPal·Kakao·Google·Brevo·Cloudflare 등)·OCI 서버·DNS 세팅 진행 상황, 오픈·레거시 전환 준비 항목 |
| 고객 예약 화면 | [booking-spec.md](https://github.com/DongWon-Sehr/wangbijib-rms-booking/blob/main/docs/booking-spec.md) | 고객 예약 단계별 UX, 비회원 관리 링크, 다국어, PayPal 카드 폼 상세 |
| 관리자 대시보드 | [console-spec.md](https://github.com/DongWon-Sehr/wangbijib-rms-console/blob/main/docs/console-spec.md) | 모바일 반응형 관리자 콘솔, SSE 실시간 갱신, 개인 읽음 상태, 월·주·일 캘린더, 권한 매트릭스, 예약금·슬롯·예약 알림·통계·감사 로그 UI 상세 |
