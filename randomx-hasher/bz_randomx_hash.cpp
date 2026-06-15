// BlockZero RandomX standalone hasher.
//
// Reads (seed_hash_hex, header_hex) pairs from stdin (one per line),
// writes pow_hash_hex (lowercase, 64 chars) to stdout.
//
// Built against blockzero-core's pow_randomx module so it is bit-exact
// with the node's own consensus check.

#include <pow_randomx.h>
#include <uint256.h>
#include <util/strencodings.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <span>
#include <string>
#include <vector>

namespace {

bool hex_to_bytes(const std::string& hex, std::vector<unsigned char>& out)
{
    if (hex.size() % 2 != 0) return false;
    out.clear();
    out.reserve(hex.size() / 2);
    for (size_t i = 0; i < hex.size(); i += 2) {
        char c1 = hex[i], c2 = hex[i + 1];
        auto hex_val = [](char c) -> int {
            if (c >= '0' && c <= '9') return c - '0';
            if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
            if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
            return -1;
        };
        int v1 = hex_val(c1), v2 = hex_val(c2);
        if (v1 < 0 || v2 < 0) return false;
        out.push_back((unsigned char)((v1 << 4) | v2));
    }
    return true;
}

} // namespace

// Seed convention:
//   - We treat the hex string as display-order (most significant byte first),
//     same as uint256::GetHex()/uint256(std::string) round-trip.
//   - Header bytes are passed through unchanged (raw wire bytes).
int main(int argc, char** argv)
{
    // Single-shot mode: bz_randomx_hash <seed_hash_hex_display> <header_hex_wire>
    if (argc == 3) {
        std::string_view seed_arg{argv[1]};
        if (seed_arg.size() != 64) {
            std::fprintf(stderr, "ERR seed_hash must be 64 hex chars (got %zu)\n", seed_arg.size());
            return 1;
        }
        std::vector<unsigned char> header_bytes;
        if (!hex_to_bytes(argv[2], header_bytes) || header_bytes.size() != 80) {
            std::fprintf(stderr, "ERR header must be 80 bytes hex (got %zu)\n", header_bytes.size());
            return 1;
        }
        auto key_opt = uint256::FromHex(seed_arg);
        if (!key_opt) { std::fprintf(stderr, "ERR seed_hash hex invalid\n"); return 1; }
        uint256 key = *key_opt;
        uint256 pow = RandomXComputeHash(key, std::span<const unsigned char>{header_bytes.data(), header_bytes.size()});
        std::printf("%s\n", pow.GetHex().c_str());
        return 0;
    }

    // Streaming mode: read "seed_hex_display header_hex_wire" lines from stdin
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        size_t sp = line.find(' ');
        if (sp == std::string::npos) { std::printf("ERR\n"); std::fflush(stdout); continue; }
        std::string seed_hex = line.substr(0, sp);
        std::vector<unsigned char> header_bytes;
        if (seed_hex.size() != 64) { std::printf("ERR\n"); std::fflush(stdout); continue; }
        if (!hex_to_bytes(line.substr(sp + 1), header_bytes) || header_bytes.size() != 80) { std::printf("ERR\n"); std::fflush(stdout); continue; }
        auto key_opt = uint256::FromHex(seed_hex);
        if (!key_opt) { std::printf("ERR\n"); std::fflush(stdout); continue; }
        uint256 key = *key_opt;
        uint256 pow = RandomXComputeHash(key, std::span<const unsigned char>{header_bytes.data(), header_bytes.size()});
        std::printf("%s\n", pow.GetHex().c_str());
        std::fflush(stdout);
    }
    return 0;
}
