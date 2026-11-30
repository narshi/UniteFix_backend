/**
 * Customer Stack Navigator — Wraps CustomerTabs and adds push screens
 */

import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { CustomerTabs } from './CustomerTabs';
import { ServiceRequestScreen } from '../screens/customer/ServiceRequestScreen';
import { ServiceEnquiryScreen } from '../screens/customer/ServiceEnquiryScreen';
import { CategoryDetailScreen } from '../screens/customer/CategoryDetailScreen';
import { RequestDetailScreen } from '../screens/customer/RequestDetailScreen';
import { NotificationsScreen } from '../screens/customer/NotificationsScreen';
import { OtpDisplayScreen } from '../screens/customer/OtpDisplayScreen';
import { SupportTicketScreen } from '../screens/customer/SupportTicketScreen';
import { ProductDetailScreen } from '../screens/shop/ProductDetailScreen';
import { CartScreen } from '../screens/shop/CartScreen';
import { CheckoutScreen } from '../screens/shop/CheckoutScreen';
import { OrderConfirmationScreen } from '../screens/shop/OrderConfirmationScreen';
import { OrderDetailScreen } from '../screens/shop/OrderDetailScreen';
import { OrdersScreen as ShopOrdersScreen } from '../screens/shop/OrdersScreen';
import { LocationSelectionScreen } from '../screens/customer/LocationSelectionScreen';
import { AllServicesScreen } from '../screens/customer/AllServicesScreen';
import { FinalPaymentScreen } from '../screens/customer/FinalPaymentScreen';
import { SavedAddressesScreen } from '../screens/customer/SavedAddressesScreen';
import { MapAddressPickerScreen } from '../screens/customer/MapAddressPickerScreen';
import { LegalScreen } from '../screens/LegalScreen';
import { AboutScreen } from '../screens/AboutScreen';
import { NewsScreen, NewsPaperScreen, NewsReaderScreen, NewsLinkScreen, NewsAlertScreen } from '../screens/news';
import { ProfileScreen } from '../screens/customer/ProfileScreen';
import { DeleteAccountScreen } from '../screens/DeleteAccountScreen';
import { FTTHOperatorSelectScreen } from '../screens/ftth/FTTHOperatorSelectScreen';
import { FTTHOnboardingScreen } from '../screens/ftth/FTTHOnboardingScreen';
import { FTTHRechargeScreen } from '../screens/ftth/FTTHRechargeScreen';
import { FTTHHistoryScreen } from '../screens/ftth/FTTHHistoryScreen';
import { FTTHRechargeTrackingScreen } from '../screens/ftth/FTTHRechargeTrackingScreen';
import { EventPlannerScreen } from '../screens/customer/EventPlannerScreen';
import { CelebrationDetailScreen } from '../screens/customer/CelebrationDetailScreen';
import { CelebrationsScreen } from '../screens/customer/CelebrationsScreen';
import { TripPlannerScreen } from '../screens/customer/TripPlannerScreen';
import { EmergencyContactsScreen } from '../screens/customer/EmergencyContactsScreen';

const Stack = createNativeStackNavigator();

export function CustomerStack() {
    return (
        <Stack.Navigator screenOptions={{ headerShown: false }}>
            <Stack.Screen name="CustomerTabs" component={CustomerTabs} />
            <Stack.Screen name="ServiceRequest" component={ServiceRequestScreen} />
            {/* Free quotes (referral band): an enquiry to partners near the customer. */}
            <Stack.Screen name="ServiceEnquiry" component={ServiceEnquiryScreen} />
            {/* A category's page, from the Home showcase. */}
            <Stack.Screen name="CategoryDetail" component={CategoryDetailScreen} getId={({ params }: any) => (params?.categoryId != null ? String(params.categoryId) : undefined)} />
            <Stack.Screen name="RequestDetail" component={RequestDetailScreen} getId={({ params }: any) => { const id = params?.id ?? params?.request?.id; return id != null ? String(id) : undefined; }} />
            <Stack.Screen name="Notifications" component={NotificationsScreen} />
            <Stack.Screen name="OtpDisplay" component={OtpDisplayScreen} />
            <Stack.Screen name="SupportTicket" component={SupportTicketScreen} />
            <Stack.Screen name="ProductDetail" component={ProductDetailScreen} />
            <Stack.Screen name="Cart" component={CartScreen} />
            <Stack.Screen name="Checkout" component={CheckoutScreen} />
            <Stack.Screen name="OrderConfirmation" component={OrderConfirmationScreen} />
            <Stack.Screen name="OrderDetail" component={OrderDetailScreen} getId={({ params }: any) => (params?.id != null ? String(params.id) : undefined)} />
            {/* Shop: my orders (from the Shop tab header, the order confirmation and notifications). */}
            <Stack.Screen name="ShopOrders" component={ShopOrdersScreen} />
            <Stack.Screen name="LocationSelection" component={LocationSelectionScreen} />
            <Stack.Screen name="AllServices" component={AllServicesScreen} />
            <Stack.Screen name="FinalPayment" component={FinalPaymentScreen} />
            <Stack.Screen name="SavedAddresses" component={SavedAddressesScreen} />
            <Stack.Screen name="MapAddressPicker" component={MapAddressPickerScreen} />
            <Stack.Screen name="Legal" component={LegalScreen} />
            <Stack.Screen name="About" component={AboutScreen} />
            {/* Newspapers: follow local papers and read their editions. */}
            <Stack.Screen name="News" component={NewsScreen} />
            <Stack.Screen name="NewsPaper" component={NewsPaperScreen} />
            <Stack.Screen name="NewsReader" component={NewsReaderScreen} />
            <Stack.Screen name="NewsLink" component={NewsLinkScreen} />
            <Stack.Screen name="NewsAlert" component={NewsAlertScreen} getId={({ params }: any) => (params?.alertId != null ? String(params.alertId) : undefined)} />
            {/* Opened from the profile picture at the top of Home. */}
            <Stack.Screen name="Profile" component={ProfileScreen} />
            <Stack.Screen name="DeleteAccount" component={DeleteAccountScreen} />

            {/* FTTH broadband */}
            <Stack.Screen name="FTTHOperatorSelect" component={FTTHOperatorSelectScreen} />
            <Stack.Screen name="FTTHOnboarding" component={FTTHOnboardingScreen} />
            <Stack.Screen name="FTTHRecharge" component={FTTHRechargeScreen} />
            <Stack.Screen name="FTTHRechargeTracking" component={FTTHRechargeTrackingScreen} />
            <Stack.Screen name="FTTHHistory" component={FTTHHistoryScreen} />
            {/* Events planners from the Partner Hub — enquiries and quotations. */}
            <Stack.Screen name="EventPlanner" component={EventPlannerScreen} />
            {/* Celebrations: a hall, photographer or planner from the Celebrate tab. */}
            <Stack.Screen name="CelebrationDetail" component={CelebrationDetailScreen} />
            {/* Celebrations moved off the tab bar (Travel took its place); opened from Home. */}
            <Stack.Screen name="Celebrations" component={CelebrationsScreen} />
            {/* Travel planner: four steps, then a travel manager calls with a quotation. */}
            <Stack.Screen name="TripPlanner" component={TripPlannerScreen} />
            {/* People who get your live location when you press SOS. */}
            <Stack.Screen name="EmergencyContacts" component={EmergencyContactsScreen} />
        </Stack.Navigator>
    );
}
