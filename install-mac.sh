#!/bin/bash
# install-mac.sh — one-liner installer for the BlockZero pool miner on macOS (Apple Silicon).
#
# Usage:
#
#     curl -fsSL https://pool.bloz.cc/install-mac.sh | bash
#
#   with your own payout address:
#
#     ADDRESS=bz1qYOURADDRESS curl -fsSL https://pool.bloz.cc/install-mac.sh | bash
#
# Without ADDRESS, rewards go to the POOL OPERATOR (sponsor mode).
#
# What it does (no sudo required):
#   1. Downloads the pre-built xmrig binary tarball for arm64
#   2. Extracts it to ~/Library/Application Support/bz-miner
#   3. Codesigns xmrig with the allow-jit entitlement (required for RandomX JIT)
#   4. Writes a LaunchAgent plist and loads it so mining starts at login
#
# Env vars (all optional):
#   ADDRESS    your bz1q… payout address (defaults to pool operator)
#   WORKER     worker label (omit for no per-rig label)
#   MODE       prop (default) or solo — solo pays the whole block to your
#              address (1.5% fee) instead of sharing the round (1% fee)
#   THREADS    RandomX threads (defaults to performance-core count)
#   POOL       pool stratum endpoint (defaults to pool.bloz.cc:3334)

set -euo pipefail

SPONSOR_ADDRESS="bz1q276juzwk4qs99nmjq5tcxmqqv7e2p4xgmeqtm4"

POOL="${POOL:-pool.bloz.cc:3334}"
ADDRESS="${ADDRESS:-$SPONSOR_ADDRESS}"
WORKER="${WORKER:-}"
MODE="${MODE:-prop}"
THREADS="${THREADS:-$(sysctl -n hw.perflevel0.physicalcpu 2>/dev/null || sysctl -n hw.ncpu)}"
if [ -n "$WORKER" ]; then LOGIN="${ADDRESS}.${WORKER}"; else LOGIN="${ADDRESS}"; fi
# Payout mode rides in xmrig's password field: solo → "m=solo", prop → "x".
if [ "$MODE" = "solo" ]; then PASS="m=solo"; else PASS="x"; fi

PREFIX="${HOME}/Library/Application Support/bz-miner"
LAUNCHD_LABEL="cc.bloz.miner"
PLIST="${HOME}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist"
TARBALL_URL="https://pool.bloz.cc/dl/bz-miner-macos-arm64.tar.gz"

step() { echo; echo "==> $*"; }

if [ "$(uname -s)" != "Darwin" ]; then
    echo "this installer is for macOS; on Linux use https://pool.bloz.cc/install.sh" >&2
    exit 1
fi

ARCH="$(uname -m)"
if [ "$ARCH" != "arm64" ]; then
    echo "this installer requires Apple Silicon (arm64); detected: $ARCH" >&2
    echo "no Intel build is published — sorry" >&2
    exit 1
fi

if [ "$ADDRESS" = "$SPONSOR_ADDRESS" ]; then
    echo
    echo "  ⚠️  No ADDRESS set — rewards go to the POOL OPERATOR (sponsor mode)."
    echo "      To mine to your own wallet, re-run with:"
    echo "          ADDRESS=bz1qYOURADDR curl -fsSL https://pool.bloz.cc/install-mac.sh | bash"
    echo
    sleep 2
fi

# ─── 1) download + extract ───────────────────────────────────────────────────
step "downloading bz-miner binary tarball"
mkdir -p "$PREFIX"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "$TARBALL_URL" -o "$TMP/bz-miner.tgz"
tar -xzf "$TMP/bz-miner.tgz" -C "$TMP"
# Tarball top-level dir is bz-miner-macos-arm64/ — flatten into PREFIX.
cp -f "$TMP/bz-miner-macos-arm64/xmrig" "$PREFIX/xmrig"
cp -f "$TMP/bz-miner-macos-arm64/entitlements.plist" "$PREFIX/entitlements.plist"
chmod +x "$PREFIX/xmrig"

# ─── 2) codesign (one-time, per binary) ──────────────────────────────────────
step "codesigning xmrig with allow-jit entitlement"
codesign --force --entitlements "$PREFIX/entitlements.plist" -s - "$PREFIX/xmrig"

# ─── 3) LaunchAgent ──────────────────────────────────────────────────────────
step "writing LaunchAgent ${LAUNCHD_LABEL}"
mkdir -p "$(dirname "$PLIST")"

# Unload any prior instance so re-runs pick up new ADDRESS/WORKER/THREADS.
launchctl unload "$PLIST" 2>/dev/null || true

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${PREFIX}/xmrig</string>
        <string>-a</string><string>rx/blockzero</string>
        <string>-o</string><string>${POOL}</string>
        <string>-u</string><string>${LOGIN}</string>
        <string>--pass</string><string>${PASS}</string>
        <string>--no-color</string>
        <string>--print-time</string><string>60</string>
        <string>-t</string><string>${THREADS}</string>
    </array>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>${PREFIX}/miner.log</string>
    <key>StandardErrorPath</key><string>${PREFIX}/miner.log</string>
    <key>WorkingDirectory</key><string>${PREFIX}</string>
</dict>
</plist>
EOF

launchctl load "$PLIST"

sleep 3
step "status"
if launchctl list | grep -q "$LAUNCHD_LABEL"; then
    echo "  ${LAUNCHD_LABEL} is loaded"
fi
tail -n 8 "$PREFIX/miner.log" 2>/dev/null || true

cat <<EOF

  ┌────────────────────────────────────────────────────────────────┐
  │  ✅ bz-miner installed and mining                              │
  │                                                                │
  │  worker:    ${LOGIN}
  │  mode:      ${MODE}
  │  threads:   ${THREADS}
  │  pool:      ${POOL}
  │  dashboard: https://pool.bloz.cc/                              │
  │                                                                │
  │  logs:      tail -f "$PREFIX/miner.log"
  │  stop:      launchctl unload "$PLIST"
  │  start:     launchctl load   "$PLIST"
  └────────────────────────────────────────────────────────────────┘
EOF
