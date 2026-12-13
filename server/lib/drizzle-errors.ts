/**
 * drizzle-orm 0.44+ wraps every failed query in DrizzleQueryError, whose
 * message is "Failed query: <the SQL> params: <the values>" and whose
 * `cause` is the real Postgres error.
 *
 * Two problems for UniteFix:
 *   - code throughout checks the Postgres error itself (e.code === '23505'
 *     for "already exists", e.detail, e.constraint): on the wrapper those are
 *     undefined, so the checks would silently stop working;
 *   - the parameters (phone numbers, emails, hashes) would land in logs and
 *     in some error replies.
 *
 * So the wrapper is taken off where drizzle makes it, once: callers get the
 * Postgres error exactly as before the upgrade. Imported by server/db.ts.
 */

import { PgPreparedQuery } from 'drizzle-orm/pg-core';
import { DrizzleQueryError } from 'drizzle-orm/errors';

const proto = PgPreparedQuery.prototype as any;
if (typeof proto.queryWithCache === 'function' && !proto.__unwrapsQueryErrors) {
    const original = proto.queryWithCache;
    proto.queryWithCache = async function (this: unknown, ...args: unknown[]) {
        try {
            return await original.apply(this, args);
        } catch (e) {
            if (e instanceof DrizzleQueryError && e.cause) throw e.cause;
            throw e;
        }
    };
    proto.__unwrapsQueryErrors = true;
}

/** For the test: true once the unwrapping is in place. */
export const drizzleErrorsUnwrapped = () => !!proto.__unwrapsQueryErrors;
