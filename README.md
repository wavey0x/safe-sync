# Safe Sync

Synchronize Safe owners on every chain. **https://safe-sync.wavey.info**

A Safe on many chains drifts over time: its owners and threshold stop matching. Fixing it by hand means
a different transaction for every chain, and every signer clicking through each one.

Safe Sync does it for you:

- **Diffs the owners.** It reads every chain and compares each Safe's owners and threshold with one
  target.
- **Plans the calldata.** Each Safe gets exactly the calls it's missing: swaps, adds, removes, a
  threshold change. Every transaction is simulated on its chain and its hash checked against the Safe
  contract.
- **Keeps clicks to a minimum.** The proposer goes through three screens and shares one link. Signers
  open it, connect and click **Sign N**, then confirm one wallet prompt per Safe, with no clicking
  through Safe{Wallet} chain by chain.

It's a stateless web app: the signing link carries the transactions, and each chain's Safe Transaction
Service tracks signatures and status. Or, if you'd rather keep the batch off the Safe service, signatures
travel in links or approvals go on-chain (see [Without the Safe service](#without-the-safe-service)).

### 1. See the drift

Paste the Safe's address. Safe Sync finds it on every chain and marks the odd ones out in amber. Click
a chain to leave it out, then choose **Continue**. If someone sent you a batch as a file, drop it anywhere
on the page: it opens like its link, with the signatures it holds.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/1-drift-dark.png">
  <img src="docs/1-drift-light.png" width="700" alt="The Safe found on 14 chains; bnb, mantle, base and linea are amber, and base's tooltip reads: different owners">
</picture>

### 2. Set the target

On **Action**, **Manage owners** starts with the most common owner and threshold setup. Swap, add or
remove owners to set the target. Choose how to collect approvals here, through the Safe service or one
of the [two ways without it](#without-the-safe-service).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/2-target-dark.png">
  <img src="docs/2-target-light.png" width="700" alt="Nine owners copied from Ethereum, two of them swapped for new addresses, threshold 5 of 9, and approvals collected through the Safe service">
</picture>

### 3. Review each chain's fix

Each Safe is compared with the target on its own and gets only the calls it's missing. Here base was
half rotated, bnb had dropped a signer without adding the new one, mantle had an extra owner and arb1
a lower threshold. Linea already matches, so it's skipped. In this sandbox screenshot, local ABI fixtures
stand in for Sourcify. Review shows the selected approval method and the function and arguments for
each group of calls. Use **Back** to edit the draft.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/3-review-dark.png">
  <img src="docs/3-review-light.png" width="700" alt="Review for 13 Safes, showing the decoded functions and arguments for each group">
</picture>

### 4. Sign it in one sitting

Copy the signing link and send it to the other signers. Each one checks the fingerprint next to the
title with whoever sent it, connects a wallet and clicks **Sign 13**. Signatures go to the Safe
Transaction Service, so Safe{Wallet} shows them too.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/4-sign-dark.png">
  <img src="docs/4-sign-light.png" width="700" alt="The signing link: Sign 13, and every Safe at 3 of 5 signatures">
</picture>

### 5. Execute, and every chain matches

Once a Safe has enough signatures, anyone can execute it: **Execute** on its row, or **Queue all
executions**. Its count stays on the row, in green. The wallet confirms them one at a time, and a chain
where it's short of gas is left out. Once every Safe has executed, the batch shows one green check and a
link to each executing transaction, found from the Safe's own events even when the batch ran elsewhere.
Open the Safe again afterwards and the amber is gone: the same owners and threshold everywhere.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/5-synced-dark.png">
  <img src="docs/5-synced-light.png" width="700" alt="The same Safe on 14 chains, none amber; base's tooltip reads: Base, 5-of-9">
</picture>

### Proposers on every chain too

Proposers (Safe{Wallet} delegates) propose transactions without being owners. On **Action**, choose
**Manage proposers** as the type to read the selected Safes’ proposers from the Safe service. Mark one to add
where it's missing, or to remove, or type a new one, then make every change in one go: a signature per
proposer, no transaction, nothing to execute.

The changes go in the page's link. If you're not an owner, send it to one: they open it, connect, and
click once.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/6-proposers-dark.png">
  <img src="docs/6-proposers-light.png" width="700" alt="Proposers of the Safe on 14 chains: a keeper bot marked for adding to the 3 Safes it is missing from, a new proposer for all 14, and Add 2 proposers">
</picture>

### Without the Safe service

**Action** has two rows of choices: the **Type** of batch (**Manage owners**, **Manage proposers** or
**Build transaction**) and its **Signature collection**. **Safe API** (the Safe service) is the default;
**Private via URL** and **Approve on-chain** collect approvals independently of it. Proposers live in the
Safe service, so that's the only way to change them.

- **Private via URL.** Three steps for each signer, across the page with each one's button beneath it: connect,
  sign, then share the link with **Copy link** (the link icon). The link holds the batch and every signature
  this browser has seen, and signing sends nothing anywhere, so a signature exists only in that browser until
  its link is sent. The last step stays marked until the link is copied, a visit later too, and leaving the
  page first asks. Send it in a private chat if the batch is to stay private.

  Once every Safe has the signatures it needs, the steps are connect and **Execute**, which runs each
  Safe in turn, with the link's icons beside them. Which steps to show waits until the Safes are read,
  since a link holding signatures may or may not be complete.

  The addresses that have signed so far head the list of Safes, each Safe's row has its own count, and
  **Add signatures** (the + beside the addresses) takes a link or raw signature someone sent you: the app
  checks it, merges what's new and says what it did (**✓ 1 signature added**, nothing new, or why not). Opening a signed link does the same: the browser keeps every
  signature it has seen for a transaction, so opening each signer's link in turn is enough to execute. A link
  or signature for another batch is refused, and a link holding another transaction for a nonce this batch
  uses, a replacement, is named as that. You can do this without a wallet, in any order. **Copy signature**
  copies only the signature data, for someone who already has the batch. Each current owner counts once per
  transaction. A shared link can carry a signature while its chain is offline.

  Links are packed tightly: about 30 characters for each call that names a new address, so a batch of a
  hundred such calls, fully signed, still fits one chat message. A batch too long for that gets a second
  icon, **Save as file**. The file is only the link in a text file: dropped on Safe Sync it opens, and
  dropped on the same batch already open it adds its signatures. If a batch outgrows the address bar,
  **Copy link** still copies all of it.
- **Approve on-chain.** Each signer sends `approveHash(safeTxHash)` to each Safe and pays its gas. Progress
  is read from the Safes themselves, so everyone sees the same count, and anyone can execute a Safe once it
  has enough. An approval still on its way is followed until it confirms, after a reload too, and isn't
  sent twice; if it was dropped, the row lets you approve again.

The choice goes in the link, so it's part of the fingerprint, and a version of Safe Sync that doesn't know it
refuses the link instead of using the Safe service. Links made by earlier versions still open, as the same
batch with the same fingerprint, and are passed on in the current, shorter format; a copy of Safe Sync from
before that format can't open a new link. Before choosing:

- The batch and its signatures sit after the link's `#`, which browsers don't send to the web host. The
  signed address can end up in browser history, and in history sync if it's on. Anyone holding a signed
  link with enough signatures can execute it once its nonce comes up, so only send it through trusted
  channels.
- Your RPC still sees the calldata (hash check, simulation) and, when you execute, the signed transaction.
  Use one you trust for sensitive batches.
- Each Safe's on-chain nonce is used, without checking what's queued in the Safe service or elsewhere.
  Agree on nonces with the other owners.
- On-chain approvals are public as soon as they're sent, and stay on-chain after execution.

Whichever way approvals come back, the link shows what each Safe's transaction does before anyone
connects a wallet. Safe Sync unpacks MultiSend in execution order. It decodes each call, including calls
to the Safe itself, with the ABI [Sourcify](https://sourcify.dev) verified for the target on that chain.
The calldata must match the function's encoding exactly. The
review shows the function, named arguments with exact values (arrays and tuples keep their shape), and
whether Sourcify matched the deployed code exactly or all but its metadata. A proxy without the function
is decoded by the one implementation Sourcify resolves it to, shown beside it and read again for each
review. Anything not decoded is
flagged with its selector, target and bytes. Each call is one numbered line, with the contract named once
above them when they share it; a long list shows its first five with the rest a click away, and **Raw**
shows each call as the bytes it sends. Titles and address labels come from the proposer: they're
context, not proof.

Every review automatically looks up the verified ABI for each contract it needs. Your browser sends
Sourcify the chain, contract address and requested fields. Calldata and signatures stay out of these
requests. Safe Sync decodes the calls locally and reuses fresh cached ABIs. **View verified source**
downloads source files on demand. Safe state and simulations use the configured RPCs.

## Good to know

- **No backend.** The link carries every transaction in its `#` fragment, which browsers never send
  to a server. Your browser reads the chains through public RPCs and talks to the Safe service and
  Sourcify itself.
- **Signatures aren't lost.** They're also kept in your browser and uploaded again whenever you open
  the link. A link batch's signatures are kept apart and never uploaded, even if the same transaction
  turns up in an ordinary link; they're always in the page's address too, so a browser that can't keep
  them loses nothing that was copied.
- **Queued transactions are left alone.** A Safe with something already queued and signed gets the
  next nonce after it, unless you choose to replace one. Review shows what each queued transaction does
  and how many owners have signed it; replacing one takes its nonce and leaves the rest of the queue.
- **A stopped chain isn't signed for.** A chain with no block for six hours, or an RPC stuck on an old
  one, shows as stopped rather than as the Safe it last held.
- **Build transaction** takes Safe{Wallet} Transaction Builder JSON and repeats its calls on each
  selected Safe (the ⓘ beside **Payload** shows the format, and how to make a file). A call given both as `data` and as
  `contractMethod` with its values is refused unless the two match. With **Safe API** selected, you can
  also paste a Safe{Wallet} transaction link.
- **Proposers** can propose a link's transactions; their signature doesn't count toward the threshold.
  Like Safe{Wallet}, Safe Sync lists the ones named for that Safe, not the ones an owner named for all of
  its Safes.
- **No Safe service on a chain?** Signers copy their signatures to the executor by hand.
- **Settings** (the gear): your own RPC or Safe service for any chain, and an optional Safe API key.
  They stay in your browser.
- **Not supported:** Safe before 1.3.0, contract owners (EIP-1271), WalletConnect, non-zero gas or
  refund fields.

## Try it locally

```bash
bun install
bun run sandbox
```

The sandbox runs 14 local chains, a mock Safe service and a sandbox wallet that signs as any test
account. Nothing it signs or executes reaches a real network or Safe service. `bun run sandbox:simple` is a 2-of-2 Safe on
local-only chains, for trying your own wallet (remove those networks from it afterwards).

## Develop

```bash
bun test              # unit tests and the sandbox end to end (needs anvil)
CHROME=/path/to/chrome bun test   # also drives the built app itself in headless Chrome
bun run build         # dist/safe-sync.html and its sha256
bun run dev           # build and serve on http://localhost:5173
bun run screenshots   # retake the screenshots above (needs Chrome)
```

`src/safe.ts` is the core: finding Safes, owner sync, hashing, simulation and the link format.
`src/service.ts` is the Safe service client, `src/sharing.ts` the signed links and on-chain approvals,
and `src/app.ts` the UI.

## Host it

It's one static file, so any HTTPS host works (not `file://`, where wallets don't inject). This repo
deploys to Vercel from `main` and serves `dist/safe-sync.html` exactly as committed, so the live file
matches the sha256 the build prints: rebuild and commit `dist` with every change. Don't put a Safe API
key in the build; users paste their own in Settings.
