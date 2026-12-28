-- The business role can read history, never delete it or edit a receipt.
-- The login role may call just this operation inside the account transaction.
CREATE FUNCTION purge_trash_record(principal uuid, ticket uuid, handle uuid, subject_id uuid,
  head integer, planned uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  tenant uuid := public.current_space();
  actual uuid[];
  affected bigint;
  consistent boolean;
BEGIN
  IF session_user <> 'eln_identity' OR tenant IS NULL THEN
    RAISE EXCEPTION 'invalid principal' USING ERRCODE='42501';
  END IF;
  PERFORM FROM public.users u JOIN public.sessions s ON s.user_id=u.id
    WHERE u.space_id=tenant AND u.id=principal AND s.id=ticket
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR UPDATE OF u;
  IF NOT FOUND THEN RAISE EXCEPTION 'inactive session' USING ERRCODE='42501'; END IF;

  PERFORM FROM public.trash_entries t JOIN public.records r
    ON (r.space_id,r.id,r.version)=(t.space_id,t.record_id,t.version)
    WHERE t.space_id=tenant AND t.trash_id=handle AND t.kind='record'
      AND t.record_id=subject_id AND t.version=head FOR UPDATE OF t,r;
  IF NOT FOUND OR NOT public.record_consistent(tenant,subject_id)
    OR (SELECT count(*) FROM public.revisions WHERE space_id=tenant AND record_id=subject_id)<>head
    OR EXISTS (SELECT FROM public.record_links WHERE space_id=tenant AND target_id=subject_id)
    OR EXISTS (SELECT FROM public.workflow_pins WHERE space_id=tenant AND record_id=subject_id)
    OR EXISTS (SELECT FROM public.markdown_previews WHERE space_id=tenant AND record_id=subject_id)
    OR EXISTS (SELECT FROM public.folder_records WHERE space_id=tenant AND record_id=subject_id)
    OR EXISTS (SELECT FROM public.runs WHERE space_id=tenant AND record_id=subject_id AND execution='running')
    OR EXISTS (SELECT FROM public.revisions a JOIN public.revisions b
      ON a.space_id=b.space_id AND a.record_id<>b.record_id
      AND (a.operation_id=b.operation_id OR a.id=b.undoes OR a.id=b.restores)
      WHERE a.space_id=tenant AND a.record_id=subject_id)
  THEN RAISE EXCEPTION 'protected record'; END IF;

  -- Imported versions have a remapped author and no operation. Every local
  -- revision must still have its own key. Reject collisions in either direction.
  IF EXISTS (SELECT FROM public.revisions v JOIN public.space_authors a
      ON (a.space_id,a.id)=(v.space_id,v.author_id)
    WHERE v.space_id=tenant AND v.record_id=subject_id AND
      (a.account_id IS NOT NULL) <> EXISTS (SELECT FROM public.operations o
        WHERE o.space_id=tenant AND o.operation_id=v.operation_id))
  THEN RAISE EXCEPTION 'inconsistent history'; END IF;

  -- Derive the permitted set independently. Never retire caller-supplied keys.
  WITH history AS (
    SELECT v.*, jsonb_build_object('recordId',subject_id,'revisionId',v.id,'version',v.version) AS expected
    FROM public.revisions v WHERE v.space_id=tenant AND v.record_id=subject_id
  ), keys AS (
    SELECT o.operation_id, CASE WHEN o.result ? 'items' THEN
        NOT (o.result ? 'recordId') AND jsonb_array_length(o.result->'items')=1
        AND o.result#>'{items,0}' @> v.expected
        AND (o.route='POST /api/v1/record-commands'
          OR (v.action='reference' AND o.route ~ '^POST /api/v1/sources/[0-9a-f-]{36}/links$')
          OR (v.action IN ('undo','compensate') AND o.route='POST /api/v1/revisions/' || v.undoes::text || '/undo'))
      ELSE o.result @> v.expected AND (
        (o.route='POST /api/v1/records' AND v.version=1 AND v.action='create')
        OR (o.route='PATCH /api/v1/records/' || subject_id::text AND v.action IN ('edit','event'))
        OR (o.route='POST /api/v1/revisions/' || v.restores::text || '/restore' AND v.action='restore'))
      END AS valid
    FROM history v JOIN public.operations o ON o.space_id=tenant AND o.operation_id=v.operation_id
    UNION ALL
    SELECT o.operation_id, o.result#>>'{target,kind}'='record' AND o.result#>>'{target,id}'=subject_id::text
      AND o.result->>'trashId' IS NOT NULL AND (o.result#>>'{target,version}')::int BETWEEN 1 AND head
      AND (o.result->>'trashId'<>handle::text OR (o.route='POST /trash' AND o.result#>'{target,version}'=to_jsonb(head)))
      AND ((o.route='POST /trash' AND o.payload#>'{preview,target}'=o.result->'target')
        OR (o.route='POST /trash/' || (o.result->>'trashId') || '/restore' AND o.result->'restored'='true'::jsonb))
    FROM public.operations o WHERE o.space_id=tenant AND (
      o.result->>'trashId'=handle::text OR (o.result#>>'{target,kind}'='record' AND o.result#>>'{target,id}'=subject_id::text)
      OR (o.route='POST /trash' AND o.payload#>>'{preview,target,kind}'='record'
        AND o.payload#>>'{preview,target,id}'=subject_id::text))
  )
  SELECT coalesce(array_agg(operation_id ORDER BY operation_id),'{}'::uuid[]),
    coalesce(bool_and(valid IS TRUE),true) INTO actual,consistent FROM keys;
  IF NOT consistent OR actual IS DISTINCT FROM planned OR EXISTS (
    SELECT FROM public.workflow_versions WHERE space_id=tenant AND operation_id=ANY(actual)
    UNION ALL SELECT FROM public.private_backups WHERE space_id=tenant AND operation_id=ANY(actual))
  THEN RAISE EXCEPTION 'receipt mismatch'; END IF;

  UPDATE public.operations SET route='RETIRED',payload='{}',result='{}'
    WHERE space_id=tenant AND operation_id=ANY(actual);
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected<>cardinality(actual) THEN RAISE EXCEPTION 'incomplete retirement'; END IF;
  DELETE FROM public.record_sources x USING public.revisions v
    WHERE x.space_id=tenant AND v.space_id=tenant AND x.revision_id=v.id AND v.record_id=subject_id;
  DELETE FROM public.events x USING public.revisions v
    WHERE x.space_id=tenant AND v.space_id=tenant AND x.revision_id=v.id AND v.record_id=subject_id;
  DELETE FROM public.record_links x USING public.revisions v
    WHERE x.space_id=tenant AND v.space_id=tenant AND x.revision_id=v.id AND v.record_id=subject_id;
  DELETE FROM public.runs WHERE space_id=tenant AND record_id=subject_id AND execution<>'running';
  DELETE FROM public.trash_entries WHERE space_id=tenant AND trash_id=handle AND record_id=subject_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing membership'; END IF;
  DELETE FROM public.revisions WHERE space_id=tenant AND record_id=subject_id;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected<>head THEN RAISE EXCEPTION 'incomplete history'; END IF;
  DELETE FROM public.records WHERE space_id=tenant AND id=subject_id AND version=head;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing head'; END IF;
END $$;
REVOKE ALL ON FUNCTION purge_trash_record(uuid,uuid,uuid,uuid,integer,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_trash_record(uuid,uuid,uuid,uuid,integer,uuid[]) TO eln_identity;
