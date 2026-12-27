create table public.vatha_workspaces (
    id uuid primary key default gen_random_uuid(),
    name text not null
);

create table public.vatha_members (
    workspace_id uuid not null references public.vatha_workspaces,
    user_id uuid not null references auth.users on delete cascade,
    role text not null check (role in ('member', 'admin')),
    primary key (workspace_id, user_id)
);

create table public.vatha_calls (
    id uuid primary key,
    workspace_id uuid not null references public.vatha_workspaces,
    owner_id uuid not null references auth.users,
    started_at timestamptz not null,
    duration_ms integer not null check (duration_ms > 0 and duration_ms <= 3660000),
    engine text not null default 'soniox/stt-rt-v6' check (engine = 'soniox/stt-rt-v6'),
    status text not null default 'uploading' check (status in ('uploading', 'ready')),
    transcript_status text not null check (transcript_status in ('complete', 'partial')),
    segments jsonb not null check (jsonb_typeof(segments) = 'array' and octet_length(segments::text) <= 524288),
    saved_at timestamptz
);

create index vatha_calls_workspace_recent on public.vatha_calls (workspace_id, started_at desc);
create index vatha_members_by_user on public.vatha_members (user_id);

alter table public.vatha_workspaces enable row level security;
alter table public.vatha_members enable row level security;
alter table public.vatha_calls enable row level security;
revoke all on public.vatha_workspaces, public.vatha_members, public.vatha_calls from public, anon, authenticated;
grant select on public.vatha_workspaces, public.vatha_members, public.vatha_calls to authenticated;

create policy vatha_member_can_read_self on public.vatha_members for select to authenticated
using (user_id = (select auth.uid()));

create policy vatha_member_can_read_workspace on public.vatha_workspaces for select to authenticated
using (exists (select 1 from public.vatha_members where workspace_id = vatha_workspaces.id and user_id = (select auth.uid())));

create policy vatha_member_can_read_call on public.vatha_calls for select to authenticated
using (exists (
    select 1 from public.vatha_members m
    where m.workspace_id = vatha_calls.workspace_id and m.user_id = (select auth.uid())
      and (m.role = 'admin' or vatha_calls.owner_id = m.user_id)
));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vatha-call-audio', 'vatha-call-audio', false, 50000000, array['audio/ogg']);

create policy vatha_owner_can_upload_call_audio on storage.objects for insert to authenticated
with check (bucket_id = 'vatha-call-audio' and exists (
    select 1 from public.vatha_calls c
    where c.owner_id = (select auth.uid()) and c.status = 'uploading'
      and name in (
          c.workspace_id || '/' || c.owner_id || '/' || c.id || '/mic.ogg',
          c.workspace_id || '/' || c.owner_id || '/' || c.id || '/windows.ogg'
      )
));

create policy vatha_member_can_listen_to_call on storage.objects for select to authenticated
using (bucket_id = 'vatha-call-audio' and exists (
    select 1 from public.vatha_calls c
    where c.status = 'ready' and name in (
        c.workspace_id || '/' || c.owner_id || '/' || c.id || '/mic.ogg',
        c.workspace_id || '/' || c.owner_id || '/' || c.id || '/windows.ogg'
    )
));

create function public.vatha_begin_call(
    p_id uuid, p_workspace_id uuid, p_started_at timestamptz, p_duration_ms integer,
    p_transcript_status text, p_segments jsonb
) returns void language plpgsql security definer set search_path = '' as $$
begin
    if auth.uid() is null or not exists (
        select 1 from public.vatha_members where workspace_id = p_workspace_id and user_id = auth.uid()
    ) then
        raise exception 'Workspace access required' using errcode = '42501';
    end if;
    insert into public.vatha_calls (id, workspace_id, owner_id, started_at, duration_ms, transcript_status, segments)
    values (p_id, p_workspace_id, auth.uid(), p_started_at, p_duration_ms, p_transcript_status, p_segments)
    on conflict (id) do nothing;
    if not exists (
        select 1 from public.vatha_calls where id = p_id and workspace_id = p_workspace_id and owner_id = auth.uid()
    ) then
        raise exception 'Call access required' using errcode = '42501';
    end if;
end;
$$;

create function public.vatha_complete_call(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
    call_row public.vatha_calls%rowtype;
    object_prefix text;
begin
    select c.* into call_row from public.vatha_calls c
    where c.id = p_id and c.owner_id = auth.uid()
      and exists (select 1 from public.vatha_members m where m.workspace_id = c.workspace_id and m.user_id = auth.uid())
    for update;
    if not found then
        raise exception 'Call access required' using errcode = '42501';
    end if;
    if call_row.status = 'ready' then
        return;
    end if;
    object_prefix := call_row.workspace_id || '/' || call_row.owner_id || '/' || call_row.id || '/';
    if (select count(*) from storage.objects
        where bucket_id = 'vatha-call-audio'
          and name in (object_prefix || 'mic.ogg', object_prefix || 'windows.ogg')
          and (metadata->>'size')::bigint > 0) <> 2 then
        raise exception 'Both audio tracks are required' using errcode = '22023';
    end if;
    update public.vatha_calls set status = 'ready', saved_at = now() where id = p_id;
end;
$$;

revoke all on function public.vatha_begin_call(uuid, uuid, timestamptz, integer, text, jsonb),
    public.vatha_complete_call(uuid) from public, anon, authenticated;
grant execute on function public.vatha_begin_call(uuid, uuid, timestamptz, integer, text, jsonb),
    public.vatha_complete_call(uuid) to authenticated;
