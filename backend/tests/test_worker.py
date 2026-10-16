import asyncio
from uuid import uuid4

import pytest

from app import worker


@pytest.mark.asyncio
@pytest.mark.parametrize("warnings, expected", [
    (["source timeout"], "succeeded"),
    (["[结果不完整] more pages remain"], "partial"),
])
async def test_worker_distinguishes_optional_source_failure_from_confirmed_gaps(monkeypatch, warnings, expected):
    class Repo:
        claimed = False
        finished = []

        async def claim_subdomain_run(self):
            if self.claimed:
                raise asyncio.CancelledError()
            self.claimed = True
            return {"id": uuid4(), "lease_id": uuid4(), "domains": ["example.com"], "options": {}}

        async def subdomain_result_count(self, run_id):
            return 10

        async def finish_subdomain_run(self, run_id, status, *args, **kwargs):
            self.finished.append(status)

    async def collect(*args, **kwargs):
        return warnings

    monkeypatch.setattr(worker, "collect_subdomains", collect)
    repo = Repo()
    with pytest.raises(asyncio.CancelledError):
        await worker.subdomain_worker_loop(repo)
    assert repo.finished == [expected]


@pytest.mark.asyncio
async def test_workers_do_not_serialize_independent_enterprise_searches(monkeypatch):
    from proxy_helpers import proxy_config

    entered = set()
    both_started = asyncio.Event()
    all_finished = asyncio.Event()
    class Repo:
        pending = [uuid4(), uuid4()]
        finished = 0
        async def claim_run(self, *args):
            if not self.pending:
                return None
            return dict(id=self.pending.pop(), keyword='测试企业', providers=['tianyancha'],
                        depth=1, holding_percent=100, fields=['partner'], lease_id=uuid4())
        async def get_runtime_config(self):
            return proxy_config()
        async def finish(self, *args, **kwargs):
            self.finished += 1
            if self.finished == 2:
                all_finished.set()
    async def collect(repo, providers, spec):
        entered.add(spec.id)
        if len(entered) == 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), 1)
        return []
    monkeypatch.setattr(worker, 'collect_run', collect)
    monkeypatch.setattr(worker, 'build_providers', lambda *args: [object()])
    repo = Repo()
    tasks = [asyncio.create_task(worker.worker_loop(repo)) for _ in range(2)]
    try:
        await asyncio.wait_for(all_finished.wait(), 2)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    assert len(entered) == 2
