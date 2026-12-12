import { snapshotFailure, metaWasBlocked } from './meta-fetch-result.mjs';

// 한국 가격용 Meta 페이지 조회. 서울 지역 Supabase 함수(kr-meta-snapshot)를 먼저 쓰고, 실패하면
// 가비아 중계 서버로 한 번만 다시 시도한다(2026-12 전환 기간). 가비아를 해지할 때는 IMPORT_API_URL을
// 지우면 된다. 그러면 예비 경로 없이 기존 실패·일시중지 규칙을 그대로 따른다.
export const KR_REGION = 'ap-northeast-2';
export const SOURCE = { seoul:'supabase_seoul', backup:'gabia_backup', afterBlock:'gabia_after_block' };

// body: 방문 갱신은 {game_id, attempted_at}, 관리자 등록은 {meta_id}.
export async function fetchSeoulHtml(body, {supabaseUrl,secretKey,timeoutMs=35000}) {
  if (!supabaseUrl || !secretKey) throw new Error('kr_endpoint_unconfigured');
  const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/kr-meta-snapshot`, {
    method:'POST', cache:'no-store',
    headers:{'Content-Type':'application/json',apikey:secretKey,'x-region':KR_REGION},
    body:JSON.stringify(body), signal:AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(await snapshotFailure(response,'KRW'));
  const {html} = await response.json();
  if (!html) throw new Error('kr_snapshot_empty');
  return html;
}

async function fetchGabiaHtml(body, {url,secret}) {
  const response = await fetch(`${url.replace(/\/+$/, '')}/visit-snapshot`, {
    method:'POST', cache:'no-store',
    headers:{'Content-Type':'application/json',Authorization:`Bearer ${secret}`},
    body:JSON.stringify(body), signal:AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(await snapshotFailure(response,'KRW'));
  return (await response.json()).html;
}

// 최근 1시간 안에 서울 경로가 Meta에 막혔는지. 보조 확인이라 실패하면 막히지 않은 것으로 본다.
export async function seoulRecentlyBlocked(rest, now=Date.now()) {
  const since = new Date(now-3600000).toISOString();
  const rows = await rest(`meta_fetch_attempts?region=eq.KRW&source=eq.${SOURCE.afterBlock}&started_at=gt.${since}&select=id&limit=1`).catch(()=>[]);
  return Boolean(rows?.length);
}

// isUsable: 상품 데이터가 없거나 원화가 아닌 응답을 걸러 예비 경로로 넘긴다. 예비 경로가 없으면
// 거르지 않는다(통화가 달라도 호출한 쪽이 가격만 빼고 미디어는 갱신한다).
// skipSeoul: 최근에 막힌 서울 경로를 다시 두드리지 않는다.
// 실패하면 error.snapshotSource에 마지막으로 쓴 경로를 남긴다.
const tagged = (error, source) => Object.assign(error,{snapshotSource:source});
export async function fetchKrVisitHtml(body, {seoul,gabia,isUsable=()=>true,skipSeoul=false}) {
  const hasBackup = Boolean(gabia?.url && gabia?.secret);
  // 건너뛴 조회는 "차단 뒤"로 적지 않는다. 적으면 방문이 이어지는 동안 쉬는 시간이 끝나지 않는다.
  let source = SOURCE.backup, blockError = null;
  if (!skipSeoul || !hasBackup) {
    try {
      const html = await fetchSeoulHtml(body,seoul);
      if (hasBackup && !isUsable(html)) throw new Error('kr_snapshot_unusable');
      return {html,source:SOURCE.seoul};
    } catch (error) {
      if (!hasBackup) throw tagged(error,SOURCE.seoul);
      if (metaWasBlocked(error)) { source = SOURCE.afterBlock; blockError = error; }
      console.warn('[kr-snapshot] 서울 함수 실패, 가비아로 재시도:',error.message);
    }
  }
  try { return {html:await fetchGabiaHtml(body,gabia),source}; }
  // 서울이 막힌 뒤 가비아까지 실패하면 차단 오류를 전달해야 1시간 일시중지가 걸린다.
  catch (error) { throw tagged(blockError || error,source); }
}
