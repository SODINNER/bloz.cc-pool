// Block header serialization, merkle root computation, full block serialization.

import { cat, varint, rev, hx, sha256d } from './encoding.js';

/**
 * Compute merkle root from an ordered list of txids (each as 32-byte LE Buffer
 * — the natural hash order used internally, NOT the display reversed order).
 * Returns 32-byte LE Buffer.
 */
export function merkleRoot(txidsLE) {
    if (txidsLE.length === 0) throw new Error('no transactions');
    let layer = txidsLE.slice();
    while (layer.length > 1) {
        if (layer.length % 2 === 1) layer.push(layer[layer.length - 1]);
        const next = [];
        for (let i = 0; i < layer.length; i += 2) {
            next.push(sha256d(cat(layer[i], layer[i + 1])));
        }
        layer = next;
    }
    return layer[0];
}

/**
 * Serialize an 80-byte BlockHeader in wire format.
 *
 * @param {Object} hdr
 * @param {number} hdr.version              - int32 (LE)
 * @param {string} hdr.prevBlockHashHex     - 32-byte hex in display order (will be reversed for wire)
 * @param {Buffer} hdr.merkleRootLE         - 32-byte Buffer in internal (little-endian) order — i.e. wire order
 * @param {number} hdr.timestamp            - uint32 (LE)
 * @param {number} hdr.bits                 - uint32 (LE compact)
 * @param {number} hdr.nonce                - uint32 (LE)
 * @returns {Buffer} 80-byte header
 */
export function serializeHeader({ version, prevBlockHashHex, merkleRootLE, timestamp, bits, nonce }) {
    const v = Buffer.alloc(4); v.writeUInt32LE(version >>> 0);
    const prev = rev(hx(prevBlockHashHex));   // wire order = reverse of display hex
    const ts = Buffer.alloc(4); ts.writeUInt32LE(timestamp >>> 0);
    const b = Buffer.alloc(4); b.writeUInt32LE(bits >>> 0);
    const n = Buffer.alloc(4); n.writeUInt32LE(nonce >>> 0);
    return cat(v, prev, merkleRootLE, ts, b, n);
}

/** Patch the nonce (last 4 bytes) of an 80-byte header in place and return it. */
export function patchNonce(headerBuf, nonce) {
    headerBuf.writeUInt32LE(nonce >>> 0, 76);
    return headerBuf;
}

/**
 * Serialize a full block: header + tx count varint + each tx in wire format.
 * @param {Buffer} header80
 * @param {Buffer[]} txsRaw - raw tx bytes in order (coinbase first), each already SegWit-serialized as needed
 */
export function serializeBlock(header80, txsRaw) {
    const count = varint(txsRaw.length);
    return cat(header80, count, ...txsRaw);
}
