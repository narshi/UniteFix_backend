/**
 * Reading a newspaper PDF from Cloudinary (production storage), with
 * Cloudinary's answers simulated — no network, no real account:
 *  - a normal answer streams the file, with its length
 *  - a compressed answer streams the unpacked file WITHOUT the packed length
 *    (sending that length cut the download short and the reader failed)
 *  - delivery refused (PDF delivery off on the account) falls back to the
 *    download API
 *  - both refused: a clear error naming Cloudinary's reason
 *
 *   npx tsx scripts/smoke-news-storage.ts
 */

process.env.CLOUDINARY_CLOUD_NAME = 'qa-cloud'; process.env.CLOUDINARY_API_KEY = '123456789012345'; process.env.CLOUDINARY_API_SECRET = 'qa-secret';

import { NewsStorage } from '../server/lib/news-storage';

const results: Array<[string, boolean, string]> = [];
const check = (name: string, pass: boolean, detail = '') => { results.push([name, pass, detail]); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass || !detail ? '' : `  — ${detail}`}`); };
const PDF = Buffer.from('%PDF-1.4\n% a QA edition\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const read = async (s: NodeJS.ReadableStream) => { const parts: Buffer[] = []; for await (const c of s as any) parts.push(Buffer.from(c)); return Buffer.concat(parts); };

type Reply = { status: number; headers?: Record<string, string>; body?: Buffer };
let calls: Array<{ url: string; headers: Record<string, string> }> = [];
function fake(replies: (url: string) => Reply) {
    calls = [];
    (globalThis as any).fetch = async (url: string, init?: any) => {
        calls.push({ url: String(url), headers: init?.headers ?? {} });
        const r = replies(String(url));
        return new Response(r.body ? new Uint8Array(r.body) : null, { status: r.status, headers: r.headers });
    };
}

async function main() {
    fake(() => ({ status: 200, headers: { 'content-type': 'application/pdf', 'content-length': String(PDF.length) }, body: PDF }));
    let f = await NewsStorage.open('cld:unitefix/news/1/2026-11-30-abc.pdf');
    let got = await read(f.stream);
    check('a normal answer streams the whole PDF, with its length', got.equals(PDF) && f.size === PDF.length);
    check('…asked for uncompressed, from the signed delivery link', calls[0].headers['accept-encoding'] === 'identity' && /res\.cloudinary\.com\/qa-cloud\/raw\/authenticated\/s--/.test(calls[0].url), calls[0].url);

    fake(() => ({ status: 200, headers: { 'content-type': 'application/pdf', 'content-encoding': 'gzip', 'content-length': '20' }, body: PDF }));
    f = await NewsStorage.open('cld:unitefix/news/1/2026-11-30-abc.pdf');
    check('a compressed answer does not pass its packed length on (that cut the download short)', f.size === null);

    fake(url => url.includes('/raw/download') ? { status: 200, headers: { 'content-length': String(PDF.length) }, body: PDF } : { status: 401, headers: { 'x-cld-error': 'Deny or ACL failure' } });
    f = await NewsStorage.open('cld:unitefix/news/1/2026-11-30-abc.pdf');
    got = await read(f.stream);
    check('delivery refused (PDF delivery off): the download API is used instead', got.equals(PDF) && calls.length === 2 && /api\.cloudinary\.com\/v1_1\/qa-cloud\/raw\/download\?/.test(calls[1].url) && /type=authenticated/.test(calls[1].url) && /signature=/.test(calls[1].url), calls.map(c => c.url).join(' | '));

    fake(() => ({ status: 404, headers: { 'x-cld-error': 'Resource not found' } }));
    let err = '';
    try { await NewsStorage.open('cld:unitefix/news/1/missing.pdf'); } catch (e: any) { err = e.message; }
    check('both refused: an error with Cloudinary\'s reason', /Storage fetch failed \(404 Resource not found\)/.test(err), err);

    const failed = results.filter(r => !r[1]).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
