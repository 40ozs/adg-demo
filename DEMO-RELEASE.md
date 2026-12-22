# ADG demo release `genesee-press-2.2.0-ba0b81ae3c71`

This repository is a **one-way release mirror**. It is generated from a verified application
integration commit and the Genesee Press synthetic world; it is not a development repository.
Changes are made upstream and arrive here only through a new release export.

| | |
|---|---|
| Application source | `40ozs/adg` `ebm/integration` @ `ba0b81ae3c710b50a7faae42e60eed0f11c73c0f` |
| Synthetic world | `40ozs/synthetic-enterprise` @ `f010f1a9863fa3e67b1b393f5020b609f85692aa` |
| Dataset / contract | `synthetic-enterprise-world@2.2.0` / `0.2.0` |
| Projection | `adg@0.4.0` (lock `backend/vendor/synthetic-enterprise/SYNTHETIC_ENTERPRISE.lock`, commit `f010f1a9863fa3e67b1b393f5020b609f85692aa`) |
| Integration record | `docs/demo/reports/SYNTH-CROSSAPP-01-report.md` @ `f010f1a9863fa3e67b1b393f5020b609f85692aa` |
| Release generated | 2026-12-22T05:08:44Z by `tools/cutover/demo_release.py` (EBM-B21-DEMO-RELEASE-2.2.0) |

Machine-readable provenance: [`demo-release.json`](demo-release.json). Every file's digest:
[`demo-release/files.sha256`](demo-release/files.sha256).

## Verify

```sh
python3 demo-release/verify_release.py
```

checks that the tree is exactly the recorded release (no file added, removed or edited) and
that no prohibited file type is present. The release is reproducible: in
`40ozs/synthetic-enterprise`,

```sh
python3 tools/cutover/demo_release.py compare --app adg --source <adg checkout> --se . --demo <this checkout>
```

re-exports from the recorded commits and requires a byte-identical tree.

## What this release contains

The ADG application at the verified integration commit, with the vendored Genesee Press projection
(`adg@0.4.0`, dataset 2.2.0, 206-group catalogue, `geneseepress.example`, `sec-*` naming) and its lock. Left out on
purpose: the historical run reports and evidence (`docs/demo/reports/`, `docs/handoffs/`; they stay in the
source repository), the source repository's development CI, and the real-workstation Windows capture
(SYNTH-DISCOVERY-01 U-02) together with the one test and the one probe script that use it. No source
history is included.

## Deployment target

The deployment target is the public demo staging (Cloudflare Worker `adg-demo-staging` → Render
`adg-demo-web` → Supabase `adg_demo`). Generating this release deploys nothing. A deployment is a
separate, authorized step that runs **from this repository** with **Actions → Free staging (ADG demo)
→ Run workflow** on `main` ([docs/deployment/cloudflare-demo.md](docs/deployment/cloudflare-demo.md)).
The release keeps the Genesee Press lock and adds no migration, so such a deployment uses `bootstrap: false`
over a database that already holds the Genesee Press dataset. Expected dataset: Demo Mode fingerprint
`4667d3cf…9b270f08`, logical fingerprint `b4b93b65…e59445d0`, probes 23/23, 9,386 open findings,
2,440 employees, 206 groups, 4,273 membership edges.

Owner prerequisites (one time, outside Git): the GitHub environment `cloudflare-staging` in this
repository with the secrets and variables listed in the deployment guide §4; the Render service
`adg-demo-web` connected to `40ozs/adg-demo`, branch `main`, auto-deploy off, `ADG_DEMO_DATASET=genesee-press-v1`.

## Hosted verification without deploying

**Actions → Hosted verification (ADG demo) → Run workflow** checks whatever demo is deployed when
it runs and changes nothing (ADG-HOSTED-VERIFY-NODEPLOY-01). It reconciles the live Render deploy and Worker
version with the release history (`40ozs/synthetic-enterprise` `tools/cutover/hosted_identity.py`; a newer
deployment passes only if an authorized release lane recorded it), checks the source topology, runs Demo Mode
verify, the logical fingerprint and the open-findings count against this release's expected values with every
database session forced read-only ([`demo-release/read_only_db.py`](demo-release/read_only_db.py)), then the
HTTP smoke and the browser gate, and finally re-reads the deployment to show it did not change. It has no
deploy, bootstrap, reset or migration step and reads `ADG_DATABASE_URL`, `RENDER_API_KEY`,
`CLOUDFLARE_API_TOKEN` and `SE_READ_SSH_KEY` (read-only) from the `cloudflare-staging` environment without
creating a deployment record. Failures are classed by job: identity (source topology or release provenance),
checks (dataset contract, smoke, browser), unchanged (the deployment moved during the run).
