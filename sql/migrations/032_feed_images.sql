ALTER TABLE feeds
  ADD COLUMN attachment_ids bigint[] NOT NULL DEFAULT '{}'::bigint[],
  DROP CONSTRAINT feeds_body_check,
  ADD CONSTRAINT feeds_body_check CHECK (
    char_length(body) <= 4000
    AND cardinality(attachment_ids) <= 9
    AND (char_length(body) >= 1 OR cardinality(attachment_ids) >= 1)
  );

CREATE FUNCTION public.qm_apply_feed(
  p_event_id bigint, p_author_id bigint, p_author_type text, p_body text, p_visibility text,
  p_attachment_ids bigint[]
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE v_id bigint;
BEGIN
  INSERT INTO feeds (author_id, author_type, body, visibility, attachment_ids)
  VALUES (p_author_id, p_author_type, p_body, p_visibility, p_attachment_ids)
  RETURNING id INTO v_id;
  UPDATE events SET seq = v_id, aggregate_id = v_id WHERE id = p_event_id;
  RETURN v_id;
END;
$fn$;

REVOKE ALL ON FUNCTION public.qm_apply_feed(bigint,bigint,text,text,text,bigint[]) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qqmini_app') THEN
    GRANT EXECUTE ON FUNCTION public.qm_apply_feed(bigint,bigint,text,text,text,bigint[]) TO qqmini_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_writer') THEN
    GRANT EXECUTE ON FUNCTION public.qm_apply_feed(bigint,bigint,text,text,text,bigint[]) TO mcp_writer;
  END IF;
END $$;
