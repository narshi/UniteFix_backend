/**
 * Keeps the field being typed in above the keyboard, on Android as well.
 *
 * The app draws edge to edge, and in that mode Android no longer shrinks the
 * screen for the keyboard ("adjustResize" does nothing), so a form near the
 * bottom ends up under it. This leaves room under the content for the
 * keyboard and scrolls the focused field into view when the keyboard opens
 * or another field is chosen.
 *
 *   const kb = useKeyboardScroll();
 *   <ScrollView {...kb.scrollProps} contentContainerStyle={{ paddingBottom: kb.open ? kb.height + 24 : 120 }}>
 *     <TextInput ref={r} onFocus={() => kb.focus(r.current)} … />
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, Platform, type NativeSyntheticEvent, type NativeScrollEvent, type ScrollView, type TextInput, type KeyboardEvent } from 'react-native';

const GAP = 24; // space left between the field and the keyboard

export function useKeyboardScroll() {
    const scrollRef = useRef<ScrollView>(null);
    const offset = useRef(0);
    const focused = useRef<TextInput | null>(null);
    const kbTop = useRef<number | null>(null);
    const [height, setHeight] = useState(0);

    /** Scroll just enough to bring the focused field above the keyboard. */
    const reveal = useCallback(() => {
        const input = focused.current, top = kbTop.current;
        if (!input || top == null) return;
        input.measureInWindow((_x, y, _w, h) => {
            const bottom = y + h + GAP;
            if (bottom > top) scrollRef.current?.scrollTo({ y: offset.current + (bottom - top), animated: true });
        });
    }, []);

    useEffect(() => {
        const show = (e: KeyboardEvent) => {
            kbTop.current = e.endCoordinates.screenY;
            setHeight(e.endCoordinates.height);
            // After the room under the content is laid out, so the scroll is not cut short.
            setTimeout(reveal, Platform.OS === 'ios' ? 0 : 80);
        };
        const hide = () => { kbTop.current = null; setHeight(0); };
        const subs = [
            Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', show),
            Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', hide),
        ];
        return () => subs.forEach(s => s.remove());
    }, [reveal]);

    /** Call from a field's onFocus with its ref. */
    const focus = useCallback((input: TextInput | null) => {
        focused.current = input;
        // Moving between fields with the keyboard already open.
        if (kbTop.current != null) setTimeout(reveal, 60);
    }, [reveal]);

    return {
        open: height > 0,
        height,
        focus,
        scrollProps: {
            ref: scrollRef,
            keyboardShouldPersistTaps: 'handled' as const,
            scrollEventThrottle: 16,
            onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => { offset.current = e.nativeEvent.contentOffset.y; },
        },
    };
}
