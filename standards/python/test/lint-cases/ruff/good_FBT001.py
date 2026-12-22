from enum import Enum


class Weight(Enum):
    NORMAL = "normal"
    BOLD = "bold"


def render(text: str, weight: Weight) -> str:
    return text.upper() if weight is Weight.BOLD else text
