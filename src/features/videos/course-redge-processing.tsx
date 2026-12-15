'use client';

import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/overlay';
import { Card, CardBody } from '@/components/ui/primitives';
import { api } from '@/lib/api-client';
import type { SectionRow } from '@/types/domain';

const batchLimit = 10;
export const redgeStatusLabels: Record<string, string> = {
  NOT_PROCESSED: 'Not processed',
  QUEUED: 'Queued',
  PROCESSING: 'Processing',
  READY: 'Ready',
  FAILED: 'Failed',
  MISSING_SOURCE: 'Original unavailable',
  SCHEDULING_UNAVAILABLE: 'Queue unavailable',
};

type CourseRedgeVideo = { videoId: string; status: string; updatedAt?: string | null };

export function useCourseRedgeStatuses(courseId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['course-redge-processing', courseId],
    enabled,
    queryFn: () => api.get<{ enabled: boolean; videos: CourseRedgeVideo[] }>(
      'videos/courses/' + courseId + '/redge/status',
    ),
    refetchInterval: (query) => query.state.data?.videos.some(({ status }) =>
      status === 'QUEUED' || status === 'PROCESSING') ? 8000 : false,
  });
}

export function CourseRedgeProcessing({ courseId, sections, statuses }: {
  courseId: string;
  sections: SectionRow[];
  statuses: ReturnType<typeof useCourseRedgeStatuses>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [retryId, setRetryId] = useState<string | null>(null);
  const path = 'videos/courses/' + courseId + '/redge';
  const processVideos = useMutation({
    mutationFn: (body: { videoIds: string[]; retryFailed?: boolean }) =>
      api.post<{ results: CourseRedgeVideo[] }>(path + '/process', body),
    onSuccess: () => {
      setConfirming(false);
      setRetryId(null);
      setSelected([]);
      void statuses.refetch();
    },
  });
  const titles = new Map(sections.flatMap((section) => section.lessons ?? []).flatMap((lesson) =>
    lesson.video ? [[lesson.video.id, lesson.title] as const] : []));
  const videos = (statuses.data?.videos ?? []).filter((video) => titles.has(video.videoId));
  const selectable = videos.filter(({ status }) => status === 'NOT_PROCESSED').map(({ videoId }) => videoId);
  const selection = selected.filter((id) => selectable.includes(id));
  const confirmationIds = retryId
    ? videos.filter((video) => video.videoId === retryId && video.status === 'FAILED').map((video) => video.videoId)
    : selection;

  return (
    <Card>
      <CardBody>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Web video processing</h3>
          <Button size="sm" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
            {expanded ? 'Hide video statuses' : 'View video statuses'}
          </Button>
        </div>
        {expanded && (
          <div className="mt-3 space-y-3">
            {statuses.isLoading && <p role="status">Loading video statuses…</p>}
            {statuses.isError && <p role="alert">Web processing status is unavailable.</p>}
            {statuses.data && !statuses.data.enabled && <p>Web processing is disabled.</p>}
            {statuses.data?.enabled && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" disabled={!selectable.length || processVideos.isPending}
                    onClick={() => setSelected(selectable.slice(0, batchLimit))}>Select up to 10</Button>
                  <Button size="sm" disabled={!selection.length || processVideos.isPending}
                    onClick={() => { processVideos.reset(); setRetryId(null); setConfirming(true); }}>
                    Process for Web (Redge){selection.length > 0 ? ' (' + selection.length + ')' : ''}
                  </Button>
                </div>
                {videos.length === 0 && <p>No eligible videos are attached to this course.</p>}
                <ul className="space-y-2 text-sm">
                  {videos.map((video) => (
                    <li key={video.videoId}>
                      <label className="flex flex-wrap items-center gap-2">
                        <input type="checkbox" checked={selection.includes(video.videoId)}
                          disabled={!selectable.includes(video.videoId) || (selection.length >= batchLimit && !selection.includes(video.videoId))}
                          onChange={(event) => setSelected(event.currentTarget.checked ? [...selection, video.videoId] : selection.filter((id) => id !== video.videoId))} />
                        <span>{titles.get(video.videoId)}</span>
                        <span className="text-muted">{redgeStatusLabels[video.status] ?? video.status}</span>
                        {video.updatedAt && <time className="text-muted" dateTime={video.updatedAt}>{new Date(video.updatedAt).toLocaleString()}</time>}
                      </label>
                      {video.status === 'FAILED' && (
                        <Button size="sm" disabled={processVideos.isPending}
                          aria-label={`Retry processing ${titles.get(video.videoId)}`}
                          onClick={() => { processVideos.reset(); setRetryId(video.videoId); setConfirming(true); }}>
                          Retry
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {processVideos.data && (
              <ul role="status" className="text-sm text-muted">
                {processVideos.data.results.map((video) => (
                  <li key={video.videoId}>{titles.get(video.videoId)} — {redgeStatusLabels[video.status] ?? video.status}</li>
                ))}
              </ul>
            )}
            <ConfirmDialog open={confirming} title={retryId ? "Retry failed web processing" : "Process selected videos for web"}
              message={
                <>{confirmationIds.length} video{confirmationIds.length === 1 ? '' : 's'} will be sent for Redge processing.
                  {processVideos.isError && <p role="alert">The request could not be completed. Check the current status before retrying.</p>}
                </>
              }
              confirmLabel={retryId ? "Retry video" : "Process videos"} busy={processVideos.isPending} confirmDisabled={!confirmationIds.length}
              onCancel={() => setConfirming(false)}
              onConfirm={() => processVideos.mutate(retryId ? { videoIds: confirmationIds, retryFailed: true } : { videoIds: confirmationIds })} />
          </div>
        )}
      </CardBody>
    </Card>
  );
}
