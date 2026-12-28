-- A compensation owns no new domain objects. The immutable group supplies
-- the original author, ordered row identities, targets and shared run.
CREATE TABLE batch_compensations (
  space_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  ordinal integer NOT NULL,
  operation_id uuid NOT NULL CHECK (operation_id<>batch_id),
  PRIMARY KEY(space_id,batch_id,ordinal),
  UNIQUE(space_id,operation_id),
  FOREIGN KEY(space_id,batch_id,ordinal) REFERENCES batch_groups
);
ALTER TABLE batch_compensations ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope ON batch_compensations USING(space_id=current_space()) WITH CHECK(space_id=current_space());
GRANT SELECT, INSERT ON batch_compensations TO eln_app;

-- Keep the visibility predicate used by record projections and by writes.
-- A compensation is never a restorable trash entry. K7 reads raw history.
CREATE OR REPLACE FUNCTION is_trashed(text,uuid) RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
  SELECT EXISTS (SELECT FROM trash_entries WHERE space_id=current_space() AND kind=$1 AND object_id=$2)
    OR CASE $1
      WHEN 'record' THEN EXISTS (
        SELECT FROM runs r JOIN batch_rows b ON (b.space_id,b.run_id)=(r.space_id,r.id)
          JOIN batch_compensations u ON (u.space_id,u.batch_id,u.ordinal)=(b.space_id,b.batch_id,b.ordinal)
          WHERE r.space_id=current_space() AND r.record_id=$2
        UNION ALL
        SELECT FROM batch_groups g JOIN batch_compensations u USING(space_id,batch_id,ordinal)
          WHERE g.space_id=current_space() AND g.reading_record_id=$2 AND g.ordinal=1)
      WHEN 'sample' THEN EXISTS (
        SELECT FROM batch_rows b JOIN batch_compensations u USING(space_id,batch_id,ordinal)
          WHERE b.space_id=current_space() AND b.sample_id=$2)
      WHEN 'measurement' THEN EXISTS (
        SELECT FROM batch_rows b JOIN batch_compensations u USING(space_id,batch_id,ordinal)
          WHERE b.space_id=current_space() AND b.measurement_id=$2)
      ELSE false END
$$;

CREATE OR REPLACE VIEW visible_analyses WITH (security_invoker=true) AS
  SELECT space_id,analysis_id FROM analysis_inputs
  WHERE space_id=current_space() AND current_user='eln_app'
  GROUP BY space_id,analysis_id HAVING bool_and(record_id IS NOT NULL AND NOT is_trashed('record',record_id)
    AND (kind<>'measurement' OR NOT is_trashed('measurement',input_id)));
