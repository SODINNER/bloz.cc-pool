// Compact-bits ↔ target ↔ comparison helpers.
// Mirrors Bitcoin Core arith_uint256.SetCompact / hash <= target check.

/**
 * Decode a 4-byte compact-bits value (e.g. 0x1e04825e) into a 32-byte target hex
 * in display order (most-significant-byte-first), matching what bitcoind shows
 * as the `target` field in getblocktemplate.
 */
export function bitsToTargetHex(bits) {
    const exp = (bits >>> 24) & 0xff;
    let mant = bits & 0x007fffff;
    const neg = (bits & 0x00800000) !== 0;
    if (neg) throw new Error('negative target');
    let big;
    if (exp <= 3) {
        big = BigInt(mant >> (8 * (3 - exp)));
    } else {
        big = BigInt(mant) << BigInt(8 * (exp - 3));
    }
    return big.toString(16).padStart(64, '0');
}

/**
 * Compare two 64-char hex strings (display order, big-endian numeric).
 * Returns true if hashHex <= targetHex.
 */
export function hashMeetsTarget(hashHex, targetHex) {
    return BigInt('0x' + hashHex) <= BigInt('0x' + targetHex);
}
