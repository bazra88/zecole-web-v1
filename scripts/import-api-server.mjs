// scripts/import-api-server.mjs
//
// 관리자 페이지의 "세부정보 갱신"/"신규 게임 등록" 버튼이 호출하는 상시 구동 API.
// 반드시 한국 IP(서울 클라우드 서버)에서 돌려야 한다 — Vercel(미국 IP)에서 직접
// 메타스토어를 호출하면 KRW 가격이 아니라 USD가 나온다는 게 이 프로젝트의 핵심 제약.
// 관리자 페이지 자체는 Vercel에서 실행되니, 그 서버 액션이 이 API를 HTTP로 호출해서
// "게임 하나"만 한국 IP로 처리하고 결과를 돌려받는 구조다.
//
// scripts/sync-meta-recent-krw.mjs(배치 백필)와 파싱 로직을 공유한다 —
// lib/meta-collect.mjs 참고. 그쪽을 고치면 여기도 같이 확인할 것.
//
// systemd로 상시 구동 (deploy/import-api.service 참고). 포트는 기본 4001,
// IMPORT_API_SECRET 없이는 기동하지 않는다(관리자 페이지 외 누구도 못 부르게).

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { metaProductUrl, visitCurrency } from "../lib/game-visit-policy.mjs";
import { importGame } from "../lib/game-import.mjs";

const root = process.cwd();

// --- 환경변수 ---
const parseEnv = (source) => Object.fromEntries(source.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && line.includes("=")).map((line) => {
  const index = line.indexOf("="); return [line.slice(0, index).trim(), line.slice(index + 1).trim().replace(/^['"]|['"]$/g, "")];
}));
let localEnv = {};
try { localEnv = parseEnv(await readFile(resolve(root, ".env.local"), "utf8")); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const env = (key) => process.env[key] || localEnv[key];

const rawUrl = env("NEXT_PUBLIC_SUPABASE_URL");
const secretKey = env("SUPABASE_SECRET_KEY");
const storageBucket = env("NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET") || "game-images";
const PORT = Number(env("IMPORT_API_PORT") || 4001);
const API_SECRET = env("IMPORT_API_SECRET");
if (!rawUrl || !secretKey) throw new Error("Supabase 환경변수(NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SECRET_KEY)가 필요합니다.");
if (!API_SECRET) throw new Error("IMPORT_API_SECRET 환경변수가 필요합니다 (관리자 페이지 외 접근을 막는 비밀 토큰).");

const supabaseUrl = rawUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
const supabaseHeaders = { apikey: secretKey, Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" };
async function rest(path, options = {}) {
  const response = await fetch(`${supabaseUrl}/rest/v1/${path}`, { ...options, headers: { ...supabaseHeaders, ...options.headers } });
  if (!response.ok) throw new Error(`Supabase 요청 실패 (${response.status}): ${(await response.text()).slice(0, 500)}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

// 서버가 한국 IP라 Meta를 직접 조회한다.
const handleImport = (input) => importGame(input, {
  rest, supabaseUrl, secretKey, storageBucket,
  fetchHtml: async ({ url }) => {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(45_000),
      headers: { Accept: "text/html,application/xhtml+xml", "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.6", "User-Agent": "Mozilla/5.0 ZECOLEImportAPI/1.0" },
    });
    if (!response.ok) throw new Error(`메타스토어 페이지 요청 실패 (${response.status})`);
    return response.text();
  },
});

async function handleVisitSnapshot({ game_id, attempted_at }) {
  if (!/^[0-9a-f-]{36}$/i.test(game_id || '') || !Number.isFinite(Date.parse(attempted_at))) throw new Error('invalid_visit');
  const [gameRows, claims] = await Promise.all([
    rest(`games?id=eq.${game_id}&active=eq.true&admin_hidden=eq.false&select=*`),
    rest(`game_visit_refresh?game_id=eq.${game_id}&select=attempted_at,completed_at`),
  ]);
  const game=gameRows?.[0], claim=claims?.[0];
  if (!game || visitCurrency(game)!=='KRW' || !claim || claim.completed_at
    || Date.parse(claim.attempted_at)!==Date.parse(attempted_at)
    || Date.now()-Date.parse(attempted_at)>120000) throw new Error('invalid_claim');
  const {url}=metaProductUrl(game);
  const response=await fetch(url,{redirect:'follow',signal:AbortSignal.timeout(20000),
    headers:{Accept:'text/html','Accept-Language':'ko-KR,ko;q=0.9','User-Agent':'Mozilla/5.0 ZECOLEVisitKR/1.0'}});
  if (!response.ok) throw new Error(`meta_${response.status}`);
  return {html:await response.text()};
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method !== "POST" || !["/import-game", "/visit-snapshot"].includes(req.url)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return;
  }
  if (req.headers.authorization !== `Bearer ${API_SECRET}`) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  try {
    const input = body ? JSON.parse(body) : {};
    const result = req.url === '/visit-snapshot' ? await handleVisitSnapshot(input) : await handleImport(input);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  } catch (error) {
    console.error(new Date().toISOString(), "import-game 실패:", error.message);
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: error.message || "알 수 없는 오류" }));
  }
});

// Vercel(외부)에서 접속해야 하니 0.0.0.0으로 바인딩한다 — 접근 제어는 IMPORT_API_SECRET
// 베어러 토큰 + 방화벽 포트 제한으로 한다 (Vercel은 고정 IP가 없어서 IP 화이트리스트는 불가).
server.listen(PORT, "0.0.0.0", () => console.log(`import-api-server listening on 0.0.0.0:${PORT}`));
