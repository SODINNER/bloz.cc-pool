# XMRig fork — `rx/blockzero` algo

Forked from xmrig v6.26.0. Adds support for BlockZero's specific RandomX
configuration: standard tevador/RandomX hash function but applied to an
80-byte Bitcoin-style block header with the 4-byte nonce at offset 76
(instead of Monero's offset 39).

## What changed
- `src/base/crypto/Algorithm.h` — new enum `RX_BLOCKZERO = 0x72151276`
- `src/base/crypto/Algorithm.cpp` — name `"rx/blockzero"`, aliases
  `"randomx/blockzero"` and `"rx/bz"`, added to algo list
- `src/base/net/stratum/Job.cpp` — `nonceOffset()` returns 76 for
  RX_BLOCKZERO

Nothing else changes. RxAlgo automatically falls through to
`RandomX_MoneroConfig` (= the unmodified RandomX reference configuration),
which is exactly what BlockZero uses.

## Build (macOS arm64)
```sh
cd xmrig
mkdir build && cd build
cmake .. -DWITH_HWLOC=OFF -DCMAKE_BUILD_TYPE=Release
make -j$(sysctl -n hw.ncpu)
# JIT entitlement for macOS:
codesign --force --entitlements ../../entitlements.plist -s - ./xmrig
```

## Run against the bz-pool

```sh
./xmrig \
    -a rx/blockzero \
    -o pool.bloz.cc:3334 \
    -u <your-worker-name> \
    --pass x \
    -t 10               # threads; default is hardware_concurrency
```

The pool currently pays all rewards to its configured pool-operator
address (`bz1q276j…qtm4`) — per-worker payouts will come in a later
phase once we have share accounting.

## Expected hashrate

- ~1800–2200 H/s on M1 Max (10 threads, fast-mode 2 GB dataset, codesigned
  with JIT entitlement; throughput is bounded on macOS by
  `RANDOMX_FLAG_SECURE`'s per-hash MAP_JIT toggle, not by raw CPU)
- ~10000+ H/s on a Linux server with huge pages enabled
- BlockZero network is around 7–8 kH/s as of 2026-06-06; one miner of this
  size has a real chance of finding blocks
