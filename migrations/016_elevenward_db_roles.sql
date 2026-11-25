-- Database-level product isolation for Elevenward (docs/ELEVENWARD_DB_ROLES.md).
--
-- `elevenward_app` is a NOLOGIN group role with DML on the `elevenward` schema only. The API can connect
-- through a LOGIN member of it (ELEVENWARD_DATABASE_URL) instead of the owner role, so a bug or a leaked
-- Elevenward connection string cannot read or change other studio products' tables or the schema. The
-- migrating owner role keeps all DDL; this migration transfers no ownership and rewrites no rows.
--
-- Two shared objects need explicit access:
--   * public.feedback_submissions (the shared inbox): reached only through elevenward.feedback_inbox, an
--     auto-updatable view limited to product = 'elevenward' WITH CHECK OPTION. The role gets SELECT and
--     INSERT on the view and nothing on the table.
--   * public.schema_migrations: SELECT only, for the readiness probe's migration level.
--
-- Roles are cluster-wide. If the migrating user cannot create roles, the role is not created and a NOTICE
-- says so; the view is still created, and `SELECT elevenward.apply_app_role_grants();` applies the grants
-- after someone with CREATEROLE has created the role. Re-running it is harmless.

CREATE OR REPLACE VIEW elevenward.feedback_inbox
  WITH (security_barrier = true) AS
  SELECT id, category, message, contact_email, source, platform, app_version, status,
         created_at, updated_at, product, support_code, diagnostics
  FROM public.feedback_submissions
  WHERE product = 'elevenward'
  WITH CASCADED CHECK OPTION;

COMMENT ON VIEW elevenward.feedback_inbox IS
  'Elevenward rows of the shared feedback inbox. elevenward_app may SELECT and INSERT here and has no access to public.feedback_submissions.';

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
  -- The view is the only way to the shared inbox: no UPDATE or DELETE through it either.
  REVOKE ALL ON elevenward.feedback_inbox FROM elevenward_app;
  GRANT SELECT, INSERT ON elevenward.feedback_inbox TO elevenward_app;
  REVOKE ALL ON FUNCTION elevenward.apply_app_role_grants() FROM elevenward_app;
  GRANT SELECT ON public.schema_migrations TO elevenward_app;
  -- Tables and sequences the migrating owner creates later in the schema get the same grants.
  ALTER DEFAULT PRIVILEGES IN SCHEMA elevenward GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO elevenward_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA elevenward GRANT USAGE, SELECT ON SEQUENCES TO elevenward_app;
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION elevenward.apply_app_role_grants() FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'elevenward_app') THEN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolcreaterole)) THEN
      CREATE ROLE elevenward_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    ELSE
      RAISE NOTICE 'migration 016: % cannot create roles; elevenward_app was not created (docs/ELEVENWARD_DB_ROLES.md)', current_user;
    END IF;
  END IF;
  PERFORM elevenward.apply_app_role_grants();
END
$$;
