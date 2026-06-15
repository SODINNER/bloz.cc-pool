// Coinbase transaction builder for BlockZero.
// BIP34 height in scriptSig, optional extranonce, witness-aware (SegWit active).

import { cat, varint, scriptNum, scriptPushData, hx, sha256d } from './encoding.js';

/**
 * Build a coinbase transaction.
 *
 * Two output modes:
 *   (a) single-output: pass `scriptPubKey` (and full `value` goes there).
 *   (b) multi-output PROP: pass `payouts: [{scriptPubKey, value}, ...]`.
 *       The caller must ensure sum(payouts.value) == value.
 *
 * @param {Object} opts
 * @param {number} opts.height
 * @param {bigint|number} opts.value
 * @param {Buffer} [opts.scriptPubKey]
 * @param {Array<{scriptPubKey: Buffer, value: bigint}>} [opts.payouts]
 * @param {string} [opts.witnessCommitmentHex]
 * @param {boolean} [opts.witnessActive=false]
 * @param {Buffer} [opts.extraNonce=Buffer.alloc(8)]
 * @param {string} [opts.tag='']
 * @param {number} [opts.version=1]
 * @param {number} [opts.sequence=0xffffffff]
 * @param {number} [opts.locktime=0]
 * @returns {{ raw: Buffer, txidLE: Buffer }}
 */
export function buildCoinbase({
    height, value, scriptPubKey,
    payouts,
    witnessCommitmentHex,
    witnessActive = false,
    extraNonce = Buffer.alloc(8),
    tag = '',
    version = 1,
    sequence = 0xffffffff,
    locktime = 0,
}) {
    const hasCommitmentOutput = !!witnessCommitmentHex;

    // scriptSig: <BIP34 height> <extraNonce> <tag-bytes>
    const scriptSig = cat(
        scriptPushData(scriptNum(height)),
        scriptPushData(extraNonce),
        Buffer.from(tag, 'utf8'),
    );

    const seqBuf = Buffer.alloc(4); seqBuf.writeUInt32LE(sequence >>> 0);
    const input = cat(
        Buffer.alloc(32),                       // prev_txid = 0
        Buffer.from([0xff, 0xff, 0xff, 0xff]),  // prev_vout = 0xffffffff
        varint(scriptSig.length),
        scriptSig,
        seqBuf,
    );

    // Reward outputs: either a single output (legacy) or multi-output PROP split.
    const rewardOutputBufs = [];
    if (payouts && payouts.length) {
        for (const p of payouts) {
            const vbuf = Buffer.alloc(8);
            vbuf.writeBigUInt64LE(BigInt(p.value));
            rewardOutputBufs.push(cat(vbuf, varint(p.scriptPubKey.length), p.scriptPubKey));
        }
    } else {
        const valueBuf = Buffer.alloc(8);
        valueBuf.writeBigUInt64LE(BigInt(value));
        rewardOutputBufs.push(cat(valueBuf, varint(scriptPubKey.length), scriptPubKey));
    }

    // Witness commitment output: included even on chains where SegWit isn't yet
    // active — real BlockZero blocks have it for forward compatibility.
    let commitmentOutputBuf = null;
    if (hasCommitmentOutput) {
        const commitmentScript = hx(witnessCommitmentHex);
        const zeroVal = Buffer.alloc(8);
        commitmentOutputBuf = cat(zeroVal, varint(commitmentScript.length), commitmentScript);
    }

    const allOutputBufs = [...rewardOutputBufs];
    if (commitmentOutputBuf) allOutputBufs.push(commitmentOutputBuf);
    const outCount = allOutputBufs.length;
    const outputs = cat(...allOutputBufs);

    const versionBuf = Buffer.alloc(4); versionBuf.writeInt32LE(version);
    const locktimeBuf = Buffer.alloc(4); locktimeBuf.writeUInt32LE(locktime >>> 0);

    // Legacy (no-witness) serialization — used both for txid hashing and as the
    // on-the-wire form when SegWit is not active.
    const legacyTx = cat(
        versionBuf,
        varint(1),                              // input count
        input,
        varint(outCount),
        outputs,
        locktimeBuf,
    );
    const txidLE = sha256d(legacyTx);

    let raw = legacyTx;
    if (witnessActive) {
        const witnessReserved = Buffer.alloc(32);
        raw = cat(
            versionBuf,
            Buffer.from([0x00, 0x01]),
            varint(1),
            input,
            varint(outCount),
            outputs,
            varint(1),
            varint(witnessReserved.length),
            witnessReserved,
            locktimeBuf,
        );
    }

    return { raw, txidLE };
}
