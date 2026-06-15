// Per-worker live stats + persisted blocks-found history.
//
// We track two kinds of state:
//   1. Workers map (in-memory): worker_id → live connection metadata + share rate.
//   2. Blocks-found list (persisted): the history of blocks our pool has won,
//      including the worker that produced the lucky share and the coinbase
//      reward split. Frontend reads from this.

import fs from 'node:fs';
import path from 'node:path';

const SAVE_EVERY_MS = 5000;

export class PoolStats {
    /**
     * @param {Object} opts
     * @param {string} opts.statePath - JSON file for blocks-found history
     * @param {number} [opts.windowSec=600] - rolling window for share-rate computation
     * @param {number} [opts.recentBlocksMax=200] - cap on history length.
     *   Needs to cover at least the 100-block coinbase-maturity window so the
     *   Telegram bot can compute immature vs mature balance — at 80% pool
     *   share that's still only ~80 blocks per window, so 200 has headroom.
     */
    constructor({ statePath, windowSec = 600, recentBlocksMax = 200, lifetimeVardiffTtlMs = 7 * 24 * 3600 * 1000 }) {
        this.statePath = statePath;
        this.windowSec = windowSec;
        this.recentBlocksMax = recentBlocksMax;
        this.lifetimeVardiffTtlMs = lifetimeVardiffTtlMs;
        this.workers = new Map();           // session key (e.g. "cn:7") → { address, workername, ..., totalShares (lifetime), ... }
        this.lifetimeShares = new Map();    // stableKey = "address|workername" → lifetime shares accumulated across reconnects + pool restarts
        // Persisted per-(address, workername) vardiff so a reconnecting rig
        // resumes on its previously-tuned target instead of restarting at the
        // baseline — kills both the late-joiner warm-up and the reconnect-
        // exploit window. Stale entries (rig gone a full week) get evicted on
        // load and on access so the map can't grow unbounded.
        this.lifetimeVardiff = new Map();   // stableKey → { diff, lastSeenMs }
        this.blocksFound = [];              // [{height, hash, ts, finderAddress, finderWorkername, finderProtocol, reward, splits}]
        this.blocksFoundTotal = 0;          // lifetime count — blocksFound above is only the capped recent list
        // Lifetime hardening / observability counters. Anything that ends in
        // "_total" in /api/stats reads from here, so restarts don't zero out
        // numbers that miners trust as cumulative. Plain `{name: number}`
        // shape — no enum / whitelist, so new counters added later just work
        // and old recordings keep loading.
        this.counters = {};
        this.startedAt = Date.now();
        this._dirty = false;
        this._timer = null;
        this._load();
    }

    _stableKey(info) { return `${info.address}|${info.workername || ''}`; }

    _load() {
        try {
            const obj = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
            if (Array.isArray(obj.blocksFound)) this.blocksFound = obj.blocksFound.slice(-this.recentBlocksMax);
            // Older state files predate the lifetime counter — seed it from the recent list.
            this.blocksFoundTotal = Number.isFinite(obj.blocksFoundTotal) ? obj.blocksFoundTotal : this.blocksFound.length;
            if (obj.lifetimeShares && typeof obj.lifetimeShares === 'object') {
                for (const [k, v] of Object.entries(obj.lifetimeShares)) this.lifetimeShares.set(k, v);
            }
            if (obj.lifetimeVardiff && typeof obj.lifetimeVardiff === 'object') {
                const cutoff = Date.now() - this.lifetimeVardiffTtlMs;
                for (const [k, v] of Object.entries(obj.lifetimeVardiff)) {
                    if (v && Number.isFinite(v.diff) && Number.isFinite(v.lastSeenMs) && v.lastSeenMs >= cutoff) {
                        this.lifetimeVardiff.set(k, v);
                    }
                }
            }
            // Counters: only accept finite numbers, drop everything else.
            // This makes the loader robust against an older state file that
            // doesn't carry the field at all and against any future garbage.
            if (obj.counters && typeof obj.counters === 'object') {
                for (const [k, v] of Object.entries(obj.counters)) {
                    if (Number.isFinite(v)) this.counters[k] = v;
                }
            }
        } catch (e) { /* clean start */ }
    }

    /** Read a counter (defaults to 0 if never incremented). */
    getCounter(name) {
        return this.counters[name] || 0;
    }

    /** Atomic increment of a lifetime counter — flushed within SAVE_EVERY_MS. */
    incrementCounter(name, delta = 1) {
        this.counters[name] = (this.counters[name] || 0) + delta;
        this._dirty = true;
    }

    /**
     * Look up a persisted vardiff for an (address, workername) pair. Returns
     * the saved diff number, or null if there's no entry or it's stale.
     */
    getLifetimeVardiff(address, workername) {
        const key = this._stableKey({ address, workername });
        const entry = this.lifetimeVardiff.get(key);
        if (!entry) return null;
        if (Date.now() - entry.lastSeenMs > this.lifetimeVardiffTtlMs) {
            this.lifetimeVardiff.delete(key);
            this._dirty = true;
            return null;
        }
        return entry.diff;
    }

    /** Save a vardiff value for an (address, workername) pair (timestamp bumped). */
    setLifetimeVardiff(address, workername, diff) {
        if (!Number.isFinite(diff)) return;
        const key = this._stableKey({ address, workername });
        this.lifetimeVardiff.set(key, { diff, lastSeenMs: Date.now() });
        this._dirty = true;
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

    /** Register a fresh worker connection — restore lifetime share count from prior sessions. */
    addWorker(workerKey, info) {
        const stableKey = this._stableKey(info);
        const lifetime = this.lifetimeShares.get(stableKey) || 0;
        this.workers.set(workerKey, {
            ...info,
            stableKey,
            connectAt: Date.now(),
            // shareHistory holds {ts, diff} pairs — diff is the worker's
            // vardiff at the moment the share was submitted. We need both
            // to compute hashrate correctly: a share at diff=20k represents
            // a different amount of work than one at diff=131k, so summing
            // diffs over a wall-clock span gives the real hashrate, even
            // while vardiff is still settling.
            shareHistory: [],
            // Lifetime count keeps growing across reconnects (persisted) for
            // long-run analytics. Session count starts at zero on every connect
            // and is what we surface on the dashboard so users can tell at a
            // glance how the current rig is performing right now.
            totalShares: lifetime,
            sessionShares: 0,
            lastShareAt: 0,
        });
    }

    /** Remove worker on disconnect. */
    removeWorker(workerKey) {
        this.workers.delete(workerKey);
    }

    /**
     * Record a share for a worker. shareDiff is the vardiff value the share
     * was accepted at — pool-server passes c.vardiff.diff. Old callers that
     * still pass a single argument get the pool baseline as a fallback so
     * hashrate stays in the right ballpark instead of going to zero.
     */
    recordShare(workerKey, shareDiff) {
        const w = this.workers.get(workerKey);
        if (!w) return;
        const now = Date.now();
        const diff = Number.isFinite(shareDiff) && shareDiff > 0 ? shareDiff : 131072;
        w.shareHistory.push({ ts: now, diff });
        w.totalShares++;
        w.sessionShares++;
        this.lifetimeShares.set(w.stableKey, w.totalShares);
        w.lastShareAt = now;
        this._dirty = true;
        // Wall-clock window: drop samples older than WINDOW_MS, but always
        // keep at least MIN_SAMPLES so a slow rig with shares 30s apart
        // doesn't suddenly read 0 H/s. Plus a hard cap so a misbehaving
        // worker can't grow this past sanity. The reactive window is what
        // makes the displayed hashrate stop lagging old fast-burst shares
        // after vardiff has settled to a new level.
        const WINDOW_MS = 5 * 60_000;
        const MIN_SAMPLES = 10;
        const HARD_CAP = 500;
        const cutoff = now - WINDOW_MS;
        while (w.shareHistory.length > MIN_SAMPLES && w.shareHistory[0].ts < cutoff) {
            w.shareHistory.shift();
        }
        if (w.shareHistory.length > HARD_CAP) {
            w.shareHistory.splice(0, w.shareHistory.length - HARD_CAP);
        }
    }

    /** Record a found block (persisted). */
    recordBlock(meta) {
        this.blocksFound.push({ ts: Date.now(), ...meta });
        this.blocksFoundTotal++;
        if (this.blocksFound.length > this.recentBlocksMax) {
            this.blocksFound.splice(0, this.blocksFound.length - this.recentBlocksMax);
        }
        this._dirty = true;
        this._maybeFlush(true);
    }

    /**
     * Snapshot of workers grouped by (address, workername), with hashrate.
     *
     * Hashrate estimator: sum(share.diff) / effectiveInterval, where
     *   effectiveInterval = max(spanInWindow, sinceLastShare, 1)
     *
     * The per-share diff is what makes this vardiff-correct: a share at
     * diff=24k represents ~24k expected hashes regardless of what the
     * baseline target is. Summing diffs over a wall-clock span gives the
     * real hashrate even while vardiff is still settling — passing the
     * baseline diff here (the old contract) overstated the rate by
     * roughly baseline/current_vardiff once the rig had cooled down.
     *
     * sinceLastShare in the max() makes the rate decay smoothly between
     * shares instead of latching the last estimate.
     */
    snapshotWorkers() {
        const now = Date.now();
        const out = [];
        for (const [key, w] of this.workers) {
            const hist = w.shareHistory;
            let hashrate = 0;
            let sharesUsed = 0;
            if (hist.length >= 2) {
                const first = hist[0].ts;
                const last = hist[hist.length - 1].ts;
                // Sum every share's own diff — drop the first one because the
                // span starts AT its timestamp, so its work happened before
                // the window we're measuring over.
                let sumDiff = 0;
                for (let i = 1; i < hist.length; i++) sumDiff += hist[i].diff;
                const spanSec = (last - first) / 1000;
                const sinceLast = (now - last) / 1000;
                const effective = Math.max(spanSec, sinceLast, 1);
                hashrate = sumDiff / effective;
                sharesUsed = hist.length;
            } else if (hist.length === 1) {
                // Single share — extend "since arrival" to now. Best we can
                // do without a second sample; decays as time passes.
                const sinceLast = Math.max((now - hist[0].ts) / 1000, 1);
                hashrate = hist[0].diff / sinceLast;
                sharesUsed = 1;
            }
            out.push({
                worker_id: key,
                address: w.address,
                workername: w.workername || '',
                protocol: w.protocol,
                mode: w.mode || 'prop',
                agent: w.agent,
                connected_for_sec: Math.floor((now - w.connectAt) / 1000),
                session_shares: w.sessionShares,
                lifetime_shares: w.totalShares,
                shares_window: sharesUsed,
                hashrate,
                last_share_sec_ago: w.lastShareAt ? Math.floor((now - w.lastShareAt) / 1000) : null,
            });
        }
        return out;
    }

    _maybeFlush(force = false) {
        if (!this._dirty && !force) return;
        try {
            const dir = path.dirname(this.statePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(this.statePath, JSON.stringify({
                blocksFound: this.blocksFound,
                blocksFoundTotal: this.blocksFoundTotal,
                lifetimeShares: Object.fromEntries(this.lifetimeShares),
                lifetimeVardiff: Object.fromEntries(this.lifetimeVardiff),
                counters: this.counters,
            }));
            this._dirty = false;
        } catch (e) {
            console.error('stats flush failed:', e.message);
        }
    }
}
