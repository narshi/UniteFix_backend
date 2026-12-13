/**
 * nodemailer 10 (security 3.6b): the way UniteFix loads it and the options it
 * sends with still produce a proper message. Uses the stream transport: no
 * email leaves the machine.
 *
 *   npm run smoke:nodemailer
 */

import { check, summary } from './lib/hub-test-kit';

async function main() {
    // As notification.service.ts loads it (dynamic import) and support.service.ts (default import).
    const dyn = await import('nodemailer');
    const def = (await import('nodemailer')).default;
    check('loaded as before: createTransport on the module and on its default', typeof dyn.createTransport === 'function' && typeof def.createTransport === 'function');

    const t = dyn.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    const info: any = await t.sendMail({
        from: '"UniteFix Support" <support@unitefix.com>',
        to: 'someone@example.test',
        subject: 'Your payout UPI ID was changed',
        html: '<div><h2>Hello</h2><p>₹25,000 — not you? Call us.</p></div>',
    });
    const raw = String(info.message);
    check('a message is built with from, to and subject', /From: "?UniteFix Support"? <support@unitefix.com>/.test(raw) && /To: someone@example.test/.test(raw) && /Subject: Your payout UPI ID was changed/.test(raw), raw.slice(0, 300));
    check('…an HTML body, with ₹ and the dash intact (UTF-8)', /Content-Type: text\/html; charset=utf-8/i.test(raw) && (raw.includes('quoted-printable') || raw.includes('base64') || raw.includes('₹')));
    check('…and the envelope addresses', info.envelope?.from === 'support@unitefix.com' && info.envelope?.to?.[0] === 'someone@example.test');

    // The SMTP options production passes are still accepted (no connection made: verify is not called).
    const smtp = dyn.createTransport({ host: 'smtp.example.test', port: 465, secure: true, auth: { user: 'u', pass: 'p' }, connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 15000, tls: { rejectUnauthorized: false } } as any);
    check('the production SMTP settings are accepted', typeof smtp.sendMail === 'function' && (smtp as any).options?.port === 465);
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(() => process.exit(summary()));
