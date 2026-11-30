/**
 * An ad a newspaper sold to a local business, shown under its page or with an
 * edition. Marked "Ad"; a view is counted once a day, taps and calls each time.
 * Links open in the browser; only https links are accepted by the server.
 */

import React, { useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Linking } from 'react-native';
import { Image } from 'expo-image';
import { Phone, ExternalLink, MessageCircle, X } from 'lucide-react-native';
import { apiClient } from '../../api/client';
import { typography } from '../../theme/typography';
import { spacing, radii, shadows } from '../../theme/spacing';
import { colors } from '../../theme/colors';
import { NEWS_INK } from './newsKit';

export type NewsAd = { id: number; title: string; advertiser: string | null; imageUrl: string; linkUrl: string | null; phone: string | null; whatsapp: string | null };

const event = (id: number, kind: 'view' | 'tap' | 'call') => apiClient.post(`/api/news/ads/${id}/event`, { kind }).catch(() => undefined);

export function NewsAdCard({ ad, compact, onClose }: { ad: NewsAd; compact?: boolean; onClose?: () => void }) {
    useEffect(() => { void event(ad.id, 'view'); }, [ad.id]);
    const open = () => { if (ad.linkUrl) { void event(ad.id, 'tap'); void Linking.openURL(ad.linkUrl).catch(() => undefined); } };
    const call = () => { if (ad.phone) { void event(ad.id, 'call'); void Linking.openURL(`tel:${ad.phone}`).catch(() => undefined); } };
    const chat = () => { if (ad.whatsapp) { void event(ad.id, 'tap'); void Linking.openURL(`https://wa.me/91${ad.whatsapp}`).catch(() => undefined); } };

    if (compact) return (
        <View style={s.bar} accessibilityLabel={`Ad: ${ad.title}`}>
            <TouchableOpacity style={s.barMain} onPress={ad.linkUrl ? open : ad.phone ? call : chat} accessibilityRole="button">
                <Image source={{ uri: ad.imageUrl }} style={s.barImg} contentFit="cover" />
                <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={s.adTag}>AD{ad.advertiser ? ` · ${ad.advertiser}` : ''}</Text>
                    <Text style={s.barTitle} numberOfLines={1}>{ad.title}</Text>
                </View>
            </TouchableOpacity>
            {ad.phone ? <TouchableOpacity onPress={call} style={s.barBtn} accessibilityRole="button" accessibilityLabel="Call"><Phone size={18} color="#fff" /></TouchableOpacity> : null}
            {onClose ? <TouchableOpacity onPress={onClose} style={s.barClose} accessibilityRole="button" accessibilityLabel="Hide the ad"><X size={16} color="#E8E2D6" /></TouchableOpacity> : null}
        </View>
    );

    return (
        <View style={s.card} accessibilityLabel={`Ad: ${ad.title}`}>
            <TouchableOpacity onPress={ad.linkUrl ? open : undefined} activeOpacity={ad.linkUrl ? 0.8 : 1} accessibilityRole={ad.linkUrl ? 'link' : undefined}>
                <Image source={{ uri: ad.imageUrl }} style={s.img} contentFit="cover" />
            </TouchableOpacity>
            <View style={s.body}>
                <Text style={s.adTagDark}>AD{ad.advertiser ? ` · ${ad.advertiser}` : ''}</Text>
                <Text style={s.title}>{ad.title}</Text>
                <View style={s.actions}>
                    {ad.linkUrl ? <TouchableOpacity onPress={open} style={s.btn} accessibilityRole="link"><ExternalLink size={15} color={NEWS_INK} /><Text style={s.btnText}>Open</Text></TouchableOpacity> : null}
                    {ad.phone ? <TouchableOpacity onPress={call} style={s.btn} accessibilityRole="button"><Phone size={15} color={NEWS_INK} /><Text style={s.btnText}>Call</Text></TouchableOpacity> : null}
                    {ad.whatsapp ? <TouchableOpacity onPress={chat} style={s.btn} accessibilityRole="button"><MessageCircle size={15} color={NEWS_INK} /><Text style={s.btnText}>WhatsApp</Text></TouchableOpacity> : null}
                </View>
            </View>
        </View>
    );
}

const s = StyleSheet.create({
    card: { backgroundColor: '#fff', borderRadius: radii.lg, overflow: 'hidden', ...shadows.xs },
    img: { width: '100%', aspectRatio: 2 },
    body: { padding: spacing.md, gap: 4 },
    adTagDark: { ...typography.small, color: colors.textTertiary, letterSpacing: 0.8, fontWeight: '700' },
    title: { ...typography.bodySemibold, color: NEWS_INK },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.xs },
    btn: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 36, paddingHorizontal: spacing.md, borderRadius: radii.full, borderWidth: 1, borderColor: '#D8D0BF' },
    btnText: { ...typography.captionMedium, color: NEWS_INK },
    bar: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, backgroundColor: '#24211D', paddingHorizontal: spacing.sm, paddingVertical: 6, borderTopWidth: 1, borderTopColor: '#4A443C' },
    barMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minWidth: 0 },
    barImg: { width: 64, height: 36, borderRadius: 4, backgroundColor: '#3A3631' },
    adTag: { fontSize: 10, color: '#B9B1A2', letterSpacing: 0.8, fontWeight: '700' },
    barTitle: { ...typography.captionMedium, color: '#fff' },
    barBtn: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: '#A3271F' },
    barClose: { width: 32, height: 38, alignItems: 'center', justifyContent: 'center' },
});
