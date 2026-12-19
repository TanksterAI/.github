import pytest


def add(a: int, b: int) -> int:
    return a + b


def test_add() -> None:
    assert add(1, 2) == 3


def test_add_rejects_text() -> None:
    with pytest.raises(TypeError):
        add("a", 1)  # type: ignore[arg-type]  # reason: proving the runtime check
