/**
 * What an upload may be, in one place.
 *
 * Photos: an explicit list, not "anything starting with image/". That prefix
 * also lets in SVG (an image that can carry script) and odd formats nothing
 * here can show. HEIC/HEIF are in the list: that's what iPhones send.
 *
 * A refused file is the uploader's problem, not the server's: the global
 * error handler answers 400 with the reason (UploadRejected, and multer's
 * own errors such as "too large"), never a bare 500.
 */

import multer from 'multer';

export const PHOTO_TYPES = new Set([
    'image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/webp',
    'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence',
    'image/gif', 'image/avif',
]);
/** Some phones send HEIC as application/octet-stream: go by the name then. */
const PHOTO_EXT = /\.(jpe?g|png|webp|heic|heif|gif|avif)$/i;

export function isPhoto(file: { mimetype: string; originalname?: string }) {
    if (PHOTO_TYPES.has(file.mimetype.toLowerCase())) return true;
    return file.mimetype === 'application/octet-stream' && PHOTO_EXT.test(file.originalname ?? '');
}

export function isPhotoOrPdf(file: { mimetype: string; originalname?: string }) {
    return file.mimetype === 'application/pdf' || isPhoto(file);
}

/** A file refused by a filter: answered as 400 with this message. */
export class UploadRejected extends Error {
    status = 400;
    code = 'UPLOAD_REJECTED';
    constructor(message: string) { super(message); this.name = 'UploadRejected'; }
}

/** multer's own refusals (too big, too many files, unexpected field), in words. */
export function uploadErrorMessage(err: any): string | null {
    if (err instanceof UploadRejected) return err.message;
    if (err instanceof multer.MulterError) {
        switch (err.code) {
            case 'LIMIT_FILE_SIZE': return 'That file is too large. Choose a smaller one (or a lower-resolution photo).';
            case 'LIMIT_FILE_COUNT': return 'Too many files at once.';
            case 'LIMIT_UNEXPECTED_FILE': return `Unexpected file${err.field ? ` in "${err.field}"` : ''}.`;
            default: return `The upload was refused: ${err.message}.`;
        }
    }
    return null;
}
