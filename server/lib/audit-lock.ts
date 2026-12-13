/**
 * The audit log is append-only.
 *
 * A trigger refuses UPDATE, DELETE and TRUNCATE on audit_logs, whatever
 * database user the app connects as (on Render that's the table's owner, so
 * REVOKE alone wouldn't hold). Someone who got the app to run SQL still can't
 * rewrite or erase the record of what they did.
 *
 * Genuine maintenance (rare, by a person, on purpose):
 *   BEGIN; SET LOCAL unitefix.audit_maintenance = 'on'; DELETE ...; COMMIT;
 *
 * Installed at startup in production (AUDIT_LOG_LOCK=0 removes it again), or
 * anywhere with AUDIT_LOG_LOCK=1. Test databases leave it off, because the
 * test suites clean up the audit rows they create.
 */

export const AUDIT_LOCK_INSTALL = `
CREATE OR REPLACE FUNCTION audit_logs_append_only() RETURNS trigger AS $$
BEGIN
  IF current_setting('unitefix.audit_maintenance', true) = 'on' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_logs_no_change ON audit_logs;
CREATE TRIGGER audit_logs_no_change BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_append_only();
DROP TRIGGER IF EXISTS audit_logs_no_truncate ON audit_logs;
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_append_only();
`;

export const AUDIT_LOCK_REMOVE = `
DROP TRIGGER IF EXISTS audit_logs_no_change ON audit_logs;
DROP TRIGGER IF EXISTS audit_logs_no_truncate ON audit_logs;
`;

/** 'install' | 'remove' | null (leave as it is). */
export function auditLockAction(env = process.env): 'install' | 'remove' | null {
    if (env.AUDIT_LOG_LOCK === '1') return 'install';
    if (env.AUDIT_LOG_LOCK === '0') return 'remove';
    return env.NODE_ENV === 'production' ? 'install' : null;
}
