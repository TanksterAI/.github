package c

// The key is RSA-2048 wrapped with OAEP, and the digest is SHA3-256.
// The curve is ECDSA-P256; the legacy key is DSA-2048.
// Advisory GO-2024-0001 is fixed in the next patch release.
// The encoding follows ASN-1 and the padding follows PKCS-1.
// The signature is SHA2-256 over an Ed25519 key.
// The digest of the bundle is SHA-256.
// Clients must negotiate TLS-1.2 or later.
// The message format is specified in RFC-7230.
// The flaw was assigned CVE-2024-1234 upstream.
func F() {}
