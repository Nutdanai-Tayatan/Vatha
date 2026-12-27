begin;

alter table public.vatha_calls
    add column source text not null default 'windows',
    drop constraint vatha_calls_engine_check,
    drop constraint vatha_calls_transcript_status_check,
    add constraint vatha_calls_source_format check (
        (source = 'windows' and engine = 'soniox/stt-rt-v6' and transcript_status in ('complete', 'partial'))
        or (source = 'android' and engine = 'recording-only' and transcript_status = 'not_requested'
            and segments = '[]'::jsonb)
    );

update storage.buckets set allowed_mime_types = array['audio/ogg', 'audio/wav']
where id = 'vatha-call-audio';

alter policy vatha_owner_can_upload_call_audio on storage.objects
with check (bucket_id = 'vatha-call-audio' and exists (
    select 1 from public.vatha_calls c
    where c.owner_id = (select auth.uid()) and c.status = 'uploading'
      and name in (
          c.workspace_id || '/' || c.owner_id || '/' || c.id || case c.source when 'android' then '/mic.wav' else '/mic.ogg' end,
          c.workspace_id || '/' || c.owner_id || '/' || c.id || case c.source when 'android' then '/media.wav' else '/windows.ogg' end
      )
));

alter policy vatha_member_can_listen_to_call on storage.objects
using (bucket_id = 'vatha-call-audio' and exists (
    select 1 from public.vatha_calls c
    where c.status = 'ready' and name in (
          c.workspace_id || '/' || c.owner_id || '/' || c.id || case c.source when 'android' then '/mic.wav' else '/mic.ogg' end,
          c.workspace_id || '/' || c.owner_id || '/' || c.id || case c.source when 'android' then '/media.wav' else '/windows.ogg' end
    )
));

create function public.vatha_begin_android_recording(
    p_id uuid, p_workspace_id uuid, p_started_at timestamptz, p_duration_ms integer
) returns void language plpgsql security definer set search_path = '' as $$
begin
    if auth.uid() is null or not exists (
        select 1 from public.vatha_members where workspace_id = p_workspace_id and user_id = auth.uid()
    ) then
        raise exception 'Workspace access required' using errcode = '42501';
    end if;
    insert into public.vatha_calls (id, workspace_id, owner_id, started_at, duration_ms, source, engine, transcript_status, segments)
    values (p_id, p_workspace_id, auth.uid(), p_started_at, p_duration_ms, 'android', 'recording-only', 'not_requested', '[]')
    on conflict (id) do nothing;
    if not exists (
        select 1 from public.vatha_calls
        where id = p_id and workspace_id = p_workspace_id and owner_id = auth.uid() and source = 'android'
    ) then
        raise exception 'Call access required' using errcode = '42501';
    end if;
end;
$$;

revoke all on function public.vatha_begin_android_recording(uuid, uuid, timestamptz, integer)
from public, anon, authenticated;
grant execute on function public.vatha_begin_android_recording(uuid, uuid, timestamptz, integer) to authenticated;

create or replace function public.vatha_complete_call(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
    call_row public.vatha_calls%rowtype;
    object_prefix text;
    mic_name text;
    second_name text;
    minimum_size integer;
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
    mic_name := case call_row.source when 'android' then 'mic.wav' else 'mic.ogg' end;
    second_name := case call_row.source when 'android' then 'media.wav' else 'windows.ogg' end;
    minimum_size := case call_row.source when 'android' then 44 else 0 end;
    if (select count(*) from storage.objects
        where bucket_id = 'vatha-call-audio'
          and name in (object_prefix || mic_name, object_prefix || second_name)
          and (metadata->>'size')::bigint > minimum_size) <> 2 then
        raise exception 'Both audio tracks are required' using errcode = '22023';
    end if;
    update public.vatha_calls set status = 'ready', saved_at = now() where id = p_id;
end;
$$;

commit;
