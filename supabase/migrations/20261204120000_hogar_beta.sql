-- Mi Hogar: cuentas que ven funciones en prueba (por ahora, el asistente de audio y fotos dentro de la app).
-- Las cuentas se agregan a mano en el SQL Editor; los correos NO van en este repositorio:
--   insert into public.hogar_beta (user_id) select id from auth.users where lower(email) = '<correo>';

create table if not exists public.hogar_beta (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.hogar_beta enable row level security;

-- Cada cuenta solo puede ver si ella misma está en la lista (la app lo usa para mostrar el asistente).
drop policy if exists "hogar_beta_select_own" on public.hogar_beta;
create policy "hogar_beta_select_own" on public.hogar_beta
  for select to authenticated using (user_id = auth.uid());

grant select on public.hogar_beta to authenticated;
