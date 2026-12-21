def test_only_defines_a_check() -> None:
    def check() -> None:
        assert 1 == 2


def test_asserts_true() -> None:
    assert True


class TestThing:
    def test_calls_nothing(self) -> None:
        run()


def test_a_name_that_only_ends_like_a_check() -> None:
    log.fail("x")
    reraises("x")


def test_a_check_named_only_in_a_string() -> None:
    log.info("assert_same(1, 1)")
