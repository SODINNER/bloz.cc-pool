// Stateless wallet endpoints for the browser send-flow.
//
// The web wallet generates keys, builds and signs transactions ENTIRELY in the
// browser. The only thing the pool does here is relay reads/writes to bitcoind
// so the page doesn't need its own node:
//
//   GET  /api/wallet/utxo/<addr>   → scantxoutset for that address
//   POST /api/wallet/broadcast     → sendrawtransaction
//
// No per-user state is persisted. The only server-side memory is a short-lived
// (30 s) in-process cache for scantxoutset results, because that RPC scans the
// full UTXO set and we don't want to hammer the node on every keystroke. The
// cache is RAM-only, evicted by TTL, never written to disk.

const SCAN_TTL_MS = 30_000;
const MAX_TX_HEX = 200_000;   // 100 kB tx; mempool policy is ~100 kvB but be generous
const ADDR_RE = /^bz1[0-9a-z]{6,90}$/;

// addr → { fetchedAt, payload }
const scanCache = new Map();

function isLikelyAddress(addr) {
    return typeof addr === 'string' && addr.length >= 14 && addr.length <= 100 && ADDR_RE.test(addr);
}

/** Returns { utxos: [...], tipHeight: number, cachedAgeMs: number }. */
export async function fetchAddressUtxos(rpc, address) {
    if (!isLikelyAddress(address)) throw new Error('invalid-address');
    const cached = scanCache.get(address);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < SCAN_TTL_MS) {
        return { ...cached.payload, cachedAgeMs: now - cached.fetchedAt };
    }
    const scan = await rpc.call('scantxoutset', ['start', [{ desc: `addr(${address})` }]]);
    if (!scan || scan.success !== true) throw new Error('scan-failed');
    const tipHeight = scan.height ?? null;
    const utxos = (scan.unspents || []).map((u) => {
        const coinbase = u.coinbase === true;
        const confs = Number.isFinite(u.confirmations) ? u.confirmations : null;
        // Coinbase outputs need 100 confirmations to be spendable. Anything
        // else is mature on the first confirmation. We pass both fields so the
        // wallet can be explicit about *why* something isn't spendable yet.
        const mature = !coinbase || (confs != null && confs >= 100);
        return {
            txid: u.txid,
            vout: u.vout,
            valueSats: Math.round(Number(u.amount) * 1e8),
            scriptPubKey: u.scriptPubKey,
            height: u.height ?? null,
            confirmations: confs,
            coinbase,
            mature,
        };
    });
    const payload = { utxos, tipHeight };
    scanCache.set(address, { fetchedAt: now, payload });
    // Hard cap cache size so a flood of addresses can't grow it unboundedly.
    if (scanCache.size > 256) {
        const oldestKey = scanCache.keys().next().value;
        scanCache.delete(oldestKey);
    }
    return { ...payload, cachedAgeMs: 0 };
}

/** Returns { txid }. Throws on bitcoind rejection (caller maps to 400). */
export async function broadcastRawTx(rpc, rawTxHex) {
    if (typeof rawTxHex !== 'string') throw new Error('invalid-tx');
    const hex = rawTxHex.trim().toLowerCase();
    if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) throw new Error('invalid-tx-hex');
    if (hex.length > MAX_TX_HEX) throw new Error('tx-too-large');
    const txid = await rpc.call('sendrawtransaction', [hex]);
    // Successful broadcast invalidates any UTXO cache for the sender — but we
    // don't know who the sender is here, and the cache TTL is short anyway.
    // The wallet UI re-fetches utxo after a send.
    return { txid };
}

/**
 * Wire the two routes into the api-server's request handler.
 * Returns true if the request was handled, false if the caller should fall
 * through to other routes.
 */
export async function handleWalletRoute({ req, url, rpc, send, readBody }) {
    if (url.pathname.startsWith('/api/wallet/utxo/')) {
        if (req.method !== 'GET') return send(405, JSON.stringify({ error: 'method-not-allowed' })), true;
        const addr = decodeURIComponent(url.pathname.slice('/api/wallet/utxo/'.length));
        try {
            const data = await fetchAddressUtxos(rpc, addr);
            return send(200, JSON.stringify(data)), true;
        } catch (e) {
            return send(400, JSON.stringify({ error: e.message })), true;
        }
    }
    if (url.pathname === '/api/wallet/broadcast') {
        if (req.method !== 'POST') return send(405, JSON.stringify({ error: 'method-not-allowed' })), true;
        const body = await readBody();
        let hex;
        try {
            const parsed = body ? JSON.parse(body) : null;
            hex = parsed && (parsed.tx || parsed.hex);
        } catch (_) {
            return send(400, JSON.stringify({ error: 'invalid-json' })), true;
        }
        if (!hex) return send(400, JSON.stringify({ error: 'tx-required' })), true;
        try {
            const data = await broadcastRawTx(rpc, hex);
            return send(200, JSON.stringify(data)), true;
        } catch (e) {
            return send(400, JSON.stringify({ error: e.message })), true;
        }
    }
    return false;
}

// Test-only export — lets unit tests reset the cache between cases.
export function _resetCacheForTests() {
    scanCache.clear();
}
