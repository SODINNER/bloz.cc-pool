// Capture rate = fraction of recent network blocks this pool actually won.
//
// Independent truth source vs the hashrate-share figure that the pool
// computes from submitted work. When the two diverge, hashrate is usually
// being inflated by vardiff jitter and the burst of fresh-share artifacts
// in the per-worker rolling window — capture rate just counts coinbases
// and doesn't care about any of that.
//
// Window matches getnetworkhashps's 30-block average so both numbers move
// on the same chain timescale. σ at 30 trials and 50 % real share is ~ 9 %,
// so single-block jitter shows up but is dwarfed by genuine pool changes.

/**
 * @param {Array<{height:number}>} blocks   The pool's recorded wins
 *                                           (stats.blocksFound). Order
 *                                           doesn't matter, height is what
 *                                           we filter on.
 * @param {number} tipHeight                 Current chain tip.
 * @param {number} windowSize                Number of net blocks to look back.
 * @returns {number|null}                    Percentage [0, 100], or null when
 *                                           input is unusable (no tip yet,
 *                                           bad windowSize).
 */
export function computeCaptureRate(blocks, tipHeight, windowSize) {
    if (!Array.isArray(blocks)) return null;
    if (!Number.isFinite(tipHeight) || tipHeight <= 0) return null;
    if (!Number.isFinite(windowSize) || windowSize <= 0) return null;
    const lo = tipHeight - windowSize + 1;
    let wins = 0;
    for (const b of blocks) {
        if (b && Number.isFinite(b.height) && b.height >= lo && b.height <= tipHeight) {
            wins++;
        }
    }
    return (wins / windowSize) * 100;
}
