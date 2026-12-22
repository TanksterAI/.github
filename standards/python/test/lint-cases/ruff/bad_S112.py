def parse(raws: list[str]) -> None:
    for raw in raws:
        try:
            int(raw)
        except ValueError:
            continue
