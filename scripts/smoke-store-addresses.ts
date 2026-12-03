/**
 * Smoke test: Shop delivery addresses saved on the customer's account.
 *
 *   npx tsx scripts/smoke-store-addresses.ts
 *
 * Two throwaway customers; everything they make is removed at the end.
 */
import jwt from 'jsonwebtoken';
import { inArray } from 'drizzle-orm';
import { bootServer, client, check, summary, db } from './lib/hub-test-kit';
import { users, storeAddresses } from '../shared/schema';

const userIds: number[] = [];
const home = { label: 'Home', name: 'Asha Naik', phone: '9845012345', line1: '12, Kodibag Road', line2: 'Near the temple', city: 'Karwar', pincode: '581301', stateCode: '29' };

async function main() {
    const { base, close } = await bootServer();
    const api = client(base);
    const n = () => String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-9);
    const mk = async (name: string) => {
        const [u] = await db.insert(users).values({ phone: `8${n()}`, username: name, role: 'user', isActive: true } as any).returning();
        userIds.push(u.id);
        return jwt.sign({ userId: u.id, role: 'user' }, process.env.JWT_SECRET as string, { expiresIn: '1h' });
    };
    try {
        const A = await mk('QA Addr A'), B = await mk('QA Addr B');

        check('signing in is needed', (await api.get('/api/store/addresses')).status === 401);
        check('a new customer has no saved addresses', (await api.get('/api/store/addresses', A)).body?.data?.length === 0);

        const r1 = await api.post('/api/store/addresses', home, A);
        check('an address is saved', r1.status === 201 && r1.body.data.id > 0 && r1.body.data.label === 'Home' && r1.body.data.line2 === 'Near the temple', JSON.stringify(r1.body));
        const again = await api.post('/api/store/addresses', { ...home, line1: '12 Kodibag road', label: null }, A);
        check('the same address typed again is not saved twice', again.body?.data?.id === r1.body.data.id && (await api.get('/api/store/addresses', A)).body.data.length === 1);
        check('…and keeps its label', again.body?.data?.label === 'Home');

        const work = await api.post('/api/store/addresses', { ...home, label: 'Work', line1: 'Plot 4, KIADB Industrial Area', line2: null, city: 'Dharwad', pincode: '580011' }, A);
        check('a second address is saved', work.status === 201 && work.body.data.id !== r1.body.data.id);

        check('a bad mobile number is refused', (await api.post('/api/store/addresses', { ...home, phone: '12345' }, A)).body?.code === 'BAD_PHONE');
        check('a bad pincode is refused', (await api.post('/api/store/addresses', { ...home, pincode: '0123' }, A)).status === 400);

        await api.post(`/api/store/addresses/${r1.body.data.id}/used`, {}, A);
        let list = (await api.get('/api/store/addresses', A)).body.data;
        check('the address used last comes first', list[0].id === r1.body.data.id && !!list[0].lastUsedAt, JSON.stringify(list.map((x: any) => x.id)));
        await api.post(`/api/store/addresses/${work.body.data.id}/used`, {}, A);
        list = (await api.get('/api/store/addresses', A)).body.data;
        check('…and changes when another is used', list[0].id === work.body.data.id);

        const ed = await api.put(`/api/store/addresses/${r1.body.data.id}`, { ...home, line2: 'Opposite the post office' }, A);
        check('an address can be edited', ed.status === 200 && ed.body.data.line2 === 'Opposite the post office');

        check('another customer does not see them', (await api.get('/api/store/addresses', B)).body.data.length === 0);
        check('…cannot edit them', (await api.put(`/api/store/addresses/${r1.body.data.id}`, home, B)).status === 404);
        check('…cannot mark them used', (await api.post(`/api/store/addresses/${r1.body.data.id}/used`, {}, B)).status === 404);
        check('…cannot remove them', (await api.del(`/api/store/addresses/${r1.body.data.id}`, B)).status === 404);

        check('an address can be removed', (await api.del(`/api/store/addresses/${work.body.data.id}`, A)).status === 200 && (await api.get('/api/store/addresses', A)).body.data.length === 1);

        for (let i = 0; i < 9; i++) await api.post('/api/store/addresses', { ...home, label: null, line1: `House ${i + 1}, Main Road` }, A);
        check('ten addresses at most', (await api.post('/api/store/addresses', { ...home, line1: 'One too many, Main Road' }, A)).body?.code === 'TOO_MANY');
    } finally {
        if (userIds.length) {
            await db.delete(storeAddresses).where(inArray(storeAddresses.userId, userIds));
            await db.delete(users).where(inArray(users.id, userIds));
        }
        await close();
    }
    process.exit(summary());
}
main().catch(e => { console.error(e); process.exit(1); });
