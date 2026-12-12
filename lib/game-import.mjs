import { metaUrlId, relayApp, parseMetaStoreUrl, collectGameData, uploadImageToStorage } from "./meta-collect.mjs";

// 게임 하나를 등록하거나 갱신한다. 원래 scripts/import-api-server.mjs 안에 있던 처리를 그대로 옮겼다.
// 한국 IP가 필요한 것은 페이지 조회뿐이라 fetchHtml로 분리했다. 나머지(해석·번역·썸네일·DB 저장)는
// 어디서 실행해도 같다: 가비아 서버는 직접 조회, 관리자 페이지(Vercel)는 서울 함수로 조회한다.
export async function importGame({ meta_store_url, game_id }, { rest, fetchHtml, supabaseUrl, secretKey, storageBucket }) {
  let slug, metaId, existingGame = null;

  if (game_id) {
    if (!/^[0-9a-f-]{36}$/i.test(game_id)) throw new Error("game_id 형식이 올바르지 않습니다.");
    const rows = await rest(`games?id=eq.${game_id}&select=*`);
    existingGame = rows?.[0];
    if (!existingGame) throw new Error("게임을 찾을 수 없습니다.");
    if (!existingGame.slug || !existingGame.meta_product_id) throw new Error("이 게임은 slug/meta_product_id가 없어 갱신할 수 없습니다.");
    slug = existingGame.slug;
    metaId = metaUrlId(existingGame.meta_product_id);
  } else if (meta_store_url) {
    const parsed = parseMetaStoreUrl(meta_store_url);
    slug = parsed.slug;
    metaId = parsed.metaId;
    const found = await rest(`games?select=*&or=(meta_product_id.eq.${metaId},meta_catalog_item_id.eq.${metaId})&limit=1`);
    existingGame = found?.[0] || null;
    if (existingGame?.slug && existingGame?.meta_product_id) {
      slug = existingGame.slug;
      metaId = metaUrlId(existingGame.meta_product_id);
    }
  } else {
    throw new Error("meta_store_url 또는 game_id 중 하나가 필요합니다.");
  }

  const url = `https://www.meta.com/ko-kr/experiences/${slug}/${metaId}/`;
  const html = await fetchHtml({ url, metaId });
  if (!relayApp(html, metaId)) throw new Error("메타스토어 응답에서 게임 데이터를 찾지 못했습니다. 주소를 확인해 주세요.");

  let existingReviewIds = new Set();
  let hasExistingMedia = false;
  if (existingGame) {
    const [reviewRows, mediaRows] = await Promise.all([
      rest(`game_reviews?game_id=eq.${existingGame.id}&select=meta_review_id`),
      rest(`game_media?game_id=eq.${existingGame.id}&select=id&limit=1`),
    ]);
    existingReviewIds = new Set((reviewRows || []).map((r) => r.meta_review_id));
    hasExistingMedia = Boolean(mediaRows?.length);
  }

  const collected = await collectGameData({
    html,
    metaId,
    existingGame,
    skipDescriptionTranslation: Boolean(existingGame?.description_long),
    existingReviewIds,
    hasExistingMedia,
  });
  if (!collected.resolved) throw new Error("메타스토어에서 게임 정보를 확인하지 못했습니다.");

  // image_path(우리 Storage 사본)가 없는 게임은 이번에 받은 정확한 썸네일을 다운로드해서
  // 영구 저장한다 — source_image_url(메타 CDN 원본 링크)만 있으면 서명 토큰이 1~2일 안에
  // 만료돼서 썸네일이 깨진다 (2026-09-05 발견). 실패해도 등록/갱신 자체는 계속 진행한다.
  if (!existingGame?.image_path && collected.baseInfo?.imageUrl) {
    const imagePath = await uploadImageToStorage({
      imageUrl: collected.baseInfo.imageUrl,
      path: `images/${metaId}.webp`,
      supabaseUrl,
      supabaseSecretKey: secretKey,
      bucket: storageBucket,
    });
    if (imagePath) {
      collected.gamesPayload.image_path = imagePath;
      collected.gamesPayload.source_image_url = collected.baseInfo.imageUrl;
    }
  }

  let gameId = existingGame?.id;
  if (existingGame) {
    await rest(`games?id=eq.${gameId}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(collected.gamesPayload) });
  } else {
    if (!collected.gamesPayload.name) throw new Error("게임 이름을 확인하지 못했습니다.");
    const payload = {
      ...collected.gamesPayload,
      meta_product_id: metaId,
      meta_catalog_item_id: metaId,
      slug,
      meta_store_url: url,
      admin_hidden: false,
    };
    const inserted = await rest("games", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(payload) });
    gameId = inserted?.[0]?.id;
    if (!gameId) throw new Error("게임 등록에 실패했습니다.");

    for (const genreName of collected.baseInfo?.genres || []) {
      const rows = await rest(`genres?name=eq.${encodeURIComponent(genreName)}&select=id&limit=1`);
      let genreId = rows?.[0]?.id;
      if (!genreId) {
        const created = await rest("genres", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ name: genreName, slug: `meta-${genreName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` }),
        });
        genreId = created?.[0]?.id;
      }
      if (genreId) {
        await rest("game_genres?on_conflict=game_id,genre_id", {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates" },
          body: JSON.stringify({ game_id: gameId, genre_id: genreId }),
        });
      }
    }
  }

  let mediaInserted = 0;
  if (collected.media.length) {
    const payload = collected.media.map((m) => ({ game_id: gameId, media_type: m.media_type, url: m.url, thumbnail_url: m.thumbnail_url, sort_order: m.sort_order, source: "meta_store" }));
    const result = await rest("game_media?on_conflict=game_id,url", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(payload),
    });
    mediaInserted = result?.length || 0;
  }

  let reviewsInserted = 0;
  if (collected.reviews.length) {
    const payload = collected.reviews.map((r) => ({
      game_id: gameId, meta_review_id: r.meta_review_id, reviewer_label: r.reviewer_label,
      rating: r.rating, title_original: r.title_original, body_original: r.body_original,
      title_ko: r.title_ko, body_ko: r.body_ko, helpful_count: r.helpful_count,
      reviewed_at: r.reviewed_at, source: "meta_store",
    }));
    const result = await rest("game_reviews?on_conflict=game_id,meta_review_id", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(payload),
    });
    reviewsInserted = result?.length || 0;
  }

  return {
    success: true,
    created: !existingGame,
    game_id: gameId,
    slug,
    name: collected.gamesPayload.name || existingGame?.name,
    krw_price: collected.gamesPayload.krw_price ?? existingGame?.krw_price ?? null,
    krw_store_available: collected.gamesPayload.krw_store_available ?? existingGame?.krw_store_available ?? null,
    media_inserted: mediaInserted,
    reviews_inserted: reviewsInserted,
    image_path: collected.gamesPayload.image_path ?? existingGame?.image_path ?? null,
  };
}
