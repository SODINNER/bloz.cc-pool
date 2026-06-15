# bz-randomx-hash

Standalone CLI tool that computes the BlockZero RandomX PoW hash for a header.
Built against blockzero-core's `pow_randomx` module → bit-exact with consensus.

## Usage

### Single-shot
```
bz-randomx-hash <seed_hash_hex_display> <header_hex_wire>
```
- `seed_hash_hex_display`: 64 hex chars (most-significant-byte-first, same as `GetHex()` output of any blockhash)
- `header_hex_wire`: 160 hex chars (80-byte block header in wire order, last 4 bytes are nonce LE)

Returns: 64 hex chars (display order, lowercase) — the RandomX PoW hash. Compare against the bits-derived target.

### Streaming (for pool-server subprocess)
Read `<seed_hex> <header_hex>` lines from stdin, write hashes to stdout. Errors per line emit `ERR`.

## Seed key selection

- `height <= 2048 + 64`: use `RandomXBootstrapKey()` =
  `426c6f636b5a65726f2d52616e646f6d582d626f6f7473747261702d6b657976`
- Otherwise: seed = blockhash at `seedHeight = (height - 64 - 1) AND NOT (2048 - 1)`

## Build

Add `bz_randomx_hash.cpp` to blockzero-core's `src/`, patch `src/CMakeLists.txt` with the
`bz-randomx-hash` target (mirrors `bz-genesis-miner`), then `cmake --build . --target bz-randomx-hash`.

## Validation
Tested against blockzero-mainnet block 178 — hash `0000015be5b4…` ≤ target `0x000004825e…`,
matches the value that bitcoind itself accepted in `CheckProofOfWork`.
