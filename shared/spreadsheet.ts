/**
 * Spreadsheets without the `xlsx` package (which has unfixed security issues
 * when it parses files). Reading and writing go through exceljs; these helpers
 * give the same shapes the code had with xlsx:
 *
 *   rowsOf(worksheet)  → [{ header: value, ... }, ...]   (like sheet_to_json)
 *   addSheet(wb, name, rows)                            (like json_to_sheet)
 *   parseCsv(text)     → the same rows, for .csv files
 *
 * They take exceljs objects but don't import exceljs, so this file works on
 * the server and in the browser (where exceljs is loaded only when needed).
 * Blank cells are left out of a row and blank rows are skipped, as before.
 */

export type SheetRow = Record<string, unknown>;

/** A cell's plain value: text, number, boolean or Date (formulas → their result). */
export function cellValue(v: unknown): unknown {
    if (v == null) return undefined;
    if (v instanceof Date || typeof v !== 'object') return typeof v === 'string' && v.trim() === '' ? undefined : v;
    const o = v as any;
    if (Array.isArray(o.richText)) return o.richText.map((t: any) => t?.text ?? '').join('');
    if ('result' in o) return cellValue(o.result);          // formula
    if ('text' in o) return cellValue(o.text);              // hyperlink
    if ('error' in o) return undefined;                     // #N/A etc.
    return undefined;
}

/** First row = headers; each later row as { header: value }. */
export function rowsOf(worksheet: any): SheetRow[] {
    if (!worksheet) return [];
    const headers: Record<number, string> = {};
    const out: SheetRow[] = [];
    worksheet.eachRow({ includeEmpty: false }, (row: any, rowNumber: number) => {
        if (rowNumber === 1) {
            row.eachCell({ includeEmpty: false }, (cell: any, col: number) => {
                const h = cellValue(cell.value);
                if (h != null) headers[col] = String(h).trim();
            });
            return;
        }
        const rec: SheetRow = {};
        let any = false;
        row.eachCell({ includeEmpty: false }, (cell: any, col: number) => {
            const key = headers[col];
            const val = cellValue(cell.value);
            if (!key || val === undefined) return;
            rec[key] = val; any = true;
        });
        if (any) out.push(rec);
    });
    return out;
}

/** Add a sheet whose columns are the keys of the rows (in first-seen order). */
export function addSheet(workbook: any, name: string, rows: SheetRow[]) {
    const ws = workbook.addWorksheet(name);
    const keys: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
    ws.addRow(keys);
    for (const r of rows) ws.addRow(keys.map(k => (r[k] === undefined ? null : r[k])));
    return ws;
}

/** CSV (quotes, commas inside quotes, CRLF, a leading BOM) → rows like rowsOf. */
export function parseCsv(text: string): SheetRow[] {
    const s = text.replace(/^﻿/, '');
    const table: string[][] = [];
    let row: string[] = [], field = '', quoted = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (quoted) {
            if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
            else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && s[i + 1] === '\n') i++;
            row.push(field); table.push(row); row = []; field = '';
        } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); table.push(row); }
    const [head, ...body] = table;
    if (!head) return [];
    const keys = head.map(h => h.trim());
    const out: SheetRow[] = [];
    for (const cells of body) {
        const rec: SheetRow = {};
        let any = false;
        cells.forEach((raw, i) => {
            const v = raw.trim();
            if (!keys[i] || v === '') return;
            // Numbers stay numbers (as a spreadsheet would read them); keep leading zeros as text.
            rec[keys[i]] = /^-?(0|[1-9]\d*)(\.\d+)?$/.test(v) && v.length < 16 ? Number(v) : v;
            any = true;
        });
        if (any) out.push(rec);
    }
    return out;
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
