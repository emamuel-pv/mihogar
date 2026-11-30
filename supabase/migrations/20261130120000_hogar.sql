-- Mi Hogar: tablas propias dentro del proyecto de Supabase de YouWallet.
-- Se aplica a mano en el SQL Editor de Supabase (la integración de GitHub de ese proyecto es del repo youwallet).

-- 1) Datos de la app: igual que "registros" de YouWallet, pero aparte.
create table if not exists public.hogar_registros (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  coll text not null,
  id text not null,
  data jsonb,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, coll, id)
);
create index if not exists hogar_registros_user_updated on public.hogar_registros (user_id, updated_at);
alter table public.hogar_registros enable row level security;

drop policy if exists "hogar_registros: ver los propios" on public.hogar_registros;
create policy "hogar_registros: ver los propios" on public.hogar_registros
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "hogar_registros: crear los propios" on public.hogar_registros;
create policy "hogar_registros: crear los propios" on public.hogar_registros
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "hogar_registros: cambiar los propios" on public.hogar_registros;
create policy "hogar_registros: cambiar los propios" on public.hogar_registros
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "hogar_registros: borrar los propios" on public.hogar_registros;
create policy "hogar_registros: borrar los propios" on public.hogar_registros
  for delete to authenticated using ((select auth.uid()) = user_id);

revoke all on public.hogar_registros from anon;
grant select, insert, update, delete on public.hogar_registros to authenticated;

-- La hora de cambio la pone el servidor (misma función que usa YouWallet).
create or replace function public.registros_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists hogar_registros_touch on public.hogar_registros;
create trigger hogar_registros_touch
  before insert or update on public.hogar_registros
  for each row execute function public.registros_touch();

-- 2) Qué chat de Telegram pertenece a qué cuenta. Lo escribe solo el bot (service role).
create table if not exists public.hogar_telegram (
  chat_id bigint primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  nombre text,
  created_at timestamptz not null default now()
);
alter table public.hogar_telegram enable row level security;
drop policy if exists "hogar_telegram: ver los propios" on public.hogar_telegram;
create policy "hogar_telegram: ver los propios" on public.hogar_telegram
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "hogar_telegram: quitar los propios" on public.hogar_telegram;
create policy "hogar_telegram: quitar los propios" on public.hogar_telegram
  for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on public.hogar_telegram from anon, authenticated;
grant select, delete on public.hogar_telegram to authenticated;

-- 3) Códigos de un solo uso para vincular Telegram (duran 15 minutos).
create table if not exists public.hogar_telegram_codes (
  code text primary key check (char_length(code) between 6 and 16),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  expires_at timestamptz not null default now() + interval '15 minutes'
);
alter table public.hogar_telegram_codes enable row level security;
drop policy if exists "hogar_telegram_codes: crear los propios" on public.hogar_telegram_codes;
create policy "hogar_telegram_codes: crear los propios" on public.hogar_telegram_codes
  for insert to authenticated with check ((select auth.uid()) = user_id and expires_at <= now() + interval '15 minutes');
revoke all on public.hogar_telegram_codes from anon, authenticated;
grant insert on public.hogar_telegram_codes to authenticated;

-- 4) Mensajes de Telegram ya procesados (para no registrar dos veces si Telegram reintenta).
create table if not exists public.hogar_telegram_updates (
  update_id bigint primary key,
  created_at timestamptz not null default now()
);
alter table public.hogar_telegram_updates enable row level security;
revoke all on public.hogar_telegram_updates from anon, authenticated;
