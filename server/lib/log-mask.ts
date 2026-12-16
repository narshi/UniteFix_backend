/**
 * Personal data in logs: the last four digits only.
 *
 * Render keeps logs, and anyone with dashboard access can read them. A phone
 * number in a log line is enough to tie a request to a person, so log lines
 * carry "••••3210" instead. No imports: safe to use from any module.
 */
export function logPhone(value: unknown): string {
    const digits = value == null ? '' : String(value).replace(/\D/g, '');
    return digits ? `••••${digits.slice(-4)}` : '(none)';
}
