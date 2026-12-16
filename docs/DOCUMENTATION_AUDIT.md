# Documentation audit

This audit was produced during the documentation overhaul. It lists places
where older documents disagreed with the implementation or with later
evidence, features that cannot yet be documented precisely, and what was
verified. No runtime behavior was changed to make documentation look
better; genuine mismatches are recorded here instead. Historical reports
(Phase 3, 4, and 5) are preserved exactly, including superseded snapshots,
and are flagged rather than rewritten.

## How this audit was done

- Read the parser, checker, compiler, certificate code, runtime modules,
  CLI, examples, and tests, and treated them as the authority for language
  and architecture claims.
- Ran the toolchain: `npm run build`, `npm test` (192 tests),
  `node dist/src/cli.js check` on every file in `examples/`,
  `still build` for the sentinel program and a minimal program in full,
  specialized, and per-shape backends, `wrangler deploy --dry-run` on
  generated apps, `still cert` on the sentinel program,
  `scripts/perf-gate.mjs`, `scripts/compare.mjs`, and the local workerd
  smoke test `scripts/e2e.sh` (ping 200, alarm notifications after the
  two-second timeout).
- Re-read the README, SPEC.md, and the older guides (DESIGN, DEPLOY,
  RUNTIME, COMPARISON, INTEGRATIONS, PROGRESS) against those results.

## Mismatches found and disposition

### 1. The old README was stale in its numbers and status (fixed by rewrite)

The previous README claimed 100 tests (now 192), stated the project was
"not yet deployed to a Cloudflare account" (a sentinel application and
probe deployments have run on the project account since 2026-12-12),
quoted Phase 1/2 ping latency advantages (about 6.2 to 6.5 ms versus 9.3
to 10.9 ms for hand-written JS) that the Phase 4 equivalent-twin audit
superseded with parity, and listed a roadmap (Wasm kernels, automatic
loop-to-slice transformation, online CPU accounting) that does not match
the current recorded candidates. It also presented the Hyperdrive deploy
script as a current path; Hyperdrive integration work was later excluded
by owner decision. The README has been completely rewritten in this
overhaul. The old text remains available in git history.

### 2. Checker warning suggests `neurons N/day`; the parser rejects it (fixed)

The checker warning for `parse-due` without a neuron budget says "add
'neurons N/day'". The grammar and parser accept only a plain number
(`neurons 200`); `neurons 200/day` fails with a parse error at the slash.
Verified with both spellings. The language reference and
getting-started guide use the plain form. The warning text in
`src/checker.ts` was wrong; fixed in the follow-up audit-fix commit. It now
reads `(add 'neurons N')`, with a regression test asserting the new text
and the absence of the `/day` form.

### 3. SPEC.md non-goals contradict its own budgets section (fixed)

SPEC.md states under explicit non-goals that AI-backed parsing does not
exist and `parse-due` is deterministic only. The same document's budgets
section describes the neuron-gated AI fallback, and the implementation has
shipped that fallback (Workers AI binding, model configurable via
`STILL_AI_MODEL`, neuron charging, semantic cache) since Phase 1/2. The
non-goals sentence was stale. Fixed in the follow-up audit-fix commit:
SPEC.md now describes AI-backed parsing as an optional neuron-gated adapter
fallback with deterministic `parse-due` by default, matching its budgets
section and the implementation.

### 4. SPEC.md compilation section understates the copied runtime (fixed)

SPEC.md said generated apps copy `engine.js` and `do.js`. The CLI actually
copies every compiled runtime module (`runtime/*.js` and `*.d.ts`, about
twenty files including adapter variants). Fixed in the follow-up audit-fix
commit; SPEC.md now states the actual copy set.

### 5. DEPLOY.md opening status is a superseded snapshot (flagged, procedure current)

DEPLOY.md opens by stating no Cloudflare account is authenticated in the
environment and production deploy is blocked on credentials. That was true
at its writing (noted as 2026-12-12). Deployments have since occurred on
the project account, and the Stage 8 quota refusal is the current blocker
for production measurement. The runbook procedures, preflight rules, and
troubleshooting in DEPLOY.md remain the operational reference and are
linked from the Cloudflare guide. Read the status paragraph as dated
history.

### 6. RUNTIME.md describes a fixed snapshot's defects as findings (flagged)

RUNTIME.md is explicitly a 2026-12-12 snapshot taken while the tree was
being edited. Two of its P0 findings no longer describe current code:
the claim that the DO adapter discards async hook promises (current
`do-base.ts` forwards the hook's promise through the fx wrapper, and
`scripts/e2e-durable-fx.sh` exercises an async hook end to end in
workerd), and the claim that steady cold wakes delete the platform alarm
(current constructor seeds the last-synced alarm from the persisted
`alarm:next` hint during init). The document remains valuable mechanism
analysis for that snapshot. Do not treat its P0 list as current defects;
the architecture guide describes the current adapter contract.

### 7. COMPARISON.md and early latency numbers superseded (flagged)

The Phase 1/2 latency advantages in older documents compared against
fetch-based or otherwise non-equivalent baselines. Phase 4 E0 built a
semantics-equivalent twin and measured parity on workerd ping latency, a
small in-process CPU disadvantage, and a partially proven local cold-start
disadvantage. Phase 5 Stage 2 closed most of the CPU gap but not all of
it. COMPARISON.md is preserved as history; current numbers live in
PERFORMANCE_AND_LIMITATIONS.md with rig labels.

### 8. PROGRESS.md "Next" section contains superseded bullets (flagged)

The closing "Next" section of PROGRESS.md still lists Hyperdrive live proof
and Cache on a custom domain as remaining production proofs, while the
consolidated limitations recorded above it in the same file state
Hyperdrive was skipped by owner decision on 2026-12-13. The cold-start
bullet there (about 15 ms versus 12.1 ms) predates the Phase 4 paired
measurement (about +20 ms median, confounds recorded). PROGRESS.md is an
append-only log; the newest entries supersede older bullets. Readers
should follow the status page for current state.

### 9. Parser error message lists an outdated binding-kind set (fixed)

When a `uses` binding kind was mistyped, the parser error said "binding
kind (kv, r2, d1, queue, analytics)", omitting `vectorize`, `hyperdrive`,
`workflow`, and `service`, which the parser accepts. Fixed in the
follow-up audit-fix commit: both the expected-kind hint and the
unknown-kind error now list all nine kinds, with a regression test.

### 10. VS Code grammar lags the language (fixed, highlighting only)

`editors/vscode/syntaxes/still.tmLanguage.json` highlighted core keywords
but not `area`, `quorum`, `uses`, `aggregate`, `suspect`, `phi`, `via`,
`over`, `idle`, or the binding kinds. Fixed in the follow-up audit-fix
commit: the keyword pattern now includes all of those plus `queue`, `dlq`,
and `remote`, and the grammar file re-validated as JSON. Editor support
remains highlighting, snippets, and file association only (no diagnostics
or hover; the `check --json` path exists for a future language client).

## Features that cannot yet be documented precisely

- **Production performance.** The honest current statement is "unrefreshed
  since Phase 3 parity; Phase 5 canonical comparison at parity before the
  abort; rerun blocked on account quota headroom." Any more precise claim
  would require the dashboard quota check and a new approved run. See
  PHASE5_STAGE8_REPORT.md for the captured evidence.
- **Memory and allocation behavior.** No allocation-rate rig exists. There
  is nothing accurate to document beyond "unproven either direction".
- **Durable Object namespace residue after worker deletion.** Wrangler
  4.173.1 exposes no namespace listing or deletion command, so statements
  like "old namespaces are cleaned up" cannot be made. Docs state residue
  as unverified where relevant.
- **Hook persistence across rebuilds (resolved after the overhaul).**
  `still build --hooks` now writes a user-owned `src/hooks.ts` once and
  delegates generated subclasses to it; rebuilds preserve user edits
  (verified live). Guides updated to present `--hooks` as the supported
  workflow; patching generated files remains only the e2e pattern.
- **Standalone `still` command on PATH.** `package.json` declares a `bin`
  entry (`dist/src/cli.js`, with a shebang), but this overhaul verified the
  `node dist/src/cli.js ...` invocation form, which is what all guides use.
  The bare `still` form was not separately verified (it depends on link or
  install state) and is not documented as a quick-start step.
- **Aggregate behavior after member storage wipe.** The sequence-restart
  limitation is documented; the boot-epoch mitigation does not exist, so
  no recovery procedure can be documented beyond "expect the member to
  rejoin with restarted sequences and stale watermarks".
- **Exact platform quota granularity behind the Stage 8 refusal.** The tail
  message names the free-tier Durable Objects request-volume limit. Whether
  accounting is per-namespace, per-class, bursty, or account-cumulative
  cannot be established from available evidence and is documented as
  unknown.
- **Editor diagnostics.** `still check --json` is the machine-readable
  path; the bundled VS Code extension does not consume it. No editor
  diagnostics feature exists to document.

## Contradictions checked and found consistent

- Test count: 192 passing (`npm test` this session), matching PROGRESS.md's
  latest entries and the test files on disk.
- Bundle numbers: perf-gate output this session matches the baselines in
  `scripts/perf-gate.mjs` exactly (sentinel 39.00 KiB upload, minimal
  29.88 KiB, specialized minimal 6.58 KiB, per-shape minimal 4.21 KiB,
  twin 6.13 KiB measured this session against its 6.15 KiB baseline).
- Routes, auth gate, 8 MiB body cap, notification journal shape, and alarm
  behavior: verified in generated code and by the local workerd smoke test
  (`scripts/e2e.sh` output: ping 200, then alert, escalate, and repeat
  alert notifications at the two-second timeout).
- Specialized-backend qualification rules in the guides match
  `specializeQualification` and `specializeShapeQualification` in
  `src/compiler.ts`, and the refusals (for example area quorum and
  parse-due in the sentinel program) reproduce with the expected messages.
- Certificate semantics language in the guides matches the `semantics`
  field emitted by `still cert`: admitted load only, certified versus
  conservative split, stated assumptions.
- Example programs: all 16 files in `examples/` pass `still check` this
  session, including `fleet-watchdog.still`, which the old verify script
  did not check but the CLI accepts.

## Remaining gaps after this overhaul

- Items 2, 3, 4, 9, and 10 above were fixed in the follow-up audit-fix
  commit (checker warning text, two SPEC.md sentences, parser binding-kind
  messages, VS Code grammar keywords), with regression tests for the two
  message fixes. Test count moved from 192 to 194 with those tests.
- Historical documents (COMPARISON.md, RUNTIME.md, DEPLOY.md status
  paragraph, PROGRESS.md older bullets) remain in-tree as snapshots. They
  are flagged in the index and here, but a casual reader landing on them
  directly may still take dated claims at face value. The alternative,
  rewriting history, was rejected.
- No documentation exists for running Still outside Cloudflare Workers,
  because no such runtime exists. The engine runs in Node for tests, which
  is documented as a testing property, not a deployment target.

## Verification record for this overhaul

Commands run this session, all local:

```bash
npm run build
npm test                                        # 192 pass
node dist/src/cli.js check examples/*.still       # all 16 OK
node dist/src/cli.js check examples/sentinel.still
node dist/src/cli.js cert examples/sentinel.still --instances '{"Home":10,"Invoice":10}'
node dist/src/cli.js build examples/sentinel.still -o /tmp/...   # full backend
node dist/src/cli.js build <minimal> --specialize               # OK
node dist/src/cli.js build <minimal> --specialize --specialize-shape  # OK
npx wrangler deploy --dry-run                   # generated apps, local bundle check
node scripts/perf-gate.mjs                      # PASS
bash scripts/e2e.sh                             # local workerd smoke PASS
node scripts/compare.mjs                        # scenario model (output file restored)
bash scripts/verify.sh                          # full local gate at commit time
```

No production requests, deployments, or account changes were made during
this overhaul. Internal links in the new and edited documents were checked
against files on disk after writing.
