/**
 * FTTH (broadband) API.
 *
 * Note what this file does NOT contain: any list of speeds or durations. The
 * catalogue is entirely operator-authored and arrives from the server grouped by
 * speed. Onboarding an ISP that sells 25/75 Mbps must never require an app
 * release, so a hardcoded ladder here would be a bug even if it happened to
 * match today's operators.
 */

import { apiClient } from './client';
import type { VerifyBody, CashfreeCheckout } from '../services/payment';

export interface ApiResponse<T> {
    success: boolean;
    data: T;
    message?: string;
    meta?: any;
}

export interface FtthOperator {
    id: number;
    companyName: string;
    logoUrl: string | null;
    brandColor: string | null;
    contactPhone: string;
}

/**
 * An extra billed alongside the broadband line — telephone rental, an OTT pack.
 *
 * Mandatory ones are part of the price and cannot be declined. Optional ones the
 * customer chooses, which is why `payable` below deliberately excludes them.
 */
export interface FtthPlanAddon {
    id: number;
    catalogId?: number | null;
    label: string;
    kind: 'telephone' | 'ott' | 'iptv' | 'static_ip' | 'installation' | 'other';
    /** The line amount on THIS plan — already multiplied by the term where the basis is per_month. */
    amount: number;
    /** How the amount was arrived at, for "₹118 × 12 months" on the bill. */
    unitAmount?: number;
    pricingBasis?: 'flat' | 'per_month';
    months?: number;
    isOptional: boolean;
    /** "Pick one": two add-ons sharing a group cannot both be chosen. */
    exclusiveGroup?: string | null;
    description?: string | null;
}

export interface FtthPlan {
    id: number;
    name: string;
    speedMbps: number;
    durationMonths: number;
    /** Set for a plan sold in days (ends 11:59 PM on the last day). */
    durationDays?: number | null;
    price: number;
    discount: number;
    finalPrice: number;
    dataLimitGb: number | null;
    benefits: string[];
    isRecommended?: boolean;
    badgeText?: string | null;
    addons: FtthPlanAddon[];
    mandatoryAddonsTotal: number;
    convenienceFee: number;
    /**
     * finalPrice + mandatory add-ons + convenienceFee — the price with nothing
     * optional chosen. Optional add-ons are added on top as they are ticked.
     */
    payable: number;
}

/** Plans grouped by speed. The matrix is SPARSE — see FtthRechargeScreen. */
export interface FtthSpeedGroup {
    speedMbps: number;
    plans: FtthPlan[];
}

export interface FtthConnection {
    id: number;
    operatorId: number;
    operatorName: string;
    logoUrl: string | null;
    brandColor: string | null;
    ispConnectionId: string | null;
    status: 'pending_id' | 'active' | 'suspended' | 'closed';
    validTill: string | null;
    planName: string | null;
    speedMbps: number | null;
    daysRemaining: number | null;
    isExpired: boolean;
}

export interface FtthPendingIdRequest {
    id: number;
    operatorId: number;
    operatorName: string;
    status: string;
    rejectionReason: string | null;
    createdAt: string;
}

export interface FtthPendingLead {
    id: number;
    operatorId: number;
    operatorName: string;
    status: string;
    createdAt: string;
}

export interface FtthConnectionsPayload {
    connections: FtthConnection[];
    pendingIdRequests: FtthPendingIdRequest[];
    pendingLeads: FtthPendingLead[];
}

export interface FtthRechargeOrder {
    rechargeId: number;
    razorpayOrderId: string;
    razorpayKeyId: string;
    /** Set when the server chose Cashfree (services/payment.ts). */
    cashfree?: CashfreeCheckout;
    amount: number;
    breakdown: {
        planPrice: number;
        discount: number;
        addons: Array<{ id: number; label: string; kind: string; amount: number; isOptional: boolean }>;
        addonsTotal: number;
        convenienceFee: number;
        total: number;
    };
    customer: { name?: string | null; email?: string | null; phone?: string | null };
}

export interface FtthRechargeHistoryItem {
    id: number;
    planName: string;
    speedMbps: number;
    durationMonths: number;
    /** Set for a plan sold in days (ends 11:59 PM on the last day). */
    durationDays?: number | null;
    amount: number;
    planPrice: number;
    discount: number;
    /** Frozen at purchase — what was actually bought, not today's catalogue. */
    addons: Array<{ label: string; kind: string; amount: number }>;
    addonsTotal: number;
    convenienceFee: number;
    status: string;
    periodStart: string | null;
    periodEnd: string | null;
    createdAt: string;
    operatorName: string;
}

export interface FtthRechargeTracking {
    id: number;
    status: 'created' | 'pending' | 'success' | 'failed' | 'refunded';
    stage: 1 | 2 | 3;
    stageTitle: string;
    stageDescription: string;
    ispConnectionId: string | null;
    customerName: string | null;
    operatorName: string;
    operatorPhone: string | null;
    brandColor: string;
    plan: {
        name: string;
        speedMbps: number;
        durationMonths: number;
        /** Set for a plan sold in days (ends 11:59 PM on the last day). */
        durationDays?: number | null;
        total: number;
        planPrice: number;
        discount: number;
        addons: Array<{ label: string; kind: string; amount: number }>;
        addonsTotal: number;
        convenienceFee: number;
    };
    validTill: string | null;
    periodStart: string | null;
    paidAt: string | null;
    fulfilledAt: string | null;
    razorpayPaymentId: string | null;
    razorpayOrderId: string | null;
    createdAt: string;
}

export const ftthApi = {
    /** Operators serving the caller's pincode. Empty is a legitimate answer. */
    async getOperators(pincode?: string) {
        const { data } = await apiClient.get<ApiResponse<FtthOperator[]>>('/api/ftth/operators', {
            params: pincode ? { pincode } : undefined,
        });
        return data;
    },

    /** Look up an existing ISP connection under an operator by ID or phone */
    async lookupCustomer(operatorId: number, query: string) {
        const { data } = await apiClient.post<{ success: boolean; exists: boolean; message?: string; data?: FtthConnection }>(
            '/api/ftth/customers/lookup',
            { operatorId, query },
        );
        return data;
    },

    async getPlans(operatorId: number) {
        const { data } = await apiClient.get<ApiResponse<{ speeds: FtthSpeedGroup[] }>>(
            `/api/ftth/operators/${operatorId}/plans`,
        );
        return data.data.speeds;
    },

    async getConnections() {
        const { data } = await apiClient.get<ApiResponse<FtthConnectionsPayload>>('/api/ftth/connections');
        return data.data;
    },

    async submitLead(body: {
        operatorId: number;
        name: string;
        phone: string;
        address: string;
        pincode: string;
        notes?: string;
    }) {
        const { data } = await apiClient.post<ApiResponse<{ leadId: number }>>('/api/ftth/leads', body);
        return data;
    },

    async submitIdRequest(body: {
        operatorId: number;
        claimedName: string;
        claimedPhone: string;
        claimedAddress?: string;
        claimedIspId?: string;
    }) {
        const { data } = await apiClient.post<ApiResponse<{ requestId: number }>>('/api/ftth/id-requests', body);
        return data;
    },

    async initiateRecharge(body: { connectionId: number; planId: number; addonIds?: number[] }) {
        const { data } = await apiClient.post<ApiResponse<FtthRechargeOrder>>(
            '/api/ftth/recharges/initiate', body,
        );
        return data.data;
    },

    /**
     * Confirm a payment the SDK reported as successful.
     *
     * This is optimistic, not authoritative: if the app dies before this call the
     * Razorpay webhook still applies the recharge server-side. So a failure here
     * is not a failed payment, and the UI must not say it is.
     */
    async verifyRecharge(body: VerifyBody) {
        const { data } = await apiClient.post<ApiResponse<{ rechargeId: number; validTill: string | null }>>(
            '/api/ftth/recharges/verify', body,
        );
        return data;
    },

    async getHistory() {
        const { data } = await apiClient.get<ApiResponse<FtthRechargeHistoryItem[]>>('/api/ftth/recharges');
        return data.data;
    },

    async getRechargeTracking(rechargeId: number) {
        const { data } = await apiClient.get<ApiResponse<FtthRechargeTracking>>(
            `/api/ftth/recharges/${rechargeId}/tracking`,
        );
        return data.data;
    },
};
