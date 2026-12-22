def label(a: int, b: int) -> str:
    one = "x" if a else "y" if b else "z"
    two = str(1 if b else 2) if a else "z"
    return one if a else [two if b else "z"][0]
