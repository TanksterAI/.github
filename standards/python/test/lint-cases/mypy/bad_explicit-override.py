class Base:
    def run(self) -> int:
        return 1


class Child(Base):
    def run(self) -> int:
        return 2
