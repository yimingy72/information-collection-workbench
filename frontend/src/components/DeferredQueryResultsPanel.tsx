import { lazy, Suspense } from 'react'
import type { QueryView, Run } from '../types'

let modulePromise: Promise<typeof import('./QueryResultsPanel')> | undefined

export function preloadQueryResultsPanel() {
  modulePromise ??= import('./QueryResultsPanel')
  return modulePromise
}

const LazyQueryResultsPanel = lazy(() =>
  preloadQueryResultsPanel().then((module) => ({ default: module.QueryResultsPanel })),
)

export function DeferredQueryResultsPanel({
  query,
  loading = false,
  onRetryCreated,
}: {
  query: QueryView
  loading?: boolean
  onRetryCreated?: (run: Run) => void
}) {
  return (
    <Suspense
      fallback={(
        <div className="query-results-loading" role="status" aria-live="polite">
          正在加载结果视图…
        </div>
      )}
    >
      <LazyQueryResultsPanel query={query} loading={loading} onRetryCreated={onRetryCreated} />
    </Suspense>
  )
}
