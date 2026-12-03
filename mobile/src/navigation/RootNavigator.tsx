/**
 * PHASE 3: Root Navigator — Auth gate → Verification gate → Role-based navigation
 *
 * 3-branch routing:
 * 1. NOT authenticated → AuthStack (login/signup)
 * 2. Authenticated + role='serviceman' + NOT verified → EmployeePendingScreen
 * 3. Authenticated + role='serviceman' + verified → PartnerStack (full employee app)
 * 4. Authenticated + role='user' → CustomerStack (customer app)
 *
 * Includes: ErrorBoundary, deep linking, push notification initialization
 */

import React, { useEffect, useRef, useState } from 'react';
import { NavigationContainer, NavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { View, StyleSheet } from 'react-native';
import { useAuthStore } from '../stores/auth.store';
import { AuthStack } from './AuthStack';
import { CustomerStack } from './CustomerStack';
import { PartnerStack } from './PartnerStack';
import { BusinessPartnerStack } from './BusinessPartnerStack';
import { OnboardingStack } from './OnboardingStack';
import { EmployeePendingScreen } from '../screens/partner/EmployeePendingScreen';
import { linkingConfig } from './linking';
import { ErrorBoundary } from '../components/ErrorBoundary';
import {
    NotificationService,
    addNotificationReceivedListener,
    addNotificationResponseListener,
} from '../services/notifications';
import * as SecureStore from 'expo-secure-store';
import { onNewsLink, takePendingNewsLink } from '../services/newsLinks';
import { colors } from '../theme/colors';
import { BrandSplash, splashTimeLeft } from '../components/BrandSplash';

const RootStack = createNativeStackNavigator();

/** Identifier of the notification response already replayed on a cold start. */
const LAST_NOTIFICATION_KEY = 'uf_last_notification_response';

/**
 * A key that is stable for one notification response and never empty.
 *
 * request.identifier alone is not enough: FCM data-only messages can arrive
 * with it blank, and the old guard treated a blank id as "not seen before" on
 * every launch. Falling back to the delivery time plus the payload gives
 * something that still matches the same response across restarts.
 */
function notificationKey(response: any): string {
    const request = response?.notification?.request;
    const parts = [
        request?.identifier,
        response?.actionIdentifier,
        response?.notification?.date,
        JSON.stringify(request?.content?.data ?? {}),
        request?.content?.title,
    ].filter(Boolean);
    // SecureStore values are size-limited; the head is plenty to disambiguate.
    return parts.join('|').slice(0, 180) || 'unknown';
}

/** The splash stays until the session is restored and the name has had a moment on screen. */
function useSplashDone(ready: boolean) {
    const [timeUp, setTimeUp] = useState(() => splashTimeLeft() === 0);
    useEffect(() => {
        if (timeUp) return;
        const t = setTimeout(() => setTimeUp(true), splashTimeLeft());
        return () => clearTimeout(t);
    }, [timeUp]);
    return ready && timeUp;
}

/**
 * Determines which screen/stack to show based on auth + verification state.
 * This is the single source of truth for navigation branching.
 */
function getNavigationBranch(
    user: any,
): 'auth' | 'onboarding' | 'customer' | 'employee_verified' | 'employee_pending' | 'business_partner' {
    if (!user) return 'auth';

    // A business partner (a shop, an ISP) is provisioned by an admin and has no
    // onboarding of its own — the server reports it complete. Checked before
    // the onboarding gate so a stale flag can never trap it in the customer flow.
    if (user.role === 'business_partner') return 'business_partner';

    // Mandatory setup outranks every other branch: a signup that has not supplied
    // profile details, a location (and skills, for technicians) cannot use the
    // app. Derived from stored data, so an interrupted signup resumes here.
    if (user.onboardingCompleted === false) return 'onboarding';

    if (user.role === 'serviceman') {
        // PHASE 3: Verification gate — only 'verified' employees get full access
        if (user.documentVerificationStatus === 'verified') {
            return 'employee_verified';
        }
        return 'employee_pending';
    }

    return 'customer';
}

/** The signed-in apps, by branch — where screens every reader has (newspapers) live. */
const STACK_OF: Partial<Record<ReturnType<typeof getNavigationBranch>, string>> = {
    customer: 'CustomerMain', employee_verified: 'EmployeeMain', business_partner: 'BusinessPartnerMain',
};

export function RootNavigator() {
    const { isAuthenticated, isLoading, hydrate, recordActivity, user } = useAuthStore();
    const navigationRef = useRef<NavigationContainerRef<any>>(null);
    const splashDone = useSplashDone(!isLoading);

    useEffect(() => {
        hydrate();
    }, []);

    // Record activity every time the app mounts with a valid session
    useEffect(() => {
        if (isAuthenticated) {
            recordActivity();
        }
    }, [isAuthenticated]);

    // Register this device for push once the user is authenticated. Re-running on
    // every login matters: the token is stored against a user id, so a device
    // shared between a customer and an expert must re-register per session.
    useEffect(() => {
        if (isAuthenticated) {
            NotificationService.initialize();
        }
    }, [isAuthenticated]);

    /**
     * Open the screen a notification points at.
     *
     * `navigate(screenName)` from the root only searches the CURRENT navigator —
     * it cannot descend into a child stack, so navigating straight to
     * 'RequestDetail' silently did nothing. The route carries the owning stack so
     * we can address the nested screen explicitly.
     */
    const openNotification = (notification: any, opts: { skipGeneric?: boolean } = {}) => {
        const route = NotificationService.getNavigationRoute(notification);
        if (!route || !navigationRef.current) return;

        // A cold start is not proof the user tapped anything — the last response
        // persists forever, so a generic marketing push would send them to the
        // notifications screen every single launch. Only a real tap (the response
        // listener) follows the catch-all destination.
        if (opts.skipGeneric && route.generic) return;

        // The target stack only exists when the signed-in user's role matches it.
        // Ignoring a mismatch beats crashing on an unknown route name.
        const activeStack = getNavigationBranch(useAuthStore.getState().user);
        if (route.anyStack) {
            const stack = STACK_OF[activeStack];
            if (stack && navigationRef.current) (navigationRef.current as any).navigate(stack, { screen: route.screen, params: route.params });
            return;
        }
        const stackIsMounted =
            (route.stack === 'CustomerMain' && activeStack === 'customer') ||
            (route.stack === 'EmployeeMain' && activeStack === 'employee_verified') ||
            (route.stack === 'BusinessPartnerMain' && activeStack === 'business_partner');

        if (!stackIsMounted) {
            if (__DEV__) {
                console.log(
                    `[Notification] Ignoring deep link to ${route.stack} — current branch is ${activeStack}`
                );
            }
            return;
        }

        // Cast: NavigationContainerRef<any> narrows navigate()'s params to
        // `never`, which cannot express a nested { screen, params } target.
        (navigationRef.current as any).navigate(route.stack, {
            screen: route.screen,
            params: route.params,
        });
    };

    // Foreground arrivals + taps (background and quit-state).
    useEffect(() => {
        const receivedSub = addNotificationReceivedListener((notification) => {
            if (__DEV__) {
                console.log('[Notification] Received in foreground:', notification.request.content.title);
            }
        });

        const responseSub = addNotificationResponseListener((response) => {
            openNotification(response.notification);
        });

        return () => {
            receivedSub.remove();
            responseSub.remove();
        };
    }, []);

    /**
     * Cold start: the app was launched by tapping a notification. The response
     * listener above does not fire for that case, so replay the last response
     * once navigation is ready and the correct stack has mounted.
     *
     * getLastNotificationResponseAsync() is PERSISTENT — it keeps returning the
     * same response on every subsequent launch, not just the one that opened the
     * app. Without the guard below, every cold start (including one Android
     * triggers by killing the app in the background) re-navigated to whatever
     * screen was last tapped days ago, with an id that may no longer exist. So
     * each response is replayed at most once, keyed on its identifier.
     */
    useEffect(() => {
        if (!isAuthenticated) return;

        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        (async () => {
            const response = await NotificationService.getLastNotificationResponse();
            if (cancelled || !response) return;

            // Keyed on more than request.identifier, which FCM data-only
            // messages can deliver as an empty string. When that happened the
            // guard below was skipped, nothing was ever recorded, and the same
            // response replayed on every launch.
            const id = notificationKey(response);
            const alreadyHandled = await SecureStore.getItemAsync(LAST_NOTIFICATION_KEY);
            if (cancelled || alreadyHandled === id) return;

            // Recorded BEFORE navigating: if the target screen throws, we must
            // not replay the same crash on the next launch.
            await SecureStore.setItemAsync(LAST_NOTIFICATION_KEY, id).catch(() => { });

            // Defer a tick so the navigator has finished mounting the branch.
            timer = setTimeout(() => openNotification(response.notification, { skipGeneric: true }), 400);
        })().catch(() => {
            // A replay failure must never stop the app from starting.
        });

        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
    }, [isAuthenticated, user?.role]);

    /**
     * A newspaper link (WhatsApp, a QR code) that arrived before sign-in, or
     * while the app was open: open it once a signed-in app is showing.
     */
    const branchNow = isAuthenticated ? getNavigationBranch(user) : 'auth';
    useEffect(() => {
        const stack = STACK_OF[branchNow];
        if (!stack) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const go = () => {
            const link = takePendingNewsLink();
            if (!link) return;
            timer = setTimeout(() => {
                (navigationRef.current as any)?.navigate(stack, { screen: 'NewsLink', params: link.kind === 'edition' ? { token: link.token } : { code: link.code } });
            }, 450);
        };
        go();
        const off = onNewsLink(go);
        return () => { off(); if (timer) clearTimeout(timer); };
    }, [branchNow]);

    if (!splashDone) {
        return <BrandSplash />;
    }

    const branch = isAuthenticated ? getNavigationBranch(user) : 'auth';

    return (
        <ErrorBoundary>
            <NavigationContainer ref={navigationRef} linking={linkingConfig}>
                <RootStack.Navigator screenOptions={{ headerShown: false }}>
                    {branch === 'auth' && (
                        <RootStack.Screen name="Auth" component={AuthStack} />
                    )}
                    {branch === 'onboarding' && (
                        <RootStack.Screen name="Onboarding" component={OnboardingStack} />
                    )}
                    {branch === 'employee_verified' && (
                        <RootStack.Screen name="EmployeeMain" component={PartnerStack} />
                    )}
                    {branch === 'employee_pending' && (
                        <RootStack.Screen name="EmployeePending" component={EmployeePendingScreen} />
                    )}
                    {branch === 'customer' && (
                        <RootStack.Screen name="CustomerMain" component={CustomerStack} />
                    )}
                    {branch === 'business_partner' && (
                        <RootStack.Screen name="BusinessPartnerMain" component={BusinessPartnerStack} />
                    )}
                </RootStack.Navigator>
                {/* Alerts are rendered by <PremiumAlertProvider /> in App.tsx,
                    which also intercepts every Alert.alert call app-wide. */}
            </NavigationContainer>
        </ErrorBoundary>
    );
}

const styles = StyleSheet.create({
    loading: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: colors.background,
    },
});
