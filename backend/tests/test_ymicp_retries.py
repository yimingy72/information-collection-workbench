import asyncio
import importlib.util
import logging
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app import icp_budget


@pytest.mark.asyncio
@pytest.mark.parametrize('message,expected', [
    ('连接超时', 1), ('打码失败：连接超时', 1), ('验证码不匹配', 3), ('查询失败', 1),
])
async def test_only_captcha_errors_are_retried_inside_same_proxy(monkeypatch, message, expected):
    calls = []
    async def operation(*args, **kwargs):
        calls.append(1)
        return {'code': 500, 'message': message}
    async def execute(request, proxy, session_key, fn):
        return await fn()
    async def noop(*args):
        pass
    monkeypatch.setitem(sys.modules, 'icp_budget', icp_budget)
    monkeypatch.setitem(sys.modules, 'ymicp_icp_budget', SimpleNamespace(
        execute_with_budget=execute, close_budget=noop, start_budget=noop))
    monkeypatch.setitem(sys.modules, 'load_config', SimpleNamespace(config=SimpleNamespace(
        captcha=SimpleNamespace(retry_times=3),
        risk_avoidance=SimpleNamespace(allow_type=['web'], prohibit_suffix=[]))))
    monkeypatch.setitem(sys.modules, 'middlewares', SimpleNamespace(jsondump=lambda fn: fn, wj=lambda value: value))
    monkeypatch.setitem(sys.modules, 'mlog', SimpleNamespace(logger=logging.getLogger('retry-test')))
    path = Path(__file__).parents[2] / 'scripts/query_routes_patched.py'
    spec = importlib.util.spec_from_file_location('ymicp_retries_test', path)
    routes = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(routes)
    monkeypatch.setattr(routes.asyncio, 'sleep', noop)
    request = SimpleNamespace(
        match_info={'path': 'web'}, method='GET', query={'search': '授权测试企业'},
        headers={'X-Workbench-Proxy-Url': 'http://proxy.test:80',
                 'X-Workbench-Proxy-Token': routes.PROXY_CONTROL_TOKEN},
        app={'appth': {'web': operation}, 'bappth': {}},
    )
    result = await routes.geturl(request)
    assert result['code'] == 500
    assert len(calls) == expected


@pytest.mark.asyncio
async def test_cold_auth_starts_are_staggered_without_holding_lock_during_wait():
    import ast
    from types import SimpleNamespace
    path = Path(__file__).parents[2] / 'scripts/ymicp_patched.py'
    tree = ast.parse(path.read_text())
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'beian')
    method = next(n for n in cls.body if isinstance(n, ast.AsyncFunctionDef) and n.name == '_pace_auth_start')
    waits = []
    async def sleep(delay):
        waits.append(delay)
    scope = {'asyncio':SimpleNamespace(sleep=sleep), 'time':SimpleNamespace(monotonic=lambda:100.0)}
    exec(compile(ast.Module(body=[method],type_ignores=[]),str(path),'exec'),scope)
    obj = SimpleNamespace(_auth_start_lock=asyncio.Lock(),_next_auth_start=0.0)
    await asyncio.gather(*(scope['_pace_auth_start'](obj) for _ in range(4)))
    assert waits == [0.25,0.5,0.75]


@pytest.mark.asyncio
@pytest.mark.parametrize('captcha,expiry,by_use_limit', [(True, 120.0, False), (False, 130.0, False), (True, 120.0, True)])
async def test_reused_connection_refreshes_expired_authentication(captcha, expiry, by_use_limit):
    import ast
    import json
    from contextlib import asynccontextmanager

    path = Path(__file__).parents[2] / 'scripts/ymicp_patched.py'
    cls = next(n for n in ast.parse(path.read_text()).body if isinstance(n, ast.ClassDef) and n.name == 'beian')
    method = next(n for n in cls.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'getbeian')
    now = [100.0]
    scope = {'asyncio': asyncio, 'ujson': json, 'time': SimpleNamespace(time=lambda: now[0], monotonic=lambda: now[0]),
             '_proxy_with_lane': lambda proxy, key: proxy,
             'config': SimpleNamespace(captcha=SimpleNamespace(enable=captcha))}
    exec(compile(ast.Module(body=[method], type_ignores=[]), str(path), 'exec'), scope)
    requests, auth_calls, paced = [], [], []

    async def response_text():
        return json.dumps({'code': 200, 'success': True, 'params': {'list': [], 'total': 0}})

    class Session:
        @asynccontextmanager
        async def post(self, url, **kwargs):
            requests.append(kwargs['headers'].copy())
            yield SimpleNamespace(text=response_text)

    session = Session()
    state = {'session': session, 'lock': asyncio.Lock(), 'auth': None}
    obj = SimpleNamespace(typj={0: '{}'}, sign='static-sign', queryByCondition='https://query.test/',
                          check_img_cache={}, _token_cache={})

    async def get_state(*args):
        return state

    async def pace():
        paced.append(now[0])

    async def issue_auth(*args):
        if by_use_limit and auth_calls:
            assert 'lane' not in obj.check_img_cache
        auth_calls.append(now[0])
        token = f'token-{len(auth_calls)}'
        obj.check_img_cache['lane'] = {'time': now[0]}
        obj._token_cache['lane'] = (token, (now[0] + 30) * 1000)
        return (True, 'uuid', token, 'captcha-sign', {}) if captcha else (True, token, {})

    obj._get_page_session, obj._pace_auth_start = get_state, pace
    obj.check_img, obj.get_token = issue_auth, issue_auth
    query = scope['getbeian']
    instants = [100.0]*6 if by_use_limit else (100.0, expiry - 5.01, expiry - 5)
    for instant in instants:
        now[0] = instant
        success, result = await query(obj, '授权测试企业', 0, 1, 10, 'http://proxy.test:80', 'lane')
        assert success and result['code'] == 200
    assert [request['token'] for request in requests] == ['token-1']*(5 if by_use_limit else 2) + ['token-2']
    assert auth_calls == paced == [100.0, 100.0 if by_use_limit else expiry - 5]
    assert state['session'] is session


@pytest.mark.asyncio
async def test_clearance_reuses_only_same_session_route_and_respects_expiry():
    import ast
    from weakref import WeakKeyDictionary
    path = Path(__file__).parents[2] / 'scripts/ymicp_jsl.py'
    method = next(n for n in ast.parse(path.read_text()).body
                  if isinstance(n, ast.AsyncFunctionDef) and n.name == 'solve_clearance')
    now, calls = [100.0], []
    async def solve(session, proxy):
        calls.append((session, proxy))
        return f'clearance-{len(calls)}'
    scope = {'time': SimpleNamespace(time=lambda: now[0]), 'aiohttp': SimpleNamespace(ClientSession=object),
             '_session_cache': WeakKeyDictionary(), 'CACHE_TTL_SECONDS': 600, '_solve_clearance': solve}
    exec(compile(ast.Module(body=[method], type_ignores=[]), str(path), 'exec'), scope)
    class Session:
        pass
    first, second = Session(), Session()
    query = scope['solve_clearance']
    assert await query('http://first.test', cache_key='same', session=first) == 'clearance-1'
    assert await query('http://first.test', cache_key='same', session=first) == 'clearance-1'
    assert await query('http://first.test', cache_key='same', session=second) == 'clearance-2'
    assert await query('http://second.test', cache_key='same', session=first) == 'clearance-3'
    now[0] += 600
    assert await query('http://second.test', cache_key='same', session=first) == 'clearance-4'
