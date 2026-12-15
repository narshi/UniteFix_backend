/**
 * Partner Hub schema — additive DDL only, run at startup after the core
 * migrations.
 *
 * Kept out of runStartupMigrations on purpose: that function runs as one try
 * block, so a single failing statement silently skips every statement after
 * it. Here each phase's block is its own query with its own catch, and a
 * failure is logged loudly without taking anything else down. Every statement
 * is idempotent (IF NOT EXISTS / ON CONFLICT DO NOTHING) — no data is changed.
 */

import type { PoolClient } from 'pg';

const BLOCKS: Array<[string, string]> = [
    ['phase1: verticals', `
      INSERT INTO partner_verticals (code, name, description, sort_order) VALUES
        ('events', 'Event Management', 'Plans and runs weddings, corporate and private events', 60)
      ON CONFLICT (code) DO NOTHING;
    `],
    ['phase1: business_partners KYC + plan', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS state_code TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS state_name TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS gstin_status TEXT NOT NULL DEFAULT 'unchecked';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS gstin_checked_at TIMESTAMP;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS pan_status TEXT NOT NULL DEFAULT 'unchecked';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS bank_status TEXT NOT NULL DEFAULT 'unverified';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS bank_verified_at TIMESTAMP;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS bank_verification_ref TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS bank_holder_name_at_bank TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS hub_plan TEXT NOT NULL DEFAULT 'starter';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS hub_plan_since TIMESTAMP;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS aato_above_5cr BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS applied_via TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS coverage_pincodes TEXT[];
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP;
    `],
    ['phase1: partner_modules', `
      CREATE TABLE IF NOT EXISTS partner_modules (
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        module TEXT NOT NULL,
        enabled BOOLEAN NOT NULL,
        set_by_admin_id INTEGER,
        updated_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (business_partner_id, module)
      );
    `],
    ['phase1: partner_users', `
      CREATE TABLE IF NOT EXISTS partner_users (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        admin_user_id INTEGER NOT NULL UNIQUE REFERENCES admin_users(id),
        role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        display_name TEXT,
        phone TEXT,
        invited_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_users_bp_idx ON partner_users (business_partner_id);
    `],
    ['phase1: partner_documents', `
      CREATE TABLE IF NOT EXISTS partner_documents (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        doc_type TEXT NOT NULL,
        file_url TEXT NOT NULL,
        file_name TEXT,
        mime_type TEXT,
        expires_at TEXT,
        status TEXT NOT NULL DEFAULT 'uploaded',
        review_note TEXT,
        reviewed_by_admin_id INTEGER,
        reviewed_at TIMESTAMP,
        uploaded_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_documents_bp_type_idx ON partner_documents (business_partner_id, doc_type);
    `],
    ['phase1: partner_agreements', `
      CREATE TABLE IF NOT EXISTS partner_agreements (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        agreement_code TEXT NOT NULL,
        version TEXT NOT NULL,
        accepted_by_admin_user_id INTEGER,
        accepted_at TIMESTAMP DEFAULT NOW(),
        ip TEXT,
        user_agent TEXT,
        UNIQUE (business_partner_id, agreement_code, version)
      );
    `],
    ['phase1: config', `
      INSERT INTO platform_config (key, value, value_type, category, description, is_editable) VALUES
        ('BUSINESS_CONFIG.HUB_PRO_FEE_PAISE', '49900', 'number', 'BUSINESS_CONFIG', 'Partner Hub Pro plan, per month (paise, before GST)', TRUE)
      ON CONFLICT (key) DO NOTHING;
    `],
    ['phase2: ledger types fee_charge', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'fee_charge';`],
    ['phase2: ledger types settlement_offset', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'settlement_offset';`],
    ['phase2: hsn + series', `
      ALTER TABLE spare_parts ADD COLUMN IF NOT EXISTS hsn_code TEXT;
      CREATE TABLE IF NOT EXISTS document_series (
        series_key TEXT NOT NULL,
        fy TEXT NOT NULL,
        next_no INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (series_key, fy)
      );
    `],
    ['phase2: tax_documents', `
      CREATE TABLE IF NOT EXISTS tax_documents (
        id SERIAL PRIMARY KEY,
        doc_kind TEXT NOT NULL,
        issuer TEXT NOT NULL,
        issuer_partner_id INTEGER REFERENCES business_partners(id),
        series_key TEXT NOT NULL,
        fy TEXT NOT NULL,
        number TEXT NOT NULL,
        purpose TEXT NOT NULL,
        b2b_order_id INTEGER REFERENCES b2b_orders(id),
        recipient_partner_id INTEGER REFERENCES business_partners(id),
        original_document_id INTEGER REFERENCES tax_documents(id),
        supplier JSONB NOT NULL,
        recipient JSONB NOT NULL,
        place_of_supply_code TEXT,
        place_of_supply_name TEXT,
        is_interstate BOOLEAN NOT NULL DEFAULT FALSE,
        taxable_paise INTEGER NOT NULL,
        cgst_paise INTEGER NOT NULL DEFAULT 0,
        sgst_paise INTEGER NOT NULL DEFAULT 0,
        igst_paise INTEGER NOT NULL DEFAULT 0,
        total_paise INTEGER NOT NULL,
        period_from TEXT,
        period_to TEXT,
        status TEXT NOT NULL DEFAULT 'issued',
        irn TEXT,
        irn_status TEXT,
        notes TEXT,
        issued_at TIMESTAMP DEFAULT NOW(),
        created_by_admin_id INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tax_documents_uf_number_uq ON tax_documents (number) WHERE issuer = 'unitefix';
      CREATE UNIQUE INDEX IF NOT EXISTS tax_documents_partner_number_uq ON tax_documents (issuer_partner_id, number) WHERE issuer = 'partner';
      CREATE UNIQUE INDEX IF NOT EXISTS tax_documents_b2b_invoice_uq ON tax_documents (b2b_order_id) WHERE doc_kind = 'tax_invoice' AND purpose = 'b2b_order' AND status = 'issued';
      CREATE UNIQUE INDEX IF NOT EXISTS tax_documents_b2b_return_uq ON tax_documents (b2b_order_id) WHERE doc_kind = 'credit_note' AND purpose = 'b2b_order' AND status = 'issued';
      CREATE UNIQUE INDEX IF NOT EXISTS tax_documents_fee_period_uq ON tax_documents (recipient_partner_id, period_from) WHERE purpose = 'fee' AND status = 'issued';
      CREATE INDEX IF NOT EXISTS tax_documents_recipient_idx ON tax_documents (recipient_partner_id, issued_at);
      CREATE INDEX IF NOT EXISTS tax_documents_issuer_idx ON tax_documents (issuer_partner_id, issued_at);
      CREATE TABLE IF NOT EXISTS tax_document_lines (
        id SERIAL PRIMARY KEY,
        document_id INTEGER NOT NULL REFERENCES tax_documents(id) ON DELETE CASCADE,
        line_no INTEGER NOT NULL,
        description TEXT NOT NULL,
        hsn_sac TEXT,
        quantity NUMERIC(12,3) NOT NULL DEFAULT 1,
        unit TEXT,
        rate_paise INTEGER NOT NULL,
        taxable_paise INTEGER NOT NULL,
        gst_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
        cgst_paise INTEGER NOT NULL DEFAULT 0,
        sgst_paise INTEGER NOT NULL DEFAULT 0,
        igst_paise INTEGER NOT NULL DEFAULT 0,
        total_paise INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tax_document_lines_doc_idx ON tax_document_lines (document_id);
    `],
    ['phase2: purchase bills', `
      CREATE TABLE IF NOT EXISTS partner_purchase_bills (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        supplier_name TEXT NOT NULL,
        supplier_gstin TEXT,
        bill_number TEXT NOT NULL,
        bill_date TEXT NOT NULL,
        taxable_paise INTEGER NOT NULL,
        cgst_paise INTEGER NOT NULL DEFAULT 0,
        sgst_paise INTEGER NOT NULL DEFAULT 0,
        igst_paise INTEGER NOT NULL DEFAULT 0,
        total_paise INTEGER NOT NULL,
        file_url TEXT,
        notes TEXT,
        created_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (business_partner_id, supplier_gstin, bill_number)
      );
    `],
    ['phase2: settlement runs', `
      CREATE TABLE IF NOT EXISTS settlement_runs (
        id SERIAL PRIMARY KEY,
        run_code TEXT NOT NULL UNIQUE,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id),
        status TEXT NOT NULL DEFAULT 'draft',
        ftth_owed_paise INTEGER NOT NULL DEFAULT 0,
        b2b_balance_paise INTEGER NOT NULL DEFAULT 0,
        offset_paise INTEGER NOT NULL DEFAULT 0,
        payout_paise INTEGER NOT NULL DEFAULT 0,
        method TEXT,
        payout_reference TEXT,
        cashfree_transfer_id TEXT,
        failure_reason TEXT,
        notes TEXT,
        created_by_admin_id INTEGER,
        paid_by_admin_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        paid_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS settlement_runs_bp_idx ON settlement_runs (business_partner_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS settlement_runs_one_open_uq ON settlement_runs (business_partner_id) WHERE status IN ('draft', 'processing');
    `],
    ['phase2: config', `
      INSERT INTO platform_config (key, value, value_type, category, description, is_editable) VALUES
        ('BUSINESS_CONFIG.FEE_SAC_CODE', '998599', 'string', 'BUSINESS_CONFIG', 'SAC printed on UniteFix fee invoices to partners (confirm with the CA)', TRUE),
        ('BUSINESS_CONFIG.DEFAULT_PART_HSN', '', 'string', 'BUSINESS_CONFIG', 'HSN printed for a part that has none. Leave blank: a wrong HSN is worse than a missing one — set it on the part instead', TRUE)
      ON CONFLICT (key) DO NOTHING;
    `],
    ['phase3: partner columns', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS invoice_prefix TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS gst_filing_frequency TEXT NOT NULL DEFAULT 'monthly';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS invoice_terms TEXT;
      ALTER TABLE tax_documents ADD COLUMN IF NOT EXISTS partner_customer_id INTEGER;
      ALTER TABLE tax_documents ADD COLUMN IF NOT EXISTS due_date TEXT;
      CREATE INDEX IF NOT EXISTS tax_documents_customer_idx ON tax_documents (partner_customer_id);
    `],
    ['phase3: partner_customers', `
      CREATE TABLE IF NOT EXISTS partner_customers (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        phone TEXT,
        email TEXT,
        gstin TEXT,
        state_code TEXT,
        state_name TEXT,
        address TEXT,
        pincode TEXT,
        tags TEXT[] NOT NULL DEFAULT '{}',
        notes TEXT,
        linked_user_id INTEGER REFERENCES users(id),
        ftth_connection_id INTEGER REFERENCES ftth_connections(id),
        created_by_admin_user_id INTEGER,
        archived_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_customers_bp_idx ON partner_customers (business_partner_id, name);
      CREATE UNIQUE INDEX IF NOT EXISTS partner_customers_bp_phone_uq ON partner_customers (business_partner_id, phone) WHERE phone IS NOT NULL AND archived_at IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS partner_customers_bp_conn_uq ON partner_customers (business_partner_id, ftth_connection_id) WHERE ftth_connection_id IS NOT NULL;
    `],
    ['phase3: quotations', `
      CREATE TABLE IF NOT EXISTS partner_quotations (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES partner_customers(id),
        number TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'draft',
        valid_until TEXT,
        lines JSONB NOT NULL,
        taxable_paise INTEGER NOT NULL,
        tax_paise INTEGER NOT NULL,
        total_paise INTEGER NOT NULL,
        notes TEXT,
        terms TEXT,
        source TEXT,
        source_ref_id INTEGER,
        invoice_document_id INTEGER REFERENCES tax_documents(id),
        created_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (business_partner_id, number, version)
      );
      CREATE INDEX IF NOT EXISTS partner_quotations_bp_idx ON partner_quotations (business_partner_id, created_at);
    `],
    ['phase3: invoice payments', `
      CREATE TABLE IF NOT EXISTS partner_invoice_payments (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        document_id INTEGER NOT NULL REFERENCES tax_documents(id),
        amount_paise INTEGER NOT NULL,
        method TEXT NOT NULL,
        reference TEXT,
        received_on TEXT NOT NULL,
        notes TEXT,
        created_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_invoice_payments_doc_idx ON partner_invoice_payments (document_id);
    `],

    // ── Phase 4: field service — territories, partner technicians, rates, dispatch, earnings
    ['phase4: ledger types service_value', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'service_value';`],
    ['phase4: ledger types cash_collected', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'cash_collected';`],
    ['phase4: partner_territories', `
      CREATE TABLE IF NOT EXISTS partner_territories (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        pincode TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'exclusive',
        status TEXT NOT NULL DEFAULT 'proposed',
        proposed_area TEXT,
        proposed_district TEXT,
        proposed_at TIMESTAMP DEFAULT NOW(),
        activated_at TIMESTAMP,
        activated_by_admin_id INTEGER,
        paused_reason TEXT,
        review_note TEXT,
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (business_partner_id, pincode)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS partner_territories_one_exclusive ON partner_territories (pincode) WHERE status = 'active' AND mode = 'exclusive';
      CREATE INDEX IF NOT EXISTS partner_territories_pincode_idx ON partner_territories (pincode, status);
    `],
    ['phase4: employees.managed_by_partner_id', `
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS managed_by_partner_id INTEGER REFERENCES business_partners(id);
      CREATE INDEX IF NOT EXISTS employees_managed_by_partner_idx ON employees (managed_by_partner_id) WHERE managed_by_partner_id IS NOT NULL;
    `],
    ['phase4: partner_service_rates', `
      CREATE TABLE IF NOT EXISTS partner_service_rates (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        catalog_service_id INTEGER NOT NULL REFERENCES services(id),
        base_price INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending_review',
        effective_from TIMESTAMP NOT NULL,
        submitted_at TIMESTAMP DEFAULT NOW(),
        submitted_by_admin_user_id INTEGER,
        reviewed_by_admin_id INTEGER,
        reviewed_at TIMESTAMP,
        review_note TEXT,
        UNIQUE (business_partner_id, catalog_service_id, effective_from)
      );
      CREATE INDEX IF NOT EXISTS partner_service_rates_lookup ON partner_service_rates (business_partner_id, catalog_service_id, status, effective_from);
    `],
    ['phase4: business_partners field settings', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_fee_percent NUMERIC(5,2);
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_tier TEXT NOT NULL DEFAULT 'new';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_support_phone TEXT;
    `],
    ['phase4: service_requests dispatch', `
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS pincode TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS dispatch_partner_id INTEGER REFERENCES business_partners(id);
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS dispatch_mode TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS sla_assign_by TIMESTAMP;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMP;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS escalation_reason TEXT;
      CREATE INDEX IF NOT EXISTS service_requests_dispatch_partner_idx ON service_requests (dispatch_partner_id, status) WHERE dispatch_partner_id IS NOT NULL;
    `],
    ['phase4: partner_job_earnings', `
      CREATE TABLE IF NOT EXISTS partner_job_earnings (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id),
        service_request_id INTEGER NOT NULL UNIQUE REFERENCES service_requests(id),
        employee_id INTEGER REFERENCES employees(id),
        amount_paise INTEGER NOT NULL,
        release_at TIMESTAMP NOT NULL,
        status TEXT NOT NULL DEFAULT 'held',
        ledger_entry_id INTEGER,
        released_at TIMESTAMP,
        note TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_job_earnings_release_idx ON partner_job_earnings (status, release_at);
      CREATE INDEX IF NOT EXISTS partner_job_earnings_bp_idx ON partner_job_earnings (business_partner_id, created_at);
    `],
    ['phase4: one subcontract invoice per partner per month', `
      CREATE UNIQUE INDEX IF NOT EXISTS tax_documents_one_subcontract ON tax_documents (issuer_partner_id, period_from) WHERE purpose = 'subcontract' AND doc_kind <> 'credit_note';
    `],
    ['phase4: config', `
      INSERT INTO platform_config (key, value, value_type, category, description, is_editable) VALUES
        ('BUSINESS_CONFIG.PARTNER_RATE_GUARDRAIL_PERCENT', '25', 'number', 'BUSINESS_CONFIG', 'Partner service rates may differ from the national price by at most this %', TRUE),
        ('BUSINESS_CONFIG.PARTNER_FIELD_FEE_PERCENT', '15', 'number', 'BUSINESS_CONFIG', 'UniteFix platform fee % on partner-territory jobs (per-partner override on the partner)', TRUE),
        ('BUSINESS_CONFIG.PARTNER_ASSIGN_SLA_HOURS', '2', 'number', 'BUSINESS_CONFIG', 'Hours a partner has to assign a technician before UniteFix escalates', TRUE),
        ('BUSINESS_CONFIG.PARTNER_ASSIGN_SLA_URGENT_HOURS', '1', 'number', 'BUSINESS_CONFIG', 'Same, for urgent bookings', TRUE),
        ('BUSINESS_CONFIG.PARTNER_SUBCONTRACT_SAC', '9987', 'string', 'BUSINESS_CONFIG', 'SAC on partners'' monthly invoices to UniteFix for field work', TRUE)
      ON CONFLICT (key) DO NOTHING;
    `],

    // ── Phase 5: consulting — services, availability, appointments, retainers
    ['phase5: consult_services', `
      CREATE TABLE IF NOT EXISTS consult_services (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        kind TEXT NOT NULL DEFAULT 'fixed',
        price_paise INTEGER NOT NULL,
        duration_minutes INTEGER NOT NULL DEFAULT 60,
        mode TEXT NOT NULL DEFAULT 'online',
        sac TEXT NOT NULL DEFAULT '998311',
        gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18,
        sessions_included INTEGER,
        hours_included NUMERIC(6,2),
        is_public BOOLEAN NOT NULL DEFAULT TRUE,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS consult_services_bp_idx ON consult_services (business_partner_id);
    `],
    ['phase5: consult_availability', `
      CREATE TABLE IF NOT EXISTS consult_availability (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        weekday INTEGER NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS consult_availability_bp_idx ON consult_availability (business_partner_id, weekday);
      CREATE TABLE IF NOT EXISTS consult_time_off (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        reason TEXT,
        UNIQUE (business_partner_id, day)
      );
    `],
    ['phase5: consult_appointments', `
      CREATE TABLE IF NOT EXISTS consult_appointments (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES partner_customers(id),
        service_id INTEGER NOT NULL REFERENCES consult_services(id),
        retainer_id INTEGER,
        starts_at TIMESTAMP NOT NULL,
        ends_at TIMESTAMP NOT NULL,
        mode TEXT NOT NULL DEFAULT 'online',
        location TEXT,
        meeting_link TEXT,
        status TEXT NOT NULL DEFAULT 'confirmed',
        source TEXT NOT NULL DEFAULT 'hub',
        client_message TEXT,
        private_notes TEXT,
        client_notes TEXT,
        price_paise INTEGER NOT NULL DEFAULT 0,
        invoice_document_id INTEGER REFERENCES tax_documents(id),
        public_token TEXT NOT NULL UNIQUE,
        cancelled_reason TEXT,
        created_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS consult_appointments_bp_time ON consult_appointments (business_partner_id, starts_at);
    `],
    ['phase5: consult_retainers', `
      CREATE TABLE IF NOT EXISTS consult_retainers (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES partner_customers(id),
        service_id INTEGER REFERENCES consult_services(id),
        title TEXT NOT NULL,
        monthly_fee_paise INTEGER NOT NULL,
        sac TEXT NOT NULL DEFAULT '998311',
        gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18,
        hours_included NUMERIC(6,2),
        billing_day INTEGER NOT NULL DEFAULT 1,
        start_date TEXT NOT NULL,
        end_date TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_billed_period TEXT,
        last_bill_error TEXT,
        notes TEXT,
        created_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS consult_retainers_bp_idx ON consult_retainers (business_partner_id, status);
      CREATE TABLE IF NOT EXISTS consult_retainer_bills (
        retainer_id INTEGER NOT NULL REFERENCES consult_retainers(id) ON DELETE CASCADE,
        period TEXT NOT NULL,
        document_id INTEGER REFERENCES tax_documents(id),
        created_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (retainer_id, period)
      );
    `],
    // Day values are kept as 'YYYY-MM-DD' text: the driver turns DATE into a
    // local-midnight Date, which shifts a day across time zones.
    ['phase5: day columns as text', `
      DO $$ BEGIN
        IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'partner_documents' AND column_name = 'expires_at') = 'date' THEN
          ALTER TABLE partner_documents ALTER COLUMN expires_at TYPE TEXT USING to_char(expires_at, 'YYYY-MM-DD');
        END IF;
        IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'tax_documents' AND column_name = 'period_from') = 'date' THEN
          ALTER TABLE tax_documents ALTER COLUMN period_from TYPE TEXT USING to_char(period_from, 'YYYY-MM-DD');
        END IF;
        IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'tax_documents' AND column_name = 'period_to') = 'date' THEN
          ALTER TABLE tax_documents ALTER COLUMN period_to TYPE TEXT USING to_char(period_to, 'YYYY-MM-DD');
        END IF;
        IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'tax_documents' AND column_name = 'due_date') = 'date' THEN
          ALTER TABLE tax_documents ALTER COLUMN due_date TYPE TEXT USING to_char(due_date, 'YYYY-MM-DD');
        END IF;
        IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'partner_purchase_bills' AND column_name = 'bill_date') = 'date' THEN
          ALTER TABLE partner_purchase_bills ALTER COLUMN bill_date TYPE TEXT USING to_char(bill_date, 'YYYY-MM-DD');
        END IF;
        IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'partner_quotations' AND column_name = 'valid_until') = 'date' THEN
          ALTER TABLE partner_quotations ALTER COLUMN valid_until TYPE TEXT USING to_char(valid_until, 'YYYY-MM-DD');
        END IF;
        IF (SELECT data_type FROM information_schema.columns WHERE table_name = 'partner_invoice_payments' AND column_name = 'received_on') = 'date' THEN
          ALTER TABLE partner_invoice_payments ALTER COLUMN received_on TYPE TEXT USING to_char(received_on, 'YYYY-MM-DD');
        END IF;
      END $$;
    `],

    // ── Phase 6: events — packages, enquiries, bookings, milestones, vendors
    ['phase6: quotation client link', `
      ALTER TABLE partner_quotations ADD COLUMN IF NOT EXISTS public_token TEXT;
      ALTER TABLE partner_quotations ADD COLUMN IF NOT EXISTS responded_at TIMESTAMP;
      ALTER TABLE partner_quotations ADD COLUMN IF NOT EXISTS client_response_note TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS partner_quotations_token ON partner_quotations (public_token) WHERE public_token IS NOT NULL;
    `],
    ['phase6: event_packages', `
      CREATE TABLE IF NOT EXISTS event_packages (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'other',
        description TEXT,
        unit TEXT NOT NULL DEFAULT 'event',
        price_paise INTEGER NOT NULL,
        sac TEXT NOT NULL DEFAULT '998596',
        gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_packages_bp_idx ON event_packages (business_partner_id);
    `],
    ['phase6: event_enquiries', `
      CREATE TABLE IF NOT EXISTS event_enquiries (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES partner_customers(id),
        user_id INTEGER REFERENCES users(id),
        source TEXT NOT NULL DEFAULT 'hub',
        event_type TEXT NOT NULL,
        event_date TEXT,
        guests INTEGER,
        venue TEXT,
        budget_paise INTEGER,
        message TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        lost_reason TEXT,
        public_token TEXT NOT NULL UNIQUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_enquiries_bp_idx ON event_enquiries (business_partner_id, created_at);
      CREATE INDEX IF NOT EXISTS event_enquiries_user_idx ON event_enquiries (user_id) WHERE user_id IS NOT NULL;
    `],
    ['phase6: event_bookings', `
      CREATE TABLE IF NOT EXISTS event_bookings (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        enquiry_id INTEGER REFERENCES event_enquiries(id),
        customer_id INTEGER NOT NULL REFERENCES partner_customers(id),
        quotation_id INTEGER NOT NULL REFERENCES partner_quotations(id),
        title TEXT NOT NULL,
        event_date TEXT NOT NULL,
        venue TEXT,
        guests INTEGER,
        status TEXT NOT NULL DEFAULT 'confirmed',
        total_paise INTEGER NOT NULL,
        checklist JSONB NOT NULL DEFAULT '[]',
        staff JSONB NOT NULL DEFAULT '[]',
        notes TEXT,
        final_invoice_document_id INTEGER REFERENCES tax_documents(id),
        cancelled_reason TEXT,
        created_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS event_bookings_one_per_quote ON event_bookings (quotation_id);
      CREATE INDEX IF NOT EXISTS event_bookings_bp_date ON event_bookings (business_partner_id, event_date);
      CREATE TABLE IF NOT EXISTS event_milestones (
        id SERIAL PRIMARY KEY,
        booking_id INTEGER NOT NULL REFERENCES event_bookings(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        due_date TEXT,
        amount_paise INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'due',
        paid_on TEXT,
        method TEXT,
        reference TEXT,
        receipt_document_id INTEGER REFERENCES tax_documents(id),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_milestones_booking_idx ON event_milestones (booking_id);
    `],
    ['phase6: event_vendors', `
      CREATE TABLE IF NOT EXISTS event_vendors (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'other',
        phone TEXT,
        gstin TEXT,
        notes TEXT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS event_vendor_costs (
        id SERIAL PRIMARY KEY,
        booking_id INTEGER NOT NULL REFERENCES event_bookings(id) ON DELETE CASCADE,
        vendor_id INTEGER NOT NULL REFERENCES event_vendors(id),
        description TEXT NOT NULL,
        taxable_paise INTEGER NOT NULL,
        gst_paise INTEGER NOT NULL DEFAULT 0,
        due_date TEXT,
        status TEXT NOT NULL DEFAULT 'due',
        paid_on TEXT,
        reference TEXT,
        bill_number TEXT,
        purchase_bill_id INTEGER REFERENCES partner_purchase_bills(id),
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_vendor_costs_booking_idx ON event_vendor_costs (booking_id);
    `],

    // ── Phase 4 follow-up: partner-first warranty
    ['phase4: ledger types warranty_draw', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'warranty_draw';`],
    ['phase4: warranty partner fields', `
      ALTER TABLE warranty_claims ADD COLUMN IF NOT EXISTS partner_id INTEGER REFERENCES business_partners(id);
      ALTER TABLE warranty_claims ADD COLUMN IF NOT EXISTS partner_respond_by TIMESTAMP;
      ALTER TABLE warranty_claims ADD COLUMN IF NOT EXISTS partner_taken_at TIMESTAMP;
      ALTER TABLE warranty_claims ADD COLUMN IF NOT EXISTS partner_technician_id INTEGER REFERENCES employees(id);
      ALTER TABLE warranty_claims ADD COLUMN IF NOT EXISTS partner_note TEXT;
      ALTER TABLE warranty_claims ADD COLUMN IF NOT EXISTS partner_charge_paise INTEGER;
      CREATE INDEX IF NOT EXISTS warranty_claims_partner_idx ON warranty_claims (partner_id, status) WHERE partner_id IS NOT NULL;
    `],

    // ── Phase 7: sell products — listings, split orders, settlement, reviews
    ['phase7: ledger types marketplace_sale', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'marketplace_sale';`],
    ['phase7: ledger types marketplace_commission', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'marketplace_commission';`],
    ['phase7: ledger types tcs', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'tcs';`],
    ['phase7: ledger types tds', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'tds';`],
    ['phase7: products listing columns', `
      ALTER TABLE products ADD COLUMN IF NOT EXISTS seller_partner_id INTEGER REFERENCES business_partners(id);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS listing_status TEXT NOT NULL DEFAULT 'live';
      ALTER TABLE products ADD COLUMN IF NOT EXISTS mrp INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS hsn_code TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS gst_percent NUMERIC(5,2);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS country_of_origin TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS manufacturer TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS net_quantity TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS return_window_days INTEGER NOT NULL DEFAULT 7;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_months INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_by TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS bis_number TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS wpc_eta TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS seller_sku TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS products_seller_idx ON products (seller_partner_id) WHERE seller_partner_id IS NOT NULL;
    `],
    ['phase7: business_partners seller columns', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS seller_tier TEXT NOT NULL DEFAULT 'new';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS seller_tier_locked BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS seller_score INTEGER;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS grievance_name TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS grievance_phone TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS grievance_email TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS return_policy TEXT;
    `],
    ['phase7: marketplace_commission', `
      CREATE TABLE IF NOT EXISTS marketplace_commission (
        product_category_id INTEGER PRIMARY KEY REFERENCES product_categories(id),
        percent NUMERIC(5,2) NOT NULL,
        min_paise INTEGER NOT NULL DEFAULT 0,
        updated_by INTEGER,
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `],
    ['phase7: seller_orders', `
      CREATE TABLE IF NOT EXISTS market_checkouts (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        product_order_id INTEGER REFERENCES product_orders(id),
        razorpay_order_id TEXT UNIQUE,
        razorpay_payment_id TEXT,
        amount_paise INTEGER NOT NULL,
        lines JSONB NOT NULL,
        address TEXT NOT NULL,
        pincode TEXT,
        customer_name TEXT,
        customer_phone TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT NOW(),
        paid_at TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS seller_orders (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        checkout_id INTEGER NOT NULL REFERENCES market_checkouts(id),
        product_order_id INTEGER REFERENCES product_orders(id),
        seller_partner_id INTEGER NOT NULL REFERENCES business_partners(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'placed',
        taxable_paise INTEGER NOT NULL,
        gst_paise INTEGER NOT NULL,
        total_paise INTEGER NOT NULL,
        commission_paise INTEGER NOT NULL DEFAULT 0,
        commission_gst_paise INTEGER NOT NULL DEFAULT 0,
        tcs_paise INTEGER NOT NULL DEFAULT 0,
        tds_paise INTEGER NOT NULL DEFAULT 0,
        ship_name TEXT, ship_phone TEXT, ship_address TEXT, ship_pincode TEXT,
        courier TEXT, tracking_id TEXT,
        confirmed_at TIMESTAMP, dispatched_at TIMESTAMP, delivered_at TIMESTAMP,
        cancelled_at TIMESTAMP, cancel_reason TEXT, cancelled_by TEXT,
        refund_paise INTEGER NOT NULL DEFAULT 0, refund_status TEXT, refund_reference TEXT,
        return_window_days INTEGER NOT NULL DEFAULT 7,
        settle_after TIMESTAMP, settled_at TIMESTAMP,
        invoice_document_id INTEGER REFERENCES tax_documents(id),
        credit_note_document_id INTEGER REFERENCES tax_documents(id),
        return_reason TEXT, return_requested_at TIMESTAMP, return_status TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (checkout_id, seller_partner_id)
      );
      CREATE INDEX IF NOT EXISTS seller_orders_seller_idx ON seller_orders (seller_partner_id, status);
      CREATE INDEX IF NOT EXISTS seller_orders_user_idx ON seller_orders (user_id);
      CREATE INDEX IF NOT EXISTS seller_orders_settle_idx ON seller_orders (settle_after) WHERE settled_at IS NULL;
      CREATE TABLE IF NOT EXISTS seller_order_items (
        id SERIAL PRIMARY KEY,
        seller_order_id INTEGER NOT NULL REFERENCES seller_orders(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id),
        name TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        unit_price_paise INTEGER NOT NULL,
        mrp_paise INTEGER,
        gst_rate NUMERIC(5,2) NOT NULL,
        hsn_code TEXT,
        taxable_paise INTEGER NOT NULL,
        tax_paise INTEGER NOT NULL,
        commission_paise INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS seller_order_events (
        id SERIAL PRIMARY KEY,
        seller_order_id INTEGER NOT NULL REFERENCES seller_orders(id) ON DELETE CASCADE,
        from_status TEXT, to_status TEXT NOT NULL,
        actor_type TEXT NOT NULL, actor_id INTEGER,
        note TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS seller_order_events_idx ON seller_order_events (seller_order_id, created_at);
    `],
    ['phase7: product_reviews', `
      CREATE TABLE IF NOT EXISTS product_reviews (
        id SERIAL PRIMARY KEY,
        seller_order_item_id INTEGER NOT NULL UNIQUE REFERENCES seller_order_items(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        seller_partner_id INTEGER NOT NULL REFERENCES business_partners(id),
        rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
        review TEXT,
        seller_reply TEXT,
        is_visible BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS product_reviews_product_idx ON product_reviews (product_id) WHERE is_visible;
      CREATE INDEX IF NOT EXISTS product_reviews_seller_idx ON product_reviews (seller_partner_id);
    `],
    ['phase7: config', `
      INSERT INTO platform_config (key, value, value_type, category, description, is_editable) VALUES
        ('BUSINESS_CONFIG.MARKETPLACE_COMMISSION_PERCENT', '10', 'number', 'BUSINESS_CONFIG', 'Default marketplace commission % on the pre-tax item price (per-category rates override)', TRUE),
        ('BUSINESS_CONFIG.MARKETPLACE_TCS_PERCENT', '0.5', 'number', 'BUSINESS_CONFIG', 'GST TCS (CGST s.52) on net taxable value of goods sold through the platform — confirm with the CA', TRUE),
        ('BUSINESS_CONFIG.MARKETPLACE_TDS_PERCENT', '0.1', 'number', 'BUSINESS_CONFIG', 'Income-tax TDS s.194-O on gross sales through the platform — confirm with the CA', TRUE),
        ('BUSINESS_CONFIG.MARKETPLACE_DISPATCH_SLA_HOURS', '48', 'number', 'BUSINESS_CONFIG', 'Hours a seller has to dispatch an order', TRUE)
      ON CONFLICT (key) DO NOTHING;
    `],

    // ── Follow-up: partner alerts
    ['alerts: hub_alerts', `
      CREATE TABLE IF NOT EXISTS hub_alerts (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT,
        ref_type TEXT,
        ref_id INTEGER,
        read_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS hub_alerts_bp_idx ON hub_alerts (business_partner_id, created_at DESC);
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS alert_prefs JSONB;
    `],
    ['pay links: ledger types online_collection', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'online_collection';`],
    ['pay links: ledger types gateway_fee', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'gateway_fee';`],
    ['store: ledger types store_penalty', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'store_penalty';`],
    ['store: fees, penalties, courier', `
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS gateway_fee_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS gateway_fee_gst_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS penalty_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS penalty_reason TEXT;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS penalty_waived_at TIMESTAMP;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS shipment_ref TEXT;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS parcel JSONB;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS courier_charge_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS courier_charge_gst_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS delhivery_pickup_name TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS installation_price_paise INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS installation_sac TEXT;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS installation_note TEXT;
      ALTER TABLE seller_order_items ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'goods';
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS installation_status TEXT;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS installed_at TIMESTAMP;
    `],
    ['field: hours, holidays, auto-assign', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_hours JSONB;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_auto_assign BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_auto_assign_minutes INTEGER NOT NULL DEFAULT 15;
      CREATE TABLE IF NOT EXISTS partner_holidays (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        reason TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS partner_holidays_bp_day_idx ON partner_holidays (business_partner_id, day);
    `],
    ['consignment: ledger type', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'consignment_sale';`],
    ['consignment: lots and draws', `
      CREATE TABLE IF NOT EXISTS consignment_lots (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        spare_part_id INTEGER NOT NULL REFERENCES spare_parts(id),
        quantity_offered INTEGER NOT NULL,
        quantity_received INTEGER NOT NULL DEFAULT 0,
        quantity_sold INTEGER NOT NULL DEFAULT 0,
        quantity_returned INTEGER NOT NULL DEFAULT 0,
        unit_payout_paise INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed',
        notes TEXT,
        review_note TEXT,
        received_at TIMESTAMP,
        received_by_admin_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS consignment_lots_bp_idx ON consignment_lots (business_partner_id);
      CREATE INDEX IF NOT EXISTS consignment_lots_part_idx ON consignment_lots (spare_part_id, status);
      CREATE TABLE IF NOT EXISTS consignment_draws (
        id SERIAL PRIMARY KEY,
        lot_id INTEGER NOT NULL REFERENCES consignment_lots(id) ON DELETE CASCADE,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        spare_part_id INTEGER NOT NULL,
        movement_id INTEGER NOT NULL,
        quantity INTEGER NOT NULL,
        unit_payout_paise INTEGER NOT NULL,
        amount_paise INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS consignment_draws_lot_move_idx ON consignment_draws (lot_id, movement_id);
      CREATE INDEX IF NOT EXISTS consignment_draws_bp_idx ON consignment_draws (business_partner_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS tax_documents_one_consignment ON tax_documents (issuer_partner_id, period_from) WHERE purpose = 'consignment' AND doc_kind <> 'credit_note';
    `],
    ['parts: customer approval requests', `
      CREATE TABLE IF NOT EXISTS part_requests (
        id SERIAL PRIMARY KEY,
        service_request_id INTEGER NOT NULL REFERENCES service_requests(id),
        employee_id INTEGER NOT NULL,
        customer_user_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        items JSONB NOT NULL,
        reason TEXT,
        parts_paise INTEGER NOT NULL DEFAULT 0,
        gst_paise INTEGER NOT NULL DEFAULT 0,
        total_paise INTEGER NOT NULL DEFAULT 0,
        earlier_warranty JSONB,
        customer_note TEXT,
        sent_at TIMESTAMP NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        decided_at TIMESTAMP,
        decided_by_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS part_requests_sr_idx ON part_requests (service_request_id, status);
    `],
    ['events: showcase (themes, gallery, page fields)', `
      ALTER TABLE event_packages ADD COLUMN IF NOT EXISTS photos JSONB;
      ALTER TABLE event_packages ADD COLUMN IF NOT EXISTS capacity INTEGER;
      ALTER TABLE event_packages ADD COLUMN IF NOT EXISTS show_on_page BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE event_packages ADD COLUMN IF NOT EXISTS max_qty INTEGER;
      ALTER TABLE event_enquiries ADD COLUMN IF NOT EXISTS selection JSONB;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS events_profile JSONB;
      CREATE TABLE IF NOT EXISTS event_themes (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        suitable_for TEXT,
        photos JSONB,
        price_paise INTEGER NOT NULL DEFAULT 0,
        sac TEXT NOT NULL DEFAULT '998596',
        gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_themes_bp_idx ON event_themes (business_partner_id);
      CREATE TABLE IF NOT EXISTS event_gallery (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        url TEXT NOT NULL,
        caption TEXT,
        theme_id INTEGER,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS event_gallery_bp_idx ON event_gallery (business_partner_id, sort_order);
    `],
    ['pay links: partner_pay_links', `
      CREATE TABLE IF NOT EXISTS partner_pay_links (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        ref_id INTEGER NOT NULL,
        customer_id INTEGER,
        description TEXT NOT NULL,
        amount_paise INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        razorpay_order_id TEXT,
        razorpay_payment_id TEXT,
        method TEXT,
        paid_at TIMESTAMP,
        fee_paise INTEGER NOT NULL DEFAULT 0,
        fee_gst_paise INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        created_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_pay_links_ref_idx ON partner_pay_links (kind, ref_id);
      CREATE INDEX IF NOT EXISTS partner_pay_links_bp_idx ON partner_pay_links (business_partner_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS partner_pay_links_order_idx ON partner_pay_links (razorpay_order_id) WHERE razorpay_order_id IS NOT NULL;
    `],
    ['celebrations: verticals', `
      INSERT INTO partner_verticals (code, name, description, sort_order) VALUES
        ('hall', 'Halls & Venues', 'Marriage halls, party halls, banquet spaces and lawns', 70),
        ('photography', 'Photography & Films', 'Wedding, event and portrait photographers and studios', 80)
      ON CONFLICT (code) DO NOTHING;
    `],
    ['celebrations: columns', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS venue_profile JSONB;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS portfolio_profile JSONB;
      ALTER TABLE event_packages ADD COLUMN IF NOT EXISTS is_addon BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE event_enquiries ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'event';
      ALTER TABLE event_enquiries ADD COLUMN IF NOT EXISTS basket_id INTEGER;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'event';
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'hub';
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS space_id INTEGER;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS slot TEXT;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS hold_expires_at TIMESTAMP;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS deposit_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS deposit_status TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS deposit_note TEXT;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS cancellation_policy JSONB;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS commission_percent NUMERIC(5,2);
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS commission_paise INTEGER;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS commission_gst_paise INTEGER;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS commission_charged_at TIMESTAMP;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMP;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS cancel_request_note TEXT;
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS review_prompted_at TIMESTAMP;
    `],
    ['celebrations: venue_spaces', `
      CREATE TABLE IF NOT EXISTS venue_spaces (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'hall',
        description TEXT,
        seated INTEGER,
        floating INTEGER,
        area_sqft INTEGER,
        photos JSONB,
        video_url TEXT,
        features JSONB,
        included TEXT,
        rates JSONB,
        sac TEXT NOT NULL DEFAULT '997212',
        gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS venue_spaces_bp_idx ON venue_spaces (business_partner_id);
    `],
    ['celebrations: booking_calendar', `
      CREATE TABLE IF NOT EXISTS booking_calendar (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        resource_kind TEXT NOT NULL,
        resource_id INTEGER NOT NULL,
        day TEXT NOT NULL,
        part TEXT NOT NULL,
        status TEXT NOT NULL,
        hold_expires_at TIMESTAMP,
        enquiry_id INTEGER,
        booking_id INTEGER,
        note TEXT,
        created_by_admin_user_id INTEGER,
        released_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS booking_calendar_bp_day_idx ON booking_calendar (business_partner_id, day);
      CREATE UNIQUE INDEX IF NOT EXISTS booking_calendar_live_slot_idx ON booking_calendar (business_partner_id, resource_kind, resource_id, day, part)
        WHERE status IN ('hold', 'booked', 'blocked');
      CREATE INDEX IF NOT EXISTS booking_calendar_hold_idx ON booking_calendar (hold_expires_at) WHERE status = 'hold';
    `],
    ['celebrations: partner_listings', `
      CREATE TABLE IF NOT EXISTS partner_listings (
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        review_note TEXT,
        submitted_at TIMESTAMP,
        reviewed_at TIMESTAMP,
        reviewed_by_admin_id INTEGER,
        featured BOOLEAN NOT NULL DEFAULT FALSE,
        commission_percent NUMERIC(5,2),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (business_partner_id, kind)
      );
    `],
    ['celebrations: portfolio', `
      CREATE TABLE IF NOT EXISTS portfolio_albums (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        story TEXT,
        location TEXT,
        event_date TEXT,
        category TEXT NOT NULL DEFAULT 'wedding',
        cover_url TEXT,
        is_published BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS portfolio_albums_bp_idx ON portfolio_albums (business_partner_id, sort_order);
      CREATE TABLE IF NOT EXISTS portfolio_media (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        album_id INTEGER REFERENCES portfolio_albums(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        url TEXT NOT NULL,
        thumb_url TEXT,
        provider TEXT,
        width INTEGER,
        height INTEGER,
        duration_sec INTEGER,
        caption TEXT,
        featured BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS portfolio_media_bp_idx ON portfolio_media (business_partner_id, album_id, sort_order);
    `],
    ['celebrations: partner_reviews', `
      CREATE TABLE IF NOT EXISTS partner_reviews (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        booking_id INTEGER NOT NULL UNIQUE,
        reviewer_name TEXT NOT NULL,
        occasion TEXT,
        event_date TEXT,
        rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
        body TEXT,
        reply TEXT,
        replied_at TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'published',
        hidden_reason TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_reviews_bp_idx ON partner_reviews (business_partner_id, status);
    `],
    ['celebrations: celebration_baskets', `
      CREATE TABLE IF NOT EXISTS celebration_baskets (
        id SERIAL PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT,
        user_id INTEGER,
        occasion TEXT,
        event_date TEXT NOT NULL,
        guests INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `],
    ['celebrations: ledger types booking_commission', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'booking_commission';`],
    ['ftth: connection phone numbers', `
      CREATE TABLE IF NOT EXISTS ftth_connection_phones (
        id SERIAL PRIMARY KEY,
        connection_id INTEGER NOT NULL REFERENCES ftth_connections(id) ON DELETE CASCADE,
        phone TEXT NOT NULL,
        user_id INTEGER REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'active',
        reason TEXT,
        added_by_admin_id INTEGER,
        ended_at TIMESTAMP,
        ended_reason TEXT,
        ended_by_admin_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS ftth_conn_phones_conn_idx ON ftth_connection_phones (connection_id);
      CREATE UNIQUE INDEX IF NOT EXISTS ftth_conn_phones_one_active_idx ON ftth_connection_phones (connection_id) WHERE status = 'active';
    `],
    ['news: vertical', `
      INSERT INTO partner_verticals (code, name, description, sort_order) VALUES
        ('media', 'Newspapers & Media', 'Local newspapers and news publishers', 90)
      ON CONFLICT (code) DO NOTHING;
    `],
    ['news: tables', `
      CREATE TABLE IF NOT EXISTS news_papers (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL UNIQUE REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        language TEXT NOT NULL DEFAULT 'kannada',
        city TEXT,
        frequency TEXT NOT NULL DEFAULT 'daily',
        description TEXT,
        logo_url TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        review_note TEXT,
        archive_until TIMESTAMP,
        plan_reminded_for TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS news_editions (
        id SERIAL PRIMARY KEY,
        paper_id INTEGER NOT NULL REFERENCES news_papers(id) ON DELETE CASCADE,
        edition_date TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT 'Main edition',
        headline TEXT,
        page_count INTEGER NOT NULL DEFAULT 1,
        file_key TEXT,
        file_size INTEGER NOT NULL DEFAULT 0,
        preview_url TEXT,
        public_token TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'live',
        removed_reason TEXT,
        reads INTEGER NOT NULL DEFAULT 0,
        link_views INTEGER NOT NULL DEFAULT 0,
        notified_at TIMESTAMP,
        published_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS news_editions_paper_idx ON news_editions (paper_id, edition_date);
      CREATE UNIQUE INDEX IF NOT EXISTS news_editions_live_title_idx ON news_editions (paper_id, edition_date, lower(title)) WHERE status = 'live';
      CREATE TABLE IF NOT EXISTS news_follows (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        paper_id INTEGER NOT NULL REFERENCES news_papers(id) ON DELETE CASCADE,
        source TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (user_id, paper_id)
      );
      CREATE INDEX IF NOT EXISTS news_follows_paper_idx ON news_follows (paper_id);
      CREATE TABLE IF NOT EXISTS news_reads (
        user_id INTEGER NOT NULL,
        edition_id INTEGER NOT NULL REFERENCES news_editions(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (user_id, edition_id)
      );
      CREATE TABLE IF NOT EXISTS news_archive_plans (
        id SERIAL PRIMARY KEY,
        paper_id INTEGER NOT NULL REFERENCES news_papers(id) ON DELETE CASCADE,
        months INTEGER NOT NULL,
        amount_paise INTEGER NOT NULL,
        gst_paise INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'created',
        razorpay_order_id TEXT,
        razorpay_payment_id TEXT,
        starts_at TIMESTAMP,
        ends_at TIMESTAMP,
        invoice_document_id INTEGER,
        created_by_admin_user_id INTEGER,
        paid_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS news_archive_plans_order_idx ON news_archive_plans (razorpay_order_id) WHERE razorpay_order_id IS NOT NULL;
    `],
    ['accounts: deletion requests', `
      CREATE TABLE IF NOT EXISTS account_deletion_requests (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        role TEXT NOT NULL,
        reason_category TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        admin_note TEXT,
        decided_by_admin_id INTEGER,
        decided_at TIMESTAMP,
        source TEXT NOT NULL DEFAULT 'app',
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS account_deletion_requests_user_idx ON account_deletion_requests (user_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS account_deletion_requests_one_open_idx ON account_deletion_requests (user_id) WHERE status = 'pending';
    `],
    ['withdrawals: manual payout mode and reference', `
      ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS payout_mode TEXT;
      ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS payout_reference TEXT;
      ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS paid_by_admin_id INTEGER;
      ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP;
      CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_requests_payout_reference_idx ON withdrawal_requests (upper(payout_reference)) WHERE payout_reference IS NOT NULL;
    `],
    ['field: partner services and technician invites; plumbing and electrical', `
      CREATE TABLE IF NOT EXISTS partner_services (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        catalog_service_id INTEGER REFERENCES services(id),
        name TEXT NOT NULL,
        category TEXT,
        price_paise INTEGER,
        unit TEXT,
        description TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_services_bp_idx ON partner_services (business_partner_id);
      CREATE UNIQUE INDEX IF NOT EXISTS partner_services_bp_catalog_idx ON partner_services (business_partner_id, catalog_service_id);
      CREATE TABLE IF NOT EXISTS partner_technician_invites (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        expires_at TIMESTAMP NOT NULL,
        invited_by_admin_user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        accepted_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS partner_technician_invites_bp_idx ON partner_technician_invites (business_partner_id, status);
      INSERT INTO partner_verticals (code, name, description, sort_order) VALUES
        ('plumbing', 'Plumbing', 'Plumbers: leaks, fittings, bathroom and kitchen work, tanks and pumps.', 35),
        ('electrical', 'Electrical', 'Electricians: wiring, switchboards, fans and lights, inverters, earthing.', 36)
      ON CONFLICT (code) DO NOTHING;
    `],
    ['withdrawals: payout attempt', `
      ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS payout_attempt INTEGER NOT NULL DEFAULT 1;
    `],
    ['partners: technician commission', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_commission_type TEXT NOT NULL DEFAULT 'percent';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS field_commission_value NUMERIC(10,2) NOT NULL DEFAULT 20;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS partner_commission_type TEXT;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS partner_commission_value NUMERIC(10,2);
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS is_partner_owner BOOLEAN NOT NULL DEFAULT false;
    `],
    ['bookings: multi-day and follow-up', `
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS paused_until TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS pause_note TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS visit_log JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS follow_up_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS last_attempt_reason TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS attempts JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS prior_visit_pay_paise INTEGER NOT NULL DEFAULT 0;
    `],
    ['part requests: extra work', `
      ALTER TABLE part_requests ADD COLUMN IF NOT EXISTS work_items JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE part_requests ADD COLUMN IF NOT EXISTS work_paise INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE part_requests ADD COLUMN IF NOT EXISTS work_gst_paise INTEGER NOT NULL DEFAULT 0;
    `],
    ['bookings: admin cancel and close', `
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS cancelled_by_admin_id INTEGER;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS refund_paise INTEGER;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS visit_pay_paise INTEGER;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS closed_by_admin_id INTEGER;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS close_method TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS close_reference TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS close_note TEXT;
    `],
    ['bookings: the customer chooses a partner or a nearby expert', `
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS chosen_provider_type TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS chosen_partner_id INTEGER;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS chosen_expert_id INTEGER;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS choice_applied_at TIMESTAMP;
    `],
    ['partners: customer link and code', `
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS share_code TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS business_partners_share_code_idx ON business_partners (lower(share_code)) WHERE share_code IS NOT NULL;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS chosen_via TEXT;
    `],
    // Booking bands. Additive only: every existing category starts on
    // 'field_service' (what booking does today); staff set the rest in the
    // admin Service Catalog. No existing row is updated here.
    ['catalogue: booking bands', `
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS booking_band TEXT NOT NULL DEFAULT 'field_service';
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS inspection_fee INTEGER;
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS band_color TEXT;
      ALTER TABLE services ADD COLUMN IF NOT EXISTS booking_band TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS booking_band TEXT;
      DO $band$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_categories_booking_band_check') THEN
          ALTER TABLE service_categories ADD CONSTRAINT service_categories_booking_band_check
            CHECK (booking_band IN ('field_service','inspect_quote','consultation','digital_recharge','referral'));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'services_booking_band_check') THEN
          ALTER TABLE services ADD CONSTRAINT services_booking_band_check
            CHECK (booking_band IS NULL OR booking_band IN ('field_service','inspect_quote','consultation','digital_recharge','referral'));
        END IF;
      END $band$;
    `],
    // Home showcase: categories in admin order, with a yearly highlight. Additive;
    // every category starts with no highlight.
    ['catalogue: home showcase', `
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS tagline TEXT;
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS feature_on BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS feature_from TEXT;
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS feature_to TEXT;
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS feature_title TEXT;
      ALTER TABLE service_categories ADD COLUMN IF NOT EXISTS feature_subtitle TEXT;
    `],
    ['catalogue: referral enquiries', `
      CREATE TABLE IF NOT EXISTS service_enquiries (
        id SERIAL PRIMARY KEY,
        ref TEXT NOT NULL UNIQUE,
        user_id INTEGER NOT NULL REFERENCES users(id),
        catalog_service_id INTEGER REFERENCES services(id),
        category_id INTEGER REFERENCES service_categories(id),
        service_name TEXT NOT NULL,
        pincode TEXT,
        address TEXT,
        details TEXT NOT NULL,
        preferred_date TEXT,
        budget TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        partner_id INTEGER REFERENCES business_partners(id),
        notified_partner_ids JSONB NOT NULL DEFAULT '[]',
        taken_at TIMESTAMP,
        staff_due_at TIMESTAMP,
        staff_note TEXT,
        closed_reason TEXT,
        closed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS service_enquiries_user_idx ON service_enquiries (user_id);
      CREATE INDEX IF NOT EXISTS service_enquiries_status_idx ON service_enquiries (status);
      CREATE INDEX IF NOT EXISTS service_enquiries_partner_idx ON service_enquiries (partner_id);
    `],
    // A service's typical duration for the app's category page. Additive: a new
    // nullable column, no existing row touched; staff fill it in the catalogue.
    ['catalogue: service duration', `
      ALTER TABLE services ADD COLUMN IF NOT EXISTS duration_label TEXT;
    `],
    // Bookings staff make on a customer's call (call-booking.service.ts). New nullable columns; no row touched.
    ['bookings: booked by call', `
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS booked_via TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS booked_by_admin_id INTEGER;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS booking_note TEXT;
      CREATE INDEX IF NOT EXISTS service_requests_booked_via_idx ON service_requests (booked_via) WHERE booked_via IS NOT NULL;
    `],
    // Payment links for call bookings (call-booking.service.ts). New nullable columns; no row touched.
    ['bookings: payment links', `
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS payment_link_id TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS payment_link_url TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS payment_link_status TEXT;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS payment_link_expires_at TIMESTAMP;
      ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS payment_link_sends JSONB;
      CREATE INDEX IF NOT EXISTS service_requests_payment_link_idx ON service_requests (payment_link_id) WHERE payment_link_id IS NOT NULL;
    `],
    // Outside services staff connect in the admin (WhatsApp). A new table only.
    ['integrations: settings', `
      CREATE TABLE IF NOT EXISTS integration_settings (
        key TEXT PRIMARY KEY,
        config JSONB NOT NULL DEFAULT '{}',
        secret TEXT,
        updated_by INTEGER,
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `],
    // Home screen cards (shared/home-cards.ts). A new table only; staff create the sets.
    ['home screen: card sets', `
      CREATE TABLE IF NOT EXISTS home_card_sets (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        heading TEXT,
        schedule TEXT NOT NULL DEFAULT 'yearly',
        from_mmdd TEXT,
        to_mmdd TEXT,
        starts_on TEXT,
        ends_on TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT true,
        cards JSONB NOT NULL DEFAULT '[]',
        created_by INTEGER,
        updated_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `],
    // Travel planner (shared/travel.ts). New tables only. The starting regions,
    // places and pickup points go in once, while the tables are still empty;
    // after that staff own them in Admin → Travel. Map positions are approximate.
    ['travel: planner tables', `
      CREATE TABLE IF NOT EXISTS travel_regions (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        tagline TEXT,
        photo_key TEXT,
        photo_url TEXT,
        best_months JSONB NOT NULL DEFAULT '[]',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS travel_places (
        id SERIAL PRIMARY KEY,
        region_id INTEGER REFERENCES travel_regions(id),
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'nature',
        description TEXT,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        visit_minutes INTEGER NOT NULL DEFAULT 90,
        best_months JSONB NOT NULL DEFAULT '[]',
        featured BOOLEAN NOT NULL DEFAULT false,
        photo_url TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS travel_pickups (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS travel_trips (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        customer_user_id INTEGER REFERENCES users(id),
        contact_name TEXT NOT NULL,
        contact_phone TEXT NOT NULL,
        adults INTEGER NOT NULL DEFAULT 1,
        children INTEGER NOT NULL DEFAULT 0,
        trip_type TEXT NOT NULL DEFAULT 'round_trip',
        pickup_id INTEGER,
        pickup_text TEXT,
        drop_id INTEGER,
        drop_text TEXT,
        region_ids JSONB NOT NULL DEFAULT '[]',
        place_ids JSONB NOT NULL DEFAULT '[]',
        plan JSONB,
        pace TEXT NOT NULL DEFAULT 'balanced',
        start_date TEXT,
        days INTEGER,
        stay TEXT NOT NULL DEFAULT 'standard',
        rooms INTEGER,
        needs_cab BOOLEAN NOT NULL DEFAULT true,
        needs_guide BOOLEAN NOT NULL DEFAULT false,
        budget_per_person INTEGER,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        manager_admin_id INTEGER REFERENCES admin_users(id),
        manager_name TEXT,
        manager_phone TEXT,
        assigned_at TIMESTAMP,
        quote_amount INTEGER,
        quote_note TEXT,
        quoted_at TIMESTAMP,
        staff_note TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_trips_status_idx ON travel_trips(status);
      CREATE INDEX IF NOT EXISTS travel_trips_customer_idx ON travel_trips(customer_user_id);
      CREATE TABLE IF NOT EXISTS travel_trip_members (
        id SERIAL PRIMARY KEY,
        trip_id INTEGER NOT NULL REFERENCES travel_trips(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        phone TEXT,
        status TEXT NOT NULL DEFAULT 'invited',
        created_at TIMESTAMP DEFAULT NOW()
      );
    `],
    ['travel: starting places', `
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM travel_regions) THEN
          INSERT INTO travel_regions (name, tagline, photo_key, best_months, sort_order) VALUES
            ('Murdeshwar to Gokarna', 'Temples, beaches, backwaters and Netrani island', 'coast', '[10,11,12,1,2,3]', 1),
            ('Sirsi', 'Marikamba, Sahasralinga, Unchalli and Yana', 'sirsi', '[8,9,10,11,12,1,2]', 2),
            ('Yellapur', 'Magod, Sathodi and the Jenukallu sunset', 'yellapur', '[7,8,9,10,11,12]', 3),
            ('Dandeli', 'Kali river rafting, caves and the forest', 'dandeli', '[10,11,12,1,2,3,4,5]', 4),
            ('Mundgod', 'The Tibetan settlement and bird sanctuaries', 'mundgod', '[10,11,12,1,2,3]', 5),
            ('Karwar', 'Tagore beach, Devbagh and the Kali estuary', 'karwar', '[10,11,12,1,2,3]', 6);
          INSERT INTO travel_places (region_id, name, kind, description, lat, lng, visit_minutes, best_months, featured, sort_order) VALUES
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Murudeshwar Temple & Shiva statue', 'temple', 'The tall Shiva statue and temple tower on the sea.', 14.0943, 74.4848, 150, '[]', true, 1),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Netrani Island snorkelling & scuba', 'activity', 'Boat from Murdeshwar to coral reefs and clear water.', 14.0167, 74.3333, 300, '[11,12,1,2,3,4]', true, 2),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Idagunji Mahaganapati Temple', 'temple', 'A much-visited Ganapati temple near Honnavar.', 14.2346, 74.5085, 60, '[]', false, 3),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Apsarakonda Falls & beach', 'falls', 'A small falls and quiet beach by Honnavar.', 14.24, 74.431, 90, '[]', false, 4),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Sharavathi backwater boating', 'activity', 'Boat ride through the mangroves and islands of Honnavar.', 14.2799, 74.4439, 120, '[10,11,12,1,2,3]', true, 5),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Kasarkod Eco Beach', 'beach', 'Blue Flag beach, clean and calm.', 14.31, 74.431, 90, '[10,11,12,1,2,3]', false, 6),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Mirjan Fort', 'heritage', 'A laterite fort with moats near Kumta.', 14.4901, 74.4205, 60, '[]', false, 7),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Gokarna Mahabaleshwar Temple', 'temple', 'The Atmalinga temple on Gokarna beach.', 14.5479, 74.3188, 90, '[]', true, 8),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Om Beach', 'beach', 'The beach shaped like the Om symbol.', 14.5196, 74.3243, 120, '[10,11,12,1,2,3]', true, 9),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Kudle Beach', 'beach', 'Sunset beach with cafés, between Gokarna and Om beach.', 14.5326, 74.3175, 120, '[10,11,12,1,2,3]', false, 10),
            ((SELECT id FROM travel_regions WHERE photo_key = 'coast' ORDER BY id LIMIT 1), 'Half Moon & Paradise beach trek', 'activity', 'A coastal walk to two hidden beaches.', 14.5114, 74.3263, 180, '[10,11,12,1,2,3]', false, 11),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Marikamba Temple', 'temple', 'The goddess temple at the heart of Sirsi.', 14.6195, 74.8354, 60, '[]', true, 12),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Sahasralinga', 'heritage', 'A thousand lingas carved in the Shalmala river bed.', 14.68, 74.77, 90, '[11,12,1,2,3,4]', true, 13),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Unchalli Falls', 'falls', 'A 116 m drop of the Aghanashini, best after the rains.', 14.4, 74.74, 120, '[7,8,9,10,11,12]', true, 14),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Benne Hole Falls', 'falls', 'A forest trek to a tall, quiet waterfall.', 14.45, 74.65, 150, '[7,8,9,10,11,12]', false, 15),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Yana Rocks', 'nature', 'Two black limestone peaks in the forest.', 14.5917, 74.565, 180, '[10,11,12,1,2,3]', true, 16),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Swarnavalli Math, Sonda', 'culture', 'The old matha and temples at Sonda.', 14.7, 74.778, 60, '[]', false, 17),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Banavasi Madhukeshwara Temple', 'heritage', 'The Kadamba capital and its carved temple.', 14.5338, 75.0174, 90, '[]', false, 18),
            ((SELECT id FROM travel_regions WHERE photo_key = 'sirsi' ORDER BY id LIMIT 1), 'Shivaganga Falls', 'falls', 'Falls on the Sonda river, near Sirsi.', 14.74, 74.82, 120, '[7,8,9,10,11,12]', false, 19),
            ((SELECT id FROM travel_regions WHERE photo_key = 'yellapur' ORDER BY id LIMIT 1), 'Magod Falls', 'falls', 'The Bedti river falls 200 m in two steps.', 14.8608, 74.7656, 120, '[7,8,9,10,11,12]', true, 20),
            ((SELECT id FROM travel_regions WHERE photo_key = 'yellapur' ORDER BY id LIMIT 1), 'Jenukallu Gudda sunset point', 'viewpoint', 'A hilltop over the valley, for the sunset.', 14.845, 74.75, 90, '[]', true, 21),
            ((SELECT id FROM travel_regions WHERE photo_key = 'yellapur' ORDER BY id LIMIT 1), 'Sathodi Falls', 'falls', 'A wide falls in the forest, a short walk from the road.', 14.96, 74.62, 150, '[7,8,9,10,11,12]', true, 22),
            ((SELECT id FROM travel_regions WHERE photo_key = 'yellapur' ORDER BY id LIMIT 1), 'Kavadikere Lake', 'nature', 'A quiet lake and temple near Yellapur.', 14.91, 74.69, 60, '[]', false, 23),
            ((SELECT id FROM travel_regions WHERE photo_key = 'yellapur' ORDER BY id LIMIT 1), 'Shirle Falls', 'falls', 'A small falls off the Yellapur road.', 14.98, 74.67, 90, '[7,8,9,10,11,12]', false, 24),
            ((SELECT id FROM travel_regions WHERE photo_key = 'dandeli' ORDER BY id LIMIT 1), 'Kali river rafting', 'activity', 'White-water rafting on the Kali at Ganeshgudi.', 15.265, 74.55, 180, '[10,11,12,1,2,3,4,5]', true, 25),
            ((SELECT id FROM travel_regions WHERE photo_key = 'dandeli' ORDER BY id LIMIT 1), 'Syntheri Rocks', 'nature', 'The Kaneri river through a 300 ft granite rock.', 15.21, 74.58, 90, '[]', true, 26),
            ((SELECT id FROM travel_regions WHERE photo_key = 'dandeli' ORDER BY id LIMIT 1), 'Kavala Caves', 'nature', 'Limestone caves after a forest climb.', 15.285, 74.565, 150, '[10,11,12,1,2,3,4,5]', false, 27),
            ((SELECT id FROM travel_regions WHERE photo_key = 'dandeli' ORDER BY id LIMIT 1), 'Supa Dam viewpoint', 'viewpoint', 'The Supa reservoir from above.', 15.27, 74.52, 60, '[]', false, 28),
            ((SELECT id FROM travel_regions WHERE photo_key = 'dandeli' ORDER BY id LIMIT 1), 'Dandeli wildlife safari', 'activity', 'Jeep safari in the Dandeli-Anshi tiger reserve.', 15.249, 74.619, 180, '[10,11,12,1,2,3,4,5]', false, 29),
            ((SELECT id FROM travel_regions WHERE photo_key = 'mundgod' ORDER BY id LIMIT 1), 'Tibetan settlement & Drepung Monastery', 'culture', 'Monasteries, prayer halls and Tibetan food.', 14.925, 75.06, 180, '[]', true, 30),
            ((SELECT id FROM travel_regions WHERE photo_key = 'mundgod' ORDER BY id LIMIT 1), 'Attiveri Bird Sanctuary', 'nature', 'Migratory birds on the reservoir, winter mornings.', 15.03, 75.01, 120, '[11,12,1,2,3]', true, 31),
            ((SELECT id FROM travel_regions WHERE photo_key = 'mundgod' ORDER BY id LIMIT 1), 'Baachanaki Dam', 'nature', 'A reservoir picnic spot near Mundgod.', 14.98, 75.02, 60, '[]', false, 32),
            ((SELECT id FROM travel_regions WHERE photo_key = 'karwar' ORDER BY id LIMIT 1), 'Rabindranath Tagore Beach', 'beach', 'Karwar''s long town beach and promenade.', 14.8114, 74.1236, 90, '[10,11,12,1,2,3]', true, 33),
            ((SELECT id FROM travel_regions WHERE photo_key = 'karwar' ORDER BY id LIMIT 1), 'Devbagh Beach', 'beach', 'Beach and casuarina groves where the Kali meets the sea.', 14.856, 74.11, 150, '[10,11,12,1,2,3]', true, 34),
            ((SELECT id FROM travel_regions WHERE photo_key = 'karwar' ORDER BY id LIMIT 1), 'Sadashivgad Fort', 'heritage', 'A hill fort over the Kali river bridge.', 14.8433, 74.12, 60, '[]', false, 35);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM travel_pickups) THEN
          INSERT INTO travel_pickups (name, lat, lng, sort_order) VALUES ('Sirsi', 14.6195, 74.8354, 1), ('Kumta', 14.428, 74.418, 2), ('Honnavar', 14.2805, 74.444, 3), ('Bhatkal', 13.9853, 74.5553, 4), ('Murdeshwar', 14.0943, 74.4848, 5), ('Gokarna', 14.5479, 74.3188, 6), ('Karwar', 14.8136, 74.1295, 7), ('Yellapur', 14.9637, 74.7093, 8), ('Dandeli', 15.249, 74.619, 9), ('Mundgod', 14.9706, 75.0367, 10), ('Hubballi', 15.3647, 75.124, 11), ('Hubballi airport', 15.3617, 75.0849, 12), ('Goa airport (Dabolim)', 15.3808, 73.8314, 13), ('Goa airport (Mopa)', 15.744, 73.863, 14), ('Shivamogga', 13.9299, 75.5681, 15), ('Mangaluru', 12.9141, 74.856, 16);
        END IF;
        -- A ready-made role for travel managers, created once; staff edit it in Roles & Access.
        IF NOT EXISTS (SELECT 1 FROM admin_roles WHERE slug = 'travel_manager') THEN
          INSERT INTO admin_roles (slug, name, description, scope, is_system)
            VALUES ('travel_manager', 'Travel Manager', 'Handles trip requests: calls customers and sends quotations', 'staff', false);
          INSERT INTO admin_role_capabilities (role_id, capability)
            SELECT id, c FROM admin_roles, unnest(ARRAY['travel:manage', 'dashboard:view']) AS c WHERE slug = 'travel_manager';
        END IF;
      END $$;
    `],
    // Travel v2: the customer quotation and its 20% advance, travel partners and
    // the supplier prices a travel manager collects. New columns and tables only.
    ['travel: quotes, partners and advance', `
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS quote_valid_until TIMESTAMP;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS chosen_quote_id INTEGER;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS cost_amount INTEGER;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS advance_percent INTEGER;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS advance_amount INTEGER;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS advance_status TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS advance_paid_at TIMESTAMP;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS advance_payment_id TEXT;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS payment_link_id TEXT;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS payment_link_url TEXT;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS payment_link_status TEXT;
      CREATE TABLE IF NOT EXISTS travel_partners (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        kinds JSONB NOT NULL DEFAULT '[]',
        base_town TEXT,
        region_ids JSONB NOT NULL DEFAULT '[]',
        contact_name TEXT,
        phone TEXT,
        notes TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS travel_trip_quotes (
        id SERIAL PRIMARY KEY,
        trip_id INTEGER NOT NULL REFERENCES travel_trips(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        partner_id INTEGER REFERENCES travel_partners(id),
        label TEXT NOT NULL,
        covers TEXT,
        amount INTEGER,
        status TEXT NOT NULL DEFAULT 'asked',
        note TEXT,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_trip_quotes_trip_idx ON travel_trip_quotes(trip_id);
      CREATE INDEX IF NOT EXISTS travel_trips_link_idx ON travel_trips(payment_link_id);
    `],
    // Trip day and safety (shared/safety.ts). New columns and tables only.
    ['safety: trip team, pickup code, safety desk', `
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS start_code TEXT;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS ended_at TIMESTAMP;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMP;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS late_alert_at TIMESTAMP;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS emergency_contacts JSONB DEFAULT '[]';
      CREATE TABLE IF NOT EXISTS travel_trip_team (
        id SERIAL PRIMARY KEY,
        trip_id INTEGER NOT NULL REFERENCES travel_trips(id) ON DELETE CASCADE,
        day INTEGER,
        role TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'partner',
        employee_id INTEGER REFERENCES employees(id),
        partner_id INTEGER REFERENCES travel_partners(id),
        name TEXT NOT NULL,
        phone TEXT,
        photo_url TEXT,
        vehicle TEXT,
        plate TEXT,
        place TEXT,
        time TEXT,
        docs JSONB NOT NULL DEFAULT '{}',
        doc_override TEXT,
        driver_token TEXT UNIQUE,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_trip_team_trip_idx ON travel_trip_team(trip_id);
      CREATE TABLE IF NOT EXISTS safety_incidents (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        category TEXT,
        context TEXT NOT NULL,
        trip_id INTEGER REFERENCES travel_trips(id),
        service_request_id INTEGER REFERENCES service_requests(id),
        reporter_user_id INTEGER REFERENCES users(id),
        subject JSONB,
        description TEXT,
        lat DOUBLE PRECISION,
        lng DOUBLE PRECISION,
        live_token TEXT UNIQUE,
        live_until TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'open',
        escalated_at TIMESTAMP,
        acknowledged_at TIMESTAMP,
        acknowledged_by INTEGER,
        resolved_at TIMESTAMP,
        resolved_by INTEGER,
        action TEXT,
        note TEXT,
        paused JSONB,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS safety_incidents_status_idx ON safety_incidents(status);
      CREATE INDEX IF NOT EXISTS safety_incidents_trip_idx ON safety_incidents(trip_id);
      CREATE TABLE IF NOT EXISTS safety_pings (
        id SERIAL PRIMARY KEY,
        incident_id INTEGER NOT NULL REFERENCES safety_incidents(id) ON DELETE CASCADE,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        accuracy DOUBLE PRECISION,
        at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS safety_pings_incident_idx ON safety_pings(incident_id);
    `],
    // The Travel Manager role gets the Safety desk once (staff can remove it after).
    ['safety: travel manager access', `
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM integration_settings WHERE key = 'migration:travel_manager_safety') THEN
          INSERT INTO admin_role_capabilities (role_id, capability)
            SELECT id, 'safety:manage' FROM admin_roles WHERE slug = 'travel_manager'
            ON CONFLICT DO NOTHING;
          INSERT INTO integration_settings (key, config) VALUES ('migration:travel_manager_safety', '{"done": true}');
        END IF;
      END $$;
    `],
    // Dispute ledger types (additive; existing rows untouched).
    ['dispute: ledger type dispute_hold', `ALTER TYPE wallet_transaction_type ADD VALUE IF NOT EXISTS 'dispute_hold';`],
    ['dispute: ledger type dispute_release', `ALTER TYPE wallet_transaction_type ADD VALUE IF NOT EXISTS 'dispute_release';`],
    ['dispute: ledger type dispute_takeback', `ALTER TYPE wallet_transaction_type ADD VALUE IF NOT EXISTS 'dispute_takeback';`],
    // Trip tracking (Phase 2) and ratings, scores and partner payments (Phase 3). New columns and tables only.
    ['travel: tracking, ratings, payouts', `
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS last_lat DOUBLE PRECISION;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS last_lng DOUBLE PRECISION;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS last_ping_at TIMESTAMP;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS last_ping_source TEXT;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS family_token TEXT UNIQUE;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS checked_place_ids JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS live_alerts JSONB NOT NULL DEFAULT '{}';
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS rated_at TIMESTAMP;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS balance_received INTEGER;
      ALTER TABLE travel_trips ADD COLUMN IF NOT EXISTS balance_method TEXT;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP;
      CREATE TABLE IF NOT EXISTS travel_trip_pings (
        id SERIAL PRIMARY KEY,
        trip_id INTEGER NOT NULL REFERENCES travel_trips(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        team_member_id INTEGER,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        accuracy DOUBLE PRECISION,
        speed DOUBLE PRECISION,
        at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_trip_pings_trip_at_idx ON travel_trip_pings(trip_id, at);
      CREATE TABLE IF NOT EXISTS travel_ratings (
        id SERIAL PRIMARY KEY,
        trip_id INTEGER NOT NULL REFERENCES travel_trips(id) ON DELETE CASCADE,
        team_member_id INTEGER,
        role TEXT NOT NULL,
        name TEXT NOT NULL,
        employee_id INTEGER,
        partner_id INTEGER,
        phone TEXT,
        stars INTEGER NOT NULL,
        tags JSONB NOT NULL DEFAULT '[]',
        comment TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_ratings_trip_idx ON travel_ratings(trip_id);
      CREATE INDEX IF NOT EXISTS travel_ratings_partner_idx ON travel_ratings(partner_id);
      CREATE TABLE IF NOT EXISTS travel_trip_payouts (
        id SERIAL PRIMARY KEY,
        trip_id INTEGER NOT NULL REFERENCES travel_trips(id) ON DELETE CASCADE,
        partner_id INTEGER REFERENCES travel_partners(id),
        team_member_id INTEGER,
        payee TEXT NOT NULL,
        amount INTEGER NOT NULL,
        method TEXT NOT NULL DEFAULT 'upi',
        reference TEXT,
        note TEXT,
        paid_on TEXT,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_trip_payouts_trip_idx ON travel_trip_payouts(trip_id);
    `],
    // Store v2 (product sales): server cart, stock holds during payment, idempotent checkout,
    // UniteFix as its own seller (seller_partner_id NULL). New tables, new columns and a
    // relaxed NOT NULL only; no existing row is changed.
    ['store v2: cart, holds, idempotent checkout', `
      ALTER TABLE market_checkouts ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
      ALTER TABLE market_checkouts ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'cart';
      ALTER TABLE market_checkouts ADD COLUMN IF NOT EXISTS ship_state_code TEXT;
      ALTER TABLE market_checkouts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;
      ALTER TABLE market_checkouts ADD COLUMN IF NOT EXISTS failure_reason TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS market_checkouts_user_idem_idx ON market_checkouts(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS market_checkouts_status_created_idx ON market_checkouts(status, created_at);
      CREATE INDEX IF NOT EXISTS market_checkouts_user_status_idx ON market_checkouts(user_id, status);

      ALTER TABLE seller_orders ALTER COLUMN seller_partner_id DROP NOT NULL;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS ship_state_code TEXT;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS receipt_voucher_document_id INTEGER REFERENCES tax_documents(id);
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS refund_voucher_document_id INTEGER REFERENCES tax_documents(id);
      CREATE INDEX IF NOT EXISTS seller_orders_user_created_idx ON seller_orders(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS seller_orders_seller_status_idx ON seller_orders(seller_partner_id, status);
      CREATE INDEX IF NOT EXISTS seller_orders_checkout_idx ON seller_orders(checkout_id);
      ALTER TABLE seller_order_items ADD COLUMN IF NOT EXISTS variant_id INTEGER REFERENCES product_variants(id);
      ALTER TABLE seller_order_items ADD COLUMN IF NOT EXISTS variant_label TEXT;
      ALTER TABLE product_reviews ALTER COLUMN seller_partner_id DROP NOT NULL;

      CREATE TABLE IF NOT EXISTS store_cart_lines (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        variant_id INTEGER REFERENCES product_variants(id) ON DELETE CASCADE,
        quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
        price_paise_seen INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS store_cart_lines_user_item_idx ON store_cart_lines(user_id, product_id, COALESCE(variant_id, 0));

      CREATE TABLE IF NOT EXISTS store_stock_reservations (
        id SERIAL PRIMARY KEY,
        checkout_id INTEGER NOT NULL REFERENCES market_checkouts(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id),
        variant_id INTEGER REFERENCES product_variants(id),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        status TEXT NOT NULL DEFAULT 'held',
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        released_at TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS store_reservations_item_held_idx ON store_stock_reservations(product_id, COALESCE(variant_id, 0)) WHERE status = 'held';
      CREATE INDEX IF NOT EXISTS store_reservations_checkout_idx ON store_stock_reservations(checkout_id);
      CREATE INDEX IF NOT EXISTS store_reservations_expiry_idx ON store_stock_reservations(expires_at) WHERE status = 'held';
    `],
    // Partner platform: identity checks (Cashfree + by hand), payout settings per partner,
    // payout requests, food sellers. New tables, new columns with defaults, one new vertical row.
    ['partner platform: checks, payouts, food', `
      CREATE TABLE IF NOT EXISTS partner_verification_checks (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        "check" TEXT NOT NULL,
        subject TEXT,
        status TEXT NOT NULL,
        method TEXT NOT NULL,
        name_found TEXT,
        name_match TEXT,
        valid_until TEXT,
        reference TEXT,
        detail JSONB,
        note TEXT,
        document_id INTEGER,
        checked_by_admin_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_checks_bp_check_idx ON partner_verification_checks(business_partner_id, "check", created_at);

      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS auto_approved_at TIMESTAMP;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS payout_schedule TEXT NOT NULL DEFAULT 'weekly';
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS payout_auto_limit_paise INTEGER;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS payout_min_paise INTEGER NOT NULL DEFAULT 10000;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS payouts_on_hold BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS payout_hold_reason TEXT;
      ALTER TABLE settlement_runs ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'staff';

      CREATE TABLE IF NOT EXISTS partner_payout_requests (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        requested_by_admin_user_id INTEGER,
        note TEXT,
        status TEXT NOT NULL DEFAULT 'requested',
        settlement_run_id INTEGER REFERENCES settlement_runs(id),
        decided_by_admin_id INTEGER,
        decided_at TIMESTAMP,
        decision_note TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      -- One open request per partner at a time.
      CREATE UNIQUE INDEX IF NOT EXISTS partner_payout_requests_open_idx ON partner_payout_requests(business_partner_id) WHERE status = 'requested';

      INSERT INTO partner_verticals (code, name, description, sort_order) VALUES
        ('food', 'Food & Groceries', 'Home-made food, regional spices, dry fruits and nuts, packed food', 100)
      ON CONFLICT (code) DO NOTHING;
    `],
    // Travel partners in the Hub. The ledger value in a block of its own (ALTER TYPE … ADD VALUE).
    ['travel: ledger type travel_job', `ALTER TYPE bp_ledger_entry_type ADD VALUE IF NOT EXISTS 'travel_job';`],
    ['travel: partners in the Hub, fleet, assignments', `
      ALTER TABLE travel_partners ADD COLUMN IF NOT EXISTS business_partner_id INTEGER UNIQUE REFERENCES business_partners(id);
      ALTER TABLE travel_trip_quotes ADD COLUMN IF NOT EXISTS responded_at TIMESTAMP;
      ALTER TABLE travel_trip_quotes ADD COLUMN IF NOT EXISTS responded_by_admin_user_id INTEGER;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS partner_status TEXT;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS partner_responded_at TIMESTAMP;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS partner_decline_reason TEXT;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS partner_amount INTEGER;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS earning_posted_at TIMESTAMP;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS fleet_driver_id INTEGER;
      ALTER TABLE travel_trip_team ADD COLUMN IF NOT EXISTS fleet_vehicle_id INTEGER;
      CREATE INDEX IF NOT EXISTS travel_trip_team_partner_idx ON travel_trip_team(partner_id);
      CREATE TABLE IF NOT EXISTS travel_fleet_drivers (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        name TEXT NOT NULL, phone TEXT NOT NULL, photo_url TEXT,
        dl_number TEXT NOT NULL, dob TEXT,
        dl_status TEXT NOT NULL DEFAULT 'unverified', dl_valid_until TEXT, dl_name_at_rto TEXT,
        dl_checked_at TIMESTAMP, dl_check_method TEXT, dl_check_note TEXT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_fleet_drivers_bp_idx ON travel_fleet_drivers(business_partner_id);
      CREATE TABLE IF NOT EXISTS travel_fleet_vehicles (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        reg_no TEXT NOT NULL, model TEXT NOT NULL, seats INTEGER NOT NULL,
        rc_status TEXT NOT NULL DEFAULT 'unverified', rc_valid_until TEXT, insurance_upto TEXT, permit_upto TEXT, rc_owner TEXT,
        rc_checked_at TIMESTAMP, rc_check_method TEXT, rc_check_note TEXT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS travel_fleet_vehicles_bp_idx ON travel_fleet_vehicles(business_partner_id);
      CREATE UNIQUE INDEX IF NOT EXISTS travel_fleet_vehicles_bp_reg_idx ON travel_fleet_vehicles(business_partner_id, reg_no);
      INSERT INTO partner_verticals (code, name, description, sort_order) VALUES
        ('travel', 'Travel', 'Cab and tempo operators, hotels and homestays, guides, boating and adventure activities', 110)
      ON CONFLICT (code) DO NOTHING;
    `],
    // India Post for store parcels: weight and size on products, carrier and tracking on orders,
    // the event history, allocated article-number ranges and a pincode cache. Additive only.
    ['store: India Post shipping', `
      ALTER TABLE products ADD COLUMN IF NOT EXISTS weight_grams INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS package_length_cm INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS package_width_cm INTEGER;
      ALTER TABLE products ADD COLUMN IF NOT EXISTS package_height_cm INTEGER;
      ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS weight_grams INTEGER;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS carrier TEXT;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS tracking_status TEXT;
      ALTER TABLE seller_orders ADD COLUMN IF NOT EXISTS tracking_updated_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS seller_orders_carrier_open_idx ON seller_orders(carrier, status) WHERE carrier IS NOT NULL;
      CREATE TABLE IF NOT EXISTS india_post_barcode_series (
        id SERIAL PRIMARY KEY,
        prefix TEXT NOT NULL,
        first_serial INTEGER NOT NULL,
        last_serial INTEGER NOT NULL,
        next_serial INTEGER NOT NULL,
        product TEXT NOT NULL DEFAULT 'SP',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        note TEXT,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS store_shipment_events (
        id SERIAL PRIMARY KEY,
        seller_order_id INTEGER NOT NULL REFERENCES seller_orders(id) ON DELETE CASCADE,
        carrier TEXT NOT NULL,
        article_number TEXT NOT NULL,
        code TEXT,
        description TEXT NOT NULL,
        status TEXT,
        office TEXT,
        event_at TIMESTAMP NOT NULL,
        source TEXT NOT NULL,
        raw JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS store_shipment_events_order_idx ON store_shipment_events(seller_order_id, event_at);
      CREATE UNIQUE INDEX IF NOT EXISTS store_shipment_events_uniq ON store_shipment_events(seller_order_id, event_at, description);
      CREATE TABLE IF NOT EXISTS india_post_pincodes (
        pincode TEXT PRIMARY KEY,
        state_name TEXT,
        city TEXT,
        deliverable BOOLEAN NOT NULL,
        office_id TEXT,
        offices JSONB,
        fetched_at TIMESTAMP DEFAULT NOW()
      );
    `],
    // Temporary passwords: a Hub login given one must choose its own before anything else.
    // Existing logins keep false (nothing is forced on anyone already signed up).
    ['hub: must change temporary password', `
      ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP;
    `],
    // Partner earnings: one place for what UniteFix takes from each kind of partner.
    // New table and one new column; no existing rate or row is changed.
    ['partners: fee rules', `
      CREATE TABLE IF NOT EXISTS partner_fee_rules (
        id SERIAL PRIMARY KEY,
        stream TEXT NOT NULL,
        business_partner_id INTEGER REFERENCES business_partners(id),
        ftth_operator_id INTEGER,
        kind TEXT NOT NULL,
        percent NUMERIC(6,3),
        fixed_paise INTEGER,
        min_paise INTEGER,
        max_paise INTEGER,
        effective_from TIMESTAMP NOT NULL,
        note TEXT,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_fee_rules_lookup_idx ON partner_fee_rules(stream, business_partner_id, ftth_operator_id, effective_from);
      ALTER TABLE event_bookings ADD COLUMN IF NOT EXISTS commission_rule JSONB;
    `],
    // Paper Pro: trial, alert limits, breaking news, the paper's ads, reader events. Additive only.
    ['news: paper pro', `
      ALTER TABLE news_papers ADD COLUMN IF NOT EXISTS pro_trial_started_at TIMESTAMP;
      ALTER TABLE news_papers ADD COLUMN IF NOT EXISTS pro_trial_ends_at TIMESTAMP;
      ALTER TABLE news_papers ADD COLUMN IF NOT EXISTS pro_trial_reminded INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE news_papers ADD COLUMN IF NOT EXISTS alert_daily_limit INTEGER;
      ALTER TABLE news_follows ADD COLUMN IF NOT EXISTS alerts_muted BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE TABLE IF NOT EXISTS news_alerts (
        id SERIAL PRIMARY KEY,
        paper_id INTEGER NOT NULL REFERENCES news_papers(id) ON DELETE CASCADE,
        headline TEXT NOT NULL,
        body TEXT,
        image_url TEXT,
        edition_id INTEGER,
        status TEXT NOT NULL DEFAULT 'live',
        removed_reason TEXT,
        recipients INTEGER NOT NULL DEFAULT 0,
        opens INTEGER NOT NULL DEFAULT 0,
        reports INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS news_alerts_paper_idx ON news_alerts(paper_id, created_at);
      CREATE TABLE IF NOT EXISTS news_alert_reports (
        alert_id INTEGER NOT NULL REFERENCES news_alerts(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        reason TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (alert_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS news_ads (
        id SERIAL PRIMARY KEY,
        paper_id INTEGER NOT NULL REFERENCES news_papers(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        advertiser TEXT,
        image_url TEXT NOT NULL,
        link_url TEXT,
        phone TEXT,
        whatsapp TEXT,
        starts_on TEXT NOT NULL,
        ends_on TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        removed_reason TEXT,
        views INTEGER NOT NULL DEFAULT 0,
        taps INTEGER NOT NULL DEFAULT 0,
        calls INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS news_ads_paper_idx ON news_ads(paper_id, status);
      CREATE TABLE IF NOT EXISTS news_events (
        id SERIAL PRIMARY KEY,
        paper_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        edition_id INTEGER,
        alert_id INTEGER,
        ad_id INTEGER,
        user_id INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS news_events_paper_idx ON news_events(paper_id, kind, created_at);
    `],
    // Newspapers: an edition can be scheduled to go live at a chosen time. Additive only.
    ['news: scheduled editions', `
      ALTER TABLE news_editions ADD COLUMN IF NOT EXISTS release_at TIMESTAMP;
      CREATE INDEX IF NOT EXISTS news_editions_release_idx ON news_editions(release_at) WHERE status = 'scheduled';
    `],
    // Shop: delivery addresses saved on the customer's account. Additive only.
    ['store: saved delivery addresses', `
      CREATE TABLE IF NOT EXISTS store_addresses (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        line1 TEXT NOT NULL,
        line2 TEXT,
        city TEXT NOT NULL,
        pincode TEXT NOT NULL,
        state_code TEXT NOT NULL,
        last_used_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS store_addresses_user_idx ON store_addresses(user_id);
    `],
    ['partner bank change requests', `
      CREATE TABLE IF NOT EXISTS partner_bank_change_requests (
        id SERIAL PRIMARY KEY,
        business_partner_id INTEGER NOT NULL REFERENCES business_partners(id) ON DELETE CASCADE,
        beneficiary_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        ifsc TEXT NOT NULL,
        reason TEXT NOT NULL,
        proof_url TEXT NOT NULL,
        proof_file_name TEXT,
        check_status TEXT,
        check_name_at_bank TEXT,
        check_reference TEXT,
        previous_last4 TEXT,
        previous_ifsc TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        requested_by_admin_user_id INTEGER,
        decided_by_admin_id INTEGER,
        decided_at TIMESTAMP,
        decision_note TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS partner_bank_change_requests_bp_idx ON partner_bank_change_requests(business_partner_id, id);
      CREATE UNIQUE INDEX IF NOT EXISTS partner_bank_change_requests_one_open ON partner_bank_change_requests(business_partner_id) WHERE status = 'pending';
    `],
    // Security 3.1, stage 1: encrypted copies of identity and bank numbers.
    // Additive only — the existing columns are untouched. <col>_enc holds the
    // AES-256-GCM copy (server/lib/pii-box.ts; the key is never in the DB),
    // <col>_hash the lookup fingerprint. Filled by PiiSeal only when switched
    // on (PII_SEAL=1). The guard trigger keeps a copy from going stale: any
    // write that changes the plain value without also writing its copy blanks
    // the copy, and PiiSeal seals it again.
    ['pii encrypted copies', `
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS aadhaar_number_enc TEXT;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS aadhaar_number_hash TEXT;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS pan_number_enc TEXT;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS pan_number_hash TEXT;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_account_number_enc TEXT;
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_account_number_hash TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS pan_enc TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS pan_hash TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS bank_account_number_enc TEXT;
      ALTER TABLE business_partners ADD COLUMN IF NOT EXISTS bank_account_number_hash TEXT;
      ALTER TABLE partner_bank_change_requests ADD COLUMN IF NOT EXISTS account_number_enc TEXT;
      ALTER TABLE partner_bank_change_requests ADD COLUMN IF NOT EXISTS account_number_hash TEXT;

      CREATE OR REPLACE FUNCTION pii_copy_guard() RETURNS trigger AS $$
      DECLARE
        n jsonb := to_jsonb(NEW);
        o jsonb := to_jsonb(OLD);
        col text;
      BEGIN
        FOREACH col IN ARRAY TG_ARGV LOOP
          IF (n -> col) IS DISTINCT FROM (o -> col)
             AND (n -> (col || '_enc')) IS NOT DISTINCT FROM (o -> (col || '_enc')) THEN
            n := n || jsonb_build_object(col || '_enc', NULL, col || '_hash', NULL);
          END IF;
        END LOOP;
        NEW := jsonb_populate_record(NEW, n);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS employees_pii_copy_guard ON employees;
      CREATE TRIGGER employees_pii_copy_guard BEFORE UPDATE ON employees
        FOR EACH ROW EXECUTE FUNCTION pii_copy_guard('aadhaar_number', 'pan_number', 'bank_account_number');
      DROP TRIGGER IF EXISTS business_partners_pii_copy_guard ON business_partners;
      CREATE TRIGGER business_partners_pii_copy_guard BEFORE UPDATE ON business_partners
        FOR EACH ROW EXECUTE FUNCTION pii_copy_guard('pan', 'bank_account_number');
      DROP TRIGGER IF EXISTS partner_bank_change_requests_pii_copy_guard ON partner_bank_change_requests;
      CREATE TRIGGER partner_bank_change_requests_pii_copy_guard BEFORE UPDATE ON partner_bank_change_requests
        FOR EACH ROW EXECUTE FUNCTION pii_copy_guard('account_number');
    `],
    // Security 3.1, stage 2: Aadhaar is kept as its last four digits only
    // (decided 15 Dec 2026). Filled by PiiSeal; the full numbers are removed in stage 3.
    ['aadhaar last four', `
      ALTER TABLE employees ADD COLUMN IF NOT EXISTS aadhaar_last4 TEXT;
    `],
];

export async function runHubMigrations(client: PoolClient): Promise<void> {
    let failed = 0;
    for (const [name, sql] of BLOCKS) {
        try {
            await client.query(sql);
        } catch (err: any) {
            failed++;
            console.error(`[DB] Hub migration "${name}" failed: ${err.message}`);
        }
    }
    console.log(failed ? `[DB] Hub migrations: ${failed} block(s) failed` : '[DB] Hub migrations verified');
}

