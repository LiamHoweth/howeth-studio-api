-- Product isolation in both directions, an append-only staff audit, and feedback erasure
-- (docs/ELEVENWARD_DB_ROLES.md).
--
-- 1. `studio_app` is a NOLOGIN group role for the other products' routes (STUDIO_DATABASE_URL): DML on the
--    `public` schema's tables, read-only `schema_migrations`, and nothing in the `elevenward` schema (no USAGE,
--    so no table, view, sequence or function there is reachable).
-- 2. The shared feedback inbox gets row-level security: every role except the table owner (the migrating role,
--    which also owns elevenward.feedback_inbox, so that view keeps working) sees and writes only rows whose
--    product is not 'elevenward'. studio_app therefore cannot read, add, change or delete Elevenward feedback.
-- 3. elevenward.staff_actions becomes append-only for every role except its owner: rows can be read and added,
--    deleted only once past the 24-month retention period, and never updated. elevenward_app loses UPDATE on it.
-- 4. Elevenward feedback erasure and retention without DELETE on the inbox view:
--    * elevenward.erase_feedback_submission(uuid) blanks the contact email, message and diagnostics of one
--      Elevenward row (fixed values, nothing else), for a player's erasure request;
--    * elevenward.feedback_expired lists Elevenward rows older than 12 months; elevenward_app may DELETE through
--      it, so the Elevenward retention purge also covers the inbox when the shared purge runs as studio_app.
--
-- Roles are cluster-wide. If the migrating user cannot create roles, studio_app is not created and a NOTICE
-- says so; `SELECT public.apply_studio_role_grants();` applies the grants after someone with CREATEROLE has
-- created it. Re-running either grant function is harmless. No rows are rewritten and no ownership changes.

-- Nothing in the elevenward schema is reachable through PUBLIC; elevenward_app keeps its explicit grant.
REVOKE ALL ON SCHEMA elevenward FROM PUBLIC;

-- 2. Row-level security on the shared inbox. The owner bypasses it (no FORCE), so migrations, the owner
-- connection and the elevenward.feedback_inbox view (owned by the same role) behave exactly as before.
ALTER TABLE public.feedback_submissions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS feedback_other_products ON public.feedback_submissions;
CREATE POLICY feedback_other_products ON public.feedback_submissions
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (product <> 'elevenward')
  WITH CHECK (product <> 'elevenward');

-- 3. Append-only staff audit for every role but the owner.
ALTER TABLE elevenward.staff_actions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS staff_actions_read ON elevenward.staff_actions;
DROP POLICY IF EXISTS staff_actions_append ON elevenward.staff_actions;
DROP POLICY IF EXISTS staff_actions_expire ON elevenward.staff_actions;
CREATE POLICY staff_actions_read ON elevenward.staff_actions FOR SELECT TO PUBLIC USING (true);
CREATE POLICY staff_actions_append ON elevenward.staff_actions FOR INSERT TO PUBLIC
  WITH CHECK (created_at >= now() - interval '1 minute');
CREATE POLICY staff_actions_expire ON elevenward.staff_actions FOR DELETE TO PUBLIC
  USING (created_at < now() - interval '24 months');

ALTER TABLE elevenward.staff_actions DROP CONSTRAINT IF EXISTS staff_actions_action_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_action_check CHECK (action IN (
  'content_release_created', 'content_release_published', 'content_release_rollback',
  'username_report_resolved',
  'feedback_inbox_viewed', 'feedback_status_changed', 'feedback_erased',
  'staff_signed_in', 'staff_signed_out', 'staff_sign_in_failed',
  'staff_created', 'staff_role_changed', 'staff_disabled', 'staff_enabled', 'staff_mfa_reset'
));

-- 4a. Erasure of one Elevenward ticket's personal data. SECURITY DEFINER so elevenward_app needs no UPDATE on
-- the message or contact columns; the values are fixed and the row must be an Elevenward row.
CREATE OR REPLACE FUNCTION elevenward.erase_feedback_submission(p_id uuid)
  RETURNS TABLE (erased_id uuid, had_contact_email boolean, had_message boolean, erased_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_had_contact boolean;
  v_had_message boolean;
BEGIN
  SELECT f.contact_email IS NOT NULL, f.message <> '[erased on request]'
    INTO v_had_contact, v_had_message
    FROM public.feedback_submissions f
   WHERE f.id = p_id AND f.product = 'elevenward'
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.feedback_submissions f
     SET contact_email = NULL, message = '[erased on request]', diagnostics = '{}'::jsonb, updated_at = now()
   WHERE f.id = p_id AND f.product = 'elevenward';
  RETURN QUERY SELECT p_id, v_had_contact, v_had_message, now();
END
$$;
REVOKE ALL ON FUNCTION elevenward.erase_feedback_submission(uuid) FROM PUBLIC;

-- 4b. Expired Elevenward feedback, the only inbox rows elevenward_app may delete.
CREATE OR REPLACE VIEW elevenward.feedback_expired
  WITH (security_barrier = true) AS
  SELECT id, product, created_at
  FROM public.feedback_submissions
  WHERE product = 'elevenward' AND created_at < now() - interval '12 months'
  WITH CASCADED CHECK OPTION;

COMMENT ON VIEW elevenward.feedback_expired IS
  'Elevenward feedback rows past the 12-month retention period. elevenward_app may SELECT and DELETE here (retention purge) and nothing else.';

-- The Elevenward role: migration 018's grants, plus the erasure function and the expired view, minus UPDATE on
-- the staff audit. scripts/migrate.js calls this after every run.
CREATE OR REPLACE FUNCTION elevenward.apply_app_role_grants() RETURNS boolean
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'elevenward_app') THEN
    RAISE NOTICE 'elevenward_app does not exist; create it (CREATE ROLE elevenward_app NOLOGIN) and run this again';
    RETURN false;
  END IF;
  GRANT USAGE ON SCHEMA elevenward TO elevenward_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA elevenward TO elevenward_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA elevenward TO elevenward_app;
  -- Views are covered by ALL TABLES and by default privileges, so each gets exactly its own grant here.
  REVOKE ALL ON elevenward.feedback_inbox FROM elevenward_app;
  GRANT SELECT, INSERT ON elevenward.feedback_inbox TO elevenward_app;
  GRANT UPDATE (status, updated_at) ON elevenward.feedback_inbox TO elevenward_app;
  REVOKE ALL ON elevenward.feedback_expired FROM elevenward_app;
  GRANT SELECT, DELETE ON elevenward.feedback_expired TO elevenward_app;
  -- The staff audit is append-only (row-level security also refuses updates and early deletes).
  REVOKE UPDATE ON elevenward.staff_actions FROM elevenward_app;
  GRANT EXECUTE ON FUNCTION elevenward.erase_feedback_submission(uuid) TO elevenward_app;
  REVOKE ALL ON FUNCTION elevenward.apply_app_role_grants() FROM elevenward_app;
  GRANT SELECT ON public.schema_migrations TO elevenward_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA elevenward GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO elevenward_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA elevenward GRANT USAGE, SELECT ON SEQUENCES TO elevenward_app;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION elevenward.apply_app_role_grants() FROM PUBLIC;

-- 1. The other products' role.
CREATE OR REPLACE FUNCTION public.apply_studio_role_grants() RETURNS boolean
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'studio_app') THEN
    RAISE NOTICE 'studio_app does not exist; create it (CREATE ROLE studio_app NOLOGIN) and run this again';
    RETURN false;
  END IF;
  GRANT USAGE ON SCHEMA public TO studio_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO studio_app;
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.schema_migrations FROM studio_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO studio_app;
  -- Nothing of Elevenward: no schema USAGE, so no table, view, sequence or function there.
  REVOKE ALL ON SCHEMA elevenward FROM studio_app;
  REVOKE ALL ON ALL TABLES IN SCHEMA elevenward FROM studio_app;
  REVOKE ALL ON FUNCTION public.apply_studio_role_grants() FROM studio_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO studio_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO studio_app;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.apply_studio_role_grants() FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'studio_app') THEN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole)) THEN
      CREATE ROLE studio_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    ELSE
      RAISE NOTICE 'migration 019: % cannot create roles; studio_app was not created (docs/ELEVENWARD_DB_ROLES.md)', current_user;
    END IF;
  END IF;
  PERFORM public.apply_studio_role_grants();
  PERFORM elevenward.apply_app_role_grants();
END
$$;
