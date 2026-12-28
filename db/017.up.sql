-- Append-only event stream per space. No mutable "current" row to drift.
CREATE TABLE sample_events (
  space_id uuid NOT NULL REFERENCES spaces,
  ordinal integer NOT NULL CHECK (ordinal>0),
  previous integer GENERATED ALWAYS AS (nullif(ordinal-1,0)) STORED,
  event_id uuid NOT NULL,
  author_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT statement_timestamp() CHECK (isfinite(committed_at)),
  snapshot jsonb NOT NULL,
  PRIMARY KEY(space_id,event_id),
  UNIQUE(space_id,ordinal),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,previous) REFERENCES sample_events(space_id,ordinal),
  FOREIGN KEY(space_id,author_id) REFERENCES space_authors(space_id,id),
  CHECK ((snapshot->>'eventId'=event_id::text AND jsonb_typeof(snapshot->'outputs')='array'
    AND jsonb_array_length(snapshot->'outputs') BETWEEN 1 AND 128
    AND snapshot#>>'{command,action}' IN ('create','change','transfer','consume','restore','split','combine')) IS TRUE)
);
CREATE TABLE sample_states (
  space_id uuid NOT NULL,
  sample_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>0),
  previous integer GENERATED ALWAYS AS (nullif(version-1,0)) STORED,
  event_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 128),
  PRIMARY KEY(space_id,sample_id,version),
  UNIQUE(space_id,event_id,position),
  UNIQUE(space_id,event_id,sample_id),
  FOREIGN KEY(space_id,event_id) REFERENCES sample_events,
  FOREIGN KEY(space_id,sample_id,previous) REFERENCES sample_states
);
CREATE TABLE sample_parents (
  space_id uuid NOT NULL,
  event_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 128),
  sample_id uuid NOT NULL,
  version integer NOT NULL,
  PRIMARY KEY(space_id,event_id,position),
  UNIQUE(space_id,event_id,sample_id),
  FOREIGN KEY(space_id,event_id) REFERENCES sample_events,
  FOREIGN KEY(space_id,sample_id,version) REFERENCES sample_states
);
CREATE INDEX sample_children ON sample_parents(space_id,sample_id,version);
ALTER TABLE sample_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample_parents ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON sample_events USING (space_id=current_space()) WITH CHECK (space_id=current_space());
CREATE POLICY scope ON sample_states USING (space_id=current_space()) WITH CHECK (space_id=current_space());
CREATE POLICY scope ON sample_parents USING (space_id=current_space()) WITH CHECK (space_id=current_space());
GRANT SELECT, INSERT ON sample_events,sample_states,sample_parents TO eln_app;

-- A caller with INSERT on projections cannot attach another child or parent.
CREATE FUNCTION check_sample_projection() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE doc jsonb; pin jsonb;
BEGIN
  SELECT snapshot INTO doc FROM public.sample_events
    WHERE space_id=NEW.space_id AND event_id=NEW.event_id;
  IF TG_TABLE_NAME='sample_states' THEN
    pin := doc->'outputs'->(NEW.position-1);
  ELSIF doc#>>'{command,action}'='split' AND NEW.position=1 THEN
    pin := doc#>'{command,parent}';
  ELSIF doc#>>'{command,action}'='combine' THEN
    pin := doc#>'{command,parents}'->(NEW.position-1);
  END IF;
  IF pin->>'sampleId' IS DISTINCT FROM NEW.sample_id::text OR pin->'version' IS DISTINCT FROM to_jsonb(NEW.version) THEN
    RAISE EXCEPTION 'Sample projection mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER match_sample BEFORE INSERT ON sample_states
  FOR EACH ROW EXECUTE FUNCTION check_sample_projection();
CREATE TRIGGER match_parent BEFORE INSERT ON sample_parents
  FOR EACH ROW EXECUTE FUNCTION check_sample_projection();


CREATE FUNCTION index_sample_event() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  cmd jsonb := NEW.snapshot->'command';
  action text := cmd->>'action';
  outputs jsonb := NEW.snapshot->'outputs';
  parents jsonb;
  pin jsonb;
  head jsonb;
  origin jsonb;
  expected jsonb;
  target jsonb;
  idx integer;
BEGIN
  -- Multi-row INSERT can satisfy a self-FK while processing events in
  -- reverse order. Only a projected predecessor can establish a valid head.
  IF NEW.ordinal>1 AND NOT EXISTS (
    SELECT FROM public.sample_events e JOIN public.sample_states s USING(space_id,event_id)
    WHERE e.space_id=NEW.space_id AND e.ordinal=NEW.ordinal-1 AND s.position=1
  ) THEN RAISE EXCEPTION 'Unprojected predecessor' USING ERRCODE='23514'; END IF;
  IF action IN ('change','transfer','consume','restore') AND
    (jsonb_typeof(cmd->'reason')='string' AND char_length(cmd->>'reason') BETWEEN 1 AND 4096
     AND (cmd->>'reason') ~ '[^[:space:]]') IS NOT TRUE THEN
    RAISE EXCEPTION 'Missing sample reason' USING ERRCODE='23514';
  END IF;
  IF action='split' THEN
    parents := jsonb_build_array(cmd->'parent');
  ELSIF action='combine' THEN
    parents := cmd->'parents';
  ELSE
    parents := '[]'::jsonb;
  END IF;
  IF (jsonb_array_length(outputs)=CASE WHEN action='split' THEN jsonb_array_length(cmd->'children') ELSE 1 END
    AND (action<>'combine' OR jsonb_array_length(parents) BETWEEN 2 AND 128)
    AND (action<>'consume' OR cmd->'confirmed'='true'::jsonb)) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid sample command' USING ERRCODE='23514';
  END IF;
  -- Bind inputs before inserting outputs. A future, stale or consumed
  -- parent must never form a new edge.
  FOR pin IN SELECT value FROM jsonb_array_elements(parents) LOOP
    SELECT e.snapshot->'outputs'->(s.position-1) INTO head
      FROM public.sample_states s JOIN public.sample_events e USING(space_id,event_id)
      WHERE s.space_id=NEW.space_id AND s.sample_id=(pin->>'sampleId')::uuid AND e.ordinal<NEW.ordinal
      ORDER BY s.version DESC LIMIT 1;
    IF (head->'version'=pin->'version' AND head->'consumed'='false'::jsonb) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid sample parent' USING ERRCODE='23514';
    END IF;
  END LOOP;
  INSERT INTO public.sample_parents(space_id,event_id,position,sample_id,version)
    SELECT NEW.space_id,NEW.event_id,n,(p->>'sampleId')::uuid,(p->>'version')::integer
    FROM jsonb_array_elements(parents) WITH ORDINALITY AS pins(p,n);
  FOR idx IN 0..jsonb_array_length(outputs)-1 LOOP
    target := outputs->idx;
    expected := CASE WHEN action='split' THEN cmd->'children'->idx ELSE cmd->'value' END;
    IF action IN ('create','split','combine') THEN
      IF target->'version' IS DISTINCT FROM '1'::jsonb THEN
        RAISE EXCEPTION 'New sample must start at version one' USING ERRCODE='23514';
      END IF;
    ELSE
      SELECT e.snapshot->'outputs'->(s.position-1) INTO head
        FROM public.sample_states s JOIN public.sample_events e USING(space_id,event_id)
        WHERE s.space_id=NEW.space_id AND s.sample_id=(target->>'sampleId')::uuid AND e.ordinal<NEW.ordinal
        ORDER BY s.version DESC LIMIT 1;
      IF (head->'sampleId'=cmd#>'{base,sampleId}' AND head->'version'=cmd#>'{base,version}'
        AND target->'version'=to_jsonb((head->>'version')::integer+1)
        AND (action='restore' OR head->'consumed'='false'::jsonb)) IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid sample base' USING ERRCODE='23514';
      END IF;
      IF action='restore' THEN
        SELECT e.snapshot->'outputs'->(s.position-1) INTO origin
          FROM public.sample_states s JOIN public.sample_events e USING(space_id,event_id)
          WHERE s.space_id=NEW.space_id AND s.sample_id=(target->>'sampleId')::uuid
            AND to_jsonb(s.version)=cmd->'fromVersion' AND s.version<(head->>'version')::integer;
        IF origin->'consumed' IS DISTINCT FROM 'false'::jsonb THEN
          RAISE EXCEPTION 'Invalid sample correction' USING ERRCODE='23514';
        END IF;
        expected := origin;
      ELSIF action='consume' THEN
        expected := head;
      END IF;
    END IF;
    IF (target->>'eventId'=NEW.event_id::text AND target->'consumed'=to_jsonb(action='consume')
      AND jsonb_typeof(target->'label')='string' AND jsonb_typeof(target->'state')='string'
      AND target->'label'=expected->'label' AND target->'state'=expected->'state') IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid sample output' USING ERRCODE='23514';
    END IF;
    INSERT INTO public.sample_states(space_id,sample_id,version,event_id,position)
      VALUES(NEW.space_id,(target->>'sampleId')::uuid,(target->>'version')::integer,NEW.event_id,idx+1);
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER index_sample AFTER INSERT ON sample_events
  FOR EACH ROW EXECUTE FUNCTION index_sample_event();
