def test_mock(mock: object) -> None:
    mock.assert_not_called()


def test_numpy() -> None:
    np.testing.assert_allclose(1.0, 1.0)


def test_snapshot(snapshot: object) -> None:
    snapshot.assert_match("x")


def test_helper() -> None:
    assert_equal(1, 1)


class TestThing:
    def test_in_a_class(self) -> None:
        assert self.value == 1
