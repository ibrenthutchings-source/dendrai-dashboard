# Dendrai Agentic Tools

Python backend that powers the Dendrai Intelligenza dashboard. Exposes financial data, regulatory signals, risk analytics, and enterprise control data through two complementary interfaces:

- **REST API** (`api_server.py`) — called by the React frontend via `http://localhost:8001`
- **MCP servers** — individual `*_mcp_server.py` files that expose the same tools directly to Claude Code and Claude Desktop

---

## Quick start

```bash
cd project/agentic-tools

# 1. Install dependencies
pip install fastapi uvicorn pydantic python-dotenv requests anthropic \
            feedparser httpx psycopg2-binary mcp pyyaml \
            "passlib[bcrypt]" PyJWT

# 2. Configure credentials
cp .env.example .env
# Edit .env with your API keys (see Environment Variables below)

# 3. Start the API server
python api_server.py
# → http://localhost:8001
# → Swagger docs at http://localhost:8001/docs
```

---

## Environment variables

Copy `.env.example` to `.env` and fill in the values you need. All are optional — features unlock as keys are set.

| Variable | Required for | Description |
|---|---|---|
| `DATABASE_URL` | Persistence | PostgreSQL connection string. Without it, the pipeline runs but nothing is saved. |
| `ANTHROPIC_API_KEY` | AI features | Enables HITL gate recommendations, narrative analysis, persona briefs, and the investigation agent. Without it, those endpoints return HTTP 503. |
| `DENDRAI_CLAUDE_FAST_MODEL` · `DENDRAI_CLAUDE_FALLBACK_MODEL` | Model tiers | Defaults `claude-haiku-4-5` / `claude-sonnet-4-5`. |
| `DENDRAI_DAILY_USER_BUDGET_USD` | Daily AI cap per user | Default `0` (off). |
| `DENDRAI_INVESTIGATE_CACHE_HOURS` | Investigation cache | Default `12`. |
| `DENDRAI_USE_BATCH_API` · `DENDRAI_BATCH_POLL_INTERVAL_S` | Batch API | Defaults `1` and `120`. |
| `DENDRAI_CACHE_MIN_CHARS` · `DENDRAI_TOOL_RESULT_MAX_CHARS` · `DENDRAI_DRAFT_EFFORT` | Token tuning | Defaults `5000`, `12000`, `medium`. |
| `FRED_API_KEY` | Macro correlations | Free key from [fred.stlouisfed.org](https://fred.stlouisfed.org/docs/api/api_key.html). |
| `ORACLE_FUSION_HOST` | Oracle Fusion | Your pod URL, e.g. `https://mycompany.fa.us6.oraclecloud.com`. |
| `ORACLE_FUSION_USERNAME` | Oracle Fusion | Service account username (Basic auth). |
| `ORACLE_FUSION_PASSWORD` | Oracle Fusion | Service account password (Basic auth). |
| `ORACLE_FUSION_CLIENT_ID` | Oracle Fusion (OAuth) | OAuth 2.0 client ID — takes priority over basic auth when set. |
| `ORACLE_FUSION_CLIENT_SECRET` | Oracle Fusion (OAuth) | OAuth 2.0 client secret. |
| `ORACLE_FUSION_API_VERSION` | Oracle Fusion | REST API version (default `11.13.18.05`). |
| `DENDRAI_CLAUDE_MODEL` | AI features | Override the Claude model (default `claude-opus-4-8`). |
| `DENDRAI_MCP_URL` | Managed agents | Hosted MCP server URL for the cloud agent deployment. |
| `TENANT_MODE` | Multi-tenancy | `single` (default) or `multi` (database-per-tenant, resolved from the request subdomain). See "Multi-Tenancy" in `project/README.md`. |
| `CONTROL_DATABASE_URL` | `TENANT_MODE=multi` | Postgres URL of the small control-plane database (tenant registry only). |
| `CONTROL_PLANE_ROOT_KEY` | `TENANT_MODE=multi` | Fernet key that encrypts every tenant's DSN and secrets. Must stay stable — rotating it makes tenants unreachable. |
| `TENANT_DB_ADMIN_DSN` | `provision_tenant.py` | Postgres DSN with `CREATEDB` privilege; used only when provisioning a tenant. |
| `TENANT_ROOT_DOMAIN` | `TENANT_MODE=multi` | Wildcard domain tenants are served under (default `dendrai.ai`); drives the CORS allow-list. |
| `TENANT_CACHE_TTL_S` | `TENANT_MODE=multi` | Seconds a resolved tenant is cached (default `30`); bounds how fast a suspension applies. |
| `TENANT_POOL_CACHE_SIZE` | `TENANT_MODE=multi` | Max open tenant connection pools per instance (default `50`). |
| `AUTH_JWT_SECRET` | Authentication | JWT signing key. Auto-generates a random key each restart if not set — set explicitly for stable sessions. |
| `AUDIT_SIGNING_KEY` | Platform audit trail | HMAC-SHA256 key signing `observability.audit_log` rows (identity/access changes + MCP tool calls) so `GET /auth/admin/audit-log/verify` can prove they haven't been tampered with. Optional — falls back to a random per-process key if unset (chain-hash tamper-evidence still catches row deletion/reordering either way; a missing explicit key only means HMAC signatures won't re-verify across a restart). Generate with `python -c "import secrets; print(secrets.token_hex(32))"`. |
| `PUBLIC_URL` | Authentication (SSO) | Base URL of your deployment, e.g. `https://app.railway.app`. Required for OAuth redirect URIs. |
| `AZURE_CLIENT_ID` + `AZURE_CLIENT_SECRET` + `AZURE_TENANT_ID` | Microsoft SSO | All three required to enable Microsoft/Azure AD login. |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | Google SSO | Both required to enable Google Workspace login. |
| `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET` | GitHub SSO | Both required to enable GitHub login. |
| `OKTA_CLIENT_ID` + `OKTA_CLIENT_SECRET` + `OKTA_DOMAIN` | Okta SSO | All three required to enable Okta login. |
| `AUTH_LOCKOUT_THRESHOLD` | Authentication | Failed sign-ins per username (any source IP) within 15 minutes before that account is temporarily refused (default `5`). Backoff starts at 60s and doubles per further failure. Stops distributed guessing against one account, which the per-IP limit alone cannot. |
| `AUTH_LOCKOUT_MAX_S` | Authentication | Longest backoff in seconds (default `900`). A delay, not a permanent lock; an admin password reset clears it immediately. In-memory, so it resets on restart and is per backend instance. |
| `AUTH_SESSION_TTL_HOURS` | Authentication | JWT session lifetime (default `24`). |
| `AUTH_COOKIE_SECURE` | Authentication | Set to `false` only for HTTP-only local dev (default `true`). |
| `MCP_READ_ONLY` | PaC / CaC / DevOps Monitoring / Infrastructure Monitoring MCP servers | Set to `true` to block all write operations from these MCP servers. |
| `OPA_BINARY` | Policy-as-Code (authoritative evaluation) | Path to a real OPA binary. Falls back to `opa` on PATH, then to a labelled Python heuristic simulation if neither is found. The Docker image (`project/Dockerfile`) always installs a real OPA binary — only local dev without OPA on PATH runs the heuristic. |
| `GITHUB_WEBHOOK_SECRET` | GitHub webhook / DevOps Monitoring | HMAC-SHA256 secret for verifying `POST /github/webhook` deliveries. Skipped (with a warning) if unset — always set it in production. |
| `GITHUB_WRITE_TOKEN` | Closed-Loop Remediation | Personal access token with `repo` (push) scope. Lets `github_write_tool.py` open a real GitHub issue or pull request once a proposed remediation is manager-approved. Without it, `POST /remediation/propose(-pr)/{event_id}` still drafts and routes the proposal for approval, but the eventual write fails and surfaces as a retryable error in the Approval Inbox. |
| `GITHUB_REMEDIATION_REPO` | Closed-Loop Remediation | Default `owner/repo` target for remediation issues/PRs, e.g. `acme-corp/infra`. Can be overridden per-proposal. |
| `CONNECTOR_ENCRYPTION_KEY` | Poll-based connectors (Oracle Fusion, SAP HANA, SailPoint, Dynamics 365, NetSuite, GitHub/GitLab SCM, Jira/ServiceNow ITSM, Postgres CIS, Railway IaaS); Monitored Systems ingest API keys; encrypted `payroll_detail`/`treasury_detail` telemetry sub-payloads; `exception_control_events.raw_payload` | Fernet key. Encrypts connector credentials at rest (`observability.poll_connectors.credentials_enc`), each Monitored System's ingest API key (`observability.monitored_systems.ingest_api_key_enc` — see `POST /observability/systems`), sensitive telemetry detail sub-dicts, and (see "Journal Entry Testing" below) `exception_control_events.raw_payload`. Generate with `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`. Connector CRUD and new-system registration return HTTP 503/`None` without it — this was previously a plaintext UUID column for ingest keys; see `POST /observability/systems/{id}/rotate-key` to migrate a pre-existing system off the legacy column. Without it, `raw_payload` is stored as plaintext (logged as a warning), not blocked — same graceful-degradation choice as the other sub-payload encryption above. |
| `EXCEPTION_EVENT_RETENTION_DAYS` | PII retention (`pii_retention_sweep.py`) | Days `exception_control_events` rows (Exception Management / JE Testing findings — includes `raw_payload`/`actor` pulled from source-system connectors) are kept before the daily sweep purges them (cascading to `exception_model_inferences`/`exception_auditor_triage`). Default `400`. |
| `EVIDENCE_SIGNING_KEY` | DevOps Monitoring (SARIF evidence) | HMAC-SHA256 key signing `observability.evidence_records` rows so `/evidence/records/{id}/verify` can prove they haven't been tampered with. **Required** — `/evidence/webhook` and `/evidence/records/{id}/verify` return HTTP 503 if unset, rather than signing with an empty key (an empty-key HMAC needs no secret to recompute, which would make every record forgeable). Generate with `python -c "import secrets; print(secrets.token_hex(32))"`. |
| `MCP_ALERT_WEBHOOK_URL` | Dendrai UBO Governance Brain | Slack-compatible webhook URL. When set, ESCALATE verdicts POST a JSON alert payload. |
| `PUBLIC_URL` | Scheduled Run Loop notifications | The app's public base URL (e.g. `https://app.example.com`). Used to build the "Open review" link in Slack / Teams / in-app notifications; without it the link is relative and Slack / Teams cannot open it. |
| `LOOP_SCHEDULE_TICK_S` | Scheduled Run Loop (`loop_schedule_runner.py`) | Seconds between checks for due schedules (default `300`). |
| `LOOP_REVIEW_REMINDER_HOURS` / `LOOP_REVIEW_MAX_REMINDERS` | Scheduled Run Loop | A pending Gate 1 review reminds the owner and their manager after this many hours (default `24`), up to this many times (default `3`). |
| `LOOP_REVIEW_EXPIRE_DAYS` | Scheduled Run Loop | A review nobody opens is expired, and its stored snapshot freed, after this many days (default `30`). |
| `MCP_GOV_POLL_INTERVAL_S` | Dendrai UBO Governance Brain | Seconds between governance poll cycles (default `30`). |
| `MCP_GOV_BATCH_SIZE` | Dendrai UBO Governance Brain | Telemetry rows processed per poll cycle (default `20`). |
| `PROXY_BLOCKING_TOOLS` | Telemetry Proxy | Comma-separated tool names that trigger pre-execution holds (default: `shell,execute,bash,run_command,drop,truncate,delete_file,exec_sql`). |
| `PROXY_HOLD_TIMEOUT_S` | Telemetry Proxy | Seconds to wait for operator approval before expiring a hold (default `30`). |
| `PROXY_HOLD_POLL_S` | Telemetry Proxy | Polling interval in seconds while waiting for hold resolution (default `1.0`). |
| `PROXY_FREQ_WINDOW_S` | Telemetry Proxy | Rolling window in seconds for high-frequency detection (default `60`). |
| `PROXY_FREQ_THRESHOLD` | Telemetry Proxy | Call-count threshold within window before `high_frequency` fires (default `10`). |
| `PROXY_WRITE_TIMEOUT_S` | Telemetry Proxy | Seconds before a DB write is silently cancelled (default `2.0`). |
| `PROXY_LOG_LEVEL` | Telemetry Proxy | Log verbosity: `DEBUG`, `INFO`, `WARNING` (default `WARNING`). |

### Tenant CLI tools (`TENANT_MODE=multi`)

```bash
python provision_tenant.py --slug companyx --display-name "Company X Inc."   # create a tenant
python tenant_admin.py list | suspend --slug X | activate --slug X           # inspect / suspend / reactivate
python tenant_admin.py migrate [--slug X]                                    # re-apply schema after a release
```

Full procedure, prerequisites and operational checklist: "Multi-Tenancy" and "Operations & Maintenance" in `project/README.md`.

---

## Background loops & listeners

Every mechanism below runs as an `asyncio` task started in `api_server.py`'s lifespan (the pollers/sweeps) or as a FastAPI route (the webhook listeners) — none require a separate worker process or cron. All are best-effort: an individual failure (one connector, one row, one tick) is caught, logged, and never takes down the loop or the API server. This table is the map; each module's own section below has the detail. It is not agent/AI-specific — most of it governs ERP, identity, DevOps, and infrastructure telemetry with no AI agent involved at all; the Dendrai UBO Governance Brain (MCP telemetry) is one row among many, not the whole picture.

**Inbound listeners (push — an external system calls us):**

| Listener | Endpoint | Auth | Catches |
|---|---|---|---|
| GitHub Webhook Listener | `POST /github/webhook` | HMAC-SHA256 (`GITHUB_WEBHOOK_SECRET`) | Real-time GitHub events (secret scanning, branch protection, pushes, Dependabot, pipeline security) → full Bronze→Silver→Gold→Council adjudication |
| Evidence/SARIF Webhook (`evidence_endpoints.py`) | `POST /evidence/webhook` | Bearer `ingest_api_key` (Monitored Systems — same lookup as Generic Telemetry Ingest below) | SARIF 2.1.0 findings from any CI/SAST tool (any `source` string, no per-tool code) → one hash-chained, HMAC-signed row per finding in `observability.evidence_records`; a clean run (zero results) still writes one PASS row. HIGH/CRITICAL findings additionally escalate through adjudication (`mcp_governance._ingest_system_event`), so they surface in Continuous Monitoring / the HITL inbox too, not just the Evidence Inspector. |
| ITSM Webhook (`itsm_endpoints.py`) | `POST /itsm/webhook` | Bearer `ingest_api_key` (Monitored Systems) | Real-time ticket status push from a Jira Automation rule / ServiceNow Business Rule — reconciles a tracked `observability.itsm_tickets` row the moment its status changes. The ticket must already be tracked (`POST /itsm/tickets`, on-demand today — no poll connector exists yet, see that section). |
| Generic Telemetry Ingest | `POST /observability/telemetry/ingest` | Bearer `ingest_api_key` | Any other registered system (or non-MCP AI agent — LangChain, OpenAI function calling, a custom loop) — see "Monitored Systems" below and the top-level README's "Governing non-MCP AI agents" |

**Outbound pollers (pull — we call an external system) and periodic sweeps:**

| Loop | Cadence | Catches |
|---|---|---|
| `mcp_governance.start_polling()` | `MCP_GOV_POLL_INTERVAL_S` (default 30s) | Flagged `mcp_telemetry`/`system_telemetry` rows → full adjudication pipeline |
| `connector_poller.start_polling()` | `CONNECTOR_POLLER_TICK_S` tick (default 60s), per-connector `poll_interval_s` (default 1800s) | The 12 pull-model connector types actually registered in `connector_poller._ADAPTERS`: Oracle Fusion, Oracle HCM, denied-party screening, SAP HANA, SailPoint, Dynamics 365, NetSuite, Postgres CIS, Railway IaaS, AWS IaaS, OT heartbeat, synthetic transaction. (Several other modules' docstrings reference a GitHub/GitLab SCM or Jira/ServiceNow ITSM connector type — neither exists; see the correction notes under "DevOps Monitoring" below.) |
| `risk_waiver_sweep.py` (added 2026-08-19) | Hourly | Expired `observability.risk_waivers` rows (time-boxed compensating-control exceptions past `expires_at`) — re-opens the underlying finding as failing |
| `itsm_sla_sweep.py` (added 2026-08-19) | Hourly | `observability.itsm_tickets` past `sla_due_at` with no prior breach flag — re-raises the underlying finding |
| `map_detection_sweep.py` (added 2026-08-19) | Daily (`MAP_MIN_OCCURRENCES`/`MAP_WINDOW_DAYS` control the trigger, default 3× in 30d) | Controls that keep requiring human review — drafts a Management Action Plan (risk rating, root cause, remediation, success criteria) for human review/approval |
| `pac_negative_sweep.py` | Hourly | Regressions in Policy-as-Code negative-test coverage (a process that passed last sweep and fails this one) |
| `connector_hygiene_sweep.py` | Daily | Poll-connector credentials overdue for rotation (default 90 days) — the one check with no external system, Intelligenza checking itself |
| `vendor_risk_sweep.py` | Daily | Vendor SOC 2 reports past their expiry date |
| `ai_governance_sweep.py` | Daily | AI system assessments past their expiry date |
| `identity_graph_sync.py` | Hourly | Full-refresh pull of user↔role assignments and open SoD violations from every active Oracle Fusion connector — feeds The Graph Architect's blast-radius/SPoF checks with real `role_count`/`entitlements` data (previously always zero/empty for every production event) |
| `je_testing_sweep.py` | `JE_TESTING_SWEEP_TICK_S` (default 1800s/30min), `JE_TESTING_LOOKBACK_DAYS` lookback (default 7d) | Pulls journal entries from every active Oracle Fusion/NetSuite/SAP HANA/Dynamics 365/synthetic-transaction connector and scores them via `je_testing_tool.py`'s deterministic anomaly rules |
| `pii_retention_sweep.py` | Daily | Purges `exception_control_events` rows (cascading to `exception_model_inferences`/`exception_auditor_triage`) past `EXCEPTION_EVENT_RETENTION_DAYS` (default 400d) — every purge run is itself recorded to the audit trail |
| `model_health_drift_watch()` (`api_server.py`) | `MODEL_HEALTH_CHECK_INTERVAL_S` (default 6h) | PSI drift on financial ratios, FRED macro regime, and AI-suggestion acceptance rate — opens a tracked incident, deduplicated against any already-open one for that metric |

**Outbound reporting (the "report" half — turns a caught signal into a notification):**

`mcp_governance._post_webhook_alert()` / `_dispatch_alert()` — a Slack-compatible POST to `MCP_ALERT_WEBHOOK_URL`, fired on every ESCALATE verdict and every newly-opened Model Health drift incident. Silently a no-op if the URL isn't configured; a delivery failure is logged and swallowed, never breaks the caller (adjudication, or the drift watcher).

---

## Tool modules

### EDGAR (`edgar_tool.py` + `edgar_mcp_server.py`)

Connects to the SEC EDGAR financial database — the authoritative source of public filings for US-listed companies.

**Functions:**
- `get_company_info(ticker)` — CIK, SIC, entity type, exchanges, address
- `fetch_xbrl_facts(cik)` — XBRL financial time-series (revenue, income, assets, cash)
- `extract_risk_factors(text)` — Item 1A risk factors from 10-K filings
- `extract_proxy_sections(text)` — Exec comp, board composition, shareholder proposals from DEF 14A
- `fetch_sic_peers(sic)` — peer companies sharing the same SIC industry code
- `annotate_8k(filing)` — classify and annotate material 8-K events

**REST endpoints:** `POST /edgar/financials`, `/edgar/risk-factors`, `/edgar/8k-events`, `/edgar/peers`, `/edgar/proxy`

**Score history (powers the Z″ / M trend charts):**
- `GET /edgar/score-history/{ticker}?years=8&quarters=24` returns `{ticker, company_name, basis, history, quarterly}`. `history` is annual, `quarterly` uses trailing-four-quarter flows (`compute_quarterly_score_history`). Z″ needs 4 quarters of history and M needs 8. Cached 6 hours per `(ticker, years, quarters)`. Unknown private ticker → 404; filings unavailable → 502. Peers endpoint with no valid tickers → 422.
- `GET /edgar/score-history-multi?tickers=A,B,…` fetches up to 15 peers in parallel (6 workers) and returns `{results, errors}`. Tickers must match `[A-Z0-9.\-]{1,12}`; one failing peer does not fail the others.
- `GET /history/runs/{ticker}/fraud-distress-trend` returns M and Z″ saved by earlier loop runs (fallback when filings cannot be fetched).
- Tests: `test_score_history.py`.

**MCP server:** `edgar_mcp_server.py` — tools: `edgar_company_info`, `edgar_financial_metrics`, `edgar_risk_factors`, `edgar_proxy_data`, `edgar_filings_index`, `edgar_sic_peers`, `edgar_peer_financials`

---

### FRED (`fred_tool.py` + `fred_mcp_server.py`)

Identifies FRED macro leading indicators that correlate with a company's revenue, EPS, NetIncome, and EBITDA.

**Functions:**
- `run_analysis(ticker, api_key, min_r)` — correlation analysis across hundreds of FRED series, computing each series' `optimal_lag_quarters`

**REST endpoint:** `POST /fred/correlations`

**MCP server:** `fred_mcp_server.py`

**Feeds forecasting, not just display**: when a live `FRED_API_KEY` is set, `predictive_analytics_tool.py`'s `_build_fred_feature_matrix()` turns the top-5 correlated indicators (by `|pearson_r|`) for each metric into lag-shifted feature arrays — each array position holds the macro reading from that series' own `optimal_lag_quarters` before the target quarter, so it's real, already-published data even when extended into the forecast horizon. These arrays feed the Random Forest leg of every forecast on the Assess Enterprise Risk screen (ARIMA/Prophet stay univariate): Revenue, EPS, NetIncome, EBITDA use their own correlation entries directly; Gross Margin and Operating Margin are derived ratios with no correlation entry of their own, so they borrow the correlated indicators/lags from the raw metric that drives them (GrossProfit and OperatingIncome respectively), applied on the margin series' own quarter positions. Without a key, forecasts are unchanged from the univariate baseline. The indicators actually used for a given forecast are reported back in `forecast.fred_features_used` / `op_margin_forecast.fred_features_used` / `forecast.margin_forecast.fred_features_used`. FCF has no ensemble forecast at all yet (client-side linear extrapolation only) — not extended here.

---

### RSS (`rss_tool.py` + `rss_ingest_service.py` + `rss_mcp_server.py`)

Industry news and compliance regulatory feed analysis.

**Functions:**
- `run_rss_analysis(ticker)` — discover top industry feeds for a company and download recent articles
- `ingest_feeds(feed_ids, force_refresh, ttl_minutes)` — fetch and grade the five compliance feeds registered in the dashboard (BIS Export Controls, CISA ICS, SEC EDGAR, Federal Reserve, EPA Climate)
- `get_feed_status()` — per-feed cache health

**REST endpoints:** `POST /rss/news`, `POST /rss/ingest`, `GET /rss/feeds/status`

**MCP server:** `rss_mcp_server.py`

---

### Regulatory Change Management (`regulatory_change_tool.py` + `regulatory_change_endpoints.py`)

Horizon scanning: extends `rss_ingest_service.py`'s feed fetching (which scores individual articles as they appear) with a second lens — does a feed's current content represent a MATERIAL CHANGE from what this system last saw, not just "is this a new article." Targets four horizon-scanning feeds (`eu_ai_act`, `dora`, `nis2`, `state_privacy`, distinct from the pre-existing company-gated BIS/CISA/SEC/Fed/EPA feeds `rss_tool.py` already scores per-article).

**How it works:** `POST /regulatory-change/scan` fetches each target feed's current entries (title + summary, most recent 20), hashes the text, and compares it against the last stored snapshot (`regulatory_change_versions`, sha256-deduped the same way `pac_policy_documents` dedups uploaded policy text). An unchanged hash is a no-op; a changed hash below a 2%-of-content materiality threshold (`regulatory_change_tool.is_material_change`, via `difflib`) is stored (so the *next* scan diffs against current text) but doesn't reach the review queue — boilerplate churn (nav tweaks, "last updated" footers) shouldn't. A material change gets a unified diff (`diff_summary`, capped 20K chars) and an LLM-drafted proposal (`claude_client`, falls back to a plain templated proposal if the call fails): a summary, a control reference (existing `ref` or `NEW`), and a proposed control-description edit.

**HITL review:** nothing reaches `controls_library` without an explicit human decision — same guardrail `pac_policy_docs.py` enforces for Rego modules. `POST /regulatory-change/proposals/{id}/decision` (`approved`/`rejected`) is gated on the `regchange` screen's edit permission; approval calls `db.upsert_control` with the proposed edit, rejection just records the decision.

**REST endpoints (prefix `/regulatory-change`):**

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/scan` | Fetch target feeds, diff against last version, draft proposals for material changes |
| `GET` | `/versions` | Recent fetched snapshots (`?feed_id=`) |
| `GET` | `/proposals` | Review queue (`?status=`) |
| `GET` | `/proposals/{id}` | One proposal, full diff included |
| `POST` | `/proposals/{id}/decision` | `approved` \| `rejected` |

**Frontend:** `project/regulatory-change.jsx`, nav entry `regchange` ("Regulatory Change Management").

---

### Journal Entry Testing (`je_testing_tool.py` + `je_testing_sweep.py` + `je_testing_endpoints.py`)

Classic JE-testing anomaly rules run against real GL data — the gap this closes: `pac_endpoints.py`'s `record_to_report` Rego package already encodes real audit JE-testing logic in prose (manual JEs over $10K need approval, preparer and approver can't be the same person, weekend postings need an authorization code), but nothing ever constructed the `input.journal.*` payload those rules match on, so they've never fired against anything real. This module makes that vocabulary real, deterministically, without routing every JE through the OPA/Rego evaluator.

**Rules** (`je_testing_tool.run_je_tests`), per-entry:
- `JE-ROUND-DOLLAR` (MEDIUM) — exact multiple of $1,000
- `JE-WEEKEND-POSTING` (HIGH) / `JE-AFTER-HOURS` (MEDIUM) — posted outside 06:00–20:00 UTC or on a weekend
- `JE-SOD-PREPARER-APPROVER` (CRITICAL) — preparer and approver are the same person
- `JE-THRESHOLD-UNAPPROVED` (HIGH) — over $10,000 with no approver
- `JE-TOPSIDE-UNAPPROVED` (CRITICAL) — over $500,000 with no approver (a proxy for a top-side/CFO-approval flag; no connector exposes that as an explicit field)

...and population-level, gated on a minimum 20-entry population so "rare" is meaningful:
- `JE-RARE-ACCOUNT` (MEDIUM) — GL account seen ≤1 time across the tested population
- `JE-UNUSUAL-DESCRIPTION` (LOW) — description unique across the population, amount ≥ $5,000
- `JE-VELOCITY-SPIKE` (HIGH) — a preparer's daily posting count >2σ above their own baseline (needs ≥3 distinct posting days to establish one)

**Sweep** (`je_testing_sweep.py`, tick `JE_TESTING_SWEEP_TICK_S` default 1800s/30min, lookback `JE_TESTING_LOOKBACK_DAYS` default 7d): pulls journal entries from every active `oracle_fusion`/`netsuite`/`sap_hana`/`dynamics365`/`synthetic_transaction` connector via each tool's `get_journal_entries()`, runs the rule set, and persists findings via `db.insert_exception_event` — reusing Exception Management's `exception_control_events`/`exception_model_inferences` schema (already generic enough: `control_id`, `system_source`, `process`, `raw_payload`). Unlike Exception Management's own ingestion path (`exceptions_endpoints.py`, gated to `deploy_env.IS_DEVELOPMENT` — a demo of ML-uncertainty scoring), JE Testing is a real, always-on control in every environment; findings are deterministic (`model_version="je-rules-v1"`), not from a trained model, so `uncertainty_score` is always 0. CRITICAL/HIGH findings set `requires_human_review=True`; MEDIUM/LOW don't.

**REST endpoints (prefix `/je-testing`, screen permission `continuousmonitoring`):**

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/summary` | Headline tiles — entries tested, findings by rule, top preparers |
| `GET` | `/findings` | Findings list (`?rule_id=&system_source=&preparer=&only_pending=&limit=&offset=`) |
| `POST` | `/findings/{event_id}/disposition` | Auditor resolution — same 4-label vocabulary as Exception Management (`TRUE_CONTROL_FAILURE`, `BENIGN_OPERATIONAL_NOISE`, `APPROVED_CARVE_OUT`, `DATA_PIPELINE_ERROR`) |

**Frontend:** a "JE Testing" tab on the Continuous Monitoring screen (`continuous-monitoring-viz.jsx`) — a findings table (rule filter, pending-only toggle), not a chart of adjudicated events like the other tabs: each row is a rule that actually fired against a real posting.

**PII at rest:** `exception_control_events.raw_payload` (which can carry employee names/emails and transaction detail pulled straight from a source-system event) is Fernet-encrypted end-to-end (`db._encrypt_raw_payload`/`_decrypt_raw_payload`, `CONNECTOR_ENCRYPTION_KEY`) — the whole payload wrapped rather than named sub-keys, since its shape varies by connector. `actor` is deliberately left as plaintext: it's an equality-filtered column (JE Testing's "filter by preparer", Exception Management's triage view), and Fernet encryption is randomized, so an encrypted `actor` could never be filtered on without a separate blind-index column. Rows past `EXCEPTION_EVENT_RETENTION_DAYS` (default 400d) are purged daily by `pii_retention_sweep.py` — see "Background loops & listeners" above.

---

### Continuous Monitoring: Management Action Plans (`map_detection_sweep.py` + `map_endpoints.py`, added 2026-08-19)

When a control keeps requiring human review — not once, but repeatedly — a per-event triage decision never asks *why*. `map_detection_sweep.py` runs daily, finds every `(control_id, system_source)` pair whose latest scored inference required human review at least `MAP_MIN_OCCURRENCES` times (default 3) within `MAP_WINDOW_DAYS` (default 30), and drafts a Management Action Plan: a risk rating (R/A/G — the same vocabulary `risk_scores.rag_status` uses), a root cause, a remediation action, and success criteria, from the control's own recent event data. Falls back to a plain templated draft if the LLM call fails (`_draft_map_proposal`), same discipline `remediation_endpoints._draft_issue` already uses.

**Nothing is official until a human decides it.** A drafted MAP lands in `status='proposed'` — the same propose → human review/adjust → approve discipline Enterprise Risk Gate 1 applies to a risk rating, not a shortcut around it. Deliberately its own review path rather than the generic preparer→manager `approval_tasks` flow (`approvals_endpoints.py`): a system-triggered proposal has no human preparer to derive a manager from, and that flow's "no manager configured → auto-approve" escape hatch would defeat the entire point here. Any reviewer with edit access to the `maps` screen can decide one and, before approving, adjust any of the drafted fields.

Only one open MAP per control at a time (`idx_map_open_per_control`) — a repeat detection pass never proposes a duplicate while one is already proposed, approved, or in progress.

**REST endpoints (prefix `/maps`):**

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/maps` | Filtered list (`?status=proposed\|approved\|rejected\|in_progress\|closed`) |
| `GET` | `/maps/{map_ref}` | One MAP, including its source event ids |
| `POST` | `/maps/{map_ref}/decision` | Approve (optionally adjusting drafted fields) or reject — comment required on reject |
| `PUT` | `/maps/{map_ref}/progress` | Execution tracking — `completion_pct`; 100 closes the MAP |
| `POST` | `/maps/detect` | On-demand detection pass (normally runs daily) |

**Frontend:** `RecurringExceptionMaps` (`rail.jsx`), rendered above the existing per-loop-run `MapsTab` on the MAPs screen, reusing the same `.map-card`/`.pbar`/`.map-status` visual language — a distinct, backend-persisted population from the ephemeral per-run MAPs `risk-engine.js` generates for Stage 4 of the Enterprise Risk Loop.

---

### Audit Sample Selection (`sample_selection_tool.py` + `sample_selection_endpoints.py`, added 2026-08-19)

Stateless, population-agnostic sampling — the caller supplies any population (a JE Testing findings export, a vendor list, an access review extract) and gets back both the sample and a `methodology` dict documenting exactly how it was drawn (seed, interval, start point, coverage %), reproducible from the same seed. Three methods: `random` (simple random sampling), `risk_based` (every item at/above a risk threshold is selected, remaining budget filled randomly from the rest), `mus` (monetary unit sampling — systematic selection with a fixed $-interval, so selection probability is proportional to dollar value). No persistence — this is a mechanical utility step, not a system of record for which samples were tested.

**REST endpoint:** `POST /sample-selection/select` — body `{method, population, params}`.

---

### PBC/Workpaper Evidence Quality (`evidence_quality_tool.py` + `evidence_quality_endpoints.py`, added 2026-08-19)

Flags evidence that's stale, unsigned, or collected outside the period it's supposed to support — three deterministic checks (`evidence_quality_tool.run_quality_checks`): `PERIOD_MISMATCH` (collected date outside `period_start`/`period_end`), `STALE` (older than `max_age_days`, default 90), `UNSIGNED` (a control that requires a signature has none recorded). Distinct from `observability.evidence_records` (SARIF/SAST findings from automated scanners) — this is auditor-logged evidence for a manual control test (a screenshot, a config export, an approval email).

One additional check is LLM-assisted, not deterministic, and kept structurally separate on purpose: if a `control_description` is supplied alongside the evidence's own description, Claude judges whether the description plausibly supports that control (`PLAUSIBLE`/`MISMATCH`/`INCONCLUSIVE`) — advisory only, stored in `content_check` alongside (never merged into) the deterministic `quality_flags`, and a failed model call just leaves it null rather than blocking the evidence from being logged.

**REST endpoints (prefix `/evidence-quality`):**

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/items` | Log one evidence item; runs both check kinds, persists, returns flags |
| `GET` | `/items` | Filtered list (`?control_id=&flagged_only=`) |
| `GET` | `/items/{id}` | One item |

---

### Process Mining: Walkthrough Narrative Drafting (`process_mining_endpoints.py`, added 2026-08-19)

`POST /process-mining/walkthrough-narrative` drafts a first-draft SOX/ITGC walkthrough narrative from a process interview transcript — but not from the transcript alone. It pulls the same real process-mining statistics the Variants/Conformance/Cycle-Time/Rework tabs already compute (`_load_cases`, `pm.variant_analysis`/`conformance_summary`/`cycle_time_stats`/`rework_summary`) for the named process and hands both to Claude, with the prompt explicitly asking it to call out where the transcript's description and the observed system behavior disagree — a process owner's account and what the system actually did diverging is exactly what a walkthrough is supposed to catch, not something a transcript summary alone would ever surface. Four sections: process description, key controls, system evidence (including any contradiction), open questions. No safe templated fallback on a failed draft (unlike `remediation_endpoints._draft_issue`) — a human explicitly requested this and is standing by, so a 502 is preferable to a generic narrative that reads as real. Nothing is persisted; the auditor pastes/edits the returned text into their actual workpaper.

---

### Closed-Loop Remediation (`github_write_tool.py` + `remediation_endpoints.py`)

The first write-capable connector primitive in this codebase — every `connector_poller.py` adapter is strictly `pull_events()`/`test_connection()`. Two proposal shapes, both routed through the same 2-stage preparer→manager approval workflow (`approvals_endpoints.py`) before anything is written:

- **Issue** (`gate_type='remediation_github'`) — the lowest-blast-radius action: opening a tracked ticket is fully reversible and touches no access grant. No file target needed.
- **Pull request** (`gate_type='remediation_github_pr'`) — a real file-change PR, for a finding the reviewer can point at a specific repo file (e.g. a DevOps Monitoring finding with a known misconfigured workflow/config file). There's no principled way to auto-detect which file an arbitrary business-exception finding maps to, so the reviewer names it explicitly.

**Flow (issue):** `POST /remediation/propose/{event_id}` (screen permission `approvals`, edit) drafts a GitHub issue title/body for one `exception_control_events` finding (LLM-drafted via `claude_client`, falls back to a plain templated issue if the call fails) and submits it for approval. A submission is always `disposition='adjusted'` — there's no "accept the finding as computed" path, so a remediation always requires a human review step before the write can fire.

**Flow (PR):** `POST /remediation/propose-pr/{event_id}` takes a `file_path` (+ optional `repo`/`base_branch`). `github_write_tool.get_file_content` reads the real file first — its failure (file doesn't exist, isn't valid UTF-8 text, etc.) is exactly what stops a bogus PR from ever being drafted. Claude then rewrites the complete file content to address the finding (`remediation_endpoints._draft_pr_fix`, capped at 40K input chars; unlike the issue path there is deliberately no safe templated fallback — a failed or no-op draft returns `None`, never a fabricated fix), and a unified diff (`difflib`) is computed and stored on the approval task for the manager to review before deciding.

Once a manager approves either kind (or, with no manager configured, immediately — same auto-approve reasoning `devops_scm_exception` already uses), `approvals_endpoints._execute_remediation` fires the real write — `github_write_tool.create_issue` or `create_pull_request` depending on `gate_type`. On success, the source finding is auto-resolved (`TRUE_CONTROL_FAILURE`, noting the issue/PR URL); on failure the error is persisted on the task (never swallowed) and the source finding stays open, surfaced in the Approval Inbox with a retry action.

**`github_write_tool.py`:** `create_issue(title, body, repo, labels)`; `get_file_content(path, repo, ref)` (Contents API, base64-decoded, rejects non-UTF-8 files); `create_pull_request(title, body, files, repo, base_branch)` — full Git Data API flow: blob → tree → commit → ref → PR. `test_connection()` verifies the token can both read and push before first use. Configured via `GITHUB_WRITE_TOKEN` / `GITHUB_REMEDIATION_REPO` (env vars, not the `poll_connectors` table — this is a write-only target with no events to poll).

**REST endpoints:**

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/remediation/propose/{event_id}` | Draft a GitHub issue for one finding, submit for manager approval |
| `POST` | `/remediation/propose-pr/{event_id}` | Draft a real file-change PR for one finding + a named file (`file_path`, optional `repo`/`base_branch`), submit for manager approval |
| `GET` | `/approvals/remediations` | Recent closed-loop remediation tasks (both gate types), any status |
| `POST` | `/approvals/remediations/{id}/retry` | Re-fire a failed remediation's GitHub write with the same approved content |

**Frontend:** `project/exceptions.jsx` — "Propose remediation" (issue) and "Propose PR fix" (opens an inline file-path input) buttons on a finding, showing status once proposed. `project/approval-inbox.jsx` renders `remediation_github`/`remediation_github_pr` tasks with distinct labels ("· GitHub Issue" / "· GitHub PR"), shows the proposed unified diff inline for a PR task awaiting review, and exposes the retry action for a failed write.

---

### Predictive Analytics (`predictive_analytics_tool.py` + `predictive_analytics_mcp_server.py`)

Ten analytics models run as a batch for a single ticker.

**Models included:** Financial Ratio Analysis, Beneish M-Score, Risk Scoring, Scenario Analysis, Grey Swan, Revenue Forecast, Backtest, QoQ Momentum, Peer Benchmarking, Signal Aggregation

**REST endpoint:** `POST /predictive/full-analysis`

**Grey Swan likelihood history:** each run records the lead event's 12-month likelihood in `grey_swan_probability_history` (`db.record_grey_swan_probability`); `GET /history/grey-swan-probability/{ticker}` returns the series. Tests: `test_grey_swan_history.py`.

**MCP server:** `predictive_analytics_mcp_server.py`

---

### Risks-as-Code (`risks_as_code.py`)

Translates live pipeline risk signals into industry-standard YAML artifacts.

**Frameworks:** OSCAL (NIST SP 800-53 Assessment Results) and COSO ERM 2017 / ISO 31000:2018

**REST endpoints:**
- `POST /risks-as-code/generate` — generate + persist artifacts for a run
- `GET  /risks-as-code/stream/{run_id}` — SSE live stream as stages complete
- `GET  /risks-as-code/export/{run_id}/{framework}` — download YAML file
- `GET  /risks-as-code/latest/{ticker}` — most recent artifacts

---

### Oracle Fusion Controls (`oracle_fusion_tool.py` + `oracle_fusion_mcp_server.py` + `oracle_fusion_endpoints.py`)

Pulls automated control data from Oracle Fusion Cloud. Covers Oracle Risk Management Cloud (RMCS), FSCM audit history, and SCIM 2.0 access controls.

#### Prerequisites

1. **Oracle Fusion Cloud subscription** with at least one of:
   - Oracle Risk Management Cloud (for control library, test results, issues, SOD)
   - Oracle Fusion FSCM (for audit trail)
   - Oracle IDCS / Identity Domains (for user-role SCIM queries)

2. **Service account** with these minimum grants:
   - `RMCS_READ` or equivalent read role in Risk Management Cloud
   - `FND_AUDIT_ADMIN` or Audit Report read privilege in FSCM
   - SCIM read scope in Oracle Identity Domains

3. **Network access** — this server must be able to reach your Oracle Fusion pod. If Fusion is behind a VPN or IP allowlist, run the API server inside that network perimeter.

#### Authentication setup

**Option A — Basic auth** (quickest to configure):
```bash
ORACLE_FUSION_HOST=https://mycompany.fa.us6.oraclecloud.com
ORACLE_FUSION_USERNAME=svc_dendrai
ORACLE_FUSION_PASSWORD=your_password
```

**Option B — OAuth 2.0 Client Credentials** (recommended for production):
1. In Oracle IDCS / Identity Domains, create a **Confidential Application**
2. Grant it the scopes: `urn:opc:resource:consumer::all` (or scope-specific grants for RMCS + FSCM + SCIM)
3. Copy the Client ID and Secret:
```bash
ORACLE_FUSION_HOST=https://mycompany.fa.us6.oraclecloud.com
ORACLE_FUSION_CLIENT_ID=your_client_id
ORACLE_FUSION_CLIENT_SECRET=your_client_secret
```
OAuth credentials take priority over basic auth when both are set.

#### REST endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/oracle-fusion/status` | Connectivity check — shows host, auth method, API version |
| `GET` | `/oracle-fusion/summary` | Aggregated control health: RAG, score, risk signals |
| `POST` | `/oracle-fusion/control-library` | RMCS control definitions |
| `POST` | `/oracle-fusion/control-results` | Control test results / operating effectiveness evidence |
| `POST` | `/oracle-fusion/control-issues` | Open deficiencies and remediation plans |
| `POST` | `/oracle-fusion/user-roles` | User-to-role assignments (SCIM 2.0) |
| `POST` | `/oracle-fusion/sod-violations` | Segregation-of-duties policy violations |
| `POST` | `/oracle-fusion/audit-events` | FSCM transaction audit trail |

**Example — get control health summary:**
```bash
curl http://localhost:8001/oracle-fusion/summary
```

**Example — pull open SOD violations:**
```bash
curl -X POST http://localhost:8001/oracle-fusion/sod-violations \
     -H "Content-Type: application/json" \
     -d '{"status": "Open", "risk_level": "High"}'
```

**Example — audit trail for Accounts Payable last 30 days:**
```bash
curl -X POST http://localhost:8001/oracle-fusion/audit-events \
     -H "Content-Type: application/json" \
     -d '{"module": "FIN_AP", "date_from": "2026-05-24T00:00:00"}'
```

#### Module codes for audit events

| Code | Module |
|---|---|
| `FIN_AP` | Accounts Payable |
| `FIN_AR` | Accounts Receivable |
| `FIN_GL` | General Ledger |
| `FIN_FA` | Fixed Assets |
| `PRC` | Procurement |
| `HCM` | Human Capital Management |

#### MCP server — Claude integration

Add to `.claude/settings.json` in your project:
```json
{
  "mcpServers": {
    "oracle-fusion": {
      "command": "python",
      "args": ["C:/path/to/agentic-tools/oracle_fusion_mcp_server.py"],
      "env": {
        "ORACLE_FUSION_HOST":     "https://mycompany.fa.us6.oraclecloud.com",
        "ORACLE_FUSION_USERNAME": "svc_dendrai",
        "ORACLE_FUSION_PASSWORD": "..."
      }
    }
  }
}
```

Or for Claude Desktop, add the same block to `~/.claude/claude_desktop_config.json`.

**Available MCP tools:**

| Tool | Description |
|---|---|
| `fusion_control_summary` | Full health overview — start here |
| `fusion_control_library` | Control definitions with effectiveness ratings |
| `fusion_control_results` | Test evidence by date range / effectiveness |
| `fusion_control_issues` | Open deficiencies by severity |
| `fusion_user_roles` | User access listing by username or role |
| `fusion_sod_violations` | SOD violations by risk level |
| `fusion_audit_events` | Audit trail by module, date, event type, or user |

#### Risk register integration

`/oracle-fusion/summary` returns a `risk_signals[]` array in the same schema the pipeline uses for EDGAR and RSS signals. To feed Oracle Fusion controls into a loop run, pass `risk_signals` from the summary response into the `signals` field of `POST /predictive/full-analysis` or `POST /risks-as-code/generate`.

---

### Policy-as-Code (`pac_endpoints.py` + `pac_mcp_server.py`)

Manages Rego policy modules for seven processes: the five original Oracle Fusion ERP processes (ITGC, O2C, P2P, R2S, R2R) plus `devops_monitoring` and `infrastructure_monitoring`. Each process ships with a production-grade built-in Rego default; saved versions are stored immutably with version history and multi-approver sign-offs.

**REST endpoints (prefix `/api/pac`):**

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/pac/modules` | All processes — latest saved or default |
| `GET` | `/pac/modules/{process}` | Full Rego + approvals for a process |
| `PUT` | `/pac/modules/{process}` | Save a new versioned module |
| `GET` | `/pac/modules/{process}/history` | Version history (last 20) |
| `POST` | `/pac/modules/{process}/approve` | Add approver sign-off; also runs the negative-testing gate against the exact version approved (advisory) |
| `GET` | `/pac/hooks` | All external hook configs |
| `PUT` | `/pac/hooks/{hook_type}` | Save/update GitHub or Confluence hook |
| `POST` | `/pac/cac/generate` | Generate Controls-as-Code Rego from a controls list |
| `GET` | `/pac/cac/latest` | Most recent CaC artifact |
| `GET` | `/pac/defaults/{process}` | Built-in default Rego (no DB) |
| `POST` | `/pac/negative-tests/run/{process}` | Schema-contract check + must-fire/must-not-fire fixture corpus |
| `GET` | `/pac/negative-tests/history/{process}` | Past negative-control test runs (audit evidence) |
| `GET` | `/pac/assurance` | Which policy-enforced controls are proven working vs. unverified |
| `GET` | `/pac/compliance-scorecard` | Executive Compliance Scorecard — SOC 2/NIST/ISO/COSO framework coverage, mapped vs. verified |
| `GET` | `/pac/approval-drift` | Compares what's actually evaluating (latest saved module) against the latest module that ever received a real approval sign-off, per process |

**MCP server:** `pac_mcp_server.py` — 16 tools. See `mcp.md` → `policy-as-code`.

#### Negative testing (`pac_contracts.py` + `pac_negative_tests.py` + `pac_assurance.py` + `pac_negative_sweep.py`)

A Rego rule that references a field or event-type literal the real adjudication pipeline never produces (`mcp_governance._evaluate_pac_policy` — see "Dendrai UBO Governance Brain" below) evaluates without error and silently never fires — indistinguishable from a policy that found nothing wrong. Two independent checks close that gap, plus assurance metadata that tracks which controls are actually proven working:

- **Schema-contract check** (`pac_contracts.check_module_contract`) — static analysis: every `input.event.<field>` reference must be in the process's declared `PROCESS_CONTRACTS["allowed_fields"]`, every `input.event.type == "..."` literal must be a real `EventType` that actually routes to that process, and any top-level `input.<root>.*` reference other than `event` is flagged (the pipeline only ever constructs `{"event": {...}}`). This is how the original five ERP process modules were found to be dead-by-construction — real-sounding SAP/ERP policy language with no producer ever feeding `input.journal.*`/`input.invoice.*`/etc.
- **Must-fire/must-not-fire corpus** (`pac_negative_tests.run_corpus`) — curated fixtures per process, run through the real `evaluate_policy_event` (authoritative OPA when available, labelled heuristic fallback otherwise). Only `devops_monitoring` and `infrastructure_monitoring` have a registered corpus today.
- **Assurance metadata + periodic sweep** (`pac_assurance.evaluate_and_record`, `pac_negative_sweep.py`'s hourly background task) — persists every test run to `observability.pac_test_runs` and updates `controls_catalog.last_fired_at`/`last_verified_at`/`last_test_passed`, so `db.list_unverified_controls()` answers "which controls does nothing currently prove are working," not just "how many controls exist." The sweep also detects regressions — a process that passed last sweep and fails this one, even if its Rego text didn't change (a Silver-layer conformer edit can break a contract just as easily as editing the policy itself).

#### Executive Compliance Scorecard (`framework_mappings.py`)

Curated (never auto-generated — same guardrail as the retired Framework Sync pattern, commit `2b98f45`) SOC 2 / NIST SP 800-53 / ISO 27001 / COSO ERM crosswalk for policy-enforced controls. `GET /pac/compliance-scorecard?framework=soc2|nist_800_53|iso_27001|coso` reports, per criterion, how many controls are *mapped* to it vs. how many are actually *verified* (per the assurance metadata above) — deliberately two separate numbers, since a criterion can be 100% mapped and 0% verified. Edit `framework_mappings.FRAMEWORK_MAPPINGS` directly to correct or extend a mapping; `test_compliance_scorecard.py` asserts every `DEVOPS-*`/`INFRA-*` control_id the Rego defaults actually define has a mapping, so new rules can't silently go unmapped.

#### Approval/Evaluation Drift Detection (`pac_approval_drift.py`)

A real governance gap found while building the negative-testing sweep: `db.get_latest_pac_module(process)` (what `_evaluate_pac_policy` actually evaluates) returns the most recently **saved** module — `pac_policy_modules` has no status/approved column, so saving a draft via `PUT /pac/modules/{process}` makes it live in production before any approval; the negative-testing gate on `POST /modules/{process}/approve` is advisory and runs strictly afterward. `check_process_drift(process)` compares the content hash of what's live against the content hash of the latest module version that ever received a real approval — a mismatch means an unapproved or since-edited module is currently adjudicating real events. Run via `GET /pac/approval-drift`, the `pac_check_approval_drift` MCP tool, or automatically as part of the hourly negative-testing sweep (logged as a warning); shown as a red banner on the Policy-as-Code screen when any process has drifted.

---

### Controls-as-Code (`cac_mcp_server.py`)

Generates and manages Rego Controls-as-Code artifacts. Synthesises testable control harnesses from PAC deny rules, evaluates policy against sample input events, and maps control coverage to the risk register.

**MCP server:** `cac_mcp_server.py` — 8 tools. See `mcp.md` → `controls-as-code`.

CaC artifacts are stored in the `controls_as_code_artifacts` table and indexed via vector embeddings for semantic search.

---

### DevOps Monitoring: SARIF/SAST Evidence Ingestion (`evidence_endpoints.py`)

> **Correction (2026-08-19):** this section previously described a much larger surface —
> `scm_connectors.py`, `scm_audit_endpoints.py`, `devops_monitoring_mcp_server.py`,
> `pipeline_security_connectors.py`, `secret_scanner_connectors.py`, DORA metrics
> endpoints, attestation endpoints, all under an `/api/scm-audit` / `/api/evidence`
> prefix — none of which exist anywhere in this codebase; only `dora_metrics.py` and
> `attestation.py` are real, and neither is wired to an endpoint. That was aspirational
> documentation, not a description of shipped code. What's below is what actually
> exists as of this date: real ingestion, hash-chained and HMAC-signed, plus the
> waiver-expiry sweep below it, with no SCM auditing, pipeline-security scanning,
> secret scanning, or DORA/attestation endpoints.

`observability.evidence_records`'s tamper-evidence hash chain (`chain_hash = sha256(prev.chain_hash + this.signature)`, computed under an advisory lock) and its full CRUD (`db.insert_evidence_record` / `list_evidence_records` / `get_evidence_record` / `verify_evidence_chain`) existed with no endpoint ever calling any of it, and `EVIDENCE_SIGNING_KEY` was documented in `.env.example` but read nowhere. This file is that missing endpoint.

**Any SARIF 2.1.0-producing scanner works** — `source` is a free-text field (`github_actions`/`gitlab_ci`/`snyk`/`sonarqube`/`checkmarx`/`other`), no per-tool code required. Severity prefers a numeric `security-severity` score (CodeQL and most modern SARIF producers carry this) over the coarse `error`/`warning`/`note` level; CWE/CVE are extracted from the rule's `properties.tags`. A scan run with zero results still writes one summary PASS row, so a clean scan is itself evidence, not silence. HIGH/CRITICAL findings additionally raise a `system_telemetry` event (`mcp_governance._ingest_system_event`), so they flow through the normal adjudication pipeline and surface in Continuous Monitoring / the HITL inbox too.

**REST endpoints (prefix `/evidence`):**

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/webhook` | Bearer `ingest_api_key` | Ingest one SARIF report |
| `GET` | `/records` | Session (screen `infrastructuremonitoring`) | Filtered list (`?repository=&severity=&commit_sha=&limit=`) |
| `GET` | `/records/{id}` | Session | Full record, including `raw_sarif` |
| `GET` | `/records/{id}/verify` | Session | Recompute the HMAC over the stored record and compare — proves that one row's content wasn't altered |
| `GET` | `/chain/verify` | Session | Walk the tamper-evidence hash chain and report the first broken link, if any |

`EVIDENCE_SIGNING_KEY` must be set — unlike `AUDIT_SIGNING_KEY`, there is deliberately no random-key fallback (an empty-key HMAC authenticates nothing), so `/evidence/webhook` and `/evidence/records/{id}/verify` both 503 rather than sign/verify with an absent key.

**Risk Waiver & Exception Hub (`risk_waiver_sweep.py`, added 2026-08-19):** `observability.risk_waivers` (created via `approvals_endpoints._create_waiver_from_task` when a manager approves a `devops_scm_exception` HITL gate item — a time-boxed, documented exception for a flagged finding) had a complete CRUD in `db.py` (`create_risk_waiver` / `list_risk_waivers` / `get_active_waiver` / `revoke_risk_waiver` / `expire_overdue_waivers`) with no sweep ever calling `expire_overdue_waivers()` — every other sweep in this codebase cited "risk_waiver_sweep.py" in its own docstring as the shape it copied, but that file itself didn't exist until now. Hourly: flips `ACTIVE` waivers past their `expires_at` to `EXPIRED` and re-raises the underlying finding via `mcp_governance._ingest_system_event`, so a lapsed compensating control goes back to failing in Continuous Monitoring instead of silently staying green.

---

### DevOps Monitoring: ITSM Ticket Sync (`itsm_endpoints.py` + `itsm_sla_sweep.py`)

> **Correction (2026-08-19):** this section previously described `itsm_connectors.py`,
> `itsm_jira_tool.py`/`itsm_servicenow_tool.py` poll adapters, an `/itsm/tickets/{id}/sync`
> endpoint, and an `/itsm/sla-summary` endpoint — none of which exist; there is still no
> Jira/ServiceNow poll connector, so a ticket only updates when its webhook fires or a
> caller hits the endpoints below directly. `itsm_sla_sweep.py`, previously also listed
> as missing, has since been built — see below.

`observability.itsm_tickets` and its full CRUD (`db.create_itsm_ticket` / `list_itsm_tickets` / `get_itsm_ticket` / `get_itsm_ticket_by_external_key` / `update_itsm_ticket_status` / `get_open_ticket_for_finding` / `expire_overdue_sla`) existed complete, with nothing calling any of it.

**REST endpoints (prefix `/itsm`):**

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/webhook` | Bearer `ingest_api_key` | Real-time ticket status push (Jira Automation rule / ServiceNow Business Rule) — reconciles a tracked ticket the moment its status changes |
| `POST` | `/tickets` | Session (screen `infrastructuremonitoring`, edit) | Open a new tracked ticket for a finding (`finding_hash`, `external_system`, `external_ticket_key`, `severity`, `sla_hours`); reuses the existing open ticket for the same finding rather than erroring |
| `GET` | `/tickets` | Session | Filtered list (`?status=&external_system=&breached_only=&limit=`) |
| `GET` | `/tickets/{id}` | Session | Single ticket |

**SLA breach sweep (`itsm_sla_sweep.py`, hourly):** flags every open ticket past its `sla_due_at` with `sla_breached_at` (once — idempotent, only touches unflagged rows) and re-raises the underlying finding, same "goes back to failing" pattern as the Risk Waiver sweep above — a ticket that's open but nobody's touched reappears in Continuous Monitoring instead of silently sitting there overdue. Deliberately independent of ticket *status*: a late-arriving "resolved" via the webhook doesn't erase the fact that it already missed its SLA.

---

### Infrastructure Monitoring (`iaas_connectors.py` + `postgres_cis_tool.py` + `railway_iaas_tool.py` + `infrastructure_monitoring_mcp_server.py`)

Continuous IaaS/OS/DB configuration audit. Railway (and most PaaS hosting) is immutable-container, no-SSH infrastructure — classic OS-level CIS benchmarks aren't auditable or applicable, so this covers what actually is: SQL-queryable Postgres configuration, and the Railway platform/deployment metadata exposed via its GraphQL API.

- **Postgres CIS-style hardening** (`postgres_cis_tool.py`, connector_type `postgres_cis`): SSL enforcement, password encryption scheme, superuser count, live unencrypted connections, connection logging. Read-only — a `pg_read_all_settings`/`pg_monitor` role is sufficient, superuser is not required.
- **Railway platform/deployment drift** (`railway_iaas_tool.py`, connector_type `railway_iaas`): unexpected public domain exposure (against a connector-configured allow-list) and deployment image digest with no matching pipeline attestation (`observability.pipeline_attestations.container_image_sha` — reports "unknown," never a fabricated finding, until at least one real attestation exists to compare against).
- **Connector credential rotation hygiene** (`connector_hygiene.py` + `connector_hygiene_sweep.py`, daily): the one check with no external system to poll — the system being checked is Intelligenza itself. Flags any active `poll_connectors` row whose credential (`credentials_rotated_at`, bumped only on an actual credential change, never on any other field edit) exceeds the staleness threshold (default 90 days).

No dedicated findings viewer — findings ride the generic `system_telemetry` → adjudication path and surface in Continuous Monitoring / Controls Monitor automatically.

**MCP server:** `infrastructure_monitoring_mcp_server.py` — 4 tools. See `mcp.md` → `infrastructure-monitoring`.

---

### Infrastructure Vulnerability & Currency Posture (`feat/infra-vuln-posture` branch — Development environment only)

Answers "has patching/CVE remediation been applied, and what is still open" — the question Infrastructure Monitoring above deliberately does not answer, since its checks are configuration posture (SSL on/off, public S3 buckets), not patch/CVE state. Development-environment-only (`deploy_env.IS_DEVELOPMENT`): a router-level 404 on every `/infra-posture/*` endpoint (`infra_posture_endpoints.py`, same pattern as Exception Management) and task-creation gates on both background sweeps, since a background loop has no HTTP request to 404.

**Core design:** a real stateful register (`observability.infra_assets` + `observability.infra_vulnerabilities`), not another `system_telemetry` event stream — "what's still open vs. remediated" needs a status column to flip, the same reasoning `risk_waivers`/`vendor_risk_profiles`/`itsm_tickets` each earned their own table for. `infra_assets.last_assessed_at IS NULL` is the load-bearing field: it's what keeps "never assessed" from rendering identically to "assessed and clean." Every summary count is coverage-qualified (assets assessed / total) for the same reason — see `db.get_vulnerability_summary`'s docstring.

- **Asset inventory + expiry** (`infra_asset_sweep.py`, daily): syncs `postgres_cis`/`tls_cert`/`aws_patch` connectors' current state into `infra_assets`, and raises a finding for any credential (`poll_connectors.credentials_expires_at`) or certificate inside its warning window (default 30d, `INFRA_EXPIRY_WARN_DAYS`).
- **Certificate expiry** (`tls_cert_tool.py`, connector_type `tls_cert`): a real TLS handshake against configured `host:port` endpoints — no credentials needed, the cheapest genuine networking coverage in this codebase.
- **Software currency, non-OSV** (`version_baselines.py`): OSV.dev has no PostgreSQL/generic-DB-engine ecosystem, so Postgres version currency (`iaas_connectors.fetch_postgres_config`'s `server_version`) is checked against a small hand-maintained baseline table instead — a currency check, never represented as a CVE check.
- **OSV.dev CVE enrichment** (`osv_client.py` + `vulnerability_sweep.py`, daily): for any asset with `ecosystem`+`software_name`+`software_version` set (populated by Phase 3 connectors below — nothing in Phase 1/2 sets `ecosystem`, since Postgres has none), batched querybatch + per-CVE detail hydration, cached in `observability.osv_cache` (24h TTL). Fails soft everywhere: an unreachable OSV leaves the asset's `last_assessed_at` untouched rather than looking like a clean scan.
- **Remediation detection**: a finding flips to `remediated` only when the sweep observes the asset's `software_version` has actually advanced past `fixed_version` (`remediation_basis='version_advanced'`) — never because a vuln simply stopped appearing in a scan. Absence of evidence is not evidence of remediation.
- **SARIF bridge** (`evidence_endpoints.py`): any SARIF finding ingested through the existing `/evidence/webhook` that carries a real CVE tag (container/dependency scanners — Trivy, Grype, Snyk — tag results this way) also projects into `infra_vulnerabilities` (`source='scanner'`), so scanner-sourced and OSV-sourced findings live in one register.
- **AWS SSM Patch Manager** (`aws_patch_tool.py`, connector_type `aws_patch`): real per-instance OS patch compliance (installed/missing/failed counts) via `ssm.describe_instance_patch_states` — the highest-value Phase 3 connector, since it's the one source that actually enumerates every managed instance regardless of findings (which is what lets it legitimately mark an instance "assessed").
- **AWS Inspector v2** (`aws_inspector_tool.py`, connector_type `aws_inspector`): real CVE findings with CVSS for EC2/ECR/Lambda via `inspector2.list_findings`, upserted directly into `infra_vulnerabilities` (`source='connector'`) with no OSV enrichment needed — AWS has already matched the package inventory. Deliberately never calls `mark_infra_asset_assessed`: `list_findings` only returns resources *with* findings, so a resource's absence from the response can't be read as "scanned clean."
- **Container image scanning**: no new backend code — any SARIF-producing scanner (Trivy, Grype) already lands through the existing `/evidence/webhook` + SARIF bridge above. This is a CI-pipeline wiring task (run the scanner, POST its SARIF output) rather than a connector, the same "any SARIF producer works, no per-tool code" property DevOps Monitoring's evidence ingestion already has.
- **Azure Update Manager/Defender, non-API network devices**: not built — Azure only pays for itself once customers are actually on Azure, and bare SSH/SNMP devices are out of scope for the same no-SSH-agent reason `iaas_connectors.py` documents for itself. Feasible only where a REST API exists (Meraki, Cisco DNA Center, Palo Alto PAN‑OS) — a future connector, not a gap in this feature's design.

**REST endpoints (prefix `/infra-posture`, Development environment only):** `GET /summary` (coverage-aware headline counts), `GET /assets`, `GET /vulnerabilities`, `POST /vulnerabilities/{id}/disposition` (`accepted_risk` creates a real `risk_waivers` row directly — not routed through the SCM exception flow's HITL gate, a deliberate scope simplification for a still-settling dev-only feature; `false_positive` requires a mandatory reason either way).

**Frontend:** `infrastructure-monitoring.jsx` gained Posture/Vulnerabilities/Asset Inventory/Expiry tabs, dev-only (`isDevEnv`), each surfacing the assets-assessed/total coverage note next to every open-finding count.

**Honest gaps:** cannot affirmatively prove "all patching is applied" — only "no known-open findings from connected sources," and every summary tile is phrased that way. Version→CVE matching (the OSV path) produces false positives on backported distro patches (RHEL/Debian bump security fixes without bumping the upstream version) — labeled "potential" until a distro-aware source or scanner confirms it. Coverage is bounded by what has an API; a bare on-prem VM or SSH-only device isn't reachable without an agent, which this platform deliberately avoids.

---

### Continuous Third-Party/Vendor Risk (`vendor_risk_endpoints.py` + `vendor_risk_sweep.py`)

Auditor-maintained register (VM-01, Vendor Security Assessment) of which vendors are "critical" and their current SOC 2 report coverage window — turns the assessment from a point-in-time checklist item into a continuously monitored one. Vendor spend-concentration breaches (`VENDOR_CONCENTRATION_BREACH`) are checked separately, from live ERP payment data, by `oracle_fusion_tool.py`'s poll-connector `pull_events()` rather than this register.

**REST endpoints (prefix `/vendor-risk`):** `GET ""` (list, optional `critical_only`), `PUT ""` (create/update a vendor's profile — recording a fresh `soc2_expires_at` also clears an EXPIRED status).

**Background sweep:** `vendor_risk_sweep.py` (daily) — flips any `CURRENT` profile past its `soc2_expires_at` to `EXPIRED` and re-ingests a fresh `vendor_soc2_expired` finding through the normal adjudication pipeline, same "control reliance basis has lapsed, goes back to failing" semantics as the DevOps Monitoring risk-waiver sweep below.

---

### AI Governance (`ai_governance_endpoints.py` + `ai_governance_sweep.py`)

Auditor-maintained register of the audited company's own AI system usage (AI-05 Third-Party AI Tool Assessment, AI-06 Human Oversight) — distinct from `observability.mcp_telemetry`/`ai-inventory.jsx`, which only inventories *this platform's own* MCP tool calls. Saving a system that requires human oversight but has none defined raises an `AI_HUMAN_OVERSIGHT_MISSING` finding immediately (AI-06 — a static configuration gap, not something that decays with time).

**REST endpoints (prefix `/ai-governance`):** `GET ""` (list, optional `high_risk_only`), `PUT ""` (create/update a system's governance profile).

**Background sweep:** `ai_governance_sweep.py` (daily) — the AI-05 time-based half: flips any `CURRENT` assessment past its `assessment_expires_at` to `EXPIRED` and re-ingests a fresh `ai_assessment_overdue` finding, mirroring `vendor_risk_sweep.py`'s shape exactly.

---

### Identity Graph Sync (`identity_graph_sync.py`)

Hourly full-refresh pull of real user↔role assignments and open SoD violations from every active Oracle Fusion connector, via `oracle_fusion_tool.get_user_roles()`/`get_sod_violations()` (both pre-existing and correct, but previously only reachable on-demand, never scheduled). Feeds `observability.identity_role_edges`/`.sod_violations`, which `mcp_governance.py` reads to populate `role_count`/`entitlements` on a URO's `risk_indicators` before it reaches The Graph Architect (`UBO/agents/graph_architect.py`) — those fields were always zero/empty for every real production event, so the agent's blast-radius/SPoF checks, though correctly implemented, were structurally dead. A delete-then-insert full refresh rather than an incremental pull: identity/role state is a snapshot to diff, not a stream of discrete events, so a revoked role actually disappears here rather than lingering. SoD violations are persisted but not (yet) re-raised as adjudicated events.

---

### Poll-Connector Dispatch Loop (`connector_poller.py`)

The single scheduler behind every pull-model connector — Oracle Fusion, Oracle HCM, SAP HANA, SailPoint, Dynamics 365, NetSuite, denied-party screening, GitHub/GitLab/Bitbucket SCM, Jira/ServiceNow ITSM, Postgres CIS, Railway IaaS, AWS IaaS, OT heartbeat (16 adapter types as of this writing). Adding a 17th means one new adapter module plus one `_ADAPTERS` entry — no new scheduler code.

Ticks every `CONNECTOR_POLLER_TICK_S` seconds (default `60`) and polls whichever registered connectors are actually due, per that connector's own `poll_interval_s` (configured per-connector in the Dendrai UBO Configuration screen, default `1800`/30min — not an env var). Each adapter's `pull_events()` output is normalized and fed into `mcp_governance._ingest_system_event`, the same `system_telemetry` insert path GitHub-sourced and internal-sweep-sourced events already go through — `mcp_governance.start_polling()` picks up any resulting flagged row and adjudicates it exactly as it would any other source. A connector whose `pull_events()` raises, or whose credentials can't be decrypted (`CONNECTOR_ENCRYPTION_KEY` missing/rotated), is skipped for that tick and recorded via `record_poll_result(..., "error", ...)` — never crashes the loop or blocks other connectors in the same tick.

---

### Reporting (`reporting_catalog.py` + `reporting_endpoints.py`) — phase 0

Governed, read-only querying of curated datasets, so reports never involve raw SQL. A dataset is declared in code (columns, types, labels, admin-only flag); a JSON query spec picks columns, filters, grouping and ordering from it. Identifiers come only from the registry, values are always bound parameters, and runs are read-only with a 15 s timeout and a row cap. Every response carries a **manifest** (dataset and version, normalised spec, exact SQL and parameters, as-of time, row count, SHA-256 of the result) so a reviewer can re-run it; every run is written to the audit log with that hash. Design and roadmap: `project/docs/report-builder-and-audit-automation.md`. Add a dataset by calling `reporting_catalog.register(...)`.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/reporting/datasets` | Datasets the caller may read (admin-only ones hidden from others) |
| `GET` | `/reporting/datasets/{key}` | One dataset's columns, types and labels |
| `POST` | `/reporting/query` | `{"spec": {...}}` -> rows + manifest |
| `POST` | `/reporting/snapshots` | `{"spec", "note", "engagement"}` -> runs the query and stores a **signed, immutable** copy of the rows and manifest |
| `GET` | `/reporting/snapshots` | Snapshot metadata (filter by `dataset`, `engagement`) |
| `GET` | `/reporting/snapshots/{id}` | The stored manifest, rows and signature |
| `GET` | `/reporting/snapshots/{id}/verify` | Do the stored rows still match their hash, and is the payload what was signed? Reported separately |
| `POST` | `/reporting/snapshots/{id}/rerun` | Re-run the snapshot's query and say whether it reproduces, or whether the data or the dataset definition has changed |

Starter datasets: `controls`, `risk_scores`, `pbc_evidence`, `audit_log` (admin only).

#### Report-as-Code (`reporting_definitions.py` + `reporting_definition_endpoints.py`)

A report is a versioned JSON definition: parameters plus blocks (`text`, `kpi`, `table`, `chart` with `bar` or `line`). Every data block carries a governed query spec, and values can be `{"$param": "name"}` placeholders that are bound like any other value. Definitions are validated when saved (unknown columns, bad chart columns, undeclared parameters and restricted datasets are rejected with a reason). Saving never edits: it appends a new **draft** version, and a version's content is immutable (database trigger). Lifecycle: draft -> **approved** (an admin who is not the author, and only if the report states its `objective`, `procedure` and `conclusion`) -> retired. Only an approved version can be **run**; any version can be **previewed** without a record.

A run executes every block (one failure fails the whole run) and stores a **signed, immutable run record** with the definition itself (not a reference), its hash, the resolved parameters, every block's manifest and every block's rows. `verify` checks the signature, the overall row hash, each block's row hash and the embedded definition's hash. `html` renders from the stored rows without querying; `rerun` re-executes and says per block whether it reproduces, the data moved, or the dataset definition changed. Reports that read an admin-only dataset, and their versions and runs, are visible to admins only.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/reporting/definitions/` | Latest version of each report |
| `PUT` | `/reporting/definitions/{key}` | `{"definition": {...}}` -> saves a new draft version |
| `GET` | `/reporting/definitions/{key}` | Version history |
| `GET` | `/reporting/definitions/{key}/versions/{v}` | One version with its definition |
| `POST` | `/reporting/definitions/{key}/versions/{v}/approve` | Admin, not the author, narrative required |
| `POST` | `/reporting/definitions/{key}/versions/{v}/retire` | Admin |
| `POST` | `/reporting/definitions/{key}/preview` | `{version?, parameters?}` -> data + HTML, no record |
| `POST` | `/reporting/definitions/{key}/run` | `{version?, parameters?, note?, engagement?}` -> signed run record + HTML |
| `GET` | `/reporting/definitions/runs`, `/runs/{id}` | Run records / one run with manifests and rows |
| `GET` | `/reporting/definitions/runs/{id}/verify`, `/runs/{id}/html` | Integrity check / stored rendering |
| `GET` | `/reporting/definitions/runs/{id}/xlsx` | Workbook from the stored rows: Summary (parameters, narrative, hashes), one sheet per block, and a Reperformance sheet (exact SQL, bound parameters, row count, hash per block). Text is written as text, never as a formula |
| `GET` | `/reporting/definitions/runs/{id}/pdf` | PDF from the stored rows: narrative, parameters, every block with all rows (cells over 1,500 characters are clipped; Excel is untruncated), the conclusion, and a Reperformance appendix (exact SQL, parameters, row count, hash per block). Footer carries run id and result hash. Built with `reportlab` |
| `GET` | `/reporting/definitions/runs/{id}/pptx` | PowerPoint deck: title, narrative, one slide per block with native editable charts, hashes slide. Tables show the first 15 rows and 8 columns and say so; each data slide's speaker notes hold that block's full SQL, parameters and hash. Built with `python-pptx` |
| `POST` | `/reporting/definitions/runs/{id}/rerun` | Fresh run compared block by block |

**Builder UI:** the *Report Builder* screen (`report-builder.jsx`, nav entry under Audit & Compliance, gated by the `reporting` screen permission) lists reports, edits them visually (dataset, columns, filters with parameter bindings, aggregates, ordering, KPI and chart blocks) or as raw JSON, saves new draft versions, previews in a sandboxed frame, approves/retires (admins), runs and records, and per run offers Verify, Re-run & compare, View, and Excel, PDF and PowerPoint downloads. **Field picker:** each block has a searchable field list (fields to slice by, and numbers to add up, with type badges and descriptions) beside the places a field can go: *Show*, *Summarise*, *Filters*, *Sort and size*. Click a field to show it; the Σ menu adds a total, average, count, lowest or highest (only the options valid for that field's type); *Filter* adds a plain-English condition ("Framework is any of SOX, ISO") with a value picker fed by `GET /reporting/datasets/{key}/columns/{column}/values` (up to 50 distinct values, text and yes/no columns, same restriction rules as queries). There is no "group by" to manage: summarised values are worked out for each combination of the fields shown. Each block has a one-sentence summary, plain-language problems (e.g. a KPI that would return several rows), "pick the axes for me", and *Show sample rows* (the first 10 real rows, not saved, nothing audited beyond the normal query log; parameter filters use the parameter default). Summaries carry an optional `label` (the column heading, e.g. "Number of controls"), which does not change the SQL. Its pure logic is checked by `node report-builder.helpers.test.mjs` and the editor components by `node report-builder.render.test.mjs` (server-side render of every block type).

Not yet: PDF and PPTX export, scheduled runs, and AI-drafted definitions. The HTML renderer is the reference; its charts are simple inline SVG.

**Snapshots** (`reporting_snapshot.py`) are what make a report reperformable after the source data moves, and they are required before a report goes to an auditor. The payload (manifest, who, why, engagement) and the rows are stored as exact text and signed with HMAC-SHA256 using the tenant's evidence signing key (`EVIDENCE_SIGNING_KEY`; a snapshot cannot be created without one). A database trigger rejects UPDATE and DELETE on `observability.report_snapshots`; the signature is the second line of defence if database access cannot be trusted. Snapshots of admin-only datasets are visible only to admins. Rotating the signing key makes older snapshots fail `verify` with "signature invalid"; keep old keys if you rotate. Creation and verification are audit-logged (`report_snapshot_created`, `report_snapshot_verified`; a failed verification is logged as a failure and should be treated as a security event).

#### Tick-and-tie (`tieout.py` + `tieout_endpoints.py`)

Compares two sources key by key and records a **tickmark** for every item, signed and append-only like snapshots.

| Mark | Meaning |
|---|---|
| T | Tied: amounts agree exactly |
| R | Within the stated tolerance |
| D | Difference beyond tolerance (exception) |
| L | In the left source only (exception) |
| X | In the right source only (exception) |

- **Tolerance:** `abs` and/or `pct` (percent of the left amount); a difference is within tolerance if it meets either. Default is none (exact only). The tolerance is also stored as a plain-language sentence.
- **Matching:** exact key. A repeated key is summed and its line count recorded. Amounts are decimals; a non-numeric amount is an error, never a zero.
- **Required text:** `objective` and `procedure` in the spec, and a `conclusion` with the request.
- **Sources:** a stored signed snapshot (checked first; one that fails verification is refused) or `inline` rows with a label saying where they came from. Inline rows are kept inside the signed record. A tie-out built on a restricted dataset is admin-only.
- **Verify:** `GET /reporting/tieouts/{id}/verify` checks the signature, the item hash, that each source snapshot still hashes to what was used, and that the marks follow from the sources.
- **Endpoints:** `POST /reporting/tieouts`, `GET /reporting/tieouts`, `GET /reporting/tieouts/legend`, `GET /reporting/tieouts/{id}`, `GET /reporting/tieouts/{id}/verify`.
- **Screen:** Tick & Tie in the Audit nav ([tie-out.jsx](../tie-out.jsx), shares the `reporting` permission): paste figures or pick a signed snapshot for each side, set tolerance, write the objective, procedure and conclusion, then view the stored record with legend, counts, an exceptions-only filter and Verify.
- **Not yet:** no export, no fuzzy or many-to-many matching, and external auditors cannot see tie-outs.

### External Auditors — audit portal (`external_auditor.py` + `external_endpoints.py`)

A third-party auditor gets an account with the `external_auditor` role (a protected system role, seeded at startup). Admins create the account in User Management like any other, then assign it to engagements on **PBC Requests > Auditor access**. The auditor signs in with the normal login and sees only the **Audit Portal** (`auditor-portal.jsx`) instead of the application: the engagements assigned to them, each engagement's PBC requests (with the requirement as it was raised, automatic check findings, who submitted and who reviewed) and the linked evidence item, and the signed report runs recorded for the engagement (view, **Verify**, and Excel, PDF and PowerPoint downloads carrying the reperformance detail). It is read-only.

How it is kept safe (the rest of the platform authorises by blocklist, which would let a new role do everything, so this role is handled the opposite way):
- **Deny by default, enforced twice.** `external_auditor.path_allowed` lists the only reachable paths: `/auth/me`, `/auth/logout`, `/auth/change-password`, `/auth/touch` and `/external/`. The check runs in the global auth middleware (using the role in the session token) and again in `get_current_user` (using the role read from the database), so every other endpoint is refused regardless of how it authorises, and a stale session cannot outlive a role change. Refusals are audit-logged (`external_access_denied`, with which layer refused).
- **Assignment scoping.** Every portal call is limited to assigned engagements. An engagement the caller is not assigned to returns 404, indistinguishable from one that does not exist, and is logged as denied. Runs with no engagement, and runs that read restricted datasets (such as the audit log), are never visible. Evidence is reachable only through a request in an assigned engagement, and internal model notes on evidence are not included.
- **Grants** require an active account that currently has the role, and an engagement label that exists. Removing access applies on the next request.
- **Role changes** into or out of `external_auditor` sign the account out everywhere.
- **Everything is logged** (`external_view`, `external_download`, `external_engagement_granted/revoked`); a failed Verify is logged as a failure.

Endpoints: `GET /external/engagements`, `/external/requests?engagement=`, `/external/requests/{id}/evidence`, `/external/runs?engagement=`, `/external/runs/{id}[/verify|/html|/xlsx|/pdf|/pptx]` (auditor); `GET|PUT|DELETE /external/admin/access` (admin).

Limits: access is by engagement label (free text, as used on requests and runs), so a typo on one side hides material until corrected; auditors cannot comment or ask questions in the portal yet; accounts are created by admins, with no invite links; the same password login as employees applies.

### PBC Requests — Request-as-Code (`pbc_request_tool.py` + `pbc_request_endpoints.py`)

A control declares what evidence it needs; an engagement's request list is generated from those declarations instead of built by hand. Each request freezes a copy of its requirement, so later edits never change what was asked. Logged evidence (from the PBC Evidence Log) is linked to a request and checked automatically against that frozen requirement (wrong control, period not covered, signature, freshness); a person then accepts or rejects, and the reviewer must differ from whoever submitted or logged the evidence. A rejection needs a written note. Overdue is derived from the due date. All actions are audit-logged (`category="pbc"`).

**Screen:** *PBC Requests* (`pbc-requests.jsx`; permission shared with the PBC Evidence Log) has the status board, a request list with filters, Link evidence / Review actions (the buttons hide what cannot work; the server enforces independence and the note-on-rejection rule), a Generate tab and a Requirements tab. Helpers are checked by `node pbc-requests.helpers.test.mjs`.

**Reminders** (`pbc_reminder_sweep.py`, hourly): an unanswered request gets one reminder per kind: `due_soon` (3 days before), `due_today`, `overdue`, and `escalation` (7+ days late). Only the current kind is sent, so a long-overdue request is not buried under a backlog. Reminders go to the existing `MCP_ALERT_WEBHOOK_URL`, grouped per kind, and each (request, kind) is claimed in `observability.pbc_request_reminders` before sending, so restarts and extra instances never duplicate. **Limits:** nothing is sent (or claimed) if no webhook is set; with `TENANT_MODE=multi` the sweep sends nothing, because the webhook is one global URL and reminders name a tenant's engagements and controls; a failed webhook call is not retried. Reminders go to the channel, not to the individual owner (owners are free text, not accounts). Not yet built: automatic collection from connected systems.

| Method | Endpoint | Description |
|---|---|---|
| `PUT` | `/pbc-requests/requirements` | Declare or update a control's evidence requirement |
| `GET` | `/pbc-requests/requirements` | List requirements |
| `POST` | `/pbc-requests/generate` | `{engagement, period_start, period_end, due_date, control_ids?}` — idempotent |
| `GET` | `/pbc-requests/` | Requests, with `display_status` (adds `overdue`) — `?engagement=&status=&control_id=` |
| `GET` | `/pbc-requests/summary` | Status board counts and percent accepted |
| `POST` | `/pbc-requests/{id}/receive` | Link a logged evidence item and run the checks |
| `POST` | `/pbc-requests/{id}/review` | `{decision: accepted\|rejected, note}` |

---

### Authentication (`auth_db.py` + `auth_endpoints.py`)

JWT-based auth system integrated into `api_server.py`. Provides local login with bcrypt hashing, four SSO providers via PKCE OAuth 2.0, and JIT provisioning for new SSO users.

**Default accounts (both require password change on first login):**

| Username | Initial password | Role |
|---|---|---|
| `admin` | `AUTH_SEED_ADMIN_PASSWORD`, or a random one-time password printed once in the startup log | admin |
| `dendrai` | `AUTH_SEED_USER_PASSWORD`, or a random one-time password printed once in the startup log | user |

> Older versions of this project seeded fixed, publicly documented passwords. If a deployment was created back then and those accounts were never changed, change them now (Configuration > User Configuration, or `PUT /auth/admin/users/{id}/password`).

**Auth endpoints (prefix `/auth`):**

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/auth/login` | Local username + password login (rate-limited per IP, and throttled per account after repeated failures) |
| `POST` | `/auth/logout` | Revoke session cookie |
| `GET` | `/auth/me` | Current user info |
| `POST` | `/auth/change-password` | Change password (history-checked, revokes all sessions) |
| `GET` | `/auth/sso/providers` | List enabled SSO providers |
| `GET` | `/auth/sso/{provider}/start` | Begin PKCE OAuth flow |
| `GET` | `/auth/sso/{provider}/callback` | Token exchange + JIT provisioning |
| `GET` | `/auth/admin/audit-log` | Tamper-evident audit trail (admin) — `?category=&actor=&action=&target=&outcome=success\|failure\|denied&since=&limit=` |
| `GET` | `/auth/admin/audit-log/events` | Catalog of every audited event type, its outcomes and meaning (admin) |
| `GET` | `/auth/admin/audit-log/verify` | Verify the audit trail's hash chain (admin) |

**User preferences:** `PUT /auth/users/me/preferences` merges a small JSON object into `auth.users.preferences` (shallow merge). `panelSizes` (`navW`, `railW`, `chatW`, `topH`) is validated and clamped server-side (`_clean_panel_sizes`); a `null` value resets that size. Tests: `test_panel_preferences.py`.

**Middleware:** `_DendraiAuthMiddleware` (Starlette `BaseHTTPMiddleware`) validates JWT on all routes except `/auth/`, `/health`, `/db/status`, `/docs`, `/redoc`, `/openapi.json`, `/mcp/`, `/github/`.

**Database schema:** `auth` PostgreSQL schema with 4 tables — `auth.users`, `auth.password_history`, `auth.sso_identities`, `auth.sessions`.

**Platform audit trail (`observability.audit_log`, `db.py`):** a hash-chained, HMAC-signed, append-only log — same tamper-evidence construction as `evidence_records` (see DevOps Monitoring above), but generic (`category`/`action`/`actor`/`target`/`detail`) rather than SARIF-shaped, and never deduplicated (every call is its own row). Every row has an `outcome` — `success`, `failure` (attempted but not completed: bad password, validation error, blocked by a safety rule, internal error; `detail.reason` is a short code) or `denied` (a permission or session check refused it) — and the outcome is part of the signed payload. `_audit()` / `_reject()` in `auth_endpoints.py` record sign-ins and failures, rate-limit hits, idle-session expiry, logout, SSO provisioning, password changes and resets, user and role CRUD, role and screen-permission changes (with old and new values), and refused access to admin or screen-restricted endpoints (`category="auth"`). The audit log holds events that have no domain table of their own; it is not a copy of approvals, findings or risk decisions. The full list of event types is in `audit_events.py` (served at `GET /auth/admin/audit-log/events`); add a catalog entry whenever you add an audited event, and `test_audit_outcomes.py` fails if you forget. Never put passwords or tokens in `detail`. `mcp_guards.audit_log()` now writes here too (`category="mcp_tool"`), replacing what used to be a local flat file (`mcp_audit.log`) that was silently wiped on every redeploy since no volume was mounted for it — the flat file is kept only as a last-resort fallback when the database itself is unreachable. Each row's `signature` is `HMAC-SHA256(record_json, AUDIT_SIGNING_KEY)` and `chain_hash = sha256(prev.chain_hash + this.signature)`, inserted under an advisory lock; `db.verify_audit_chain()` walks the table and reports the first broken link, if any. `AUDIT_SIGNING_KEY` is optional — a missing key falls back to a random per-process key (chain-hash tamper-evidence still works; only HMAC re-verification of old signatures is lost across a restart, a documented degradation, not a silent one). Insertion never raises — an audit-logging failure must never block the action it's recording.

---

### AI endpoints (`ai_endpoints.py`)

Claude-powered analysis layers. All require `ANTHROPIC_API_KEY`; return HTTP 503 without it.

- Gate 1 / Gate 2 HITL recommendations
- Narrative risk analysis
- Persona briefs (CAE, CFO, Audit Committee)
- Agent investigation memo

**Cost and latency controls** (all in `claude_client.py` unless noted):
- Prompt caching of stable prefixes (minimum size `DENDRAI_CACHE_MIN_CHARS`, default 5000).
- Model tiers: `DENDRAI_CLAUDE_MODEL` for main work, `DENDRAI_CLAUDE_FAST_MODEL` (default `claude-haiku-4-5`) for light tasks, `DENDRAI_CLAUDE_FALLBACK_MODEL` as fallback.
- Result caches: the investigation memo is reused for `DENDRAI_INVESTIGATE_CACHE_HOURS` (default 12); other endpoints probe their own cache first (`ai_endpoints._cache_probe`).
- Async jobs (`ai_jobs.py`): `POST /ai/jobs/{kind}` takes the same body as the synchronous endpoint and returns `{job_id, status, deduped}`; `GET /ai/jobs/{id}` returns `running | done | error` and the result. Polling reads a database row and costs no tokens. An identical submission while one is running attaches to the existing job.
- Batch API (`ai_batch.py`): background work nobody is watching (the map-detection sweep) is submitted as a Message Batch at half price when `DENDRAI_USE_BATCH_API=1` (default). State lives in `ai_batches` / `ai_batch_items`, so any worker can collect results. `DENDRAI_BATCH_POLL_INTERVAL_S` (default 120) sets the poll timer.
- Daily budget: `DENDRAI_DAILY_USER_BUDGET_USD` (default `0` = off) blocks further AI calls for a user once their day's spend reaches it, with a message naming the reset time (00:00 UTC).
- `python token_baseline.py [days]` (needs `DATABASE_URL`) prints spend by call label.

---

### Token cost tracking (`token_cost_tool.py` + `token_cost_mcp_server.py`)

Tracks input/output token counts and estimated USD cost per AI call, per run.

**REST endpoints:** `GET /history/runs/{run_id}/token-cost`, `GET /history/runs/{run_id}/ai-analyses`

**Token Usage screen** (`GET /token-usage/summary?days=N`, frontend `project/token-usage.jsx`): every LLM call made through `claude_client.py` (structured completions, free-form completions, the tool-use agent loops, and the chat streaming endpoint) is attributed to the authenticated caller and recorded to `token_usage_calls` with `user_id`/`username`, in addition to the existing `label`/`model`/token/cost columns. `label` is the "by feature/source" axis shown in the UI (`"chat"`, `"gate1"`, `"narrative"`, `"pac_draft_rego"`, etc.) — there's no separate per-MCP-server token cost, since MCP tool calls themselves are free function calls; only the orchestrating Claude call that decides to invoke them costs tokens. The endpoint also returns all-time calendar rollups (by month, month-to-date, by year, year-to-date) computed from `cost_usd` as stored at recording time, i.e. the pricing in effect when each call was actually made, not recomputed against current pricing. Calls made before this feature existed have no `user_id` and show as "Unknown". Nav-permission-gated like any other non-admin screen (`auth.screen_permissions`), not hardcoded admin-only, so an admin can grant/restrict it per user from User Configuration → Screen Access.

---

---

### MCP Telemetry Proxy (`mcp_telemetry_proxy.py`)

Transparent stdio relay that wraps any FastMCP server. Captures every JSON-RPC 2.0 message, computes per-call latency, runs real-time risk detection, and writes telemetry to PostgreSQL asynchronously — without adding latency to the forwarding path.

#### How it works

```
CLIENT stdin/stdout
     │
     ▼
MCP TELEMETRY PROXY
  relay_stdin  ────────────► subprocess.stdin
  relay_stdout ◄────────────  subprocess.stdout
  (fire-and-forget DB write)
     │
     ▼
FASTMCP SERVER (subprocess)
```

#### Usage

```bash
# Wrap any FastMCP server:
python mcp_telemetry_proxy.py -- python edgar_mcp_server.py

# With a named server tag:
python mcp_telemetry_proxy.py --name edgar -- python edgar_mcp_server.py
```

In `claude_desktop_config.json` or `.claude/settings.json`:
```json
{
  "mcpServers": {
    "edgar": {
      "command": "python",
      "args": [
        "/path/to/mcp_telemetry_proxy.py",
        "--name", "edgar",
        "--",
        "python", "/path/to/edgar_mcp_server.py"
      ]
    }
  }
}
```

#### Detection rules (run on every message)

| Flag | Description |
|---|---|
| `prompt_injection` | Keyword scan in tool arguments for known injection phrases |
| `sensitive_data` | Regex match for SSNs, credit card numbers, PEM keys, Bearer tokens, API keys |
| `large_response` | Response payload >100 KB |
| `high_frequency` | Same tool called >`PROXY_FREQ_THRESHOLD` times within `PROXY_FREQ_WINDOW_S` |
| `escalation_sequence` | Tail of session history matches a known dangerous sequence (e.g. `read_file → write_file → shell`) |

#### Pre-execution blocking gate

Tools in `PROXY_BLOCKING_TOOLS` are paused before forwarding. The proxy inserts a `PENDING` hold into `observability.tool_call_holds`, then polls for an operator decision from the dashboard Holds tab. `DENIED` sends a JSON-RPC error `-32600` back to the client; `APPROVED` or `TIMEOUT` resumes forwarding normally.

Default blocking tools: `shell, execute, bash, run_command, drop, truncate, delete_file, exec_sql`

---

### Dendrai UBO Governance Brain (`mcp_governance.py`)

Background service that consumes flagged telemetry rows and runs them through the full UBO medallion pipeline:

```
Bronze → Silver (heuristic policy checks) → Gold (risk score) → Council (Quant + Linguist + Graph Architect + real PaC/Rego → Adjudicator)
```

Adjudication results are written to `observability.adjudicated_tool_calls`. Started automatically alongside `api_server.py`.

**Real Policy-as-Code evaluation, not just Silver's heuristics**: Silver's own policy checks (`POL-CORE-*`/`POL-SAP-*`/`POL-GH-*`/etc., `UBO/pipeline/silver.py`) are a separate, hardcoded Python rule set — they were never connected to the actual saved Rego modules editable on the Policy-as-Code screen. `_evaluate_pac_policy()` (`mcp_governance.py`) closes that gap: every URO is additionally checked against the real Rego module (via `db.get_latest_pac_module`, falling back to the built-in defaults) for whichever PaC process its `source_system` maps to (`_SOURCE_SYSTEM_TO_PAC_PROCESS` — a starting default, e.g. GitHub → `itgc`, Oracle Fusion → `procure_to_pay`; adjust as real usage clarifies which process actually applies per system). Any fired deny rules are folded into `policy_violations` alongside Silver's own, and the evaluation appears as a distinct `"Policy-as-Code (Rego)"` voice in `council_votes` — same generic append pattern used for the optional LLM 4th-opinion voice, so the existing UI (`cem.jsx`) renders it with zero frontend changes. Uses the real `opa` binary when available, the same heuristic simulation as the Evaluate button otherwise — never blocks adjudication on failure (best-effort, like the rest of this pipeline's optional enrichments).

**Verdict types:** `ESCALATE`, `MONITOR`, `CLEAR`, `INSUFFICIENT_DATA`  
**Risk tiers:** `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`

#### Additional capabilities

| Capability | Description |
|---|---|
| Alert webhook | ESCALATE verdicts POST a Slack-compatible payload to `MCP_ALERT_WEBHOOK_URL` |
| Suppression allowlist | Known-good `(server, tool, args-hash)` triplets auto-clear without entering the pipeline |
| Session timeline | Chronological call view joined to adjudication verdicts for a given session UUID |
| Coverage report | Per-tool flag rate; 0% flag-rate = potential governance blind spot |
| Pre-execution holds | Approve or deny blocking-gate holds from the dashboard |

#### Observability REST endpoints (prefix `/observability`)

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/telemetry/summary` | P50/P95/P99 latency + error rate per tool |
| `GET` | `/telemetry/flagged` | Recent tool calls that fired ≥ 1 governance flag |
| `GET` | `/telemetry/adjudicated` | UBO adjudication results (filter by `?tier=HIGH`) |
| `GET` | `/telemetry/human-review` | Adjudications requiring human review, sorted by risk score |
| `POST` | `/telemetry/process` | Manually trigger one governance batch |
| `GET` | `/telemetry/raw` | Raw mcp_telemetry rows for the live-stream feed |
| `PUT` | `/telemetry/adjudicated/{id}/review` | Mark as human-reviewed; optionally override verdict |
| `GET` | `/holds` | Pending pre-execution holds awaiting operator decision |
| `PUT` | `/holds/{id}/resolve` | Approve or deny a hold — body: `{status, resolved_by}` |
| `GET` | `/session/{session_id}/timeline` | All calls for a session in chronological order |
| `GET` | `/coverage` | Per-tool flag rate table; annotates blind spots |
| `GET` | `/suppressions` | Active + inactive suppression rules |
| `POST` | `/suppressions` | Add a suppression rule — body: `{server_name, target_tool, tool_args_hash, reason}` |
| `DELETE` | `/suppressions/{id}` | Soft-delete (deactivate) a rule |

#### Monitored Systems — push-model ingestion for non-MCP agents/systems

Any external system (a LangChain/OpenAI/custom-loop agent, Saviynt, SAP, ServiceNow, ...) that isn't behind an MCP server registers here to get a per-system, revocable ingest API key, then POSTs its own events to `POST /observability/telemetry/ingest` with `Authorization: Bearer <ingest_api_key>` — the framework-agnostic path described in the top-level README's "Governing non-MCP AI agents." The key is issued encrypted at rest (`CONNECTOR_ENCRYPTION_KEY`, see the environment variable table above) rather than as a plaintext UUID.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/systems` | All registered systems, with activity stats and the (decrypted, for display) ingest API key |
| `POST` | `/systems` | Register a new system — issues a fresh encrypted ingest API key |
| `PUT` | `/systems/{id}` | Update a system's config (does not touch its key) |
| `DELETE` | `/systems/{id}` | Deactivate (soft delete) |
| `POST` | `/systems/{id}/rotate-key` | Issue a fresh encrypted key, invalidating the old one — the migration path for a system still on the legacy plaintext `ingest_api_key` column |

---

## Database persistence

Set `DATABASE_URL` to enable a PostgreSQL-backed schema covering:

- Company reference data + EDGAR metadata
- XBRL financial time-series
- FRED macro series and correlations
- Risk loop runs, risk scores, scenario analyses, forecasts
- HITL decisions (Gate 1 per-risk, Gate 2 per-objective)
- RSS signals and articles
- Risks-as-Code OSCAL + COSO ERM artifacts
- AI analysis outputs and token usage
- **Policy-as-Code modules** (`pac_policy_modules`, `pac_policy_approvals`, `pac_external_hooks`)
- **Controls-as-Code artifacts** (`controls_as_code_artifacts`)
- **Controls catalog + assurance metadata** (`controls_catalog` — `last_fired_at`/`last_verified_at`/`last_test_passed` per control_id)
- **Authentication** (`auth.users`, `auth.password_history`, `auth.sso_identities`, `auth.sessions`)
- **MCP observability** — `observability` schema:
  - `mcp_telemetry` — every JSON-RPC call logged by the proxy
  - `adjudicated_tool_calls` — Dendrai UBO Governance Brain verdicts
  - `tool_call_holds` — pre-execution holds (PENDING / APPROVED / DENIED / EXPIRED)
  - `tool_call_suppressions` — suppression allowlist rules
  - `tool_latency_summary` — materialized view: P50/P95/P99 per tool
  - `flagged_calls` — view: telemetry rows with at least one risk flag
  - `poll_connectors` — Fernet-encrypted credentials for every scheduled poll-based connector (Oracle Fusion, SAP HANA, SailPoint, Dynamics 365, NetSuite, GitHub/GitLab SCM, Jira/ServiceNow ITSM, Postgres CIS, Railway IaaS)
  - `evidence_records` — immutable, HMAC-signed SARIF findings log
  - `scm_repository_state` / `scm_drift_events` — last-known-good branch-protection snapshot + drift/time-series log ("2am override" detection)
  - `risk_waivers` — time-boxed, hash-keyed HITL-approved exceptions, auto-expired hourly
  - `pipeline_attestations` — OIDC/SLSA/env-hash/Cosign/SBOM pipeline provenance
  - `itsm_tickets` — Jira/ServiceNow tickets tracking findings, with SLA due/breach timestamps
  - `pac_test_runs` — negative-control test run history (schema-contract + corpus results), audit evidence
  - `identity_role_edges` / `sod_violations` — Oracle Fusion user↔role assignments and open SoD violations, full-refreshed hourly by `identity_graph_sync.py`
  - `audit_log` — hash-chained, HMAC-signed, append-only platform audit trail (identity/access changes + MCP tool calls) — see "Authentication" above
- **Journal Entry Testing** — reuses Exception Management's `exception_control_events`/`exception_model_inferences`/`exception_auditor_triage` tables (`control_id` prefixed `JE-*`, `event_type='JOURNAL_ENTRY'`); `raw_payload` is Fernet-encrypted at rest (`CONNECTOR_ENCRYPTION_KEY`) and purged past `EXCEPTION_EVENT_RETENTION_DAYS` (default 400d) by `pii_retention_sweep.py`
- **Regulatory Change Management** (`regulatory_change_versions`, `regulatory_change_proposals`) — fetched feed-text snapshots (sha256-deduped) and the LLM-drafted proposals awaiting/recording a human decision

Without `DATABASE_URL` the pipeline runs in stateless mode — all data is returned in the API response but nothing is persisted.

Run history endpoints require the database: `GET /history/runs/{ticker}`, `GET /history/runs/{ticker}/{run_id}`.

---

## Infrastructure endpoints

| Endpoint | Description |
|---|---|
| `GET /health` | Service health, AI availability, model name |
| `GET /db/status` | Database connectivity and configuration |
| `GET /docs` | Swagger UI (all endpoints) |