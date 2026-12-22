import logging

log = logging.getLogger(__name__)


def show(value: int) -> None:
    log.info("value=%s", value)
