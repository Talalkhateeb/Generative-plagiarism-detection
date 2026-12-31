import React, { useState, useEffect, useRef } from 'react'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import {
  ChevronLeft, Send, AlertTriangle, CheckCircle,
  FileText, ChevronDown, ChevronUp, Download
} from 'lucide-react'
import { Card, Badge, Button, FileRow, DropZone, Alert } from '@/app/components/ui'
import { useWorkspaces } from '@/app/context/WorkspaceContext'
import type { Source, Document, DocumentResult, Submission } from '@/types'
import { workspacesAPI } from '@/services/api'

const ALLOWED_EXTS = ['pdf', 'docx', 'doc', 'txt']
const STEPS = [
  'Validating files…',
  'Checking plan limits…',
  'Sending to AI Model…',
  'Analyzing documents…',
  'Calculating scores…',
]

function scoreColor(score: number) {
  if (score >= 30) return 'text-red-400'
  if (score >= 15) return 'text-orange-400'
  if (score >= 5)  return 'text-yellow-400'
  return 'text-emerald-400'
}

function scoreBadgeVariant(score: number): 'danger' | 'warning' | 'success' {
  if (score >= 30) return 'danger'
  if (score >= 15) return 'warning'
  return 'success'
}

function aiBadgeVariant(score: number): 'danger' | 'warning' | 'success' {
  if (score >= 60) return 'danger'
  if (score >= 30) return 'warning'
  return 'success'
}

// ── Helpers ────────────────────────────────────────────────────────────────────
// File-level AI score = word-weighted mean of paragraph probabilities (0-100)
const aiScore = (r: DocumentResult) => {
  const segs = r.ai_segments ?? []
  const w = segs.reduce((a, s) => a + (s.words || 1), 0)
  return w ? Math.round(segs.reduce((a, s) => a + s.ai_probability * (s.words || 1), 0) / w) : 0
}
const segHit = (s: any, t: number) => !!s.highlight && (s.match_percentage ?? 100) >= t
const plagSegs = (r: DocumentResult, t = 0) => (r.highlighted_segments ?? []).filter((s: any) => segHit(s, t))
const hasPerSegMatch = (r: DocumentResult) =>
  ((r.highlighted_segments ?? []) as any[]).some(s => s.match_percentage != null)
// Live file-level plagiarism score based on current slider threshold
const plagScoreAt = (r: DocumentResult, t: number) => {
  const segs = (r.highlighted_segments ?? []) as any[]
  if (!segs.length || !hasPerSegMatch(r)) return r.plagiarism_score ?? 0
  const hits = segs.filter(s => segHit(s, t)).length
  return Math.round((hits / segs.length) * 1000) / 10
}
// Live per-source percentages based on current slider threshold
const matchedSourcesAt = (r: DocumentResult, t: number) => {
  const segs = (r.highlighted_segments ?? []) as any[]
  if (!segs.length || !hasPerSegMatch(r)) return r.matched_sources ?? []
  const counts: Record<string, number> = {}
  segs.forEach(s => {
    if (segHit(s, t) && s.source) {
      counts[s.source] = (counts[s.source] ?? 0) + 1
    }
  })
  return Object.entries(counts)
    .map(([source, count]) => ({
      source,
      match: Math.round((count / segs.length) * 1000) / 10,
    }))
    .sort((a, b) => b.match - a.match)
}
const hasAiData = (r: DocumentResult) => (r.ai_segments ?? []).length > 0 || (r.ai_result !== null && r.ai_result !== undefined)
const isSuspicious = (r: DocumentResult, aiT: number, plagT: number) =>
  (r.plagiarism_checked && plagSegs(r, plagT).length > 0) ||
  (hasAiData(r) && (r.ai_segments ?? []).some(sg => sg.ai_probability >= aiT))

const SRC_COLORS = [
  { bg: 'rgba(250,204,21,0.25)',  fg: '#eab308' },  // yellow
  { bg: 'rgba(217,70,239,0.22)',  fg: '#d946ef' },  // magenta
  { bg: 'rgba(34,211,238,0.22)',  fg: '#06b6d4' },  // cyan
  { bg: 'rgba(251,146,60,0.25)',  fg: '#f97316' },  // orange
  { bg: 'rgba(74,222,128,0.22)',  fg: '#22c55e' },  // green
  { bg: 'rgba(96,165,250,0.25)',  fg: '#3b82f6' },  // blue
]

// ── Threshold slider (0-100) ────────────────────────────────────────────────────
function ThresholdSlider({ label, value, onChange, accent }:
  { label: string; value: number; onChange: (n: number) => void; accent: string }) {
  return (
    <Card className="p-3">
      <div className="flex items-center justify-between text-xs mb-1.5">
        <span className="font-semibold">{label}</span>
        <span className="font-mono font-bold">{value}%</span>
      </div>
      <input type="range" min={0} max={100} value={value}
        onChange={e => onChange(Number(e.target.value))} className={`w-full ${accent}`} />
      <div className="flex justify-between text-[10px] text-muted-foreground"><span>0</span><span>100</span></div>
    </Card>
  )
}

// ── Collapsible row: "D1 ▼ : score" ─────────────────────────────────────────────
function DocRow({ name, badge, children }: { name: string; badge: React.ReactNode; children: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <Card className="overflow-hidden">
      <button className="w-full flex items-center justify-between p-3 hover:bg-secondary/40 transition-colors text-left"
        onClick={() => setOpen(p => !p)}>
        <div className="flex items-center gap-2 min-w-0">
          {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          <FileText size={15} className="text-muted-foreground flex-shrink-0" />
          <span className="text-sm font-medium truncate">{name}</span>
        </div>
        <div className="flex-shrink-0 ml-3">{badge}</div>
      </button>
      {open && <div className="border-t border-border p-4">{children}</div>}
    </Card>
  )
}

// ── Plagiarism: all paragraphs, matched ones coloured per source + legend ───────
function PlagDocRow({ result, threshold }: { result: DocumentResult; threshold: number }) {
  const segs = (result.highlighted_segments ?? []) as any[]
  const liveScore = plagScoreAt(result, threshold)
  const sourceStats = matchedSourcesAt(result, threshold)
  const sources = sourceStats.map(ms => ms.source)
  const color = (src?: string) => SRC_COLORS[Math.max(0, sources.indexOf(src ?? '')) % SRC_COLORS.length]
  return (
    <DocRow name={result.document_name}
      badge={<Badge variant={scoreBadgeVariant(liveScore)}>{liveScore}%</Badge>}>
      <div className="space-y-2 max-h-96 overflow-y-auto">
        {segs.map((s, i) => (
          <p key={i} className="text-sm leading-6 rounded-md px-3 py-2"
            style={segHit(s, threshold) ? { backgroundColor: color(s.source).bg } : undefined}>
            <span className="text-xs font-mono text-muted-foreground mr-2">P{i + 1}</span>
            {segHit(s, threshold) && s.match_percentage != null && (
              <span className="text-xs font-mono font-bold mr-2" style={{ color: color(s.source).fg }}>{s.match_percentage}%</span>
            )}
            {s.text}
          </p>
        ))}
      </div>
      <div className="mt-3 space-y-1">
        {sourceStats.map((ms, i) => (
          <div key={ms.source} className="flex items-center gap-2 text-xs">
            <span className="w-3 h-3 rounded-sm" style={{ backgroundColor: SRC_COLORS[i % SRC_COLORS.length].fg }} />
            <span className="font-semibold">Source{i + 1}</span>
            <span className="text-muted-foreground truncate">= {ms.source}</span>
            <span className="font-mono font-semibold ml-auto">{ms.match}%</span>
          </div>
        ))}
      </div>
    </DocRow>
  )
}

// ── AI: all paragraphs, those >= threshold highlighted ──────────────────────────
function AiDocRow({ result, threshold }: { result: DocumentResult; threshold: number }) {
  return (
    <DocRow name={result.document_name}
      badge={<Badge variant={aiBadgeVariant(aiScore(result))}>{aiScore(result)}%</Badge>}>
      <div className="space-y-2 max-h-96 overflow-y-auto">
        {(result.ai_segments ?? []).map((s, i) => {
          const hit = s.ai_probability >= threshold
          return (
            <p key={i} className="text-sm leading-6 rounded-md px-3 py-2"
              style={hit ? { backgroundColor: `rgba(34,197,94,${0.15 + (s.ai_probability / 100) * 0.35})` } : undefined}>
              <span className="text-xs font-mono text-muted-foreground mr-2">P{i + 1}</span>
              {hit && <span className="text-xs font-mono font-bold text-emerald-500 mr-2">{s.ai_probability}% AI</span>}
              {s.text}
            </p>
          )
        })}
      </div>
    </DocRow>
  )
}

// ── Main page ──────────────────────────────────────────────────────────────────
export default function WorkspaceDetailPage() {
  const { id }   = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const { workspaces, setWorkspaces } = useWorkspaces()

  const [sources,     setSources]     = useState<Source[]>([])
  const [documents,   setDocuments]   = useState<Document[]>([])
  const [submissions, setSubmissions] = useState<Submission[]>([])
  const [step,        setStep]        = useState(-1)
  const [results,     setResults]     = useState<DocumentResult[] | null>(null)
  const [warning,     setWarning]     = useState('')
  const [downloading, setDownloading] = useState(false)
  const [isPolling,   setIsPolling]   = useState(false)
  const pollTimerRef = useRef<number | null>(null)
  const mountedRef   = useRef(true)
  const [wsName,      setWsName]      = useState(location.state?.workspace?.name ?? '')
  const [wsStatus,    setWsStatus]    = useState(location.state?.workspace?.status ?? 'draft')
  const [loading,     setLoading]     = useState(true)
  const [runPlag,     setRunPlag]     = useState(true)
  const [runAi,       setRunAi]       = useState(false)
  const [aiThreshold, setAiThreshold] = useState(50)
  const [plagThreshold, setPlagThreshold] = useState(50)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current)
    }
  }, [])

  const wsId = Number(id)

  useEffect(() => {
    // Guard against NaN
    if (!id || id === 'undefined' || isNaN(wsId)) {
      setLoading(false)
      return
    }

    // If came from Create Workspace — data is in location.state, no need to fetch
    const navWs = location.state?.workspace
    if (navWs && Number(navWs.id) === wsId) {
      setWsName(navWs.name ?? '')
      setWsStatus(navWs.status ?? 'draft')
      setSources([])
      setDocuments([])
      setSubmissions([])
      setLoading(false)
      return
    }

    // Fetch from API
    setLoading(true)
    workspacesAPI.get(wsId)
      .then(res => {
        const data = res.data
        setWsName(data.name ?? '')
        setWsStatus(data.status ?? 'draft')
        setSources(data.sources ?? [])
        setDocuments(data.documents ?? [])
        setSubmissions(data.submissions ?? [])
      })
      .catch(() => {
        // Fallback to context data
        const ws = workspaces.find(w => w.id === wsId)
        if (ws) { setWsName(ws.name); setWsStatus(ws.status ?? 'draft') }
      })
      .finally(() => setLoading(false))
  }, [wsId])

  // Auto-load last completed result on page entry
  useEffect(() => {
    if (loading || wsId === 0 || results) return
    const lastCompleted = submissions.find((s: any) => s.status === 'completed' && s.document_results?.length > 0)
    if (lastCompleted) setResults(lastCompleted.document_results)
  }, [loading, submissions.length])

  // Redirect if no valid id
  if (!id || id === 'undefined' || isNaN(wsId)) return (
    <div className="text-center py-20">
      <p className="text-muted-foreground mb-4">Workspace not found.</p>
      <Button variant="outline" onClick={() => navigate('/workspaces')}>← Back to Workspaces</Button>
    </div>
  )

  if (loading) return (
    <div className="flex items-center justify-center py-20">
      <div className="w-8 h-8 rounded-full border-4 border-primary/20 border-t-primary animate-spin" />
    </div>
  )

  const validateExt = (files: File[]) =>
    files.every(f => ALLOWED_EXTS.includes(f.name.split('.').pop()?.toLowerCase() || ''))

  const addSources = async (files: File[]) => {
    if (!validateExt(files)) { setWarning('Unsupported type. Allowed: PDF, DOCX, DOC, TXT'); return }
    setWarning('')
    for (const file of files) {
      try { const res = await workspacesAPI.uploadSource(wsId, file); setSources(p => [...p, res.data]) }
      catch (err: any) { setWarning(err.response?.data?.error || 'Failed to upload source') }
    }
  }

  const addDocs = async (files: File[]) => {
    if (!validateExt(files)) { setWarning('Unsupported type. Allowed: PDF, DOCX, DOC, TXT'); return }
    setWarning('')
    for (const file of files) {
      try { const res = await workspacesAPI.uploadDocument(wsId, file); setDocuments(p => [...p, res.data]) }
      catch (err: any) { setWarning(err.response?.data?.error || 'Failed to upload document') }
    }
  }

  const deleteSource = async (srcId: string | number) => {
    try { await workspacesAPI.deleteSource(wsId, srcId); setSources(p => p.filter(s => s.id !== srcId)) }
    catch { setWarning('Failed to delete source') }
  }

  const deleteDocument = async (docId: string | number) => {
    try { await workspacesAPI.deleteDocument(wsId, docId); setDocuments(p => p.filter(d => d.id !== docId)) }
    catch { setWarning('Failed to delete document') }
  }

  const canSubmit = (runPlag || runAi) && documents.length >= 1
                    && (!runPlag || sources.length >= 2) && step < 0

  const setupMessage = () => {
    const missing: string[] = []
    if (!runPlag && !runAi) return 'Select at least one check type'
    if (runPlag && sources.length < 2) missing.push(`${2 - sources.length} more source(s)`)
    if (documents.length < 1) missing.push('at least 1 document')
    return `Add ${missing.join(' and ')}`
  }

  // Polling function for result retrieval
  const pollForResults = async () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
    let attempts = 0
    const maxAttempts = 120
    const pollInterval = 2000

    const scheduleNext = () => {
      if (!mountedRef.current) return
      if (++attempts < maxAttempts) {
        pollTimerRef.current = window.setTimeout(poll, pollInterval)
      } else {
        setIsPolling(false)
        setWarning('Analysis is taking longer than expected. Check back later.')
      }
    }

    const poll = async () => {
      if (!mountedRef.current) return
      try {
        const res = await workspacesAPI.results(wsId)
        if (!mountedRef.current) return
        if (res.status === 202 || res.data?.status === 'pending' || res.data?.status === 'processing') {
          scheduleNext()
          return
        }
        if (res.data?.status === 'failed') {
          setIsPolling(false)
          setWarning('Analysis failed. Please try again.')
          return
        }
        if (Array.isArray(res.data?.document_results) && res.data.document_results.length > 0) {
          setIsPolling(false)
          setResults(res.data.document_results)
          setSubmissions(p => [
            {
              id: res.data.submission_id,
              date: new Date().toISOString(),
              status: res.data.status ?? 'completed',
              sources,
              documents,
              document_results: res.data.document_results,
            },
            ...p,
          ])
          setWsStatus('analyzed')
          setWorkspaces(prev => prev.map(w =>
            w.id === wsId
              ? { ...w, status: 'analyzed', sources_count: sources.length, documents_count: documents.length }
              : w
          ))
          return
        }
        scheduleNext()
      } catch (err: any) {
        if (!mountedRef.current) return
        if (err.response?.status === 202) {
          scheduleNext()
          return
        }
        setIsPolling(false)
        setWarning(err.response?.data?.error || 'Failed to retrieve results. Please try again.')
      }
    }

    setWarning('')
    setIsPolling(true)
    poll()
  }

  const handleSubmit = async () => {
    if (!canSubmit) {
      setWarning(setupMessage())
      return
    }

    setWarning(''); setStep(0)
    try {
      setStep(0); await new Promise(r => setTimeout(r, 600))
      setStep(1); await new Promise(r => setTimeout(r, 600))
      setStep(2)
      const sourceIds   = sources.map(s => Number(s.id))
      const documentIds = documents.map(d => Number(d.id))
      const res = await workspacesAPI.submit(wsId, sourceIds, documentIds, runPlag, runAi)
      const submission: Submission = res.data
      setStep(3); await new Promise(r => setTimeout(r, 600))
      setStep(4); await new Promise(r => setTimeout(r, 600))

      if (submission.document_results?.length > 0) {
        setStep(-1)
        setResults(submission.document_results)
        setSubmissions(p => [submission, ...p])
        setWsStatus('analyzed')
        setWorkspaces(prev => prev.map(w =>
          w.id === wsId
            ? { ...w, status: 'analyzed', sources_count: sources.length, documents_count: documents.length }
            : w
        ))
      } else {
        setStep(-1)
        pollForResults()
      }
    } catch (err: any) {
      setStep(-1)
      setWarning(err.response?.data?.error || err.response?.data?.detail || 'Submission failed. Please try again.')
    }
  }

  // ── PDF Download using jsPDF ──────────────────────────────────────────────
  const handleDownload = async () => {
    if (!results) return
    setDownloading(true)
    try {
      const { jsPDF } = await import('jspdf')
      const doc   = new jsPDF()
      const pageW = doc.internal.pageSize.getWidth()
      let y = 20

      const addLine = (text: string, size = 11, bold = false, color = '#000000') => {
        if (y > 270) { doc.addPage(); y = 20 }
        doc.setFontSize(size)
        doc.setFont('helvetica', bold ? 'bold' : 'normal')
        doc.setTextColor(color)
        const lines = doc.splitTextToSize(text, pageW - 30)
        doc.text(lines, 15, y)
        y += (size * 0.6) * lines.length
      }
      const gap = (n = 5) => { y += n }

      // Header
      doc.setFillColor(15, 23, 42)
      doc.rect(0, 0, pageW, 30, 'F')
      doc.setFontSize(18); doc.setFont('helvetica', 'bold'); doc.setTextColor('#ffffff')
      doc.text('GPDetect — Analysis Report', 15, 20)
      y = 38

      addLine(`Workspace: ${wsName}`, 11, true)
      addLine(`Generated: ${new Date().toLocaleString()}`, 10, false, '#666666')
      addLine(`Suspicious files: ${results.filter(r => isSuspicious(r, aiThreshold, plagThreshold)).length} of ${results.length}  (plagiarism ≥ ${plagThreshold}%, AI ≥ ${aiThreshold}%)`, 10, false, '#666666')
      gap(8)

      doc.setDrawColor(200, 200, 200); doc.line(15, y, pageW - 15, y); gap(8)

      // Suspicious files only, ranked by worst score
      const sus = results
        .filter(r => isSuspicious(r, aiThreshold, plagThreshold))
        .sort((x, y) => Math.max(plagScoreAt(y, plagThreshold), aiScore(y)) - Math.max(plagScoreAt(x, plagThreshold), aiScore(x)))

      sus.forEach((r, idx) => {
        addLine(`${idx + 1}. ${r.document_name}`, 13, true)
        gap(2)
        if (hasAiData(r)) { addLine(`AI score: ${aiScore(r)}%`, 11, true, '#7c3aed'); gap(2) }
        if (r.plagiarism_checked) {
          const liveSources = matchedSourcesAt(r, plagThreshold)
          addLine(`Plagiarism score: ${plagScoreAt(r, plagThreshold)}%`, 11, true, '#d97706'); gap(2)
          if (liveSources.length > 0) {
            addLine('Plagiarism source ranking:', 10, true)
            liveSources.forEach((ms, i) => addLine(`  #${i + 1}  ${ms.source}  -  ${ms.match}%`, 10))
          }
        }
        gap(6)
        if (idx < sus.length - 1) { doc.setDrawColor(220, 220, 220); doc.line(15, y, pageW - 15, y); gap(8) }
      })
      if (sus.length === 0) addLine('No suspicious files found.', 11, false, '#666666')

      gap(10)
      doc.setFontSize(9); doc.setTextColor('#aaaaaa')
      doc.text('Generated by GPDetect — Academic Integrity Platform', 15, y)
      doc.save(`GPDetect-report-${wsName}.pdf`)
    } catch (e) {
      setWarning('PDF generation failed. Run: npm install jspdf')
    }
    setDownloading(false)
  }

  const plagResults = results ? results.filter(r => r.plagiarism_checked) : []
  const anyAi = !!results?.some(hasAiData)
  const anyPlag = !!results?.some(r => r.plagiarism_checked)
  const plagList = results
    ? results
        .filter(r => r.plagiarism_checked && plagSegs(r, plagThreshold).length > 0)
        .sort((x, y) => plagScoreAt(y, plagThreshold) - plagScoreAt(x, plagThreshold))
    : []
  const aiList = results ? results.filter(r => hasAiData(r) && (r.ai_segments ?? []).some(sg => sg.ai_probability >= aiThreshold)).sort((x, y) => aiScore(y) - aiScore(x)) : []
  const worstScore = plagResults.length ? Math.max(...plagResults.map(r => plagScoreAt(r, plagThreshold))) : null

  return (
    <div className="space-y-5 animate-fade-in">
      {/* Header */}
      <div className="flex items-center gap-3 flex-wrap">
        <button onClick={() => navigate('/workspaces')}
          className="text-xs flex items-center gap-1 text-muted-foreground hover:text-foreground">
          <ChevronLeft size={14} /> Workspaces
        </button>
        <div className="w-px h-4 bg-border" />
        <h2 className="text-lg font-bold">{wsName || 'Workspace'}</h2>
        <Badge variant={wsStatus === 'analyzed' ? 'success' : wsStatus === 'pending' ? 'warning' : 'default'}>
          {wsStatus}
        </Badge>
      </div>

      {/* Previous submissions */}
      {submissions.length > 0 && !results && step < 0 && (
        <Card className="p-4">
          <h3 className="font-semibold text-sm mb-3">Previous Submissions</h3>
          <div className="space-y-2">
            {submissions.map(sub => {
              const plagOnly = sub.document_results?.filter(r => r.plagiarism_checked) ?? []
              const worst = plagOnly.length
                ? Math.max(...plagOnly.map(r => r.plagiarism_score))
                : null
              return (
                <div key={sub.id} className="flex items-center justify-between p-3 rounded-lg bg-secondary/50">
                  <div>
                    <p className="text-xs font-medium">{sub.date?.split('T')[0]}</p>
                    <p className="text-xs text-muted-foreground">{sub.documents?.length ?? 0} doc(s) · {sub.status}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    {worst !== null && (
                      <span className={`text-sm font-bold font-mono ${scoreColor(worst)}`}>↑{worst}%</span>
                    )}
                    {sub.document_results?.length > 0 && (
                      <Button size="sm" variant="outline" onClick={() => setResults(sub.document_results)}>
                        View Results
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </Card>
      )}

      {/* Results view */}
      {results && (
        <div className="space-y-4">
          <Card className="p-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <CheckCircle size={18} className="text-emerald-400" />
                <div>
                  <p className="font-semibold">Analysis Complete</p>
                  <p className="text-xs text-muted-foreground">
                    {results.length} document{results.length !== 1 ? 's' : ''} analysed
                    {worstScore !== null && (
                      <>
                        {' '}· highest plagiarism:{' '}
                        <span className={`font-bold font-mono ${scoreColor(worstScore)}`}>{worstScore}%</span>
                      </>
                    )}
                  </p>
                </div>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={handleDownload} disabled={downloading}>
                  <Download size={13} /> {downloading ? 'Generating PDF…' : 'Download PDF'}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setResults(null)}>← Back to Files</Button>
              </div>
            </div>
          </Card>
          {anyPlag && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide px-1">
                Plagiarism — {plagList.length} suspicious file{plagList.length !== 1 ? 's' : ''}
              </p>
              <ThresholdSlider label="Plagiarism threshold (paragraph match %)" value={plagThreshold}
                onChange={setPlagThreshold} accent="accent-amber-500" />
              {plagList.map(r => <PlagDocRow key={r.document_id} result={r} threshold={plagThreshold} />)}
            </div>
          )}
          {anyAi && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide px-1">
                AI detection — {aiList.length} suspicious file{aiList.length !== 1 ? 's' : ''}
              </p>
              <ThresholdSlider label="AI threshold (paragraph AI %)" value={aiThreshold}
                onChange={setAiThreshold} accent="accent-emerald-500" />
              {aiList.map(r => <AiDocRow key={r.document_id} result={r} threshold={aiThreshold} />)}
            </div>
          )}
        </div>
      )}

      {/* Loading */}
      {step >= 0 && (
        <Card className="p-10">
          <div className="flex flex-col items-center gap-5 text-center">
            <div className="w-14 h-14 rounded-full border-4 border-primary/20 border-t-primary animate-spin" />
            <div>
              <p className="font-semibold">{STEPS[step]}</p>
              <p className="text-xs text-muted-foreground mt-1">Step {step + 1} of {STEPS.length}</p>
            </div>
            <div className="flex gap-2">
              {STEPS.map((_, i) => (
                <div key={i} className={`h-1.5 rounded-full transition-all duration-500 ${i <= step ? 'bg-primary w-10' : 'bg-secondary w-5'}`} />
              ))}
            </div>
          </div>
        </Card>
      )}

      {/* Analyzing (Polling) */}
      {isPolling && step < 0 && !results && (
        <Card className="p-10">
          <div className="flex flex-col items-center gap-5 text-center">
            <div className="w-14 h-14 rounded-full border-4 border-primary/20 border-t-primary animate-spin" />
            <div>
              <p className="font-semibold">Analyzing Documents…</p>
              <p className="text-xs text-muted-foreground mt-1">This may take up to 4 minutes. Please don't close this window.</p>
            </div>
          </div>
        </Card>
      )}

      {/* File upload + submit */}
      {!results && step < 0 && !isPolling && (
        <>
          {warning && <Alert variant="warning">{warning}</Alert>}
          <div className="grid lg:grid-cols-2 gap-5">
            <Card className="p-5">
              <div className="flex items-center justify-between mb-1">
                <h3 className="font-semibold text-sm">Sources</h3>
                <span className="text-xs text-muted-foreground">
                  {sources.length} files {runPlag && sources.length < 2 && <span className="text-amber-500">(min 2)</span>}
                </span>
              </div>
              <p className="text-xs text-muted-foreground mb-3">Reference files to compare against (plagiarism only)</p>
              <div className="space-y-2 mb-3 max-h-52 overflow-y-auto">
                {sources.map(s => <FileRow key={s.id} {...s} onDelete={() => deleteSource(s.id)} />)}
              </div>
              <DropZone onFiles={addSources} label="Add sources (PDF, DOCX, TXT)" />
            </Card>
            <Card className="p-5">
              <div className="flex items-center justify-between mb-1">
                <h3 className="font-semibold text-sm">Documents to Check</h3>
                <span className="text-xs text-muted-foreground">{documents.length} files</span>
              </div>
              <p className="text-xs text-muted-foreground mb-3">Each document gets its own scores</p>
              <div className="space-y-2 mb-3 max-h-52 overflow-y-auto">
                {documents.map(d => <FileRow key={d.id} {...d} onDelete={() => deleteDocument(d.id)} />)}
              </div>
              <DropZone onFiles={addDocs} label="Add documents (PDF, DOCX, TXT)" />
            </Card>
          </div>
          <Card className="p-4">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div>
                <p className="text-sm font-semibold">{canSubmit ? 'Ready to Analyze' : 'Setup Required'}</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {canSubmit
                    ? `${runPlag ? `${sources.length} sources · ` : ''}${documents.length} document${documents.length !== 1 ? 's' : ''}`
                    : setupMessage()}
                </p>
              </div>
              <div className="flex gap-4 text-sm">

                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={runAi} onChange={e => setRunAi(e.target.checked)} /> AI detection
                </label>
              </div>
              <Button onClick={handleSubmit} disabled={step >= 0} size="lg">
                <Send size={15} /> Submit for Analysis
              </Button>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}