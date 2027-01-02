"""The permitted way."""

from tankster_exec import Tool, run


def probe(path: str) -> str:
    return run(Tool.FFPROBE, ["-show_format", path], timeout=60).stdout
