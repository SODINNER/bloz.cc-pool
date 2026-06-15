// Pool ↔ worker wire protocol over plain TCP.
//
// One JSON object per line, terminated by \n.
//
// Server → client messages:
//   {"type":"job","job_id":N,"height":H,"seed_hash":"...","header_prefix":"...hex...","header_nonce_offset":76,"target_pool":"...64hex...","target_network":"...64hex..."}
//   {"type":"ok","share_id":N}
//   {"type":"reject","share_id":N,"reason":"..."}
//   {"type":"block","share_id":N,"hash":"..."}
//   {"type":"welcome","worker_id":N}
//
// Client → server messages:
//   {"type":"login","name":"alice","address":"bz1q...optional"}
//   {"type":"share","job_id":N,"share_id":N,"nonce":0xabc12345,"header":"...80-byte-hex...","pow_hash":"...64-hex..."}
//   {"type":"ping"}
//
// header_prefix = first 76 bytes of the canonical block header for this job
// (i.e. up to but not including the nonce). The worker is responsible for
// appending its 4-byte little-endian nonce, hashing with seed_hash, comparing
// against target_pool, and submitting the full header back. The pool validates
// the hash and (if hash ≤ target_network) calls submitblock.

import net from 'node:net';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export class StratumServer extends EventEmitter {
    constructor({ port = 3333, host = '0.0.0.0' } = {}) {
        super();
        this.port = port;
        this.host = host;
        this.server = null;
        this.clients = new Map();   // id → ClientConn
        this._nextClientId = 0;
    }

    listen() {
        this.server = net.createServer((sock) => this._onConnection(sock));
        this.server.listen(this.port, this.host, () => {
            this.emit('listening', { host: this.host, port: this.port });
        });
    }

    stop(cb) {
        for (const c of this.clients.values()) c.sock.destroy();
        if (this.server) this.server.close(cb);
    }

    _onConnection(sock) {
        const id = ++this._nextClientId;
        const conn = new ClientConn(id, sock, this);
        this.clients.set(id, conn);
        sock.on('close', () => { this.clients.delete(id); this.emit('disconnect', conn); });
        sock.on('error', () => {});
        this.emit('connect', conn);
        conn._init();
    }

    /** Broadcast a job message to all logged-in clients. */
    broadcastJob(jobMessage) {
        for (const c of this.clients.values()) if (c.loggedIn) c.send(jobMessage);
    }
}

class ClientConn {
    constructor(id, sock, server) {
        this.id = id;
        this.sock = sock;
        this.server = server;
        this.loggedIn = false;
        this.name = null;
        this.address = null;          // optional: pay this worker to a specific address
        this.shares = 0;
        this.lastSeen = Date.now();
    }

    _init() {
        const rl = createInterface({ input: this.sock, crlfDelay: Infinity });
        // readline re-emits the input socket's errors on the Interface itself.
        // A miner dropping the TCP connection (ECONNRESET) lands here, and
        // without a listener Node treats it as uncaught and kills the whole
        // pool — this is what crash-looped the service ~every few minutes.
        // The socket 'close' handler already cleans the client up.
        rl.on('error', () => {});
        rl.on('line', (line) => {
            this.lastSeen = Date.now();
            if (!line.trim()) return;
            let msg;
            try { msg = JSON.parse(line); }
            catch (e) { return this.send({ type: 'reject', reason: 'bad-json' }); }
            this.server.emit('message', this, msg);
        });
    }

    send(obj) {
        if (this.sock.destroyed) return;
        this.sock.write(JSON.stringify(obj) + '\n');
    }
}
