// PROP (proportional, per-round) accounting + persistence.
//
// We accumulate the current round's accepted shares. Each share carries:
//   { ts: epoch_ms, address: 'bz1q...', diff: <weight> }
//
// `diff` is the share's weight relative to the pool's baseline share-diff.
// A pre-vardiff share at the baseline pool target counts as 1. When the
// pool's vardiff hands a worker a 4× harder target, an accepted share from
// that worker should count as 4 — proportionally more work per share.
//
// On block-found, the pool snapshots the round to compute per-address
// fractional weights, mints the coinbase with those weights as outputs,
// and then resets the round to zero (clearRound). Workers who contributed
// to round N don't carry forward into round N+1.
//
// The windowSize is a hard cap as a safety net only — in normal operation
// the round resets long before hitting the cap.

import fs from 'node:fs';
import path from 'node:path';

const SAVE_EVERY_MS = 5000;
const FRACTION_SCALE = 1_000_000n;

function fractionToScaled(fraction) {
    if (!Number.isFinite(fraction) || fraction <= 0) return 0n;
    return BigInt(Math.round(fraction * Number(FRACTION_SCALE)));
}

export function blockSubsidySats(height, cfg = {}) {
    const initial = BigInt(cfg.devFundInitialSubsidySats ?? 5_000_000_000n);
    const interval = Number.isFinite(cfg.devFundHalvingInterval) ? cfg.devFundHalvingInterval : 210_000;
    if (!Number.isFinite(height) || height < 0 || interval <= 0) return initial;
    const halvings = Math.floor(height / interval);
    if (halvings >= 64) return 0n;
    return initial >> BigInt(halvings);
}

export function computeDevFundSats(height, totalValueSats, cfg = {}) {
    if (!cfg.devFundScriptPubKey || !cfg.devFundAddress) return 0n;
    const activationHeight = Number.isFinite(cfg.devFundHeight) ? cfg.devFundHeight : Number.MAX_SAFE_INTEGER;
    if (!Number.isFinite(height) || height < activationHeight) return 0n;

    const subsidy = blockSubsidySats(height, cfg);
    const value = (subsidy * fractionToScaled(cfg.devFundFraction)) / FRACTION_SCALE;
    const total = BigInt(totalValueSats);
    return value > total ? total : value;
}

function devFundOutput(height, totalValueSats, cfg) {
    const value = computeDevFundSats(height, totalValueSats, cfg);
    if (value <= 0n) return null;
    return {
        scriptPubKey: cfg.devFundScriptPubKey,
        value,
        address: cfg.devFundAddress,
        kind: 'devfund',
    };
}

export class PplnsWindow {
    /**
     * @param {Object} opts
     * @param {string} opts.statePath - JSON file to persist the window across restarts
     * @param {number} [opts.windowSize=2000] - max number of recent shares retained
     * @param {Function} [opts.onWrite] - hook for tests
     */
    constructor({ statePath, windowSize = 2000, onWrite = () => {} }) {
        this.statePath = statePath;
        this.windowSize = windowSize;
        this.shares = [];     // FIFO of {ts, address, diff}
        this.roundStartedAt = Date.now();  // when the current empty/active round began
        this.lastSeenTipHeight = null;     // chain height when round was last touched — lets startup tell apart "round preserved" vs "chain moved during downtime"
        this.onWrite = onWrite;
        this._dirty = false;
        this._timer = null;
        this._load();
    }

    _load() {
        try {
            const raw = fs.readFileSync(this.statePath, 'utf8');
            const obj = JSON.parse(raw);
            if (Array.isArray(obj.shares)) {
                this.shares = obj.shares.slice(-this.windowSize);
            }
            if (typeof obj.roundStartedAt === 'number') this.roundStartedAt = obj.roundStartedAt;
            if (Number.isFinite(obj.lastSeenTipHeight)) this.lastSeenTipHeight = obj.lastSeenTipHeight;
        } catch (e) {
            // missing or unparsable — start empty
            this.shares = [];
        }
    }

    /** Note the current chain tip so the next startup can compare and tell
     *  whether the chain moved during our downtime. Forces a synchronous
     *  flush — tip-height changes are rare (once per ~10 min block at most)
     *  but losing the very latest one defeats the whole point. */
    noteTipHeight(h) {
        if (!Number.isFinite(h)) return;
        if (this.lastSeenTipHeight !== h) {
            this.lastSeenTipHeight = h;
            this._dirty = true;
            this._maybeFlush(true);
        }
    }

    start() {
        if (this._timer) return;
        this._timer = setInterval(() => this._maybeFlush(), SAVE_EVERY_MS);
    }

    stop() {
        if (this._timer) clearInterval(this._timer);
        this._timer = null;
        this._maybeFlush(true);
    }

    /**
     * Record one accepted share with its weight (see file header).
     * Weight = share's pool-target diff / pool baseline diff.
     */
    record(address, weight = 1) {
        this.shares.push({ ts: Date.now(), address, diff: weight });
        if (this.shares.length > this.windowSize) {
            this.shares.splice(0, this.shares.length - this.windowSize);
        }
        this._dirty = true;
    }

    /** True if any share in the current round was credited to this address. */
    hasAddress(address) {
        for (const s of this.shares) if (s.address === address) return true;
        return false;
    }

    /**
     * Clear all shares from the window (PROP-style round reset).
     * Called after a block is found and credited — the next round starts
     * fresh, so workers who stop contributing aren't carried by their
     * past shares.
     */
    clearRound() {
        this.shares = [];
        this.roundStartedAt = Date.now();
        this._dirty = true;
        this._maybeFlush(true);
    }

    /**
     * Snapshot: per-address weight as a fraction of total. Result is a plain
     * object { address: fraction } that sums to ~1. Caller is responsible for
     * converting to coinbase output amounts.
     *
     * If the window is empty, returns null (caller should fall back to a
     * "single output to fee address" coinbase).
     */
    snapshot() {
        if (this.shares.length === 0) return null;
        const totals = new Map();
        let sum = 0;
        for (const s of this.shares) {
            const v = (totals.get(s.address) || 0) + s.diff;
            totals.set(s.address, v);
            sum += s.diff;
        }
        if (sum === 0) return null;
        const out = {};
        for (const [a, v] of totals) out[a] = v / sum;
        return { weights: out, totalShares: sum, addressCount: totals.size };
    }

    _maybeFlush(force = false) {
        if (!this._dirty && !force) return;
        try {
            const dir = path.dirname(this.statePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const data = JSON.stringify({ shares: this.shares, roundStartedAt: this.roundStartedAt, lastSeenTipHeight: this.lastSeenTipHeight });
            fs.writeFileSync(this.statePath, data);
            this._dirty = false;
            this.onWrite(data.length);
        } catch (e) {
            // best-effort: log to stderr so systemd captures it
            console.error('round flush failed:', e.message);
        }
    }
}

/**
 * Convert a snapshot { weights } and a total coinbase value into concrete
 * payout outputs. Below-threshold outputs are aggregated into the fee bucket.
 *
 * @param {Object} snap            - from PplnsWindow.snapshot()
 * @param {Map<string,Buffer>} scriptPubKeyByAddress
 * @param {bigint} totalValueSats  - the GBT-provided coinbasevalue
 * @param {Object} cfg
 * @param {number} cfg.feeFraction        - e.g. 0.02 for 2%
 * @param {string} cfg.feeAddress
 * @param {Buffer} cfg.feeScriptPubKey
 * @param {bigint} cfg.minOutputSats      - outputs smaller than this are folded into the fee bucket
 * @returns {Array<{ scriptPubKey: Buffer, value: bigint, address: string, kind: 'fee'|'worker' }>}
 */
export function computeCoinbaseSplits(snap, scriptPubKeyByAddress, totalValueSats, cfg) {
    const outputs = [];
    const total = BigInt(totalValueSats);
    const devFund = devFundOutput(cfg.height, total, cfg);
    const minerSideValue = total - (devFund ? devFund.value : 0n);
    if (devFund) outputs.push(devFund);

    const feeBase = (minerSideValue * fractionToScaled(cfg.feeFraction)) / FRACTION_SCALE;
    let feeBucket = feeBase;
    const distributable = minerSideValue - feeBase;

    if (!snap || snap.totalShares === 0) {
        // no workers: everything to fee
        outputs.push({ scriptPubKey: cfg.feeScriptPubKey, value: minerSideValue, address: cfg.feeAddress, kind: 'fee' });
        return outputs;
    }

    // Allocate proportional outputs
    let allocated = 0n;
    const workerOutputs = [];
    const entries = Object.entries(snap.weights).sort((a, b) => b[1] - a[1]);
    for (const [addr, weight] of entries) {
        const spk = scriptPubKeyByAddress.get(addr);
        if (!spk) continue;
        const share = (distributable * BigInt(Math.round(weight * 1_000_000_000))) / 1_000_000_000n;
        if (share >= cfg.minOutputSats) {
            workerOutputs.push({ scriptPubKey: spk, value: share, address: addr, kind: 'worker' });
            allocated += share;
        } else {
            // too small → roll into fee bucket
            feeBucket += share;
        }
    }
    // any rounding leftover → into fee bucket
    feeBucket += (distributable - allocated);

    outputs.push(...workerOutputs);
    outputs.push({ scriptPubKey: cfg.feeScriptPubKey, value: feeBucket, address: cfg.feeAddress, kind: 'fee' });
    return outputs;
}

/**
 * Convert solo mining into concrete coinbase outputs. The official development
 * fund is deducted first; pool solo fee applies only to the miner-side value.
 *
 * @returns {Array<{ scriptPubKey: Buffer, value: bigint, address: string, kind: 'devfund'|'solo'|'fee' }>}
 */
export function computeSoloCoinbaseSplits(totalValueSats, minerScriptPubKey, minerAddress, cfg) {
    const total = BigInt(totalValueSats);
    const outputs = [];
    const devFund = devFundOutput(cfg.height, total, cfg);
    const minerSideValue = total - (devFund ? devFund.value : 0n);
    if (devFund) outputs.push(devFund);

    const feeBase = (minerSideValue * fractionToScaled(cfg.soloFeeFraction)) / FRACTION_SCALE;
    const minerValue = minerSideValue - feeBase;
    outputs.push({ scriptPubKey: minerScriptPubKey, value: minerValue, address: minerAddress, kind: 'solo' });
    outputs.push({ scriptPubKey: cfg.feeScriptPubKey, value: feeBase, address: cfg.feeAddress, kind: 'fee' });
    return outputs;
}
