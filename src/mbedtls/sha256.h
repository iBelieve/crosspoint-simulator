#pragma once

#include <cstddef>
#include <cstdint>
#include <string>

#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/sha.h>
#endif

// One-shot digest (firmware BookmarkUtil::syncId). Uses the host's real
// SHA-256 so sync IDs match the ones a device computes for the same input.
inline int mbedtls_sha256(const unsigned char *input, size_t ilen, unsigned char output[32], int is224) {
  if (is224 != 0 || !output || (!input && ilen != 0)) return -1;
#ifdef __APPLE__
  CC_SHA256(input, static_cast<CC_LONG>(ilen), output);
#else
  SHA256(input, ilen, output);
#endif
  return 0;
}

// The streamed calls keep the input and hash it in one go at the end, because
// the browser build's OpenSSL shim has only the one-shot function.
struct mbedtls_sha256_context {
  std::string input;
};

inline void mbedtls_sha256_init(mbedtls_sha256_context *ctx) {
  if (ctx) ctx->input.clear();
}

inline int mbedtls_sha256_starts(mbedtls_sha256_context *ctx, int is224) {
  if (!ctx || is224 != 0) return -1;
  ctx->input.clear();
  return 0;
}

inline int mbedtls_sha256_update(mbedtls_sha256_context *ctx, const unsigned char *input, size_t ilen) {
  if (!ctx || (!input && ilen != 0)) return -1;
  if (ilen != 0) ctx->input.append(reinterpret_cast<const char *>(input), ilen);
  return 0;
}

inline int mbedtls_sha256_finish(mbedtls_sha256_context *ctx, unsigned char output[32]) {
  if (!ctx) return -1;
  return mbedtls_sha256(reinterpret_cast<const unsigned char *>(ctx->input.data()), ctx->input.size(), output, 0);
}

inline void mbedtls_sha256_free(mbedtls_sha256_context *ctx) {
  if (ctx) ctx->input.clear();
}
