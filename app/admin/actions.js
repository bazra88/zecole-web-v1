"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { adminIsConfigured, clearAdminSession, createAdminSession, requireAdmin, verifyAdminPassword } from "@/lib/admin-auth";
import { adminRest } from "@/lib/admin-supabase";
import { inspectMetaStoreUrl } from "@/lib/meta-store-import";
import { importGame } from "@/lib/game-import.mjs";
import { fetchSeoulHtml, seoulRecentlyBlocked } from "@/lib/kr-snapshot.mjs";
import { parseKrw, relayApp } from "@/lib/meta-collect.mjs";

export async function loginAction(_previous, formData) {
  if (!adminIsConfigured()) return { error: "관리자 환경변수를 먼저 설정해 주세요." };
  if (!verifyAdminPassword(formData.get("password"))) return { error: "비밀번호가 올바르지 않습니다." };
  await createAdminSession();
  redirect("/admin");
}

export async function logoutAction() {
  await clearAdminSession();
  redirect("/admin");
}

// 예비 경로: 가비아 한국 서버(scripts/import-api-server.mjs)에 등록 전체를 맡긴다.
// 2026-12 전환 기간에만 쓰며, 가비아를 해지하면 IMPORT_API_URL과 함께 지운다.
async function importThroughGabia(metaStoreUrl) {
  const apiUrl = process.env.IMPORT_API_URL;
  const apiSecret = process.env.IMPORT_API_SECRET;
  if (!apiUrl || !apiSecret) throw new Error("서울 조회에 실패했고 예비 서버도 설정되지 않았습니다.");
  const response = await fetch(`${apiUrl.replace(/\/+$/, "")}/import-game`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiSecret}` },
    body: JSON.stringify({ meta_store_url: metaStoreUrl }),
    signal: AbortSignal.timeout(60_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(result?.error || `수집 서버 요청 실패 (${response.status})`);
  return result;
}

// 메타스토어는 요청 IP 국가로 통화/가격을 정하므로 Vercel(미국 IP)에서 직접 조회하면 KRW를
// 못 받는다. 페이지 조회만 서울 지역 Supabase 함수에 맡기고 해석·저장은 여기서 한다.
// 조회 단계에서 실패했을 때만(=아직 DB에 쓰기 전) 가비아로 넘긴다.
async function importFromKorea(metaStoreUrl) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  // 방문 갱신에서 서울 경로가 최근 Meta에 막혔으면 다시 두드리지 않는다.
  if (process.env.IMPORT_API_URL && await seoulRecentlyBlocked(adminRest)) return importThroughGabia(metaStoreUrl);
  let snapshotFailed = false;
  try {
    return await importGame({ meta_store_url: metaStoreUrl }, {
      rest: adminRest, supabaseUrl, secretKey,
      storageBucket: process.env.NEXT_PUBLIC_SUPABASE_STORAGE_BUCKET || "game-images",
      fetchHtml: async ({ metaId }) => {
        try {
          const html = await fetchSeoulHtml({ meta_id: metaId }, { supabaseUrl, secretKey });
          const relay = relayApp(html, metaId);
          if (!relay) throw new Error("kr_snapshot_unusable");
          // 외화가 나오면 한국 조회가 아니다. 그대로 저장하면 원화 가격이 지워지고 지역락으로 잘못 바뀐다.
          // (한국에서 안 파는 게임은 한국 IP에서 가격이 비어 있어 여기에 걸리지 않는다.)
          const { currency } = parseKrw(html, metaId, relay);
          if (currency && currency !== "KRW") throw new Error("kr_snapshot_wrong_currency");
          return html;
        } catch (error) { snapshotFailed = true; throw error; }
      },
    });
  } catch (error) {
    if (!snapshotFailed) throw error;
    console.warn("[admin-import] 서울 함수 실패, 가비아로 재시도:", error.message);
    return importThroughGabia(metaStoreUrl);
  }
}

export async function importGameAction(_previous, formData) {
  try {
    await requireAdmin();
    const metaStoreUrl = String(formData.get("meta_store_url") || "").trim();
    if (!metaStoreUrl) return { error: "Meta 스토어 게임 링크를 입력해 주세요." };

    const result = await importFromKorea(metaStoreUrl);

    // 서울 경로는 항상 한국 IP로만 접속하므로 한국 스토어에 없는(지역락) 게임은
    // krw_store_available이 true가 안 되고 가격도 못 가져온다. 이때만 Vercel의
    // 미국 IP로 한 번 더 조회해서 USD 가격을 보완한다 — 실패해도 등록 자체는
    // 이미 끝난 상태라 무시하고 넘어간다(프론트는 "가격 확인"으로 표시됨).
    if (result.krw_store_available !== true) {
      try {
        const usd = await inspectMetaStoreUrl(metaStoreUrl);
        if (Number.isFinite(usd.currentPrice)) {
          await adminRest(`games?id=eq.${result.game_id}`, {
            method: "PATCH",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify({
              current_price: usd.currentPrice,
              original_price: usd.originalPrice,
              currency: usd.currency,
              usd_price: usd.currency === "USD" ? usd.currentPrice : null,
              pricing_type: usd.currentPrice === 0 ? "free" : "paid",
              updated_at: new Date().toISOString(),
            }),
          });
        }
      } catch {}
    }

    revalidatePath("/");
    revalidatePath("/games");
    if (result.slug) revalidatePath(`/games/${result.slug}`);
    revalidatePath("/admin");
    return { success: `${result.name}을(를) ${result.created ? "등록" : "갱신"}했습니다.` };
  } catch (error) {
    return { error: error.name === "TimeoutError" ? "수집 서버 응답이 너무 오래 걸립니다." : error.message || "게임 등록에 실패했습니다." };
  }
}

export async function setGameVisibilityAction(formData) {
  await requireAdmin();
  const id = String(formData.get("id") || "");
  const hidden = String(formData.get("hidden")) === "true";
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("게임 ID가 올바르지 않습니다.");
  await adminRest(`games?id=eq.${id}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ admin_hidden: hidden, updated_at: new Date().toISOString() }),
  });
  revalidatePath("/");
  revalidatePath("/games");
  revalidatePath("/admin");
}

export async function updateAffiliateUrlAction(_previousState, formData) {
  try {
    await requireAdmin();
    const id = String(formData.get("id") || "");
    const slug = String(formData.get("slug") || "");
    const affiliateUrl = String(formData.get("affiliate_url") || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: "게임 ID가 올바르지 않습니다." };
    if (affiliateUrl) {
      const parsed = new URL(affiliateUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) return { error: "http 또는 https 주소만 입력할 수 있습니다." };
    }
    const updated = await adminRest(`games?id=eq.${id}&select=id`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ affiliate_url: affiliateUrl || null, updated_at: new Date().toISOString() }),
    });
    if (!updated?.length) return { error: "제휴 링크를 저장할 게임을 찾지 못했습니다." };
    revalidatePath("/");
    revalidatePath("/games");
    if (slug) revalidatePath(`/games/${slug}`);
    revalidatePath("/admin");
    return { success: affiliateUrl ? "제휴 링크를 저장했습니다." : "제휴 링크를 제거했습니다." };
  } catch (error) {
    return { error: error instanceof TypeError ? "올바른 URL을 입력해 주세요." : error.message || "제휴 링크 저장에 실패했습니다." };
  }
}

// youtube.com/watch?v=, youtu.be/, youtube.com/shorts/, youtube.com/embed/ 전부 지원.
function parseYoutubeVideoId(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return null; }
  if (!/(^|\.)youtube\.com$/.test(parsed.hostname) && parsed.hostname !== "youtu.be") return null;
  if (parsed.hostname === "youtu.be") return parsed.pathname.slice(1).split("/")[0] || null;
  if (parsed.searchParams.get("v")) return parsed.searchParams.get("v");
  const match = parsed.pathname.match(/\/(shorts|embed)\/([^/?]+)/);
  return match ? match[2] : null;
}

export async function addYoutubeVideoAction(_previousState, formData) {
  try {
    await requireAdmin();
    const id = String(formData.get("id") || "");
    const slug = String(formData.get("slug") || "");
    const rawUrl = String(formData.get("youtube_url") || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: "게임 ID가 올바르지 않습니다." };
    if (!rawUrl) return { error: "유튜브 링크를 입력해 주세요." };
    const videoId = parseYoutubeVideoId(rawUrl);
    if (!videoId) return { error: "올바른 유튜브 링크가 아닙니다." };

    let title = null;
    let thumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    try {
      const oembedResponse = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`, { signal: AbortSignal.timeout(8000) });
      if (oembedResponse.ok) {
        const oembed = await oembedResponse.json();
        title = oembed.title || null;
        thumbnailUrl = oembed.thumbnail_url || thumbnailUrl;
      }
    } catch {}

    const inserted = await adminRest("game_videos?on_conflict=game_id,youtube_video_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify({
        game_id: id,
        youtube_video_id: videoId,
        youtube_url: `https://www.youtube.com/watch?v=${videoId}`,
        title,
        thumbnail_url: thumbnailUrl,
        video_type: "play",
        active: true,
        updated_at: new Date().toISOString(),
      }),
    });
    if (!inserted?.length) return { error: "유튜브 영상을 저장하지 못했습니다." };
    revalidatePath("/");
    revalidatePath("/games");
    if (slug) revalidatePath(`/games/${slug}`);
    revalidatePath("/admin");
    return { success: "유튜브 영상을 추가했습니다." };
  } catch (error) {
    return { error: error.message || "유튜브 영상 추가에 실패했습니다." };
  }
}

export async function deleteYoutubeVideoAction(formData) {
  await requireAdmin();
  const videoRowId = String(formData.get("video_id") || "");
  const slug = String(formData.get("slug") || "");
  if (!/^[0-9a-f-]{36}$/i.test(videoRowId)) throw new Error("영상 ID가 올바르지 않습니다.");
  await adminRest(`game_videos?id=eq.${videoRowId}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
  revalidatePath("/");
  revalidatePath("/games");
  if (slug) revalidatePath(`/games/${slug}`);
  revalidatePath("/admin");
}

export async function setGameNewReleasePinnedAction(formData) {
  await requireAdmin();
  const id = String(formData.get("id") || "");
  const pinned = String(formData.get("pinned")) === "true";
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("게임 ID가 올바르지 않습니다.");
  await adminRest(`games?id=eq.${id}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      admin_new_release_pinned: pinned,
      admin_new_release_order: null,
      ...(pinned ? { active: true, admin_hidden: false } : {}),
      updated_at: new Date().toISOString(),
    }),
  });
  revalidatePath("/");
  revalidatePath("/admin");
}

export async function saveNewReleaseOrderAction(ids, expected) {
  try {
    await requireAdmin();
    if (!Array.isArray(ids) || !ids.length || ids.length > 10000
      || ids.some(id => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      || new Set(ids).size !== ids.length || !expected || typeof expected !== "object" || Array.isArray(expected)) {
      return { error: "게임 순서 정보가 올바르지 않습니다. 새로고침 후 다시 시도해주세요." };
    }
    await adminRest("rpc/save_new_release_order", {
      method: "POST", body: JSON.stringify({ p_ids: ids, p_expected: expected }),
    });
    revalidatePath("/");
    revalidatePath("/admin");
    return { success: "신작 순서를 저장했습니다. 메인페이지에도 반영됩니다." };
  } catch {
    return { error: "순서를 저장하지 못했습니다. 다른 창에서 고정 목록이 변경됐거나 로그인이 만료됐을 수 있습니다. 새로고침 후 다시 시도해주세요." };
  }
}

export async function setGameRecommendationAction(formData) {
  await requireAdmin();
  const id = String(formData.get("id") || "");
  const recommendation = String(formData.get("recommendation") || "");
  const enabled = String(formData.get("enabled")) === "true";
  const fields = {
    beginner: "beginner_recommended",
    advanced: "advanced_recommended",
    zecole: "zecole_recommended",
  };
  const field = fields[recommendation];
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("게임 ID가 올바르지 않습니다.");
  if (!field) throw new Error("추천 단계가 올바르지 않습니다.");

  const updated = await adminRest(`games?id=eq.${id}&select=id`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ [field]: enabled, updated_at: new Date().toISOString() }),
  });
  if (!updated?.length) throw new Error("추천 단계를 저장할 게임을 찾지 못했습니다.");

  revalidatePath("/");
  revalidatePath("/games");
  revalidatePath("/admin");
}

export async function deleteGameAction(formData) {
  await requireAdmin();
  const id = String(formData.get("id") || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("게임 ID가 올바르지 않습니다.");
  const games = await adminRest(`games?id=eq.${id}&select=id,name&limit=1`);
  const game = games?.[0];
  if (!game) throw new Error("삭제할 게임을 찾지 못했습니다.");
  await adminRest(`horizon_plus_entries?game_id=eq.${id}&external_game_name=is.null`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ external_game_name: game.name }),
  });
  const deleted = await adminRest(`games?id=eq.${id}&select=id`, {
    method: "DELETE",
    headers: { Prefer: "return=representation" },
  });
  if (!deleted?.length) throw new Error("게임을 삭제하지 못했습니다.");
  revalidatePath("/");
  revalidatePath("/games");
  revalidatePath("/horizon-plus");
  revalidatePath("/admin");
}
