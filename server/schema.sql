-- RentFlow schema. Money is numeric(14,2); every row belongs to one account (a landlord company or property-management agency).
CREATE TABLE IF NOT EXISTS plans (code text PRIMARY KEY, name text NOT NULL, max_units integer NOT NULL, max_owners integer NOT NULL, price_month integer NOT NULL, active boolean NOT NULL DEFAULT true);
-- Placeholder prices in KES, not market-validated. Change with PATCH /api/platform/plans/:code.
INSERT INTO plans(code,name,max_units,max_owners,price_month) VALUES ('starter','Starter',20,3,2500),('standard','Standard',100,20,8000),('pro','Pro',500,1000,25000) ON CONFLICT (code) DO NOTHING;
CREATE TABLE IF NOT EXISTS accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, plan_code text NOT NULL DEFAULT 'starter' REFERENCES plans(code),
  period_end timestamptz NOT NULL DEFAULT now() + interval '14 days', paid boolean NOT NULL DEFAULT false, is_demo boolean NOT NULL DEFAULT false,
  invoice_seq integer NOT NULL DEFAULT 0, receipt_seq integer NOT NULL DEFAULT 0, request_seq integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS account_settings (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, legal_name text, address text, phone text, email text, receipt_footer text, privacy_notice text,
  invoice_lead_days integer NOT NULL DEFAULT 5, prorate_first_month boolean NOT NULL DEFAULT true, auto_invoices boolean NOT NULL DEFAULT false,
  auto_reminders boolean NOT NULL DEFAULT false, reminder_pre_days integer NOT NULL DEFAULT 3, reminder_overdue_days integer[] NOT NULL DEFAULT '{1,7,14}',
  escalate_after_days integer NOT NULL DEFAULT 30, auto_late_fees boolean NOT NULL DEFAULT false, owner_approval_threshold numeric(14,2) NOT NULL DEFAULT 0,
  retention_months_id_docs integer NOT NULL DEFAULT 0, sms_enabled boolean NOT NULL DEFAULT false, utility_due_days integer NOT NULL DEFAULT 14);
CREATE TABLE IF NOT EXISTS owners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, name text NOT NULL, email text, phone text,
  kra_pin_enc text, bank_details_enc text, mgmt_fee_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (mgmt_fee_pct >= 0 AND mgmt_fee_pct <= 100), notes text, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, name text NOT NULL, phone text, email text,
  id_type text, id_number_enc text, id_last3 text, emergency_name text, emergency_phone text, emergency_relation text, employer text,
  status text NOT NULL DEFAULT 'prospect' CHECK (status IN ('prospect','active','former')),
  screening_status text NOT NULL DEFAULT 'not_started' CHECK (screening_status IN ('not_started','in_progress','cleared','declined')), screening_notes text,
  consent_at timestamptz, consent_by uuid, consent_purpose text, notice_accepted_at timestamptz, email_ok boolean NOT NULL DEFAULT true, sms_ok boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tenant_references (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, name text NOT NULL, phone text, relation text, contacted boolean NOT NULL DEFAULT false, outcome text);
CREATE TABLE IF NOT EXISTS contractors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, name text NOT NULL, phone text, email text, trade text, notes text, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, name text NOT NULL, email text NOT NULL UNIQUE, password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','manager','agent','accountant','owner','tenant','contractor')), active boolean NOT NULL DEFAULT true,
  owner_id uuid REFERENCES owners(id), tenant_id uuid REFERENCES tenants(id), contractor_id uuid REFERENCES contractors(id),
  is_platform boolean NOT NULL DEFAULT false, must_change_password boolean NOT NULL DEFAULT false, password_changed_at timestamptz NOT NULL DEFAULT now(),
  mfa_enabled boolean NOT NULL DEFAULT false, mfa_secret_enc text, mfa_pending_enc text, mfa_last_step bigint, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS properties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, name text NOT NULL,
  kind text NOT NULL DEFAULT 'residential' CHECK (kind IN ('residential','commercial','mixed')), address text, town text, county text, description text, amenities text,
  value numeric(14,2), mgmt_fee_pct numeric(5,2) CHECK (mgmt_fee_pct IS NULL OR (mgmt_fee_pct >= 0 AND mgmt_fee_pct <= 100)), active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (account_id, name));
CREATE TABLE IF NOT EXISTS user_properties (user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE, PRIMARY KEY (user_id, property_id));
CREATE TABLE IF NOT EXISTS property_owners (
  property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE, owner_id uuid NOT NULL REFERENCES owners(id), share_pct numeric(5,2) NOT NULL CHECK (share_pct > 0 AND share_pct <= 100), PRIMARY KEY (property_id, owner_id));
CREATE TABLE IF NOT EXISTS buildings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE, name text NOT NULL, floors integer, UNIQUE (property_id, name));
CREATE TABLE IF NOT EXISTS units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  building_id uuid REFERENCES buildings(id), code text NOT NULL, kind text NOT NULL DEFAULT 'apartment', floor integer, bedrooms integer, bathrooms integer, size_sqm numeric(8,2),
  base_rent numeric(14,2) NOT NULL DEFAULT 0 CHECK (base_rent >= 0), deposit_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (deposit_amount >= 0),
  status text NOT NULL DEFAULT 'vacant' CHECK (status IN ('vacant','occupied','maintenance')), amenities text, pay_ref text NOT NULL, active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (property_id, code), UNIQUE (account_id, pay_ref));
CREATE TABLE IF NOT EXISTS leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, unit_id uuid NOT NULL REFERENCES units(id), tenant_id uuid NOT NULL REFERENCES tenants(id),
  start_date date NOT NULL, end_date date, rent_amount numeric(14,2) NOT NULL CHECK (rent_amount >= 0), deposit_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (deposit_amount >= 0),
  due_day integer NOT NULL DEFAULT 5 CHECK (due_day BETWEEN 1 AND 28), escalation_type text NOT NULL DEFAULT 'none' CHECK (escalation_type IN ('none','percent','fixed')),
  escalation_value numeric(14,2) NOT NULL DEFAULT 0, escalation_months integer NOT NULL DEFAULT 12 CHECK (escalation_months > 0), notice_days integer NOT NULL DEFAULT 30,
  late_fee_type text NOT NULL DEFAULT 'none' CHECK (late_fee_type IN ('none','fixed','percent')), late_fee_value numeric(14,2) NOT NULL DEFAULT 0, grace_days integer NOT NULL DEFAULT 5,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','active','ended','terminated')), terms text, approved_by uuid, approved_at timestamptz,
  renewal_of uuid REFERENCES leases(id), ended_on date, end_reason text, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), CHECK (end_date IS NULL OR end_date > start_date));
CREATE UNIQUE INDEX IF NOT EXISTS leases_one_active ON leases(unit_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS leases_tenant ON leases(tenant_id);
CREATE TABLE IF NOT EXISTS lease_charges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lease_id uuid NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'service' CHECK (kind IN ('service','water','garbage','security','parking','other')), description text NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount >= 0), active boolean NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS utility_rates (property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE, kind text NOT NULL CHECK (kind IN ('water','electricity')), rate numeric(14,4) NOT NULL CHECK (rate >= 0), fixed_charge numeric(14,2) NOT NULL DEFAULT 0, PRIMARY KEY (property_id, kind));
CREATE TABLE IF NOT EXISTS meter_readings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, unit_id uuid NOT NULL REFERENCES units(id), kind text NOT NULL CHECK (kind IN ('water','electricity')),
  reading numeric(14,3) NOT NULL CHECK (reading >= 0), read_on date NOT NULL, note text, billed_invoice_id uuid, recorded_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS meter_unit ON meter_readings(unit_id, kind, read_on);
CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, number integer NOT NULL, kind text NOT NULL DEFAULT 'rent' CHECK (kind IN ('rent','deposit','utility','other')),
  lease_id uuid REFERENCES leases(id), unit_id uuid REFERENCES units(id), tenant_id uuid NOT NULL REFERENCES tenants(id), period date, issue_date date NOT NULL DEFAULT current_date, due_date date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','void')), disputed boolean NOT NULL DEFAULT false, dispute_note text,
  total numeric(14,2) NOT NULL CHECK (total >= 0), paid numeric(14,2) NOT NULL DEFAULT 0 CHECK (paid >= 0), created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (account_id, number));
CREATE UNIQUE INDEX IF NOT EXISTS invoices_rent_period ON invoices(lease_id, period) WHERE kind = 'rent';
CREATE INDEX IF NOT EXISTS invoices_tenant ON invoices(tenant_id, due_date);
CREATE INDEX IF NOT EXISTS invoices_open ON invoices(account_id, status, due_date);
CREATE TABLE IF NOT EXISTS invoice_lines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('rent','service','utility','penalty','deposit','other')), description text NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount >= 0));
CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, tenant_id uuid REFERENCES tenants(id), unit_id uuid REFERENCES units(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0), method text NOT NULL CHECK (method IN ('mpesa','bank','cash','cheque','deposit','other')), reference text, received_on date NOT NULL DEFAULT current_date,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','stk','c2b','import','system')), status text NOT NULL DEFAULT 'unallocated' CHECK (status IN ('allocated','unallocated','void')),
  payer_phone text, bill_ref text, note text, disputed boolean NOT NULL DEFAULT false, recorded_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS payments_ref ON payments(account_id, method, reference) WHERE reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_tenant ON payments(tenant_id, received_on);
CREATE TABLE IF NOT EXISTS payment_allocations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE CASCADE, invoice_id uuid NOT NULL REFERENCES invoices(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0), created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS alloc_invoice ON payment_allocations(invoice_id);
CREATE TABLE IF NOT EXISTS receipts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, number integer NOT NULL,
  payment_id uuid NOT NULL UNIQUE REFERENCES payments(id), issued_at timestamptz NOT NULL DEFAULT now(), UNIQUE (account_id, number));
CREATE TABLE IF NOT EXISTS refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants(id), lease_id uuid REFERENCES leases(id),
  kind text NOT NULL CHECK (kind IN ('overpayment','deposit','other')), amount numeric(14,2) NOT NULL CHECK (amount > 0), method text NOT NULL CHECK (method IN ('mpesa','bank','cash','cheque','other')), reference text, reason text NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','paid','rejected')), requested_by uuid, approved_by uuid, created_at timestamptz NOT NULL DEFAULT now(), paid_on date);
CREATE TABLE IF NOT EXISTS deposit_ledger (id bigserial PRIMARY KEY, lease_id uuid NOT NULL REFERENCES leases(id), type text NOT NULL CHECK (type IN ('received','deduction','refund')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0), note text, ref_id uuid, created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS payment_promises (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants(id),
  invoice_id uuid REFERENCES invoices(id), promised_on date NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount > 0), note text, created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS reminders_log (id bigserial PRIMARY KEY, account_id uuid NOT NULL, tenant_id uuid NOT NULL, invoice_id uuid NOT NULL, channel text NOT NULL, kind text NOT NULL, offset_key text NOT NULL,
  ok boolean NOT NULL, detail text, sent_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS reminders_once ON reminders_log(invoice_id, kind, offset_key, channel);
CREATE TABLE IF NOT EXISTS escalations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id), days_overdue integer NOT NULL, status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')), note text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (invoice_id));
CREATE TABLE IF NOT EXISTS sla_policies (account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, priority text NOT NULL CHECK (priority IN ('low','medium','high','urgent')),
  response_min integer NOT NULL CHECK (response_min > 0), resolve_min integer NOT NULL CHECK (resolve_min > 0), PRIMARY KEY (account_id, priority));
CREATE TABLE IF NOT EXISTS maintenance_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, number integer NOT NULL, unit_id uuid NOT NULL REFERENCES units(id), tenant_id uuid REFERENCES tenants(id),
  title text NOT NULL, description text NOT NULL, category text NOT NULL DEFAULT 'General', priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')), location text,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','approved','assigned','in_progress','completed','closed','rejected','cancelled')),
  requested_by uuid, assignee_id uuid REFERENCES users(id), response_due timestamptz, resolve_due timestamptz, first_response_at timestamptz, resolved_at timestamptz,
  response_breached boolean NOT NULL DEFAULT false, breached boolean NOT NULL DEFAULT false, breached_assignee_id uuid, response_breach_assignee_id uuid, reject_reason text, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (account_id, number));
CREATE INDEX IF NOT EXISTS maint_open ON maintenance_requests(account_id, status);
CREATE TABLE IF NOT EXISTS maintenance_events (id bigserial PRIMARY KEY, request_id uuid NOT NULL REFERENCES maintenance_requests(id) ON DELETE CASCADE, account_id uuid NOT NULL, actor_id uuid, type text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS work_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, request_id uuid NOT NULL REFERENCES maintenance_requests(id), contractor_id uuid NOT NULL REFERENCES contractors(id),
  status text NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned','quoted','approved','in_progress','completed','rejected','cancelled')), quote_amount numeric(14,2), quote_note text,
  approval_required boolean NOT NULL DEFAULT false, approved_by uuid, approved_at timestamptz, scheduled_on date, completed_at timestamptz, final_cost numeric(14,2), cost_bearer text NOT NULL DEFAULT 'landlord' CHECK (cost_bearer IN ('landlord','tenant')),
  completion_note text, created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, property_id uuid NOT NULL REFERENCES properties(id), unit_id uuid REFERENCES units(id),
  category text NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount > 0), spent_on date NOT NULL, vendor text, note text, work_order_id uuid REFERENCES work_orders(id), created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, unit_id uuid NOT NULL REFERENCES units(id), lease_id uuid REFERENCES leases(id),
  kind text NOT NULL CHECK (kind IN ('move_in','move_out','routine')), inspected_on date NOT NULL, inspector_id uuid, keys_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','completed','acknowledged')), ack_name text, ack_at timestamptz, notes text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS inspection_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), inspection_id uuid NOT NULL REFERENCES inspections(id) ON DELETE CASCADE, area text NOT NULL, item text NOT NULL,
  condition text NOT NULL DEFAULT 'good' CHECK (condition IN ('good','fair','poor','damaged','missing')), note text, repair_cost numeric(14,2) NOT NULL DEFAULT 0 CHECK (repair_cost >= 0));
CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('lease','tenant','property','unit','owner','work_order','inspection','maintenance_request')), entity_id uuid NOT NULL,
  name text NOT NULL, mime text NOT NULL, size integer NOT NULL, storage_key text NOT NULL, visible_to text[] NOT NULL DEFAULT '{staff}', sensitive boolean NOT NULL DEFAULT false,
  retain_until date, uploaded_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS docs_entity ON documents(account_id, entity_type, entity_id);
CREATE TABLE IF NOT EXISTS notices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, scope text NOT NULL CHECK (scope IN ('all','property','unit','tenant')),
  scope_id uuid, kind text NOT NULL DEFAULT 'general', title text NOT NULL, body text NOT NULL, effective_on date, created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS notice_deliveries (notice_id uuid NOT NULL REFERENCES notices(id) ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants(id), channel text NOT NULL, ok boolean NOT NULL, detail text, sent_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants(id), author_id uuid, from_tenant boolean NOT NULL,
  body text NOT NULL, read_by_staff_at timestamptz, read_by_tenant_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS notifications (id bigserial PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, title text NOT NULL, body text, link text, read_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS notif_user ON notifications(user_id, id DESC);
CREATE TABLE IF NOT EXISTS dsr_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN ('access','correction','erasure')), detail text, status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','declined')), handled_by uuid, response text, created_at timestamptz NOT NULL DEFAULT now(), handled_at timestamptz);
CREATE TABLE IF NOT EXISTS owner_payouts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, owner_id uuid NOT NULL REFERENCES owners(id),
  period_from date NOT NULL, period_to date NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount > 0), method text NOT NULL, reference text, paid_on date NOT NULL, note text, created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS mpesa_settings (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, env text NOT NULL DEFAULT 'sandbox', shortcode text NOT NULL, party_b text NOT NULL, tx_type text NOT NULL DEFAULT 'CustomerPayBillOnline',
  consumer_key_enc text NOT NULL, consumer_secret_enc text NOT NULL, passkey_enc text NOT NULL, callback_secret text NOT NULL, enabled boolean NOT NULL DEFAULT true, c2b_registered_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS stk_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, tenant_id uuid NOT NULL REFERENCES tenants(id), unit_id uuid, invoice_id uuid, phone text NOT NULL,
  amount numeric(14,2) NOT NULL, checkout_request_id text UNIQUE, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')), receipt text, paid_amount numeric(14,2), payment_id uuid, requested_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS subscription_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, plan_code text NOT NULL REFERENCES plans(code), months integer NOT NULL CHECK (months > 0), amount integer NOT NULL CHECK (amount > 0),
  method text NOT NULL CHECK (method IN ('mpesa','manual')), status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')), phone text, checkout_request_id text UNIQUE, mpesa_receipt text, reference text,
  created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz);
CREATE TABLE IF NOT EXISTS auth_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), purpose text NOT NULL CHECK (purpose IN ('invite','reset')), email text NOT NULL, account_id uuid REFERENCES accounts(id) ON DELETE CASCADE, role text, user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  detail jsonb NOT NULL DEFAULT '{}', token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS mfa_recovery (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash text NOT NULL, used_at timestamptz);
CREATE TABLE IF NOT EXISTS audit_logs (id bigserial PRIMARY KEY, account_id uuid NOT NULL, actor_id uuid, action text NOT NULL, entity text NOT NULL, entity_id text, detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS audit_account ON audit_logs(account_id, created_at DESC);
CREATE TABLE IF NOT EXISTS job_runs (account_id uuid NOT NULL, job text NOT NULL, ran_on date NOT NULL, PRIMARY KEY (account_id, job, ran_on));
ALTER TABLE leases ADD COLUMN IF NOT EXISTS settled_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS mpesa_secret ON mpesa_settings(callback_secret);
