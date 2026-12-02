# Wangbijib RMS — 예약 및 슬롯 운영 정책

**프로젝트명:** `wangbijib-rms`  
**문서 유형:** 도메인 정책 (Canonical Policy)  
**버전:** Draft 0.8  
**최근작성일:** 2026.12.02 22:00:00  
**적용 범위:** 고객 예약 웹(`wangbijib-rms-booking`), 관리자 콘솔(`wangbijib-rms-console`), 백엔드 API 및 배치(`wangbijib-rms-api`)  
**관련 문서:** [README.md](../../README.md) · [data-model.md](../architecture/data-model.md) · [reservation-api.md](../api/reservation-api.md) · [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) · [notification-and-template-policy.md](./notification-and-template-policy.md) · [security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md)

---

## 1. 목적 및 기본 원칙

본 문서는 Wangbijib RMS의 예약 상태 전이, 예약 마감·사전예약 기간, 지점 슬롯 및 운영시간 계산, 동시성 제어, 중복 예약 감지, 통계 산출, 전환기 운영 및 실시간 이벤트 전파에 관한 **단일 기준(Single Source of Truth)** 정책을 정의한다.

- **기준 타임존 및 타임스탬프:** 모든 예약 날짜(`reserved_date`), 슬롯 시각(`slot_time`), 마감 계산, 사전예약 일수, 통계 집계는 매장 현지 시각인 **`Asia/Seoul (KST, UTC+09:00)`** 을 기준으로 한다. DB 저장 타임스탬프는 `TIMESTAMPTZ`(UTC)를 사용하며, 예약 접수·생성 시각은 **`created_at`** 으로 단일화한다.
- **`reserved_at` 자동 동기화 트리거:** DB `BEFORE INSERT OR UPDATE` 트리거가 `(reserved_date, slot_time)`(KST 기준)으로부터 `reservations.reserved_at`(`TIMESTAMPTZ`)을 자동 계산·동기화하여 애플리케이션 계층의 일시 불일치를 원천 차단한다.
- **대상 채널:** 본 시스템은 해외(외국인) 고객 온라인 예약 전용이며, 국내 고객 예약은 캐치테이블·네이버예약으로 별도 운영한다.
- **정책 우선순위:** 다른 설계 문서와 본 정책 문서 간 해석 차이가 발생하는 경우, 본 정책 문서를 단일 기준(SSOT)으로 삼는다.

---

## 2. 예약 상태 머신 (`reservations.status`)

### 2.1 상태 정의 (5종)

별도의 방문 완료(`VISITED`) 상태를 두지 않으며, 예약 상태를 아래 **5종** 으로 정의한다.

| 상태 (`status`) | 의미 | 슬롯 점유 | 불변 조건 및 비고 |
|---|---|---|---|
| `PENDING_PAYMENT` | 9인 이상 단체 예약 생성 후 PayPal 보증금 가승인 대기 | 유효 TTL 내 점유 (`pending_expires_at > NOW()`) | `pending_expires_at IS NOT NULL` 필수 (생성 시각 + 15분) |
| `CONFIRMED` | 예약 확정 (1~8인 즉시 확정, 9인 이상 가승인 완료) | 점유 | `pending_expires_at IS NULL`. **정상 방문 시에도 `CONFIRMED` 유지** |
| `NO_SHOW` | 미방문(노쇼) 확정 | 미점유(과거 집계 대상) | 매장이 수동으로만 마킹. 9인 이상은 보증금 매입(`Capture`) 연계 가능 |
| `CANCELLED` | 고객 셀프 취소 또는 관리자 취소 | 미점유 | 확정 이후 취소된 건만 해당 (`EXPIRED`와 분리) |
| `EXPIRED` | 9인 이상 결제 대기 15분 TTL 만료 | 미점유 | 미결제 자동 만료 전용 상태. 취소율(`cancelRate`) 모수에서 제외 |

> **방문 여부(`VISITED`) 미도입 원칙 (Implicit Visited):**
> - 매장 현장의 반복적인 체크인 마킹 부담을 없애기 위해 **정상 방문한 예약은 별도 상태를 변경하지 않고 `CONFIRMED`를 유지** 한다.
> - 보증금(`AUTHORIZED`)을 보유한 예약이 정상 방문한 경우(추후 인원을 8인 이하로 축소한 예약 포함)에도 예약 상태는 `CONFIRMED`를 유지하며, 콘솔에서 `[보증금 해제(Void)]`만 실행해 활성 가승인 건 전체를 `deposit_status = 'VOIDED'`로 전환한다.
> - **노쇼가 발생한 예약만 관리자가 수동으로 `NO_SHOW` 마킹** 한다.
> - 방문 시각이 경과한(`reserved_at <= NOW()`) `CONFIRMED` 예약은 통계 산출 및 개인정보 보존 관점에서 **방문 완료로 간주(Implicit Visited)** 한다.

### 2.2 허용 / 금지 상태 전이 매트릭스

행(From)에서 열(To)로의 전이 가능 여부를 정의한다. 표에 `금지`로 명시된 모든 전이는 백엔드 도메인 계층에서 `409 CONFLICT`로 차단한다.

| From \ To | `PENDING_PAYMENT` | `CONFIRMED` | `NO_SHOW` | `CANCELLED` | `EXPIRED` |
|---|:---:|:---:|:---:|:---:|:---:|
| **`PENDING_PAYMENT`** | - | **허용** <br>(15분 내 PayPal `authorize` 성공) | 금지 | 금지<br>*(미결제 이탈은 `EXPIRED` 사용)* | **허용** <br>(15분 TTL 경과 배치 또는 만료 감지) |
| **`CONFIRMED`** | 금지 | - | **허용** <br>(관리자 수동 마킹, 방문 시각 경과 후 권장) | **허용** <br>(고객 셀프 취소 또는 관리자 취소 — 보증금 `AUTHORIZED` 보유 시 활성 `1:N` 건 전체 순회 KST D-Day 4단계 위약금: D-3 이전 `Void` / D-2 `50% Partial Capture` / D-1·당일 `100% Full Capture`, 관리자는 `VOID`/`CAPTURE_50`/`CAPTURE_100` 명시 선택) | 금지 |
| **`NO_SHOW`** | 금지 | **예외 허용 (`ADMIN` 전용)** <br>(오조작 노쇼 복구 시, 사유 필수·감사 로그 기록) | - | 금지 | 금지 |
| **`CANCELLED`** | 금지 | 금지<br>*(종료 상태 — 재예약 필요)* | 금지 | - | 금지 |
| **`EXPIRED`** | 금지 | 금지<br>*(종료 상태 — 재예약 필요)* | 금지 | 금지 | - |

### 2.3 15분 TTL 만료(`EXPIRED`) 처리 규칙

1. 9인 이상 단체 예약 생성 시 `status = 'PENDING_PAYMENT'`, `deposit_status = 'PENDING'`, `pending_expires_at = NOW() + INTERVAL '15 minutes'`로 슬롯을 임시 선점한다.
2. **즉시 슬롯 반환:** 잔여 정원 집계 쿼리는 `status = 'CONFIRMED' OR (status = 'PENDING_PAYMENT' AND pending_expires_at > NOW())` 조건을 사용하므로, 15분이 경과하는 즉시 배치 실행을 기다리지 않고 슬롯이 자동 해제된다.
3. **비동기 상태 확정:** 정리 배치(1~5분 주기)는 `status = 'PENDING_PAYMENT' AND pending_expires_at <= NOW()` 대상을 `status = 'EXPIRED'`, `deposit_status = 'EXPIRED'`로 전환한다. 동일한 정리 배치는 인원 증가 차액 추가 가승인 대기 주문(`reservation_payments`의 `payment_kind = 'INCREMENTAL' AND status = 'CREATED' AND pending_expires_at <= NOW()`)도 `EXPIRED`로 전환하며, 이때 **기존 확정 예약(원래 인원·원래 가승인)은 전혀 훼손되지 않고 그대로 유지** 된다.
4. **지연 승인 방어:** 신규 예약 또는 인원 증가 차액 추가 가승인의 TTL 경과 후 PayPal 승인 요청이나 Webhook이 도착할 경우의 자동 `Void` 처리는 [payment-and-deposit-policy.md](./payment-and-deposit-policy.md) 3.2절을 따른다.

---

## 3. 예약 마감, 사전예약 기간 및 지각/노쇼 정책

### 3.1 시간 제약 기준

| 정책 항목 | 설정 컬럼 (지점별 기본값) | 기준 값 | 적용 대상 및 상세 규칙 |
|---|---|---|---|
| **신규 예약 마감** | `branches.booking_cutoff_hours` | **6시간 전** | 현재 시각(KST) 기준 `NOW() <= reserved_at - INTERVAL '6 hours'`인 슬롯만 신규 예약 가능. 고객이 날짜/시간을 변경할 때 **새로 선택하는 대상 슬롯(`new_reserved_at`)에도 동일 적용** (`NOW() + 6 hours` 이후만 가능, **마감 우회 방지** ) |
| **고객 셀프 변경 마감** | `branches.modify_cutoff_minutes` | **30분 전** | 고객이 기존 예약을 셀프 변경(요청사항·인원 증감·일시)할 수 있는 한계는 **기존 `reserved_at` 30분 전** 까지 (`NOW() <= old_reserved_at - INTERVAL '30 minutes'`). 보증금 구간 상승 증원은 차액 추가 가승인(`1:N`)으로 셀프 가능, 인원 축소는 원래 가승인을 유지한 채 D-2 이후에도 허용. 단, 보증금(`AUTHORIZED`) 예약의 D-2 이후 **날짜 변경(연기)** 은 아래 우회 차단 규칙 적용 |
| **고객 셀프 취소 마감** | `branches.cancel_cutoff_minutes` | **1분 전** | 고객이 기존 예약을 셀프 취소할 수 있는 한계는 **기존 `reserved_at` 1분 전** 까지 (`NOW() <= old_reserved_at - INTERVAL '1 minute'`). 보증금(`AUTHORIZED`) 예약 취소 시 KST 달력 일수(`daysUntilVisit = reserved_date_kst - today_kst`) 기준 원래 총 가승인액에 4단계 위약금 정책(D-3 이전 0% `Void` / D-2 50% `Partial Capture` / D-1·당일 100% `Full Capture`) 적용 |
| **최대 사전 예약 일수** | `branches.max_advance_days` | **21일 (3주)** | 전 인원(1~79인) 통일. KST 오늘 자정 기준 `reserved_date <= today_kst + 21 days` (`CHECK 1..27`) |
| **보증금 예약 위약금 구간 날짜 연기 차단** | 정책 규칙 (`daysUntilVisit <= 2`, KST) | **D-2 00:00 KST 이후** | 보증금(`AUTHORIZED`) 보유 예약이 D-2 이후 위약금 구간에 진입하면 **고객 셀프 날짜 변경(연기)을 차단** (`409 MODIFY_RESTRICTED_PENALTY_WINDOW`). 인원 축소는 보증금 감액·자동 `Void` 없이 원래 가승인이 그대로 유지되어 우회가 불가능하므로 D-2 이후에도 변경 마감(30분 전)까지 허용되며, 동일 날짜 내 시간 변경(새 슬롯 6시간 전 충족 시)·요청사항(`notes`) 수정·인원 증가(구간 상승 시 차액 추가 가승인)도 허용. 날짜 연기는 매장 직접 문의(`wangbijib@gmail.com`) 안내 *(D-3 이전 `daysUntilVisit >= 3`에는 날짜 변경 허용)* |
| **보증금 예약 날짜 연기 추가 제한** | `MIN(reservation_payments.expires_at)` | **최빠른 홀드 만료 24시간 전** | D-3 이전(`daysUntilVisit >= 3`) 보증금(`AUTHORIZED`) 보유 예약의 방문 일시를 뒤로 변경할 경우 활성 `AUTHORIZED` 결제 건 중 가장 빠른 만료일 기준 **`new_reserved_at <= MIN(expires_at) - INTERVAL '24 hours'`** 필수 충족 (PayPal 29일 홀드 만료 방어) |
| **지각 / 노쇼 기준** | 운영 약관 기준 | **10분 지각** | 예약 시각으로부터 **10분 이상 미도착** 시 매장 현장 판단으로 `NO_SHOW` 마킹(및 보증금 원래 총 가승인액 100% `Full Capture`) 가능 |

> **마감 기준 및 우회 방지 예시 (18:00 예약 기준):**
> - **변경 마감(`17:30`까지) / 취소 마감(`17:59`까지):** 18:00 예약 고객은 **17:30(방문 30분 전)** 까지 셀프 변경이 가능하고, **17:59(방문 1분 전)** 까지 셀프 취소가 가능하다.
> - **17:30 접속 시:** 요청사항(`notes`) 수정, 인원 축소(보증금 예약도 원래 가승인을 유지한 채 변경 가능), 인원 증가(구간 상승 시 차액 추가 가승인) 등은 가능하지만(보증금 예약의 D-2 이후 날짜 연기는 `409 MODIFY_RESTRICTED_PENALTY_WINDOW`로 차단), 당일 19:00 슬롯으로 시간을 변경하는 것은 새로 선택하는 대상 슬롯의 신규 예약 마감(`6시간 전`) 규칙을 위반하므로 `409 CUTOFF_EXCEEDED`로 차단한다.
> - **17:40 접속 시:** 변경 마감(`17:30`)이 경과하여 모든 셀프 변경은 불가(`409 CUTOFF_EXCEEDED`)하지만, 취소 마감(`17:59`) 이전이므로 셀프 취소는 가능하다(보증금 예약 당일 취소 시 원래 총 가승인액 기준 위약금 100% `Full Capture` 적용).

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

### 4.1 전역 공휴일(`public_holidays`) 기능 제외 원칙

- **운영 원칙:** 요식업 특성상 법정 공휴일에도 지점별 영업 여부와 브레이크타임이 상이하며, 전 지점 일괄 휴무나 일괄 일요일 치환 규칙은 실제 운영과 맞지 않는다. 따라서 **전역 공휴일(`public_holidays`) 테이블 및 공휴일 일괄 치환 로직을 두지 않는다.**
- **대체 운영 방식:** 명절(설날·추석), 대체공휴일, 연말연시 등 특수일의 단축 영업·브레이크타임 변경·임시 휴무는 **지점별 날짜 지정 오버라이드(`slot_overrides`)** 를 통해 지점 단위로 개별 관리한다.

### 4.2 유효 정원(`effective_capacity`) 산출 우선순위

특정 `(branch_id, reserved_date, slot_time)`의 유효 정원과 슬롯 상태는 아래 **5단계 우선순위** 로 결정한다. 상위 단계에서 차단되면 하위 단계를 평가하지 않는다.

| 우선순위 | 평가 대상 | 규칙 및 결과 | 고객 화면 상태 (`slots[].status`) |
|---:|---|---|---|
| **1순위** | `branches.booking_mode` | `'WALK_IN_ONLY'` 또는 `'HIDDEN'`이면 해당 지점 온라인 예약 불가 (`effective_capacity = 0`). `'ONLINE'`인 경우에만 하위 단계 평가 | `WALK_IN_ONLY` → `CLOSED` (지점 카드 워크인 전용)<br>`HIDDEN` → 지점 및 슬롯 완전 미노출 |
| **2순위** | `slot_masters` | 자연 PK `slot_time TIME` (UUID 대리키 없음). 해당 `slot_time`이 마스터에 없거나 `enabled = false`이면 전역 비활성 (`0`) | 미노출 |
| **3순위** | `branch_operating_hours` | `reserved_date`의 KST 요일(`day_of_week`: `0=일 ~ 6=토`) 행 평가:<br>- `is_closed = true`: 정기 휴무 (`0`)<br>- `slot_time < open_time OR slot_time > close_time`: 영업시간 외 (`0`)<br>- `break_start_time <= slot_time < break_end_time`: 브레이크타임 (`0`) | 정기 휴무·영업시간 외 → 미노출<br>브레이크타임 → `BREAK_TIME` (다국어 라벨은 프론트엔드 i18n 렌더링) |
| **4순위** | `slot_overrides` | 복합 PK `(branch_id, override_date, slot_time)`, `capacity >= 0` (`enabled` 플래그 없음).<br>- 일치 행이 **존재하면** 활성 오버라이드로 간주해 `slot_overrides.capacity`를 최우선 반환.<br>- 임시 마감은 `capacity = 0`으로 저장.<br>- **행 삭제 (`DELETE` / 요청 `capacity: null`) 시 즉시 5순위(`slot_defaults`)로 복귀** | `capacity = 0` → `CLOSED`<br>`capacity > 0` → 잔여 팀 수에 따라 `AVAILABLE` / `FULL` |
| **5순위** | `slot_defaults` | 복합 PK `(branch_id, slot_time)`, `capacity >= 0` (`enabled` 플래그 없음).<br>- 일치 행이 존재하면 `slot_defaults.capacity` 반환 (`capacity = 0`은 명시적 상시 마감).<br>- 해당 행이 없을 때만 `slot_masters.default_capacity`(기본 `3`)로 폴백 | `0` → `CLOSED`<br>`> 0` → `AVAILABLE` / `FULL` |

- **마감 시간 반영:** 위 5단계 결과 `effective_capacity > 0`이더라도 신규 예약 마감(`NOW() > reserved_at - booking_cutoff_hours`)이 경과했거나 `reserved_date > today_kst + max_advance_days`이면 고객 예약 불가(`CLOSED`)로 표시한다.
- **다중 날짜 일괄 오버라이드 및 자동 정리 최적화:** `PATCH /admin/slots/overrides`는 `dates[]` 배열을 지원하여 명절 연휴 등 복수 날짜의 슬롯 정원을 일괄 적용한다. 요청에서 `capacity: null`이 전달되거나 요청된 `capacity`가 해당 지점의 `slot_defaults.capacity`와 동일하면 `slot_overrides` 행을 자동 삭제(`DELETE`)하여 기본 설정으로 복귀시킨다.

### 4.3 요일 영업시간 · 기본 슬롯 · 날짜 지정 오버라이드 운영 의미 구분

| 구분 | 테이블 | 운영 의미 및 UI 표현 |
|---|---|---|
| **요일 영업시간** | `branch_operating_hours` | 지점별 요일(`0=일 ~ 6=토`) 정기 휴무(`is_closed`), 영업시간(`open_time`~`close_time`), 브레이크타임(`break_start_time`~`break_end_time`) 설정 |
| **기본 슬롯** | `slot_defaults` | 지점의 **상시(매일 반복) 기본 수용 팀 수** (`(branch_id, slot_time)`, `capacity >= 0`, `0` = 상시 마감). 지점 운영 정책 자체가 바뀔 때만 수정 |
| **날짜 지정 오버라이드** | `slot_overrides` | 특정 날짜 또는 복수 날짜(`dates[]`, 명절 휴무·단체 대관 마감·성수기 임시 증원 등)에만 적용되는 **일회성 예외 정원** (`(branch_id, override_date, slot_time)`, `capacity = 0` = 임시 마감). `capacity: null`로 행 삭제 시 기본 슬롯 값으로 자동 복귀 |

### 4.4 기존 확정 예약 존재 시 정원 축소·임시 마감 처리 원칙

1. **자동 취소 금지:** 이미 `CONFIRMED` 또는 유효 `PENDING_PAYMENT` 예약이 존재하는 슬롯의 정원을 축소하거나 `0`(임시 마감)으로 변경하더라도 **기존 예약은 절대 자동 취소하지 않는다.**
2. **신규 접수만 차단:** 잔여 정원은 `MAX(0, effective_capacity - active_count)`로 계산한다. `active_count > effective_capacity` 상태(초과 점유)가 되더라도 추가 예약만 `FULL`/`CLOSED`로 차단된다.
3. **콘솔 경고 및 수동 후속 조치:** 정원 축소·임시 마감 저장 시 기존 활성 예약이 존재하면 콘솔에 영향 건수 경고를 표시한다. 실제 매장 휴무로 고객 취소가 불가피한 경우, 직원이 해당 예약 목록에서 고객에게 안내 후 개별 취소(매장 귀책 예외이므로 D-2~당일이어도 9인+ 보증금 `VOID` 위약금 면제 선택 가능, 사유 필수) 또는 대체 지점 안내 템플릿 메일을 발송한다.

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
- **지점·일시 변경 시 데드락 방지:** 기존 슬롯 키(`old_key`)와 변경 슬롯 키(`new_key`)가 서로 다른 경우, **단일 트랜잭션 내에서 두 키를 문자열 오름차순(사전순)으로 정렬하여 순차적으로 `pg_advisory_xact_lock` 2개를 획득** 한다. 이를 통해 `A→B`와 `B→A` 동시 변경 시 발생할 수 있는 데드락을 원천 방지하며, 신규 슬롯 마감 시 롤백되어 기존 슬롯 점유가 안전하게 유지된다.

### 5.2 낙관적 락 (`reservations.version`)

관리자와 고객(또는 복수 관리자)이 동일 예약을 동시에 수정하여 나중 요청이 앞선 변경을 덮어쓰는 Lost Update를 방지하기 위해 `reservations.version` (`INTEGER NOT NULL DEFAULT 1`) 컬럼을 사용한다.

- 모든 수정·상태 변경 API(`PATCH /public/manage/:token`, `PATCH /admin/reservations/:id`, `PATCH /admin/reservations/:id/status`)는 클라이언트가 마지막으로 조회한 `version` 값을 함께 전송한다.
- 백엔드는 `UPDATE reservations SET ..., version = version + 1 WHERE id = $1 AND version = $2`를 실행하며, 갱신 행이 `0`이면 **`409 CONFLICT` (`VERSION_CONFLICT`)** 를 반환한다. 클라이언트는 최신 예약 상세를 재조회한 뒤 재시도한다.

### 5.3 고객 셀프 변경 vs 관리자 수정 허용 범위

| 항목 | 고객 셀프 변경 (`PATCH /public/manage/:token`) | 관리자 수정 (`PATCH /admin/reservations/:id`) |
|---|---|---|
| **허용 예약 상태** | `CONFIRMED`만 가능 | `CONFIRMED` (필요 시 `NO_SHOW` → `CONFIRMED`는 `ADMIN` 예외 복구만) |
| **마감 시간 제약** | 기존 방문 30분 전까지 + 새 일시는 6시간 전 이후 & 21일 이내 *(셀프 취소는 기존 방문 1분 전까지)* | **마감 경과 후에도 예외 수정 가능** (현장 대응 목적) |
| **지점 변경** | 불가 (취소 후 재예약) | 가능 (변경 전·후 지점 모두 권한 보유 시, 2-락 획득 검증) |
| **방문 일시 변경** | D-3 이전(`daysUntilVisit >= 3`) 일시 변경 가능(보증금 `AUTHORIZED` 예약 연기 시 `new_reserved_at <= MIN(expires_at) - 24h`). **D-2 이후(`daysUntilVisit <= 2`) 보증금(`AUTHORIZED`) 보유 예약은 날짜 변경(연기)만 차단(`409 MODIFY_RESTRICTED_PENALTY_WINDOW`)**, 동일 날짜 내 시간 변경(6시간 전 충족)은 허용 | 가능 (단, `AUTHORIZED` 보유 건은 `MIN(expires_at) - 24h` 경고/검증 동일 적용) |
| **인원(`pax`) 변경** | 지점 `max_pax` 및 79인 이내, 변경 마감(30분 전)까지 허용.<br>- **구간 상승(8인 이하→9인+ 및 9인+→상위 구간):** `/r/:token`에서 **차액(`calcDeposit(newPax) - totalAuthorizedAmountUsd`)만 추가 PayPal 가승인(`1:N`)** 하여 셀프 증원 가능(승인 전 기존 예약 유지, 이탈·15분 TTL 초과 시 기존 예약 원형 유지).<br>- **인원 축소(9인+ 구간 내 축소 및 9인+→8인 이하 축소 모두):** **보증금 감액·자동 `Void` 없이 원래 가승인 총액 그대로 유지** 하므로 D-2 이후에도 변경 마감(30분 전)까지 허용 | 지점 `max_pax` 및 79인 이내. 인원 축소 시 원래 가승인 유지. 보증금 구간 상승 시 고객 관리 링크(`/r/:token`)에서 셀프 차액 추가 가승인 안내 |
| **고객 정보 (성명·전화·이메일)** | 불가 | 성명·전화 수정 가능. 이메일 교정은 전용 `correct-and-resend` API 권장(토큰 회전 연계) |
| **고객 요청사항 (`notes`)** | 수정 가능 | **읽기 전용 (수정 불가)** — 고객 원문 보존 원칙 |
| **직원 메모 (`internal_notes` / `private_notes`)** | 비노출 / 불가 | 수정 가능 (`ADMIN`/`MANAGER`, `VIEWER`는 읽기 전용) |
| **정원 초과 (오버부킹)** | 원천 차단 (`409 SLOT_FULL`) | 기본 차단 (`409 SLOT_FULL`). 현장 예외 필요 시 **`allowOverbooking: true` 명시 플래그 + 사유 기록** 시에만 허용(감사 로그 필수) |

### 5.4 개인별 읽음 상태 관리 (`reservation_reads`)

- 예약의 읽음 여부는 사용자별 개인 테이블 **`reservation_reads(user_id, reservation_id, read_at)`** 로 독립 관리한다.
- 특정 관리자가 예약 상세를 열람해 읽음 처리(`POST /admin/reservations/:id/read`)하더라도 다른 관리자의 안 읽음(신규 확인 대기) 표시에는 영향을 주지 않으며, **`VIEWER` 역시 할당 지점 예약에 대해 본인 시점의 개인 읽음 처리를 수행할 수 있다.**

### 5.5 실시간 콘솔 이벤트 전파 (SSE)

- 예약 생성·변경·취소·상태 변경, 슬롯 기본/오버라이드 변경, 중복 예약 그룹 생성·해제·멤버 제외 등 주요 도메인 변경이 DB 트랜잭션에 커밋되면, 백엔드는 관리자 콘솔의 SSE 스트림(`GET /api/v1/admin/events`) 구독자 중 해당 지점 접근 권한(`branchIds`)을 보유한 활성 세션에 실시간 이벤트를 즉시 발행한다.

---

## 6. 중복 예약 감지 정책

### 6.1 자동 감지 대상 및 매칭 조건

- **감지 대상:** 오늘(KST) 이후 방문 예정(`reserved_date >= today_kst`)인 `CONFIRMED` 또는 `PENDING_PAYMENT` 예약 중 `duplicate_excluded = false`이며, 이미 `CLEARED` 처리된 그룹에 속하지 않은 예약.
- **실행 시점 (이벤트 드리븐 즉시 감지):** 별도의 주기적 배치(10분 배치 등)를 두지 않고, 신규 예약 생성·확정 또는 고객 연락처·이메일·성명·방문일 수정 이벤트 발생 직후 즉시 평가한다.
- **매칭 조건 (OR 조건 — 3가지 중 1개 이상 일치 시 동일 중복 그룹 편입):**
  1. **이메일 일치 (전체 미래 예약 대상):** `LOWER(TRIM(guest_email))` 일치, 또는 [notification-and-template-policy.md](./notification-and-template-policy.md) 5.1절의 **15개 주요 도메인 Damerau-Levenshtein 오타 정규화** 결과가 일치하는 경우.
  2. **전화번호 일치 (전체 미래 예약 대상):** 숫자 이외 문자를 모두 제거(`[^\d]`)한 `guest_phone`이 일치하고 **숫자 길이가 8자리 이상** 인 경우.
  3. **성명 단독 일치 (`±2일` 범위 제한):** `LOWER(TRIM(guest_name))`이 일치하고 **정규화 길이가 2자 이상** 이며, 두 예약의 방문일 차이가 **2일 이내 (`ABS(reserved_date_a - reserved_date_b) <= 2`)** 인 경우에만 매칭한다. (동명이인 장기간 오탐 방지; 이메일·전화번호 일치는 방문일 차이와 무관하게 모든 미래 예약 대상으로 매칭)

### 6.2 그룹 생명주기 및 정리 규칙

| 동작 | 처리 규칙 |
|---|---|
| **그룹 생성 (`AUTO` / `MANUAL`)** | 자동 감지 시 `group_type = 'AUTO'`, 관리자 수동 묶음 시 `group_type = 'MANUAL'`, 자동 증가 일련번호 **`group_no`** (화면 표기 예: `DUP-1042`) 부여, 초기 상태 `ACTIVE` |
| **중복 아님 해제 (`CLEARED`)** | 관리자가 `POST /admin/duplicates/:groupId/clear` 실행 시 `status = 'CLEARED'` 전환. 해당 그룹 멤버 조합은 향후 자동 재감지 대상에서 제외 |
| **개별 예약 제외 (`duplicate_excluded`)** | `DELETE /admin/duplicates/:groupId/members/:reservationId` 실행 시 멤버에서 제거하고 해당 예약에 `reservations.duplicate_excluded = true`를 설정해 향후 자동 묶임 영구 방지 |
| **고아 그룹 자동 정리** | 소속 예약이 `CANCELLED` 또는 `EXPIRED`로 전환되거나 멤버 제외가 발생하면 `duplicate_group_members`에서 즉시 제거한다. **잔여 멤버가 1건 이하가 된 `duplicate_groups`는 고아 데이터 방지를 위해 자동 삭제** 한다. |
| **교차 지점 중복 그룹** | 서로 다른 지점에 걸친 중복 그룹은 접근 권한 경계([security-rbac-and-privacy-policy.md](./security-rbac-and-privacy-policy.md) 2.4절)에 따라 노출·처리한다. |
| **실시간 알림 전파** | 중복 그룹 생성·해제·멤버 변경 시 해당 지점 권한을 가진 콘솔 SSE 구독자에게 즉시 이벤트를 전파한다. |

---

## 7. 예약 통계 산출 공식 (`/admin/analytics/overview`)

### 7.1 공통 집계 기준

- **기준 시각 및 일자:** `Asia/Seoul (KST)` 기준 `reservations.reserved_date`로 기간 필터링한다.
- **조회 기간 상한:** 최대 **366일** (`dateTo - dateFrom <= 365일`, 윤년 1년 허용). 초과 요청 시 `400 VALIDATION_ERROR`를 반환한다.
- **분모 0 처리:** 모든 비율 지표(`bookingRate`, `noShowRate`, `cancelRate`, `share`)는 분모가 `0`일 때 `0`이 아닌 **`null`** 을 반환한다. (프론트엔드는 `-` 또는 `N/A`로 표시)
- **권한 스코프:** `MANAGER`/`VIEWER`는 본인에게 할당된 지점 범위로만 집계된다.

### 7.2 핵심 지표 공식

| 지표 | 산출 공식 | 포함 / 제외 기준 |
|---|---|---|
| **예약율 (`bookingRate`)** | `(CONFIRMED + NO_SHOW) / totalSlotCapacity` | - 분자: 기간 내 `CONFIRMED` + `NO_SHOW` 팀 수<br>- `EXPIRED`, `PENDING_PAYMENT`, `CANCELLED` 분자 제외<br>- 분모: 기간 내 각 지점·일자·슬롯의 유효 정원(`effective_capacity`) 총합 (`branch_operating_hours` 정기 휴무·영업시간 외·브레이크타임 및 `slot_overrides` 반영) |
| **노쇼율 (`noShowRate`)** | `NO_SHOW / (도래한 CONFIRMED + NO_SHOW)` | - **도래 기준:** `reserved_at <= NOW()`인 비취소 예약만 분모에 포함 (Implicit Visited + `NO_SHOW`)<br>- 아직 방문 시각이 도래하지 않은 미래 `CONFIRMED` 예약은 분모에서 제외해 노쇼율 과소 추정 방지 |
| **취소율 (`cancelRate`)** | `CANCELLED / (CONFIRMED + NO_SHOW + CANCELLED)` | - **`EXPIRED` 및 `PENDING_PAYMENT` 완전 제외** (결제 미완료 이탈을 고객 취소로 혼동하지 않음) |
| **국가별 분포 (`byCountry`)** | `COUNT(*)` 및 `SUM(pax)` by `guest_country_code` | - `libphonenumber-js` 파싱 결과(`ISO 3166-1 alpha-2`). `+1` 등 공통 국가번호는 지역번호로 구분하며, 식별 불가·비정상 번호는 기본 국가 추정 없이 **`UNKNOWN`** 으로 집계 |

---

## 8. 전환기 및 이관 데이터 정책

신규 시스템 전환(Cutover) 시 기존 Google Sheets + GAS 어드민 운영과 신규 PostgreSQL 이관 데이터의 경계를 아래와 같이 정의한다.

1. **전환기 병행 운영 원칙:** 컷오버 이전 기존 Elfsight/GAS 경로로 유입된 미래 예약(및 기존 Squarespace 선결제 건)은 **기존 GAS 어드민에서 방문 완료·환불까지 끝까지 관리** 한다.
2. **과거 이관 데이터 자연 구분 원칙:** 기존 Google Sheets에서 PostgreSQL로 1회 이관한 과거 예약 레코드는 별도의 읽기 전용 플래그나 특수 차단 분기 없이 **방문일(`reserved_date`) 기준으로 자연스럽게 과거 이력으로 구분** 된다.
3. **열람·통계·비식별화 일괄 적용:** 이관된 과거 예약 레코드는 관리자 콘솔 과거 이력 검색·열람 및 기간 통계 조회에 포함되며, 개인정보보호법 준수를 위한 **1년 경과 자동 비식별화 배치** 는 일반 예약과 동일하게 적용한다.
