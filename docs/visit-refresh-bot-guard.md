# Visit-refresh bot guard

Visitor-triggered Meta fetches (`/api/games/visit`, `/api/media/trailer`) share the
`reserve_meta_fetch` budget (per region: 15s interval, one in-flight request,
20/hour, 100/day; adaptive failure pauses and media priority are described in
`shared-media-refresh.md`). After the
9/23 incident (1,883 detail pages in one day, 1,389 failed refreshes), crawlers kept
consuming it: 9/24–9/27 saw 110–160 distinct games refreshed per day and the KRW
budget hit exactly 100 every day. The visited games matched the whole catalog's
long-tail distribution (median 5 reviews, 59.5% with ≤10 reviews, 3.9% with 1000+),
not the popular or on-sale games people actually open.

Three layers keep crawlers from spending the budget. Humans see no change.

1. `app/robots.js` disallows `/api/` and `/admin`. Search-engine renderers respect
   this for sub-requests, so they index detail pages without calling the refresh API.
2. `components/GameVisitRefresh.js` skips the request and the loading overlay when
   `navigator.webdriver` is true or the user agent is a bot.
3. Both routes return before reserving budget for bot or missing user agents
   (`/api/games/visit` → `{skipped:'bot'}`, `/api/media/trailer` → 403).

Detection lives only in `lib/bot-detect.mjs`; `scripts/test-bot-detect.mjs` covers
major crawlers plus Korean in-app browsers (KakaoTalk, Naver, Instagram) and the
Quest browser, which must stay human. Any new endpoint that fetches Meta on behalf
of a visitor must use the same guard before `reserve_meta_fetch`.

Stealth scrapers that spoof a normal Chrome user agent and hide automation are not
caught. To judge the effect, compare against the baseline above: distinct games per
day in `game_visit_refresh.attempted_at`, and daily rows per region in
`meta_fetch_attempts` (KRW should stop hitting 100/day). The Vercel dashboard
Firewall → Traffic view shows remaining bot traffic by name; the REST API does not
expose it.

## 한국 접속만 갱신 (2026-12-13)

일반 크롬으로 위장한 해외 프록시 접속이 원화 한도를 다시 채웠다(12/11 86회, 12/12 100회).
12/12 하루에 갱신이 걸린 게임 131개 중 108개는 해외 접속만 있었고, 해외 요청 140건이
IP 125개에서 왔다. 지문이 국내 일반 크롬과 같아 지문으로 막으면 한국 이용자도 막힌다.

- `/api/games/visit` POST와 `/api/media/trailer`는 `x-vercel-ip-country`가 `KR`이 아니면
  예약(claim) 전에 끝난다. 판단은 `lib/visit-country.mjs` 한 곳에만 있다.
- 해외 접속도 페이지와 저장된 가격·영상은 그대로 본다. 만료된 영상 주소만 새로 받지 않는다.
- 국가 값이 없으면(로컬 개발) 막지 않는다.
- 해외 접속은 `visit_refresh_decisions`에도 남지 않는다. 효과는 `meta_fetch_attempts`의
  하루 원화 건수로 본다(늘기 전에는 하루 20~45건).
- 되돌리려면 두 라우트의 `isOverseasRequest` 조건만 지운다.
- 확인: `node scripts/test-visit-country.mjs`
