# Intelligenza: validation, backtest, SOC 2 and EU AI Act assessment

Written 2026-12-14. Based on reading the code and docs, running the new Postgres integration tests, and running the backtest on the cached EDGAR panel. **This is an engineering gap analysis, not an attestation and not legal advice.** SOC 2 is a report a licensed CPA firm issues about an organisation's controls over time; software can only be *designed to support* it. EU AI Act classification and dates need counsel to confirm.

---

## 1. Postgres validation of the reporting SQL

**Method.** A throwaway `postgres:16-alpine` container on localhost (never the Railway database in `.env`). The full schema was applied with `db.init_db()`. Then `test_postgres_integration.py` drove the real FastAPI routers against it.

| Result | Detail |
|---|---|
| Schema applies on Postgres 16 | 130 tables, including `report_snapshots`, `report_runs`, `report_tieouts`, `report_definition_versions`, `pbc_*`, `engagement_access`. Only pgvector was missing, and that part is optional. |
| 9 of 9 integration tests pass | Read-only governed queries, aggregates and filters, SQL-injection value bound and not executed, snapshot create/verify/rerun, append-only trigger rejects UPDATE and DELETE, tamper detected with the trigger bypassed, report-definition lifecycle with signed run and HTML/XLSX export, tie-out stored and verified, audit-log rows written. |
| TLS to the database | Enforced by default (`sslmode=require`) and refused the plaintext local container until overridden. That is the right behaviour. |

**Not yet validated:**
- The PBC request and external-auditor endpoints (`pbc_request_endpoints.py`, `external_endpoints.py`) are not in the integration suite.
- Tie-outs with *snapshot* sources are covered only by unit tests.
- Multi-tenant mode (per-tenant DB and signing keys) was not exercised.
- No load or concurrency test (for example two simultaneous `report_definition_versions` saves).
- Run the suite against the Railway UAT database only with a separate disposable schema and your approval.

To run: see the header of `test_postgres_integration.py`. Add it to CI beside the existing Postgres service, which is already configured.

---

## 2. Backtest of the financial risk scores

**What was tested.** The deterministic financial-ratio layer (Altman Z'', accruals, leverage, ROA, loss flag, size, sales growth) and the fitted logistic model. The outcome is what the company filed in the next 12 months: restatement (8-K 4.02), auditor change (8-K 4.01), or late annual report (NT 10-K). Fit on years up to 2022, test on later years (1,773 company-years, 632 companies). Intervals come from a bootstrap that resamples companies. Reproduce with `python backtest_scores.py`.

**Headline (test AUC, 0.5 = no skill):**

| Event (test events) | Fitted model | Altman Z'' | Size (small = riskier) | "Had a prior event" rule |
|---|---|---|---|---|
| Restatement (26) | 0.784 [0.685, 0.854] | 0.747 | 0.747 | 0.715 |
| Auditor change (155) | 0.750 [0.714, 0.785] | 0.625 | 0.736 | 0.650 |
| Late filing (61) | 0.894 [0.858, 0.925] | 0.705 | 0.848 | 0.823 |

**What this supports:**
1. The scores do rank risk. Every fitted-model interval is clear of 0.5, and the top-quintile lift is 2.7x for restatement, 2.6x for auditor change and 4.3x for late filing.
2. The model beats the naive "had a recent event" rule by +0.07 to +0.10 AUC. The restatement gain is thin (90% interval +0.004 to +0.140, on only 26 events). The other two are clearly positive.
3. **A large share of the signal is company size.** Small companies are riskier, and size alone nearly matches the model on auditor change and late filing. This is a real pattern, not a fault. But do not describe the model as having "detected accounting risk" when much of it is detecting "small company".

**What this contradicts, and needs a decision:**
- **Accruals is anti-predictive in the intuitive direction.** High accruals scored as higher risk gives AUC 0.373 for restatement and 0.384 for late filing (the late-filing interval sits entirely below 0.5). Higher accruals went with *lower* risk in this sample. This is a one-variable result confounded by size and losses, so it does not prove the Beneish idea is wrong. But any rule in `risk-engine.js` that raises a score because accruals are high is not supported by this data. The simplified 5-of-8 M-score (the model card's known limitation 2) should be tested the same way before it is relied on.
- **Sales growth carries no signal** (AUC about 0.50 to 0.57).

**Limits of this backtest, stated so a client's data scientist does not find them first:**
- **Survivorship bias.** The universe is companies currently listed on Nasdaq and NYSE. Firms that failed or were delisted are missing, so discrimination is probably overstated.
- **The labels are filing proxies.** They miss "little r" revisions, enforcement actions, and restatements disclosed outside 8-K 4.02. 26 restatement test events is a small count.
- **Calibration is imperfect.** The stored model card shows slope 1.2 to 1.45, so predicted probabilities are somewhat too compressed. Treat the output as a ranking, and quote probabilities as approximate (the code already applies a recalibration for two of the three events).
- **Z'' is also a model input**, so it is not an independent test of Z''.
- **Not backtested:** the composite category scores, 25-point RAG thresholds, quarterly projections, allegation layer, and anything using 8-K text, FRED or RSS. That needs a point-in-time replay of those sources through `risk-engine.js`, which does not exist yet. Until it does, the claim is "the financial-ratio layer discriminates", not "Intelligenza's risk scores are validated".

---

## 3. SOC 2 (Trust Services Criteria)

**Rating key:** Strong = built and verifiable in code. Partial = built but incomplete or unverified. Gap = not found. Org = an organisational control that no software can supply.

### Security (Common Criteria)

| Criteria | Status | Evidence found | Gap or action |
|---|---|---|---|
| CC1 Control environment | Org | None in the repo | Board or management oversight, code of conduct, background checks, org chart. |
| CC2 Communication | Gap | Model card and README are good internal documentation | No security policy set, no customer-facing system description. SOC 2 requires a written description of the system. |
| CC3 Risk assessment | Org | The product assesses client risk | The company's own risk assessment and fraud-risk consideration are needed. |
| CC4 Monitoring | Strong | PSI drift incidents with correction logging; connector credential-rotation sweep; AI acceptance drift | Record who reviews these and how often. The model card admits no one has reviewed the fairness signals yet. |
| CC5 Control activities | Partial | Policy-as-Code on real OPA | Controls need written owners and frequencies. |
| CC6.1 to 6.3 Logical access | Partial | bcrypt with password history; progressive lockout (5 failures, up to 15 min); login rate limiting; httpOnly, secure, SameSite=strict cookies; role and per-screen permissions; deny-by-default `external_auditor` role; preparer/reviewer separation; per-system revocable ingest keys | See the open points below. |
| CC6.6 to 6.7 Boundary and transport | Partial | HSTS; DB TLS enforced by default; connector credentials encrypted at rest | In single-tenant mode CORS is `allow_origins=["*"]` (`api_server.py:961`). The only security header I found in `api_server.py` is HSTS, with no CSP, X-Frame-Options or nosniff. These may be set at the host, so confirm on the live URL. |
| CC7.1 to 7.2 Detection | Partial | Audit log with outcome (success, failure, denied); tamper-evident hash-chained evidence; drift monitoring | No alerting or on-call path to a person was found. |
| CC7.3 to 7.5 Incident response and recovery | Gap | None found | Incident response plan, severity levels, customer-notification process, post-incident review. |
| CC8 Change management | Partial | CI runs the pytest suite on every PR and push to main; `RELEASING.md` | No SAST, dependency audit or Dependabot found in CI (gitleaks is installed in the Dockerfile; confirm it runs in CI). Branch protection and required reviews are GitHub settings I cannot see. Commit history shows batches of files with no message, and a large uncommitted backlog now. Auditors sample changes for approval and testing evidence. |
| CC9 Vendor and risk mitigation | Gap | Vendors are used (Anthropic, Railway, SEC, FRED) | Vendor inventory, due diligence, and their SOC 2 reports on file. |

**On MFA and SSO.** A SOC 2 auditor and most enterprise buyers will ask about MFA under CC6.1. You have already ruled out further MFA/SSO work, so I am not recommending it. The practical consequence is that this needs to be documented as a deliberate decision with the compensating controls above (lockout, rate limiting, strict cookies, session expiry, reviewer separation), so the answer is ready when asked. That is a decision to record, not a gap to build around.

### Other categories

| Category | Status | Notes |
|---|---|---|
| **Availability (A1)** | Gap | No backup, restore-test, RPO/RTO or capacity documentation found. Railway offers platform backups, but you must configure them, document them, and test a restore. This is the weakest category. |
| **Confidentiality (C1)** | Partial | Strong isolation: one database per tenant, separate per-tenant signing keys, and credentials encrypted. Missing: data classification, a stated retention schedule beyond exception events (400 days), and a secure-disposal procedure. |
| **Processing integrity (PI1)** | **Strong, now evidenced** | Signed immutable snapshots, reperformance manifests, frozen requirements, reviewer independence, deterministic checks, and the real-Postgres tests above. This is your best category and the one competitors will struggle to match. |
| **Privacy (P1 to P8)** | Partial | Retention purge exists. Exception events carry actor names, so you process personal data. Missing: notice, data-subject access and deletion workflow, and a sub-processor list that includes Anthropic. Include Privacy only if clients need it. |

**Recommended scope.** First Type I report, then a 6 to 12 month Type II. Include Security, Confidentiality and Processing Integrity. Add Availability once backup and recovery are proven, and Privacy only if sales requires it. Using a compliance-automation platform and a readiness assessment first is the usual route.

---

## 4. EU AI Act

**Roles.** Anthropic is the provider of the general-purpose model (Claude). Dendrai is a *provider* of an AI system built on it. Your customers are *deployers*.

### Classification (needs counsel to confirm)

| Question | Finding |
|---|---|
| Prohibited practices (Art. 5) | None apparent. No biometric, social scoring, or manipulative features found. |
| High-risk under Annex III? | Probably **not** for the core use (enterprise risk and audit on public-company data and corporate controls). Annex III covers areas such as employment and worker monitoring, creditworthiness of natural persons, and essential services. |
| **Where it could become high-risk** | `exception_control_events` records an `actor`. If a customer uses AI output to evaluate or monitor named employees' performance or behaviour, that use moves toward Annex III employment. Treat this as a design question: allow customers to disable person-level attribution, and state in the terms that the system is not intended for employment decisions. |
| AI-agent governance module | It monitors software agents, not people, so it is not itself high-risk. It helps customers meet their own obligations. |
| Transparency (Art. 50) | Applies. Users interacting with the AI chat must be told it is AI. AI-generated text should be marked. Check that exported PDF/PPTX/XLSX reports carry the AI-generated label and not just the on-screen "Pending Review" banner. |
| AI literacy (Art. 4) | Applies to you and to customers. Offer short training material. |

**Timing caution.** The original application dates were 2 February 2025 (prohibitions and literacy), 2 August 2025 (general-purpose model rules), and 2 August 2026 (most remaining obligations including Annex III and Article 50). A "digital omnibus" proposal to postpone parts of this was under discussion at my knowledge cutoff. I do not know its final status as of today, so confirm the current dates with counsel.

### Voluntary alignment with the high-risk requirements (a sales strength)

| Article | Requirement | Where Intelligenza stands |
|---|---|---|
| 9 Risk management | Continuous risk process | Partial. Drift monitoring and a model card exist. No formal AI risk register for the product itself. |
| 10 Data governance | Data quality, bias examination | Partial. Bias findings are recorded (Automotive template asymmetry). The model card concedes there is no fairness assessment of Dendrai's own models. |
| 11 Technical documentation | Documentation | **Strong.** `MODEL_CARD.md` is unusually complete. Keep it current: it names `claude-sonnet-4-6`, so verify against the live default. |
| 12 Record-keeping | Automatic logs | **Strong.** `ai_analyses` stores model, effort, tokens and cost per output; audit log; tamper-evident evidence. |
| 13 Transparency to deployers | Instructions and limitations | Strong. The model card and backtest above document limits. |
| 14 Human oversight | Effective oversight | **Strong.** Every consequential AI output is gated; the LLM can only escalate; named human decisions are recorded. Be careful to say this is *enforced in code*, as the README does. |
| 15 Accuracy, robustness, cybersecurity | Declared accuracy | Partial. Section 2 now gives measured accuracy. Publish it in the model card, including the accruals result and survivorship caveat. Prompt-injection controls exist (`mcp_guards.py`) but need an adversarial test report. |
| 17 Quality management system | QMS | Gap. Requires documented procedures. |
| 72 Post-market monitoring | Monitoring plan | Partial. Drift and acceptance monitoring exist. Write them up as a plan with owners. |

---

## 5. Priorities, in order

1. **Commit the open work** and add `test_postgres_integration.py` to CI. A SOC 2 auditor samples changes, and an unreviewed backlog is a finding.
2. **Decide on accruals.** Either remove or reverse any score uplift that treats high accruals as risk, or document why it stays despite this result. Run the same test on the M-score.
3. **Add the backtest to `MODEL_CARD.md`** with the survivorship and "mostly size" caveats. Re-run `backtest_scores.py` whenever the model is retrained.
4. **Backup and recovery:** configure, document, and test a restore. Then write the incident response plan. These are the two largest SOC 2 gaps that are within your control.
5. **Security headers and CORS:** verify headers on the live host; restrict single-tenant CORS to the configured origin.
6. **CI security checks:** dependency audit, SAST, and gitleaks in the pipeline.
7. **Policy set and vendor list:** access control, change management, incident response, vendor management, data retention, and a sub-processor list naming Anthropic.
8. **AI Act hygiene:** confirm AI labels on exported reports, a chat AI disclosure, an option to disable person-level attribution, and a short acceptable-use statement excluding employment decisions.
9. **Point-in-time replay** of the full risk engine so the composite scores can be backtested, not just the financial layer.
10. **Engage a readiness assessor and counsel** to confirm SOC 2 scope and EU AI Act classification.
