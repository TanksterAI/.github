import contextlib
import logging
from contextlib import suppress


class ParseException(ValueError):
    """Its name ends like the class that is banned."""


class ExceptionForParser(ValueError):
    """Its name starts like the class that is banned."""


class Mute:
    @staticmethod
    def suppress(kind: type[Exception]) -> str:
        return kind.__name__


class Tools:
    mute = Mute


def suppressed(kind: type[Exception]) -> str:
    return kind.__name__


def quiet(log: logging.Logger, tools: Tools) -> None:
    with contextlib.suppress(FileNotFoundError), suppress(ValueError, TypeError):
        log.info("suppress the known errors only: %s", Exception)
    with suppress(ParseException, ExceptionForParser):
        log.info(suppressed(Exception) + tools.mute.suppress(Exception))
