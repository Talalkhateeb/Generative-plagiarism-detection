from django.urls import path
from .views import SubmissionHistoryView, SubmissionStatsView

urlpatterns = [
    path('history/', SubmissionHistoryView.as_view(), name='submission-history'),
    path('stats/',   SubmissionStatsView.as_view(),   name='submission-stats'),
]
