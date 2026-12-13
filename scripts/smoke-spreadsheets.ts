/**
 * Spreadsheets after replacing `xlsx` with exceljs (security 3.6): the
 * inventory templates and export download as real .xlsx files with the same
 * columns; uploads are read from .xlsx and .csv the way they were before; an
 * old .xls or an oversized file is refused with a reason. Nothing is created
 * (only unknown SKUs and invalid rows are sent).
 *
 *   npm run smoke:spreadsheets
 */

import ExcelJS from 'exceljs';
import { bootServer, client, check, summary, makeSuperAdmin, cleanupPartners } from './lib/hub-test-kit';
import { rowsOf, addSheet, parseCsv } from '../shared/spreadsheet';

const stamp = Date.now().toString(36);
const adminIds: number[] = [];

async function main() {
    // ── helpers on their own ──
    const csv = parseCsv('﻿sku,add_quantity,note\r\n"A,1",5,"said ""hi"""\r\n00123,7,\r\n,,\r\nB2,3.5,x\n');
    check('CSV: quotes, commas in quotes, CRLF, BOM, blank rows', csv.length === 3 && csv[0].sku === 'A,1' && csv[0].note === 'said "hi"' && csv[0].add_quantity === 5, JSON.stringify(csv));
    check('CSV: leading zeros stay text, numbers become numbers, blanks are left out', csv[1].sku === '00123' && csv[1].add_quantity === 7 && !('note' in csv[1]) && csv[2].add_quantity === 3.5);

    const wb = new ExcelJS.Workbook();
    const ws = addSheet(wb, 'Test', [{ a: 1, b: 'x' }, { a: 2, c: true }]);
    ws.getCell('B4').value = null;
    ws.addRow([3, { richText: [{ text: 'rich ' }, { text: 'text' }] }, { formula: '1+1', result: 2 } as any]);
    const back = rowsOf((await new ExcelJS.Workbook().xlsx.load(await wb.xlsx.writeBuffer() as any)).getWorksheet('Test'));
    check('a sheet written and read back keeps its columns and values', back.length === 3 && back[0].a === 1 && back[0].b === 'x' && back[1].c === true && !('b' in back[1]), JSON.stringify(back));
    check('…rich text reads as text, a formula as its result', back[2].b === 'rich text' && back[2].c === 2, JSON.stringify(back[2]));

    // ── the inventory routes ──
    const { base, close } = await bootServer();
    const api = client(base);
    try {
        const sa = await makeSuperAdmin(stamp); adminIds.push(sa.id);
        const S = (await api.login(sa.username, sa.password))!;
        const download = async (method: string, path: string, body?: unknown) => {
            const r = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${S}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
            const buf = Buffer.from(await r.arrayBuffer());
            const book = new ExcelJS.Workbook();
            try { await book.xlsx.load(buf as any); } catch { return { status: r.status, type: r.headers.get('content-type'), book: null }; }
            return { status: r.status, type: r.headers.get('content-type'), book };
        };
        const tpl = await download('GET', '/api/admin/inventory/template');
        const products = tpl.book ? rowsOf(tpl.book.getWorksheet('Products')) : [];
        check('catalogue template: a real .xlsx with Products, Variants and Images', tpl.status === 200 && /spreadsheetml/.test(tpl.type ?? '') && ['Products', 'Variants', 'Images'].every(n => tpl.book?.getWorksheet(n)), `${tpl.status} ${tpl.type}`);
        check('…with the same columns and example rows', products.length >= 1 && products[0].product_ref === 'PROD-001' && 'category' in products[0] && 'brand' in products[0], JSON.stringify(products[0]));
        const st = await download('GET', '/api/admin/inventory/stock-template');
        const stRows = st.book ? rowsOf(st.book.getWorksheet('Stock Update')) : [];
        check('stock template: sku and add_quantity', stRows.length === 2 && stRows[0].sku === 'DELL-INS15-8G-256S' && stRows[0].add_quantity === 12, JSON.stringify(stRows));
        const ex = await download('POST', '/api/admin/inventory/export', { ids: [-1] });
        check('export downloads an .xlsx (an empty selection gives just the sheet)', ex.status === 200 && !!ex.book?.getWorksheet('Inventory'));

        const send = async (path: string, data: Buffer | string, name: string, type: string) => {
            const fd = new FormData(); fd.append('file', new Blob([data], { type }), name);
            const r = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${S}` }, body: fd });
            return { status: r.status, body: await r.json().catch(() => null) };
        };
        const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        const upd = new ExcelJS.Workbook();
        addSheet(upd, 'Stock Update', [{ sku: `QA-NOSUCH-${stamp}`, add_quantity: 3 }]);
        let r = await send('/api/admin/inventory/stock-update', Buffer.from(await upd.xlsx.writeBuffer()), 'stock.xlsx', XLSX_TYPE);
        check('stock update from .xlsx is read (an unknown SKU is reported, nothing changes)', r.status === 200 && JSON.stringify(r.body).includes(`QA-NOSUCH-${stamp}`), `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
        r = await send('/api/admin/inventory/stock-update', `sku,add_quantity\nQA-NOSUCH-CSV-${stamp},2\n`, 'stock.csv', 'text/csv');
        check('…and from .csv', r.status === 200 && JSON.stringify(r.body).includes(`QA-NOSUCH-CSV-${stamp}`), `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
        r = await send('/api/admin/inventory/import', `name,price,category\n,abc,\n`, 'products.csv', 'text/csv');
        check('product import reads the sheet; an invalid row fails on its own (nothing created)', r.status === 200 && r.body?.details?.failed === 1 && r.body?.details?.success === 0, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
        r = await send('/api/admin/inventory/import', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]), 'old.xls', 'application/vnd.ms-excel');
        check('an old .xls: 400 saying to save it as .xlsx', r.status === 400 && /\.xlsx/.test(r.body?.message ?? ''), `${r.status} ${r.body?.message}`);
        r = await send('/api/admin/inventory/import', Buffer.alloc(11 * 1024 * 1024, 65), 'huge.csv', 'text/csv');
        check('a file over 10 MB: 400 "too large"', r.status === 400 && /too large/i.test(r.body?.message ?? ''), `${r.status} ${r.body?.message}`);
    } finally {
        await close();
    }
}

main().catch(e => { console.error(e); check('no crash', false, e?.message); }).finally(async () => {
    await cleanupPartners([], adminIds, []).catch(() => null);
    process.exit(summary());
});
