# The key is RSA-2048 wrapped with OAEP, and the digest is SHA3-256.
# The curve is ECDSA-P256; the legacy key is DSA-2048.
# Advisory GO-2024-0001 is fixed in the next patch release.
# The encoding follows X.690 and the padding follows PKCS-1.
# The signature is SHA2-256 over an Ed25519 key.
# The digest of the bundle is SHA-256.
# Clients must negotiate TLS-1.2 or later.
# The message format is specified in RFC-7230.
# The flaw was assigned CVE-2024-1234 upstream.
# The legacy digest is SHA-1, and the text is encoded as UTF-16.
# The timestamp format follows ISO-27001 and the layout follows PEP-8.
# Keys shorter than RSA-512 are refused, and DSA-2048 keys are still read.
# Output is escaped so that CWE-79 cannot be injected.
# Tags follow BCP-47, and RUSTSEC-2024-0001 does not apply here.
# Mirrors https://github.com/o/r/blob/main/a.py#L10-L20 and b.py#L7
x = 1
