# Central repository configuration

These roots manage the repositories' GitHub settings through centralized
OpenTofu operations. The reviewed registry determines which roots are active
state writers. AWS infrastructure remains in its original repositories.

| Repository | Source configuration commit |
| --- | --- |
| Paludarium | `72aa032cc606dfafb5d1cb032bf92f05ce277a75` |
| Formicarium | `e5dc6a20ed428e86977906bc4bcc2dfae624106a` |
| Vivarium | `b2ac42ca9fbc307ef0b66b562610ccea6098e3f9` |
| coi-serviceworker | `f1d9509e43aafa1a512fb0fe165a5610643b3e65` |

Preserve root resource addresses and provider locks during transfer.
Vivarium's existing caller passes `create_phase_milestones=true`; the
tracked `repository.auto.tfvars` preserves that input. No secret values or
state files belong in this directory.

## Migration order

Before verification, confirm the existing GitHub App installation has
Pages read and write (Plan requests only read) and Actions Variables
access for the managed resources. Do not dispatch a Plan before the
required installation permissions are accepted.

1. Run `opentofu-seed.yml` on main with the target repository as the module
   and `operation=verify-source`. This operation makes no source changes.
   The source pointer token has Variables read access; the single-repository
   provider token also needs Administration write to read ruleset bypass
   actors. Other provider permissions are read-only. It checks current
   configuration and caller inputs, and runs a live Plan against an isolated
   encrypted copy. A non-zero Plan is a blocker.
2. Keep the source workflows active while reviewing the centralized
   operations workflow. Do not adopt state before central operations are
   deployed.
3. For each repository, freeze source configuration changes; disable and
   drain its old Apply and Backup workflows. Repeat the source verification.
4. Dispatch `operation=adopt-source` with the exact verified source run ID
   and encrypted state SHA-256 only after the cutover is approved. Adoption
   recomputes the no-change Plan, checks source writers and pointer, copies
   encrypted bytes without editing them, and creates a new central pointer
   only if none exists. Never import or apply as part of transfer.
5. From the same main-only Seed entrypoint, run `operation=apply-central`
   for the adopted repository. This initial operation requires a no-change
   saved Plan, identical source and adopted encrypted bytes, an unchanged
   source pointer, and disabled/drained source writers; it dispatches a fresh
   `backup-central` run after successful state publication. Check both exact
   encrypted artifacts and the new central pointer. At this stage backups
   are manual apart from the first Apply's dispatch; renew with
   backup-central before expiry. This Apply is only the initial cutover
   proof; do not repeat it after verifying successful publication.
   Routine central Apply and scheduled Backup are enabled for a
   repository only after its initial proof and reviewed registry entry.
   Keep its GitHub infrastructure configuration frozen until routine
   central Apply and backup are deployed and verified; do not resume
   the old writers. During this interval, configuration changes cannot
   be applied. A
   later encrypted-byte mismatch can be expected after publication, but
   if the initial publication is unverified, reconcile both states
   before trying again. An unresolved pending marker still requires
   recovery. Do not retire legacy workflow files until
   the separately reviewed scheduled central backups are deployed and
   verified. Retain the original encrypted artifacts and pointer until
   their existing retention expires (90 days). Never resume old writers while central writers
   are active or restore stale source state after a central Apply. If adoption
   reports a pointer readback failure, inspect the central pointer and
   artifact before retrying.

## Routine central operations

The reviewed registry in .github/scripts/opentofu-repository-operations.cjs
lists only repositories with a verified initial Apply and backup, and
records each frozen source pointer. Add a repository to it only after
that proof. The main-only OpenTofu Seed and Repositories (OIDC) entrypoint handles
changes to active roots, manual operations and weekly backup renewal.
The signed-owner Plan workflow uses the trusted base registry, with
separate scoped tokens and encrypted state for each root.

Extend the existing Seed OIDC policy on main to push, schedule and
workflow_dispatch only, and verify a fresh manual normal
Apply and backup before releasing the configuration freeze. Old source
writers remain disabled and their state pointers are retained until the
later retirement procedure is reviewed.

Shared modules can follow after the unchanged roots are safely transferred.
Any resource address moves must be reviewed and preserve the live objects.
