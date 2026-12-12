import { refreshGameOnVisit, getVisitRefreshStatus } from '@/lib/game-visit-refresh';
import { revalidatePath } from 'next/cache';
import { after } from 'next/server';
import { refreshReviewTranslations } from '@/lib/game-review-refresh';
import { isBotUserAgent } from '@/lib/bot-detect.mjs';
import { isOverseasRequest } from '@/lib/visit-country.mjs';

export const maxDuration = 120;
// Read-only waiters: this path never calls Meta or reserves a fetch budget.
export async function GET(request) {
  if (request.headers.get('sec-fetch-site') === 'cross-site') return Response.json({error:'forbidden'},{status:403});
  if (isBotUserAgent(request.headers.get('user-agent'))) return Response.json({skipped:'bot'},{headers:{'Cache-Control':'no-store'}});
  const gameId = new URL(request.url).searchParams.get('gameId');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(gameId||'')) return Response.json({error:'invalid_game'},{status:400});
  try { return Response.json(await getVisitRefreshStatus(gameId),{headers:{'Cache-Control':'no-store'}}); }
  catch { return Response.json({failed:true},{status:503,headers:{'Cache-Control':'no-store'}}); }
}
export async function POST(request) {
  const origin = request.headers.get('origin');
  if (!origin || origin !== new URL(request.url).origin) return Response.json({error:'forbidden'},{status:403});
  if (isBotUserAgent(request.headers.get('user-agent'))) {
    return Response.json({skipped:'bot'},{headers:{'Cache-Control':'no-store'}});
  }
  // 예약(claim) 전에 끝내야 한도와 방문 기록을 쓰지 않는다.
  if (isOverseasRequest(request.headers)) {
    return Response.json({skipped:'overseas'},{headers:{'Cache-Control':'no-store'}});
  }
  const { gameId, visitId, attempt = 0 } = await request.json().catch(() => ({}));
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(gameId || '')) {
    return Response.json({error:'invalid_game'},{status:400});
  }
  if ((visitId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(visitId)) ||
    !Number.isInteger(attempt) || attempt < 0 || attempt > 2) {
    return Response.json({error:'invalid_visit'},{status:400});
  }
  try {
    const {reviews = [], ...result} = await refreshGameOnVisit(gameId,{visitId,attempt});
    after(async () => {
      try {
        await refreshReviewTranslations(gameId,reviews);
        revalidatePath('/games/[slug]','page');
      } catch (error) { console.error('[review-refresh]',error.message); }
    });
    if (result.changed) {
      revalidatePath('/');
      revalidatePath('/games');
      revalidatePath('/games/[slug]','page');
    }
    return Response.json(result, {headers:{'Cache-Control':'no-store'}});
  } catch (error) {
    console.error('[game-visit]',error.message);
    return Response.json({failed:true},{status:503});
  }
}
