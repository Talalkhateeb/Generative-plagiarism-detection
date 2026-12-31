"""
Results — Views
UC-6: View Analysis Result + Download Plagiarism Report

GET /api/workspaces/{id}/results/
Returns all document results for the latest submission of this workspace.
Each document has its own score and sorted matched sources.
"""
import json
import logging
from datetime import timedelta
from urllib.parse import urlsplit

import requests
from django.conf import settings
from django.db import transaction
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import IsActiveUser
from apps.submissions.models import Submission
from apps.workspaces.models import Document, Workspace
from .models import DocumentResult, MatchedSource
from .serializers import DocumentResultSerializer, SubmissionResultSerializer

logger = logging.getLogger(__name__)


def _trigger_plagiarism_cleanup(submission_id: int) -> None:
    """Best-effort cleanup of per-submission Qdrant/BM25/cache data once done."""
    ai_model_url = getattr(settings, 'AI_MODEL_URL', '')
    if not ai_model_url:
        return
    try:
        parsed = urlsplit(ai_model_url)
        if not parsed.scheme or not parsed.netloc:
            return
        cleanup_url = f'{parsed.scheme}://{parsed.netloc}/submissions/{submission_id}'
        requests.delete(cleanup_url, timeout=5)
    except Exception as exc:
        logger.warning(f'Cleanup request failed for submission #{submission_id}: {exc}')


def save_ai_result(data):
    """Handles HTTP callbacks from both /analyze (plagiarism) and /detect-ai (ai)."""
    submission_id = data.get('submission_id')
    document_id   = data.get('document_id')
    error         = data.get('error')
    pipeline      = data.get('pipeline')  # 'plagiarism' or 'ai'

    if not pipeline:
        if 'plagiarism_score' in data or 'matched_sources' in data:
            pipeline = 'plagiarism'
        elif 'ai_result' in data or 'ai_segments' in data:
            pipeline = 'ai'
        else:
            return {'error': 'Missing or unrecognized pipeline'}, 400

    try:
        submission = Submission.objects.select_related('workspace').get(pk=submission_id)
    except Submission.DoesNotExist:
        return {'error': 'Submission not found'}, 404

    if error:
        logger.error(f'AI [{pipeline}] reported error for submission #{submission_id}: {error}')
        submission.status = 'failed'
        submission.save(update_fields=['status'])
        submission.workspace.status = 'failed'
        submission.workspace.save(update_fields=['status'])
        if submission.run_plagiarism:
            _trigger_plagiarism_cleanup(submission.id)
        return {'status': 'error recorded'}, 200

    try:
        document = Document.objects.get(pk=document_id)
    except Document.DoesNotExist:
        return {'error': 'Document not found'}, 404

    with transaction.atomic():
        doc_result, _ = DocumentResult.objects.select_for_update().get_or_create(
            submission=submission,
            document=document,
            defaults={'workspace': submission.workspace},
        )

        if pipeline == 'plagiarism':
            plagiarism_score = data.get('plagiarism_score') or 0.0
            matched_sources  = data.get('matched_sources', [])

            doc_result.plagiarism_score    = plagiarism_score
            doc_result.original_percentage = round(100 - plagiarism_score, 1)
            doc_result.segments_json       = data.get('highlighted_paragraphs', [])
            doc_result.plagiarism_done     = True
            doc_result.save(update_fields=[
                'plagiarism_score',
                'original_percentage',
                'segments_json',
                'plagiarism_done',
            ])

            sources = list(submission.sources.all())
            doc_result.matched_sources.all().delete()
            for ms in sorted(matched_sources, key=lambda x: x['match_percentage'], reverse=True):
                source_id = ms.get('source_id')
                if source_id is not None:
                    source = next((s for s in sources if str(s.id) == str(source_id)), None)
                else:
                    source = None
                if source is None and ms.get('source_name'):
                    source = next((s for s in sources if s.name == ms['source_name']), None)
                if source:
                    MatchedSource.objects.create(
                        result=doc_result,
                        source=source,
                        match_percentage=ms['match_percentage'],
                    )

        elif pipeline == 'ai':
            doc_result.ai_result        = data.get('ai_result')
            doc_result.ai_segments_json = data.get('ai_segments', [])
            doc_result.ai_done          = True
            doc_result.save(update_fields=['ai_result', 'ai_segments_json', 'ai_done'])

        else:
            return {'error': f'Invalid pipeline: {pipeline}'}, 400

        # Do not overwrite a failed submission back to completed
        submission.refresh_from_db(fields=['status'])
        if submission.status == 'failed':
            return {'status': 'saved_after_failure', 'pipeline': pipeline}, 200

        total_docs = submission.documents.count()
        qs = submission.document_results.all()
        if submission.run_plagiarism:
            qs = qs.filter(plagiarism_done=True)
        if submission.run_ai:
            qs = qs.filter(ai_done=True)

        should_cleanup = False
        if qs.count() >= total_docs:
            submission.status = 'completed'
            submission.workspace.status = 'analyzed'
            submission.workspace.save(update_fields=['status'])
            submission.save(update_fields=['status'])
            should_cleanup = submission.run_plagiarism
            logger.info(f'Submission #{submission_id} completed.')

    if should_cleanup:
        _trigger_plagiarism_cleanup(submission.id)

    return {'status': 'saved', 'pipeline': pipeline}, 200


class AIResultCallbackView(APIView):
    authentication_classes = []
    permission_classes = []

    def post(self, request):
        body, code = save_ai_result(request.data)
        return Response(body, status=code)
    
class ResultListView(APIView):
    """
    GET /api/workspaces/{id}/results/

    Returns the latest submission's results, with one entry per document.
    Response shape:
    {
      "submission_id": 5,
      "status": "completed",
      "document_results": [
        {
          "document_id": 1,
          "document_name": "thesis.pdf",
          "plagiarism_score": 23.5,
          "original_percentage": 76.5,
          "matched_sources": [
            { "source": "paper1.pdf", "match": 15.0, "color": "#ef4444" },
            { "source": "paper2.pdf", "match":  8.5, "color": "#f97316" }
          ],
          "highlighted_segments": [...]
        }
      ]
    }
    """
    permission_classes = [IsAuthenticated, IsActiveUser]

    def get(self, request, pk):
        ws = get_object_or_404(Workspace, pk=pk, user=request.user)

        submission = (
            Submission.objects
            .filter(workspace=ws)
            .prefetch_related(
                'document_results__document',
                'document_results__matched_sources__source',
            )
            .order_by('-created_at')
            .first()
        )

        if not submission:
            return Response(
                {'error': 'No submissions found. Please submit documents first.'},
                status=status.HTTP_404_NOT_FOUND
            )

        if submission.status in ('pending', 'processing'):
            timeout_minutes = getattr(settings, 'SUBMISSION_TIMEOUT_MINUTES', 15)
            if timezone.now() - submission.created_at > timedelta(minutes=timeout_minutes):
                submission.status = 'failed'
                submission.save(update_fields=['status'])
                ws.status = 'failed'
                ws.save(update_fields=['status'])
                if submission.run_plagiarism:
                    _trigger_plagiarism_cleanup(submission.id)
                doc_results = submission.document_results.prefetch_related(
                    'matched_sources__source', 'document'
                ).all()
                return Response({
                    'submission_id':    submission.id,
                    'status':           'failed',
                    'error':            'Analysis timed out. Please try again.',
                    'document_results': DocumentResultSerializer(doc_results, many=True).data,
                })
            total_docs = submission.documents.count()
            all_res = submission.document_results.all()
            return Response(
                {
                    'submission_id':  submission.id,
                    'status':         submission.status,
                    'message':        'Analysis in progress…',
                    'total_docs':     total_docs,
                    'run_plagiarism': submission.run_plagiarism,
                    'run_ai':         submission.run_ai,
                    'plagiarism_done': all_res.filter(plagiarism_done=True).count(),
                    'ai_done':         all_res.filter(ai_done=True).count(),
                },
                status=status.HTTP_202_ACCEPTED
            )

        doc_results = submission.document_results.prefetch_related(
            'matched_sources__source', 'document'
        ).all()

        if submission.status == 'failed':
            return Response({
                'submission_id':    submission.id,
                'status':           'failed',
                'error':            'One or more analysis services failed. Please try again.',
                'document_results': DocumentResultSerializer(doc_results, many=True).data,
            })

        if not doc_results.exists():
            return Response(
                {'error': 'Analysis is not complete yet.'},
                status=status.HTTP_404_NOT_FOUND
            )

        return Response({
            'submission_id':    submission.id,
            'status':           submission.status,
            'document_results': DocumentResultSerializer(doc_results, many=True).data,
        })


class ReportDownloadView(APIView):
    """
    GET /api/workspaces/{id}/report/
    UC-6 extend: Download full plagiarism report.
    Returns JSON containing all document results — frontend generates PDF from this.
    """
    permission_classes = [IsAuthenticated, IsActiveUser]

    def get(self, request, pk):
        ws = get_object_or_404(Workspace, pk=pk, user=request.user)

        submission = (
            Submission.objects
            .filter(workspace=ws, status='completed')
            .order_by('-created_at')
            .first()
        )

        if not submission:
            return Response(
                {'error': 'No completed results available for download.'},
                status=status.HTTP_404_NOT_FOUND
            )

        doc_results = submission.document_results.prefetch_related(
            'matched_sources__source', 'document'
        ).all()

        report = {
            'workspace':    ws.name,
            'generated_at': submission.created_at.isoformat(),
            'documents':    [r.export_pdf_report() for r in doc_results],
        }

        if request.query_params.get('format') == 'json':
            response = HttpResponse(
                json.dumps(report, indent=2),
                content_type='application/json'
            )
            response['Content-Disposition'] = f'attachment; filename="GPDetect-report-{ws.id}.json"'
            return response

        return Response(report)
