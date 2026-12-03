/**
 * The keyboard, handled once for the whole app on Android.
 *
 * The app draws edge to edge, and in that mode Android stopped shrinking the
 * screen when the keyboard opens ("adjustResize" no longer does it). Every
 * form was built for the old behaviour — their KeyboardAvoidingViews act on
 * iPhone only — so on Android the keyboard covered whatever was low on the
 * screen. KeyboardInset puts the old behaviour back for everything inside it:
 * when the keyboard opens, the app gets that much shorter, scroll views end
 * at the keyboard, and Android scrolls the field being typed in into view.
 *
 * It measures how far the keyboard actually overlaps it, so if Android does
 * resize the window itself, the overlap is nothing and nothing is added.
 * Pop-up sheets (Modal) are their own windows: they use KeyboardSheet.
 */

import React, { useEffect, useRef, useState } from 'react';
import { Keyboard, KeyboardAvoidingView, Platform, View, type StyleProp, type ViewStyle } from 'react-native';

export function KeyboardInset({ children }: { children: React.ReactNode }) {
    const ref = useRef<View>(null);
    const [pad, setPad] = useState(0);

    useEffect(() => {
        if (Platform.OS !== 'android') return;
        const subs = [
            Keyboard.addListener('keyboardDidShow', e => {
                const top = e.endCoordinates.screenY;
                ref.current?.measureInWindow((_x, y, _w, h) => setPad(Math.max(0, Math.round(y + h - top))));
            }),
            Keyboard.addListener('keyboardDidHide', () => setPad(0)),
        ];
        return () => subs.forEach(s => s.remove());
    }, []);

    return <View ref={ref} collapsable={false} style={{ flex: 1, paddingBottom: pad }}>{children}</View>;
}

/**
 * For a pop-up sheet with text fields: keeps the sheet above the keyboard on
 * both platforms. Wrap everything inside the <Modal> with it.
 */
export function KeyboardSheet({ children, style }: { children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
    return <KeyboardAvoidingView behavior="padding" style={[{ flex: 1 }, style]}>{children}</KeyboardAvoidingView>;
}
