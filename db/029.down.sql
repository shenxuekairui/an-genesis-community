LOCK TABLE review_rejections,review_rejection_undos IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM review_rejections) OR EXISTS (SELECT FROM review_rejection_undos) THEN
    RAISE EXCEPTION 'Cannot roll back nonempty review rejections';
  END IF;
END $$;
DROP TABLE review_rejection_undos;
DROP TABLE review_rejections;
