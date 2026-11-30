/**
 * The Shop catalogue's building blocks:
 *
 *   useShopGrid     columns and tile width for the screen (2 on phones, 3 on
 *                   large phones in landscape / small tablets, 4 on tablets)
 *   ProductTile     one product, the same height in every row, with Add /
 *                   quantity right on it (the cart on the server is the truth)
 *   CategoryGrid    "Shop by category" as icon tiles that wrap — no sideways scroll
 *   CategorySheet   every category, with how many products each has
 *   SortSheet       the sort order
 *   CartBar         what is in the cart, above the tab bar
 */

import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Modal, ActivityIndicator, Alert, useWindowDimensions, ScrollView } from 'react-native';
import { Image } from 'expo-image';
import {
    Plus, Minus, Star, ChevronRight, Check, X, LayoutGrid,
    Monitor, Keyboard, Cpu, Cctv, Camera, Droplets, Wrench, Flame, Nut, CookingPot, Package, Leaf, ShoppingBag,
} from 'lucide-react-native';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { spacing, radii, shadows } from '../../theme/spacing';
import { useScreenInsets } from '../../theme/layout';
import { getApiErrorMessage } from '../../api/client';
import type { ProductCard, StoreCategory } from '../../api/shop.api';
import { useAddToCart, useCart, useRemoveCartLine, useSetCartQuantity } from '../../hooks/useShopData';
import { SHOP_SORTS, type ShopSort } from '../../stores/shopFilters.store';
import { rupees, offPercent } from './parts';

/** Text inside tiles grows with the phone's font size, but not enough to break the grid. */
const FS = 1.25;
export const GUTTER = spacing.base;
export const GAP = spacing.md;

// ── Layout ──────────────────────────────────────────────────────────────

export function useShopGrid() {
    const { width } = useWindowDimensions();
    const cols = width >= 900 ? 4 : width >= 600 ? 3 : 2;
    const tile = Math.floor((width - GUTTER * 2 - GAP * (cols - 1)) / cols);
    const catCols = width >= 600 ? 6 : 4;
    const catTile = Math.floor((width - GUTTER * 2 - spacing.sm * (catCols - 1)) / catCols);
    return { cols, tile, catCols, catTile };
}

// ── Category icons ──────────────────────────────────────────────────────

const ICONS: Array<[RegExp, any]> = [
    [/camera part/i, Camera], [/cc ?tv|cc camera|cctv/i, Cctv], [/camera/i, Camera],
    [/purifier part|spare|parts?$/i, Wrench], [/purifier|water/i, Droplets],
    [/accessor/i, Keyboard], [/computer part|cpu|component/i, Cpu], [/computer|laptop|desktop|monitor/i, Monitor],
    [/spice|masala/i, Flame], [/dry fruit|nut/i, Nut], [/home.?made|food|snack|pickle/i, CookingPot], [/organic|herb|tea/i, Leaf],
];
export function CategoryIcon({ c, size = 22 }: { c: Pick<StoreCategory, 'name' | 'iconUrl'>; size?: number }) {
    if (c.iconUrl) return <Image source={{ uri: c.iconUrl }} style={{ width: size + 6, height: size + 6 }} contentFit="contain" />;
    const Icon = ICONS.find(([re]) => re.test(c.name))?.[1] ?? Package;
    return <Icon size={size} color={colors.primary} strokeWidth={1.8} />;
}

// ── Product tile ────────────────────────────────────────────────────────

/** The cart line for a product bought without options, and the actions on it. */
function useLineFor(p: ProductCard) {
    const cart = useCart();
    const add = useAddToCart();
    const setQty = useSetCartQuantity();
    const remove = useRemoveCartLine();
    const line = cart.data?.lines.find(l => l.productId === p.id && l.variantId == null) ?? null;
    const busy = add.isPending || setQty.isPending || remove.isPending;
    const fail = (title: string) => (e: unknown) => Alert.alert(title, getApiErrorMessage(e));
    return {
        line, busy,
        add: () => add.mutate({ productId: p.id, quantity: 1 }, { onError: fail('Not added') }),
        more: () => line && setQty.mutate({ lineId: line.id, quantity: line.quantity + 1 }, { onError: fail('Not changed') }),
        less: () => line && (line.quantity <= 1
            ? remove.mutate(line.id, { onError: fail('Not removed') })
            : setQty.mutate({ lineId: line.id, quantity: line.quantity - 1 }, { onError: fail('Not changed') })),
    };
}

export const ProductTile = React.memo(function ProductTile({ p, width, onOpen }: { p: ProductCard; width: number; onOpen: () => void }) {
    const { line, busy, add, more, less } = useLineFor(p);
    const off = offPercent(p.price, p.mrp);
    const max = line ? line.available : Infinity;
    return (
        <View style={[s.tile, { width }]}>
            <TouchableOpacity onPress={onOpen} activeOpacity={0.9} accessibilityRole="button"
                accessibilityLabel={`${p.name}, ${rupees(p.price)}${off ? `, ${off}% off` : ''}${p.inStock ? '' : ', out of stock'}`}>
                <View style={[s.imgBox, { height: width }]}>
                    {p.image
                        ? <Image source={{ uri: p.image }} style={StyleSheet.absoluteFill} contentFit="cover" transition={150} recyclingKey={String(p.id)} />
                        : <ShoppingBag size={Math.round(width / 4)} color={colors.textDisabled} />}
                    {off > 0 && p.inStock && <View style={s.offBadge}><Text style={s.offText} maxFontSizeMultiplier={1.1}>{off}% OFF</Text></View>}
                    {p.inStock && p.lowStock && <View style={s.lowBadge}><Text style={s.lowText} maxFontSizeMultiplier={1.1}>Few left</Text></View>}
                    {!p.inStock && <View style={s.soldOut}><Text style={s.soldOutText} maxFontSizeMultiplier={1.1}>Out of stock</Text></View>}
                </View>
                <View style={s.body}>
                    <Text style={s.seller} numberOfLines={1} maxFontSizeMultiplier={FS}>{p.soldByUnitefix ? 'UniteFix' : p.seller}</Text>
                    <Text style={s.name} numberOfLines={2} maxFontSizeMultiplier={FS}>{p.name}</Text>
                    <View style={s.ratingRow}>
                        {p.rating != null && p.ratingCount > 0 ? <>
                            <Star size={12} color={colors.warning} fill={colors.warning} />
                            <Text style={s.rating} maxFontSizeMultiplier={FS}>{p.rating.toFixed(1)}</Text>
                            <Text style={s.ratingCount} maxFontSizeMultiplier={FS}>({p.ratingCount})</Text>
                        </> : <Text style={s.ratingCount} maxFontSizeMultiplier={FS}>{p.category}</Text>}
                    </View>
                    <View style={s.priceRow}>
                        <Text style={s.price} maxFontSizeMultiplier={FS}>{rupees(p.price)}</Text>
                        {off > 0 && <Text style={s.mrp} numberOfLines={1} maxFontSizeMultiplier={FS}>{rupees(p.mrp)}</Text>}
                    </View>
                </View>
            </TouchableOpacity>
            <View style={s.action}>
                {!p.inStock ? (
                    <View style={[s.btn, s.btnOff]}><Text style={s.btnOffText} maxFontSizeMultiplier={FS}>Out of stock</Text></View>
                ) : p.hasOptions ? (
                    <TouchableOpacity style={[s.btn, s.btnOutline]} onPress={onOpen} accessibilityRole="button" accessibilityLabel={`Choose an option of ${p.name}`}>
                        <Text style={s.btnOutlineText} maxFontSizeMultiplier={FS}>Choose</Text><ChevronRight size={15} color={colors.primary} />
                    </TouchableOpacity>
                ) : line ? (
                    <View style={[s.btn, s.stepper]} accessibilityLabel={`${line.quantity} in cart`}>
                        <TouchableOpacity style={s.stepBtn} onPress={less} disabled={busy} accessibilityRole="button" accessibilityLabel={line.quantity <= 1 ? 'Remove from cart' : 'One fewer'} hitSlop={6}>
                            <Minus size={16} color={colors.textInverse} />
                        </TouchableOpacity>
                        {busy ? <ActivityIndicator size="small" color={colors.textInverse} /> : <Text style={s.stepVal} maxFontSizeMultiplier={1.1}>{line.quantity}</Text>}
                        <TouchableOpacity style={s.stepBtn} onPress={more} disabled={busy || line.quantity >= max} accessibilityRole="button" accessibilityLabel="One more" hitSlop={6}>
                            <Plus size={16} color={line.quantity >= max ? 'rgba(255,255,255,0.4)' : colors.textInverse} />
                        </TouchableOpacity>
                    </View>
                ) : (
                    <TouchableOpacity style={[s.btn, s.btnOutline]} onPress={add} disabled={busy} accessibilityRole="button" accessibilityLabel={`Add ${p.name} to cart`}>
                        {busy ? <ActivityIndicator size="small" color={colors.primary} /> : <><Plus size={15} color={colors.primary} /><Text style={s.btnOutlineText} maxFontSizeMultiplier={FS}>Add</Text></>}
                    </TouchableOpacity>
                )}
            </View>
        </View>
    );
});

export function TileSkeleton({ width }: { width: number }) {
    return (
        <View style={[s.tile, { width }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <View style={[s.imgBox, { height: width }]} />
            <View style={s.body}>
                <View style={[s.bone, { width: '45%', height: 10 }]} />
                <View style={[s.bone, { width: '90%', height: 12 }]} />
                <View style={[s.bone, { width: '70%', height: 12 }]} />
                <View style={[s.bone, { width: '40%', height: 14, marginTop: 6 }]} />
            </View>
            <View style={s.action}><View style={[s.btn, s.bone]} /></View>
        </View>
    );
}

// ── Categories ──────────────────────────────────────────────────────────

export function CategoryGrid({ cats, onPick, onAll }: { cats: StoreCategory[]; onPick: (id: number) => void; onAll: () => void }) {
    const { catCols, catTile } = useShopGrid();
    const room = catCols * 2;                 // two rows at most
    const many = cats.length > room;
    const shown = many ? cats.slice(0, room - 1) : cats;
    return (
        <View style={s.catWrap}>
            <Text style={s.sectionTitle} accessibilityRole="header" maxFontSizeMultiplier={FS}>Shop by category</Text>
            <View style={s.catGrid}>
                {shown.map(c => (
                    <TouchableOpacity key={c.id} style={[s.catTile, { width: catTile }]} onPress={() => onPick(c.id)} accessibilityRole="button" accessibilityLabel={`${c.name}, ${c.count} products`}>
                        <View style={s.catIcon}><CategoryIcon c={c} /></View>
                        <Text style={s.catName} numberOfLines={2} maxFontSizeMultiplier={1.15}>{c.name}</Text>
                    </TouchableOpacity>
                ))}
                {many && (
                    <TouchableOpacity style={[s.catTile, { width: catTile }]} onPress={onAll} accessibilityRole="button" accessibilityLabel="All categories">
                        <View style={[s.catIcon, s.catIconAll]}><LayoutGrid size={22} color={colors.textSecondary} strokeWidth={1.8} /></View>
                        <Text style={s.catName} numberOfLines={2} maxFontSizeMultiplier={1.15}>All categories</Text>
                    </TouchableOpacity>
                )}
            </View>
        </View>
    );
}

function Sheet({ visible, title, onClose, children }: { visible: boolean; title: string; onClose: () => void; children: React.ReactNode }) {
    const { bottomBar } = useScreenInsets();
    const { height } = useWindowDimensions();
    return (
        <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
            <View style={s.sheetWrap}>
                <TouchableOpacity style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" />
                <View style={[s.sheet, { paddingBottom: bottomBar, maxHeight: height * 0.8 }]}>
                    <View style={s.grabber} />
                    <View style={s.sheetHead}>
                        <Text style={s.sheetTitle} accessibilityRole="header">{title}</Text>
                        <TouchableOpacity onPress={onClose} style={s.sheetClose} accessibilityRole="button" accessibilityLabel="Close" hitSlop={8}><X size={20} color={colors.textSecondary} /></TouchableOpacity>
                    </View>
                    {children}
                </View>
            </View>
        </Modal>
    );
}

export function CategorySheet({ visible, cats, value, onPick, onClose }: { visible: boolean; cats: StoreCategory[]; value: number | null; onPick: (id: number | null) => void; onClose: () => void }) {
    const total = cats.reduce((a, c) => a + c.count, 0);
    const rows: Array<{ id: number | null; name: string; count: number; iconUrl: string | null }> = [{ id: null, name: 'All products', count: total, iconUrl: null }, ...cats];
    return (
        <Sheet visible={visible} title="Categories" onClose={onClose}>
            <ScrollView contentContainerStyle={{ paddingHorizontal: GUTTER }} showsVerticalScrollIndicator={false}>
                {rows.map(c => {
                    const on = value === c.id;
                    return (
                        <TouchableOpacity key={c.id ?? 'all'} style={[s.optRow, on && s.optRowOn]} onPress={() => { onPick(c.id); onClose(); }} accessibilityRole="radio" accessibilityState={{ checked: on }}>
                            <View style={[s.optIcon, on && s.optIconOn]}>{c.id == null ? <LayoutGrid size={20} color={colors.primary} strokeWidth={1.8} /> : <CategoryIcon c={c} size={20} />}</View>
                            <Text style={[s.optText, on && s.optTextOn]} numberOfLines={1}>{c.name}</Text>
                            <Text style={s.optCount}>{c.count}</Text>
                            {on && <Check size={18} color={colors.primary} />}
                        </TouchableOpacity>
                    );
                })}
            </ScrollView>
        </Sheet>
    );
}

export function SortSheet({ visible, value, onPick, onClose }: { visible: boolean; value: ShopSort; onPick: (s: ShopSort) => void; onClose: () => void }) {
    return (
        <Sheet visible={visible} title="Sort by" onClose={onClose}>
            <View style={{ paddingHorizontal: GUTTER }}>
                {SHOP_SORTS.map(o => {
                    const on = value === o.key;
                    return (
                        <TouchableOpacity key={o.key} style={[s.optRow, on && s.optRowOn]} onPress={() => { onPick(o.key); onClose(); }} accessibilityRole="radio" accessibilityState={{ checked: on }}>
                            <Text style={[s.optText, on && s.optTextOn]}>{o.label}</Text>
                            {on && <Check size={18} color={colors.primary} />}
                        </TouchableOpacity>
                    );
                })}
            </View>
        </Sheet>
    );
}

// ── Cart bar ────────────────────────────────────────────────────────────

export const CART_BAR_SPACE = 64;

export function CartBar({ onPress }: { onPress: () => void }) {
    const { fabBottom } = useScreenInsets();
    const { data } = useCart();
    if (!data || data.count <= 0) return null;
    return (
        <TouchableOpacity style={[s.cartBar, { bottom: fabBottom }]} onPress={onPress} activeOpacity={0.9} accessibilityRole="button"
            accessibilityLabel={`View cart: ${data.count} item${data.count === 1 ? '' : 's'}, ${rupees(data.total)}`}>
            <View style={{ flex: 1 }}>
                <Text style={s.cartBarCount} maxFontSizeMultiplier={1.2}>{data.count} item{data.count === 1 ? '' : 's'}</Text>
                <Text style={s.cartBarTotal} maxFontSizeMultiplier={1.2}>{rupees(data.total)}{data.savings > 0 ? <Text style={s.cartBarSave}>{`  ·  you save ${rupees(data.savings)}`}</Text> : null}</Text>
            </View>
            <Text style={s.cartBarCta} maxFontSizeMultiplier={1.2}>View cart</Text>
            <ChevronRight size={18} color={colors.textInverse} />
        </TouchableOpacity>
    );
}

const s = StyleSheet.create({
    tile: { backgroundColor: colors.background, borderRadius: radii.lg, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' },
    imgBox: { backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
    offBadge: { position: 'absolute', top: spacing.sm, left: spacing.sm, backgroundColor: colors.successDark, borderRadius: radii.sm, paddingHorizontal: 6, paddingVertical: 2 },
    offText: { color: colors.textInverse, fontSize: 10, fontWeight: '800', letterSpacing: 0.3 },
    lowBadge: { position: 'absolute', top: spacing.sm, right: spacing.sm, backgroundColor: colors.warningLight, borderRadius: radii.sm, paddingHorizontal: 6, paddingVertical: 2 },
    lowText: { color: colors.warningDark, fontSize: 10, fontWeight: '700' },
    soldOut: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(255,255,255,0.65)', alignItems: 'center', justifyContent: 'center' },
    soldOutText: { ...typography.captionMedium, color: colors.textSecondary, backgroundColor: colors.background, paddingHorizontal: spacing.sm, paddingVertical: 3, borderRadius: radii.sm, overflow: 'hidden' },
    body: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, gap: 3 },
    seller: { ...typography.small, color: colors.textTertiary },
    name: { ...typography.captionMedium, color: colors.textPrimary, lineHeight: 18, height: 36 },
    ratingRow: { flexDirection: 'row', alignItems: 'center', gap: 3, height: 16 },
    rating: { ...typography.small, color: colors.textPrimary, fontWeight: '600' },
    ratingCount: { ...typography.small, color: colors.textTertiary },
    priceRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6, height: 24 },
    price: { ...typography.bodySemibold, color: colors.textPrimary },
    mrp: { ...typography.small, color: colors.textTertiary, textDecorationLine: 'line-through', flexShrink: 1 },
    action: { padding: spacing.md, paddingTop: spacing.sm },
    btn: { height: 36, borderRadius: radii.md, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4 },
    btnOutline: { borderWidth: 1.5, borderColor: colors.primary, backgroundColor: colors.primarySurface },
    btnOutlineText: { ...typography.captionMedium, fontWeight: '700', color: colors.primary },
    btnOff: { backgroundColor: colors.surface },
    btnOffText: { ...typography.captionMedium, color: colors.textTertiary },
    stepper: { backgroundColor: colors.primary, justifyContent: 'space-between' },
    stepBtn: { width: 40, height: 36, alignItems: 'center', justifyContent: 'center' },
    stepVal: { ...typography.bodySemibold, color: colors.textInverse, minWidth: 24, textAlign: 'center' },
    bone: { backgroundColor: colors.divider, borderRadius: radii.sm },
    catWrap: { gap: spacing.md, marginBottom: spacing.lg },
    sectionTitle: { ...typography.bodySemibold, color: colors.textPrimary },
    catGrid: { flexDirection: 'row', flexWrap: 'wrap', columnGap: spacing.sm, rowGap: spacing.md },
    catTile: { alignItems: 'center', gap: 6 },
    catIcon: { width: 56, height: 56, borderRadius: radii.lg, backgroundColor: colors.primarySurface, alignItems: 'center', justifyContent: 'center' },
    catIconAll: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
    catName: { ...typography.small, color: colors.textPrimary, textAlign: 'center', lineHeight: 15 },
    sheetWrap: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.scrim },
    sheet: { backgroundColor: colors.background, borderTopLeftRadius: radii['2xl'], borderTopRightRadius: radii['2xl'], paddingTop: spacing.sm, ...shadows.lg },
    grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border, marginBottom: spacing.sm },
    sheetHead: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: GUTTER, paddingBottom: spacing.sm },
    sheetTitle: { ...typography.h4, color: colors.textPrimary, flex: 1 },
    sheetClose: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
    optRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 52, paddingHorizontal: spacing.sm, borderRadius: radii.md },
    optRowOn: { backgroundColor: colors.primarySurface },
    optIcon: { width: 36, height: 36, borderRadius: radii.md, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
    optIconOn: { backgroundColor: colors.background },
    optText: { ...typography.body, color: colors.textPrimary, flex: 1 },
    optTextOn: { color: colors.primary, fontWeight: '600' },
    optCount: { ...typography.caption, color: colors.textTertiary, minWidth: 24, textAlign: 'right' },
    cartBar: { position: 'absolute', left: GUTTER, right: GUTTER, minHeight: 56, borderRadius: radii.xl, backgroundColor: colors.textPrimary, flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.base, gap: spacing.sm, ...shadows.lg },
    cartBarCount: { ...typography.small, color: 'rgba(255,255,255,0.7)' },
    cartBarTotal: { ...typography.bodySemibold, color: colors.textInverse },
    cartBarSave: { ...typography.small, color: '#6EE7B7', fontWeight: '600' },
    cartBarCta: { ...typography.captionMedium, fontWeight: '700', color: colors.textInverse },
});
