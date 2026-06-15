// Per-connection variable difficulty.
//
// Goal: every worker submits a share every ~targetIntervalMs, regardless of its
// hashrate. A 10 H/s ARM Mac and a 10 MH/s EPYC connect to the same pool and
// both see ~one share every 10 s — the Mac gets an easy target, the EPYC a
// hard one. Without this the Mac would submit ~once every three hours (useless
// feedback) and the EPYC would saturate the pool with hundreds of submits per
// second.
//
// Algorithm: track the last N share intervals, compare their mean to the
// target. If drift is bigger than ±retargetThreshold, scale the diff by the
// inverse ratio, capped at stepLimit× per retarget so a single hashrate spike
// doesn't whiplash the target.

const MAX_HASH = (1n << 256n) - 1n;

/**
 * Encode a numeric difficulty as a 64-char display-order target hex.
 * target_int = (2^256 - 1) / diff   — same convention bitcoind exposes.
 */
export function diffToTargetHex(diff) {
    if (!Number.isFinite(diff) || diff <= 0) throw new Error('diff must be positive finite');
    const t = MAX_HASH / BigInt(Math.floor(diff));
    return t.toString(16).padStart(64, '0');
}

export class VardiffState {
    /**
     * @param {Object} opts
     * @param {number} opts.startDiff             Initial diff to send on first job.
     * @param {number} opts.minDiff
     * @param {number} opts.maxDiff
     * @param {number} opts.targetIntervalMs      Desired ms between shares (e.g. 10_000).
     * @param {number} [opts.windowSize=6]        Number of intervals averaged for retarget.
     * @param {number} [opts.retargetThreshold=0.4]  Don't retarget if drift is within ±this fraction of target.
     * @param {number} [opts.stepLimit=4]         Cap diff change per retarget (newDiff ∈ [old/stepLimit, old*stepLimit]).
     */
    constructor({
        startDiff,
        minDiff,
        maxDiff,
        targetIntervalMs,
        windowSize = 6,
        retargetThreshold = 0.4,
        stepLimit = 4,
    }) {
        this.minDiff = minDiff;
        this.maxDiff = maxDiff;
        this.targetIntervalMs = targetIntervalMs;
        this.windowSize = windowSize;
        this.retargetThreshold = retargetThreshold;
        this.stepLimit = stepLimit;

        this.diff = Math.max(minDiff, Math.min(maxDiff, Math.round(startDiff)));
        this.targetHex = diffToTargetHex(this.diff);
        this.lastShareTs = Date.now();
        this.intervals = [];
    }

    /**
     * Record an accepted share. Returns the new diff if a retarget happened,
     * otherwise null. Call from the share-submit success path after pplns.record.
     */
    recordShare() {
        const now = Date.now();
        const interval = now - this.lastShareTs;
        this.lastShareTs = now;
        this.intervals.push(interval);
        if (this.intervals.length > this.windowSize) this.intervals.shift();
        if (this.intervals.length < this.windowSize) return null;

        const mean = this.intervals.reduce((a, b) => a + b, 0) / this.intervals.length;
        // drift > 1 → shares too slow → lower diff. drift < 1 → too fast → raise diff.
        const drift = mean / this.targetIntervalMs;
        if (drift >= 1 - this.retargetThreshold && drift <= 1 + this.retargetThreshold) return null;

        const inv = 1 / drift;
        const factor = Math.max(1 / this.stepLimit, Math.min(this.stepLimit, inv));
        let next = Math.round(this.diff * factor);
        next = Math.max(this.minDiff, Math.min(this.maxDiff, next));
        if (next === this.diff) return null;

        this.diff = next;
        this.targetHex = diffToTargetHex(next);
        // Reset the window so we don't immediately retarget again based on
        // the same data — give the worker time to settle on the new diff.
        this.intervals = [];
        return next;
    }
}
