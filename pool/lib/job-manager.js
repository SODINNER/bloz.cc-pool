// Maintains the current block template + per-job extranonce assignment.
// Workers each receive a unique extranonce slice so their nonce search spaces
// don't collide.

import { BitcoindRpc } from './rpc.js';
import { seedHashForHeight } from './seed.js';
import { bitsToTargetHex } from './target.js';
import { buildCoinbase } from './coinbase.js';
import { merkleRoot, serializeHeader, serializeBlock } from './block.js';
import { hx } from './encoding.js';
import { randomBytes } from 'node:crypto';

export class JobManager {
    /**
     * @param {Object} opts
     * @param {BitcoindRpc} opts.rpc
     * @param {Buffer} [opts.scriptPubKey]    legacy single-output fallback
     * @param {Function} [opts.composePayouts] (job) => Array<{scriptPubKey, value, address?}>
     *                                         called once per composeWork — return the coinbase
     *                                         output list (must sum to coinbasevalue). If null,
     *                                         single-output `scriptPubKey` mode is used.
     * @param {number} [opts.refreshMs=10000]
     * @param {number} [opts.rebroadcastMs=0] If > 0, the same template is re-issued with a new
     *                                         job.id every rebroadcastMs ms via `onRebroadcast`.
     *                                         Use this so each worker periodically gets a fresh
     *                                         coinbase reflecting the *current* round state — not
     *                                         the round state from when they first connected.
     * @param {Function} [opts.onNewJob]      Called on chain-tip changes (height/prevhash differ).
     * @param {Function} [opts.onRebroadcast] Called on same-template rebroadcast — caller should
     *                                         re-issue jobs to all workers but NOT reset round
     *                                         state or clear in-flight workCache entries.
     * @param {string} [opts.tag='/bz-pool/']
     */
    constructor({
        rpc, scriptPubKey, composePayouts = null,
        refreshMs = 10000, rebroadcastMs = 0,
        onNewJob = () => {}, onRebroadcast = () => {},
        tag = '/bz-pool/',
    }) {
        this.rpc = rpc;
        this.scriptPubKey = scriptPubKey;
        this.composePayouts = composePayouts;
        this.refreshMs = refreshMs;
        this.rebroadcastMs = rebroadcastMs;
        this.onNewJob = onNewJob;
        this.onRebroadcast = onRebroadcast;
        this.tag = tag;

        this.current = null;       // latest job snapshot
        this._jobSeq = 0;
        this._timer = null;
        this._rebroadcastTimer = null;
        this._gbtFailStreak = 0;
        this._gbtFailLastMsg = null;
    }

    async start() {
        await this._refresh(true);
        this._timer = setInterval(() => this._refresh(false).catch((e) => console.error('refresh fail', e.message)), this.refreshMs);
        if (this.rebroadcastMs > 0) {
            this._rebroadcastTimer = setInterval(() => this._rebroadcast(), this.rebroadcastMs);
        }
    }
    stop() {
        if (this._timer) clearInterval(this._timer); this._timer = null;
        if (this._rebroadcastTimer) clearInterval(this._rebroadcastTimer); this._rebroadcastTimer = null;
    }

    /**
     * External "the chain just moved" trigger — used by the ZMQ tip-watcher to
     * collapse the up-to-refreshMs polling delay to milliseconds. Runs the
     * exact same path as the periodic refresh; we just call it earlier.
     * Silently coalesces concurrent calls so two near-simultaneous ZMQ
     * messages can't race two getblocktemplate RPCs.
     */
    async notifyExternalTip() {
        if (this._refreshing) return;
        this._refreshing = true;
        try {
            await this._refresh(false);
        } catch (e) {
            console.error('externally-triggered refresh failed:', e.message);
        } finally {
            this._refreshing = false;
        }
    }

    _rebroadcast() {
        if (!this.current) return;
        // Bump job.id so workers (and our workCache) treat this as a fresh job.
        // The template (height/prevhash/coinbasevalue) is unchanged; only the
        // per-worker coinbase will be recomputed via composeWork against the
        // current round state.
        this.current.id = ++this._jobSeq;
        try { this.onRebroadcast(this.current); }
        catch (e) { console.error('onRebroadcast fail', e.message); }
    }

    async _refresh(force) {
        let tmpl;
        let usedFallback = false;
        try {
            tmpl = await this.rpc.call('getblocktemplate', [{ rules: ['segwit'] }]);
            if (this._gbtFailStreak > 0) {
                console.log(`GBT recovered after ${this._gbtFailStreak} failures`);
                this._gbtFailStreak = 0;
                this._gbtFailLastMsg = null;
            }
        } catch (e) {
            // GBT can fail for hard-to-recover reasons that have nothing to do
            // with the pool itself — most commonly a mempool TX that violates
            // current consensus rules (e.g. on a chain where SegWit isn't yet
            // active by deployment, a single witness-bearing mempool TX makes
            // TestBlockValidity reject every candidate block). Without a
            // fallback the entire network grinds to a halt: everyone who
            // mines via GBT is locked out. We build a minimal template from
            // chain state and cherry-pick only the mempool TXs that won't
            // violate validity, so the pool keeps producing blocks.
            this._gbtFailStreak++;
            // Log first failure and then once every 15 polls (~1 min at 4s
            // refresh) while the streak continues — avoid spamming the journal.
            if (this._gbtFailStreak === 1 || this._gbtFailStreak % 15 === 0 || e.message !== this._gbtFailLastMsg) {
                console.warn(`GBT failed (streak ${this._gbtFailStreak}): ${e.message} — using fallback`);
                this._gbtFailLastMsg = e.message;
            }
            try {
                tmpl = await this._buildFallbackTemplate();
                usedFallback = true;
            } catch (fe) {
                console.error(`fallback template build failed: ${fe.message}`);
                throw e;  // surface the original GBT error
            }
        }
        if (!force && this.current && this.current.height === tmpl.height && this.current.previousblockhash === tmpl.previousblockhash) {
            return; // same template, no change
        }
        const seedHex = await seedHashForHeight(tmpl.height, async (h) => await this.rpc.call('getblockhash', [h]));
        const targetHex = bitsToTargetHex(parseInt(tmpl.bits, 16));

        const otherTxs = (tmpl.transactions || []).map(t => ({ raw: hx(t.data), txidLE: Buffer.from(t.txid || t.hash, 'hex').reverse() }));

        const job = {
            id: ++this._jobSeq,
            height: tmpl.height,
            version: tmpl.version,
            previousblockhash: tmpl.previousblockhash,
            curtime: tmpl.curtime,
            mintime: tmpl.mintime,
            bits: parseInt(tmpl.bits, 16),
            coinbasevalue: tmpl.coinbasevalue,
            default_witness_commitment: tmpl.default_witness_commitment,
            targetHex,
            seedHex,
            otherTxs,
            fallback: usedFallback,
        };
        this.current = job;
        if (usedFallback) {
            const fees = tmpl.coinbasevalue - tmpl._subsidy;
            console.log(`[fallback] height=${tmpl.height} included=${otherTxs.length} mempool tx(s), fees=${fees} sats`);
        }
        this.onNewJob(job);
    }

    /**
     * Build a block template ourselves when getblocktemplate isn't usable.
     * Cherry-picks mempool TXs that won't break TestBlockValidity:
     *   - skip any TX whose wtxid differs from txid (i.e. has witness data)
     *     — without an active SegWit deployment those are mempool-relayable
     *     but block-invalid
     *   - skip any TX whose ancestors aren't all selected (depends ordering)
     * Computes coinbasevalue as subsidy + sum(included fees).
     *
     * Witness commitment is intentionally left undefined: the resulting block
     * carries no witness data, so committing to it isn't required.
     */
    async _buildFallbackTemplate() {
        const tipHash = await this.rpc.call('getbestblockhash');
        const tipHeader = await this.rpc.call('getblockheader', [tipHash]);
        const nextHeight = tipHeader.height + 1;

        // Subsidy from current tip via getblockstats. For non-halving boundary
        // heights this equals the next-block subsidy (BlockZero shouldn't be
        // anywhere near a halving for a long time at this scale).
        let subsidy = 5_000_000_000;
        try {
            const stats = await this.rpc.call('getblockstats', [tipHeader.height]);
            if (typeof stats.subsidy === 'number') subsidy = stats.subsidy;
        } catch (_) { /* best-effort */ }

        // Cherry-pick safe mempool TXs.
        const selected = [];
        const selectedIds = new Set();
        let totalFees = 0;
        let mempoolIds = [];
        try { mempoolIds = await this.rpc.call('getrawmempool'); } catch (_) {}

        // First pass: build a candidate list of (txid, entry) for witness-free
        // TXs, keyed by txid for the dependency check below.
        const candidates = new Map();
        for (const txid of mempoolIds) {
            try {
                const entry = await this.rpc.call('getmempoolentry', [txid]);
                if (entry.wtxid && entry.wtxid !== txid) continue;  // has witness data
                candidates.set(txid, entry);
            } catch (_) { /* skip */ }
        }

        // Second pass: pick in dependency order. A TX is includable only if
        // all its `depends` are already in `selectedIds`. We iterate until
        // no more progress, which is O(n²) but n is tiny here.
        let progress = true;
        while (progress) {
            progress = false;
            for (const [txid, entry] of candidates) {
                if (selectedIds.has(txid)) continue;
                const depends = entry.depends || [];
                if (!depends.every(d => selectedIds.has(d))) continue;
                let rawHex;
                try { rawHex = await this.rpc.call('getrawtransaction', [txid]); }
                catch (_) { continue; }
                selected.push({ data: rawHex, txid });
                selectedIds.add(txid);
                if (entry.fees && typeof entry.fees.base === 'number') {
                    totalFees += Math.round(entry.fees.base * 1e8);
                }
                progress = true;
            }
        }

        const now = Math.floor(Date.now() / 1000);
        return {
            height: nextHeight,
            version: tipHeader.version,
            previousblockhash: tipHash,
            curtime: Math.max(now, tipHeader.mediantime + 1),
            mintime: tipHeader.mediantime + 1,
            bits: tipHeader.bits,
            coinbasevalue: subsidy + totalFees,
            default_witness_commitment: undefined,
            transactions: selected,
            _subsidy: subsidy,
        };
    }

    /**
     * Build a header for a specific (job, extranonce) combination.
     * Returns the 80-byte header buffer plus the coinbase data needed to
     * assemble a full block if a nonce wins.
     */
    composeWork(job, extraNonce8, payoutsOverride = null) {
        // Solo miners pass their own outputs in via payoutsOverride (100% minus
        // fee to one address); everyone else falls back to the PROP split.
        const payouts = payoutsOverride || (this.composePayouts ? this.composePayouts(job) : null);
        // SegWit-active blocks require the coinbase TX to be serialized with
        // witness flag bytes + a 32-byte witness reserved value, otherwise
        // CheckWitnessMalleation rejects with bad-witness-nonce-size. The GBT
        // response exposes `default_witness_commitment` exactly when SegWit is
        // active for the next block — use that as the signal.
        const witnessActive = !!job.default_witness_commitment;
        const { raw: cbRaw, txidLE: cbTxid } = buildCoinbase({
            height: job.height,
            value: BigInt(job.coinbasevalue),
            scriptPubKey: this.scriptPubKey,
            payouts,
            witnessCommitmentHex: job.default_witness_commitment,
            witnessActive,
            tag: this.tag,
            extraNonce: extraNonce8,
        });
        const txidsLE = [cbTxid, ...job.otherTxs.map(t => t.txidLE)];
        const mRoot = merkleRoot(txidsLE);
        const header = serializeHeader({
            version: job.version,
            prevBlockHashHex: job.previousblockhash,
            merkleRootLE: mRoot,
            timestamp: job.curtime,
            bits: job.bits,
            nonce: 0,
        });
        // Return `payouts` so the caller can record what was *actually committed
        // to the coinbase* when this work was issued. Re-snapshotting at block-
        // find time would lie: shares submitted between job-issue and block-find
        // are not in the on-chain split.
        return { header, coinbaseRaw: cbRaw, otherTxs: job.otherTxs.map(t => t.raw), payouts };
    }

    /**
     * Assemble a full block from a winning (header, coinbase, otherTxs).
     */
    assembleBlock(header80, coinbaseRaw, otherTxsRaw) {
        return serializeBlock(header80, [coinbaseRaw, ...otherTxsRaw]);
    }
}

/**
 * Generate an 8-byte extranonce: 4 bytes worker_id (uint32 BE) || 4 random bytes.
 * Going to uint32 means the pool can mint ~4 billion unique worker IDs before
 * wraparound (vs. 65 536 with the original uint16) — relevant for a long-lived
 * pool with frequent reconnects.
 */
export function makeExtraNonce(workerId) {
    const b = Buffer.alloc(8);
    b.writeUInt32BE((workerId >>> 0), 0);
    randomBytes(4).copy(b, 4);
    return b;
}
