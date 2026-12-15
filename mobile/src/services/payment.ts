/**
 * One checkout for every payment in the app, whichever gateway the server chose.
 *
 * The server picks Cashfree only for an app that says it can (the
 * X-Pay-Providers header, sent by api/client.ts when the Cashfree native module
 * is in this build) and only for flows switched on there. Its answer then
 * carries `cashfree: { orderId, paymentSessionId, environment }`; otherwise the
 * Razorpay fields as before.
 *
 * payWithGateway() opens the right checkout and resolves to the body the
 * screen's verify call sends: { cf_order_id } for Cashfree (the server asks
 * Cashfree; nothing from the app is trusted), or Razorpay's three signed
 * values. A cancel rejects with code 2 for both, as Razorpay always has.
 */
import { NativeModules } from 'react-native';
import { openRazorpayCheckout, handleRazorpayError, type RazorpayOrderInfo } from './razorpay';

export interface CashfreeCheckout {
    orderId: string;
    paymentSessionId: string;
    environment: 'SANDBOX' | 'PRODUCTION';
}

export type VerifyBody =
    | { cf_order_id: string }
    | { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string };

/** Is the Cashfree SDK in this build? (A JS-only update on an older build would not have it.) */
export const cashfreeAvailable = (): boolean => !!NativeModules.CashfreePgApi;

let busy = false;

function openCashfree(cf: CashfreeCheckout): Promise<VerifyBody> {
    // Loaded only when used, so a build without the module never touches it.
    const { CFPaymentGatewayService } = require('react-native-cashfree-pg-sdk');
    const { CFSession, CFEnvironment } = require('cashfree-pg-api-contract');
    if (busy) return Promise.reject(Object.assign(new Error('A payment is already open.'), { code: 'busy' }));
    busy = true;
    return new Promise<VerifyBody>((resolve, reject) => {
        const finish = () => { busy = false; try { CFPaymentGatewayService.removeCallback(); } catch { /* already removed */ } };
        CFPaymentGatewayService.setCallback({
            onVerify(orderID: string) {
                finish();
                resolve({ cf_order_id: orderID || cf.orderId });
            },
            onError(error: any, orderID: string) {
                finish();
                const code = typeof error?.getCode === 'function' ? error.getCode() : error?.code;
                const message = typeof error?.getMessage === 'function' ? error.getMessage() : error?.message;
                // Cashfree's "back pressed / closed" → Razorpay's cancel code, so screens stay as they are.
                const cancelled = code === 'action_cancelled' || /cancel/i.test(String(message ?? ''));
                reject(Object.assign(new Error(message || 'Payment failed.'), {
                    code: cancelled ? 2 : code ?? 'payment_failed',
                    description: cancelled ? 'Payment cancelled.' : (message || 'Payment failed.'),
                    cfOrderId: orderID || cf.orderId,
                }));
            },
        });
        try {
            const env = cf.environment === 'PRODUCTION' ? CFEnvironment.PRODUCTION : CFEnvironment.SANDBOX;
            CFPaymentGatewayService.doWebPayment(new CFSession(cf.paymentSessionId, cf.orderId, env));
        } catch (e: any) {
            finish();
            reject(Object.assign(new Error(e?.message || 'Could not open the payment.'), { code: 'sdk_error', description: e?.message || 'Could not open the payment.' }));
        }
    });
}

/**
 * Open the checkout the server asked for.
 * @param cashfree the server's `cashfree` block, if it chose Cashfree
 * @param razorpay what Razorpay needs otherwise (unchanged from before)
 */
export async function payWithGateway(cashfree: CashfreeCheckout | null | undefined, razorpay: RazorpayOrderInfo): Promise<VerifyBody> {
    if (cashfree?.paymentSessionId) return openCashfree(cashfree);
    const r = await openRazorpayCheckout(razorpay);
    return { razorpay_order_id: r.razorpay_order_id, razorpay_payment_id: r.razorpay_payment_id, razorpay_signature: r.razorpay_signature };
}

/**
 * Confirm with the server, allowing for a payment Cashfree has not finished
 * marking paid (UPI can take a few seconds): the server answers 409 PENDING,
 * and this asks again a few times before giving up. The webhook still settles
 * it later if this runs out.
 */
export async function confirmPayment<T>(verify: () => Promise<T>, tries = 5): Promise<T> {
    for (let i = 0; ; i++) {
        try {
            return await verify();
        } catch (e: any) {
            const pending = e?.response?.status === 409 && e?.response?.data?.code === 'PENDING';
            if (!pending || i >= tries - 1) throw e;
            await new Promise(r => setTimeout(r, 3000));
        }
    }
}

/** Alert for a real failure, silent for a cancel; returns the message. Works for both gateways. */
export const handlePaymentError = handleRazorpayError;
