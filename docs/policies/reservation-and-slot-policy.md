# Wangbijib RMS — 예약 및 슬롯 운영 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인 정책 (Canonical Policy)  
**문서버전:** Draft 0.36  
**최근작성일:** 2026.12.26 16:56:18
**적용 범위:** 고객 예약 웹(`wangbijib-rms-booking`), 관리자 콘솔(`wangbijib-rms-console`), 백엔드 API 및 배치(`wangbijib-rms-api`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [reservation-api.md](../api/reservation-api.md) · [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) · [notification-and-template-policy.md](./notification-and-template-policy.md) · [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)

---

## 1. 목적 및 기본 원칙

본 문서는 Wangbijib RMS의 예약 상태 전이, 예약 마감·예약 가능 기간, 지점 슬롯 및 운영시간 계산, 동시성 제어, 중복 예약 방지, 통계 산출, 전환기 운영 및 실시간 이벤트 전파에 관한 **단일 기준(Single Source of Truth)** 정책을 정의한다.

- **기준 타임존 및 타임스탬프:** 모든 예약 날짜(`reserved_date`), 슬롯 시각(`slot_time`), 마감 계산, 예약 가능 기간, 통계 집계는 매장 현지 시각인 **`Asia/Seoul (KST, UTC+09:00)`** 을 기준으로 한다. 문서 전반의 `today_kst`는 SQL로 **`(NOW() AT TIME ZONE 'Asia/Seoul')::date`** 를 뜻한다(DB 세션 타임존이 UTC이므로 `CURRENT_DATE`는 KST 00:00~09:00 사이에 전날이 되어 사용 금지). DB 저장 타임스탬프는 `TIMESTAMPTZ`(UTC)를 사용하며, 예약 접수·생성 시각은 **`created_at`** 으로 단일화한다.
- **`reserved_at` 자동 동기화 트리거:** DB `BEFORE INSERT OR UPDATE` 트리거가 `(reserved_date, slot_time)`(KST 기준)으로부터 `reservations.reserved_at`(`TIMESTAMPTZ`)을 자동 계산·동기화하여 애플리케이션 계층의 일시 불일치를 원천 차단한다.
- **대상 채널:** 본 시스템은 해외(외국인) 고객 온라인 예약 전용이며, 국내 고객 예약은 캐치테이블·네이버예약으로 별도 운영한다.
- **정책 우선순위:** 다른 설계 문서와 본 정책 문서 간 해석 차이가 발생하는 경우, 본 정책 문서를 단일 기준(SSOT)으로 삼는다.

---

## 2. 예약 상태 머신 (`reservations.status`)

### 2.1 상태 정의 (5종)

별도의 방문 완료(`VISITED`) 상태를 두지 않으며, 예약 상태를 아래 **5종** 으로 정의한다.

| 상태 (`status`) | 의미 | 슬롯 점유 | 불변 조건 및 비고 |
|---|---|---|---|
| `PENDING_PAYMENT` | 예약금 대상 인원(기본 5인 이상, [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 2.1절) 예약 생성 후 PayPal 예약금 가승인 대기 | 유효 TTL 내 점유 (`pending_expires_at > NOW()`) | `pending_expires_at IS NOT NULL` 필수 (생성 시각 + 10분) |
| `CONFIRMED` | 예약 확정 (예약금 비대상 즉시 확정, 예약금 대상 가승인 완료) | 점유 | `pending_expires_at IS NULL`. **정상 방문 시에도 `CONFIRMED` 유지** |
| `NO_SHOW` | 미방문(노쇼) 확정 | 미점유(과거 집계 대상) | 매장이 수동으로만 마킹. 예약금 대상(가승인 보유)은 예약금 승인(`Capture`) 연계 가능 |
| `CANCELLED` | 고객 취소, 관리자 취소 또는 관리자 지점 이동(`cancel_reason = 'BRANCH_TRANSFER'`)의 원래 예약 | 미점유 | 확정 이후 취소된 건만 해당 (`EXPIRED`와 분리). 지점 이동 원래 예약은 취소율에서 제외(7.2절) |
| `EXPIRED` | 예약금 대상 결제 대기 10분 TTL 만료 또는 고객 이탈 해제 | 미점유 | 미결제 만료 전용 상태. 취소율(`cancelRate`) 모수에서 제외. 가승인 이력이 없으면 30일 후 삭제(2.4절) |

> **직원 콘솔 노출 범위 (확정된 예약만):**
> - 직원 콘솔은 한 번이라도 `CONFIRMED` 가 된 예약(`CONFIRMED`·`NO_SHOW`·`CANCELLED`)만 보여 준다. 결제 대기 임시 점유(`PENDING_PAYMENT`)와 결제 미완료·카드 실패·이탈로 끝난 예약(`EXPIRED`)은 예약 목록·검색·캘린더·상세·알림(Bell)·반송 메일 목록에 나타나지 않고, DB와 시스템 로그(감사 로그·결제 이력·Webhook 로그)에만 남는다. 상세·수정·상태 변경·지점 이동·읽음 API는 해당 ID에 `404 NOT_FOUND` 를 반환한다([reservation-api.md](../api/reservation-api.md) 6장).
> - 예약 상태 `EXPIRED` 는 "확정된 적 없음"을 뜻하며 예약금 상태 `deposit_status = 'EXPIRED'`(가승인 만료)와 다르다.
> - 만료 직후 행은 삭제하지 않는다(결제 로그·Webhook 지연 승인 안전망이 이 행을 참조). 가승인이 한 번도 성사되지 않은 `EXPIRED` 행만 30일 후 정리 배치가 삭제한다(2.4절). 따라서 잔여 정원(콘솔 일간 캘린더 셀·슬롯 설정·수동 예약 시간 선택)은 미만료 결제 대기 건을 계속 차감하며, 캘린더 집계의 `bookedTeams`(월간 `점유` 배지, 주간 슬롯 헤더)는 확정 예약만 센다.

> **방문 여부(`VISITED`) 미도입 원칙 (Implicit Visited):**
> - 매장 현장의 반복적인 체크인 마킹 부담을 없애기 위해 **정상 방문한 예약은 별도 상태를 변경하지 않고 `CONFIRMED`를 유지** 한다.
> - 예약금(`AUTHORIZED`)을 보유한 예약이 정상 방문한 경우(추후 인원을 예약금 비대상으로 축소한 예약 포함)에도 예약 상태는 `CONFIRMED`를 유지한다. 노쇼가 처리되지 않으면 기본적으로 방문일 +2일(`00:00 KST` 이후 매시간 실행) 자동 릴리즈 배치가 활성 가승인을 전액 `Void`해 `deposit_status = 'VOIDED'`로 전환하며, 고객 요청 시 직원이 콘솔 `[예약금 해제(Void)]`(`POST /admin/reservations/:id/deposit/void`)로 즉시 해제할 수도 있다.
> - **노쇼가 발생한 예약만 관리자가 수동으로 `NO_SHOW` 마킹** 한다.
> - 방문 시각이 경과한(`reserved_at <= NOW()`) `CONFIRMED` 예약은 통계 산출 및 개인정보 보존 관점에서 **방문 완료로 간주(Implicit Visited)** 한다.
> - **콘솔 표시 `방문완료` (v0.12.0, 표시 전용):** 방문 시각 + 10분(노쇼 처리 가능 시작 시각과 같음, `VISIT_DONE_AFTER_MS`)이 지난 `CONFIRMED` 예약은 콘솔에 `방문완료` 로 표시하고 상태 필터에서도 따로 고른다(관리자 API `displayStatus = 'VISITED'`, `status` 필터 `VISITED`; 필터 `CONFIRMED` 는 방문 전 확정만). DB 상태는 `CONFIRMED` 그대로라 배치·마이그레이션이 없고, 노쇼 확정·취소·예약금 처리도 지금과 같다(처리하면 `NO_SHOW`·`CANCELLED` 로 표시).

### 2.2 허용 / 금지 상태 전이 매트릭스

행(From)에서 열(To)로의 전이 가능 여부를 정의한다. 표에 `금지`로 명시된 모든 전이는 백엔드 도메인 계층에서 `409 CONFLICT`로 차단한다.

| From \ To | `PENDING_PAYMENT` | `CONFIRMED` | `NO_SHOW` | `CANCELLED` | `EXPIRED` |
|---|:---:|:---:|:---:|:---:|:---:|
| **`PENDING_PAYMENT`** | - | **허용** <br>(10분 내 PayPal `authorize` 성공) | 금지 | 금지<br>*(미결제 이탈은 `EXPIRED` 사용)* | **허용** <br>(10분 TTL 경과 배치·만료 감지 또는 고객 이탈 해제 `POST /public/reservations/:code/release`) |
| **`CONFIRMED`** | 금지 | - | **허용** <br>(관리자 수동 마킹, **서버 강제:** `reserved_at + 10분 <= NOW()` 이고 `today_kst <= reserved_date + 1일`인 경우만 — 위반 시 `409 NO_SHOW_WINDOW_INVALID`) | **허용** <br>(고객 취소 또는 관리자 취소 — 예약금 `AUTHORIZED` 보유 시 단일 활성 가승인에 KST D-Day 4단계 위약금: D-3 이전 `Void` / D-2 `50% Partial Capture` / D-1·당일 `100% Full Capture`, 관리자는 `PATCH /admin/reservations/:id/status`의 `depositAction`으로 `VOID`/`CAPTURE_50`/`CAPTURE_100` 명시 선택. `NO_SHOW` 전환은 항상 `CAPTURE_100`) | 금지 |
| **`NO_SHOW`** | 금지 | **예외 허용 (`ADMIN` 전용)** <br>(오조작 노쇼 복구 시, 사유 필수·감사 로그 기록) | - | 금지 | 금지 |
| **`CANCELLED`** | 금지 | **예외 허용 (`ADMIN` 전용)** <br>(오조작 취소 복구 시, 사유 필수·감사 로그 기록. 지점 이동으로 취소된 예약은 `409 CONFLICT`(`TRANSFERRED`). 신규 관리자 예약처럼 슬롯 재검증 — 지난 슬롯 `400`, 휴무 `409 BRANCH_CLOSED`, 영업시간 외·브레이크타임·없는 시각·정원 초과 `409 SLOT_FULL`, 오버부킹 옵션 없음. `cancelled_at`·`cancel_reason` 초기화, 취소 시 정리된 예약금은 재가승인하지 않음. 고객 `BOOKING_CONFIRMED` 메일 + 텔레그램 `취소 복구`) | 금지 | - | 금지 |
| **`EXPIRED`** | 금지 | 금지<br>*(종료 상태 — 재예약 필요)* | 금지 | 금지 | - |

### 2.3 10분 TTL 만료(`EXPIRED`) 처리 규칙

1. 예약금 대상 인원 예약 생성 시 `status = 'PENDING_PAYMENT'`, `deposit_status = 'PENDING'`, `pending_expires_at = NOW() + INTERVAL '10 minutes'`로 슬롯을 임시 선점한다.
2. **즉시 슬롯 반환:** 잔여 정원 집계 쿼리는 `status = 'CONFIRMED' OR (status = 'PENDING_PAYMENT' AND pending_expires_at > NOW())` 조건을 사용하므로, 10분이 경과하는 즉시 배치 실행을 기다리지 않고 슬롯이 자동 해제된다. 단, 관리자 경로(수동 생성·수정·취소 복구·지점 이동)의 정원 검사는 `pending_expires_at`을 보지 않고 `PENDING_PAYMENT` 전체를 세므로, 만료된 결제 대기 건은 정리 배치(최대 1분)가 `EXPIRED`로 바꾼 뒤에 해제된다.
3. **비동기 상태 확정:** 정리 배치(매 1분)는 `status = 'PENDING_PAYMENT' AND pending_expires_at <= NOW()` 대상을 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`로 전환한다. 동일한 정리 배치는 증원 재가승인(교체) 대기 주문(`reservation_payments`의 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()`)도 `EXPIRED`로 전환하며, 이때 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손되지 않고 그대로 유지** 된다.
4. **지연 승인 방어:** 신규 예약 또는 증원 재가승인(교체)의 TTL 경과 후 승인 요청이 도착하면 PayPal authorize 없이 `409 PAYMENT_TTL_EXPIRED`를 반환하며(홀드 미생성), Webhook 안전망의 자동 `Void` 처리는 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.2절을 따른다.
5. **같은 홀드 재사용:** 결제 단계에서 뒤로 가 고객 정보를 다시 제출하면 응답의 `pendingToken`(`resumePendingToken`)으로 기존 결제 대기 예약을 재사용한다. 같은 지점·예약금 대상 인원이면 같은 예약번호를 유지한 채 제자리 갱신하고, 날짜·시간·인원이 바뀌면 **본인 홀드를 제외하고** 정원을 다시 검사한다. `pending_expires_at`은 **절대 연장하지 않는다**. 지점이 바뀌거나 예약금 비대상으로 줄면 기존 홀드를 `EXPIRED`로 해제하고 새로 생성한다([reservation-api.md](../api/reservation-api.md) 4.3.1절).
6. **이탈 즉시 해제:** 고객이 결제 화면을 떠나면 예약 앱이 `POST /public/reservations/:code/release`(`pendingToken` 인가)로 홀드를 즉시 `EXPIRED` 처리해 슬롯을 반환한다. TTL 만료와 같은 전이이며 SSE `RESERVATION_CHANGED`(`CANCELLED`)를 발행한다. 확정된 예약은 `409 RESERVATION_ALREADY_CONFIRMED`로 거부하고 절대 변경하지 않는다([reservation-api.md](../api/reservation-api.md) 4.3.2절).

### 2.4 미결제 만료 예약 30일 후 삭제 (`purge-abandoned-holds`)

- `status = 'EXPIRED'` 이고 `updated_at`(만료 시각)이 30일(`ABANDONED_HOLD_RETENTION_DAYS`) 넘게 지난 예약을 정리 배치(매시간)가 삭제한다.
- **삭제 제외:** 결제 행 중 하나라도 `authorization_id`가 있거나 상태가 `CREATED`/`EXPIRED` 외(가승인·승인·Void·환불 등 실제 자금 이력)인 예약, 지점 이동으로 연결된 예약은 삭제하지 않는다(결제 증빙 보관, [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md) 4.3절).
- 함께 삭제: 미결제 `reservation_payments`(`CREATED`/`EXPIRED`), `outbox_jobs`, `email_logs`. `telegram_logs`·`reservation_reads`는 FK `CASCADE`로 삭제된다. `activity_logs`(감사 추적)와 `webhook_events`는 보관한다.

---

## 3. 예약 마감, 예약 가능 기간 및 지각/노쇼 정책

- **전 지점 공통 (2026.12.17):** 아래 네 값(신규 예약 마감·고객 변경 마감·고객 취소 마감·예약 가능 기간)은 지점별이 아닌 `booking_policy` 1행으로 전 지점에 똑같이 적용되며 `ADMIN` 만 수정한다. 지점에는 `max_pax` 만 남는다.
- **예약금 구간표 (2026.12.26):** 같은 `booking_policy` 행의 `deposit_tiers`(인원 구간별 금액 표, 기본 5~8인 `$50`·9~19인 `$100` … 70~79인 `$700`)가 예약금 대상 인원(기본 5인 이상)과 금액을 정한다. `ADMIN` 이상만 콘솔 구간 표에서 수정(`PATCH /admin/booking-policy` 의 `depositTiers`, 표 전체 교체), 조회는 다른 네 값과 같이 공개 `GET /public/booking-policy`. 콘솔에서 `MANAGER` 는 읽기만, `VIEWER` 는 화면이 숨겨진다. 구간표 변경은 기존 예약에 소급하지 않고 새 예약·인원 변경·직원 예약금 요청 시점의 표로 적용한다(인원 변경 규칙은 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.0절). 금액·흐름은 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 2.1절.

### 3.1 시간 제약 기준

| 정책 항목 | 설정 컬럼 (지점별 기본값) | 기준 값 | 적용 대상 및 상세 규칙 |
|---|---|---|---|
| **신규 예약 마감** | `booking_policy.booking_cutoff_hours` | **6시간 전** | 현재 시각(KST) 기준 `NOW() <= reserved_at - INTERVAL '6 hours'`인 슬롯만 신규 예약 가능. 고객이 날짜/시간을 변경할 때 **새로 선택하는 대상 슬롯(`new_reserved_at`)에도 동일 적용** (`NOW() + 6 hours` 이후만 가능, **마감 우회 방지** ) |
| **고객 변경 마감** | `booking_policy.modify_cutoff_minutes` | **30분 전** | 고객이 기존 예약을 직접 변경(요청사항·인원 증감·일시)할 수 있는 한계는 **기존 `reserved_at` 30분 전** 까지 (`NOW() <= old_reserved_at - INTERVAL '30 minutes'`). 현재 구간 금액이 더 큰 인원 증가는 증원 재가승인(교체 — 새 인원 기준 예약금 전액 가승인 후 기존 가승인 해제)으로 고객 변경 가능, 인원 축소는 원래 가승인을 유지한 채 D-2 이후에도 허용. 단, 예약금(`AUTHORIZED`) 예약의 D-2 이후 **날짜 변경(연기)** 은 아래 우회 차단 규칙 적용 |
| **고객 취소 마감** | `booking_policy.cancel_cutoff_minutes` | **1분 전** | 고객이 기존 예약을 직접 취소할 수 있는 한계는 **기존 `reserved_at` 1분 전** 까지 (`NOW() <= old_reserved_at - INTERVAL '1 minute'`). 예약금(`AUTHORIZED`) 예약 취소 시 KST 달력 일수(`daysUntilVisit = reserved_date_kst - today_kst`) 기준 원래 총 가승인액에 4단계 위약금 정책(D-3 이전 0% `Void` / D-2 50% `Partial Capture` / D-1·당일 100% `Full Capture`) 적용 |
| **예약 가능 기간** | `booking_policy.max_advance_days` | **21일 (3주)** | 전 인원(1~79인) 통일. KST 오늘 자정 기준 `reserved_date <= today_kst + max_advance_days days` (`CHECK 1..30`, 2026.12.17 상한 26→30. **PayPal 안전 장치:** PayPal 가승인은 예약 시점부터 약 29일 유지되고 재승인하지 않으므로, PayPal 이 결제사로 켜져 있는 동안은 21일 이하만 허용한다 — 예약 정책 수정에서 21 초과는 `400 VALIDATION_ERROR`(`details.reason = "PAYPAL_MAX_ADVANCE_DAYS_EXCEEDED"`), 21일 초과이면 PayPal 켜기가 `409 CONFLICT`. Stripe 는 방문 3일 전에 가승인하므로 30일까지 가능. 날짜를 바꾸지 않는 기존 예약의 변경(인원·시간·요청사항)은 기간이 줄어 방문일이 범위 밖이 되어도 허용) |
| **예약금 예약 위약금 구간 날짜 연기 차단** | 정책 규칙 (`daysUntilVisit <= 2`, KST) | **D-2 00:00 KST 이후** | 예약금(`AUTHORIZED`) 보유 예약이 D-2 이후 위약금 구간에 진입하면 **고객 날짜 변경(연기)을 차단** (`409 MODIFY_RESTRICTED_PENALTY_WINDOW`). 인원 축소는 예약금 감액·자동 `Void` 없이 원래 가승인이 그대로 유지되어 우회가 불가능하므로 D-2 이후에도 변경 마감(30분 전)까지 허용되며, 동일 날짜 내 시간 변경(새 슬롯 6시간 전 충족 시)·요청사항(`notes`) 수정·인원 증가(현재 구간 금액이 더 큰 인원 증가 시 증원 재가승인(교체))도 허용. 날짜 연기는 매장 직접 문의(`wangbijib@gmail.com`) 안내 *(D-3 이전 `daysUntilVisit >= 3`에는 날짜 변경 허용)* |
| **예약금 예약 날짜 연기 재가승인 기준** | 활성 `reservation_payments.expires_at` | **(새 방문일 + 2일) 04:00 KST <= 활성 홀드 만료** | D-3 이전(`daysUntilVisit >= 3`) 예약금(`AUTHORIZED`) 보유 예약의 날짜 연기는 `(new reserved_date + 2일) 04:00 KST <= expires_at`(매시간 자동 `Void` 배치 여유 4시간 포함 — 노쇼 처리 D+0~D+1와 D+2 자동 `Void`가 만료 전에 끝남)이면 그대로 반영하고, 초과하면 고객 변경은 `MAX(calcDeposit(newPax), 현재 활성 가승인액)`으로 재가승인(교체) 후 반영(인원 축소 시 감액 없음), 관리자 변경은 `409 REAUTHORIZATION_REQUIRED`. 새 가승인은 29일 만료 기간을 새로 시작한다 |
| **지각 / 노쇼 기준** | 운영 약관 기준 | **10분 지각** | 예약 시각으로부터 **10분 이상 미도착** 시 매장 현장 판단으로 `NO_SHOW` 마킹(및 예약금 원래 총 가승인액 100% `Full Capture`) 가능. 마킹 가능 구간은 **방문 시각 +10분 ~ 방문일 D+1 23:59 KST** 로 서버가 강제하며(`409 NO_SHOW_WINDOW_INVALID`), D+2 `00:00 KST` 이후 매시간 실행되는 자동 `Void` 배치와 겹치지 않는다 |

> **마감 기준 및 우회 방지 예시 (18:00 예약 기준):**
> - **변경 마감(`17:30`까지) / 취소 마감(`17:59`까지):** 18:00 예약 고객은 **17:30(방문 30분 전)** 까지 고객 변경이 가능하고, **17:59(방문 1분 전)** 까지 고객 취소가 가능하다.
> - **17:30 접속 시:** 요청사항(`notes`) 수정, 인원 축소(예약금 예약도 원래 가승인을 유지한 채 변경 가능), 인원 증가(현재 구간 금액이 더 큰 인원 증가 시 증원 재가승인(교체)) 등은 가능하지만(예약금 예약의 D-2 이후 날짜 연기는 `409 MODIFY_RESTRICTED_PENALTY_WINDOW`로 차단), 당일 19:00 슬롯으로 시간을 변경하는 것은 새로 선택하는 대상 슬롯의 신규 예약 마감(`6시간 전`) 규칙을 위반하므로 `409 CUTOFF_EXCEEDED`로 차단한다.
> - **17:40 접속 시:** 변경 마감(`17:30`)이 경과하여 모든 고객 변경은 불가(`409 CUTOFF_EXCEEDED`)하지만, 취소 마감(`17:59`) 이전이므로 고객 취소는 가능하다(예약금 예약 당일 취소 시 원래 총 가승인액 기준 위약금 100% `Full Capture` 적용).

### 3.2 인원 상한 정책

- **전역 인원 범위:** `1 <= pax <= 79`.
- **80인 이상:** 온라인 예약 불가 (`400 MAX_PAX_EXCEEDED`). 고객 화면에 매장 직접 문의 채널(`wangbijib@gmail.com`)을 안내한다.
- **지점별 상한 (`branches.max_pax`):** 전역 상한(79인)과 별개로 각 지점의 `max_pax` 초과 시 `400 MAX_PAX_EXCEEDED`로 차단한다.

| 순서 | 지점명 (`name_en`) | `slug` | `max_pax` | 예약 모드 (`booking_mode`) |
|---:|---|---|---:|:---:|
| 1 | Wangbijib Myeongdong Central Branch | `myeongdong-central` | 38 | `ONLINE` |
| 2 | Hansik Wangbijib Central Branch | `hansik-central` | 46 | `ONLINE` |
| 3 | Wangbijib Myeongdong Yukho Branch | `myeongdong-yukho` | 50 | `ONLINE` |
| 4 | Hansik Wangbijib Euljiro Branch | `hansik-euljiro` | 60 | `ONLINE` |
| 5 | Wangbijib Jongno Branch | `jongno` | 64 | `ONLINE` |
| 6 | Wangbijib City Hall Branch | `city-hall` | 75 | `ONLINE` |
| 7 | Wangbijib Myeongdong 2nd Branch | `myeongdong-2nd` | 40 | `ONLINE` |
| 8 | Hansik Wangbijib Myeongdong Branch | `hansik-myeongdong` | 20 | `ONLINE` |
| 9 | Wangbijib Myeongdong Main Store Branch | `myeongdong-main` | 0 | `WALK_IN_ONLY` (워크인 전용) |

- **`branches.booking_mode` 정의:**
  - `ONLINE`: 고객 예약 웹 노출 및 온라인 예약 접수 가능
  - `WALK_IN_ONLY`: 고객 예약 웹에 워크인 전용 지점으로 안내 노출, 온라인 예약 불가 (`effective_capacity = 0`)
  - `HIDDEN`: 고객 예약 웹 목록 및 슬롯 조회에서 완전 비노출, 온라인 예약 불가 (`effective_capacity = 0`)

---

## 4. 슬롯 및 운영시간 규칙

### 4.0 슬롯 단위 및 정원 기준

- **슬롯 단위:** 예약 시작 시각은 **10분 단위** (`11:30`, `11:40`, `11:50`, …)로 운영한다(`slot_defaults.slot_time`·`slot_overrides.slot_time`의 분은 10의 배수만 허용, DB `CHECK`).
- **지점별 슬롯 목록:** 전역 시간대 마스터 없이 **`slot_defaults(branch_id, slot_time)`가 곧 지점의 슬롯 목록** 이다. 행이 있으면 그 지점에 해당 시각이 존재하고, 행이 없으면 존재하지 않는다(미노출). 시드 및 신규 지점 생성(`POST /admin/branches`) 시 요일별 가장 이른 `open_time`부터 가장 늦은 `close_time`까지 10분 간격으로 `slot_defaults` 행(`capacity = 1`)을 자동 생성하며, `PUT /admin/slots/defaults?branchId=`로 지점의 전체 목록(시각 추가·삭제, 정원)을 교체한다. 목록에 남는 시각은 행을 지우지 않고 정원만 갱신하므로 그 시각의 `slot_overrides`(날짜 지정 마감·재오픈)는 유지되고, 목록에서 빠진 시각만 행이 삭제되어 FK `ON DELETE CASCADE`로 그 시각의 오버라이드가 함께 삭제된다(2026.12.14 수정). 콘솔은 여러 지점에 같은 목록을 적용하는 "선택 지점에 일괄 적용"(지점별 `PUT` 호출)을 제공한다.
- **기본 정원:** 현재 운영 기준은 슬롯당 **1팀** 이다(`slot_defaults.capacity` 기본값 `1`). 정원은 정수(`capacity >= 0`)로 저장하므로 향후 특정 지점·시간대의 정원을 늘릴 때 스키마 변경 없이 값만 바꾸면 된다. 현재 운영에서는 `0`(마감)과 `1`(오픈)만 사용하며, 정원을 넘기는 예약은 관리자 `allowOverbooking`(사유·감사 로그 필수)으로만 받는다.
- **식사 시간 미반영:** 정원은 **해당 시작 시각에 착석하는 팀 수** 만 계산하며, 앞선 슬롯 예약의 식사 시간(테이블 점유)은 정책상 모델링하지 않는다.

### 4.1 한국 공휴일(`public_holidays`) 및 일요일 영업시간 적용

- **공휴일 마스터:** 전 지점 공통 `public_holidays(holiday_date DATE PK, name TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('API','MANUAL')), is_active BOOLEAN NOT NULL DEFAULT true, created_at, updated_at)` 테이블에 한국 공휴일을 저장한다.
- **전 지점 공통 적용 (2026.12.16 결정, api 0.21.0):** 공휴일에는 모든 지점이 일요일 영업시간을 따른다. 지점별 on/off 옵션(구 `branches.holiday_uses_sunday_hours`)은 없앴다(마이그레이션 `0025_branches_drop_holiday_sunday`). 공휴일을 다르게 운영하는 지점은 그 날짜의 `slot_overrides`로 설정한다.
- **평가 규칙:** 4.2절 2순위(영업시간) 단계에서 `reserved_date`가 활성 공휴일(`is_active = true`)이면 해당 요일 대신 **일요일(`day_of_week = 0`) `branch_operating_hours` 행** 을 사용한다. 비공휴일에는 실제 요일 행을 사용한다. `slot_overrides`(3순위)는 그 이후 그대로 적용된다.
- **자동 동기화 배치 (`sync-public-holidays`):** 매시간(서버 기동 시 포함) 실행되며, 매월 1일 `05:00 KST` 이후 그 달에 성공한 동기화(`HOLIDAY_SYNC`)가 없으면 한 번 올해·다음 해를 재동기화한다(임시공휴일·대체공휴일 반영, 놓친 실행은 다음 실행에서 따라잡음). `DATA_GO_KR_SERVICE_KEY`가 없으면 경보 없이 건너뛴다. 출처는 공공데이터포털 한국천문연구원 특일정보 `SpcdeInfoService/getRestDeInfo`(`isHoliday = Y`, 환경변수 `DATA_GO_KR_SERVICE_KEY`)이다. `source = 'API'` 행만 upsert하며 `MANUAL` 행은 덮어쓰거나 삭제하지 않고, 출처에서 사라진 `API` 행은 `is_active = false`로 전환한다(다시 나타나면 재활성화). 관리자가 `API` 행의 `is_active`를 바꾸면 `admin_override = true`가 되어 이후 동기화는 그 행의 `is_active`를 바꾸지 않는다(관리자 보정 우선, 이름만 갱신). `header.resultCode !== "00"`이면 기존 행을 건드리지 않고 실패 처리한다. 실패 시 DEV 채널 `[배치] 자동 작업 - 실패` 알림 후 다음 실행에서 재시도한다.
  - **응답 처리 규칙 (2026.12 실호출 확인):** `_type=json`, `numOfRows=100`으로 연도 전체를 1회 조회하고 `body.totalCount`가 더 크면 다음 페이지를 이어 받는다. `locdate`는 숫자(`20270101`)이므로 `YYYY-MM-DD`로 변환하며, `dateName`(예: `대체공휴일(설날)`)을 공휴일명으로 저장한다. **결과가 1건이면 `items.item`이 배열이 아닌 객체로, 0건이면 `items`가 빈 문자열로 오므로** 항상 배열로 정규화한다. `header.resultCode !== "00"`이면 실패로 처리한다(인증 오류는 `OpenAPI_ServiceResponse.cmmMsgHeader` 형식으로 반환됨).
- **콘솔 관리 ("공휴일" 설정 탭):** 연도별 목록 조회(`GET /admin/holidays?year=`, `VIEWER` 이상), `MANUAL` 추가·수정·삭제, `API` 행 비활성화·재활성화, "지금 동기화"(`POST /admin/holidays/sync?year=`)를 제공하며 변경은 `ADMIN` 전용이다(`POST /admin/holidays`, `PATCH /admin/holidays/:date`, `DELETE /admin/holidays/:date` — `MANUAL`만 삭제). 변경 시 감사 로그(`HOLIDAY_UPSERT` / `HOLIDAY_DELETE` / `HOLIDAY_SYNC`)를 남기고 SSE `SLOT_CHANGED`를 발행한다.
- **고객 화면:** 날짜 선택기에 작은 "Public holiday" 라벨을 표시하고, `GET /public/branches/:slug/availability` 응답에 `isPublicHoliday: boolean`, `holidayName`을 포함한다.
- **지점별 특수일 운영:** 명절(설날·추석) 단축 영업·브레이크타임 변경·임시 휴무 등 공휴일 규칙으로 표현되지 않는 지점별 운영은 계속 **지점별 날짜 지정 오버라이드(`slot_overrides`)** 로 관리한다.

### 4.2 유효 정원(`effective_capacity`) 산출 우선순위

특정 `(branch_id, reserved_date, slot_time)`의 유효 정원과 슬롯 상태는 아래 **4단계 우선순위** 로 결정한다. 상위 단계에서 차단되면 하위 단계를 평가하지 않는다.

| 우선순위 | 평가 대상 | 규칙 및 결과 | 고객 화면 상태 (`slots[].status`) |
|---:|---|---|---|
| **1순위** | `branches.booking_mode` | `'WALK_IN_ONLY'` 또는 `'HIDDEN'`이면 해당 지점 온라인 예약 불가 (`effective_capacity = 0`). `'ONLINE'`인 경우에만 하위 단계 평가 | `WALK_IN_ONLY` → 슬롯 조회·예약 생성 모두 `409 BRANCH_CLOSED` (지점 카드 워크인 전용)<br>`HIDDEN` → 지점 및 슬롯 완전 미노출 |
| **2순위** | `branch_operating_hours` | `reserved_date`의 KST 요일(`day_of_week`: `0=일 ~ 6=토`) 행 평가 (단, 활성 공휴일(`public_holidays.is_active = true`)이면 일요일 `day_of_week = 0` 행 사용 — 4.1절):<br>- `is_closed = true`: 정기 휴무 (`0`)<br>- `slot_time < open_time OR slot_time > close_time`: 영업시간 외 (`0`)<br>- `break_start_time <= slot_time < break_end_time`: 브레이크타임 (`0`) | 정기 휴무·영업시간 외 → 미노출<br>브레이크타임 → `BREAK_TIME` (다국어 라벨은 프론트엔드 i18n 렌더링) |
| **3순위** | `slot_overrides` | 복합 PK `(branch_id, override_date, slot_time)`, `capacity >= 0` (`enabled` 플래그 없음). 해당 지점 `slot_defaults`에 있는 시각에만 존재 가능(FK `(branch_id, slot_time)` → `slot_defaults`, `ON DELETE CASCADE`).<br>- 일치 행이 **존재하면** 활성 오버라이드로 간주해 `slot_overrides.capacity`를 최우선 반환.<br>- 임시 마감은 `capacity = 0`, 특정 날짜 재오픈은 `capacity >= 1`(현재 운영 `1`)로 저장.<br>- **행 삭제 (`DELETE` / 요청 `capacity: null`) 시 즉시 4순위(`slot_defaults`)로 복귀** | `capacity = 0` → `CLOSED`<br>`capacity > 0` → 잔여 팀 수에 따라 `AVAILABLE` / `FULL` |
| **4순위** | `slot_defaults` | 복합 PK `(branch_id, slot_time)`, `capacity >= 0` (기본 `1`, `enabled` 플래그 없음).<br>- 일치 행이 존재하면 `slot_defaults.capacity` 반환 (`capacity = 0`은 명시적 상시 마감).<br>- 해당 행이 없으면 그 지점에 존재하지 않는 시각 (`0`) | 행 없음 → 미노출<br>`0` → `CLOSED`<br>`> 0` → `AVAILABLE` / `FULL` |

- **마감 시간 반영:** 위 4단계 결과 `effective_capacity > 0`이더라도 신규 예약 마감(`NOW() > reserved_at - booking_cutoff_hours`)이 경과한 슬롯은 고객 예약 불가(`CLOSED`)로 표시한다. 과거 날짜이거나 `reserved_date > today_kst + max_advance_days`이면 슬롯 조회·예약 생성 모두 `400 DATE_OUT_OF_RANGE`를 반환한다.
- **다중 날짜 일괄 오버라이드 및 자동 정리 최적화:** `PATCH /admin/slots/overrides`는 `dates[]` 배열을 지원하여 명절 연휴 등 복수 날짜의 슬롯 마감(`0`)·재오픈(`1` 이상)을 일괄 적용한다. 요청에서 `capacity: null`이 전달되면 `slot_overrides` 행을 삭제(`DELETE`)하여 기본 설정으로 복귀시킨다. 기본값과 같은 `capacity`를 보내면 삭제하지 않고 오버라이드 행으로 저장한다.

### 4.3 요일 영업시간 · 기본 슬롯 · 날짜 지정 오버라이드 운영 의미 구분

| 구분 | 테이블 | 운영 의미 및 UI 표현 |
|---|---|---|
| **요일 영업시간** | `branch_operating_hours` | 지점별 요일(`0=일 ~ 6=토`) 정기 휴무(`is_closed`), 영업시간(`open_time`~`close_time`), 브레이크타임(`break_start_time`~`break_end_time`) 설정 |
| **기본 슬롯** | `slot_defaults` | 지점의 **슬롯 목록 및 상시(매일 반복) 오픈·마감 여부** (`(branch_id, slot_time)`, 행 존재 = 해당 시각 존재, `capacity >= 0`, 기본 `1`, `0` = 상시 마감). 지점 운영 정책 자체가 바뀔 때만 수정(`PUT /admin/slots/defaults?branchId=`로 전체 교체 — 목록에서 빠진 시각의 `slot_overrides`만 `CASCADE`로 함께 삭제됨) |
| **날짜 지정 오버라이드** | `slot_overrides` | 특정 날짜 또는 복수 날짜(`dates[]`, 명절 휴무·단체 대관 마감·상시 마감 슬롯의 특정일 재오픈 등)에만 적용되는 **일회성 마감·재오픈** (`(branch_id, override_date, slot_time)`, `capacity = 0` = 임시 마감, `capacity >= 1` = 재오픈). `capacity: null`로 행 삭제 시 기본 슬롯 값으로 자동 복귀 |

### 4.4 기존 확정 예약 존재 시 임시 마감 처리 원칙

1. **자동 취소 금지:** 이미 `CONFIRMED` 또는 유효 `PENDING_PAYMENT` 예약이 존재하는 슬롯을 `0`(임시 마감)으로 변경하더라도 **기존 예약은 절대 자동 취소하지 않는다.**
2. **신규 접수만 차단:** 잔여 정원은 `MAX(0, effective_capacity - active_count)`로 계산한다. `active_count > effective_capacity` 상태(초과 점유)가 되더라도 추가 예약만 `FULL`/`CLOSED`로 차단된다.
3. **콘솔 경고 및 수동 후속 조치:** 임시 마감 저장 시 기존 활성 예약이 존재하면 콘솔에 영향 건수 경고를 표시한다. 실제 매장 휴무로 고객 취소가 불가피한 경우, 직원이 해당 예약 목록에서 고객에게 안내 후 개별 취소(매장 귀책 예외이므로 D-2~당일이어도 예약금 `VOID` 위약금 면제 선택 가능, 사유 필수) 또는 대체 지점 안내 템플릿 메일을 발송한다.

---

## 5. 동시성 제어 및 수정 규칙

### 5.1 64-bit Advisory Lock 기반 오버부킹 방지

동일 슬롯에 동시 예약/변경 요청이 집중되어도 정원 초과를 원천 차단하기 위해 PostgreSQL 트랜잭션 단위 **64-bit Advisory Lock** 을 사용한다.

```sql
-- 32-bit hashtext 대신 충돌 위험이 극히 낮은 64-bit hashtextextended 사용
SELECT pg_advisory_xact_lock(
  hashtextextended(
    branch_id::text || ':' || reserved_date::text || ':' || slot_time::text,
    0
  )
);
```

- **신규 예약 생성:** 대상 슬롯 키 1개의 락을 획득 → 유효 점유 수(`CONFIRMED` + 미만료 `PENDING_PAYMENT`) 조회 → `active_count < effective_capacity` 검증 후 INSERT 및 커밋.
- **고객 단위 락 (고객 예약 생성 `POST /public/reservations` 한정):** 5.6절 고객당 활성 예약 1건 제한을 동시 제출에도 보장하기 위해 같은 트랜잭션에서 `hashtextextended('cust-email:' || 정규화 이메일, 0)`, `hashtextextended('cust-phone:' || E.164 전화번호, 0)` 락도 함께 획득한다. 슬롯 키·이메일 키·전화 키 **3개를 함께 바이트 순으로 정렬해 순차 획득** 하므로 데드락이 없고, 같은 고객의 동시 제출 2건이 모두 통과할 수 없다.
- **일시 변경·지점 이동 시 데드락 방지 (2-락):** 일시 변경(`PATCH`) 또는 관리자 지점 이동(`POST /admin/reservations/:id/transfer`, 5.3.2절)에서 기존 슬롯 키(`old_key`)와 변경(이동 대상) 슬롯 키(`new_key`)가 서로 다른 경우, **단일 트랜잭션 내에서 두 키를 문자열 오름차순(사전순)으로 정렬하여 순차적으로 `pg_advisory_xact_lock` 2개를 획득** 한다. 이를 통해 `A→B`와 `B→A` 동시 변경 시 발생할 수 있는 데드락을 원천 방지하며, 신규 슬롯 마감 시 롤백되어 기존 슬롯 점유가 안전하게 유지된다.

### 5.2 낙관적 락 (`reservations.version`)

관리자와 고객(또는 복수 관리자)이 동일 예약을 동시에 수정하여 나중 요청이 앞선 변경을 덮어쓰는 Lost Update를 방지하기 위해 `reservations.version` (`INTEGER NOT NULL DEFAULT 1`) 컬럼을 사용한다.

- 모든 수정·상태 변경 API(`PATCH /public/manage/:token`, `PATCH /admin/reservations/:id`, `PATCH /admin/reservations/:id/status`)는 클라이언트가 마지막으로 조회한 `version` 값을 함께 전송한다.
- 백엔드는 `UPDATE reservations SET ..., version = version + 1 WHERE id = $1 AND version = $2`를 실행하며, 갱신 행이 `0`이면 **`409 CONFLICT` (`VERSION_CONFLICT`)** 를 반환한다. 클라이언트는 최신 예약 상세를 재조회한 뒤 재시도한다.
- 고객 변경·취소와 지점 이동은 결제 대기 중인 증원 재가승인(교체) 주문(`INCREMENTAL`, `CREATED`)을 즉시 `EXPIRED` 처리한다. 관리자 수정·상태 변경은 주문을 즉시 만료시키지 않지만, 주문 생성 시점의 `base_version`과 현재 `version`이 다르면 승인 요청을 `409 VERSION_CONFLICT`로 거부하고(주문 행은 10분 TTL 배치가 `EXPIRED` 처리) 오래된 변경 예정값(`pending_changes_json`)이 이후 변경을 덮어쓰지 않는다([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4절).

### 5.3 고객 변경 vs 관리자 수정 허용 범위

| 항목 | 고객 변경 (`PATCH /public/manage/:token`) | 관리자 수정 (`PATCH /admin/reservations/:id`) |
|---|---|---|
| **허용 예약 상태** | `CONFIRMED`만 가능 | `CONFIRMED`·`NO_SHOW`·`CANCELLED` 모두 수정 가능(상태 제한 없음, 결제 대기·`EXPIRED`는 `404`). 상태 복구(`NO_SHOW`·`CANCELLED` → `CONFIRMED`)는 `ADMIN` 전용 `PATCH .../status` |
| **마감 시간 제약** | 기존 방문 30분 전까지 + 새 일시는 6시간 전 이후 & `max_advance_days` 이내(날짜를 바꿀 때만) *(고객 취소는 기존 방문 1분 전까지)* | **마감 경과 후에도 예외 수정 가능** (현장 대응 목적) |
| **지점 변경** | 불가. 기본 안내는 "다른 지점으로 변경하려면 기존 예약을 취소한 뒤 새로 예약". 단, 지금 취소하면 위약금이 발생하는 경우(`cancellationPreview.penaltyAmountUsd > 0`)에는 매장 이메일(`wangbijib@gmail.com`) 문의를 안내하고 직원이 지점 이동(5.3.2절, 위약금 없음)으로 처리한다. 예약금 예약의 새 방문일이 활성 가승인 만료 범위를 넘으면 지점 이동도 `409 REAUTHORIZATION_REQUIRED`로 막힌다 | **`PATCH`로는 불가** (`branchId`는 수정 필드가 아님). 전용 지점 이동 API `POST /admin/reservations/:id/transfer`로만 처리 — 원래 예약 취소 + 대상 지점 새 예약 생성(5.3.2절) |
| **방문 일시 변경** | D-3 이전(`daysUntilVisit >= 3`) 일시 변경 가능. 예약금 `AUTHORIZED` 예약은 `(new reserved_date + 2일) 04:00 KST <= 활성 가승인 expires_at`이면 그대로 변경, 초과하면 `MAX(calcDeposit(newPax), 현재 활성 가승인액)`으로 **재가승인(교체)** 후 반영(`requiresAdditionalDeposit: true`, `reauthorizationReason: "DATE_EXPIRY"`/`"BOTH"`, [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 5절). **D-2 이후(`daysUntilVisit <= 2`) 예약금(`AUTHORIZED`) 보유 예약은 날짜 변경(연기)만 차단(`409 MODIFY_RESTRICTED_PENALTY_WINDOW`)**, 동일 날짜 내 시간 변경(6시간 전 충족)은 허용 | 가능. 단, `AUTHORIZED` 보유 건의 새 일시가 `(new reserved_date + 2일) 04:00 KST > 활성 가승인 expires_at`이면 관리자는 카드를 새로 승인받을 수 없으므로 `409 REAUTHORIZATION_REQUIRED`로 거절(고객이 관리 링크에서 직접 변경·재승인하도록 안내) |
| **인원(`pax`) 변경** | 지점 `max_pax` 및 79인 이내(관리자가 상한을 넘겨 만든 예약은 상한 이하로 줄이는 변경만 가능하며, 인원을 그대로 둔 일시 변경도 `400 MAX_PAX_EXCEEDED`로 거부), 변경 마감(30분 전)까지 허용. 단 예약금이 늘어나는 인원 증가(예약금 비대상 → 대상 포함)는 방문 2시간 전부터 고객·콘솔 모두 불가(`422 DEPOSIT_REQUEST_TOO_LATE`, v1.3.0, 대표 결정 2026.12.18 — 5.3.1절). 예약금 규칙 전체는 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.0절.<br>- **현재 구간 금액이 더 큰 인원 증가(예약금 비대상→대상 포함, 구간표 변경 전에 예약금 없이 잡은 예약의 증원 포함):** `/r/:token`에서 **새 인원 기준 예약금 전액(`newDepositAmountUsd = calcDeposit(newPax)`)을 새 PayPal 주문으로 가승인(증원 재가승인(교체))** 하여 고객 증원 가능. 승인 확정 시 기존 가승인은 `PAYMENT_VOID` outbox로 해제(카드사 반영 3~7영업일, 일시적으로 홀드 2건이 보일 수 있음 안내). 승인 전 기존 예약 유지, 이탈·10분 TTL 초과 시 기존 예약·기존 가승인 원형 유지. 새 금액이 같거나 작으면 추가 결제 없이 기존 예약금 유지.<br>- **인원 축소(예약금 구간 내 축소 및 예약금 대상→더 낮은 금액 구간·비대상 축소 모두):** 추가 결제 없음. **예약금 감액·자동 `Void` 없이 원래 가승인 총액 그대로 유지** (미납 청구는 새 금액이 더 작으면 낮추거나 구간 밖이면 없앰)하므로 D-2 이후에도 변경 마감(30분 전)까지 허용 | 지점 `max_pax` 및 79인 이내(`allowOverbooking` 없이 초과 시 `400 MAX_PAX_EXCEEDED`, `allowOverbooking: true` + `reason` 시 허용, 최대 100인). 인원 축소 시 원래 가승인 유지. 현재 구간 금액이 더 큰 인원 증가는 결제 후 반영(결제 요청 메일 + 1시간 기한, 미결제면 원래 인원 유지 — [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.1절) 또는 고객 관리 링크(`/r/:token`)에서 고객 증원 재가승인(교체) 안내 |
| **고객 정보 (성명·전화·이메일)** | **이메일만 수정 가능** (`guestEmail`, 방문 시각 전까지 — 30분 변경 마감 미적용, 성명·전화는 불가). 변경 시 정규화·검증 → `guest_email` 갱신(바운스 상태는 `email_logs`에서 조회 시 산출되므로 별도 갱신 없음), **`manage_token_version + 1`** (기존 관리 링크 무효화), 새 주소로 새 관리 링크가 담긴 `BOOKING_CONFIRMED` 발송, 감사 로그 `RESERVATION_UPDATE`(행위자 `GUEST`, `changes.guestEmail`). 응답의 새 `manageToken`으로 클라이언트가 `/r/:newToken`으로 교체 | 성명·전화 수정 가능. 이메일 교정은 전용 `correct-and-resend` API 권장(`manage_token_version + 1`로 기존 관리 링크 무효화 연계) |
| **고객 요청사항 (`notes`)** | 수정 가능 | **읽기 전용 (수정 불가)** — 고객 원문 보존 원칙 |
| **직원 메모 (`internal_notes` / `private_notes`)** | 비노출 / 불가 | 수정 가능 (`ADMIN`/`MANAGER`, `VIEWER`는 읽기 전용) |
| **정원 초과 (오버부킹)** | 원천 차단 (`409 SLOT_FULL`) | 기본 차단 (`409 SLOT_FULL`). 현장 예외 필요 시 **`allowOverbooking: true` 명시 플래그 + 사유(`reason`) 기록** 시에만 허용(최대 100인, 감사 로그 필수 — 관리자 생성·지점 이동과 동일) |

### 5.3.1 관리자 수동 예약 생성 (`POST /admin/reservations`)

전화·현장 문의, 80인 이상 대형 단체, 온라인 접수가 불가능한 예외 건을 콘솔에서 직접 입력하기 위한 경로다.

- **권한:** `ADMIN`(전 지점), `MANAGER`(할당 지점). `VIEWER` 불가.
- **상태:** 즉시 `CONFIRMED`로 생성하며 `created_by_admin_id`에 생성자를 기록한다.
- **마감·예약 가능 기간:** 고객용 신규 마감(6시간 전)·예약 가능 기간(`max_advance_days`) 제한을 적용하지 않는다. 과거 일시는 불가.
- **정원·인원:** 기본적으로 슬롯 정원과 지점 `max_pax`를 검증하며, 초과가 필요하면 `allowOverbooking: true` + `reason` 필수(최대 100인, 감사 로그 기록).
- **예약금 (v1.3.0, 2026.12.26 부터 구간표 기준):** 예약금 대상 인원이면 예약 상태는 `CONFIRMED` 그대로 결제 대기(`DEPOSIT_PENDING`, 금액은 온라인과 같은 현재 예약금 구간표)로 두고 예약금 결제 안내 메일(`DEPOSIT_REQUESTED` 템플릿, 이름 "예약금 결제 요청")을 자동으로 보낸다. 직원이 기존 예약의 인원을 현재 구간 금액이 잡힌 금액보다 커지도록 늘리면(예약금 비대상 → 대상, 기본 구간표에서 6인 `$50` → 10인 `$100`, 11인 → 21인 등, v1.12.0, 규칙은 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.0절) 인원은 고객이 1시간 안에 새 예약금을 결제해야 반영되고, 미결제면 원래 인원 그대로 유지된다(자동 취소 없음, 대표 결정 2026.12.24, [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.1절). 버튼·끄기 옵션은 없다. 예약금 비대상은 예약금 없음(`deposit_status = 'NA'`).
  - **결제 기한은 요청 시각 + 1시간** (콘솔 생성 시각 기준, 방문일과 무관·당일 포함, `reservations.deposit_due_at`, `depositRequestDeadline`). 기한까지 미결제면 기존 자동 취소 경로(`hold-saved-cards`, 5분 주기 — 기한 후 최대 5분 안)로 자동 취소(`cancel_reason = 'DEPOSIT_UNPAID'`, `BOOKING_CANCELLED` 메일 + 지점·본사 `예약 취소` 텔레그램). 리마인더 없음. **방문(날짜+시간, KST) 2시간 전부터는 예약금 대상 인원 콘솔 생성과 예약금이 늘어나는 인원 증가(예약금 비대상→대상 포함, 콘솔 `PATCH /admin/reservations/:id`, 고객 `PATCH /public/manage/:token` 의 `pax`)를 `422 DEPOSIT_REQUEST_TOO_LATE` 로 거부** 한다(인원 감소·예약금이 늘지 않는 변경·예약금 비대상 예약은 영향 없음, [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.4.0절 6항. 이미 시작·지난 방문의 콘솔 인원 정정은 예약금 없이 허용). 이메일이 없으면 메일 없이 지점·본사 텔레그램 `⚠️ 예약금 미결제`("직원 연락 필요 … 결제 링크를 전달해 주세요")로 알리고 기한이 지나면 똑같이 자동 취소한다. 지점 이동(5.3.2절) 때 결제 대기 상태·예약금·기한은 새 예약으로 이어받고 새 관리 링크로 결제 안내 메일을 다시 보낸다. 결정: 대표 2026.12.18(같은 날 "방문 2일 전 00:00 / 리마인더 전날 10:00" 안을 "요청 후 1시간, 리마인더 없음, 방문 2시간 전부터 9인 이상 추가·증원 불가"로 변경). 세부는 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.6절.
- **약관 동의:** 고객의 온라인 동의 절차가 없으므로 `policy_version`, `policy_agreed_at`은 `NULL`로 둔다.
- **알림:** `guestEmail`로 확정 메일(관리 링크 포함)을 발송하고, 지점·본사 예약 채널 텔레그램에 신규 예약 알림을 보낸다.
- **고객당 활성 예약 1건 제한 적용:** 5.6절과 같이 동일 고객(정규화 이메일 또는 E.164 전화번호)의 방문 예정 활성 예약이 있으면 `409 ACTIVE_RESERVATION_EXISTS` 로 거부한다. 고객 생성과 달리 결제 대기(`PENDING_PAYMENT`) 건도 차단 대상이며 만료시키지 않는다. 콘솔은 기존 예약을 수정하도록 안내한다.

### 5.3.2 관리자 지점 이동 (`POST /admin/reservations/:id/transfer`)

지점 변경은 예약 필드 수정이 아니라 **"이동(transfer)" = 원래 예약 취소 + 대상 지점 새 예약 생성** 으로 처리한다. 관리자 전용이며 고객은 직접 지점을 바꿀 수 없다(기본은 취소 후 재예약, 지금 취소하면 위약금이 발생하는 경우만 이메일 문의 → 직원 이동 처리, [console-operations-policy.md](https://github.com/DongWon-Sehr/wangbijib-rms-console/blob/main/docs/policies/console-operations-policy.md)).

- **권한:** `ADMIN`(전 지점), `MANAGER`는 **원래 지점과 대상 지점 모두** 권한 보유 시만(`403 FORBIDDEN_BRANCH`). `VIEWER` 불가.
- **대상:** `CONFIRMED` 예약만(그 외 `409 CONFLICT`). 요청에 `targetBranchId`(원래 지점과 달라야 함), 선택 `reservedDate`·`slotTime`·`pax`(생략 시 원래 값), `allowOverbooking`, **`reason` 필수(5자 이상)**, `version`, 헤더 `Idempotency-Key` 필수.
- **마감·기간:** 관리자 경로이므로 고객용 마감(6시간/30분)·예약 가능 기간(`max_advance_days`) 제한은 적용하지 않는다(과거 일시 불가). 단, 예약금(`AUTHORIZED`) 예약의 새 방문일이 `(new reserved_date + 2일) 04:00 KST > 활성 가승인 expires_at`이면 **`409 REAUTHORIZATION_REQUIRED`** (3.1절 재가승인 기준과 동일).
- **단일 트랜잭션 처리:** 원래·새 슬롯 키 2개를 정렬 순서로 advisory lock(5.1절 2-락) 획득 후,
  1. 원래 예약 → `status = 'CANCELLED'`, `cancel_reason = 'BRANCH_TRANSFER'` (위약금 없음, PayPal 호출 없음)
  2. 대상 지점에 새 예약 생성 — 새 `reservation_code`, `CONFIRMED`, `created_by_admin_id = 행위자`, 고객 정보·`notes`·`internal_notes`·`private_notes`·약관 동의 필드(`policy_version`, `policy_agreed_at`) 복사, `manage_token_version = 1`(새 관리 링크). 슬롯 정원·`max_pax` 검증(초과 시 `allowOverbooking` + 사유)
  3. 양방향 연결 — 원래 예약 `transferred_to_reservation_id` = 새 예약, 새 예약 `transferred_from_reservation_id` = 원래 예약
  4. 원래 예약에 활성 `AUTHORIZED` 결제 건이 있으면 그 `reservation_payments` 행의 `reservation_id`를 새 예약으로 옮긴다(가승인 그대로 유지, `Void`·신규 가승인 없음). 새 예약 `deposit_status = 'AUTHORIZED'`, `deposit_amount` 복사, 원래 예약 `deposit_status = 'TRANSFERRED'`. `VOIDED`·`EXPIRED` 등 과거 결제 이력 행은 원래 예약에 남는다([payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.5절).
- **고객당 활성 예약 1건 제한 미적용:** 관리자 경로이며 원래 예약이 같은 트랜잭션에서 취소되므로 5.6절 검사를 하지 않는다.
- **통계:** 원래 예약(`cancel_reason = 'BRANCH_TRANSFER'`)은 취소율 분자·분모에서 모두 제외하고, 새 예약은 일반 예약과 동일하게 집계한다(7.2절).
- **감사·실시간:** 두 예약 모두 감사 로그 `RESERVATION_TRANSFER`를 기록하고, SSE `RESERVATION_CHANGED`를 원래 예약(`CANCELLED`)·새 예약(`CREATED`)에 각각 발행한다. 예약 알림 피드·웹 푸시는 지점 텔레그램 채널과 같게 원래 예약 `취소`·새 예약 `신규` 2건으로 표시한다(오너 결정 2026.12.19, api 1.6.3 — 역할 구분 없이 같음; `지점 이동` 1건 표시는 본사 텔레그램 채널만).
- **알림:** 원래 지점 채널 `예약 취소`(사유: 새 지점으로 이동), 대상 지점 채널 `신규 예약`(원래 지점에서 이동), 본사 예약 채널 `지점 이동` 1건, 고객에게는 `BOOKING_TRANSFERRED` 메일 1통만 발송한다([notification-and-template-policy.md](./notification-and-template-policy.md) 2절).

### 5.4 개인별 읽음 상태 관리 (`reservation_reads`)

- 예약의 읽음 여부는 사용자별 개인 테이블 **`reservation_reads(user_id, reservation_id, read_at)`** 로 독립 관리한다.
- 특정 관리자가 예약 상세를 열람해 읽음 처리(`POST /admin/reservations/:id/read`)하거나 목록에서 **`전체 읽음`** (`POST /admin/reservations/read-all`, 본인이 볼 수 있는 지점의 안 읽은 예약 전체)을 누르더라도 다른 관리자의 안 읽음(신규 확인 대기) 표시에는 영향을 주지 않으며, **`VIEWER` 역시 할당 지점 예약에 대해 본인 시점의 개인 읽음 처리를 수행할 수 있다.**

### 5.5 실시간 콘솔 이벤트 전파 (SSE)

- 예약 생성·변경·취소·상태 변경, 슬롯 기본/오버라이드 변경 등 주요 도메인 변경이 DB 트랜잭션에 커밋되면, 백엔드는 관리자 콘솔의 SSE 스트림(`GET /api/v1/admin/events`) 구독자 중 해당 지점 접근 권한(`branchIds`)을 보유한 활성 세션에 실시간 이벤트를 즉시 발행한다. 예약 변경 이벤트(`RESERVATION_CHANGED`)는 `changeType: CREATED | UPDATED | CANCELLED`를 포함해 콘솔의 행 강조 색상과 예약 알림 피드에 사용된다.

### 5.6 고객당 활성 예정 예약 1건 제한 (`POST /public/reservations`)

- **활성 예정 예약:** `status = 'CONFIRMED' AND reserved_at > NOW()` 또는 `status = 'PENDING_PAYMENT' AND pending_expires_at > NOW()`인 예약.
- **동일 고객 판정:** 정규화 이메일(소문자·trim) 일치 **또는** E.164 전화번호 일치.
- **차단:** 동일 고객의 활성 예정 예약이 지점·날짜와 무관하게 1건이라도 있으면(아래 결제 대기 건 재제출 예외 제외) 신규 예약을 **`409 ACTIVE_RESERVATION_EXISTS`** 로 거부한다. 메시지는 기존 예약의 상세를 노출하지 않는 일반 문구로, 이미 예정된 예약이 있으며 관리 링크 또는 예약 조회(예약번호 + 이메일 또는 전화번호)에서 변경할 수 있고, 이메일로 관리 링크 목록을 다시 받을 수 있음(`POST /public/manage/resend-link`)을 안내한다. 예약 웹은 `/manage/find`로 이동하는 버튼을 표시한다.
- **결제 대기 건 재제출:** 충돌하는 동일 고객의 활성 예약이 `PENDING_PAYMENT`뿐이면(`CONFIRMED` 예정 예약 없음) 차단하지 않는다. `resumePendingToken`으로 재사용하는 본인 홀드(2.3절 5항)는 검사에서 제외하고 제자리 갱신하며, 그 밖의 결제 대기 예약은 같은 트랜잭션에서 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`로 전환(슬롯 반환)한다. 결제 대기 예약에는 가승인이 없으므로 해제할 홀드가 없고, 뒤늦게 성사된 가승인은 지연 승인 안전망이 `PAYMENT_VOID` outbox로 해제한다. 방문 예정 `CONFIRMED` 예약이 있으면 위 차단(`409 ACTIVE_RESERVATION_EXISTS`)을 그대로 적용한다.
- **재예약 허용:** 기존 예약의 방문 시각이 지났거나(`reserved_at <= NOW()`) `CANCELLED`/`EXPIRED`/`NO_SHOW`가 되면 신규 예약이 가능하다.
- **기존 예약 변경은 무관:** 관리 링크에서 같은 예약의 날짜·시간을 바꾸는 것은 신규 예약이 아니므로 이 제한을 적용하지 않는다.
- **동시성:** 5.1절 고객 단위 락(이메일·전화 키)을 슬롯 키와 함께 정렬 획득한 뒤 검사·INSERT한다.
- **적용 범위:** 방문 예정 예약을 새로 만들거나 고객 식별 정보를 바꾸는 모든 경로에 적용한다 — 고객 생성, 고객 이메일 변경, 관리자 수동 생성(5.3.1절), 관리자 전화번호 수정·지난 방문을 미래로 옮기는 수정, 관리자 취소 복구(`CANCELLED` → `CONFIRMED`), 관리자 이메일 교정, 레거시 CSV 이관(해당 행 거부). 관리자 경로는 결제 대기 건도 차단하며 만료시키지 않는다. 지점 이동(원래 예약을 `CANCELLED`(`cancel_reason = 'BRANCH_TRANSFER'`)로 닫고 새 예약 생성)과 `NO_SHOW` 복구(지난 방문)는 검사하지 않는다. 이관된 레거시 예약도 기존 예약으로 계산한다.
- **이메일 오타 고객:** 이메일을 잘못 입력했지만 전화번호가 같은 고객은 차단되어 예약 조회(예약번호 + 전화번호)로 안내되며, 관리 링크에서 이메일을 직접 교정한다(5.3절). 예약번호도 잃어버렸다면 매장에 문의한다.
- **중복 예약 처리:** 중복 예약은 본 제한(`409 ACTIVE_RESERVATION_EXISTS`)으로 예약 접수 시점에 방지하고, 이미 남아 있는 중복은 콘솔 중복 의심 표시로 확인한다(6절).

---

## 6. 중복 예약 처리 원칙

- 고객 중복 예약은 예약 생성 시점의 5.6절 고객당 활성 예약 1건 제한(`409 ACTIVE_RESERVATION_EXISTS`)으로 방지한다.
- 제한 도입 이전 예약·이관 예약 등으로 남은 중복은 콘솔에서 확인한다: 방문 예정(`reserved_date >= today_kst`)·비식별화되지 않은 `CONFIRMED` 예약 중 이메일(소문자 비교) 또는 전화번호가 같은 건을 중복 의심으로 표시하며, 목록 `GET /admin/reservations`의 `duplicatesOnly` 필터·`meta.duplicateCount`와 `GET /admin/reservations/duplicate-groups`(`VIEWER` 이상, 이메일·전화 공유 건을 연쇄적으로 묶음)를 제공한다. 자동 취소·병합은 하지 않는다.

---

## 7. 예약 통계 산출 공식 (`/admin/analytics/overview`)

### 7.1 공통 집계 기준

- **기준 시각 및 일자:** `Asia/Seoul (KST)` 기준 `reservations.reserved_date`로 기간 필터링한다.
- **조회 기간 상한:** 최대 **366일** (`dateTo - dateFrom <= 365일`, 윤년 1년 허용). 초과 요청 시 `400 VALIDATION_ERROR`를 반환한다.
- **분모 0 처리:** 모든 비율 지표(`noShowRate`, `cancelRate`, `share`)는 분모가 `0`일 때 `0`이 아닌 **`null`** 을 반환한다. (프론트엔드는 `-` 또는 `N/A`로 표시)
- **권한 스코프:** `MANAGER`/`VIEWER`는 본인에게 할당된 지점 범위로만 집계된다.

### 7.2 핵심 지표 공식

| 지표 | 산출 공식 | 포함 / 제외 기준 |
|---|---|---|
| **유효 예약 (`bookedTeams`)** | `CONFIRMED + NO_SHOW` | - 슬롯 정원이 운영 중 바뀌고 과거 정원 이력을 보관하지 않으므로 예약율(정원 대비)은 제공하지 않는다(2026.12.06 제거) |
| **노쇼율 (`noShowRate`)** | `NO_SHOW / (도래한 CONFIRMED + NO_SHOW)` | - **도래 기준:** `reserved_at <= NOW()`인 비취소 예약만 분모에 포함 (Implicit Visited + `NO_SHOW`)<br>- 아직 방문 시각이 도래하지 않은 미래 `CONFIRMED` 예약은 분모에서 제외해 노쇼율 과소 추정 방지 |
| **취소율 (`cancelRate`)** | `CANCELLED / (CONFIRMED + NO_SHOW + CANCELLED)` | - **`EXPIRED` 및 `PENDING_PAYMENT` 완전 제외** (결제 미완료 이탈을 고객 취소로 혼동하지 않음)<br>- **지점 이동 원래 예약(`cancel_reason = 'BRANCH_TRANSFER'`)은 분자·분모 모두 제외** (이동된 새 예약은 정상 집계) |
| **국가별 분포 (`byCountry`)** | `COUNT(*)` 및 `SUM(pax)` by `guest_country_code` | - `libphonenumber-js` 파싱 결과(`ISO 3166-1 alpha-2`). `+1` 등 공통 국가번호는 지역번호로 구분하며, 식별 불가·비정상 번호는 기본 국가 추정 없이 **`UNKNOWN`** 으로 집계<br>- 나라별 `share` = 이 나라 예약 / 전체 예약, `cancelRate` = `CANCELLED` / 이 나라 예약, `visitedRate`(유효 예약율) = 방문 완료(도래한 `CONFIRMED`) / 이 나라 예약. 미래 `CONFIRMED` 는 두 비율 어디에도 들어가지 않는다 |

---

## 8. 전환기 및 이관 데이터 정책

신규 시스템 전환(Cutover) 시 기존 Google Sheets + GAS 어드민 운영과 신규 PostgreSQL 이관 데이터의 경계를 아래와 같이 정의한다.

1. **전환기 병행 운영 원칙:** 컷오버 이전 기존 Elfsight/GAS 경로로 유입된 미래 예약(및 기존 Squarespace 선결제 건)은 **기존 GAS 어드민에서 방문 완료·환불까지 끝까지 관리** 한다.
2. **과거 이관 데이터 자연 구분 원칙:** 기존 Google Sheets에서 PostgreSQL로 1회 이관한 과거 예약 레코드는 별도의 읽기 전용 플래그나 특수 차단 분기 없이 **방문일(`reserved_date`) 기준으로 자연스럽게 과거 이력으로 구분** 된다.
3. **열람·통계·비식별화 일괄 적용:** 이관된 과거 예약 레코드는 관리자 콘솔 과거 이력 검색·열람 및 기간 통계 조회에 포함되며, 개인정보보호법 준수를 위한 **1년 경과 자동 비식별화 배치** 는 일반 예약과 동일하게 적용한다.
4. **이관 예약 예약번호:** 이관 예약도 신규 형식(`WBJ-` + 6자리, 예: `WBJ-A3F9KX`)의 무작위 예약번호를 새로 부여한다(기존 id에서 파생하지 않음). 이관 예약 중 활성 예정 예약은 5.6절 1건 제한 계산에 포함된다.
5. **레거시 예약 상태 매핑:** 레거시 `pending` → `CONFIRMED`(레거시 `pending`은 결제 대기가 아니라 "카카오톡으로 직원 공유 전" 상태였음), `confirm` → `CONFIRMED`, `cancel` → `CANCELLED`로 이관한다. 레거시 예약금 대기 건을 `EXPIRED`로 바꾸는 규칙은 두지 않는다.
6. **레거시 예약금 이관:** 레거시 예약금은 모두 방문 시 환불되었으므로 해제(Released)로 이관한다 — 예약금이 있던 예약(레거시 `deposit_status` `confirm`/`refund`)은 `deposit_status = 'VOIDED'`, `n/a`·공란·`pending`(결제 이력 없음)은 `'NA'`. 상세 규칙은 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 7절을 따른다. 레거시 노쇼는 직원 메모(`notes`/`internal_notes`)에만 남아 있으므로 위약금 데이터는 이관하지 않는다.
7. **레거시 감사 로그:** 이관된 `activity_logs`는 원래의 `action`/`target_type` 이름을 그대로 유지한다. 신규 서비스 오픈일 이전 행은 레거시 기록이며 표준 목록([security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md) 4.4절)에 없는 이름을 사용할 수 있다.
