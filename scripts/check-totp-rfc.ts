/** RFC 6238 Appendix B test vectors (SHA-1; 8-digit values, last 6 compared). npx tsx scripts/check-totp-rfc.ts */
import { codeAt, base32Encode, base32Decode, verifyCode } from '../server/lib/totp';

const secret = base32Encode(Buffer.from('12345678901234567890'));
const vectors: Array<[number, string]> = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
let ok = base32Decode(secret).toString() === '12345678901234567890';
for (const [t, want] of vectors) {
    const got = codeAt(secret, Math.floor(t / 30));
    const pass = got === want.slice(-6);
    ok = ok && pass;
    console.log(`${pass ? 'PASS' : 'FAIL'}  t=${t} got ${got} want ${want.slice(-6)}`);
}
const t = 1111111111;
const drift = verifyCode(secret, codeAt(secret, Math.floor(t / 30)), t * 1000 + 25_000) === Math.floor(t / 30);
const wrong = verifyCode(secret, '000000', t * 1000) === null;
console.log(`${drift ? 'PASS' : 'FAIL'}  accepts a code within one step of clock drift`);
console.log(`${wrong ? 'PASS' : 'FAIL'}  rejects a wrong code`);
process.exit(ok && drift && wrong ? 0 : 1);
