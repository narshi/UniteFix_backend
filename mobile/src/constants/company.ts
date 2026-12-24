/**
 * The company behind the app: what the law asks a company and an e-commerce
 * service to show (Companies Act — name, CIN, registered office, contact;
 * Consumer Protection (E-Commerce) Rules 2020 — grievance officer), plus the
 * recognitions worth showing. Numbers only: no certificate files, no PAN/TAN.
 *
 * One place to change when a detail changes. The website (unitefix.com)
 * carries the same details in its footer.
 */

export const COMPANY = {
    legalName: 'Unitefix Services Private Limited',
    cin: 'U82990KA2025PTC202500',
    gstin: '29AADCU8356P1ZD',
    registeredOffice: '174, Poornashree, Near Ishwari, Mundgod Road, Yellapur, Uttara Kannada, Karnataka 581359',
    phone: '+91 94488 50679',
    email: 'support@unitefix.com',
    grievanceOfficer: {
        name: 'Kumar K Hegde',
        designation: 'Director',
        phone: '+91 94488 50679',
        email: 'support@unitefix.com',
        /** Consumer Protection (E-Commerce) Rules 2020: acknowledge within 48 hours, resolve within a month. */
        commitment: 'We acknowledge every complaint within 48 hours and resolve it within one month.',
    },
} as const;

export interface Recognition { title: string; detail: string; verifyUrl: string }

export const RECOGNITIONS: Recognition[] = [
    { title: 'DPIIT-recognised startup (Startup India)', detail: 'Certificate DIPP204668 · valid until 6 May 2035', verifyUrl: 'https://www.startupindia.gov.in/' },
    { title: 'ISO 9001:2015 — Quality Management', detail: 'Repair of consumer electronics · Certificate 2304220836263QRA (QRA) · valid until 26 Mar 2029', verifyUrl: 'https://www.qracert.org/' },
    { title: 'MSME — Udyam registered', detail: 'UDYAM-KR-27-0047073 · Micro enterprise, Services', verifyUrl: 'https://udyamregistration.gov.in/' },
];
