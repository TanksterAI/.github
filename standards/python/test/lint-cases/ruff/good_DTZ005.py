from datetime import UTC, datetime


def stamp() -> datetime:
    return datetime.now(tz=UTC)
