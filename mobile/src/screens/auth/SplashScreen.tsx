/**
 * First screen for signed-out users: the same splash the app opened with
 * (BrandSplash, already in place), then on to sign-in.
 *
 * The splash is timed from app start, so a reader who has been looking at it
 * while the session was checked is not made to wait again.
 */

import React, { useEffect, useRef } from 'react';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { AuthStackParamList } from '../../types/navigation.types';
import { useAuthStore } from '../../stores/auth.store';
import { BrandSplash, splashTimeLeft } from '../../components/BrandSplash';

type Props = {
    navigation: NativeStackNavigationProp<AuthStackParamList, 'Splash'>;
};

export function SplashScreen({ navigation }: Props) {
    const hasNavigated = useRef(false);
    const authLoading = useAuthStore((s) => s.isLoading);
    const isAuthenticated = useAuthStore((s) => s.isAuthenticated);

    useEffect(() => {
        if (hasNavigated.current || authLoading) return;
        const timer = setTimeout(() => {
            if (hasNavigated.current) return;
            hasNavigated.current = true;
            // Signed in: RootNavigator switches stacks by itself.
            // Signed out: the signup / sign-in fork.
            if (!isAuthenticated) navigation.replace('AuthLanding');
        }, splashTimeLeft());
        return () => clearTimeout(timer);
    }, [authLoading, isAuthenticated, navigation]);

    return <BrandSplash />;
}
