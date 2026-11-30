/**
 * The Shop's filters: search, category and sort. Kept in one store so the
 * header, the category grid and the sheets agree, and so they are still set
 * when the customer opens a product and comes back.
 */

import { create } from 'zustand';

export const SHOP_SORTS = [
    { key: 'relevance', label: 'Recommended' },
    { key: 'new', label: 'Newest first' },
    { key: 'price_asc', label: 'Price: low to high' },
    { key: 'price_desc', label: 'Price: high to low' },
    { key: 'rating', label: 'Top rated' },
] as const;
export type ShopSort = typeof SHOP_SORTS[number]['key'];

interface ShopFilters {
    search: string;
    categoryId: number | null;
    sort: ShopSort;
    setSearch: (s: string) => void;
    setCategory: (id: number | null) => void;
    setSort: (s: ShopSort) => void;
    reset: () => void;
}

export const useShopFilters = create<ShopFilters>((set) => ({
    search: '',
    categoryId: null,
    sort: 'relevance',
    setSearch: (search) => set({ search }),
    setCategory: (categoryId) => set({ categoryId }),
    setSort: (sort) => set({ sort }),
    reset: () => set({ search: '', categoryId: null, sort: 'relevance' }),
}));
