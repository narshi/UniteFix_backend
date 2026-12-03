/**
 * The one splash screen ("Midnight Glow").
 *
 * Android's launch screen (res/drawable-*\/splashscreen_logo.png on
 * #0A1628) shows the icon tile alone in the middle of the screen. This screen
 * draws the same tile at the same size and place, then hides the launch
 * screen underneath it — so nothing swaps. The blue glow, the name and the
 * progress bar fade in around the tile while the app gets ready.
 *
 * Shown while the session is restored (RootNavigator) and as the first
 * screen for signed-out users (AuthStack); once it has played it is drawn
 * already in place, so moving between the two does not replay it.
 */

import React, { useEffect, useRef } from 'react';
import { View, Text, StyleSheet, Animated, Easing, Image, useWindowDimensions } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as LaunchScreen from 'expo-splash-screen';
import Svg, { Defs, RadialGradient, Stop, Rect, Circle } from 'react-native-svg';

export const SPLASH_BG = '#0A1628';
const TILE = 132;          // dp — the same as the launch logo (scripts: 132 of 288)
const GLOW = 260;
const MIN_MS = 1200;       // long enough to read the name, short enough not to wait
const startedAt = Date.now();
let played = false;

// Keep Android's launch screen up until this screen has drawn over it.
LaunchScreen.preventAutoHideAsync().catch(() => { /* already hidden */ });
// Never leave it up if the app fails before this screen draws.
setTimeout(() => { LaunchScreen.hideAsync().catch(() => { /* already hidden */ }); }, 8000);

/** Milliseconds left before the splash may give way (counted from app start). */
export const splashTimeLeft = () => Math.max(0, MIN_MS - (Date.now() - startedAt));

export function BrandSplash() {
    const { width, height } = useWindowDimensions();
    const shown = useRef(new Animated.Value(played ? 1 : 0)).current;
    const slide = useRef(new Animated.Value(played ? 0 : 10)).current;
    const run = useRef(new Animated.Value(0)).current;

    useEffect(() => {
        if (!played) {
            Animated.parallel([
                Animated.timing(shown, { toValue: 1, duration: 520, delay: 80, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
                Animated.timing(slide, { toValue: 0, duration: 520, delay: 80, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
            ]).start();
            played = true;
        }
        const loop = Animated.loop(Animated.timing(run, { toValue: 1, duration: 1100, easing: Easing.inOut(Easing.quad), useNativeDriver: true }));
        loop.start();
        return () => loop.stop();
    }, [shown, slide, run]);

    const barX = run.interpolate({ inputRange: [0, 1], outputRange: [-56, 128] });

    return (
        <View style={s.root} onLayout={() => { LaunchScreen.hideAsync().catch(() => { /* already hidden */ }); }}
            accessible accessibilityLabel="UniteFix is starting">
            <StatusBar style="light" />
            {/* Depth: a soft night-blue light behind the tile, darker at the edges. */}
            <Animated.View style={[StyleSheet.absoluteFill, { opacity: shown }]} pointerEvents="none">
                <Svg width={width} height={height}>
                    <Defs>
                        <RadialGradient id="bs-bg" cx="50%" cy="46%" r="75%">
                            <Stop offset="0" stopColor="#13254D" />
                            <Stop offset="0.55" stopColor={SPLASH_BG} />
                            <Stop offset="1" stopColor="#070F1E" />
                        </RadialGradient>
                        <RadialGradient id="bs-glow" cx="50%" cy="50%" r="50%">
                            <Stop offset="0" stopColor="#3B82F6" stopOpacity={0.45} />
                            <Stop offset="0.68" stopColor="#3B82F6" stopOpacity={0} />
                        </RadialGradient>
                    </Defs>
                    <Rect x={0} y={0} width={width} height={height} fill="url(#bs-bg)" />
                    <Circle cx={width / 2} cy={height / 2} r={GLOW / 2} fill="url(#bs-glow)" />
                </Svg>
            </Animated.View>

            {/* The tile: exactly where the launch screen drew it. */}
            <View style={s.center} pointerEvents="none">
                <Image source={require('../../assets/app_icon.png')} style={s.tile} resizeMode="contain" />
            </View>

            {/* The name under it — placed from the middle so the tile never moves. */}
            <Animated.View style={[s.words, { opacity: shown, transform: [{ translateY: slide }] }]} pointerEvents="none">
                <Text style={s.name} maxFontSizeMultiplier={1.2}>UniteFix</Text>
                <Text style={s.tag} maxFontSizeMultiplier={1.2}>Expert repairs at your doorstep</Text>
            </Animated.View>

            <Animated.View style={[s.foot, { opacity: shown }]} pointerEvents="none">
                <View style={s.track}>
                    <Animated.View style={[s.runner, { transform: [{ translateX: barX }] }]} />
                </View>
                <Text style={s.made} maxFontSizeMultiplier={1.2}>Made in India</Text>
            </Animated.View>
        </View>
    );
}

const s = StyleSheet.create({
    root: { ...StyleSheet.absoluteFillObject, backgroundColor: SPLASH_BG },
    center: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
    tile: { width: TILE, height: TILE },
    words: { position: 'absolute', left: 24, right: 24, top: '50%', marginTop: TILE / 2 + 30, alignItems: 'center' },
    name: { fontSize: 36, fontWeight: '800', color: '#FFFFFF', letterSpacing: -0.8 },
    tag: { marginTop: 6, fontSize: 15, color: 'rgba(255,255,255,0.62)' },
    foot: { position: 'absolute', left: 0, right: 0, bottom: 64, alignItems: 'center', gap: 22 },
    track: { width: 128, height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: 'rgba(255,255,255,0.12)' },
    runner: { width: 56, height: 4, borderRadius: 2, backgroundColor: '#7C9CFA' },
    made: { fontSize: 12, letterSpacing: 0.5, color: 'rgba(255,255,255,0.42)' },
});
