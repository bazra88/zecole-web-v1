# 한국 가격 조회를 서울 지역 Supabase 함수로 옮기기

Meta 스토어는 접속한 IP의 국가로 통화를 정한다. 그래서 원화 가격은 한국 IP에서 조회해야 한다.
지금까지 가비아 서버(`scripts/import-api-server.mjs`)가 맡던 이 조회를 Supabase Edge Function
`kr-meta-snapshot`(서울, `ap-northeast-2`)으로 옮긴다.

## 흐름

1. 방문 갱신(`lib/game-visit-refresh.js`)과 관리자 게임 등록(`app/admin/actions.js`)이 서울 함수를 먼저 부른다.
2. 실패하거나, 상품 데이터가 없거나, 원화가 아니면 가비아로 **한 번만** 다시 시도한다.
3. Meta가 서울 함수를 403·429로 막으면 1시간 동안 가비아만 쓴다.
4. 둘 다 실패하면 기존 일시중지 규칙(1분 → 5분 → 1시간, 차단은 1시간)을 따른다.

조회 횟수 제한, 예약(claim), 동시 요청 1개 규칙은 그대로다. 예비 경로로 넘어간 경우에만 예약 하나에
Meta 요청이 두 번(서로 다른 IP) 나갈 수 있다.

## 함수 인증

- 사이트 서버의 기존 Supabase 비밀 키를 `apikey`로 보낸다. 새 비밀 값은 없다.
- 함수는 그 키로 비공개 테이블을 읽어 본다. 공개 키는 여기서 막혀 401을 받는다.
- 게이트웨이의 JWT 검사는 새 형식 비밀 키와 맞지 않아 끄고, 위 확인을 함수 안에서 한다.
- 방문 갱신은 DB의 진행 중인 예약과 일치해야 하고, 조회 주소는 Meta 숫자 ID로만 만든다.

배포 원본은 `supabase/functions/kr-meta-snapshot/index.ts`다. 고치면 함수도 따로 배포해야 한다
(`verify_jwt: false`). Vercel 배포로는 반영되지 않는다.

## 전환 기간 확인

```sql
select source, count(*), count(*) filter (where success) as ok
from meta_fetch_attempts
where region = 'KRW' and started_at > now() - interval '7 days'
group by source;
```

- `supabase_seoul`: 서울 함수로 처리
- `gabia_backup`: 서울 함수가 실패했거나 쉬는 중이라 가비아로 처리
- `gabia_after_block`: Meta가 서울 함수를 막아 가비아로 처리

## 가비아 해지 순서

1. 1~2주 동안 `supabase_seoul` 비율이 충분히 높고 `gabia_after_block`이 없는지 본다.
2. 관리자 페이지에서 게임 등록이 서울 함수로 되는지 확인한다.
3. 서버의 설정과 파일을 백업한다. 문서에 없는 작업(crontab 등)이 도는지도 본다.
4. Vercel에서 `IMPORT_API_URL`만 지우고 다시 배포한다. `IMPORT_API_SECRET`은 관리용 API
   (`refresh-region-locked` 등)의 인증에도 쓰이므로 지우지 않는다.
5. 며칠 더 정상이면 서버·디스크·공인 IP를 모두 삭제한다. 중지나 종료만 하면 요금이 계속 나온다.

## 되돌리기

이 변경의 PR을 되돌리면 바로 가비아만 쓰는 방식으로 돌아간다. `source` 칸은 남아 있어도 문제없다.
