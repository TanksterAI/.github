def parse(text: str) -> int:
    try:
        return int(text)
    except ValueError:
        return 0
    except TypeError:
        "explain"
        raise
