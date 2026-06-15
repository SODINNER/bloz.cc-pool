// Determine the RandomX seed key for a given block height.
// Mirrors blockzero-core src/pow.cpp::GetRandomXKey.

export const RANDOMX_EPOCH_BLOCKS = 2048;
export const RANDOMX_EPOCH_LAG = 64;
export const BOOTSTRAP_KEY_HEX = '426c6f636b5a65726f2d52616e646f6d582d626f6f7473747261702d6b657976';

/**
 * Get the seed height for RandomX key at a given block height.
 * Returns -1 if bootstrap key should be used.
 */
export function seedHeight(height) {
    if (height <= RANDOMX_EPOCH_BLOCKS + RANDOMX_EPOCH_LAG) return -1;
    return (height - RANDOMX_EPOCH_LAG - 1) & ~(RANDOMX_EPOCH_BLOCKS - 1);
}

/**
 * Get the seed hash (32-byte hex display-order) for mining at a given height.
 * For early chain (≤ 2048+64) returns the bootstrap key. Otherwise calls
 * the supplied async getBlockHashAtHeight(h) to fetch the historical block hash.
 */
export async function seedHashForHeight(height, getBlockHashAtHeight) {
    const sh = seedHeight(height);
    if (sh < 0) return BOOTSTRAP_KEY_HEX;
    return await getBlockHashAtHeight(sh);
}
