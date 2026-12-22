class Box:
    def __init__(self) -> None:
        self._secret = 1


def peek(box: Box) -> int:
    return box._secret
