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
Service tracks signatures and status.

### 1. See the drift

Paste the Safe's address. Safe Sync finds it on every chain and marks the odd ones out in amber. Click
a chain to leave it out.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/1-drift-dark.png">
  <img src="docs/1-drift-light.png" width="700" alt="The Safe found on 14 chains; bnb, mantle, base and linea are amber, and base's tooltip reads: different owners">
</picture>

### 2. Set the target

Choose the owners and threshold every chain should end up with. It starts from the most common setup;
swap, add or remove owners from there.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/2-target-dark.png">
  <img src="docs/2-target-light.png" width="700" alt="Nine owners copied from Ethereum, two of them swapped for new addresses, threshold 5 of 9">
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

## Good to know

- **No backend.** The link carries every transaction in its `#` fragment, which browsers never send
  to a server. Your browser reads the chains through public RPCs and talks to the Safe service itself.
- **Signatures aren't lost.** They're also kept in your browser and uploaded again whenever you open
  the link.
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
bun run build         # dist/safe-sync.html and its sha256
bun run dev           # build and serve on http://localhost:5173
bun run screenshots   # retake the screenshots above (needs Chrome)
```

`src/safe.ts` is the core: finding Safes, owner sync, hashing, simulation and the link format.
`src/service.ts` is the Safe service client and `src/app.ts` the UI.

## Host it

It's one static file, so any HTTPS host works (not `file://`, where wallets don't inject). This repo
deploys to Vercel from `main` and serves `dist/safe-sync.html` exactly as committed, so the live file
matches the sha256 the build prints: rebuild and commit `dist` with every change. Don't put a Safe API
key in the build; users paste their own in Settings.
