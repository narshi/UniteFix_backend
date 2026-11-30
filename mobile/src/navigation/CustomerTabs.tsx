/**
 * Customer Tab Navigator — Premium floating tab bar
 * 
 * Features:
 * - Floating pill-style tab bar with shadow
 * - Each tab has its own colour; the chosen one rises as a glossy 3D bubble
 *   (TabIcon3D), its label in the same colour
 */

import React from 'react';
import { View, StyleSheet, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Home, ClipboardList, ShoppingBag, Plane, Newspaper } from 'lucide-react-native';
import { CustomerTabParamList } from '../types/navigation.types';
import { colors } from '../theme/colors';
import { radii, spacing, shadows } from '../theme/spacing';
import { TAB_BAR_HEIGHT, TAB_BAR_GAP } from '../theme/layout';
import { TabIcon3D, TAB_ACCENTS, type TabAccent } from '../components/navigation/TabIcon3D';

/** A tab's icon and label colour. */
const tabLook = (id: string, icon: any, accent: TabAccent) => ({
    tabBarActiveTintColor: accent.dark,
    tabBarIcon: ({ focused }: { focused: boolean }) => <TabIcon3D id={id} icon={icon} accent={accent} focused={focused} />,
});

import { HomeScreen } from '../screens/customer/HomeScreen';
import { ActivityScreen } from '../screens/customer/ActivityScreen';
import { NewsScreen } from '../screens/news';
import { ShopScreen } from '../screens/shop/ShopScreen';
import { TravelScreen } from '../screens/customer/TravelScreen';
import { useTranslation } from 'react-i18next';

const Tab = createBottomTabNavigator<CustomerTabParamList>();

export function CustomerTabs() {
    const insets = useSafeAreaInsets();
    const { t } = useTranslation();
    // On Android, use the actual system nav bar inset + visual margin;
    // on iOS, the safe area inset already accounts for the home indicator.
    const tabBarBottom = Platform.OS === 'ios' ? Math.max(insets.bottom, TAB_BAR_GAP) : insets.bottom + TAB_BAR_GAP;

    return (
        <Tab.Navigator
            screenOptions={{
                headerShown: false,
                tabBarHideOnKeyboard: true,
                tabBarActiveTintColor: colors.primary,
                tabBarInactiveTintColor: colors.textSecondary,
                tabBarStyle: {
                    position: 'absolute',
                    bottom: tabBarBottom,
                    left: spacing.xl,
                    right: spacing.xl,
                    backgroundColor: colors.background,
                    borderRadius: radii['2xl'],
                    height: TAB_BAR_HEIGHT,
                    paddingBottom: 0,
                    borderTopWidth: 0,
                    ...shadows.lg,
                    borderWidth: 1,
                    borderColor: colors.divider,
                },
                tabBarLabelStyle: {
                    fontSize: 10,
                    fontWeight: '700',
                    letterSpacing: 0.3,
                    marginBottom: Platform.OS === 'ios' ? 0 : 6,
                },
                tabBarItemStyle: {
                    paddingTop: 4,
                },
                tabBarIconStyle: { width: 40, height: 40 },
            }}
        >
            <Tab.Screen
                name="HomeTab"
                component={HomeScreen}
                options={{
                    tabBarLabel: t('tabs.home', 'Home'),
                    ...tabLook('HomeTab', Home, TAB_ACCENTS.indigo),
                }}
            />
            <Tab.Screen
                name="NewsTab"
                component={NewsScreen}
                options={{
                    tabBarLabel: t('tabs.news', 'News'),
                    ...tabLook('NewsTab', Newspaper, TAB_ACCENTS.rose),
                }}
            />
            {/* Travel: plan a trip, a travel manager calls with a quotation. Celebrations open from Home. */}
            <Tab.Screen
                name="TravelTab"
                component={TravelScreen}
                options={{
                    tabBarLabel: t('tabs.travel', 'Travel'),
                    ...tabLook('TravelTab', Plane, TAB_ACCENTS.sky),
                }}
            />
            <Tab.Screen
                name="ShopTab"
                component={ShopScreen}
                options={{
                    tabBarLabel: t('tabs.shop', 'Shop'),
                    ...tabLook('ShopTab', ShoppingBag, TAB_ACCENTS.amber),
                }}
            />
            {/* Service requests and Shop orders together. Kept as "BookingsTab" so existing links still land here. */}
            <Tab.Screen
                name="BookingsTab"
                component={ActivityScreen}
                options={{
                    tabBarLabel: t('tabs.activity', 'Activity'),
                    ...tabLook('BookingsTab', ClipboardList, TAB_ACCENTS.emerald),
                }}
            />
        </Tab.Navigator>
    );
}
