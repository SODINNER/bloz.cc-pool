#!/bin/bash
# install.sh — bootstrap a BlockZero pool miner on a fresh Linux box.
#
# Usage (recommended — set ADDRESS to mine to your own wallet):
#
#     curl -fsSL https://pool.bloz.cc/install.sh | sudo ADDRESS=bz1qYOURADDRESS bash
#
# Without ADDRESS, the miner contributes to the POOL OPERATOR (sponsor mode).
#
# Note: passing the env var INSIDE the sudo call is what makes it survive into
# the script. The older form `ADDRESS=… curl … | sudo -E bash` looks right but
# only exposes ADDRESS to curl, not to bash, so the script falls back to the
# operator address. The form above (or a positional arg, e.g. `sudo bash -s --
# bz1q…`) works reliably.
#
# Re-running the script with different env vars is safe — it always rewrites
# the systemd unit and restarts the service to pick up new settings.
#
# What it does
#   1. Installs build deps (apt or dnf/yum auto-detected)
#   2. Clones XMRig v6.26.0
#   3. Patches it with the rx/blockzero algorithm variant
#   4. Builds it (skipped if already up to date)
#   5. Enables huge pages
#   6. Writes/updates a systemd unit and restarts it
#
# Env vars (all optional):
#   ADDRESS    your bz1q… payout address (defaults to pool operator)
#   WORKER     worker label in dashboard (omit for no per-rig label)
#   MODE       prop (default) or solo — solo pays the whole block to your
#              address (1.5% fee) instead of sharing the round (1% fee)
#   THREADS    RandomX threads (defaults to $(nproc) = all logical CPUs)
#   POOL       pool stratum endpoint (defaults to pool.bloz.cc:3334)
#   PREFIX     install root (defaults to /opt/bz-miner)
#   XMRIG_TAG  upstream XMRig tag/branch (defaults to v6.26.0)
#   HUGE_PAGES vm.nr_hugepages value (defaults to min(1280, RAM/3) — caps
#              automatically on small boxes like a Raspberry Pi)
#
# Architecture
#   The build is native — x86_64 and arm64 both work. On a Pi 4/5 expect
#   ~80–250 H/s and a 15–25 min compile (longer than x86 only because the
#   CPU is slower, not because anything is special).
#
# RAM requirement
#   RandomX needs ~2.1 GB for its dataset, so you need at least a 4 GB Pi.
#   2 GB Pi / Pi 3 / Pi Zero can't run this — RandomX will refuse to start.

set -euo pipefail

# Operator / sponsor address — used when ADDRESS is not provided.
SPONSOR_ADDRESS="bz1q276juzwk4qs99nmjq5tcxmqqv7e2p4xgmeqtm4"

POOL="${POOL:-pool.bloz.cc:3334}"
# Accept ADDRESS from env (sudo VAR=… bash form) OR as a positional argument
# (sudo bash -s -- bz1q… form). The first non-empty wins; otherwise sponsor.
ADDRESS="${ADDRESS:-${1:-$SPONSOR_ADDRESS}}"
WORKER="${WORKER:-${2:-}}"
MODE="${MODE:-prop}"
THREADS="${THREADS:-$(nproc)}"

# Stratum username: ADDRESS alone if no WORKER was given, else ADDRESS.WORKER.
if [ -n "$WORKER" ]; then LOGIN="${ADDRESS}.${WORKER}"; else LOGIN="${ADDRESS}"; fi
# Payout mode rides in xmrig's password field: solo → "m=solo", prop → "x".
if [ "$MODE" = "solo" ]; then PASS="m=solo"; else PASS="x"; fi
PREFIX="${PREFIX:-/opt/bz-miner}"
XMRIG_TAG="${XMRIG_TAG:-v6.26.0}"

# Huge pages — RandomX wants ~2.1 GB for the dataset, ideally backed by
# 2 MB pages so the TLB doesn't thrash. Default tries 1280 pages (2.5 GB)
# but we cap to a third of physical RAM so we don't strangle small boxes
# (a 2 GB Raspberry Pi shouldn't try to reserve 2.5 GB of huge pages).
MEM_KB="$(grep -E '^MemTotal:' /proc/meminfo | awk '{print $2}')"
MAX_PAGES="$((MEM_KB / 1024 / 2 / 3))"   # third of total RAM / 2 MB
DEFAULT_PAGES="$([ "$MAX_PAGES" -lt 1280 ] && echo "$MAX_PAGES" || echo 1280)"
HUGE_PAGES="${HUGE_PAGES:-$DEFAULT_PAGES}"

if [ "$(id -u)" -ne 0 ]; then
    echo "this script needs root; pipe it through sudo, e.g." >&2
    echo "   curl -fsSL https://pool.bloz.cc/install.sh | sudo ADDRESS=bz1qYOURADDR bash" >&2
    exit 1
fi

# RandomX dataset is ~2.1 GB so anything under 3.5 GB total RAM won't run.
# A 2 GB Raspberry Pi or older SBC will burn cycles compiling for nothing.
if [ "$MEM_KB" -lt 3500000 ]; then
    cat >&2 <<EOF
this box has only $((MEM_KB / 1024)) MB of RAM, but RandomX needs ~2.1 GB
just for its dataset. Mining will not start. You need at least 4 GB —
Raspberry Pi 4/5 with 4 GB+ is fine, Pi 3 / Pi Zero / 2 GB Pi is not.
EOF
    exit 1
fi

if [ "$ADDRESS" = "$SPONSOR_ADDRESS" ]; then
    echo
    echo "  ⚠️  No ADDRESS set — rewards go to the POOL OPERATOR (sponsor mode)."
    echo "      To mine to your own wallet, re-run with:"
    echo "          curl -fsSL https://pool.bloz.cc/install.sh | sudo ADDRESS=bz1qYOURADDR bash"
    echo
    sleep 2
fi

step() { echo; echo "==> $*"; }

# ─── 1) build deps ────────────────────────────────────────────────────────────
step "installing build dependencies"
if command -v apt-get >/dev/null 2>&1; then
    # Fresh Ubuntu/Debian cloud boxes run unattended-upgrades right after boot
    # and hold the dpkg lock for a few minutes. Rather than failing fast,
    # wait it out (up to 10 min) — and ask apt itself to wait another 5
    # min on top in case the lock holder rotates.
    if [ -e /var/lib/dpkg/lock-frontend ] && command -v fuser >/dev/null 2>&1; then
        waited=0
        while fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; do
            if [ "$waited" -ge 600 ]; then
                echo "dpkg lock still held after 10 min — giving up. Try again later." >&2
                exit 1
            fi
            if [ "$waited" = 0 ]; then echo "  waiting for unattended-upgrades / apt to release the dpkg lock..."; fi
            sleep 5
            waited=$((waited + 5))
        done
    fi
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update -qq
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -qq \
        build-essential cmake git ca-certificates curl \
        libuv1-dev libssl-dev libhwloc-dev
elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q gcc-c++ cmake git curl libuv-devel openssl-devel hwloc-devel
elif command -v yum >/dev/null 2>&1; then
    yum install -y -q gcc-c++ cmake git curl libuv-devel openssl-devel hwloc-devel
else
    echo "no supported package manager found (apt, dnf, yum)" >&2
    exit 1
fi

# ─── 2) get xmrig source ─────────────────────────────────────────────────────
step "fetching XMRig ${XMRIG_TAG}"
install -d "${PREFIX}"
cd "${PREFIX}"

if [ ! -d xmrig ]; then
    git clone --depth 1 --branch "${XMRIG_TAG}" https://github.com/xmrig/xmrig.git
fi
cd xmrig

# ─── 3) apply rx/blockzero patch ─────────────────────────────────────────────
step "patching XMRig for rx/blockzero (algo id, name, aliases, nonce offset)"

# Algorithm.h ─ enum + static name
if ! grep -q 'RX_BLOCKZERO' src/base/crypto/Algorithm.h; then
    python3 - <<'PY'
p = "src/base/crypto/Algorithm.h"
s = open(p).read()
old_enum = '        RX_YADA         = 0x72151279,   // "rx/yada"          RandomYada (YadaCoin).'
new_enum = old_enum + '\n        RX_BLOCKZERO    = 0x72151276,   // "rx/blockzero"     RandomX over Bitcoin-fork 80-byte block header (BlockZero).'
assert old_enum in s
s = s.replace(old_enum, new_enum)
old_static = '    static const char *kRX_YADA;'
new_static = old_static + '\n    static const char *kRX_BLOCKZERO;'
assert old_static in s
s = s.replace(old_static, new_static)
open(p, "w").write(s)
print("  Algorithm.h: enum + kRX_BLOCKZERO added")
PY
fi

# Algorithm.cpp ─ const string + name + aliases + algos() list
if ! grep -q 'RX_BLOCKZERO' src/base/crypto/Algorithm.cpp; then
    python3 - <<'PY'
p = "src/base/crypto/Algorithm.cpp"
s = open(p).read()
patches = [
    ('const char *Algorithm::kRX_YADA         = "rx/yada";',
     'const char *Algorithm::kRX_YADA         = "rx/yada";\nconst char *Algorithm::kRX_BLOCKZERO    = "rx/blockzero";'),
    ('    ALGO_NAME(RX_YADA),',
     '    ALGO_NAME(RX_YADA),\n    ALGO_NAME(RX_BLOCKZERO),'),
    ('    ALGO_ALIAS_AUTO(RX_YADA),       ALGO_ALIAS(RX_YADA,         "randomx/yada"),',
     '    ALGO_ALIAS_AUTO(RX_YADA),       ALGO_ALIAS(RX_YADA,         "randomx/yada"),\n'
     '    ALGO_ALIAS_AUTO(RX_BLOCKZERO),  ALGO_ALIAS(RX_BLOCKZERO,    "randomx/blockzero"),\n'
     '                                    ALGO_ALIAS(RX_BLOCKZERO,    "rx/bz"),'),
    ('        RX_0, RX_V2, RX_WOW, RX_ARQ, RX_GRAFT, RX_SFX, RX_YADA,',
     '        RX_0, RX_V2, RX_WOW, RX_ARQ, RX_GRAFT, RX_SFX, RX_YADA, RX_BLOCKZERO,'),
]
for old, new in patches:
    assert old in s, f"pattern not found: {old[:60]}"
    s = s.replace(old, new)
open(p, "w").write(s)
print("  Algorithm.cpp: name + aliases + algos() list updated")
PY
fi

# Job.cpp ─ nonce offset 76 for our blob layout
if ! grep -q 'RX_BLOCKZERO' src/base/net/stratum/Job.cpp; then
    python3 - <<'PY'
p = "src/base/net/stratum/Job.cpp"
s = open(p).read()
old = """    if (algorithm() == Algorithm::RX_YADA) {
        return 147;
    }

    return 39;
}"""
new = """    if (algorithm() == Algorithm::RX_YADA) {
        return 147;
    }

    if (algorithm() == Algorithm::RX_BLOCKZERO) {
        return 76;
    }

    return 39;
}"""
assert old in s
s = s.replace(old, new)
open(p, "w").write(s)
print("  Job.cpp: nonceOffset() returns 76 for RX_BLOCKZERO")
PY
fi

# ─── 4) build ────────────────────────────────────────────────────────────────
step "building xmrig (this takes ~3-8 min depending on cores)"
mkdir -p build
cd build
if [ ! -x ./xmrig ] || [ src/base/crypto/Algorithm.cpp -nt ./xmrig ]; then
    cmake .. -DWITH_HWLOC=ON -DCMAKE_BUILD_TYPE=Release > /dev/null
    make -j"$(nproc)" >/dev/null
fi
ls -l xmrig
cd ../..

# ─── 5) package the binary so it can be reused / uploaded ───────────────────
# Always produce a tarball alongside the build — useful if you want to grab
# the freshly-built binary off a one-off ARM box for redistribution, or to
# copy it to other machines without rebuilding.
RAW_ARCH="$(uname -m)"
# Normalize to match what the published tarballs use (Linux's "aarch64" → "arm64").
case "$RAW_ARCH" in
    aarch64) ARCH="arm64" ;;
    x86_64)  ARCH="x86_64" ;;
    *)       ARCH="$RAW_ARCH" ;;
esac
TARBALL="/tmp/bz-miner-linux-${ARCH}.tar.gz"
step "packaging binary to ${TARBALL}"
PKG_DIR="$(mktemp -d)"
mkdir -p "${PKG_DIR}/bz-miner-linux-${ARCH}"
cp "${PREFIX}/xmrig/build/xmrig" "${PKG_DIR}/bz-miner-linux-${ARCH}/xmrig"
cat > "${PKG_DIR}/bz-miner-linux-${ARCH}/run.sh" <<'EOSH'
#!/bin/bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
POOL="${POOL:-pool.bloz.cc:3334}"
ADDRESS="${ADDRESS:-bz1q276juzwk4qs99nmjq5tcxmqqv7e2p4xgmeqtm4}"
WORKER="${WORKER:-}"
MODE="${MODE:-prop}"
THREADS="${THREADS:-$(nproc)}"
if [ -n "$WORKER" ]; then LOGIN="${ADDRESS}.${WORKER}"; else LOGIN="${ADDRESS}"; fi
if [ "$MODE" = "solo" ]; then PASS="m=solo"; else PASS="x"; fi
exec "$HERE/xmrig" -a rx/blockzero -o "$POOL" -u "$LOGIN" --pass "$PASS" --no-color --print-time 60 -t "$THREADS"
EOSH
chmod +x "${PKG_DIR}/bz-miner-linux-${ARCH}/run.sh"
tar -C "${PKG_DIR}" -czf "${TARBALL}" "bz-miner-linux-${ARCH}"
rm -rf "${PKG_DIR}"
ls -l "${TARBALL}"

# ─── 6) huge pages (skipped if /proc/sys is read-only — e.g. Docker) ────────
step "enabling huge pages (vm.nr_hugepages=${HUGE_PAGES})"
HUGE_OK=true
if ! sysctl -w "vm.nr_hugepages=${HUGE_PAGES}" >/dev/null 2>&1; then
    HUGE_OK=false
    echo "  (sysctl is not writable — common in Docker / unprivileged containers)"
    echo "  RandomX will still run, but ~30% slower without huge pages."
    echo "  To enable on the host:  sudo sysctl -w vm.nr_hugepages=${HUGE_PAGES}"
fi
# Only persist to /etc/sysctl.d if the filesystem isn't read-only either.
if $HUGE_OK && [ -w /etc/sysctl.d ]; then
    echo "vm.nr_hugepages=${HUGE_PAGES}" > /etc/sysctl.d/99-bz-miner.conf
fi
echo "  HugePages_Total: $(grep -E '^HugePages_Total:' /proc/meminfo | awk '{print $2}')"

# ─── 7) start the miner — systemd if available, otherwise plain background ──
HAVE_SYSTEMD=false
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    HAVE_SYSTEMD=true
fi

# Foreground command we'd run either way — define once.
#   --cpu-priority 5         : highest realtime-ish prio xmrig will request
#   --randomx-1gb-pages      : try 1 GB hugepages for the dataset; falls back
#                              silently to 2 MB pages if the host hasn't
#                              reserved any — so it's free upside on hosts
#                              that DO have them and zero cost otherwise
#   --cpu-max-threads-hint 100  : explicitly tell xmrig "use everything you
#                                 can" (default 75 % is conservative for
#                                 desktops, but a dedicated miner box should
#                                 saturate)
MINER_CMD="${PREFIX}/xmrig/build/xmrig -a rx/blockzero -o ${POOL} -u ${LOGIN} --pass ${PASS} --no-color --print-time 60 -t ${THREADS} --cpu-priority 5 --randomx-1gb-pages --cpu-max-threads-hint 100"
echo "  login: ${LOGIN} (mode: ${MODE})"

# Transparent huge pages — best-effort. If the kernel allows it and madvise
# is the current setting (Ubuntu default), bump to "always" so xmrig's
# scratchpads benefit even if explicit hugepages run short.
THP_PATH=/sys/kernel/mm/transparent_hugepage/enabled
if [ -w "$THP_PATH" ]; then
    echo always > "$THP_PATH" 2>/dev/null || true
fi

if $HAVE_SYSTEMD; then
    step "writing systemd unit"
    cat > /etc/systemd/system/bz-miner.service <<EOF
[Unit]
Description=BlockZero Pool Miner (XMRig with rx/blockzero patch)
Documentation=https://pool.bloz.cc/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${MINER_CMD}
Restart=on-failure
RestartSec=10
LimitMEMLOCK=infinity
# Push the miner above other workloads on a noisy box. CAP_SYS_NICE lets
# xmrig actually honour its own --cpu-priority request inside a non-root
# systemd unit (we run as root here anyway, but explicit is better).
Nice=-10
CPUSchedulingPolicy=batch
AmbientCapabilities=CAP_SYS_NICE
LimitNOFILE=8192
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable bz-miner.service >/dev/null
    systemctl restart bz-miner.service

    sleep 4
    step "status"
    systemctl is-active bz-miner.service && echo "  bz-miner.service is active"
    journalctl -u bz-miner --no-pager -n 8 | tail -8

    LOGS_CMD="journalctl -u bz-miner -f"
    RESTART_CMD="systemctl restart bz-miner"
    STOP_CMD="systemctl stop bz-miner"
else
    step "no systemd detected (Docker/chroot/minimal env) — using nohup instead"
    cat > "${PREFIX}/bz-miner-start.sh" <<EOF
#!/bin/bash
# Kill any previous instance, then start the miner in the background.
pkill -f "${PREFIX}/xmrig/build/xmrig" 2>/dev/null || true
nohup ${MINER_CMD} >> ${PREFIX}/miner.log 2>&1 &
echo \$! > ${PREFIX}/miner.pid
echo "started PID \$(cat ${PREFIX}/miner.pid)"
EOF
    cat > "${PREFIX}/bz-miner-stop.sh" <<EOF
#!/bin/bash
if [ -f ${PREFIX}/miner.pid ]; then
    kill "\$(cat ${PREFIX}/miner.pid)" 2>/dev/null || true
    rm -f ${PREFIX}/miner.pid
fi
pkill -f "${PREFIX}/xmrig/build/xmrig" 2>/dev/null || true
echo "stopped"
EOF
    chmod +x "${PREFIX}/bz-miner-start.sh" "${PREFIX}/bz-miner-stop.sh"
    "${PREFIX}/bz-miner-start.sh"

    sleep 4
    step "status"
    if pgrep -f "${PREFIX}/xmrig/build/xmrig" >/dev/null; then
        echo "  miner is running (PID $(cat ${PREFIX}/miner.pid 2>/dev/null || echo '?'))"
    else
        echo "  ⚠️  miner did not start — check ${PREFIX}/miner.log"
    fi
    tail -n 8 "${PREFIX}/miner.log" 2>/dev/null || true

    LOGS_CMD="tail -f ${PREFIX}/miner.log"
    RESTART_CMD="${PREFIX}/bz-miner-start.sh"
    STOP_CMD="${PREFIX}/bz-miner-stop.sh"
fi

cat <<EOF

  ┌────────────────────────────────────────────────────────────────┐
  │  ✅ bz-miner installed and mining                              │
  │                                                                │
  │  worker:    ${LOGIN}
  │  mode:      ${MODE}
  │  threads:   ${THREADS}
  │  arch:      ${ARCH}
  │  pool:      ${POOL}
  │  dashboard: https://pool.bloz.cc/                              │
  │  binary:    ${TARBALL}
  │                                                                │
  │  logs:      ${LOGS_CMD}
  │  restart:   ${RESTART_CMD}
  │  stop:      ${STOP_CMD}
  └────────────────────────────────────────────────────────────────┘
EOF

# ─── 8) post-install perf hints (especially the MSR ceiling on cloud VMs) ───
# Give the operator a few seconds for xmrig's "msr" line to land in the log,
# then surface what we found. On bare-metal AMD/Intel the MSR tweak gives
# +20-30 % to RandomX; on KVM cloud VMs the hypervisor usually doesn't
# expose the MSRs and there's nothing the guest can do about it. We don't
# want people staring at /proc/cpuinfo wondering why their EPYC is slow.
sleep 6
MSR_FAILED=false
if $HAVE_SYSTEMD; then
    journalctl -u bz-miner --no-pager -n 60 2>/dev/null | grep -q "FAILED TO APPLY MSR MOD" && MSR_FAILED=true
elif [ -f "${PREFIX}/miner.log" ]; then
    grep -q "FAILED TO APPLY MSR MOD" "${PREFIX}/miner.log" && MSR_FAILED=true
fi

if $MSR_FAILED; then
    cat <<EOF

  ℹ️  MSR tweak not available — typical on KVM cloud VMs.
     On bare-metal AMD/Intel the MSR mod gives RandomX +20-30 %.
     The host hypervisor decides whether to expose it; the guest
     can't override. This is not a config issue you can fix here.

EOF
fi
