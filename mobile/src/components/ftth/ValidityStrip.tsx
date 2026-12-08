/**
 * How long a broadband connection has left: "12 days left · Active till Wed,
 * 6 Jan, 11:59 PM". Green while there is time, amber in the last 5 days, red
 * on the last two days and once it has ended — the same days the renewal
 * reminders go out.
 */

import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { CalendarClock } from 'lucide-react-native';
import { spacing, radii } from '../../theme/spacing';
import { validityInfo, type ValidityTone } from '../../utils/ftthDuration';

const TONES: Record<ValidityTone, { bg: string; border: string; strong: string; text: string }> = {
    ok: { bg: '#F0FDF4', border: '#BBF7D0', strong: '#15803D', text: '#166534' },
    soon: { bg: '#FFFBEB', border: '#FDE68A', strong: '#B45309', text: '#92400E' },
    urgent: { bg: '#FEF2F2', border: '#FECACA', strong: '#B91C1C', text: '#991B1B' },
    expired: { bg: '#FEF2F2', border: '#FECACA', strong: '#B91C1C', text: '#991B1B' },
};

export function ValidityStrip({ connection, compact = false }: {
    connection: { validTill?: string | null; daysRemaining?: number | null; isExpired?: boolean };
    compact?: boolean;
}) {
    const info = validityInfo(connection);
    if (!info) return null;
    const t = TONES[info.tone];
    return (
        <View
            style={[styles.strip, compact && styles.compact, { backgroundColor: t.bg, borderColor: t.border }]}
            accessible
            accessibilityLabel={`${info.count != null ? `${info.count} ${info.headline}` : info.headline}. ${info.detail}`}
        >
            <CalendarClock size={compact ? 16 : 18} color={t.strong} />
            <View style={styles.texts}>
                <Text style={[styles.headline, { color: t.strong }]}>
                    {info.count != null && <Text style={styles.count}>{info.count} </Text>}
                    {info.headline}
                </Text>
                <Text style={[styles.detail, { color: t.text }]} numberOfLines={2}>{info.detail}</Text>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    strip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.sm + 2,
        borderRadius: radii.md,
        borderWidth: 1,
        marginTop: spacing.md,
    },
    compact: { marginTop: spacing.sm, paddingVertical: spacing.sm },
    texts: { flex: 1 },
    headline: { fontSize: 14, fontWeight: '700' },
    count: { fontSize: 20, fontWeight: '800' },
    detail: { fontSize: 12, marginTop: 1 },
});
