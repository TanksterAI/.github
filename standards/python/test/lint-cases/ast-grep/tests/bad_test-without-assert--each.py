def test_only_defines_a_check() -> None:
    def check() -> None:
        assert 1 == 2


def test_asserts_true() -> None:
    assert True


class TestThing:
    def test_calls_nothing(self) -> None:
        run()
