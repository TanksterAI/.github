import unittest


class T(unittest.TestCase):
    @unittest.skip("later")
    def test_d(self) -> None:
        self.assertTrue(True)
