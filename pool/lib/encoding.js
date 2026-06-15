// Bitcoin wire-format encoding helpers.
import { createHash } from 'node:crypto';

export function sha256(buf) {
    return createHash('sha256').update(buf).digest();
}
export function sha256d(buf) {
    return sha256(sha256(buf));
}

/** Reverse a Buffer (returns a new Buffer). */
export function rev(buf) {
    return Buffer.from(buf).reverse();
}

/** hex → Buffer */
export function hx(h) { return Buffer.from(h, 'hex'); }

/**
 * Strict hex check: `s` must be exactly `byteLen * 2` characters and contain
 * only [0-9a-fA-F]. `Buffer.from(s, 'hex')` silently truncates on illegal
 * chars and returns short buffers, which then crashes downstream parsing or
 * produces wrong hashes — call this first on every wire-input hex field.
 */
export function isHex(s, byteLen) {
    if (typeof s !== 'string') return false;
    if (s.length !== byteLen * 2) return false;
    return /^[0-9a-fA-F]+$/.test(s);
}

/** Variable-length integer (CompactSize) encode. */
export function varint(n) {
    if (n < 0xfd) return Buffer.from([n]);
    if (n <= 0xffff) {
        const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b;
    }
    if (n <= 0xffffffff) {
        const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
    }
    const b = Buffer.alloc(9); b[0] = 0xff; b.writeBigUInt64LE(BigInt(n), 1); return b;
}

/** Concat helper. */
export function cat(...bufs) { return Buffer.concat(bufs); }

/** Encode an unsigned int as Bitcoin script `CScriptNum` (used in coinbase BIP34 height). */
export function scriptNum(n) {
    if (n === 0) return Buffer.alloc(0);
    const neg = n < 0;
    let abs = Math.abs(n);
    const out = [];
    while (abs > 0) { out.push(abs & 0xff); abs = Math.floor(abs / 256); }
    if (out[out.length - 1] & 0x80) out.push(neg ? 0x80 : 0);
    else if (neg) out[out.length - 1] |= 0x80;
    return Buffer.from(out);
}

/** Wrap raw push data with the appropriate Script push opcode prefix. */
export function scriptPushData(data) {
    const len = data.length;
    if (len === 0) return Buffer.from([0x00]);
    if (len <= 75) return cat(Buffer.from([len]), data);
    if (len <= 0xff) return cat(Buffer.from([0x4c, len]), data);
    if (len <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0x4d; b.writeUInt16LE(len, 1); return cat(b, data); }
    const b = Buffer.alloc(5); b[0] = 0x4e; b.writeUInt32LE(len, 1); return cat(b, data);
}
