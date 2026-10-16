import { useEffect, useState } from 'react'
import { App, Button, Empty, Flex, Segmented, Table, Tag, Typography } from 'antd'
import type { TableProps } from 'antd'
import { getIcpCompanies, retryIcpCompanies } from '../api'
import { TABLE_PAGE_SIZE } from '../pagination'
import { TableFrame } from './TableFrame'
import type { IcpCompanies, IcpCompany, Run } from '../types'

const statusLabel = (row: IcpCompany) => ({
  unknown: row.record_count ? '历史有结果，待核验' : '历史状态待核验',
  pending: '待查询', running: '查询中', incomplete: '待补查',
  complete: row.record_count ? '已查到备案' : '查询完成，无备案',
})[row.status]

export function IcpCompaniesPanel({ run, onRetryCreated }: {
  run: Run
  onRetryCreated?: (run: Run) => void
}) {
  const { message } = App.useApp()
  const [view, setView] = useState('missing')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(TABLE_PAGE_SIZE)
  const [data, setData] = useState<IcpCompanies | null>(null)
  const [selected, setSelected] = useState<React.Key[]>([])
  const [loading, setLoading] = useState(true)
  const [retrying, setRetrying] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const running = run.status === 'queued' || run.status === 'running'

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      try {
        const response = await getIcpCompanies(run.id, view, page, pageSize)
        if (!active) return
        setData(response)
        const last = Math.max(1, Math.ceil(response.total / pageSize))
        if (page > last) setPage(last)
      } catch (error) {
        if (active) message.error(error instanceof Error ? error.message : '主体列表加载失败')
      } finally {
        if (active) {
          setLoading(false)
          if (running) timer = setTimeout(load, 3000)
        }
      }
    }
    setLoading(true)
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [run.id, run.status, view, page, pageSize, refresh, running, message])

  const retry = async (names?: string[]) => {
    setRetrying(true)
    try {
      const created = await retryIcpCompanies(run.id, names)
      message.success('已创建备案补查任务，沿用已有投资关系')
      onRetryCreated?.(created)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '暂时无法开始补查')
    } finally {
      setRetrying(false)
    }
  }
  const counts = data?.counts
  const missing = (counts?.pending_count ?? 0) + (counts?.empty_count ?? 0)
  const columns: TableProps<IcpCompany>['columns'] = [
    { title: '公司主体', dataIndex: 'company_name', width: 300, ellipsis: true },
    { title: '查询状态', width: 190, render: (_, row) => <Tag color={row.status === 'running' ? 'processing' : undefined}>{statusLabel(row)}</Tag> },
    { title: '已有备案', dataIndex: 'record_count', width: 100, align: 'right' },
    { title: '查询说明', dataIndex: 'reason', ellipsis: true, render: (value, row) => value || (
      row.status === 'unknown' ? '旧任务未保存完整查询状态，可重新核验' : row.status === 'complete'
        ? row.from_cache ? '已验证完整的缓存结果' : '已核对工信部返回总数' : '等待查询完成'
    ) },
    { title: '操作', width: 90, render: (_, row) => <Button type="link" size="small" disabled={running || retrying || !onRetryCreated} onClick={() => void retry([row.company_name])}>重新查询</Button> },
  ]
  return (
    <Flex vertical gap={12} className="icp-companies-panel">
      <Flex gap={12} justify="space-between" align="center" wrap>
        <Segmented value={view} options={[
          { label: `未查到 ${missing}`, value: 'missing' },
          { label: `待补查 ${counts?.pending_count ?? 0}`, value: 'pending' },
          { label: `无备案 ${counts?.empty_count ?? 0}`, value: 'empty' },
          { label: `全部 ${counts?.all_count ?? 0}`, value: 'all' },
        ]} onChange={(value) => { setView(String(value)); setPage(1) }} />
        <Flex gap={8}>
          <Button onClick={() => setRefresh((value) => value + 1)} loading={loading}>刷新列表</Button>
          <Button type="primary" loading={retrying} disabled={running || !onRetryCreated || (!selected.length && !missing)} onClick={() => void retry(selected.length ? selected.map(String) : undefined)}>
            {selected.length ? `重新查询所选 ${selected.length} 家` : '一键重查未查到的主体'}
          </Button>
        </Flex>
      </Flex>
      <Typography.Text type="secondary">
        “无备案”表示已完成查询且返回 0 条；“待补查”包含未完成和历史状态待核验的主体。补查会实时查询并另存任务记录。
      </Typography.Text>
      <TableFrame pagination={{ current: page, pageSize, total: data?.total ?? 0, onChange: (next, size) => {
        setPage(size !== pageSize ? 1 : next); setPageSize(size)
      } }}>
        <Table<IcpCompany> rowKey="company_name" className="table-fill" columns={columns} dataSource={data?.items ?? []}
          rowSelection={{ columnWidth: 40, selectedRowKeys: selected, onChange: setSelected, preserveSelectedRowKeys: true,
            getCheckboxProps: () => ({ disabled: running || retrying }) }}
          loading={loading} pagination={false} scroll={{ x: 1050, y: 'calc(100vh - 440px)' }} virtual
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={running ? '发现的主体将陆续显示在这里' : '此分类下没有公司主体'} /> }} />
      </TableFrame>
    </Flex>
  )
}
