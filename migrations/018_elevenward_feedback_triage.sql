-- Elevenward feedback triage through per-person staff accounts (docs/ELEVENWARD_STAFF_IDENTITY.md).
--
-- The studio console reads and triages Elevenward rows of the shared feedback inbox through
-- /v1/elevenward/admin/feedback, so every read and status change is audited against the staff member.
-- That route runs on the scoped elevenward_app role (migration 016), which so far could only SELECT and
-- INSERT through elevenward.feedback_inbox. It now may also UPDATE the status and updated_at columns
-- through the view: never the message, contact email, product or any other column, never DELETE, and
-- never another product's rows (the view's WHERE and WITH CASCADED CHECK OPTION still apply).
--
-- The audit vocabulary gains the two triage actions. No rows are rewritten.

ALTER TABLE elevenward.staff_actions DROP CONSTRAINT IF EXISTS staff_actions_action_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_action_check CHECK (action IN (
  'content_release_created', 'content_release_published', 'content_release_rollback',
  'username_report_resolved',
  'feedback_inbox_viewed', 'feedback_status_changed',
  'staff_signed_in', 'staff_signed_out', 'staff_sign_in_failed',
  'staff_created', 'staff_role_changed', 'staff_disabled', 'staff_enabled', 'staff_mfa_reset'
));
ALTER TABLE elevenward.staff_actions DROP CONSTRAINT IF EXISTS staff_actions_resource_type_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_resource_type_check CHECK (
  resource_type IN ('content_release', 'username_report', 'staff_user', 'feedback_inbox', 'feedback_submission')
);

-- Same grants as migration 016, plus column-level UPDATE on the view's status and updated_at.
-- scripts/migrate.js calls this after every run, so the grant survives later migrations.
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
  -- The view is the only way to the shared inbox: read, add, and change the triage status only.
  REVOKE ALL ON elevenward.feedback_inbox FROM elevenward_app;
  GRANT SELECT, INSERT ON elevenward.feedback_inbox TO elevenward_app;
  GRANT UPDATE (status, updated_at) ON elevenward.feedback_inbox TO elevenward_app;
  REVOKE ALL ON FUNCTION elevenward.apply_app_role_grants() FROM elevenward_app;
  GRANT SELECT ON public.schema_migrations TO elevenward_app;
  -- Tables and sequences the migrating owner creates later in the schema get the same grants.
  ALTER DEFAULT PRIVILEGES IN SCHEMA elevenward GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO elevenward_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA elevenward GRANT USAGE, SELECT ON SEQUENCES TO elevenward_app;
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION elevenward.apply_app_role_grants() FROM PUBLIC;

SELECT elevenward.apply_app_role_grants();
