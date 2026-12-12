-- 한국 가격 조회를 어느 경로로 했는지 남긴다(가비아 → 서울 함수 전환 기간의 성공률 확인용).
-- 값이 없어도 되는 칸 하나만 더하며, 기존 행·함수·권한은 바꾸지 않는다.
alter table public.meta_fetch_attempts add column if not exists source text;
comment on column public.meta_fetch_attempts.source is '조회 경로: supabase_seoul, gabia_backup, gabia_after_block. 비어 있으면 기록 전이거나 미국 경로';
