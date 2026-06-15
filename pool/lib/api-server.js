// HTTP API + dashboard for the bz-pool. Pure stdlib (http module).
//
// Routes:
//   GET  /                       → embedded HTML dashboard
//   GET  /api/stats              → pool-wide stats snapshot
//   GET  /api/workers            → list of active workers with hashrates
//   GET  /api/blocks             → history of pool-found blocks
//   GET  /api/pplns              → current round share weights
//   GET  /api/wallet/utxo/<addr> → UTXOs for the address (relay to bitcoind)
//   POST /api/wallet/broadcast   → broadcast a client-signed raw tx

import http from 'node:http';
import { handleWalletRoute } from './wallet-api.js';

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<title>bloz.cc — Block Zero Mining Pool</title>
<meta name="description" content="Community mining pool for Block Zero (BLOZ) on the official chain. RandomX-PoW, PROP (1%) or solo (1.5%) payouts after the protocol development fund.">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="canonical" href="https://pool.bloz.cc/">
<meta property="og:type" content="website">
<meta property="og:title" content="Block Zero Mining Pool — pool.bloz.cc">
<meta property="og:description" content="CPU-mine Block Zero (BLOZ) with RandomX on the official chain. PROP (1% fee) or solo (1.5% fee), paid as direct on-chain coinbase outputs after the protocol development fund.">
<meta property="og:url" content="https://pool.bloz.cc/">
<meta property="og:image" content="https://bloz.cc/assets/bloz-mark.png">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">
{ "@context": "https://schema.org", "@type": "Organization", "name": "Block Zero", "alternateName": "BLOZ", "url": "https://bloz.cc", "logo": "https://bloz.cc/assets/bloz-mark.png", "sameAs": ["https://discord.gg/z7vaB4ate", "https://bitcointalk.org/index.php?topic=5585432"] }
</script>
<script type="application/ld+json">
{ "@context": "https://schema.org", "@type": "WebApplication", "name": "Block Zero Mining Pool", "url": "https://pool.bloz.cc", "applicationCategory": "Cryptocurrency mining pool", "operatingSystem": "Linux, macOS, Windows", "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" }, "description": "CPU mining pool for Block Zero (BLOZ) using the RandomX rx/blockzero algorithm on the official chain. PROP (1% fee) or solo (1.5% fee) payouts are paid as direct on-chain coinbase outputs after the protocol development fund." }
</script>
<script type="application/ld+json">
{ "@context": "https://schema.org", "@type": "FAQPage", "mainEntity": [
  { "@type": "Question", "name": "How do I mine Block Zero (BLOZ) on this pool?", "acceptedAnswer": { "@type": "Answer", "text": "Get a bz1q… address at wallet.bloz.cc, then run the one-line installer for your OS from pool.bloz.cc, or point a patched XMRig at the pool: xmrig -a rx/blockzero -o pool.bloz.cc:3334 --tls -u bz1qYOURADDRESS.worker -p x. Your worker appears on the dashboard within seconds." } },
  { "@type": "Question", "name": "What is the pool fee?", "acceptedAnswer": { "@type": "Answer", "text": "1% for PROP (proportional, per-round) mining, or 1.5% for solo mining. The official chain also routes 10% of the block subsidy to the protocol development fund from block 1500." } },
  { "@type": "Question", "name": "What is the difference between PROP and solo mining?", "acceptedAnswer": { "@type": "Answer", "text": "PROP splits the miner-side block reward proportionally among everyone who contributed shares in the round (1% fee). Solo pays the miner-side reward to the finder's address (1.5% fee); enable it by setting the miner password to m=solo. Several rigs on the same address can mine solo together." } },
  { "@type": "Question", "name": "What are the stratum ports?", "acceptedAnswer": { "@type": "Answer", "text": "pool.bloz.cc:3334 for the XMRig / cryptonote protocol (TLS supported), and pool.bloz.cc:3333 for the native protocol. The mining algorithm is rx/blockzero (RandomX)." } },
  { "@type": "Question", "name": "How are payouts made?", "acceptedAnswer": { "@type": "Answer", "text": "As direct on-chain coinbase outputs to each miner's address after the protocol development fund — there are no account balances or withdrawals. Coinbase rewards become spendable after 100 confirmations." } }
] }
</script>
<style>
  :root {
    color-scheme: dark;
    --bg: #0c0f17;
    --bg2: #161a26;
    --fg: #e8eaed;
    --muted: #8a92a6;
    --accent: #7c5cff;
    --accent2: #4af0c1;
    --warn: #ffb454;
    --bad: #ff6b6b;
    --border: #2a2f3d;
  }
  * { box-sizing: border-box; }
  html, body { max-width: 100%; overflow-x: hidden; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Helvetica, Arial, sans-serif;
    margin: 0; padding: 24px;
    background: var(--bg); color: var(--fg);
    line-height: 1.5;
  }
  h1 { font-weight: 600; margin: 0 0 4px; font-size: 28px; }
  h2 { font-weight: 500; font-size: 16px; margin: 32px 0 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.08em; }
  .subline { color: var(--muted); font-size: 14px; }
  .container { max-width: 1100px; margin: 0 auto; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 14px; margin: 24px 0; }
  @media (min-width: 1024px) { .grid.fixed-6 { grid-template-columns: repeat(6, 1fr); } }
  .card { background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
  .card .value { font-size: 22px; font-weight: 600; margin-top: 6px; font-variant-numeric: tabular-nums; }
  .card .sub { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .table-scroll { max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
  table { width: 100%; min-width: 520px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th { text-align: left; color: var(--muted); font-weight: 500; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; padding: 10px 12px; border-bottom: 1px solid var(--border); }
  td { padding: 12px; border-bottom: 1px solid var(--border); font-size: 14px; }
  tr:hover { background: rgba(255,255,255,0.02); }
  .addr { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--accent2); }
  a { color: var(--accent2); text-decoration: none; }
  a:hover { text-decoration: underline; }
  nav.top { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; font-size: 13px; }
  nav.top a { color: var(--muted); }
  nav.top a:hover { color: var(--fg); }
  .effort-good { color: #6fe7a8; }
  .effort-meh { color: var(--warn); }
  .effort-bad { color: var(--bad); }
  .ts { color: var(--muted); font-size: 12px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 10px; background: var(--border); font-size: 11px; }
  .pill.ok { background: #1f5b3b; color: #d6f5e3; }
  .pill.warn { background: #663618; color: #fad7b1; }
  .empty { color: var(--muted); padding: 16px; text-align: center; font-style: italic; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: rgba(255,255,255,0.05); padding: 2px 6px; border-radius: 4px; font-size: 13px; }
  pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0a0d14; border: 1px solid var(--border); padding: 12px 14px; border-radius: 6px; overflow-x: auto; font-size: 13px; line-height: 1.5; margin: 8px 0; }
  details { background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; padding: 0; margin: 12px 0; transition: border-color .15s; }
  details[open] { border-color: var(--accent); }
  summary { cursor: pointer; padding: 16px 20px; font-weight: 600; font-size: 15px; list-style: none; display: flex; align-items: center; justify-content: space-between; }
  summary::-webkit-details-marker { display: none; }
  summary::after { content: '▾'; color: var(--muted); transition: transform .15s; }
  details[open] summary::after { transform: rotate(180deg); }
  details > div { padding: 0 20px 20px; }
  .platform { display: inline-block; padding: 2px 8px; border-radius: 4px; background: var(--border); font-size: 11px; margin-left: 8px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .dl { display: inline-block; background: var(--accent); color: #0a0d14; text-decoration: none; padding: 8px 14px; border-radius: 6px; font-weight: 600; font-size: 13px; margin-right: 8px; }
  .dl:hover { filter: brightness(1.1); }
  footer { color: var(--muted); margin-top: 64px; text-align: center; font-size: 12px; }
  @media (max-width: 520px) {
    body { padding: 16px; }
    h1 { font-size: 24px; }
    .card { padding: 14px; }
    details > div { padding: 0 14px 16px; }
    summary { gap: 10px; padding: 14px; align-items: flex-start; }
    .platform { margin-left: 0; white-space: normal; }
    pre { max-width: 100%; }
  }
</style>
</head><body><div class="container">
<nav class="top">
  <a href="https://bloz.cc">bloz.cc</a>
  <a href="https://pool.bloz.cc" style="color: var(--accent2);">pool</a>
  <a href="https://explorer.bloz.cc">explorer</a>
  <a href="https://wallet.bloz.cc" style="color: var(--accent2);">wallet</a>
  <a href="https://discord.gg/z7vaB4ate" target="_blank" rel="noopener" style="background: #5865F2; color: #fff; padding: 4px 10px; border-radius: 6px; font-weight: 600;">Discord</a>
  <span style="flex: 1"></span>
  <a href="https://github.com/Rexemre/blockzero-core" title="Official Block Zero Core source">core</a>
</nav>
<div role="alert" style="background:#2a1410;border:1px solid #7a2e1e;color:#f6d3c6;font-size:13px;line-height:1.55;padding:11px 14px;border-radius:10px;margin:14px 0 0;">
  <strong style="color:#ffb454;">Official-chain notice —</strong> bloz.cc is back on the original maintainer&rsquo;s Block Zero chain, tracked at <a href="https://github.com/Rexemre/blockzero-core" target="_blank" rel="noopener" style="color:var(--accent2);">github.com/Rexemre/blockzero-core</a>. That chain includes the protocol development fund from block 1500. bloz.cc is community-operated infrastructure, not the official Block Zero team; verify the chain and software before mining.
</div>
<h1>Mining Pool</h1>
<div class="subline">Block Zero (BLOZ) · RandomX <code>rx/blockzero</code> · stratum <code id="endpoint">…</code> · fee <span id="fee">…</span> · coinbase tag <code id="poolTag">/bloz.cc/</code></div>

<div class="card" style="margin: 0 0 16px; border: 1px solid #5865F2; background: linear-gradient(90deg, rgba(88,101,242,0.12), transparent 70%); display: flex; align-items: center; gap: 14px; flex-wrap: wrap;">
  <div style="flex: 1; min-width: 220px;">
    <strong>Join the community on Discord</strong> — talk to other miners, get help with setup, and hear about new releases first.
  </div>
  <a href="https://discord.gg/z7vaB4ate" target="_blank" rel="noopener" style="background: #5865F2; color: #fff; font-weight: 600; padding: 10px 16px; border-radius: 8px; text-decoration: none; white-space: nowrap;">Join Discord →</a>
</div>

<h2>Start mining</h2>
<div class="card" style="margin: 0 0 16px; border: 1px solid var(--accent2); display: flex; align-items: center; gap: 14px; flex-wrap: wrap;">
  <div style="flex: 1; min-width: 220px;">
    <strong>No wallet address yet?</strong> Create one right here in your browser — your private key is generated locally and never leaves your device.
  </div>
  <a href="https://wallet.bloz.cc" style="background: var(--accent2); color: #04121c; font-weight: 600; padding: 10px 16px; border-radius: 8px; text-decoration: none; white-space: nowrap;">Create a wallet →</a>
</div>
<p style="color: var(--muted); font-size: 14px; margin: 0 0 12px;">
  Pick your platform. Each rig identifies itself by your <strong>payout address</strong> as username — rewards land directly on your address as a coinbase output. Multiple rigs can share one address.
</p>

<details>
  <summary>Linux <span class="platform">x86_64 + arm64 · one-line installer</span></summary>
  <div>
    <p>On any Ubuntu/Debian/RHEL/Rocky/Alma box, replace <code>bz1qYOURADDRESS</code> with your wallet address and run as root:</p>
    <pre>curl -fsSL https://pool.bloz.cc/install.sh | sudo ADDRESS=bz1qYOURADDRESS WORKER=linux bash</pre>
    <p style="color: var(--muted); font-size: 13px;"><code>WORKER=linux</code> is just a label — replace with your own (e.g. <code>WORKER=epyc-server</code>) or drop it entirely.</p>
    <p style="color: var(--muted); font-size: 13px;"><strong>Solo mining</strong> (1.5% fee, whole block to your address): add <code>MODE=solo</code> to the env, e.g. <code>… sudo ADDRESS=bz1qYOURADDRESS MODE=solo bash</code>.</p>
    <p>The script installs build deps, fetches XMRig v6.26.0, patches it for <code>rx/blockzero</code>, builds it <strong>natively for whatever CPU you're on (x86_64 or arm64)</strong>, sizes huge pages to your RAM, and registers a <code>bz-miner.service</code> systemd unit that auto-restarts on crash. If systemd isn't available (Docker, chroot, minimal init), the script falls back to a <code>nohup</code>-based start/stop pair. Re-running it with different env vars safely reconfigures and restarts.</p>
    <p style="color: var(--muted); font-size: 13px;">RAM minimum: <strong>4 GB</strong>. RandomX reserves ~2.1 GB just for its dataset, so anything under 3.5 GB total RAM will refuse to start — the script checks this up front.</p>
    <p style="color: var(--muted); font-size: 13px;">If you omit <code>ADDRESS=</code> entirely, rewards go to the pool operator (sponsor mode). The script will warn you before doing that.</p>
    <p>Pre-built binaries (skip the compile):</p>
    <a class="dl" href="/dl/bz-miner-linux-x86_64.tar.gz">Download Linux x86_64</a>
    <a class="dl" href="/dl/bz-miner-linux-arm64.tar.gz">Download Linux arm64</a>
    <pre>tar xzf bz-miner-linux-*.tar.gz
cd bz-miner-linux-*
sudo sysctl -w vm.nr_hugepages=1280
ADDRESS=bz1qYOURADDRESS WORKER=linux ./run.sh</pre>
  </div>
</details>

<details>
  <summary>macOS <span class="platform">Apple Silicon · one-line installer</span></summary>
  <div>
    <p>For any M1/M2/M3/M4/M5 Mac, replace <code>bz1qYOURADDRESS</code> with your wallet address and run in Terminal:</p>
    <pre>ADDRESS=bz1qYOURADDRESS WORKER=mac curl -fsSL https://pool.bloz.cc/install-mac.sh | bash</pre>
    <p style="color: var(--muted); font-size: 13px;"><code>WORKER=mac</code> is just a label — replace with your own (e.g. <code>WORKER=studio-m2</code>) or drop it entirely.</p>
    <p style="color: var(--muted); font-size: 13px;"><strong>Solo mining</strong> (1.5% fee, whole block to your address): prepend <code>MODE=solo</code>, e.g. <code>ADDRESS=bz1qYOURADDRESS MODE=solo curl -fsSL https://pool.bloz.cc/install-mac.sh | bash</code>.</p>
    <p>Installs to <code>~/Library/Application Support/bz-miner</code>, codesigns xmrig with the JIT entitlement (one-off, no Apple Developer ID needed), and registers a LaunchAgent so mining auto-starts at every login. No <code>sudo</code> required.</p>
    <p style="color: var(--muted); font-size: 13px;">If you omit <code>ADDRESS=</code> entirely, rewards go to the pool operator (sponsor mode).</p>
    <p>Pre-built binary (manual):</p>
    <a class="dl" href="/dl/bz-miner-macos-arm64.tar.gz">Download macOS arm64</a>
    <pre>tar xzf bz-miner-macos-arm64.tar.gz
cd bz-miner-macos-arm64
ADDRESS=bz1qYOURADDRESS WORKER=mac ./run.sh</pre>
  </div>
</details>

<details>
  <summary>Windows <span class="platform">x86_64 · one-line installer</span></summary>
  <div>
    <p><strong>PowerShell (recommended):</strong></p>
    <pre>$env:ADDRESS='bz1qYOURADDRESS'; $env:WORKER='windows'; irm https://pool.bloz.cc/install.ps1 | iex</pre>
    <p><strong>CMD:</strong></p>
    <pre>curl -L https://pool.bloz.cc/install.bat -o %TEMP%\\bz-install.bat &amp;&amp; set "ADDRESS=bz1qYOURADDRESS" &amp;&amp; set "WORKER=windows" &amp;&amp; %TEMP%\\bz-install.bat</pre>
    <p style="color: var(--muted); font-size: 13px;"><strong>Solo mining</strong> (1.5% fee, whole block to your address): set <code>$env:MODE='solo'</code> (PowerShell) or <code>set "MODE=solo"</code> (CMD) alongside <code>ADDRESS</code>.</p>
    <p>Installs to <code>%LOCALAPPDATA%\\bz-miner</code> and registers a Scheduled Task that starts the miner at every logon (auto-restarts on crash). No admin rights required.</p>
    <p style="color: var(--muted); font-size: 13px;">If you omit <code>ADDRESS</code> entirely, rewards go to the pool operator (sponsor mode).</p>
    <p>Pre-built binary (manual):</p>
    <a class="dl" href="/dl/bz-miner-windows-x86_64.zip">Download Windows x86_64</a>
    <pre>:: extract the zip, open the folder, then:
powershell -NoProfile -ExecutionPolicy Bypass -File .\\bzmine.ps1 start -Address bz1qYOURADDRESS</pre>
  </div>
</details>

<details>
  <summary>Run XMRig manually <span class="platform">any OS · advanced</span></summary>
  <div>
    <p>Already running the patched XMRig (or built it from source below)? Point it straight at the pool — replace <code>bz1qYOURADDRESS</code> and pick a worker label:</p>
    <pre># PROP — share each block proportionally (1% fee, the default)
xmrig -a rx/blockzero -o pool.bloz.cc:3334 --tls -u bz1qYOURADDRESS.rig1 -p x

# SOLO — the whole block goes to your address when you find one (1.5% fee)
xmrig -a rx/blockzero -o pool.bloz.cc:3334 --tls -u bz1qYOURADDRESS.rig1 -p m=solo</pre>
    <p style="color: var(--muted); font-size: 13px;">The password field picks the mode: <code>m=solo</code> for solo, anything else (or empty) is PROP. Point several rigs at the same address with <code>m=solo</code> and they all hunt the same block — the finder is paid in full. Drop <code>--tls</code> only for a plain-TCP endpoint.</p>
  </div>
</details>

<details>
  <summary>I need a wallet address first <span class="platform">bz1q…</span></summary>
  <div>
    <p><strong>Easiest — <a href="https://wallet.bloz.cc" style="color: var(--accent2);">create an address in your browser →</a></strong> It generates a <code>bz1q…</code> address and private key locally (nothing is ever sent to the pool), hands you a backup file and a ready-to-paste mining command, and the key imports straight into BlockZero Core when you want to spend.</p>
    <p style="color: var(--muted);">Prefer to generate it on a full node instead? A BlockZero address starts with <code>bz1q</code>. Quick path:</p>
    <pre># 1. Build BlockZero Core (one-time)
git clone --recursive https://github.com/Rexemre/blockzero-core
cd blockzero-core
cmake -B build -DCMAKE_BUILD_TYPE=Release -DENABLE_IPC=OFF
cmake --build build --target bitcoind bitcoin-cli -j$(nproc)

# 2. Start the node (downloads the chain — small for a young network)
./build/bin/bitcoind -daemon

# 3. Create a wallet + get an address
./build/bin/bitcoin-cli createwallet "mining"
./build/bin/bitcoin-cli -rpcwallet=mining getnewaddress</pre>
    <p>The address it prints is what you use as <code>ADDRESS=bz1q…</code>. As soon as the pool finds a block, your share of the coinbase lands at that address. After 100 confirmations the funds become spendable.</p>
    <p style="color: var(--muted); font-size: 13px;">More docs at <a href="https://github.com/Rexemre/blockzero-docs" style="color: var(--accent);">github.com/Rexemre/blockzero-docs</a>.</p>
  </div>
</details>

<p style="margin: 12px 0 0; color: var(--muted); font-size: 12px;">
  Build from source:
  <a href="/dl/xmrig-blockzero-src.tar.gz" style="color: var(--accent2);">xmrig-blockzero-src.tar.gz</a> ·
  <a href="/dl/xmrig-blockzero-v6.26.0.patch" style="color: var(--accent2);">patch on vanilla XMRig v6.26.0</a>
</p>

<div class="card" style="margin-top: 24px; font-size: 13px; line-height: 1.6;">
  <strong>How payouts work — PROP (proportional, per-round):</strong> every accepted share counts toward the <em>current round</em>. A round ends when the chain tip advances — whether <em>we</em> found that block, or the network did. The round buffer is then cleared, and the next round starts at zero.<br><br>
  <strong>If we find the block:</strong> the coinbase first pays the official protocol development fund, then pays each contributing address proportionally to their share of the miner-side reward (minus a 1% pool fee). Rewards arrive as coinbase outputs directly on each address.<br><br>
  <strong>If the network finds it first:</strong> the round buffer resets without payout — that's the reality of mining in a competitive network. Shares from a failed round don't carry forward; the next round is your next chance.<br><br>
  No per-worker balance accumulates. Multiple rigs under the same address combine into one slice; append <code>.workername</code> to track rigs separately on the dashboard.<br><br>
  <strong>Solo mode</strong> (1.5% fee): add <code>-p m=solo</code> to your miner. When <em>you</em> find a block, the miner-side reward (after the protocol development fund and pool fee) goes to your address — no sharing with the round. Point several rigs at the same address with <code>m=solo</code> and they hunt the same block together; the finder's address is paid in full.<br><br>
  <strong>Endpoint:</strong> <code id="endpointBig">…</code> · algorithm <code>rx/blockzero</code> · fee <span id="feeBig">…</span>
</div>

<h2>Pool status</h2>
<div class="grid fixed-6">
  <div class="card"><div class="label">Network hashrate</div><div class="value" id="netHash">—</div><div class="sub" id="netDiff">—</div></div>
  <div class="card" title="Pool hashrate is the sum of all connected workers' submitted-work rates. 'implied' is the back-derived rate from how many of the last 30 network blocks the pool actually won — if the two numbers diverge a lot, the submitted-work figure is being inflated by vardiff jitter."><div class="label">Pool hashrate</div><div class="value" id="poolHash">—</div><div class="sub" id="poolWorkers">— active workers</div></div>
  <div class="card" title="Pool share is computed from submitted work. Capture rate is the share of the last 30 network blocks this pool actually won — slower to react but matches what miners feel. Big gap between the two means hashrate display is overshooting (usually after a burst worker connected)."><div class="label">Pool share</div><div class="value" id="poolShare">—</div><div class="sub" id="captureRate">capture —</div><div class="sub" id="etaNext">ETA next block —</div></div>
  <div class="card"><div class="label">Current round</div><div class="value" id="currentEffort">—</div><div class="sub" id="roundDuration">round age —</div></div>
  <div class="card"><div class="label">Chain tip</div><div class="value" id="lastBlock">—</div><div class="sub">network height</div></div>
  <div class="card"><div class="label">Blocks found</div><div class="value" id="blocksFoundCount">—</div><div class="sub">since pool start</div></div>
</div>

<h2>Active workers</h2>
<div class="table-scroll">
<table id="workersTable"><thead>
  <tr><th>Address</th><th>Worker</th><th>Hashrate</th><th>Shares</th><th>Connected</th><th>Last share</th></tr>
</thead><tbody><tr><td colspan="6" class="empty">no workers connected</td></tr></tbody></table>
</div>

<h2>Current round — next coinbase preview</h2>
<p style="color: var(--muted); font-size: 13px; margin: 0 0 12px;">
  Proportional split of the next found block based on shares contributed since the last chain-tip change. The official development-fund output is shown separately. Workers receive a refreshed job with this split roughly every 15 seconds, so very-early finds may still pay slightly less than shown here. The round resets on every new block — ours or the network's.
</p>
<div class="table-scroll">
<table id="pplnsTable"><thead>
  <tr><th>Recipient</th><th>Type</th><th>Round share %</th><th>Estimated</th></tr>
</thead><tbody><tr><td colspan="4" class="empty">no shares in current round yet</td></tr></tbody></table>
</div>

<h2 style="display:flex; align-items:baseline; gap:12px;">
  <span>Recent blocks</span>
  <a href="/blocks" style="font-size:13px; color: var(--muted); font-weight:400; text-transform: none; letter-spacing:0;">view all →</a>
</h2>
<div class="table-scroll">
<table id="blocksTable"><thead>
  <tr><th>Height</th><th>Hash</th><th>Found by</th><th>Effort</th><th>Reward</th><th>When</th></tr>
</thead><tbody><tr><td colspan="6" class="empty">no blocks found yet</td></tr></tbody></table>
</div>

<h2>Notifications &amp; API</h2>
<div class="grid" style="grid-template-columns: 1fr 1fr; gap: 14px;">
  <div class="card" style="text-align:left; padding: 18px;">
    <div class="label" style="margin-bottom: 6px;">Telegram notifications</div>
    <p style="margin: 0 0 12px; line-height: 1.55;">
      Get a ping every time the pool finds a block, with your hashrate, network share and balance.
    </p>
    <p style="margin: 0 0 12px; line-height: 1.55;">
      Open <a href="https://t.me/BLOZMiningPoolBot" style="color: var(--accent2);">@BLOZMiningPoolBot</a> and send:
    </p>
    <pre style="margin: 0;">/watch bz1qYOURADDRESS</pre>
    <p style="margin: 10px 0 0; color: var(--muted); font-size: 12px;">
      Commands: <code>/status</code> · <code>/unwatch</code> · <code>/help</code>
    </p>
  </div>
  <div class="card" style="text-align:left; padding: 18px;">
    <div class="label" style="margin-bottom: 6px;">Explorer API</div>
    <p style="margin: 0 0 12px; line-height: 1.55;">
      Full read-only JSON API on the block explorer — same data used by this dashboard and the Telegram bot.
    </p>
    <pre style="margin: 0; line-height: 1.5;">GET https://explorer.bloz.cc/api/blocks/tip/height
GET https://explorer.bloz.cc/api/mining/hashrate
GET https://explorer.bloz.cc/api/address/&lt;bz1q…&gt;
GET https://explorer.bloz.cc/api/block/&lt;hash|height&gt;
GET https://explorer.bloz.cc/api/tx/&lt;txid&gt;</pre>
    <p style="margin: 10px 0 0; color: var(--muted); font-size: 12px;">
      Pool stats: <a href="/api/stats" style="color: var(--accent2);">/api/stats</a> ·
      <a href="/api/blocks" style="color: var(--accent2);">/api/blocks</a> ·
      <a href="/api/workers" style="color: var(--accent2);">/api/workers</a>
    </p>
  </div>
</div>

<footer>
  <a href="https://pool.bloz.cc">pool.bloz.cc</a> · <a href="https://explorer.bloz.cc">explorer.bloz.cc</a> · <a href="https://discord.gg/z7vaB4ate" target="_blank" rel="noopener">Discord</a> · <span id="uptime">—</span> <span id="snapshotAge" class="ts" style="margin-left: 8px;"></span>
  <div id="hardenStats" class="ts" style="margin-top: 6px; opacity: 0.7;"></div>
</footer>
</div>

<script>
function fmtHash(h) {
  if (h == null) return '—';
  const u = ['H/s','kH/s','MH/s','GH/s']; let i = 0;
  while (h >= 1000 && i < 3) { h /= 1000; i++; }
  return h.toFixed(h < 10 ? 2 : h < 100 ? 1 : 0) + ' ' + u[i];
}
function fmtBLOZ(sats) {
  return (Number(sats) / 1e8).toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 8}) + ' BLOZ';
}
function fmtAddr(a) { return a ? a.slice(0,8)+'…'+a.slice(-6) : '—'; }
// HTML-escape user-supplied strings before injection. Worker names are already
// sanitized at login (only [A-Za-z0-9_-]), but escape is defense-in-depth for
// any historical block data, addresses, agent strings, etc.
function esc(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function fmtAgo(sec) {
  if (sec == null) return '—';
  if (sec < 60) return sec + 's ago';
  if (sec < 3600) return Math.floor(sec/60) + 'm ago';
  if (sec < 86400) return Math.floor(sec/3600) + 'h ago';
  return Math.floor(sec/86400) + 'd ago';
}
function fmtUptime(sec) {
  if (sec == null) return '—';
  const d = Math.floor(sec/86400);
  const h = Math.floor((sec % 86400) / 3600);
  // Coarse on purpose — "3d 14h" beats "3d 14h 27m 09s" for an at-a-glance feel.
  if (d > 0) return d + 'd ' + h + 'h';
  if (h > 0) return h + 'h';
  // Under an hour: still show something so a fresh boot doesn't read as "—".
  return Math.max(1, Math.floor(sec/60)) + 'm';
}
function fmtDuration(sec) {
  if (sec == null) return '—';
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.floor(sec/60) + 'm ' + (sec%60) + 's';
  if (sec < 86400) return Math.floor(sec/3600) + 'h ' + Math.floor((sec%3600)/60) + 'm';
  return Math.floor(sec/86400) + 'd ' + Math.floor((sec%86400)/3600) + 'h';
}
function fmtEffort(pct) {
  if (pct == null) return '—';
  const cls = pct < 80 ? 'effort-good' : pct < 200 ? 'effort-meh' : 'effort-bad';
  return '<span class="' + cls + '">' + (pct < 10 ? pct.toFixed(2) : pct.toFixed(1)) + '%</span>';
}
function explorerBlockUrl(h) { return 'https://explorer.bloz.cc/block-height/' + encodeURIComponent(h); }
function explorerAddrUrl(a) { return 'https://explorer.bloz.cc/address/' + encodeURIComponent(a); }

async function refresh() {
  try {
    const [stats, workers, blocks, pplns] = await Promise.all([
      fetch('/api/stats').then(r=>r.json()),
      fetch('/api/workers').then(r=>r.json()),
      fetch('/api/blocks').then(r=>r.json()),
      fetch('/api/pplns').then(r=>r.json()),
    ]);
    document.getElementById('endpoint').textContent = stats.endpoint;
    document.getElementById('endpointBig').textContent = stats.endpoint;
    const feeText = (stats.fee_fraction * 100).toFixed(1) + '% prop'
      + (stats.solo_fee_fraction != null ? ' / ' + (stats.solo_fee_fraction * 100).toFixed(1) + '% solo' : '')
      + (stats.dev_fund_fraction != null ? ' + ' + (stats.dev_fund_fraction * 100).toFixed(1) + '% dev fund' : '');
    document.getElementById('fee').textContent = feeText;
    document.getElementById('feeBig').textContent = feeText;
    if (document.getElementById('poolTag') && stats.pool_tag) {
      document.getElementById('poolTag').textContent = stats.pool_tag;
    }
    document.getElementById('netHash').textContent = fmtHash(stats.network_hashrate);
    document.getElementById('netDiff').textContent = 'diff ' + stats.network_difficulty.toFixed(6) + ' · est. last 30 blocks';
    document.getElementById('poolHash').textContent = fmtHash(stats.pool_hashrate);
    // Show "implied" only once it's settled enough to be meaningful — for the
    // first few minutes after pool start the capture-rate EMA hasn't caught
    // up and the implied number would be misleading.
    var poolHashSub = stats.active_workers + ' active worker' + (stats.active_workers === 1 ? '' : 's');
    if (stats.pool_hashrate_implied != null && stats.pool_capture_pct != null) {
      poolHashSub += ' · implied ' + fmtHash(stats.pool_hashrate_implied);
    }
    document.getElementById('poolWorkers').textContent = poolHashSub;
    document.getElementById('poolShare').textContent = stats.pool_share_pct
      ? stats.pool_share_pct.toFixed(stats.pool_share_pct < 10 ? 2 : 1) + '%'
      : '—';
    // Capture line: same '%' formatting rule as pool share so the eye can
    // compare them at a glance.
    var captureEl = document.getElementById('captureRate');
    if (captureEl) {
      var winLabel = stats.pool_capture_window ? ' (last ' + stats.pool_capture_window + ')' : '';
      captureEl.textContent = stats.pool_capture_pct != null
        ? 'capture ' + stats.pool_capture_pct.toFixed(stats.pool_capture_pct < 10 ? 2 : 1) + '%' + winLabel
        : 'capture —';
    }
    document.getElementById('etaNext').textContent = stats.expected_seconds_per_block
      ? 'ETA next block ~' + fmtDuration(Math.round(stats.expected_seconds_per_block))
      : 'ETA next block —';
    document.getElementById('currentEffort').innerHTML = fmtEffort(stats.current_effort_pct);
    document.getElementById('roundDuration').textContent =
      'round age ' + fmtDuration(Math.floor((Date.now() - stats.round_started_at) / 1000))
      + ' · ' + stats.round_shares_total + ' shares';
    document.getElementById('lastBlock').textContent = stats.tip_height;
    document.getElementById('blocksFoundCount').textContent = stats.blocks_found;
    document.getElementById('uptime').textContent = 'uptime ' + fmtUptime(stats.uptime_sec);

    // Hardening + vardiff snapshot. Only shows once any of the counters is
    // non-zero — quiet on a clean pool, informative when something's going on.
    const hardEl = document.getElementById('hardenStats');
    if (hardEl) {
      const bits = [];
      if (stats.vardiff_enabled) {
        const p50 = stats.vardiff_diff_p50;
        const p95 = stats.vardiff_diff_p95;
        if (p50 != null) bits.push('vardiff p50=' + p50.toLocaleString() + ' · p95=' + (p95 != null ? p95.toLocaleString() : '—'));
      }
      if (stats.dedup_hits_total > 0) bits.push('dedup ' + stats.dedup_hits_total);
      if (stats.bad_share_total > 0) bits.push('bad ' + stats.bad_share_total);
      if (stats.bad_share_disconnects_total > 0) bits.push('disconnects ' + stats.bad_share_disconnects_total);
      if (stats.ip_bans_active > 0) bits.push('bans ' + stats.ip_bans_active);
      if (stats.hash_queue_depth > 0) bits.push('hasher q=' + stats.hash_queue_depth);
      hardEl.textContent = bits.length ? bits.join(' · ') : '';
    }

    // Snapshot-freshness hint. The smoothed display values only refresh every
    // 60s — anything older than ~3 minutes is treated as stale.
    const ageEl = document.getElementById('snapshotAge');
    if (ageEl) {
      const age = stats.values_as_of_sec_ago;
      if (age == null || age < 60) ageEl.textContent = '';
      else if (age < 180) ageEl.textContent = '· values as of ' + age + 's ago';
      else ageEl.innerHTML = '· <span style="color: var(--warn);">values ' + Math.floor(age/60) + 'm old, miners reconnecting</span>';
    }

    // workers — gray rows where the last share is suspiciously old.
    function staleClass(secAgo) {
      if (secAgo == null) return '';
      if (secAgo > 180) return ' style="opacity: 0.45;"';
      if (secAgo > 30)  return ' style="opacity: 0.75;"';
      return '';
    }
    const wtbody = document.querySelector('#workersTable tbody');
    if (!workers.length) {
      wtbody.innerHTML = '<tr><td colspan="6" class="empty">no workers connected</td></tr>';
    } else {
      // Collapse connections that share the same (address, worker label) into
      // one row — a rig that reconnects or runs several processes under the
      // same name shouldn't spam ten near-identical lines. Different labels, or
      // the same label under different addresses, stay separate.
      const groups = new Map();
      for (const w of workers) {
        // Group by (address, worker label, mode). Mode is part of the key on
        // purpose: the same rig running one solo and one prop connection earns
        // on two separate streams (own coinbase vs. round share), so those stay
        // two rows even under an identical address + label.
        const solo = w.mode === 'solo';
        const key = w.address + '|' + (w.workername || '') + '|' + (solo ? 'solo' : 'prop');
        let g = groups.get(key);
        if (!g) { g = { address: w.address, workername: w.workername, solo: solo, hashrate: 0, session_shares: 0, lifetime_shares: 0, connected_for_sec: 0, last_share_sec_ago: null, conns: 0 }; groups.set(key, g); }
        g.hashrate += w.hashrate || 0;
        g.session_shares += (w.session_shares != null ? w.session_shares : (w.total_shares || 0));
        g.lifetime_shares = Math.max(g.lifetime_shares, w.lifetime_shares || 0);
        g.connected_for_sec = Math.max(g.connected_for_sec, w.connected_for_sec || 0);
        if (w.last_share_sec_ago != null) g.last_share_sec_ago = (g.last_share_sec_ago == null) ? w.last_share_sec_ago : Math.min(g.last_share_sec_ago, w.last_share_sec_ago);
        g.conns += 1;
      }
      const rows = Array.from(groups.values()).sort((a, b) => b.hashrate - a.hashrate);
      wtbody.innerHTML = rows.map(w => \`
        <tr\${staleClass(w.last_share_sec_ago)}>
          <td class="addr" title="\${esc(w.address)}"><a href="\${esc(explorerAddrUrl(w.address))}" target="_blank">\${esc(fmtAddr(w.address))}</a></td>
          <td>\${w.workername ? esc(w.workername) : '<span style="color: var(--muted);">—</span>'}\${w.conns > 1 ? ' <span class="pill" style="opacity:.6" title="' + w.conns + ' connections merged">×' + w.conns + '</span>' : ''} \${w.solo ? '<span class="pill ok">solo</span>' : '<span class="pill" style="opacity:.55">prop</span>'}</td>
          <td>\${fmtHash(w.hashrate)}</td>
          <td title="lifetime: \${w.lifetime_shares}">\${w.session_shares}</td>
          <td>\${fmtUptime(w.connected_for_sec)}</td>
          <td class="ts">\${fmtAgo(w.last_share_sec_ago)}</td>
        </tr>\`).join('');
    }

    // round preview
    const ptbody = document.querySelector('#pplnsTable tbody');
    if (!pplns.splits || !pplns.splits.length) {
      ptbody.innerHTML = '<tr><td colspan="4" class="empty">no shares in current round yet</td></tr>';
    } else {
      ptbody.innerHTML = pplns.splits.map(s => \`
        <tr>
          <td class="addr" title="\${esc(s.address)}"><a href="\${esc(explorerAddrUrl(s.address))}" target="_blank">\${esc(fmtAddr(s.address))}</a></td>
          <td><span class="pill \${s.kind === 'fee' ? 'warn' : 'ok'}">\${esc(s.kind)}</span></td>
          <td>\${(s.fraction * 100).toFixed(2)}%</td>
          <td>\${fmtBLOZ(s.value_sats)}</td>
        </tr>\`).join('');
    }

    // blocks
    const btbody = document.querySelector('#blocksTable tbody');
    if (!blocks.length) {
      btbody.innerHTML = '<tr><td colspan="6" class="empty">no blocks found yet</td></tr>';
    } else {
      btbody.innerHTML = blocks.slice().reverse().slice(0, 10).map(b => \`
        <tr>
          <td><a href="\${esc(explorerBlockUrl(b.height))}" target="_blank">\${b.height}</a></td>
          <td class="addr"><a href="\${esc(explorerBlockUrl(b.height))}" target="_blank" title="\${esc(b.hash)}">\${esc(b.hash.slice(0,12))}…</a></td>
          <td class="addr" title="\${esc(b.finderAddress)}"><a href="\${esc(explorerAddrUrl(b.finderAddress))}" target="_blank">\${esc(fmtAddr(b.finderAddress))}</a> <span class="ts">/\${b.finderWorkername ? esc(b.finderWorkername) : '—'}</span> \${b.finderMode === 'solo' ? '<span class="pill ok">solo</span>' : '<span class="pill" style="opacity:.55">prop</span>'}</td>
          <td>\${fmtEffort(b.effort_pct)}</td>
          <td>\${fmtBLOZ(b.reward)}</td>
          <td class="ts">\${fmtAgo(Math.floor((Date.now() - b.ts) / 1000))}</td>
        </tr>\`).join('');
    }
  } catch (e) {
    console.warn('refresh failed', e);
  }
}
refresh();
setInterval(refresh, 5000);
</script>
</body></html>`;

// Standalone block list — kept off the main page so the dashboard stays one screen.
const BLOCKS_HTML = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<title>Found blocks · bloz.cc</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root { color-scheme: dark; --bg:#0c0f17; --bg2:#161a26; --fg:#e8eaed; --muted:#8a92a6; --accent:#7c5cff; --accent2:#4af0c1; --warn:#ffb454; --bad:#ff6b6b; --border:#2a2f3d; }
  * { box-sizing: border-box; }
  html, body { max-width: 100%; overflow-x: hidden; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Helvetica, Arial, sans-serif; margin:0; padding:24px; background: var(--bg); color: var(--fg); line-height:1.5; }
  .container { max-width: 1100px; margin: 0 auto; }
  nav.top { display:flex; gap:16px; align-items:center; flex-wrap:wrap; margin-bottom:12px; font-size:13px; }
  nav.top a { color: var(--muted); text-decoration: none; }
  nav.top a:hover { color: var(--fg); }
  h1 { font-weight:600; font-size:28px; margin:0 0 4px; }
  .subline { color: var(--muted); font-size:14px; margin-bottom: 24px; }
  .table-scroll { max-width:100%; overflow-x:auto; -webkit-overflow-scrolling: touch; }
  table { width:100%; min-width:520px; border-collapse:collapse; font-variant-numeric: tabular-nums; }
  th { text-align:left; color: var(--muted); font-weight:500; font-size:12px; text-transform:uppercase; letter-spacing:.06em; padding:10px 12px; border-bottom:1px solid var(--border); }
  td { padding:12px; border-bottom:1px solid var(--border); font-size:14px; }
  tr:hover { background: rgba(255,255,255,0.02); }
  .addr { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--accent2); }
  .ts { color: var(--muted); font-size:12px; }
  a { color: var(--accent2); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .effort-good { color:#6fe7a8; } .effort-meh { color: var(--warn); } .effort-bad { color: var(--bad); }
  .empty { color: var(--muted); padding:16px; text-align:center; font-style:italic; }
  footer { color: var(--muted); margin-top:48px; text-align:center; font-size:12px; }
  @media (max-width: 520px) { body { padding:16px; } h1 { font-size:24px; } }
</style>
</head><body><div class="container">
<nav class="top">
  <a href="https://bloz.cc">bloz.cc</a>
  <a href="/">pool</a>
  <a href="https://explorer.bloz.cc">explorer</a>
  <a href="https://discord.gg/z7vaB4ate" target="_blank" rel="noopener" style="background: #5865F2; color: #fff; padding: 4px 10px; border-radius: 6px; font-weight: 600;">Discord</a>
</nav>
<h1>Found blocks</h1>
<div class="subline">Every block this pool has mined. <strong>Effort %</strong> = round shares used / expected at network difficulty (low = lucky, high = overdue). Hash and finder address link to the BLOZ explorer.</div>
<div class="table-scroll"><table id="blocksTable"><thead>
  <tr><th>Height</th><th>Hash</th><th>Found by</th><th>Effort</th><th>Reward</th><th>When</th></tr>
</thead><tbody><tr><td colspan="6" class="empty">loading…</td></tr></tbody></table></div>
<footer><a href="https://pool.bloz.cc">pool.bloz.cc</a> · <a href="https://explorer.bloz.cc">explorer.bloz.cc</a> · <a href="https://bloz.cc">bloz.cc</a> · <a href="https://discord.gg/z7vaB4ate" target="_blank" rel="noopener">Discord</a></footer>
</div>
<script>
function esc(s){if(s==null)return'';return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function fmtAddr(a){return a?a.slice(0,8)+'…'+a.slice(-6):'—';}
function fmtBLOZ(s){return (Number(s)/1e8).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:8})+' BLOZ';}
function fmtAgo(s){if(s==null)return'—';if(s<60)return s+'s ago';if(s<3600)return Math.floor(s/60)+'m ago';if(s<86400)return Math.floor(s/3600)+'h ago';return Math.floor(s/86400)+'d ago';}
function fmtEffort(pct){if(pct==null)return'—';const cls=pct<80?'effort-good':pct<200?'effort-meh':'effort-bad';return '<span class="'+cls+'">'+(pct<10?pct.toFixed(2):pct.toFixed(1))+'%</span>';}
function exB(h){return 'https://explorer.bloz.cc/block-height/'+encodeURIComponent(h);}
function exA(a){return 'https://explorer.bloz.cc/address/'+encodeURIComponent(a);}
async function refresh() {
  try {
    const blocks = await fetch('/api/blocks').then(r=>r.json());
    const tbody = document.querySelector('#blocksTable tbody');
    if (!blocks.length) { tbody.innerHTML = '<tr><td colspan="6" class="empty">no blocks found yet</td></tr>'; return; }
    tbody.innerHTML = blocks.slice().reverse().map(b => \`
      <tr>
        <td><a href="\${esc(exB(b.height))}" target="_blank">\${b.height}</a></td>
        <td class="addr"><a href="\${esc(exB(b.height))}" target="_blank" title="\${esc(b.hash)}">\${esc(b.hash.slice(0,12))}…</a></td>
        <td class="addr" title="\${esc(b.finderAddress)}"><a href="\${esc(exA(b.finderAddress))}" target="_blank">\${esc(fmtAddr(b.finderAddress))}</a> <span class="ts">/\${b.finderWorkername ? esc(b.finderWorkername) : '—'}</span> \${b.finderMode === 'solo' ? '<span class="pill ok">solo</span>' : '<span class="pill" style="opacity:.55">prop</span>'}</td>
        <td>\${fmtEffort(b.effort_pct)}</td>
        <td>\${fmtBLOZ(b.reward)}</td>
        <td class="ts">\${fmtAgo(Math.floor((Date.now() - b.ts) / 1000))}</td>
      </tr>\`).join('');
  } catch (e) { console.warn('refresh fail', e); }
}
refresh(); setInterval(refresh, 10000);
</script>
</body></html>`;

export function startApiServer({
    port = 3335,
    host = '0.0.0.0',
    getSnapshot,
    getHistory = null,
    getWorkerHistory = null,
    getAllBlocks = null,
    rpc = null,
}) {
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const send = (status, body, contentType = 'application/json') => {
            res.writeHead(status, {
                'Content-Type': contentType,
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*',
            });
            res.end(body);
        };
        // CORS preflight for the wallet's POST /api/wallet/broadcast (JSON body
        // makes it a non-simple request — Firefox/Chrome send OPTIONS first
        // and abort the real POST if the answer isn't quite right).
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type',
                'Access-Control-Max-Age': '600',
            });
            return res.end();
        }
        // Lazy body reader for POST routes — only collected when actually needed.
        const readBody = () => new Promise((resolve, reject) => {
            const chunks = [];
            let bytes = 0;
            req.on('data', (c) => {
                bytes += c.length;
                if (bytes > 300_000) { req.destroy(); reject(new Error('body-too-large')); return; }
                chunks.push(c);
            });
            req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            req.on('error', reject);
        });
        try {
            if (url.pathname === '/') return send(200, DASHBOARD_HTML, 'text/html; charset=utf-8');
            if (url.pathname === '/blocks' || url.pathname === '/blocks/') return send(200, BLOCKS_HTML, 'text/html; charset=utf-8');
            if (rpc && url.pathname.startsWith('/api/wallet/')) {
                const handled = await handleWalletRoute({ req, url, rpc, send, readBody });
                if (handled) return;
            }
            // /api/history → pool snapshots in window (default last 24h)
            if (url.pathname === '/api/history' && getHistory) {
                const from = parseInt(url.searchParams.get('from') || '0', 10) || null;
                const to = parseInt(url.searchParams.get('to') || '0', 10) || null;
                return send(200, JSON.stringify(getHistory({ from, to })));
            }
            // /api/history/worker?address=… → per-worker timeseries
            if (url.pathname === '/api/history/worker' && getWorkerHistory) {
                const addr = url.searchParams.get('address');
                if (!addr) return send(400, JSON.stringify({ error: 'address-required' }));
                const from = parseInt(url.searchParams.get('from') || '0', 10) || null;
                const to = parseInt(url.searchParams.get('to') || '0', 10) || null;
                return send(200, JSON.stringify(getWorkerHistory(addr, { from, to })));
            }
            // /api/blocks/all → paginated full block history
            if (url.pathname === '/api/blocks/all' && getAllBlocks) {
                const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10), 1000);
                const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10), 0);
                return send(200, JSON.stringify(getAllBlocks(limit, offset)));
            }
            if (url.pathname.startsWith('/api/')) {
                const part = url.pathname.slice(5);
                const snap = await getSnapshot();
                const data = snap[part];
                if (data === undefined) return send(404, JSON.stringify({ error: 'not-found' }));
                return send(200, JSON.stringify(data));
            }
            send(404, JSON.stringify({ error: 'not-found' }));
        } catch (e) {
            send(500, JSON.stringify({ error: e.message }));
        }
    });
    return new Promise((resolve) => {
        server.listen(port, host, () => resolve(server));
    });
}
