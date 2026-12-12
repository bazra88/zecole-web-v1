// 해외 접속은 Meta 조회를 예약하지 않고, 한국 접속은 그대로 갱신하는지 실제 라우트로 확인한다.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {isOverseasRequest} from '../lib/visit-country.mjs';
import {isBotUserAgent} from '../lib/bot-detect.mjs';
import {needsMediaRenewal} from '../lib/shared-media-policy.mjs';

const headers=country=>new Headers(country===undefined?{}:{'x-vercel-ip-country':country});
for(const country of ['VN','CN','US','LV','T1','XX']) assert.equal(isOverseasRequest(headers(country)),true,country);
for(const country of ['KR','kr','',undefined]) assert.equal(isOverseasRequest(headers(country)),false,String(country));

const GAME='00000000-0000-4000-8000-000000000001';
const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const load=async(path,deps,name)=>{
  const source=(await readFile(new URL(path,import.meta.url),'utf8')).replace(/^import .*;\r?\n/gm,'').replace(/export /g,'');
  return new Function(...Object.keys(deps),`${source};return ${name};`)(...Object.values(deps));
};
let refreshes=0,media=[];
const old=`https://cdn.example/a.mp4?oe=${Math.floor(Date.now()/1000-60).toString(16)}`;
const live=`https://cdn.example/a.mp4?oe=${Math.floor(Date.now()/1000+86400).toString(16)}`;
const common={
  isOverseasRequest,isBotUserAgent,needsMediaRenewal,
  NextResponse:{json:(body,options)=>Response.json(body,options)},
  adminRest:async path=>path.startsWith('games?')?[{id:GAME}]:media,
  refreshGameOnVisit:async()=>{refreshes++;return {changed:false,completedAt:'x'};},
  getVisitRefreshStatus:async()=>({pending:false}),
  revalidatePath:()=>{},after:()=>{},refreshReviewTranslations:()=>{},
};
const visit=await load('../app/api/games/visit/route.js',common,'POST');
const post=(country,origin='https://zecole.store')=>visit(new Request('https://zecole.store/api/games/visit',{method:'POST',
  headers:{origin,'user-agent':UA,...(country?{'x-vercel-ip-country':country}:{})},body:JSON.stringify({gameId:GAME,visitId:GAME,attempt:0})}));

const overseas=await post('VN');
assert.equal(overseas.status,200);
assert.deepEqual(await overseas.json(),{skipped:'overseas'});
assert.equal(refreshes,0);
assert.equal((await post('VN','https://evil.example')).status,403);
assert.equal((await (await post('KR')).json()).completedAt,'x');
assert.equal(refreshes,1);
await post();
assert.equal(refreshes,2);

const trailer=await load('../app/api/media/trailer/route.js',common,'GET');
const get=country=>trailer(new Request(`https://zecole.store/api/media/trailer?gameId=${GAME}`,{headers:{'user-agent':UA,'x-vercel-ip-country':country}}));
refreshes=0;
media=[{url:live}];
assert.equal((await (await get('US')).json()).url,live); // 저장된 영상은 해외에서도 재생된다.
media=[{url:old}];
assert.equal((await get('US')).status,503);
assert.equal(refreshes,0);
await get('KR');
assert.equal(refreshes,1);
console.log('한국 접속만 갱신하는 테스트 통과');
