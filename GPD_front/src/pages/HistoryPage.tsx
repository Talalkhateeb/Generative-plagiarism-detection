import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowRight, Download, ChevronDown, ChevronUp, FileText, X } from 'lucide-react'
import { Card, Badge, Button } from '@/app/components/ui'
import { submissionsAPI } from '@/services/api'
import type { DocumentResult } from '@/types'

interface DrawerTarget {
  doc: DocumentResult
  workspaceId: number
  workspaceName: string
  submissionId: number
}

const getCircleTint = (tone: 'danger' | 'warning' | 'success') => {
  if (tone === 'danger') return 'bg-red-500/15 text-red-600 dark:text-red-400'
  if (tone === 'warning') return 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
  return 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
}

const getPlagCircleClass = (s: number) =>
  getCircleTint(s >= 30 ? 'danger' : s >= 15 ? 'warning' : 'success')

const getAiCircleClass = (s: number) =>
  getCircleTint(s >= 60 ? 'danger' : s >= 30 ? 'warning' : 'success')

const calcAiScore = (r: DocumentResult) => {
  const segs = r.ai_segments ?? []
  const w = segs.reduce((a, s) => a + (s.words || 1), 0)
  return w ? Math.round(segs.reduce((a, s) => a + s.ai_probability * (s.words || 1), 0) / w) : 0
}

const docHasAi = (r: DocumentResult) =>
  (r.ai_segments ?? []).length > 0 || (r.ai_result !== null && r.ai_result !== undefined)

// ── Per-submission row (expandable) ───────────────────────────────────────────
function SubmissionRow({
  h,
  onOpen,
  onSelectDoc,
}: {
  h: any
  onOpen: () => void
  onSelectDoc: (target: DrawerTarget) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const docResults: DocumentResult[] = h.document_results ?? []
  const plagResults = docResults.filter((r: DocumentResult) => r.plagiarism_checked !== false)
  const worstScore = plagResults.length
    ? Math.max(...plagResults.map((r: DocumentResult) => r.plagiarism_score))
    : null
  const getAiScore = (r: DocumentResult) => {
    const segs = r.ai_segments ?? []
    const w = segs.reduce((a, s) => a + (s.words || 1), 0)
    return w ? Math.round(segs.reduce((a, s) => a + s.ai_probability * (s.words || 1), 0) / w) : 0
  }
  const hasAi = (r: DocumentResult) =>
    (r.ai_segments ?? []).length > 0 || (r.ai_result !== null && r.ai_result !== undefined)
  const date = h.date ?? h.created_at?.split('T')[0] ?? '—'

  const scoreColor = (s: number) =>
    s >= 30 ? 'text-red-400' : s >= 15 ? 'text-orange-400' : 'text-emerald-400'

  return (
    <div className="border-b border-border last:border-0">
      {/* Main row */}
      <div className="px-5 py-4 grid grid-cols-12 gap-3 items-center hover:bg-accent/40 transition-colors">
        <div className="col-span-4">
          <button onClick={onOpen} className="text-left group">
            <p className="text-sm font-medium group-hover:text-primary transition-colors">
              {h.workspace_name}
            </p>
            <p className="text-xs text-muted-foreground flex items-center gap-1">
              Open workspace <ArrowRight size={10}/>
            </p>
          </button>
        </div>
        <span className="col-span-2 text-xs font-mono text-muted-foreground">{date}</span>
        <div className="col-span-2">
          {worstScore !== null
            ? <div>
                <span className={`text-sm font-bold font-mono ${scoreColor(worstScore)}`}>
                  {worstScore}%
                </span>
                <p className="text-[10px] text-muted-foreground">at 50%</p>
              </div>
            : <span className="text-xs text-muted-foreground">—</span>
          }
        </div>
        <div className="col-span-2">
          <Badge variant={
            h.status === 'completed'  ? 'success' :
            h.status === 'failed'     ? 'danger'  :
            h.status === 'processing' || h.status === 'pending' ? 'warning' :
            'default'
          }>
            {h.status === 'processing' ? 'Processing…' : h.status}
          </Badge>
        </div>
        <div className="col-span-2 flex justify-end">
          {docResults.length > 0 && (
            <Button size="sm" variant="outline" onClick={() => setExpanded(p => !p)}>
              {expanded ? <ChevronUp size={13}/> : <ChevronDown size={13}/>}
              {expanded ? 'Hide' : 'View'}
            </Button>
          )}
        </div>
      </div>

      {/* Expanded per-document results (smooth slide open/close) */}
      {docResults.length > 0 && (
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-300 ease-out ${
            expanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
          }`}
        >
          <div className="overflow-hidden">
            <div
              className={`border-t border-border bg-secondary/20 divide-y divide-border/70 ${
                expanded ? '' : 'pointer-events-none'
              }`}
            >
              {docResults.map((r: DocumentResult) => {
                const showPlag = r.plagiarism_checked !== false
                const showAi = hasAi(r)
                const aiVal = showAi ? getAiScore(r) : 0
                return (
                  <div
                    key={r.document_id}
                    className="flex flex-wrap items-center justify-between gap-4 px-5 sm:px-7 py-3.5 hover:bg-secondary/40 transition-colors"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <FileText size={14} className="text-muted-foreground shrink-0" />
                      <span className="text-sm font-medium truncate">{r.document_name}</span>
                    </div>

                    <div className="flex items-center gap-5 shrink-0 text-xs">
                      {showPlag && (
                        <span className="inline-flex items-center gap-2.5">
                          <span
                            className={`inline-flex h-10 w-10 items-center justify-center rounded-full font-mono text-[11px] font-bold tabular-nums shrink-0 ${getPlagCircleClass(
                              r.plagiarism_score
                            )}`}
                          >
                            {r.plagiarism_score}%
                          </span>
                          <span className="text-muted-foreground">plagiarism</span>
                        </span>
                      )}

                      {showAi && (
                        <span className="inline-flex items-center gap-2.5">
                          <span
                            className={`inline-flex h-10 w-10 items-center justify-center rounded-full font-mono text-[11px] font-bold tabular-nums shrink-0 ${getAiCircleClass(
                              aiVal
                            )}`}
                          >
                            {aiVal}%
                          </span>
                          <span className="text-muted-foreground">AI</span>
                        </span>
                      )}

                      <button
                        type="button"
                        onClick={() =>
                          onSelectDoc({
                            doc: r,
                            workspaceId: h.workspace_id,
                            workspaceName: h.workspace_name,
                            submissionId: h.id,
                          })
                        }
                        className="rounded-full border border-border bg-background px-4 py-1.5 text-xs font-medium text-primary hover:border-primary/50 hover:bg-primary/10 transition-colors whitespace-nowrap shrink-0"
                      >
                        Details
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function DocumentDetailsDrawer({
  target,
  open,
  onClose,
  onOpenWorkspace,
}: {
  target: DrawerTarget | null
  open: boolean
  onClose: () => void
  onOpenWorkspace: (target: DrawerTarget) => void
}) {
  const doc = target?.doc ?? null
  const showPlag = doc ? doc.plagiarism_checked !== false : false
  const showAi = doc ? docHasAi(doc) : false
  const aiVal = doc && showAi ? calcAiScore(doc) : 0
  const sources = doc
    ? [...(doc.matched_sources ?? [])].sort((a, b) => b.match - a.match)
    : []

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  return (
    <div
      className={`fixed inset-0 z-50 flex justify-end transition-opacity duration-200 ${
        open ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
      }`}
      aria-hidden={!open}
    >
      <div
        className="absolute inset-0 bg-background/60 backdrop-blur-[2px]"
        onClick={onClose}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={doc?.document_name ?? 'Document details'}
        className={`relative z-10 flex h-full w-full max-w-md flex-col border-l border-border bg-card shadow-2xl transition-transform duration-300 ease-out ${
          open ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        {target && doc && (
          <>
            <div className="flex items-start justify-between gap-4 border-b border-border px-6 py-5">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground truncate">{target.workspaceName}</p>
                <h3 className="mt-0.5 text-base font-bold truncate">{doc.document_name}</h3>
              </div>
              <button
                type="button"
                aria-label="Close details"
                onClick={onClose}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors shrink-0"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-6 space-y-7">
              <div className="flex items-center gap-8">
                {showPlag && (
                  <div className="flex items-center gap-3">
                    <span
                      className={`inline-flex h-14 w-14 items-center justify-center rounded-full font-mono text-base font-bold tabular-nums shrink-0 ${getPlagCircleClass(
                        doc.plagiarism_score
                      )}`}
                    >
                      {doc.plagiarism_score}%
                    </span>
                    <span className="text-sm text-muted-foreground">Plagiarism</span>
                  </div>
                )}
                {showAi && (
                  <div className="flex items-center gap-3">
                    <span
                      className={`inline-flex h-14 w-14 items-center justify-center rounded-full font-mono text-base font-bold tabular-nums shrink-0 ${getAiCircleClass(
                        aiVal
                      )}`}
                    >
                      {aiVal}%
                    </span>
                    <span className="text-sm text-muted-foreground">AI</span>
                  </div>
                )}
              </div>

              {showPlag && (
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">
                    Matched Sources
                  </h4>
                  {sources.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No significant matches found.</p>
                  ) : (
                    <div className="space-y-4">
                      {sources.map((ms, i) => (
                        <div key={`${ms.source}-${i}`}>
                          <div className="flex items-center justify-between gap-4 text-sm">
                            <span className="truncate text-foreground/90">{ms.source}</span>
                            <span className="font-mono font-semibold tabular-nums shrink-0">
                              {ms.match}%
                            </span>
                          </div>
                          <div className="mt-2 h-1 w-full rounded-full bg-secondary overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all duration-500"
                              style={{
                                width: `${Math.min(100, Math.max(2, ms.match))}%`,
                                backgroundColor: ms.color,
                              }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="border-t border-border pt-5 space-y-1.5">
                <button
                  type="button"
                  onClick={() => onOpenWorkspace(target)}
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
                >
                  Open full report in workspace <ArrowRight size={14} />
                </button>
                <p className="text-xs text-muted-foreground">
                  You can adjust the similarity threshold and view full highlights there.
                </p>
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  )
}

// ── Main page ──────────────────────────────────────────────────────────────────
export default function HistoryPage() {
  const navigate = useNavigate()
  const [history, setHistory] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [drawerTarget, setDrawerTarget] = useState<DrawerTarget | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)

  const openDrawer = (target: DrawerTarget) => {
    setDrawerTarget(target)
    setDrawerOpen(true)
  }

  const closeDrawer = () => setDrawerOpen(false)

  const openReportInWorkspace = (target: DrawerTarget) => {
    setDrawerOpen(false)
    navigate(`/workspaces/${target.workspaceId}`, {
      state: { submissionId: target.submissionId, docId: target.doc.document_id },
    })
  }

  useEffect(() => {
    const loadHistory = () => {
      setLoading(true)
      submissionsAPI.history()
        .then(res => setHistory(res.data.results ?? res.data))
        .catch(() => setHistory([]))
        .finally(() => setLoading(false))
    }
    
    loadHistory()
  }, [])

  // Refresh history when returning to page
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        submissionsAPI.history()
          .then(res => setHistory(res.data.results ?? res.data))
          .catch(() => {})
      }
    }
    
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [])

  if (loading) return (
    <div className="flex items-center justify-center py-20">
      <div className="w-8 h-8 rounded-full border-4 border-primary/20 border-t-primary animate-spin"/>
    </div>
  )

  return (
    <div className="space-y-5 animate-fade-in">
      <div>
        <h2 className="text-xl font-bold">Submission History</h2>
        <p className="text-sm text-muted-foreground mt-0.5">
          {history.length} submission{history.length !== 1 ? 's' : ''}
        </p>
      </div>

      {history.length === 0 ? (
        <Card className="p-12 text-center">
          <p className="font-semibold">No submissions yet</p>
          <p className="text-sm text-muted-foreground mt-1 mb-4">
            Submit documents in a workspace to see results here
          </p>
          <Button variant="outline" onClick={() => navigate('/workspaces')}>
            Go to Workspaces
          </Button>
        </Card>
      ) : (
        <Card>
          {/* Table header */}
          <div className="px-5 py-3 border-b border-border grid grid-cols-12 gap-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <span className="col-span-4">Workspace</span>
            <span className="col-span-2">Date</span>
            <span className="col-span-2">Worst Score</span>
            <span className="col-span-2">Status</span>
            <span className="col-span-2 text-right">Results</span>
          </div>
          {history.map(h => (
            <SubmissionRow
              key={h.id}
              h={h}
              onOpen={() => navigate(`/workspaces/${h.workspace_id}`)}
              onSelectDoc={openDrawer}
            />
          ))}
        </Card>
      )}

      <DocumentDetailsDrawer
        target={drawerTarget}
        open={drawerOpen}
        onClose={closeDrawer}
        onOpenWorkspace={openReportInWorkspace}
      />
    </div>
  )
}
