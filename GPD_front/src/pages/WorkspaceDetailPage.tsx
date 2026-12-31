import React, { useState, useEffect, useRef, useMemo } from 'react'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import {
  ChevronLeft, Send, CheckCircle, FileText, Download, RotateCcw, Check, FileSearch, Sparkles
} from 'lucide-react'
import { Card, Badge, Button, FileRow, DropZone, Alert } from '@/app/components/ui'
import { useWorkspaces } from '@/app/context/WorkspaceContext'
import type { Source, Document, DocumentResult, Submission } from '@/types'
import { workspacesAPI } from '@/services/api'

const ALLOWED_EXTS = ['pdf', 'docx', 'doc', 'txt']

type LayerFilter = 'all' | 'plag' | 'ai' | 'both'

interface ProgressInfo {
  status: string
  total_docs: number
  run_plagiarism: boolean
  run_ai: boolean
  plagiarism_done: number
  ai_done: number
}

const HL_PLAG_BG = 'rgba(251, 191, 36, 0.28)'
const HL_AI_BG   = 'rgba(16, 185, 129, 0.24)'
const HL_BOTH_BG = 'rgba(163, 204, 46, 0.34)'

const SOURCE_BAR_COLORS = [
  '#d97706', // amber
  '#ea580c', // orange
  '#0284c7', // sky
  '#d946ef', // magenta
  '#22c55e', // green
  '#6366f1', // indigo
]

function scoreColor(score: number) {
  if (score >= 70) return 'text-rose-500'
  if (score >= 40) return 'text-amber-500'
  return 'text-emerald-500'
}

const wsBadgeVariant = (status: string): 'default' | 'success' | 'warning' | 'danger' => {
  if (status === 'analyzed') return 'success'
  if (status === 'failed') return 'danger'
  if (status === 'pending' || status === 'processing') return 'warning'
  return 'default'
}

const formatElapsed = (sec: number) => {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m > 0 ? `${m}m ${s.toString().padStart(2, '0')}s` : `${s}s`
}

// ── Helpers ────────────────────────────────────────────────────────────────────
const aiScoreAt = (r: DocumentResult, t: number) => {
  const segs = r.ai_segments ?? []
  const totalWords = segs.reduce((a, s) => a + (s.words || 1), 0)
  if (!totalWords) return 0
  const flaggedWords = segs.reduce(
    (a, s) => a + (s.ai_probability >= t ? (s.words || 1) : 0),
    0
  )
  return Math.round((flaggedWords / totalWords) * 1000) / 10
}

const segHit = (s: any, t: number) => !!s.highlight && (s.match_percentage ?? 100) >= t

const plagSegs = (r: DocumentResult, t = 0) =>
  ((r.highlighted_segments ?? []) as any[]).filter(s => segHit(s, t))

const hasPerSegMatch = (r: DocumentResult) =>
  ((r.highlighted_segments ?? []) as any[]).some(s => s.match_percentage != null)

const plagScoreAt = (r: DocumentResult, t: number) => {
  const segs = (r.highlighted_segments ?? []) as any[]
  if (!segs.length || !hasPerSegMatch(r)) return r.plagiarism_score ?? 0
  const hits = segs.filter(s => segHit(s, t)).length
  return Math.round((hits / segs.length) * 1000) / 10
}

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

const hasAiData = (r: DocumentResult) =>
  (r.ai_segments ?? []).length > 0 || (r.ai_result !== null && r.ai_result !== undefined)

const isSuspicious = (r: DocumentResult, aiT: number, plagT: number) =>
  (r.plagiarism_checked && plagSegs(r, plagT).length > 0) ||
  (hasAiData(r) && (r.ai_segments ?? []).some(sg => sg.ai_probability >= aiT))

const normalizeText = (text: string) =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

const tokenize = (text: string) =>
  normalizeText(text).split(' ').filter(Boolean)

interface UnifiedSentence {
  text: string
  matchPercentage: number | null
  hasPlagHighlight: boolean
  source: string | null
  aiProbability: number | null
}

function buildUnifiedSentences(result: DocumentResult): UnifiedSentence[] {
  const plagList = (result.highlighted_segments ?? []) as any[]
  const aiList   = result.ai_segments ?? []

  // AI-only submission: show the AI windows as continuous text
  if (!result.plagiarism_checked && aiList.length > 0) {
    return aiList.map(seg => ({
      text: seg.text,
      matchPercentage: null,
      hasPlagHighlight: false,
      source: null,
      aiProbability: seg.ai_probability,
    }))
  }

  const aiMeta = aiList.map(seg => ({
    prob: seg.ai_probability,
    norm: normalizeText(seg.text),
    words: new Set(tokenize(seg.text)),
  }))

  return plagList.map(seg => {
    const sNorm  = normalizeText(seg.text || '')
    const sWords = tokenize(seg.text || '')

    let matchedAiProb: number | null = null
    if (aiMeta.length > 0 && sNorm.length > 0) {
      let bestProb = -1
      for (const ai of aiMeta) {
        if (!ai.norm) continue
        if (ai.norm.includes(sNorm) || sNorm.includes(ai.norm)) {
          if (ai.prob > bestProb) bestProb = ai.prob
          continue
        }
        if (sWords.length >= 4) {
          let hits = 0
          for (const w of sWords) {
            if (ai.words.has(w)) hits++
          }
          if (hits / sWords.length >= 0.7 && ai.prob > bestProb) {
            bestProb = ai.prob
          }
        }
      }
      if (bestProb >= 0) matchedAiProb = bestProb
    }

    return {
      text: seg.text,
      matchPercentage: seg.match_percentage ?? null,
      hasPlagHighlight: !!seg.highlight,
      source: seg.source ?? null,
      aiProbability: matchedAiProb,
    }
  })
}

// ── Main page ──────────────────────────────────────────────────────────────────
export default function WorkspaceDetailPage() {
  const { id }   = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const { workspaces, setWorkspaces } = useWorkspaces()

  const [sources,      setSources]      = useState<Source[]>([])
  const [documents,    setDocuments]    = useState<Document[]>([])
  const [submissions,  setSubmissions]  = useState<Submission[]>([])
  const [submitting,   setSubmitting]   = useState(false)
  const [results,      setResults]      = useState<DocumentResult[] | null>(null)
  const [warning,      setWarning]      = useState('')
  const [downloading,  setDownloading]  = useState(false)
  const [isPolling,    setIsPolling]    = useState(false)
  const [pollTimedOut, setPollTimedOut] = useState(false)
  const [progress,     setProgress]     = useState<ProgressInfo | null>(null)
  const [elapsedSec,   setElapsedSec]   = useState(0)
  const pollTimerRef = useRef<number | null>(null)
  const mountedRef   = useRef(true)
  const [wsName,       setWsName]       = useState(location.state?.workspace?.name ?? '')
  const [wsStatus,     setWsStatus]     = useState(location.state?.workspace?.status ?? 'draft')
  const [loading,      setLoading]      = useState(true)
  const [runPlag,      setRunPlag]      = useState(true)
  const [runAi,        setRunAi]        = useState(false)

  // Results viewer state
  const [activeDocId,   setActiveDocId]   = useState<number | null>(null)
  const [aiThreshold,   setAiThreshold]   = useState(50)
  const [plagThreshold, setPlagThreshold] = useState(50)
  const [layerFilter,   setLayerFilter]   = useState<LayerFilter>('all')
  const [focusedSource, setFocusedSource] = useState<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!isPolling) {
      setElapsedSec(0)
      return
    }
    const timer = window.setInterval(() => setElapsedSec(s => s + 1), 1000)
    return () => window.clearInterval(timer)
  }, [isPolling])

  const wsId = Number(id)

  useEffect(() => {
    if (!id || id === 'undefined' || isNaN(wsId)) {
      setLoading(false)
      return
    }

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

    setLoading(true)
    setResults(null)
    setActiveDocId(null)
    setFocusedSource(null)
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
        const ws = workspaces.find(w => w.id === wsId)
        if (ws) { setWsName(ws.name); setWsStatus(ws.status ?? 'draft') }
      })
      .finally(() => setLoading(false))
  }, [wsId])

  // Resume polling if the latest submission is running; otherwise reflect its real status
  useEffect(() => {
    if (loading || wsId === 0 || results || isPolling) return
    const requestedSubId = Number(location.state?.submissionId)
    const requestedSub =
      requestedSubId && !isNaN(requestedSubId)
        ? submissions.find(s => Number(s.id) === requestedSubId && s.status === 'completed' && s.document_results?.length > 0)
        : undefined
    if (requestedSub) {
      setResults(requestedSub.document_results)
      return
    }
    const latest = submissions[0]
    if (!latest) return
    if (latest.status === 'pending' || latest.status === 'processing') {
      pollForResults()
      return
    }
    if (latest.status === 'failed') {
      setWsStatus('failed')
      setWarning('The last analysis failed. You can view previous completed runs below or submit again.')
      return
    }
    if (latest.status === 'completed' && latest.document_results?.length > 0) {
      setResults(latest.document_results)
    }
  }, [loading, submissions.length, location.state?.submissionId])

  useEffect(() => {
    if (!results?.length) {
      setActiveDocId(null)
      setFocusedSource(null)
      return
    }
    const requestedDocId = Number(location.state?.docId)
    if (requestedDocId && results.some(r => r.document_id === requestedDocId)) {
      setActiveDocId(requestedDocId)
      setFocusedSource(null)
      return
    }
    if (!results.some(r => r.document_id === activeDocId)) {
      setActiveDocId(results[0].document_id)
      setFocusedSource(null)
    }
  }, [results, location.state?.docId])

  const activeDoc = useMemo(
    () => (results?.length ? results.find(r => r.document_id === activeDocId) ?? results[0] : null),
    [results, activeDocId]
  )

  const unifiedSentences = useMemo(
    () => (activeDoc ? buildUnifiedSentences(activeDoc) : []),
    [activeDoc]
  )

  const activeDocPlagScore = useMemo(
    () => (activeDoc && activeDoc.plagiarism_checked ? plagScoreAt(activeDoc, plagThreshold) : null),
    [activeDoc, plagThreshold]
  )

  const activeDocAiScore = useMemo(
    () => (activeDoc && hasAiData(activeDoc) ? aiScoreAt(activeDoc, aiThreshold) : null),
    [activeDoc, aiThreshold]
  )

  const activeDocSources = useMemo(
    () => (activeDoc && activeDoc.plagiarism_checked ? matchedSourcesAt(activeDoc, plagThreshold) : []),
    [activeDoc, plagThreshold]
  )

  const overlapCount = useMemo(() => {
    if (!activeDoc || !activeDoc.plagiarism_checked || !hasAiData(activeDoc)) return 0
    return unifiedSentences.filter(s => {
      const p = s.hasPlagHighlight && (s.matchPercentage ?? 100) >= plagThreshold
      const a = s.aiProbability !== null && s.aiProbability >= aiThreshold
      return p && a
    }).length
  }, [activeDoc, unifiedSentences, plagThreshold, aiThreshold])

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
                    && (!runPlag || sources.length >= 2) && !submitting && !isPolling

  const setupMessage = () => {
    const missing: string[] = []
    if (!runPlag && !runAi) return 'Select at least one check type'
    if (runPlag && sources.length < 2) missing.push(`${2 - sources.length} more source(s)`)
    if (documents.length < 1) missing.push('at least 1 document')
    return `Add ${missing.join(' and ')}`
  }

  // Polling function with real progress tracking (~10 min max)
  const pollForResults = async () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
    let attempts = 0
    const maxAttempts = 220 // 2s for first min, then 3s

    const scheduleNext = () => {
      if (!mountedRef.current) return
      attempts += 1
      if (attempts < maxAttempts) {
        const delay = attempts < 30 ? 2000 : 3000
        pollTimerRef.current = window.setTimeout(poll, delay)
      } else {
        setIsPolling(false)
        setPollTimedOut(true)
        setWarning('Analysis is taking longer than expected. Click "Check again" in a moment.')
      }
    }

    const poll = async () => {
      if (!mountedRef.current) return
      try {
        const res = await workspacesAPI.results(wsId)
        if (!mountedRef.current) return
        if (res.status === 202 || res.data?.status === 'pending' || res.data?.status === 'processing') {
          if (res.data?.total_docs != null) {
            setProgress({
              status: res.data.status,
              total_docs: res.data.total_docs,
              run_plagiarism: !!res.data.run_plagiarism,
              run_ai: !!res.data.run_ai,
              plagiarism_done: res.data.plagiarism_done ?? 0,
              ai_done: res.data.ai_done ?? 0,
            })
            setWsStatus(res.data.status)
          }
          scheduleNext()
          return
        }
        if (res.data?.status === 'failed') {
          setIsPolling(false)
          setProgress(null)
          setWsStatus('failed')
          setWorkspaces(prev => prev.map(w => w.id === wsId ? { ...w, status: 'failed' } : w))
          setWarning(res.data?.error || 'Analysis failed. Please try again.')
          return
        }
        if (Array.isArray(res.data?.document_results) && res.data.document_results.length > 0) {
          setIsPolling(false)
          setPollTimedOut(false)
          setProgress(null)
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
            ...p.filter(s => s.id !== res.data.submission_id),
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
        setProgress(null)
        setWarning(err.response?.data?.error || 'Failed to retrieve results. Please try again.')
      }
    }

    setWarning('')
    setPollTimedOut(false)
    setIsPolling(true)
    poll()
  }

  const handleSubmit = async () => {
    if (!canSubmit) {
      setWarning(setupMessage())
      return
    }

    setWarning('')
    setPollTimedOut(false)
    setSubmitting(true)
    try {
      const sourceIds   = sources.map(s => Number(s.id))
      const documentIds = documents.map(d => Number(d.id))
      const res = await workspacesAPI.submit(wsId, sourceIds, documentIds, runPlag, runAi)
      const submission: Submission = res.data
      setSubmitting(false)

      if (submission.document_results?.length > 0) {
        setResults(submission.document_results)
        setSubmissions(p => [submission, ...p])
        setWsStatus('analyzed')
        setWorkspaces(prev => prev.map(w =>
          w.id === wsId
            ? { ...w, status: 'analyzed', sources_count: sources.length, documents_count: documents.length }
            : w
        ))
      } else {
        setWsStatus('pending')
        setWorkspaces(prev => prev.map(w =>
          w.id === wsId ? { ...w, status: 'pending' } : w
        ))
        setProgress({
          status: 'pending',
          total_docs: documentIds.length,
          run_plagiarism: runPlag,
          run_ai: runAi,
          plagiarism_done: 0,
          ai_done: 0,
        })
        pollForResults()
      }
    } catch (err: any) {
      setSubmitting(false)
      setWarning(err.response?.data?.error || err.response?.data?.detail || 'Submission failed. Please try again.')
    }
  }

  // ── PDF Download using jsPDF ──────────────────────────────────────────────
  const handleDownload = async () => {
    if (!results) return
    setDownloading(true)
    try {
      const { jsPDF } = await import('jspdf')
      const doc = new jsPDF({ unit: 'mm', format: 'a4' })
      const pageW = doc.internal.pageSize.getWidth()
      const pageH = doc.internal.pageSize.getHeight()
      const margin = 18
      const contentW = pageW - margin * 2
      const footerY = pageH - 14

      const hexToRgb = (hex: string): [number, number, number] => {
        const clean = hex.replace('#', '')
        return [
          parseInt(clean.slice(0, 2), 16),
          parseInt(clean.slice(2, 4), 16),
          parseInt(clean.slice(4, 6), 16),
        ]
      }

      const scoreColors = (score: number, kind: 'plag' | 'ai') => {
        const high = score >= 70
        const mid = score >= 40
        if (high) return { bg: [254, 242, 242] as [number, number, number], text: [220, 38, 38] as [number, number, number] }
        if (mid) return { bg: [255, 251, 235] as [number, number, number], text: [217, 119, 6] as [number, number, number] }
        return { bg: [236, 253, 245] as [number, number, number], text: [4, 120, 87] as [number, number, number] }
      }

      const drawScoreBadge = (
        cx: number,
        cy: number,
        value: number,
        label: string,
        kind: 'plag' | 'ai'
      ) => {
        const { bg, text } = scoreColors(value, kind)
        doc.setFillColor(...bg)
        doc.circle(cx, cy, 6.2, 'F')
        doc.setFont('helvetica', 'bold')
        doc.setFontSize(7.5)
        doc.setTextColor(...text)
        doc.text(`${Math.round(value)}%`, cx, cy + 1, { align: 'center' })
        doc.setFont('helvetica', 'normal')
        doc.setFontSize(8.5)
        doc.setTextColor(100, 116, 139)
        doc.text(label, cx + 8.5, cy + 1)
      }

      const sus = results
        .filter(r => isSuspicious(r, aiThreshold, plagThreshold))
        .sort(
          (a, b) =>
            Math.max(plagScoreAt(b, plagThreshold), aiScoreAt(b, aiThreshold)) -
            Math.max(plagScoreAt(a, plagThreshold), aiScoreAt(a, aiThreshold))
        )

      const dateStr = new Date().toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })

      // Minimal header
      let y = 22
      doc.setFont('helvetica', 'bold')
      doc.setFontSize(10.5)
      doc.setTextColor(15, 23, 42)
      doc.text('GPDetect', margin, y)

      doc.setFont('helvetica', 'normal')
      doc.setFontSize(9)
      doc.setTextColor(100, 116, 139)
      doc.text(dateStr, pageW - margin, y, { align: 'right' })

      y += 11
      doc.setFont('helvetica', 'bold')
      doc.setFontSize(19)
      doc.setTextColor(15, 23, 42)
      const titleLines = doc.splitTextToSize(wsName || 'Workspace', contentW)
      doc.text(titleLines, margin, y)
      y += titleLines.length * 8

      doc.setFont('helvetica', 'normal')
      doc.setFontSize(9.5)
      doc.setTextColor(100, 116, 139)
      doc.text('Analysis Report', margin, y)
      y += 6

      // Thin cyan accent line
      doc.setFillColor(6, 182, 212)
      doc.rect(margin, y, contentW, 0.75, 'F')
      y += 10

      // 3-column summary strip
      const colW = contentW / 3
      const stripTop = y
      doc.setFont('helvetica', 'normal')
      doc.setFontSize(7.5)
      doc.setTextColor(100, 116, 139)
      doc.text('FILES CHECKED', margin, stripTop)
      doc.text('FLAGGED FILES', margin + colW + 5, stripTop)
      doc.text('THRESHOLDS', margin + colW * 2 + 5, stripTop)

      doc.setFont('helvetica', 'bold')
      doc.setFontSize(17)
      doc.setTextColor(15, 23, 42)
      doc.text(String(results.length), margin, stripTop + 9)
      doc.text(String(sus.length), margin + colW + 5, stripTop + 9)

      doc.setFont('helvetica', 'normal')
      doc.setFontSize(9)
      doc.setTextColor(51, 65, 85)
      doc.text(
        `Plag >= ${plagThreshold}%  |  AI >= ${aiThreshold}%`,
        margin + colW * 2 + 5,
        stripTop + 7.5
      )

      doc.setDrawColor(226, 232, 240)
      doc.setLineWidth(0.3)
      doc.line(margin + colW, stripTop - 2, margin + colW, stripTop + 11)
      doc.line(margin + colW * 2, stripTop - 2, margin + colW * 2, stripTop + 11)

      y = stripTop + 17
      doc.line(margin, y, pageW - margin, y)
      y += 10

      // Per-document sections
      if (sus.length === 0) {
        doc.setFont('helvetica', 'normal')
        doc.setFontSize(10.5)
        doc.setTextColor(100, 116, 139)
        doc.text('No flagged documents met the selected thresholds.', margin, y)
      } else {
        sus.forEach((r, idx) => {
          const liveSources = r.plagiarism_checked ? matchedSourcesAt(r, plagThreshold) : []
          const estHeight = 20 + (liveSources.length > 0 ? 10 + liveSources.length * 10 : 0)
          if (y + estHeight > footerY - 8) {
            doc.addPage()
            y = 22
          }

          const hasPlag = !!r.plagiarism_checked
          const hasAi = hasAiData(r)
          const badgesReserve = (hasPlag ? 34 : 0) + (hasAi ? 24 : 0)

          // Document name
          doc.setFont('helvetica', 'bold')
          doc.setFontSize(12)
          doc.setTextColor(15, 23, 42)
          const nameLines = doc.splitTextToSize(r.document_name, contentW - badgesReserve - 4)
          doc.text(nameLines, margin, y + 1.5)

          // Circular score badges on the right
          let badgeRight = pageW - margin
          if (hasAi) {
            drawScoreBadge(badgeRight - 14, y, aiScoreAt(r, aiThreshold), 'AI', 'ai')
            badgeRight -= 28
          }
          if (hasPlag) {
            drawScoreBadge(badgeRight - 24, y, plagScoreAt(r, plagThreshold), 'plagiarism', 'plag')
          }

          y += Math.max(10, nameLines.length * 5.5 + 4)

          // Matched sources with thin proportional bars
          if (liveSources.length > 0) {
            y += 2
            doc.setFont('helvetica', 'bold')
            doc.setFontSize(7.5)
            doc.setTextColor(148, 163, 184)
            doc.text('MATCHED SOURCES', margin, y)
            y += 5.5

            liveSources.forEach((ms, i) => {
              if (y + 10 > footerY - 8) {
                doc.addPage()
                y = 22
              }
              const pctText = `${ms.match}%`
              doc.setFont('helvetica', 'normal')
              doc.setFontSize(9)
              doc.setTextColor(51, 65, 85)
              const srcLines = doc.splitTextToSize(ms.source, contentW - 18)
              doc.text(srcLines[0], margin, y)

              doc.setFont('helvetica', 'bold')
              doc.setFontSize(9)
              doc.setTextColor(30, 41, 59)
              doc.text(pctText, pageW - margin, y, { align: 'right' })

              // Thin track + filled bar
              const barY = y + 2
              doc.setFillColor(241, 245, 249)
              doc.roundedRect(margin, barY, contentW, 1.4, 0.7, 0.7, 'F')

              const fillW = (contentW * Math.min(100, Math.max(2, ms.match))) / 100
              const [cr, cg, cb] = hexToRgb(SOURCE_BAR_COLORS[i % SOURCE_BAR_COLORS.length])
              doc.setFillColor(cr, cg, cb)
              doc.roundedRect(margin, barY, fillW, 1.4, 0.7, 0.7, 'F')

              y += 9.5
            })
          }

          if (idx < sus.length - 1) {
            y += 3
            doc.setDrawColor(226, 232, 240)
            doc.setLineWidth(0.3)
            doc.line(margin, y, pageW - margin, y)
            y += 9
          }
        })
      }

      // Pinned footer with page numbers on every page
      const totalPages = doc.getNumberOfPages()
      for (let p = 1; p <= totalPages; p++) {
        doc.setPage(p)
        doc.setDrawColor(226, 232, 240)
        doc.setLineWidth(0.3)
        doc.line(margin, footerY - 6, pageW - margin, footerY - 6)

        doc.setFont('helvetica', 'normal')
        doc.setFontSize(8.5)
        doc.setTextColor(148, 163, 184)
        doc.text('Generated by GPDetect', margin, footerY)
        doc.text(`Page ${p} of ${totalPages}`, pageW - margin, footerY, { align: 'right' })
      }

      doc.save(`GPDetect-report-${wsName || 'workspace'}.pdf`)
    } catch {
      setWarning('PDF generation failed. Run: npm install jspdf')
    }
    setDownloading(false)
  }

  const resetFilters = () => {
    setPlagThreshold(50)
    setAiThreshold(50)
    setLayerFilter('all')
    setFocusedSource(null)
  }

  const anyAi            = !!results?.some(hasAiData)
  const anyPlag          = !!results?.some(r => r.plagiarism_checked)
  const showPlagControls = !!activeDoc?.plagiarism_checked
  const showAiControls   = !!(activeDoc && hasAiData(activeDoc))

  const getHighlightStyle = (s: UnifiedSentence): React.CSSProperties | undefined => {
    const isPlag =
      showPlagControls &&
      s.hasPlagHighlight &&
      (s.matchPercentage ?? 100) >= plagThreshold &&
      (focusedSource === null || s.source === focusedSource)

    const isAi =
      showAiControls &&
      s.aiProbability !== null &&
      s.aiProbability >= aiThreshold &&
      focusedSource === null

    let showP = isPlag
    let showA = isAi

    if (layerFilter === 'plag') showA = false
    else if (layerFilter === 'ai') showP = false
    else if (layerFilter === 'both') {
      const both = isPlag && isAi
      showP = both
      showA = both
    }

    if (showP && showA) return { backgroundColor: HL_BOTH_BG, borderRadius: 3, padding: '1px 0' }
    if (showP)          return { backgroundColor: HL_PLAG_BG, borderRadius: 3, padding: '1px 0' }
    if (showA)          return { backgroundColor: HL_AI_BG,   borderRadius: 3, padding: '1px 0' }
    return undefined
  }

  const buildTooltip = (s: UnifiedSentence) => {
    const parts: string[] = []
    if (s.matchPercentage !== null) {
      parts.push(`Plagiarism: ${s.matchPercentage}%${s.source ? ` (${s.source})` : ''}`)
    }
    if (s.aiProbability !== null) {
      parts.push(`AI: ${s.aiProbability}%`)
    }
    return parts.join(' · ') || undefined
  }

  return (
    <div className="space-y-5 animate-fade-in">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <button onClick={() => navigate('/workspaces')}
            className="text-xs flex items-center gap-1 text-muted-foreground hover:text-foreground">
            <ChevronLeft size={14} /> Workspaces
          </button>
          <div className="w-px h-4 bg-border" />
          <h2 className="text-lg font-bold">{wsName || 'Workspace'}</h2>
          <Badge variant={wsBadgeVariant(wsStatus)}>
            {wsStatus === 'processing' ? 'Processing…' : wsStatus}
          </Badge>
        </div>

        {results && (
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={resetFilters}>
              <RotateCcw size={13} /> Reset sliders
            </Button>
            <Button variant="outline" size="sm" onClick={handleDownload} disabled={downloading}>
              <Download size={13} /> {downloading ? 'Generating PDF…' : 'Export PDF'}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setResults(null)}>
              ← Back to Files
            </Button>
          </div>
        )}
      </div>

      {/* Previous submissions */}
      {submissions.length > 0 && !results && !submitting && !isPolling && (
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
                      <div className="text-right">
                        <span className={`text-sm font-bold font-mono ${scoreColor(worst)}`}>↑{worst}%</span>
                        <span className="text-[10px] text-muted-foreground ml-1">at 50%</span>
                      </div>
                    )}
                    {sub.document_results?.length > 0 && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setWarning('')
                          setPollTimedOut(false)
                          setResults(sub.document_results)
                        }}
                      >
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

      {/* Results view — Unified Document Reader */}
      {results && activeDoc && (
        <div className="space-y-4">
          {/* Document Tabs + Inline Summary */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-1 p-1 bg-secondary rounded-lg overflow-x-auto max-w-full">
              {results.map(doc => {
                const active = doc.document_id === activeDoc.document_id
                return (
                  <button
                    key={doc.document_id}
                    type="button"
                    onClick={() => { setActiveDocId(doc.document_id); setFocusedSource(null) }}
                    className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-card text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <FileText size={13} />
                    <span className="max-w-[240px] truncate">{doc.document_name}</span>
                  </button>
                )
              })}
            </div>

            <div className="flex items-center gap-2 text-xs text-muted-foreground whitespace-nowrap">
              <CheckCircle size={14} className="text-emerald-500" />
              <span>{results.length} document{results.length !== 1 ? 's' : ''}</span>
              {activeDocPlagScore !== null && (
                <>
                  <span>·</span>
                  <span>
                    <strong className="font-mono text-amber-500">{activeDocPlagScore}%</strong> plagiarism
                  </span>
                </>
              )}
              {activeDocAiScore !== null && (
                <>
                  <span>·</span>
                  <span>
                    <strong className="font-mono text-emerald-500">{activeDocAiScore}%</strong> AI
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Sticky Dual Sliders + Layer Legend */}
          <Card className="sticky top-0 z-10 px-5 py-4 space-y-3.5">
            <div className={`grid gap-5 md:gap-8 ${anyPlag && anyAi ? 'md:grid-cols-2' : 'grid-cols-1'}`}>
              {anyPlag && (
                <div className="space-y-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <label htmlFor="plag-slider" className="text-xs font-semibold">
                      Plagiarism threshold
                    </label>
                    <span className="font-mono font-bold text-sm text-amber-500">
                      {plagThreshold}%
                    </span>
                  </div>
                  <input
                    id="plag-slider"
                    type="range"
                    min={0}
                    max={100}
                    value={plagThreshold}
                    onChange={e => setPlagThreshold(Number(e.target.value))}
                    className="w-full accent-amber-500 cursor-pointer"
                  />
                </div>
              )}

              {anyAi && (
                <div className="space-y-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <label htmlFor="ai-slider" className="text-xs font-semibold">
                      AI detection threshold
                    </label>
                    <span className="font-mono font-bold text-sm text-emerald-500">
                      {aiThreshold}%
                    </span>
                  </div>
                  <input
                    id="ai-slider"
                    type="range"
                    min={0}
                    max={100}
                    value={aiThreshold}
                    onChange={e => setAiThreshold(Number(e.target.value))}
                    className="w-full accent-emerald-500 cursor-pointer"
                  />
                </div>
              )}
            </div>

            {/* Color Key + Layer Filter */}
            <div className="pt-3 border-t border-border flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                {showPlagControls && (
                  <span className="inline-flex items-center gap-2">
                    <span
                      className="w-4 h-3 rounded-[2px] inline-block border border-amber-400/50"
                      style={{ backgroundColor: HL_PLAG_BG }}
                    />
                    Plagiarism
                  </span>
                )}
                {showAiControls && (
                  <span className="inline-flex items-center gap-2">
                    <span
                      className="w-4 h-3 rounded-[2px] inline-block border border-emerald-400/50"
                      style={{ backgroundColor: HL_AI_BG }}
                    />
                    AI-generated
                  </span>
                )}
                {showPlagControls && showAiControls && (
                  <span className="inline-flex items-center gap-2">
                    <span
                      className="w-4 h-3 rounded-[2px] inline-block border border-lime-500/50"
                      style={{ backgroundColor: HL_BOTH_BG }}
                    />
                    Both overlapping ({overlapCount})
                  </span>
                )}
              </div>

              {showPlagControls && showAiControls && (
                <div className="flex items-center gap-1 bg-secondary p-0.5 rounded-lg">
                  {([
                    ['all',  'All layers'],
                    ['plag', 'Plagiarism'],
                    ['ai',   'AI'],
                    ['both', 'Overlap'],
                  ] as [LayerFilter, string][]).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setLayerFilter(value)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        layerFilter === value
                          ? 'bg-card text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </Card>

          {/* Whole Document Reader + Right Summary Rail */}
          <div className="grid xl:grid-cols-[minmax(0,1fr)_310px] gap-5 items-start">
            <Card className="px-6 sm:px-10 py-8 sm:py-10">
              <div className="max-w-[68ch] mx-auto space-y-5">
                <div className="pb-4 border-b border-border flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-lg font-semibold truncate">{activeDoc.document_name}</h3>
                  {focusedSource && (
                    <span className="text-xs text-muted-foreground">
                      Filtering source: <strong className="text-foreground">{focusedSource}</strong>
                      <button
                        type="button"
                        onClick={() => setFocusedSource(null)}
                        className="ml-2 text-primary hover:underline"
                      >
                        Clear
                      </button>
                    </span>
                  )}
                </div>

                {unifiedSentences.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-8 text-center">
                    No text segments available for this document.
                  </p>
                ) : (
                  <p className="text-[15.5px] leading-[1.9] text-foreground whitespace-pre-wrap">
                    {unifiedSentences.map((s, i) => (
                      <span key={i}>
                        <span
                          title={buildTooltip(s)}
                          style={getHighlightStyle(s)}
                          className="transition-colors"
                        >
                          {s.text}
                        </span>
                        {i < unifiedSentences.length - 1 ? ' ' : ''}
                      </span>
                    ))}
                  </p>
                )}
              </div>
            </Card>

            {/* Right Rail */}
            <div className="space-y-4 xl:sticky xl:top-36">
              <Card className="p-5 space-y-3">
                <h4 className="text-sm font-semibold">Document Summary</h4>
                <div className="grid grid-cols-2 gap-4">
                  {showPlagControls && activeDocPlagScore !== null && (
                    <div>
                      <p className="text-xs text-muted-foreground">Plagiarism</p>
                      <p className={`font-mono text-2xl font-bold mt-0.5 ${scoreColor(activeDocPlagScore)}`}>
                        {activeDocPlagScore}%
                      </p>
                    </div>
                  )}
                  {showAiControls && activeDocAiScore !== null && (
                    <div>
                      <p className="text-xs text-muted-foreground">AI Likelihood</p>
                      <p className="font-mono text-2xl font-bold mt-0.5 text-emerald-500">
                        {activeDocAiScore}%
                      </p>
                    </div>
                  )}
                </div>
              </Card>

              {showPlagControls && (
                <Card className="p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-sm font-semibold">Matched Sources</h4>
                    {focusedSource && (
                      <button
                        type="button"
                        onClick={() => setFocusedSource(null)}
                        className="text-xs text-primary hover:underline"
                      >
                        Show all
                      </button>
                    )}
                  </div>

                  {activeDocSources.length === 0 ? (
                    <p className="text-xs text-muted-foreground py-1">
                      No sentences meet the {plagThreshold}% plagiarism threshold. Lower the slider to inspect weaker matches.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {activeDocSources.map((ms, i) => {
                        const isFocused = focusedSource === ms.source
                        const barColor  = SOURCE_BAR_COLORS[i % SOURCE_BAR_COLORS.length]
                        return (
                          <button
                            key={ms.source}
                            type="button"
                            onClick={() => setFocusedSource(cur => cur === ms.source ? null : ms.source)}
                            className={`w-full text-left p-2.5 rounded-lg transition-colors ${
                              isFocused
                                ? 'bg-amber-500/10 ring-1 ring-amber-400/60'
                                : 'hover:bg-secondary/60'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="font-medium truncate">{ms.source}</span>
                              <span className="font-mono font-semibold shrink-0">{ms.match}%</span>
                            </div>
                            <div className="mt-1.5 h-1.5 w-full rounded-full bg-secondary overflow-hidden">
                              <div
                                className="h-full rounded-full transition-all duration-150"
                                style={{
                                  width: `${Math.min(100, ms.match)}%`,
                                  backgroundColor: barColor,
                                }}
                              />
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </Card>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Real Progress Loading View */}
      {(submitting || isPolling) && !results && (
        <Card className="p-10">
          <div className="flex flex-col items-center gap-5 text-center max-w-md mx-auto">
            <div className="w-12 h-12 rounded-full border-4 border-primary/20 border-t-primary animate-spin" />
            <div className="space-y-1">
              <p className="font-semibold">
                {submitting
                  ? 'Sending documents…'
                  : progress?.status === 'pending'
                  ? 'Queued for analysis…'
                  : 'Analyzing documents…'}
              </p>
              <p className="text-xs text-muted-foreground">
                {isPolling
                  ? `Elapsed: ${formatElapsed(elapsedSec)} · You can leave or refresh this page and it will resume automatically.`
                  : 'Preparing files for analysis.'}
              </p>
            </div>
            {progress && (
              <div className="w-full space-y-2 pt-2 border-t border-border text-xs">
                {progress.run_plagiarism && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Plagiarism check</span>
                    <span className="font-mono font-semibold">
                      {progress.plagiarism_done}/{progress.total_docs} docs
                    </span>
                  </div>
                )}
                {progress.run_ai && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">AI detection</span>
                    <span className="font-mono font-semibold">
                      {progress.ai_done}/{progress.total_docs} docs
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        </Card>
      )}

      {/* File upload + submit */}
      {!results && !submitting && !isPolling && (
        <>
          {warning && (
            <div className="flex items-center gap-3 flex-wrap">
              <div className="flex-1 min-w-[240px]">
                <Alert variant="warning">{warning}</Alert>
              </div>
              {pollTimedOut && (
                <Button variant="outline" size="sm" onClick={pollForResults}>
                  Check again
                </Button>
              )}
            </div>
          )}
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
              <div className="flex flex-wrap gap-3">
                <label
                  className={`group flex cursor-pointer select-none items-center gap-2.5 rounded-lg border px-4 py-2.5 transition-all duration-150 ${
                    runPlag
                      ? 'border-primary/50 bg-primary/10'
                      : 'border-border bg-background hover:border-primary/40'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={runPlag}
                    onChange={e => setRunPlag(e.target.checked)}
                    className="peer sr-only"
                  />
                  <span
                    aria-hidden="true"
                    className={`h-5 w-5 rounded-[6px] inline-flex shrink-0 items-center justify-center border transition-all duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-card ${
                      runPlag
                        ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                        : 'border-border bg-background group-hover:border-primary/60'
                    }`}
                  >
                    {runPlag && <Check size={13} strokeWidth={3} />}
                  </span>
                  <FileSearch
                    size={15}
                    className={runPlag ? 'text-primary shrink-0' : 'text-muted-foreground shrink-0'}
                  />
                  <span className="text-sm font-medium whitespace-nowrap">Plagiarism check</span>
                </label>
                <label
                  className={`group flex cursor-pointer select-none items-center gap-2.5 rounded-lg border px-4 py-2.5 transition-all duration-150 ${
                    runAi
                      ? 'border-primary/50 bg-primary/10'
                      : 'border-border bg-background hover:border-primary/40'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={runAi}
                    onChange={e => setRunAi(e.target.checked)}
                    className="peer sr-only"
                  />
                  <span
                    aria-hidden="true"
                    className={`h-5 w-5 rounded-[6px] inline-flex shrink-0 items-center justify-center border transition-all duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-card ${
                      runAi
                        ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                        : 'border-border bg-background group-hover:border-primary/60'
                    }`}
                  >
                    {runAi && <Check size={13} strokeWidth={3} />}
                  </span>
                  <Sparkles
                    size={15}
                    className={runAi ? 'text-primary shrink-0' : 'text-muted-foreground shrink-0'}
                  />
                  <span className="text-sm font-medium whitespace-nowrap">AI detection</span>
                </label>
              </div>
              <Button onClick={handleSubmit} disabled={!canSubmit} size="lg">
                <Send size={15} /> Submit for Analysis
              </Button>
            </div>
          </Card>
        </>
      )}
    </div>
  )
}