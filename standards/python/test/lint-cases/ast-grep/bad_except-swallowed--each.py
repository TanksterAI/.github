def one() -> None:
    try:
        int("x")
    except ValueError:
        ...
    except TypeError:
        ...


def two() -> None:
    try:
        int("x")
    except ValueError:
        "ignored"


def three() -> None:
    try:
        int("x")
    except (ValueError, TypeError) as exc:
        # nothing to do
        ...
