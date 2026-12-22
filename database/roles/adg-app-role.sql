-- ADG application role (B01 database-standards §1: migrator/owner role + DML-only app role).
--
-- Opt-in. Nothing runs this automatically, and a deployment that never runs it keeps working
-- exactly as before: one owner role (today `adg`) migrates and serves.
--
-- Run it connected to the ADG database AS THE ROLE THAT OWNS THE SCHEMA AND RUNS MIGRATIONS
-- (that role is the migrator), AFTER the first `alembic upgrade head` (it revokes on
-- alembic_version, and ALTER DEFAULT PRIVILEGES covers only tables that role creates later).
-- It is idempotent: re-run it after any migration that adds an append-only table. Then:
--   1. give the app role a login:   ALTER ROLE adg_app LOGIN PASSWORD '<secret>';
--   2. point the API at it:         ADG_DATABASE_URL=postgresql+psycopg://adg_app:...@host/db
--   3. keep migrating as the owner: ADG_MIGRATION_DATABASE_URL=postgresql+psycopg://adg:...@host/db
--      Alembic migrates through it, and `python -m app.demo_mode reset` runs entirely through
--      it (migrate, wipe, ingest), because the wipe truncates. Both URLs must name the same
--      host, port and database (app/config.py refuses otherwise).
-- Creating the role needs CREATEROLE; without it, have an administrator run
-- `CREATE ROLE adg_app NOLOGIN;` first. The script then only grants.
--
-- What the app role gets: SELECT, INSERT, UPDATE, DELETE on ADG's tables and use of their
-- sequences; no ownership, so no DDL and no TRUNCATE. On the append-only tables DELETE is
-- revoked. UPDATE stays granted on them because the API takes row locks there
-- (`SELECT ... FOR UPDATE` needs UPDATE privilege): the governance chain head
-- (app/governance/repository.py) and the one permitted supersession update of
-- review_decisions. Their triggers refuse every other UPDATE and every DELETE, for the owner
-- too (0008_governance_model). Revoking UPDATE needs the chain-head lock moved to an
-- advisory lock first (follow-up, docs/ebm/B08-alignment.md).

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'adg_app') THEN
        CREATE ROLE adg_app NOLOGIN;
    END IF;
    EXECUTE format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO adg_app', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO adg_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO adg_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO adg_app;
-- Tables and sequences later migrations create (as this same owner role) get the same grants.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO adg_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO adg_app;

-- Append-only tables (database-standards §6).
REVOKE DELETE, TRUNCATE ON governance_audit_events, review_decisions FROM adg_app;
-- Readiness reads the migration revision; only the migrator writes it.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON alembic_version FROM adg_app;
