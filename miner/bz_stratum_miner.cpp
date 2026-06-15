// BlockZero fast-mode multi-thread stratum miner.
//
// Connects to a bz-pool pool-server, hashes block headers with RandomX
// (full-mem fast mode), submits shares whose pow_hash <= target_pool.
//
// Wire format: JSON-line over plain TCP (see PROTOCOL.md).

#include <randomx.h>

#include <arpa/inet.h>
#include <netdb.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <random>
#include <span>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

// ---- tiny hex helpers ----
static inline int hexv(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}
static bool hex_to_bytes(std::string_view h, std::vector<uint8_t>& out) {
    if (h.size() % 2) return false;
    out.clear(); out.reserve(h.size() / 2);
    for (size_t i = 0; i < h.size(); i += 2) {
        int a = hexv(h[i]), b = hexv(h[i + 1]);
        if (a < 0 || b < 0) return false;
        out.push_back(uint8_t((a << 4) | b));
    }
    return true;
}
static std::string bytes_to_hex(const uint8_t* p, size_t n) {
    static const char* hx = "0123456789abcdef";
    std::string s(n * 2, '\0');
    for (size_t i = 0; i < n; ++i) { s[2 * i] = hx[p[i] >> 4]; s[2 * i + 1] = hx[p[i] & 0x0f]; }
    return s;
}

// ---- tiny JSON helpers (only what we need) ----
// Parses {"key":"value"} or {"key":number} for top-level shallow keys.
struct JsonObj {
    std::string raw;
    bool has(std::string_view k) const { return raw.find(std::string("\"") + std::string(k) + "\"") != std::string::npos; }
    std::string get_str(std::string_view k) const {
        auto kpos = raw.find(std::string("\"") + std::string(k) + "\"");
        if (kpos == std::string::npos) return "";
        auto colon = raw.find(':', kpos);
        if (colon == std::string::npos) return "";
        auto qopen = raw.find('"', colon);
        if (qopen == std::string::npos) return "";
        auto qclose = raw.find('"', qopen + 1);
        if (qclose == std::string::npos) return "";
        return raw.substr(qopen + 1, qclose - qopen - 1);
    }
    long get_num(std::string_view k) const {
        auto kpos = raw.find(std::string("\"") + std::string(k) + "\"");
        if (kpos == std::string::npos) return 0;
        auto colon = raw.find(':', kpos);
        if (colon == std::string::npos) return 0;
        size_t i = colon + 1;
        while (i < raw.size() && (raw[i] == ' ' || raw[i] == '\t')) i++;
        long sign = 1, val = 0;
        if (i < raw.size() && raw[i] == '-') { sign = -1; i++; }
        while (i < raw.size() && raw[i] >= '0' && raw[i] <= '9') { val = val * 10 + (raw[i] - '0'); i++; }
        return sign * val;
    }
};

// ---- target compare (big-endian display order hex) ----
static bool hash_le_target(const uint8_t hash_be[32], const std::vector<uint8_t>& target_be) {
    // both buffers are display-order (most-significant byte first), 32 bytes each
    for (size_t i = 0; i < 32; ++i) {
        if (hash_be[i] < target_be[i]) return true;
        if (hash_be[i] > target_be[i]) return false;
    }
    return true; // equal
}

// ---- shared state: current job ----
struct Job {
    long job_id = 0;
    std::vector<uint8_t> seed_hash;          // 32 bytes display-order
    std::vector<uint8_t> header_prefix;      // 76 bytes
    std::vector<uint8_t> target_pool_be;     // 32 bytes display-order
    std::vector<uint8_t> target_network_be;  // 32 bytes display-order
    long height = 0;
};

class StratumClient {
public:
    StratumClient(std::string host, uint16_t port, std::string name)
        : host_(std::move(host)), port_(port), name_(std::move(name)) {}

    bool connect_and_login() {
        struct addrinfo hints{}; hints.ai_family = AF_INET; hints.ai_socktype = SOCK_STREAM;
        struct addrinfo* res = nullptr;
        std::string portstr = std::to_string(port_);
        int rc = getaddrinfo(host_.c_str(), portstr.c_str(), &hints, &res);
        if (rc != 0) { std::fprintf(stderr, "getaddrinfo: %s\n", gai_strerror(rc)); return false; }
        sock_ = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
        if (sock_ < 0) { perror("socket"); freeaddrinfo(res); return false; }
        if (::connect(sock_, res->ai_addr, res->ai_addrlen) < 0) {
            perror("connect"); freeaddrinfo(res); close(sock_); sock_ = -1; return false;
        }
        freeaddrinfo(res);
        send_line(std::string("{\"type\":\"login\",\"name\":\"") + name_ + "\"}\n");
        return true;
    }

    // returns 0 on EOF/error
    bool read_line(std::string& out) {
        out.clear();
        char c;
        while (true) {
            ssize_t r = recv(sock_, &c, 1, 0);
            if (r <= 0) return false;
            if (c == '\n') return true;
            out.push_back(c);
        }
    }

    void send_line(std::string l) {
        std::lock_guard<std::mutex> g(send_mu_);
        ::send(sock_, l.data(), l.size(), 0);
    }

    int fd() const { return sock_; }

private:
    std::string host_, name_;
    uint16_t port_;
    int sock_ = -1;
    std::mutex send_mu_;
};

// ---- globals for hashing threads ----
static std::atomic<uint64_t> g_total_hashes{0};
static std::atomic<uint64_t> g_total_shares{0};

// Shared RandomX setup. We rebuild cache/dataset when seed_hash changes.
struct RxContext {
    randomx_flags flags{};
    randomx_cache* cache = nullptr;
    randomx_dataset* dataset = nullptr;
    std::vector<uint8_t> current_seed;       // currently loaded seed
    std::mutex mu;                            // protects swap-out of cache/dataset
};

static void init_dataset(RxContext& ctx, const std::vector<uint8_t>& new_seed_display) {
    if (ctx.current_seed == new_seed_display && ctx.cache && ctx.dataset) return;
    std::fprintf(stderr, "[rx] (re)initializing dataset for seed %s…\n",
                 bytes_to_hex(new_seed_display.data(), 4).c_str());
    auto t0 = std::chrono::steady_clock::now();

    if (!ctx.cache) {
        ctx.cache = randomx_alloc_cache(ctx.flags);
        if (!ctx.cache) { std::fprintf(stderr, "[rx] alloc_cache failed\n"); std::exit(1); }
    }
    // uint256-in-bitcoind stores hex strings in display order but internally lays
    // out bytes little-endian; RandomXComputeHash passes those reversed bytes to
    // the RandomX library. We must match that by reversing the seed.
    std::vector<uint8_t> seed_le(new_seed_display.rbegin(), new_seed_display.rend());
    randomx_init_cache(ctx.cache, seed_le.data(), seed_le.size());

    if (!ctx.dataset) {
        ctx.dataset = randomx_alloc_dataset(ctx.flags);
        if (!ctx.dataset) { std::fprintf(stderr, "[rx] alloc_dataset failed\n"); std::exit(1); }
    }
    // parallel init
    unsigned nthreads = std::thread::hardware_concurrency();
    if (nthreads == 0) nthreads = 4;
    unsigned long count = randomx_dataset_item_count();
    std::vector<std::thread> threads;
    for (unsigned t = 0; t < nthreads; ++t) {
        unsigned long a = (count * t) / nthreads;
        unsigned long b = (count * (t + 1)) / nthreads;
        threads.emplace_back([&, a, b]() { randomx_init_dataset(ctx.dataset, ctx.cache, a, b - a); });
    }
    for (auto& th : threads) th.join();

    ctx.current_seed = new_seed_display;
    double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    std::fprintf(stderr, "[rx] dataset ready in %.1fs (%u threads)\n", secs, nthreads);
}

// Worker thread: hashes nonces in its slice and submits shares.
static void worker_thread(unsigned thread_id, unsigned nthreads,
                          RxContext& ctx, std::shared_ptr<Job>& current_job, std::mutex& job_mu,
                          StratumClient& client, std::atomic<long>& share_seq) {
    // Per-thread VM, sharing the dataset.
    randomx_vm* vm = nullptr;
    std::shared_ptr<Job> last_job;
    std::vector<uint8_t> header(80);
    uint8_t out_hash[32]{};

    while (true) {
        std::shared_ptr<Job> job;
        { std::lock_guard<std::mutex> g(job_mu); job = current_job; }
        if (!job) { std::this_thread::sleep_for(std::chrono::milliseconds(50)); continue; }
        if (job.get() != last_job.get()) {
            // Job changed → may need new VM (seed change) and reset header
            last_job = job;
            std::memcpy(header.data(), job->header_prefix.data(), 76);
            // recreate VM if dataset key changed (init_dataset was called by main thread)
            if (vm) { randomx_destroy_vm(vm); vm = nullptr; }
        }
        if (!vm) {
            // wait until main thread finishes dataset init
            {
                std::lock_guard<std::mutex> g(ctx.mu);
                if (ctx.current_seed != job->seed_hash) { std::this_thread::sleep_for(std::chrono::milliseconds(50)); continue; }
            }
            vm = randomx_create_vm(ctx.flags, nullptr, ctx.dataset);
            if (!vm) { std::fprintf(stderr, "[rx] create_vm failed\n"); std::exit(1); }
        }

        // Local nonce iteration in our slice. Use a random starting offset per thread.
        std::mt19937 rng(thread_id ^ uint32_t(std::chrono::steady_clock::now().time_since_epoch().count()));
        uint32_t nonce_base = uint32_t(rng() & 0xfffff000u) | thread_id;
        const uint32_t step = nthreads;

        for (uint32_t i = 0; i < 0xfffffu; ++i) {   // ~1M nonces per chunk
            uint32_t nonce = nonce_base + i * step;
            // write LE
            header[76] = nonce & 0xff;
            header[77] = (nonce >> 8) & 0xff;
            header[78] = (nonce >> 16) & 0xff;
            header[79] = (nonce >> 24) & 0xff;
            randomx_calculate_hash(vm, header.data(), header.size(), out_hash);
            g_total_hashes.fetch_add(1, std::memory_order_relaxed);

            if (hash_le_target(out_hash, job->target_pool_be)) {
                long sid = share_seq.fetch_add(1) + 1;
                std::string msg = "{\"type\":\"share\",\"job_id\":" + std::to_string(job->job_id)
                                + ",\"share_id\":" + std::to_string(sid)
                                + ",\"nonce\":" + std::to_string(nonce)
                                + ",\"header\":\"" + bytes_to_hex(header.data(), 80)
                                + "\",\"pow_hash\":\"" + bytes_to_hex(out_hash, 32) + "\"}\n";
                client.send_line(msg);
                g_total_shares.fetch_add(1, std::memory_order_relaxed);
            }
            // job changed mid-iteration?
            if ((i & 0x1fff) == 0) {
                std::shared_ptr<Job> j2;
                { std::lock_guard<std::mutex> g(job_mu); j2 = current_job; }
                if (j2.get() != job.get()) break;
            }
        }
    }
}

int main(int argc, char** argv)
{
    if (argc < 3) {
        std::fprintf(stderr, "usage: bz-stratum-miner <pool_host> <pool_port> [worker_name] [nthreads]\n");
        return 1;
    }
    std::string host = argv[1];
    uint16_t port = uint16_t(std::atoi(argv[2]));
    std::string name = (argc >= 4) ? argv[3] : "bz-miner";
    unsigned nthreads = (argc >= 5) ? unsigned(std::atoi(argv[4])) : std::thread::hardware_concurrency();
    if (nthreads == 0) nthreads = 4;

    std::fprintf(stderr, "bz-stratum-miner connecting to %s:%u as \"%s\" with %u threads (fast mode)\n",
                 host.c_str(), port, name.c_str(), nthreads);

    StratumClient client(host, port, name);
    if (!client.connect_and_login()) return 1;

    // RandomX context (fast mode, full dataset, JIT + AES if available).
    // We intentionally avoid RANDOMX_FLAG_SECURE on macOS because it incurs
    // per-hash mprotect overhead that crushes throughput. Instead we rely on
    // the binary being codesigned with com.apple.security.cs.allow-jit +
    // com.apple.security.cs.allow-unsigned-executable-memory entitlements.
    RxContext ctx;
    ctx.flags = randomx_get_flags() | RANDOMX_FLAG_FULL_MEM;
    std::fprintf(stderr, "[rx] flags=0x%x (FULL_MEM%s%s%s%s)\n", (unsigned)ctx.flags,
                 (ctx.flags & RANDOMX_FLAG_JIT) ? "|JIT" : "",
                 (ctx.flags & RANDOMX_FLAG_HARD_AES) ? "|HARD_AES" : "",
                 (ctx.flags & RANDOMX_FLAG_LARGE_PAGES) ? "|LARGE_PAGES" : "",
                 (ctx.flags & RANDOMX_FLAG_SECURE) ? "|SECURE" : "");

    std::shared_ptr<Job> current_job;
    std::mutex job_mu;
    std::atomic<long> share_seq{0};

    std::vector<std::thread> workers;
    workers.reserve(nthreads);
    for (unsigned t = 0; t < nthreads; ++t) {
        workers.emplace_back(worker_thread, t, nthreads, std::ref(ctx),
                             std::ref(current_job), std::ref(job_mu), std::ref(client), std::ref(share_seq));
    }

    // Periodic stats
    std::thread stats([&]() {
        auto last_t = std::chrono::steady_clock::now();
        uint64_t last_h = 0;
        while (true) {
            std::this_thread::sleep_for(std::chrono::seconds(10));
            uint64_t h = g_total_hashes.load();
            auto now = std::chrono::steady_clock::now();
            double dt = std::chrono::duration<double>(now - last_t).count();
            double rate = (h - last_h) / dt;
            uint64_t s = g_total_shares.load();
            std::fprintf(stderr, "[stats] hashes=%llu rate=%.0f H/s shares=%llu\n",
                         (unsigned long long)h, rate, (unsigned long long)s);
            last_t = now; last_h = h;
        }
    });
    stats.detach();

    // Read messages from pool
    std::string line;
    while (client.read_line(line)) {
        JsonObj j{line};
        std::string type = j.get_str("type");
        if (type == "welcome") {
            std::fprintf(stderr, "welcomed by pool: %s\n", line.c_str());
        } else if (type == "job") {
            auto job = std::make_shared<Job>();
            job->job_id = j.get_num("job_id");
            job->height = j.get_num("height");
            if (!hex_to_bytes(j.get_str("seed_hash"), job->seed_hash) || job->seed_hash.size() != 32) {
                std::fprintf(stderr, "bad seed_hash\n"); continue;
            }
            if (!hex_to_bytes(j.get_str("header_prefix"), job->header_prefix) || job->header_prefix.size() != 76) {
                std::fprintf(stderr, "bad header_prefix\n"); continue;
            }
            if (!hex_to_bytes(j.get_str("target_pool"), job->target_pool_be) || job->target_pool_be.size() != 32) {
                std::fprintf(stderr, "bad target_pool\n"); continue;
            }
            if (!hex_to_bytes(j.get_str("target_network"), job->target_network_be) || job->target_network_be.size() != 32) {
                std::fprintf(stderr, "bad target_network\n"); continue;
            }
            std::fprintf(stderr, "[job] id=%ld height=%ld seed=%s…\n",
                         job->job_id, job->height,
                         bytes_to_hex(job->seed_hash.data(), 4).c_str());
            // (Re)init dataset if seed changed — block until ready.
            {
                std::lock_guard<std::mutex> g(ctx.mu);
                init_dataset(ctx, job->seed_hash);
            }
            { std::lock_guard<std::mutex> g(job_mu); current_job = job; }
        } else if (type == "ok") {
            // share accepted
        } else if (type == "reject") {
            std::fprintf(stderr, "reject share %ld: %s\n", j.get_num("share_id"), j.get_str("reason").c_str());
        } else if (type == "block") {
            std::fprintf(stderr, "🎯 BLOCK FOUND by us! share=%ld hash=%s\n", j.get_num("share_id"), j.get_str("hash").c_str());
        }
    }

    std::fprintf(stderr, "pool disconnected\n");
    for (auto& t : workers) t.detach();
    return 0;
}
