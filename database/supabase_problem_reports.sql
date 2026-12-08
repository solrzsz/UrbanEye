-- UrbanEye - persistent problem reports/denúncias
-- Execute after supabase_sql_politicas.txt.

create table if not exists public.problem_reports (
  report_id bigint not null references public.reports(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (report_id, user_id)
);

alter table public.problem_reports enable row level security;

revoke all on public.problem_reports from anon, authenticated;
grant select, insert on public.problem_reports to authenticated;

drop policy if exists "Usuário pode consultar suas próprias denúncias" on public.problem_reports;
create policy "Usuário pode consultar suas próprias denúncias"
on public.problem_reports
for select
to authenticated
using (auth.uid() = user_id or public.is_institutional_user());

drop policy if exists "Usuário autenticado pode denunciar relato" on public.problem_reports;
create policy "Usuário autenticado pode denunciar relato"
on public.problem_reports
for insert
to authenticated
with check (
  auth.uid() = user_id
  and exists (
    select 1
    from public.reports r
    where r.id = report_id
      and r.archived_at is null
  )
);
