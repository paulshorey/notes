# Plan: hardening and the agent API

This plan lists the work that makes the item API and the web client more reliable, and
the API easier for scripts and agents to use. It sits beside
[item content and relations](item-content-and-relations.md), which sets the order of
the content types. Each numbered item is one pull request and leaves the app working.

Do section 1 before the lists phase of that plan: lists add a batch route and tree
fields, and both depend on the client writing through one tested path.

## 1. Client writes

1. **Move the save engine out of its hook (complete).**
   `src/lib/saveEngine.ts` handles entry saves, exit keepalive, conflicts, and
   reopening detached saves. `test/save-engine.test.ts` exercises these paths
   with a fake fetch. The workspace hooks connect the engine to the stores and
   browser events.
2. **One write function for every caller.**
   - Change: list actions (`patchStoredItem`) and the time form
     (`handleSaveTimeBlock`) in `useTaxonomyActions.ts` call the engine with a field
     patch and the version they read. Remove their own request code.
   - Done when: `grep -rn '"/api/items"' apps/notes-next/src` finds the engine and the
     trash, journal, and search callers only.
3. **Say what is discarded when the active workspace is deleted.**
   - Change: `handleRequestDeleteWorkspace` counts open entries that hold text and were
     never saved, and the review dialog lists them with the items.

## 2. Embeddings

1. **Run maintenance on a schedule.**
   - Problem: an item whose embedding failed stays out of search until something calls
     `POST /api/items/maintenance/embeddings`, and nothing does.
   - Change: `scripts/regenerate-embeddings.mjs` regenerates every embedding. Give it
     a `--missing` flag that selects only rows with no embedding or an outdated model,
     and add a Railway cron service that runs it for every user. Declare the service in
     `.railway/railway.ts`.
   - Done when: an item saved while the provider key is invalid is embedded within one
     cron interval after the key is restored.
2. **Drop label embeddings, or use them.**
   - Problem: `category_embedding` and `tag_embedding` are written by maintenance and
     read by nothing; search ranks item text only.
   - Change, if dropped: a migration removes both columns, their HNSW indexes, and the
     label branches of `maintainItemEmbeddingsForItemsApp` and
     `scripts/regenerate-embeddings.mjs`. Update `stored-capabilities.ts`,
     `verify-contract.mjs`, and `docs/search/embedding.md`.

## 3. API for agents

1. **Return `kinds` on every item.** Add `kinds: ItemKindKey[]` to `ItemRecord`,
   filled by `itemKinds` in `mapItem` (`sql/item/shared.ts`). A caller then needs the
   model only to plan a write.
2. **Address an item by uid.** Add `GET`, `PATCH`, and `DELETE /api/items/[uid]`
   beside the body-addressed routes, through the same `route()` wrapper. `GET` answers
   one item, which no route does today.
3. **Accept labels.** `ItemInput` and `ItemPatch` take `category`, `subcategory`,
   `status`, and `tags` as labels as well as ids. A label that does not exist is
   created, as `POST /api/categories` and `POST /api/tags` already do.
4. **Filter and page the list.** `GET /api/items` takes `kind`, `category`, `status`,
   `tag`, `modifiedSince`, `limit`, and a cursor shaped like the trash's. Without
   them it answers the whole workspace, which the web client relies on.
5. **Batch writes.** `POST /api/items/batch` applies several creates, patches, and
   deletes in one transaction. This is the batch route the lists phase needs.
6. **Describe the API as data.** Generate an OpenAPI document from
   `contracts/items-app.ts` next to `item-model.json`, and serve it at
   `GET /api/openapi.json`.
7. **Tokens.** `user_api_token_v1` gains a name and an expiry. Issue tokens with
   a bounded lifetime and reject expired tokens during authentication.
   `POST /api/auth/token` accepts a name and a lifetime, and `GET /api/auth/token`
   lists the user's tokens with their expiry and existing `time_last_used` value.
   Return token secrets only at issuance. Let users revoke each token
   independently. Set a cap per account and agree on an expiry transition for
   existing tokens before rollout.

## 4. Trash and restore

1. **Restore a workspace's statuses in order.** A trash entry keeps its status by
   label only, so a restore after the workspace was deleted appends each status at the
   end. Store the position beside the label in the trash entry and write it back when
   the status is created.
2. **Restore a whole deleted workspace.** Group the trash entries of one workspace
   deletion and offer one action that restores them together.

## 5. Structure of the web client

Apply these as rules of the redesign, not as a separate refactor.

- A component reads the slice of `workspaceStore` or `itemsAppStore` it needs through a
  selector. `useItemsWorkspace()` carries actions only, so typing does not re-render
  the sidebar and the lists.
- `ResultsColumn.tsx` is split into its accordions, and `TimeView.tsx` into its
  ranges and its form, one file each.
- A view declares its editor parts in
  `src/views/registry.ts`; `TextCaptureForm` and `useTaxonomyActions` hold no branch
  on a view's kind.

## 6. Operations and security

### Authentication

1. **Patch the authentication stack and its runtime dependencies.** Update
   Next.js, Sharp, and Auth.js to patched releases. Run dependency advisories in
   CI, and verify sign-in, visitor claim, password reset, and bearer access before
   promoting the patched build.
2. **Throttle password attempts in both sign-in paths.** Put one admission check
   around credential verification in `@lib/db-items`. Browser credentials sign-in
   and `POST /api/auth/token` use the same counters. Bound request size at both
   HTTP entry points before parsing, then validate identifier and password lengths
   before hashing.
   - Use PostgreSQL for atomic, expiring counters shared across app instances.
     Apply a source budget before account lookup to bound the cost of attempts across
     many accounts. Resolve the account using the existing lookup, then key its
     budget by user ID so username, email, and phone draw from the same allowance.
     Use a keyed digest of the normalized identifier for unmatched lookups. Reserve
     the attempt before running scrypt and release database locks before hashing.
     Concurrent requests must share the allowance. Bound concurrent hashing so a
     login surge leaves capacity for other requests. Delete expired counters in
     bounded batches.
   - Verify provenance for the source address on both the custom and Railway
     domains. Authenticate the Cloudflare-to-origin connection before using
     Cloudflare visitor headers. Use a shared fallback limit where the source
     cannot be attributed, and track fallback use and exhaustion. Keep raw source
     addresses and identifiers out of limiter storage and logs. [Cloudflare’s
     visitor IP header guidance](https://developers.cloudflare.com/fundamentals/reference/http-headers/#trust-visitor-ip-headers)
   - Pilot a source budget of 60 submissions per rolling 10 minutes and an account
     cooldown after five failures. Start at 30 seconds, double on each subsequent
     admitted failure, and cap at 15 minutes. Requests already in cooldown leave its
     expiry intact. Expire account counters 30 minutes after the last admitted
     failure. A successful sign-in clears earlier failures for that account. Keep
     source counters and newer concurrent failures intact. Tune in dev using failed
     sign-ins, throttled requests, and recovery completions. Account cooldowns
     also affect users who know their password. Test sustained targeted failures
     in dev. If they can keep owners locked out, tune the policy or offer a verified
     alternate way to regain access before broad rollout.
   - Run comparable verification work for admitted attempts with unknown identifiers.
     Use the same status and generic failure message for unknown identifiers,
     wrong passwords, and account cooldowns. Delay account-level denials that skip
     hashing to a common response-time floor, with a bound on the wait. Measure
     timing across those cases and check for account or alias signals. Use `429`
     and `Retry-After` when the token endpoint exposes a source limit, and a generic
     retry message for browser sign-in. If the limiter is unavailable, surface a
     retryable service error and preserve previously issued sessions. Keep account
     recovery reachable behind its own limits.
     [OWASP login throttling and response guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#protect-against-automated-attacks)
   - Keep the credential version from the same lookup as the password hash.
     Bind the browser cookie to that version and keep the version check at API
     token issuance. Test both entry points when a password reset commits during
     password verification.
   - Verify that aliases and both endpoints share one account allowance, concurrency
     cannot exceed it, source limits cover attempts across accounts, and blocked
     requests skip password hashing. Test cooldown expiry, an unaffected account,
     a successful retry, unknown identifiers, and a limiter outage.
3. **Revoke earlier visitor sessions at account creation.**
   - On visitor claim, increment `credential_version` in the same transaction that
     installs the credentials. Keep the same user ID and owned items. After the
     claim commits, the browser signs in with the new credentials. If sign-in
     fails or is throttled, the account and workspace are already saved. After a
     lost claim response, check whether the original visitor session is still
     valid. Let the visitor retry a claim that did not commit, and offer sign-in
     with the new credentials after a committed claim. Verify both lost-response
     outcomes, including reload after commit and a throttled post-claim sign-in
     followed by a successful retry into the original workspace. Verify that a
     cookie from before claim loses access after commit, and a rejected claim
     leaves its visitor session usable. Check that a claimed source fails the
     merge guard, and that a completed merge into a different account still
     invalidates the visitor cookie by deleting the visitor account.
   - Keep the existing revocations on successful password reset. Increment the
     credential version, revoke API tokens and outstanding reset codes, and
     require the user to sign in again. In the reset transaction, also clear earlier
     account failures and invalidate in-flight reservations from the old credential
     version. Keep source limits in place. Starting a reset leaves access and login
     limits in place. Verify that completing a reset during a cooldown allows
     sign-in with the new password from a source with remaining budget.
     [OWASP session renewal](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#renew-the-session-id-after-any-privilege-level-change)
     and [password reset guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html#user-resets-password)
4. **Give users control over active sessions.** Add server-side revocation of the
   current browser session on ordinary sign-out, using a stable per-session
   identifier across cookie refreshes. Offer **Sign out everywhere** for all
   browser sessions and token management for API access. Reuse account-wide
   revocation for password changes and recovery after suspected compromise.
   Require recent authentication before changes to credentials, verified recovery
   details, or MFA. Revoke earlier web sessions when those changes take effect and
   issue a fresh session only after reauthentication. Verify that credentials checked
   before a version change cannot grant access afterward, including when password
   verification and token issuance overlap.
5. **Strengthen password storage and selection.** Require at least 15 characters
   for new password-only credentials, support at least 64 characters, and screen
   new or reset passwords against common and compromised values. Enforce the
   same maximum length for claim and reset passwords before hashing, starting
   from the existing reset limit of 1,024 characters. Include claim and reset
   hashing when bounding concurrent password work. Audit legacy plaintext rows
   with a count-only check and retire plaintext compatibility after resolving any
   remaining rows. Benchmark scrypt under concurrent sign-ins before tuning its
   cost. [NIST password verifier guidance](https://pages.nist.gov/800-63-4/sp800-63b/authenticators/#passwordver)
6. **Add passkeys and strengthen recovery.** Offer phishing-resistant sign-in and protect
   sensitive account changes with recent authentication. Add recovery through
   verified contact details or saved recovery codes so users can recover without
   the operator-mediated reset. Give recovery requests and redemption separate
   rate limits and notify users after a reset or recovery-factor change. Record
   security events for login, throttling, recovery, and revocation with bounded
   retention. Keep passwords, tokens, reset codes, and raw identifiers out of event
   logs. [NIST account recovery guidance](https://pages.nist.gov/800-63-4/sp800-63b/events/#account-recovery)

### Other operations

- `POST /api/embeddings/debug` requires a session.
- Rate limits on anonymous sign-in, search, and embedding maintenance.
- Size limits on other JSON request bodies.
- Response headers: a content security policy, `frame-ancestors`, HSTS, `nosniff`.
- Error reporting for the `console.error` calls in the route handlers.
- `PG_POOL_MAX` above one, with the "concurrent" tests run on a pool that allows it.
- Lint in CI as a failing check, and the checks run on a push to `prod`.
- A scheduled `db:anon:cleanup`.

## 7. Small removals

- The client code that handles `workspaceRemoved: true` from a group action, which
  the server no longer answers.
- The `notesUserId` read in `src/lib/sessionIdentity.ts`, once every session cookie
  has been reissued. See [web session lifetimes](../auth/login-signup.md#auth-stack-nextauth--authjs).
- `apps/notes-next/stubs/fs.cjs` and its `turbopack.resolveAlias` entry, if a build
  passes without them.
- The "Open work" table in `docs/auth/login-signup.md`, checked row by row against the
  code.
- The port fallback in `scripts/agent-env-setup.sh` for a port the app does not use.
- `apps/notes-next/AGENTS.md`: move the saving lifecycle and group-action sections to
  `docs/`, and keep the rules an agent needs on every task.
