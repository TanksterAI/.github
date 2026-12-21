import contextlib
import logging
from contextlib import suppress


def quiet(log: logging.Logger) -> None:
    with contextlib.suppress(FileNotFoundError), suppress(ValueError, TypeError):
        log.info("suppress the known errors only: %s", Exception)
