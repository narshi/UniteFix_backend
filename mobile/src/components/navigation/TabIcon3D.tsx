/**
 * Bottom-tab icons with depth.
 *
 *   Active    a raised, glossy bubble in the tab's own colour: a diagonal
 *             gradient, a soft highlight across the top, a coloured shadow
 *             underneath, a white icon. It springs up a little when chosen.
 *   Inactive  the icon in the tab's colour, no bubble — so the bar reads as
 *             colourful at rest without shouting.
 *
 * Drawn with react-native-svg (already in the app); the spring uses React
 * Native's Animated on the native driver.
 */

import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, View, Platform } from 'react-native';
import Svg, { Defs, LinearGradient, Stop, Rect, Ellipse } from 'react-native-svg';

export type TabAccent = { light: string; dark: string };

/** Each tab's colour: the gradient runs light (top-left) to dark (bottom-right). */
export const TAB_ACCENTS = {
    indigo: { light: '#818CF8', dark: '#4F46E5' },
    rose: { light: '#FB7185', dark: '#E11D48' },
    sky: { light: '#38BDF8', dark: '#0284C7' },
    amber: { light: '#FBBF24', dark: '#EA580C' },
    emerald: { light: '#34D399', dark: '#059669' },
    violet: { light: '#C084FC', dark: '#7C3AED' },
} satisfies Record<string, TabAccent>;

const SIZE = 40;
const RADIUS = 14;

export function TabIcon3D({ icon: Icon, focused, accent, id }: { icon: any; focused: boolean; accent: TabAccent; id: string }) {
    const t = useRef(new Animated.Value(focused ? 1 : 0)).current;
    useEffect(() => {
        Animated.spring(t, { toValue: focused ? 1 : 0, useNativeDriver: true, friction: 6, tension: 140 }).start();
    }, [focused, t]);
    const scale = t.interpolate({ inputRange: [0, 1], outputRange: [0.86, 1] });
    const lift = t.interpolate({ inputRange: [0, 1], outputRange: [2, -3] });

    return (
        <View style={s.slot}>
            <Animated.View style={[s.bubbleWrap, { opacity: t, transform: [{ translateY: lift }, { scale }], shadowColor: accent.dark, backgroundColor: accent.dark }]}>
                <Svg width={SIZE} height={SIZE} style={StyleSheet.absoluteFill}>
                    <Defs>
                        <LinearGradient id={`tab-${id}`} x1="0" y1="0" x2="1" y2="1">
                            <Stop offset="0" stopColor={accent.light} />
                            <Stop offset="1" stopColor={accent.dark} />
                        </LinearGradient>
                    </Defs>
                    <Rect x={0} y={0} width={SIZE} height={SIZE} rx={RADIUS} ry={RADIUS} fill={`url(#tab-${id})`} />
                    {/* gloss: light catching the top edge */}
                    <Ellipse cx={SIZE / 2} cy={SIZE * 0.26} rx={SIZE * 0.36} ry={SIZE * 0.17} fill="#FFFFFF" opacity={0.28} />
                </Svg>
            </Animated.View>
            <Animated.View style={[s.iconBox, { transform: [{ translateY: lift }] }]} pointerEvents="none">
                <Icon size={21} color={focused ? '#FFFFFF' : accent.dark} strokeWidth={focused ? 2.4 : 2} />
            </Animated.View>
        </View>
    );
}

const s = StyleSheet.create({
    slot: { width: SIZE, height: SIZE, alignItems: 'center', justifyContent: 'center' },
    bubbleWrap: {
        position: 'absolute', width: SIZE, height: SIZE, borderRadius: RADIUS,
        // the coloured shadow that lifts the bubble off the bar
        shadowOffset: { width: 0, height: 5 }, shadowOpacity: 0.35, shadowRadius: 7,
        elevation: Platform.OS === 'android' ? 6 : 0,
    },
    iconBox: { width: SIZE, height: SIZE, alignItems: 'center', justifyContent: 'center' },
});
