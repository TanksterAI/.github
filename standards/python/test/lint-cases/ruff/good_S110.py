import logging

log = logging.getLogger(__name__)


def parse(raw: str) -> int | None:
    try:
        return int(raw)
    except ValueError as exc:
        log.warning("skipping %r: %s", raw, exc)
        return None
