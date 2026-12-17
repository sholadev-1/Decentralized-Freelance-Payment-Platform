# Dispute resolution design

How a frozen escrow gets unfrozen: a panel of arbitrators rules by threshold,
with a configurable timelock escape hatch if they never do.

## Actors

- **Panel** — a list of unique arbitrator addresses, set once at `dispute.init`.
  `threshold` (M) of the N panel members must approve a resolution.
- **Parties** — the escrow's client and freelancer. Either may `raise` a dispute.
- **Escrow contract** — holds the funds and is the only contract that can move
  them; `escrow.resolve` is callable **only** by the registered dispute contract.

## Flow

```
1. Either party calls  escrow.open_dispute(escrow_id, initiator)
     → checks the initiator's active-dispute limit and, if configured,
       transfers the refundable dispute bond into escrow
     → escrow status: Active → Disputed
     → records a dispute deadline (now + configured timeout; default 7 days)

2. Either party calls  dispute.raise(escrow_id, escrow_contract, raised_by, reason)
     → verifies via escrow that the escrow is Disputed and raised_by is a party

3. At least `threshold` panel members call
       dispute.approve(dispute_id, arbitrator, client_share, freelancer_share)
     → each approval is authenticated by that arbitrator and bound to a split
     → the first approval moves the on-chain dispute status Raised → UnderReview

4. Anyone calls       dispute.arbitrate(dispute_id, client_share, freelancer_share)
     → counts approvals matching exactly that split; needs >= threshold
     → escrow.resolve(escrow_id, client_share, freelancer_share)
         → escrow checks the shares sum to the funds still held, then pays out
         → escrow status: Disputed → Completed

   …or, if the panel never rules:

5. The client calls   escrow.reclaim_after_dispute_timeout(escrow_id)
     → only after the dispute deadline, only while Disputed
     → refunds the unreleased funds and returns the refundable dispute bond
     → escrow status: Disputed → Refunded

   If the panel finds the dispute frivolous, the admin can call
   escrow.forfeit_dispute_bond(escrow_id, recipient) while the escrow is
   Disputed: the bond is paid to `recipient` instead of being returned.
```

### On-chain dispute status

`DisputeData.status` follows `Raised → UnderReview → Resolved`:

| Status | Set by |
|--------|--------|
| `Raised` | `dispute.raise` |
| `UnderReview` | the first accepted `dispute.approve` (arbitration has started); later approvals leave it unchanged |
| `Resolved` | `dispute.arbitrate`, once `threshold` approvals match the split |

`approve` and `arbitrate` accept a dispute in either `Raised` or `UnderReview`;
once `Resolved`, both return `InvalidStatus`. A rejected approval (non-panelist,
negative share, paused) does not change the status.

## Why these choices

- **Approvals are bound to a split.** Approving just "a resolution" would let any
  observer call `arbitrate` with arbitrary shares. Instead each `approve` records
  `(client_share, freelancer_share)` for that arbitrator, and `arbitrate` only
  counts approvals that match the split being executed. An arbitrator can change
  their vote by approving again.
- **`resolve` is unchanged and still independent.** It checks the shares sum to
  the escrow's remaining balance and that the caller is the registered dispute
  contract, so a compromised or buggy dispute contract cannot over- or under-pay.
- **`init` needs every panel member's signature.** This prevents an attacker from
  front-running a fresh deployment to install themselves as an arbitrator. The
  separate admin signature grants management access without making the admin
  an arbitrator unless explicitly included in the panel.
- **Panel changes invalidate old approvals.** Votes are keyed by panel version,
  so removing and later re-adding an arbitrator cannot revive an old vote.
  `set_panel` and `remove_arbitrator` bump the version; `add_arbitrator` does not.
- **Configuration is admin-controlled, with no member signatures.**
  `dispute.add_arbitrator` / `dispute.remove_arbitrator` change one seat at a
  time and `dispute.set_panel` replaces members and the threshold, all on the
  admin's signature alone, so a member who lost their keys can still be replaced.
  `remove_arbitrator` refuses to shrink the panel below the threshold (lower it
  first). `dispute.set_threshold` changes only the threshold.
  `escrow.set_dispute_timeout` changes the positive timeout for future disputes;
  already-open disputes keep their recorded deadlines.
- **Timelock is a genuine escape hatch.** `reclaim_after_dispute_timeout` only
  fires after the deadline, only from `Disputed`, and moves the escrow to
  `Refunded`. A late ruling then fails `escrow.resolve`'s status check, so funds
  cannot be paid out twice.
- **Panel reads fail closed.** Clients and the backend read `arbitrators()`,
  `threshold()`, and `panel_version()` directly from the dispute contract. A
  failed or malformed RPC response is surfaced as an error (HTTP `502` on
  backend routes), never replaced with a fabricated empty panel, threshold of
  `1`, or panel version `0`. The UI only renders vote/resolve actions after all
  three reads succeed, and distinguishes a genuinely empty panel from a failed
  read.
- **Votes are auditable and panel-versioned.** The `Approved` event carries
  `escrow_id`, `arbitrator`, `panel_version`, and the approved shares. The
  indexer upserts each vote into `DisputeApproval`, uniquely keyed by
  `(disputeId, panelVersion, arbitrator)`, together with event id, ledger,
  transaction hash, and timestamp, so replaying or duplicating an event is
  idempotent. `GET /api/disputes/:id/approvals` returns the persisted votes and
  live panel configuration; votes from an older panel version are flagged
  invalid after a rotation and are ignored by the UI's approval count.

## Off-chain record

The backend indexer mirrors these events into `Job` and `Dispute` rows, and three
properties of that mirror are deliberate:

- **Approvals and configuration are auditable.** `approved` events are recorded
  in `DisputeApproval` keyed by `(disputeId, panelVersion, arbitratorAddress)`,
  matching the contract's proposal key, and `GET /api/disputes/:id` returns
  `approvalProgress` for the current panel version. Admin configuration events
  update `DisputeConfigState` and are appended to `ContractConfigEvent`; stale
  historical approvals are retained as an audit trail rather than deleted when
  the panel changes.
- **Settlements preserve exact accounting.** `dispute_resolved` / `resolved`
  shares are stored in base units, along with event provenance
  (`resolutionLedger`, `resolutionTxHash`, `resolutionEventId`) and the amount
  released before the ruling (`priorReleasedBaseUnits` and
  `Milestone.preResolutionReleasedAmount`). Event application is idempotent via
  durable processed-event claims and per-event release history, so replaying a
  cursor range or dead letter cannot double-pay the mirror or duplicate
  notifications. Receipts report exact released/outstanding totals.
- **Drift is reconciled against the chain.** A periodic reconciliation job
  (plus `POST /api/admin/indexer/reconcile`, `GET /api/admin/indexer/reconcile/status`,
  and `npm run reconcile -- --dry-run`) compares escrow/dispute rows with
  authoritative chain views, repairs safe drift with provenance audits, records
  conservation violations without applying impossible state, and surfaces
  freshness/mismatches through `/health` and Prometheus metrics. Run
  `npm run reconcile -- --dry-run` to inspect drift before enabling repairs.

- **Who runs the two transactions.** Steps 1 and 2 above are one user action:
  `useEscrow.openDispute` submits `escrow.open_dispute` and then
  `dispute.raise`. The backend builds both as well — `POST /api/disputes`
  returns the `open_dispute` XDR and `POST /api/disputes/:id/raise` the `raise`
  XDR — for API-first clients, and the frontend ignores both and encodes the
  calls itself. They cannot be reordered: `escrow.open_dispute` moves the escrow
  to `Disputed`, and `dispute.raise` cross-calls the escrow and rejects the call
  while it is not (`EscrowNotDisputed`).
- **Carrying the reason and the id.** The `Raised` event has no reason field —
  `dispute.raise` takes the reason as an argument and only the off-chain row can
  keep it — while the on-chain dispute id does not exist until `raise`
  confirms.  So the row is written by `POST /api/disputes` *before* either
  transaction as `PENDING`, and the id is attached afterwards by whichever writes first:
  `POST /api/disputes/:id/sync` (called by the frontend with the id the contract
  returned, so arbitrators can rule without waiting for a poll) or the indexer's
  `raised` handler. Both write the same row: `Dispute.jobId` is unique and both
  upsert on it. A job can therefore be `DISPUTED` with a `Dispute` row whose
  `onChainId` is still `null`, and that is the intended state between the two
  transactions: the reason is recorded, the id is not yet known.
- **A PENDING dispute is not user-visible.** `GET /api/disputes/:id` and the
  `disputes[]` on `GET /api/jobs/:id` only return rows with `onChainId` set, so
  a transaction that was built but never signed leaves no dispute behind. The
  row (and its reason) survives for a retry, and the first writer of the id —
  `/:id/sync` or the indexer — moves it to `RAISED`.
- **A refund is terminal and closes the dispute.** `refunded` is emitted by both
  `reclaim_expired` and `reclaim_after_dispute_timeout`. The indexer sets the job
  to `REFUNDED` and moves every still-open dispute for that escrow (`RAISED` or
  `UNDER_REVIEW`) to the terminal `REFUNDED` status, stamping `resolvedAt`. A
  `RESOLVED` dispute means a panel ruled; a `REFUNDED` dispute means the funds
  went back to the client without a ruling. `refunded` cannot arrive twice for
the same escrow (both refund paths are terminal), and no later event touches a
  refunded dispute.

The indexer reads an event's fields from its value map **and** its `#[topic]`
fields (`topic[1..]`), because every event except escrow's `created`/`funded`
carries `escrow_id` in `topic[1]` (see [`EVENTS.md`](./EVENTS.md)). Reading only
the value map is what left `handleRaised` — and every other post-funding
handler — with no id to look the row up by.

### The `raise` sequence, end to end

```
client                                backend                    chain
------                                -------                    -----
POST /api/disputes {jobId, reason} →  upsert Dispute(jobId)      —
                                      (no onChainId)  →
                                      ← {dispute, xdr}
escrow.open_dispute ─────────────────────────────────────────→  Active → Disputed
                                                                    emits dispute_opened
                                                                      → job: DISPUTED
POST /api/disputes/:id/raise ──────→  build dispute.raise (reason
                                      read from the row) →
                                      ← {xdr}
dispute.raise(escrow_id, escrow,                                     creates dispute #N
  raised_by, reason) ────────────────────────────────────────→      emits raised
  ← dispute id from simulation
POST /api/disputes/:id/sync {onChainId} → set Dispute.onChainId  —

                    …the panel then calls dispute.approve ×M, then arbitrate
```

`POST /api/disputes/:id/resolve` refuses with `409` while `onChainId` is null,
because `dispute.arbitrate` keys on the on-chain dispute id. That guard is the
only reason `sync` exists.

So `Dispute.status` has exactly two terminal values — `RESOLVED` and `REFUNDED`
— and any query for "open disputes" should filter on `RAISED`/`UNDER_REVIEW`.
The `clientShare`/`freelancerShare` of a `REFUNDED` dispute are **not** a
settlement split: a refund sends the entire remaining balance to the client, and
the indexer does not invent a share split it was never told.

## Evidence (issue #78, hardened in #517)

A dispute's `reason` is a short string written when it is raised. Before the
panel rules, each party can also attach **evidence**: a free-text note, a file,
or both. Evidence is off-chain and never touches the contracts — arbitration
still keys on the on-chain dispute id and the approved split.

- **Who may write.** Only the job's client and freelancer, and only while the
  dispute is `RAISED`. `PENDING` is an intent that never reached the chain;
  `UNDER_REVIEW` means arbitration has started, and `RESOLVED`/`REFUNDED` are
  closed. Those states return `409` (or `404` for a `PENDING` dispute, which is
  not visible at all).
- **Immutability.** Evidence cannot be edited or deleted after submission. This
  keeps the arbitration record append-only for both parties and the panel; a
  party who needs to correct the record submits an additional note while the
  dispute is still `RAISED`.
- **Who may read.** The two parties and addresses in the configured panel.
  This is tighter than the dispute row itself (`GET /api/disputes/:id` is
  public): attachments can be private work product. An empty panel grants
  nobody, the same fail-closed rule as resolution.
- **Shape.** `DisputeEvidence` rows carry `note`, `fileName`, `fileUrl`,
  `fileSize`, `fileType`, author, and a SHA-256 `checksum` of the attachment.
  An attachment is an external `http(s)` URL or an inline `data:` URL from the
  browser's FileReader.
- **Quotas.** Per dispute, enforced inside one serialized transaction
  (`pg_advisory_xact_lock` on the dispute id) so concurrent uploads cannot race
  past them:
  - at most **30** evidence items (notes and files together);
  - at most **2 MiB** per item (`fileSize` and inline data URL length);
  - at most **20 MiB** aggregate attachment bytes.
  Quota violations return typed 4xx responses: `413` (`EVIDENCE_ITEM_TOO_LARGE`)
  for an oversized single attachment, `409` (`EVIDENCE_COUNT_LIMIT`) for the
  item cap, `409` (`EVIDENCE_BYTES_LIMIT`) for aggregate byte overflow, `400`
  (`VALIDATION_ERROR`) for malformed input, and `409` for closed disputes. The
  limits and current usage are returned in every listing/mutation envelope so
  clients can display them.
- **Pagination and lazy content.** Listings are oldest-first
  (`createdAt`, `id`) and cursor-paginated with `limit` (default 20, max 50)
  and `cursor`; the response contains `{ evidence, pageInfo, limits, usage }`,
  where `pageInfo` carries `nextCursor` and `hasMore`. Inline `data:` payloads
  are never returned in the listing: metadata exposes `checksum` and
  `hasInlineContent`, and the raw bytes are fetched one item at a time from
  `GET /api/disputes/:id/evidence/:evidenceId/content` (authorized identically
  to the listing, `Cache-Control: private`). External URLs stay direct links.
  This bounds response sizes regardless of attachment size or item count.

## Dispute bond and active-dispute limits (#520)

`open_dispute` also enforces anti-griefing economics, both admin-configurable on
the escrow contract:

- **Refundable initiator bond.** `escrow.dispute_bond()` is the bond amount in
  the escrow token's base units (`0` disables it; initial default `0`).
  `escrow.open_dispute(escrow_id, initiator)` transfers that amount from the
  initiator into the escrow alongside freezing it, stores the initiator and bond
  per escrow, and records the amount in the `dispute_opened` event. If the
  initiator's token balance or allowance is insufficient, `open_dispute` fails
  with `InsufficientDisputeBond` and the escrow stays `Active`.
- **Returned on good-faith resolution or timeout.** `escrow.resolve` (the panel
  ruling) and `client reclaim_after_dispute_timeout` both return the stored bond
  to its initiator and emit `DisputeBondRefunded`; the bond is tracked separately
  from milestone funds, so client/freelancer shares still sum to the escrow's
  remaining job funds only. A timeout refund initiated by the client therefore
  returns the bond to whichever party (client or freelancer) opened the dispute.
  Cancelling an unfunded escrow never involves a disputable bond; in-progress
  `reclaim_milestone`/`reclaim_expired` cannot run while `Disputed`.
- **Forfeiture on frivolous disputes.** The admin can call
  `escrow.forfeit_dispute_bond(escrow_id, recipient)` while the escrow is
  `Disputed` and a bond is recorded. It zeroes the stored bond and transfers it
  to `recipient`, emitting `DisputeBondForfeited`. Subsequent resolve/timeout
  still release the active-dispute slot but find no bond, so the same bond can
  never be refunded and forfeited twice (`NoDisputeBond` if none remains).
- **Active-dispute limit per address.** `escrow.max_active_disputes()` bounds
  concurrently open disputes per initiator address (initial default `5`; `0`
  disables the limit). `open_dispute` rejects with `DisputeLimitReached` once
  the initiator has that many disputes open. Resolution and the timeout refund
  release the slot (the active count is observable via
  `escrow.active_dispute_count(address)`); forfeiture transfers the bond but
  does not close the escrow, so the slot is still released when the dispute
  later resolves or times out.
- **Admin configuration and views.** `set_dispute_bond(amount)` (non-negative;
  rejects with `InvalidDisputeBond`) and `set_max_active_disputes(limit)` are
  admin-only, emit `DisputeBondUpdated` / `DisputeLimitUpdated`, and apply to
  future `open_dispute` calls. Views: `dispute_bond()`, `max_active_disputes()`,
  `active_dispute_count(address)`, `get_dispute_bond(escrow_id)`.
- **Conservation and decimals.** Bond amounts are token base units, matching
  every escrow cash movement, so non-7-decimal assets work without conversion.
  At every point `escrow token balance >= remaining job funds + recorded bond`;
  resolution pays exactly `client_share + freelancer_share` (the remaining job
  funds) and the bond returns as a separate transfer, preserving conservation.
- **Backend and UX.** `GET /api/disputes/economics` reads both views from the
  escrow contract and returns `{ bondAmount, maxActiveDisputesPerAddress }`
  (`502 ESCROW_ECONOMICS_READ_FAILED` on RPC failure, never defaults). The job
  page shows the bond stake and per-address limit (with retry on read failure).

## API summary

| Route | Who | What it does |
|-------|-----|--------------|
| `POST /api/disputes` | a party | Upserts the job's dispute row (the reason lives here) and returns the `escrow.open_dispute` XDR. Idempotent per job. |
| `GET /api/disputes/:id` | anyone | The row, with its party addresses. |
| `GET /api/disputes/economics` | anyone | Bond amount and per-address active-dispute limit read from the escrow contract (`502` on RPC failure). |
| `GET /api/disputes/:id/approvals` | anyone | Persisted `Approved` votes from the indexer plus live `panel`, `threshold`, `panelVersion`, with `validForActivePanel` per vote (`502` if the panel read fails). |
| `GET /api/disputes/:id/evidence?limit=&cursor=` | a party or panel member | Cursor-paginated evidence metadata, oldest first, with `pageInfo`, `limits`, and `usage`; inline payloads are stripped. |
| `GET /api/disputes/:id/evidence/:evidenceId/content` | a party or panel member | Raw bytes for one inline attachment, with authorization matching the listing. |
| `POST /api/disputes/:id/evidence` | a party | Adds a note and/or attachment while the dispute is `RAISED`; enforces quotas transactionally and returns `{ evidence, usage, limits }`. |
| `POST /api/disputes/:id/raise` | a party | Returns the `dispute.raise` XDR, using the stored reason. `409` if the dispute is already on-chain. |
| `POST /api/disputes/:id/sync` | a party | Records the on-chain dispute id returned by `raise`. |
| `POST /api/disputes/:id/resolve` | an `ARBITRATOR_ADDRESSES` member | Returns the `dispute.arbitrate` XDR for a split. `409` until the dispute is on-chain. Shares are whole units of the **job's** asset and are converted at that asset's `decimals` (issue #35), so a non-7-decimal token is encoded correctly; an asset the registry does not know is a `400`. |

Off-chain checks here are early rejections, not the security boundary: the
escrow and dispute contracts re-check every precondition on-chain (the escrow is
`Disputed`, the raiser is a party, the panel approved that exact split).

## Reproducing the flow on testnet

[`../scripts/demo_dispute_testnet.sh`](../scripts/demo_dispute_testnet.sh) walks
steps 1–4 above against the deployed testnet contracts — `open_dispute` →
`raise` → `approve` → `arbitrate` — and **asserts** the outcome: the escrow ends
`Completed` and the dispute `Resolved`, or the script exits non-zero. It is the
dispute counterpart to [`../scripts/demo_testnet.sh`](../scripts/demo_testnet.sh),
which only covers the happy path (`create → fund → release → rate → aggregate`).

```bash
scripts/deploy_testnet.sh          # once, to deploy + initialize
scripts/demo_dispute_testnet.sh    # freeze, raise, approve, arbitrate
```

`scripts/deploy_testnet.sh` initializes the panel as `[admin]` with
`threshold = 1`, so the demo approves the split once. For an M-of-N panel every
member calls `dispute.approve` with the **same** shares before anyone calls
`arbitrate`; `arbitrate` only counts approvals that match the split exactly.

## Residual risks

- The panel is a **trusted set**, not sybil-resistant. Their selection is an
  off-chain governance concern.
- There is no slashing or bonding for arbitrators who approve a bad split.
- The timelock is measured from `open_dispute` and is not extendable; a panel
  that needs more time must rule before the deadline or the client can reclaim.
- Dispute bonds and active-dispute limits raise the cost of spam but are not a
  slashing mechanism for arbitrators; the admin decides forfeiture and its
  recipient manually.

The initial timeout defaults to seven days and is stored in escrow instance
storage. `escrow.dispute_timeout_seconds()` reads the current value;
`escrow.set_dispute_timeout(timeout_seconds)` changes it for future disputes.
