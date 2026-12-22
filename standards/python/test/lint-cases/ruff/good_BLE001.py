import logging

log = logging.getLogger(__name__)


def parse(raw: str) -> int:
    try:
        return int(raw)
    except ValueError:
        log.warning("not a number: %r", raw)
        return 0
