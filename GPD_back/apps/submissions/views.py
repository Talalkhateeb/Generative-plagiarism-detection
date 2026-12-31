"""
Submissions — Views
UC-4: Submit Documents
  - Check plan limit (check_plan)
  - Check document types (check_doc_type)
  - Save submission
  - Send to AI Model (via message broker simulation)
UC-10: View Submission History
"""
from rest_framework import generics, status
from rest_framework.views import APIView
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated
from django.shortcuts import get_object_or_404

from .models import Submission
from .serializers import SubmissionListSerializer, SubmissionHistorySerializer
from apps.workspaces.models import Workspace
from apps.accounts.permissions import IsActiveUser


class SubmitView(APIView):
    """
    POST /api/workspaces/{id}/submit/
    Full UC-4 flow: validate plan → validate types → create submission → send to AI
    Body: { source_ids: [1,2,...], document_ids: [1,2,...] }
    """
    permission_classes = [IsAuthenticated, IsActiveUser]

    def post(self, request, pk):
        ws = get_object_or_404(Workspace, pk=pk, user=request.user)

        source_ids     = request.data.get('source_ids', [])
        document_ids   = request.data.get('document_ids', [])
        run_plagiarism = bool(request.data.get('run_plagiarism', True))
        run_ai         = bool(request.data.get('run_ai', False))

        if not (run_plagiarism or run_ai):
            return Response({'error': 'Select at least one check type.'},
                            status=status.HTTP_400_BAD_REQUEST)
        if run_plagiarism and len(source_ids) < 2:
            return Response({'error': 'Minimum 2 sources required for plagiarism analysis.'},
                            status=status.HTTP_400_BAD_REQUEST)
        if not document_ids:
            return Response({'error': 'At least 1 document to check is required.'},
                            status=status.HTTP_400_BAD_REQUEST)

        submission = Submission.objects.create(
            workspace=ws, user=request.user,
            run_plagiarism=run_plagiarism, run_ai=run_ai,
        )
        submission.sources.set(ws.sources.filter(id__in=source_ids))
        submission.documents.set(ws.documents.filter(id__in=document_ids))
        # UC-4 Step 2: Check plan limitation
        allowed, plan_msg = submission.check_plan()
        if not allowed:
            submission.delete()
            return Response({'error': plan_msg}, status=status.HTTP_403_FORBIDDEN)

        # UC-4 Step 3: Check document types
        valid, type_msg = submission.check_doc_type()
        if not valid:
            submission.delete()
            return Response({'error': type_msg}, status=status.HTTP_400_BAD_REQUEST)

        # Update workspace
        ws.status = 'pending'
        ws.save(update_fields=['status'])
        submission.update_total_loads_today()

        # UC-4 Step 4: Send to AI Model (via message broker)
        submission.send_docs()

        return Response(
            SubmissionListSerializer(submission).data,
            status=status.HTTP_201_CREATED
        )


class SubmissionHistoryView(generics.ListAPIView):
    """
    GET /api/submissions/history/
    UC-10: View submission history — all user's submissions across workspaces.
    """
    serializer_class   = SubmissionHistorySerializer
    permission_classes = [IsAuthenticated, IsActiveUser]

    def get_queryset(self):
        return Submission.objects.filter(
            user=self.request.user
        ).select_related('workspace').prefetch_related(
            'document_results__matched_sources__source',
            'document_results__document',
        ).order_by('-created_at')


class SubmissionStatsView(APIView):
    """GET /api/submissions/stats/ — accurate monthly usage and dashboard stats."""
    permission_classes = [IsAuthenticated, IsActiveUser]

    def get(self, request):
        from django.db.models import Avg
        from django.utils import timezone
        from apps.results.models import DocumentResult

        now = timezone.now()
        user_subs = Submission.objects.filter(user=request.user)
        checks_used = (
            user_subs
            .filter(created_at__year=now.year, created_at__month=now.month, run_plagiarism=True)
            .exclude(status='failed')
            .count()
        )
        plan = request.user.plan
        plan_limit = plan.checks_per_month if plan else None
        checks_remaining = plan.get_availability(request.user, 'plagiarism') if plan else None
        avg_score = (
            DocumentResult.objects
            .filter(submission__user=request.user, submission__run_plagiarism=True)
            .aggregate(avg=Avg('plagiarism_score'))['avg']
        )
        return Response({
            'checks_used':      checks_used,
            'plan_limit':       plan_limit,
            'checks_remaining': checks_remaining,
            'completed_checks': user_subs.filter(status='completed').count(),
            'avg_score':        round(avg_score, 1) if avg_score is not None else None,
        })
