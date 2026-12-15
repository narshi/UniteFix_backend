/**
 * Checkout: delivery address (with the state — it decides the GST on the
 * invoice), the order summary priced by the server, then payment.
 *
 * Safe against double taps and bad networks: each "Place order" attempt
 * carries one Idempotency-Key, so a retry returns the same checkout instead of
 * charging twice. Stock is held while the customer pays; closing the payment
 * sheet gives it back at once. If confirming the payment fails on the way back,
 * the app asks the server, which may already have the order from Razorpay.
 *
 * Addresses are saved on the account (several, most recently used first):
 * checkout opens with the last one used, "Change" picks, edits or removes
 * one, and a new address is saved for next time unless switched off.
 *
 * The address form stays above the keyboard on Android too (useKeyboardScroll):
 * the focused field scrolls into view, Next moves down the form, and the Pay
 * bar steps aside while typing.
 */

import React, { forwardRef, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, Modal, FlatList, ActivityIndicator, Alert, Keyboard, Switch, Platform } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import axios from 'axios';
import { ChevronDown, Package, ShieldCheck, MapPin, Plus, Pencil, Trash2, Check, X } from 'lucide-react-native';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { spacing, radii, shadows } from '../../theme/spacing';
import { useScreenInsets } from '../../theme/layout';
import { Button, ScreenHeader, EmptyState } from '../../components/ui';
import { useCheckoutPreview, useRefreshShop, useShopAddresses, shopKeys } from '../../hooks/useShopData';
import { shopApi, STATES, type CheckoutSource, type PayResult, type ShipTo, type SavedShipTo } from '../../api/shop.api';
import { getApiErrorMessage } from '../../api/client';
import { payWithGateway, confirmPayment } from '../../services/payment';
import { useAuthStore } from '../../stores/auth.store';
import { ProductImage, rupees } from './parts';
import { useKeyboardScroll } from '../../hooks/useKeyboardScroll';

type Props = NativeStackScreenProps<any, 'Checkout'>;
const SHIP_KEY = 'shop_ship_to';
const newKey = () => `app-${Crypto.randomUUID()}`;
const codeOf = (e: unknown) => (axios.isAxiosError(e) ? (e.response?.data as any)?.code : undefined);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export function CheckoutScreen({ navigation, route }: Props) {
    const { bottomBar } = useScreenInsets();
    const user = useAuthStore(s => s.user);
    const refreshShop = useRefreshShop();
    const src: CheckoutSource = useMemo(
        () => (route.params?.source === 'buy_now' ? { source: 'buy_now', items: route.params.items } : { source: 'cart' }),
        [route.params],
    );
    const preview = useCheckoutPreview(src);
    const blank = (): ShipTo => ({ name: (user as any)?.username ?? '', phone: String((user as any)?.phone ?? '').replace(/\D/g, '').slice(-10), line1: '', line2: '', city: '', pincode: '', stateCode: '29' });
    const [ship, setShip] = useState<ShipTo>(blank);
    const qc = useQueryClient();
    const saved = useShopAddresses();
    const list = saved.data ?? [];
    // 'saved': one of the account's addresses is chosen; 'form': typing a new one or changing one.
    const [mode, setMode] = useState<'saved' | 'form'>('form');
    const [chosenId, setChosenId] = useState<number | null>(null);
    const [editingId, setEditingId] = useState<number | null>(null);
    const [label, setLabel] = useState<string | null>('Home');
    const [saveIt, setSaveIt] = useState(true);
    const [picking, setPicking] = useState(false);
    const inited = useRef(false);
    const [pickState, setPickState] = useState(false);
    const [pinNote, setPinNote] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const keyRef = useRef(newKey());
    const kb = useKeyboardScroll();
    const refs = { name: useRef<TextInput>(null), phone: useRef<TextInput>(null), line1: useRef<TextInput>(null), line2: useRef<TextInput>(null), city: useRef<TextInput>(null), pincode: useRef<TextInput>(null) };
    /** Props that keep a field in view and make the keyboard's Next go to the following one. */
    const field = (k: keyof typeof refs, next?: keyof typeof refs) => ({
        ref: refs[k],
        onFocus: () => kb.focus(refs[k].current),
        returnKeyType: next ? 'next' as const : 'done' as const,
        submitBehavior: next ? 'submit' as const : 'blurAndSubmit' as const,
        onSubmitEditing: () => (next ? refs[next].current?.focus() : Keyboard.dismiss()),
    });

    const toShip = (a: SavedShipTo): ShipTo => ({ name: a.name, phone: a.phone, line1: a.line1, line2: a.line2 ?? '', city: a.city, pincode: a.pincode, stateCode: a.stateCode });
    const choose = (a: SavedShipTo) => { setShip(toShip(a)); setChosenId(a.id); setEditingId(null); setMode('saved'); };

    // Open with the address used last: the account's, else the one remembered on this phone.
    // Before the first paint, so the form never flashes up first.
    useLayoutEffect(() => {
        if (inited.current || (!saved.isFetched && !saved.isError)) return;
        inited.current = true;
        if (list.length) { choose(list[0]); return; }
        setLabel('Home');
        SecureStore.getItemAsync(SHIP_KEY).then(raw => { if (raw) setShip(s => ({ ...s, ...JSON.parse(raw) })); }).catch(() => null);
    }, [saved.isFetched, saved.isError]); // eslint-disable-line react-hooks/exhaustive-deps

    const newAddress = () => { setShip(blank()); setEditingId(null); setLabel(list.some(a => a.label === 'Home') ? null : 'Home'); setSaveIt(true); setMode('form'); setPicking(false); };
    const editAddress = (a: SavedShipTo) => { setShip(toShip(a)); setEditingId(a.id); setChosenId(a.id); setLabel(a.label); setSaveIt(true); setMode('form'); setPicking(false); };
    const removeAddress = (a: SavedShipTo) => Alert.alert('Remove this address?', `${a.label ? `${a.label}: ` : ''}${a.line1}, ${a.city}`, [
        { text: 'Keep', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: async () => {
            try {
                await shopApi.removeAddress(a.id);
                const left = list.filter(x => x.id !== a.id);
                qc.setQueryData(shopKeys.addresses, left);
                if (chosenId === a.id) { if (left.length) choose(left[0]); else newAddress(); }
            } catch (e) { Alert.alert('Not removed', getApiErrorMessage(e)); }
        } },
    ]);

    const set = (k: keyof ShipTo) => (v: string) => setShip(s => ({ ...s, [k]: v }));

    // A full pincode fills the state (it decides the GST) and an empty city, and warns if India Post does not deliver there.
    useEffect(() => {
        setPinNote(null);
        if (!/^[1-9]\d{5}$/.test(ship.pincode)) return;
        let live = true;
        shopApi.pincode(ship.pincode).then(p => {
            if (!live || !p?.known) return;
            if (p.deliverable === false) { setPinNote('India Post does not deliver to this pincode. Check it, or use another address.'); return; }
            setShip(s => ({ ...s, stateCode: p.stateCode || s.stateCode, city: s.city.trim() ? s.city : (p.city ?? s.city) }));
        }).catch(() => null);
        return () => { live = false; };
    }, [ship.pincode]);
    const missing = !ship.name.trim() ? 'the name' : !/^[6-9]\d{9}$/.test(ship.phone) ? 'a 10-digit mobile number' : ship.line1.trim().length < 3 ? 'the address' : ship.city.trim().length < 2 ? 'the city' : !/^[1-9]\d{5}$/.test(ship.pincode) ? 'a 6-digit pincode' : null;
    const state = STATES.find(s => s.code === ship.stateCode);

    const done = (r: PayResult, checkoutId: number) => {
        refreshShop();
        if (r.status === 'refund_due') {
            Alert.alert('Sold out while you paid', r.message, [{ text: 'OK', onPress: () => navigation.goBack() }]);
            return;
        }
        navigation.replace('OrderConfirmation', { checkoutId, orders: r.orders, total: preview.data?.total ?? null });
    };

    /** Verify failed on the way back: the webhook may have placed the order anyway. */
    const confirmFromServer = async (checkoutId: number) => {
        for (let i = 0; i < 6; i++) {
            try {
                const s = await shopApi.checkoutStatus(checkoutId);
                if (s.status === 'paid') return done({ status: 'paid', message: 'Order placed.', orders: s.orders }, checkoutId);
                if (s.status === 'refund_due') return done({ status: 'refund_due', message: `${s.failureReason ?? 'An item'} sold out while you paid. Your payment is being refunded in full.`, orders: [] }, checkoutId);
            } catch { /* keep asking */ }
            await sleep(2000);
        }
        refreshShop();
        Alert.alert('Confirming your payment', 'We are still confirming your payment with the bank. Your order will appear in My orders in a few minutes. You have not been charged twice.', [
            { text: 'My orders', onPress: () => navigation.replace('ShopOrders') },
        ]);
    };

    const place = async () => {
        if (missing) {
            // A saved address missing something opens for editing.
            if (mode === 'saved') { const a = list.find(x => x.id === chosenId); if (a) editAddress(a); }
            Alert.alert('Delivery address', `Add ${missing}.`); return;
        }
        if (busy) return;
        setBusy(true);
        try {
            SecureStore.setItemAsync(SHIP_KEY, JSON.stringify(ship)).catch(() => null);
            // On the account for next time; the order never waits on it or fails because of it.
            const remember = mode === 'saved' && chosenId
                ? shopApi.addressUsed(chosenId)
                : saveIt ? shopApi.saveAddress({ ...ship, label }, editingId ?? undefined).then(a => shopApi.addressUsed(a.id)) : null;
            remember?.then(() => qc.invalidateQueries({ queryKey: shopKeys.addresses })).catch(() => null);
            let started;
            try {
                started = await shopApi.startCheckout(src, ship, keyRef.current);
            } catch (e) {
                if (codeOf(e) === 'CHECKOUT_ENDED') { keyRef.current = newKey(); started = await shopApi.startCheckout(src, ship, keyRef.current); }
                else throw e;
            }
            if (started.status === 'paid') return done({ status: 'paid', message: 'Order placed.', orders: [] }, started.checkoutId);

            if (started.payment.provider === 'mock') {
                return done(await shopApi.mockPay(started.checkoutId), started.checkoutId);
            }
            const pay = started.payment;
            let paid;
            try {
                paid = await payWithGateway(pay.provider === 'cashfree' ? pay : null, {
                    razorpayOrderId: pay.orderId, razorpayKeyId: pay.provider === 'razorpay' ? pay.keyId ?? undefined : undefined, amount: pay.amountPaise / 100,
                    description: `UniteFix store order`, customerName: ship.name, customerPhone: ship.phone,
                });
            } catch (err: any) {
                // Closed or failed: give the held stock back now, and start fresh next time.
                shopApi.abandon(started.checkoutId).catch(() => null);
                keyRef.current = newKey();
                if (err?.code === 2) Alert.alert('Payment cancelled', 'Nothing was charged. Your items are still here when you are ready.');
                else Alert.alert('Payment failed', err?.description || 'The payment did not go through. Nothing was charged.');
                return;
            }
            try {
                return done(await confirmPayment(() => shopApi.verify(started.checkoutId, paid)), started.checkoutId);
            } catch (e) {
                if (codeOf(e) === 'BAD_SIGNATURE') { Alert.alert('Payment not verified', 'We could not verify this payment. If money left your account, it will be refunded automatically.'); return; }
                return confirmFromServer(started.checkoutId);
            }
        } catch (e) {
            const code = codeOf(e);
            Alert.alert(code === 'OUT_OF_STOCK' ? 'Not enough stock' : 'Could not place the order', getApiErrorMessage(e));
            if (code === 'OUT_OF_STOCK' || code === 'GONE') preview.refetch();
        } finally {
            setBusy(false);
        }
    };

    if (preview.isLoading || (saved.isLoading && !inited.current)) return <View style={styles.center}><ActivityIndicator color={colors.primary} /></View>;
    if (preview.isError || !preview.data) {
        return (
            <View style={styles.screen}>
                <ScreenHeader title="Checkout" onBack={() => navigation.goBack()} />
                <EmptyState title="Cannot check out right now" description={getApiErrorMessage(preview.error)} actionLabel="Back" onAction={() => navigation.goBack()} />
            </View>
        );
    }
    const p = preview.data;

    return (
        <View style={styles.screen}>
            <ScreenHeader title="Checkout" onBack={() => navigation.goBack()} />
            <ScrollView {...kb.scrollProps} contentContainerStyle={{ padding: spacing.base, gap: spacing.md, paddingBottom: kb.open ? (Platform.OS === 'ios' ? kb.height : 0) + spacing.xl : 180 }}>
                {mode === 'saved' ? (
                    <View style={styles.card}>
                        <View style={styles.cardHead}>
                            <Text style={styles.cardTitle}>Deliver to</Text>
                            <TouchableOpacity onPress={() => setPicking(true)} style={styles.linkBtn} accessibilityRole="button" accessibilityLabel="Change the delivery address" hitSlop={8}>
                                <Text style={styles.link}>Change</Text>
                            </TouchableOpacity>
                        </View>
                        <AddressLines a={{ ...ship, label: list.find(x => x.id === chosenId)?.label ?? null }} />
                    </View>
                ) : (
                <View style={styles.card}>
                    <View style={styles.cardHead}>
                        <Text style={styles.cardTitle}>{editingId ? 'Change address' : list.length ? 'New address' : 'Deliver to'}</Text>
                        {list.length > 0 && (
                            <TouchableOpacity onPress={() => setPicking(true)} style={styles.linkBtn} accessibilityRole="button" hitSlop={8}>
                                <Text style={styles.link}>Saved addresses</Text>
                            </TouchableOpacity>
                        )}
                    </View>
                    <Field label="Full name" value={ship.name} onChange={set('name')} autoComplete="name" {...field('name', 'phone')} />
                    <Field label="Mobile number" value={ship.phone} onChange={v => set('phone')(v.replace(/\D/g, '').slice(0, 10))} keyboardType="phone-pad" autoComplete="tel" {...field('phone', 'line1')} />
                    <Field label="House, building, street" value={ship.line1} onChange={set('line1')} autoComplete="street-address" {...field('line1', 'line2')} />
                    <Field label="Area, landmark (optional)" value={ship.line2 ?? ''} onChange={set('line2')} {...field('line2', 'city')} />
                    <View style={styles.twoCol}>
                        <View style={{ flex: 1 }}><Field label="City / town" value={ship.city} onChange={set('city')} {...field('city', 'pincode')} /></View>
                        <View style={{ flex: 1 }}><Field label="Pincode" value={ship.pincode} onChange={v => set('pincode')(v.replace(/\D/g, '').slice(0, 6))} keyboardType="number-pad" autoComplete="postal-code" {...field('pincode')} /></View>
                    </View>
                    {!!pinNote && <Text style={{ ...typography.caption, color: colors.error, marginBottom: spacing.sm }}>{pinNote}</Text>}
                    <Text style={styles.fieldLabel}>State</Text>
                    <TouchableOpacity style={styles.select} onPress={() => setPickState(true)} accessibilityRole="button" accessibilityLabel={`State: ${state?.name ?? 'choose'}`}>
                        <Text style={styles.selectText}>{state?.name ?? 'Choose the state'}</Text>
                        <ChevronDown size={18} color={colors.textTertiary} />
                    </TouchableOpacity>
                    <View style={styles.saveRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={styles.saveTitle}>{editingId ? 'Update my saved address' : 'Save for next time'}</Text>
                            <Text style={styles.meta}>Kept on your UniteFix account</Text>
                        </View>
                        <Switch value={saveIt} onValueChange={setSaveIt} trackColor={{ true: colors.primary, false: colors.border }} thumbColor={colors.background} accessibilityLabel="Save this address for next time" />
                    </View>
                    {saveIt && (
                        <View style={styles.labels} accessibilityRole="radiogroup" accessibilityLabel="Name this address">
                            {['Home', 'Work', 'Other'].map(l => {
                                const on = (label ?? 'Other') === l;
                                return (
                                    <TouchableOpacity key={l} style={[styles.chip, on && styles.chipOn]} onPress={() => setLabel(l === 'Other' ? null : l)} accessibilityRole="radio" accessibilityState={{ checked: on }}>
                                        {on && <Check size={14} color={colors.primary} />}
                                        <Text style={[styles.chipText, on && styles.chipTextOn]}>{l}</Text>
                                    </TouchableOpacity>
                                );
                            })}
                        </View>
                    )}
                    {list.length > 0 && editingId == null && (
                        <TouchableOpacity onPress={() => { const a = list.find(x => x.id === chosenId) ?? list[0]; choose(a); }} style={{ alignSelf: 'flex-start' }} accessibilityRole="button">
                            <Text style={styles.link}>Cancel — use a saved address</Text>
                        </TouchableOpacity>
                    )}
                </View>
                )}

                <View style={styles.card}>
                    <Text style={styles.cardTitle}>Order summary</Text>
                    {p.multipleParcels && (
                        <View style={styles.parcels}>
                            <Package size={16} color={colors.info} />
                            <Text style={styles.parcelsText}>Ships in {p.sellers.length} parcels, one from each seller, each with its own invoice.</Text>
                        </View>
                    )}
                    {p.lines.map((l, i) => (
                        <View key={i} style={styles.line}>
                            <ProductImage uri={l.image} size={48} />
                            <View style={{ flex: 1 }}>
                                <Text style={styles.lineName} numberOfLines={2}>{l.name}</Text>
                                <Text style={styles.meta}>{l.quantity} × {rupees(l.price)} · {l.seller}</Text>
                                <Text style={styles.meta}>{l.kind === 'installation' ? 'Installation service' : l.returnWindowDays > 0 ? `Returnable within ${l.returnWindowDays} day${l.returnWindowDays === 1 ? '' : 's'}` : 'Not returnable (damaged or wrong items are replaced)'}</Text>
                            </View>
                            <Text style={styles.lineTotal}>{rupees(l.total)}</Text>
                        </View>
                    ))}
                    {p.stockIssues.length > 0 && <Text style={styles.warn}>Stock changed: {p.stockIssues.join('; ')}. Go back and adjust the quantity.</Text>}
                    <View style={styles.sumRow}><Text style={styles.meta}>Delivery</Text><Text style={styles.free}>Free</Text></View>
                    {p.savings > 0 && <View style={styles.sumRow}><Text style={styles.meta}>You save</Text><Text style={styles.free}>{rupees(p.savings)}</Text></View>}
                    <View style={styles.sumRow}><Text style={styles.meta}>GST included</Text><Text style={styles.meta}>{rupees(p.tax)}</Text></View>
                    <View style={[styles.sumRow, styles.totalRow]}><Text style={styles.totalLabel}>Total</Text><Text style={styles.total}>{rupees(p.total)}</Text></View>
                </View>

                <View style={styles.trust}>
                    <ShieldCheck size={16} color={colors.successDark} />
                    <Text style={styles.trustText}>Paid securely through Razorpay. A GST invoice from the seller comes with your order.</Text>
                </View>
            </ScrollView>

            {/* Out of the way while typing, so the form has the room above the keyboard. */}
            {!kb.open && (
                <View style={[styles.bar, { paddingBottom: bottomBar }]}>
                    <Button title={busy ? 'Placing your order…' : `Pay ${rupees(p.total)}`} onPress={place} loading={busy} disabled={busy || p.stockIssues.length > 0} />
                </View>
            )}

            <Modal visible={picking} transparent animationType="slide" onRequestClose={() => setPicking(false)} statusBarTranslucent>
                <View style={styles.sheetWrap}>
                    <TouchableOpacity style={StyleSheet.absoluteFill} onPress={() => setPicking(false)} accessibilityLabel="Close" />
                    <View style={[styles.sheet, { paddingBottom: bottomBar + spacing.base }]}>
                        <View style={styles.sheetHead}>
                            <Text style={styles.cardTitle}>Delivery address</Text>
                            <TouchableOpacity onPress={() => setPicking(false)} accessibilityLabel="Close" hitSlop={8}><X size={20} color={colors.textSecondary} /></TouchableOpacity>
                        </View>
                        <ScrollView style={{ maxHeight: 420 }} contentContainerStyle={{ gap: spacing.sm }}>
                            {list.map(a => {
                                const on = mode === 'saved' && chosenId === a.id;
                                return (
                                    <TouchableOpacity key={a.id} style={[styles.addrRow, on && styles.addrRowOn]} onPress={() => { choose(a); setPicking(false); }} accessibilityRole="radio" accessibilityState={{ checked: on }}>
                                        <View style={[styles.radio, on && styles.radioOn]}>{on && <View style={styles.radioDot} />}</View>
                                        <View style={{ flex: 1 }}><AddressLines a={a} compact /></View>
                                        <View style={styles.rowActions}>
                                            <TouchableOpacity onPress={() => editAddress(a)} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel={`Edit ${a.label ?? a.line1}`} hitSlop={6}><Pencil size={16} color={colors.textSecondary} /></TouchableOpacity>
                                            <TouchableOpacity onPress={() => removeAddress(a)} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel={`Remove ${a.label ?? a.line1}`} hitSlop={6}><Trash2 size={16} color={colors.error} /></TouchableOpacity>
                                        </View>
                                    </TouchableOpacity>
                                );
                            })}
                        </ScrollView>
                        <TouchableOpacity style={styles.addBtn} onPress={newAddress} accessibilityRole="button">
                            <Plus size={18} color={colors.primary} />
                            <Text style={styles.addText}>Add a new address</Text>
                        </TouchableOpacity>
                    </View>
                </View>
            </Modal>

            <Modal visible={pickState} animationType="slide" onRequestClose={() => setPickState(false)}>
                <View style={[styles.screen, { paddingTop: spacing['3xl'] }]}>
                    <Text style={[styles.cardTitle, { paddingHorizontal: spacing.base, paddingBottom: spacing.sm }]}>Choose the state</Text>
                    <FlatList
                        data={STATES}
                        keyExtractor={s => s.code}
                        renderItem={({ item }) => (
                            <TouchableOpacity style={[styles.stateRow, item.code === ship.stateCode && { backgroundColor: colors.primarySurface }]} onPress={() => { set('stateCode')(item.code); setPickState(false); }}>
                                <Text style={styles.selectText}>{item.name}</Text>
                            </TouchableOpacity>
                        )}
                    />
                </View>
            </Modal>
        </View>
    );
}

/** An address as it goes on the parcel. */
function AddressLines({ a, compact }: { a: ShipTo & { label?: string | null }; compact?: boolean }) {
    const st = STATES.find(x => x.code === a.stateCode)?.name;
    return (
        <View style={{ gap: 2 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                {!compact && <MapPin size={16} color={colors.primary} />}
                {!!a.label && <Text style={styles.tag}>{a.label}</Text>}
                <Text style={styles.addrName} numberOfLines={1}>{a.name}</Text>
            </View>
            <Text style={styles.addrText} numberOfLines={compact ? 2 : 3}>{[a.line1, a.line2].filter(Boolean).join(', ')}</Text>
            <Text style={styles.addrText} numberOfLines={1}>{a.city} – {a.pincode}{st ? `, ${st}` : ''}</Text>
            {!compact && <Text style={styles.meta}>Mobile {a.phone}</Text>}
        </View>
    );
}

type FieldProps = {
    label: string; value: string; onChange: (v: string) => void; keyboardType?: any; autoComplete?: any;
    onFocus?: () => void; returnKeyType?: 'next' | 'done'; submitBehavior?: 'submit' | 'blurAndSubmit'; onSubmitEditing?: () => void;
};
const Field = forwardRef<TextInput, FieldProps>(function Field({ label, value, onChange, ...input }, ref) {
    return (
        <View style={{ gap: 4 }}>
            <Text style={styles.fieldLabel}>{label}</Text>
            <TextInput ref={ref} style={styles.input} value={value} onChangeText={onChange} placeholderTextColor={colors.textTertiary} accessibilityLabel={label} {...input} />
        </View>
    );
});

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.surface },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
    card: { backgroundColor: colors.background, borderRadius: radii.lg, padding: spacing.base, gap: spacing.sm, borderWidth: 1, borderColor: colors.divider },
    cardTitle: { ...typography.h4, color: colors.textPrimary },
    cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
    linkBtn: { minHeight: 32, justifyContent: 'center' },
    link: { ...typography.captionMedium, fontWeight: '700', color: colors.primary },
    tag: { ...typography.small, fontWeight: '700', color: colors.primary, backgroundColor: colors.primarySurface, paddingHorizontal: 8, paddingVertical: 2, borderRadius: radii.sm, overflow: 'hidden' },
    addrName: { ...typography.bodySemibold, color: colors.textPrimary, flexShrink: 1 },
    addrText: { ...typography.body, color: colors.textSecondary },
    saveRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginTop: spacing.sm, paddingTop: spacing.md, borderTopWidth: 1, borderTopColor: colors.divider },
    saveTitle: { ...typography.bodyMedium, color: colors.textPrimary },
    labels: { flexDirection: 'row', gap: spacing.sm },
    chip: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 36, paddingHorizontal: spacing.md, borderRadius: radii.full, borderWidth: 1, borderColor: colors.border },
    chipOn: { borderColor: colors.primary, backgroundColor: colors.primarySurface },
    chipText: { ...typography.captionMedium, color: colors.textSecondary },
    chipTextOn: { color: colors.primary, fontWeight: '700' },
    sheetWrap: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.scrim },
    sheet: { backgroundColor: colors.background, borderTopLeftRadius: radii['2xl'], borderTopRightRadius: radii['2xl'], padding: spacing.base, gap: spacing.md },
    sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    addrRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.md, borderRadius: radii.lg, borderWidth: 1, borderColor: colors.border },
    addrRowOn: { borderColor: colors.primary, backgroundColor: colors.primarySurface },
    radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
    radioOn: { borderColor: colors.primary },
    radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.primary },
    rowActions: { gap: spacing.xs },
    iconBtn: { width: 36, height: 36, borderRadius: radii.full, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.background },
    addBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm, height: 48, borderRadius: radii.md, borderWidth: 1.5, borderStyle: 'dashed', borderColor: colors.primary },
    addText: { ...typography.bodySemibold, color: colors.primary },
    fieldLabel: { ...typography.captionMedium, color: colors.textSecondary },
    input: { borderWidth: 1, borderColor: colors.border, borderRadius: radii.md, paddingHorizontal: spacing.md, height: 44, ...typography.body, color: colors.textPrimary },
    twoCol: { flexDirection: 'row', gap: spacing.md },
    select: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderColor: colors.border, borderRadius: radii.md, paddingHorizontal: spacing.md, height: 44 },
    selectText: { ...typography.body, color: colors.textPrimary },
    stateRow: { paddingHorizontal: spacing.base, paddingVertical: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.divider },
    parcels: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', backgroundColor: colors.infoLight, borderRadius: radii.md, padding: spacing.sm },
    parcelsText: { ...typography.caption, color: colors.textPrimary, flexShrink: 1 },
    line: { flexDirection: 'row', gap: spacing.md, alignItems: 'center', paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.divider },
    lineName: { ...typography.bodyMedium, color: colors.textPrimary },
    lineTotal: { ...typography.bodySemibold, color: colors.textPrimary },
    meta: { ...typography.caption, color: colors.textSecondary },
    warn: { ...typography.caption, color: colors.error },
    sumRow: { flexDirection: 'row', justifyContent: 'space-between' },
    free: { ...typography.captionMedium, color: colors.successDark },
    totalRow: { paddingTop: spacing.sm, borderTopWidth: 1, borderTopColor: colors.divider },
    totalLabel: { ...typography.bodySemibold, color: colors.textPrimary },
    total: { ...typography.h3, color: colors.textPrimary },
    trust: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', paddingHorizontal: spacing.sm },
    trustText: { ...typography.caption, color: colors.textSecondary, flexShrink: 1 },
    bar: { position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: colors.background, paddingHorizontal: spacing.base, paddingTop: spacing.md, borderTopWidth: 1, borderTopColor: colors.divider, ...shadows.md },
});
