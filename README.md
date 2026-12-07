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
a chain to leave it out.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/1-drift-dark.png">
  <img src="docs/1-drift-light.png" width="700" alt="The Safe found on 14 chains; bnb, mantle, base and linea are amber, and base's tooltip reads: different owners">
</picture>

### 2. Set the target

Choose the owners and threshold every chain should end up with. It starts from the most common setup;
swap, add or remove owners from there. Below them, choose how approvals come back: through the Safe
service, or one of the [two ways without it](#without-the-safe-service).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/2-target-dark.png">
  <img src="docs/2-target-light.png" width="700" alt="Nine owners copied from Ethereum, two of them swapped for new addresses, threshold 5 of 9, and approvals collected through the Safe service">
</picture>

### 3. Review each chain's fix

Each Safe is compared with the target on its own and gets only the calls it's missing. Here base was
half rotated, bnb had dropped a signer without adding the new one, mantle had an extra owner and arb1
a lower threshold. Linea already matches, so it's skipped.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/3-review-dark.png">
  <img src="docs/3-review-light.png" width="700" alt="13 ready to sign, 1 already in sync: two swaps on 9 Safes, and different calls for bnb, mantle, base and arb1">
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
executions**. The wallet confirms them one at a time, and a chain where it's short of gas is left out.
Open the Safe again afterwards and the amber is gone: the same owners and threshold everywhere.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/5-synced-dark.png">
  <img src="docs/5-synced-light.png" width="700" alt="The same Safe on 14 chains, none amber; base's tooltip reads: Base, 5-of-9">
</picture>

### Proposers on every chain too

Proposers (Safe{Wallet} delegates) propose transactions without being owners. **Set proposers**, under
Continue, shows them on every chain at once, with the chains each one is missing from. Mark one to add
where it's missing, or to remove, or type a new one, then make every change in one go: a signature per
proposer, no transaction, nothing to execute.

The changes go in the page's link. If you're not an owner, send it to one: they open it, connect, and
click once.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/6-proposers-dark.png">
  <img src="docs/6-proposers-light.png" width="700" alt="Proposers of the Safe on 14 chains: a keeper bot marked for adding to the 3 Safes it is missing from, a new proposer for all 14, and Add 2 proposers">
</picture>

### Without the Safe service

At Build Txn, and again at Review, the proposer chooses how approvals come back. **Safe service** is the
default described above. The other two never contact a Safe service, to prepare, sign, show progress or
execute:

- **Share by link.** Signers sign as usual, without gas. Each signature goes into the page's own address,
  so the link in the address bar (and **Copy signed link**, which copies it) always holds every signature
  known in that browser. Anyone in the batch can paste links they receive into **Add signed links**, with
  or without a wallet, and pass the result on: there's no coordinator, and no order to sign in. Two
  signers can sign the original link apart, then either one adds the other's link and shares one with
  both; the same signatures make the same link, whoever merged them. A link already sent stays as it
  was: it's a snapshot. A browser keeps what it has seen, so the original link reopened there, or one of
  its other tabs, shows the signatures it already has. Each signature is checked against its own
  transaction, and counts only once the Safe's current owners are read and include the signer; if a
  chain can't be read, its signatures travel on, marked as waiting for that check. For a link too long
  to send, **Save signed batch** makes one text file with the batch and every signature, which opens in
  Safe Sync (**Open a batch file**) or adds to the same batch already open (**Add file**).
- **Approve on-chain.** Each signer sends `approveHash(safeTxHash)` to each Safe and pays its gas. Progress
  is read from the Safes themselves, so everyone sees the same count, and anyone can execute a Safe once it
  has enough. An approval still on its way is followed until it confirms, after a reload too, and isn't
  sent twice; if it was dropped, the row lets you approve again.

The choice goes in the link, so it's part of the fingerprint, and a version of Safe Sync that doesn't know it
refuses the link instead of using the Safe service. Before choosing:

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
connects a wallet, read from its exact bytes. Safe Sync decodes the Safe's own functions and MultiSend
itself. Any other contract's call is decoded with the ABI [Sourcify](https://sourcify.dev) has verified
for that address on that chain, and only if the bytes are exactly what one of its functions encodes. The
review shows the function, named arguments with exact values (arrays and tuples keep their shape), and
whether Sourcify matched the deployed code exactly or all but its metadata. A proxy without the function
is decoded by the one implementation Sourcify resolves it to, shown beside it and read again for each
review. **View verified source** fetches a contract's source only when you ask. Anything not decoded is
flagged with its selector, target and bytes. Titles and address labels come from the proposer: they're
context, not proof.

Your browser asks Sourcify directly, without cookies or a referrer, naming only the chain, the contract
address and the fields wanted. It never sends calldata, arguments, hashes, signatures or the link. A Safe
service batch looks up contract ABIs automatically. For a link or on-chain batch, **Load verified details**
lets the signer choose when to share contract addresses with Sourcify. Safe state and simulations use the
configured RPCs. The browser caches verified ABIs separately from signatures and can reuse a fresh ABI
on the next review.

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
- **Not only owners.** *Other transaction* takes a Safe{Wallet} transaction link or Transaction Builder
  JSON and repeats it on every Safe.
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
