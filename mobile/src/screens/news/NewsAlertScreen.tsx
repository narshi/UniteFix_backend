/**
 * Breaking news from a paper the reader follows: opened from the notification
 * or the "Breaking" strip. The story, a button to today's paper, mute this
 * paper's alerts, and report a story that looks wrong.
 */

import React, { useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator, Alert } from 'react-native';
import { Image } from 'expo-image';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, BellOff, Bell, Flag, Newspaper } from 'lucide-react-native';
import { apiClient } from '../../api/client';
import { ScreenHeader, EmptyState } from '../../components/ui';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { spacing, radii, shadows } from '../../theme/spacing';
import { useScreenInsets } from '../../theme/layout';
import { NEWS_INK, NEWS_PAPER, NEWS_RED } from './newsKit';
import { NewsAdCard, type NewsAd } from './NewsAdCard';

type Story = {
    id: number; paperId: number; paper: string; logoUrl: string | null; headline: string; body: string | null; imageUrl: string | null; at: string;
    editionId: number | null; edition: { id: number; editionDate: string; title: string } | null; following: boolean; alertsMuted: boolean; ad: NewsAd | null;
};

export const ago = (d: string) => {
    const m = Math.round((Date.now() - new Date(d).getTime()) / 60_000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
    return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};

export function NewsAlertScreen({ navigation, route }: any) {
    const { scrollBottom } = useScreenInsets();
    const qc = useQueryClient();
    const id: number = Number(route.params?.alertId);
    const q = useQuery<Story>({ queryKey: ['news', 'alert', id], queryFn: async () => (await apiClient.get(`/api/news/alerts/${id}`)).data.data, enabled: !!id, retry: false });
    const [busy, setBusy] = useState(false);
    const a = q.data;

    const mute = async () => {
        if (!a) return;
        setBusy(true);
        try { await apiClient.post(`/api/news/papers/${a.paperId}/alerts`, { muted: !a.alertsMuted }); await q.refetch(); void qc.invalidateQueries({ queryKey: ['news', 'paper', a.paperId] }); }
        catch { Alert.alert('Not changed', 'Check your connection and try again.'); }
        finally { setBusy(false); }
    };
    const report = () => {
        if (!a) return;
        const send = (reason: string) => apiClient.post(`/api/news/alerts/${a.id}/report`, { reason })
            .then(r => Alert.alert('Reported', r.data?.message ?? 'Thanks. UniteFix will look at it.'))
            .catch(() => Alert.alert('Not sent', 'Check your connection and try again.'));
        Alert.alert('Report this story', 'What is wrong with it?', [
            { text: 'It is false or misleading', onPress: () => send('False or misleading') },
            { text: 'Hateful or harmful', onPress: () => send('Hateful or harmful') },
            { text: 'Something else', onPress: () => send('Something else') },
            { text: 'Cancel', style: 'cancel' },
        ]);
    };

    if (q.isError) return (
        <View style={s.screen}>
            <ScreenHeader title="Breaking news" onBack={() => navigation.goBack()} />
            <EmptyState icon={<Newspaper size={40} color={colors.textTertiary} />} title="This story is no longer available" description="The paper or UniteFix may have removed it." actionLabel="Newspapers" onAction={() => navigation.navigate('CustomerTabs', { screen: 'NewsTab' })} />
        </View>
    );
    if (!a) return (
        <View style={s.screen}>
            <ScreenHeader title="Breaking news" onBack={() => navigation.goBack()} />
            <ActivityIndicator style={{ marginTop: spacing['3xl'] }} color={NEWS_RED} />
        </View>
    );
    return (
        <View style={s.screen}>
            <ScreenHeader title={a.paper} onBack={() => navigation.goBack()} />
            <ScrollView contentContainerStyle={[s.content, { paddingBottom: scrollBottom }]}>
                <View style={s.card}>
                    <View style={s.kickerRow}><View style={s.kicker}><Text style={s.kickerText}>BREAKING</Text></View><Text style={s.when}>{ago(a.at)}</Text></View>
                    <Text style={s.headline} accessibilityRole="header">{a.headline}</Text>
                    {a.imageUrl ? <Image source={{ uri: a.imageUrl }} style={s.photo} contentFit="cover" accessibilityLabel="Photo with the story" /> : null}
                    {a.body ? <Text style={s.body} selectable>{a.body}</Text> : null}
                    <TouchableOpacity style={s.paperBtn} onPress={() => a.paperId && navigation.navigate('NewsPaper', { paperId: a.paperId })} accessibilityRole="button">
                        {a.logoUrl ? <Image source={{ uri: a.logoUrl }} style={s.logo} contentFit="contain" /> : null}
                        <Text style={s.from}>From {a.paper}</Text>
                    </TouchableOpacity>
                </View>
                {a.editionId ? (
                    <TouchableOpacity style={s.read} onPress={() => navigation.navigate('NewsReader', { editionId: a.editionId, paper: a.paper, date: a.edition?.editionDate })} accessibilityRole="button">
                        <BookOpen size={18} color="#fff" /><Text style={s.readText}>Read today's {a.paper}</Text>
                    </TouchableOpacity>
                ) : null}
                <View style={s.row}>
                    {a.following ? (
                        <TouchableOpacity style={s.ghost} onPress={mute} disabled={busy} accessibilityRole="switch" accessibilityState={{ checked: !a.alertsMuted }}>
                            {a.alertsMuted ? <Bell size={16} color={NEWS_INK} /> : <BellOff size={16} color={NEWS_INK} />}
                            <Text style={s.ghostText}>{a.alertsMuted ? 'Turn on breaking news' : 'Mute breaking news'}</Text>
                        </TouchableOpacity>
                    ) : null}
                    <TouchableOpacity style={s.ghost} onPress={report} accessibilityRole="button"><Flag size={16} color={NEWS_INK} /><Text style={s.ghostText}>Report</Text></TouchableOpacity>
                </View>
                {a.ad ? <NewsAdCard ad={a.ad} /> : null}
            </ScrollView>
        </View>
    );
}

const s = StyleSheet.create({
    screen: { flex: 1, backgroundColor: NEWS_PAPER },
    content: { padding: spacing.base, gap: spacing.md },
    card: { backgroundColor: '#fff', borderRadius: radii.lg, padding: spacing.lg, gap: spacing.md, borderTopWidth: 3, borderTopColor: NEWS_RED, ...shadows.sm },
    kickerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    kicker: { backgroundColor: NEWS_RED, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
    kickerText: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 1 },
    when: { ...typography.small, color: colors.textTertiary },
    headline: { ...typography.h3, color: NEWS_INK },
    photo: { width: '100%', aspectRatio: 16 / 10, borderRadius: radii.md, backgroundColor: '#F1EEE7' },
    body: { ...typography.body, color: '#2E2923', lineHeight: 23 },
    paperBtn: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingTop: spacing.sm, borderTopWidth: 1, borderTopColor: '#EEE8DC' },
    logo: { width: 72, height: 28 },
    from: { ...typography.caption, color: colors.textSecondary },
    read: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm, minHeight: 50, borderRadius: radii.full, backgroundColor: NEWS_RED },
    readText: { ...typography.button, color: '#fff' },
    row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, justifyContent: 'center' },
    ghost: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: spacing.md, borderRadius: radii.full, borderWidth: 1, borderColor: '#D8D0BF', backgroundColor: '#fff' },
    ghostText: { ...typography.captionMedium, color: NEWS_INK },
});
