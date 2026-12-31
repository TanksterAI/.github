# ruff: noqa: TID251  # reason: the sample shows bandit's marker on this import
import subprocess  # nosec B404  # reason: argv is fixed

RUN = subprocess.run
