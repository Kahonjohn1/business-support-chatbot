create or replace function public.prevent_marque_task_owner_change()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.user_id is distinct from old.user_id then
    raise exception 'task owner cannot be changed'
      using errcode = '42501';
  end if;

  return new;
end;
$function$;

alter function public.prevent_marque_task_owner_change() owner to postgres;
revoke all on function public.prevent_marque_task_owner_change()
  from public, anon, authenticated, service_role;

drop trigger if exists tasks_prevent_owner_change on public.tasks;
create trigger tasks_prevent_owner_change
  before update of user_id on public.tasks
  for each row execute function public.prevent_marque_task_owner_change();
