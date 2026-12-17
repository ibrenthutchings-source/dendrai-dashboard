# Intelligenza: tenant provisioning runbook

For the operator who creates customer tenants. Written 2026-12-16 from `provision_tenant.py`, `tenant_admin.py`, `control_plane.py` and the Multi-Tenancy section of the README. It has not been run end to end against a real cluster: see "What is and is not verified".

Each tenant is a separate Postgres database (`tenant_<slug>`) with its own four secrets, served at `<slug>.<TENANT_ROOT_DOMAIN>`. There is no `tenant_id` column anywhere: the database is the isolation boundary.

---

## 1. One-time setup

| Item | What to do |
|---|---|
| Mode | Set `TENANT_MODE=multi` on the backend service (and in `project/agentic-tools/.env` for the operator machine). |
| Control-plane database | A small, separate Postgres database that holds only the tenant registry. Set `CONTROL_DATABASE_URL`. Every app instance needs it. |
| Root key | Generate once: `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`. Set `CONTROL_PLANE_ROOT_KEY`. **Back it up outside the database.** If it changes, every tenant's DSN and secrets become undecryptable and every tenant is unreachable until re-provisioned. |
| Admin DSN | A Postgres login with `CREATEDB` on the shared cluster. Set `TENANT_DB_ADMIN_DSN` on the operator machine only. The app does not read it at request time, so keep it out of the app's runtime variables. |
| Domain | Set `TENANT_ROOT_DOMAIN` (default `dendrai.ai`). Create a wildcard DNS record `*.<root>` and a wildcard TLS certificate, both pointing at the app. **Confirm with your host that wildcard custom domains and certificates are supported. This was not checked.** |
| Cache and pools | `TENANT_CACHE_TTL_S` (default 30) is how fast a suspension takes effect. `TENANT_POOL_CACHE_SIZE` (default 50) is open pools per app instance; raise it, and check the Postgres connection limit, if more than 50 tenants are active at once. |
| Restart | Restart the app after changing any of the above. |

## 2. Provision one tenant

```bash
cd project/agentic-tools
python provision_tenant.py --slug acme --display-name "Acme Corp" 2>&1 | tee provision-acme.log
```

Slug rules: 3 to 63 lowercase letters, digits or hyphens, starting with a letter, not ending in a hyphen. It becomes the subdomain and the database name (`tenant_acme`; hyphens become underscores). Optional flags: `--db-name`, `--admin-dsn`.

In order, the script: (1) creates the database (an existing one with the same name is reused), (2) applies the full schema, (3) generates the tenant's JWT signing key, evidence signing key, connector encryption key and write-guard API key, (4) **registers the tenant and its encrypted secrets in the control plane**, (5) seeds the auth schema and two accounts, an admin and a user.

**Capture the initial passwords from the log.** Unless `AUTH_SEED_ADMIN_PASSWORD` and `AUTH_SEED_USER_PASSWORD` are set, each account gets a random one-time password printed once. Hand them to the customer over a secure channel, have them change both at first sign-in, then delete the log.

## 3. Provision several tenants

```bash
while IFS=, read -r slug name; do
  python provision_tenant.py --slug "$slug" --display-name "$name" 2>&1 | tee "provision-$slug.log" \
    || echo "FAILED: $slug"
done <<'EOF'
acme,Acme Corp
globex,Globex Inc.
EOF
python tenant_admin.py list
```

Run them one at a time. Check `list` and each log before moving on.

## 4. Verify each tenant

1. `python tenant_admin.py list` shows the tenant as active.
2. Open `https://<slug>.<root>` and sign in as the seeded admin. Change the password.
3. An unknown or suspended tenant returns `404 Unknown tenant`. If a new tenant 404s, check DNS and the wildcard certificate first.

### Manual two-tenant isolation check (do this before the first paying customer)

The automated tenant tests use fake database connections, so they do **not** prove that two real databases stay separate. Prove it once on real Postgres, on a disposable cluster, not production:

1. Provision two tenants, for example `isoa` and `isob`.
2. Sign in to `isoa` and create something recognisable (a user or a risk register entry).
3. Sign in to `isob`. Confirm that item is not there.
4. Take the session cookie from `isoa` and send it to `isob`'s hostname on any authenticated route. Expect `401`, because the token carries a tenant claim.
5. In the cluster, confirm `tenant_isoa` and `tenant_isob` are different databases with different rows, and that the control plane holds different secrets for each.
6. Suspend `isob` with `tenant_admin.py suspend`. Confirm it 404s within `TENANT_CACHE_TTL_S` while `isoa` is unaffected.
7. Delete both test tenants (section 7).

## 5. Day-2 operations

```bash
python tenant_admin.py list
python tenant_admin.py suspend  --slug acme    # blocks access; keeps the database
python tenant_admin.py activate --slug acme
python tenant_admin.py migrate                 # re-apply the schema to ALL active tenants
python tenant_admin.py migrate  --slug acme    # or one tenant
```

**Run `migrate` after every release that changes the schema.** App startup does not migrate tenant databases. It reports `N migrated, M failed` and keeps going past a failure, so read the end of the output.

## 6. When provisioning fails

| Where it failed | State left behind | What to do |
|---|---|---|
| Before step 4 (database or schema) | A database, possibly with a partial schema. No control-plane record. | Fix the cause and **re-run the same command**. The existing database is reused and the schema is re-applied. |
| At or after step 4 (record exists, seeding failed) | A registered tenant with no accounts. | **Re-running the script will fail on a duplicate slug**, because the registration is a plain insert on a unique slug. Either drop the control-plane rows for that slug (`tenants`, and `tenant_secrets` for its id) and re-run, or, if the tenant is otherwise good, seed its accounts through the app's own seed routine. There is no script for the second option yet. |
| Tenant exists but its site shows `404` | Usually DNS, the certificate or `TENANT_ROOT_DOMAIN`. | Check those before anything in the database. |

Re-running generates **new** secrets. Never re-provision a tenant that already holds data: its stored connector credentials and signed evidence depend on the old keys.

## 7. Removing a tenant

There is no automated deletion. Suspend first. To remove for good: take a backup, drop the `tenant_<slug>` database, and delete its rows from the control plane by hand. This is irreversible, and evidence signed with that tenant's key cannot be verified afterwards.

## 8. What is and is not verified

- **Verified:** slug validation, database-name derivation and DSN rewriting (`test_provision_tenant.py`); tenant resolution, pool routing and the JWT tenant claim against fake connections (`test_tenant_isolation.py`, `test_tenant_pool_routing.py`, `test_multi_tenant_sweeps.py`).
- **Not verified:** a real provisioning run against a real cluster; two real databases staying separate under real queries (section 4 is how you do that); concurrent provisioning; behaviour under load with many active tenants; wildcard DNS and certificate support at your host.
- **Not built:** tenant deletion, re-seeding accounts for an existing tenant, a self-service sign-up, and any per-tenant usage or billing report.
