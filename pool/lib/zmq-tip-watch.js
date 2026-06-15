// bitcoind ZMQ subscriber — listens on `hashblock` and fires a callback every
// time the daemon's tip changes. The daemon publishes the new block hash
// within milliseconds of validating it, so the pool can switch jobs an order
// of magnitude faster than polling getbestblockhash.
//
// Independent of the pool's existing 10-s polling loop: this watcher is a
// FASTER trigger for the same _refresh path, never a replacement. If the
// socket drops or the daemon stops, polling carries the pool through; the
// reconnect loop here is best-effort.

import { Subscriber } from 'zeromq';

/**
 * Start watching bitcoind's ZMQ hashblock channel.
 *
 * @param {Object} opts
 * @param {string} opts.url           - e.g. "tcp://127.0.0.1:28334"
 * @param {Function} opts.onHashBlock - called with the new block hash (hex string) on every tip change
 * @param {Function} [opts.log]       - optional logger (signature like console.log)
 * @returns {Object}                  - { stop(): Promise<void> }
 */
export function startTipWatcher({ url, onHashBlock, log = () => {} }) {
    let sock = null;
    let stopped = false;
    let consecutiveErrors = 0;

    async function loop() {
        while (!stopped) {
            sock = new Subscriber();
            try {
                sock.connect(url);
                sock.subscribe('hashblock');
                log(`zmq tip-watch connected to ${url}`);
                consecutiveErrors = 0;
                // for-await iterates messages until the socket errors or closes.
                for await (const [topic, body] of sock) {
                    if (stopped) break;
                    if (!topic || topic.toString() !== 'hashblock') continue;
                    // body is the 32-byte block hash in raw bytes — flip-no, it
                    // arrives as the displayed (big-endian) hex when stringified
                    // via Buffer.toString('hex'). The caller doesn't need the
                    // hash content itself — it's just a "tip changed, refresh
                    // now" signal — but we pass it through anyway for logging.
                    try {
                        const hashHex = Buffer.isBuffer(body) ? body.toString('hex') : String(body);
                        onHashBlock(hashHex);
                    } catch (e) {
                        log(`zmq tip-watch onHashBlock threw: ${e.message}`);
                    }
                }
            } catch (e) {
                consecutiveErrors++;
                log(`zmq tip-watch socket error (#${consecutiveErrors}): ${e.message}`);
            } finally {
                try { sock?.close(); } catch {}
                sock = null;
            }
            if (stopped) break;
            // Reconnect with backoff that caps at 30 s so a long daemon outage
            // doesn't peg the CPU. Polling fills the gap meanwhile.
            const backoffMs = Math.min(1000 * Math.pow(2, Math.min(consecutiveErrors, 5)), 30000);
            await new Promise(r => setTimeout(r, backoffMs));
        }
    }

    loop().catch((e) => log(`zmq tip-watch loop crashed: ${e.message}`));

    return {
        async stop() {
            stopped = true;
            try { sock?.close(); } catch {}
        },
    };
}
