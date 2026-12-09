/**
 * A stand-in for the NestJS API, used only by the end-to-end tests.
 *
 * It is not a mock of the dashboard's own code — the dashboard runs exactly as
 * it does in production, cookies, proxy and all. This only replaces the
 * *upstream*, so the suite can assert on behaviour that is hard to reproduce
 * against a live backend: a student trying to sign in to a staff dashboard, an
 * access token expiring mid-session, a role receiving a 403.
 *
 * It implements the endpoints those journeys touch and nothing else. Anything
 * unimplemented answers 404 in the backend's own error shape, so a test that
 * accidentally depends on an unstubbed route fails loudly rather than silently
 * passing on an empty response.
 */

import { createServer } from 'node:http';

import {
  handleStudentPasswordControl,
  handleStudentPasswordRoutes,
} from './student-password.mjs';

const PORT = Number(process.env.STUB_API_PORT ?? 4599);

// --- fixtures ---------------------------------------------------------------

/** A staff number whose account is inside its sign-in lockout. */
const LOCKED_PHONE = '01000000006';

const USERS = {
  '01000000001': {
    id: 'user-master',
    fullName: 'Master Owner',
    phone: '01000000001',
    role: 'MASTER',
    status: 'ACTIVE',
    password: 'master-pass',
  },
  '01000000002': {
    id: 'user-admin',
    fullName: 'Amira Admin',
    phone: '01000000002',
    role: 'ADMIN',
    status: 'ACTIVE',
    password: 'admin-pass',
  },
  '01000000003': {
    id: 'user-teacher',
    fullName: 'Tarek Teacher',
    phone: '01000000003',
    role: 'TEACHER',
    status: 'ACTIVE',
    password: 'teacher-pass',
  },
  '01000000004': {
    id: 'user-student',
    fullName: 'Sara Student',
    phone: '01000000004',
    role: 'STUDENT',
    status: 'ACTIVE',
    password: 'student-pass',
  },
  '01000000005': {
    id: 'user-disabled',
    fullName: 'Dalia Disabled',
    phone: '01000000005',
    role: 'ADMIN',
    status: 'SUSPENDED',
    password: 'disabled-pass',
  },
};

/** Tokens are `stub.<userId>` — readable, and impossible to confuse with real ones. */
const tokenFor = (userId) => `stub.${userId}`;
const userIdFromToken = (token) => (token?.startsWith('stub.') ? token.slice(5) : null);

const byId = (id) => Object.values(USERS).find((user) => user.id === id) ?? null;

/**
 * Test control state.
 *
 * The suite pokes these through `/__test__/*` to force conditions the real API
 * would take days to produce naturally.
 */
/**
 * What the last write carried.
 *
 * Recorded so a test can assert on the *request* rather than on a rendered
 * string — "the dashboard sent coursePartId" is the claim that matters, and
 * reading it back off the screen would not prove it.
 */
const lastRequest = { generateCodes: null, libraryPart: null, materialPatch: null, resetBinding: null };

const control = {
  /** Makes the storage PUT fail, for the upload-failure path. */
  failUpload: false,
  /**
   * Makes the storage PUT store the bytes and THEN answer 500.
   *
   * This is the shape of the production failure: Cloudflare R2 committed a
   * 522 MB lecture and answered the same request with `InternalError` (HTTP
   * 500), which Cloudflare's own documentation calls out as transient — "retry
   * the request". The browser was told the upload failed while the file sat in
   * the bucket, and the row was left saying nothing had arrived.
   *
   * The order (store, then fail) is the whole point: it is what makes "the
   * file is there but the browser was told it failed" reproducible.
   */
  failUploadAfterCommit: false,
  /**
   * Object key -> the number of bytes stored for it.
   *
   * The stand-in for the bucket, so `complete` can do what the real API does:
   * look the object up before it queues anything.
   */
  storedObjects: new Map(),
  /**
   * attachmentId -> row. Course material, keyed by scope so the two lists the
   * dashboard shows — a lecture's own documents and a section's — are genuinely
   * separate here rather than one list filtered twice.
   */
  attachments: new Map(),
  nextAttachmentId: 1,
  /** Library material status, mutated by PATCH so publishing is a real round trip. */
  materialStatus: 'PUBLISHED',
  /**
   * The material's cover key, mutated by PATCH, so the cover is a real round
   * trip too: upload, register, re-read, render. `null` is "no cover".
   */
  materialCoverKey: null,
  /** What `GET /admin/users` was last asked for (the search box's commit). */
  lastUsersQuery: null,
  // Arms the next transcode to fail, so the FAILED + retry path is testable.
  failProcessing: false,
  /**
   * THE TWO PIPELINES ARE MODELLED SEPARATELY, as they are in the real API.
   *
   * `failProcessing` / `gumletRejects` fail the Gumlet (web) side only;
   * `mobileFails` fails the mobile encode only; `mobileWorkerOffline` leaves
   * the mobile job queued with no encoder checked in. Each video's mobile
   * state advances on its own clock and is never touched by a Gumlet retry,
   * and vice versa - which is exactly the property the dashboard tests assert.
   */
  gumletRejects: false,
  mobileFails: false,
  mobileWorkerOffline: false,
  /** Extra polls the next mobile encode spends in PROCESSING (it outlasts Gumlet). */
  mobileSlowPolls: 0,
  /** How many of the next `complete` calls answer 503 (the API is unreachable). */
  completeUnreachable: 0,
  /** Calls per endpoint, so a test can prove a retry hit ONE pipeline. */
  pipelineCalls: { complete: 0, gumletRetry: 0, mobileRetry: 0 },
  /**
   * videoId -> { status, polls, willFail }.
   *
   * Transcoding is a real background job with no push channel, so the
   * dashboard polls. The stub advances one step per poll — QUEUED →
   * PROCESSING → READY — which exercises the polling rather than answering
   * READY immediately and letting a broken poller pass.
   */
  videos: new Map(),
  /** When true, the next request with a valid token answers 401 once. */
  expireAccessTokenOnce: false,
  /**
   * When true, EVERY authenticated request answers 401 — a session the backend
   * has revoked, rather than an access token that merely lapsed. This is the
   * case a refresh cannot rescue.
   */
  sessionRevoked: false,
  /** When true, `/auth/refresh` refuses. Pairs with `sessionRevoked`. */
  rejectRefresh: false,
  /**
   * When true, `/auth/refresh` answers 503 instead of 401.
   *
   * The distinction that caused the repeated "Session Expired" reports: a
   * refresh that fails because the API is briefly unreachable says nothing at
   * all about whether the token is valid. The old code answered 401 either way,
   * and 401 ends the session client-side.
   */
  refreshUnavailable: false,
  /**
   * Models an access token that has simply lapsed: every authenticated call
   * answers 401 until a refresh succeeds, at which point it clears itself.
   *
   * The one-shot `expireAccessTokenOnce` cannot express this — whichever
   * request happened to arrive first consumed it, which in practice was the
   * layout's `/auth/me` rather than the data call under test.
   */
  accessTokenStale: false,
  /**
   * When true, authenticated requests answer 403 ACCOUNT_DISABLED — a session
   * that is valid but belongs to an account that has been turned off. It is a
   * 403 that must still end the session, unlike an ordinary permission
   * refusal, and the two are deliberately tested against each other.
   */
  accountDisabled: false,
  /** Endpoints that should answer 403 regardless of the caller. */
  forbid: new Set(),
  /** Every path the dashboard has asked for, in order. */
  requests: [],
  /** lessonId -> status overrides and soft deletes, so lifecycle is observable. */
  lessonStatus: new Map(),
  /** lessonId -> title after a rename, so it survives a refetch. */
  lessonTitles: new Map(),
  deletedLessons: new Set(),
  /** enrollmentId -> state after a removal (POST /admin/enrollments/:id/revoke). */
  enrollmentState: new Map(),
  /** Videos deleted through DELETE /videos/:id. */
  deletedVideos: new Set(),
  /**
   * lessonId -> { status, mobileStatus } for the curriculum list, set through
   * /__test__/lesson-video. `mobileStatus: undefined` omits the field, the way
   * an API from before the mobile pipeline answers.
   */
  lessonVideoState: new Map(),
  /** `?lessonId=` sent with each DELETE /videos/:id, in order (null when absent). */
  videoDeleteLessonIds: [],
  /** courseId -> status after a lifecycle call. */
  courseStatus: new Map(),
  deletedCourses: new Set(),
  deletedUsers: new Set(),
  deviceRequests: [
    {
      id: 'dcr-1',
      status: 'PENDING',
      reason: 'New phone',
      requestedDeviceName: 'Pixel 9',
      createdAt: '2026-02-01T09:00:00.000Z',
      user: { id: 'user-student', fullName: 'Sara Student', phone: '01000000003' },
      requestedDevice: { platform: 'android', model: 'Pixel 9', appVersion: '1.0.0' },
    },
  ],
};

const STUDENT_PROFILE = {
  email: null,
  gender: 'FEMALE',
  status: 'ACTIVE',
  university: { id: 'uni-1', name: 'Cairo University', nameAr: 'جامعة القاهرة' },
  faculty: { id: 'fac-1', name: 'Medicine', nameAr: 'الطب' },
  department: null,
  academicYear: { id: 'yr-1', name: 'First Year', nameAr: 'الفرقة الأولى', order: 1 },
};

/** Course-1's students, in the shape `GET /admin/enrollments` returns. */
const ENROLLMENTS = [
  {
    id: 'enr-1',
    state: 'ACTIVE',
    method: 'CODE',
    user: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004', ...STUDENT_PROFILE },
    course: { id: 'course-1', title: 'Anatomy I' },
    coversAllSections: true,
    sectionIds: null,
    accessStartsAt: '2026-09-01T10:00:00.000Z',
    accessEndsAt: null,
    completedLessons: 3,
    lastAccessedAt: '2026-10-01T10:00:00.000Z',
    createdAt: '2026-09-01T10:00:00.000Z',
    payments: [],
    redemption: {
      codeId: 'code-1',
      code: 'ANAT-1234-ABCD',
      targetType: 'COURSE',
      amount: 300,
      currency: 'EGP',
      redeemedAt: '2026-09-01T10:00:00.000Z',
    },
  },
  {
    id: 'enr-2',
    state: 'ACTIVE',
    method: 'PAYMENT',
    user: { id: 'user-omar', fullName: 'Omar Hassan', phone: '01000000009', ...STUDENT_PROFILE, gender: 'MALE' },
    course: { id: 'course-1', title: 'Anatomy I' },
    coversAllSections: true,
    sectionIds: null,
    accessStartsAt: '2026-09-02T10:00:00.000Z',
    accessEndsAt: null,
    completedLessons: 0,
    lastAccessedAt: null,
    createdAt: '2026-09-02T10:00:00.000Z',
    // Filled from PAYMENTS on every read, so refunds show up in the list.
    paymentIds: ['pay-manual'],
    redemption: null,
  },
  {
    id: 'enr-3',
    state: 'ACTIVE',
    method: 'PAYMENT',
    user: { id: 'user-laila', fullName: 'Laila Online', phone: '01000000010', ...STUDENT_PROFILE },
    course: { id: 'course-1', title: 'Anatomy I' },
    coversAllSections: true,
    sectionIds: null,
    accessStartsAt: '2026-09-03T10:00:00.000Z',
    accessEndsAt: null,
    completedLessons: 0,
    lastAccessedAt: null,
    createdAt: '2026-09-03T10:00:00.000Z',
    paymentIds: ['pay-paymob'],
    redemption: null,
  },
];

/**
 * Payments that can be refunded, in piastres. A manual (offline) one and a
 * Paymob one, because the API treats them differently: a manual refund is
 * recorded when the admin attests it; a provider refund is a pending request
 * until it is completed or failed.
 */
const PAYMENT_SEED = {
  'pay-manual': { enrollmentId: 'enr-2', provider: 'MANUAL', amount: 30000 },
  'pay-paymob': { enrollmentId: 'enr-3', provider: 'PAYMOB', amount: 45000 },
};

function freshPayments() {
  return new Map(
    Object.entries(PAYMENT_SEED).map(([id, p]) => [
      id,
      { id, ...p, currency: 'EGP', paidAt: '2026-09-02T10:00:00.000Z', refunded: 0, refunds: [] },
    ]),
  );
}

const egp = (piastres) => Math.round(piastres) / 100;
const piastresText = (p) => `${Math.floor(p / 100)}.${String(p % 100).padStart(2, '0')}`;

// Set here rather than in `control` because the seed is declared after it.
control.payments = freshPayments();
/** idempotencyKey -> { fingerprint, body }, as the API's idempotency_records. */
control.refundKeys = new Map();

/** How the API records an admin-confirmed completion for this payment. */
function completionMethodFor(payment) {
  return payment.provider === 'MANUAL' ? 'ADMIN_CONFIRMED_MANUAL' : 'ADMIN_CONFIRMED_EXTERNAL';
}

function refundStateOf(payment) {
  const pending = payment.refunds
    .filter((r) => r.status === 'PENDING')
    .reduce((sum, r) => sum + r.amount, 0);
  const status = paymentStatus(payment);
  return {
    refundStatus:
      pending > 0
        ? 'PENDING'
        : status === 'REFUNDED'
          ? 'REFUNDED'
          : status === 'PARTIALLY_REFUNDED'
            ? 'PARTIALLY_REFUNDED'
            : 'NONE',
    pendingRefundAmount: egp(pending),
  };
}

function paymentStatus(payment) {
  if (payment.refunded === 0) return 'PAID';
  return payment.refunded === payment.amount ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
}

function refundSummary(payment) {
  const enrollment = ENROLLMENTS.find((e) => e.id === payment.enrollmentId);
  const pending = payment.refunds
    .filter((r) => r.status === 'PENDING')
    .reduce((sum, r) => sum + r.amount, 0);
  const refundable = Math.max(0, payment.amount - payment.refunded - pending);
  const status = paymentStatus(payment);
  return {
    payment: {
      id: payment.id,
      status,
      provider: payment.provider,
      providerRefundIntegrated: false,
      amount: egp(payment.amount),
      currency: payment.currency,
      paidAt: payment.paidAt,
      refundedAmount: egp(payment.refunded),
      pendingRefundAmount: egp(pending),
      refundableAmount: egp(refundable),
      refundableAmountText: piastresText(refundable),
      eligible: status !== 'REFUNDED' && refundable > 0,
    },
    student: { id: enrollment.user.id, fullName: enrollment.user.fullName, phone: enrollment.user.phone },
    course: enrollment.course,
    enrollment: { id: enrollment.id, state: control.enrollmentState.get(enrollment.id) ?? enrollment.state },
    refunds: payment.refunds.map((r) => ({ ...r, amount: egp(r.amount) })),
  };
}

/** Viewers of a lecture, in the shape the viewers report returns per row. */
const LESSON_VIEWERS = Array.from({ length: 23 }, (_, index) => ({
  student: {
    id: `viewer-${index + 1}`,
    fullName: index === 0 ? 'Sara Student' : `Viewer ${String(index + 1).padStart(2, '0')}`,
    phone: `0100000${String(1000 + index)}`,
    university: { name: 'Cairo University', nameAr: 'جامعة القاهرة' },
    faculty: { name: 'Medicine', nameAr: 'الطب' },
    academicYear: { name: 'First Year', nameAr: 'الفرقة الأولى', order: 1 },
  },
  firstWatchedAt: '2026-09-05T10:00:00.000Z',
  lastWatchedAt: '2026-09-06T10:00:00.000Z',
  positionSeconds: 600,
  watchedSeconds: 600,
  durationSeconds: 1830,
  percent: index % 3 === 0 ? 100 : 40,
  completed: index % 3 === 0,
  completedAt: index % 3 === 0 ? '2026-09-06T10:00:00.000Z' : null,
}));

const CODES = [
  {
    id: 'code-1',
    serial: 1,
    code: 'ABCD-EFGH-JKMN',
    status: 'ACTIVE',
    targetType: 'COURSE',
    targetName: 'Anatomy 101',
    course: { id: 'course-1', title: 'Anatomy 101' },
    section: null,
    teacher: null,
    batchId: 'batch-1',
    batchName: 'Term 1 cards',
    // The card's issued price. Deliberately below the course's catalogue
    // price (250, in COURSES): a screen that showed the catalogue price as
    // the card's would fail the tests.
    amount: 200,
    currency: 'EGP',
    maxRedemptions: 1,
    redemptionCount: 0,
    reservedForUserId: null,
    expiresAt: null,
    issuedBy: { id: 'user-admin', fullName: 'Amira Admin' },
    note: null,
    createdAt: '2026-01-05T10:00:00.000Z',
  },
  {
    id: 'code-2',
    serial: 2,
    code: 'FREE-CARD-2222',
    status: 'EXHAUSTED',
    targetType: 'COURSE',
    targetName: 'Anatomy 101',
    course: { id: 'course-1', title: 'Anatomy 101' },
    section: null,
    teacher: null,
    batchId: 'batch-2',
    batchName: 'Scholarship cards',
    amount: 0,
    currency: 'EGP',
    maxRedemptions: 1,
    redemptionCount: 1,
    reservedForUserId: null,
    expiresAt: null,
    issuedBy: { id: 'user-admin', fullName: 'Amira Admin' },
    note: null,
    createdAt: '2026-01-04T10:00:00.000Z',
  },
  {
    // Issued without a price. Shown as "Not recorded" — never filled in from
    // the course's catalogue price.
    id: 'code-3',
    serial: 3,
    code: 'OLDC-CARD-3333',
    status: 'EXHAUSTED',
    targetType: 'COURSE',
    targetName: 'Anatomy 101',
    course: { id: 'course-1', title: 'Anatomy 101' },
    section: null,
    teacher: null,
    batchId: 'batch-3',
    batchName: null,
    amount: null,
    currency: 'EGP',
    maxRedemptions: 1,
    redemptionCount: 1,
    reservedForUserId: null,
    expiresAt: null,
    issuedBy: { id: 'user-admin', fullName: 'Amira Admin' },
    note: null,
    createdAt: '2026-01-03T10:00:00.000Z',
  },
];

const COURSES = [
  {
    id: 'course-1',
    title: 'Anatomy 101',
    slug: 'anatomy-101',
    status: 'PUBLISHED',
    isFree: false,
    price: { amount: 250, currency: 'EGP' },
    thumbnailKey: null,
    teachers: [{ id: 'user-teacher', fullName: 'Tarek Teacher', isLead: true }],
    counts: { enrollments: 12, sections: 3, lessons: 24 },
    studentCount: 12,
    university: { id: 'uni-1', name: 'Cairo University', nameAr: 'جامعة القاهرة' },
    faculty: { id: 'fac-1', name: 'Medicine', nameAr: 'الطب' },
    // `detailForStaff` flattens the CourseDepartment join rows into this.
    // It was absent here, and the detail page reads `.length` on it — so the
    // whole page threw and not one tab rendered. Exactly the shape of the
    // `counts.sections` crash this stub was last corrected for: a response
    // field the page depends on that the double did not have.
    departments: [
      { id: 'dep-1', name: 'Human Anatomy', facultyId: 'fac-1' },
      { id: 'dep-2', name: 'Histology', facultyId: 'fac-1' },
    ],
    academicYear: { id: 'year-1', name: 'First year', nameAr: 'الفرقة الأولى', order: 1 },
    subject: null,
    publishedAt: '2026-01-01T00:00:00.000Z',
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
];

const DASHBOARD_STATS = {
  period: { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' },
  users: { students: 128, blockedStudents: 3, activeStudents: 125, teachers: 7, admins: 2 },
  courses: {
    total: 9,
    published: 5,
    draft: 2,
    hidden: 1,
    suspended: 0,
    archived: 1,
    byStatus: { PUBLISHED: 5, DRAFT: 2, HIDDEN: 1, ARCHIVED: 1 },
  },
  codes: {
    total: 400,
    active: 250,
    used: 120,
    expired: 20,
    cancelled: 10,
    byStatus: { ACTIVE: 250, EXHAUSTED: 120, EXPIRED: 20, REVOKED: 10 },
  },
  // Every revenue figure below is a different number, so a tile that read one
  // field under another's label fails a test instead of passing by accident.
  // The totals are the sums the backend computes:
  //   all time:  18,000 codes + 5,000 top-ups + 29,500 online = 52,500
  //   period:     4,200 codes + 1,000 top-ups +  7,200 online = 12,400
  purchases: {
    paidPayments: 120,
    transactionsAllTime: 120,
    transactionsInPeriod: 30,
    enrollmentsInPeriod: 45,
    activeEnrollments: 300,
    paidCodeSalesAllTime: 36,
    paidCodeSalesInPeriod: 7,
  },
  activations: {
    freeAllTime: 12,
    freeInPeriod: 3,
    unrecordedAllTime: 30,
    unrecordedInPeriod: 2,
  },
  revenue: {
    currency: 'EGP',
    totalAllTime: 52500,
    totalInPeriod: 12400,
    profitAllTime: 52500,
    profitInPeriod: 12400,
    codeSalesAllTime: 18000,
    codeSalesInPeriod: 4200,
    walletTopUpsAllTime: 5000,
    walletTopUpsInPeriod: 1000,
    walletTopUpCountAllTime: 10,
    walletTopUpCountInPeriod: 2,
    onlinePaymentsAllTime: 29500,
    onlinePaymentsInPeriod: 7200,
    grossAllTime: 30000,
    refundedAllTime: 500,
    netAllTime: 29500,
    grossInPeriod: 7500,
    refundedInPeriod: 300,
    netInPeriod: 7200,
    platformInPeriod: 5000,
    teachersInPeriod: 2500,
  },
  queues: { supportOpen: 4, pendingDeviceRequests: 1 },
};

const batchRow = (id, name, amount) => ({
  id,
  name,
  targetType: 'COURSE',
  targetName: 'Anatomy 101',
  courseId: 'course-1',
  sectionId: null,
  teacherId: null,
  quantity: 1,
  cardCount: 1,
  prefix: null,
  amount,
  currency: 'EGP',
  expiresAt: null,
  note: null,
  createdBy: { id: 'user-admin', fullName: 'Amira Admin' },
  createdAt: '2026-01-05T10:00:00.000Z',
});

const CODE_BATCHES = [
  batchRow('batch-1', 'Term 1 cards', 200),
  batchRow('batch-2', 'Scholarship cards', 0),
  batchRow('batch-3', null, null),
];

const REVENUE_SERIES = [
  { day: '2026-01-10', gross: 0, net: 0, transactions: 0, codeSales: 600, codeSaleCount: 1, walletTopUps: 0, walletTopUpCount: 0, total: 600 },
  { day: '2026-01-12', gross: 500, net: 500, transactions: 1, codeSales: 300, codeSaleCount: 1, walletTopUps: 450, walletTopUpCount: 1, total: 1250 },
];

const SETTINGS = {
  'student.deviceLimit': 1,
  'student.allowAcademicYearChange': false,
  'teacher.canDeleteLectures': false,
  'teacher.canDeleteVideos': false,
  'teacher.canEditVideoUrls': false,
  'teacher.canEditCoursePrices': false,
  'contact.phone': '',
  'contact.whatsapp': '',
  'contact.facebook': '',
  'contact.email': '',
};

// --- helpers ----------------------------------------------------------------

// --- Phase 1-4 fixtures: wallet, parts, library, announcements --------------
//
// The recharge figures are deliberately three *different* numbers. A stub that
// used one value for face value, paid and credit would let a bug that confuses
// them pass every test.

const WALLETS = [
  {
    id: 'wal-1',
    student: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004' },
    balance: 150,
    currency: 'EGP',
    totalRecharged: 400,
    totalSpent: 250,
    transactionCount: 4,
    updatedAt: '2026-09-18T10:00:00.000Z',
  },
];

const WALLET_TX = [
  {
    id: 'wtx-1',
    type: 'CREDIT_RECHARGE',
    direction: 'CREDIT',
    source: 'PAYMENT_CODE',
    amount: 200,
    currency: 'EGP',
    balanceBefore: 0,
    balanceAfter: 200,
    referenceType: 'ACCESS_CODE',
    referenceId: 'code-1',
    note: null,
    createdAt: '2026-09-17T09:00:00.000Z',
    student: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004' },
    performedBy: null,
  },
  {
    id: 'wtx-2',
    type: 'PURCHASE',
    direction: 'DEBIT',
    source: 'LIBRARY_PART',
    amount: 50,
    currency: 'EGP',
    balanceBefore: 200,
    balanceAfter: 150,
    referenceType: 'LIBRARY_PURCHASE',
    referenceId: 'lp-1',
    note: null,
    createdAt: '2026-09-18T09:00:00.000Z',
    student: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004' },
    performedBy: null,
  },
];

const RECHARGE_CODES = [
  {
    id: 'rc-1',
    code: 'RCHG-AAAA-1111',
    status: 'ACTIVE',
    faceValue: 200,
    discountType: 'PERCENTAGE',
    discountPercent: 10,
    discountAmount: 20,
    actualPaidAmount: 180,
    creditAmount: 200,
    currency: 'EGP',
    batch: { id: 'rb-1', name: 'Kiosk batch' },
    issuedBy: { id: 'user-admin', fullName: 'Amira Admin' },
    redeemedAt: null,
    redeemedBy: null,
    revenueRecognizedAt: null,
    expiresAt: null,
    note: null,
    createdAt: '2026-09-15T08:00:00.000Z',
  },
  {
    id: 'rc-2',
    code: 'RCHG-BBBB-2222',
    status: 'EXHAUSTED',
    faceValue: 100,
    discountType: 'NONE',
    discountPercent: null,
    discountAmount: 0,
    actualPaidAmount: 100,
    creditAmount: 100,
    currency: 'EGP',
    batch: { id: 'rb-1', name: 'Kiosk batch' },
    issuedBy: { id: 'user-admin', fullName: 'Amira Admin' },
    redeemedAt: '2026-09-17T09:00:00.000Z',
    redeemedBy: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004' },
    revenueRecognizedAt: '2026-09-17T09:00:00.000Z',
    expiresAt: null,
    note: null,
    createdAt: '2026-09-15T08:00:00.000Z',
  },
];

const RECHARGE_REVENUE = {
  items: [
    {
      id: 'rev-1',
      code: 'RCHG-BBBB-2222',
      batchId: 'rb-1',
      batchName: 'Kiosk batch',
      student: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004' },
      faceValue: 100,
      discountType: 'NONE',
      discountPercent: null,
      discountAmount: 0,
      actualPaidAmount: 100,
      creditAmount: 100,
      currency: 'EGP',
      recognizedAt: '2026-09-17T09:00:00.000Z',
    },
  ],
  totals: {
    faceValue: 300,
    discountGiven: 20,
    revenue: 280,
    creditsIssued: 300,
    count: 2,
  },
};

const COURSE_PARTS = {
  courseId: 'course-1',
  coursePrice: 500,
  allocationError: null,
  parts: [
    {
      id: 'part-1',
      title: 'Part 1 - Before mid',
      titleAr: null,
      description: null,
      sortOrder: 1,
      status: 'PUBLISHED',
      isActive: true,
      pricingModel: 'PERCENTAGE',
      pricePercent: 60,
      priceAmount: null,
      effectivePrice: 300,
      currency: 'EGP',
      sections: [{ id: 'sec-1', title: 'Week 1', sortOrder: 1, status: 'PUBLISHED' }],
      sectionCount: 1,
      entitlementCount: 3,
      purchaseCount: 3,
      createdAt: '2026-09-10T08:00:00.000Z',
    },
    {
      id: 'part-2',
      title: 'Part 2 - After mid',
      titleAr: null,
      description: null,
      sortOrder: 2,
      status: 'PUBLISHED',
      isActive: true,
      pricingModel: 'PERCENTAGE',
      pricePercent: 40,
      priceAmount: null,
      effectivePrice: 200,
      currency: 'EGP',
      sections: [],
      sectionCount: 0,
      entitlementCount: 0,
      purchaseCount: 0,
      createdAt: '2026-09-10T08:00:00.000Z',
    },
  ],
};

const PART_PURCHASES = {
  items: [
    {
      id: 'pp-1',
      student: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004' },
      courseId: 'course-1',
      courseTitle: 'Circuit Analysis II',
      partId: 'part-1',
      partTitle: 'Part 1 - Before mid',
      priceAtPurchase: 300,
      pricingModel: 'PERCENTAGE',
      pricePercent: 60,
      coursePriceAtPurchase: 500,
      teacher: { id: 'user-teacher', fullName: 'Tarek Teacher' },
      teacherAmount: 180,
      platformAmount: 120,
      currency: 'EGP',
      sectionsUnlocked: 1,
      purchasedAt: '2026-09-16T12:00:00.000Z',
    },
  ],
  totals: { valueAtAcquisition: 300, teacherShare: 180, platformShare: 120, count: 1 },
};

const LIBRARY_MATERIALS = [
  {
    id: 'mat-1',
    title: 'Physics Revision Papers',
    titleAr: null,
    status: 'PUBLISHED',
    isActive: true,
    sortOrder: 1,
    subject: { id: 'subj-1', name: 'Physics' },
    partCount: 2,
    packageCount: 1,
    createdBy: { id: 'user-admin', fullName: 'Amira Admin' },
    createdAt: '2026-09-12T08:00:00.000Z',
  },
];

const LIBRARY_MATERIAL_DETAIL = {
  id: 'mat-1',
  title: 'Physics Revision Papers',
  titleAr: null,
  description: 'Past papers with solutions.',
  status: 'PUBLISHED',
  isActive: true,
  sortOrder: 1,
  universityId: null,
  facultyId: null,
  academicYearId: null,
  subjectId: 'subj-1',
  coverUrl: null,
  parts: [
    {
      id: 'lpart-1',
      title: 'Paper 1',
      titleAr: null,
      description: null,
      sortOrder: 1,
      status: 'PUBLISHED',
      isActive: true,
      price: 50,
      currency: 'EGP',
      mimeType: 'application/pdf',
      sizeBytes: 1048576,
      pageCount: 20,
      isPreview: false,
      hasDocument: true,
      entitlementCount: 2,
      createdAt: '2026-09-12T08:00:00.000Z',
    },
    {
      id: 'lpart-2',
      title: 'Sample pages',
      titleAr: null,
      description: null,
      sortOrder: 2,
      status: 'PUBLISHED',
      isActive: true,
      price: 0,
      currency: 'EGP',
      mimeType: 'application/pdf',
      sizeBytes: null,
      pageCount: 3,
      isPreview: true,
      hasDocument: true,
      entitlementCount: 0,
      createdAt: '2026-09-12T08:00:00.000Z',
    },
  ],
  packages: [
    {
      id: 'pkg-1',
      title: 'Full bundle',
      titleAr: null,
      description: null,
      status: 'PUBLISHED',
      isActive: true,
      sortOrder: 1,
      price: 40,
      currency: 'EGP',
      partIds: ['lpart-1', 'lpart-2'],
      purchaseCount: 1,
    },
  ],
};

const LIBRARY_PURCHASES = {
  items: [
    {
      id: 'libp-1',
      student: { id: 'user-student', fullName: 'Sara Student', phone: '01000000004' },
      kind: 'PART',
      title: 'Paper 1',
      materialTitle: 'Physics Revision Papers',
      pricePaid: 50,
      currency: 'EGP',
      partCount: 1,
      purchasedAt: '2026-09-18T09:00:00.000Z',
    },
  ],
  totals: { creditsSpent: 50, count: 1 },
};

const ANNOUNCEMENTS = [
  {
    id: 'ann-1',
    title: 'Revision week starts Sunday',
    titleAr: null,
    body: 'Sessions run every evening.',
    bodyAr: null,
    route: null,
    courseId: null,
    universityId: null,
    academicYearId: null,
    audienceRule: { academicYearIds: ['y2'] },
    status: 'SCHEDULED',
    sendAtLocal: '19:00',
    timezone: 'Africa/Cairo',
    frequency: 'WEEKLY',
    weekdays: [7],
    dayOfMonth: null,
    startsOn: null,
    endsOn: null,
    maxOccurrences: null,
    occurrenceCount: 2,
    nextOccurrenceAt: '2026-09-20T16:00:00.000Z',
    lastOccurrenceAt: '2026-09-13T16:00:00.000Z',
    sendPush: true,
    publishedAt: '2026-09-13T16:00:00.000Z',
    createdById: 'user-admin',
    createdAt: '2026-09-10T08:00:00.000Z',
    updatedAt: '2026-09-13T16:00:00.000Z',
    _count: { notifications: 240, dispatches: 2 },
  },
  {
    id: 'ann-2',
    title: 'Fees deadline',
    titleAr: null,
    body: 'Settle before the end of the month.',
    bodyAr: null,
    route: null,
    courseId: null,
    universityId: null,
    academicYearId: null,
    audienceRule: {},
    status: 'SENT',
    sendAtLocal: null,
    timezone: 'Africa/Cairo',
    frequency: 'ONCE',
    weekdays: [],
    dayOfMonth: null,
    startsOn: null,
    endsOn: null,
    maxOccurrences: null,
    occurrenceCount: 1,
    nextOccurrenceAt: null,
    lastOccurrenceAt: '2026-09-01T10:00:00.000Z',
    sendPush: true,
    publishedAt: '2026-09-01T10:00:00.000Z',
    createdById: 'user-admin',
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-09-01T10:00:00.000Z',
    _count: { notifications: 1200, dispatches: 1 },
  },
];

const ANNOUNCEMENT_DISPATCHES = [
  {
    id: 'disp-2',
    announcementId: 'ann-1',
    occurrenceAt: '2026-09-13T16:00:00.000Z',
    recipientCount: 120,
    createdCount: 120,
    startedAt: '2026-09-13T16:00:01.000Z',
    finishedAt: '2026-09-13T16:00:04.000Z',
    error: null,
  },
  {
    id: 'disp-1',
    announcementId: 'ann-1',
    occurrenceAt: '2026-09-06T16:00:00.000Z',
    recipientCount: 120,
    createdCount: 0,
    startedAt: '2026-09-06T16:00:01.000Z',
    finishedAt: '2026-09-06T16:00:02.000Z',
    error: 'queue unavailable',
  },
];

/**
 * A deterministic stand-in for the backend's audience compiler.
 *
 * It reproduces the two properties the dashboard tests care about, and nothing
 * else: adding values *within* a dimension widens the audience (OR), adding a
 * second dimension narrows it (AND). Exclusions come off last.
 */
function previewAudience(rule = {}) {
  const dimensions = [
    'universityIds',
    'facultyIds',
    'departmentIds',
    'academicYearIds',
    'courseIds',
    'subjectIds',
  ].filter((key) => Array.isArray(rule[key]) && rule[key].length > 0);

  if (dimensions.length === 0 && !rule.enrollmentStates) {
    return {
      total: 1000,
      sample: [{ id: 'user-student', fullName: 'Sara Student', phone: '01000000004' }],
      targetsEveryone: true,
      limit: 50000,
      exceedsLimit: false,
    };
  }

  // OR within the first dimension, then halved for every further AND.
  let total = 100 * rule[dimensions[0]].length;
  for (let i = 1; i < dimensions.length; i += 1) total = Math.floor(total / 2);
  total = Math.max(0, total - (rule.excludeUserIds?.length ?? 0));

  return {
    total,
    sample: [{ id: 'user-student', fullName: 'Sara Student', phone: '01000000004' }],
    targetsEveryone: false,
    limit: 50000,
    exceedsLimit: total > 50000,
  };
}

/** The `meta` block, for the endpoints that carry `totals` beside it. */
function metaFor(items) {
  return {
    page: 1,
    pageSize: 20,
    total: items.length,
    totalPages: 1,
    hasNext: false,
    hasPrevious: false,
  };
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function ok(res, data, meta) {
  send(res, 200, { success: true, data, ...(meta ? { meta } : {}) });
}

function page(res, items) {
  ok(res, {
    items,
    meta: {
      page: 1,
      pageSize: 20,
      total: items.length,
      totalPages: 1,
      hasNext: false,
      hasPrevious: false,
    },
  });
}

/** Exactly the shape `VideosService.status` returns. */
function videoDetail(videoId, status, processingError, extra = {}) {
  const ready = status === 'READY';
  return {
    id: videoId,
    lessonId: 'les-1',
    courseId: 'course-1',
    status,
    durationSeconds: ready ? 1830 : null,
    width: ready ? 1920 : null,
    height: ready ? 1080 : null,
    isEncrypted: false,
    renditions: ready
      ? [
          { height: 360, width: 640, bitrateKbps: 800, sizeBytes: 45_000_000 },
          { height: 720, width: 1280, bitrateKbps: 2400, sizeBytes: 130_000_000 },
        ]
      : [],
    captions: [],
    processingError,
    processingStartedAt: status === 'QUEUED' ? null : '2026-02-01T10:00:00.000Z',
    processedAt: ready ? '2026-02-01T10:06:00.000Z' : null,
    sourceSizeBytes: 512_000_000,
    /**
     * True only once the bytes were CONFIRMED in storage.
     *
     * The real API writes `sourceSizeBytes` only after a HEAD on the object
     * proved it is there, so this is the difference between "an upload was
     * started" and "the file is in the bucket" — which is what the panel's
     * recovery affordance keys off.
     */
    uploadConfirmed: status !== 'UPLOADING',
    /**
     * The platform delivers through Gumlet, so the panel shows its
     * provisioning state. `gumletAssetId` is null until an asset exists,
     * which is what lets the panel tell "Gumlet is working on it" from
     * "nothing has been sent to Gumlet at all".
     */
    drmProvider: 'gumlet',
    // An asset exists once the provider has been given the video. Before that
    // the row carries no asset id, which is what lets the panel tell "Gumlet
    // is working on it" from "nothing has been sent to Gumlet at all".
    gumletAssetId: ready ? 'asset-stub' : null,
    gumletStatus: ready ? 'ready' : null,
    gumletError: null,
    ...pipelineBlocks(status, processingError, extra),
    ...extra,
  };
}

/**
 * The `source` / `gumlet` / `mobile` blocks of the status response, derived
 * the way the real API derives them. `extra.mobileState` carries the video's
 * own mobile lifecycle; a video the stub knows nothing about (the seeded READY
 * one) is reported as ready on both.
 */
function pipelineBlocks(status, processingError, extra) {
  const confirmed = extra.uploadConfirmed !== false && status !== 'UPLOADING';
  const gumletState =
    status === 'READY'
      ? 'READY'
      : status === 'FAILED'
        ? 'FAILED'
        : status === 'UPLOADING'
          ? 'WAITING_UPLOAD'
          : status === 'QUEUED'
            ? 'PENDING'
            : 'PROCESSING';
  const m = extra.mobileState ?? { status: status === 'READY' ? 'READY' : 'NONE', attempts: 1 };
  const waiting = m.status === 'QUEUED' || m.status === 'PROCESSING';
  const blocks = {
    source: { state: confirmed ? 'VERIFIED' : 'UPLOADING', sizeBytes: confirmed ? 512_000_000 : null },
    gumlet: {
      state: gumletState,
      providerStatus: status === 'READY' ? 'ready' : status === 'FAILED' ? 'errored' : null,
      hasAsset: status === 'READY' || status === 'FAILED',
      queued: status === 'QUEUED' ? true : null,
      error: status === 'FAILED' ? processingError : null,
      updatedAt: null,
      drmVerified: status === 'READY',
      canRetry: status === 'FAILED' && confirmed,
    },
    mobile: {
      status: m.status,
      error: m.status === 'FAILED' ? 'ffmpeg exited with code 1: Invalid data found when processing input' : null,
      jobId: m.status === 'NONE' ? null : `mobile-hls:stub:p1g${m.attempts ?? 1}`,
      requestedAt: m.status === 'NONE' ? null : '2026-02-01T10:00:05.000Z',
      queued: m.status === 'QUEUED' ? true : null,
      attempts: m.status === 'NONE' ? 0 : (m.attempts ?? 1),
      trigger: m.status === 'NONE' ? null : (m.attempts ?? 1) > 1 ? 'retry' : 'upload',
      processingStartedAt: m.status === 'PROCESSING' || m.status === 'READY' ? '2026-02-01T10:01:00.000Z' : null,
      processedAt: m.status === 'READY' ? '2026-02-01T10:20:00.000Z' : null,
      renditions: m.status === 'READY' ? 3 : 0,
      progress: m.status === 'PROCESSING' ? 40 : null,
      active: m.status === 'PROCESSING',
      paused: false,
      pauseReason: null,
      automatic: true,
      ...(waiting
        ? {
            workerOnline: !control.mobileWorkerOffline,
            workerLastSeenAt: control.mobileWorkerOffline ? '2026-02-01T08:00:00.000Z' : '2026-02-01T10:01:30.000Z',
            workerCanTranscode: control.mobileWorkerOffline ? null : true,
          }
        : {}),
      canRetry: confirmed && (m.status === 'FAILED' || m.status === 'NONE'),
    },
  };
  // `mobileState` is the stub's own bookkeeping, not part of the response.
  delete extra.mobileState;
  return blocks;
}

/** One step of a video's MOBILE lifecycle. Independent of the Gumlet side. */
function advanceMobile(state) {
  const mobile = state.mobile;
  if (!mobile || control.mobileWorkerOffline) return;
  if (mobile.status === 'QUEUED') mobile.status = 'PROCESSING';
  else if (mobile.status === 'PROCESSING') {
    if (mobile.holdPolls > 0) {
      mobile.holdPolls -= 1;
      return;
    }
    mobile.status = mobile.willFail ? 'FAILED' : 'READY';
  }
}

function fail(res, status, code, message) {
  send(res, status, {
    success: false,
    error: { code, message },
    statusCode: status,
    code,
    message,
    timestamp: new Date().toISOString(),
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

/** Normalises an Egyptian mobile the way the real backend does. */
function normalisePhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.startsWith('20')) return `0${digits.slice(2)}`;
  return digits;
}

// --- server -----------------------------------------------------------------

/** The material as its current status and cover make it. */
function materialDetailNow() {
  const key = control.materialCoverKey;
  return {
    ...LIBRARY_MATERIAL_DETAIL,
    status: control.materialStatus,
    hasCover: key !== null,
    coverUrl: key ? `http://127.0.0.1:${PORT}/api/v1/assets/${key}` : null,
  };
}

/** A valid 1×1 transparent PNG. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const path = url.pathname.replace(/^\/api\/v1/, '') || '/';
  const method = req.method ?? 'GET';

  control.requests.push(`${method} ${path}`);

  // --- test control -------------------------------------------------------
  if (path.startsWith('/__test__/')) {
    if (path === '/__test__/last-generate-codes') {
      return ok(res, lastRequest.generateCodes ?? {});
    }
    if (path === '/__test__/last-library-part') {
      return ok(res, lastRequest.libraryPart ?? {});
    }
    if (path === '/__test__/last-reset-binding') {
      return ok(res, lastRequest.resetBinding ?? {});
    }
    if (path === '/__test__/fail-upload') {
      control.failUpload = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/fail-upload-after-commit') {
      // The production failure: the object is stored and the PUT is still
      // answered with a 500.
      control.failUploadAfterCommit = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/store-object') {
      // Puts an object into the stand-in bucket without the browser sending
      // anything. That is the stranded-upload state: the bytes are in storage
      // and the row has never learned about them.
      const videoId = url.searchParams.get('videoId') ?? 'vid-upload';
      const bytes = Number(url.searchParams.get('bytes') ?? 512_000_000);
      control.storedObjects.set(`videos/${videoId}/source.mp4`, bytes);
      control.videos.set(videoId, {
        status: 'UPLOADING',
        polls: 0,
        willFail: false,
        completed: false,
      });
      return ok(res, { stored: true, videoId, bytes });
    }
    if (path === '/__test__/gumlet-rejects') {
      // Gumlet refuses the next upload. The mobile side is not affected.
      control.gumletRejects = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/lesson-video') {
      // ?lesson=les-1&status=FAILED&mobile=READY  (mobile=absent omits the field)
      const lessonId = url.searchParams.get('lesson') ?? 'les-1';
      const mobile = url.searchParams.get('mobile');
      control.lessonVideoState.set(lessonId, {
        status: url.searchParams.get('status') ?? 'READY',
        mobileStatus: mobile === 'absent' ? undefined : mobile === 'null' ? null : (mobile ?? 'NONE'),
      });
      return ok(res, { armed: true });
    }
    if (path === '/__test__/mobile-fails') {
      // The next mobile encode fails. The Gumlet side is not affected.
      control.mobileFails = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/mobile-worker-offline') {
      control.mobileWorkerOffline = url.searchParams.get('online') !== 'true';
      return ok(res, { offline: control.mobileWorkerOffline });
    }
    if (path === '/__test__/mobile-slow') {
      control.mobileSlowPolls = Number(url.searchParams.get('polls') ?? 2);
      return ok(res, { polls: control.mobileSlowPolls });
    }
    if (path === '/__test__/complete-unreachable') {
      control.completeUnreachable = Number(url.searchParams.get('times') ?? 99);
      return ok(res, { times: control.completeUnreachable });
    }
    if (path === '/__test__/pipeline-calls') {
      return ok(res, control.pipelineCalls);
    }
    if (path === '/__test__/fail-processing') {
      control.failProcessing = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/material-status') {
      // Lets a test start from DRAFT, the state a real new material is in.
      const next = url.searchParams.get('status');
      if (next) control.materialStatus = next;
      return ok(res, { status: control.materialStatus });
    }
    if (path === '/__test__/last-material-patch') {
      return ok(res, lastRequest.materialPatch ?? {});
    }
    if (path === '/__test__/last-users-query') {
      return ok(res, control.lastUsersQuery ?? {});
    }
    if (path === '/__test__/set-material-cover') {
      control.materialCoverKey = url.searchParams.get('key') || null;
      return ok(res, { coverKey: control.materialCoverKey });
    }
    if (path === '/__test__/reset') {
      control.failUpload = false;
      control.failUploadAfterCommit = false;
      control.storedObjects.clear();
      control.materialStatus = 'PUBLISHED';
      control.materialCoverKey = null;
      control.lastUsersQuery = null;
      lastRequest.materialPatch = null;
      control.failProcessing = false;
      control.gumletRejects = false;
      control.mobileFails = false;
      control.mobileWorkerOffline = false;
      control.mobileSlowPolls = 0;
      control.completeUnreachable = 0;
      control.pipelineCalls = { complete: 0, gumletRetry: 0, mobileRetry: 0 };
      control.videos.clear();
      control.attachments.clear();
      control.nextAttachmentId = 1;
      lastRequest.generateCodes = null;
      lastRequest.libraryPart = null;
      lastRequest.resetBinding = null;
      control.expireAccessTokenOnce = false;
      control.sessionRevoked = false;
      control.rejectRefresh = false;
      control.refreshUnavailable = false;
      control.accessTokenStale = false;
      control.accountDisabled = false;
      control.forbid.clear();
      control.requests.length = 0;
      control.lessonStatus.clear();
      control.deletedLessons.clear();
      control.deletedVideos.clear();
      control.lessonVideoState.clear();
      control.videoDeleteLessonIds.length = 0;
      control.courseStatus.clear();
      control.deletedCourses.clear();
      control.deletedUsers.clear();
      control.lessonTitles.clear();
      control.payments = freshPayments();
      control.refundKeys.clear();
      control.enrollmentState.clear();
      for (const row of control.deviceRequests) row.status = 'PENDING';
      return ok(res, { reset: true });
    }
    if (path === '/__test__/expire-access-token') {
      control.expireAccessTokenOnce = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/stale-access-token') {
      control.accessTokenStale = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/revoke-session') {
      control.sessionRevoked = true;
      control.rejectRefresh = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/reject-refresh') {
      control.rejectRefresh = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/refresh-unavailable') {
      control.refreshUnavailable = true;
      control.accessTokenStale = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/refresh-available') {
      control.refreshUnavailable = false;
      control.accessTokenStale = false;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/disable-account') {
      control.accountDisabled = true;
      return ok(res, { armed: true });
    }
    if (path === '/__test__/forbid') {
      const target = url.searchParams.get('path');
      if (target) control.forbid.add(target);
      return ok(res, { forbidden: [...control.forbid] });
    }
    if (path === '/__test__/requests') {
      return ok(res, { requests: control.requests });
    }
    if (path === '/__test__/video-deletes') {
      return ok(res, { lessonIds: control.videoDeleteLessonIds });
    }
    if (handleStudentPasswordControl(path, res)) return;
    return fail(res, 404, 'NOT_FOUND', 'Unknown control endpoint.');
  }

  // --- object storage stand-in --------------------------------------------
  //
  // The browser PUTs here directly, cross-origin, exactly as it would to R2 —
  // which means a real CORS preflight. Proxying the bytes through the app
  // instead would test a flow the product does not have.
  if (path.startsWith('/__storage__/')) {
    const cors = {
      'Access-Control-Allow-Origin': req.headers.origin ?? '*',
      'Access-Control-Allow-Methods': 'PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, Content-Type',
      'Access-Control-Max-Age': '600',
    };

    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }

    if (method === 'PUT') {
      // Drain the body so the socket is not left half-read, and count the
      // bytes: the real bucket reports the object's length, and `complete`
      // checks it.
      let bytes = 0;
      await new Promise((resolve) => {
        req.on('data', (chunk) => {
          bytes += chunk.length;
        });
        req.on('end', resolve);
        req.on('error', resolve);
      });

      if (control.failUpload) {
        res.writeHead(500, { ...cors, 'content-type': 'text/plain' });
        return res.end('storage unavailable');
      }

      // Stored FIRST, then the answer. The order is what makes the
      // "committed but reported as failed" case reproducible.
      control.storedObjects.set(path.replace('/__storage__/', ''), bytes);

      if (control.failUploadAfterCommit) {
        res.writeHead(500, { ...cors, 'content-type': 'text/plain' });
        return res.end('internal error');
      }

      res.writeHead(200, { ...cors, etag: '"stub-etag"' });
      return res.end();
    }

    res.writeHead(405, cors);
    return res.end();
  }

  // Public images, as the real API's `GET /assets/<key>` serves them: a real
  // PNG, so a test can assert the browser decoded it rather than only that an
  // <img> has a src.
  if (path.startsWith('/assets/') && method === 'GET') {
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': ONE_PIXEL_PNG.length,
      'cache-control': 'public, max-age=31536000, immutable',
      'cross-origin-resource-policy': 'cross-origin',
    });
    return res.end(ONE_PIXEL_PNG);
  }

  // --- login (unauthenticated) --------------------------------------------
  if (path === '/auth/login' && method === 'POST') {
    const body = await readBody(req);
    const user = USERS[normalisePhone(body.phone)];

    // An account inside its lockout, answered the way the production API
    // answers it: no `details` in the body, the remaining wait (9 minutes)
    // in `Retry-After`.
    if (normalisePhone(body.phone) === LOCKED_PHONE) {
      const payload = JSON.stringify({
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many failed attempts; try again later' },
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: 'Too many failed attempts; try again later',
        timestamp: new Date().toISOString(),
      });
      res.writeHead(429, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'retry-after': '540',
      });
      return res.end(payload);
    }

    if (!user || user.password !== body.password) {
      return fail(res, 401, 'INVALID_CREDENTIALS', 'Incorrect phone number or password.');
    }

    // Notice what this does NOT do: it happily authenticates a student. The
    // dashboard is what refuses them, and that refusal is what the test
    // asserts on.
    return ok(res, {
      user: {
        id: user.id,
        fullName: user.fullName,
        phone: user.phone,
        role: user.role,
        status: user.status,
        avatarUrl: null,
        email: null,
        locale: 'en',
      },
      accessToken: tokenFor(user.id),
      refreshToken: `refresh.${user.id}`,
      expiresIn: 3600,
    });
  }

  if (path === '/auth/refresh' && method === 'POST') {
    const body = await readBody(req);
    if (control.refreshUnavailable) {
      // A transport-level failure, not a verdict on the token.
      return fail(res, 503, 'SERVER_ERROR', 'The API is temporarily unavailable.');
    }
    if (control.rejectRefresh) {
      return fail(res, 401, 'SESSION_EXPIRED', 'Refresh token rejected.');
    }
    const userId = String(body.refreshToken ?? '').replace(/^refresh\./, '');
    if (!byId(userId)) return fail(res, 401, 'SESSION_EXPIRED', 'Refresh token rejected.');

    // A successful rotation is what makes the old access token stop being
    // stale, exactly as it would in production.
    control.accessTokenStale = false;

    return ok(res, { accessToken: tokenFor(userId), refreshToken: `refresh.${userId}` });
  }

  if (path === '/auth/logout' && method === 'POST') {
    return ok(res, { ok: true });
  }

  // --- everything else is authenticated ------------------------------------
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const user = byId(userIdFromToken(token));

  if (!user) return fail(res, 401, 'UNAUTHORIZED', 'Missing or invalid token.');

  if (control.sessionRevoked) {
    return fail(res, 401, 'SESSION_EXPIRED', 'This session has been revoked.');
  }

  if (control.accessTokenStale) {
    return fail(res, 401, 'SESSION_EXPIRED', 'Access token expired.');
  }

  if (control.accountDisabled) {
    return fail(res, 403, 'ACCOUNT_DISABLED', 'This account has been disabled.');
  }

  if (control.expireAccessTokenOnce) {
    control.expireAccessTokenOnce = false;
    return fail(res, 401, 'SESSION_EXPIRED', 'Access token expired.');
  }

  if (control.forbid.has(path)) {
    return fail(res, 403, 'INSUFFICIENT_ROLE', 'Your role does not allow this action.');
  }

  const isAdmin = user.role === 'ADMIN' || user.role === 'MASTER';

  // Role gates, mirroring the real backend's decorators. These are what make
  // the authorization tests meaningful: the dashboard hiding a link proves
  // nothing unless the API refuses the call underneath it.
  const adminOnly = [
    '/analytics/dashboard',
    '/admin/settings',
    '/admin/support/counters',
    '/audit',
    '/audit/logins',
    // Wallet, library and announcements are @AdminOnly() on the real backend.
    // A teacher hitting any of these must receive 403, which is what makes the
    // teacher-isolation test meaningful rather than a check on menu rendering.
    '/admin/wallets',
    '/admin/wallet-transactions',
    '/admin/recharge-codes',
    '/admin/recharge-revenue',
    '/admin/library',
    '/admin/announcements',
    '/admin/part-purchases',
    // @AdminOnly() on the real controller. /storage/uploads/attachment stays
    // @StaffOnly(), so only this one path is listed rather than all of
    // /storage.
    '/storage/uploads/library-document',
    // Every admin code route is @AdminOnly(), including generation. Adding
    // the PART target changed none of that.
    '/admin/codes',
    '/admin/code-batches',
  ];

  if (adminOnly.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) && !isAdmin) {
    return fail(res, 403, 'INSUFFICIENT_ROLE', 'Your role does not allow this action.');
  }

  // Some course routes are @AdminOnly() for one method while the others stay
  // @StaffOnly(), so they cannot go in the prefix list above: a teacher lists
  // and edits the courses assigned to them, but does not create a course and
  // does not decide who teaches one.
  const adminOnlyWrites = [
    { method: 'POST', match: (p) => p === '/admin/courses' },
    { method: 'POST', match: (p) => /^\/admin\/courses\/[^/]+\/teachers$/.test(p) },
    { method: 'DELETE', match: (p) => /^\/admin\/courses\/[^/]+\/teachers\/[^/]+$/.test(p) },
  ];

  if (adminOnlyWrites.some((rule) => rule.method === method && rule.match(path)) && !isAdmin) {
    return fail(res, 403, 'INSUFFICIENT_ROLE', 'Only administrators can perform this action.');
  }

  // The student drawer and its password reset — see student-password.mjs.
  if (await handleStudentPasswordRoutes({ req, res, path, method, user })) return;

  if (path === '/auth/me') {
    return ok(res, {
      id: user.id,
      fullName: user.fullName,
      phone: user.phone,
      role: user.role,
      status: user.status,
      avatarUrl: null,
      email: null,
      locale: 'en',
    });
  }

  if (path === '/analytics/dashboard') return ok(res, DASHBOARD_STATS);
  // A bare array of days, exactly as the backend returns it. This used to be
  // `{ points: [] }`, a shape the backend never sends, which is how the chart
  // reading the wrong shape went unnoticed.
  if (path === '/analytics/revenue') return ok(res, REVENUE_SERIES);

  if (path === '/admin/courses' && method === 'POST') {
    // Only an administrator reaches this — the gate above refused everyone
    // else — and the teachers named in the body are assigned to the course.
    const body = await readBody(req);
    const teacherIds = Array.isArray(body.teacherIds) ? body.teacherIds : [];

    return ok(res, {
      ...COURSES[0],
      id: 'course-created',
      title: body.title ?? 'New course',
      status: 'DRAFT',
      teachers: teacherIds.map((id, index) => ({
        id,
        fullName: byId(id)?.fullName ?? 'Assigned teacher',
        isLead: index === 0,
      })),
    });
  }

  if (path === '/admin/courses') {
    // A teacher only ever sees their own — the same scoping the real service
    // applies, so the teacher-isolation test exercises a real refusal.
    const rows =
      user.role === 'TEACHER'
        ? COURSES.filter((course) => course.teachers.some((t) => t.id === user.id))
        : COURSES;
    return page(
      res,
      rows
        .filter((course) => !control.deletedCourses.has(course.id))
        .map((course) => ({ ...course, status: control.courseStatus.get(course.id) ?? course.status })),
    );
  }


  // --- storage presign ----------------------------------------------------
  //
  // Both document flows authorise then PUT browser->storage directly. Proxying
  // the bytes through a Function failed at Vercel's 4.5 MB body cap, so only
  // JSON crosses one now.
  if (path === '/storage/uploads/attachment' && method === 'POST') {
    const body = await readBody(req);
    const ext = (body.filename ?? '').includes('.')
      ? `.${String(body.filename).split('.').pop().toLowerCase()}`
      : '.bin';

    return ok(res, {
      // Write-only, short-lived, and scoped to one key the SERVER chose.
      uploadUrl: `http://127.0.0.1:${PORT}/__storage__/media/attachments/stub-${Date.now()}${ext}`,
      objectKey: `attachments/${body.courseId ?? 'course-1'}/stub-${control.nextAttachmentId}${ext}`,
      expiresIn: 3600,
      requiredHeaders: { 'Content-Type': body.contentType },
    });
  }

  if (path === '/storage/uploads/library-document' && method === 'POST') {
    const body = await readBody(req);
    const ext = (body.filename ?? '').includes('.')
      ? `.${String(body.filename).split('.').pop().toLowerCase()}`
      : '.bin';

    return ok(res, {
      // A write-only, short-lived URL. The key is chosen by the server; the
      // client never names one.
      uploadUrl: `http://127.0.0.1:${PORT}/__storage__/library/stub-${Date.now()}${ext}`,
      objectKey: `library/stub-object${ext}`,
      expiresIn: 3600,
      requiredHeaders: { 'Content-Type': body.contentType },
    });
  }

  // The bytes themselves. The dashboard no longer PUTs to storage from the
  // browser — it posts here through its own origin, and the API streams the
  // body on to the Library bucket. `/__storage__/` above stays for the
  // presigned flow, which the backend still exposes.
  //
  // Refused to a teacher by the `/storage/uploads/library-document` prefix in
  // the admin-only list, which this path sits under.
  // Streaming attachment upload. Drains the body and names the key itself,
  // exactly as the real endpoint does — the dashboard must never be able to
  // choose a storage key.
  if (path === '/storage/uploads/attachment/content' && method === 'POST') {
    let sizeBytes = 0;
    await new Promise((resolve) => {
      req.on('data', (chunk) => {
        sizeBytes += chunk.length;
      });
      req.on('end', resolve);
      req.on('error', resolve);
    });

    if (control.failUpload) {
      return fail(res, 502, 'UPLOAD_FAILED', 'Storage refused the upload.');
    }

    const courseId = url.searchParams.get('courseId') ?? 'course-1';
    const filename = url.searchParams.get('filename') ?? 'file.pdf';
    const ext = filename.includes('.') ? `.${filename.split('.').pop().toLowerCase()}` : '.bin';

    return ok(res, {
      objectKey: `attachments/${courseId}/stub-${control.nextAttachmentId}${ext}`,
      sizeBytes,
    });
  }

  if (path === '/attachments' && method === 'POST') {
    const body = await readBody(req);
    const id = `att-${control.nextAttachmentId++}`;
    const row = {
      id,
      courseId: body.courseId,
      lessonId: body.lessonId ?? null,
      sectionId: body.sectionId ?? null,
      title: body.title,
      kind: body.kind ?? 'PDF',
      sizeBytes: body.sizeBytes ?? null,
      pageCount: null,
      protected: body.isProtected ?? true,
      isProtected: body.isProtected ?? true,
      isDownloadable: (body.isProtected ?? true) ? false : (body.isDownloadable ?? true),
      isPreview: body.isPreview ?? false,
      locked: false,
      createdAt: new Date().toISOString(),
    };

    // The API refuses both scopes at once; so does this, or the test would
    // pass against a stub more permissive than production.
    if (row.lessonId && row.sectionId) {
      return fail(res, 422, 'VALIDATION_ERROR', 'a document belongs to a lecture or to a section, not both');
    }

    control.attachments.set(id, row);
    return ok(res, row);
  }

  const attachmentPatch = path.match(/^\/attachments\/([^/]+)$/);
  if (attachmentPatch && method === 'PATCH') {
    const body = await readBody(req);
    const row = control.attachments.get(attachmentPatch[1]);
    if (!row) return fail(res, 404, 'NOT_FOUND', 'Attachment not found.');
    if (body.title !== undefined) row.title = body.title;
    if (body.isPreview !== undefined) row.isPreview = body.isPreview;
    if (body.isProtected !== undefined) {
      row.isProtected = body.isProtected;
      row.protected = body.isProtected;
      if (body.isProtected) row.isDownloadable = false;
    }
    return ok(res, row);
  }

  if (attachmentPatch && method === 'DELETE') {
    control.attachments.delete(attachmentPatch[1]);
    return ok(res, { ok: true });
  }

  const lessonAttachments = path.match(/^\/lessons\/([^/]+)\/attachments$/);
  if (lessonAttachments && method === 'GET') {
    const lessonId = lessonAttachments[1];
    return ok(
      res,
      [...control.attachments.values()].filter((row) => row.lessonId === lessonId),
    );
  }

  const sectionAttachments = path.match(/^\/sections\/([^/]+)\/attachments$/);
  if (sectionAttachments && method === 'GET') {
    const sectionId = sectionAttachments[1];
    return ok(
      res,
      [...control.attachments.values()].filter((row) => row.sectionId === sectionId),
    );
  }

  // The material cover, streamed through the dashboard's own origin exactly
  // like a part thumbnail. The server names the key under the material's own
  // namespace — `thumbnails/library/<materialId>/cover/…` — which is what the
  // real API holds `coverKey` to.
  if (path === '/storage/uploads/library-cover/content' && method === 'POST') {
    let sizeBytes = 0;
    await new Promise((resolve) => {
      req.on('data', (chunk) => {
        sizeBytes += chunk.length;
      });
      req.on('end', resolve);
      req.on('error', resolve);
    });
    if (control.failUpload) {
      return fail(res, 502, 'UPLOAD_FAILED', 'Storage refused the upload.');
    }
    const materialId = url.searchParams.get('materialId') ?? 'unknown';
    const contentType = url.searchParams.get('contentType') ?? '';
    const ext = contentType === 'image/png' ? '.png' : contentType === 'image/webp' ? '.webp' : '.jpg';
    return ok(res, { objectKey: `thumbnails/library/${materialId}/cover/stub${ext}`, sizeBytes });
  }

  if (path === '/storage/uploads/library-document/content' && method === 'POST') {
    let sizeBytes = 0;
    await new Promise((resolve) => {
      req.on('data', (chunk) => {
        sizeBytes += chunk.length;
      });
      req.on('end', resolve);
      req.on('error', resolve);
    });

    if (control.failUpload) {
      return fail(res, 502, 'UPLOAD_FAILED', 'Storage refused the upload.');
    }

    const filename = url.searchParams.get('filename') ?? '';
    const ext = filename.includes('.')
      ? `.${filename.split('.').pop().toLowerCase()}`
      : '.bin';

    // The server names the key; the client never does. Same key the presigned
    // route issues, so the assertion on what was sent to
    // /library/materials/:id/parts does not depend on which path uploaded it.
    return ok(res, { objectKey: `library/stub-object${ext}`, sizeBytes });
  }

  if (path === '/admin/codes/generate' && method === 'POST') {
    const body = await readBody(req);
    lastRequest.generateCodes = body;

    // The backend's rule (GenerateCodesDto): `priceAmount` is optional, a whole
    // number of EGP from 0 up. It is stored as sent — never filled in from a
    // catalogue price.
    const price = body.priceAmount;
    if (
      price !== undefined &&
      price !== null &&
      !(Number.isInteger(price) && price >= 0 && price <= 1_000_000)
    ) {
      return fail(res, 422, 'VALIDATION_ERROR', 'priceAmount must be an integer from 0');
    }

    return ok(res, {
      batchId: 'batch-new',
      batchName: body.batchName ?? null,
      targetType: body.targetType ?? 'COURSE',
      targetName:
        body.targetType === 'PART' ? 'Part 1 - Before mid' : 'Anatomy 101',
      requested: body.count ?? 0,
      created: body.count ?? 0,
      priceAmount: price ?? null,
      codes: Array.from({ length: Math.min(body.count ?? 0, 5) }, (_, i) =>
        `CARD-${String(i + 1).padStart(4, '0')}`,
      ),
    });
  }

  // --- wallet (admin only) ------------------------------------------------
  if (path === '/admin/wallets' && method === 'GET') return page(res, WALLETS);
  if (path === '/admin/wallet-transactions') return page(res, WALLET_TX);

  if (path === '/admin/recharge-codes') return page(res, RECHARGE_CODES);
  if (path === '/admin/recharge-revenue') {
    return send(res, 200, {
      success: true,
      data: { items: RECHARGE_REVENUE.items, meta: metaFor(RECHARGE_REVENUE.items), totals: RECHARGE_REVENUE.totals },
    });
  }

  if (path === '/admin/recharge-codes/preview' && method === 'POST') {
    const body = await readBody(req);
    const faceValue = Number(body.faceValue ?? 0);
    const discountAmount =
      body.discountType === 'PERCENTAGE'
        ? Math.round(faceValue * (Number(body.discountPercent ?? 0) / 100) * 100) / 100
        : body.discountType === 'FIXED'
          ? Number(body.discountAmount ?? 0)
          : 0;
    const actualPaidAmount = Math.max(0, faceValue - discountAmount);
    const count = Number(body.count ?? 1);

    return ok(res, {
      faceValue,
      discountType: body.discountType ?? 'NONE',
      discountPercent: body.discountPercent ?? null,
      discountAmount,
      actualPaidAmount,
      // Credit is the FACE value, not what was paid. A stub that returned
      // actualPaidAmount here would hide exactly the bug this screen exists
      // to make visible.
      creditAmount: faceValue,
      count,
      expectedRevenue: actualPaidAmount * count,
      expectedCredits: faceValue * count,
      minimumRecharge: 10,
      maximumRecharge: 100000,
      belowMinimum: faceValue > 0 && faceValue < 10,
      overrideAllowed: true,
    });
  }

  if (path === '/admin/recharge-codes/generate' && method === 'POST') {
    const body = await readBody(req);
    const faceValue = Number(body.faceValue ?? 0);
    const count = Number(body.count ?? 1);
    const discountAmount =
      body.discountType === 'PERCENTAGE'
        ? Math.round(faceValue * (Number(body.discountPercent ?? 0) / 100) * 100) / 100
        : Number(body.discountAmount ?? 0);
    const actualPaidAmount = Math.max(0, faceValue - discountAmount);

    return ok(res, {
      batchId: 'rb-new',
      batchName: body.batchName ?? null,
      requested: count,
      created: count,
      faceValue,
      discountType: body.discountType ?? 'NONE',
      discountPercent: body.discountPercent ?? null,
      discountAmount,
      actualPaidAmount,
      creditAmount: faceValue,
      expectedRevenue: actualPaidAmount * count,
      expectedCredits: faceValue * count,
      codes: Array.from({ length: count }, (_, i) => `RCHG-NEW-${String(i + 1).padStart(4, '0')}`),
    });
  }

  const walletDetail = /^\/admin\/wallets\/([^/]+)$/.exec(path);
  if (walletDetail && method === 'GET') {
    return ok(res, {
      userId: walletDetail[1],
      wallet: {
        balance: 150,
        currency: 'EGP',
        totalRecharged: 400,
        totalSpent: 250,
        transactionCount: WALLET_TX.length,
        updatedAt: '2026-09-18T10:00:00.000Z',
      },
      recent: { items: WALLET_TX, meta: metaFor(WALLET_TX) },
    });
  }

  const walletIntegrity = /^\/admin\/wallets\/([^/]+)\/integrity$/.exec(path);
  if (walletIntegrity) {
    return ok(res, {
      walletId: 'wal-1',
      userId: walletIntegrity[1],
      ledgerBalance: 150,
      cachedBalance: 150,
      difference: 0,
      totalCredited: 400,
      totalDebited: 250,
      consistent: true,
    });
  }

  if (/^\/admin\/wallets\/[^/]+\/adjust$/.test(path) && method === 'POST') {
    return ok(res, { ok: true });
  }

  // --- one course, so the course detail page (and its Parts tab) renders ---
  // Anchored with `$`, so these never shadow /admin/courses/:id/parts.
  const courseDetail = /^\/admin\/courses\/([^/]+)$/.exec(path);
  if (courseDetail && method === 'GET') {
    const found = COURSES.find((c) => c.id === courseDetail[1]) ?? COURSES[0];
    const course = { ...found, status: control.courseStatus.get(found.id) ?? found.status };

    // The real `detailForStaff` returns the CourseTeacher assignment rows with
    // the account nested under `teacher` and the per-assignment permissions
    // attached — a different shape from the flat `{ id, fullName, isLead }`
    // the list returns. The stub matched the list shape, which hid the
    // difference from these tests.
    return ok(res, {
      ...course,
      teachers: course.teachers.map((t) => ({
        teacherId: t.id,
        isLead: t.isLead,
        canEditContent: true,
        canEditPricing: false,
        canPublish: false,
        canViewStudents: true,
        canViewRevenue: t.isLead,
        revenueSharePercent: null,
        teacher: { id: t.id, fullName: t.fullName, avatarUrl: null },
      })),
    });
  }

  // --- course staffing (admins only; the gate above refused everyone else) --
  const assignTeacher = /^\/admin\/courses\/([^/]+)\/teachers$/.exec(path);
  if (assignTeacher && method === 'POST') {
    const body = await readBody(req);
    return ok(res, {
      id: 'ct-new',
      courseId: assignTeacher[1],
      teacherId: body.teacherId,
      isLead: body.isLead ?? false,
    });
  }

  if (/^\/admin\/courses\/[^/]+\/teachers\/[^/]+$/.test(path) && method === 'DELETE') {
    return ok(res, { ok: true });
  }

  // The content tab reads lessons from the public course endpoint, which
  // returns each section with its lessons already attached — see
  // `course-content-tab.tsx`. Without this the lecture rows never rendered at
  // all, which is why nothing here covered them.
  const publicSections = /^\/courses\/([^/]+)\/sections$/.exec(path);
  if (publicSections && method === 'GET') {
    return ok(res, [
      {
        id: 'sec-1',
        title: 'Week 1',
        sortOrder: 1,
        status: 'PUBLISHED',
        lessons: [
          {
            id: 'les-1',
            sectionId: 'sec-1',
            courseId: publicSections[1],
            title: 'Skeletal system',
            description: null,
            kind: 'VIDEO',
            sortOrder: 1,
            status: 'PUBLISHED',
            isPreview: false,
            durationSeconds: 1830,
            video: { id: 'vid-1', status: 'READY', durationSeconds: 1830 },
          },
          {
            id: 'les-2',
            sectionId: 'sec-1',
            courseId: publicSections[1],
            title: 'Muscles of the forearm',
            description: null,
            kind: 'VIDEO',
            sortOrder: 2,
            status: 'DRAFT',
            isPreview: false,
            durationSeconds: 0,
            // No video: the case the dashboard had no way to resolve.
            video: null,
          },
        ],
      },
      { id: 'sec-2', title: 'Week 2', sortOrder: 2, status: 'PUBLISHED', lessons: [] },
    ]);
  }

  const createLesson = /^\/admin\/sections\/([^/]+)\/lessons$/.exec(path);
  if (createLesson && method === 'POST') {
    const body = await readBody(req);
    // The real LessonsService.create returns the whole row; the id is what the
    // dialog needs, since a video cannot be uploaded before the lesson exists.
    return ok(res, {
      id: 'les-new',
      sectionId: createLesson[1],
      title: body.title,
      description: body.description ?? null,
      kind: body.kind ?? 'VIDEO',
      sortOrder: 3,
      status: 'DRAFT',
      isPreview: false,
      durationSeconds: 0,
      video: null,
    });
  }

  // --- video upload, three steps ------------------------------------------
  //
  // Step 2 is deliberately NOT here: the browser PUTs straight to
  // `/__storage__/`, cross-origin, with a real preflight — the same shape as
  // the R2 rule production needs. Proxying it would test a flow the product
  // does not have.
  if (path === '/videos/uploads/init' && method === 'POST') {
    const body = await readBody(req);
    const videoId = 'vid-upload';
    const ext = String(body.filename ?? '').includes('.')
      ? `.${String(body.filename).split('.').pop().toLowerCase()}`
      : '.bin';

    control.videos.set(videoId, {
      status: 'UPLOADING',
      polls: 0,
      willFail: false,
      completed: false,
    });

    return ok(res, {
      videoId,
      uploadUrl: `http://127.0.0.1:${PORT}/__storage__/videos/${videoId}/source${ext}`,
      objectKey: `videos/${videoId}/source${ext}`,
      expiresIn: 21600,
      // Signed over, so the client must send exactly this and nothing else.
      requiredHeaders: { 'Content-Type': body.contentType },
      completeUrl: `/api/v1/videos/${videoId}/complete`,
    });
  }

  const completeVideo = /^\/videos\/([^/]+)\/complete$/.exec(path);
  if (completeVideo && method === 'POST') {
    const videoId = completeVideo[1];
    const body = await readBody(req);
    control.pipelineCalls.complete += 1;

    // The API itself cannot be reached. That says nothing about the file,
    // which is already in the bucket by the time this is called.
    if (control.completeUnreachable > 0) {
      control.completeUnreachable -= 1;
      return fail(res, 503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable.');
    }

    // The real API verifies the object is really in the bucket before it
    // queues anything, and refuses a length that differs from what the client
    // sent. The stub does the same, so the dashboard's recovery path is
    // exercised against a stand-in that behaves like the real one instead of
    // against one that always says yes.
    const stored = [...control.storedObjects.entries()].find(([key]) =>
      key.startsWith(`videos/${videoId}/`),
    );

    if (!stored) {
      return fail(
        res,
        400,
        'UPLOAD_FAILED',
        'The uploaded file was not found in storage, so the upload did not complete. Upload the file again.',
      );
    }

    if (typeof body?.sizeBytes === 'number' && body.sizeBytes !== stored[1]) {
      return fail(
        res,
        400,
        'UPLOAD_FAILED',
        `The file in storage is ${stored[1]} bytes but ${body.sizeBytes} bytes were uploaded, so the upload was cut short. Upload the file again.`,
      );
    }

    // Idempotent, like the real endpoint: a repeated call on a video that is
    // already accepted reports it and starts nothing new.
    const existing = control.videos.get(videoId);
    if (existing?.completed) {
      return ok(res, {
        videoId,
        status: existing.status,
        jobId: 'job-1',
        alreadyQueued: true,
        upload: { state: 'VERIFIED', sizeBytes: stored[1] },
        gumlet: { queued: true },
        mobile: { status: existing.mobile.status, jobId: 'mobile-hls:stub:p1g1', queued: true, automatic: true },
      });
    }

    control.videos.set(videoId, {
      status: 'QUEUED',
      polls: 0,
      willFail: control.failProcessing || control.gumletRejects,
      gumletRejected: control.gumletRejects,
      completed: true,
      // The mobile job is created by the same acceptance and then lives its
      // own life.
      mobile: { status: 'QUEUED', willFail: control.mobileFails, attempts: 1, holdPolls: control.mobileSlowPolls },
    });
    return ok(res, {
      videoId,
      status: 'QUEUED',
      jobId: 'job-1',
      upload: { state: 'VERIFIED', sizeBytes: stored[1] },
      gumlet: { queued: true },
      mobile: { status: 'QUEUED', jobId: 'mobile-hls:stub:p1g1', queued: true, automatic: true },
    });
  }

  const videoStatus = /^\/videos\/([^/]+)\/status$/.exec(path);
  if (videoStatus && method === 'GET') {
    const videoId = videoStatus[1];
    const state = control.videos.get(videoId);

    // A video the test never uploaded — the seeded READY one on les-1.
    if (!state) {
      return ok(res, videoDetail(videoId, 'READY', null));
    }

    state.polls += 1;

    // A video whose upload never completed stays at UPLOADING forever. The
    // real backend does exactly this: nothing is queued, so nothing advances
    // it, and the row keeps saying the upload never finished. Advancing it
    // here would hide the very state the recovery path exists for.
    if (state.status === 'UPLOADING' && !state.completed) {
      return ok(
        res,
        videoDetail(videoId, 'UPLOADING', null, {
          uploadConfirmed: false,
          sourceSizeBytes: null,
        }),
      );
    }

    if (state.status === 'QUEUED') state.status = 'PROCESSING';
    else if (state.status === 'PROCESSING') {
      state.status = state.willFail ? 'FAILED' : 'READY';
    }
    // The mobile encode moves on its own, whatever the Gumlet side just did.
    advanceMobile(state);

    return ok(
      res,
      videoDetail(
        videoId,
        state.status,
        state.status === 'FAILED'
          ? state.gumletRejected
            ? 'Gumlet rejected the source: unsupported codec'
            : 'ffmpeg exited with code 1: no audio stream'
          : null,
        state.mobile ? { mobileState: { ...state.mobile } } : {},
      ),
    );
  }

  const retryVideo = /^\/videos\/([^/]+)\/retry$/.exec(path);
  if (retryVideo && method === 'POST') {
    const videoId = retryVideo[1];
    control.pipelineCalls.gumletRetry += 1;
    // Retrying clears the armed failure, so the recovery path is reachable.
    // The MOBILE state is carried over untouched: this endpoint retries the
    // Gumlet/web side only.
    const previous = control.videos.get(videoId);
    control.videos.set(videoId, {
      status: 'QUEUED',
      polls: 0,
      willFail: false,
      completed: true,
      mobile: previous?.mobile,
    });
    return ok(res, { videoId, status: 'QUEUED', jobId: 'job-2', provider: 'gumlet' });
  }

  // The mobile pipeline's own retry. It changes the mobile state and nothing
  // else; the Gumlet status of the video is left exactly as it was.
  const retryMobile = /^\/videos\/([^/]+)\/mobile\/retry$/.exec(path);
  if (retryMobile && method === 'POST') {
    const videoId = retryMobile[1];
    control.pipelineCalls.mobileRetry += 1;
    const state = control.videos.get(videoId);
    if (!state) return fail(res, 404, 'NOT_FOUND', 'Video not found');
    const mobile = state.mobile ?? { status: 'NONE', attempts: 0 };
    if (mobile.status === 'QUEUED' || mobile.status === 'PROCESSING') {
      return ok(res, { videoId, jobId: 'mobile-hls:stub', alreadyQueued: true, enqueued: true, workerOnline: !control.mobileWorkerOffline });
    }
    if (mobile.status === 'READY') {
      return fail(res, 409, 'INVALID_STATE', 'This video is already processed for mobile. There is nothing to retry.');
    }
    state.mobile = { status: 'QUEUED', willFail: false, attempts: (mobile.attempts ?? 0) + 1 };
    return ok(res, { videoId, jobId: 'mobile-hls:stub', alreadyQueued: false, enqueued: true, workerOnline: !control.mobileWorkerOffline });
  }

  const gumletStatus = /^\/videos\/([^/]+)\/gumlet\/status$/.exec(path);
  if (gumletStatus && method === 'GET') {
    const videoId = gumletStatus[1];
    const state = control.videos.get(videoId);
    const status = state?.status ?? 'UPLOADING';
    // A provider asset exists only once the video is far enough along. The
    // panel's wording depends on this distinction, so the stub keeps it.
    const hasAsset = status === 'READY';
    return ok(res, {
      assetId: hasAsset ? `asset-${videoId}` : null,
      gumletStatus: hasAsset ? 'ready' : null,
      videoStatus: status,
      error: null,
      playable: hasAsset,
    });
  }

  // The authoring view the content tab reads, in the shape the real
  // SectionsService.listForCourse returns: every non-deleted lecture with its
  // status, live video and video count. It carries the lifecycle changes made
  // through PATCH/DELETE below, so a test can see a lecture archive and come
  // back.
  const staffSections = /^\/admin\/courses\/([^/]+)\/sections$/.exec(path);
  if (staffSections && method === 'GET') {
    const courseId = staffSections[1];
    const lessons = [
      {
        id: 'les-1',
        sectionId: 'sec-1',
        courseId,
        title: 'Skeletal system',
        description: null,
        kind: 'VIDEO',
        sortOrder: 1,
        status: 'PUBLISHED',
        isPreview: false,
        durationSeconds: 1830,
        attachmentCount: 0,
        video: {
          id: 'vid-1',
          status: 'READY',
          mobileStatus: 'READY',
          durationSeconds: 1830,
          processingError: null,
        },
      },
      {
        id: 'les-2',
        sectionId: 'sec-1',
        courseId,
        title: 'Muscles of the forearm',
        description: null,
        kind: 'VIDEO',
        sortOrder: 2,
        status: 'DRAFT',
        isPreview: false,
        durationSeconds: 0,
        attachmentCount: 0,
        video: null,
      },
    ]
      .filter((lesson) => !control.deletedLessons.has(lesson.id))
      .map((lesson) => {
        const live =
          lesson.video && !control.deletedVideos.has(lesson.video.id) ? lesson.video : null;
        // Web (`status`) and mobile (`mobileStatus`) are set independently.
        const override = control.lessonVideoState.get(lesson.id);
        let video = live;
        if (live && override) {
          video = { ...live, status: override.status, mobileStatus: override.mobileStatus };
          if (override.mobileStatus === undefined) delete video.mobileStatus;
        }
        return {
          ...lesson,
          title: control.lessonTitles.get(lesson.id) ?? lesson.title,
          status: control.lessonStatus.get(lesson.id) ?? lesson.status,
          video,
          videoCount: video ? 1 : 0,
          // Counted from the lecture's own documents, as the API's `_count`
          // does — so adding or removing one is visible on the next refetch.
          attachmentCount: [...control.attachments.values()].filter(
            (row) => row.lessonId === lesson.id,
          ).length,
        };
      });
    return ok(res, [
      {
        id: 'sec-1',
        courseId,
        title: 'Week 1',
        sortOrder: 1,
        status: 'PUBLISHED',
        unlocksAt: null,
        _count: { lessons: lessons.length },
        lessons,
      },
      {
        id: 'sec-2',
        courseId,
        title: 'Week 2',
        sortOrder: 2,
        status: 'PUBLISHED',
        unlocksAt: null,
        _count: { lessons: 0 },
        lessons: [],
      },
    ]);
  }

  // --- lecture lifecycle ----------------------------------------------------
  const lessonById = /^\/admin\/lessons\/([^/]+)$/.exec(path);
  if (lessonById && method === 'PATCH') {
    const body = await readBody(req);
    const allowed = ['DRAFT', 'PUBLISHED', 'HIDDEN', 'ARCHIVED'];
    if (body.status !== undefined && !allowed.includes(body.status)) {
      return fail(res, 422, 'VALIDATION_ERROR', 'status must be a valid ContentStatus');
    }
    // A rename, validated as the API does: 1–200 characters, stored trimmed,
    // blank refused.
    if (body.title !== undefined) {
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (title.length === 0 || body.title.length > 200) {
        return fail(res, 422, 'VALIDATION_ERROR', 'title must not be empty');
      }
      control.lessonTitles.set(lessonById[1], title);
    }
    if (body.status) control.lessonStatus.set(lessonById[1], body.status);
    return ok(res, {
      id: lessonById[1],
      status: body.status,
      title: control.lessonTitles.get(lessonById[1]),
    });
  }
  if (lessonById && method === 'DELETE') {
    control.deletedLessons.add(lessonById[1]);
    return ok(res, { ok: true, preservedWatchRecords: 0 });
  }

  const videoById = /^\/videos\/([^/]+)$/.exec(path);
  if (videoById && method === 'DELETE') {
    control.videoDeleteLessonIds.push(url.searchParams.get('lessonId'));
    control.deletedVideos.add(videoById[1]);
    control.videos.delete(videoById[1]);
    return ok(res, { ok: true });
  }

  // --- course lifecycle, validated the way the real DTOs validate ---------
  // The stub used to accept any body here, which is how "archive sends {}"
  // passed every test while the real API answered 422.
  const lifecycle = /^\/admin\/courses\/([^/]+)\/(publish|unpublish|archive|restore)$/.exec(path);
  if (lifecycle && method === 'POST') {
    const body = await readBody(req);
    const [, courseId, action] = lifecycle;
    if (action === 'archive' && (typeof body.reason !== 'string' || body.reason.trim().length < 3)) {
      return fail(res, 422, 'VALIDATION_ERROR', 'reason must be longer than or equal to 3 characters');
    }
    if (action === 'unpublish' && !['DRAFT', 'HIDDEN', 'SUSPENDED'].includes(body.status)) {
      return fail(res, 422, 'VALIDATION_ERROR', 'status must be one of DRAFT, HIDDEN, SUSPENDED');
    }
    const next = { publish: 'PUBLISHED', unpublish: body.status, archive: 'ARCHIVED', restore: 'DRAFT' }[action];
    control.courseStatus.set(courseId, next);
    return ok(res, { id: courseId, status: next });
  }

  const courseDelete = /^\/admin\/courses\/([^/]+)$/.exec(path);
  if (courseDelete && method === 'DELETE') {
    const body = await readBody(req);
    if (typeof body.reason !== 'string' || body.reason.trim().length < 3) {
      return fail(res, 422, 'VALIDATION_ERROR', 'reason must be longer than or equal to 3 characters');
    }
    const course = COURSES.find((c) => c.id === courseDelete[1]);
    const status = control.courseStatus.get(courseDelete[1]) ?? course?.status;
    if (status === 'PUBLISHED') {
      return fail(res, 409, 'INVALID_STATE', 'A published course cannot be deleted. Hide or archive it first.');
    }
    control.deletedCourses.add(courseDelete[1]);
    return ok(res, { id: courseDelete[1], deleted: true, mode: 'soft', revokedCodes: 2 });
  }

  // --- accounts --------------------------------------------------------------
  const userDelete = /^\/admin\/users\/([^/]+)$/.exec(path);
  if (userDelete && method === 'DELETE') {
    const body = await readBody(req);
    if (typeof body.reason !== 'string' || body.reason.trim().length < 3) {
      return fail(res, 422, 'VALIDATION_ERROR', 'reason must be longer than or equal to 3 characters');
    }
    control.deletedUsers.add(userDelete[1]);
    return ok(res, { ok: true });
  }

  // --- device change requests ---------------------------------------------
  // "Clear device binding" in the student drawer. The body's reason becomes the
  // audit note, so the suite reads back exactly what the dashboard sent.
  const resetBinding = /^\/admin\/devices\/users\/([^/]+)\/reset-binding$/.exec(path);
  if (resetBinding && method === 'POST') {
    const body = await readBody(req);
    lastRequest.resetBinding = { userId: resetBinding[1], body };
    return ok(res, { ok: true, revoked: 1, cancelledRequests: 0 });
  }
  if (path === '/admin/devices/change-requests' && method === 'GET') {
    return page(res, control.deviceRequests.filter((r) => r.status === 'PENDING'));
  }
  const review = /^\/admin\/devices\/change-requests\/([^/]+)\/(approve|reject)$/.exec(path);
  if (review && method === 'POST') {
    const row = control.deviceRequests.find((r) => r.id === review[1]);
    if (!row) return fail(res, 404, 'NOT_FOUND', 'No such request');
    row.status = review[2] === 'approve' ? 'APPROVED' : 'REJECTED';
    return ok(res, { id: row.id, status: row.status });
  }

  // --- course parts (staff, scoped per course by the real backend) --------
  if (/^\/admin\/courses\/[^/]+\/parts(\/default)?$/.test(path)) return ok(res, COURSE_PARTS);
  if (/^\/admin\/courses\/[^/]+\/parts\/order$/.test(path)) return ok(res, COURSE_PARTS);
  if (/^\/admin\/course-parts\/[^/]+(\/sections)?$/.test(path)) return ok(res, COURSE_PARTS);

  if (path === '/admin/part-purchases') {
    return send(res, 200, {
      success: true,
      data: { items: PART_PURCHASES.items, meta: metaFor(PART_PURCHASES.items), totals: PART_PURCHASES.totals },
    });
  }

  // --- library (admin only) -----------------------------------------------
  //
  // Material status is held in `control.materialStatus` rather than baked into
  // the fixture, because publishing is a round trip: the dashboard PATCHes a
  // status and then re-reads the material. A constant fixture would answer
  // PUBLISHED before the PATCH and hide a client that never sent one.
  if (path === '/admin/library/materials' && method === 'GET') {
    return page(
      res,
      LIBRARY_MATERIALS.map((m) =>
        m.id === 'mat-1' ? { ...m, status: control.materialStatus } : m,
      ),
    );
  }
  if (path === '/admin/library/materials' && method === 'POST') {
    // A new material is DRAFT, exactly as `@default(DRAFT)` makes it.
    return ok(res, { ...LIBRARY_MATERIAL_DETAIL, id: 'mat-new', status: 'DRAFT' });
  }
  if (path === '/admin/library/purchases') {
    return send(res, 200, {
      success: true,
      data: { items: LIBRARY_PURCHASES.items, meta: metaFor(LIBRARY_PURCHASES.items), totals: LIBRARY_PURCHASES.totals },
    });
  }
  if (/^\/admin\/library\/materials\/[^/]+\/parts$/.test(path) && method === 'POST') {
    lastRequest.libraryPart = await readBody(req);
    return ok(res, LIBRARY_MATERIAL_DETAIL);
  }

  const materialDetail = /^\/admin\/library\/materials\/([^/]+)$/.exec(path);
  if (materialDetail && method === 'PATCH') {
    const body = await readBody(req);
    lastRequest.materialPatch = body;
    // Only `status` and `coverKey` are modelled here; the real service
    // persists the whole patch. What matters for these tests is that what the
    // dashboard sent is what the next read returns.
    if (body.status) control.materialStatus = body.status;
    if ('coverKey' in body) control.materialCoverKey = body.coverKey ?? null;
    return ok(res, materialDetailNow());
  }

  if (/^\/admin\/library\/materials\/[^/]+(\/parts)?$/.test(path)) {
    return ok(res, materialDetailNow());
  }
  if (/^\/admin\/library\/(parts|packages)(\/[^/]+)?$/.test(path)) {
    return ok(res, LIBRARY_MATERIAL_DETAIL);
  }

  // --- announcements (admin only) -----------------------------------------
  // `preview` is matched before `:id`, exactly as the real controller orders
  // its routes.
  if (path === '/admin/announcements/preview' && method === 'POST') {
    const body = await readBody(req);
    return ok(res, previewAudience(body.audience ?? {}));
  }

  if (path === '/admin/announcements' && method === 'GET') {
    const status = url.searchParams.get('status');
    return page(res, status ? ANNOUNCEMENTS.filter((a) => a.status === status) : ANNOUNCEMENTS);
  }

  if (path === '/admin/announcements' && method === 'POST') {
    const body = await readBody(req);
    return ok(res, { ...ANNOUNCEMENTS[0], id: 'ann-new', title: body.title ?? 'New' });
  }

  const sendNow = /^\/admin\/announcements\/([^/]+)\/send-now$/.exec(path);
  if (sendNow && method === 'POST') {
    return ok(res, {
      announcementId: sendNow[1],
      occurrenceAt: '2026-09-20T16:00:00.000Z',
      recipients: 120,
      created: 120,
    });
  }

  const announcement = /^\/admin\/announcements\/([^/]+)$/.exec(path);
  if (announcement) {
    const row = ANNOUNCEMENTS.find((a) => a.id === announcement[1]) ?? ANNOUNCEMENTS[0];

    if (method === 'PATCH') {
      // Mirrors the real refusal: once it has sent, the text is what people
      // received and editing it would make the record disagree with them.
      if (row.occurrenceCount > 0) {
        return fail(
          res,
          409,
          'ANNOUNCEMENT_NOT_EDITABLE',
          `Already sent ${row.occurrenceCount} time(s). Cancel it and create a new one.`,
        );
      }
      return ok(res, row);
    }

    if (method === 'DELETE') return ok(res, { ...row, status: 'CANCELLED', nextOccurrenceAt: null });

    return ok(res, {
      ...row,
      dispatches: ANNOUNCEMENT_DISPATCHES.filter((d) => d.announcementId === row.id),
      _count: { notifications: row._count.notifications },
    });
  }

  if (path === '/admin/codes') return page(res, CODES);
  if (path === '/admin/code-batches') return page(res, CODE_BATCHES);
  if (path === '/admin/users') {
    control.lastUsersQuery = Object.fromEntries(url.searchParams.entries());
    return page(
      res,
      [
        {
          id: 'stu-1',
          fullName: 'Sara Student',
          phone: '01000000004',
          email: null,
          gender: 'FEMALE',
          role: 'STUDENT',
          status: 'ACTIVE',
          avatarUrl: null,
          lastLoginAt: null,
          createdAt: '2026-01-05T00:00:00.000Z',
          university: null,
          faculty: null,
          department: null,
          academicYear: null,
        },
      ].filter((row) => !control.deletedUsers.has(row.id)),
    );
  }
  if (path === '/admin/users/teachers') {
    return page(
      res,
      [
        {
          id: 'tea-2',
          fullName: 'Hany Teacher',
          phone: '01000000006',
          email: null,
          gender: 'MALE',
          status: 'ACTIVE',
          avatarUrl: null,
          title: 'Lecturer',
          bio: null,
          isPublic: true,
          courseCount: 0,
          publishedCourseCount: 0,
          studentCount: 0,
          lastLoginAt: null,
          createdAt: '2026-01-05T00:00:00.000Z',
        },
      ].filter((row) => !control.deletedUsers.has(row.id)),
    );
  }
  if (path === '/admin/enrollments') {
    // Course-1's students, so the Students tab has rows to act on. Every other
    // query (another course, one student's enrollments) stays empty, as it
    // always was here.
    if (url.searchParams.get('courseId') !== 'course-1') return page(res, []);
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    return page(
      res,
      ENROLLMENTS.map(({ paymentIds, ...row }) => ({
        ...row,
        state: control.enrollmentState.get(row.id) ?? row.state,
        payments: (paymentIds ?? []).map((id) => {
          const p = control.payments.get(id);
          return {
            id,
            amount: egp(p.amount),
            currency: p.currency,
            paidAt: p.paidAt,
            status: paymentStatus(p),
            provider: p.provider,
            refundedAmount: egp(p.refunded),
            // As the API: refund state beside the payment status, which stays
            // PAID while a refund is only pending.
            ...refundStateOf(p),
          };
        }),
      })).filter((row) => !q || row.user.fullName.toLowerCase().includes(q)),
    );
  }

  // --- refunds, validated as the API validates them --------------------------
  const refundSummaryPath = /^\/admin\/payments\/([^/]+)\/refunds$/.exec(path);
  if (refundSummaryPath && method === 'GET') {
    if (user.role !== 'ADMIN' && user.role !== 'MASTER') {
      return fail(res, 403, 'INSUFFICIENT_ROLE', 'Only administrators can refund payments');
    }
    const p = control.payments.get(refundSummaryPath[1]);
    if (!p) return fail(res, 404, 'NOT_FOUND', 'Payment not found');
    return ok(res, refundSummary(p));
  }

  const refundPath = /^\/admin\/payments\/([^/]+)\/refund$/.exec(path);
  if (refundPath && method === 'POST') {
    const body = await readBody(req);
    if (user.role !== 'ADMIN' && user.role !== 'MASTER') {
      return fail(res, 403, 'INSUFFICIENT_ROLE', 'Only administrators can refund payments');
    }
    const p = control.payments.get(refundPath[1]);
    if (!p) return fail(res, 404, 'NOT_FOUND', 'Payment not found');
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(body.idempotencyKey ?? '')) {
      return fail(res, 422, 'VALIDATION_ERROR', 'idempotencyKey is invalid');
    }
    if (!['FULL', 'PARTIAL'].includes(body.type)) {
      return fail(res, 422, 'VALIDATION_ERROR', 'type must be FULL or PARTIAL');
    }
    const completion = body.completion ?? 'IMMEDIATE';
    if (!['IMMEDIATE', 'PENDING'].includes(completion)) {
      return fail(res, 422, 'VALIDATION_ERROR', 'completion must be IMMEDIATE or PENDING');
    }
    // As the API: an immediate (completed) refund needs the admin's explicit
    // statement that the money was returned; the platform sends none.
    if (completion === 'IMMEDIATE' && body.confirmMoneyReturned !== true) {
      return fail(res, 422, 'VALIDATION_ERROR', 'Confirm that the money has actually been returned to the student.');
    }
    const fingerprint = JSON.stringify([p.id, body.type, body.amount ?? null, completion]);
    const seen = control.refundKeys.get(body.idempotencyKey);
    if (seen) {
      if (seen.fingerprint !== fingerprint) {
        return fail(res, 409, 'INVALID_STATE', 'This refund request id was already used for a different refund.');
      }
      return ok(res, { ...seen.body, replayed: true });
    }
    const { payment: s } = refundSummary(p);
    const refundable = Math.round(s.refundableAmount * 100);
    let amount = refundable;
    if (body.type === 'PARTIAL') {
      const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(body.amount ?? ''));
      if (!m) return fail(res, 422, 'VALIDATION_ERROR', 'amount must be a positive amount with at most 2 decimal places');
      amount = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
      if (amount <= 0) return fail(res, 422, 'VALIDATION_ERROR', 'amount must be greater than 0');
    } else if (body.amount !== undefined) {
      return fail(res, 422, 'VALIDATION_ERROR', 'amount is only sent for a partial refund');
    }
    if (refundable <= 0) return fail(res, 409, 'INVALID_STATE', 'This payment has already been fully refunded.');
    if (amount > refundable) {
      return fail(res, 422, 'VALIDATION_ERROR', `amount must not exceed the refundable balance of ${piastresText(refundable)} EGP`);
    }
    const immediate = completion === 'IMMEDIATE';
    const refund = {
      id: `ref-${p.refunds.length + 1}-${p.id}`,
      amount,
      currency: p.currency,
      status: immediate ? 'SUCCEEDED' : 'PENDING',
      completionMethod: immediate ? completionMethodFor(p) : null,
      reference: null,
      reason: body.reason ?? null,
      createdAt: new Date().toISOString(),
      resolvedAt: immediate ? new Date().toISOString() : null,
    };
    p.refunds.push(refund);
    if (immediate) p.refunded += amount;
    // Every refund request revokes access to the course.
    const alreadyRevoked = (control.enrollmentState.get(p.enrollmentId) ?? 'ACTIVE') === 'REVOKED';
    control.enrollmentState.set(p.enrollmentId, 'REVOKED');
    const responseBody = {
      refund: { ...refund, amount: egp(amount) },
      platformTransferredMoney: false,
      access: { enrollmentId: p.enrollmentId, revoked: true, alreadyRevoked, cancelledPayments: 0 },
      summary: refundSummary(p),
    };
    control.refundKeys.set(body.idempotencyKey, { fingerprint, body: responseBody });
    return ok(res, { ...responseBody, replayed: false });
  }

  const resolveRefund = /^\/admin\/payments\/([^/]+)\/refunds\/([^/]+)\/(complete|fail)$/.exec(path);
  if (resolveRefund && method === 'POST') {
    const body = await readBody(req);
    if (user.role !== 'ADMIN' && user.role !== 'MASTER') {
      return fail(res, 403, 'INSUFFICIENT_ROLE', 'Only administrators can refund payments');
    }
    const [, paymentId, refundId, outcome] = resolveRefund;
    const p = control.payments.get(paymentId);
    const refund = p?.refunds.find((r) => r.id === refundId);
    if (!refund) return fail(res, 404, 'NOT_FOUND', 'Refund request not found');
    if (outcome === 'complete' && body.confirmMoneyReturned !== true) {
      return fail(res, 422, 'VALIDATION_ERROR', 'Confirm that the money has actually been returned to the student.');
    }
    if (outcome === 'fail' && (typeof body.reason !== 'string' || body.reason.trim().length < 3)) {
      return fail(res, 422, 'VALIDATION_ERROR', 'reason must be at least 3 characters');
    }
    if (refund.status !== 'PENDING') {
      const same = (outcome === 'complete') === (refund.status === 'SUCCEEDED');
      if (!same) return fail(res, 409, 'INVALID_STATE', 'This refund request is already resolved.');
    } else if (outcome === 'complete') {
      refund.status = 'SUCCEEDED';
      refund.completionMethod = completionMethodFor(p);
      refund.reference = typeof body.reference === 'string' && body.reference.trim() ? body.reference.trim() : null;
      refund.resolvedAt = new Date().toISOString();
      p.refunded += refund.amount;
    } else {
      refund.status = 'FAILED';
      refund.resolvedAt = new Date().toISOString();
    }
    return ok(res, { refund: { ...refund, amount: egp(refund.amount) }, summary: refundSummary(p), replayed: false });
  }

  // Remove from course. Mirrors the API: administrators only, a reason of
  // 3–500 characters, an enrollment that must belong to the course named, and
  // an idempotent repeat that reports `alreadyRemoved` and changes nothing.
  const revokeEnrollment = /^\/admin\/enrollments\/([^/]+)\/revoke$/.exec(path);
  if (revokeEnrollment && method === 'POST') {
    const body = await readBody(req);
    if (user.role !== 'ADMIN' && user.role !== 'MASTER') {
      return fail(res, 403, 'INSUFFICIENT_ROLE', 'Only administrators can remove a student from a course');
    }
    if (typeof body.reason !== 'string' || body.reason.trim().length < 3) {
      return fail(res, 422, 'VALIDATION_ERROR', 'reason must be longer than or equal to 3 characters');
    }
    const row = ENROLLMENTS.find((e) => e.id === revokeEnrollment[1]);
    if (!row || (body.courseId && body.courseId !== row.course.id)) {
      return fail(res, 404, 'NOT_FOUND', 'Enrollment not found');
    }
    const alreadyRemoved = (control.enrollmentState.get(row.id) ?? row.state) === 'REVOKED';
    control.enrollmentState.set(row.id, 'REVOKED');
    return ok(res, {
      ok: true,
      enrollmentId: row.id,
      userId: row.user.id,
      courseId: row.course.id,
      state: 'REVOKED',
      alreadyRemoved,
      cancelledPayments: alreadyRemoved ? 0 : 1,
      revokedPartEntitlements: 0,
      removedSectionGrants: 0,
      revokedPlaybackTickets: 0,
      retained: { paidPayments: 0, codeRedemptions: 1 },
    });
  }

  // Lecture viewers: the report object the API returns — `lesson` and
  // `summary` beside the paginated `items`/`meta`.
  const lessonViewers = /^\/analytics\/lessons\/([^/]+)\/students$/.exec(path);
  if (lessonViewers && method === 'GET') {
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    const pageNo = Number(url.searchParams.get('page') ?? '1');
    const size = Number(url.searchParams.get('pageSize') ?? '20');
    const all = LESSON_VIEWERS.filter(
      (row) => !q || row.student.fullName.toLowerCase().includes(q) || row.student.phone.includes(q),
    );
    const total = all.length;
    return ok(res, {
      lesson: {
        id: lessonViewers[1],
        title: 'Skeletal system',
        courseId: 'course-1',
        courseTitle: 'Anatomy I',
        videoId: 'vid-1',
        durationSeconds: 1830,
        completionRule: { type: 'WATCH_PERCENT', threshold: 85 },
      },
      summary: {
        viewers: LESSON_VIEWERS.length,
        completed: LESSON_VIEWERS.filter((row) => row.completed).length,
        averagePercent: 70,
        totalWatchSeconds: 2400,
      },
      items: all.slice((pageNo - 1) * size, pageNo * size),
      meta: {
        page: pageNo,
        pageSize: size,
        total,
        totalPages: Math.max(1, Math.ceil(total / size)),
        hasNext: pageNo * size < total,
        hasPrevious: pageNo > 1,
      },
    });
  }

  if (path === '/admin/support/tickets') return page(res, []);
  if (path === '/admin/support/counters') {
    return ok(res, { open: 4, pending: 2, resolved: 10, closed: 5, unread: 3, total: 21 });
  }
  if (path === '/audit') return page(res, []);
  if (path === '/audit/logins') return page(res, []);
  if (path === '/catalog/universities') return ok(res, []);
  if (path === '/catalog/academic-years') return ok(res, []);
  /*
   * The academic-system configuration. Returned as a well-formed but empty
   * shape rather than left to 404: this is the screen the Academic Structure
   * panel reads, and a 404 here renders an error state on a page that is
   * otherwise fine, which turns every catalog test into a false failure.
   *
   * `academic-systems` is deliberately NOT stubbed with real rows. A test that
   * needs universities, colleges or overrides installs its own `page.route`
   * handler, which takes precedence over this one — that is how the inheritance
   * and override behaviour is asserted without pinning the stub to one shape.
   */
  if (path === '/catalog/academic-systems') return ok(res, { universities: [], faculties: [] });
  if (path === '/catalog/academic-structures') return ok(res, []);
  if (path === '/catalog/academic-selection') return ok(res, { academicSystem: null, academicYears: [] });
  if (path === '/catalog/tree') return ok(res, { universities: [], academicYears: [] });
  if (path === '/subjects') return ok(res, []);

  if (path === '/admin/settings') {
    if (method === 'PUT') return ok(res, { keys: Object.keys(SETTINGS), settings: SETTINGS });
    return ok(res, { keys: Object.keys(SETTINGS), settings: SETTINGS });
  }

  if (path === '/meta/app-config') {
    return ok(res, {
      environment: 'test',
      features: {},
      teacher: {
        canDeleteLectures: false,
        canDeleteVideos: false,
        canEditVideoUrls: false,
        canEditCoursePrices: false,
      },
    });
  }

  return fail(res, 404, 'NOT_FOUND', `Stub API has no route for ${method} ${path}`);
});

server.listen(PORT, () => {
  process.stdout.write(`stub api listening on ${PORT}\n`);
});
