# VE OS Operational Development Roadmap

Baseline: main at dd32c363e80f9a5c74cbf4eee002689842c922b9.
Development branch: dev/phase-1-1-communication-safety.
No production deployment or merge authorized. No live customer tests.

## Phase 1.1 — communication safety (IN PROGRESS)
### Increment A: existing manual CRM SMS handlers
Implemented on development branch:
- Shared server-side policy reads authoritative Leads records, checks both sms_opt_in and sms_marketing_consent, rejects related-record explicit opt-outs, missing/ambiguous leads and invalid stored phones.
- Quote follow-up requires an outstanding estimate and at least 24h since recorded follow-up.
- Review ask/reminder requires completed status, appropriate review state, and consistent review ledger; existing complaint flags require manual assessment.
- Three CRM send handlers use the policy, serialize within the running process, support JSON dry_run:true, and only update existing success fields after provider acceptance. Recording failures return an explicit reconciliation warning.
- Existing CRM buttons no longer indicate success without provider acceptance.
- Corrected follow-up column addressing beyond Z.
- No new sheet tabs, columns, secrets, packages or services.

### Acceptance tests and evidence
- 15/15 synthetic policy cases passed using the fetched branch code in a JavaScript runtime.
- 12/12 mocked actual API handler cases passed: opt-outs, dry runs, false provider responses, stored recipient instead of spoofed request data, accepted sends, write failure, duplicate review record and reminder eligibility.
- Browser JS syntax parsed successfully. Full server startup, actual Node test runner, browser and cross-module regression tests not run (no GitHub network access from local runtime; no isolated staging credentials). Test with isolated data only.
- Reproduce policy tests: node --test test/marketing-communication.test.js
- In an isolated instance with mocked SignalWire and a separate synthetic Sheets database, open /crm/marketing/followup and /crm/marketing/reviews. Test opted-out, missing-consent, eligible, provider-failure, and duplicate cases. Confirm red error and unchanged timestamps on failure, provider-accepted wording on success. Exercise /crm/marketing/segments and dry_run:true on the three existing POST endpoints. No actual SMS to customers.
- Regression required before approval: login, public website, estimator, scheduling, crew portal, invoices, and integrations.

### Remaining Phase 1.1 blockers
- Durable communication ledger with idempotency keys, attempts, accepted/failed/unknown/delivered status, provider reference and single-consumer claim semantics. Google Sheets has no general atomic compare-and-set; handle uncertain provider outcomes without automatic retries.
- Durable scheduled queue, pause default OFF for automation, configurable contact hours in America/Chicago, cross-message/customer frequency limits, owner-visible previews and activity history.
- Verify inbound STOP/opt-out ingestion, consent capture/upsert (including explicit false), provider delivery callbacks and reply handling. Existing legacy records without positive consent are blocked intentionally.
- Route crew review asks and any other marketing send paths through the same foundation. Referral notification currently stamps notified_at even if its send fails; treat transactional reward notices separately and fix false success. Existing transactional staff, invoice and dispatch messaging untouched.
- Current SignalWire helper is boolean HTTP acceptance, not delivery confirmation; investigate timeout, logging of customer data, and safe provider reference handling. Existing process lock is not restart- or multi-instance-safe. A crash after sending but before successful persistence can allow a duplicate. Do not enable automation.
- Review queue and follow-up queue display eligibility may be broader than the server policy; align after testing. Review copy should request honest feedback, not positive feedback.
- Render free service sleeps after 15 minutes and has ephemeral storage. Keep durable records in Sheets or approved transactional storage. Compare Apps Script time-driven trigger (quotas, authenticated request, timing variability) and Render cron ($1/month minimum, single active run per cron service). No scheduler installed or paid service approved.
- Rollback: discard this development branch or revert its commits; no schema migration and no production impact.

## Subsequent roadmap (NOT STARTED)
1.2 Estimate recovery; 1.3 reviews/referrals; 1.4 reactivation; 1.5 marketing dashboard.
2.1 attribution; 2.2 missed-call recovery; 2.3 completed-job assets; 2.4 neighborhood campaigns; 2.5 capacity-based advertising.
3 Customer and sales lifecycle.
4 Field operations.
5 Financial intelligence.
6 Owner command center.
7 Fleet, tools and inventory.
8 HR and payroll.

Do not start Phase 1.2 until all Phase 1.1 acceptance criteria pass and the owner approves changes. Maintain the original operational development plan and four existing alignment documents.
