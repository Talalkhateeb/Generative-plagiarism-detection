"""AI Model Integration — Celery Task"""
import logging
import requests
from celery import shared_task
from django.conf import settings
from apps.submissions.models import Submission
from apps.results.models import DocumentResult

logger = logging.getLogger(__name__)


def _get_presigned_url(file_key: str) -> str:
    """Get a presigned download URL from storage service."""
    storage_url = settings.STORAGE_SERVICE_URL
    if not storage_url:
        raise ValueError('STORAGE_SERVICE_URL is not configured')
    r = requests.get(f"{storage_url}/file/{file_key}", params={"expires_minutes": 120}, timeout=15)
    r.raise_for_status()
    return r.json()["url"]


def _send_plagiarism(submission, document, sources) -> bool:
    ai_model_url = settings.AI_MODEL_URL
    if not ai_model_url:
        raise ValueError('AI_MODEL_URL is not configured')
    payload = {
        "pipeline":            "plagiarism",
        "submission_id":       submission.id,
        "document_id":         document.id,
        "document_name":       document.name,
        "document_url":        _get_presigned_url(document.file_key),
        "sources": [
            {
                "source_id":   s.id,
                "source_name": s.name,
                "source_url":  _get_presigned_url(s.file_key),
            }
            for s in sources
        ],
        "result_callback_url": f"{settings.DJANGO_BASE_URL}/api/results/callback/",
    }
    r = requests.post(ai_model_url, json=payload, timeout=30)
    r.raise_for_status()
    return True


def _send_ai_detection(submission, document) -> bool:
    ai_detect_url = settings.AI_DETECT_URL
    if not ai_detect_url:
        raise ValueError('AI_DETECT_URL is not configured')
    payload = {
        "pipeline":            "ai",
        "submission_id":       submission.id,
        "document_id":         document.id,
        "document_name":       document.name,
        "document_url":        _get_presigned_url(document.file_key),
        "result_callback_url": f"{settings.DJANGO_BASE_URL}/api/results/callback/",
    }
    r = requests.post(ai_detect_url, json=payload, timeout=30)
    r.raise_for_status()
    return True


@shared_task(bind=True, max_retries=3)
def analyze_submission(self, submission_id: int):
    try:
        submission = Submission.objects.select_related('workspace').get(pk=submission_id)
        if submission.status == 'completed':
            return {'status': 'completed', 'documents_queued': 0}

        submission.status = 'processing'
        submission.save(update_fields=['status'])
        submission.workspace.status = 'processing'
        submission.workspace.save(update_fields=['status'])

        documents = list(submission.documents.all())
        sources   = list(submission.sources.all())

        if not documents:
            raise ValueError('No documents in submission')
        if submission.run_plagiarism and not sources:
            raise ValueError('No sources in submission')
        if not submission.run_plagiarism and not submission.run_ai:
            raise ValueError('At least one of run_plagiarism or run_ai must be enabled')

        existing = {
            r.document_id: r
            for r in DocumentResult.objects.filter(submission=submission)
        }

        dispatched = 0
        for document in documents:
            doc_res = existing.get(document.id)
            if submission.run_plagiarism and not (doc_res and doc_res.plagiarism_done):
                _send_plagiarism(submission, document, sources)
                dispatched += 1
            if submission.run_ai and not (doc_res and doc_res.ai_done):
                _send_ai_detection(submission, document)
                dispatched += 1

        logger.info(
            f'Submission #{submission_id} dispatched '
            f'(plag={submission.run_plagiarism}, ai={submission.run_ai}, '
            f'docs={len(documents)}, calls={dispatched})'
        )
        return {'status': 'processing', 'documents_queued': len(documents)}
    except Exception as exc:
        logger.error(
            f'Failed sending submission #{submission_id} '
            f'(attempt {self.request.retries + 1}/{self.max_retries + 1}): {exc}'
        )
        if self.request.retries >= self.max_retries:
            try:
                sub = Submission.objects.select_related('workspace').get(pk=submission_id)
                sub.status = 'failed'
                sub.save(update_fields=['status'])
                sub.workspace.status = 'failed'
                sub.workspace.save(update_fields=['status'])
            except Exception:
                pass
            raise
        raise self.retry(exc=exc, countdown=60)