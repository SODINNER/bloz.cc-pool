// Unit tests for the hardening pass: vardiff math, extranonce uint32, hex helper.
//
// Run with: node --test test/hardening.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { VardiffState, diffToTargetHex } from '../lib/vardiff.js';
import { makeExtraNonce } from '../lib/job-manager.js';
import { isHex } from '../lib/encoding.js';
import { PoolStats } from '../lib/stats.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('diffToTargetHex matches the pool baseline target', () => {
    assert.equal(
        diffToTargetHex(131072),
        '00007fff' + 'f'.repeat(56),
        'diff 131072 should round-trip to the historical pool poolTargetHex'
    );
});

test('diffToTargetHex scales correctly across the diff range', () => {
    // diff 1 → max target = all 'f's
    assert.equal(diffToTargetHex(1), 'f'.repeat(64));
    // higher diffs produce shorter leading-zero-prefix targets
    assert.ok(diffToTargetHex(256).startsWith('00ff'));
    assert.ok(diffToTargetHex(2 ** 32).startsWith('00000000ff'));
});

test('vardiff raises diff when shares come in faster than target', () => {
    const v = new VardiffState({
        startDiff: 1000, minDiff: 256, maxDiff: 2 ** 32, targetIntervalMs: 10_000,
    });
    // Simulate fast shares (1s interval) by backdating lastShareTs.
    for (let i = 0; i < 6; i++) {
        v.lastShareTs = Date.now() - 1000;
        v.recordShare();
    }
    assert.ok(v.diff > 1000, `expected diff to rise from 1000, got ${v.diff}`);
    assert.ok(v.diff <= 4000, `expected stepLimit (4×) cap, got ${v.diff}`);
});

test('vardiff lowers diff when shares come in slower than target', () => {
    const v = new VardiffState({
        startDiff: 1_000_000, minDiff: 256, maxDiff: 2 ** 32, targetIntervalMs: 10_000,
    });
    for (let i = 0; i < 6; i++) {
        v.lastShareTs = Date.now() - 100_000;  // 100s/share, way too slow
        v.recordShare();
    }
    assert.ok(v.diff < 1_000_000, `expected diff to drop from 1M, got ${v.diff}`);
    assert.ok(v.diff >= 250_000, `expected stepLimit (1/4×) cap, got ${v.diff}`);
});

test('vardiff stays put when share rate is within ±40% of target', () => {
    const v = new VardiffState({
        startDiff: 10_000, minDiff: 256, maxDiff: 2 ** 32, targetIntervalMs: 10_000,
    });
    for (let i = 0; i < 6; i++) {
        v.lastShareTs = Date.now() - 9_500;  // 0.95× target, well inside hysteresis
        const r = v.recordShare();
        assert.equal(r, null, 'should not retarget inside hysteresis band');
    }
    assert.equal(v.diff, 10_000);
});

test('vardiff respects min/max bounds', () => {
    const v = new VardiffState({
        startDiff: 1_000, minDiff: 256, maxDiff: 4_000, targetIntervalMs: 10_000,
    });
    // Hammer fast shares so the step would normally push past maxDiff.
    for (let i = 0; i < 50; i++) {
        v.lastShareTs = Date.now() - 100;
        v.recordShare();
    }
    assert.equal(v.diff, 4_000, 'maxDiff cap should hold');
});

test('makeExtraNonce uses 4 bytes for workerId (no uint16 wraparound)', () => {
    // 0x80000000 > 0xffff — would silently mask under the old uint16 impl.
    const a = makeExtraNonce(0x80000000);
    assert.equal(a.length, 8);
    assert.equal(a.readUInt32BE(0), 0x80000000);
    // Distinct workerIds must produce distinct first-4-byte prefixes.
    const b = makeExtraNonce(0x80000001);
    assert.notEqual(a.readUInt32BE(0), b.readUInt32BE(0));
});

test('makeExtraNonce randomises the last 4 bytes per call', () => {
    const seen = new Set();
    for (let i = 0; i < 32; i++) seen.add(makeExtraNonce(7).subarray(4).toString('hex'));
    // Birthday math: 32 random uint32s collide with vanishing probability,
    // so a unique-count of < 30 indicates the randomBytes call is broken.
    assert.ok(seen.size > 30, `expected ~32 distinct suffixes, got ${seen.size}`);
});

test('PoolStats persists vardiff across instances and evicts stale entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bz-stats-'));
    const statePath = join(dir, 'stats.json');
    try {
        const a = new PoolStats({ statePath, lifetimeVardiffTtlMs: 60_000 });
        assert.equal(a.getLifetimeVardiff('bz1qabc', 'rig1'), null, 'fresh state → no entry');
        a.setLifetimeVardiff('bz1qabc', 'rig1', 50_000);
        a.setLifetimeVardiff('bz1qabc', '', 8_000);  // no workername → empty string
        a._maybeFlush(true);  // force save without spinning up the timer

        const b = new PoolStats({ statePath, lifetimeVardiffTtlMs: 60_000 });
        assert.equal(b.getLifetimeVardiff('bz1qabc', 'rig1'), 50_000);
        assert.equal(b.getLifetimeVardiff('bz1qabc', ''), 8_000);
        assert.equal(b.getLifetimeVardiff('bz1qabc', 'never-seen'), null);

        // Forge a stale lastSeenMs and confirm get() evicts it.
        b.lifetimeVardiff.set('bz1qabc|rig1', { diff: 99_000, lastSeenMs: Date.now() - 120_000 });
        assert.equal(b.getLifetimeVardiff('bz1qabc', 'rig1'), null, 'past TTL → returns null');
        assert.ok(!b.lifetimeVardiff.has('bz1qabc|rig1'), 'stale entry was removed');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('isHex rejects non-hex, wrong length, non-string', () => {
    assert.ok(isHex('deadbeef', 4));
    assert.ok(isHex('DEADBEEF', 4));
    assert.ok(!isHex('deadbee', 4));           // too short
    assert.ok(!isHex('deadbeef00', 4));        // too long
    assert.ok(!isHex('deadbeez', 4));          // not hex
    assert.ok(!isHex('', 4));                  // empty
    assert.ok(!isHex(null, 4));
    assert.ok(!isHex(undefined, 4));
    assert.ok(!isHex(0xdeadbeef, 4));          // not a string
    // Real-world payload sizes that the share-submit paths use:
    assert.ok(isHex('a'.repeat(160), 80));     // native header
    assert.ok(isHex('a'.repeat(8), 4));        // cn nonce
    assert.ok(isHex('a'.repeat(64), 32));      // cn result hash
});
