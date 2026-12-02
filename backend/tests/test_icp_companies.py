"""Subject outcomes and retry snapshots; real isolated PostgreSQL, no upstream requests."""
import asyncio
import os
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import httpx
import pytest
import pytest_asyncio

from app import miit, worker
from app.collector import RunSpec
from app.repository import Repository, _init_connection


@pytest_asyncio.fixture
async def repo():
    url = os.getenv('WORKBENCH_TEST_DATABASE_URL','')
    if not url:
        pytest.skip('set WORKBENCH_TEST_DATABASE_URL to an isolated *_test database')
    assert urlsplit(url).path.endswith('_test')
    schema = 'subjects_test_'+uuid4().hex
    admin = await asyncpg.connect(url)
    await admin.execute(f'CREATE SCHEMA "{schema}"')
    pool = await asyncpg.create_pool(url,min_size=1,max_size=4,init=_init_connection,
                                   server_settings={'search_path':schema})
    store = Repository(pool,Path(__file__).parents[1]/'migrations')
    await store.migrate()
    try:
        yield store
    finally:
        await pool.close()
        await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        await admin.close()


async def run(store):
    run_id = await store.create_run({'keyword':'授权企业','depth':3,'holding_percent':100,
                                    'include_branches':False,'providers':['tianyancha'],'fields':['invest']})
    await store.start_sync(run_id)
    return run_id


@pytest.mark.asyncio
async def test_all_subjects_are_paginated_without_losing_zero_results(repo):
    run_id = await run(repo)
    names = [f'公司{i:03}' for i in range(271)]
    await repo.register_icp_companies(run_id,names)
    await repo.update_icp_company(run_id,names[0],'complete',record_count=0,reported_total=0)
    await repo.update_icp_company(run_id,names[1],'complete',record_count=2,reported_total=2)
    await repo.update_icp_company(run_id,names[2],'incomplete',reason='等待恢复',page_requests=1)
    pages = [await repo.icp_companies(run_id,'missing',80,offset) for offset in range(0,271,80)]
    assert pages[0]['total']==270
    all_names = [row['company_name'] for page in pages for row in page['items']]
    assert len(all_names)==len(set(all_names))==270
    assert names[1] not in all_names
    assert (await repo.icp_companies(run_id,'empty',20,0))['items'][0]['company_name']==names[0]
    counts = pages[0]['counts']
    assert {key: counts[key] for key in ('all_count','pending_count','empty_count','found_count')} == {
        'all_count':271,'pending_count':269,'empty_count':1,'found_count':1}
    # The four final states are exclusive and add up to the same total.
    assert (counts['pending_state_count']+counts['complete_state_count']
            +counts['zero_state_count']+counts['failed_state_count']
            +counts['unknown_state_count']) == counts['all_count'] == 271
    assert counts['failed_state_count']==1 and counts['zero_state_count']==1


@pytest.mark.asyncio
async def test_subject_states_are_exclusive_and_follow_the_last_attempt(repo):
    run_id = await run(repo)
    await repo.register_icp_companies(run_id,['有备案','无备案','失败','待查'])
    await repo.update_icp_company(run_id,'有备案','complete',record_count=2,reported_total=2)
    await repo.update_icp_company(run_id,'无备案','complete',record_count=0,reported_total=0)
    await repo.update_icp_company(run_id,'失败','incomplete',reason='二轮重试仍失败',page_requests=1)
    assert await repo.icp_company_states(run_id) == {
        'total':4,'pending':1,'complete':1,'zero':1,'failed':1,'unknown':0,
    }
    # A successful retry must move the subject out of the failed bucket.
    await repo.update_icp_company(run_id,'失败','complete',record_count=1,reported_total=1)
    states = await repo.icp_company_states(run_id)
    assert states['failed']==0 and states['complete']==2
    assert sum(states[key] for key in ('pending','complete','zero','failed','unknown'))==states['total']


@pytest.mark.asyncio
async def test_retry_preserves_original_and_replaces_only_selected_subject_results(repo,monkeypatch):
    run_id = await run(repo)
    await repo.register_icp_companies(run_id,['已完成','待补查','无备案'])
    await repo.update_icp_company(run_id,'已完成','complete',record_count=1,reported_total=1)
    await repo.update_icp_company(run_id,'待补查','incomplete',record_count=1,reported_total=2)
    await repo.update_icp_company(run_id,'无备案','complete',record_count=0,reported_total=0)
    parent,child = await repo.upsert_entities([('test','1','已完成',{}),('test','2','待补查',{})])
    await repo.pool.execute("""INSERT INTO relationships(run_id,parent_entity_id,child_entity_id,relation_type,depth,source_url)
        VALUES($1,$2,$3,'invest',1,'https://source.test')""",run_id,parent,child)
    for name in ('已完成','待补查'):
        await miit._save_icp_page(repo,run_id,name,[{'unitName':name,'mainLicence':name,'domain':name+'.test'}],set())
    await repo.finish(run_id,'partial','ICP备案未完成')
    original = dict(await repo.get_run(run_id))
    first,second = await asyncio.gather(repo.create_icp_retry(run_id,['待补查']),repo.create_icp_retry(run_id,['待补查']))
    assert first==second
    snapshot = await repo.get_run(first)
    assert snapshot['icp_retry_names']==['待补查'] and snapshot['icp_retry_of']==run_id
    rels,rows = await repo.all_collection_rows(first)
    assert len(rels)==1 and [row['payload']['requested_company_name'] for row in rows]==['已完成']
    assert dict(await repo.get_run(run_id))==original
    claimed = await repo.claim_run(120)
    assert claimed['id']==first
    calls=[]
    async def collect(store,job_id,names,*,force_live):
        calls.append((names,force_live))
        await store.update_icp_company(job_id,'待补查','complete',record_count=0,reported_total=0)
        return []
    async def forbidden(*args,**kwargs):
        pytest.fail('ICP retry must not rediscover investments')
    monkeypatch.setattr(worker,'collect_icp',collect)
    monkeypatch.setattr(worker,'collect_run',forbidden)
    spec = RunSpec(id=first,keyword='授权企业',depth=3,holding_percent=100,fields=['invest'],
                   providers=['tianyancha'],lease_id=claimed['lease_id'])
    assert await worker._collect_run_with_heartbeat(repo,spec,[],icp_names=['待补查'])==[]
    assert calls==[(['待补查'],True)]


@pytest.mark.asyncio
async def test_retry_validates_scope_and_includes_successful_zero_in_default(repo):
    run_id = await run(repo)
    await repo.register_icp_companies(run_id,['有备案','无备案','未查询'])
    await repo.update_icp_company(run_id,'有备案','complete',record_count=1,reported_total=1)
    await repo.update_icp_company(run_id,'无备案','complete',record_count=0,reported_total=0)
    await repo.finish(run_id,'partial')
    with pytest.raises(ValueError,match='本任务'):
        await repo.create_icp_retry(run_id,['其它公司'])
    child = await repo.create_icp_retry(run_id)
    assert set((await repo.get_run(child))['icp_retry_names'])=={'无备案','未查询'}


@pytest.mark.asyncio
async def test_live_collection_persists_zero_and_incomplete_without_using_cache_on_retry(repo,monkeypatch):
    run_id = await run(repo)
    proxy = await repo.create_manual_proxy(scheme='http',host='proxy.test',port=8080,username='',password='',enabled=True)
    await repo.set_manual_proxy_result(proxy['id'],status='ready',latency_ms=1,error='',enabled=True)
    await repo.upsert_icp_company_cache('无备案',[{'domain':'stale.test'}],1,miit.ICP_CACHE_VERSION,3600)
    async def page(client,name,page,**kwargs):
        return {'rows':[],'pages':1,'total':0} if name=='无备案' else {
            'rows':[{'domain':'partial.test','unitName':name}],'pages':1,'total':None}
    monkeypatch.setattr(miit,'_fetch_page',page)
    monkeypatch.setattr(miit,'ICP_COMPANY_MAX_ATTEMPTS',1)
    monkeypatch.setattr(miit.settings, "icp_proxy_request_gap_seconds", 0)
    result = await miit.collect_icp(repo,run_id,['无备案','缺页'],force_live=True)
    assert result
    states = {row['company_name']:row for row in (await repo.icp_companies(run_id,'all',20,0))['items']}
    assert states['无备案']['status']=='complete' and states['无备案']['record_count']==0
    assert states['无备案']['reported_total']==0 and not states['无备案']['from_cache']
    assert states['缺页']['status']=='incomplete' and 'total' in states['缺页']['reason']
    assert states['缺页']['record_count']==1


@pytest.mark.asyncio
async def test_subject_api_filters_and_retry_validation_without_live_worker(repo,monkeypatch):
    from app import main
    monkeypatch.setattr(main,'current_repo',lambda:repo)
    run_id=await run(repo)
    proxy=await repo.create_manual_proxy(scheme='socks5',host='proxy.test',port=1080,username='',password='',enabled=True)
    await repo.set_manual_proxy_result(proxy['id'],status='ready',latency_ms=1,error='',enabled=True)
    await repo.register_icp_companies(run_id,['未完成','已完成'])
    await repo.update_icp_company(run_id,'已完成','complete',record_count=0,reported_total=0)
    await repo.finish(run_id,'partial','天眼查：来源提示；ICP备案：未完成；公司具体错误')
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app),base_url='http://test') as client:
        detail=await client.get(f'/api/v1/queries/{run_id}')
        assert detail.json()['source_errors']==['天眼查：来源提示']
        page=await client.get(f'/api/v1/collection-runs/{run_id}/icp-companies?view=pending&limit=1')
        assert page.status_code==200 and page.json()['total']==1
        assert page.json()['items'][0]['company_name']=='未完成'
        invalid=await client.post(f'/api/v1/collection-runs/{run_id}/retry-icp',json={'company_names':['未授权的新公司']})
        assert invalid.status_code==409
        child=await client.post(f'/api/v1/collection-runs/{run_id}/retry-icp',json={'company_names':['未完成']})
        assert child.status_code==201 and child.json()['icp_retry_of']==str(run_id)
        assert child.json()['status']=='queued'
