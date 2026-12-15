/**
 * PHASE 5: Razorpay Payment Service
 * 
 * Handles:
 * - Booking charge (₹99 default, configurable) at creation
 * - Final payment after service completion
 * - Webhook verification for COMPLETED gate
 * - Refunds
 * 
 * BILLING RULE: Financial math lives in BillingEngine (billing-engine.ts).
 * This service handles Razorpay integration and invoice persistence ONLY.
 */

import Razorpay from "razorpay";
import crypto from "crypto";
import { db } from "../db";
import { sql, eq, and, desc, isNotNull } from "drizzle-orm";
import type { Request } from "express";
import { AppPay, type CashfreeCheckout } from "./app-pay.service";
import { paymentTransactions, invoices, serviceRequests } from "@shared/schema";
import { BillingEngine } from "./billing-engine";
import { configService } from "./config.service";
import { PaymentTrackingService } from "./payment-tracking.service";
import { withTransaction } from "../lib/transaction";
import { BookingState } from "../business/booking-state-machine";
import { BookingNotifications } from "./booking-notifications";
import logger from "../lib/logger";

interface RazorpayConfig {
    keyId: string;
    keySecret: string;
}

export class PaymentService {
    private static razorpay: Razorpay;

    /**
   * Initialize Razorpay instance.
   * Priority: process.env → platform_config DB table.
   * Env vars are the source of truth for secrets; DB may contain seed placeholders.
   */
    /** The configured Razorpay client, for features with their own Razorpay objects (payment links). */
    static async client(): Promise<Razorpay> {
        return this.getRazorpayInstance();
    }

    private static async getRazorpayInstance(): Promise<Razorpay> {
        if (this.razorpay) return this.razorpay;

        // Prefer env vars (always authoritative for secrets)
        let keyId = process.env.RAZORPAY_KEY_ID;
        let keySecret = process.env.RAZORPAY_KEY_SECRET;

        // Fall back to DB config only if env vars are missing
        if (!keyId) {
            keyId = await configService.get<string>("PAYMENT_CONFIG.RAZORPAY_KEY_ID") || undefined;
        }
        if (!keySecret) {
            keySecret = await configService.get<string>("PAYMENT_CONFIG.RAZORPAY_KEY_SECRET") || undefined;
        }

        // Guard against seed placeholders like 'rzp_test_xxxxx' or 'secret_xxxxx'
        if (keyId && (keyId.includes('xxxxx') || keyId.length < 15)) {
            logger.warn('[RAZORPAY] DB key looks like a placeholder, clearing');
            keyId = process.env.RAZORPAY_KEY_ID;
        }
        if (keySecret && (keySecret.includes('xxxxx') || keySecret.length < 15)) {
            logger.warn('[RAZORPAY] DB secret looks like a placeholder, clearing');
            keySecret = process.env.RAZORPAY_KEY_SECRET;
        }

        if (!keyId || !keySecret) {
            throw new Error("Razorpay credentials not configured");
        }

        logger.info(`[RAZORPAY] Initialized with key: ${keyId.substring(0, 12)}...`);

        this.razorpay = new Razorpay({
            key_id: keyId,
            key_secret: keySecret,
        });

        return this.razorpay;
    }

    /**
     * Create Razorpay order for booking charge (₹99 default)
     * Called when service request is created
     */
    static async createBookingOrder(
        serviceRequestId: number,
        customerId: number,
        /** The app's request: a Cashfree order when it can pay with Cashfree and app_bookings is on. */
        req?: Pick<Request, 'get'> | null,
    ): Promise<{ orderId: string; amount: number; currency: string; cashfree?: CashfreeCheckout }> {
        // What this booking owes now, frozen on it at creation: the category's
        // booking fee, or the full price when that fee is 0 (prepaid). The
        // platform default is only the fallback for a booking with no snapshot.
        const [sr] = await db.select({ snapshot: serviceRequests.pricingSnapshot, fee: serviceRequests.bookingFee })
            .from(serviceRequests).where(eq(serviceRequests.id, serviceRequestId)).limit(1);
        const fallback = parseFloat((await configService.get<string>("BUSINESS_CONFIG.BASE_SERVICE_FEE")) || "99");
        const parsedAmount = sr?.snapshot
            ? BillingEngine.amountDueAtBooking(sr.snapshot as any, sr.fee ?? fallback)
            : (sr?.fee ?? fallback);

        if (parsedAmount <= 0) {
            // Free booking — no Razorpay order required
            return {
                orderId: `free_booking_${serviceRequestId}_${Date.now()}`,
                amount: 0,
                currency: "INR",
            };
        }

        // Whole paise. Razorpay rejects a non-integer amount, and rupees × 100 is
        // not always whole in floating point (1234.57 × 100 = 123457.00000000001).
        const amount = Math.round(parsedAmount * 100);
        if (AppPay.useCashfree(req, 'app_bookings')) {
            const cashfree = await AppPay.createOrder({
                kind: 'booking', amountPaise: amount, customer: { id: customerId }, link: { serviceRequestId },
                notes: { service_request_id: serviceRequestId.toString(), customer_id: customerId.toString(), payment_type: 'booking_charge' },
            });
            return { orderId: cashfree.orderId, amount: amount / 100, currency: 'INR', cashfree };
        }
        const razorpay = await this.getRazorpayInstance();

        // Create Razorpay order
        const order = await razorpay.orders.create({
            amount,
            currency: "INR",
            receipt: `booking_${serviceRequestId}_${Date.now()}`,
            notes: {
                service_request_id: serviceRequestId.toString(),
                customer_id: customerId.toString(),
                payment_type: "booking_charge",
            },
        });

        // Record to payment audit trail (uses Drizzle ORM with correct columns)
        await PaymentTrackingService.recordPaymentEvent({
            serviceRequestId,
            razorpayOrderId: order.id,
            amount: amount, // in paise
            currency: 'INR',
            eventType: 'order_created',
            status: 'pending',
            metadata: { paymentType: 'booking_charge', customerId },
        });

        return {
            orderId: order.id,
            amount: amount / 100,
            currency: "INR",
        };
    }

    /**
     * Create Razorpay order for final payment
     * Called after technician enters service charge
     */
    static async createFinalPaymentOrder(
        serviceRequestId: number,
        serviceCharge: number,
        /** The app's request: a Cashfree order when it can pay with Cashfree and app_bookings is on. */
        req?: Pick<Request, 'get'> | null,
    ): Promise<{ orderId: string; amount: number; invoice: any; cashfree?: CashfreeCheckout }> {
        // Calculate invoice
        const invoice = await this.calculateInvoice(serviceRequestId, serviceCharge);
        // Whole paise — see createBookingOrder. A bill with paise in it (parts
        // GST is rounded to two decimals) used to send Razorpay a fraction, which
        // it refuses, so that customer could not pay online at all.
        const amountDuePaise = Math.round(invoice.amountDue * 100);
        if (AppPay.useCashfree(req, 'app_bookings')) {
            const [sr] = await db.select({ userId: serviceRequests.userId }).from(serviceRequests).where(eq(serviceRequests.id, serviceRequestId)).limit(1);
            const cashfree = await AppPay.createOrder({
                kind: 'final', amountPaise: amountDuePaise, customer: { id: sr?.userId ?? 0 }, link: { serviceRequestId },
                notes: { service_request_id: serviceRequestId.toString(), payment_type: 'final_payment', booking_charge: invoice.bookingCharge.toString(),
                    service_charge: invoice.serviceCharge.toString(), gst: invoice.gstAmount.toString() },
            });
            return { orderId: cashfree.orderId, amount: invoice.amountDue, invoice, cashfree };
        }
        const razorpay = await this.getRazorpayInstance();

        // Create Razorpay order for amount due
        const order = await razorpay.orders.create({
            amount: amountDuePaise,
            currency: "INR",
            receipt: `final_${serviceRequestId}_${Date.now()}`,
            notes: {
                service_request_id: serviceRequestId.toString(),
                payment_type: "final_payment",
                booking_charge: invoice.bookingCharge.toString(),
                service_charge: invoice.serviceCharge.toString(),
                gst: invoice.gstAmount.toString(),
            },
        });

        // Record to payment audit trail (uses Drizzle ORM with correct columns)
        await PaymentTrackingService.recordPaymentEvent({
            serviceRequestId,
            razorpayOrderId: order.id,
            amount: amountDuePaise, // paise, as sent to Razorpay
            currency: 'INR',
            eventType: 'order_created',
            status: 'pending',
            metadata: { paymentType: 'final_payment', invoice },
        });

        return {
            orderId: order.id,
            amount: invoice.amountDue,
            invoice,
        };
    }

    /**
     * Create a dynamic Razorpay QR Code for a specific service and amount
     */
    static async createDynamicQRCode(
        serviceRequestId: number,
        amount: number,
    ): Promise<{ imageUrl: string; qrCodeId: string }> {
        if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
            throw new Error("Razorpay credentials not configured");
        }

        const razorpay = new Razorpay({
            key_id: process.env.RAZORPAY_KEY_ID,
            key_secret: process.env.RAZORPAY_KEY_SECRET,
        });

        const amountPaise = Math.round(amount * 100);

        try {
            const qrCode = await razorpay.qrCode.create({
                type: "upi_qr",
                name: "UniteFix Services",
                usage: "single_use",
                fixed_amount: true,
                payment_amount: amountPaise,
                description: `Payment for Service #${serviceRequestId}`,
                close_by: Math.floor(Date.now() / 1000) + 12 * 60, // Razorpay requires minimum 12 mins
                notes: {
                    service_request_id: serviceRequestId.toString(),
                }
            });

            // Record the QR id NOW. The customer pays from their own UPI app, so
            // neither the partner nor the customer app is in the payment loop —
            // without this there is no key to ask Razorpay "was this QR paid?",
            // and completion depends entirely on the webhook arriving.
            await PaymentTrackingService.recordPaymentEvent({
                serviceRequestId,
                razorpayOrderId: `qr_${qrCode.id}`,
                amount: amountPaise,
                currency: 'INR',
                eventType: 'order_created',
                status: 'pending',
                metadata: { paymentType: 'qr_dynamic', qrCodeId: qrCode.id },
            });

            return { imageUrl: qrCode.image_url, qrCodeId: qrCode.id };
        } catch (error: any) {
            logger.error(`[RAZORPAY] Failed to create QR code: ${error.message}`);
            throw new Error(`Failed to generate payment QR Code: ${error.message}`);
        }
    }

    /**
     * Ask Razorpay directly whether a QR has been paid.
     *
     * This is the authoritative fallback for QR collection. Card and in-app UPI
     * both confirm through /api/payments/verify because the paying app returns a
     * payment id to the client; a scanned QR has no such return path, so without
     * this the flow has a single point of failure in the webhook.
     */
    static async fetchQrPaymentStatus(qrCodeId: string): Promise<{
        paid: boolean;
        amountReceivedPaise: number;
        payment?: { id: string; amount: number; method?: string };
    }> {
        const razorpay = await this.getRazorpayInstance();

        const payments: any = await razorpay.qrCode.fetchAllPayments(qrCodeId, {} as any);
        const items: any[] = payments?.items || [];
        const captured = items.find((p) => p.status === 'captured' || p.status === 'authorized');

        if (!captured) {
            return { paid: false, amountReceivedPaise: 0 };
        }

        return {
            paid: true,
            amountReceivedPaise: captured.amount,
            payment: { id: captured.id, amount: captured.amount, method: captured.method },
        };
    }

    /**
     * Complete a booking paid by dynamic QR. Shared by the webhook and the
     * partner-app polling fallback, so both routes behave identically.
     *
     * Idempotent: only acts while the booking is awaiting payment. Re-running it
     * after completion is a no-op, which matters because the webhook and a poll
     * can legitimately land at the same moment.
     */
    static async settleQrPayment(
        serviceRequestId: number,
        payment: { id: string; amount: number; method?: string },
        qrCodeId: string,
    ): Promise<{ settled: boolean; alreadySettled: boolean }> {
        const { storage } = await import('../storage');

        const booking = await storage.getServiceRequest(serviceRequestId);
        if (!booking) throw new Error('Booking not found');

        if (booking.status === BookingState.COMPLETED) {
            return { settled: false, alreadySettled: true };
        }
        if (booking.status !== BookingState.PENDING_PAYMENT) {
            logger.warn(
                `[QR] Ignoring settlement for booking ${serviceRequestId} in state '${booking.status}'`,
            );
            return { settled: false, alreadySettled: false };
        }

        await PaymentTrackingService.recordPaymentEvent({
            serviceRequestId,
            razorpayOrderId: `qr_${qrCodeId}`,
            razorpayPaymentId: payment.id,
            amount: payment.amount,
            currency: 'INR',
            eventType: 'payment_captured',
            status: 'captured',
            method: payment.method,
            metadata: { qr_code_id: qrCodeId, paymentType: 'qr_dynamic' },
        });

        await storage.updateServiceRequestStatus(serviceRequestId, BookingState.COMPLETED);
        // 'online' is the enum value; completion above already credited the
        // technician's earning (held). A second credit here paid them twice.
        await storage.updateServiceRequest(serviceRequestId, { paymentMethod: 'online' as any });

        logger.info(`[QR] Booking ${serviceRequestId} settled via QR payment ${payment.id} and wallet credited`);

        void BookingNotifications.paymentReceived(serviceRequestId, payment.amount / 100, 'UPI QR');
        void BookingNotifications.serviceCompleted(serviceRequestId);

        return { settled: true, alreadySettled: false };
    }

    /**
     * @deprecated PHASE 2 COMPAT SHIM — reads frozen snapshot first, safe for continued use.
     * Callers: createFinalPaymentOrder (only).
     * The canonical billing formula lives in server/services/billing-engine.ts.
     * Snapshot path: returns exact values from pricing_snapshot (immutable).
     * Legacy path: reverse-calculates from config (for pre-refactor bookings only).
     */
    static async calculateInvoice(
        serviceRequestId: number,
        serviceCharge: number
    ): Promise<{
        bookingCharge: number;
        serviceCharge: number;
        subtotal: number;
        gstPercentage: number;
        gstAmount: number;
        totalAmount: number;
        amountPaid: number;
        amountDue: number;
    }> {
        // Fetch booking to get the frozen snapshot
        const srResult = await db.execute(sql`
            SELECT booking_fee, pricing_snapshot, total_amount
            FROM service_requests WHERE id = ${serviceRequestId}
        `) as any;
        const srRows = Array.isArray(srResult) ? srResult : (srResult?.rows || []);
        const sr = srRows?.[0];

        const defaultFee = await configService.get<number>("BUSINESS_CONFIG.BASE_SERVICE_FEE", 99);
        const bookingFee = (sr?.booking_fee !== undefined && sr?.booking_fee !== null) ? parseInt(sr.booking_fee) : defaultFee;
        const snapshot = sr?.pricing_snapshot;

        // If snapshot exists with billing data, use it directly
        if (snapshot && snapshot.grossTotal && snapshot.finalTotal !== undefined) {
            return {
                bookingCharge: (snapshot.bookingFee !== undefined && snapshot.bookingFee !== null) ? snapshot.bookingFee : bookingFee,
                serviceCharge: snapshot.subtotal || serviceCharge,
                subtotal: snapshot.taxableAmount || (serviceCharge + bookingFee),
                gstPercentage: snapshot.gstPercent || 18,
                gstAmount: (snapshot.cgst || 0) + (snapshot.sgst || 0),
                totalAmount: snapshot.grossTotal,
                amountPaid: (snapshot.bookingFeeCredit !== undefined && snapshot.bookingFeeCredit !== null) ? snapshot.bookingFeeCredit : bookingFee,
                amountDue: snapshot.finalTotal,
            };
        }

        // Fallback for legacy bookings: use simplified calculation (aligned with BillingEngine integer math)
        const bookingChargeStr = await configService.get<string>("BUSINESS_CONFIG.BASE_SERVICE_FEE");
        const gstPercentageStr = await configService.get<string>("BUSINESS_CONFIG.GST_PERCENTAGE");
        const bookingCharge = Math.round(parseFloat(bookingChargeStr || "99"));
        const gstPercentage = Math.round(parseFloat(gstPercentageStr || "18"));

        const subtotal = bookingCharge + serviceCharge;
        const gstAmount = Math.round((subtotal * gstPercentage) / 100);
        const totalAmount = subtotal + gstAmount;
        const amountPaid = bookingCharge;
        const amountDue = Math.max(0, totalAmount - amountPaid);

        return {
            bookingCharge,
            serviceCharge,
            subtotal,
            gstPercentage,
            gstAmount,
            totalAmount,
            amountPaid,
            amountDue,
        };
    }

    /**
     * Verify Razorpay webhook signature
     * CRITICAL: Gates COMPLETED transition
     */
    static verifyWebhookSignature(
        webhookBody: string,
        signature: string,
        secret: string
    ): boolean {
        const expectedSignature = crypto
            .createHmac("sha256", secret)
            .update(webhookBody, "utf8")
            .digest("hex");

        // Constant-time compare — a plain === leaks how much of the signature
        // matched via timing. timingSafeEqual throws on length mismatch, so
        // guard that first.
        const expected = Buffer.from(expectedSignature, "utf8");
        const received = Buffer.from(signature || "", "utf8");
        if (expected.length !== received.length) return false;

        return crypto.timingSafeEqual(expected, received);
    }

    /**
     * Handle Razorpay webhook
     * Updates payment status and allows COMPLETED transition
     */
    static async handleWebhook(
        event: string,
        payload: any
    ): Promise<{ success: boolean; message: string }> {
        // Payment links (call bookings, call-booking.service.ts). Subscribe the
        // webhook to payment_link.paid / .expired / .cancelled in the Razorpay dashboard.
        if (event === "payment_link.paid") {
            // A trip advance (travel.service.ts) carries travel_trip_id; everything else is a call booking.
            if (payload?.payment_link?.entity?.notes?.travel_trip_id) {
                const { TravelService } = await import('./travel.service');
                const t = await TravelService.linkPaid(payload);
                return { success: true, message: t.handled ? 'Trip advance recorded' : 'Payment link not for a trip' };
            }
            const { CallBookingService } = await import('./call-booking.service');
            const r = await CallBookingService.linkPaid(payload);
            return { success: true, message: r.handled ? 'Payment link payment recorded' : 'Payment link not for a booking' };
        }
        if (event === "payment_link.expired" || event === "payment_link.cancelled") {
            const { CallBookingService } = await import('./call-booking.service');
            await CallBookingService.linkEnded(payload, event === "payment_link.expired" ? 'expired' : 'cancelled');
            const { TravelService } = await import('./travel.service');
            await TravelService.linkEnded(payload, event === "payment_link.expired" ? 'expired' : 'cancelled');
            return { success: true, message: 'Payment link status updated' };
        }
        if (event === "payment.captured") {
            const paymentId = payload.payment.entity.id;
            const orderId = payload.payment.entity.order_id;
            const amountPaise = payload.payment.entity.amount; // Razorpay sends paise
            const notes = payload.payment?.entity?.notes;

            // Link the capture back to its booking. Razorpay echoes the notes we
            // set at order creation, so this is available here — capture rows were
            // previously orphaned, leaving payment_transactions unqueryable by
            // booking and forcing refunds to join through razorpayOrderId.
            const linkedServiceId = notes?.service_request_id
                ? parseInt(notes.service_request_id)
                : undefined;

            // FTTH recharges ride the same webhook and are linked the same way.
            // Falls back to the order_created row if `notes` are ever absent.
            let linkedFtthRechargeId: number | undefined;
            if (notes?.payment_type === 'ftth_recharge') {
                const fromNotes = notes?.ftth_recharge_id ? parseInt(notes.ftth_recharge_id) : NaN;
                if (Number.isFinite(fromNotes)) {
                    linkedFtthRechargeId = fromNotes;
                } else {
                    const { FtthService } = await import('./ftth.service');
                    linkedFtthRechargeId = (await FtthService.rechargeIdForOrder(orderId)) ?? undefined;
                }
            }

            const linkedDepositId = notes?.payment_type === 'parts_deposit' && notes?.partner_deposit_id
                ? parseInt(notes.partner_deposit_id) : undefined;
            const linkedB2bOrderId = notes?.payment_type === 'b2b_order' && notes?.b2b_order_id
                ? parseInt(notes.b2b_order_id) : undefined;

            // Razorpay redelivers a webhook it thinks failed, so the same capture
            // can arrive twice. Each delivery used to add a capture row; a
            // refund then saw the payment twice (refunding it once, failing on
            // the second, and allowing up to twice the amount through its
            // "never more than collected" check). One row per payment, checked
            // under a lock so two deliveries at once cannot both insert. The
            // app's verify step writes an amount-0 row first; that one does not
            // count — this row carries the real amount.
            const firstDelivery = await withTransaction(async (tx) => {
                await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'capture:' + paymentId}))`);
                const [seen] = await tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
                    eq(paymentTransactions.razorpayPaymentId, paymentId),
                    eq(paymentTransactions.eventType, 'payment_captured'),
                    sql`${paymentTransactions.amount} > 0`,
                )).limit(1);
                if (seen) return false;
                await tx.insert(paymentTransactions).values({
                    serviceRequestId: Number.isFinite(linkedServiceId as number) ? linkedServiceId! : null,
                    ftthRechargeId: linkedFtthRechargeId ?? null,
                    partnerDepositId: Number.isFinite(linkedDepositId as number) ? linkedDepositId! : null,
                    b2bOrderId: Number.isFinite(linkedB2bOrderId as number) ? linkedB2bOrderId! : null,
                    razorpayOrderId: orderId ?? null,
                    razorpayPaymentId: paymentId,
                    amount: amountPaise,
                    currency: 'INR',
                    eventType: 'payment_captured',
                    status: 'captured',
                    method: payload.payment?.entity?.method ?? null,
                    metadata: { ...payload.payment?.entity, paymentType: notes?.payment_type },
                });
                return true;
            });
            if (!firstDelivery) {
                // Everything below already ran for this payment on the first delivery.
                logger.info(`[WEBHOOK] payment.captured ${paymentId} already recorded — repeat delivery ignored`);
                return { success: true, message: `Payment ${paymentId} already recorded` };
            }


            // A trip advance paid by link: book the trip if payment_link.paid has not already.
            if (notes?.payment_type === 'travel_advance' && notes?.travel_trip_id) {
                const { TravelService } = await import('./travel.service');
                void TravelService.advancePaid(parseInt(notes.travel_trip_id), { paymentId, amountPaise }).catch((e: any) => logger.warn(`[WEBHOOK] travel advance failed: ${e?.message}`));
            }

            // Also update bookingFeeStatus on the service_requests table
            if (notes?.payment_type === 'booking_charge' && notes?.service_request_id) {
                try {
                    await db.execute(sql`
                        UPDATE service_requests
                        SET booking_fee_status = 'paid', updated_at = NOW()
                        WHERE id = ${parseInt(notes.service_request_id)}
                    `);
                    // The partner or expert the customer chose gets it now that it is paid.
                    const { ProviderChoiceService } = await import('./provider-choice.service');
                    void ProviderChoiceService.applyAfterPayment(parseInt(notes.service_request_id)).catch(() => {});
                    // Paid in the app: a payment link sent for it (a call booking) must not be paid as well.
                    if (notes?.booked_via !== 'call') {
                        const { CallBookingService } = await import('./call-booking.service');
                        void CallBookingService.afterOtherPayment(parseInt(notes.service_request_id)).catch(() => {});
                    }
                } catch (err: any) {
                    logger.warn(`[WEBHOOK] bookingFeeStatus update failed: ${err.message}`);
                }
            }

            if (notes?.payment_type === 'final_payment' && notes?.service_request_id) {
                try {
                    const { storage } = await import('../storage');
                    await storage.updateServiceRequestStatus(
                        parseInt(notes.service_request_id),
                        BookingState.COMPLETED,
                    );
                    // Store payment metadata separately
                    // Completion above already credited the technician (held).
                    await storage.updateServiceRequest(parseInt(notes.service_request_id), {
                        paymentMethod: 'online' as any,
                    });
                    
                    logger.info(`[WEBHOOK] Transitioned booking ${notes.service_request_id} to COMPLETED and wallet credited`);

                    const settledId = parseInt(notes.service_request_id);
                    void BookingNotifications.paymentReceived(settledId, amountPaise / 100, 'online');
                    void BookingNotifications.serviceCompleted(settledId);
                } catch (err: any) {
                    logger.warn(`[WEBHOOK] COMPLETED transition failed: ${err.message}`);
                }
            }

            // FTTH recharge — THE settlement path.
            //
            // /api/ftth/recharges/:id/verify is the mobile SDK's optimistic
            // callback and cannot be relied on: kill the app after paying and it
            // never fires. This does, and it is why validity still extends.
            // applyCapture is idempotent, so whichever arrives first wins and the
            // other is a no-op.
            if (notes?.payment_type === 'ftth_recharge') {
                try {
                    const { FtthService } = await import('./ftth.service');
                    const result = await FtthService.applyCapture({
                        razorpayOrderId: orderId,
                        razorpayPaymentId: paymentId,
                        rechargeId: linkedFtthRechargeId ?? null,
                        amountPaise,
                        method: payload.payment?.entity?.method,
                    });
                    logger.info('[WEBHOOK] FTTH recharge capture handled', result);
                } catch (err: any) {
                    // Deliberately not rethrown: a webhook that 500s is retried by
                    // Razorpay, and the retry lands on the same idempotent path.
                    logger.error(`[WEBHOOK] FTTH recharge apply failed: ${err.message}`, {
                        orderId, paymentId,
                    });
                }
            }

            // Technician deposit and B2B order captures ride the same webhook and
            // land on their own idempotent apply — the same shape as FTTH above.
            if (notes?.payment_type === 'parts_deposit') {
                try {
                    const { PartsAccessService } = await import('./parts-access.service');
                    const result = await PartsAccessService.applyCapture({
                        razorpayOrderId: orderId, razorpayPaymentId: paymentId,
                        depositId: Number.isFinite(linkedDepositId as number) ? linkedDepositId : null, amountPaise,
                    });
                    logger.info('[WEBHOOK] Parts deposit capture handled', result);
                } catch (err: any) {
                    logger.error(`[WEBHOOK] Parts deposit apply failed: ${err.message}`, { orderId, paymentId });
                }
            }
            if (notes?.payment_type === 'marketplace_order') {
                try {
                    const { MarketplaceService } = await import('./marketplace.service');
                    const r = await MarketplaceService.applyCapture({ razorpayOrderId: orderId, razorpayPaymentId: paymentId, checkoutId: notes?.market_checkout_id ? parseInt(notes.market_checkout_id) : null, amountPaise });
                    logger.info('[WEBHOOK] Store order capture handled', { created: (r as any).created, soldOut: (r as any).soldOut });
                } catch (err: any) {
                    logger.error(`[WEBHOOK] Store order apply failed: ${err.message}`, { orderId, paymentId });
                }
            }
            if (notes?.payment_type === 'partner_collection') {
                try {
                    const { PartnerPayLinkService } = await import('./partner-pay-links.service');
                    const r = await PartnerPayLinkService.applyCapture({ linkId: notes?.pay_link_id ? parseInt(notes.pay_link_id) : null, razorpayOrderId: orderId, razorpayPaymentId: paymentId, amountPaise, method: payload.payment?.entity?.method });
                    logger.info('[WEBHOOK] Partner pay link capture handled', { applied: r.applied });
                } catch (err: any) {
                    logger.error(`[WEBHOOK] Partner pay link apply failed: ${err.message}`, { orderId, paymentId });
                }
            }
            if (notes?.payment_type === 'news_archive') {
                try {
                    const { NewsService } = await import('./news.service');
                    const plan = await NewsService.applyPayment({ orderId, paymentId });
                    logger.info('[WEBHOOK] Newspaper archive plan handled', { planId: plan.id });
                } catch (err: any) {
                    logger.error(`[WEBHOOK] Newspaper archive plan apply failed: ${err.message}`, { orderId, paymentId });
                }
            }
            if (notes?.payment_type === 'b2b_order') {
                try {
                    const { B2bOrderService } = await import('./b2b-order.service');
                    const result = await B2bOrderService.applyCapture({
                        razorpayOrderId: orderId, razorpayPaymentId: paymentId,
                        orderId: Number.isFinite(linkedB2bOrderId as number) ? linkedB2bOrderId : null, amountPaise,
                        method: payload.payment?.entity?.method,
                    });
                    logger.info('[WEBHOOK] B2B order capture handled', result);
                } catch (err: any) {
                    logger.error(`[WEBHOOK] B2B order apply failed: ${err.message}`, { orderId, paymentId });
                }
            }

            return {
                success: true,
                message: `Payment ${paymentId} captured successfully`,
            };
        }

        if (event === "payment.failed") {
            const entity = payload.payment?.entity ?? {};
            if (entity.notes?.payment_type === 'ftth_recharge') {
                try {
                    const { FtthService } = await import('./ftth.service');
                    await FtthService.markFailed({
                        razorpayOrderId: entity.order_id,
                        rechargeId: entity.notes?.ftth_recharge_id
                            ? parseInt(entity.notes.ftth_recharge_id)
                            : null,
                        reason: entity.error_description || entity.error_reason || 'Payment failed',
                    });
                } catch (err: any) {
                    logger.warn(`[WEBHOOK] FTTH failure mark failed: ${err.message}`);
                }
            }
            return { success: true, message: 'Payment failure recorded' };
        }

        if (event === "qr_code.credited") {
            const qrEntity = payload.qr_code.entity;
            const paymentEntity = payload.payment.entity;
            const notes = qrEntity.notes || paymentEntity.notes;
            const serviceId = notes?.service_request_id;
            
            if (serviceId) {
                try {
                    // Same code path as the partner-app polling fallback, so a
                    // webhook and a poll arriving together cannot double-settle.
                    await this.settleQrPayment(
                        parseInt(serviceId),
                        {
                            id: paymentEntity.id,
                            amount: paymentEntity.amount, // paise
                            method: paymentEntity.method,
                        },
                        qrEntity.id,
                    );
                } catch (err: any) {
                    logger.warn(`[WEBHOOK] QR Code COMPLETED transition failed: ${err.message}`);
                }
            }
            return {
                success: true,
                message: `QR Code payment captured successfully`,
            };
        }

        if (event === "payment.failed") {
            const orderId = payload.payment.entity.order_id;
            const amountPaise = payload.payment.entity.amount || 0; // Razorpay sends paise
            const failedNotes = payload.payment.entity.notes || {};

            // Record failure event via Drizzle ORM (correct columns)
            await PaymentTrackingService.recordPaymentEvent({
                razorpayOrderId: orderId,
                amount: amountPaise, // stored as paise
                eventType: 'payment_failed',
                status: 'failed',
                metadata: payload.payment?.entity,
            });

            // A failed final payment leaves the expert waiting on site — the
            // customer needs to know to retry rather than assume it went through.
            const failedServiceId = parseInt(failedNotes.service_request_id);
            if (Number.isFinite(failedServiceId)) {
                void BookingNotifications.paymentFailed(
                    failedServiceId,
                    payload.payment.entity.error_description,
                );
            }

            return {
                success: true,
                message: "Payment failed event processed",
            };
        }

        // The bank's word on a refund UniteFix started: tell the customer it
        // arrived (or that it failed and staff will take over). Recorded once
        // per refund, so a redelivered webhook does not notify twice.
        if (event === "refund.processed" || event === "refund.failed") {
            const kind = event === "refund.processed" ? 'processed' : 'failed';
            const { RefundStatusService } = await import('./refund-status.service');
            const r = await RefundStatusService.applyWebhook(kind, payload.refund?.entity);
            if (r) {
                if (kind === 'processed') void BookingNotifications.refundCompleted(r.serviceRequestId, r.amountRupees, r.reference);
                else void BookingNotifications.refundFailed(r.serviceRequestId, r.amountRupees);
            }
            return { success: true, message: `Refund ${kind} recorded` };
        }

        // Acknowledged with 200 so Razorpay does not retry, but logged so it is
        // visible which events are actually arriving. Note `qr_code.created`
        // fires when the QR is generated, NOT when it is paid — the event that
        // completes a booking is `qr_code.credited`.
        logger.info(`[WEBHOOK] Ignoring unhandled event type: ${event}`);
        return { success: false, message: `Unhandled event type: ${event}` };
    }

    /**
     * Check if final payment is verified
     * Called before allowing COMPLETED transition
     */
    static async isFinalPaymentVerified(serviceRequestId: number): Promise<boolean> {
        // Use Drizzle ORM with correct column names (status, eventType)
        const results = await db.select({ id: paymentTransactions.id })
            .from(paymentTransactions)
            .where(
                and(
                    eq(paymentTransactions.serviceRequestId, serviceRequestId),
                    eq(paymentTransactions.eventType, 'payment_captured'),
                    eq(paymentTransactions.status, 'captured')
                )
            )
            .limit(1);

        return results.length > 0;
    }

    /**
     * Generate invoice on COMPLETED
     * Saves to invoices table using the ACTUAL Drizzle schema columns:
     * invoice_id, service_request_id, user_id, provider_id, base_amount, cgst, sgst, discount, total_amount
     */
    static async generateInvoice(
        serviceRequestId: number,
        customerId: number,
        providerId: number
    ): Promise<{ invoiceId: string }> {
        // Get booking data from service_requests — prefer pricing_snapshot for accuracy
        const srResult = await db.execute(sql`
            SELECT total_amount, commission_amount, booking_fee, pricing_snapshot
            FROM service_requests
            WHERE id = ${serviceRequestId}
        `) as any;
        const srRows2 = Array.isArray(srResult) ? srResult : (srResult?.rows || []);
        const sr = srRows2?.[0];

        if (!sr || !sr.total_amount) {
            throw new Error("Service billing not completed — totalAmount is missing");
        }

        // Idempotency: completion can be reached from more than one path (customer
        // payment verify, the qr_code.credited webhook, the partner-app poll, cash
        // collection, admin reconcile). Without this guard a booking settled by two
        // of them at once would produce duplicate invoices for the same job.
        const [existing] = await db.select({ invoiceId: invoices.invoiceId })
            .from(invoices)
            .where(eq(invoices.serviceRequestId, serviceRequestId))
            .limit(1);

        if (existing) {
            logger.info(`[INVOICE] Reusing existing invoice ${existing.invoiceId} for SR ${serviceRequestId}`);
            return { invoiceId: existing.invoiceId };
        }

        const snapshot = sr.pricing_snapshot;
        let baseAmount: number;
        let cgst: number;
        let sgst: number;
        let totalAmount: number;
        let bookingFee: number;

        const defaultFee = await configService.get<number>("BUSINESS_CONFIG.BASE_SERVICE_FEE", 99);

        if (snapshot && snapshot.snapshotVersion && snapshot.grossTotal) {
            // Use exact values from the frozen billing snapshot (no reverse-engineering)
            baseAmount = snapshot.taxableAmount || snapshot.subtotal || 0;
            cgst = snapshot.cgst || 0;
            sgst = snapshot.sgst || 0;
            totalAmount = snapshot.grossTotal;
            // v2 parts are taxed on top of the service price. Fold them into
            // the invoice's taxable base and tax so base + CGST + SGST = total,
            // and the PDF prints a line per part rather than an "other charge".
            if (snapshot.partsGst != null) {
                baseAmount = Math.round((baseAmount + Number(snapshot.partsTaxable || 0)) * 100) / 100;
                cgst = Math.round((cgst + Number(snapshot.partsCgst || 0)) * 100) / 100;
                sgst = Math.round((sgst + Number(snapshot.partsSgst || 0)) * 100) / 100;
            }
            bookingFee = (snapshot.bookingFeeCredit !== undefined && snapshot.bookingFeeCredit !== null)
                ? snapshot.bookingFeeCredit
                : ((snapshot.bookingFee !== undefined && snapshot.bookingFee !== null) ? snapshot.bookingFee : defaultFee);
        } else {
            // Legacy fallback: reverse-engineer from totalAmount (less precise)
            totalAmount = parseInt(sr.total_amount);
            bookingFee = (sr.booking_fee !== undefined && sr.booking_fee !== null) ? parseInt(sr.booking_fee) : defaultFee;
            const taxableAmountCalc = Math.round(totalAmount / 1.18);
            const totalGst = totalAmount - taxableAmountCalc;
            baseAmount = taxableAmountCalc;
            cgst = Math.round(totalGst / 2);
            sgst = totalGst - cgst;
        }

        const { storage } = await import('../storage');
        const invoice = await storage.createInvoice({
            serviceRequestId,
            userId: customerId,
            providerId,
            baseAmount: baseAmount.toString(),
            cgst: cgst.toString(),
            sgst: sgst.toString(),
            discount: bookingFee.toString(),
            totalAmount: totalAmount.toString()
        });

        const invoiceId = invoice.invoiceId;

        return { invoiceId };
    }

    /**
     * PHASE 5: Refund booking charge (₹99) on cancellation from CREATED state
     * AI_CONTEXT §5.G: Only from CREATED state
     */
    /**
     * Refund a customer for a booking — booking fee, final payment, or both.
     *
     * Dispute resolution previously called refundBookingCharge(), which can only
     * ever reverse the ₹99 fee and ignores any admin-entered amount. A dispute
     * over a ₹5,000 job therefore could not be settled in the customer's favour.
     *
     * @param amountRupees Optional partial amount. Omit for a full refund of
     *   everything the customer has paid on this booking.
     */
    /**
     * Refund part or all of one payment at the gateway that took it. A Cashfree
     * payment (stored as cfpay_...) is refunded by its order at Cashfree, with a
     * refund id we make; anything else is a Razorpay payment.
     */
    private static async gatewayRefund(serviceRequestId: number, paymentId: string, orderId: string | null, amountPaise: number, reason: string): Promise<{ id: string }> {
        return this.refundAtGateway(paymentId, orderId, amountPaise, reason, `sr${serviceRequestId}`, { service_request_id: serviceRequestId.toString() });
    }

    /**
     * Refund at whichever gateway took the payment; for any flow. A Cashfree
     * payment (cfpay_...) is refunded by its order; when the caller does not
     * know the order it is looked up from the capture row.
     */
    static async refundAtGateway(paymentId: string, orderId: string | null, amountPaise: number, reason: string, tag: string, notes: Record<string, string> = {}): Promise<{ id: string }> {
        const { CashfreePg } = await import('./cashfree-pg.service');
        if (CashfreePg.isCfPayment(paymentId)) {
            if (!orderId) {
                const [cap] = await db.select({ o: paymentTransactions.razorpayOrderId }).from(paymentTransactions)
                    .where(and(eq(paymentTransactions.razorpayPaymentId, paymentId), isNotNull(paymentTransactions.razorpayOrderId))).limit(1);
                orderId = cap?.o ?? null;
            }
            if (!orderId) throw new Error(`Cashfree payment ${paymentId} has no order on record; refund it from the Cashfree dashboard.`);
            const refundId = CashfreePg.newRefundId(tag);
            await CashfreePg.refund(orderId, refundId, amountPaise, reason);
            return { id: refundId };
        }
        const razorpay = await this.getRazorpayInstance();
        const r: any = await razorpay.payments.refund(paymentId, { amount: amountPaise, notes: { ...notes, reason } } as any);
        return { id: r.id };
    }

    static async refundBookingPayments(
        serviceRequestId: number,
        amountRupees?: number,
        reason = 'Dispute resolved in customer favour',
    ): Promise<{ refunds: Array<{ refundId: string; amountRupees: number }>; totalRefunded: number }> {
        // Every captured payment on this booking, newest first. The final service
        // payment is refunded before the booking fee so a partial refund comes out
        // of the larger amount first.
        const captured = await db.select({
            id: paymentTransactions.id,
            razorpayPaymentId: paymentTransactions.razorpayPaymentId,
            razorpayOrderId: paymentTransactions.razorpayOrderId,
            amount: paymentTransactions.amount,
        })
            .from(paymentTransactions)
            .where(and(
                eq(paymentTransactions.serviceRequestId, serviceRequestId),
                eq(paymentTransactions.status, 'captured'),
            ))
            .orderBy(desc(paymentTransactions.amount));

        // One entry per Razorpay payment. Repeated webhook deliveries used to
        // write the same capture more than once (rows from before that fix are
        // still in the table); counted twice, the payment was refunded once and
        // then failed, and the amount check allowed twice what was collected.
        const byPayment = new Map<string, (typeof captured)[number]>();
        for (const c of captured) {
            if (!c.razorpayPaymentId || !(c.amount > 0)) continue;
            const prev = byPayment.get(c.razorpayPaymentId);
            if (!prev || c.amount > prev.amount) byPayment.set(c.razorpayPaymentId, c);
        }
        const refundable = Array.from(byPayment.values()).sort((a, b) => b.amount - a.amount);
        if (refundable.length === 0) {
            throw new Error(
                `No captured payments found for service request ${serviceRequestId} — nothing to refund.`,
            );
        }

        // Never refund more than was actually collected.
        const totalCapturedPaise = refundable.reduce((sum, c) => sum + c.amount, 0);
        let remainingPaise = amountRupees != null
            ? Math.round(amountRupees * 100)
            : totalCapturedPaise;

        if (remainingPaise <= 0) {
            throw new Error('Refund amount must be greater than zero.');
        }
        if (remainingPaise > totalCapturedPaise) {
            throw new Error(
                `Refund of ₹${remainingPaise / 100} exceeds the ₹${totalCapturedPaise / 100} captured on this booking.`,
            );
        }

        const results: Array<{ refundId: string; amountRupees: number }> = [];

        for (const payment of refundable) {
            if (remainingPaise <= 0) break;

            // Split across payments when a partial refund spans more than one.
            const slicePaise = Math.min(remainingPaise, payment.amount);

            const refund = await this.gatewayRefund(serviceRequestId, payment.razorpayPaymentId!, payment.razorpayOrderId, slicePaise, reason);

            await PaymentTrackingService.recordPaymentEvent({
                serviceRequestId,
                razorpayOrderId: payment.razorpayOrderId || undefined,
                razorpayPaymentId: payment.razorpayPaymentId!,
                amount: slicePaise,
                currency: 'INR',
                eventType: 'refund_initiated',
                status: 'refunded',
                metadata: { refundId: refund.id, reason, partial: slicePaise < payment.amount },
            });

            // Only mark the source row refunded when the whole of it was returned.
            if (slicePaise === payment.amount) {
                await db.update(paymentTransactions)
                    .set({ status: 'refunded', updatedAt: new Date() })
                    .where(eq(paymentTransactions.id, payment.id));
            }

            results.push({ refundId: refund.id, amountRupees: slicePaise / 100 });
            remainingPaise -= slicePaise;
        }

        const totalRefunded = results.reduce((s, r) => s + r.amountRupees, 0);
        logger.info(`[REFUND] SR ${serviceRequestId}: ₹${totalRefunded} refunded across ${results.length} payment(s)`);
        return { refunds: results, totalRefunded };
    }

    /** What the customer paid online for this booking so far (advance, or the whole price if prepaid), in paise. */
    static async capturedBookingChargePaise(serviceRequestId: number): Promise<number> {
        // Same two rows refundBookingCharge joins: the tagged order, then its capture.
        const [order] = await db.select({ razorpayOrderId: paymentTransactions.razorpayOrderId, amount: paymentTransactions.amount })
            .from(paymentTransactions)
            .where(and(
                eq(paymentTransactions.serviceRequestId, serviceRequestId),
                sql`${paymentTransactions.metadata}->>'paymentType' = 'booking_charge'`,
            ))
            .orderBy(desc(paymentTransactions.createdAt)).limit(1);
        if (!order?.razorpayOrderId) return 0;
        const [cap] = await db.select({ amount: paymentTransactions.amount }).from(paymentTransactions)
            .where(and(eq(paymentTransactions.razorpayOrderId, order.razorpayOrderId), eq(paymentTransactions.status, 'captured')))
            .orderBy(desc(paymentTransactions.createdAt)).limit(1);
        if (!cap) return 0;
        return cap.amount > 0 ? cap.amount : order.amount;
    }

    static async refundBookingCharge(
        serviceRequestId: number,
        /** Part of the captured amount (staff keeping a visit charge); the whole of it when omitted. */
        opts: { amountPaise?: number; reason?: string } = {},
    ): Promise<{ refundId: string; amountRupees: number; alreadyRefunded?: boolean }> {
        // The captured row and the booking-charge tag live on DIFFERENT rows:
        //   order_created    -> has serviceRequestId + metadata.paymentType, status 'pending'
        //   payment_captured -> has razorpayPaymentId + status 'captured', but historically
        //                       no serviceRequestId and no paymentType tag
        // The previous query required all three on ONE row, so it matched nothing
        // and every cancellation silently skipped the refund. Join the two rows
        // through razorpayOrderId instead.
        const [order] = await db.select({
            razorpayOrderId: paymentTransactions.razorpayOrderId,
            amount: paymentTransactions.amount,
        })
            .from(paymentTransactions)
            .where(and(
                eq(paymentTransactions.serviceRequestId, serviceRequestId),
                sql`${paymentTransactions.metadata}->>'paymentType' = 'booking_charge'`,
            ))
            .orderBy(desc(paymentTransactions.createdAt))
            .limit(1);

        if (!order?.razorpayOrderId) {
            throw new Error(
                `No booking-fee order found for service request ${serviceRequestId}. Nothing to refund.`,
            );
        }

        // Already refunded? Do not issue a second refund.
        const [existingRefund] = await db.select({ id: paymentTransactions.id })
            .from(paymentTransactions)
            .where(and(
                eq(paymentTransactions.razorpayOrderId, order.razorpayOrderId),
                eq(paymentTransactions.eventType, 'refund_initiated'),
            ))
            .limit(1);

        if (existingRefund) {
            logger.info(`[REFUND] Booking fee for SR ${serviceRequestId} was already refunded`);
            return { refundId: 'already-refunded', amountRupees: 0, alreadyRefunded: true };
        }

        const [captured] = await db.select({
            id: paymentTransactions.id,
            razorpayPaymentId: paymentTransactions.razorpayPaymentId,
            amount: paymentTransactions.amount,
        })
            .from(paymentTransactions)
            .where(and(
                eq(paymentTransactions.razorpayOrderId, order.razorpayOrderId),
                eq(paymentTransactions.status, 'captured'),
            ))
            .orderBy(desc(paymentTransactions.createdAt))
            .limit(1);

        if (!captured?.razorpayPaymentId) {
            throw new Error(
                `Booking fee for service request ${serviceRequestId} was never captured — nothing to refund.`,
            );
        }

        // payment_transactions.amount is already in PAISE. The previous code
        // multiplied it by 100 again, which would have requested a 100x refund
        // (a ₹99 fee becoming ₹9,900) the moment the lookup started matching.
        // Prefer the captured amount; fall back to the order amount when the
        // capture row was written with a placeholder of 0.
        const capturedPaise = captured.amount > 0 ? captured.amount : order.amount;
        if (opts.amountPaise != null && (!(opts.amountPaise > 0) || opts.amountPaise > capturedPaise)) {
            throw new Error(`A refund must be between ₹0.01 and the ₹${capturedPaise / 100} the customer paid.`);
        }
        const amountPaise = opts.amountPaise ?? capturedPaise;

        if (!amountPaise || amountPaise <= 0) {
            throw new Error(
                `Cannot determine refund amount for service request ${serviceRequestId}.`,
            );
        }

        try {
            const refund = await this.gatewayRefund(serviceRequestId, captured.razorpayPaymentId, order.razorpayOrderId, amountPaise,
                opts.reason ?? 'Customer cancelled from CREATED state');

            await db.update(paymentTransactions)
                .set({ status: 'refunded', updatedAt: new Date() })
                .where(eq(paymentTransactions.id, captured.id));

            await PaymentTrackingService.recordPaymentEvent({
                serviceRequestId,
                razorpayOrderId: order.razorpayOrderId,
                razorpayPaymentId: captured.razorpayPaymentId,
                amount: amountPaise,
                currency: 'INR',
                eventType: 'refund_initiated',
                status: 'refunded',
                metadata: { refundId: refund.id, reason: opts.reason ?? 'cancellation', partial: amountPaise < capturedPaise },
            });

            logger.info(
                `[REFUND] SR ${serviceRequestId}: ₹${amountPaise / 100} refunded (${refund.id})`,
            );
            return { refundId: refund.id, amountRupees: amountPaise / 100 };
        } catch (err: any) {
            logger.error(`[REFUND] Razorpay refund failed for SR ${serviceRequestId}: ${err.message}`);
            throw err;
        }
    }
}
