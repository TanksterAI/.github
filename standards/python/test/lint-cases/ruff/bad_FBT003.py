def render(text: str, *, bold: bool) -> str:
    return text.upper() if bold else text


def caller(text: str) -> str:
    return str(sorted(text, reverse=True)) + str(max(1, 2, True))
