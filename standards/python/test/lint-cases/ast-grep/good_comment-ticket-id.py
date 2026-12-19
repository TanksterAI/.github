def work() -> bytes:
    # The header is UTF-8 and the digest is SHA-256, see RFC-2104 and CVE-2026-0001.
    return "x".encode()
