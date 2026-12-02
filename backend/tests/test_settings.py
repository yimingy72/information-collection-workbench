from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.settings import Settings


def test_icp_lane_throttle_defaults(monkeypatch):
    for name in (
        "ICP_PROXY_REQUEST_LIMIT",
        "ICP_PROXY_REQUEST_GAP_SECONDS",
        "ICP_BATCH_PAUSE_SECONDS",
    ):
        monkeypatch.delenv(name, raising=False)
    configured = Settings(_env_file=None)
    assert configured.icp_proxy_request_limit == 5
    assert configured.icp_proxy_request_gap_seconds == 0.4
    assert configured.icp_batch_pause_seconds == 8.0


def test_icp_lane_throttle_reads_environment(monkeypatch):
    monkeypatch.setenv("ICP_PROXY_REQUEST_LIMIT", "9")
    monkeypatch.setenv("ICP_PROXY_REQUEST_GAP_SECONDS", "1.25")
    monkeypatch.setenv("ICP_BATCH_PAUSE_SECONDS", "15")
    configured = Settings(_env_file=None)
    assert configured.icp_proxy_request_limit == 9
    assert configured.icp_proxy_request_gap_seconds == 1.25
    assert configured.icp_batch_pause_seconds == 15.0


def test_icp_lane_throttle_accepts_inclusive_bounds():
    configured = Settings(
        _env_file=None,
        icp_proxy_request_limit=1,
        icp_proxy_request_gap_seconds=0.05,
        icp_batch_pause_seconds=0.5,
    )
    assert configured.icp_proxy_request_limit == 1
    assert configured.icp_proxy_request_gap_seconds == 0.05
    assert configured.icp_batch_pause_seconds == 0.5

    configured = Settings(
        _env_file=None,
        icp_proxy_request_limit=50,
        icp_proxy_request_gap_seconds=10.0,
        icp_batch_pause_seconds=120.0,
    )
    assert configured.icp_proxy_request_limit == 50
    assert configured.icp_proxy_request_gap_seconds == 10.0
    assert configured.icp_batch_pause_seconds == 120.0


@pytest.mark.parametrize(
    "field,value",
    [
        ("icp_proxy_request_limit", 0),
        ("icp_proxy_request_limit", 51),
        ("icp_proxy_request_gap_seconds", 0.04),
        ("icp_proxy_request_gap_seconds", 10.01),
        ("icp_batch_pause_seconds", 0.49),
        ("icp_batch_pause_seconds", 120.01),
    ],
)
def test_icp_lane_throttle_rejects_out_of_range(field, value):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, **{field: value})
