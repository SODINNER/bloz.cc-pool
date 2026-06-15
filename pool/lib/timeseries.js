// SQLite time-series storage for pool analytics.
//
// Tables (created on first run, idempotent):
//   pool_snapshot   — periodic snapshot of pool/network state (1 row per period)
//   worker_snapshot — periodic snapshot per worker (N rows per period)
//   block_events   — one row per pool-found block, with effort/round metrics
//
// Writes are append-only (insert-or-ignore on the PK collision). Reads use
// time-range filters for chart endpoints.
//
// Storage growth at 60s snapshot interval:
//   ~1440 pool rows/day · ~50 bytes = 72 KB/day = ~25 MB/year (negligible)
//   ~1440 × N_workers worker rows/day — keep an eye if N_workers grows large

import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pool_snapshot (
    ts                    INTEGER PRIMARY KEY,   -- epoch seconds
    pool_hashrate         REAL,
    network_hashrate      REAL,
    network_difficulty    REAL,
    pool_share_pct        REAL,
    active_workers        INTEGER,
    round_shares          INTEGER,
    current_effort_pct    REAL,
    tip_height            INTEGER
);

CREATE TABLE IF NOT EXISTS worker_snapshot (
    ts             INTEGER NOT NULL,
    address        TEXT    NOT NULL,
    workername     TEXT    NOT NULL,
    hashrate       REAL,
    session_shares INTEGER,
    PRIMARY KEY (ts, address, workername)
);
CREATE INDEX IF NOT EXISTS idx_worker_address ON worker_snapshot(address, ts);

CREATE TABLE IF NOT EXISTS block_events (
    height               INTEGER PRIMARY KEY,
    ts                   INTEGER NOT NULL,
    finder_address       TEXT,
    finder_workername    TEXT,
    finder_protocol      TEXT,
    reward_sats          INTEGER,
    effort_pct           REAL,
    round_duration_sec   INTEGER,
    round_shares_total   INTEGER,
    hash                 TEXT
);
CREATE INDEX IF NOT EXISTS idx_block_ts ON block_events(ts);
CREATE INDEX IF NOT EXISTS idx_block_finder ON block_events(finder_address);
`;

export class TimeSeries {
    /**
     * @param {Object} opts
     * @param {string} opts.dbPath - sqlite file (e.g. /var/lib/bz-pool/timeseries.db)
     */
    constructor({ dbPath }) {
        const dir = path.dirname(dbPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        this.db = new Database(dbPath);
        this.db.pragma('journal_mode = WAL');     // safer crash semantics
        this.db.pragma('synchronous = NORMAL');   // fast + safe-enough for analytics
        this.db.exec(SCHEMA);

        // Prepared statements — reused, ~100x faster than ad-hoc each time.
        this._insertPool = this.db.prepare(`
            INSERT OR REPLACE INTO pool_snapshot
            (ts, pool_hashrate, network_hashrate, network_difficulty, pool_share_pct,
             active_workers, round_shares, current_effort_pct, tip_height)
            VALUES (@ts, @pool_hashrate, @network_hashrate, @network_difficulty,
                    @pool_share_pct, @active_workers, @round_shares,
                    @current_effort_pct, @tip_height)
        `);
        this._insertWorker = this.db.prepare(`
            INSERT OR REPLACE INTO worker_snapshot
            (ts, address, workername, hashrate, session_shares)
            VALUES (@ts, @address, @workername, @hashrate, @session_shares)
        `);
        this._insertBlock = this.db.prepare(`
            INSERT OR REPLACE INTO block_events
            (height, ts, finder_address, finder_workername, finder_protocol,
             reward_sats, effort_pct, round_duration_sec, round_shares_total, hash)
            VALUES (@height, @ts, @finder_address, @finder_workername, @finder_protocol,
                    @reward_sats, @effort_pct, @round_duration_sec, @round_shares_total, @hash)
        `);

        this._selectPoolRange = this.db.prepare(`
            SELECT * FROM pool_snapshot WHERE ts >= ? AND ts <= ? ORDER BY ts
        `);
        this._selectWorkerByAddr = this.db.prepare(`
            SELECT * FROM worker_snapshot
            WHERE address = ? AND ts >= ? AND ts <= ?
            ORDER BY ts
        `);
        this._selectBlocks = this.db.prepare(`
            SELECT * FROM block_events ORDER BY height DESC LIMIT ? OFFSET ?
        `);
    }

    /** Insert a pool-level snapshot. ts is epoch seconds. */
    recordPool(snap) {
        try { this._insertPool.run(snap); }
        catch (e) { console.error('timeseries pool insert:', e.message); }
    }

    /** Insert per-worker rows for the same ts. */
    recordWorkers(rows) {
        if (!rows.length) return;
        const txn = this.db.transaction((rows) => {
            for (const r of rows) this._insertWorker.run(r);
        });
        try { txn(rows); }
        catch (e) { console.error('timeseries worker insert:', e.message); }
    }

    /** Record a found block. height-unique; replaces if same height re-inserted. */
    recordBlock(b) {
        try { this._insertBlock.run(b); }
        catch (e) { console.error('timeseries block insert:', e.message); }
    }

    /** Read pool snapshots in [tsFrom, tsTo] (epoch seconds). */
    poolHistory(tsFrom, tsTo) {
        try { return this._selectPoolRange.all(tsFrom, tsTo); }
        catch (e) { console.error('timeseries pool read:', e.message); return []; }
    }

    /** Read per-worker history for an address in [tsFrom, tsTo]. */
    workerHistory(address, tsFrom, tsTo) {
        try { return this._selectWorkerByAddr.all(address, tsFrom, tsTo); }
        catch (e) { console.error('timeseries worker read:', e.message); return []; }
    }

    /** Read paginated block events (newest first). */
    blocks(limit = 100, offset = 0) {
        try { return this._selectBlocks.all(limit, offset); }
        catch (e) { console.error('timeseries blocks read:', e.message); return []; }
    }

    /** Aggregate stats: row counts, time spans. Used by /api/history/info. */
    info() {
        try {
            const counts = {
                pool_snapshots: this.db.prepare('SELECT COUNT(*) AS n FROM pool_snapshot').get().n,
                worker_snapshots: this.db.prepare('SELECT COUNT(*) AS n FROM worker_snapshot').get().n,
                block_events: this.db.prepare('SELECT COUNT(*) AS n FROM block_events').get().n,
            };
            const range = this.db.prepare('SELECT MIN(ts) AS first, MAX(ts) AS last FROM pool_snapshot').get();
            return { ...counts, first_ts: range.first, last_ts: range.last };
        } catch (e) { return { error: e.message }; }
    }

    close() { this.db.close(); }
}
