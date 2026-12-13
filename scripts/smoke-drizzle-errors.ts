/**
 * drizzle-orm 0.45 (security 3.6c): a failed query still reaches the code as
 * the Postgres error (code / detail / constraint), never as drizzle's wrapper
 * whose message carries the SQL and its parameters.
 *
 *   npm run smoke:drizzle-errors
 */

import { eq, sql } from 'drizzle-orm';
import { check, summary, db } from './lib/hub-test-kit';
import { withTransaction } from '../server/lib/transaction';
import { users } from '../shared/schema';
import { drizzleErrorsUnwrapped } from '../server/lib/drizzle-errors';

const stamp = Date.now().toString(36);
const phone = `+917${String(Date.now()).slice(-9)}`;
const secret = `secret-${stamp}@example.test`;
let userId = 0;

async function caught(f: () => Promise<unknown>) { try { await f(); return null; } catch (e) { return e as any; } }

async function main() {
    check('the unwrapping is in place', drizzleErrorsUnwrapped());
    const [u] = await db.insert(users).values({ phone, username: `QA Drizzle ${stamp}`, role: 'user', email: secret } as any).returning();
    userId = u.id;

    const dup = await caught(() => db.insert(users).values({ phone, username: 'dup', role: 'user', email: secret } as any));
    check('a duplicate insert: the Postgres error, code 23505, as before', dup?.code === '23505' && !!dup?.constraint, `${dup?.name} ${dup?.code} ${dup?.constraint}`);
    check('…with its detail', typeof dup?.detail === 'string' && dup.detail.length > 0);
    check('…and no "Failed query" message carrying the values', !/Failed query/.test(String(dup?.message)) && !String(dup?.message).includes(secret), String(dup?.message).slice(0, 160));

    const raw = await caught(() => db.execute(sql`SELECT * FROM no_such_table_${sql.raw(stamp)}`));
    check('raw SQL (db.execute) errors are unwrapped too: 42P01', raw?.code === '42P01' && !/Failed query/.test(String(raw?.message)), `${raw?.code} ${String(raw?.message).slice(0, 100)}`);

    const sel = await caught(() => db.select().from(users).where(sql`${users.id} = ${'not-a-number'}`));
    check('a bad value in a select: 22P02 without the value in a wrapper', sel?.code === '22P02' && !/Failed query/.test(String(sel?.message)), `${sel?.code}`);

    const tx = await caught(() => withTransaction(async (t: any) => {
        await t.update(users).set({ username: `QA Drizzle tx ${stamp}` }).where(eq(users.id, userId));
        await t.insert(users).values({ phone, username: 'dup2', role: 'user' } as any);
    }));
    const [after] = await db.select().from(users).where(eq(users.id, userId));
    check('inside a transaction: 23505 reaches the caller, and the transaction is rolled back', tx?.code === '23505' && after.username === `QA Drizzle ${stamp}`, `${tx?.code} ${after.username}`);

    const ok = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
    check('ordinary queries are unaffected', ok.length === 1 && ok[0].id === userId);
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    if (userId) await db.delete(users).where(eq(users.id, userId)).catch(() => null);
    process.exit(summary());
});
