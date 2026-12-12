// 한국 가격 조회 경로(서울 함수 → 가비아 예비) 모의 검사. 네트워크·DB를 쓰지 않는다.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fetchKrVisitHtml, fetchSeoulHtml, seoulRecentlyBlocked, SOURCE } from '../lib/kr-snapshot.mjs';
import { metaWasBlocked } from '../lib/meta-fetch-result.mjs';
import { relayApp, parseKrw } from '../lib/meta-collect.mjs';
import { visitCurrency, metaProductUrl } from '../lib/game-visit-policy.mjs';

const calls=[]; let seoulReply, gabiaReply;
const realFetch=globalThis.fetch, realWarn=console.warn, realError=console.error;
console.warn=()=>{}; console.error=()=>{};
globalThis.fetch=async(url,options)=>{
  const seoul=String(url).includes('/functions/v1/');
  calls.push({to:seoul?'seoul':'gabia',url:String(url),headers:options.headers,body:JSON.parse(options.body)});
  const reply=seoul?seoulReply:gabiaReply;
  if(reply instanceof Error) throw reply;
  return Response.json(reply.body,{status:reply.status||200});
};
const seoul={supabaseUrl:'https://db.test/',secretKey:'secret'}, gabia={url:'http://kr.test:4001/',secret:'bearer'};
const body={game_id:'g',attempted_at:'2026-12-12T00:00:00Z'};
const run=(options={})=>{calls.length=0;return fetchKrVisitHtml(body,{seoul,gabia,...options});};
const route=()=>calls.map(c=>c.to).join('>');
try {
  // 정상: 서울만 한 번 조회하고 지역·인증을 지정
  seoulReply={body:{html:'S'}}; gabiaReply={body:{html:'G'}};
  assert.deepEqual(await run(),{html:'S',source:SOURCE.seoul});
  assert.equal(route(),'seoul');
  assert.equal(calls[0].url,'https://db.test/functions/v1/kr-meta-snapshot');
  assert.equal(calls[0].headers['x-region'],'ap-northeast-2');
  assert.equal(calls[0].headers.apikey,'secret');
  assert.deepEqual(calls[0].body,body);

  // 서울 장애·시간 초과·쓸 수 없는 응답: 가비아로 한 번만
  for (const reply of [{status:503,body:{error:'wrong_region'}},new Error('timeout'),{body:{}}]) {
    seoulReply=reply;
    assert.deepEqual(await run(),{html:'G',source:SOURCE.backup}); assert.equal(route(),'seoul>gabia');
  }
  seoulReply={body:{html:'S'}};
  assert.equal((await run({isUsable:html=>html==='G'})).source,SOURCE.backup);

  // Meta가 막으면 그 사실을 남기고, 쉬는 동안의 조회는 "차단 뒤"로 적지 않음(쉬는 시간이 늘어나지 않게)
  for (const status of [403,429]) {
    seoulReply={status:502,body:{error:`meta_${status}`}};
    assert.equal((await run()).source,SOURCE.afterBlock);
  }
  assert.deepEqual(await run({skipSeoul:true}),{html:'G',source:SOURCE.backup}); assert.equal(route(),'gabia');

  // 둘 다 실패: 마지막 경로의 오류를 그대로 전달
  gabiaReply={status:400,body:{error:'meta_429'}};
  await assert.rejects(run(),error=>metaWasBlocked(error)&&error.snapshotSource===SOURCE.afterBlock);

  // 서울이 막힌 뒤 가비아가 다른 이유로 실패해도 차단으로 전달(1시간 일시중지 유지)
  for (const reply of [new Error('timeout'),{status:500,body:{}}]) {
    seoulReply={status:502,body:{error:'meta_429'}}; gabiaReply=reply;
    await assert.rejects(run(),error=>metaWasBlocked(error)&&error.snapshotSource===SOURCE.afterBlock);
  }
  // 서울이 일반 장애였다면 차단으로 부풀리지 않음
  seoulReply=new Error('timeout'); gabiaReply={status:500,body:{}};
  await assert.rejects(run(),error=>!metaWasBlocked(error)&&error.snapshotSource===SOURCE.backup);

  // 가비아 해지 뒤: 예비 경로 없이 실패하고, 쉬기 표시가 있어도 서울을 씀(전체 일시중지 규칙이 대신 보호)
  seoulReply={status:502,body:{error:'meta_403'}};
  await assert.rejects(run({gabia:{}}),error=>metaWasBlocked(error)&&error.snapshotSource===SOURCE.seoul); assert.equal(route(),'seoul');
  seoulReply={body:{html:'S'}};
  assert.equal((await run({gabia:{},skipSeoul:true})).source,SOURCE.seoul);
  assert.equal((await run({gabia:{},isUsable:()=>false})).html,'S','예비 경로가 없으면 응답을 버리지 않음');
  assert.equal(await seoulRecentlyBlocked(async()=>[{id:1}]),true);
  assert.equal(await seoulRecentlyBlocked(async()=>{throw new Error('칸 없음');}),false);
  await assert.rejects(fetchSeoulHtml({meta_id:'1'},{}),/kr_endpoint_unconfigured/);

  // 실제 갱신 작업: 경로를 기록하고, 원화가 아니면 예비 경로로 넘어가며, 기록 칸이 없어도 갱신은 성공
  const page=(currency,price)=>`<script type="application/json">${JSON.stringify({id:'1234567',display_name:'시험',current_offer:{price:{currency,offset_amount:String(price*100)}}})}</script>`;
  const source=(await readFile(new URL('../lib/game-visit-refresh.js',import.meta.url),'utf8')).replace(/^import .*;\r?\n/gm,'').replace(/export /g,'');
  const visit=async({blocked=false,recordFails=false}={})=>{
    calls.length=0; const recorded=[]; let finished, completed;
    const adminRest=async(path,options={})=>{
      if(path.startsWith('games?')) return [{id:'g',meta_product_id:'1234567',krw_price:1000}];
      if(path.startsWith('game_media?')) return [];
      if(path==='rpc/claim_game_visit_refresh') return {attempted_at:body.attempted_at,refresh_daily:true,fetch_token:'t'};
      if(path.startsWith('meta_fetch_attempts?')) {
        if(recordFails) throw new Error('column does not exist');
        if(options.method==='PATCH') {recorded.push([path,JSON.parse(options.body).source]);return null;}
        assert.match(path,/source=eq\.gabia_after_block/); return blocked?[{id:'x'}]:[];
      }
      if(path==='rpc/finish_game_visit_refresh') {finished=JSON.parse(options.body).p_observation;return {changed:true};}
      if(path==='rpc/complete_meta_fetch') {completed=JSON.parse(options.body);return true;}
      throw new Error(`예상 밖 DB 호출 ${path}`);
    };
    const none=()=>null;
    const deps={adminRest,relayApp,parseKrw,visitCurrency,metaProductUrl,metaWasBlocked,fetchKrVisitHtml,seoulRecentlyBlocked,
      extractBaseInfo:()=>({}),extractOfferPricing:()=>({}),extractLongDescription:none,translateLongDescription:none,extractReviews:()=>[],extractMedia:()=>[],
      refreshInlineMedia:text=>text,hasExpiredInlineMedia:()=>false,gameMediaNeedsRenewal:()=>false,mediaRenewalPatches:()=>[],refreshIsPending:()=>false,visitDeferral:()=>({}),
      process:{env:{NEXT_PUBLIC_SUPABASE_URL:seoul.supabaseUrl,SUPABASE_SECRET_KEY:seoul.secretKey,IMPORT_API_URL:gabia.url,IMPORT_API_SECRET:gabia.secret}}};
    const {refreshGameOnVisit}=new Function(...Object.keys(deps),`${source};return {refreshGameOnVisit};`)(...Object.values(deps));
    return {result:await refreshGameOnVisit('g'),recorded,finished,completed,route:route()};
  };
  seoulReply={body:{html:page('KRW',12300)}}; gabiaReply={body:{html:page('KRW',45600)}};
  let v=await visit();
  assert.deepEqual([v.route,v.finished.price,v.finished.currency,v.completed.p_success],['seoul',12300,'KRW',true]);
  assert.deepEqual(v.recorded,[['meta_fetch_attempts?id=eq.t','supabase_seoul']]);
  v=await visit({recordFails:true}); assert.deepEqual([v.route,v.finished.price,v.result.failed],['seoul',12300,false]);
  v=await visit({blocked:true}); assert.deepEqual([v.route,v.finished.price],['gabia',45600]);
  seoulReply={body:{html:page('USD',9.99)}};
  v=await visit(); assert.deepEqual([v.route,v.finished.price,v.recorded[0][1]],['seoul>gabia',45600,'gabia_backup']);
  seoulReply={status:502,body:{error:'meta_429'}}; gabiaReply={status:400,body:{error:'meta_429'}};
  v=await visit(); assert.deepEqual([v.result.failed,v.completed.p_success,v.completed.p_blocked,v.recorded[0][1]],[true,false,true,'gabia_after_block']);
  gabiaReply=new Error('timeout');
  v=await visit(); assert.deepEqual([v.completed.p_success,v.completed.p_blocked],[false,true],'예비 경로 시간 초과에도 차단 유지');
} finally { globalThis.fetch=realFetch; console.warn=realWarn; console.error=realError; }
console.log('한국 가격 조회 경로 검사 통과');
