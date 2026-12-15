import { expect, resetStub, test } from './fixtures';

for (const role of ['admin', 'master'] as const) {
  test(`course Redge selection and confirmation for ${role}`, async ({ page, signIn }) => {
    await resetStub(page);
    await signIn(role);
    let queued = false;
    let submissions = 0;
    await page.route('**/api/proxy/videos/courses/course-1/redge/**', async (route) => {
      if (route.request().method() === 'POST') {
        expect(route.request().postDataJSON()).toEqual({ videoIds: ['vid-1'] });
        submissions += 1;
        queued = true;
        return route.fulfill({ json: { success: true, data: { results: [{ videoId: 'vid-1', status: 'QUEUED' }] } } });
      }
      return route.fulfill({ json: { success: true, data: { enabled: true, videos: [
        { videoId: 'vid-1', status: queued ? 'QUEUED' : 'NOT_PROCESSED' },
        { videoId: 'other-course-video', status: 'NOT_PROCESSED' },
      ] } } });
    });
    await page.goto('/courses/course-1?tab=content');
    await page.getByRole('button', { name: 'View video statuses' }).click();
    const selection = page.getByRole('checkbox', { name: /Skeletal system/ });
    await expect(selection).toBeEnabled();
    await selection.check();
    await page.getByRole('button', { name: 'Process for Web (Redge) (1)' }).click();
    expect(submissions).toBe(0);
    await page.getByRole('button', { name: 'Process videos', exact: true }).click();
    await expect(selection).toBeDisabled();
    expect(submissions).toBe(1);
  });
}

test('teachers do not see course Redge controls', async ({ page, signIn }) => {
  await resetStub(page);
  await signIn('teacher');
  await page.goto('/courses/course-1?tab=content');
  await expect(page.getByTestId('video-pipeline-badges').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'View video statuses' })).toHaveCount(0);
});
test('an admin confirms a failed lecture retry and sees a missing-source result', async ({ page, signIn }) => {
  await resetStub(page);
  await signIn('admin');
  let submissions = 0;
  await page.route('**/api/proxy/videos/courses/course-1/redge/**', async (route) => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({ videoIds: ['vid-1'], retryFailed: true });
      submissions += 1;
      return route.fulfill({ json: { success: true, data: { results: [{ videoId: 'vid-1', status: 'MISSING_SOURCE' }] } } });
    }
    return route.fulfill({ json: { success: true, data: { enabled: true, videos: [{ videoId: 'vid-1', status: 'FAILED' }] } } });
  });
  await page.goto('/courses/course-1?tab=content');
  await page.getByRole('button', { name: 'View video statuses' }).click();
  await expect(page.getByRole('checkbox', { name: /Skeletal system/ })).toBeDisabled();
  await page.getByRole('button', { name: 'Retry processing Skeletal system' }).click();
  expect(submissions).toBe(0);
  await page.getByRole('button', { name: 'Retry video', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Original unavailable' })).toBeVisible();
  expect(submissions).toBe(1);
});

test('select up to ten eligible lectures and exclude unknown and READY assets', async ({ page, signIn }) => {
  await resetStub(page);
  await signIn('admin');
  const ids = Array.from({ length: 12 }, (_, index) => 'batch-video-' + index);
  await page.route('**/api/proxy/admin/courses/course-1/sections', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const first = body.data.find((section: { lessons?: unknown[] }) => section.lessons?.length);
    const template = first.lessons[0];
    first.lessons = ids.map((id, index) => ({
      ...template, id: 'batch-lesson-' + index, title: 'Batch lecture ' + index, sortOrder: index,
      video: { ...template.video, id, status: 'READY' },
    }));
    return route.fulfill({ response, json: body });
  });
  let submitted: string[] = [];
  await page.route('**/api/proxy/videos/courses/course-1/redge/**', async (route) => {
    if (route.request().method() === 'POST') {
      submitted = route.request().postDataJSON().videoIds;
      return route.fulfill({ json: { success: true, data: { results: submitted.map((videoId) => ({ videoId, status: 'QUEUED' })) } } });
    }
    return route.fulfill({ json: { success: true, data: { enabled: true, videos: [
      ...ids.map((videoId, index) => ({ videoId, status: index === 0 ? 'READY' : 'NOT_PROCESSED' })),
      { videoId: 'not-in-course', status: 'NOT_PROCESSED' },
    ] } } });
  });
  await page.goto('/courses/course-1?tab=content');
  await page.getByRole('button', { name: 'View video statuses' }).click();
  await page.getByRole('button', { name: 'Select up to 10' }).click();
  await expect(page.getByRole('checkbox', { name: /Batch lecture 0 Ready/ })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: /Batch lecture 11/ })).toBeDisabled();
  await page.getByRole('button', { name: 'Process for Web (Redge) (10)' }).click();
  await page.getByRole('button', { name: 'Process videos', exact: true }).click();
  await expect.poll(() => submitted).toEqual(ids.slice(1, 11));
});

test('a recovered video shows Redge Ready alongside its Gumlet failure', async ({ page, signIn }) => {
  await resetStub(page);
  await signIn('admin');
  await page.request.get('http://127.0.0.1:' + (process.env.STUB_API_PORT ?? 4599) +
    '/__test__/lesson-video?lesson=les-1&status=FAILED&mobile=READY');
  await page.route('**/api/proxy/videos/courses/course-1/redge/status', (route) =>
    route.fulfill({ json: { success: true, data: { enabled: true, videos: [{ videoId: 'vid-1', status: 'READY' }] } } }),
  );
  await page.goto('/courses/course-1?tab=content');
  const badges = page.getByTestId('video-pipeline-badges').first();
  await expect(badges.getByTestId('video-web-status')).toHaveText('Gumlet: Failed');
  await expect(badges.getByTestId('video-redge-status')).toHaveText('Redge: Ready');
  await expect(badges.getByTestId('video-mobile-status')).toHaveText('Mobile: Ready');
});

for (const [status, body] of [
  ['READY', null],
  ['PROCESSING', null],
  ['FAILED', { videoIds: ['vid-1'], retryFailed: true }],
] as const) {
  test(`lecture panel offers Redge only when useful: ${status}`, async ({ page, signIn }) => {
    await resetStub(page);
    await signIn('admin');
    const submitted: unknown[] = [];
    await page.route('**/api/proxy/videos/courses/course-1/redge/**', async (route) => {
      if (route.request().method() === 'POST') {
        submitted.push(route.request().postDataJSON());
        return route.fulfill({ json: { success: true, data: { results: [{ videoId: 'vid-1', status: 'QUEUED' }] } } });
      }
      return route.fulfill({ json: { success: true, data: { enabled: true, videos: [{ videoId: 'vid-1', status }] } } });
    });
    await page.goto('/courses/course-1?tab=content');
    await page.getByRole('listitem').filter({ hasText: 'Skeletal system' }).first()
      .getByRole('button', { name: /video/i }).click();
    const panel = page.getByRole('dialog').getByTestId('redge-panel');
    await expect(panel).toContainText({ READY: 'Ready', PROCESSING: 'Processing', FAILED: 'Failed' }[status]);
    const button = panel.getByRole('button', { name: 'Process with Redge' });
    await expect(button).toHaveCount(body ? 1 : 0);
    if (body) {
      await button.click();
      await expect.poll(() => submitted).toEqual([body]);
    }
  });
}

test('teachers do not see the lecture Redge action', async ({ page, signIn }) => {
  await resetStub(page);
  await signIn('teacher');
  await page.goto('/courses/course-1?tab=content');
  await page.getByRole('listitem').filter({ hasText: 'Skeletal system' }).first()
    .getByRole('button', { name: /video/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByTestId('redge-panel')).toHaveCount(0);
});
