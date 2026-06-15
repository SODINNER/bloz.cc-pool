// Persistent subprocess wrapper around bz-randomx-hash (streaming mode).
// Send "seed_hex header_hex\n", receive "pow_hash_hex\n" — one line per request.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class RandomXHasher {
    constructor({ binary, debug = false } = {}) {
        this.binary = binary;
        this.debug = debug;
        this._proc = null;
        this._rl = null;
        this._pending = [];          // queue of pending resolvers
    }

    start() {
        if (this._proc) return;
        this._proc = spawn(this.binary, [], {
            stdio: ['pipe', 'pipe', 'inherit'],
        });
        this._proc.on('exit', (code, sig) => {
            if (this.debug) console.error(`[randomx] child exited code=${code} sig=${sig}`);
            for (const r of this._pending) r.reject(new Error('hasher died'));
            this._pending = [];
            this._proc = null;
        });
        this._rl = createInterface({ input: this._proc.stdout, crlfDelay: Infinity });
        this._rl.on('line', (line) => {
            const r = this._pending.shift();
            if (!r) return;
            if (line === 'ERR') r.reject(new Error('hasher returned ERR'));
            else r.resolve(line);
        });
    }

    /**
     * Hash a (seed, header) pair. Returns the 64-char display-order hex.
     * @param {string} seedHex   - 64-char hex
     * @param {Buffer} header80  - 80-byte block header (wire order)
     */
    hash(seedHex, header80) {
        if (!this._proc) this.start();
        return new Promise((resolve, reject) => {
            this._pending.push({ resolve, reject });
            this._proc.stdin.write(`${seedHex} ${header80.toString('hex')}\n`);
        });
    }

    stop() {
        if (this._proc) {
            this._proc.stdin.end();
            this._proc.kill();
            this._proc = null;
        }
    }
}
