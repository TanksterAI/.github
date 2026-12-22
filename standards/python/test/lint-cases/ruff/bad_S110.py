def parse(raw: str) -> None:
    try:
        int(raw)
    except ValueError:
        pass
