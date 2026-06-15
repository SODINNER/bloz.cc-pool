// Minimal bitcoind JSON-RPC client. No external deps.

import http from 'node:http';

export class BitcoindRpc {
    constructor({ host = '127.0.0.1', port, username, password, wallet = null } = {}) {
        this.host = host;
        this.port = port;
        this.auth = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
        this.wallet = wallet;
        this._id = 0;
    }

    async call(method, params = []) {
        const body = JSON.stringify({ jsonrpc: '1.0', id: ++this._id, method, params });
        const path = this.wallet ? `/wallet/${encodeURIComponent(this.wallet)}` : '/';
        return new Promise((resolve, reject) => {
            const req = http.request({
                host: this.host,
                port: this.port,
                method: 'POST',
                path,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                    'Authorization': this.auth,
                },
            }, (res) => {
                let chunks = '';
                res.on('data', (c) => { chunks += c; });
                res.on('end', () => {
                    try {
                        const obj = JSON.parse(chunks);
                        if (obj.error) return reject(new Error(`${method}: ${JSON.stringify(obj.error)}`));
                        resolve(obj.result);
                    } catch (e) {
                        reject(new Error(`${method}: non-JSON response: ${chunks.slice(0, 200)}`));
                    }
                });
            });
            req.on('error', reject);
            req.write(body);
            req.end();
        });
    }
}
