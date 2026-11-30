/**
 * Shop tab: search, categories and the catalogue — UniteFix's own products
 * and partners' listings.
 *
 *   Header       title, my orders, cart; search; Category and Sort buttons
 *                (each opens a sheet) with what is chosen and how many match
 *   Categories   "Shop by category" icon tiles that wrap (shown with no filter)
 *   Grid         2 columns on phones, more on tablets; every tile the same
 *                height, with Add / quantity on the tile itself
 *   Cart bar     items and total above the tab bar, to the cart in one tap
 *
 * Filters live in useShopFilters (kept when a product is opened); the cart is
 * the server's, cached by React Query, so every tile and the bar agree.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, TextInput, RefreshControl, ActivityIndicator } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { Search, Package, X, ArrowUpDown, ChevronDown, LayoutGrid } from 'lucide-react-native';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { spacing, radii } from '../../theme/spacing';
import { useScreenInsets } from '../../theme/layout';
import { EmptyState } from '../../components/ui';
import { useCart, useStoreCategories, useStoreProducts } from '../../hooks/useShopData';
import type { ProductCard } from '../../api/shop.api';
import { useShopFilters, SHOP_SORTS } from '../../stores/shopFilters.store';
import { CartButton } from './parts';
import { CategoryGrid, CategorySheet, SortSheet, ProductTile, TileSkeleton, CartBar, useShopGrid, CategoryIcon, GUTTER, GAP, CART_BAR_SPACE } from './catalog';

export function ShopScreen() {
    const navigation = useNavigation<any>();
    const { headerTop, tabContent } = useScreenInsets();
    const { cols, tile } = useShopGrid();
    const { search, categoryId, sort, setSearch, setCategory, setSort } = useShopFilters();
    const [input, setInput] = useState(search);
    const [sheet, setSheet] = useState<'category' | 'sort' | null>(null);

    // Search as they type, once they pause.
    useEffect(() => { const t = setTimeout(() => setSearch(input.trim()), 350); return () => clearTimeout(t); }, [input, setSearch]);

    const cats = useStoreCategories();
    const cart = useCart();
    const q = useMemo(() => ({ search: search || undefined, categoryId: categoryId ?? undefined, sort }), [search, categoryId, sort]);
    const list = useStoreProducts(q);
    const items = useMemo(() => list.data?.pages.flatMap(p => p.items) ?? [], [list.data]);
    const total = list.data?.pages[0]?.total;
    const category = (cats.data ?? []).find(c => c.id === categoryId) ?? null;
    const filtered = !!search || categoryId != null;
    const hasCartBar = (cart.data?.count ?? 0) > 0;

    const open = useCallback((p: ProductCard) => navigation.navigate('ProductDetail', { id: p.id }), [navigation]);
    const renderItem = useCallback(({ item }: { item: ProductCard }) => <ProductTile p={item} width={tile} onOpen={() => open(item)} />, [tile, open]);

    const header = (
        <View>
            {!filtered && (cats.data?.length ?? 0) > 0 && (
                <CategoryGrid cats={cats.data!} onPick={id => setCategory(id)} onAll={() => setSheet('category')} />
            )}
            <View style={styles.listHead}>
                <Text style={styles.sectionTitle} accessibilityRole="header" numberOfLines={1}>
                    {search ? `Results for "${search}"` : category ? category.name : 'All products'}
                </Text>
                {total != null && <Text style={styles.count}>{total.toLocaleString('en-IN')} item{total === 1 ? '' : 's'}</Text>}
            </View>
        </View>
    );

    return (
        <View style={styles.screen}>
            <View style={[styles.header, { paddingTop: headerTop }]}>
                <View style={styles.titleRow}>
                    <View style={{ flex: 1 }}>
                        <Text style={styles.title} accessibilityRole="header">Shop</Text>
                        <Text style={styles.subtitle} numberOfLines={1}>Computers, spices, dry fruits and home-made food</Text>
                    </View>
                    <TouchableOpacity onPress={() => navigation.navigate('CustomerTabs', { screen: 'BookingsTab', params: { view: 'orders' } })} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel="My orders" hitSlop={6}>
                        <Package size={20} color={colors.textPrimary} />
                    </TouchableOpacity>
                    <CartButton onPress={() => navigation.navigate('Cart')} />
                </View>
                <View style={styles.searchBox}>
                    <Search size={18} color={colors.textTertiary} />
                    <TextInput
                        value={input} onChangeText={setInput} placeholder="Search products, brands, spices…" placeholderTextColor={colors.textTertiary}
                        style={styles.searchInput} returnKeyType="search" onSubmitEditing={() => setSearch(input.trim())} accessibilityLabel="Search products" maxFontSizeMultiplier={1.3}
                    />
                    {!!input && <TouchableOpacity onPress={() => { setInput(''); setSearch(''); }} accessibilityLabel="Clear search" hitSlop={8}><X size={18} color={colors.textTertiary} /></TouchableOpacity>}
                </View>
                <View style={styles.filters}>
                    <TouchableOpacity style={[styles.filterBtn, category && styles.filterBtnOn]} onPress={() => setSheet('category')} accessibilityRole="button" accessibilityLabel={`Category: ${category?.name ?? 'all'}. Change.`}>
                        {category ? <CategoryIcon c={category} size={16} /> : <LayoutGrid size={16} color={colors.textSecondary} />}
                        <Text style={[styles.filterText, category && styles.filterTextOn]} numberOfLines={1} maxFontSizeMultiplier={1.25}>{category?.name ?? 'All categories'}</Text>
                        {category
                            ? <TouchableOpacity onPress={() => setCategory(null)} hitSlop={10} accessibilityRole="button" accessibilityLabel="Show all categories"><X size={15} color={colors.primary} /></TouchableOpacity>
                            : <ChevronDown size={16} color={colors.textSecondary} />}
                    </TouchableOpacity>
                    <TouchableOpacity style={[styles.filterBtn, styles.sortBtn, sort !== 'relevance' && styles.filterBtnOn]} onPress={() => setSheet('sort')} accessibilityRole="button" accessibilityLabel={`Sort: ${SHOP_SORTS.find(x => x.key === sort)?.label}. Change.`}>
                        <ArrowUpDown size={15} color={sort !== 'relevance' ? colors.primary : colors.textSecondary} />
                        <Text style={[styles.filterText, sort !== 'relevance' && styles.filterTextOn]} numberOfLines={1} maxFontSizeMultiplier={1.25}>{sort === 'relevance' ? 'Sort' : SHOP_SORTS.find(x => x.key === sort)?.label}</Text>
                    </TouchableOpacity>
                </View>
            </View>

            <FlatList
                key={`grid-${cols}`}
                data={items}
                keyExtractor={p => String(p.id)}
                numColumns={cols}
                columnWrapperStyle={cols > 1 ? { gap: GAP } : undefined}
                contentContainerStyle={{ paddingHorizontal: GUTTER, paddingTop: spacing.base, gap: GAP, paddingBottom: tabContent + (hasCartBar ? CART_BAR_SPACE : 0) }}
                ListHeaderComponent={header}
                renderItem={renderItem}
                initialNumToRender={6}
                windowSize={7}
                removeClippedSubviews
                onEndReachedThreshold={0.5}
                onEndReached={() => { if (list.hasNextPage && !list.isFetchingNextPage) list.fetchNextPage(); }}
                refreshControl={<RefreshControl refreshing={list.isRefetching && !list.isFetchingNextPage} onRefresh={() => { list.refetch(); cats.refetch(); cart.refetch(); }} tintColor={colors.primary} />}
                ListFooterComponent={list.isFetchingNextPage ? <ActivityIndicator style={{ margin: spacing.lg }} color={colors.primary} /> : null}
                ListEmptyComponent={list.isLoading
                    ? <View style={styles.skeletons}>{Array.from({ length: cols * 2 }, (_, i) => <TileSkeleton key={i} width={tile} />)}</View>
                    : list.isError
                        ? <EmptyState title="Could not load the shop" description="Check your connection and pull down to try again." actionLabel="Try again" onAction={() => list.refetch()} />
                        : <EmptyState title={search ? 'Nothing matches' : 'Nothing here yet'}
                            description={search ? `No products match "${search}". Try another word or category.` : category ? `No ${category.name.toLowerCase()} in stock right now.` : 'New products are on their way. Check back soon.'}
                            actionLabel={filtered ? 'Show everything' : undefined} onAction={filtered ? () => { setInput(''); setSearch(''); setCategory(null); } : undefined} />}
            />

            <CartBar onPress={() => navigation.navigate('Cart')} />
            <CategorySheet visible={sheet === 'category'} cats={cats.data ?? []} value={categoryId} onPick={setCategory} onClose={() => setSheet(null)} />
            <SortSheet visible={sheet === 'sort'} value={sort} onPick={setSort} onClose={() => setSheet(null)} />
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.surface },
    header: { backgroundColor: colors.background, paddingHorizontal: GUTTER, paddingBottom: spacing.md, gap: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.divider },
    titleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    title: { ...typography.h2, color: colors.textPrimary },
    subtitle: { ...typography.caption, color: colors.textSecondary },
    iconBtn: { width: 40, height: 40, borderRadius: radii.full, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
    searchBox: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, backgroundColor: colors.surface, borderRadius: radii.lg, paddingHorizontal: spacing.md, height: 46, borderWidth: 1, borderColor: colors.border },
    searchInput: { flex: 1, ...typography.body, color: colors.textPrimary, paddingVertical: 0 },
    filters: { flexDirection: 'row', gap: spacing.sm },
    filterBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 38, paddingHorizontal: spacing.md, borderRadius: radii.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background, flex: 1, minWidth: 0 },
    sortBtn: { flex: 0, flexShrink: 1, maxWidth: '48%' },
    filterBtnOn: { borderColor: colors.primary, backgroundColor: colors.primarySurface },
    filterText: { ...typography.captionMedium, color: colors.textPrimary, flexShrink: 1, flexGrow: 1 },
    filterTextOn: { color: colors.primary, fontWeight: '700' },
    listHead: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: spacing.sm, marginBottom: spacing.xs },
    sectionTitle: { ...typography.bodySemibold, color: colors.textPrimary, flexShrink: 1 },
    count: { ...typography.caption, color: colors.textTertiary },
    skeletons: { flexDirection: 'row', flexWrap: 'wrap', gap: GAP },
});
