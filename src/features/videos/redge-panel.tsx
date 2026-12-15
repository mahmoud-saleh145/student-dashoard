'use client';

import { useMutation } from '@tanstack/react-query';
import { useEffect } from 'react';

import { Button } from '@/components/ui/button';
import { Badge, type BadgeTone } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { redgeStatusLabels, useCourseRedgeStatuses } from '@/features/videos/course-redge-processing';
import { api } from '@/lib/api-client';
import type { VideoStatus } from '@/types/domain';

const TONES: Record<string, BadgeTone> = {
  QUEUED: 'warning',
  PROCESSING: 'info',
  READY: 'success',
  FAILED: 'danger',
};

/**
 * Redge (web) processing for ONE video, for administrators.
 *
 * Uses the same endpoint as the course-level list with a single id. The server
 * decides everything that matters: scope, duplicates, READY protection and
 * whether the fast remux applies.
 */
export function RedgePanel({
  courseId,
  videoId,
  videoStatus,
}: {
  courseId: string;
  videoId: string;
  videoStatus: VideoStatus | null;
}) {
  const toast = useToast();
  const statuses = useCourseRedgeStatuses(courseId, true);
  const { refetch } = statuses;
  // The list is cached per course; a file uploaded a moment ago is not in it.
  useEffect(() => {
    void refetch();
  }, [videoId, videoStatus, refetch]);

  const process = useMutation({
    mutationFn: (retryFailed: boolean) =>
      api.post<{ results: { videoId: string; status: string }[] }>(
        `videos/courses/${courseId}/redge/process`,
        retryFailed ? { videoIds: [videoId], retryFailed } : { videoIds: [videoId] },
      ),
    onSuccess: ({ results }) => {
      const result = results[0]?.status ?? 'SCHEDULING_UNAVAILABLE';
      if (result === 'MISSING_SOURCE' || result === 'SCHEDULING_UNAVAILABLE' || result === 'FAILED') {
        toast.push({ tone: 'error', title: `Not sent to Redge: ${redgeStatusLabels[result] ?? result}` });
      } else {
        toast.success(`Redge: ${redgeStatusLabels[result] ?? result}`, 'Only this video was selected.');
      }
    },
    onError: (error) => toast.error(error, 'This video could not be sent to Redge'),
    onSettled: () => void refetch(),
  });

  const status = statuses.data?.videos.find((video) => video.videoId === videoId)?.status;
  const canProcess = status === 'NOT_PROCESSED' || status === 'FAILED';

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border p-2" data-testid="redge-panel">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="neutral">Redge DRM</Badge>
        {status ? (
          <Badge tone={TONES[status] ?? 'neutral'}>{redgeStatusLabels[status] ?? status}</Badge>
        ) : null}
      </div>
      {statuses.isError ? (
        <p className="text-xs text-muted">Redge status is unavailable.</p>
      ) : statuses.data && !statuses.data.enabled ? (
        <p className="text-xs text-muted">Redge processing is switched off on this server.</p>
      ) : canProcess ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={process.isPending}
            onClick={() => process.mutate(status === 'FAILED')}
          >
            Process with Redge
          </Button>
          <p className="text-[11px] text-muted">
            Uses the file already in storage. The mobile version is not affected.
          </p>
        </div>
      ) : null}
    </div>
  );
}
