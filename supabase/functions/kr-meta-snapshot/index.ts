// 한국(서울) IP로 Meta 스토어 게임 페이지를 한 번 조회해 HTML을 돌려준다. 가비아 중계 서버 대체용.
//
// - Meta는 요청 IP의 국가로 통화를 정하므로 반드시 서울 지역(ap-northeast-2)에서 실행해야 한다.
//   호출할 때 x-region 헤더로 지정하고, 다른 지역에서 뜨면 Meta에 접속하지 않고 거절한다.
// - 인증: 호출자가 보낸 apikey로 비공개 테이블(game_visit_refresh)을 읽어 본다. 공개 키는 여기서
//   401/403으로 막히므로 사이트 서버의 비밀 키만 통과한다. 별도 비밀 값을 만들거나 저장하지 않는다.
// - 방문 갱신은 DB의 진행 중인 예약(claim)과 맞을 때만 조회한다(중복·재사용 방지).
// - DB에 쓰지 않는다. 주소는 Meta 숫자 ID로만 만들어 다른 사이트를 조회할 수 없다.
const REGION = "ap-northeast-2";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function reply(body: unknown, status = 200, gzip = false) {
  const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  const text = JSON.stringify(body);
  if (!gzip) return new Response(text, { status, headers });
  // 게임 페이지는 약 1.2MB라 압축해 보낸다(약 0.18MB).
  const packed = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  return new Response(packed, { status, headers: { ...headers, "Content-Encoding": "gzip" } });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return reply({ error: "not_found" }, 404);
  const key = req.headers.get("apikey") || "";
  const base = Deno.env.get("SUPABASE_URL");
  if (!key || !base) return reply({ error: "unauthorized" }, 401);
  const read = (path: string) => fetch(`${base}/rest/v1/${path}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000),
  });

  const { game_id, attempted_at, meta_id } = await req.json().catch(() => ({}));
  let metaId: string | undefined;
  try {
    if (game_id !== undefined) {
      if (!UUID.test(game_id) || !Number.isFinite(Date.parse(attempted_at))) return reply({ error: "invalid_visit" }, 400);
      const claimResponse = await read(`game_visit_refresh?game_id=eq.${game_id}&select=attempted_at,completed_at`);
      if (!claimResponse.ok) return reply({ error: "unauthorized" }, 401);
      const [claim] = await claimResponse.json();
      if (!claim || claim.completed_at || Date.parse(claim.attempted_at) !== Date.parse(attempted_at)
        || Date.now() - Date.parse(attempted_at) > 120_000) return reply({ error: "invalid_claim" }, 409);
      const gameResponse = await read(`games?id=eq.${game_id}&active=eq.true&admin_hidden=eq.false&select=meta_product_id`);
      const [game] = gameResponse.ok ? await gameResponse.json() : [];
      metaId = String(game?.meta_product_id || "").match(/(\d{6,})\/?$/)?.[1];
    } else {
      const guard = await read("game_visit_refresh?select=game_id&limit=1");
      if (!guard.ok) return reply({ error: "unauthorized" }, 401);
      metaId = String(meta_id || "").match(/^\d{6,20}$/)?.[0];
    }
  } catch {
    return reply({ error: "database_unavailable" }, 503);
  }
  if (!metaId) return reply({ error: "missing_meta_id" }, 400);
  if (Deno.env.get("SB_REGION") !== REGION) return reply({ error: "wrong_region" }, 503);

  const started = Date.now();
  try {
    const response = await fetch(`https://www.meta.com/ko-kr/experiences/${metaId}/`, {
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
      headers: { Accept: "text/html", "Accept-Language": "ko-KR,ko;q=0.9", "User-Agent": "Mozilla/5.0 ZECOLEVisitKR/1.0" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      console.warn(`Meta 응답 ${response.status} (${metaId}, ${Date.now() - started}ms)`);
      return reply({ error: `meta_${response.status}` }, 502);
    }
    return await reply({ html: await response.text() }, 200, true);
  } catch (error) {
    console.warn(`Meta 조회 실패 (${metaId}, ${Date.now() - started}ms): ${error}`);
    return reply({ error: "meta_unreachable" }, 504);
  }
});
