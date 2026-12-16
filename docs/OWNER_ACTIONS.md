# Owner actions

Items that genuinely require the account owner. Everything else in the
roadmap is being executed autonomously. No production action is authorized
by this document; each item ends with the exact evidence to bring back.

## 1. Check Durable Objects quota headroom (blocks production rerun)

Background: during Phase 5 Stage 8, a fresh-namespace canary deployed to
the project account failed its first ping with HTTP 500 / error 1101.
`wrangler tail` captured the platform exception verbatim: "Exceeded
allowed volume of requests in Durable Objects free tier", thrown at
Durable Object RPC dispatch before any handler code ran. Full evidence:
[PHASE5_STAGE8_REPORT.md](PHASE5_STAGE8_REPORT.md), raw tail in
`results/p5-stage8/tail-canary2.jsonl`.

Steps:

1. Sign in at cloudflare.com with the project account.
2. Open Workers & Pages, then the account-level Workers/Durable Objects
   usage view (dashboard Home shows usage cards; the Durable Objects
   section shows requests over time).
3. Identify which quota is exhausted or near exhaustion: Durable Objects
   requests (the error names request volume, but confirm the number and
   the period: daily vs monthly), and note the reset date and time in UTC.
4. Note current usage as a percentage or absolute count, and whether the
   account is on the free plan for Durable Objects.

Bring back: the quota name, current usage, the limit, and the reset time
(UTC). Any screenshot text is fine; do not send credentials, tokens, or
account IDs beyond what is needed to identify the plan.

What happens next, only after that evidence: a production rerun gets a
fresh explicit approval scope, uses the Stage 6 lifetime ledger
(`scripts/prod-bench.mjs`, see PHASE5_STAGE6_REPORT.md), fresh worker
names, and tail capture before first ping. Nothing deploys on the basis
of this document alone.

## 2. Authenticate GitHub CLI safely (unblocks pushing local commits)

State: `gh` 2.107.0 is installed at `/usr/local/bin/gh` but not logged in
(`gh auth status` reports no hosts). This machine has no git credential
helper configured. Recent pushes used the classic PAT from the December
13 chat via a temporary askpass helper that read the token from the
environment and was deleted afterwards; nothing was stored in
`.git/config` or committed (verified by a tree-wide scan for token
patterns, which is clean).

Do this interactively yourself. Never paste a token into chat, source
files, logs, or commits again.

Option A (preferred, browser device flow):

```bash
gh auth login
```

Choose GitHub.com, HTTPS, and login with your browser when prompted.
Then verify:

```bash
gh auth status
git push origin master
```

Option B (fine-grained token, if you prefer token auth): create a
fine-grained personal access token at github.com/settings/tokens
(scoped to `alexander-alex-roy/still`, Contents read/write only), store
it in your password manager, and authenticate from a terminal prompt
that does not echo it into shell history, for example by pasting it
into `gh auth login --with-token` reading from your password manager's
clipboard through an interactive shell only. If in doubt, use Option A.

Pending push when you authenticate: all local commits not yet on origin.
Check with `git log --oneline origin/master..HEAD`, then
`git push origin master` (normal fast-forward push; no force needed).

## 3. Revoke the classic PAT shared in chat on 2026-12-13

That token appeared in plaintext in a chat transcript and was used for
pushes on 2026-12-13. Treat it as compromised regardless of expiry:

1. Go to github.com/settings/tokens (classic tokens list).
2. Revoke the classic token from that session.
3. Create its replacement as a fine-grained token (see Option B) or
   rely on the `gh auth login` browser flow (Option A), which does not
   need a long-lived pasted token at all.
4. Check this machine's shell history for lines that assigned the token
   to an environment variable, and remove those lines from
   `~/.bash_history` / `~/.zsh_history` if present. Do not quote the
   value anywhere while doing so; search by the `ghp_` prefix only.

## 4. Nothing else is waiting on the owner

No billing or plan change is proposed. No deployment, production
request, or production benchmark is authorized or pending approval
beyond item 1's evidence. Hyperdrive and tunnel work remain excluded by
your earlier decisions. The next engineering candidates (bundle
composition prototype, allocation-counting method, aggregate boot
epoch) are locally executable and proceed without owner input.
