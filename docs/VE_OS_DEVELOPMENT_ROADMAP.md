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
- Crew review asks now use the shared foundation (see regression audit). Referral notification currently stamps notified_at even if its send fails; treat transactional reward notices separately and fix false success. Existing transactional staff, invoice and dispatch routes were not rewritten.
- SignalWire now exposes detailed transport outcomes, a timeout and optional provider reference, but acceptance is not handset delivery and the reference is not yet persisted. Existing process lock and uncertain-recipient block are not restart- or multi-instance-safe. A crash after sending but before successful persistence can allow a duplicate. Do not enable automation.
- Review and follow-up queues now share send policy. Existing stored review templates still need owner review for neutral feedback language.
- Render free service sleeps after 15 minutes and has ephemeral storage. Keep durable records in Sheets or approved transactional storage. Compare Apps Script time-driven trigger (quotas, authenticated request, timing variability) and Render cron ($1/month minimum, single active run per cron service). No scheduler installed or paid service approved.
- Rollback: discard this development branch or revert its commits; no schema migration and no production impact.

### Increment A regression audit (2026-12-01)
- Fixed actual Leads schema/status compatibility (including Estimate Sent and In Progress), the overview's preexisting undefined bookingsData reference, and queue/send eligibility mismatch.
- Centralized lead and review eligibility, indexed data once per listing, consolidated SMS template resolution, rejected Email templates, and fail closed on unavailable storage/template data.
- Crew review requests now resolve a stored completed booking and its canonical lead, require a verified assigned technician (or owner/admin), reject incomplete booking groups, conflicting phone records and ambiguous links, and invoke the same guarded review sender. Crew success requires provider acceptance; legacy success response retains sent:true.
- SignalWire transport now exposes accepted, failed and unknown outcomes, optional provider reference and a 15-second timeout; preserves the boolean sendSms interface for existing transactional callers. Removed raw SMS payload/phone logging in the shared transport. An unknown outcome or accepted send followed by storage failure blocks that phone in the current process; owner reconciliation required. This protection is NOT durable across restart or multiple instances.
- Existing Smart Lists remain visible; unsupported reactivation/repeat-customer send buttons no longer dispatch incorrect estimate messages. Review reminder fallback and new seed copy ask for honest feedback; existing stored templates were not overwritten.
- Evidence: exact persisted regression suite fetched and executed in isolated JS harness: 47 groups passed (46 new cases plus a group executing the original 15 cases, 61 total individual cases); 16 source files parsed, including index.js, quote engine, schedule booking patch, invoices, staff and auth. No live network or SMS calls. Earlier overview regression failed, was fixed, then passed.
- Run locally from branch: node --test test/marketing-communication.test.js test/marketing-regression.test.js. Actual Node runner, complete startup, real browser, actual Sheets/SignalWire and end-to-end cross-module QA remain unverified.
- No new schema, migrations, env vars, services or packages. Main unchanged. New operating restrictions: both consent fields required, historic explicit opt-out conflicts require verification, unassigned or ambiguously linked crew jobs require office handling. No production records edited.
- Still open: durable ledger and queue, provider callback/inbound STOP ingestion, persistent reconciliation controls, contact hours/rate limits, pause switch, and safe approval workflow. Existing referral reward notice still stamps notified_at on a false send and needs its separate transactional safety pass; generic crew custom/transactional notifications are not a marketing permission system. Do not promote the branch or start Phase 1.2 until these gates and staging tests pass.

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
