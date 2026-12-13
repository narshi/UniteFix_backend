/**
 * Errors that are the caller's to fix, not the server's: answered 4xx with a
 * plain reason instead of "500 Internal server error". Used by both error
 * handlers (server/routes.ts and server/index.ts).
 *
 * Found in the end-to-end negative pass: malformed JSON, an oversized body,
 * a non-number id ("abc", "99999999999999999999"), an unknown status filter
 * all came back 500 — nothing leaked and nothing went through, but they
 * filled the error log as server faults and told the caller nothing.
 */

import { uploadErrorMessage } from './upload-types';

export type ClientError = { status: number; code: string; message: string };

// Postgres refusing a VALUE the request supplied (never a server fault when it reaches us from a request):
const BAD_VALUE_CODES: Record<string, string> = {
    '22P02': 'invalid text for the field type (e.g. letters for an id, an unknown status)',
    '22003': 'number out of range',
    '22007': 'invalid date or time',
    '22008': 'date or time out of range',
    '22001': 'value too long',
    '22023': 'invalid parameter value',
};

export function clientErrorFor(err: any): ClientError | null {
    if (!err) return null;

    const upload = uploadErrorMessage(err);
    if (upload) return { status: 400, code: err.code ?? 'UPLOAD_REJECTED', message: upload };

    // express.json / body-parser: these carry their own status and a `type`.
    if (err.type === 'entity.parse.failed') return { status: 400, code: 'BAD_JSON', message: "The request body isn't valid JSON." };
    if (err.type === 'entity.too.large') return { status: 413, code: 'BODY_TOO_LARGE', message: 'The request is too large.' };
    if (typeof err.type === 'string' && err.type.startsWith('entity.') || err.type === 'charset.unsupported' || err.type === 'encoding.unsupported') {
        const s = Number(err.status ?? err.statusCode);
        if (s >= 400 && s < 500) return { status: s, code: 'BAD_BODY', message: "The request body couldn't be read." };
    }

    // A value Postgres can't take: the request's fault. The message names the kind, never the value.
    if (typeof err.code === 'string' && BAD_VALUE_CODES[err.code] && typeof err.severity === 'string') {
        return { status: 400, code: 'INVALID_VALUE', message: "One of the values in the request isn't valid." };
    }
    return null;
}

/** For the log: what kind of bad value it was, without the value itself. */
export const badValueKind = (err: any): string | undefined => (typeof err?.code === 'string' ? BAD_VALUE_CODES[err.code] : undefined);
