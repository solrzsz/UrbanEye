-- UrbanEye: retenção automática de relatos resolvidos e contas inativas.
-- Requer a tabela public.reports e a função public.is_institutional_user(),
-- configuradas pelos scripts principais de banco e políticas institucionais.
-- Pré-requisitos antes de executar a parte do agendamento:
-- 1) Publique a função: supabase functions deploy data-retention --no-verify-jwt.
--    Ela valida RETENTION_FUNCTION_SECRET internamente.
-- 2) Configure SUPABASE_SERVICE_ROLE_KEY e RETENTION_FUNCTION_SECRET nos
--    secrets da Edge Function. Não coloque essas chaves no frontend ou neste arquivo.
-- 3) No Supabase Vault, crie os secrets urbaneye_project_url e
--    urbaneye_retention_secret. O segundo deve ser igual a RETENTION_FUNCTION_SECRET.
--    Use a URL https://<project-ref>.supabase.co e um segredo aleatório forte.
-- 4) Execute este arquivo no SQL Editor do projeto Supabase.

alter table public.reports
  add column if not exists resolved_at timestamptz,
  add column if not exists archived_at timestamptz;

drop policy if exists "Permitir leitura pública dos relatos" on public.reports;
create policy "Permitir leitura pública dos relatos"
on public.reports
for select
using (archived_at is null);

drop policy if exists "Painéis institucionais podem consultar relatos arquivados" on public.reports;
create policy "Painéis institucionais podem consultar relatos arquivados"
on public.reports
for select
to authenticated
using (public.is_institutional_user());

drop policy if exists "Permitir inserção autenticada" on public.reports;
create policy "Permitir inserção autenticada"
on public.reports
for insert
with check (auth.uid() = user_id and archived_at is null);

drop policy if exists "Permitir atualização do usuário" on public.reports;
create policy "Permitir atualização do usuário"
on public.reports
for update
using (auth.uid() = user_id and archived_at is null)
with check (auth.uid() = user_id and archived_at is null);

drop policy if exists "Permitir exclusão do usuário" on public.reports;
create policy "Permitir exclusão do usuário"
on public.reports
for delete
using (auth.uid() = user_id and archived_at is null);

drop policy if exists "Permitir leitura pública das confirmações" on public.report_confirmations;
create policy "Permitir leitura pública das confirmações"
on public.report_confirmations
for select
using (exists (
  select 1
  from public.reports r
  where r.id = report_id
    and r.archived_at is null
));

drop policy if exists "Painéis institucionais podem consultar confirmações" on public.report_confirmations;
create policy "Painéis institucionais podem consultar confirmações"
on public.report_confirmations
for select
to authenticated
using (public.is_institutional_user());

drop policy if exists "Permitir confirmação autenticada" on public.report_confirmations;
create policy "Permitir confirmação autenticada"
on public.report_confirmations
for insert
with check (
  auth.uid() = user_id
  and exists (
    select 1
    from public.reports r
    where r.id = report_id
      and r.archived_at is null
  )
);

do $$
begin
  if to_regclass('public.problem_reports') is not null then
    execute 'drop policy if exists "Usuário autenticado pode denunciar relato" on public.problem_reports';
    execute $policy$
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
      )
    $policy$;
  end if;
end;
$$;

-- Relatos já resolvidos ganham um mês a partir da ativação desta rotina.
update public.reports
set resolved_at = now()
where status = 'Resolvido'
  and resolved_at is null;

create or replace function public.track_report_resolution_time()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'Resolvido' then
      new.resolved_at := coalesce(new.resolved_at, now());
    else
      new.resolved_at := null;
    end if;
    return new;
  end if;

  if new.status = 'Resolvido' then
    if old.status is distinct from 'Resolvido' then
      new.resolved_at := now();
    else
      new.resolved_at := coalesce(new.resolved_at, old.resolved_at, now());
    end if;
  else
    new.resolved_at := null;
  end if;

  return new;
end;
$$;

drop trigger if exists track_report_resolution_time on public.reports;
create trigger track_report_resolution_time
before insert or update of status on public.reports
for each row
execute function public.track_report_resolution_time();

create or replace function public.prevent_owner_status_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.archived_at is not null and new.status is distinct from old.status then
    raise exception 'Relatos arquivados não podem ser reabertos.';
  end if;
  if new.status is distinct from old.status
     and not public.is_institutional_user()
     and auth.uid() = old.user_id then
    raise exception 'Apenas contas institucionais podem alterar a situação dos relatos';
  end if;
  return new;
end;
$$;

drop index if exists public.reports_resolved_at_retention_idx;
create index reports_resolved_at_retention_idx
  on public.reports (resolved_at, id)
  where status = 'Resolvido' and archived_at is null;

create index if not exists reports_archived_at_idx
  on public.reports (archived_at)
  where archived_at is not null;

create index if not exists reports_archived_photo_cleanup_idx
  on public.reports (id)
  where archived_at is not null and photo_url is not null;

-- Preserve public reports when an inactive author's account is removed.
alter table public.reports
  drop constraint if exists reports_user_id_fkey;
alter table public.reports
  add constraint reports_user_id_fkey
  foreign key (user_id) references auth.users(id) on delete set null;

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

do $$
declare
  existing_job record;
begin
  for existing_job in
    select jobid from cron.job where jobname = 'urbaneye-data-retention'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;
end;
$$;

select cron.schedule(
  'urbaneye-data-retention',
  '0 4 * * *',
  $job$
    select net.http_post(
      url := (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'urbaneye_project_url'
      ) || '/functions/v1/data-retention',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'urbaneye_retention_secret'
        )
      ),
      body := '{}'::jsonb
    );
  $job$
);
