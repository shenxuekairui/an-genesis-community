// A statement sees one observation time. The host may resume hours after
// the deadline, but downtime after that deadline is not model execution.
export const modelElapsedMsSql =
  'greatest(0,floor(1000*extract(epoch FROM (least(statement_timestamp(),deadline)-started_at))))::bigint'
