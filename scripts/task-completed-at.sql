-- When a task was completed, so the Dashboard can keep a finished area for 30 days.
-- Set by a trigger, so every client (web, mobile, API, AI) is covered. Safe to re-run.
-- Until this is run the app estimates the day. Tasks completed earlier stay null.
alter table public.tasks add column if not exists completed_at timestamptz;

create or replace function public.set_task_completed_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status is distinct from 'completed' then
    new.completed_at := null;
  elsif tg_op = 'INSERT' or old.status is distinct from 'completed' then
    new.completed_at := now();
  end if;
  return new;
end $$;

drop trigger if exists task_completed_at on public.tasks;
create trigger task_completed_at before insert or update of status on public.tasks
  for each row execute function public.set_task_completed_at();
