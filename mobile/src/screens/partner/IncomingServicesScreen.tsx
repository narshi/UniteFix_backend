/**
 * Incoming Services Screen — Partner sees assigned jobs
 */

import React from 'react';
import {
    View,
    Text,
    StyleSheet,
    FlatList,
    TouchableOpacity,
    RefreshControl,
    ActivityIndicator,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { MapPin, Calendar, ChevronRight, Inbox, WifiOff, Bell, AlertTriangle, Phone } from 'lucide-react-native';
import { callCustomer, canCallCustomer } from '../../utils/callCustomer';
import { useAssignments } from '../../hooks/usePartnerData';
import { useProfile, useUnreadNotificationCount } from '../../hooks/useCustomerData';
import { useServiceability } from '../../hooks/useServiceability';
import { ProfileCompletionGate, isProfileIncomplete } from '../../components/ProfileCompletionGate';
import { useAuthStore } from '../../stores/auth.store';
import { Assignment } from '../../api/partner.api';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { spacing, radii, shadows } from '../../theme/spacing';
import { EmptyState } from '../../components/ui/EmptyState';
import { useTranslation } from 'react-i18next';
import { useScreenInsets } from '../../theme/layout';

export function getStatusConfig(t: any) {
    return {
        pending: { bg: colors.warningLight, text: colors.warning, label: t('partner.status_pending') },
        assigned: { bg: colors.infoLight, text: colors.info, label: t('partner.status_new') },
        accepted: { bg: colors.primarySurface, text: colors.primary, label: t('partner.status_accepted') },
        reached: { bg: colors.primarySurface, text: colors.primary, label: 'Arrived' },
        in_progress: { bg: colors.primarySurface, text: colors.primary, label: t('partner.status_in_progress') },
        pending_payment: { bg: colors.warningLight, text: colors.warning, label: 'Awaiting Payment' },
        completed: { bg: colors.successLight, text: colors.success, label: t('partner.status_completed') },
        cancelled: { bg: colors.errorLight, text: colors.error, label: t('partner.status_cancelled') },
        denied: { bg: colors.errorLight, text: colors.error, label: t('partner.status_denied') },
    };
}

function AssignmentCard({ item, onPress, t }: { item: Assignment; onPress: () => void, t: any }) {
    const config = getStatusConfig(t)[item.status as keyof ReturnType<typeof getStatusConfig>] || getStatusConfig(t).pending;
    const date = new Date(item.createdAt).toLocaleDateString('en-IN', {
        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });

    return (
        <TouchableOpacity style={styles.card} onPress={onPress} activeOpacity={0.7}>
            <View style={styles.cardHeader}>
                <Text style={styles.serviceType} numberOfLines={1}>{item.serviceType.replace(/_/g, ' ')}</Text>
                <View style={[styles.badge, { backgroundColor: config.bg }]}>
                    <Text style={[styles.badgeText, { color: config.text }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>{config.label}</Text>
                </View>
            </View>

            <Text style={styles.description} numberOfLines={2}>{item.description}</Text>

            {(item as any).pricingSnapshot?.snapshotVersion === 2 && Number((item as any).pricingSnapshot?.technicianEarning) > 0 && (
                <Text style={styles.earnText}>You'll earn ₹{Number((item as any).pricingSnapshot.technicianEarning).toFixed(2)}</Text>
            )}

            <View style={styles.infoRow}>
                <MapPin size={13} color={colors.textSecondary} />
                <Text style={styles.infoText} numberOfLines={1}>{item.detailsHidden ? (item.area ?? item.address) : item.address}</Text>
            </View>
            <View style={styles.cardFooter}>
                <View style={[styles.infoRow, styles.footerDate]}>
                    <Calendar size={13} color={colors.textSecondary} />
                    <Text style={styles.infoText} numberOfLines={1}>{date}</Text>
                </View>
                <View style={styles.footerActions}>
                    {canCallCustomer(item.status, item.customerPhone) && (
                        <TouchableOpacity
                            style={styles.callChip}
                            onPress={() => callCustomer(item.customerPhone, item.customerName)}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                            accessibilityRole="button"
                            accessibilityLabel={`Call ${item.customerName ?? 'customer'}`}
                        >
                            <Phone size={14} color={colors.success} />
                            <Text style={styles.callChipText} maxFontSizeMultiplier={1.3}>Call</Text>
                        </TouchableOpacity>
                    )}
                    <ChevronRight size={18} color={colors.textSecondary} />
                </View>
            </View>
        </TouchableOpacity>
    );
}

export function IncomingServicesScreen() {
    const { headerTop, tabContent } = useScreenInsets();
    const { t } = useTranslation();
    const { data: assignments, isLoading, isError, refetch, isRefetching } = useAssignments();
    const { data: unreadCount = 0 } = useUnreadNotificationCount();
    const navigation = useNavigation<NativeStackNavigationProp<any>>();

    /**
     * Experts get the same serviceability answer customers do, because it
     * decides whether they will ever be sent work: jobs are only dispatched in
     * pin codes we cover, so an expert registered outside one sits on an empty
     * queue forever with nothing explaining why.
     *
     * Shown as a banner ABOVE the list rather than replacing it — unlike the
     * customer screen, which swaps out the catalogue. An expert may already have
     * live jobs, and hiding those to display a notice would stop them working.
     */
    const { data: profile } = useProfile();
    const storedPin = useAuthStore((s) => s.user?.pinCode);
    const { isServiceable, pinCode } = useServiceability(profile?.pinCode ?? storedPin);

    // An expert with no base location is never assigned anything, and nothing
    // on screen says why. Blocks rather than warns, for the same reason.
    const profileGaps = isProfileIncomplete({
        homeAddress: profile?.homeAddress,
        pinCode: profile?.pinCode ?? storedPin,
    });

    // Show incoming (non-completed, non-denied) first
    const incoming = (assignments || []).filter(
        (a: Assignment) => !['completed', 'cancelled', 'denied'].includes(a.status)
    );

    // Header stays mounted while loading so the screen doesn't flash between
    // a bare spinner and the full layout.
    const renderBody = () => {
        if (isLoading) {
            return (
                <View style={styles.center}>
                    <ActivityIndicator size="large" color={colors.primary} />
                </View>
            );
        }

        // Without this branch a failed request fell through to the empty state,
        // telling partners they had no jobs when the request had actually failed.
        if (isError) {
            return (
                <View style={styles.center}>
                    <EmptyState
                        icon={<WifiOff size={36} color={colors.error} />}
                        title={t('partner.assignments_load_failed')}
                        description={t('common.check_connection')}
                        actionLabel={t('common.retry')}
                        onAction={() => refetch()}
                    />
                </View>
            );
        }

        return (
            <FlatList
                data={incoming}
                ListHeaderComponent={
                    isServiceable === false ? (
                        <View style={styles.unserviceableCard}>
                            <AlertTriangle size={22} color={colors.warning} />
                            <View style={styles.unserviceableContent}>
                                <Text style={styles.unserviceableTitle}>
                                    {t('partner.unserviceable_title', 'Your area is not covered yet')}
                                </Text>
                                <Text style={styles.unserviceableSubtitle}>
                                    {t(
                                        'partner.unserviceable_subtitle',
                                        'We do not take bookings in pin code {{pinCode}} yet, so no jobs will be assigned to you here. Update your pin code in your profile if you have moved.',
                                        { pinCode },
                                    )}
                                </Text>
                            </View>
                        </View>
                    ) : null
                }
                renderItem={({ item }) => (
                    <AssignmentCard
                        item={item}
                        onPress={() => navigation.navigate('AssignmentDetail', { assignment: item })}
                        t={t}
                    />
                )}
                keyExtractor={(item) => item.id.toString()}
                contentContainerStyle={[styles.listContent, { paddingBottom: tabContent }]}
                showsVerticalScrollIndicator={false}
                refreshControl={
                    <RefreshControl refreshing={isRefetching} onRefresh={refetch} colors={[colors.primary]} />
                }
                ListEmptyComponent={
                    <EmptyState
                        icon={<Inbox size={36} color={colors.textDisabled} />}
                        title={t('partner.no_incoming')}
                        description={t('partner.no_incoming_desc')}
                    />
                }
            />
        );
    };

    return (
        <View style={styles.container}>
            <ProfileCompletionGate
                visible={!!profile && profileGaps.incomplete}
                isExpert
                missingAddress={profileGaps.missingAddress}
                missingPinCode={profileGaps.missingPinCode}
            />

            <View style={[styles.header, { paddingTop: headerTop }]}>
                <View style={styles.headerRow}>
                    <View style={styles.headerTextCol}>
                        <Text style={styles.headerTitle}>{t('partner.incoming_services')}</Text>
                        <Text style={styles.headerSub}>
                            {isError
                                ? t('common.unavailable', 'Unavailable')
                                : `${incoming.length} ${incoming.length === 1 ? t('partner.active_assignment') : t('partner.active_assignments')}`}
                        </Text>
                    </View>

                    {/* The expert's only way into the notification feed — without
                        it a missed push is unrecoverable. */}
                    <TouchableOpacity
                        style={styles.bellButton}
                        onPress={() => navigation.navigate('Notifications')}
                        activeOpacity={0.7}
                        accessibilityLabel="Notifications"
                    >
                        <Bell size={20} color={colors.textPrimary} strokeWidth={2} />
                        {unreadCount > 0 && (
                            <View style={styles.bellBadge}>
                                <Text style={styles.bellBadgeText}>
                                    {unreadCount > 9 ? '9+' : unreadCount}
                                </Text>
                            </View>
                        )}
                    </TouchableOpacity>
                </View>
            </View>

            {renderBody()}
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.surface },
    center: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.surface },
    header: { paddingBottom: spacing.lg, paddingHorizontal: spacing.xl,
        backgroundColor: colors.background, borderBottomWidth: 1, borderBottomColor: colors.divider,
    },
    headerRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
    headerTextCol: { flex: 1, minWidth: 0 },
    headerTitle: { ...typography.h2, color: colors.textPrimary },
    headerSub: { ...typography.caption, color: colors.textSecondary, marginTop: spacing.xs },
    bellButton: {
        width: 40, height: 40, borderRadius: 20,
        alignItems: 'center', justifyContent: 'center',
        backgroundColor: colors.surface,
        borderWidth: 1, borderColor: colors.border,
        marginLeft: spacing.md,
    },
    bellBadge: {
        position: 'absolute', top: 2, right: 2,
        minWidth: 16, height: 16, borderRadius: 8,
        paddingHorizontal: 3,
        backgroundColor: colors.error,
        alignItems: 'center', justifyContent: 'center',
    },
    bellBadgeText: { color: '#fff', fontSize: 9, fontWeight: '700' },
    listContent: { padding: spacing.xl },
    card: {
        backgroundColor: colors.background, borderRadius: radii.xl,
        padding: spacing.lg, marginBottom: spacing.md,
        borderWidth: 1, borderColor: colors.border,
    },
    cardHeader: {
        flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.sm,
    },
    // The service name takes what is left; the status badge never gets pushed off the card.
    serviceType: { ...typography.bodyMedium, color: colors.textPrimary, textTransform: 'capitalize', flex: 1, minWidth: 0 },
    badge: { paddingVertical: 3, paddingHorizontal: spacing.sm, borderRadius: radii.full, flexShrink: 0 },
    badgeText: { fontSize: 11, fontWeight: '600' },
    description: { ...typography.caption, color: colors.textSecondary, marginBottom: spacing.md },
    earnText: { ...typography.bodyMedium, color: colors.success, marginBottom: spacing.md },
    infoRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginBottom: spacing.xs },
    infoText: { ...typography.small, color: colors.textSecondary, flex: 1 },
    // The date shrinks (and truncates) so the Call chip and arrow always stay inside
    // the card — before, the date row could not shrink and pushed them off the edge
    // on narrow phones and with a larger system font.
    cardFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm, marginTop: spacing.xs },
    footerDate: { flex: 1, minWidth: 0, marginBottom: 0 },
    footerActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 0 },
    callChip: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: spacing.md, minHeight: 32, borderRadius: radii.full, borderWidth: 1, borderColor: colors.success },
    callChipText: { ...typography.captionMedium, color: colors.success },

    // Mirrors the customer home banner so the two apps read as one product.
    unserviceableCard: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        backgroundColor: colors.warningLight,
        borderRadius: radii.xl,
        padding: spacing.lg,
        gap: spacing.md,
        marginBottom: spacing.lg,
    },
    unserviceableContent: { flex: 1 },
    unserviceableTitle: { ...typography.bodyMedium, color: colors.warningDark, marginBottom: 2 },
    unserviceableSubtitle: { ...typography.caption, color: colors.textSecondary, lineHeight: 20 },
});
