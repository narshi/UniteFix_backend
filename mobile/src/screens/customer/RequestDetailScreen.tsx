/**
 * Service Request Detail — Premium UI with full state machine timeline
 * 
 * Features:
 * - Correct 7-step state machine timeline (CREATED → COMPLETED)
 * - Cancel flow (CREATED state only with ₹99 refund)
 * - Payment CTA for PENDING_PAYMENT state
 * - WhatsApp support for ASSIGNED+ states
 * - Premium glassmorphism cards
 * - Star rating with animation
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
    View,
    Text,
    StyleSheet,
    ScrollView,
    TouchableOpacity,
    Animated,
    Linking,
    Alert,
    ActivityIndicator,
} from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import {
    ArrowLeft,
    Phone,
    User,
    MapPin,
    Calendar,
    CheckCircle,
    Clock,
    XCircle,
    Truck,
    Star,
    CreditCard,
    MessageCircle,
    Navigation,
    Shield,
    Wrench,
    IndianRupee,
    AlertTriangle,
    KeyRound,
    Receipt,
    Copy,
    Snowflake,
    Droplets,
    Zap,
    Hammer,
    Paintbrush,
    Sparkles,
    Bug,
} from 'lucide-react-native';
import { useCancelServiceRequest, useRateService, usePublicConfig, useServiceRequests, queryKeys } from '../../hooks/useCustomerData';
import { useQueryClient } from '@tanstack/react-query';
import { ServiceRequest, RefundStatus, customerApi } from '../../api/customer.api';
import { getApiErrorMessage } from '../../api/client';
import { payWithGateway, confirmPayment, handlePaymentError } from '../../services/payment';
import { colors } from '../../theme/colors';
import { BackOnMount } from '../../components/ui/BackOnMount';
import { typography } from '../../theme/typography';
import { spacing, radii, shadows } from '../../theme/spacing';
import { Button } from '../../components/ui';
import WarrantyCard from '../../components/customer/WarrantyCard';
import PartApproval from '../../components/customer/PartApproval';
import { SafetySheet, ShieldButton } from '../../components/safety/SafetySheet';
import { useScreenInsets } from '../../theme/layout';

type Props = NativeStackScreenProps<any, 'RequestDetail'>;

// Service Icon Mapping
const SERVICE_ICONS: Record<string, { icon: any; color: string }> = {
    'AC Repair': { icon: Snowflake, color: '#3B82F6' },
    'AC Service': { icon: Snowflake, color: '#3B82F6' },
    'Plumber': { icon: Droplets, color: '#06B6D4' },
    'Electrician': { icon: Zap, color: '#F59E0B' },
    'Carpenter': { icon: Hammer, color: '#8B5CF6' },
    'Appliance Repair': { icon: Wrench, color: '#EF4444' },
    'Painting': { icon: Paintbrush, color: '#EC4899' },
    'Cleaning': { icon: Sparkles, color: '#10B981' },
    'Pest Control': { icon: Bug, color: '#84CC16' },
    'default': { icon: Wrench, color: '#64748B' },
};

// Full state machine timeline matching AI_CONTEXT.md §3.B
const getTimelineSteps = (bookingFee: number | null, prepaid = false) => [
    { key: 'created', label: 'Booking Created', sublabel: prepaid ? (bookingFee != null ? `Paid ₹${bookingFee} in full` : 'Paid in full') : (bookingFee != null ? `Paid ₹${bookingFee} booking fee` : 'Booking fee paid'), icon: CreditCard },
    { key: 'assigned', label: 'Service Expert Assigned', sublabel: 'On the way to your location', icon: User },
    { key: 'accepted', label: 'Service Expert Accepted', sublabel: 'OTP generated for verification', icon: Shield },
    { key: 'reached', label: 'Service Expert Arrived', sublabel: 'Location verified via GPS', icon: Navigation },
    { key: 'in_progress', label: 'Service In Progress', sublabel: 'OTP verified, work started', icon: Wrench },
    { key: 'pending_payment', label: 'Payment Due', sublabel: 'Final bill ready for payment', icon: IndianRupee },
    { key: 'completed', label: 'Completed', sublabel: 'Service successfully finished', icon: CheckCircle },
];

const STATUS_ORDER = ['created', 'assigned', 'accepted', 'reached', 'in_progress', 'pending_payment', 'completed'];

function getStepStatus(currentStatus: string, stepKey: string) {
    if (currentStatus === 'cancelled') return stepKey === 'created' ? 'done' : 'cancelled';
    if (currentStatus === 'disputed') {
        const ci = STATUS_ORDER.indexOf('in_progress');
        const si = STATUS_ORDER.indexOf(stepKey);
        return si <= ci ? 'done' : 'disputed';
    }
    const currentIndex = STATUS_ORDER.indexOf(currentStatus);
    const stepIndex = STATUS_ORDER.indexOf(stepKey);
    if (stepIndex < currentIndex) return 'done';
    if (stepIndex === currentIndex) return 'current';
    return 'upcoming';
}

// Custom confirmation modal
function ConfirmModal({
    visible,
    title,
    message,
    confirmText,
    cancelText = 'Cancel',
    confirmVariant = 'danger' as 'danger' | 'primary',
    onConfirm,
    onCancel,
    loading = false,
}: {
    visible: boolean;
    title: string;
    message: string;
    confirmText: string;
    cancelText?: string;
    confirmVariant?: 'danger' | 'primary';
    onConfirm: () => void;
    onCancel: () => void;
    loading?: boolean;
}) {
    const slideAnim = useRef(new Animated.Value(300)).current;
    const fadeAnim = useRef(new Animated.Value(0)).current;

    useEffect(() => {
        if (visible) {
            Animated.parallel([
                Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }),
                Animated.timing(fadeAnim, { toValue: 1, duration: 200, useNativeDriver: true }),
            ]).start();
        } else {
            Animated.parallel([
                Animated.timing(slideAnim, { toValue: 300, duration: 200, useNativeDriver: true }),
                Animated.timing(fadeAnim, { toValue: 0, duration: 200, useNativeDriver: true }),
            ]).start();
        }
    }, [visible]);

    if (!visible) return null;

    return (
        <Animated.View style={[modalStyles.overlay, { opacity: fadeAnim }]}>
            <Animated.View style={[modalStyles.sheet, { transform: [{ translateY: slideAnim }] }]}>
                <View style={modalStyles.handle} />
                <AlertTriangle size={40} color={confirmVariant === 'danger' ? colors.error : colors.primary} />
                <Text style={modalStyles.title}>{title}</Text>
                <Text style={modalStyles.message}>{message}</Text>
                <View style={modalStyles.actions}>
                    <Button
                        title={confirmText}
                        variant={confirmVariant}
                        onPress={onConfirm}
                        loading={loading}
                        style={{ width: '100%', marginBottom: spacing.md }}
                    />
                    <Button 
                        title={cancelText} 
                        variant="secondary" 
                        onPress={onCancel} 
                        style={{ width: '100%' }} 
                    />
                </View>
            </Animated.View>
        </Animated.View>
    );
}


/** What happened to the customer's money, in one line, from the server's refund status. */
function refundText(r: RefundStatus): string {
    const day = (d: string | null) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : null);
    const amt = r.amount != null ? `₹${r.amount} ` : '';
    switch (r.state) {
        case 'not_paid': return 'No payment was taken, so there is nothing to refund.';
        case 'none': return 'No refund was made on this booking. Contact support if you have a question.';
        case 'manual': return 'Your refund is being handled by our team; we will contact you.';
        case 'initiated': return `Your ${amt}refund was started${day(r.startedAt) ? ` on ${day(r.startedAt)}` : ''}. Banks usually take 5–7 working days.`;
        case 'processed': return `${amt ? amt.trim() : 'Your refund'} was refunded to the account you paid from${day(r.completedAt) ? ` on ${day(r.completedAt)}` : ''}.${r.reference ? ` Bank reference: ${r.reference}.` : ''}`;
        case 'failed': return `Your bank could not take back the ${amt}refund. Our team will refund it another way and contact you.`;
        case 'visit_charge': return `You declined the quote, so your ${amt}inspection fee paid for the expert's visit.`;
        default: return '';
    }
}

export function RequestDetailScreen({ navigation, route }: Props) {
    const [safetyOpen, setSafetyOpen] = useState(false);
    const { headerTop } = useScreenInsets();
    const queryClient = useQueryClient();
    // route.params.request is a snapshot frozen at navigation time. Re-read the
    // booking from the live (5s-polled) list so status, handshakeOtp, technician
    // details and payment state stay in sync while this screen is open — the
    // same pattern AssignmentDetailScreen already uses on the partner side.
    const routeRequest: ServiceRequest = route.params?.request;
    // A push notification only carries the booking id, so accept that too and
    // resolve it against the same live list.
    const paramId = route.params?.id ?? route.params?.serviceId;
    const targetId = routeRequest?.id ?? (paramId != null ? Number(paramId) : undefined);
    const { data: liveRequests } = useServiceRequests();
    const request: ServiceRequest =
        (liveRequests as ServiceRequest[] | undefined)?.find(
            (r) => r.id === targetId || (!!r.serviceId && r.serviceId === routeRequest?.serviceId),
        ) || routeRequest;
    const [showRating, setShowRating] = useState(false);
    const [rating, setRating] = useState(0);
    const [feedback, setFeedback] = useState('');
    const [showCancelModal, setShowCancelModal] = useState(false);
    const [isPayingFee, setIsPayingFee] = useState(false);
    const [downloadingInvoice, setDownloadingInvoice] = useState(false);
    const [decliningQuote, setDecliningQuote] = useState(false);

    const { mutate: cancelRequest, isPending: cancelling } = useCancelServiceRequest();
    const { mutate: rateService, isPending: submittingRating } = useRateService();
    const { data: publicConfig } = usePublicConfig();
    
    // A booking in a category with no booking fee was paid in full when made.
    const prepaid = !!(request as any)?.pricingSnapshot?.prepaid;
    const bookingFee = prepaid
        ? Number((request as any).pricingSnapshot.prepaidAmount ?? 0)
        : (request?.bookingFee ?? (request as any)?.pricingSnapshot?.bookingFee ?? publicConfig?.bookingFee ?? null);
    // "₹99 " when the fee is known, "" when it is not — so sentences read either way.
    const feeAmt = bookingFee != null ? `₹${bookingFee} ` : '';
    const whatsappNumber = publicConfig?.whatsappNumber || '919448850679';
    const timelineSteps = getTimelineSteps(bookingFee, prepaid);

    // Animations
    const headerAnim = useRef(new Animated.Value(0)).current;
    useEffect(() => {
        Animated.timing(headerAnim, { toValue: 1, duration: 600, useNativeDriver: true }).start();
    }, []);

    if (!request) {
        // Opened from a notification: wait for the bookings list before deciding
        // the booking doesn't exist, otherwise the screen bounces straight back.
        if (targetId != null && liveRequests === undefined) {
            return (
                <View style={styles.loadingContainer}>
                    <ActivityIndicator size="large" color={colors.primary} />
                </View>
            );
        }
        return <BackOnMount navigation={navigation} />;
    }

    // Cancel only from 'created' state — once assigned, user must contact support
    const canCancel = request.status === 'created';
    const canRate = request.status === 'completed' && !request.rating;
    const needsPayment = request.status === 'pending_payment';
    const isTerminal = ['completed', 'cancelled', 'disputed'].includes(request.status);
    // A phone consultation has no visit, so no handshake code to show.
    const showServiceCode = ['accepted', 'reached'].includes(request.status) && !!request.handshakeOtp && (request as any).bookingBand !== 'consultation';

    // Support window: active services always show support; terminal services only within 48h
    const supportWindowHours = publicConfig?.supportWindowHours ?? 48;
    const withinSupportWindow = request.completedAt
        ? (Date.now() - new Date(request.completedAt).getTime()) < supportWindowHours * 60 * 60 * 1000
        : false;
    const showSupport = isTerminal
        ? withinSupportWindow
        : ['assigned', 'accepted', 'reached', 'in_progress', 'pending_payment'].includes(request.status);
    const showExpiredSupport = isTerminal && !withinSupportWindow;

    // Privacy: hide serviceman phone for terminal states (server already strips it, this is defense-in-depth)
    const canShowServicemanPhone = !isTerminal && !!request.servicemanPhone;

    const copyOtp = () => {
        if (request.handshakeOtp) {
            Alert.alert('Service Code', `Your code is: ${request.handshakeOtp}`);
        }
    };

    const handleCancel = () => {
        cancelRequest(request.id, {
            onSuccess: () => {
                setShowCancelModal(false);
                navigation.goBack();
            },
        });
    };

    const handleRate = () => {
        if (rating === 0) return;
        rateService(
            { id: request.id, data: { rating, feedback } },
            { onSuccess: () => setShowRating(false) }
        );
    };

    const openSupport = () => {
        if (isTerminal && request.completedAt) {
            const hoursSinceCompletion = (Date.now() - new Date(request.completedAt).getTime()) / (1000 * 60 * 60);
            if (hoursSinceCompletion > 48) {
                Alert.alert('Support Timeline Over', 'Your support timeline is over (48 hours). Please contact our generic helpdesk for further assistance.');
                return;
            }
        }
        navigation.navigate('SupportTicket', { serviceRequestId: request.id });
    };

    const openPayment = () => {
        // Navigate to payment screen
        navigation.navigate('FinalPayment', { request });
    };

    /**
     * Close out a finished booking: clear the stack and land on Home.
     * Mirrors the Done action on FinalPaymentScreen so both routes out of a
     * completed job behave identically.
     */
    const finishAndGoHome = useCallback(() => {
        queryClient.invalidateQueries({ queryKey: queryKeys.serviceRequests });
        queryClient.invalidateQueries({ queryKey: queryKeys.serviceHistory });

        navigation.reset({
            index: 0,
            routes: [
                {
                    name: 'CustomerTabs',
                    state: { index: 0, routes: [{ name: 'HomeTab' }] },
                },
            ],
        });
    }, [navigation, queryClient]);

    /**
     * Open the invoice PDF for this booking.
     *
     * Invoices are keyed by their own id, so the booking's invoice is found by
     * matching serviceRequestId. The server issues a short-lived signed URL that
     * the OS PDF/browser handler can open directly — no native file-system or
     * sharing module needed, which keeps this off the prebuild path.
     */
    const handleDownloadInvoice = async () => {
        setDownloadingInvoice(true);
        try {
            const { data } = await customerApi.getMyInvoices();
            const invoice = (data?.data || []).find((inv) => inv.serviceRequestId === request.id);

            if (!invoice) {
                Alert.alert(
                    'Invoice Not Ready',
                    'The invoice for this booking is still being generated. Please try again shortly.',
                );
                return;
            }

            const { data: linkData } = await customerApi.getInvoiceDownloadLink(invoice.invoiceId);
            const url = linkData?.data?.url;
            if (!url) throw new Error('Could not create a download link');

            const canOpen = await Linking.canOpenURL(url);
            if (!canOpen) throw new Error('No app available to open the invoice');
            await Linking.openURL(url);
        } catch (err: any) {
            Alert.alert(
                'Download Failed',
                err?.response?.data?.message || err?.message || 'Could not open the invoice.',
            );
        } finally {
            setDownloadingInvoice(false);
        }
    };

    const payBookingFee = async () => {
        setIsPayingFee(true);
        try {
            const data = await customerApi.createBookingPayment(request.id);
            if (data?.razorpayOrder) {
                const paymentResponse = await payWithGateway(data.razorpayOrder.cashfree, {
                    razorpayOrderId: data.razorpayOrder.orderId,
                    razorpayKeyId: process.env.RAZORPAY_KEY_ID || data.razorpayOrder.razorpayKeyId,
                    amount: data.razorpayOrder.amount,
                    description: prepaid ? `${feeAmt}(full amount) — Booking #${request.id}` : `${feeAmt}Booking Fee — Booking #${request.id}`,
                });
                
                // Verify payment
                await confirmPayment(() => customerApi.verifyPayment(paymentResponse));
                Alert.alert('Success', prepaid ? 'Paid in full. We will assign a service expert soon.' : 'Booking fee paid successfully. We will assign a service expert soon.', [
                    { text: 'OK', onPress: () => navigation.goBack() }
                ]);
            }
        } catch (err: any) {
            handlePaymentError(err);
        } finally {
            setIsPayingFee(false);
        }
    };

    const createdDate = new Date(request.createdAt).toLocaleDateString('en-IN', {
        day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });

    return (
        <View style={styles.container}>
            {/* Premium Header */}
            <Animated.View style={[styles.header, { paddingTop: headerTop }, { opacity: headerAnim }]}>
                <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backBtn}>
                    <ArrowLeft size={20} color={colors.textPrimary} />
                </TouchableOpacity>
                <View style={styles.headerCenter}>
                    <Text style={styles.headerTitle}>Booking Details</Text>
                    <Text style={styles.headerSub}>#{request.id}</Text>
                </View>
                {['assigned', 'accepted', 'reached', 'in_progress'].includes(request.status)
                    ? <ShieldButton onPress={() => setSafetyOpen(true)} />
                    : <View style={{ width: 40 }} />}
            </Animated.View>
            {['assigned', 'accepted', 'reached', 'in_progress'].includes(request.status) && (
                <SafetySheet visible={safetyOpen} onClose={() => setSafetyOpen(false)} where={{ context: 'service', serviceRequestId: request.id }}
                    people={(request as any).servicedBy?.name ? [{ role: 'Service expert', name: (request as any).servicedBy.name, phone: (request as any).servicedBy.phone, verified: true, ours: true }] : []} />
            )}

            <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
                {/* Service Info Card */}
                <View style={styles.serviceCard}>
                    <View style={styles.serviceCardHeader}>
                        <View style={[
                            styles.serviceIconWrap, 
                            { backgroundColor: (SERVICE_ICONS[request.serviceType] || SERVICE_ICONS['default']).color + '20' }
                        ]}>
                            {(() => {
                                const mapping = SERVICE_ICONS[request.serviceType] || SERVICE_ICONS['default'];
                                const ServiceIcon = mapping.icon;
                                return <ServiceIcon size={20} color={mapping.color} strokeWidth={2.5} />;
                            })()}
                        </View>
                        <View style={{ flex: 1 }}>
                            <Text style={styles.serviceType}>{request.serviceType.replace(/_/g, ' ')}</Text>
                            {(request.brand || request.model) && (
                                <Text style={styles.brandText}>
                                    {request.brand} {request.model ? `- ${request.model}` : ''}
                                </Text>
                            )}
                            <Text style={styles.serviceDesc} numberOfLines={2}>{request.description}</Text>
                        </View>
                    </View>

                    <View style={styles.metaGrid}>
                        <View style={styles.metaItem}>
                            <Calendar size={14} color={colors.textSecondary} />
                            <Text style={styles.metaText}>{createdDate}</Text>
                        </View>
                        {request.address && (
                            <View style={styles.metaItem}>
                                <MapPin size={14} color={colors.textSecondary} />
                                <Text style={styles.metaText} numberOfLines={1}>{request.address}</Text>
                            </View>
                        )}
                    </View>

                    {/* Booking Fee Badge */}
                    <View style={[
                        styles.bookingFeeBadge, 
                        request.bookingFeeStatus === 'pending' ? { backgroundColor: colors.errorLight } : {}
                    ]}>
                        <CreditCard size={14} color={request.bookingFeeStatus === 'pending' ? colors.error : colors.accent} />
                        <Text style={[
                            styles.bookingFeeText,
                            request.bookingFeeStatus === 'pending' ? { color: colors.errorDark } : {}
                        ]}>
                            {feeAmt}{prepaid ? 'Full payment' : 'Booking Fee'} {request.bookingFeeStatus === 'pending' ? 'Pending' : 'Paid'}
                        </Text>
                        {request.bookingFeeStatus === 'paid' && <CheckCircle size={14} color={colors.accent} />}
                    </View>

                    {request.status === 'created' && request.bookingFeeStatus === 'pending' && (
                        <Button
                            title="Pay Booking Fee"
                            variant="primary"
                            onPress={payBookingFee}
                            loading={isPayingFee}
                            style={{ marginTop: spacing.md }}
                        />
                    )}
                </View>

                {/* Work over several days, or another technician coming after one could not fix it. */}
                {request.status === 'in_progress' && !!request.pausedUntil && (
                    <View style={{ padding: spacing.md, borderRadius: 12, backgroundColor: colors.primarySurface, borderWidth: 1, borderColor: colors.primaryLight, marginBottom: spacing.md }}>
                        <Text style={{ ...typography.bodySemibold, color: colors.textPrimary }}>
                            Your technician continues on {new Date(`${request.pausedUntil}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}
                        </Text>
                        {!!request.pauseNote && <Text style={{ ...typography.caption, color: colors.textSecondary, marginTop: 4 }}>So far: {request.pauseNote}</Text>}
                    </View>
                )}
                {(request.followUpCount ?? 0) > 0 && ['created', 'assigned', 'accepted', 'reached'].includes(request.status) && (
                    <View style={{ padding: spacing.md, borderRadius: 12, backgroundColor: colors.warningLight, borderWidth: 1, borderColor: colors.warningDark, marginBottom: spacing.md }}>
                        <Text style={{ ...typography.bodySemibold, color: colors.textPrimary }}>Another technician is on the way</Text>
                        <Text style={{ ...typography.caption, color: colors.textSecondary, marginTop: 4 }}>The earlier visit could not finish the job. You do not need to book or pay again.</Text>
                    </View>
                )}

                {/* A spare part the technician needs: the customer's decision comes first. */}
                {(request.status === 'in_progress' || request.status === 'pending_payment') && (
                    <PartApproval bookingId={request.id} live={request.status === 'in_progress'} />
                )}

                {/* Inspect & quote: approve the quote above, or decline it and close the job. */}
                {(request as any).bookingBand === 'inspect_quote' && ['reached', 'in_progress'].includes(request.status) && (
                    <View style={styles.refundNote}>
                        <Text style={styles.refundText}>This was booked as an inspection. When the expert sends a quote, approve it above to go ahead, or decline it here: the job closes and your inspection fee pays for their visit.</Text>
                        <TouchableOpacity
                            style={styles.declineQuoteBtn}
                            disabled={decliningQuote}
                            accessibilityRole="button"
                            onPress={() => Alert.alert('Decline the quote?', 'The job closes and your inspection fee pays for the expert\'s visit. This cannot be undone.', [
                                { text: 'Keep it', style: 'cancel' },
                                { text: 'Decline & close', style: 'destructive', onPress: async () => {
                                    setDecliningQuote(true);
                                    try {
                                        const r = await customerApi.declineQuote(request.id);
                                        queryClient.invalidateQueries({ queryKey: queryKeys.serviceRequests });
                                        Alert.alert('Closed', r.data?.message ?? 'The job is closed.');
                                    } catch (e) {
                                        Alert.alert('Not closed', getApiErrorMessage(e));
                                    } finally { setDecliningQuote(false); }
                                } },
                            ])}
                        >
                            <Text style={styles.declineQuoteText}>{decliningQuote ? 'Closing…' : 'Decline the quote'}</Text>
                        </TouchableOpacity>
                    </View>
                )}

                {/* Consultation: when the call is. */}
                {(request as any).bookingBand === 'consultation' && !['completed', 'cancelled'].includes(request.status) && (
                    <View style={styles.refundNote}>
                        <Text style={styles.refundText}>Phone consultation{(request as any).preferredDate ? ` on ${(request as any).preferredDate}${(request as any).preferredTimeSlot ? `, ${(request as any).preferredTimeSlot}` : ''}` : ''}. The expert calls you on your registered number.</Text>
                    </View>
                )}

                {/* Service Code Card — shown when status is accepted or reached */}
                {showServiceCode && (
                    <View style={styles.serviceCodeCard}>
                        <View style={styles.serviceCodeHeader}>
                            <View style={styles.serviceCodeIconWrap}>
                                <KeyRound size={22} color={colors.primary} />
                            </View>
                            <View style={{ flex: 1 }}>
                                <Text style={styles.serviceCodeLabel}>Your Service Code</Text>
                                <Text style={styles.serviceCodeHint}>
                                    Share this code with the technician to start service
                                </Text>
                            </View>
                        </View>
                        <TouchableOpacity style={styles.serviceCodeDisplay} onPress={copyOtp} activeOpacity={0.7}>
                            <Text style={styles.serviceCodeDigits}>
                                {request.handshakeOtp!.split('').join(' ')}
                            </Text>
                            <View style={styles.serviceCodeCopyBtn}>
                                <Copy size={16} color={colors.primary} />
                                <Text style={styles.serviceCodeCopyText}>Copy</Text>
                            </View>
                        </TouchableOpacity>
                        <View style={styles.serviceCodeFooter}>
                            <Shield size={14} color={colors.success} />
                            <Text style={styles.serviceCodeFooterText}>
                                Do not share this code with anyone other than your assigned technician
                            </Text>
                        </View>
                    </View>
                )}

                {/* Payment CTA for PENDING_PAYMENT */}
                {needsPayment && (
                    <View style={styles.paymentCard}>
                        <View style={styles.paymentHeader}>
                            <IndianRupee size={24} color={colors.textInverse} />
                            <View style={{ marginLeft: spacing.md }}>
                                <Text style={styles.paymentTitle}>Payment Required</Text>
                                <Text style={styles.paymentAmount}>
                                    ₹{request.pricingSnapshot?.finalTotal || request.totalCharge || 0}
                                </Text>
                            </View>
                        </View>
                        <Button
                            title="Pay Now"
                            variant="success"
                            onPress={openPayment}
                            icon={<CreditCard size={18} color="#fff" />}
                            style={{ marginTop: spacing.base }}
                        />
                    </View>
                )}

                {/* Timeline */}
                <Text style={styles.sectionTitle}>Status Timeline</Text>
                <View style={styles.timeline}>
                    {timelineSteps.map((step, index) => {
                        const status = getStepStatus(request.status, step.key);
                        const Icon = step.icon;
                        const isLast = index === timelineSteps.length - 1;

                        return (
                            <View key={step.key} style={styles.timelineItem}>
                                <View style={styles.timelineDotCol}>
                                    <View
                                        style={[
                                            styles.timelineDot,
                                            status === 'done' && styles.dotDone,
                                            status === 'current' && styles.dotCurrent,
                                            status === 'cancelled' && styles.dotCancelled,
                                        ]}
                                    >
                                        {status === 'done' ? (
                                            <CheckCircle size={14} color="#fff" />
                                        ) : status === 'cancelled' ? (
                                            <XCircle size={14} color="#fff" />
                                        ) : (
                                            <Icon size={14} color={status === 'current' ? '#fff' : colors.textDisabled} />
                                        )}
                                    </View>
                                    {!isLast && (
                                        <View
                                            style={[
                                                styles.timelineLine,
                                                status === 'done' && styles.lineDone,
                                            ]}
                                        />
                                    )}
                                </View>
                                <View style={styles.timelineContent}>
                                    <Text
                                        style={[
                                            styles.timelineLabel,
                                            status === 'current' && styles.labelCurrent,
                                            status === 'done' && styles.labelDone,
                                        ]}
                                    >
                                        {step.label}
                                    </Text>
                                    {(status === 'current' || status === 'done') && (
                                        <Text style={styles.timelineSublabel}>{step.sublabel}</Text>
                                    )}
                                </View>
                            </View>
                        );
                    })}

                    {/* Booked with a partner (chosen by the customer, or sent by UniteFix): who has it until they put a technician on it. */}
                    {request.status === 'created' && !!(request as any)?.pricingSnapshot?.servicedBy && (
                        <View style={styles.refundNote}>
                            <Text style={styles.refundText}>Booked with {(request as any).pricingSnapshot.servicedBy}. They will assign a technician shortly; you will be told who is coming.</Text>
                        </View>
                    )}
                    {request.status === 'cancelled' && (
                        <View style={styles.cancelledNote}>
                            <XCircle size={16} color={colors.error} />
                            <Text style={styles.cancelledText}>
                                This booking was cancelled.{request.refund ? ` ${refundText(request.refund)}` : ''}
                            </Text>
                        </View>
                    )}
                    {request.status !== 'cancelled' && request.refund && (
                        <View style={styles.refundNote}>
                            <Text style={styles.refundText}>{refundText(request.refund)}</Text>
                        </View>
                    )}
                </View>

                {/* Technician Info */}
                {request.servicemanName && (
                    <View style={styles.techCard}>
                        <Text style={styles.sectionTitle}>
                            {isTerminal ? 'Service Partner' : 'Assigned Service Expert'}
                        </Text>
                        <View style={styles.techRow}>
                            <View style={styles.techAvatar}>
                                <Text style={styles.techInitial}>
                                    {request.servicemanName.charAt(0).toUpperCase()}
                                </Text>
                            </View>
                            <View style={styles.techInfo}>
                                <Text style={styles.techName}>{request.servicemanName}</Text>
                                {canShowServicemanPhone && (
                                    <TouchableOpacity
                                        style={styles.techPhoneRow}
                                        onPress={() => Linking.openURL(`tel:${request.servicemanPhone}`)}
                                    >
                                        <Phone size={12} color={colors.primary} />
                                        <Text style={styles.techPhone}>{request.servicemanPhone}</Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                            {canShowServicemanPhone && (
                                <TouchableOpacity
                                    style={styles.callBtn}
                                    onPress={() => Linking.openURL(`tel:${request.servicemanPhone}`)}
                                >
                                    <Phone size={18} color={colors.primary} />
                                </TouchableOpacity>
                            )}
                        </View>
                    </View>
                )}

                {/* Charges Breakdown */}
                {request.totalCharge && request.totalCharge > 0 && (
                    <View style={styles.chargesCard}>
                        <Text style={styles.sectionTitle}>Bill Summary</Text>
                        {request.serviceCharge != null && (
                            <View style={styles.chargeRow}>
                                <Text style={styles.chargeLabel}>Service Labour</Text>
                                <Text style={styles.chargeValue}>₹{request.serviceCharge}</Text>
                            </View>
                        )}
                        {request.materialCharge != null && request.materialCharge > 0 && (
                            <View style={styles.chargeRow}>
                                <Text style={styles.chargeLabel}>Spare Parts</Text>
                                <Text style={styles.chargeValue}>₹{request.materialCharge}</Text>
                            </View>
                        )}
                        <View style={styles.chargeRow}>
                            <Text style={styles.chargeLabel}>Booking Fee (Credited)</Text>
                            <Text style={[styles.chargeValue, { color: colors.success }]}>{bookingFee != null ? `-₹${bookingFee}` : 'Paid'}</Text>
                        </View>
                        <View style={[styles.chargeRow, styles.chargeTotal]}>
                            <Text style={styles.totalLabel}>Total</Text>
                            <Text style={styles.totalValue}>₹{request.totalCharge}</Text>
                        </View>
                    </View>
                )}



                {/* What was fitted, where it came from, and one door to claim on it.
                    Shown from the moment payment is requested, not just after the
                    job closes: the customer is being asked to pay for these parts,
                    and "Spare Parts ₹850" with no names and no source is asking
                    them to take it on trust. Claiming is offered only once the job
                    is actually finished. */}
                {(request.status === 'completed' || request.status === 'pending_payment') && !showRating && (
                    <WarrantyCard bookingId={request.id} claimable={request.status === 'completed'} />
                )}

                {/* Rating */}
                {canRate && !showRating && (
                    <Button
                        title="Rate This Service"
                        variant="outline"
                        onPress={() => setShowRating(true)}
                        icon={<Star size={18} color={colors.primary} />}
                        style={{ marginBottom: spacing.lg }}
                    />
                )}

                {/* Offered before Done so the invoice is reachable without having
                    to navigate back into a finished booking. */}
                {request.status === 'completed' && !showRating && (
                    <Button
                        title="Download Invoice"
                        variant="outline"
                        onPress={handleDownloadInvoice}
                        loading={downloadingInvoice}
                        icon={<Receipt size={18} color={colors.primary} />}
                        style={{ marginBottom: spacing.md }}
                    />
                )}

                {/* Clean exit once the job is paid and closed. The booking may have
                    been settled by the customer in-app, by QR, or in cash — in the
                    latter two nothing else returns the customer to the app's start. */}
                {request.status === 'completed' && !showRating && (
                    <Button
                        title="Done"
                        onPress={finishAndGoHome}
                        icon={<CheckCircle size={18} color={colors.textInverse} />}
                        style={{ marginBottom: spacing.lg }}
                    />
                )}

                {showRating && (
                    <View style={styles.ratingCard}>
                        <Text style={styles.sectionTitle}>How was the service?</Text>
                        <View style={styles.starRow}>
                            {[1, 2, 3, 4, 5].map((s) => (
                                <TouchableOpacity key={s} onPress={() => setRating(s)} style={styles.starBtn}>
                                    <Star
                                        size={36}
                                        color={s <= rating ? '#F59E0B' : colors.border}
                                        fill={s <= rating ? '#F59E0B' : 'none'}
                                    />
                                </TouchableOpacity>
                            ))}
                        </View>
                        <Button title="Submit Rating" onPress={handleRate} loading={submittingRating} />
                    </View>
                )}

                {request.rating && (
                    <View style={styles.ratingDisplay}>
                        <Text style={styles.sectionTitle}>Your Rating</Text>
                        <View style={styles.starRow}>
                            {[1, 2, 3, 4, 5].map((s) => (
                                <Star
                                    key={s}
                                    size={22}
                                    color={s <= request.rating! ? '#F59E0B' : colors.border}
                                    fill={s <= request.rating! ? '#F59E0B' : 'none'}
                                />
                            ))}
                        </View>
                    </View>
                )}

                {/* Support Ticket — Active services or within 48h of completion */}
                {showSupport && (
                    <Button
                        title="Help / Report Issue"
                        variant="secondary"
                        onPress={openSupport}
                        icon={<MessageCircle size={18} color={colors.primary} />}
                        style={{ marginBottom: spacing.md }}
                    />
                )}

                {/* Support Expired — Show disabled help button for completed services past 48h */}
                {showExpiredSupport && (
                    <Button
                        title="Help"
                        variant="ghost"
                        onPress={() => Alert.alert(
                            'Support Window Expired',
                            `The ${supportWindowHours}-hour support window for this service has ended. For general inquiries, please contact us through the Profile screen.`
                        )}
                        icon={<MessageCircle size={18} color={colors.textDisabled} />}
                        style={{ marginBottom: spacing.md, opacity: 0.6 }}
                    />
                )}

                {/* Cancel — CREATED state only */}
                {canCancel && (
                    <Button
                        title="Cancel Booking"
                        variant="ghost"
                        onPress={() => setShowCancelModal(true)}
                        style={{ marginTop: spacing.sm }}
                    />
                )}
            </ScrollView>

            {/* Custom Cancel Confirmation Modal */}
            <ConfirmModal
                visible={showCancelModal}
                title="Cancel Booking?"
                message={`Your ${feeAmt}booking fee will be fully refunded to your original payment method within 3-5 business days.`}
                confirmText="Yes, Cancel"
                cancelText="Keep Booking"
                confirmVariant="danger"
                onConfirm={handleCancel}
                onCancel={() => setShowCancelModal(false)}
                loading={cancelling}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.surface },
    loadingContainer: {
        flex: 1, backgroundColor: colors.surface,
        justifyContent: 'center', alignItems: 'center',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingBottom: spacing.base,
        paddingHorizontal: spacing.lg,
        backgroundColor: colors.background,
        borderBottomWidth: 1,
        borderBottomColor: colors.divider,
        ...shadows.xs,
    },
    backBtn: {
        width: 40, height: 40, borderRadius: radii.lg,
        backgroundColor: colors.surface, justifyContent: 'center', alignItems: 'center',
    },
    headerCenter: { flex: 1, alignItems: 'center' },
    headerTitle: { ...typography.h4, color: colors.textPrimary },
    headerSub: { ...typography.caption, color: colors.textSecondary },
    scrollContent: { paddingHorizontal: spacing.xl, paddingTop: spacing.xl, paddingBottom: spacing['5xl'] },

    // Service card
    serviceCard: {
        backgroundColor: colors.background,
        borderRadius: radii.xl, padding: spacing.lg, marginBottom: spacing.lg,
        borderWidth: 1, borderColor: colors.border, ...shadows.sm,
    },
    serviceCardHeader: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: spacing.base },
    serviceIconWrap: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.accent, justifyContent: 'center', alignItems: 'center', marginRight: spacing.md },
    serviceType: { ...typography.h5, color: colors.textPrimary, textTransform: 'capitalize', marginBottom: 2 },
    brandText: { ...typography.body2, color: colors.primary, fontWeight: '500', marginBottom: 2 },
    serviceDesc: { ...typography.body2, color: colors.textSecondary, marginTop: 2 },
    metaGrid: { gap: spacing.sm },
    metaItem: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    metaText: { ...typography.caption, color: colors.textSecondary, flex: 1 },

    // Booking fee badge
    bookingFeeBadge: {
        flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
        backgroundColor: colors.accentLight, paddingVertical: spacing.sm, paddingHorizontal: spacing.md,
        borderRadius: radii.full, marginTop: spacing.md, alignSelf: 'flex-start',
    },
    bookingFeeText: { ...typography.captionMedium, color: colors.accentDark },

    // Payment card
    paymentCard: {
        backgroundColor: colors.primary,
        borderRadius: radii.xl, padding: spacing.lg, marginBottom: spacing.lg,
        ...shadows.glow,
    },
    paymentHeader: { flexDirection: 'row', alignItems: 'center' },
    paymentTitle: { ...typography.captionMedium, color: 'rgba(255,255,255,0.8)' },
    paymentAmount: { ...typography.monoLarge, color: colors.textInverse },

    // Section title
    sectionTitle: { ...typography.h4, color: colors.textPrimary, marginBottom: spacing.md },

    // Timeline
    timeline: { marginBottom: spacing.xl },
    timelineItem: { flexDirection: 'row', minHeight: 56 },
    timelineDotCol: { alignItems: 'center', width: 32 },
    timelineDot: {
        width: 30, height: 30, borderRadius: 15, backgroundColor: colors.surface,
        justifyContent: 'center', alignItems: 'center', borderWidth: 2, borderColor: colors.border,
    },
    dotDone: { backgroundColor: colors.success, borderColor: colors.success },
    dotCurrent: { backgroundColor: colors.primary, borderColor: colors.primary },
    dotCancelled: { backgroundColor: colors.error, borderColor: colors.error },
    timelineLine: { width: 2, flex: 1, backgroundColor: colors.border, marginVertical: 2 },
    lineDone: { backgroundColor: colors.success },
    timelineContent: { flex: 1, paddingLeft: spacing.md, paddingBottom: spacing.lg },
    timelineLabel: { ...typography.bodyMedium, color: colors.textDisabled },
    labelCurrent: { color: colors.primary, fontWeight: '700' },
    labelDone: { color: colors.textPrimary },
    timelineSublabel: { ...typography.caption, color: colors.textSecondary, marginTop: 2 },
    cancelledNote: {
        flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
        backgroundColor: colors.errorLight, padding: spacing.md, borderRadius: radii.lg, marginTop: spacing.sm,
    },
    cancelledText: { ...typography.caption, color: colors.errorDark, flex: 1 },
    refundNote: { backgroundColor: colors.surface, padding: spacing.md, borderRadius: radii.lg, marginTop: spacing.sm, borderWidth: 1, borderColor: colors.divider },
    refundText: { ...typography.caption, color: colors.textPrimary },
    declineQuoteBtn: { alignSelf: 'flex-start', marginTop: spacing.sm, paddingVertical: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radii.full, borderWidth: 1, borderColor: colors.error },
    declineQuoteText: { ...typography.captionMedium, color: colors.error },

    // Technician
    techCard: {
        backgroundColor: colors.background, borderRadius: radii.xl,
        padding: spacing.lg, marginBottom: spacing.lg,
        borderWidth: 1, borderColor: colors.border, ...shadows.sm,
    },
    techRow: { flexDirection: 'row', alignItems: 'center' },
    techAvatar: {
        width: 48, height: 48, borderRadius: radii['2xl'],
        backgroundColor: colors.primary, justifyContent: 'center', alignItems: 'center',
    },
    techInitial: { ...typography.h3, color: colors.textInverse },
    techInfo: { flex: 1, marginLeft: spacing.md },
    techName: { ...typography.bodySemibold, color: colors.textPrimary },
    techPhoneRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: 4 },
    techPhone: { ...typography.caption, color: colors.primary },
    callBtn: {
        width: 44, height: 44, borderRadius: radii.lg,
        backgroundColor: colors.primarySurface, justifyContent: 'center', alignItems: 'center',
    },

    // Charges
    chargesCard: {
        backgroundColor: colors.background, borderRadius: radii.xl,
        padding: spacing.lg, marginBottom: spacing.lg,
        borderWidth: 1, borderColor: colors.border, ...shadows.sm,
    },
    chargeRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: spacing.sm },
    chargeLabel: { ...typography.body, color: colors.textSecondary },
    chargeValue: { ...typography.mono, color: colors.textPrimary },
    chargeTotal: { borderTopWidth: 1, borderTopColor: colors.divider, marginTop: spacing.sm, paddingTop: spacing.md },
    totalLabel: { ...typography.h4, color: colors.textPrimary },
    totalValue: { ...typography.monoLarge, fontSize: 22, color: colors.primary },

    // Service Code Card (customer OTP display)
    serviceCodeCard: {
        backgroundColor: colors.background,
        borderRadius: radii.xl,
        padding: spacing.lg,
        marginBottom: spacing.lg,
        borderWidth: 2,
        borderColor: colors.primaryLight,
        ...shadows.md,
    },
    serviceCodeHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.md,
        marginBottom: spacing.lg,
    },
    serviceCodeIconWrap: {
        width: 48, height: 48, borderRadius: radii.lg,
        backgroundColor: colors.primarySurface,
        justifyContent: 'center', alignItems: 'center',
    },
    serviceCodeLabel: {
        ...typography.h4, color: colors.textPrimary, marginBottom: 2,
    },
    serviceCodeHint: {
        ...typography.caption, color: colors.textSecondary, lineHeight: 18,
    },
    serviceCodeDisplay: {
        backgroundColor: colors.primarySurface,
        borderRadius: radii.lg,
        paddingVertical: spacing.xl,
        paddingHorizontal: spacing.lg,
        alignItems: 'center',
        marginBottom: spacing.md,
        borderWidth: 1,
        borderColor: colors.primaryLight,
        borderStyle: 'dashed',
    },
    serviceCodeDigits: {
        fontSize: 36,
        fontWeight: '800',
        color: colors.primary,
        letterSpacing: 12,
        fontVariant: ['tabular-nums'],
    },
    serviceCodeCopyBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.xs,
        marginTop: spacing.md,
        paddingVertical: spacing.xs,
        paddingHorizontal: spacing.md,
        borderRadius: radii.full,
        backgroundColor: colors.background,
    },
    serviceCodeCopyText: {
        ...typography.caption,
        color: colors.primary,
        fontWeight: '600',
    },
    serviceCodeFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        paddingTop: spacing.sm,
    },
    serviceCodeFooterText: {
        ...typography.small, color: colors.textSecondary, flex: 1, lineHeight: 16,
    },

    // Rating
    starRow: { flexDirection: 'row', justifyContent: 'center', gap: spacing.sm, marginBottom: spacing.lg },
    starBtn: { padding: spacing.xs },
    ratingCard: {
        backgroundColor: colors.background, borderRadius: radii.xl,
        padding: spacing.lg, marginBottom: spacing.lg, alignItems: 'center',
        borderWidth: 1, borderColor: colors.border,
    },
    ratingDisplay: {
        backgroundColor: colors.background, borderRadius: radii.xl,
        padding: spacing.lg, marginBottom: spacing.lg,
        borderWidth: 1, borderColor: colors.border,
    },
    otpCard: {
        backgroundColor: colors.surface,
        borderRadius: radii.xl,
        padding: spacing.xl,
        marginHorizontal: spacing.md,
        marginBottom: spacing.md,
        alignItems: 'center',
        borderWidth: 1,
        borderColor: colors.primaryLight,
        ...shadows.sm,
    },
    otpLabel: {
        ...typography.bodyMedium,
        color: colors.textSecondary,
        marginBottom: spacing.xs,
    },
    otpValue: {
        ...typography.h1,
        color: colors.primary,
        fontWeight: 'bold',
        letterSpacing: 4,
        marginBottom: spacing.sm,
    },
    otpHint: {
        ...typography.caption,
        color: colors.textSecondary,
        textAlign: 'center',
    },
});

// Modal styles
const modalStyles = StyleSheet.create({
    overlay: {
        ...StyleSheet.absoluteFillObject,
        backgroundColor: colors.overlay,
        justifyContent: 'flex-end',
        zIndex: 100,
    },
    sheet: {
        backgroundColor: colors.background,
        borderTopLeftRadius: radii['3xl'],
        borderTopRightRadius: radii['3xl'],
        padding: spacing['2xl'],
        paddingBottom: spacing['4xl'],
        alignItems: 'center',
    },
    handle: {
        width: 40, height: 4, borderRadius: 2,
        backgroundColor: colors.border, marginBottom: spacing.xl,
    },
    title: { ...typography.h3, color: colors.textPrimary, marginTop: spacing.lg, textAlign: 'center' },
    message: { ...typography.body, color: colors.textSecondary, textAlign: 'center', marginTop: spacing.sm, marginBottom: spacing.xl },
    actions: { width: '100%', flexDirection: 'column' },
});
