"""Hypothesis profiles for the Tankster AI baseline. Copy to `tests/conftest.py`.

pytest imports conftest.py before it collects any test module, so the profile
chosen by HYPOTHESIS_PROFILE is in place for every property-test file in the
repo, whatever its name or order. Keep it here, not in a test module.
"""

from __future__ import annotations

import os

from hypothesis import HealthCheck, settings

settings.register_profile("dev", max_examples=50)
settings.register_profile("ci", max_examples=500, deadline=None)
settings.register_profile(
    "mutation",
    max_examples=20,
    derandomize=True,
    deadline=None,
    suppress_health_check=[HealthCheck.too_slow],
)
# An unknown name raises hypothesis.errors.InvalidArgument: a typo in CI fails loudly.
settings.load_profile(os.environ.get("HYPOTHESIS_PROFILE", "dev"))
