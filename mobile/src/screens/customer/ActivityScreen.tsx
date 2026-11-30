/**
 * The last tab: everything the customer has asked for in one place — service
 * requests (bookings) and Shop orders. Profile opens from the picture at the
 * top of Home.
 */

import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { spacing, radii, shadows } from '../../theme/spacing';
import { useScreenInsets } from '../../theme/layout';
import { MyRequestsScreen } from './MyRequestsScreen';
import { OrdersScreen } from '../shop/OrdersScreen';

export function ActivityScreen() {
    const { headerTop } = useScreenInsets();
    const navigation = useNavigation<any>();
    const route = useRoute<any>();
    const { t } = useTranslation();
    const [view, setView] = useState<'requests' | 'orders'>(route.params?.view === 'orders' ? 'orders' : 'requests');
    useEffect(() => { if (route.params?.view === 'orders' || route.params?.view === 'requests') setView(route.params.view); }, [route.params?.view]);

    return (
        <View style={s.screen}>
            <View style={[s.header, { paddingTop: headerTop }]}>
                <Text style={s.title} accessibilityRole="header">{t('activity.title', 'My activity')}</Text>
                <View style={s.switch} accessibilityRole="tablist">
                    {([['requests', t('activity.requests', 'Service requests')], ['orders', t('activity.orders', 'Shop orders')]] as const).map(([k, label]) => (
                        <TouchableOpacity key={k} onPress={() => setView(k)} style={[s.opt, view === k && s.optOn]} accessibilityRole="tab" accessibilityState={{ selected: view === k }}>
                            <Text style={[s.optText, view === k && s.optTextOn]}>{label}</Text>
                        </TouchableOpacity>
                    ))}
                </View>
            </View>
            <View style={{ flex: 1 }}>
                {view === 'requests' ? <MyRequestsScreen embedded /> : <OrdersScreen embedded navigation={navigation} route={route} />}
            </View>
        </View>
    );
}

const s = StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    header: { paddingHorizontal: spacing.xl, paddingBottom: spacing.sm, gap: spacing.sm, backgroundColor: colors.background },
    title: { ...typography.h2, color: colors.textPrimary },
    switch: { flexDirection: 'row', backgroundColor: '#EEF1F5', borderRadius: radii.full, padding: 3 },
    opt: { flex: 1, minHeight: 40, alignItems: 'center', justifyContent: 'center', borderRadius: radii.full },
    optOn: { backgroundColor: '#fff', ...shadows.xs },
    optText: { ...typography.captionMedium, color: colors.textSecondary },
    optTextOn: { color: colors.textPrimary, fontWeight: '700' },
});
