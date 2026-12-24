/**
 * Partner/Employee API — Assignments, service actions, wallet
 */

import { apiClient } from './client';
import type { VerifyBody, CashfreeCheckout } from '../services/payment';

// ==================== TYPES ====================

export interface Assignment {
    id: number;
    serviceId: string;  // Human-readable ID like "SR000001"
    serviceType: string;
    brand?: string;
    model?: string;
    description: string;
    status: string;
    /** Before the expert accepts: no name, phone, door address or pin; `area` only. */
    detailsHidden?: boolean;
    area?: string;
    customerName: string;
    customerPhone: string;
    address: string;
    pinCode: string;
    scheduledDate?: string;
    assignedAt: string;
    createdAt: string;
    updatedAt: string;
    serviceCharge?: number;
    materialCharge?: number;
    totalCharge?: number;
    otp?: string;
    rating?: number;
    feedback?: string;
    pricingSnapshot?: any;
    latitude?: number;
    longitude?: number;
    customerLocation?: string;
    paymentMethod?: string;
    /** A job over several days: the day the expert comes back (YYYY-MM-DD). */
    pausedUntil?: string | null;
    /** How the job books: 'consultation' is a phone call at preferredDate/preferredTimeSlot; 'inspect_quote' ends in a quote. */
    bookingBand?: string | null;
    preferredDate?: string | null;
    preferredTimeSlot?: string | null;
    pauseNote?: string | null;
    /** Times an expert could not fix it and it came back for someone else. */
    followUpCount?: number;
    lastAttemptReason?: string | null;
}

export interface WalletSummary {
    totalEarnings: number;
    /** Held earnings — NOT withdrawable until they release. */
    pendingPayments: number;
    completedJobs: number;
    availableBalance?: number;
    negativeBalanceFlag?: boolean;
    isBlockedDueToDues?: boolean;
    outstandingDues?: number;
    /**
     * When held money becomes withdrawable. Without this the screen could only
     * show a held total with no explanation, which is how a partner ended up
     * being told "insufficient balance" while looking at their own money.
     */
    nextReleaseDate?: string | null;
    nextReleaseAmount?: number | null;
    recentTransactions: WalletTransaction[];
}

export interface WalletTransaction {
    id: number;
    amount: number;
    type: 'credit' | 'debit';
    description: string;
    status: string;
    createdAt: string;
    // Map from backend's V2 transactions
    transactionType?: string;
    balanceAvailableAfter?: string;
}

// ==================== API ====================

/**
 * One spare part, with enough provenance to answer a warranty claim later.
 * Money is sent in rupees and converted to paise server-side, which also
 * clamps every field — this shape is a convenience, never a trust boundary.
 */
export interface PartItemPayload {
    partName: string;
    brand?: string;
    sourceType: 'platform' | 'approved_vendor' | 'technician_local' | 'customer_supplied';
    vendorName?: string;
    unitPriceRupees: number;
    quantity: number;
    warrantyDays: number;
    serialNumber?: string;
    billPhotoUrl?: string;
    vendorBillDate?: string;
}

/** A part as it comes back from the server, with its paperwork state. */
export interface RecordedPart {
    id: number;
    partName: string;
    brand: string | null;
    sourceType: string;
    vendorName: string | null;
    unitPricePaise: number;
    quantity: number;
    warrantyDays: number;
    warrantyBacker: string;
    warrantyExpiresAt: string | null;
    billPhotoUrl: string | null;
    isDocumented: boolean;
}

// ── Spare parts & parts access ─────────────────────────────────────────────

/** A catalogue part as the picker shows it. Only the customer price — trade and cost are not the technician's. */
export interface CataloguePart {
    id: number;
    partCode: string;
    name: string;
    brand: string | null;
    specification: string | null;
    unit: string;
    unitPrice: number;
    warrantyDays: number;
    inJobCategory: boolean;
    kitQty: number;
    warehouseQty: number;
    availability: 'in_your_kit' | 'warehouse' | 'out_of_stock';
}

export interface PartsAccessStatus {
    employeeId: number;
    partsAccess: 'none' | 'requested' | 'active' | 'suspended';
    grantedAt: string | null;
    /** In-house staff: enabled by UniteFix with no deposit. */
    depositWaived?: boolean;
    depositWaivedReason?: string | null;
    required: number;
    floor: number;
    deposit: {
        id: number; status: string; paid: number; drawn: number; remaining: number;
        belowFloor: boolean; topUpNeeded: number; paidAt: string | null; refundedAt: string | null;
    } | null;
    ledger: Array<{ id: number; type: string; amount: number; balanceAfter: number; warrantyClaimId: number | null; notes: string | null; at: string }>;
}

export interface KitItem { sparePartId: number; partCode: string; name: string; brand: string | null; quantity: number; unitPrice: number }
export interface KitMovement { id: number; type: string; quantity: number; part: { partCode: string; name: string }; notes: string | null; at: string }

// ── Spare parts the customer approves ───────────────────────────────────

/** What the technician sends: the server prices it. */
export interface PartRequestItemInput {
    sparePartId?: number | null;
    partName: string;
    sourceType: 'platform' | 'technician_local' | 'customer_supplied';
    quantity: number;
    unitPriceRupees?: number;
    vendorName?: string | null;
    warrantyDays?: number;
    billPhotoUrl?: string | null;
}

/** Extra work beyond the booked service: what the customer pays for it, GST included. */
export interface WorkItemInput { description: string; amountRupees: number }

export interface PartRequestLine {
    sparePartId: number | null;
    partName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    source: string;
    sourceType: string;
    warranty: { covered: boolean; label: string };
    billAttached?: boolean;
}

export interface EarlierWarranty { partName: string; jobRef: string; fittedAt: string | null; warrantyUntil: string | null }

export interface PartRequestPreview {
    items: PartRequestLine[];
    parts: number; gst: number; total: number; gstPercent: number;
    earlierWarranty: EarlierWarranty | null;
    warnings: string[];
    duplicates: string[];
}

export type PartRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';

export interface PartRequest {
    id: number;
    status: PartRequestStatus;
    reason: string | null;
    items: PartRequestLine[];
    parts: number; gst: number; total: number;
    /** Extra work on the request (also listed in items as "Extra work: ..."). */
    work?: Array<{ description: string; amount: number }>;
    workTotal?: number;
    earlierWarranty: EarlierWarranty | null;
    customerNote: string | null;
    sentAt: string;
    expiresAt: string;
    decidedAt: string | null;
}

export const partnerApi = {
    // ── Spare parts the customer approves ────────────────────────────────
    previewPartRequest: (bookingId: number, items: PartRequestItemInput[]) =>
        apiClient.post<{ success: boolean; data: PartRequestPreview }>(`/api/bookings/${bookingId}/part-requests/preview`, { items }),

    sendPartRequest: (bookingId: number, data: { items: PartRequestItemInput[]; work?: WorkItemInput[]; reason: string; confirmDuplicate?: boolean }) =>
        apiClient.post<{ success: boolean; message: string; data: PartRequest }>(`/api/bookings/${bookingId}/part-requests`, data),

    getPartRequests: (bookingId: number) =>
        apiClient.get<{ success: boolean; data: PartRequest[] }>(`/api/partner/bookings/${bookingId}/part-requests`),

    cancelPartRequest: (id: number) =>
        apiClient.post<{ success: boolean; message: string; data: PartRequest }>(`/api/part-requests/${id}/cancel`),

    // ── Jobs over several visits ─────────────────────────────────────────
    /** End today's work; come back on date (YYYY-MM-DD, tomorrow to 14 days). */
    continueLater: (bookingId: number, data: { date: string; note: string }) =>
        apiClient.post<{ success: boolean; message: string }>(`/api/bookings/${bookingId}/continue-later`, data),

    resumeJob: (bookingId: number) =>
        apiClient.post<{ success: boolean; message: string }>(`/api/bookings/${bookingId}/resume`),

    /** Consultation: start the call (no arrival check, no code — the customer booked the slot). */
    startCall: (bookingId: number) =>
        apiClient.post<{ success: boolean; message: string }>(`/api/bookings/${bookingId}/start-call`),

    /** Could not fix it: earn the visit pay; the job goes to another expert. */
    cannotFix: (bookingId: number, reason: string) =>
        apiClient.post<{ success: boolean; message: string; data: { visitPayRupees: number } }>(`/api/bookings/${bookingId}/cannot-fix`, { reason }),

    // ── Spare parts ──────────────────────────────────────────────────────
    /** Search the catalogue, the job's category first. Needs parts access. */
    searchParts: (q: string, opts?: { serviceRequestId?: number; categoryId?: number }) =>
        apiClient.get<{ success: boolean; data: CataloguePart[] }>('/api/partner/parts/search', {
            params: { q, serviceRequestId: opts?.serviceRequestId, categoryId: opts?.categoryId },
        }),

    proposePart: (data: {
        serviceRequestId?: number | null; name: string; brand?: string | null; specification?: string | null;
        categoryId?: number | null; indicativePriceRupees?: number | null; vendorName?: string | null; photoUrl?: string | null;
    }) => apiClient.post<{ success: boolean; message: string; data: { id: number } }>('/api/partner/parts/proposals', data),

    getMyProposals: () =>
        apiClient.get<{ success: boolean; data: Array<{ id: number; name: string; status: string; reviewNotes: string | null; createdAt: string; categoryName: string | null }> }>('/api/partner/parts/proposals'),

    getMyStock: () =>
        apiClient.get<{ success: boolean; data: { items: KitItem[]; movements: KitMovement[] } }>('/api/partner/parts/stock'),

    returnStock: (sparePartId: number, quantity: number) =>
        apiClient.post<{ success: boolean; message: string }>('/api/partner/parts/stock/return', { sparePartId, quantity }),

    // ── Parts access (the deposit) ───────────────────────────────────────
    getPartsAccess: () =>
        apiClient.get<{ success: boolean; data: PartsAccessStatus }>('/api/partner/parts-access'),

    /** Start paying the deposit or a top-up. Returns a Razorpay order for the sheet. */
    requestPartsAccess: () =>
        apiClient.post<{ success: boolean; message: string; data: {
            depositId: number; razorpayOrderId: string; razorpayKeyId: string; amount: number; isTopUp: boolean; cashfree?: CashfreeCheckout;
            customer: { name: string | null; email: string | null; phone: string | null };
        } }>('/api/partner/parts-access/request'),

    verifyPartsAccessPayment: (data: VerifyBody) =>
        apiClient.post<{ success: boolean; message: string; data: PartsAccessStatus }>('/api/partner/parts-access/verify-payment', data),

    requestPartsRefund: () =>
        apiClient.post<{ success: boolean; message: string }>('/api/partner/parts-access/refund-request'),

    /** The parts I recorded on this job, and which are missing paperwork. */
    getJobParts: (bookingId: number) =>
        apiClient.get<{ success: boolean; data: { items: RecordedPart[]; undocumented: number; hint: string | null } }>(
            `/api/partner/bookings/${bookingId}/parts`),

    /**
     * Complete a part's paperwork after the fact — this is what makes the app's
     * "you can add the bill later" promise true rather than a line of comfort
     * offered at the moment an upload failed.
     */
    completePartBill: (
        partId: number,
        data: { billPhotoUrl?: string; vendorName?: string; warrantyDays?: number; vendorBillDate?: string },
    ) => apiClient.patch<{ success: boolean; message: string; data: RecordedPart }>(`/api/partner/parts/${partId}`, data),

    // Assignments
    getAssignments: () =>
        apiClient.get<{ success: boolean; data: Assignment[] }>('/api/serviceman/assignments'),

    getAssignmentHistory: (page: number = 1, limit: number = 15) =>
        apiClient.get<any>(`/api/serviceman/assignments?status=past&page=${page}&limit=${limit}`),

    acceptAssignment: (id: number) =>
        apiClient.post(`/api/serviceman/requests/${id}/accept`),

    denyAssignment: (id: number, reason?: string) =>
        apiClient.post(`/api/serviceman/requests/${id}/deny`, { reason }),

    // Service flow (V2 Geofence Endpoints)
    markArrived: (bookingId: number, latitude: number, longitude: number) =>
        apiClient.patch(`/api/bookings/${bookingId}/arrive`, { latitude, longitude }),

    startServiceWithOtp: (bookingId: number, otp: string) =>
        apiClient.patch(`/api/bookings/${bookingId}/start`, { otp }),

    completeService: (serviceId: number) =>
        apiClient.post('/api/service/complete', { serviceId }),

    // Cash payment — employee confirms cash collected from customer
    collectCash: (bookingId: number, amountCollected: number) =>
        apiClient.post(`/api/bookings/${bookingId}/cash-collected`, { amountCollected }),

    enterServiceCharge: (
        serviceId: number | string,
        data: { serviceCharge: number; materialCharge?: number; notes?: string; partItems?: PartItemPayload[] },
    ) =>
        apiClient.post(`/api/bookings/${serviceId}/submit-bill`, {
            serviceLaborCost: data.serviceCharge,
            sparePartsCost: data.materialCharge || 0,
            notes: data.notes,
            partItems: data.partItems,
        }),

    // Fixed-price (v2) equivalent of submit-bill: the price is already frozen, so
    // this just moves the job to awaiting-payment. Optional parts add-on is a
    // customer-approved extra passed through to the technician.
    requestPayment: (
        bookingId: number,
        data?: { extraPartsCost?: number; partsNote?: string; partItems?: PartItemPayload[] },
    ) =>
        apiClient.post(`/api/bookings/${bookingId}/request-payment`, data || {}),

    validateOtp: (serviceId: number, otp: string) =>
        // NOT IMPLEMENTED SERVER-SIDE — no /api/technician/* namespace exists.
        // Currently unused; calling it returns 404. OTP verification goes through
        // PATCH /api/bookings/:id/start (geofence.routes.ts).
        apiClient.post(`/api/technician/services/${serviceId}/validate-otp`, { otp }),

    // Location
    // The server destructures { lat, long } (routes.ts POST
    // /api/serviceman/location/update). Sending { latitude, longitude } made both
    // undefined and the handler rejected the request with 400.
    updateLocation: (latitude: number, longitude: number) =>
        apiClient.post('/api/serviceman/location/update', { lat: latitude, long: longitude }),

    // Wallet (V2 API calls)
    getWallet: async (): Promise<WalletSummary> => {
        try {
            // Fetch balance
            const balanceRes = await apiClient.get<any>('/api/partner/wallet/balance');
            // Fetch transactions
            const txRes = await apiClient.get<any>('/api/partner/wallet/transactions?limit=50');
            
            const walletData = balanceRes.data?.data || {};
            const txData = txRes.data?.data || [];
            
            return {
                totalEarnings: parseFloat(walletData.totalEarned || '0'),
                pendingPayments: parseFloat(walletData.balanceHold || '0'),
                availableBalance: parseFloat(walletData.balanceAvailable || '0'), // Added for UI
                negativeBalanceFlag: !!walletData.negativeBalanceFlag,
                isBlockedDueToDues: !!walletData.isBlockedDueToDues,
                outstandingDues: parseFloat(walletData.outstandingDues || '0'),
                nextReleaseDate: walletData.nextReleaseDate ?? null,
                nextReleaseAmount: walletData.nextReleaseAmount
                    ? parseFloat(walletData.nextReleaseAmount)
                    : null,
                completedJobs: walletData.completedJobs || 0,
                recentTransactions: txData.map((tx: any) => {
                    // By type: amounts are stored positive whichever way money moves,
                    // so the sign cannot tell a withdrawal or platform dues from an
                    // earning. Money in: earnings held, released, and refunds of a
                    // failed/rejected withdrawal. Everything else is money out.
                    const isCredit = tx.transactionType === 'release' || tx.transactionType === 'hold_credit' || tx.transactionType === 'refund';
                    return {
                        id: tx.id,
                        amount: parseFloat(tx.amount || '0'),
                        type: isCredit ? 'credit' : 'debit',
                        description: tx.description || tx.transactionType,
                        status: tx.isReleased ? 'completed' : 'pending',
                        createdAt: tx.createdAt,
                        transactionType: tx.transactionType
                    };
                })
            };
        } catch (error) {
            console.error('Failed to fetch wallet:', error);
            throw error;
        }
    },

    withdraw: (data: { amount: number; method: 'bank' | 'upi' }) =>
        apiClient.post('/api/partner/wallet/withdraw', data),

    // Profile (reuse client profile endpoint)
    getProfile: () =>
        apiClient.get('/api/client/profile'),

    updateProfile: (data: Record<string, any>) =>
        apiClient.patch('/api/client/profile', data),
};
