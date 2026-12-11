// UI. Two screens: compose (proposer) and batch (signers and executors, opened from the link).
// All state lives in the link, the Safe Transaction Service, the chain, and localStorage.
import { html, nothing, render, type TemplateResult } from 'lit-html'
import { live } from 'lit-html/directives/live.js'
import { formatEther, getAddress, isAddress, toHex, type AbiParameter, type Address, type Hex } from 'viem'
import { CHAINS } from './chains'
import { LOGO } from './logos'
import {
  batchId, batchKey, chainName, chainOf, client, config, decodeBatch, delegateHash, delegateTypedData, describe, domainHash, encodeBatch, execData,
  executedAt, executionOutcome, type Executed, findSafe, isStale, linesFromTx, linesFromTxBuilder, messageHash, msg, normalizeSig, onchainHash, parseActions, parseProposersPath, pickNonce, prepareTarget,
  type ProposerChanges, proposersPath, readSafe, resolveNames, revertData, revertReason, SAFE_ABI, safeTxHash, settingsFrom, short, sigOwner, SIGNINGS, signingOf, totpNow, txBuilderFrom,
  unpackMultiSend, walletTypedData, ZERO,
  type Action, type Batch, type Found, type NonceChoice, type Prepared, type Queued, type Signing, type Step, type Target, type Tx,
} from './safe'
import * as svc from './service'
import {
  approvals, approveData, approvedSig, encodeSigs, fileText, rawSignatureText, findSigned, keepOwners, MAX_FILE, MAX_SIGS, mergeSigs, readFile, signaturesFor, type Held, type Merge, type SignedItem,
} from './sharing'
import * as verified from './verified'

// ---------------------------------------------------------------- state

type Sig = { owner: Address; sig: Hex; posted: boolean; uploading?: boolean }
type Kind = 'loading' | 'collecting' | 'ready' | 'waiting' | 'executed' | 'blocked' | 'unknown'
type Row = {
  tx: Tx; hash: Hex; sigs: Record<string, Sig>
  // How this row's approvals are collected, from the batch's link. 'onchain': sigs only ever holds what approvedHashes says.
  mode: Signing
  linkSigner?: string // reserve room for the signature currently being requested, even if a peer link arrives meanwhile
  owners?: Address[]; threshold?: number; chainNonce?: number
  last?: { owners: Address[]; threshold: number } // the last read that succeeded: shown after a failed one, never counted
  reads?: number // reads started: an older one that answers late doesn't overwrite a newer one
  svc: 'loading' | 'ok' | 'none' | 'error' | 'off'; proposed: boolean; svcExecuted?: boolean; svcExecTx?: Hex; readAt: number // off: a link or on-chain batch
  approving?: Record<string, Hex> // on-chain approvals sent from this browser and not yet confirmed: owner (lowercase) → transaction
  unconfirmed?: Record<string, string> // of those, the ones the chain couldn't confirm yet (owner → why): still held, never sent twice
  unsaved?: boolean // this browser couldn't store its signatures: they're only in this page, and in any signed link copied from it
  approvedAt?: bigint; approveCost?: bigint // the block an approval confirmed in, so it's read at or after it; the gas it costs
  trusted?: boolean // false: proposed unsigned, so out of Safe{Wallet}'s queue until an owner signs
  proposer?: Address; proposing?: boolean // proposer: the delegate that proposed it, if one did
  others: { safeTxHash: Hex; isExecuted: boolean }[] // other transactions at the same nonce
  phase?: string; error?: string; fatal?: string; execHash?: Hex; execOk?: boolean; open?: boolean
  executedAs?: Executed | null; checkingExec?: boolean // what the chain says used this nonce, and how it went (null: it can't tell)
  uploadError?: string // a signature or proposal made here that didn't reach the service
  loaded?: Promise<void>; posting?: Promise<void>
}
type Wallet = { info: { name: string; icon: string; rdns: string }; provider: any }
/** Where the wallet menu opens: under the header's button, under Connect in a signing link's progress card, or in a footer. */
type MenuAt = 'header' | 'card' | 'footer'
type DelegationLookup = { data?: svc.Delegation[]; promise: Promise<void> }
/** Whether the connected wallet can pay to execute: unknown (empty) when the estimate fails, so execution says why. */
type Gas = { checking?: boolean; low?: boolean; gas?: bigint; need?: bigint; have?: bigint }
/** What the proposer entered. A link carries only the part its transactions don't say (linkDraft): Edit rebuilds the rest. */
/** One owner in the target: `from` is who it started as (none for an added owner), `to` who it becomes (null: removed). */
type OwnerRow = { from?: string; to: string | null; at?: number } // at: when it was replaced, so replacements keep that order
type Draft = {
  safes: string[]; mode: 'owners' | 'replicate' // safes: one address per field, first is the main Safe
  // The target, copied once from a Safe and then only edited: never recomputed from what the chains hold now.
  owners: OwnerRow[]; threshold: number | null; startedFrom: string // startedFrom: "chainId:safe"
  excluded: string[] // "chainId:safe" of chains left out
  source: string
  nonces: Record<string, NonceChoice> // "chainId:safe" → the queued transaction to replace there; after the queue unless chosen
  signing: Signing // chosen before Review, so preparing a link or on-chain batch never asks the Safe service what's queued
  // The calls a source was read as, kept with it: a reload or Edit rebuilds from them without looking the source up again
  // (a Safe{Wallet} link is looked up in the Safe service, which a link or on-chain batch never asks).
  loaded?: { source: string; lines: string; note: string }
}
type Pick = Found & { selected: boolean }
type Endpoint = 'rpc' | 'service'
type Edit = { text: string; state: 'typing' | 'checking' | 'saved' | 'bad'; note?: string } // a Settings field being saved
// queue: other transactions queued at or after the on-chain nonce. same: this very transaction is one of them.
type Prep = Prepared & { queue?: Queued[]; same?: boolean; checking?: boolean }
type Stage = 1 | 2 | 3 // Safe, Action, Review
/** One Safe's proposers as its Safe service lists them; `list` stays shown while it's read again. */
type ProposerRead = { list?: svc.Delegation[]; error?: string; reading?: boolean }

let storageOk = true
const store = {
  get: <T>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? '') ?? d } catch { return d } },
  set: (k: string, v: unknown): boolean => { try { localStorage.setItem(k, JSON.stringify(v)); return true } catch { storageOk = false; return false } },
}
const blank = (): Draft => ({ safes: [''], mode: 'owners', owners: [], threshold: null, startedFrom: '', excluded: [], source: '', nonces: {}, signing: 'service' })
/** A draft from before the choice existed uses the Safe service. One this version doesn't know stays off it: fail closed. */
const signingIn = (v: unknown): Signing => (v === undefined ? 'service' : SIGNINGS.includes(v as Signing) ? (v as Signing) : 'link')
/** Reads a Safe address out of whatever was pasted: a plain address, chain:0x…, or a Safe{Wallet} link. */
const addressIn = (s: string): Address | undefined => { const m = s.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/); return m ? getAddress(m[0]) : undefined }
/** Drafts saved by older versions kept all Safes in one text field. */
const asDraft = (d: Omit<Partial<Draft>, 'safes'> & { safes?: unknown }): Draft => {
  const safes = typeof d.safes === 'string' ? (d.safes.match(/0x[0-9a-fA-F]{40}/g) ?? []) : Array.isArray(d.safes) ? d.safes.map(String) : []
  const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v : [])
  // Only choices that name the queued transaction to replace: an older draft's plain 'replace' didn't say which.
  const nonces = Object.fromEntries(Object.entries(d.nonces && typeof d.nonces === 'object' ? d.nonces : {}).filter(([, v]) => typeof v === 'string' && /^0x[0-9a-f]{64}$/i.test(v))) as Draft['nonces']
  const l = d.loaded as Draft['loaded'] | undefined
  const loaded = l && typeof l.source === 'string' && typeof l.lines === 'string' && typeof l.note === 'string' ? { source: l.source, lines: l.lines, note: l.note } : undefined
  return { ...blank(), ...d, mode: d.mode === 'replicate' ? 'replicate' : 'owners', safes: safes.length ? safes : [''], owners: list<OwnerRow>(d.owners), excluded: list<string>(d.excluded), nonces, signing: signingIn(d.signing), loaded }
}
const keyOf = (f: { chainId: number; safe: string }) => `${f.chainId}:${f.safe}`

const S = {
  mode: 'compose' as 'compose' | 'batch' | 'proposers', stage: 1 as Stage,
  d: asDraft(store.get<Partial<Draft>>('safesync:draft', {})),
  found: [] as Pick[], looking: new Set<string>(), lines: '', sourceNote: '', loadingSource: false,
  preparing: false, prepared: [] as Prep[], errors: [] as string[], names: {} as Record<string, Address>, link: '',
  // Review's link is longer than one chat message holds, known before it's copied; a file being dragged over the page.
  linkLong: false, linkId: '', dropping: false,
  // The field that takes signatures sent by someone else is open.
  adding: false,
  // A link batch was signed here and its link hasn't been copied since: the signature is only in this browser.
  // Kept across visits (toSend), so reopening the link says so again.
  toSend: false,
  // The calls of a review: as raw calldata, and which long lists are shown whole (by group).
  raw: false, allCalls: new Set<number>(),
  batch: null as Batch | null, encoded: '', id: '', rows: [] as Row[], loadError: '', pasted: '', // encoded: the batch's part of its link, as opened
  // A link batch: whether the address bar holds every signature here ('behind': too long for it), whether it's updated yet
  // (not before the signatures it was opened with are merged), merges under way, and what the last one did.
  bar: 'ok' as 'ok' | 'behind', urlReady: false, merging: 0, mergeNote: '', mergeError: false, mergeAdded: 0,
  wallets: [] as Wallet[], provider: null as any, account: null as Address | null, walletMenu: false as false | MenuAt,
  delegations: {} as Record<string, DelegationLookup>, // keyed "account:chainId"
  signing: false, executing: false, waiting: false, current: null as Row | null, execQueue: [] as Row[], gas: {} as Record<string, Gas>, // gas keyed "account:safeTxHash"
  open: new Set<string>(), notice: '', shareCopied: '', manualCopy: '', copied: '' as '' | 'yes' | 'failed' | 'saved',
  settings: settingsFrom(store.get('safesync:settings', {})), settingsOpen: !!history.state?.settings, settingsChanged: false, closing: false,
  edits: {} as Record<string, Edit>, chainQuery: '', customOnly: false, openChain: null as number | null, addingChain: null as number | null,
  // The proposers page: its Safes (from its link), and each one's proposers keyed "chainId:safe".
  pSafes: [] as Found[], pErrors: [] as string[], proposers: {} as Record<string, ProposerRead>,
  // The changes made on it, kept in its link until they're done; the proposer being typed; the run that makes them.
  pChanges: { add: [], remove: [] } as ProposerChanges, newProposer: { address: '', label: '' }, proposerRun: '', proposersDone: '',
  delegateSigs: {} as Record<string, { totp: number; sig: Hex }>, // keyed "account:delegate", lowercase: one signature per hour
  viewing: null as Viewing | null, // the verified source shown under one call
}
/** A verified contract's source, shown under the call `where` it was asked for from; its request is made once. */
type Viewing = { where: string; chainId: number; address: Address; name: string; pick?: number; state: 'loading' | 'ok' | 'error'; src?: verified.Source; error?: string }

let queued = false
verified.events.changed = () => update()
const update = () => {
  if (queued) return
  queued = true
  queueMicrotask(() => {
    queued = false
    render(view(), document.body)
    // Keep the transaction being worked on in view, so the list reads as a checklist.
    if (S.signing || S.executing) document.querySelector('tr.active')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    if (tipFor) showTip(tipFor)
  })
}

// One tooltip for every [data-tip]: shown at once on hover or keyboard focus, fixed to the viewport so a scrolling
// table can't clip it, and kept in step with its element across re-renders.
const tip = Object.assign(document.createElement('div'), { className: 'tip', role: 'tooltip' })
document.documentElement.append(tip)
let tipFor: Element | null = null, tipHide = 0
function showTip(el: Element | null) {
  tipFor = el?.isConnected ? el : null
  const text = tipFor?.getAttribute('data-tip'), href = tipFor?.getAttribute('data-tip-href')
  tip.classList.toggle('on', !!text)
  if (!tipFor || !text) return
  // Rebuilt only when it changes, so a re-render doesn't swap the link out from under the pointer.
  const key = `${text}\n${href ?? ''}`
  if (tip.dataset.key !== key) {
    tip.dataset.key = key; tip.textContent = text
    if (href) tip.append('\n', Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener noreferrer', textContent: tipFor.getAttribute('data-tip-more') ?? 'More' }))
  }
  tip.classList.toggle('mono', /^0x[0-9a-f]+$/i.test(text)) // addresses and hashes, in full on one line
  tip.classList.toggle('lines', text.includes('\n') || !!href) // a tooltip written in lines keeps them
  tip.classList.toggle('interactive', !!href)
  const a = tipFor.getBoundingClientRect(), t = tip.getBoundingClientRect(), above = a.top - t.height - 8
  const left = Math.min(Math.max(8, a.left + a.width / 2 - t.width / 2), innerWidth - t.width - 8)
  tip.style.left = `${left}px`
  tip.style.top = `${above >= 8 ? above : a.bottom + 8}px`
  // The pointer stays on the element even when the tooltip is pushed in from the viewport's edge.
  tip.dataset.side = above >= 8 ? 'above' : 'below'
  tip.style.setProperty('--pointer', `${Math.min(Math.max(10, a.left + a.width / 2 - left), t.width - 10)}px`)
}
const tipTarget = (e: Event) => (e.target instanceof Element ? e.target.closest('[data-tip]') : null)
const inTip = (n: EventTarget | null) => n instanceof Node && tip.contains(n)
/** A tooltip with a link waits a moment as the pointer leaves, long enough to reach the link; on it, it stays. */
function leaveTip() {
  if (!tip.classList.contains('interactive')) return showTip(null)
  clearTimeout(tipHide); tipHide = window.setTimeout(() => showTip(null), 400)
}
document.addEventListener('pointerover', e => {
  if (inTip(e.target)) return clearTimeout(tipHide)
  const el = tipTarget(e)
  if (el) { clearTimeout(tipHide); showTip(el) } else if (tipFor) leaveTip()
})
document.addEventListener('pointerout', e => { if (!e.relatedTarget) showTip(null) })
document.addEventListener('focusin', e => { if (!inTip(e.target)) showTip(tipTarget(e)) })
document.addEventListener('focusout', e => { if (!inTip(e.relatedTarget)) showTip(null) }) // clicking its link keeps it
addEventListener('scroll', () => showTip(null), true)

/** The user's overrides replace each chain's defaults from now on, and are kept in this browser. */
function applySettings() {
  config.rpc = S.settings.rpc; svc.config.service = S.settings.service; svc.config.apiKey = S.settings.apiKey.trim()
  store.set('safesync:settings', S.settings)
}
applySettings()
// Fail closed: not one Safe service request while a link or on-chain batch is open, or a draft for one is being made,
// whatever code path asks. (The proposers page is about delegates, not a batch.)
svc.config.allowed = () => (S.mode === 'batch' ? !!S.batch && signingOf(S.batch) === 'service' : S.mode !== 'compose' || S.d.signing === 'service')
// `bun run sandbox:fast` (test/sandbox.ts) drops the 1 req/s pacing, which only matters against the real service.
if ((window as any).__SANDBOX__?.fast) svc.config.gapMs = 0

// ---------------------------------------------------------------- compose: which Safes

// Bumped on every edit: results of an older Prepare are discarded, so a link never carries stale transactions.
let run = 0
function edited() {
  run++
  S.prepared = []; S.link = ''; S.linkLong = false; S.preparing = false; S.viewing = null; S.allCalls.clear()
  store.set('safesync:draft', S.d); update()
}

/** Looks one Safe address up on every chain, replacing earlier results for it. */
async function lookup(a: Address) {
  if (S.looking.has(a)) return
  S.looking.add(a); S.found = S.found.filter(f => f.safe !== a); edited()
  const res = await findSafe(a)
  S.looking.delete(a)
  if (S.d.safes.some(x => addressIn(x) === a)) S.found = [...S.found.filter(f => f.safe !== a), ...res.map(f => ({ ...f, selected: !!f.state && !S.d.excluded.includes(keyOf(f)) }))]
  startTarget(); edited()
}

/** The first time Safes are found, their owners become the editable target (the list most of them share). */
function startTarget() {
  if (S.d.owners.length) return
  const base = baseOwners()
  if (!base.from) return
  setReference(base.from)
}

function setReference(f: Pick) {
  if (!f.state) return
  S.d.owners = f.state.owners.map(o => ({ from: o, to: o }))
  S.d.threshold = f.state.threshold
  S.d.startedFrom = keyOf(f)
}

function toggle(f: Pick) {
  f.selected = !f.selected
  S.d.excluded = f.selected ? S.d.excluded.filter(k => k !== keyOf(f)) : [...S.d.excluded, keyOf(f)]
  edited()
}

function setSafe(i: number, value: string) {
  const before = addressIn(S.d.safes[i] ?? '')
  S.d.safes[i] = value
  const after = addressIn(value)
  if (before && before !== after && !S.d.safes.some(x => addressIn(x) === before)) S.found = S.found.filter(f => f.safe !== before)
  // A different main Safe starts a new target.
  if (i === 0 && after !== before) S.d.owners = [], S.d.threshold = null, S.d.startedFrom = ''
  edited()
  if (after && after !== before) lookup(after)
}

function removeSafe(i: number) {
  const a = addressIn(S.d.safes[i])
  S.d.safes.splice(i, 1)
  if (a && !S.d.safes.some(x => addressIn(x) === a)) S.found = S.found.filter(f => f.safe !== a)
  edited()
}

const lookupAll = () => Promise.all([...new Set(S.d.safes.map(addressIn).filter((a): a is Address => !!a))].map(lookup))

async function retry(p: Pick) {
  p.error = undefined; update()
  try { p.state = await readSafe(p.chainId, p.safe); p.selected = !S.d.excluded.includes(keyOf(p)) } catch (e) { p.error = msg(e) }
  startTarget(); edited()
}

/** Selected Safes, in the order their addresses were entered (lookups finish in any order). */
const selected = () => {
  const order = (f: Pick) => S.d.safes.findIndex(x => addressIn(x) === f.safe)
  return S.found.filter(f => f.selected && f.state).sort((a, b) => order(a) - order(b))
}

/** The owner list most of the selected Safes share, in the order of the first one that has it. */
function baseOwners() {
  const sel = selected(), key = (o: Address[]) => o.map(a => a.toLowerCase()).sort().join()
  const counts = new Map<string, number>()
  for (const f of sel) counts.set(key(f.state!.owners), (counts.get(key(f.state!.owners)) ?? 0) + 1)
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
  const first = sel.find(f => top && key(f.state!.owners) === top[0])
  const thresholds = sel.filter(f => f === first || (top && key(f.state!.owners) === top[0])).map(f => f.state!.threshold)
  const threshold = thresholds.sort((a, b) => thresholds.filter(x => x === b).length - thresholds.filter(x => x === a).length)[0] ?? 1
  return { from: sel.find(f => top && key(f.state!.owners) === top[0] && f.state!.threshold === threshold) }
}

/** The owner list every Safe should end up with, straight from the stored target. */
function targetOwners() {
  const owners = S.d.owners.flatMap(r => (r.to === null ? [] : [r.to.trim() || r.from || ''])).filter(Boolean)
  const replace = S.d.owners.filter(r => r.from && r.to?.trim() && r.to.trim().toLowerCase() !== r.from.toLowerCase())
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).map(r => [r.from!, r.to!.trim()] as [string, string])
  return { owners, replace, threshold: S.d.threshold ?? 1 }
}

const validOwner = (s: string) => isAddress(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/i.test(s)

// ---------------------------------------------------------------- compose: stages

/** Action needs a selected Safe; Review also needs a complete change. */
const reachable = (n: Stage) => n === 1 || (selected().length > 0 && (n === 2 || !actionsFor().errors.length))

/** Each move is a browser history entry, so the browser's Back and Forward step through the stages too. */
function goTo(n: Stage) {
  if (n === 3) { const a = actionsFor(); if (a.errors.length) return void ((S.errors = a.errors), update()) }
  if (n > 1 && !selected().length) return
  // Stepping back to the stage we came from is the browser's Back, so history doesn't fill with repeats.
  if (n < S.stage && history.state?.prev === n) return history.back()
  history.pushState({ stage: n, prev: S.stage }, '', location.pathname + location.search)
  if (n === 3 && S.stage !== 3) verified.beginReview()
  S.stage = n; S.errors = []
  if (n === 2) restoreSource()
  resume(); update(); scrollTo(0, 0)
}

/** Once the Safes are found (again): no Safe selected sends you back to Safe, and Review builds its results. */
function resume() {
  if (S.mode !== 'compose' || S.looking.size) return
  if (S.stage > 1 && !selected().length) { S.stage = 1; history.replaceState({ stage: 1 }, '', location.pathname + location.search); update() }
  else if (S.stage === 3 && !S.prepared.length && !S.preparing) prepare()
}

// ---------------------------------------------------------------- compose: replicate a transaction

function restoreSource() {
  if (S.stage > 1 && S.d.mode === 'replicate' && S.d.source && !S.lines) return loadSource()
}

let sourceRead = 0
async function loadSource() {
  const read = ++sourceRead, draft = S.d, src = draft.source.trim(), signing = draft.signing
  // A late response belongs to the draft, editor and approval method that requested it.
  const current = () => read === sourceRead && S.mode === 'compose' && S.stage > 1 &&
    S.d === draft && draft.mode === 'replicate' && draft.signing === signing && draft.source.trim() === src
  S.loadingSource = false
  if (!src) { S.lines = ''; S.sourceNote = ''; S.errors = []; update(); return }
  if (S.d.loaded?.source === src) { S.lines = S.d.loaded.lines; S.sourceNote = S.d.loaded.note; S.errors = []; return edited() }
  S.loadingSource = true; update()
  try {
    if (src.startsWith('{')) {
      const j = JSON.parse(src)
      S.lines = linesFromTxBuilder(j)
      S.sourceNote = `${plural(j.transactions.length, 'call')} from a Transaction Builder file`
    } else {
      const hash = src.match(/0x[0-9a-fA-F]{64}/)?.[0] as Hex | undefined
      const chain = chainOf(src.match(/safe=([a-z0-9-]+):/i)?.[1] ?? src.match(/^([a-z0-9-]+):0x/i)?.[1] ?? '')
      if (!hash || !chain) throw new Error('Paste a Safe{Wallet} transaction link, or a Transaction Builder JSON file')
      if (S.d.signing !== 'service') throw new Error("A Safe{Wallet} link is looked up in the Safe service, which this batch doesn't use: paste Transaction Builder JSON instead")
      const t = await svc.getTx(chain.id, hash)
      if (!current()) return
      if (!t) throw new Error('That transaction isn\'t in the Safe Transaction Service')
      S.lines = linesFromTx(t)
      S.sourceNote = `From ${chain.name} ${short(t.safe)}, nonce ${t.nonce}`
    }
    S.errors = []; S.d.loaded = { source: src, lines: S.lines, note: S.sourceNote }
  } catch (e) { if (!current()) return; S.lines = ''; S.sourceNote = ''; S.errors = [msg(e)] }
  finally { if (read === sourceRead) { S.loadingSource = false; update() } }
  edited()
}

// ---------------------------------------------------------------- proposers

// Proposers (Safe{Wallet} delegates) live in each chain's Safe service, not on chain: an owner adds or removes one with
// a signature, no transaction, and one signature serves every chain (delegateTypedData). Their page is a link of its own,
// #proposers/eth,base:0xSafe/+0xNew:Label, that carries the changes made on it too: whoever makes them, owner or not, can
// send it to an owner, who opens it and applies them with one click.
const eq = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
const owns = (f: Found, a?: Address | null) => !!f.state?.owners.some(o => eq(o, a))
/** The page's Safes that are read and have a Safe service: the only ones that can have proposers. */
const withService = () => S.pSafes.filter(f => f.state && svc.serviceUrl(f.chainId))
const proposersLink = (targets: Target[], changes?: ProposerChanges) => `${location.href.split('#')[0]}#${proposersPath(targets, changes)}`

/** Opens a proposers link. Safes this page already found aren't read again. */
function openProposers(path: string) {
  const { targets, changes, errors } = parseProposersPath(path)
  S.mode = 'proposers'; S.pErrors = errors; S.errors = []
  S.pChanges = changes; S.newProposer = { address: '', label: '' }; S.proposersDone = ''
  S.pSafes = targets.map(t => S.found.find(f => keyOf(f) === keyOf(t) && f.state) ?? { ...t })
  for (const f of S.pSafes) if (!f.state) readOne(f)
  loadProposers(true)
  update(); scrollTo(0, 0)
}
/** The Safe's owners on one chain: who may add a proposer, and whose proposers count. */
function readOne(f: Found) {
  f.error = undefined; update()
  readSafe(f.chainId, f.safe).then(st => { f.state = st }, e => { f.error = msg(e) }).finally(update)
}

// When a change last landed in a Safe's list: a read that started before it is older than what's shown, so it's dropped.
const changedAt: Record<string, number> = {}
function readProposers(f: Found) {
  const k = keyOf(f), at = Date.now()
  S.proposers[k] = { list: S.proposers[k]?.list, reading: true }
  const land = (p: ProposerRead) => { S.proposers[k] = (changedAt[k] ?? 0) >= at ? { list: S.proposers[k]?.list } : p }
  return svc.proposers(f.chainId, f.safe).then(list => land({ list }), e => land({ error: msg(e) })).finally(update)
}
/** Each Safe's proposers, while its owners are read: again on the way in, the last list shown meanwhile. */
function loadProposers(again = false) { for (const f of S.pSafes) if (svc.serviceUrl(f.chainId) && (again || !S.proposers[keyOf(f)])) readProposers(f) }

/** As the service decides: named by a current owner, not expired. Any other can't propose, so it isn't shown. */
const proposersOf = (f: Found) => (S.proposers[keyOf(f)]?.list ?? []).filter(d => owns(f, d.delegator) && (!d.expiryDate || Date.parse(d.expiryDate) > Date.now()))

type ProposerRow = { delegate: Address; label: string; by: Address[]; on: Found[]; missing: Found[]; change?: 'add' | 'remove' }
/** Every proposer of the page's Safes, with the Safes it isn't one of yet: the most widespread first. */
function proposerRows(): ProposerRow[] {
  const read = withService().filter(f => S.proposers[keyOf(f)]?.list)
  const rows = new Map<string, { delegate: Address; labels: string[]; by: Address[]; on: Found[] }>()
  for (const f of read) for (const d of proposersOf(f)) {
    const r = rows.get(d.delegate.toLowerCase()) ?? { delegate: getAddress(d.delegate), labels: [], by: [], on: [] }
    r.labels.push(d.label)
    if (!r.by.some(b => eq(b, d.delegator))) r.by.push(d.delegator)
    if (!r.on.includes(f)) r.on.push(f)
    rows.set(d.delegate.toLowerCase(), r)
  }
  return [...rows.values()].map(r => ({ ...r, label: mostCommon(r.labels.filter(Boolean)) ?? '', missing: read.filter(f => !r.on.includes(f)) }))
    .sort((a, b) => b.on.length - a.on.length || a.label.localeCompare(b.label))
}

const typedProposer = () => { const a = S.newProposer.address.trim(); return isAddress(a) ? getAddress(a) : undefined }
/** The typed proposer, once it can be added: a new address with its label. One that's listed is marked on its row instead. */
const typedAdd = () => { const delegate = typedProposer(), label = S.newProposer.label.trim(); return delegate && label && !proposerRows().some(r => eq(r.delegate, delegate)) ? { delegate, label } : undefined }
/** The changes, with the typed proposer among them: what the link carries and the button applies. */
const changes = (): ProposerChanges => { const t = typedAdd(), add = S.pChanges.add; return { ...S.pChanges, add: t && !add.some(a => eq(a.delegate, t.delegate)) ? [...add, t] : add } }

/** Every proposer listed with its change, and the ones being added that aren't a proposer anywhere yet, last. */
function pageRows(typed = false): ProposerRow[] {
  const rows = proposerRows(), read = withService().filter(f => S.proposers[keyOf(f)]?.list), { add, remove } = typed ? changes() : S.pChanges
  for (const a of add) if (!rows.some(r => eq(r.delegate, a.delegate))) rows.push({ delegate: a.delegate, label: a.label, by: [], on: [], missing: read })
  return rows.map(r => ({ ...r, change: remove.some(d => eq(d, r.delegate)) ? 'remove' : add.some(a => eq(a.delegate, r.delegate)) && r.missing.length ? 'add' : undefined }))
}

/** The link is the page: each change goes into it, so a reload keeps it and Copy link sends it. */
function proposersChanged() {
  S.errors = []; S.proposersDone = ''
  history.replaceState(history.state, '', proposersLink(S.pSafes, changes())); update()
}
/** Marks a proposer to add everywhere it's missing, or to remove, or (no change) neither. */
function markProposer(r: ProposerRow, change?: 'add' | 'remove') {
  S.pChanges = { add: S.pChanges.add.filter(a => !eq(a.delegate, r.delegate)), remove: S.pChanges.remove.filter(d => !eq(d, r.delegate)) }
  if (change === 'add') S.pChanges.add.push({ delegate: r.delegate, label: r.label })
  if (change === 'remove') S.pChanges.remove.push(r.delegate)
  proposersChanged()
}
/** A typed address that's listed already goes onto its row; a new one goes in as a row of its own once it has a label. */
function enterProposer(commit = false) {
  const d = typedProposer(), row = d && pageRows().find(r => eq(r.delegate, d)), t = typedAdd()
  if (row?.missing.length) markProposer(row, 'add')
  else if (commit && t && !row) S.pChanges.add.push(t)
  else return proposersChanged()
  S.newProposer = { address: '', label: '' }; proposersChanged()
}

type ProposerOp = { delegate: Address; label: string | null; f: Found } // label null: remove
/**
 * What the connected wallet can do of the changes, and how many Safes are left for another owner: only an owner adds a
 * proposer, and only the owner who added it (or the proposer itself) removes it.
 */
function proposerPlan(rows: ProposerRow[]) {
  const ops: ProposerOp[] = []
  let left = 0
  for (const r of rows) {
    const safes = r.change === 'add' ? r.missing.filter(f => owns(f, S.account))
      : r.change === 'remove' ? r.on.filter(f => proposersOf(f).some(d => eq(d.delegate, r.delegate) && (eq(d.delegator, S.account) || eq(d.delegate, S.account)))) : []
    ops.push(...safes.map(f => ({ delegate: r.delegate, label: r.change === 'add' ? r.label || 'Proposer' : null, f })))
    left += r.change === 'add' ? r.missing.length - safes.length
      : r.change === 'remove' ? r.on.filter(f => proposersOf(f).some(d => eq(d.delegate, r.delegate) && !eq(d.delegator, S.account) && !eq(d.delegate, S.account))).length : 0
  }
  return { ops, left, adds: rows.filter(r => r.change === 'add'), removes: rows.filter(r => r.change === 'remove') }
}

/** The one signature that adds or removes `delegate` on every chain, kept for the hour it's made in. */
async function delegateSig(account: Address, delegate: Address): Promise<Hex> {
  const key = `${account}:${delegate}`.toLowerCase(), totp = totpNow(), kept = S.delegateSigs[key]
  if (kept?.totp === totp) return kept.sig
  const sig = normalizeSig(await ask(() => S.provider.request({ method: 'eth_signTypedData_v4', params: [account, delegateTypedData(delegate, totp)] })))
  if (!eq(await sigOwner(delegateHash(delegate, totp), sig), account)) throw new Error('The wallet returned a signature for a different account or message')
  S.delegateSigs[key] = { totp, sig }
  return sig
}

/**
 * Makes every change the wallet can: one signature per proposer, then each chain's Safe service in parallel (each service
 * host keeps its own pace), each Safe's list changing as its service answers. A change done everywhere leaves the link;
 * what's left for another owner stays in it.
 */
async function applyProposers() {
  enterProposer(true)
  const account = S.account!, { ops } = proposerPlan(pageRows()), delegates = [...new Set(ops.map(o => o.delegate))], sigs: Record<string, Hex> = {}
  const errors = new Set<string>()
  try {
    for (const [i, d] of delegates.entries()) {
      S.proposerRun = delegates.length > 1 ? `Confirm ${i + 1} of ${delegates.length} in your wallet` : 'Confirm in your wallet'; update()
      sigs[d] = await delegateSig(account, d)
    }
  } catch (e) { S.proposerRun = ''; S.errors = [rejected(e) ? 'The request was rejected in your wallet.' : msg(e)]; return update() }
  const verb = ops.every(o => o.label !== null) ? 'Adding' : ops.every(o => o.label === null) ? 'Removing' : 'Updating'
  let done = 0
  const tick = () => { S.proposerRun = `${verb} ${done} of ${ops.length}…`; update() }
  tick()
  await Promise.all(ops.map(async ({ delegate, label, f }) => {
    const k = keyOf(f), signature = sigs[delegate]
    try {
      if (label !== null) {
        await svc.addProposer(f.chainId, { safe: f.safe, delegate, delegator: account, label, signature })
        const list = (S.proposers[k]?.list ?? []).filter(d => !(eq(d.delegate, delegate) && eq(d.delegator, account)))
        S.proposers[k] = { list: [...list, { safe: f.safe, delegate, delegator: account, label, expiryDate: null }] }; changedAt[k] = Date.now()
      } else {
        for (const d of proposersOf(f).filter(d => eq(d.delegate, delegate) && (eq(d.delegator, account) || eq(delegate, account)))) {
          await svc.removeProposer(f.chainId, { safe: f.safe, delegate, delegator: d.delegator, signature })
          S.proposers[k] = { list: (S.proposers[k]?.list ?? []).filter(x => x !== d) }; changedAt[k] = Date.now()
        }
      }
    } catch (e) { errors.add(`${chainName(f.chainId)}: ${msg(e)}`) }
    done++; tick()
  }))
  const after = proposerRows()
  S.pChanges = {
    add: S.pChanges.add.filter(a => { const r = after.find(r => eq(r.delegate, a.delegate)); return !r || r.missing.length }),
    remove: S.pChanges.remove.filter(d => after.some(r => eq(r.delegate, d))),
  }
  S.proposerRun = ''; proposersChanged(); S.errors = [...errors]
  if (!errors.size && !S.pChanges.add.length && !S.pChanges.remove.length) {
    S.proposersDone = verb === 'Adding' ? 'Added ✓' : verb === 'Removing' ? 'Removed ✓' : 'Done ✓'
    setTimeout(() => { S.proposersDone = ''; update() }, 2500)
  }
  update()
}

// ---------------------------------------------------------------- compose: prepare and share

function actionsFor(): { actions: Action[]; errors: string[] } {
  if (S.d.mode === 'replicate') return S.lines ? parseActions(S.lines) : { actions: [], errors: ['Load a transaction to replicate first.'] }
  const t = targetOwners(), errors: string[] = []
  for (const o of [...t.owners, ...t.replace.map(r => r[1])]) if (!validOwner(o)) errors.push(`"${o}" isn't an address or name.eth`)
  if (t.threshold < 1 || t.threshold > t.owners.length) errors.push(`Threshold ${t.threshold} doesn't fit ${plural(t.owners.length, 'owner')}`)
  return { actions: [{ kind: 'sync', owners: t.owners, threshold: t.threshold, replace: t.replace }], errors }
}

async function prepare() {
  const my = ++run
  const targets = selected().map(f => ({ chainId: f.chainId, safe: f.safe }))
  const a = actionsFor()
  S.errors = [...a.errors]
  if (!targets.length) S.errors.push('Find and select at least one Safe.')
  S.prepared = []; S.link = ''; S.linkLong = false
  if (S.errors.length) return update()
  S.preparing = true; update()
  try {
    const names = await resolveNames(a.actions)
    if (my !== run) return
    S.names = names
    S.prepared = targets.map(x => ({ ...x, notes: [] }))
    update()
    await Promise.all(targets.map((x, i) => prepareOne(x, i, my, a.actions, names)))
  } catch (e) { if (my === run) S.errors.push(msg(e)) }
  if (my === run) { S.preparing = false; update(); void sizeLink() }
}

/**
 * Builds one Safe's transaction. What's already queued decides its nonce, so nothing queued is replaced unless chosen.
 * A link or on-chain batch doesn't ask the Safe service: it takes the Safe's on-chain nonce, and Review says so.
 */
async function prepareOne(x: Target, i: number, my: number, actions: Action[], names: Record<string, Address>) {
  let queue: Queued[] = []
  const p: Prep = await prepareTarget(x, actions, names, S.d.signing !== 'service' ? undefined : async tx => {
    // A chain without a Safe service has no queue to read: the on-chain nonce it is.
    if (svc.serviceUrl(tx.chainId)) queue = await svc.queued(tx.chainId, tx.safe, tx.nonce).catch(e => { throw new Error(`Couldn't read the queue: ${msg(e)}`) })
    return pickNonce(tx, queue, S.d.nonces[keyOf(x)] ?? 'after').nonce
  })
  if (my !== run) return
  p.queue = queue; p.same = !!p.tx && queue.some(q => q.nonce === p.tx!.nonce && q.safeTxHash.toLowerCase() === p.hash)
  S.prepared[i] = p; update()
}

function retryPrepare(i: number) {
  const x = { chainId: S.prepared[i].chainId, safe: S.prepared[i].safe } // only the target: nothing from the failed try carries over
  S.prepared[i] = { ...x, notes: [] }; S.link = ''; S.linkLong = false; S.copied = ''; update()
  void prepareOne(x, i, run, actionsFor().actions, S.names).then(sizeLink)
}

/** Something other than this transaction is queued, so the proposer picks: go after it, or replace one of them. */
const queuedAhead = (p: Prep) => !!p.tx && !p.error && !p.same && !!p.queue?.length
/** The queued transactions this one competes with: the ones at the nonce it took. */
const replaces = (p: Prep) => (p.queue ?? []).filter(q => q.nonce === p.tx!.nonce)

/** Redoes only this Safe: its nonce, hash and on-chain hash check. The link is made again afterwards. */
async function chooseNonce(p: Prep, choice: NonceChoice) {
  if (choice === 'after') delete S.d.nonces[keyOf(p)]; else S.d.nonces[keyOf(p)] = choice
  store.set('safesync:draft', S.d)
  const nonce = pickNonce({ ...p.tx!, nonce: p.state!.nonce }, p.queue ?? [], choice).nonce
  if (nonce === p.tx!.nonce) return update()
  const tx = { ...p.tx!, nonce }, hash = safeTxHash(tx)
  p.tx = tx; p.hash = hash; p.checking = true; S.link = ''; S.linkLong = false; S.copied = ''; update()
  const onchain = await onchainHash(tx).catch(e => e)
  if (p.tx !== tx) return // chosen again meanwhile
  p.checking = false
  if (onchain !== hash) p.error = typeof onchain === 'string' ? `Hash mismatch: local ${hash}, on-chain ${onchain}` : `Couldn't check the hash: ${msg(onchain)}`
  update(); void sizeLink()
}

const prepKind = (p: Prep) => (p.error ? 'attention' : p.skip ? 'synced' : p.tx && !p.checking ? 'ready' : 'loading')

/**
 * What a link carries of the draft: only what its transactions don't say, which is an owners target or a queued
 * transaction chosen to replace. Its Safes, chains and calls are the transactions' own: Edit rebuilds them (draftOf).
 */
function linkDraft(d: Draft) {
  return {
    mode: d.mode,
    ...(d.mode === 'owners' ? { owners: d.owners, threshold: d.threshold, startedFrom: d.startedFrom } : {}),
    ...(Object.keys(d.nonces).length ? { nonces: d.nonces } : {}),
  }
}
/** The draft to edit a batch from: what its link carries (an earlier link, the whole draft), the rest from its transactions. */
/** A draft's Safes for these Safes on these chains: every other chain a Safe is found on is left out. */
function onlyOn(on: { chainId: number; safe: string }[]) {
  const safes = [...new Set(on.map(t => t.safe))], keys = new Set(on.map(keyOf))
  const chains = [...new Set([...CHAINS.map(c => c.id), ...Object.keys(S.settings.rpc).map(Number)])]
  return { safes, excluded: safes.flatMap(safe => chains.map(chainId => keyOf({ chainId, safe })).filter(k => !keys.has(k))) }
}
function draftOf(b: Batch): Draft {
  const src = (b.src && typeof b.src === 'object' ? b.src : {}) as Partial<Draft>
  // The Safes are the ones the transactions are on.
  const { safes, excluded } = onlyOn(b.txs)
  const d = asDraft({ ...src, safes: src.safes ?? safes, excluded: src.excluded ?? excluded, mode: src.mode ?? 'replicate' })
  d.signing = signingOf(b) // the link's header decides
  // A repeated transaction's calls are in the batch itself: the first Safe's, as the Transaction Builder JSON it takes.
  // Its own address there means "this Safe", unless another Safe's calls name that same address: then it's as written.
  if (d.mode === 'replicate' && !d.source && b.txs.length) {
    const first = b.txs[0].safe.slice(2).toLowerCase(), self = !b.txs.slice(1).some(tx => tx.data.toLowerCase().includes(first))
    try { d.source = txBuilderFrom(b.txs[0], b.title, self) } catch { /* Not calls a draft can repeat: no source. */ }
  }
  return d
}
/** A link in an earlier, longer format is passed on in today's: the same batch, the same fingerprint, without its draft. */
async function shortest(b: Batch, encoded: string): Promise<string> {
  try {
    const now = await encodeBatch({ ...b, src: b.src && typeof b.src === 'object' ? linkDraft(draftOf(b)) : null })
    return now.length < encoded.length ? now : encoded
  } catch { return encoded }
}

/** Longer than this, a link doesn't fit one Telegram message (other chats allow more, or less): it's offered as a file too. */
const MAX_MESSAGE = 4096
const LONG_TIP = 'Save as file. The link is too long for one chat message; the file opens when dropped on Safe Sync.'
/** The link as a text file. A file is only a link too long to paste: dropping it on the page opens it like the link. */
function saveFile(url: string, id: string) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([fileText(url)], { type: 'text/plain' })), download: `safe-sync-${id}.txt` })
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}

/** The batch Review has ready, as its link and fingerprint. */
async function linkNow() {
  const txs = S.prepared.filter(p => prepKind(p) === 'ready').map(p => p.tx!)
  const labels = Object.fromEntries(Object.entries(S.names).map(([n, a]) => [a.toLowerCase(), n]))
  const signing = S.d.signing === 'service' ? {} : { signing: S.d.signing } // in the link's header, which decides
  const batch: Batch = { title: titleFor(txs), created: Date.now(), txs, labels, src: linkDraft(S.d), ...signing }
  return { link: `${location.href.split('#')[0]}#${await encodeBatch(batch)}`, id: batchId(batch) }
}
/** Builds the link, once per Review; false if an edit made meanwhile left it out of date. */
async function buildLink(): Promise<boolean> {
  if (S.link) return true
  const my = run, { link, id } = await linkNow()
  if (my !== run) return false
  S.link = link; S.linkId = id
  return true
}
// Once every Safe is checked, Review knows whether its link is too long for one chat message, before it's copied.
let sizing = 0
async function sizeLink() {
  const my = ++sizing
  if (S.mode !== 'compose' || S.stage !== 3 || S.preparing || !S.prepared.some(p => prepKind(p) === 'ready') || S.prepared.some(p => prepKind(p) === 'loading')) return
  const link = await linkNow().then(l => l.link, () => '')
  if (my === sizing && S.linkLong !== link.length > MAX_MESSAGE) { S.linkLong = !S.linkLong; update() }
}
function shared(how: 'yes' | 'failed' | 'saved') {
  S.copied = how; update()
  setTimeout(() => { S.copied = ''; update() }, 2500)
}
/** Copies the link; the button itself says "Copied". */
async function copyLink() {
  if (!(await buildLink())) return
  try {
    await navigator.clipboard.writeText(S.link)
    shared('yes')
  } catch {
    shared('failed')
    setTimeout(() => { const el = document.querySelector<HTMLInputElement>('input[aria-label="Signing link"]'); el?.focus(); el?.select() })
  }
}
/** Saves the link as a file, for one too long to paste. */
async function saveLink() {
  if (!(await buildLink())) return
  saveFile(S.link, S.linkId); shared('saved')
}

// ---------------------------------------------------------------- batch

// Signatures are kept per safeTxHash, so they carry over when a batch is edited into a new link. A link batch's are kept
// under keys of their own, one per signer, so the same transaction in an ordinary link never finds them (nor uploads
// them), and two tabs adding different signers never overwrite each other. On-chain approvals aren't kept: only the chain
// says who approved. What this browser sent and the chain hasn't confirmed yet is, so a reload goes on waiting for it
// instead of approving twice.
const sigKey = (r: { hash: Hex }) => `safesync:sig:${r.hash}`
const proofKey = (h: Hex, owner: string) => `safesync:link-proof:${h}:${owner}`
const oldProofKey = (h: Hex) => `safesync:link-sig:${h}` // where an earlier version kept a link batch's signatures: still read
/** Keeps a row's signatures in this browser. When it won't store them, the row says so: they're only in this page. */
function saveSigs(r: Row) {
  if (r.mode === 'service') r.unsaved = !store.set(sigKey(r), Object.fromEntries(Object.entries(r.sigs).map(([k, s]) => [k, { owner: s.owner, sig: s.sig }])))
  if (r.mode !== 'link') return
  // Each signer's own key, written only if it holds nothing or a signature that sorts after this one (the one every
  // browser keeps): a tab that reads the other's change never writes it back, so tabs settle instead of echoing.
  let ok = true
  for (const [k, x] of Object.entries(r.sigs)) {
    const had = store.get<string>(proofKey(r.hash, k), '')
    if (had !== x.sig && !(/^0x[0-9a-f]{130}$/.test(had) && had < x.sig)) ok = store.set(proofKey(r.hash, k), x.sig) && ok
  }
  r.unsaved = !ok
}
/** Stored signatures these rows haven't already recovered, from any tab or an earlier visit. */
function keptSigs(rows: Row[]): [number, Hex][] {
  let keys: string[] = []
  try { keys = Object.keys(localStorage) } catch {}
  return rows.flatMap((r, i) => {
    const known = new Set<string>(Object.values(r.sigs).map(x => x.sig))
    const stored = [
      ...keys.filter(k => k.startsWith(proofKey(r.hash, ''))).map(k => store.get<unknown>(k, '')),
      ...Object.values(store.get<Record<string, { sig?: unknown }>>(oldProofKey(r.hash), {})).map(x => x?.sig),
    ]
    return stored
      .filter((x): x is Hex => typeof x === 'string' && /^0x[0-9a-fA-F]{130}$/.test(x))
      .filter(sig => !known.has(sig.toLowerCase()))
      .map((sig): [number, Hex] => [i, sig])
  })
}
// On-chain approvals sent from this browser and not confirmed yet, per safeTxHash: owner (lowercase) → transaction. Each
// change reads the store first, so two pages of one batch (or a batch opened again) don't undo each other's.
const approvingKey = (h: Hex) => `safesync:approving:${h}`
const sentApprovals = (h: Hex) => Object.fromEntries(Object.entries(store.get<Record<string, Hex>>(approvingKey(h), {})).filter(([, t]) => /^0x[0-9a-f]{64}$/i.test(t)))
function holdApproval(r: Row, owner: string, tx: Hex) {
  r.approving = { ...r.approving, [owner]: tx }
  if (!store.set(approvingKey(r.hash), { ...sentApprovals(r.hash), [owner]: tx })) r.error = "Sent, but this browser couldn't save that it was: don't approve again before it confirms"
}
function releaseApproval(r: Row, owner: string, tx: Hex) {
  if (r.approving?.[owner] === tx) delete r.approving[owner]
  if (r.unconfirmed) delete r.unconfirmed[owner]
  const all = sentApprovals(r.hash)
  if (all[owner] === tx) { delete all[owner]; store.set(approvingKey(r.hash), all) }
}

// Each link opened gets an id: work begun for an earlier one (its decode, a merge, a wallet run) stops instead of landing
// on this one. What a wallet already returned still goes to the row it was asked for. `shown`: the id of the batch on
// screen, so nothing updates the address bar for it once another link is being opened.
let opened = 0, shown = 0
// Browser history can refer back to a large file without putting its contents in the URL or in persistent storage.
const filePages = new Map<string, string>()
let activeFile: string | undefined

/**
 * A batch's link: the batch after the #, and for a link batch a dot and its signatures. From a batch file, the address
 * bar gets the link if it can hold it; a reload then starts from there.
 */
async function openBatch(fragment: string, from: 'link' | 'file' = 'link') {
  const my = ++opened
  stop()
  const dot = fragment.indexOf('.'), given = dot < 0 ? fragment : fragment.slice(0, dot), signed = dot < 0 ? undefined : fragment.slice(dot + 1)
  try {
    const batch = await decodeBatch(given), mode = signingOf(batch), encoded = await shortest(batch, given)
    if (my !== opened) return
    activeFile = from !== 'file' && !location.hash && typeof history.state?.file === 'string' ? history.state.file : undefined
    S.batch = batch; S.encoded = encoded; S.id = batchId(batch); S.mode = 'batch'; S.loadError = ''; S.notice = ''
    S.bar = 'ok'; S.urlReady = false; S.mergeNote = ''; S.mergeError = false; S.mergeAdded = 0; S.pasted = ''; S.adding = false; S.toSend = store.get(unsentKey(), false); S.manualCopy = ''; S.shareCopied = ''; S.viewing = null; S.allCalls.clear(); shown = my; lastRead = Date.now()
    verified.beginReview()
    S.rows = batch.txs.map(tx => {
      const hash = safeTxHash(tx), r: Row = { tx, hash, mode, sigs: {}, svc: 'loading', proposed: false, readAt: 0, others: [] }
      if (mode === 'onchain') r.approving = sentApprovals(hash)
      if (mode === 'service') r.sigs = Object.fromEntries(Object.entries(store.get<Record<string, { owner: Address; sig: Hex }>>(sigKey(r), {})).map(([k, s]) => [k, { ...s, posted: false }]))
      return r
    })
    if (from === 'file') {
      const url = `${base()}#${encoded}`
      try { history.pushState(null, '', url) }
      catch {
        activeFile = crypto.getRandomValues(new Uint32Array(4)).join('-')
        filePages.set(activeFile, fragment)
        history.pushState({ file: activeFile }, '', base()); S.bar = 'behind'
      }
    }
    S.rows.forEach(r => (r.loaded = loadRow(r)))
    if (mode === 'link') {
      // The link's signatures, then what this browser kept: one merge each, and then the address bar holds them all.
      const rows = S.rows
      addSigned(signed === undefined ? [] : [{ sigs: signed }], false)
        .then(() => S.rows === rows ? addKept() : undefined)
        .then(() => { if (S.rows === rows) { S.urlReady = true; syncUrl(); update() } })
    } else if (signed !== undefined) S.notice = "This link carries signatures, but this batch doesn't take them from links: they were left out."
  } catch (e) {
    if (my !== opened) return
    S.batch = null; S.rows = []; S.loadError = `This ${from === 'file' ? 'file' : 'link'} is not a valid batch: ${msg(e)}`; S.mode = 'batch'
  }
  update()
}

async function loadRow(r: Row) {
  const seq = (r.reads = (r.reads ?? 0) + 1)
  try {
    const [st, h] = await Promise.all([readSafe(r.tx.chainId, r.tx.safe), onchainHash(r.tx)])
    if (seq !== r.reads) return // a newer read of this row answers instead
    if (h !== r.hash) r.fatal = `Hash mismatch: the Safe computes ${h}`
    r.owners = st.owners; r.threshold = st.threshold; r.chainNonce = st.nonce; r.last = { owners: st.owners, threshold: st.threshold }
  } catch (e) {
    if (seq !== r.reads) return
    r.error = `Couldn't read the chain: ${msg(e)}`
    // Without the service there's nothing else to go on: what an earlier read said counts for nothing now.
    if (r.mode !== 'service') r.owners = r.threshold = r.chainNonce = undefined
  }
  update()
  if (r.mode === 'onchain') {
    // Without the approvals the count means nothing: the row can't be read, rather than show none and invite approving again.
    if (r.owners) await readApprovals(r).catch(e => { r.error = `Couldn't read approvals: ${msg(e)}`; r.owners = r.threshold = r.chainNonce = undefined })
    else r.sigs = {}
    // Approvals sent from here: once the Safe counts one it's done; until then it's followed to its receipt (after a reload too).
    for (const [owner, tx] of Object.entries(r.approving ?? {})) r.sigs[owner] ? releaseApproval(r, owner, tx) : watchApproval(r, owner, tx)
    r.svc = 'off'
  } else if (r.mode === 'link') {
    // Read, the owners decide: anyone else's signature goes. Not read, every signature stays, waiting for the check.
    await verify(r)
    if (r.owners) {
      const held: Held = new Map(Object.entries(r.sigs).map(([k, x]) => [k, { owner: x.owner, sig: x.sig }]))
      if (keepOwners(r.owners, held)) { for (const k of Object.keys(r.sigs)) if (!held.has(k)) delete r.sigs[k]; syncUrl() }
    }
    r.svc = 'off'
  }
  else if (svc.serviceUrl(r.tx.chainId)) await readService(r)
  else { r.svc = 'none'; await verify(r) }
  // The nonce is used and the service doesn't say by this transaction: the Safe's own events do (a service can lag).
  if (r.chainNonce !== undefined && r.chainNonce > r.tx.nonce && !r.svcExecuted && !r.execOk) {
    r.checkingExec = true; update()
    r.executedAs = (await executedAt(r.tx.chainId, r.tx.safe, r.tx.nonce, (S.batch?.created ?? 0) - 86_400_000).catch(() => undefined)) ?? null
    r.checkingExec = false
  }
  saveSigs(r); update()
  // Outbox: anything signed here that the service doesn't have yet is (re)uploaded.
  if (r.svc === 'ok' && needsWork(r)) for (const s of Object.values(r.sigs)) if (!s.posted) post(r, s)
  findDelegations()
}

/** Read trusted transactions at this nonce, with a hash lookup if ours is absent or still unsigned. */
async function readService(r: Row) {
  if (r.mode !== 'service') return
  try {
    const all = await svc.atNonce(r.tx.chainId, r.tx.safe, r.tx.nonce)
    const t = all.find(x => x.safeTxHash.toLowerCase() === r.hash.toLowerCase()) ?? await svc.getTx(r.tx.chainId, r.hash)
    // Anyone can post an unsigned proposal, so only a trusted (or executed) competitor counts.
    r.others = all.filter(x => x !== t && (x.trusted || x.isExecuted)).map(x => ({ safeTxHash: x.safeTxHash, isExecuted: x.isExecuted }))
    r.proposed = !!t; r.trusted = t?.trusted; r.svcExecuted = !!t?.isExecuted && t.isSuccessful !== false; r.svcExecTx = (r.svcExecuted && t?.transactionHash) || undefined; r.readAt = Date.now(); r.svc = 'ok'
    r.proposer = t?.proposedByDelegate ?? undefined
    // The service is the truth: a local signature counts as uploaded only if the service has it
    // (a proposal can be deleted in Safe{Wallet}; an upload can fail after the device signed).
    for (const [k, s] of Object.entries(r.sigs)) s.posted = !!t?.confirmations.some(c => c.owner.toLowerCase() === k)
    for (const c of t?.confirmations ?? []) r.sigs[c.owner.toLowerCase()] = { owner: c.owner, sig: c.signature, posted: true }
  } catch (e) { r.svc = 'error'; r.error = `Safe service: ${msg(e)}` }
  await verify(r)
}

/** Keeps only signatures that recover to the owner they claim (drops corrupt, approved-hash and contract signatures). */
async function verify(r: Row) {
  for (const [k, s] of Object.entries(r.sigs)) if ((await sigOwner(r.hash, s.sig).catch(() => undefined))?.toLowerCase() !== k) delete r.sigs[k]
}

/**
 * On-chain approvals count only as the Safe reports them, for this exact hash and its current owners: the approved-hash
 * entries execution needs are built from that read alone. A read that fails leaves nothing counted, and throws.
 */
async function readApprovals(r: Row) {
  r.sigs = {}
  if (!r.owners) throw new Error("the Safe's owners couldn't be read")
  const approved = await approvals(r.tx.chainId, r.tx.safe, r.hash, r.owners, r.approvedAt)
  r.sigs = Object.fromEntries(approved.map(o => [o.toLowerCase(), { owner: o, sig: approvedSig(o), posted: false }]))
}

/**
 * The Safe as it is right before a decision: its owners, threshold and nonce, and on-chain approvals where they count.
 * Without the service, a read that fails leaves nothing of the earlier one to act on.
 */
async function fresh(r: Row) {
  try {
    const st = await readSafe(r.tx.chainId, r.tx.safe)
    r.owners = st.owners; r.threshold = st.threshold; r.chainNonce = st.nonce; r.last = { owners: st.owners, threshold: st.threshold }
    if (r.mode === 'onchain') await readApprovals(r)
  } catch (e) {
    if (r.mode !== 'service') r.owners = r.threshold = r.chainNonce = undefined
    throw e
  }
}

/** Reads a row again, keeping what it says needs attention. */
function reload(r: Row) { r.svc = 'loading'; r.loaded = loadRow(r); update() }

/**
 * Follows an approval this browser sent until its receipt, once per transaction however many pages of its batch hold it:
 * each row holding it hears the end. Mined (or replaced by another transaction of the account's, whose receipt comes
 * instead), it's let go and the Safe read again, and only that read counts it. Not seen in time, or the RPC failing,
 * proves nothing: it stays held, so it isn't sent twice, and the row says so. Refresh looks again; if the wallet shows it
 * was dropped, Approve again lets it go.
 */
const receipts = new Map<Hex, Promise<{ status: 'success' | 'reverted'; blockNumber: bigint }>>()
function watchApproval(r: Row, owner: string, tx: Hex, justSent = false) {
  const c = client(r.tx.chainId)
  let wait = receipts.get(tx)
  if (!wait) {
    receipts.set(tx, (wait = c.waitForTransactionReceipt({ hash: tx, timeout: 600_000 })))
    wait.catch(() => {}).finally(() => receipts.delete(tx))
  }
  // Followed again (a reload, Refresh): an RPC that doesn't know the transaction at all may never see it mined, so the
  // row says so at once. Not right after sending, when an RPC may not have it yet.
  if (!justSent) c.getTransaction({ hash: tx }).catch(e => {
    if (/could not be found/i.test(msg(e)) && r.approving?.[owner] === tx) r.unconfirmed = { ...r.unconfirmed, [owner]: "the RPC doesn't know this transaction" }, update()
  })
  wait.then(rc => {
    if (r.approving?.[owner] !== tx) return // let go of meanwhile
    if (rc.status === 'success') r.approvedAt = rc.blockNumber > (r.approvedAt ?? 0n) ? rc.blockNumber : r.approvedAt
    else r.error = 'The approval transaction reverted: approve again'
    releaseApproval(r, owner, tx); reload(r)
  }, e => {
    if (r.approving?.[owner] !== tx) return
    r.unconfirmed = { ...r.unconfirmed, [owner]: /timed? ?out/i.test(msg(e)) ? 'not confirmed after 10 minutes' : msg(e) }; update()
  })
}
/** The account's approval on a row is gone for good (dropped or replaced, as its wallet shows): it may approve again. */
function letGo(r: Row) {
  const owner = S.account?.toLowerCase(), tx = owner && r.approving?.[owner]
  if (tx) releaseApproval(r, owner, tx)
  update()
}

// ---- signed links (link batches)

const base = () => location.href.split('#')[0]
/** Every signature here, verified or waiting for its owner check, as the signatures part of a link. */
const proofs = (rows: Row[]) => rows.flatMap((r, i) => Object.values(r.sigs).map(x => ({ i, owner: x.owner, sig: x.sig })))
/** The link for what's here: the batch exactly as it was opened, and every signature, the same in any browser. */
function signedUrl(): string {
  const all = proofs(S.rows)
  return `${base()}#${S.encoded}${all.length ? `.${encodeSigs(S.batch!, all)}` : ''}`
}
/**
 * Puts what's here in the address bar, in place of the link that was there (Back still leaves the page, and the page
 * stays where it is). Too long for it, the address bar keeps what it had, and the page says so.
 */
function syncUrl() {
  if (shown !== opened || S.mode !== 'batch' || !S.batch || signingOf(S.batch) !== 'link' || !S.urlReady) return
  const url = signedUrl()
  if (activeFile) filePages.set(activeFile, url.slice(url.indexOf('#') + 1))
  if (location.href !== url) {
    try { history.replaceState(history.state, '', url) } catch { /* This browser cannot update the address bar. */ }
  }
  S.bar = location.href === url ? 'ok' : 'behind'
  update()
}

/** Clipboard operations are explicit. Use the complete snapshot even when history.replaceState hit a browser limit. */
async function copyShare(raw: boolean) {
  const batch = S.batch
  if (!batch || !S.urlReady || S.merging) return
  const text = raw ? rawSignatureText(batch, proofs(S.rows)) : signedUrl()
  try {
    await navigator.clipboard.writeText(text)
    if (batch !== S.batch) return
    S.manualCopy = ''; sharedAs(raw ? 'signature' : 'link')
  } catch {
    if (batch === S.batch) { S.manualCopy = raw ? 'signature' : 'link'; update() }
  }
}
/** The button used answers for a moment: a check where its icon was. */
const unsentKey = () => `safesync:unsent:${S.id}`
function toSend(on: boolean) { if (S.toSend !== on) { S.toSend = on; store.set(unsentKey(), on) } }
/** A signature made here that nobody else has yet: its link hasn't been copied since, and there is still something to execute. */
const owed = () => S.toSend && S.mode === 'batch' && !!S.batch && signingOf(S.batch) === 'link' && S.rows.some(r => status(r).kind !== 'executed')
function sharedAs(what: 'link' | 'signature' | 'file') {
  S.shareCopied = what; toSend(false); update()
  clearTimeout(copyShareTimer)
  copyShareTimer = setTimeout(() => { S.shareCopied = ''; update() }, 1800)
}
let copyShareTimer: ReturnType<typeof setTimeout>
/** The same complete snapshot Copy link takes, as a file: for a link too long to paste. */
function saveSigned() {
  if (!S.batch || !S.urlReady || S.merging) return
  saveFile(signedUrl(), S.id); sharedAs('file')
}

/**
 * The one merge for a link batch: a link opened, links or a file added, signatures this browser kept, another tab's.
 * One at a time, into the rows it started from and dropped if another link opens meanwhile. A pending chain read
 * leaves that row’s proofs available to share while its owner check is pending. What's merged is kept
 * in this browser and put in the address bar; `say` makes the feedback below the paste field (none: nothing shown):
 * how many were added, said in green, and whatever else there is to say (nothing new, or what was wrong).
 */
let merging: Promise<unknown> = Promise.resolve()
function mergeInto(collect: (b: Batch, rows: Row[]) => Promise<{ lists: [number, Hex][][]; problems: string[] }>, say: (m: Merge, rows: Row[], problems: string[]) => { added: number; note: string } | undefined, current = () => true): Promise<boolean> {
  const b = S.batch, rows = S.rows, at = opened
  const here = () => at === opened && S.batch === b && S.rows === rows
  if (!b || signingOf(b) !== 'link') return Promise.resolve(false)
  S.merging++; update()
  const run = merging.then(async () => {
    if (!here()) return false
    const { lists, problems } = await collect(b, rows)
    if (!here()) return false
    const held: Held[] = rows.map(r => new Map(Object.entries(r.sigs).map(([k, x]) => [k, { owner: x.owner, sig: x.sig }])))
    const total: Merge = { added: [], duplicate: 0, notOwner: 0, invalid: 0, pending: 0 }
    for (const sigs of lists) {
      const m = await mergeSigs(rows.map(r => r.hash), rows.map(r => r.owners), held, sigs)
      total.added.push(...m.added); total.duplicate += m.duplicate; total.notOwner += m.notOwner; total.invalid += m.invalid; total.pending += m.pending
    }
    if (!here()) return false
    // A Safe may finish reading while signatures are being recovered. Its latest known owners decide what stays.
    rows.forEach((r, i) => { if (r.owners) keepOwners(r.owners, held[i]) })
    const verifiedOrPending = total.added.filter(a => held[a.i].has(a.owner.toLowerCase()))
    total.notOwner += total.added.length - verifiedOrPending.length
    total.added = verifiedOrPending
    const size = rows.reduce((n, r, i) => {
      const owners = new Set([...Object.keys(r.sigs), ...held[i].keys()])
      if (r.linkSigner) owners.add(r.linkSigner)
      return n + owners.size
    }, 0)
    if (size > MAX_SIGS) {
      if (current()) { S.mergeError = true; S.mergeAdded = 0; S.mergeNote = `Limit of ${MAX_SIGS} signatures per batch. Your existing signatures are still here.` }
      return false
    }
    // Added to what the rows hold now, never in place of it: a signature made meanwhile stays.
    rows.forEach((r, i) => {
      let changed = false
      for (const [k, x] of held[i]) if (!r.sigs[k] || x.sig < r.sigs[k].sig) { r.sigs[k] = { ...x, posted: false }; changed = true }
      if (changed) saveSigs(r)
    })
    syncUrl()
    const said = say(total, rows, problems)
    const accepted = !problems.length && !total.notOwner && !total.invalid
    if (said !== undefined && current()) { S.mergeAdded = said.added; S.mergeNote = said.note; S.mergeError = !accepted }
    return accepted
  }).finally(() => { S.merging--; update() })
  merging = run.catch(() => {})
  return run
}
/** Signed links, bundles or a batch file's contents: for this very batch only, each checked. */
const addSigned = (items: SignedItem[], say = true, current = () => true) => mergeInto(async (b, rows) => {
  const lists: [number, Hex][][] = [], problems = new Set<string>()
  for (const item of items) { try { lists.push(await signaturesFor(b, item, rows.map(r => r.owners))) } catch (e) { problems.add(msg(e)) } }
  return { lists, problems: [...problems] }
}, (m, _rows, problems) => {
  const notes = [...problems]
  if (m.invalid) notes.push('Invalid signature')
  // A bare signature says nothing of what it signs: one made for another transaction (a replacement at the same nonce,
  // say) recovers to an address that owns nothing here, exactly as a stranger's does.
  if (m.notOwner) notes.push("Not a current owner's signature for this batch. Check which batch it's for")
  const added = say ? m.added.length : 0
  if (say && !added && !notes.length) notes.push(m.duplicate ? 'Already included' : 'No new signatures')
  return added || notes.length ? { added, note: notes.join(' · ') } : undefined
}, current)
/** Start the merge as soon as a stored proof is seen, so Copy link waits for it too. */
function addKept() {
  if (S.mode !== 'batch' || S.batch?.signing !== 'link') return
  const sigs = keptSigs(S.rows)
  if (sigs.length) return mergeInto(async () => ({ lists: [sigs], problems: [] }), () => undefined)
}
window.addEventListener('storage', ({ key }) => {
  if (key && S.rows.some(r => key.startsWith(proofKey(r.hash, '')) || key === oldProofKey(r.hash))) addKept()
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  addKept()
  // No service tells a link batch what changed while its tab was away (an execution, a new owner): coming back reads its
  // Safes again. Each Safe's row reads it again on demand, and signing or executing always reads first.
  const away = S.mode === 'batch' && !!S.batch && signingOf(S.batch) === 'link' && !S.settingsOpen && !(S.signing || S.executing || S.waiting)
  if (away && Date.now() - lastRead > 60_000) refresh()
})
let lastRead = 0

let pasteId = 0
async function pasteSigned() {
  const text = S.pasted.trim(), batch = S.batch
  if (!text) return
  const id = ++pasteId, current = () => batch === S.batch && id === pasteId
  try {
    const items = findSigned(text)
    if (!items.length) throw new Error('Paste a Safe Sync link or a raw signature.')
    // Untagged signatures need current owners. Leave the merge queue free for peers' signed links while RPCs respond.
    if (items.some(item => item.raw?.some(r => !r.hash))) {
      const reads = S.rows.filter(r => r.svc === 'loading' && !r.owners).map(r => r.loaded)
      if (reads.length) {
        S.mergeError = false; S.mergeAdded = 0; S.mergeNote = 'Checking Safe owners…'; update()
        await Promise.allSettled(reads)
        if (batch !== S.batch || S.mode !== 'batch') return
      }
    }
    const accepted = await addSigned(items, true, current)
    if (accepted && current() && S.pasted.trim() === text) { S.pasted = ''; S.adding = false }
  } catch (e) { if (current()) { S.mergeNote = msg(e); S.mergeError = true; S.mergeAdded = 0 } }
  update()
}
/** Opens the field for signatures someone sent, or closes it and forgets what was in it. */
function addSignatures() {
  S.adding = !(S.adding || !!S.pasted.trim())
  if (!S.adding) { pasteId++; S.pasted = ''; S.mergeNote = ''; S.mergeError = false; S.mergeAdded = 0 }
  update()
  if (S.adding) setTimeout(() => document.querySelector<HTMLTextAreaElement>('.signature-input textarea')?.focus())
}
function signatureInput(e: InputEvent) {
  pasteId++
  S.pasted = (e.target as HTMLTextAreaElement).value
  S.mergeNote = ''; S.mergeAdded = 0
  // Some phone keyboards insert their clipboard as one text replacement.
  const bulkText = (e.inputType === 'insertText' || e.inputType === 'insertReplacementText') && (e.data?.length ?? 0) >= 100
  if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop' || bulkText) void pasteSigned()
  else update()
}
/** A paste is a complete submission. Typing and assistive input can also submit with Enter or the arrow. */
function receivePaste(e: ClipboardEvent) {
  const text = e.clipboardData?.getData('text/plain')
  if (!text) return
  e.preventDefault()
  S.pasted = text
  void pasteSigned()
}
/**
 * A batch file's text, dropped on the page: its batch opens. When that's the link batch already on screen, its signatures
 * are added instead, as if its link were pasted.
 */
async function openText(text: string) {
  const { batch, sigs } = readFile(text), here = S.mode === 'batch' && !S.settingsOpen ? S.batch : null
  if (here && signingOf(here) === 'link' && (batch === S.encoded || await decodeBatch(batch).then(b => batchKey(b) === batchKey(here), () => false))) {
    if (S.batch === here) await addSigned([sigs === undefined ? { batch } : { batch, sigs }])
    return
  }
  if (S.signing || S.executing || S.waiting) throw new Error('Finish or pause this batch before opening another')
  if (S.settingsOpen) settingsClosed()
  await openBatch(sigs ? `${batch}.${sigs}` : batch, 'file')
}
/** Where a file that didn't open says why: on the batch shown, or among Build's errors. */
function fileProblem(e: unknown) {
  if (S.mode === 'batch' && S.batch) S.notice = msg(e); else S.errors = [msg(e)]
  update()
}
// A batch file dropped anywhere on the page opens. Only files: dragged text and links stay the browser's own.
const dragsFile = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files')
let dragDepth = 0
function dragging(on: boolean) {
  if (!on) dragDepth = 0
  if (S.dropping !== on) { S.dropping = on; update() }
}
window.addEventListener('dragenter', e => { if (dragsFile(e)) { e.preventDefault(); dragDepth++; dragging(true) } })
window.addEventListener('dragover', e => { if (dragsFile(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy' } })
window.addEventListener('dragleave', e => { if (dragsFile(e) && --dragDepth <= 0) dragging(false) })
window.addEventListener('drop', e => {
  if (!dragsFile(e)) return
  e.preventDefault(); dragging(false)
  const f = e.dataTransfer!.files[0]
  if (!f) return
  if (f.size > MAX_FILE) return fileProblem('That file is too large to be a Safe Sync batch')
  f.text().then(openText).catch(fileProblem)
})
function post(r: Row, s: Sig) {
  if (r.mode !== 'service') return
  s.uploading = true
  r.posting = (r.posting ?? Promise.resolve()).then(async () => {
    if (s.posted) return void (s.uploading = false)
    try {
      await svc.submit(r.tx, r.hash, s.owner, s.sig, r.proposed)
      // It counts as uploaded once the service lists it, not just because the upload was accepted.
      await readService(r)
      if (r.svc !== 'ok') s.posted = true // accepted, though it couldn't be read back just now
      r.uploadError = s.posted ? undefined : "Signed, but the Safe service doesn't list it. It's saved in this browser: Retry upload."
    } catch (e) { r.uploadError = `Signed but not uploaded: ${msg(e)}. It's saved in this browser and uploads again on your next visit, or with Retry upload.` }
    s.uploading = false; update()
  })
}

/**
 * A proposer's signature only creates the proposal, so it isn't kept: a failed proposal is simply proposed again.
 * It counts once the service lists it as proposed by this proposer.
 */
function postProposal(r: Row, from: Address, sig: Hex) {
  if (r.mode !== 'service') return
  r.proposing = true
  r.posting = (r.posting ?? Promise.resolve()).then(async () => {
    try {
      await svc.propose(r.tx, r.hash, from, sig)
      await readService(r)
      if (r.svc !== 'ok') r.proposer = from // accepted, though it couldn't be read back just now
      r.uploadError = r.proposer?.toLowerCase() === from.toLowerCase() ? undefined : "Proposed, but the Safe service doesn't list it. Propose again to retry."
    } catch (e) { r.uploadError = `Not proposed: ${msg(e)}. Propose again to retry.` }
    r.proposing = false; update()
  })
}

// Proposers are the delegates an owner named in Safe{Wallet}: they propose signed, and their signature never counts.
// Anyone else only views the link. Looked up once per account and chain, only where the account might propose.
const needsDelegations = (r: Row, a: Address) => r.svc === 'ok' && (!r.proposed || r.trusted === false) && !isOwner(r, a) && needsWork(r)
function lookupDelegations(chainId: number, account: Address): DelegationLookup {
  const key = `${account}:${chainId}`
  if (S.delegations[key]) return S.delegations[key]
  const lookup: DelegationLookup = {
    promise: svc.delegations(chainId, account).then(data => { lookup.data = data }, e => {
      lookup.data = []; S.notice = `Couldn't check whether you're a proposer on ${chainName(chainId)}: ${msg(e)}`
    }).finally(update),
  }
  S.delegations[key] = lookup
  return lookup
}
function findDelegations() {
  const a = S.account
  if (!a) return
  for (const r of S.rows) if (needsDelegations(r, a)) lookupDelegations(r.tx.chainId, a)
}
// As the service decides: for this Safe or all of the delegator's, named by a current owner, not expired.
const isDelegate = (r: Row, a: Address) => !!S.delegations[`${a}:${r.tx.chainId}`]?.data?.some(d =>
  (!d.safe || d.safe.toLowerCase() === r.tx.safe.toLowerCase()) && isOwner(r, d.delegator) && (!d.expiryDate || Date.parse(d.expiryDate) > Date.now()))

const isOwner = (r: Row, a?: Address | null) => !!a && !!r.owners?.some(o => o.toLowerCase() === a.toLowerCase())
const validSigs = (r: Row) => Object.values(r.sigs).filter(s => isOwner(r, s.owner))
function status(r: Row): { kind: Kind; text: string; detail?: string } {
  if (r.fatal) return { kind: 'blocked', text: 'hash mismatch', detail: r.fatal }
  if (r.chainNonce === undefined) {
    const held = Object.keys(r.sigs).length, last = r.last ? ` Last read: ${r.last.owners.filter(o => r.sigs[o.toLowerCase()]).length} of ${r.last.threshold}, not counted now.` : ''
    if (!r.error && !(r.mode === 'link' && held)) return { kind: 'loading', text: 'loading…' }
    return r.mode === 'link' && held
      ? { kind: 'unknown', text: 'owner check pending', detail: `${plural(held, 'signature')} here wait for this Safe's owners to be read: they travel in the link, but don't count until then. ↻ reads it again.${last}` }
      : { kind: 'unknown', text: "couldn't read the chain", detail: `${r.error}.${last}` }
  }
  if (r.chainNonce > r.tx.nonce) {
    const ran = r.executedAs?.hash.toLowerCase() === r.hash.toLowerCase() // the Safe's events say this transaction used the nonce
    if (r.svcExecuted || r.execOk || (ran && r.executedAs!.ok)) return { kind: 'executed', text: 'executed' }
    if (r.svc === 'loading' || r.execHash || r.checkingExec) return { kind: 'loading', text: 'checking…' }
    if (ran) return { kind: 'blocked', text: `executed and failed: nonce ${r.tx.nonce} is used`, detail: 'The Safe ran this transaction and reported ExecutionFailure: none of it took effect, and its nonce is spent' }
    if (r.executedAs || r.others.some(o => o.isExecuted)) return { kind: 'blocked', text: `nonce ${r.tx.nonce} was used by another transaction` }
    return { kind: 'unknown', text: `Nonce ${r.tx.nonce} used`, detail: "Couldn't verify which transaction used this nonce." }
  }
  if (r.execHash) return { kind: 'waiting', text: 'executing…' }
  const n = validSigs(r).length, t = r.threshold!
  if (n >= t) return r.chainNonce === r.tx.nonce ? { kind: 'ready', text: 'ready to execute' } : { kind: 'waiting', text: `signed; nonce ${r.chainNonce} must execute first` }
  // Short in the row's badge ("2/5", sigCount); the tooltip spells it out.
  const detail = r.proposed && r.trusted === false ? 'Proposed unsigned: Safe{Wallet} lists it once an owner signs' : `${n === 0 && r.proposed ? 'Proposed, ' : ''}${n} of ${t} ${r.mode === 'onchain' ? 'approvals on-chain' : 'signatures'}`
  return { kind: 'collecting', text: `${n}/${t}`, detail }
}
const needsWork = (r: Row) => ['collecting', 'ready', 'waiting'].includes(status(r).kind)
const loadingRow = (r: Row) => status(r).kind === 'loading' || r.svc === 'loading'
const mine = (r: Row) => !!S.account && !!r.sigs[S.account.toLowerCase()]
/** An on-chain approval the account sent from here that the chain hasn't confirmed yet: not sent again meanwhile. */
const approving = (r: Row) => !!S.account && !!r.approving?.[S.account.toLowerCase()]
const canSign = (r: Row) => isOwner(r, S.account) && !mine(r) && !approving(r) && status(r).kind === 'collecting'
/** A proposer, on a transaction nobody has proposed yet (or only unsigned: a proposer's signed proposal makes it trusted). */
const canPropose = (r: Row) => !!S.account && r.svc === 'ok' && !r.proposing && !isOwner(r, S.account) && isDelegate(r, S.account)
  && (!r.proposed || r.trusted === false) && status(r).kind === 'collecting'
const proposedByMe = (r: Row) => !!S.account && !isOwner(r, S.account) && (!!r.proposing || r.proposer?.toLowerCase() === S.account.toLowerCase())

// ---------------------------------------------------------------- wallet

window.addEventListener('eip6963:announceProvider', (e: any) => {
  const w: Wallet = e.detail
  if (S.wallets.some(x => x.info.rdns === w.info.rdns)) return
  S.wallets.push(w)
  // The wallet used last time reconnects quietly, if it still shares an account without asking.
  if (!S.account && w.info.rdns === store.get('safesync:wallet', '')) w.provider.request({ method: 'eth_accounts' }).then((a: string[]) => { if (a?.[0] && !S.account) use(w.provider, a[0]) }, () => {})
  update()
})
window.dispatchEvent(new Event('eip6963:requestProvider'))

let unlisten = () => {}
/** Starts using a wallet's account, and follows the account the wallet switches to. */
function use(provider: any, account: string) {
  unlisten()
  const changed = (a: string[]) => {
    S.account = a[0] ? getAddress(a[0]) : null
    if (S.signing || S.executing) stop('Wallet account changed, so I stopped.')
    findDelegations(); update()
  }
  provider.on?.('accountsChanged', changed)
  unlisten = () => provider.removeListener?.('accountsChanged', changed)
  // Wallets may return lowercase addresses; the Safe service rejects anything not checksummed.
  S.provider = provider; S.account = getAddress(account)
  findDelegations(); update()
}

/** Connects the only wallet there is; with several (or none), opens the menu to pick from, under the button clicked. */
async function connect(w?: Wallet, at: MenuAt = 'header') {
  const wallet = w ?? (S.wallets.length === 1 ? S.wallets[0] : undefined)
  const provider = wallet?.provider ?? (S.wallets.length ? undefined : (window as any).ethereum)
  if (!provider) return void ((S.walletMenu = S.walletMenu === at ? false : at), update())
  S.walletMenu = false
  try {
    const [account] = await provider.request({ method: 'eth_requestAccounts' })
    use(provider, account)
    store.set('safesync:wallet', wallet?.info.rdns ?? '')
  } catch (e) { S.notice = msg(e); update() }
}

function disconnect() {
  const provider = S.provider
  stop(); unlisten(); unlisten = () => {}
  S.account = S.provider = null; S.delegations = {}; S.delegateSigs = {}; S.walletMenu = false
  store.set('safesync:wallet', '')
  // Wallets that support it forget this site as well, so the next Connect asks again.
  provider?.request?.({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => {})
  update()
}

// A wallet menu closes on a click elsewhere, or Escape.
document.addEventListener('click', e => { if (S.walletMenu && !(e.target as Element).closest?.('.wallet')) S.walletMenu = false, update() })
document.addEventListener('keydown', e => { if (e.key === 'Escape' && S.walletMenu) S.walletMenu = false, update() })

/** Switches the wallet to chain `id` (adding it if the wallet lacks it), checking `ok` before each request. */
async function ensureChain(id: number, ok: () => boolean = () => true) {
  const p = S.provider, req = (method: string, params?: unknown[]) => { if (!ok()) throw new Stopped(); return p.request({ method, params }) }
  if (Number(await req('eth_chainId')) === id) return
  try {
    await req('wallet_switchEthereumChain', [{ chainId: toHex(id) }])
  } catch (e: any) {
    if (e instanceof Stopped || (e?.code !== 4902 && !/unrecogni[sz]ed|not added|unknown chain|not supported/i.test(msg(e)))) throw e
    const c = chainOf(id)!
    await req('wallet_addEthereumChain', [{ chainId: toHex(id), chainName: c.name, nativeCurrency: { name: c.symbol, symbol: c.symbol, decimals: 18 }, rpcUrls: c.rpcs, blockExplorerUrls: c.explorer ? [c.explorer] : undefined }])
    if (Number(await req('eth_chainId')) !== id) await req('wallet_switchEthereumChain', [{ chainId: toHex(id) }])
  }
}
/** Right before sending: the wallet is on the row's chain (a wallet can switch by itself, or refuse quietly). */
async function onChain(id: number, ok: () => boolean) {
  if (!ok()) throw new Stopped()
  if (Number(await S.provider.request({ method: 'eth_chainId' })) !== id) throw new Error(`The wallet isn't on ${chainName(id)}`)
}

const rejected = (e: any) => e?.code === 4001 || e?.cause?.code === 4001 || /reject|denied|cancel/i.test(msg(e))

// Each run gets an id; Pause bumps it, so an older run that wakes up after a pending request stops.
let session = 0
function stop(notice = '') { session++; S.signing = S.executing = false; S.execQueue = []; S.notice = notice; update() }
/** A run that stopped between its checks and the wallet: nothing more is asked. */
class Stopped extends Error { constructor() { super('Stopped') } }
/**
 * Starts a wallet run. `running` holds while it may go on: not paused or replaced by another run, the same account and
 * wallet, the same link open. It is checked after every wait and right before each wallet request.
 */
function startRun() {
  const my = ++session, account = S.account!, provider = S.provider, b = S.batch, at = opened
  return { my, account, running: () => my === session && S.account === account && S.provider === provider && S.batch === b && at === opened }
}
/**
 * One wallet request at a time, made only if `ok` still holds; while it is pending the start buttons stay disabled, even
 * after Pause.
 */
async function ask<T>(f: () => Promise<T>, ok: () => boolean = () => true): Promise<T> {
  if (!ok()) throw new Stopped()
  S.waiting = true; update()
  try { return await f() } finally { S.waiting = false; update() }
}

async function signAll() {
  const { my, account, running } = startRun(), stopped = () => !running()
  S.signing = true; S.notice = ''; S.mergeNote = ''; S.mergeError = false; S.mergeAdded = 0; update() // what the last paste said is about the last paste
  // An owner signs; a proposer signs only to propose what nobody has proposed yet.
  const todo = (r: Row) => canSign(r) || canPropose(r)
  for (const r of S.rows) {
    if (stopped()) break
    if (loadingRow(r)) { S.current = r; r.phase = 'waiting for this Safe to load'; update() }
    await r.loaded
    if (stopped()) break
    if (needsDelegations(r, account)) {
      S.current = r; r.phase = 'checking proposer access'; update()
      await lookupDelegations(r.tx.chainId, account).promise
    }
    r.phase = undefined
    if (stopped()) break
    if (!todo(r)) continue
    S.current = r
    try {
      // Fresh reads right before involving the wallet: skip anything executed, completed or proposed meanwhile.
      r.phase = 'checking'; update()
      if (r.mode === 'service') {
        const nonce = Number(await client(r.tx.chainId).readContract({ address: r.tx.safe, abi: SAFE_ABI, functionName: 'nonce' }))
        if (nonce > r.tx.nonce) { r.chainNonce = nonce; continue }
        if (r.svc !== 'none' && Date.now() - r.readAt > 30_000) await readService(r)
      } else await fresh(r) // no service to say what changed: the owners and threshold as well as the nonce
      if (stopped() || !todo(r)) continue
      r.phase = 'switching network'; update()
      await ask(() => ensureChain(r.tx.chainId, running), running)
      if (r.mode === 'link') {
        if (!running()) break
        if (r.sigs[account.toLowerCase()]) continue
        if (proofs(S.rows).length >= MAX_SIGS) throw new Error(`This batch already holds its limit of ${MAX_SIGS} signatures`)
        r.linkSigner = account.toLowerCase()
      }
      r.phase = 'confirm in your wallet'; update()
      const sig = normalizeSig(await ask(() => S.provider.request({ method: 'eth_signTypedData_v4', params: [account, walletTypedData(r.tx)] }), running))
      if ((await sigOwner(r.hash, sig))?.toLowerCase() !== account.toLowerCase()) throw new Error('The wallet returned a signature for a different account or message')
      r.error = undefined
      if (r.mode === 'service' && !isOwner(r, account)) { postProposal(r, account, sig); continue }
      if (r.mode === 'link' && r.owners && !isOwner(r, account)) { r.error = 'This account is no longer an owner'; continue }
      // Kept even if Pause was pressed while the wallet was open: it is a valid signature.
      const previous = r.sigs[account.toLowerCase()]
      if (r.mode === 'link' && previous && previous.sig <= sig.toLowerCase()) continue
      const s = (r.sigs[account.toLowerCase()] = { owner: account, sig: (r.mode === 'link' ? sig.toLowerCase() : sig) as Hex, posted: false })
      saveSigs(r)
      if (r.mode === 'link') { toSend(true); syncUrl() }
      if (r.mode === 'service' && svc.serviceUrl(r.tx.chainId)) post(r, s)
    } catch (e) {
      if (e instanceof Stopped) break
      if (rejected(e)) stop('Paused: the request was rejected in your wallet.')
      else r.error = msg(e)
    } finally { r.linkSigner = undefined; r.phase = undefined; update() }
  }
  done(my)
}

/**
 * On-chain approvals: one approveHash transaction per Safe, each on its own network. The Safe is read again before
 * switching networks and again right before the wallet, so nothing approved, executed or no longer owned is sent, and
 * an approval already on its way isn't sent twice. A row that fails, or is rejected, says so and stays to do.
 */
async function approveAll() {
  const { my, account, running } = startRun(), stopped = () => !running(), owner = account.toLowerCase()
  S.signing = true; S.notice = ''; update()
  for (const r of S.rows) {
    if (stopped()) break
    if (loadingRow(r)) { S.current = r; r.phase = 'waiting for this Safe to load'; update() }
    await r.loaded
    r.phase = undefined
    if (stopped()) break
    if (!canSign(r)) continue
    S.current = r; r.error = undefined
    try {
      r.phase = 'checking'; update()
      await fresh(r)
      if (stopped() || !canSign(r)) continue
      r.phase = 'switching network'; update()
      await ask(() => ensureChain(r.tx.chainId, running), running)
      r.phase = 'checking'; update()
      await fresh(r)
      if (stopped() || !canSign(r)) continue
      const c = client(r.tx.chainId), data = approveData(r.hash)
      const [gas, price] = await Promise.all([c.estimateGas({ account, to: r.tx.safe, data }), c.getGasPrice()])
      r.approveCost = gas * price
      // Sent meanwhile from another page of this batch: followed here instead of sent twice.
      const sent = sentApprovals(r.hash)[owner]
      if (sent) { r.approving = { ...r.approving, [owner]: sent }; watchApproval(r, owner, sent); continue }
      await onChain(r.tx.chainId, running)
      r.phase = 'confirm in your wallet'; update()
      const tx: Hex = await ask(() => S.provider.request({ method: 'eth_sendTransaction', params: [{ from: account, to: r.tx.safe, data, gas: toHex((gas * 13n) / 10n) }] }), running)
      // Sent is sent, even if the run stopped while the wallet was open: it's held on its own row and followed there.
      holdApproval(r, owner, tx); watchApproval(r, owner, tx, true)
    } catch (e) {
      if (e instanceof Stopped) break
      if (rejected(e)) { r.error = 'Rejected in your wallet'; stop('Paused: the request was rejected in your wallet.') }
      else r.error = /insufficient funds/i.test(msg(e)) ? `Not enough ${chainOf(r.tx.chainId)?.symbol ?? 'ETH'} to pay for the approval` : msg(e)
    } finally { r.phase = undefined; update() }
  }
  done(my)
}

/** A run that ends (or was paused) clears its marker, unless a newer run has taken over. */
function done(my: number) {
  if (my === session) S.signing = S.executing = false
  if (!S.signing && !S.executing) S.current = null
  update()
}

/** What executing costs, against the wallet's balance: the estimate with a margin, at the chain's gas price. */
async function gasCheck(r: Row, account: Address): Promise<Gas> {
  const c = client(r.tx.chainId), data = execData(r.tx, validSigs(r), r.threshold!)
  const [gas, price, have] = await Promise.all([
    c.estimateGas({ account, to: r.tx.safe, data }).catch(e => { if (/insufficient funds/i.test(msg(e))) return null; throw e }),
    c.getGasPrice(), c.getBalance({ address: account })])
  if (gas === null) return { low: true, have }
  const need = ((gas * 13n) / 10n) * price
  return { low: have < need, gas, need, have }
}
/** The connected wallet's gas for a ready Safe, checked once when it's shown (Refresh checks again). */
function gasFor(r: Row): Gas {
  const account = S.account!, key = `${account}:${r.hash}`.toLowerCase()
  if (!S.gas[key]) {
    S.gas[key] = { checking: true }
    gasCheck(r, account).then(g => { S.gas[key] = g }, () => { S.gas[key] = {} }).finally(update)
  }
  return S.gas[key]
}
/**
 * A link batch's signed execution isn't estimated until someone asks to execute it: an estimate sends the whole signed
 * transaction to the RPC. Its gas is checked then, as every execution's is.
 */
const gasNow = (r: Row) => r.mode !== 'link'
/** The wallet's gas for a row: checked now, or for a link batch only what its last execution attempt found. */
const gasOf = (r: Row): Gas => (gasNow(r) ? gasFor(r) : S.gas[`${S.account}:${r.hash}`.toLowerCase()] ?? {})
/** Ready, and the wallet has the gas: what Queue all executions takes. */
const executable = (r: Row) => status(r).kind === 'ready' && !!S.account && !gasOf(r).checking && !gasOf(r).low
/**
 * A link batch whose Safes are read and all have every signature they need: executing is what's left, until each is
 * executed (and after, when it was here).
 */
function fullySigned() {
  if (!S.batch || signingOf(S.batch) !== 'link' || !S.rows.length) return false
  const kinds = S.rows.map(r => status(r).kind)
  return kinds.every(k => k === 'ready' || k === 'waiting' || k === 'executed') && (kinds.some(k => k !== 'executed') || S.rows.some(r => r.execOk))
}

/** Executions wait their turn: the wallet gets one at a time, each on its own network. */
function queueExecutions(rows: Row[]) {
  for (const r of rows) if (r !== S.current && !S.execQueue.includes(r)) S.execQueue.push(r)
  S.notice = ''
  if (!S.executing) runExecutions()
  update()
}
async function runExecutions() {
  const { my, account, running } = startRun(), stopped = () => !running()
  S.executing = true; update()
  while (S.execQueue.length && !stopped()) {
    const r = S.execQueue.shift()!
    if (status(r).kind !== 'ready') continue
    S.current = r
    try {
      // Only what the chain says now enables execution: the owners, threshold and nonce, and on-chain approvals.
      r.phase = 'checking'; update()
      await fresh(r)
      if (status(r).kind !== 'ready') continue
      const c = client(r.tx.chainId), data = execData(r.tx, validSigs(r), r.threshold!)
      r.phase = 'simulating'; update()
      try { await c.call({ account, to: r.tx.safe, data }) } catch (e) {
        const d = revertData(e); throw new Error(`Execution would fail: ${d ? revertReason(d) : msg(e)}`)
      }
      // Checked again: an earlier execution on this chain may have spent the gas. Short, it stays out (its row says so).
      const g = (S.gas[`${account}:${r.hash}`.toLowerCase()] = await gasCheck(r, account))
      if (g.low) continue
      r.phase = 'switching network'; update()
      await ask(() => ensureChain(r.tx.chainId, running), running)
      r.phase = 'confirm in your wallet'; update()
      await onChain(r.tx.chainId, running)
      r.execHash = await ask(() => S.provider.request({ method: 'eth_sendTransaction', params: [{ from: account, to: r.tx.safe, data, gas: toHex((g.gas! * 13n) / 10n) }] }), running)
      // Only the Safe's own ExecutionSuccess for this hash counts as executed; a broadcast hash or a receipt alone doesn't.
      c.waitForTransactionReceipt({ hash: r.execHash! }).then(rc => {
        const outcome = executionOutcome(rc, r.tx.safe, r.hash)
        if (outcome === 'success') r.execOk = true, r.chainNonce = r.tx.nonce + 1
        else {
          r.error = outcome === 'failure' ? 'Execution reverted' : "The transaction went through, but the Safe didn't report executing this one"
          r.execHash = undefined; reload(r)
        }
        update()
      }, e => { r.error = msg(e); r.execHash = undefined; update() })
    } catch (e) {
      if (e instanceof Stopped) break
      if (rejected(e)) stop('Paused: the request was rejected in your wallet.')
      else r.error = msg(e)
    } finally { r.phase = undefined; update() }
  }
  done(my)
}

// Signatures the Safe service doesn't hold (no service on the chain, or upload failed) can be shared as a bundle.
const unshared = (r: Row) => (r.svc === 'loading' || !needsWork(r) ? [] : Object.values(r.sigs).filter(s => r.svc !== 'ok' || !s.posted))
const exportSigs = () => `safesync-sigs:${btoa(JSON.stringify(S.rows.flatMap(r => unshared(r).map(s => [r.hash, s.sig]))))}`

async function importSigs() {
  let added = 0
  try {
    for (const m of S.pasted.matchAll(/safesync-sigs:([A-Za-z0-9+/=]+)/g)) {
      for (const [hash, sig] of JSON.parse(atob(m[1])) as [Hex, Hex][]) {
        const r = S.rows.find(r => r.hash === hash)
        const owner = r && (await sigOwner(hash, sig).catch(() => undefined))
        if (!r || !owner || !isOwner(r, owner) || r.sigs[owner.toLowerCase()]) continue
        const s = (r.sigs[owner.toLowerCase()] = { owner, sig, posted: false })
        saveSigs(r); added++
        if (r.svc === 'ok' && needsWork(r)) post(r, s)
      }
    }
    S.notice = `Added ${plural(added, 'signature')}.`; S.pasted = ''
  } catch (e) { S.notice = `Could not read signatures: ${msg(e)}` }
  update()
}

/** Reads one Safe again: its chain state and (an ordinary link's) one Safe service request, instead of one per Safe in the link. */
function refreshRow(r: Row) {
  for (const k of Object.keys(S.gas)) if (k.endsWith(r.hash.toLowerCase())) delete S.gas[k]
  r.error = r.uploadError = r.unconfirmed = undefined; r.svc = 'loading'; r.loaded = loadRow(r); update()
}
function refresh() {
  S.delegations = {}; lastRead = Date.now()
  S.rows.forEach(refreshRow)
}

function edit() {
  if (!S.batch) return
  opened++; stop()
  S.d = draftOf(S.batch)
  history.pushState({ stage: 2 }, '', location.pathname + location.search)
  S.mode = 'compose'; S.stage = 2; S.found = []; S.lines = ''; S.sourceNote = ''; edited()
  lookupAll().then(resume)
  restoreSource()
}

// ---------------------------------------------------------------- view helpers

function copy(text: string, done = 'Copied.') {
  Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(
    () => { S.notice = done; update(); setTimeout(() => { if (S.notice === 'Copied.') S.notice = '', update() }, 1500) },
    () => { S.notice = "Couldn't copy: clipboard access was blocked"; update() },
  )
}
/**
 * A copy button that answers with a check (or turns red) for a moment. The feedback lives on the button itself, so only
 * the one clicked answers, wherever else the same address shows.
 */
const copyClick = (text: string, tip: string) => (e: Event) => {
  e.stopPropagation() // rows open and close on click
  const b = e.currentTarget as HTMLElement
  const answer = (ok: boolean) => {
    b.classList.remove('ok', 'failed'); void b.offsetWidth // restart the check's animation on a second click
    b.classList.add(ok ? 'ok' : 'failed'); b.dataset.tip = ok ? 'Copied' : "Couldn't copy"; showTip(b)
    clearTimeout(Number(b.dataset.timer))
    b.dataset.timer = String(setTimeout(() => { b.classList.remove('ok', 'failed'); b.dataset.tip = tip; if (tipFor === b) showTip(b) }, 1500))
  }
  navigator.clipboard.writeText(text).then(() => answer(true), () => answer(false))
}
function copyButton(text: string, label = 'Copy address') {
  const click = copyClick(text, label)
  return html`<button class="ghost copy" aria-label=${label} data-tip=${label} @click=${click}>
    <svg class="copy-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>
    <svg class="check-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>
  </button>`
}
/** A long value in full, with a copy button after it. */
const copyable = (v: string, label: string) => html`<span><span class="mono wrap">${v}</span>${copyButton(v, label)}</span>`
/** A row's open/close toggle: a chevron that turns down when open. The click doesn't also reach the row's own toggle. */
const disclose = (open: boolean, label: string, toggle: () => void) => html`<button class="ghost disclose" aria-expanded=${open} aria-label=${label} @click=${(e: Event) => { e.stopPropagation(); toggle() }}>
  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5l4.5 4.5L6 12.5"/></svg>
</button>`
/** An address: short, the full one in its tooltip, with a copy button and its label (an ENS name) if it has one. */
const addr = (a: string, labels: Record<string, string> = S.batch?.labels ?? {}, cls = 'mono') =>
  html`<span class="addr"><span class=${cls} data-tip=${a}>${short(a)}</span>${copyButton(a)}</span>${labels[a.toLowerCase()] ? html` <span class="label">(${labels[a.toLowerCase()]})</span>` : nothing}`
/** An address in a line of calldata: short, in full in its tooltip, copied by clicking it. No icon after each one. */
const tapAddr = (a: string, labels: Record<string, string>) =>
  html`<button class="tap" aria-label=${`Copy ${a}`} data-tip=${a} @click=${copyClick(a, a)}>${short(a)}</button>${labels[a.toLowerCase()] ? html` <span class="label">(${labels[a.toLowerCase()]})</span>` : nothing}`
/** A stopped clock: the chain has made no block for hours. */
const stoppedIcon = html`<svg class="stopped" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>`
/** A chain's round logo, when it's one the app knows. */
const logo = (id: number) => (LOGO[id] ? html`<img class="logo" src=${LOGO[id]} alt="">` : nothing)
const chainChip = (id: number) => html`<span class="chip" data-tip=${chainName(id)}>${logo(id)}${chainOf(id)?.short ?? id}</span>`
/** A Safe in Safe{Wallet}, or (no service on the chain, or a batch that keeps off it: `app` false) in the explorer. */
const safeLink = (tx: { chainId: number; safe: string }, hash?: string, app = true) => {
  const c = chainOf(tx.chainId), s = app ? c?.service : undefined
  if (s) return `${s.app}/${hash ? `transactions/tx?safe=${s.prefix}:${tx.safe}&id=multisig_${tx.safe}_${hash}` : `transactions/queue?safe=${s.prefix}:${tx.safe}`}`
  return c?.explorer ? `${c.explorer}/address/${tx.safe}` : undefined
}
/** A Safe's address in a list: opens its Safe{Wallet} transaction queue (or the explorer), with a copy button. */
function safeAddr(chainId: number, safe: string, labels: Record<string, string>, app = true) {
  const link = safeLink({ chainId, safe }, undefined, app)
  return html`<span class="addr">
    ${link ? html`<a class="mono" href=${link} target="_blank" rel="noopener" data-tip=${safe} @click=${(e: Event) => e.stopPropagation()}>${short(safe)}</a>` : html`<span class="mono" data-tip=${safe}>${short(safe)}</span>`}
    ${copyButton(safe)}
    ${labels[safe.toLowerCase()] ? html`<span class="label">(${labels[safe.toLowerCase()]})</span>` : nothing}
  </span>`
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
/** An amount of a chain's native token, to two significant digits. */
const amount = (v: bigint) => { const n = Number(formatEther(v)); return n < 1e-6 ? '0' : n.toLocaleString('en-US', { maximumSignificantDigits: 2 }) }
/** A status mark: what it means is its tooltip, and what a screen reader says. */
const mark = (cls: string, tip: string, glyph = '') => html`<span class=${`ico ${cls}`} role="img" aria-label=${tip} data-tip=${tip}>${glyph}</span>`
// Two kinds of waiting: work that blocks the next step spins on that step's own (disabled) button and says what it is
// waiting for; background work is a quiet line that blocks nothing.
const waitButton = (text: string) => html`<button class="primary" disabled><i class="spin"></i>${text}</button>`
const busyLine = (text: string) => html`<span class="small busy"><i class="spin"></i>${text}</span>`
const fmt = ([t, n]: [number, number]) => `${t}-of-${n}`
/** A call Safe Sync couldn't decode: what's left to check it by. */
const SELECTOR_TIP = "Not decoded: no verified ABI explains these exact bytes. Check the selector, target and bytes yourself."

// ---- verified contracts (Sourcify)

/** Decode with the verified ABI available for this chain and target. */
const stepsOf = (tx: Omit<Tx, 'nonce'>) => describe(tx, (to, data) => verified.explain(tx.chainId, to, data))
const targetOf = (s: Step, tx: Tx): Address => s.target === 'self' ? tx.safe : s.target
/** Look up the calls being shown, including expanded details for a draft that failed preflight. */
function reviewSteps(tx: Tx) {
  const list = stepsOf(tx)
  for (const s of list) {
    if (s.look?.state === 'idle') verified.want(tx.chainId, targetOf(s, tx), s.data, true)
  }
  return list
}
const retryLookup = (s: Step, tx: Tx) => verified.lookup(tx.chainId, targetOf(s, tx), s.data, true, true)
const decoding = (s: Step) => s.look?.state === 'idle' || s.look?.state === 'loading'
const MAX_SHOWN = 300_000
/** Shows (or hides) a verified contract's source under the call `where`: one request per contract, when asked. */
function viewSource(c: verified.Contract, where: string) {
  if (S.viewing?.where === where && S.viewing.chainId === c.chainId && eq(S.viewing.address, c.address) && S.viewing.state !== 'error') return void ((S.viewing = null), update())
  const v: Viewing = (S.viewing = { where, chainId: c.chainId, address: c.address, name: c.name, state: 'loading' })
  update()
  verified.source(c.chainId, c.address).then(src => {
    v.state = 'ok'; v.src = src
    // The file that defines the contract, when its name says so.
    const main = src.files.findIndex(f => f.name.split('/').pop() === `${c.name}.sol`)
    v.pick = main < 0 ? 0 : main
  }, e => { v.state = 'error'; v.error = msg(e) }).finally(update)
}
function sourceView(v: Viewing) {
  const repo = html`<a href=${verified.repoLink(v.chainId, v.address)} target="_blank" rel="noopener noreferrer">Sourcify ↗</a>`
  if (v.state === 'loading') return busyLine('Loading the verified source from Sourcify…')
  if (v.state === 'error') return html`<div class="small"><span class="warn">The source didn't load: ${v.error}.</span>
    <button class="ghost" @click=${() => viewSource({ chainId: v.chainId, address: v.address, name: v.name, match: 'match', at: 0 }, v.where)}>Try again</button> or read it on ${repo}</div>`
  const files = v.src!.files, f = files[v.pick ?? 0] ?? files[0], cut = f.content.length > MAX_SHOWN
  return html`<div class="source">
    <div class="row small">${files.length > 1 ? html`<select aria-label="Source file" @change=${(e: any) => { v.pick = Number(e.target.value); update() }}>
      ${files.map((x, i) => html`<option value=${i} .selected=${i === v.pick}>${x.name}</option>`)}</select>` : html`<span class="mono">${f.name}</span>`}
      <span class="grow muted">${plural(files.length, 'file')}</span>${repo}</div>
    <pre class="mono">${cut ? f.content.slice(0, MAX_SHOWN) : f.content}</pre>
    ${cut ? html`<div class="small muted">The first ${MAX_SHOWN.toLocaleString('en-US')} characters: the whole file is on ${repo}.</div>` : nothing}
  </div>`
}
/** "exact match": Sourcify matched the deployed code including its metadata; "match": all but the metadata. */
const matchText = (m: verified.Match) => (m === 'exact_match' ? 'exact match' : 'match, metadata differs')
const contractRef = (c: verified.Contract) => html`${c.name ? html`<b>${c.name}</b> ` : nothing}<span class="mono" data-tip=${c.address}>${short(c.address)}</span>${copyButton(c.address)}
  <span class="muted">(${matchText(c.match)})</span>`
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
/** Where a decoded call's ABI came from, and its source on request. */
function originView(o: verified.Origin, where: string) {
  const used = o.impl ?? o.called, open = S.viewing?.where === where && S.viewing.chainId === used.chainId && eq(S.viewing.address, used.address)
  return html`<div class="small origin">
    <span class="good">✓</span> ${o.impl
      ? html`Called proxy ${contractRef(o.called)}. Decoded with the ABI Sourcify verified for its implementation ${contractRef(o.impl)}, as Sourcify resolved it at ${clock(o.impl.asOf)}.`
      : html`Decoded with the ABI Sourcify verified for ${contractRef(o.called)} on this chain.`}
    <button class="ghost" @click=${(e: Event) => { e.stopPropagation(); viewSource(used, where) }}>${open && S.viewing!.state !== 'error' ? 'Hide source' : 'View verified source'}</button>
    ${open ? sourceView(S.viewing!) : nothing}
  </div>`
}
/** In the summary: decoded by a verified ABI, as a check; its tooltip says whose, the details how Sourcify matched it. */
function verifiedMark(o: verified.Origin) {
  const tip = `Decoded with the verified ABI of ${(o.impl ?? o.called).name || 'this contract'}${o.impl ? `, the implementation Sourcify resolves this proxy to` : ''}`
  return html`<span class="verified" role="img" aria-label="Verified" data-tip=${tip}>✓</span>`
}

type ArgCtx = { safe: string; labels: Record<string, string>; full?: boolean }
/** An argument's exact value, by its ABI type: arrays and tuples keep their structure, integers stay exact. */
function argView(p: AbiParameter, v: unknown, c: ArgCtx): unknown {
  const arr = p.type.match(/^(.*)\[\d*\]$/)
  if (arr) {
    const items = Array.isArray(v) ? v : [], inner = { ...p, type: arr[1] } as AbiParameter, max = c.full ? 500 : 8
    return html`<span class="arr">[${items.slice(0, max).map((x, i) => html`${i ? ', ' : ''}${argView(inner, x, c)}`)}${items.length > max ? html`${max ? ', ' : ''}<span class="muted">… ${items.length - max} more</span>` : nothing}]</span>`
  }
  if (p.type === 'tuple') {
    const comps = (p as { components: readonly AbiParameter[] }).components
    return html`<span class="tuple">(${comps.map((cp, i) => html`${i ? ', ' : ''}${cp.name ? html`<span class="muted">${cp.name}</span> ` : nothing}${argView(cp, Array.isArray(v) ? v[i] : (v as any)?.[cp.name ?? ''], c)}`)})</span>`
  }
  const s = String(v)
  if (p.type === 'address') {
    if (eq(s, c.safe)) return html`<b data-tip=${s}>this Safe</b>`
    return c.full ? html`<span class="addr"><span class="mono wrap">${s}</span>${copyButton(s)}</span>${c.labels[s.toLowerCase()] ? html` <span class="label">(${c.labels[s.toLowerCase()]})</span>` : nothing}` : tapAddr(s, c.labels)
  }
  if (p.type === 'string') return html`<span class="mono wrap">${JSON.stringify(s)}</span>`
  if (p.type.startsWith('bytes') && s.length > 66 && !c.full) return html`<span class="mono" data-tip=${s}>${short(s, 22)}</span> <span class="muted">${(s.length - 2) / 2} bytes</span>${copyButton(s, 'Copy bytes')}`
  return html`<span class="mono wrap">${s}</span>`
}
/** Every decoded field, for the technical view: exact values, where an ABI came from, and the bytes of anything not decoded. */
function steps(tx: Tx, labels: Record<string, string>, retryInDetails = false) {
  const list = reviewSteps(tx)
  const c: ArgCtx = { safe: tx.safe, labels, full: true }
  return html`<ol class="steps">${list.map((s, n) => html`<li>
    ${s.raw ? html`${decoding(s) ? busyLine('Decoding…') : html`<b class="bad" data-tip=${SELECTOR_TIP}>Not decoded</b>`} <span class="muted">selector</span> <span class="mono">${s.raw.slice(0, 10)}</span>` : html`<span class="fn">${s.fn}</span>`}
    <span class="muted">on</span> <b>${s.target === 'self' ? 'this Safe' : argView({ type: 'address' }, s.target, c)}</b>
    ${s.op === 1 ? html`<span class="bad"> DELEGATECALL</span>` : nothing}
    ${s.value ? html` <span class="muted">with</span> ${s.value.toString()} wei` : nothing}
    ${s.args.length ? html`<div class="args">${s.args.map(a => html`<div><span class="muted">${a.name}</span> <span class="muted small">${a.param.type}</span> ${argView(a.param, a.value, c)}</div>`)}</div>` : nothing}
    ${s.from ? originView(s.from, `${tx.chainId}:${tx.safe}:${tx.nonce}:${n}`) : nothing}
    ${s.raw ? html`<div class="small">${s.look && !decoding(s) ? html`<div class=${s.look.state === 'error' ? 'warn' : 'muted'}>${s.look.why}
        ${retryInDetails && s.look.state === 'error' ? html`<button class="ghost" @click=${() => retryLookup(s, tx)}>Retry lookup</button>` : nothing}</div>` : nothing}<span class="muted">${(s.raw.length - 2) / 2} bytes</span>${copyButton(s.raw, 'Copy bytes')}<div class="mono wrap">${s.raw}</div></div>`
      : s.from ? html`<div class="small muted">selector <span class="mono">${s.data.slice(0, 10)}</span>, ${(s.data.length - 2) / 2} bytes${copyButton(s.data, 'Copy bytes')}</div>` : nothing}
  </li>`)}</ol>`
}

/** What one Safe's transaction does, as exact steps: the detail behind each row. */
const actionsView = (tx: Tx, labels: Record<string, string>, retryInDetails: boolean) => html`<div class="actions-detail">
  ${steps(tx, labels, retryInDetails)}
  ${tx.operation === 1 ? html`<div class="muted small">The Safe delegates to ${argView({ type: 'address' }, tx.to, { safe: tx.safe, labels, full: true })}</div>` : nothing}
</div>`

/** One call as one line: its function with the arguments its calldata holds, or its selector when no verified ABI reads it. */
function callSummary(s: Step, labels: Record<string, string>, safe: Address) {
  const from = s.from && [s.from.called.address, s.from.called.match, s.from.impl?.address, s.from.impl?.match]
  // Identical calldata can show an address as “this Safe” for just one signer. Compare the displayed arguments too.
  const args = JSON.stringify(s.args, (_, v) => typeof v === 'bigint' ? v.toString() : typeof v === 'string' && eq(v, safe) ? 'self' : v)
  const key = JSON.stringify([s.target, s.op, String(s.value), s.data, s.fn, args, from, s.look?.state, s.look?.why])
  const value = s.value ? html` <span class="muted">with</span> ${s.value.toString()} wei` : nothing
  const c: ArgCtx = { safe, labels }
  const call = s.raw
    ? html`${decoding(s) ? busyLine(s.op === 1 ? 'Decoding delegatecall…' : 'Decoding…')
      : html`<b class=${s.look?.state === 'error' ? 'warn' : 'bad undecoded'} data-tip=${s.look?.why ?? SELECTOR_TIP}>${s.op === 1 ? 'Unknown delegatecall' : 'Unknown call'}</b>`}
      <span class="muted">selector</span> ${s.raw.slice(0, 10)}<span class="muted">, ${(s.raw.length - 2) / 2} bytes</span>${copyButton(s.raw, 'Copy bytes')}`
    : html`${s.op === 1 ? html`<b class="bad">Delegatecall</b> ` : nothing}<span class="fn">${s.fn}</span>${s.args.length || s.from ? html`(${s.args.map((x, i) => html`${i ? ', ' : ''}<span class="muted">${x.name}</span> ${argView(x.param, x.value, c)}`)})` : nothing}`
  return {
    key, step: s, call: html`${call}${value}${s.from ? verifiedMark(s.from) : nothing}`,
    // The same call as the bytes it is, for whoever checks it against another source.
    bytes: html`${s.op === 1 ? html`<b class="bad">Delegatecall</b> ` : nothing}<span class="wrap">${s.data}</span>${copyButton(s.data, 'Copy calldata')}${value}`,
    target: s.target === 'self' ? html`this Safe` : tapAddr(s.target, labels),
  }
}

const mostCommon = (xs: string[]) => [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1])[0]?.[0]

/** More calls than CALLS_FOLD, and a review shows the first CALLS_SHOWN: the rest are a click away, and what's below stays in reach. */
const CALLS_FOLD = 8, CALLS_SHOWN = 5

/**
 * Review the ordered calls together when their decoded fields match: one line a call, numbered, in one face. The contract
 * they're made on is said once, above them, when they share it. Each transaction also has its exact details.
 */
function reviewView(txs: Tx[], labels: Record<string, string>) {
  const groups = new Map<string, { txs: Tx[]; lines: ReturnType<typeof callSummary>[] }>()
  for (const tx of txs) {
    const list = reviewSteps(tx)
    const lines = list.map(s => callSummary(s, labels, tx.safe)), key = JSON.stringify(lines.map(l => l.key))
    const group = groups.get(key)
    if (group) group.txs.push(tx)
    else groups.set(key, { txs: [tx], lines })
  }
  const retry = (s: Step, group: Tx[]) => {
    for (const tx of group) void retryLookup(s, tx)
  }
  const view = (raw: boolean, label: string) => html`<button class=${S.raw === raw ? 'seg on' : 'seg'} aria-pressed=${S.raw === raw} @click=${() => { S.raw = raw; update() }}>${label}</button>`
  return [...groups.values()].map((g, gi) => {
    const n = g.lines.length, one = g.lines.every(l => l.step.target === g.lines[0].step.target)
    const whole = n <= CALLS_FOLD || S.allCalls.has(gi), shown = whole ? g.lines : g.lines.slice(0, CALLS_SHOWN)
    return html`<div class="change">
      ${groups.size > 1 ? html`<div class="muted small">On ${plural(g.txs.length, 'Safe')}: ${g.txs.map(tx => chainChip(tx.chainId))}</div>` : nothing}
      <div class="calls-head">
        <span class="grow"><span class="muted">${plural(n, 'call')}</span>${one ? html` <span class="muted">on</span> ${g.lines[0].target}` : nothing}</span>
        ${gi ? nothing : html`<span class="segs mini" role="group" aria-label="Show calls as">${view(false, 'Decoded')}${view(true, 'Raw')}</span>`}
      </div>
      <ol class=${n > 1 ? 'calls' : 'calls single'}>${shown.map((l, i) => html`<li>
        ${n > 1 ? html`<span class="n" aria-hidden="true">${i + 1}</span>` : nothing}
        <div class="call">
          <div>${S.raw ? l.bytes : l.call}
            ${l.step.look?.state === 'error' ? html`<button class="ghost" @click=${() => retry(l.step, g.txs)}>Retry lookup</button>` : nothing}</div>
          ${one ? nothing : html`<div class="on"><span class="muted">on</span> ${l.target}</div>`}
        </div>
      </li>`)}</ol>
      ${n > CALLS_FOLD ? html`<button class="more-calls" aria-expanded=${whole} @click=${() => { whole ? S.allCalls.delete(gi) : S.allCalls.add(gi); update() }}>${shareIcon('down')}${whole ? 'Show fewer' : `Show ${n - CALLS_SHOWN} more calls`}</button>` : nothing}
    </div>`
  })
}

/** Use a shared function name or call count only when it describes every transaction in the batch. */
function titleFor(txs: Tx[]): string {
  const actions = new Set(txs.map(tx => {
    const calls = stepsOf(tx)
    return calls.length === 1 && !calls[0].raw ? `Call ${calls[0].fn}` : plural(calls.length, 'call')
  }))
  return actions.size === 1 ? `${[...actions][0]} on ${plural(txs.length, 'Safe')}` : `Transactions on ${plural(txs.length, 'Safe')}`
}

function safesBody() {
  const key = (o: string[]) => o.map(a => a.toLowerCase()).sort().join(), start = key(S.d.owners.flatMap(r => (r.from ? [r.from] : [])))
  const differs = (f: Pick) => S.d.mode === 'owners' && f.selected && !!f.state && !!S.d.owners.length && key(f.state.owners) !== start
  const block = (raw: string, i: number) => {
    const a = addressIn(raw), list = S.found.filter(f => f.safe === a), ok = list.filter(f => f.state), bad = list.filter(f => !f.state)
    return html`<div class="found">
      <div class="row">
        <input class="grow mono" spellcheck="false" placeholder="Safe address, 0x…" aria-label=${i ? 'Another Safe address' : 'Safe address'} .value=${live(raw)} @input=${(e: any) => setSafe(i, e.target.value)}>
        ${i ? html`<button class="ghost" aria-label="Remove this address" @click=${() => removeSafe(i)}>✕</button>` : nothing}
      </div>
      ${raw.trim() && !a ? html`<div class="small bad">Not an address</div>`
      : a && S.looking.has(a) ? html`<div class="small busy"><i class="spin"></i>Searching every chain…</div>`
      : a && !list.length ? html`<div class="small bad">Not found on any chain</div>` : nothing}
      ${ok.length ? html`<div class="chips">${ok.map(f => html`<button class=${`pick ${f.selected ? 'on' : ''} ${differs(f) ? 'drift' : ''}`} aria-pressed=${f.selected}
        data-tip=${`${chainName(f.chainId)}, ${fmt([f.state!.threshold, f.state!.owners.length])}${differs(f) ? ', different owners' : ''}`}
        @click=${() => toggle(f)}>${f.selected ? '✓ ' : ''}${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId}</button>`)}</div>` : nothing}
      ${bad.length ? html`<div class="chips">${bad.map(f => isStale(f.error)
        ? html`<button class="pick unreachable" data-tip=${`${f.error}: ${chainName(f.chainId)} has stopped, or its RPC has. Click to try again.`} @click=${() => retry(f)}>${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId} ${stoppedIcon}</button>`
        : html`<button class="pick unreachable" data-tip=${`Couldn't reach this chain: ${f.error ?? ''}. Click to try again.`} @click=${() => retry(f)}>${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId} ↻</button>`)}</div>` : nothing}
    </div>`
  }
  return html`
    ${S.d.safes.map(block)}
    ${S.found.some(f => f.state) ? html`<div><button class="ghost" @click=${() => { S.d.safes.push(''); edited() }}>+ Another address</button></div>` : nothing}`
}

function ownersEditor() {
  const t = targetOwners(), references = S.found.filter(f => f.state)
  const changed = () => { S.errors = []; edited() } // a fix clears the complaint; Review checks again
  const set = (i: number, patch: Partial<OwnerRow>) => { Object.assign(S.d.owners[i], patch); changed() }
  return html`
    <div class="reference">
      <label><span class="muted small">Reference Safe</span><span class="select"><select aria-label="Reference Safe" ?disabled=${!references.length} @change=${(e: any) => {
        const f = references.find(f => keyOf(f) === e.target.value)
        if (f) { setReference(f); changed() }
      }}>
        ${!references.some(f => keyOf(f) === S.d.startedFrom) ? html`<option value=${S.d.startedFrom} selected disabled>${S.looking.size ? 'Loading reference…' : S.d.startedFrom ? 'Saved reference (unavailable)' : 'Choose a Safe'}</option>` : nothing}
        ${references.map(f => html`<option value=${keyOf(f)} .selected=${keyOf(f) === S.d.startedFrom}>${chainName(f.chainId)} | ${short(f.safe)} | ${fmt([f.state!.threshold, f.state!.owners.length])}${f.selected ? '' : ' (excluded)'}</option>`)}
      </select></span></label>
      <div class="muted small">Changing reference copies its owners and threshold, replacing your edits. Your edited setup applies to all selected Safes.</div>
    </div>
    <div class="owners">${S.d.owners.map((r, i) => r.from ? html`<div class="owner">
        <span>${addr(r.from, {}, r.to === null ? 'mono gone' : 'mono')}</span>
        ${r.to === r.from ? html`<span></span><span class="actions"><button class="ghost" @click=${() => set(i, { to: '', at: Date.now() })}>Swap</button><button class="ghost" @click=${() => set(i, { to: null })}>Remove</button></span>`
        : r.to === null ? html`<span></span><span class="actions"><button class="ghost" @click=${() => set(i, { to: r.from, at: undefined })}>Undo</button></span>`
        : html`<span class="swap"><span class="muted">→</span><input class="mono" placeholder="New owner (0x… or name.eth)" .value=${live(r.to)} @input=${(ev: any) => { r.to = ev.target.value; changed() }}></span><span class="actions"><button class="ghost" @click=${() => set(i, { to: r.from, at: undefined })}>Undo</button></span>`}
      </div>` : html`<div class="owner">
        <span class="swap add"><span class="good" aria-hidden="true">+</span><input class="mono" placeholder="Address to add (0x… or name.eth)" aria-label="Owner to add" .value=${live(r.to ?? '')} @input=${(ev: any) => { r.to = ev.target.value; changed() }}></span>
        <span class="actions"><button class="ghost" aria-label="Don't add" @click=${() => { S.d.owners.splice(i, 1); changed() }}>✕</button></span>
      </div>`)}
    </div>
    <div class="row">
      <button class="ghost" @click=${() => { S.d.owners.push({ to: '' }); changed() }}>+ Add owner</button>
      <span class="grow"></span>
      <label class="check">Threshold <span class="select"><select aria-label="Threshold" @change=${(e: any) => { S.d.threshold = Number(e.target.value); changed() }}>
        ${Array.from({ length: Math.max(t.owners.length, t.threshold) }, (_, i) => html`<option .selected=${i + 1 === t.threshold} value=${i + 1}>${i + 1}</option>`)}
      </select></span> of ${t.owners.length}</label>
    </div>`
}

const PAYLOAD_TIP = `Transaction Builder JSON, as Safe{Wallet}'s Transaction Builder saves it:
{"transactions": [{"to": "0x…", "value": "0", "data": "0x…"}]}

To make one, open Transaction Builder from New transaction in Safe{Wallet}, add the calls, and download the batch. A script can write the same file.`
const PAYLOAD_GUIDE = { href: 'https://help.safe.global/en/articles/40841-transaction-builder', text: 'Transaction Builder guide ↗' }

/** Build transaction's third row: what to repeat on every Safe. */
function replicateEditor() {
  // A Safe{Wallet} link is looked up in the Safe service: a link or on-chain draft takes Transaction Builder JSON.
  const service = S.d.signing === 'service'
  const placeholder = service ? 'Safe{Wallet} transaction link, or Transaction Builder JSON' : 'Transaction Builder JSON'
  return html`
    <span class="choice-label payload-label">Payload${info(PAYLOAD_TIP, PAYLOAD_GUIDE)}</span>
    <div class="payload">
      <textarea rows="3" spellcheck="false" aria-label="Transaction to copy" placeholder=${placeholder}
        .value=${live(S.d.source)} @input=${(e: any) => { S.d.source = e.target.value; S.lines = ''; edited(); loadSource() }}></textarea>
      ${S.lines ? html`<div class="small good">✓ ${S.sourceNote}</div>` : nothing}
    </div>`
}

/** Who's named, then where: "not on" the few chains it's missing from (amber, like a drifted chain), or "only on" the few it's on. */
function proposerCoverage(r: ProposerRow) {
  if (!r.missing.length) return nothing
  // With more than one Safe address, a chain can appear twice: its tooltip says which Safe.
  const of = new Set(withService().map(f => f.safe)).size > 1 ? (f: Found) => ` of ${short(f.safe)}` : () => ''
  const chips = (list: Found[], cls: string, tip: (f: Found) => string) => list.map(f => html`<span class=${cls} data-tip=${tip(f)}>${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId}</span>`)
  return r.on.length < r.missing.length
    ? html`<span class="where"><span class="muted small">only on</span>${chips(r.on, 'chip', f => `A proposer${of(f)} on ${chainName(f.chainId)}`)}</span>`
    : html`<span class="where"><span class="muted small">not on</span>${chips(r.missing, 'chip missing', f => `Not a proposer${of(f)} on ${chainName(f.chainId)}${S.account && !owns(f, S.account) ? ", and you're not an owner there" : ''}`)}</span>`
}

/**
 * The page's Safes, one line per address: a chain chip each, dimmed without a Safe service (no proposers there), spinning
 * while its owners are read, and ↻ if they couldn't be.
 */
function proposerSafes() {
  const chip = (f: Found) => {
    const name = html`${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId}`
    if (f.error) return html`<button class="pick unreachable" data-tip=${`Couldn't read this Safe: ${f.error}. Click to try again.`} @click=${() => readOne(f)}>${name} ↻</button>`
    if (!f.state) return html`<span class="chip" data-tip=${`Reading ${chainName(f.chainId)}…`}><i class="spin"></i> ${chainOf(f.chainId)?.short ?? f.chainId}</span>`
    if (!svc.serviceUrl(f.chainId)) return html`<span class="chip off" data-tip=${`${chainName(f.chainId)} has no Safe service, so no proposers`}>${name}</span>`
    return html`<span class="chip" data-tip=${`${chainName(f.chainId)}, ${fmt([f.state.threshold, f.state.owners.length])}`}>${name}</span>`
  }
  return html`<div class="p-safes">${[...new Set(S.pSafes.map(f => f.safe))].map(safe => html`<div class="spaced">${addr(safe, {})}<span class="chips">${S.pSafes.filter(f => f.safe === safe).map(chip)}</span></div>`)}</div>`
}

/**
 * Each proposer with where it is and its change: Add to the Safes it's missing from, or Remove, both just marked until
 * the footer's button makes them. Then a row to type a new one in.
 */
function proposersEditor(rows: ProposerRow[]) {
  const safes = withService(), busy = !!S.proposerRun
  const unread = S.pSafes.filter(f => { if (!svc.serviceUrl(f.chainId) || f.error) return false; const p = S.proposers[keyOf(f)]; return !f.state || !p || (p.reading && !p.list && !p.error) })
  const failed = safes.filter(f => S.proposers[keyOf(f)]?.error), total = S.pSafes.filter(f => svc.serviceUrl(f.chainId) && !f.error).length
  const by = (r: ProposerRow) => `Added by ${r.by.map(a => (eq(a, S.account) ? 'you' : short(a))).join(', ')}`
  const typedText = S.newProposer.address.trim(), delegate = typedProposer()
  const enter = (e: KeyboardEvent) => { if (e.key === 'Enter') enterProposer(true) }
  return html`
    <div class="owners">${rows.map(r => html`<div class="owner proposer">
        <span class="who-addr">${addr(r.delegate, {}, r.change === 'remove' ? 'mono gone' : 'mono')}</span>
        <span class="who"><span class=${r.change === 'remove' ? 'muted' : ''} data-tip=${r.by.length ? by(r) : nothing}>${r.label || html`<span class="muted">No label</span>`}</span></span>
        ${r.change === 'add' ? html`<span class="where good small">adding to ${plural(r.missing.length, 'Safe')}</span>`
        : r.change === 'remove' ? html`<span class="where bad small">removing from ${plural(r.on.length, 'Safe')}</span>`
        : proposerCoverage(r)}
        <span class="actions">${r.change ? html`<button class="ghost" ?disabled=${busy} @click=${() => markProposer(r)}>Undo</button>` : html`
          ${r.missing.length ? html`<button class="ghost" ?disabled=${busy} @click=${() => markProposer(r, 'add')}>Add to ${r.missing.length}</button>` : nothing}
          <button class="ghost" ?disabled=${busy} @click=${() => markProposer(r, 'remove')}>Remove</button>`}</span>
      </div>`)}
      <div class="owner adding">
        <span class="swap add"><span class="good" aria-hidden="true">+</span>
          <input class="mono" spellcheck="false" placeholder="Proposer address, 0x…" aria-label="Proposer to add" .value=${live(S.newProposer.address)} @input=${(e: any) => { S.newProposer.address = e.target.value; enterProposer() }} @keydown=${enter}>
          <input class="label-input" maxlength="50" placeholder="Label" aria-label="Its label" .value=${live(S.newProposer.label)} @input=${(e: any) => { S.newProposer.label = e.target.value; enterProposer() }} @keydown=${enter}>
        </span>
        <span class="actions"><button class="ghost" ?disabled=${!typedAdd() || busy} @click=${() => enterProposer(true)}>Add</button></span>
      </div>
    </div>
    ${typedText && !delegate ? html`<div class="small bad">Not an address</div>` : nothing}
    ${delegate && rows.some(r => eq(r.delegate, delegate)) ? html`<div class="small muted">Already a proposer on every Safe</div>` : nothing}
    ${unread.length ? busyLine(`Reading proposers on ${total - unread.length} of ${total} Safes`)
    : !rows.length && !failed.length && safes.length ? html`<div class="small muted">No proposers yet</div>` : nothing}
    ${failed.length ? html`<div class="chips">${failed.map(f => html`<button class="pick unreachable" data-tip=${`Couldn't read its proposers: ${S.proposers[keyOf(f)]?.error}. Click to try again.`} @click=${() => readProposers(f)}>${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId} ↻</button>`)}</div>` : nothing}`
}

/** Makes the changes: needs a wallet that can make some of them, and every Safe read. Nothing to do, nothing shown. */
function proposerAction() {
  if (S.proposersDone) return html`<button class="primary" disabled>${S.proposersDone}</button>`
  if (S.proposerRun) return waitButton(S.proposerRun)
  const { ops, left, adds, removes } = proposerPlan(pageRows(true))
  if (!adds.length && !removes.length) return nothing
  if (!S.account) return walletButton('footer')
  if (S.pSafes.some(f => !f.error && (!f.state || (svc.serviceUrl(f.chainId) && !S.proposers[keyOf(f)]?.list && !S.proposers[keyOf(f)]?.error)))) return waitButton('Reading proposers…')
  if (!ops.length) return adds.length
    ? html`<span class="muted" data-tip="Copy the link for an owner">Not an owner of these Safes</span>`
    : html`<span class="muted" data-tip="Only the owner who added it, or the proposer, can remove it">Added by another owner</span>`
  const a = new Set(ops.filter(o => o.label !== null).map(o => o.delegate)).size, r = new Set(ops.filter(o => o.label === null).map(o => o.delegate)).size
  return html`<button class="primary" data-tip=${left ? `${plural(left, 'Safe')} left for another owner` : nothing} @click=${applyProposers}>${
    a && r ? `Add ${a}, remove ${r}` : a ? `Add ${plural(a, 'proposer')}` : `Remove ${plural(r, 'proposer')}`}</button>`
}

const STAGES = ['Safe', 'Action', 'Review']
/**
 * Where a batch being made is: Safe, Action, Review. Manage proposers is Action too (`proposers`): Safe leaves it with
 * its Safes, and it has no Review, since each change is made from there.
 */
function stageBar(stage: Stage, proposers = false) {
  return html`<nav class="stages" aria-label="Steps">${STAGES.map((label, i) => {
    const n = (i + 1) as Stage
    return html`${i ? html`<span class=${`stage-line ${n <= stage ? 'done' : ''}`}></span>` : nothing}
      <button class=${`stage ${n === stage ? 'on' : n < stage ? 'done' : ''}`} aria-current=${n === stage ? 'step' : nothing}
        ?disabled=${proposers ? n > stage : n > stage && !reachable(n)} @click=${() => n !== stage && (proposers ? leaveProposers(1) : goTo(n))}><span class="stage-n">${n}</span>${label}</button>`
  })}</nav>`
}
const footer = (back: Stage | 0, next: TemplateResult) =>
  html`<div class="footer">${back ? html`<button class="ghost" @click=${() => goTo(back)}>← Back</button>` : nothing}<span class="grow"></span>${next}</div>`
const errorList = () => (S.errors.length ? html`<div class="errors">${S.errors.map(e => html`<div>${e}</div>`)}</div>` : nothing)

function safeStage() {
  const n = selected().length
  return html`<section class="card">
    ${safesBody()}
    ${errorList()}
    ${footer(0, html`
      ${!n && S.looking.size ? waitButton('Searching every chain…')
      : html`<button class="primary" ?disabled=${!n} @click=${() => goTo(2)}>Continue${n ? ` with ${plural(n, 'Safe')}` : ''}</button>`}`)}
  </section>`
}

/**
 * Manage proposers is Action for its Safes, on a page of its own. Leaving it for Safe, or for Action as another type,
 * goes on with those Safes: opened from Action, the draft it came from; a link opened on its own becomes the draft,
 * unless the draft is already for these Safes. Back to Action where it was opened from is the browser's Back.
 */
function leaveProposers(stage: 1 | 2, mode?: Draft['mode']) {
  const lower = (s: string) => s.toLowerCase(), mine = new Set(S.d.safes.map(s => addressIn(s)).filter(Boolean).map(a => lower(a!)))
  // Opened from Action, its Safes are always among the draft's (some of the draft's may be left out entirely).
  const out = new Set(S.d.excluded.map(lower))
  const same = S.pSafes.every(f => mine.has(lower(f.safe)) && !out.has(lower(keyOf(f))))
  const changed = !same || (mode && mode !== S.d.mode)
  if (!same) { S.d = asDraft({ ...onlyOn(S.pSafes), mode: S.d.mode, signing: S.d.signing }); S.found = []; S.lines = ''; S.sourceNote = '' }
  if (mode) S.d.mode = mode
  S.errors = []
  if (changed) edited()
  if (stage === 2 && same && history.state?.proposers) return history.back()
  history.pushState({ stage }, '', location.pathname + location.search); route()
}
/**
 * Manage proposers, as Action shows it (the steps say so too): the same two rows, then its Safes, their proposers, and
 * its own link, with the changes in it, to send to an owner.
 */
function proposersView() {
  const tip = changes().add.length || S.pChanges.remove.length ? 'This page with these Safes and changes, for an owner to open' : 'This page with these Safes, for an owner to open'
  return html`<section class="card">
    ${choicesView()}
    ${S.pErrors.length ? html`<div class="errors">${S.pErrors.map(e => html`<div>${e}</div>`)}</div>` : nothing}
    ${proposerSafes()}
    ${S.pSafes.length ? proposersEditor(pageRows()) : nothing}
    ${errorList()}
    <div class="footer"><button class="ghost" @click=${() => leaveProposers(1)}>← Back</button><span class="grow"></span>
      <button class="ghost" data-tip=${tip} @click=${() => copyProposersLink()}>${S.copied === 'yes' ? 'Copied ✓' : S.copied === 'failed' ? "Couldn't copy" : 'Copy link'}</button>
      ${S.pSafes.length ? proposerAction() : nothing}</div>
  </section>`
}
function copyProposersLink() {
  navigator.clipboard.writeText(proposersLink(S.pSafes, changes())).then(() => { S.copied = 'yes' }, () => { S.copied = 'failed' }).finally(() => {
    update(); setTimeout(() => { S.copied = ''; update() }, 1500)
  })
}

// How each way of collecting approvals reads: its name where it's chosen, with `about` as that choice's tooltip; on a
// signing page, `status` beside the fingerprint (which covers it) with `signer` as its tooltip. None of it is a sentence
// on the page.
const SIGNING_TEXT: Record<Signing, { label: string; about: string; status: string; signer: string }> = {
  service: { label: 'Safe API', status: '', signer: '',
    about: "Signers sign without gas. Signatures go to each chain's Safe Transaction Service, where Safe{Wallet} shows them too." },
  link: { label: 'Private via URL', status: 'Signatures by link',
    about: 'Sign without gas and merge signatures by link. Signatures stay off the Safe service.',
    signer: 'Signatures travel in the link, not through the Safe service. A link with enough of them lets anyone execute.' },
  onchain: { label: 'Approve on-chain', status: 'Approvals on-chain · gas required',
    about: "Each signer sends an approveHash transaction to each Safe and pays its gas. Approvals are public and stay on-chain, so anyone can count them. Nothing goes to the Safe service.",
    signer: 'Each approval is public and costs gas. Safe Sync reads approvals directly from the Safe.' },
}
const NONCE_TIP = "Each Safe's on-chain nonce is used. Without the Safe service, what's queued isn't checked: agree on nonces with the other owners."
const PROPOSERS_TIP = 'Proposers live in the Safe API: an owner adds or removes one with a signature, no transaction'

/**
 * Action's two rows, three choices each, in line: what the batch does, and how its signatures are collected. Manage
 * owners and Build transaction pick the editor shown beneath at once. Manage proposers is a page of its own for these
 * Safes, its link carrying them and its changes; it reads the Safe API whatever this draft's choice, nothing before it's
 * opened, and there the Safe API is the only way. Leaving it returns here with the selection and draft as they were.
 * The way signatures are collected is chosen once, before Review builds anything: Back from Review changes it, and
 * Review builds again.
 */
/** Action's choices, a label beside each row; Build transaction adds its payload as a third (`more`). */
function choicesView(more?: TemplateResult) {
  const proposers = S.mode === 'proposers'
  const pick = (m: Draft['mode']) => {
    if (proposers) return leaveProposers(2, m)
    if (S.d.mode !== m) {
      S.d.mode = m; S.errors = []; edited() // the other editor's complaint doesn't carry over
      // A source kept from before shows as read, as on a reload. Only the Safe API draft may look a link up.
      restoreSource()
    }
  }
  const set = (m: Signing) => {
    if (S.d.signing === m) return
    S.d.signing = m; S.errors = []; edited(); resume()
    restoreSource()
  }
  const on = (yes: boolean) => (yes ? 'seg on' : 'seg')
  const mode = (m: Draft['mode'], label: string) => html`<button class=${on(!proposers && S.d.mode === m)} aria-pressed=${!proposers && S.d.mode === m} @click=${() => pick(m)}>${shareIcon(m === 'owners' ? 'owners' : 'braces')}${label}</button>`
  const how = (m: Signing) => shareIcon(m === 'service' ? 'cloud' : m === 'link' ? 'lock' : 'cube')
  const link = proposersLink(selected())
  const toProposers = (e: MouseEvent) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return // a new tab or window opens the link as it is
    e.preventDefault(); history.pushState({ proposers: true }, '', link); route()
  }
  return html`<div class="choices">
    <span class="choice-label">Type</span>
    <span class="segs" role="group" aria-label="Type">${mode('owners', 'Manage owners')}${proposers
      ? html`<button class="seg on" aria-pressed="true">${shareIcon('proposers')}Manage proposers</button>`
      : html`<a class="button seg" href=${link} @click=${toProposers}>${shareIcon('proposers')}Manage proposers</a>`}${mode('replicate', 'Build transaction')}</span>
    <span class="choice-label">Signature collection</span>
    <span class="segs signing" role="group" aria-label="Signature collection" data-tip=${proposers ? PROPOSERS_TIP : nothing}>${SIGNINGS.map(m => proposers
      ? html`<button class=${on(m === 'service')} aria-pressed=${m === 'service'} ?disabled=${m !== 'service'}>${how(m)}${SIGNING_TEXT[m].label}</button>`
      : html`<button class=${on(S.d.signing === m)} aria-pressed=${S.d.signing === m} data-tip=${SIGNING_TEXT[m].about} @click=${() => set(m)}>${how(m)}${SIGNING_TEXT[m].label}</button>`)}</span>
    ${more ?? nothing}
  </div>`
}

function changeStage() {
  return html`<section class="card">
    ${S.d.mode === 'owners' ? html`${choicesView()}${ownersEditor()}` : choicesView(replicateEditor())}
    ${errorList()}
    ${footer(1, S.d.mode === 'replicate' && S.loadingSource ? waitButton('Loading the transaction…')
      : html`<button class="primary" ?disabled=${S.d.mode === 'replicate' && !S.lines} @click=${() => goTo(3)}>Review ${plural(selected().length, 'Safe')}</button>`)}
  </section>`
}

/** A queued transaction as the Safe would run it. */
const queuedTx = (p: Prep, q: Queued) => ({ chainId: p.chainId, safe: p.safe, to: q.to ?? p.safe, value: q.value ?? '0', data: q.data ?? '0x', operation: (q.operation === 1 ? 1 : 0) as 0 | 1 })
/** A queued transaction uses the same function name or call count as the review. */
function queuedText(p: Prep, q: Queued): string {
  if (!q.to) return 'a transaction'
  const tx = queuedTx(p, q), calls = stepsOf(tx)
  if (eq(tx.to, p.safe) && tx.data === '0x' && !BigInt(tx.value)) return 'rejection' // what Safe{Wallet} queues to cancel a nonce
  return calls.length === 1 ? calls[0].fn : plural(calls.length, 'call')
}
/** How many of the Safe's owners have signed a queued transaction: at the threshold, anyone can execute it. */
const signedBy = (p: Prep, q: Queued) => (q.signers ?? []).filter(s => p.state!.owners.some(o => eq(o, s))).length

/**
 * After the queue (the default) or in place of one queued transaction: the proposer's call, per Safe. The row shows only
 * the nonce (amber when replacing); the select laid invisibly over it lists every choice with what it replaces.
 */
function nonceSelect(p: Prep) {
  const after = pickNonce({ ...p.tx!, nonce: p.state!.nonce }, p.queue!, 'after').nonce, out = replaces(p)
  const nonces = [...new Set(p.queue!.map(q => q.nonce))].sort((a, b) => a - b)
  const said = (qs: Queued[]) => qs.map(q => `${queuedText(p, q)} (${signedBy(p, q)}/${p.state!.threshold})`).join(' and ')
  return html`<span class=${`pick-nonce ${out.length ? 'warn' : ''}`} data-tip=${out.length ? `Replaces ${said(out)} at nonce ${p.tx!.nonce}` : 'After what\'s queued, or replace one of them'} @click=${(e: Event) => e.stopPropagation()}>
    nonce ${p.tx!.nonce}
    <select aria-label=${`Nonce on ${chainName(p.chainId)}`} @change=${(e: any) => chooseNonce(p, e.target.value)}>
      <option value="after" .selected=${!out.length}>Nonce ${after}: after the queue</option>
      ${nonces.map(n => { const qs = p.queue!.filter(q => q.nonce === n); return html`<option value=${qs[0].safeTxHash} .selected=${n === p.tx!.nonce}>Nonce ${n}: replace ${said(qs)}</option>` })}
    </select>
  </span>`
}

/**
 * What's queued on a Safe, beside the nonce this transaction takes: each one's nonce, what it does and its signatures
 * (amber once it has enough to execute), struck through when this transaction takes its place. Opens in Safe{Wallet}.
 */
function queueView(p: Prep) {
  const t = p.state!.threshold
  return html`<span class="queue">${[...p.queue!].sort((a, b) => a.nonce - b.nonce).map(q => {
    const n = signedBy(p, q), out = q.nonce === p.tx!.nonce, text = queuedText(p, q)
    const tip = `Queued at nonce ${q.nonce}: ${text}, ${n} of ${t} signatures.${out ? ` This transaction replaces it${n >= t ? ', but anyone can execute it first' : ''}.` : n >= t ? ' Anyone can execute it.' : ''}`
    return html`<a class=${out ? 'out' : ''} href=${safeLink(p, q.safeTxHash)!} target="_blank" rel="noopener" data-tip=${tip} @click=${(e: Event) => e.stopPropagation()}><span class="mono">${q.nonce}</span> ${text} <span class=${`mono ${n >= t ? 'warn' : ''}`}>${n}/${t}</span></a>`
  })}</span>`
}

/** The same queued change on several Safes is kept or replaced on all of them at once: one line per kind of queued transaction. */
function queueBar(flagged: Prep[]) {
  const kinds = new Map<string, Map<Prep, Queued[]>>() // what it does → each Safe's queued transactions that do it, in nonce order
  for (const p of flagged) {
    for (const q of [...p.queue!].sort((a, b) => a.nonce - b.nonce)) {
      const text = queuedText(p, q), safes = kinds.get(text) ?? new Map<Prep, Queued[]>()
      kinds.set(text, safes.set(p, [...(safes.get(p) ?? []), q]))
    }
  }
  return [...kinds].map(([text, safes]) => {
    const all = [...safes], out = all.filter(([p, qs]) => qs.some(q => q.nonce === p.tx!.nonce))
    return html`<div class="row queue-bar"><span class="grow">Queued on ${plural(all.length, 'Safe')}: <b>${text}</b></span><span class="segs">
      <button class=${out.length ? 'seg' : 'seg on'} @click=${() => out.forEach(([p]) => chooseNonce(p, 'after'))}>Keep</button>
      <button class=${out.length === all.length ? 'seg on' : 'seg'} @click=${() => all.filter(x => !out.includes(x)).forEach(([p, qs]) => chooseNonce(p, qs[0].safeTxHash))}>Replace</button>
    </span></div>`
  })
}

function reviewStage() {
  const by = (k: string) => S.prepared.filter(p => prepKind(p) === k)
  const ready = by('ready'), synced = by('synced'), attention = by('attention'), loading = by('loading')
  const labels = Object.fromEntries(Object.entries(S.names).map(([n, a]) => [a.toLowerCase(), n]))
  const flagged = S.prepared.filter(queuedAhead), viaService = S.d.signing === 'service'
  return html`<section class="card">
    ${!S.prepared.length ? html`<div class="muted">${S.preparing || S.looking.size ? 'Checking every Safe…' : ''}</div>` : html`
    <div class="summary">
      <span>${ready.length} ready to sign</span>
      ${synced.length ? html`<span class="muted">${synced.length} already in sync</span>` : nothing}
      ${attention.length ? html`<span class="bad">${attention.length} need${attention.length === 1 ? 's' : ''} attention</span>` : nothing}
      ${loading.length ? html`<span class="muted">${loading.length} checking…</span>` : nothing}
      <span class="review-method small"><span class="muted">Signature collection</span>
        <b>${SIGNING_TEXT[S.d.signing].label}</b>${S.d.signing === 'onchain' ? html`<span class="muted"> · gas required</span>` : nothing}${viaService ? nothing : info(NONCE_TIP)}</span>
    </div>
    ${ready.length ? reviewView(ready.map(p => p.tx!), labels) : nothing}
    ${flagged.length > 1 ? queueBar(flagged) : nothing}
    <div class="scroll"><table class="list"><tbody>${S.prepared.map((p, i) => {
      const k = prepKind(p), notes = p.notes
      const key = keyOf(p), open = !!p.tx && S.open.has(key)
      const toggle = () => { if (!p.tx) return; open ? S.open.delete(key) : S.open.add(key); update() }
      return html`<tr class=${p.tx ? 'click' : ''} @click=${toggle}>
        <td class="ico-cell">${k === 'ready' ? mark('todo', 'Needs signatures') : k === 'synced' ? mark('idle', 'Already in sync', '–') : k === 'attention' ? mark('warn', p.error ?? 'Needs attention', '!') : mark('load', 'Checking this Safe…')}</td>
        <td>${chainChip(p.chainId)}</td>
        <td>${safeAddr(p.chainId, p.safe, labels)}</td>
        <td class="grow-cell small">
          ${queuedAhead(p) ? html`${nonceSelect(p)}${queueView(p)}` : nothing}
          ${!viaService && p.tx && !p.error ? html`<span class="muted mono" data-tip="The Safe's nonce on-chain now">nonce ${p.tx.nonce}</span>` : nothing}
          ${p.error ? html`<span class="bad">${p.error}</span> <button class="ghost retry" aria-label="Try again" @click=${(e: Event) => { e.stopPropagation(); retryPrepare(i) }}>↻</button>` : nothing}
          ${p.same ? html`<span class="muted">already queued; its signatures count</span>` : nothing}
          ${p.sim && !p.sim.ok && !p.sim.definite ? html`<span class="warn">${p.sim.error}</span>` : nothing}
          ${notes.length ? html`<span class=${notes.some(x => x.startsWith('⚠')) ? 'warn' : 'muted'}>${notes.join('; ')}</span>` : nothing}
        </td>
        <td>${p.tx ? disclose(open, `Details for ${chainName(p.chainId)}`, toggle) : nothing}</td>
      </tr>
      ${open ? html`<tr class="details"><td></td><td colspan="4">
        ${actionsView(p.tx!, labels, k !== 'ready')}
      </td></tr>` : nothing}`
    })}</tbody></table></div>
    `}
    ${S.link ? html`<input readonly class="mono small" aria-label="Signing link" .value=${live(S.link)} @focus=${(e: any) => e.target.select()}>` : nothing}
    ${errorList()}
    ${footer(2, html`
      ${S.link ? viaService ? html`<a class="button" href=${S.link} data-tip="Open the link here to sign it, or propose it, so it shows up in Safe{Wallet}">Propose now</a>`
        : html`<a class="button" href=${S.link} data-tip="Open the link here">${S.d.signing === 'onchain' ? 'Approve now' : 'Sign now'}</a>` : nothing}
      ${S.preparing || loading.length ? waitButton(S.prepared.length ? `Building ${S.prepared.length - loading.length} of ${S.prepared.length}…` : 'Reading every Safe…')
      : html`${S.linkLong ? html`<button class="primary" aria-label="Save as file" data-tip=${LONG_TIP} @click=${saveLink} ?disabled=${!ready.length}>${shareIcon(S.copied === 'saved' ? 'check' : 'download')}</button>` : nothing}
        <button class=${S.copied === 'failed' ? 'bad-btn' : S.linkLong ? nothing : 'primary'} @click=${copyLink} ?disabled=${!ready.length}>${S.copied === 'yes' ? 'Copied ✓' : S.copied === 'failed' ? 'Copy failed' : 'Copy signing link'}</button>`}`)}
  </section>`
}

const composeView = () => html`${stageBar(S.stage)}${S.stage === 1 ? safeStage() : S.stage === 2 ? changeStage() : reviewStage()}`

// ---------------------------------------------------------------- batch view

/**
 * The connected account's checklist: ✓ the Safe service has your signature or proposal (or the Safe executed it: done
 * for everyone), ○ it needs you, – nothing for you to do (anyone who isn't an owner or proposer only views the link). A dashed
 * ring is yours but not in the Safe service yet (yellow: the upload failed), ! is a problem, a thin spinner still
 * loading. The details are in each mark's tooltip.
 */
/** The transaction that executed a Safe's row, when known: sent from this page, or read from its events or the service. */
function execTx(r: Row): Hex | undefined {
  if (r.execOk && r.execHash) return r.execHash
  if (r.executedAs?.ok && r.executedAs.hash.toLowerCase() === r.hash.toLowerCase()) return r.executedAs.tx
  return r.svcExecTx
}
/** That transaction in the chain's explorer; on a chain without one, its hash to copy. */
function txLink(r: Row) {
  const tx = execTx(r), explorer = chainOf(r.tx.chainId)?.explorer
  if (!tx) return nothing
  return explorer
    ? html`<a class="tx-link" data-tx=${tx} data-tip=${tx} href=${`${explorer}/tx/${tx}`} target="_blank" rel="noopener" @click=${(e: Event) => e.stopPropagation()}>View transaction ↗</a>`
    : html`<span class="tx-link" data-tx=${tx}><span class="mono" data-tip=${tx}>${short(tx)}</span>${copyButton(tx, 'Copy transaction hash')}</span>`
}
/** Every Safe executed: one check, drawn once, and nothing left to connect, sign or share. One Safe links its transaction here; several, on their rows. */
function executedView() {
  const one = S.rows.length === 1
  return html`<div class="executed" role="status">
    <svg class="big-check" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-15"/></svg>
    <div class="stack"><b>${one ? 'Executed' : `Executed all ${S.rows.length}`}</b>${one ? txLink(S.rows[0]) : nothing}</div>
  </div>`
}

function icon(r: Row, st: ReturnType<typeof status>) {
  if (r === S.current) return mark('now', r.phase ?? 'Working on this Safe')
  if (st.kind === 'executed') return mark('done', 'Executed', '✓') // done for everyone, whoever signed
  if (r.execHash) return mark('load', 'Executing…')
  if (st.kind === 'blocked') return mark('warn', st.detail ?? st.text, '!')
  if (r.uploadError) return mark('pending failed', r.uploadError)
  if (r.error) return mark('warn', r.error, '!')
  if (loadingRow(r)) return mark('load', 'Reading this Safe…')
  if (S.account && !isOwner(r, S.account) && S.delegations[`${S.account}:${r.tx.chainId}`] && !S.delegations[`${S.account}:${r.tx.chainId}`].data) return mark('load', 'Checking whether you can propose this…')
  if (!S.account) return mark('todo quiet', 'Connect a wallet to see what you can do here')
  if (r.proposing || (mine(r) && r.sigs[S.account.toLowerCase()].uploading)) return mark('pending', 'Uploading to the Safe service…')
  if (approving(r)) return r.unconfirmed?.[S.account.toLowerCase()] ? mark('pending failed', `Approval sent, not confirmed: ${r.unconfirmed[S.account.toLowerCase()]}`)
    : mark('pending', 'Approval sent: waiting for the chain to confirm it')
  if (mine(r)) return r.svc === 'ok' && !r.sigs[S.account.toLowerCase()].posted ? mark('pending', 'Signed, not in the Safe service yet')
    : mark('done', r.mode === 'onchain' ? 'You approved this on-chain' : r.mode === 'link' ? 'You signed this. Use Copy link to share.' : 'You signed this', '✓')
  if (proposedByMe(r)) return mark('done', 'You proposed this', '✓')
  if (canSign(r)) return mark('todo', r.mode === 'onchain' ? 'Needs your approval' : 'Needs your signature')
  if (canPropose(r)) return mark('todo', 'Not proposed yet: you can, as a proposer')
  return mark('idle', 'Nothing for you to do', '–')
}
const KIND_CLASS: Record<Kind, string> = { loading: 'muted', collecting: '', ready: 'good', waiting: 'muted', executed: 'good', blocked: 'bad', unknown: 'warn' }
/** A Safe's transaction queue in its wallet app, on chains with a Safe service. */
const queueLink = (tx: { chainId: number; safe: string }) => { const s = chainOf(tx.chainId)?.service; return s && `${s.app}/transactions/queue?safe=${s.prefix}:${tx.safe}` }
/**
 * "2/5" over one dash per signature the threshold needs, filled as they come in; outlined once proposed, before anyone signs.
 * Opens the Safe's queue, where there is one.
 */
function sigCount(r: Row, st: ReturnType<typeof status>) {
  const n = validSigs(r).length, t = r.threshold!, queue = r.mode === 'service' && queueLink(r.tx)
  const cls = n === 0 && r.proposed ? 'count proposed' : n >= t ? 'count full' : 'count', style = `--t: ${t}`
  const body = html`${st.text}<span class="dashes" aria-hidden="true">${Array.from({ length: t }, (_, i) => html`<i class=${i < n ? 'on' : ''}></i>`)}</span>`
  return queue
    ? html`<a class=${cls} style=${style} href=${queue} target="_blank" rel="noopener" data-tip=${st.detail ?? nothing} @click=${(e: Event) => e.stopPropagation()}>${body}</a>`
    : html`<span class=${cls} style=${style} data-tip=${st.detail ?? nothing}>${body}</span>`
}


/** Ready: Execute, queued once clicked; disabled, with the wallet's balance beside it, when that won't pay for the gas. */
/**
 * A Safe at its threshold keeps its count, full, beside what can be done with it: its own Execute, unless the card's
 * Execute step stands for it (`own` false: a fully signed link batch of one Safe to execute).
 */
function readyCell(r: Row, st: ReturnType<typeof status>, own = true) {
  const n = validSigs(r).length, t = r.threshold!
  const count = sigCount(r, { ...st, text: `${n}/${t}`, detail: `${n} of ${t} ${r.mode === 'onchain' ? 'approvals on-chain' : 'signatures'}: ready to execute` })
  if (S.execQueue.includes(r)) return html`${count} <i class="small muted">queued</i>`
  if (!S.account) return count
  const g = gasOf(r), sym = chainOf(r.tx.chainId)?.symbol ?? 'ETH'
  return html`${count}${own ? html` <button class="exec" ?disabled=${g.checking || g.low || S.signing} data-tip=${g.checking ? 'Checking gas…' : nothing}
    @click=${(e: Event) => { e.stopPropagation(); queueExecutions([r]) }}>Execute</button>` : nothing}${g.low ? html`<i class="small muted aside"
    data-tip=${g.need !== undefined ? `Needs about ${amount(g.need)} ${sym} for gas` : `Not enough ${sym} for gas`}>${amount(g.have ?? 0n)} ${sym}</i>` : nothing}`
}

const shareIconPaths = {
  // Action's choices (Tabler outline icons, MIT): owners, proposers, transaction; Safe API, private link, on-chain.
  owners: 'M5 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0 M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2 M16 3.13a4 4 0 0 1 0 7.75 M21 21v-2a4 4 0 0 0-3-3.85',
  proposers: 'M8 7a4 4 0 1 0 8 0a4 4 0 0 0-8 0 M6 21v-2a4 4 0 0 1 4-4h3.5 M18.42 15.61a2.1 2.1 0 0 1 2.97 2.97l-3.39 3.42h-3v-3l3.42-3.39z',
  braces: 'M7 4a2 2 0 0 0-2 2v3a2 3 0 0 1-2 3a2 3 0 0 1 2 3v3a2 2 0 0 0 2 2 M17 4a2 2 0 0 1 2 2v3a2 3 0 0 0 2 3a2 3 0 0 0-2 3v3a2 2 0 0 1-2 2',
  cloud: 'M6.657 18c-2.572 0-4.657-2.007-4.657-4.483c0-2.475 2.085-4.482 4.657-4.482c.393-1.762 1.794-3.2 3.675-3.773c1.88-.572 3.956-.193 5.444 1c1.488 1.19 2.162 3.007 1.77 4.769h.99c1.913 0 3.464 1.56 3.464 3.486c0 1.927-1.551 3.487-3.465 3.487h-11.878',
  lock: 'M5 13a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-10a2 2 0 0 1-2-2v-6z M11 16a1 1 0 1 0 2 0a1 1 0 0 0-2 0 M8 11v-4a4 4 0 1 1 8 0v4',
  cube: 'M21 16.008v-8.018a1.98 1.98 0 0 0-1-1.717l-7-4.008a2.016 2.016 0 0 0-2 0l-7 4.008c-.619.355-1 1.01-1 1.718v8.018c0 .709.381 1.363 1 1.717l7 4.008a2.016 2.016 0 0 0 2 0l7-4.008c.619-.355 1-1.01 1-1.718z M12 22v-10 M12 12l8.73-5.04 M3.27 6.96l8.73 5.04',
  link: 'M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2 M14 11a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2',
  signature: 'm21 17-2.156-1.868A.5.5 0 0 0 18 15.5v.5a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1c0-2.545-3.991-3.97-8.5-4a1 1 0 0 0 0 5c4.153 0 4.745-11.295 5.708-13.5a2.5 2.5 0 1 1 3.31 3.284 M3 21h18',
  paste: 'M9 5H6a2 2 0 0 0-2 2v13h15V7a2 2 0 0 0-2-2h-2 M9 3h6v4H9z M8 12h7 M8 16h5',
  submit: 'M4 12h15 M13 6l6 6-6 6',
  info: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z M12 11v5 M12 8h.01',
  check: 'm4 12 5 5L20 6',
  refresh: 'M20 5v5h-5 M19 10a7.5 7.5 0 1 0 .4 5',
  chain: 'm12 3 8 4-8 4-8-4z M4 12l8 4 8-4 M4 17l8 4 8-4',
  download: 'M12 4v11 M7 11l5 5 5-5 M5 20h14',
  plus: 'M12 5v14 M5 12h14',
  down: 'm6 9 6 6 6-6',
}
function shareIcon(name: keyof typeof shareIconPaths) {
  return html`<svg class="share-icon" viewBox="0 0 24 24" aria-hidden="true"><path d=${shareIconPaths[name]}/></svg>`
}
/** What's worth knowing but not worth a sentence on the page: an icon, the sentence in its tooltip. */
const info = (tip: string, more?: { href: string; text: string }) => html`<span class="info" tabindex="0" role="img" aria-label=${tip}
  data-tip=${tip} data-tip-href=${more?.href ?? nothing} data-tip-more=${more?.text ?? nothing}>${shareIcon('info')}</span>`

type StepAt = 'todo' | 'now' | 'done'
/** A step's number, a check once it's done. */
const stepMark = (n: number, state: StepAt) => html`<span class=${`step-n ${state}`} aria-hidden="true">${state === 'done' ? '✓' : n}</span>`
const SHARE_TIP = 'Signing sends nothing: your signature is only in this link and this browser. Send the link to the other signers, privately if the batch is private.'

/**
 * Everything needed to pass a link batch on fits in one toolbar. For someone who signs here the toolbar is the last of
 * three steps across the card (connect, sign, share the link), each with its action beneath it (`flow`: where each step
 * is, the sign step's action, and what goes under the steps): a signer used to the Safe service expects signing to be
 * the end. Who has signed, and adding signatures sent here, head the Safes below (`signersHead`).
 */
type Flow = { connect: StepAt; sign: StepAt; share: StepAt; signing: unknown; under: unknown }
/** Once a link batch has every signature it needs, two steps: connect, execute. Passing the link on is a tool beside them. */
type ExecFlow = { connect: StepAt; execute: StepAt; action: unknown }
function signaturePanel(needsSignature: boolean, flow?: Flow, exec?: ExecFlow) {
  const share = flow?.share
  const rows = S.rows, held = rows.reduce((n, r) => n + Object.keys(r.sigs).length, 0)
  const blocked = !S.urlReady || !!S.merging, long = S.urlReady && signedUrl().length > MAX_MESSAGE
  const sigLabel = held === 1 ? 'Copy signature' : 'Copy signatures'
  // What the link carries is what sets it apart from the button beside it, which copies the signatures alone.
  const linkTip = held ? `Copy link with ${held === 1 ? 'signature' : 'signatures'}` : 'Copy link'
  // Passing the link on is the next step once a connected signer has nothing left to sign. Until then it's one tool among
  // the others: connecting, or signing, stands out instead. What stands out on a signing page is always the same: the
  // one action needed now has a light running around its border, as Connect wallet does. Nothing there is filled.
  const next = exec ? false : share ? share === 'now' : !!S.account && !needsSignature && held > 0
  // Each tool is its icon, and its name is its tooltip. Used, its icon is a check for a moment.
  const tool = (cls: string, label: string, hint: string, icon: keyof typeof shareIconPaths, did: typeof S.shareCopied, click: () => void) =>
    html`<button class=${cls} aria-label=${label} data-tip=${S.shareCopied === did && did ? (did === 'file' ? 'Saved' : 'Copied') : hint} ?disabled=${blocked} @click=${click}>${shareIcon(S.shareCopied === did && did ? 'check' : icon)}</button>`
  const tools = html`<div class="signature-copy">
    ${tool(next && !long ? 'tool glint' : 'tool', 'Copy link', S.bar === 'behind' ? `${linkTip}. The address bar can't hold this batch: copy it here.` : linkTip, 'link', 'link', () => void copyShare(false))}
    ${long ? tool(next ? 'tool glint' : 'tool', 'Save as file', LONG_TIP, 'download', 'file', saveSigned) : nothing}
    ${held ? tool('tool ghost', sigLabel, `${sigLabel} only`, 'signature', 'signature', () => void copyShare(true)) : nothing}
  </div>`
  return html`<div class="signature-panel">
    ${flow ? html`<div class="flow">
      <div class=${`flow-step ${flow.connect}`}>
        <div class="flow-head">${stepMark(1, flow.connect)}<span class="step-label">Connect</span><i class=${flow.connect === 'done' ? 'flow-line done' : 'flow-line'} aria-hidden="true"></i></div>
        <div class="flow-act">${walletButton('card')}</div>
      </div>
      <div class=${`flow-step ${flow.sign}`}>
        <div class="flow-head">${stepMark(2, flow.sign)}<span class="step-label">Sign</span><i class=${flow.sign === 'done' ? 'flow-line done' : 'flow-line'} aria-hidden="true"></i></div>
        <div class="flow-act">${flow.signing}</div>
      </div>
      <div class=${`flow-step share-step ${flow.share}`}>
        <div class="flow-head">${stepMark(3, flow.share)}<span class="step-label">Share the link</span>${info(SHARE_TIP)}</div>
        <div class="flow-act">${tools}${flow.share === 'now' ? html`<span class="muted small">it holds your signature</span>` : nothing}</div>
      </div>
    </div>${flow.under}`
    : exec ? html`<div class="flow exec-flow">
      <div class=${`flow-step ${exec.connect}`}>
        <div class="flow-head">${stepMark(1, exec.connect)}<span class="step-label">Connect</span><i class=${exec.connect === 'done' ? 'flow-line done' : 'flow-line'} aria-hidden="true"></i></div>
        <div class="flow-act">${walletButton('card')}</div>
      </div>
      <div class=${`flow-step ${exec.execute}`}>
        <div class="flow-head">${stepMark(2, exec.execute)}<span class="step-label">Execute</span></div>
        <div class="flow-act">${exec.action}</div>
      </div>
      <div class="flow-tools">${tools}</div>
    </div>`
    : tools}
    <span class="sr-only" role="status">${S.shareCopied === 'link' ? 'Link copied' : S.shareCopied === 'signature' ? 'Signature data copied' : S.shareCopied === 'file' ? 'File saved' : ''}</span>
    ${rows.some(r => r.unsaved && Object.keys(r.sigs).length) ? html`<span class="small warn">Storage unavailable. Copy the link before closing.</span>` : nothing}
  </div>`
}

/**
 * Who has signed a link batch so far, heading its Safes: each owner once, with how many of the batch's transactions
 * when it isn't all of them, and the + that takes signatures sent here. How many each Safe has is on its own row, and
 * nowhere else.
 */
function signersHead() {
  const rows = S.rows, labels = S.batch?.labels ?? {}, me = S.account?.toLowerCase(), adding = S.adding || !!S.pasted.trim()
  const pending = rows.reduce((n, r) => n + (r.owners ? 0 : Object.keys(r.sigs).length), 0)
  const by = new Map<string, { owner: string; n: number }>()
  for (const r of rows) for (const x of validSigs(r)) { const k = x.owner.toLowerCase(), had = by.get(k); if (had) had.n++; else by.set(k, { owner: x.owner, n: 1 }) }
  const signers = [...by].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) =>
    html`<span class=${k === me ? 'signer me' : 'signer'}>${tapAddr(x.owner, labels)}${x.n < rows.length ? html`<span class="muted small" data-tip=${`Signed ${x.n} of ${rows.length} transactions`}>${x.n}/${rows.length}</span>` : nothing}</span>`)
  return html`<div class="signed-by">
    <div class="signed-head"><strong data-tip="Signatures this browser has for this batch">Signed by</strong>
      ${signers.length ? html`<span class="signers" role="group" aria-label="Signed by" aria-live="polite">${signers}</span>` : pending ? nothing : html`<span class="muted">nobody yet</span>`}
      ${pending ? html`<span class="small warn">Owner check pending · ${plural(pending, 'signature')}</span>` : nothing}
      <button class=${adding ? 'ghost tool on' : 'ghost tool'} aria-expanded=${adding} aria-label="Add signatures" data-tip="Add signatures sent to you: paste a link or a signature. Opening a signed link in this browser adds them too." @click=${addSignatures}>${shareIcon('plus')}</button>
    </div>
    ${adding ? html`<div class="signature-input">
      ${shareIcon('paste')}
      <textarea rows="1" aria-label="Paste a link or signature" placeholder="Paste a link or signature" autocapitalize="off" autocomplete="off" spellcheck="false" .value=${live(S.pasted)}
        @paste=${receivePaste}
        @input=${signatureInput}
        @keydown=${(e: KeyboardEvent) => { if (e.key === 'Escape') addSignatures(); else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void pasteSigned() } }}></textarea>
      ${S.pasted.trim() ? html`<button class="ghost submit-sigs" aria-label="Add" data-tip="Add" @click=${pasteSigned}>${shareIcon('submit')}</button>` : nothing}
    </div>` : nothing}
    <div class="sync-status small" role="status">${S.merging ? busyLine('Syncing…') : html`${S.mergeAdded ? html`<span class="merge-note good">✓ ${plural(S.mergeAdded, 'signature')} added</span>` : nothing}${S.mergeNote ? html`<span class=${S.mergeError ? 'merge-note bad' : 'merge-note'}>${S.mergeNote}</span>` : nothing}`}</div>
  </div>`
}

function progressView() {
  // An owner's work is signing (or approving on-chain: sent counts as done, the chain confirms it); a proposer's is
  // proposing what nobody has proposed yet.
  const mode = S.batch ? signingOf(S.batch) : 'service', onchain = mode === 'onchain'
  const [sign, signedWord, signing] = onchain ? ['approve', 'approved', 'Approving'] : ['sign', 'signed', 'Signing']
  const isDone = (r: Row) => mine(r) || approving(r)
  const signs = S.account ? S.rows.filter(r => isDone(r) || canSign(r)) : []
  const proposals = S.account ? S.rows.filter(r => proposedByMe(r) || canPropose(r)) : []
  const yours = [...signs, ...proposals]
  const signed = signs.filter(isDone).length, proposed = proposals.filter(proposedByMe).length
  const done = signed + proposed, remaining = yours.length - done
  const both = signs.length > 0 && proposals.length > 0
  const action = [signs.length - signed && `${sign} ${signs.length - signed}`, proposals.length - proposed && `propose ${proposals.length - proposed}`].filter(Boolean).join(', ').replace(/^./, c => c.toUpperCase())
  const progress = [signs.length && `${signedWord} ${signed} of ${signs.length}`, proposals.length && `proposed ${proposed} of ${proposals.length}`].filter(Boolean).join(', ')
  const working = both ? 'Signing and proposing' : proposals.length ? 'Proposing' : signing
  const finished = both ? `Signed ${signs.length}, proposed ${proposals.length}` : `${proposals.length ? 'Proposed' : signedWord.replace(/^./, c => c.toUpperCase())} all ${yours.length}`
  const confirming = S.rows.filter(approving).length
  const involved = !!S.account && S.rows.some(r => isOwner(r, S.account) || isDelegate(r, S.account!))
  const reading = S.rows.filter(loadingRow).length, read = S.rows.length - reading
  const lookingUp = S.account && S.rows.some(r => { const lookup = S.delegations[`${S.account}:${r.tx.chainId}`]; return lookup && !lookup.data })
  const waitText = reading ? `Reading ${read} of ${S.rows.length} Safes` : lookingUp ? 'Checking proposer access…' : ''
  // Nothing found for you yet, and still reading: too early to say there's nothing, so the card shows the reading line alone.
  const undecided = !yours.length && !!waitText
  const queueable = S.rows.filter(r => executable(r) && r !== S.current && !S.execQueue.includes(r))
  const checkingGas = S.rows.some(r => status(r).kind === 'ready' && S.account && gasOf(r).checking)
  const executed = S.rows.filter(r => status(r).kind === 'executed').length
  const busy = S.signing || S.executing || S.waiting
  const pending = (r: Row) => (r.svc === 'ok' ? unshared(r) : [])
  const uploading = S.rows.reduce((n, r) => n + pending(r).filter(x => x.uploading).length, 0) + S.rows.filter(r => r.proposing).length
  const notUploaded = S.rows.reduce((n, r) => n + pending(r).filter(x => !x.uploading).length, 0)
  const manual = S.rows.filter(r => r.svc === 'none' && needsWork(r) && Object.keys(r.sigs).length)
  // A link batch is three steps for whoever signs here, and the last is the one that's missed: connect, sign, then share
  // the link.
  // Shown before a wallet is connected too, while signatures are still wanted: most who open a signing link then are
  // there to sign.
  // Signatures are wanted while a Safe has fewer than its threshold, or will be: one still being read whose link held no
  // signature for it. A Safe read before its link's signatures count could be either, so the steps wait for it.
  const wanted = S.rows.some(r => { const k = status(r).kind; return k === 'collecting' || ((k === 'loading' || k === 'unknown') && !Object.keys(r.sigs).length) })
  const execStep = fullySigned()
  const stepped = mode === 'link' && wanted && (S.account ? yours.length > 0 || undecided : true)
  // One thing to sign needs no bar beside its step's mark.
  const bar = stepped && yours.length < 2 ? nothing : html`<div class="bar"><i style=${`width:${yours.length ? Math.round((done / yours.length) * 100) : 0}%`}></i></div>`
  const cur = S.current
  const signingNow = cur ? html`<div class="current">
        <div class="spaced"><b>${chainName(cur.tx.chainId)}</b>${addr(cur.tx.safe)}<span class="muted">nonce ${cur.tx.nonce}</span><span class="muted">${cur.phase ?? ''}</span></div>
        <div class="hashes"><span class="muted">safeTxHash</span><span class="mono">${cur.hash}</span></div>
        ${cur.mode === 'onchain' ? html`
        <div class="hashes"><span class="muted">transaction</span><span>approveHash(safeTxHash) on this Safe, from your account${cur.approveCost !== undefined ? `: about ${amount(cur.approveCost)} ${chainOf(cur.tx.chainId)?.symbol ?? 'ETH'} in gas` : ''}. It's public and stays on-chain.</span></div>
        <div class="hashes"><span class="muted">what it approves</span>${steps(cur.tx, S.batch?.labels ?? {})}</div>` : html`
        <div class="hashes"><span class="muted">domain hash</span><span class="mono">${domainHash(cur.tx)}</span></div>
        <div class="hashes"><span class="muted">message hash</span><span class="mono">${messageHash(cur.tx)}</span></div>`}
      </div>` : nothing
  // The sign step's action, beneath its name: a Sign that waits for a wallet, the run under way, Sign, or that it's done.
  const flow: Flow | undefined = !stepped ? undefined : {
    connect: S.account ? 'done' : 'now',
    sign: !S.account ? 'todo' : yours.length && !remaining ? 'done' : 'now',
    share: !yours.length || remaining ? 'todo' : owed() ? 'now' : 'done',
    signing: !S.account || undecided ? html`<button disabled>Sign</button>`
      : S.signing ? html`<b>${working} ${Math.min(done + 1, yours.length)} of ${yours.length}</b><button @click=${() => stop()}>Pause</button>`
      : remaining ? html`<button class="glint" @click=${signAll} ?disabled=${busy}>${S.waiting ? 'Waiting for wallet…' : action}</button>${done ? html`<span class="muted small">${progress.replace(/^./, c => c.toUpperCase())}</span>` : nothing}`
      : html`<span class="done-msg">${finished}</span>`,
    under: !S.account ? nothing : S.signing ? html`${bar}${signingNow}` : remaining || yours.length ? bar : nothing,
  }
  // Fully signed: executing is what's left, for anyone with a wallet and gas. The step stands for every Safe that can go
  // now; one at a time, each on its own network.
  const allExecuted = executed > 0 && executed === S.rows.length
  const exec: ExecFlow | undefined = !execStep || allExecuted ? undefined : {
    connect: S.account ? 'done' : 'now',
    execute: S.account ? 'now' : 'todo',
    action: !S.account ? html`<button disabled>Execute</button>`
      : S.executing ? html`${busyLine('Executing…')}<button @click=${() => stop()}>Stop</button>`
      : !queueable.length && S.rows.some(r => r.execHash) ? busyLine('Executing…')
      : html`<button class=${queueable.length && !busy ? 'glint' : nothing} ?disabled=${!queueable.length || busy}
          data-tip=${queueable.length ? nothing : checkingGas ? 'Checking gas…' : 'Nothing can execute yet: each Safe\'s row says why'}
          @click=${() => queueExecutions(queueable)}>${S.waiting ? 'Waiting for wallet…' : `Execute${queueable.length > 1 ? ` ${queueable.length}` : ''}`}</button>${executed ? html`<span class="muted small">Executed ${executed} of ${S.rows.length}</span>` : nothing}`,
  }
  return html`
  ${allExecuted ? executedView() : flow ? signaturePanel(remaining > 0, flow) : exec ? signaturePanel(false, undefined, exec) : html`
    ${!S.account ? html`<div>${walletButton('card')}</div>`
    : S.signing ? html`<div class="row"><b class="grow">${working} ${Math.min(done + 1, yours.length)} of ${yours.length}</b><button @click=${() => stop()}>Pause</button></div>
      ${bar}
      ${signingNow}`
    : remaining ? html`<div class="row">
        <span class="grow">${progress.replace(/^./, c => c.toUpperCase())}</span>
        <button class="glint" @click=${onchain ? approveAll : signAll} ?disabled=${busy}>${S.waiting ? 'Waiting for wallet…' : action}</button>
      </div>${bar}`
    : yours.length ? html`<div class="row">
        <span class="done-msg grow">✓ ${finished}${(uploading && !notUploaded) || confirming ? html` <span class="muted small">${confirming ? 'confirming…' : 'uploading…'}</span>` : nothing}</span>
        ${notUploaded ? html`<button @click=${refresh}>Retry upload (${notUploaded})</button>` : nothing}
        ${manual.length ? html`<button @click=${() => copy(exportSigs())}>Copy signatures for ${manual.map(r => chainChip(r.tx.chainId))}</button>` : nothing}
      </div>${bar}`
    : undecided ? nothing
    : html`<div class="muted">${involved ? `Nothing left for you to ${sign}` : 'Not an owner of these Safes'}</div>`}
    ${mode === 'link' ? signaturePanel(remaining > 0) : nothing}`}
  ${!allExecuted && (mode !== 'link' || waitText || (!exec && (executed || queueable.length || S.executing))) ? html`<div class="row small">
    <div class="grow stack">
      ${waitText ? busyLine(waitText) : nothing}
      ${(mode !== 'link' || executed) && !exec ? html`<span class="muted">Executed ${executed} of ${S.rows.length}</span>` : nothing}
    </div>
    ${queueable.length && !S.signing && !exec ? html`<button ?disabled=${checkingGas} @click=${() => queueExecutions(queueable)}>Queue all executions</button>` : nothing}
    ${S.executing && !exec ? html`<button @click=${() => stop()}>Stop</button>` : nothing}
    ${mode !== 'link' ? html`<button class="ghost" aria-label="Refresh" data-tip="Read every Safe again" @click=${refresh} ?disabled=${busy}>↻</button>` : nothing}
  </div>` : nothing}
  ${!storageOk ? html`<div class="notice">This browser can't save signatures</div>` : nothing}
  ${S.notice ? html`<div class="notice" role="status">${S.notice}</div>` : nothing}
  ${mode === 'link' && S.manualCopy ? html`<div class="row small"><span class="grow">Clipboard unavailable. Select and copy the text below.</span>
    <button class="ghost" aria-label="Dismiss manual copy" @click=${() => { S.manualCopy = ''; update() }}>×</button></div><textarea readonly aria-label="Text to copy" .value=${S.manualCopy === 'link' ? signedUrl() : rawSignatureText(S.batch!, proofs(S.rows))} @focus=${(e: Event) => (e.target as HTMLTextAreaElement).select()} @copy=${() => { toSend(false); update() }}></textarea>` : nothing}`
}

function batchView() {
  if (S.loadError) return html`<section class="card"><div class="errors">${S.loadError}</div><button @click=${() => { location.hash = ''; S.mode = 'compose'; update() }}>New batch</button></section>`
  const b = S.batch!, mode = signingOf(b), app = mode === 'service'
  return html`
  <section class="card">
    <div class="row">
      <span class="grow muted">${b.title}</span>
      ${app ? nothing : html`<span class="method muted small">${SIGNING_TEXT[mode].status}${info(SIGNING_TEXT[mode].signer)}</span>`}
      <span class="fingerprint" tabindex="0" data-tip=${`Fingerprint of every transaction in this link${app ? '' : ', and how it collects approvals'}. Confirm it with whoever sent it.`}>${S.id}</span>
      <button class="ghost" @click=${edit}>Edit</button>
    </div>
    ${reviewView(b.txs, b.labels)}
  </section>

  <section class="card sticky">${progressView()}</section>

  <section class="card">
    ${mode === 'link' ? signersHead() : nothing}
    <div class="scroll"><table class="list"><tbody>${S.rows.map((r, _, all) => {
      const st = status(r)
      const own = !(fullySigned() && all.filter(x => status(x).kind === 'ready').length < 2) // else the card's Execute is it
      const link = safeLink(r.tx, r.proposed ? r.hash : undefined, app)
      // While a Safe is being read, its count and conflicts may be about to change, so they wait (its mark spins).
      const reading = loadingRow(r) && r !== S.current
      const conflict = !reading && r.others.some(o => !o.isExecuted) && needsWork(r)
      const conflictText = `Another transaction is queued at nonce ${r.tx.nonce}`
      const toggle = () => { r.open = !r.open; update() }
      return html`<tr class=${`click ${r === S.current ? 'active' : ''} ${st.kind === 'executed' ? 'done' : ''}`} @click=${toggle}>
        <td class="ico-cell">${icon(r, st)}</td>
        <td>${chainChip(r.tx.chainId)}</td>
        <td><span class="safe-cell">${safeAddr(r.tx.chainId, r.tx.safe, b.labels, app)}<span class="muted mono nonce" data-tip="The Safe nonce this transaction is signed for">nonce ${r.tx.nonce}</span></span></td>
        <td class="grow-cell">
          ${reading && st.kind !== 'unknown' ? nothing : r === S.current && r.phase ? html`<i class="small">${r.phase}…</i>` : st.kind === 'collecting' ? sigCount(r, st) : st.kind === 'ready' ? readyCell(r, st, own)
          : st.kind === 'executed' ? (all.length > 1 ? txLink(r) : nothing) : r.execHash ? html`<i class="small muted">${st.text}</i>` : html`<span class=${KIND_CLASS[st.kind]} data-tip=${st.detail ?? nothing}>${st.text}</span>`}
          ${conflict ? html`<span class="small warn aside" role="img" aria-label=${conflictText} data-tip=${conflictText}>⚠</span>` : nothing}
          ${S.account && r.unconfirmed?.[S.account.toLowerCase()] ? html`<div class="small"><span class="warn">Your approval isn't confirmed: ${r.unconfirmed[S.account.toLowerCase()]}.</span>
            Refresh looks again. <button class="ghost" data-tip="Only if your wallet shows the approval was dropped or replaced: approving again costs gas again" @click=${(e: Event) => { e.stopPropagation(); letGo(r) }}>It was dropped: approve again</button></div>` : nothing}
        </td>
        <td class="row-actions">
          <button class="ghost refresh" aria-label=${`Read ${chainName(r.tx.chainId)} again`} data-tip="Read this Safe again" ?disabled=${reading || S.signing || S.executing || S.waiting}
            @click=${(e: Event) => { e.stopPropagation(); refreshRow(r) }}>↻</button>
          ${disclose(!!r.open, `Details for ${chainName(r.tx.chainId)}`, toggle)}
        </td>
      </tr>
      ${r.open ? html`<tr class="details"><td></td><td colspan="4">
        <div class="actions-detail">${steps(r.tx, b.labels)}</div>
        <div class="kv">
          <span>network</span><span>${chainName(r.tx.chainId)} <span class="muted">(chain ${r.tx.chainId})</span></span>
          <span>Safe</span>${copyable(r.tx.safe, 'Copy address')}
          <span>nonce</span><span><span class="mono">${r.tx.nonce}</span>${conflict ? html` <span class="warn">Another transaction is queued at this nonce</span>` : nothing}
            ${st.kind === 'unknown' && r.chainNonce !== undefined && r.chainNonce > r.tx.nonce ? html` <span class="warn">${st.detail}</span>` : nothing}</span>
          <span>to</span>${copyable(r.tx.to, 'Copy address')}
          <span>value</span><span class="mono">${r.tx.value} wei</span>
          <span>operation</span><span>${r.tx.operation === 1 ? 'DELEGATECALL (1)' : 'CALL (0)'}</span>
          <span>data</span><span><span class="mono wrap">${r.tx.data}</span>${copyButton(r.tx.data, 'Copy data')}${app ? html` <a class="nowrap" href=${`https://safe.eth.sh/calldata-decoder?calldata=${encodeURIComponent(r.tx.data)}`} target="_blank" rel="noopener noreferrer" title="Decode in ETH.sh">View on ETH.sh ↗</a>` : nothing}</span>
          <span>gas and refund</span><span class="fields">${[['safeTxGas', '0'], ['baseGas', '0'], ['gasPrice', '0'], ['gasToken', ZERO], ['refundReceiver', ZERO]].map(([k, v]) =>
            html`<span><span class="muted">${k}</span> <span class="mono" data-tip=${v.length > 12 ? v : nothing}>${short(v)}</span></span>`)}</span>
          <span>safeTxHash</span>${copyable(r.hash, 'Copy safeTxHash')}
          <span>domain hash</span>${copyable(domainHash(r.tx), 'Copy domain hash')}
          <span>message hash</span>${copyable(messageHash(r.tx), 'Copy message hash')}
          ${mode === 'link' && S.rows.length === 1 ? nothing /* the card's head lists them */ : html`<span>${mode === 'onchain' ? 'approved by' : 'signed by'}</span><span>${validSigs(r).map(x => html`<div>${addr(x.owner)}${r.svc === 'ok' && !x.posted ? html` <span class="warn">not uploaded</span>` : nothing}</div>`)}</span>`}
          ${r.svc === 'none' && needsWork(r) ? html`<span>add signatures</span><span class="row">
            <textarea class="grow mono small" rows="1" aria-label="Paste signatures" placeholder="Signatures copied from another signer" .value=${live(S.pasted)} @input=${(e: any) => { S.pasted = e.target.value; update() }}></textarea>
            <button @click=${importSigs} ?disabled=${!S.pasted.trim()}>Add</button>
          </span>` : nothing}
          ${link ? html`<span>open in</span><span><a href=${link} target="_blank" rel="noopener">${app && chainOf(r.tx.chainId)?.service ? 'Safe{Wallet}' : 'explorer'}</a>${r.execHash ? html`<a class="aside" href=${`${chainOf(r.tx.chainId)?.explorer}/tx/${r.execHash}`} target="_blank" rel="noopener">execution</a>` : nothing}</span>` : nothing}
        </div>
      </td></tr>` : nothing}`
    })}</tbody></table></div>
  </section>`
}

// ---------------------------------------------------------------- settings & shell

/** Tries an endpoint from this browser, so CORS is tested for real. Returns what's wrong, or nothing. */
async function tryUrl(url: string, init: RequestInit, wrong: (j: any) => string | undefined): Promise<string | undefined> {
  if (!/^https?:\/\/[^\s/]+/.test(url)) return 'Not a URL'
  if (location.protocol === 'https:' && url.startsWith('http:') && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) return 'Use https:// (this page is https, so the browser blocks http://)'
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) })
    return res.ok ? wrong(await res.json().catch(() => null)) : `It answered ${res.status}`
  } catch (e) { return (e as Error).name === 'TimeoutError' ? 'No answer in 8 seconds' : 'No answer: unreachable, or the browser blocked it (CORS)' }
}
const checkRpc = (url: string, id: number) => tryUrl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) },
  j => (j?.result === undefined ? 'Not a JSON-RPC endpoint' : Number(j.result) !== id ? `That's chain ${Number(j.result)}, not ${id}` : undefined))
const checkService = (url: string) => tryUrl(`${url}/api/v1/about/`, {}, j => (j?.name === 'Safe Transaction Service' ? undefined : 'Not a Safe Transaction Service'))

const checking = new Set<Promise<unknown>>()
/** The endpoint a chain uses unless overridden: its first public RPC, or its Safe service. */
const defaultEndpoint = (kind: Endpoint, id: number) => { const c = CHAINS.find(c => c.id === id); return kind === 'rpc' ? c?.rpcs[0] : c?.service?.url }
// Settings save themselves: a field that holds a whole URL saves when you pause typing, and leaving it (or Enter, or
// closing Settings) saves whatever it holds, an empty field included.
const pauses: Record<string, ReturnType<typeof setTimeout>> = {}
function typed(kind: Endpoint, id: number, text: string) {
  const key = `${kind}:${id}`
  S.edits[key] = { text, state: 'typing' }
  clearTimeout(pauses[key])
  if (/^https?:\/\/[^\s/]+\.[^\s/]{2,}/.test(text.trim())) pauses[key] = setTimeout(() => saveEndpoint(kind, id, text), 700)
}
/** Saves an override once it works from here; an empty field, or the default typed back in, goes back to the default. */
async function saveEndpoint(kind: Endpoint, id: number, text: string) {
  const key = `${kind}:${id}`, url = kind === 'service' ? text.trim().replace(/\/+$/, '').replace(/\/api$/, '') : text.trim()
  const done = (edit?: Edit) => { if (edit) S.edits[key] = edit; else delete S.edits[key]; update() }
  clearTimeout(pauses[key])
  const now = S.edits[key]
  if (now && now.text === text && now.state !== 'typing') return // already being checked, saved or refused as it stands
  if (!url || url === defaultEndpoint(kind, id)) {
    if (S.settings[kind][id] !== undefined) { delete S.settings[kind][id]; applySettings(); S.settingsChanged = true }
    return done()
  }
  if (url === S.settings[kind][id]) return done()
  done({ text, state: 'checking' })
  const check = kind === 'rpc' ? checkRpc(url, id) : checkService(url)
  checking.add(check)
  const wrong = await check
  checking.delete(check)
  if (S.edits[key]?.text !== text) return // changed again meanwhile
  if (wrong) return done({ text, state: 'bad', note: wrong })
  S.settings[kind][id] = url; applySettings(); S.settingsChanged = true
  done({ text: url, state: 'saved' })
}

function resetChain(id: number) {
  delete S.settings.rpc[id]; delete S.settings.service[id]; delete S.edits[`rpc:${id}`]; delete S.edits[`service:${id}`]
  if (!CHAINS.some(c => c.id === id)) S.openChain = S.addingChain = null
  applySettings(); S.settingsChanged = true; update()
}

/** Settings is a page of its own: a history entry, so the browser's Back closes it too. */
function openSettings() {
  history.pushState({ ...history.state, settings: true }, '', location.href)
  S.settingsOpen = true; S.settingsChanged = false; update(); scrollTo(0, 0)
}
/** Closing saves what's still being typed and waits for its check: it closes once saved, or stays open to say what's wrong. */
async function closeSettings() {
  for (const [key, e] of Object.entries(S.edits)) if (e.state === 'typing') saveEndpoint(key.split(':')[0] as Endpoint, Number(key.split(':')[1]), e.text)
  if (checking.size) {
    S.closing = true; update(); await Promise.all(checking); S.closing = false
    if (Object.values(S.edits).some(e => e.state === 'bad')) return update()
  }
  if (history.state?.settings) history.back(); else settingsClosed()
}
// Escape closes Settings, except while it's clearing the chain search.
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && S.settingsOpen && !(e.target instanceof HTMLInputElement && e.target.type === 'search' && e.target.value)) closeSettings()
})
function settingsClosed() {
  S.settingsOpen = false; S.edits = {}; S.openChain = S.addingChain = null
  if (S.settingsChanged && S.mode === 'batch') refresh() // read every Safe again through the new endpoints
  if (S.settingsChanged && S.mode === 'proposers') loadProposers(true)
  S.settingsChanged = false; update()
}

/** The URL in use, as plain text: the override if there is one, else the default. A line below only while it matters. */
function endpointField(kind: Endpoint, id: number) {
  const e = S.edits[`${kind}:${id}`], value = S.settings[kind][id] ?? defaultEndpoint(kind, id) ?? ''
  return html`<label class="endpoint">
    <span class="small muted">${kind === 'rpc' ? 'RPC' : 'Safe Transaction Service'}</span>
    <input class="mono small" spellcheck="false" autocomplete="off" placeholder=${kind === 'rpc' ? 'https://…' : 'None'}
      .value=${live(e?.text ?? value)} @input=${(ev: any) => typed(kind, id, ev.target.value)} @change=${(ev: any) => saveEndpoint(kind, id, ev.target.value)}>
    ${e?.state === 'checking' ? html`<span class="small muted">Checking…</span>`
    : e?.state === 'bad' ? html`<span class="small bad">${e.note}</span>`
    : e?.state === 'saved' ? html`<span class="small good">Saved</span>` : nothing}
  </label>`
}

function settingsView() {
  const known = new Set(CHAINS.map(c => c.id)), custom = (id: number) => !!(S.settings.rpc[id] || S.settings.service[id])
  const added = [...new Set([...Object.keys(S.settings.rpc), ...Object.keys(S.settings.service)].map(Number))].filter(id => !known.has(id))
  const ids = [...known, ...added, ...(S.addingChain && !known.has(S.addingChain) && !added.includes(S.addingChain) ? [S.addingChain] : [])]
  const q = S.chainQuery.trim().toLowerCase(), customized = ids.filter(custom).length
  const matches = (id: number) => { const c = CHAINS.find(c => c.id === id); return !q || String(id) === q || !!c && (c.short.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)) }
  const shown = ids.filter(id => matches(id) && (!S.customOnly || custom(id) || id === S.addingChain))
  const addable = /^[1-9]\d{0,15}$/.test(q) && !ids.includes(Number(q))
  const row = (id: number) => {
    const c = CHAINS.find(c => c.id === id), open = S.openChain === id, name = c?.name ?? `Chain ${id}`
    const toggle = () => { S.openChain = open ? null : id; update() }
    return html`<tr class="click" @click=${toggle}>
      <td>${chainChip(id)}</td>
      <td class="grow-cell">${name}</td>
      <td>${custom(id) ? html`<span class="badge">${c ? 'Custom' : 'Added'}</span>` : nothing}</td>
      <td>${disclose(open, `Settings for ${name}`, toggle)}</td>
    </tr>
    ${open ? html`<tr class="details"><td colspan="4">
      ${endpointField('rpc', id)}
      ${endpointField('service', id)}
      ${custom(id) ? html`<button class="ghost" @click=${() => resetChain(id)}>${c ? 'Reset to default' : 'Remove'}</button>` : nothing}
    </td></tr>` : nothing}`
  }
  return html`<section class="card">
    <div class="row"><h2 class="grow">Settings</h2>
      <button class="ghost close" aria-label="Close settings" data-tip=${S.closing ? 'Checking your last change…' : 'Close'} ?disabled=${S.closing} @click=${closeSettings}>
        ${S.closing ? html`<i class="spin"></i>` : html`<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`}
      </button>
    </div>
    <label class="endpoint">
      <span class="small muted">Safe API key</span>
      <input class="mono small" spellcheck="false" autocomplete="off" placeholder="Optional: raises Safe's rate limits" .value=${live(S.settings.apiKey)}
        @input=${(e: any) => { S.settings.apiKey = e.target.value; applySettings(); S.settingsChanged = true }}>
    </label>
    <div class="row">
      <input class="grow" type="search" placeholder="Search chains" aria-label="Search chains" .value=${live(S.chainQuery)} @input=${(e: any) => { S.chainQuery = e.target.value; update() }}>
      ${customized ? html`<button class=${`pick text ${S.customOnly ? 'on' : ''}`} aria-pressed=${S.customOnly} @click=${() => { S.customOnly = !S.customOnly; update() }}>Customized ${customized}</button>` : nothing}
    </div>
    <div class="scroll"><table class="list"><tbody>${shown.map(row)}</tbody></table></div>
    ${addable ? html`<div><button class="ghost" @click=${() => { S.addingChain = S.openChain = Number(q); S.customOnly = false; update() }}>+ Add chain ${q}</button></div>`
    : !shown.length ? html`<div class="small muted">No chain matches "${S.chainQuery.trim()}"</div>` : nothing}
    ${customized ? html`<div class="row"><span class="grow"></span><button class="ghost" @click=${() => { S.settings.rpc = {}; S.settings.service = {}; S.edits = {}; S.addingChain = null; applySettings(); S.settingsChanged = true; update() }}>Reset all to defaults</button></div>` : nothing}
  </section>`
}

/** Connected: the address (with copy) and Disconnect. Otherwise the wallets this browser has. */
const walletMenu = () => html`<div class="menu" role="menu">${S.account
  ? html`<div class="row">${addr(S.account)}</div><button class="ghost" role="menuitem" @click=${disconnect}>Disconnect</button>`
  : S.wallets.length ? S.wallets.map(w => html`<button class="ghost" role="menuitem" @click=${() => connect(w)}><img src=${w.info.icon} alt="">${w.info.name}</button>`)
  : html`<div class="muted small">No browser wallet found</div>`}</div>`

/** Connect, the connected account, and Disconnect, in the header. A signing link's progress card and Proposers also offer Connect. */
function walletButton(at: MenuAt = 'header') {
  return html`<span class=${at === 'card' ? 'wallet in-card' : 'wallet'}>
    ${S.account
      ? html`<button class="account" aria-haspopup="menu" aria-expanded=${S.walletMenu === at} @click=${() => { S.walletMenu = S.walletMenu === at ? false : at; update() }}><i class="dot"></i><span class="mono">${short(S.account)}</span></button>`
      : html`<button class=${at === 'header' ? nothing : 'glint'} aria-haspopup="menu" aria-expanded=${S.walletMenu === at} @click=${() => connect(undefined, at)}>Connect wallet</button>`}
    ${S.walletMenu === at ? walletMenu() : nothing}
  </span>`
}

function view(): TemplateResult {
  return html`
  <header>
    <a class="brand grow" href=${location.pathname + location.search} @click=${(e: Event) => { e.preventDefault(); if (S.mode === 'compose') return void (S.stage > 1 && goTo(1)); if (S.mode === 'proposers') return leaveProposers(1); history.pushState({ stage: 1 }, '', location.pathname + location.search); route() }}>Safe Sync</a>
    ${S.settingsOpen ? nothing : html`<button class="ghost icon-btn" aria-label="Settings" data-tip="Settings" @click=${openSettings}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
    </button>`}
    ${walletButton()}
  </header>
  <main class=${S.settingsOpen || S.mode !== 'batch' ? 'narrow' : ''}>${S.settingsOpen ? settingsView() : S.mode === 'batch' ? batchView() : S.mode === 'proposers' ? html`${stageBar(2, true)}${proposersView()}` : composeView()}</main>
  ${S.dropping ? html`<div class="drop-over" aria-hidden="true"><span>${shareIcon('download')}Drop to open</span></div>` : nothing}`
}

function route() {
  const h = location.hash.slice(1)
  const file = !h && typeof history.state?.file === 'string' ? history.state.file : undefined
  if (file && file === activeFile && S.mode === 'batch') return update()
  if (file && filePages.has(file)) return void openBatch(filePages.get(file)!)
  activeFile = undefined
  if (S.mode === 'batch') { opened++; stop() } // whatever was running for the batch shown stops with it
  if (h.startsWith('proposers')) return void openProposers(h)
  if (h) return void openBatch(h)
  S.mode = 'compose'; S.errors = file ? ['Drop your saved batch file on the page again to resume.'] : []
  S.stage = ([1, 2, 3].includes(history.state?.stage) ? history.state.stage : 1) as Stage
  update()
  Promise.all([S.found.length ? null : lookupAll(), restoreSource()]).then(resume)
}
// Leaving a link fires both events: each one handles its own direction, so a move routes once.
window.addEventListener('hashchange', () => { if (location.hash) route() })
window.addEventListener('popstate', () => {
  if (S.settingsOpen && !history.state?.settings) settingsClosed()
  S.settingsOpen = !!history.state?.settings
  if (!location.hash) route(); else update()
})
// Signatures are kept in localStorage and re-uploaded on the next visit; only warn mid-session, while a proposal
// (whose signature isn't kept) is still uploading, or while a link batch's signature made here hasn't been copied:
// nobody else has it until its link is sent.
window.addEventListener('beforeunload', e => { if (S.signing || S.executing || S.waiting || S.proposerRun || S.rows.some(r => r.proposing) || owed()) e.preventDefault() })
route()
