-- Synthetic fixtures only. No calls to Meta, mail providers or production.
BEGIN;
SET LOCAL ROLE service_role;
INSERT INTO public.games(id,meta_product_id,meta_catalog_item_id,name,slug,active,krw_price)
VALUES ('00000000-0000-4000-8000-000000000001','access-test-visible','access-test-visible','Access test','access-test-visible',true,10000),
       ('00000000-0000-4000-8000-000000000002','access-test-inactive','access-test-inactive','Inactive test','access-test-inactive',false,10000);
INSERT INTO public.game_media(game_id,media_type,url,active)
VALUES ('00000000-0000-4000-8000-000000000001','screenshot','https://example.invalid/test.png',true),
       ('00000000-0000-4000-8000-000000000001','screenshot','https://example.invalid/inactive.png',false);
INSERT INTO public.genres(name,slug) VALUES ('Access test','access-test');
INSERT INTO public.price_history(game_id,current_price,currency)
VALUES ('00000000-0000-4000-8000-000000000001',10000,'KRW');
INSERT INTO public.horizon_plus_entries(month,category,external_game_name)
VALUES ('2099-01-01','monthly_games','Access test');
INSERT INTO public.business_inquiries(contact_name,email,inquiry_type,subject,message)
VALUES ('Access test','test@example.invalid','other','Access test','Synthetic local fixture');
-- Service-role RPCs and their dependent tables/sequences must work too.
INSERT INTO public.meta_fetch_control(region,min_interval_seconds,hourly_limit,daily_limit)
VALUES ('KRW',15,20,100),('USD',15,20,100);
DO $test$ DECLARE result jsonb; finished jsonb; BEGIN
  result := public.claim_game_visit_refresh_observed('00000000-0000-4000-8000-000000000001',true,'00000000-0000-4000-8000-000000000003',0);
  IF result->>'fetch_token' IS NULL THEN RAISE EXCEPTION 'Server refresh claim failed'; END IF;
  IF NOT public.complete_meta_fetch((result->>'fetch_token')::uuid,true,false) THEN RAISE EXCEPTION 'Server completion failed'; END IF;
  finished := public.finish_game_visit_refresh('00000000-0000-4000-8000-000000000001',(result->>'attempted_at')::timestamptz,'{"currency":"KRW","price":9000,"original_price":10000}');
  IF finished->>'price_changed' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Server price refresh failed'; END IF;
  IF (SELECT count(*) FROM public.visit_refresh_decisions) <> 1 THEN RAISE EXCEPTION 'Refresh log missing'; END IF;
END $test$;

-- "가격 확인" 시각: 가격이 그대로여도 새로 찍고, 가격을 확인하지 못했으면 그대로 둔다.
DO $test$
DECLARE
  gid constant uuid := '00000000-0000-4000-8000-000000000001';
  old_time constant timestamptz := '2026-01-01 00:00+00';
  seen timestamptz; result jsonb; history bigint; step record;
BEGIN
  SELECT count(*) INTO history FROM public.price_history WHERE game_id=gid;
  FOR step IN SELECT * FROM (VALUES
    ('같은 가격',       true,  '{"currency":"KRW","price":9000,"original_price":10000}'::jsonb, true),
    ('통화 불일치',     true,  '{"currency":"USD","price":9000}'::jsonb,                        false),
    ('가격 없음',       true,  '{"outcome":"price_unavailable_or_currency_mismatch"}'::jsonb,   false),
    ('조회 실패',       true,  '{"outcome":"refresh_failed"}'::jsonb,                           false),
    ('미디어만 갱신',   false, '{"currency":"KRW","price":9000}'::jsonb,                        false)
  ) AS v(label,daily,observation,updates) LOOP
    UPDATE public.games SET price_checked_at=old_time WHERE id=gid;
    UPDATE public.game_visit_refresh SET attempted_at=now(),refresh_daily=step.daily,completed_at=NULL WHERE game_id=gid;
    result := public.finish_game_visit_refresh(gid,now(),step.observation);
    SELECT price_checked_at INTO seen FROM public.games WHERE id=gid;
    IF seen IS DISTINCT FROM (CASE WHEN step.updates THEN now() ELSE old_time END) THEN
      RAISE EXCEPTION '가격 확인 시각이 잘못됨: % → %', step.label, seen;
    END IF;
    IF (result->>'changed')::boolean IS DISTINCT FROM step.updates THEN RAISE EXCEPTION '화면 새로고침 신호가 잘못됨: %', step.label; END IF;
    IF (result->>'price_changed')::boolean THEN RAISE EXCEPTION '가격이 그대로인데 바뀐 것으로 처리됨: %', step.label; END IF;
  END LOOP;
  IF (SELECT count(*) FROM public.price_history WHERE game_id=gid) <> history THEN RAISE EXCEPTION '가격이 그대로인데 이력이 늘어남'; END IF;
  IF (SELECT current_price FROM public.games WHERE id=gid) <> 9000 THEN RAISE EXCEPTION '가격이 바뀌면 안 됨'; END IF;
END $test$;

SET LOCAL ROLE anon;
DO $test$ BEGIN
  IF (SELECT count(*) FROM public.games) <> 1 THEN RAISE EXCEPTION 'Public active-game policy failed'; END IF;
  IF (SELECT count(*) FROM public.game_media) <> 1 THEN RAISE EXCEPTION 'Public active-media policy failed'; END IF;
  IF (SELECT count(*) FROM public.games_storefront) <> 1 THEN RAISE EXCEPTION 'Storefront view failed'; END IF;
  BEGIN
    PERFORM 1 FROM public.business_inquiries;
    RAISE EXCEPTION 'Anonymous visitor could read inquiries';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    UPDATE public.games SET name='unauthorized';
    RAISE EXCEPTION 'Anonymous visitor could write games';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.reserve_meta_fetch('KRW',NULL,'unauthorized');
    RAISE EXCEPTION 'Anonymous visitor could trigger crawler';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $test$;
SET LOCAL ROLE authenticated;
DO $test$ BEGIN
  IF (SELECT count(*) FROM public.games) <> 1 THEN RAISE EXCEPTION 'Authenticated read failed'; END IF;
  BEGIN
    PERFORM 1 FROM public.business_inquiries;
    RAISE EXCEPTION 'Authenticated visitor could read inquiries';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $test$;
ROLLBACK;
