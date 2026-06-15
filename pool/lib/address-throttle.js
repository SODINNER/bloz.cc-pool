// Per-address reconnect throttle. Catches clients that loop
// connect → job → disconnect without ever hashing — e.g. an XMRig built
// against an older fork that doesn't recognise rx/blockzero, or a
// misconfigured worker pointing at the wrong stratum port.
//
// Trigger: more than `limit` zero-share disconnects from the same address
// inside `windowMs`. The address is then parked for `cooldownMs`; further
// logins are rejected at the stratum-login step without ever touching RPC.
//
// Self-healing: any accepted share from that address clears both the
// rolling window AND any active cooldown. A working rig sharing the
// address with a broken one keeps logins open — the legit share is
// proof-of-life that the address has at least one functioning client.

export class AddressThrottle {
    constructor({ windowMs = 60_000, limit = 20, cooldownMs = 300_000, now = () => Date.now() } = {}) {
        this.windowMs = windowMs;
        this.limit = limit;
        this.cooldownMs = cooldownMs;
        this._now = now;
        this.window = new Map();     // address → number[] timestamps
        this.cooldown = new Map();   // address → expiresMs
        this.triggers = 0;           // lifetime cooldown trips
    }

    /** True if the address is currently in cooldown. */
    inCooldown(address) {
        if (!address) return false;
        const exp = this.cooldown.get(address);
        if (!exp) return false;
        if (this._now() > exp) { this.cooldown.delete(address); return false; }
        return true;
    }

    /** Record a worker disconnect that submitted zero shares. Returns true if the
     *  address tipped into cooldown on this call. */
    recordZeroShareDisconnect(address) {
        if (!address) return false;
        const now = this._now();
        const cutoff = now - this.windowMs;
        const arr = this.window.get(address) || [];
        arr.push(now);
        while (arr.length && arr[0] < cutoff) arr.shift();
        if (arr.length > this.limit) {
            this.cooldown.set(address, now + this.cooldownMs);
            this.window.delete(address);
            this.triggers++;
            return true;
        }
        this.window.set(address, arr);
        return false;
    }

    /** Called on every accepted share. Clears both the rolling window and any
     *  active cooldown — the address has proven it has a working worker. */
    clear(address) {
        if (!address) return;
        this.window.delete(address);
        this.cooldown.delete(address);
    }

    /** How many addresses are currently parked. */
    activeCooldownCount() { return this.cooldown.size; }
}
