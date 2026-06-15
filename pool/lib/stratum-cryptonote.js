// Cryptonote-style stratum server (XMRig-compatible).
//
// Protocol (one JSON-RPC object per line, \n terminated):
//
//   client→server  {"id":1,"jsonrpc":"2.0","method":"login",
//                   "params":{"login":"name","pass":"x","agent":"XMRig/6.x"}}
//   server→client  {"id":1,"jsonrpc":"2.0","result":{
//                   "id":"<session>","job":<job>,"status":"OK"}}
//
//   server→client  {"jsonrpc":"2.0","method":"job","params":<job>}
//
//   client→server  {"id":2,"jsonrpc":"2.0","method":"submit",
//                   "params":{"id":"<session>","job_id":"<id>",
//                             "nonce":"<8 hex chars>","result":"<64 hex chars>"}}
//   server→client  {"id":2,"jsonrpc":"2.0","result":{"status":"OK"}}
//
//   client→server  {"id":3,"jsonrpc":"2.0","method":"keepalived",
//                   "params":{"id":"<session>"}}
//   server→client  {"id":3,"jsonrpc":"2.0","result":{"status":"KEEPALIVED"}}
//
// Job shape (we use this for both `login.result.job` and `job` push):
//   { blob:"<80-byte hex>", job_id:"<id>", target:"<8 hex>",
//     algo:"rx/blockzero", height:N, seed_hash:"<64 hex>" }
//
// Target encoding: Cryptonote uses an 8-byte LE uint64 — XMRig checks the
// last 8 bytes of the RandomX hash (as LE uint64) against this. To preserve
// the same hit-probability as the pool's 32-byte target, we extract the
// top 8 bytes of the display-order target hex.

import net from 'node:net';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';

/**
 * Convert a 64-char display-order target hex into an 8-byte LE hex (XMRig form).
 * Math: P(hash<T_full) = T_full / 2^256. We want a uint64 T_cn such that
 * P(hash_high8 < T_cn) = T_cn / 2^64. Equivalence requires T_cn = T_full / 2^192,
 * i.e. just take the TOP 8 bytes of the display-order target, then byte-reverse
 * to little-endian for the wire format.
 */
export function targetDisplayToCryptonoteHex(targetHex) {
    // top 8 bytes = first 16 hex chars
    const top8 = targetHex.slice(0, 16);
    // reverse byte order
    const bytes = Buffer.from(top8, 'hex');
    return Buffer.from(bytes).reverse().toString('hex');
}

export class CryptonoteStratumServer extends EventEmitter {
    constructor({ port = 3334, host = '0.0.0.0' } = {}) {
        super();
        this.port = port;
        this.host = host;
        this.server = null;
        this.clients = new Map(); // session_id → ClientConn
        this._nextWorkerId = 0;
    }

    listen() {
        this.server = net.createServer((sock) => this._onConn(sock));
        this.server.listen(this.port, this.host, () => this.emit('listening', { host: this.host, port: this.port }));
    }
    stop(cb) {
        for (const c of this.clients.values()) c.sock.destroy();
        if (this.server) this.server.close(cb);
    }

    _onConn(sock) {
        const sessionId = randomBytes(8).toString('hex');
        const conn = new CnClient(sessionId, ++this._nextWorkerId, sock, this);
        this.clients.set(sessionId, conn);
        sock.on('close', () => { this.clients.delete(sessionId); this.emit('disconnect', conn); });
        sock.on('error', () => {});
        this.emit('connect', conn);
        conn._init();
    }

    /** Broadcast a job message to all logged-in clients. */
    broadcastJob(jobMessage) {
        for (const c of this.clients.values()) if (c.loggedIn) c.send_job(jobMessage);
    }
}

export class CnClient {
    constructor(sessionId, workerId, sock, server) {
        this.sessionId = sessionId;
        this.workerId = workerId;     // numeric id used for extranonce
        this.sock = sock;
        this.server = server;
        this.loggedIn = false;
        this.name = null;
        this.agent = null;
        this.shares = 0;
        this.lastSeen = Date.now();
    }
    _init() {
        const rl = createInterface({ input: this.sock, crlfDelay: Infinity });
        // See stratum.js: readline re-emits socket errors (ECONNRESET when a
        // miner drops) on the Interface; an unhandled one crashes the pool.
        rl.on('error', () => {});
        rl.on('line', (line) => {
            this.lastSeen = Date.now();
            if (!line.trim()) return;
            let msg;
            try { msg = JSON.parse(line); }
            catch (e) { return this.reply_err(null, -32700, 'bad-json'); }
            this.server.emit('message', this, msg);
        });
    }
    send_raw(obj) { if (!this.sock.destroyed) this.sock.write(JSON.stringify(obj) + '\n'); }
    reply_ok(id, result) { this.send_raw({ id, jsonrpc: '2.0', result, error: null }); }
    reply_err(id, code, message) { this.send_raw({ id, jsonrpc: '2.0', result: null, error: { code, message } }); }
    send_job(jobObj) {
        this.send_raw({ jsonrpc: '2.0', method: 'job', params: jobObj });
    }
}
