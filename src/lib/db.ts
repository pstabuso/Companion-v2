import { PROBLEM_MAP } from './catalog';
import {
  buildCsv,
  evaluateTicketEscalations,
  formatManilaDateTime,
  generateDocumentRef,
  generateQrPayload,
  getEventEndTimeMs,
  parseParticipantCsv,
  sortAuditNewestFirst,
  validateEventSetup,
  verifyDocumentRefSignature,
  verifyQrPayload,
} from './rules';
import { createSeedState } from './seed';
import { queueCalendarSync } from './calendarSync';
import {
  EVENT_UPDATE_BATCH_WINDOW_MS,
  EVENT_UPDATE_UNSEEN_EMAIL_DELAY_MS,
  buildEventUpdateSummary,
  buildSimulatedEmailBody,
  computeEventDiffs,
  formatEventUpdateBodyLines,
  groupDiffsByVisibility,
  inferUpdateType,
  mergeBatchDiffs,
  visibilityToAudience,
} from './eventUpdates';
import {
  ROLE_LABEL,
  ROLE_RANK,
  type AppState,
  type Broadcast,
  type BroadcastAudience,
  type Budget,
  type ChatMessage,
  type CommitteeCode,
  type DocumentKind,
  type EventChangeDiff,
  type EventInfo,
  type EventUpdate,
  type EventUpdateAudience,
  type EventUpdateChannel,
  type EventUpdateType,
  type EventVersionSnapshot,
  type Guest,
  type GuestStatus,
  type Invite,
  type IssuedDocument,
  type NotificationItem,
  type Person,
  type Priority,
  type Receipt,
  type Role,
  type ScheduleSegment,
  type SimulatedEmail,
  type SimulatedTelegramMessage,
  type Ticket,
} from './types';

// PROTOTYPE STORAGE NOTE:
// This browser-only prototype persists data in localStorage, which users can inspect via DevTools.
// In production, replace db.ts with a server-side database (e.g. Postgres/Firestore) behind
// authenticated API routes, row-level security, encrypted storage, and server-side audit logging.
const STORAGE_KEY = 'companion_event_assistant_v1';

// In-memory cache + listener pattern (works identically in Node tests without localStorage!)
let memoryState: AppState | null = null;
let isIsolatedSandbox = false;
const listeners = new Set<() => void>();

function hasStorage(): boolean {
  try {
    return typeof window !== 'undefined' && Boolean(window.localStorage);
  } catch {
    return false;
  }
}

export function loadState(): AppState {
  if (memoryState) return memoryState;
  if (hasStorage()) {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as AppState;
        if (parsed && parsed.version === 1 && parsed.event && Array.isArray(parsed.people)) {
          // Preserve anchorRealMs & anchorDemoMs across reloads so the demo clock never jumps backward!
          if (!parsed.demoClock || typeof parsed.demoClock.anchorDemoMs !== 'number') {
            parsed.demoClock = createSeedState().demoClock;
          } else if (typeof parsed.demoClock.anchorRealMs !== 'number') {
            parsed.demoClock.anchorRealMs = Date.now();
          }
          parsed.auditLog = sortAuditNewestFirst(parsed.auditLog ?? []);
          memoryState = parsed;
          return memoryState;
        }
      }
    } catch {
      // fall through to seed
    }
  }
  memoryState = createSeedState();
  persistState(memoryState);
  return memoryState;
}

function persistState(state: AppState): void {
  memoryState = state;
  if (isIsolatedSandbox) return;
  if (hasStorage()) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // quota full fallback: keep in memory
    }
  }
  listeners.forEach((fn) => fn());
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetDemoData(actor?: Person): AppState {
  const next = createSeedState();
  if (actor) {
    next.auditLog.unshift({
      id: makeId('a'),
      at: new Date(getDemoNowMs(next)).toISOString(),
      actorId: actor.id,
      actorName: actor.fullName,
      action: 'DEMO_RESET',
      details: 'Reset all demo data back to initial seed state.',
    });
  }
  persistState(next);
  return next;
}

function makeId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36).slice(-4)}`;
}

// --- Demo Clock ---
export function getDemoNowMs(state: AppState = loadState(), realNowMs = Date.now()): number {
  const dc = state.demoClock;
  const elapsedReal = Math.max(0, realNowMs - dc.anchorRealMs);
  return dc.anchorDemoMs + elapsedReal * dc.speed;
}

export function getDemoNowIso(state: AppState = loadState()): string {
  return new Date(getDemoNowMs(state)).toISOString();
}

export function setDemoClockTime(targetMs: number): AppState {
  const state = loadState();
  const next: AppState = {
    ...state,
    demoClock: {
      ...state.demoClock,
      anchorDemoMs: targetMs,
      anchorRealMs: Date.now(),
    },
  };
  persistState(next);
  return runEscalationTick();
}

export function setDemoClockSpeed(speed: 1 | 10 | 60): AppState {
  const state = loadState();
  const currentDemo = getDemoNowMs(state);
  const next: AppState = {
    ...state,
    demoClock: {
      ...state.demoClock,
      speed,
      anchorDemoMs: currentDemo,
      anchorRealMs: Date.now(),
    },
  };
  persistState(next);
  return next;
}

export function advanceDemoClockMinutes(minutes: number): AppState {
  const state = loadState();
  return setDemoClockTime(getDemoNowMs(state) + minutes * 60000);
}

export function advanceDemoClockDays(days: number): AppState {
  return advanceDemoClockMinutes(days * 24 * 60);
}

// --- Audit & Notification Helpers ---
// Audit log records metadata ONLY: WHO (actorId/actorName), WHAT (action), WHICH (ticket/doc ref), WHEN (at).
// NEVER write personal data values, chat text, or safety report content into audit details.
function pushAudit(state: AppState, actor: { id: string; fullName: string }, action: string, details: string): void {
  state.auditLog = sortAuditNewestFirst([
    {
      id: makeId('a'),
      at: getDemoNowIso(state),
      actorId: actor.id,
      actorName: actor.fullName,
      action,
      details,
    },
    ...state.auditLog,
  ]);
}

export function logAuditEvent(actor: { id: string; fullName: string }, action: string, details: string): void {
  const state = loadState();
  const next: AppState = { ...state };
  pushAudit(next, actor, action, details);
  persistState(next);
}

function pushNotification(
  state: AppState,
  userId: string,
  title: string,
  body: string,
  opts?: {
    channel?: 'in-app' | 'email';
    linkScreen?: string;
    linkEntityId?: string;
    eventUpdateId?: string;
    urgent?: boolean;
  },
): void {
  state.notifications.unshift({
    id: makeId('n'),
    userId,
    title,
    body,
    channel: opts?.channel ?? 'in-app',
    createdAt: getDemoNowIso(state),
    read: false,
    linkScreen: opts?.linkScreen,
    linkEntityId: opts?.linkEntityId,
    eventUpdateId: opts?.eventUpdateId,
    urgent: opts?.urgent,
  });
}

// --- Simulated Channel Delivery Hooks ---
// PRODUCTION NOTE: Replace sendEmail() with a real transactional email service (e.g. Postmark/SES/Resend)
// called strictly from the backend server — NEVER from browser client code.
// Sends ONE email per recipient (no visible recipient list / CC / BCC leaks).
export function sendEmail(
  state: AppState,
  recipient: Person,
  opts: {
    subject: string;
    body: string;
    eventUpdateId?: string;
    reason: SimulatedEmail['reason'];
  },
): SimulatedEmail | null {
  if (!recipient.email || recipient.deidentified) return null;
  const email: SimulatedEmail = {
    id: makeId('em'),
    toEmail: recipient.email,
    toPersonId: recipient.id,
    subject: opts.subject,
    body: opts.body,
    status: 'Simulated',
    createdAt: getDemoNowIso(state),
    eventUpdateId: opts.eventUpdateId,
    reason: opts.reason,
  };
  if (!state.emailOutbox) state.emailOutbox = [];
  state.emailOutbox = [email, ...state.emailOutbox];
  return email;
}

// PRODUCTION NOTE: Replace sendTelegram() with a server-side Telegram Bot API call for linked accounts.
export function sendTelegram(
  state: AppState,
  recipient: Person,
  opts: { text: string; eventUpdateId?: string },
): SimulatedTelegramMessage | null {
  if (!recipient.telegramHandle || recipient.deidentified) return null;
  const msg: SimulatedTelegramMessage = {
    id: makeId('tg'),
    personId: recipient.id,
    telegramHandle: recipient.telegramHandle,
    text: opts.text,
    status: 'Simulated',
    createdAt: getDemoNowIso(state),
    eventUpdateId: opts.eventUpdateId,
  };
  if (!state.telegramOutbox) state.telegramOutbox = [];
  state.telegramOutbox = [msg, ...state.telegramOutbox];
  return msg;
}

function resolveEventUpdateRecipients(
  state: AppState,
  audience: EventUpdateAudience,
  committee?: CommitteeCode,
): Person[] {
  return state.people.filter((p) => {
    if (p.registrationStatus === 'cancelled' || p.deidentified) return false;
    switch (audience) {
      case 'everyone':
        return true;
      case 'participants':
        return p.role === 'participant';
      case 'staff':
        return p.role !== 'participant';
      case 'checked_in_and_staff':
        return p.role !== 'participant' || isPersonCheckedIn(p.id, state);
      case 'committee':
        return Boolean(committee && p.committee === committee);
    }
  });
}

function deliverEventUpdateIntoState(
  state: AppState,
  update: EventUpdate,
  opts?: { isMerge?: boolean; onlyRecipientIds?: string[]; emailReason?: SimulatedEmail['reason'] },
): { notifiedCount: number; emailCount: number; telegramCount: number } {
  const recipients = resolveEventUpdateRecipients(state, update.audience, update.audienceCommittee).filter(
    (p) => !opts?.onlyRecipientIds || opts.onlyRecipientIds.includes(p.id),
  );
  const changedAtLabel = formatManilaDateTime(update.updatedAt);
  const notifBody = formatEventUpdateBodyLines(update, changedAtLabel);
  const isUrgent = update.type === 'advisory' || update.type === 'cancellation';
  const emailBody = buildSimulatedEmailBody({
    eventName: state.event.name,
    update,
    changedAtDisplay: changedAtLabel,
    privacyContactEmail: state.event.privacyContactEmail || 'dpo@example.edu',
  });
  const emailSubject = `${state.event.name} — Schedule update`;
  const emailSentSet = new Set(update.emailSentToIds ?? []);
  let emailCount = 0;
  let telegramCount = 0;

  if (!opts?.isMerge) {
    update.recipientIds = Array.from(new Set([...(update.recipientIds ?? []), ...recipients.map((r) => r.id)]));
  }

  for (const r of recipients) {
    if (update.channels.includes('in-app')) {
      if (opts?.isMerge) {
        const existingIdx = state.notifications.findIndex(
          (n) => n.userId === r.id && n.eventUpdateId === update.id && n.channel === 'in-app',
        );
        if (existingIdx !== -1) {
          state.notifications[existingIdx] = {
            ...state.notifications[existingIdx],
            title: `Event update: ${update.summary}`,
            body: notifBody,
            createdAt: update.updatedAt,
            read: false,
            urgent: isUrgent,
          };
        } else {
          pushNotification(state, r.id, `Event update: ${update.summary}`, notifBody, {
            channel: 'in-app',
            linkScreen: 'schedule',
            eventUpdateId: update.id,
            urgent: isUrgent,
          });
        }
      } else {
        pushNotification(state, r.id, `Event update: ${update.summary}`, notifBody, {
          channel: 'in-app',
          linkScreen: 'schedule',
          eventUpdateId: update.id,
          urgent: isUrgent,
        });
      }
    }

    const shouldSendEmail =
      update.channels.includes('email') || update.isMajor || opts?.emailReason === 'resend';
    if (shouldSendEmail && (opts?.emailReason === 'resend' || !emailSentSet.has(r.id))) {
      const sent = sendEmail(state, r, {
        subject: emailSubject,
        body: emailBody,
        eventUpdateId: update.id,
        reason: opts?.emailReason ?? (update.source === 'manual' ? 'manual_announcement' : 'major_change'),
      });
      if (sent) {
        emailSentSet.add(r.id);
        emailCount += 1;
      }
    }

    if (update.channels.includes('telegram') && !opts?.isMerge) {
      const tg = sendTelegram(state, r, {
        text: `[${state.event.name}] ${notifBody}`,
        eventUpdateId: update.id,
      });
      if (tg) telegramCount += 1;
    }
  }

  update.emailSentToIds = Array.from(emailSentSet);
  update.telegramSentCount = (update.telegramSentCount ?? 0) + telegramCount;
  return { notifiedCount: recipients.length, emailCount, telegramCount };
}

function recordEventChangesIntoState(
  state: AppState,
  actor: Person,
  prevEvent: EventInfo,
  nextEvent: EventInfo,
  source: EventUpdate['source'],
): { updatesCreated: number; updatesMerged: number; notifiedCount: number; summary: string } {
  const diffs = computeEventDiffs(prevEvent, nextEvent);
  if (diffs.length === 0) {
    return { updatesCreated: 0, updatesMerged: 0, notifiedCount: 0, summary: 'No changes detected.' };
  }

  // Mirror public schedule changes to Google Calendar (via the server + Activepieces).
  // Skipped inside the self-test sandbox so test runs never reach the network.
  if (!isIsolatedSandbox) queueCalendarSync(prevEvent, nextEvent);

  // Save version snapshot for restore history (capped at 20)
  const snapshot: EventVersionSnapshot = {
    id: makeId('ver'),
    at: getDemoNowIso(state),
    actorId: actor.id,
    actorName: actor.fullName,
    label: buildEventUpdateSummary(diffs),
    event: JSON.parse(JSON.stringify(prevEvent)),
  };
  state.eventVersions = [snapshot, ...(state.eventVersions ?? [])].slice(0, 20);
  if (!state.eventUpdates) state.eventUpdates = [];

  const grouped = groupDiffsByVisibility(diffs);
  const nowMs = getDemoNowMs(state);
  const nowIso = new Date(nowMs).toISOString();
  let updatesCreated = 0;
  let updatesMerged = 0;
  let notifiedCount = 0;
  const summaries: string[] = [];

  (['everyone', 'checked_in', 'staff'] as const).forEach((vis) => {
    const groupDiffs = grouped[vis];
    if (groupDiffs.length === 0) return;

    const audience = visibilityToAudience(vis);
    // Batch rapid edits within 2 minutes into ONE update per audience!
    const recentBatchIdx = state.eventUpdates!.findIndex(
      (u) =>
        u.status === 'sent' &&
        u.source !== 'manual' &&
        u.audience === audience &&
        nowMs - new Date(u.createdAt).getTime() <= EVENT_UPDATE_BATCH_WINDOW_MS,
    );

    if (recentBatchIdx !== -1) {
      const existing = state.eventUpdates![recentBatchIdx];
      const mergedDiffs = mergeBatchDiffs(existing.changes, groupDiffs);
      if (mergedDiffs.length === 0) {
        // Edits cancelled each other out back to original value
        state.notifications = state.notifications.filter((n) => n.eventUpdateId !== existing.id);
        state.eventUpdates = state.eventUpdates!.filter((u) => u.id !== existing.id);
        return;
      }
      const nextIsMajor = mergedDiffs.some((d) => Boolean(d.isMajor));
      const nextChannels: EventUpdateChannel[] = nextIsMajor
        ? Array.from(new Set([...existing.channels, 'email']))
        : existing.channels;
      const updated: EventUpdate = {
        ...existing,
        type: inferUpdateType(mergedDiffs),
        summary: buildEventUpdateSummary(mergedDiffs),
        changes: mergedDiffs,
        updatedAt: nowIso,
        isMajor: nextIsMajor,
        channels: nextChannels,
      };
      state.eventUpdates![recentBatchIdx] = updated;
      const res = deliverEventUpdateIntoState(state, updated, { isMerge: true });
      notifiedCount = Math.max(notifiedCount, res.notifiedCount);
      updatesMerged += 1;
      summaries.push(updated.summary);
      return;
    }

    const isMajor = groupDiffs.some((d) => Boolean(d.isMajor));
    const channels: EventUpdateChannel[] = isMajor
      ? ['in-app', 'push', 'email', 'telegram']
      : ['in-app', 'push', 'telegram'];
    const upd: EventUpdate = {
      id: makeId('upd'),
      type: inferUpdateType(groupDiffs),
      summary: buildEventUpdateSummary(groupDiffs),
      changes: groupDiffs,
      audience,
      source,
      createdById: actor.id,
      createdByName: actor.fullName,
      createdAt: nowIso,
      updatedAt: nowIso,
      status: 'sent',
      channels,
      isMajor,
      recipientIds: [],
      seenByIds: [],
      dismissedBannerByIds: [],
      emailSentToIds: [],
    };
    const res = deliverEventUpdateIntoState(state, upd);
    state.eventUpdates = [upd, ...state.eventUpdates!];
    notifiedCount += res.notifiedCount;
    updatesCreated += 1;
    summaries.push(upd.summary);
  });

  return {
    updatesCreated,
    updatesMerged,
    notifiedCount,
    summary: summaries.join(' '),
  };
}

function getOverallHeadIds(state: AppState): string[] {
  return state.people.filter((p) => p.role === 'overall_head').map((p) => p.id);
}

function getCommitteeHeadIds(state: AppState, committee: CommitteeCode): string[] {
  return state.people.filter((p) => p.role === 'head' && p.committee === committee).map((p) => p.id);
}

function getCommitteeStaffIds(state: AppState, committee: CommitteeCode): string[] {
  return state.people
    .filter((p) => p.role !== 'participant' && p.committee === committee)
    .map((p) => p.id);
}

// --- Auth & Simulated Email+Code Login ---
export function getCurrentUser(state: AppState = loadState()): Person | null {
  if (!state.currentUserId) return null;
  return state.people.find((p) => p.id === state.currentUserId) ?? null;
}

export function switchDemoUser(personId: string): { ok: boolean; user?: Person; error?: string } {
  const state = loadState();
  const target = state.people.find((p) => p.id === personId);
  if (!target) return { ok: false, error: 'Account not found.' };
  const next = { ...state, currentUserId: target.id };
  pushAudit(next, target, 'DEMO_SWITCH_USER', `Switched demo view to ${target.fullName} (${ROLE_LABEL[target.role]}${target.committee ? ` · ${target.committee}` : ''}).`);
  persistState(next);
  return { ok: true, user: target };
}

export function logoutUser(): void {
  const state = loadState();
  const user = getCurrentUser(state);
  const next = { ...state, currentUserId: null };
  if (user) pushAudit(next, user, 'LOGOUT', `${user.fullName} logged out.`);
  persistState(next);
}

export function requestLoginCode(emailRaw: string): {
  ok: boolean;
  code?: string;
  expiresAt?: string;
  error?: string;
  notRegistered?: boolean;
} {
  const state = loadState();
  const email = emailRaw.trim().toLowerCase();
  if (!email || !email.includes('@')) {
    return { ok: false, error: 'Enter a valid email address.' };
  }
  const person = state.people.find((p) => p.email.toLowerCase() === email);
  if (!person) {
    return {
      ok: false,
      notRegistered: true,
      error: "You're not registered. Contact Secretariat to be added to the list.",
    };
  }

  const nowMs = getDemoNowMs(state);
  const fifteenMinAgo = nowMs - 15 * 60000;
  const recent = (state.codeRequestLog[email] ?? []).filter(
    (iso) => new Date(iso).getTime() >= fifteenMinAgo,
  );
  if (recent.length >= 3) {
    return {
      ok: false,
      error: 'Too many code requests. Max 3 codes per email every 15 minutes.',
    };
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 10 * 60000).toISOString();

  const next: AppState = {
    ...state,
    loginCodes: [
      { email, code, createdAt, expiresAt, attempts: 0, locked: false },
      ...state.loginCodes.filter((c) => c.email !== email),
    ],
    codeRequestLog: {
      ...state.codeRequestLog,
      [email]: [...recent, createdAt],
    },
  };
  pushAudit(next, person, 'LOGIN_CODE_SENT', `Generated 6-digit login code for ${email} (demo inbox).`);
  persistState(next);
  return { ok: true, code, expiresAt };
}

export function verifyLoginCode(
  emailRaw: string,
  codeRaw: string,
): { ok: boolean; user?: Person; error?: string; attemptsLeft?: number; locked?: boolean } {
  const state = loadState();
  const email = emailRaw.trim().toLowerCase();
  const code = codeRaw.trim();
  const record = state.loginCodes.find((c) => c.email === email);
  if (!record) {
    return { ok: false, error: 'Request a login code first.' };
  }
  if (record.locked) {
    return { ok: false, locked: true, error: 'This code is locked after 5 wrong attempts. Request a new code.' };
  }
  const nowMs = getDemoNowMs(state);
  if (nowMs > new Date(record.expiresAt).getTime()) {
    return { ok: false, error: 'This code expired (10-minute limit). Request a new code.' };
  }
  if (record.code !== code) {
    const attempts = record.attempts + 1;
    const locked = attempts >= 5;
    const next: AppState = {
      ...state,
      loginCodes: state.loginCodes.map((c) =>
        c.email === email ? { ...c, attempts, locked } : c,
      ),
    };
    persistState(next);
    return {
      ok: false,
      locked,
      attemptsLeft: Math.max(0, 5 - attempts),
      error: locked
        ? 'Code locked after 5 wrong attempts. Please request a new code.'
        : `Incorrect code. ${5 - attempts} attempt${5 - attempts === 1 ? '' : 's'} remaining.`,
    };
  }
  const person = state.people.find((p) => p.email.toLowerCase() === email);
  if (!person) {
    return { ok: false, error: "You're not registered." };
  }
  const next: AppState = {
    ...state,
    currentUserId: person.id,
    loginCodes: state.loginCodes.filter((c) => c.email !== email),
  };
  pushAudit(next, person, 'LOGIN_SUCCESS', `${person.fullName} signed in with email code.`);
  persistState(next);
  return { ok: true, user: person };
}

// --- Invites & Member Management ---
export function createInvite(
  actor: Person,
  role: Exclude<Role, 'participant'>,
  committee?: CommitteeCode,
  singleUse = true,
): { ok: boolean; invite?: Invite; error?: string } {
  if (ROLE_RANK[actor.role] < ROLE_RANK.head) {
    return { ok: false, error: 'Not allowed. Only Heads and Overall Heads can create invites.' };
  }
  if (actor.role === 'head') {
    if (role !== 'officer' || committee !== actor.committee) {
      return { ok: false, error: 'Heads may only invite officers into their own committee.' };
    }
  }
  if (role !== 'overall_head' && !committee) {
    return { ok: false, error: 'Select a committee for this role.' };
  }
  const state = loadState();
  const nowMs = getDemoNowMs(state);
  const token = `JOIN-${committee || 'OH'}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const invite: Invite = {
    id: makeId('inv'),
    token,
    role,
    committee: role === 'overall_head' ? undefined : committee,
    createdBy: actor.id,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 72 * 3600 * 1000).toISOString(),
    singleUse,
  };
  const next: AppState = { ...state, invites: [invite, ...state.invites] };
  pushAudit(next, actor, 'INVITE_CREATED', `Created ${ROLE_LABEL[role]}${invite.committee ? ` (${invite.committee})` : ''} invite ${token}.`);
  persistState(next);
  return { ok: true, invite };
}

export function revokeInvite(actor: Person, inviteId: string): { ok: boolean; error?: string } {
  if (ROLE_RANK[actor.role] < ROLE_RANK.head) {
    return { ok: false, error: 'Not allowed.' };
  }
  const state = loadState();
  const inv = state.invites.find((i) => i.id === inviteId);
  if (!inv) return { ok: false, error: 'Invite not found.' };
  if (actor.role === 'head' && inv.committee !== actor.committee) {
    return { ok: false, error: 'Heads may only revoke invites for their own committee.' };
  }
  if (inv.revokedAt) return { ok: true };
  const next: AppState = {
    ...state,
    invites: state.invites.map((i) =>
      i.id === inviteId ? { ...i, revokedAt: getDemoNowIso(state), revokedBy: actor.fullName } : i,
    ),
  };
  pushAudit(next, actor, 'INVITE_REVOKED', `Revoked invite ${inv.token}.`);
  persistState(next);
  return { ok: true };
}

export function redeemInvite(
  tokenRaw: string,
  fullName: string,
  emailRaw: string,
): { ok: boolean; person?: Person; error?: string } {
  const state = loadState();
  const token = tokenRaw.trim().toUpperCase();
  const email = emailRaw.trim().toLowerCase();
  const invite = state.invites.find((i) => i.token.toUpperCase() === token);
  if (!invite) return { ok: false, error: 'Invite link not found.' };
  if (invite.revokedAt) return { ok: false, error: 'This invite link has been revoked.' };
  if (invite.singleUse && invite.usedBy) return { ok: false, error: 'This invite link has already been used.' };
  if (getDemoNowMs(state) > new Date(invite.expiresAt).getTime()) {
    return { ok: false, error: 'This invite link expired (72-hour limit).' };
  }
  if (!fullName.trim() || !email.includes('@')) {
    return { ok: false, error: 'Enter your full name and a valid email.' };
  }

  let person = state.people.find((p) => p.email.toLowerCase() === email);
  const nextPeople = [...state.people];
  if (person) {
    // Redeeming never lowers rank
    const nextRole = ROLE_RANK[invite.role] > ROLE_RANK[person.role] ? invite.role : person.role;
    const updated: Person = {
      ...person,
      role: nextRole,
      committee: nextRole === 'overall_head' ? undefined : invite.committee ?? person.committee,
    };
    const idx = nextPeople.findIndex((p) => p.id === person!.id);
    nextPeople[idx] = updated;
    person = updated;
  } else {
    person = {
      id: makeId('u'),
      fullName: fullName.trim(),
      email,
      role: invite.role,
      committee: invite.role === 'overall_head' ? undefined : invite.committee,
      registrationStatus: 'active',
      createdAt: getDemoNowIso(state),
    };
    nextPeople.push(person);
  }

  const next: AppState = {
    ...state,
    people: nextPeople,
    invites: state.invites.map((i) =>
      i.id === invite.id ? { ...i, usedBy: person!.id, usedAt: getDemoNowIso(state) } : i,
    ),
    currentUserId: person.id,
  };
  pushAudit(next, person, 'INVITE_REDEEMED', `Redeemed ${invite.token} → ${ROLE_LABEL[person.role]}${person.committee ? ` (${person.committee})` : ''}.`);
  persistState(next);
  return { ok: true, person };
}

export function removeMember(actor: Person, targetId: string): { ok: boolean; error?: string } {
  const state = loadState();
  const target = state.people.find((p) => p.id === targetId);
  if (!target) return { ok: false, error: 'Member not found.' };
  if (target.isOwner) return { ok: false, error: 'Owners cannot be removed.' };
  if (actor.role === 'head') {
    if (target.role !== 'officer' || target.committee !== actor.committee) {
      return { ok: false, error: 'Heads may only remove officers from their own committee.' };
    }
  } else if (actor.role !== 'overall_head') {
    return { ok: false, error: 'Not allowed.' };
  }
  const next: AppState = {
    ...state,
    people: state.people.filter((p) => p.id !== targetId),
  };
  pushAudit(next, actor, 'MEMBER_REMOVED', `Removed ${target.fullName} (${ROLE_LABEL[target.role]}${target.committee ? ` · ${target.committee}` : ''}).`);
  persistState(next);
  return { ok: true };
}

// --- Registration Checks ---
export function isPersonCheckedIn(personId: string, state: AppState = loadState()): boolean {
  return state.checkIns.some((c) => c.personId === personId && c.eventId === state.event.id);
}

export function getCheckInForPerson(personId: string, state: AppState = loadState()) {
  return state.checkIns.find((c) => c.personId === personId && c.eventId === state.event.id) ?? null;
}

export function cancelMyRegistration(actor: Person): { ok: boolean; error?: string } {
  const state = loadState();
  const target = state.people.find((p) => p.id === actor.id);
  if (!target) return { ok: false, error: 'User not found.' };
  if (target.registrationStatus === 'cancelled') {
    return { ok: false, error: 'Registration is already cancelled.' };
  }
  const nowIso = getDemoNowIso(state);
  const retentionDays = state.event.retentionPolicy?.ticketsDays ?? 90;
  const scheduledDeletion = new Date(getDemoNowMs(state) + retentionDays * 86400000).toISOString();
  const next: AppState = {
    ...state,
    people: state.people.map((p) =>
      p.id === actor.id
        ? {
            ...p,
            registrationStatus: 'cancelled',
            cancelledAt: nowIso,
            deletionScheduledFor: scheduledDeletion,
          }
        : p,
    ),
  };
  pushAudit(next, actor, 'REGISTRATION_CANCELLED', `Registration cancelled for ${actor.id} (QR invalidated; deletion scheduled).`);
  pushNotification(
    next,
    actor.id,
    'Registration cancelled',
    `Your QR pass is now invalid. Personal data is scheduled for deletion after ${retentionDays} days under our retention policy.`,
  );
  persistState(next);
  return { ok: true };
}

export function uncancelRegistration(actor: Person, personId: string): { ok: boolean; error?: string } {
  const allowed = actor.role === 'overall_head' || (actor.role === 'head' && actor.committee === 'SEC');
  if (!allowed) {
    return { ok: false, error: 'Only Secretariat Heads and Overall Heads can restore a cancelled registration.' };
  }
  const state = loadState();
  const target = state.people.find((p) => p.id === personId);
  if (!target) return { ok: false, error: 'Person not found.' };
  if (target.registrationStatus !== 'cancelled') {
    return { ok: false, error: 'Registration is already active.' };
  }
  const next: AppState = {
    ...state,
    people: state.people.map((p) =>
      p.id === personId ? { ...p, registrationStatus: 'active', cancelledAt: undefined } : p,
    ),
  };
  pushAudit(next, actor, 'REGISTRATION_RESTORED', `Restored cancelled registration for ${target.fullName} (${target.email}).`);
  pushNotification(next, target.id, 'Registration restored', 'Your registration is active again. Your QR pass can now be scanned.');
  persistState(next);
  return { ok: true };
}

// --- Hard-Rule Enforced Ticket Visibility ---
export function canViewTicket(viewer: Person, ticket: Ticket): boolean {
  // HARD RULE #2: Safety/harassment reports ONLY visible to Overall Heads (and the reporter themselves).
  if (ticket.overallHeadOnly || ticket.problemId === 'CORE-SAFETY') {
    return viewer.role === 'overall_head' || ticket.reporterId === viewer.id;
  }
  // HARD RULE #3: Participants can NEVER see other attendees' tickets.
  if (viewer.role === 'participant') {
    return ticket.reporterId === viewer.id;
  }
  // Overall heads see everything
  if (viewer.role === 'overall_head') return true;
  // Reporter can always see their own ticket
  if (ticket.reporterId === viewer.id) return true;
  // Committee staff see tickets owned by or "also" routed to their committee
  if (viewer.committee) {
    if (ticket.ownerCommittee === viewer.committee) return true;
    if (ticket.alsoCommittees.includes(viewer.committee)) return true;
  }
  // P1 medical emergencies are shown to all Heads (+ LOG board)
  if (ticket.priority === 'P1' && ticket.problemId === 'CORE-MEDICAL') {
    if (viewer.role === 'head' || viewer.committee === 'LOG') return true;
  }
  // Escalated tickets level 2 visible to Overall Heads (handled above).
  // Lost & Found board items visible to LOG (handled by ownerCommittee === 'LOG').
  return false;
}

export function getVisibleTickets(viewer: Person, state: AppState = loadState()): Ticket[] {
  return state.tickets.filter((t) => canViewTicket(viewer, t));
}

export function getTicketById(viewer: Person, ticketId: string): { ok: boolean; ticket?: Ticket; error?: string } {
  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId || t.number.toUpperCase() === ticketId.toUpperCase());
  if (!ticket) return { ok: false, error: 'Ticket not found.' };
  if (!canViewTicket(viewer, ticket)) {
    return { ok: false, error: 'Not allowed. You do not have permission to view this ticket.' };
  }
  return { ok: true, ticket };
}

export function createTicket(
  actor: Person,
  input: {
    problemId: string;
    description: string;
    location?: string;
    photoDataUrl?: string;
    priorityOverride?: Priority;
    ownerOverride?: CommitteeCode;
    dueBy?: string;
    sosKind?: 'medical' | 'safety' | 'urgent';
    approvalPayload?: Record<string, string>;
    lostFoundKind?: 'lost' | 'found';
    titleOverride?: string;
    allowDuplicate?: boolean;
  },
): { ok: boolean; ticket?: Ticket; existingTicket?: Ticket; error?: string } {
  const catalog = PROBLEM_MAP[input.problemId];
  if (!catalog) {
    return { ok: false, error: 'Unknown problem type.' };
  }
  if (actor.role === 'participant' && !catalog.participantAllowed) {
    return { ok: false, error: 'Not allowed. Participants cannot submit this staff-only ticket type.' };
  }
  if (!input.description.trim()) {
    return { ok: false, error: 'Please include a description.' };
  }

  const state = loadState();

  // Excuse letter rules (Prompt 2 #10): must match event date and requester must be checked in
  if (input.problemId === 'SEC-EXCUSE') {
    const requestedDate = input.approvalPayload?.date || state.event.date;
    if (requestedDate !== state.event.date) {
      return { ok: false, error: `Date must match the event day (${state.event.date}).` };
    }
    const ci = getCheckInForPerson(actor.id, state);
    if (!ci) {
      return {
        ok: false,
        error: 'You need to check in at the Secretariat desk before requesting an excuse letter.',
      };
    }
    input.approvalPayload = {
      ...(input.approvalPayload ?? {}),
      date: requestedDate,
      checkedIn: 'true',
      checkedInAt: ci.checkedInAt,
    };
  }

  // Duplicate guard (Prompt 2 #4): one open ticket per person per problem type
  // (Exempt true emergencies CORE-MEDICAL / CORE-SAFETY and cross-committee requests that override title)
  const skipDup =
    input.allowDuplicate ||
    input.problemId === 'CORE-MEDICAL' ||
    input.problemId === 'CORE-SAFETY' ||
    Boolean(input.ownerOverride && input.titleOverride?.startsWith('Request to '));
  if (!skipDup) {
    const existing = state.tickets.find(
      (t) =>
        t.reporterId === actor.id &&
        t.problemId === input.problemId &&
        (!input.lostFoundKind || t.lostFoundKind === input.lostFoundKind) &&
        t.status !== 'DONE' &&
        t.status !== 'APPROVED' &&
        t.status !== 'REJECTED',
    );
    if (existing) {
      return {
        ok: false,
        existingTicket: existing,
        error: `You already have an open request for this (${existing.number}). Track it in Tickets instead of sending a duplicate.`,
      };
    }
  }

  const nowIso = getDemoNowIso(state);
  const seq = state.nextTicketSeq;
  const isSafety = input.problemId === 'CORE-SAFETY' || input.sosKind === 'safety';
  const overallHeadOnly = Boolean(catalog.overallHeadOnly || isSafety);
  const priority: Priority =
    input.priorityOverride && input.priorityOverride !== 'NONE'
      ? input.priorityOverride
      : catalog.priority === 'NONE'
        ? 'P3'
        : catalog.priority;

  const ownerCommittee = overallHeadOnly
    ? undefined
    : input.ownerOverride ?? catalog.ownerCommittee;
  const alsoCommittees = overallHeadOnly ? [] : [...(catalog.alsoCommittees ?? [])];

  const ticket: Ticket = {
    id: `t-${seq}`,
    number: `T-${seq}`,
    problemId: input.problemId,
    title: input.titleOverride ?? catalog.title,
    description: input.description.trim(),
    actionType: catalog.actionType,
    priority,
    ownerCommittee,
    alsoCommittees,
    overallHeadOnly,
    reporterId: actor.id,
    reporterName: actor.fullName,
    status: 'NEW',
    location: input.location?.trim(),
    photoDataUrl: input.photoDataUrl,
    sosKind: input.sosKind,
    escalationLevel: overallHeadOnly ? 2 : 0,
    lastAlertAt: priority === 'P1' ? nowIso : undefined,
    dueBy: input.dueBy,
    approvalPayload: input.approvalPayload,
    lostFoundKind: input.lostFoundKind,
    createdAt: nowIso,
    updatedAt: nowIso,
    events: [
      {
        id: makeId('te'),
        at: nowIso,
        actorId: actor.id,
        actorName: actor.fullName,
        kind: 'created',
        message: isSafety
          ? 'Confidential safety report submitted to Overall Heads only.'
          : `Ticket created (${priority}${ownerCommittee ? ` · ${ownerCommittee}` : ''}).`,
      },
    ],
  };

  const next: AppState = {
    ...state,
    nextTicketSeq: seq + 1,
    tickets: [ticket, ...state.tickets],
  };

  // Notify reporter
  pushNotification(next, actor.id, `Ticket ${ticket.number} submitted`, ticket.title, {
    linkScreen: actor.role === 'participant' ? 'my_tickets' : 'tickets',
    linkEntityId: ticket.id,
  });

  // Notify recipients strictly following Hard Rule #2 and RA 10173 notification minimization.
  // Safety notifications NEVER include location, description, or reporter identity.
  if (isSafety || overallHeadOnly) {
    getOverallHeadIds(next).forEach((id) =>
      pushNotification(
        next,
        id,
        'Confidential alert',
        'New confidential report — open the app',
        { linkScreen: 'dashboard', linkEntityId: ticket.id, urgent: true },
      ),
    );
    pushAudit(next, actor, 'SAFETY_REPORT_CREATED', `Created ${ticket.number} (restricted scope).`);
  } else if (priority === 'P1' && input.problemId === 'CORE-MEDICAL') {
    const recipients = new Set([
      ...getOverallHeadIds(next),
      ...next.people.filter((p) => p.role === 'head').map((p) => p.id),
      ...getCommitteeStaffIds(next, 'LOG'),
    ]);
    recipients.forEach((id) =>
      pushNotification(
        next,
        id,
        `SOS Medical Emergency: ${ticket.number}`,
        `${actor.fullName}${ticket.location ? ` at ${ticket.location}` : ''}: ${ticket.description}`,
        { linkScreen: 'dashboard', linkEntityId: ticket.id, urgent: true },
      ),
    );
    pushAudit(next, actor, 'SOS_CREATED', `Created medical P1 ${ticket.number}.`);
  } else if (ownerCommittee) {
    const targetIds = new Set<string>();
    getCommitteeStaffIds(next, ownerCommittee).forEach((id) => targetIds.add(id));
    alsoCommittees.forEach((c) => getCommitteeStaffIds(next, c).forEach((id) => targetIds.add(id)));
    targetIds.forEach((id) =>
      pushNotification(
        next,
        id,
        `${ticket.actionType === 'APPROVAL' ? 'Approval needed' : `New ${priority} ticket`}: ${ticket.number}`,
        `${ticket.title} — ${actor.fullName}`,
        {
          linkScreen: ticket.actionType === 'APPROVAL' ? 'approvals' : 'tickets',
          linkEntityId: ticket.id,
          urgent: priority === 'P1',
        },
      ),
    );
  }

  persistState(next);
  return { ok: true, ticket };
}

export function claimTicket(actor: Person, ticketId: string): { ok: boolean; error?: string } {
  if (actor.role === 'participant') return { ok: false, error: 'Not allowed.' };
  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket || !canViewTicket(actor, ticket)) return { ok: false, error: 'Not allowed or ticket not found.' };
  const isAck = ticket.priority === 'P1';
  const isSafety = Boolean(ticket.overallHeadOnly || ticket.problemId === 'CORE-SAFETY');

  // Idempotent guard so double-tap doesn't duplicate notifications or audit entries
  if (isAck && ticket.acknowledgedAt && ticket.status === 'CLAIMED') {
    return { ok: true };
  }
  if (!isAck && ticket.status === 'CLAIMED' && ticket.claimedById === actor.id) {
    return { ok: true };
  }

  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            status: 'CLAIMED',
            claimedById: actor.id,
            claimedByName: actor.fullName,
            claimedAt: nowIso,
            acknowledgedAt: isAck ? nowIso : t.acknowledgedAt,
            updatedAt: nowIso,
            events: [
              ...t.events,
              {
                id: makeId('te'),
                at: nowIso,
                actorId: actor.id,
                actorName: actor.fullName,
                kind: isAck ? 'acknowledged' : 'claimed',
                message: isAck
                  ? `Help is on the way. ${actor.fullName} acknowledged.`
                  : `Claimed by ${actor.fullName}.`,
              },
            ],
          }
        : t,
    ),
  };

  // Prompt 2 #14: Audit metadata ONLY (no ticket title/content)
  if (isAck) {
    pushAudit(next, actor, 'SAFETY_ACKNOWLEDGED', `Acknowledged ${ticket.priority} ${ticket.number}.`);
  } else {
    pushAudit(next, actor, 'TICKET_CLAIMED', `Claimed ${ticket.number}.`);
  }

  // Prompt 2 #15: Safety report acknowledgement notifies reporter WITHOUT revealing who!
  pushNotification(
    next,
    ticket.reporterId,
    isAck ? `Update on ${ticket.number}` : `Ticket ${ticket.number} claimed`,
    isSafety
      ? 'An organizer has seen your report.'
      : isAck
        ? 'Help is on the way. An organizer acknowledged your emergency.'
        : 'An organizer is working on your request.',
    { linkScreen: 'my_tickets', linkEntityId: ticket.id, urgent: isAck },
  );
  persistState(next);
  return { ok: true };
}

export function completeTicket(actor: Person, ticketId: string, note?: string): { ok: boolean; error?: string } {
  if (actor.role === 'participant') return { ok: false, error: 'Not allowed.' };
  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket || !canViewTicket(actor, ticket)) return { ok: false, error: 'Not allowed or ticket not found.' };
  if (ticket.status === 'DONE') return { ok: true };
  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            status: 'DONE',
            completedAt: nowIso,
            updatedAt: nowIso,
            events: [
              ...t.events,
              {
                id: makeId('te'),
                at: nowIso,
                actorId: actor.id,
                actorName: actor.fullName,
                kind: 'done',
                message: note?.trim() ? `Marked done: ${note.trim()}` : 'Marked done.',
              },
            ],
          }
        : t,
    ),
  };
  pushAudit(next, actor, 'TICKET_RESOLVED', `Marked ${ticket.number} done${note?.trim() ? `: ${note.trim()}` : '.'}`);
  pushNotification(
    next,
    ticket.reporterId,
    `Ticket ${ticket.number} marked Done`,
    note?.trim() || 'Your request has been resolved. You can reopen within 24 hours if needed.',
    { linkScreen: 'my_tickets', linkEntityId: ticket.id },
  );
  persistState(next);
  return { ok: true };
}

export function reopenTicket(actor: Person, ticketId: string, reason: string): { ok: boolean; error?: string } {
  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket) return { ok: false, error: 'Ticket not found.' };
  if (ticket.reporterId !== actor.id) return { ok: false, error: 'Only the reporter can reopen a ticket.' };
  if (ticket.status !== 'DONE' || !ticket.completedAt) {
    return { ok: false, error: 'Only completed tickets can be reopened.' };
  }
  const hrsSince = (getDemoNowMs(state) - new Date(ticket.completedAt).getTime()) / 3600000;
  if (hrsSince > 24) {
    return { ok: false, error: 'Tickets can only be reopened within 24 hours after Done.' };
  }
  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            status: 'NEW',
            completedAt: undefined,
            updatedAt: nowIso,
            events: [
              ...t.events,
              {
                id: makeId('te'),
                at: nowIso,
                actorId: actor.id,
                actorName: actor.fullName,
                kind: 'reopened',
                message: reason.trim() || 'Reopened by reporter.',
              },
            ],
          }
        : t,
    ),
  };
  pushAudit(next, actor, 'TICKET_REOPENED', `Reopened ${ticket.number}${reason.trim() ? `: ${reason.trim()}` : '.'}`);
  persistState(next);
  return { ok: true };
}

export function escalateTicketManually(actor: Person, ticketId: string, reason?: string): { ok: boolean; error?: string } {
  if (actor.role === 'participant') return { ok: false, error: 'Not allowed.' };
  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket || !canViewTicket(actor, ticket)) return { ok: false, error: 'Not allowed.' };
  const nowIso = getDemoNowIso(state);
  const nextLevel: 1 | 2 = ticket.escalationLevel < 1 && ticket.ownerCommittee ? 1 : 2;
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            status: 'ESCALATED',
            escalationLevel: nextLevel,
            updatedAt: nowIso,
            events: [
              ...t.events,
              {
                id: makeId('te'),
                at: nowIso,
                actorId: actor.id,
                actorName: actor.fullName,
                kind: 'escalated',
                message: reason?.trim() || `Manually escalated to ${nextLevel === 2 ? 'Overall Heads' : `${ticket.ownerCommittee} Heads`}.`,
              },
            ],
          }
        : t,
    ),
  };
  pushAudit(next, actor, 'TICKET_ESCALATED', `Escalated ${ticket.number} to level ${nextLevel}.`);
  const targets =
    nextLevel === 2 || !ticket.ownerCommittee
      ? getOverallHeadIds(next)
      : getCommitteeHeadIds(next, ticket.ownerCommittee);
  targets.forEach((id) =>
    pushNotification(next, id, `Escalated: ${ticket.number}`, reason?.trim() || ticket.title, {
      linkScreen: nextLevel === 2 ? 'dashboard' : 'tickets',
      linkEntityId: ticket.id,
      urgent: true,
    }),
  );
  persistState(next);
  return { ok: true };
}

export function reassignTicket(
  actor: Person,
  ticketId: string,
  targetPersonId: string,
  note?: string,
): { ok: boolean; error?: string } {
  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId);
  const assignee = state.people.find((p) => p.id === targetPersonId);
  if (!ticket || !assignee || !canViewTicket(actor, ticket)) {
    return { ok: false, error: 'Ticket or assignee not available.' };
  }
  // Allow Heads/Overall Heads to reassign, OR the claiming Officer to hand over within the same committee
  const isOfficerHandover =
    actor.role === 'officer' &&
    ticket.claimedById === actor.id &&
    assignee.role !== 'participant' &&
    assignee.committee === actor.committee;
  if (ROLE_RANK[actor.role] < ROLE_RANK.head && !isOfficerHandover) {
    return { ok: false, error: 'Only Heads, Overall Heads, or the claiming officer (handover) can reassign tickets.' };
  }

  const nowIso = getDemoNowIso(state);
  const actionLabel = isOfficerHandover ? 'Handed over' : 'Assigned';
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            status: 'CLAIMED',
            claimedById: assignee.id,
            claimedByName: assignee.fullName,
            claimedAt: nowIso,
            ownerCommittee: assignee.committee ?? t.ownerCommittee,
            updatedAt: nowIso,
            events: [
              ...t.events,
              {
                id: makeId('te'),
                at: nowIso,
                actorId: actor.id,
                actorName: actor.fullName,
                kind: 'reassigned',
                message: `${actionLabel} to ${assignee.fullName} by ${actor.fullName}${note?.trim() ? ` — ${note.trim()}` : '.'}`,
              },
            ],
          }
        : t,
    ),
  };
  pushAudit(
    next,
    actor,
    isOfficerHandover ? 'TICKET_HANDOVER' : 'TICKET_ASSIGNED',
    `${actionLabel} ${ticket.number} to ${assignee.fullName}${note?.trim() ? ` — ${note.trim()}` : ''}`,
  );
  pushNotification(
    next,
    assignee.id,
    `${isOfficerHandover ? 'Handed over' : 'Assigned'} ${ticket.number}`,
    `${actor.fullName} ${isOfficerHandover ? 'handed over' : 'assigned'} "${ticket.title}" to you.${note?.trim() ? ` Note: ${note.trim()}` : ''}`,
    {
      linkScreen: 'tickets',
      linkEntityId: ticket.id,
    },
  );
  persistState(next);
  return { ok: true };
}

// Lost & Found matching / return
export function matchLostFoundItems(actor: Person, lostId: string, foundId: string): { ok: boolean; error?: string } {
  if (actor.role === 'participant' || (actor.role !== 'overall_head' && actor.committee !== 'LOG')) {
    return { ok: false, error: 'Only Logistics staff or Overall Heads can match lost & found items.' };
  }
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const lostTicket = state.tickets.find((t) => t.id === lostId);
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) => {
      if (t.id === lostId) return { ...t, lostFoundMatchedId: foundId, updatedAt: nowIso };
      if (t.id === foundId) return { ...t, lostFoundMatchedId: lostId, updatedAt: nowIso };
      return t;
    }),
  };
  if (lostTicket) {
    pushNotification(next, lostTicket.reporterId, 'Possible lost item match', `Logistics matched your report ${lostTicket.number}. Please visit the Lobby Logistics desk.`);
  }
  persistState(next);
  return { ok: true };
}

export function markLostFoundReturned(actor: Person, ticketId: string): { ok: boolean; error?: string } {
  if (actor.role === 'participant' || (actor.role !== 'overall_head' && actor.committee !== 'LOG')) {
    return { ok: false, error: 'Only Logistics staff or Overall Heads can mark items returned.' };
  }
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            lostFoundReturned: true,
            status: 'DONE',
            completedAt: nowIso,
            updatedAt: nowIso,
            events: [
              ...t.events,
              { id: makeId('te'), at: nowIso, actorId: actor.id, actorName: actor.fullName, kind: 'done', message: 'Item marked returned to owner.' },
            ],
          }
        : t,
    ),
  };
  persistState(next);
  return { ok: true };
}

// --- Approvals ---
export function getPendingApprovals(viewer: Person, state: AppState = loadState()): Ticket[] {
  if (ROLE_RANK[viewer.role] < ROLE_RANK.head) return [];
  return state.tickets.filter((t) => {
    if (t.actionType !== 'APPROVAL' && t.actionType !== 'BROADCAST') return false;
    if (t.status !== 'NEW' && t.status !== 'ESCALATED') return false;
    if (t.approverRole === 'overall_head') return viewer.role === 'overall_head';
    if (viewer.role === 'overall_head') return true;
    return Boolean(viewer.committee && t.ownerCommittee === viewer.committee);
  });
}

export async function decideApproval(
  actor: Person,
  ticketId: string,
  decision: 'APPROVED' | 'REJECTED',
  reason: string,
): Promise<{ ok: boolean; alreadyDecided?: boolean; error?: string }> {
  if (ROLE_RANK[actor.role] < ROLE_RANK.head) {
    return { ok: false, error: 'Only Heads and Overall Heads can decide approvals.' };
  }
  if (decision === 'REJECTED' && !reason.trim()) {
    return { ok: false, error: 'A reason is required when rejecting a request.' };
  }

  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket) return { ok: false, error: 'Approval request not found.' };
  if (ticket.approverRole === 'overall_head' && actor.role !== 'overall_head') {
    return { ok: false, error: 'Only an Overall Head can approve this schedule or announcement change.' };
  }
  if (actor.role !== 'overall_head' && actor.committee !== ticket.ownerCommittee) {
    return { ok: false, error: 'Not allowed to decide approvals for another committee.' };
  }
  // Prompt 2 #13: Strictly idempotent so double-taps never duplicate audits, docs, or notifications
  if (ticket.status === 'APPROVED' || ticket.status === 'REJECTED') {
    return { ok: false, alreadyDecided: true, error: `This request was already ${ticket.status.toLowerCase()}.` };
  }

  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            status: decision,
            decisionReason: reason.trim() || (decision === 'APPROVED' ? 'Approved.' : ''),
            decidedByName: actor.fullName,
            decidedAt: nowIso,
            updatedAt: nowIso,
            events: [
              ...t.events,
              {
                id: makeId('te'),
                at: nowIso,
                actorId: actor.id,
                actorName: actor.fullName,
                kind: decision === 'APPROVED' ? 'approved' : 'rejected',
                message:
                  decision === 'APPROVED'
                    ? `Approved by ${actor.fullName}${reason.trim() ? `: ${reason.trim()}` : '.'}`
                    : `Rejected by ${actor.fullName}: ${reason.trim()}`,
              },
            ],
          }
        : t,
    ),
  };

  // Run follow-up actions automatically on APPROVAL
  if (decision === 'APPROVED') {
    if (ticket.problemId === 'SEC-DETAILS' && ticket.approvalPayload?.fullName) {
      next.people = next.people.map((p) =>
        p.id === ticket.reporterId ? { ...p, fullName: ticket.approvalPayload!.fullName } : p,
      );
      pushAudit(next, actor, 'DETAILS_UPDATED', `Approved ${ticket.number}: updated name to "${ticket.approvalPayload.fullName}".`);
    } else if (ticket.problemId === 'SEC-EXCUSE' && ticket.approvalPayload) {
      const holder = next.people.find((p) => p.id === ticket.reporterId);
      if (holder) {
        const seq = next.nextDocSeq;
        next.nextDocSeq += 1;
        const ref = await generateDocumentRef(seq, holder.id, 'excuse', next.event.id);
        const doc: IssuedDocument = {
          id: makeId('doc'),
          ref,
          seq,
          kind: 'excuse',
          holderId: holder.id,
          holderName: holder.fullName,
          holderEmail: holder.email,
          eventId: next.event.id,
          eventName: next.event.name,
          issuedAt: nowIso,
          approvedByName: actor.fullName,
          approvedByRole: `${ROLE_LABEL[actor.role]}${actor.committee ? ` (${actor.committee})` : ''}`,
          excuseDetails: {
            className: ticket.approvalPayload.className || 'Class',
            date: ticket.approvalPayload.date || next.event.date,
            professor: ticket.approvalPayload.professor || 'Professor',
          },
        };
        next.documents = [doc, ...next.documents];
        pushAudit(next, actor, 'EXCUSE_ISSUED', `Issued excuse letter ${ref} for ${holder.fullName}.`);
      }
    } else if (ticket.problemId === 'PRG-CHANGE' && ticket.approvalPayload?.segmentId) {
      const prevEvent = next.event;
      const segId = ticket.approvalPayload.segmentId;
      const nextSegments = prevEvent.segments.map((s) => {
        if (s.id !== segId) return s;
        return {
          ...s,
          startTime: ticket.approvalPayload!.newStartTime || s.startTime,
          endTime: ticket.approvalPayload!.newEndTime || s.endTime,
          room: ticket.approvalPayload!.newRoom || s.room,
          title: ticket.approvalPayload!.newTitle || s.title,
        };
      });
      const updatedEvent: EventInfo = { ...prevEvent, segments: nextSegments };
      next.event = updatedEvent;
      recordEventChangesIntoState(next, actor, prevEvent, updatedEvent, 'approval');
      pushAudit(next, actor, 'SCHEDULE_CHANGE_APPROVED', `Approved ${ticket.number} schedule change.`);
    } else if (ticket.actionType === 'BROADCAST') {
      const linked = next.broadcasts.find((b) => b.linkedTicketId === ticket.id);
      if (linked && linked.status === 'pending') {
        deliverBroadcastIntoState(next, linked, actor);
      }
      const linkedUpdate = (next.eventUpdates ?? []).find(
        (u) => u.linkedTicketId === ticket.id && u.status === 'pending_approval',
      );
      if (linkedUpdate) {
        linkedUpdate.status = 'sent';
        linkedUpdate.updatedAt = nowIso;
        deliverEventUpdateIntoState(next, linkedUpdate);
      }
    }
  } else {
    // Rejection of a broadcast or manual event update marks it rejected
    const linked = next.broadcasts.find((b) => b.linkedTicketId === ticket.id);
    if (linked && linked.status === 'pending') {
      next.broadcasts = next.broadcasts.map((b) =>
        b.id === linked.id
          ? { ...b, status: 'rejected', decisionReason: reason.trim(), approvedByName: actor.fullName }
          : b,
      );
    }
    const linkedUpdateIdx = (next.eventUpdates ?? []).findIndex(
      (u) => u.linkedTicketId === ticket.id && u.status === 'pending_approval',
    );
    if (linkedUpdateIdx !== -1 && next.eventUpdates) {
      next.eventUpdates[linkedUpdateIdx] = {
        ...next.eventUpdates[linkedUpdateIdx],
        status: 'rejected',
      };
    }
  }

  pushNotification(
    next,
    ticket.reporterId,
    'Request update',
    'Your request was updated — open the app for details.',
    { linkScreen: ticket.problemId === 'SEC-EXCUSE' && decision === 'APPROVED' ? 'documents' : 'my_tickets', linkEntityId: ticket.id },
  );

  // Audit WHO/WHAT/WHICH/WHEN only — do not copy free-text reason or personal name changes
  pushAudit(next, actor, `APPROVAL_${decision}`, `${decision} ${ticket.number}`);
  persistState(next);
  return { ok: true };
}

// --- Escalation Tick (Demo Clock) ---
export function runEscalationTick(): AppState {
  const state = loadState();
  const nowMs = getDemoNowMs(state);
  const actions = evaluateTicketEscalations(state.tickets, nowMs);
  const nowIso = new Date(nowMs).toISOString();

  // Check scheduled event updates & 15-minute unseen fallback emails
  const scheduledDue = (state.eventUpdates ?? []).filter(
    (u) => u.status === 'scheduled' && u.scheduledFor && nowMs >= new Date(u.scheduledFor).getTime(),
  );
  const unseenEmailDue = (state.eventUpdates ?? []).filter(
    (u) =>
      u.status === 'sent' &&
      nowMs - new Date(u.updatedAt).getTime() >= EVENT_UPDATE_UNSEEN_EMAIL_DELAY_MS &&
      u.recipientIds.some(
        (uid) => !(u.seenByIds ?? []).includes(uid) && !(u.emailSentToIds ?? []).includes(uid),
      ),
  );

  if (actions.length === 0 && scheduledDue.length === 0 && unseenEmailDue.length === 0) {
    return state;
  }

  let updatedTickets = [...state.tickets];
  const next: AppState = {
    ...state,
    eventUpdates: state.eventUpdates ? state.eventUpdates.map((u) => ({ ...u })) : [],
  };

  // Deliver scheduled manual event updates when their time arrives
  for (const sched of scheduledDue) {
    const target = next.eventUpdates!.find((u) => u.id === sched.id);
    if (target) {
      target.status = 'sent';
      target.updatedAt = nowIso;
      deliverEventUpdateIntoState(next, target);
    }
  }

  // Send fallback email (15-min unseen) for recipients who haven't seen the in-app update
  for (const upd of unseenEmailDue) {
    const target = next.eventUpdates!.find((u) => u.id === upd.id);
    if (!target) continue;
    const missingIds = target.recipientIds.filter(
      (uid) => !(target.seenByIds ?? []).includes(uid) && !(target.emailSentToIds ?? []).includes(uid),
    );
    if (missingIds.length === 0) continue;
    const changedAtLabel = formatManilaDateTime(target.updatedAt);
    const emailBody = buildSimulatedEmailBody({
      eventName: next.event.name,
      update: target,
      changedAtDisplay: changedAtLabel,
      privacyContactEmail: next.event.privacyContactEmail || 'dpo@example.edu',
    });
    const emailSentSet = new Set(target.emailSentToIds ?? []);
    for (const uid of missingIds) {
      const person = next.people.find((p) => p.id === uid);
      if (person) {
        const sent = sendEmail(next, person, {
          subject: `${next.event.name} — Schedule update`,
          body: emailBody,
          eventUpdateId: target.id,
          reason: 'unseen_15m',
        });
        if (sent) emailSentSet.add(uid);
      }
    }
    target.emailSentToIds = Array.from(emailSentSet);
  }

  for (const act of actions) {
    const idx = updatedTickets.findIndex((t) => t.id === act.ticketId);
    if (idx === -1) continue;
    const t = updatedTickets[idx];
    if (act.kind === 'realert_p1') {
      updatedTickets[idx] = {
        ...t,
        lastAlertAt: nowIso,
        updatedAt: nowIso,
        events: [
          ...t.events,
          { id: makeId('te'), at: nowIso, actorId: 'system', actorName: 'Escalation Timer', kind: 'realerted', message: act.reason },
        ],
      };
      const isSafetyTicket = Boolean(t.overallHeadOnly || t.problemId === 'CORE-SAFETY');
      const targets = isSafetyTicket
        ? getOverallHeadIds(next)
        : new Set([
            ...getOverallHeadIds(next),
            ...next.people.filter((p) => p.role === 'head').map((p) => p.id),
          ]);
      targets.forEach((uid) =>
        pushNotification(
          next,
          uid,
          isSafetyTicket ? 'Confidential alert' : `Re-alert P1: ${t.number}`,
          isSafetyTicket ? 'New confidential report — open the app' : act.reason,
          {
            linkScreen: 'dashboard',
            linkEntityId: t.id,
            urgent: true,
          },
        ),
      );
    } else if (act.kind === 'escalate_heads') {
      updatedTickets[idx] = {
        ...t,
        status: 'ESCALATED',
        escalationLevel: 1,
        updatedAt: nowIso,
        events: [
          ...t.events,
          { id: makeId('te'), at: nowIso, actorId: 'system', actorName: 'Escalation Timer', kind: 'escalated', message: act.reason },
        ],
      };
      if (t.ownerCommittee) {
        getCommitteeHeadIds(next, t.ownerCommittee).forEach((uid) =>
          pushNotification(next, uid, `Escalated to Heads: ${t.number}`, act.reason, {
            linkScreen: 'tickets',
            linkEntityId: t.id,
            urgent: true,
          }),
        );
      }
    } else if (act.kind === 'escalate_overall') {
      updatedTickets[idx] = {
        ...t,
        status: 'ESCALATED',
        escalationLevel: 2,
        updatedAt: nowIso,
        events: [
          ...t.events,
          { id: makeId('te'), at: nowIso, actorId: 'system', actorName: 'Escalation Timer', kind: 'escalated', message: act.reason },
        ],
      };
      getOverallHeadIds(next).forEach((uid) =>
        pushNotification(next, uid, `Escalated to Overall Head: ${t.number}`, act.reason, {
          linkScreen: 'dashboard',
          linkEntityId: t.id,
          urgent: true,
        }),
      );
    }
  }

  next.tickets = updatedTickets;
  persistState(next);
  return next;
}

// --- QR Check-In, Walk-In & Import (SEC + Overall Heads only) ---
export function canScanQr(person: Person): boolean {
  return person.role === 'overall_head' || (person.role !== 'participant' && person.committee === 'SEC');
}

export async function getMyQrString(person: Person): Promise<string> {
  const state = loadState();
  return generateQrPayload(person.id, state.event.id);
}

export async function scanQrCode(
  actor: Person,
  rawQr: string,
): Promise<{
  ok: boolean;
  status: 'checked_in' | 'already_checked_in' | 'invalid' | 'cancelled' | 'not_registered' | 'forbidden';
  person?: Person;
  checkedInAt?: string;
  message: string;
}> {
  if (!canScanQr(actor)) {
    return {
      ok: false,
      status: 'forbidden',
      message: 'Not allowed. Only Secretariat staff and Overall Heads can scan QR codes.',
    };
  }
  const state = loadState();
  const verification = await verifyQrPayload(rawQr, state.event.id);
  if (!verification.valid || !verification.personId) {
    return {
      ok: false,
      status: 'invalid',
      message: verification.reason || 'Invalid QR code.',
    };
  }
  const person = state.people.find((p) => p.id === verification.personId);
  if (!person) {
    return {
      ok: false,
      status: 'not_registered',
      message: 'Not registered for this event. Use Walk-in to register.',
    };
  }
  if (person.registrationStatus === 'cancelled') {
    const when = person.cancelledAt ? ` on ${formatManilaDateTime(person.cancelledAt)}` : '';
    return {
      ok: false,
      status: 'cancelled',
      person,
      message: `${person.fullName}'s registration was cancelled${when}. QR is invalid.`,
    };
  }
  const existing = state.checkIns.find((c) => c.personId === person.id && c.eventId === state.event.id);
  if (existing) {
    return {
      ok: true,
      status: 'already_checked_in',
      person,
      checkedInAt: existing.checkedInAt,
      message: `${person.fullName} already checked in at ${new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(existing.checkedInAt))}.`,
    };
  }
  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    checkIns: [
      {
        id: makeId('ci'),
        personId: person.id,
        eventId: state.event.id,
        checkedInAt: nowIso,
        method: 'qr',
        scannedById: actor.id,
        scannedByName: actor.fullName,
      },
      ...state.checkIns,
    ],
  };
  pushNotification(next, person.id, 'Checked in!', 'Welcome! Wi-Fi details and Proof of Attendance are now unlocked.', { linkScreen: 'info' });
  pushAudit(next, actor, 'QR_CHECKIN', `Checked in ${person.fullName} via QR.`);
  persistState(next);
  return {
    ok: true,
    status: 'checked_in',
    person,
    checkedInAt: nowIso,
    message: `Checked in ${person.fullName}!`,
  };
}

export function registerWalkIn(
  actor: Person,
  fullName: string,
  emailRaw: string,
  opts?: { confirmExistingId?: string },
): {
  ok: boolean;
  status?: 'checked_in' | 'needs_confirm' | 'already_checked_in' | 'cancelled' | 'invalid';
  person?: Person;
  existingPerson?: Person;
  fieldErrors?: { name?: string; email?: string };
  error?: string;
} {
  if (!canScanQr(actor)) {
    return {
      ok: false,
      status: 'invalid',
      error: 'Not allowed. Only Secretariat staff and Overall Heads can register walk-ins.',
    };
  }
  const trimmedName = fullName.trim();
  const email = emailRaw.trim().toLowerCase();
  const fieldErrors: { name?: string; email?: string } = {};
  if (!trimmedName) fieldErrors.name = 'Full name is required.';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    fieldErrors.email = 'Enter a valid email address.';
  }
  if (fieldErrors.name || fieldErrors.email) {
    return {
      ok: false,
      status: 'invalid',
      fieldErrors,
      error: fieldErrors.name || fieldErrors.email,
    };
  }

  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const existing = state.people.find((p) => p.email.toLowerCase() === email);

  if (existing) {
    if (existing.registrationStatus === 'cancelled') {
      const when = existing.cancelledAt ? ` on ${formatManilaDateTime(existing.cancelledAt)}` : '';
      return {
        ok: false,
        status: 'cancelled',
        existingPerson: existing,
        error: `This email belongs to ${existing.fullName}, whose registration was cancelled${when}. A Head must restore it first.`,
      };
    }
    const existingCi = state.checkIns.find((c) => c.personId === existing.id && c.eventId === state.event.id);
    if (existingCi) {
      return {
        ok: false,
        status: 'already_checked_in',
        existingPerson: existing,
        error: `${existing.fullName} is already checked in at ${formatManilaDateTime(existingCi.checkedInAt)}.`,
      };
    }
    if (opts?.confirmExistingId !== existing.id) {
      return {
        ok: false,
        status: 'needs_confirm',
        existingPerson: existing,
        error: `This email belongs to ${existing.fullName} (not checked in). Check them in?`,
      };
    }
    const next: AppState = {
      ...state,
      checkIns: [
        {
          id: makeId('ci'),
          personId: existing.id,
          eventId: state.event.id,
          checkedInAt: nowIso,
          method: 'walk_in' as const,
          scannedById: actor.id,
          scannedByName: actor.fullName,
        },
        ...state.checkIns,
      ],
    };
    pushNotification(next, existing.id, 'Checked in!', 'Welcome! Wi-Fi details and Proof of Attendance are now unlocked.', { linkScreen: 'info' });
    pushAudit(next, actor, 'WALK_IN_CHECKIN', `Checked in existing attendee ${existing.fullName} (${email}) via walk-in desk.`);
    persistState(next);
    return { ok: true, status: 'checked_in', person: existing };
  }

  const person: Person = {
    id: makeId('u-w'),
    fullName: trimmedName,
    email,
    role: 'participant',
    registrationStatus: 'active',
    createdAt: nowIso,
  };
  const next: AppState = {
    ...state,
    people: [...state.people, person],
    checkIns: [
      {
        id: makeId('ci'),
        personId: person.id,
        eventId: state.event.id,
        checkedInAt: nowIso,
        method: 'walk_in' as const,
        scannedById: actor.id,
        scannedByName: actor.fullName,
      },
      ...state.checkIns,
    ],
  };
  pushAudit(next, actor, 'WALK_IN_CHECKIN', `Registered and checked in walk-in ${person.fullName} (${email}).`);
  persistState(next);
  return { ok: true, status: 'checked_in', person };
}

export function importParticipantsCsv(
  actor: Person,
  rawCsv: string,
): { ok: boolean; created: number; duplicates: number; invalidRows: string[]; error?: string } {
  if (!canScanQr(actor)) {
    return { ok: false, created: 0, duplicates: 0, invalidRows: [], error: 'Not allowed.' };
  }
  const state = loadState();
  const { valid, invalidRows } = parseParticipantCsv(rawCsv);
  const existingEmails = new Set(state.people.map((p) => p.email.toLowerCase()));
  const nowIso = getDemoNowIso(state);
  const newPeople: Person[] = [];
  let duplicates = 0;

  for (const row of valid) {
    if (existingEmails.has(row.email)) {
      duplicates += 1;
      continue;
    }
    existingEmails.add(row.email);
    newPeople.push({
      id: makeId('u-imp'),
      fullName: row.fullName,
      email: row.email,
      role: 'participant',
      registrationStatus: 'active',
      createdAt: nowIso,
    });
  }

  const next: AppState = { ...state, people: [...state.people, ...newPeople] };
  pushAudit(next, actor, 'CSV_IMPORT', `Imported ${newPeople.length} participants (${duplicates} duplicates, ${invalidRows.length} invalid).`);
  persistState(next);
  return { ok: true, created: newPeople.length, duplicates, invalidRows };
}

export function getAttendanceStats(state: AppState = loadState()) {
  const participants = state.people.filter((p) => p.role === 'participant' && p.registrationStatus === 'active');
  const cancelled = state.people.filter((p) => p.role === 'participant' && p.registrationStatus === 'cancelled').length;
  const checkedInIds = new Set(state.checkIns.filter((c) => c.eventId === state.event.id).map((c) => c.personId));
  const checkedInCount = participants.filter((p) => checkedInIds.has(p.id)).length;
  return {
    registered: participants.length,
    checkedIn: checkedInCount,
    cancelled,
    rate: participants.length ? Math.round((checkedInCount / participants.length) * 100) : 0,
  };
}

export function buildAttendeesCsv(actor: Person): { ok: boolean; csv?: string; error?: string } {
  if (actor.role !== 'overall_head' && !(actor.role === 'head' && actor.committee === 'SEC')) {
    return { ok: false, error: 'Only Secretariat Heads and Overall Heads can export attendee CSV.' };
  }
  const state = loadState();
  const rows = state.people
    .filter((p) => p.role === 'participant')
    .map((p) => {
      const ci = getCheckInForPerson(p.id, state);
      return [p.fullName, p.email, p.registrationStatus, ci ? 'checked_in' : 'not_checked_in', ci?.checkedInAt ?? '', ci?.method ?? ''];
    });
  return {
    ok: true,
    csv: buildCsv(['full_name', 'email', 'registration_status', 'check_in_status', 'checked_in_at', 'method'], rows),
  };
}

// --- Guests (EXT & Overall Head) ---
export function canManageGuests(person: Person): boolean {
  return person.role === 'overall_head' || (person.role !== 'participant' && person.committee === 'EXT');
}

export function upsertGuest(actor: Person, guest: Omit<Guest, 'id' | 'updatedAt'> & { id?: string }): { ok: boolean; guest?: Guest; error?: string } {
  if (!canManageGuests(actor)) return { ok: false, error: 'Not allowed.' };
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const saved: Guest = {
    ...guest,
    id: guest.id || makeId('g'),
    updatedAt: nowIso,
  };
  const exists = state.guests.some((g) => g.id === saved.id);
  const next: AppState = {
    ...state,
    guests: exists ? state.guests.map((g) => (g.id === saved.id ? saved : g)) : [saved, ...state.guests],
  };
  pushAudit(next, actor, exists ? 'GUEST_UPDATED' : 'GUEST_ADDED', `${saved.name} (${saved.type})`);
  persistState(next);
  return { ok: true, guest: saved };
}

export function updateGuestStatus(
  actor: Person,
  guestId: string,
  status: GuestStatus,
  eta?: string,
): { ok: boolean; error?: string } {
  if (!canManageGuests(actor)) return { ok: false, error: 'Not allowed.' };
  const state = loadState();
  const guest = state.guests.find((g) => g.id === guestId);
  if (!guest) return { ok: false, error: 'Guest not found.' };
  const nowIso = getDemoNowIso(state);

  const next: AppState = {
    ...state,
    guests: state.guests.map((g) =>
      g.id === guestId ? { ...g, status, eta: eta ?? g.eta, updatedAt: nowIso } : g,
    ),
  };

  if (status === 'arrived') {
    pushNotification(
      next,
      guest.assignedOfficerId,
      `Guest arrived: ${guest.name}`,
      `${guest.name} (${guest.type}) arrived. Please escort them from the lobby.`,
      { linkScreen: 'guests', linkEntityId: guest.id },
    );
    if (guest.type === 'speaker') {
      getCommitteeStaffIds(next, 'PRG').forEach((uid) =>
        pushNotification(
          next,
          uid,
          `Speaker arrived: ${guest.name}`,
          `Assigned EXT officer notified to escort ${guest.name}.`,
          { linkScreen: 'schedule' },
        ),
      );
    }
    pushAudit(next, actor, 'GUEST_ARRIVED', `Marked ${guest.name} (${guest.type}) arrived.`);
  } else if (status === 'late') {
    // Automatically creates P2 EXT-LATE incident to EXT + PRG
    persistState(next);
    createTicket(actor, {
      problemId: 'EXT-LATE',
      titleOverride: `Guest late: ${guest.name}`,
      description: `${guest.name} (${guest.organization}) is running late.${eta ? ` Updated ETA: ${eta}.` : ''}`,
      location: 'VIP Holding / Main Lobby',
      priorityOverride: 'P2',
    });
    return { ok: true };
  }

  persistState(next);
  return { ok: true };
}

export function requestGuestGatePass(actor: Person, guestId: string): { ok: boolean; error?: string } {
  if (!canManageGuests(actor)) return { ok: false, error: 'Not allowed.' };
  const state = loadState();
  const guest = state.guests.find((g) => g.id === guestId);
  if (!guest) return { ok: false, error: 'Guest not found.' };
  const next: AppState = {
    ...state,
    guests: state.guests.map((g) => (g.id === guestId ? { ...g, gatePassRequested: true } : g)),
  };
  persistState(next);
  createTicket(actor, {
    problemId: 'LOG-GATEPASS',
    description: `Gate pass needed for ${guest.name} (${guest.organization}, ${guest.type}). Call time: ${guest.callTime}.`,
    location: 'North Gate',
  });
  return { ok: true };
}

// --- Broadcasts / Blasts ---
function deliverBroadcastIntoState(state: AppState, broadcast: Broadcast, approver: Person): void {
  const nowIso = getDemoNowIso(state);
  const recipients = state.people.filter((p) => {
    if (p.registrationStatus === 'cancelled') return false;
    switch (broadcast.audience.type) {
      case 'all_participants':
        return p.role === 'participant';
      case 'checked_in':
        return p.role === 'participant' && isPersonCheckedIn(p.id, state);
      case 'staff':
        return p.role !== 'participant';
      case 'committee':
        return p.committee === broadcast.audience.committee;
    }
  });

  let inAppCount = 0;
  let emailCount = 0;
  recipients.forEach((p) => {
    if (broadcast.channels.includes('in-app')) {
      pushNotification(state, p.id, broadcast.title, broadcast.body, {
        channel: 'in-app',
        urgent: broadcast.urgent,
        linkScreen: 'notifications',
      });
      inAppCount += 1;
    }
    if (broadcast.channels.includes('email')) {
      pushNotification(state, p.id, `[Email] ${broadcast.title}`, broadcast.body, {
        channel: 'email',
        urgent: broadcast.urgent,
      });
      emailCount += 1;
    }
  });

  state.broadcasts = state.broadcasts.map((b) =>
    b.id === broadcast.id
      ? {
          ...b,
          status: 'sent',
          approvedById: approver.id,
          approvedByName: approver.fullName,
          approvedAt: nowIso,
          deliveryReport: {
            sent: recipients.length,
            failed: 0,
            inAppCount,
            emailCount,
          },
        }
      : b,
  );
  pushAudit(
    state,
    approver,
    'BLAST_SENT',
    `Sent broadcast "${broadcast.title}" to ${recipients.length} recipients.`,
  );
}

export function createBroadcast(
  actor: Person,
  input: {
    title: string;
    body: string;
    imageDataUrl?: string;
    audience: BroadcastAudience;
    channels: Array<'in-app' | 'email'>;
    urgent: boolean;
  },
): { ok: boolean; broadcast?: Broadcast; error?: string } {
  const canCompose =
    actor.role === 'overall_head' || (actor.role !== 'participant' && actor.committee === 'PUB');
  if (!canCompose) {
    return { ok: false, error: 'Only Publicity staff and Overall Heads can compose announcements.' };
  }
  if (!input.title.trim() || !input.body.trim()) {
    return { ok: false, error: 'Title and message are required.' };
  }
  if (input.channels.length === 0) {
    return { ok: false, error: 'Select at least one delivery channel.' };
  }

  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const selfApproved = actor.role === 'overall_head' && input.urgent;

  const broadcast: Broadcast = {
    id: makeId('b'),
    title: input.title.trim(),
    body: input.body.trim(),
    imageDataUrl: input.imageDataUrl,
    audience: input.audience,
    channels: input.channels,
    urgent: input.urgent,
    status: selfApproved ? 'approved' : 'pending',
    createdById: actor.id,
    createdByName: actor.fullName,
    createdAt: nowIso,
  };

  const next: AppState = { ...state, broadcasts: [broadcast, ...state.broadcasts] };

  if (selfApproved) {
    deliverBroadcastIntoState(next, broadcast, actor);
    persistState(next);
    return { ok: true, broadcast: next.broadcasts.find((b) => b.id === broadcast.id) };
  }

  // Create approval ticket for PUB Heads & Overall Heads — HARD RULE #4: not delivered until approved!
  const seq = next.nextTicketSeq;
  next.nextTicketSeq += 1;
  const ticketId = `t-${seq}`;
  broadcast.linkedTicketId = ticketId;
  next.broadcasts[0] = broadcast;

  const approvalTicket: Ticket = {
    id: ticketId,
    number: `T-${seq}`,
    problemId: input.urgent ? 'PUB-URGENT' : 'PUB-BLAST',
    title: `Blast approval: ${broadcast.title}`,
    description: `${broadcast.body}\n\nAudience: ${JSON.stringify(broadcast.audience)} · Channels: ${broadcast.channels.join(', ')}`,
    actionType: 'BROADCAST',
    priority: input.urgent ? 'P2' : 'P3',
    ownerCommittee: 'PUB',
    alsoCommittees: [],
    reporterId: actor.id,
    reporterName: actor.fullName,
    status: 'NEW',
    escalationLevel: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    events: [
      { id: makeId('te'), at: nowIso, actorId: actor.id, actorName: actor.fullName, kind: 'created', message: 'Submitted announcement preview for Head approval.' },
    ],
  };
  next.tickets = [approvalTicket, ...next.tickets];

  const approvers = new Set([...getCommitteeHeadIds(next, 'PUB'), ...getOverallHeadIds(next)]);
  approvers.forEach((uid) =>
    pushNotification(next, uid, `Blast approval needed: ${broadcast.title}`, `Drafted by ${actor.fullName}. Review preview in Approvals.`, {
      linkScreen: 'approvals',
      linkEntityId: ticketId,
      urgent: input.urgent,
    }),
  );

  persistState(next);
  return { ok: true, broadcast };
}

// --- Finance: Budgets & Receipts ---
export function getVisibleBudgets(viewer: Person, state: AppState = loadState()): Array<Budget & { spent: number; left: number }> {
  const canSeeAll = viewer.role === 'overall_head' || (viewer.role !== 'participant' && viewer.committee === 'FIN');
  if (!canSeeAll && viewer.role !== 'head') return [];

  const list = canSeeAll
    ? state.budgets
    : state.budgets.filter((b) => b.committee === viewer.committee);

  return list.map((b) => {
    const spent = state.receipts
      .filter((r) => r.committee === b.committee)
      .reduce((sum, r) => sum + r.amount, 0);
    return { ...b, spent, left: b.allocated - spent };
  });
}

export function setCommitteeBudget(actor: Person, committee: CommitteeCode, allocated: number): { ok: boolean; error?: string } {
  const allowed = actor.role === 'overall_head' || (actor.role !== 'participant' && actor.committee === 'FIN');
  if (!allowed) return { ok: false, error: 'Only Finance staff or Overall Heads can set budgets.' };
  if (Number.isNaN(allocated) || allocated < 0) return { ok: false, error: 'Enter a valid non-negative amount.' };
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const exists = state.budgets.some((b) => b.committee === committee);
  const updated: Budget = { committee, allocated, updatedAt: nowIso, updatedByName: actor.fullName };
  const next: AppState = {
    ...state,
    budgets: exists ? state.budgets.map((b) => (b.committee === committee ? updated : b)) : [...state.budgets, updated],
  };
  pushAudit(next, actor, 'BUDGET_SET', `Set ${committee} budget to ${allocated}.`);
  persistState(next);
  return { ok: true };
}

export function addReceipt(
  actor: Person,
  input: { committee: CommitteeCode; amount: number; purpose: string; photoDataUrl?: string },
): { ok: boolean; receipt?: Receipt; error?: string } {
  const allowed = actor.role === 'overall_head' || (actor.role !== 'participant' && actor.committee === 'FIN');
  if (!allowed) return { ok: false, error: 'Only Finance staff or Overall Heads can log receipts.' };
  if (Number.isNaN(input.amount) || input.amount <= 0) return { ok: false, error: 'Enter an amount greater than 0.' };
  if (!input.purpose.trim()) return { ok: false, error: 'Enter the purpose for this receipt.' };

  const state = loadState();
  const receipt: Receipt = {
    id: makeId('r'),
    committee: input.committee,
    amount: input.amount,
    purpose: input.purpose.trim(),
    submittedById: actor.id,
    submittedByName: actor.fullName,
    photoDataUrl: input.photoDataUrl,
    createdAt: getDemoNowIso(state),
  };
  const next: AppState = { ...state, receipts: [receipt, ...state.receipts] };
  pushAudit(next, actor, 'RECEIPT_ADDED', `Logged ${input.committee} receipt (${input.amount}): ${receipt.purpose}`);
  persistState(next);
  return { ok: true, receipt };
}

// --- Documents & Verification ---
export async function issueProofOfAttendance(actor: Person): Promise<{ ok: boolean; doc?: IssuedDocument; error?: string }> {
  const state = loadState();
  if (!isPersonCheckedIn(actor.id, state)) {
    return {
      ok: false,
      error: 'Proof of Attendance requires check-in first. Show your QR code at the Secretariat desk.',
    };
  }
  const existing = state.documents.find((d) => d.holderId === actor.id && d.kind === 'proof');
  if (existing) return { ok: true, doc: existing };

  const seq = state.nextDocSeq;
  const ref = await generateDocumentRef(seq, actor.id, 'proof', state.event.id);
  const doc: IssuedDocument = {
    id: makeId('doc'),
    ref,
    seq,
    kind: 'proof',
    holderId: actor.id,
    holderName: actor.fullName,
    holderEmail: actor.email,
    eventId: state.event.id,
    eventName: state.event.name,
    issuedAt: getDemoNowIso(state),
  };
  const next: AppState = {
    ...state,
    nextDocSeq: seq + 1,
    documents: [doc, ...state.documents],
  };
  persistState(next);
  return { ok: true, doc };
}

export async function issueCertificate(actor: Person): Promise<{ ok: boolean; doc?: IssuedDocument; error?: string }> {
  const state = loadState();
  if (!isPersonCheckedIn(actor.id, state)) {
    return {
      ok: false,
      error: 'Certificates are only available to checked-in participants.',
    };
  }
  const endMs = getEventEndTimeMs(state.event);
  if (getDemoNowMs(state) < endMs) {
    return {
      ok: false,
      error: `Certificates unlock after the event ends (${state.event.date} ${state.event.feedbackPromptTime} Asia/Manila).`,
    };
  }
  const existing = state.documents.find((d) => d.holderId === actor.id && d.kind === 'certificate');
  if (existing) return { ok: true, doc: existing };

  const seq = state.nextDocSeq;
  const ref = await generateDocumentRef(seq, actor.id, 'certificate', state.event.id);
  const doc: IssuedDocument = {
    id: makeId('doc'),
    ref,
    seq,
    kind: 'certificate',
    holderId: actor.id,
    holderName: actor.fullName,
    holderEmail: actor.email,
    eventId: state.event.id,
    eventName: state.event.name,
    issuedAt: getDemoNowIso(state),
  };
  const next: AppState = {
    ...state,
    nextDocSeq: seq + 1,
    documents: [doc, ...state.documents],
  };
  persistState(next);
  return { ok: true, doc };
}

export async function verifyDocumentReference(refRaw: string): Promise<{
  valid: boolean;
  doc?: { ref: string; holderName: string; kind: DocumentKind; issuedAt: string; eventName: string };
  reason?: string;
}> {
  const state = loadState();
  const ref = refRaw.trim().toUpperCase();
  const doc = state.documents.find((d) => d.ref.toUpperCase() === ref);
  if (!doc) {
    return { valid: false, reason: 'Document reference not found or tampered.' };
  }
  const sigValid = await verifyDocumentRefSignature(ref, doc.seq, doc.holderId, doc.kind, doc.eventId);
  if (!sigValid) {
    return { valid: false, reason: 'Document signature verification failed.' };
  }
  return {
    valid: true,
    doc: {
      ref: doc.ref,
      holderName: doc.holderName,
      kind: doc.kind,
      issuedAt: doc.issuedAt,
      eventName: doc.eventName,
    },
  };
}

// --- Post-Event Report (STRICTLY NO NAMES; safety reports as category counts only) ---
export function buildAnonymizedEventReport(state: AppState = loadState()) {
  const attendance = getAttendanceStats(state);
  const checkInsByHour: Record<string, number> = {};
  state.checkIns.forEach((ci) => {
    const hr = new Intl.DateTimeFormat('en-PH', {
      timeZone: 'Asia/Manila',
      hour: '2-digit',
      hour12: false,
    }).format(new Date(ci.checkedInAt));
    const key = `${hr}:00`;
    checkInsByHour[key] = (checkInsByHour[key] ?? 0) + 1;
  });

  const nonSafetyTickets = state.tickets.filter((t) => !t.overallHeadOnly && t.problemId !== 'CORE-SAFETY');
  const safetyTickets = state.tickets.filter((t) => t.overallHeadOnly || t.problemId === 'CORE-SAFETY');
  const safetyCategoryCounts: Record<string, number> = {};
  safetyTickets.forEach((t) => {
    const cat = t.isDataIncident ? 'data_incident' : t.sosKind || 'safety';
    safetyCategoryCounts[cat] = (safetyCategoryCounts[cat] ?? 0) + 1;
  });

  const ticketsByCommittee: Record<string, number> = {};
  const ticketsByStatus: Record<string, number> = {};
  nonSafetyTickets.forEach((t) => {
    const c = t.ownerCommittee || 'UNASSIGNED';
    ticketsByCommittee[c] = (ticketsByCommittee[c] ?? 0) + 1;
    ticketsByStatus[t.status] = (ticketsByStatus[t.status] ?? 0) + 1;
  });

  const incidents = nonSafetyTickets.filter((t) => t.actionType === 'INCIDENT');
  const claimTimesMin = incidents
    .filter((i) => i.claimedAt)
    .map((i) => Math.max(0, (new Date(i.claimedAt!).getTime() - new Date(i.createdAt).getTime()) / 60000))
    .sort((a, b) => a - b);

  const medianClaimMin =
    claimTimesMin.length === 0
      ? null
      : claimTimesMin.length % 2 === 1
        ? Math.round(claimTimesMin[Math.floor(claimTimesMin.length / 2)])
        : Math.round((claimTimesMin[claimTimesMin.length / 2 - 1] + claimTimesMin[claimTimesMin.length / 2]) / 2);

  const guestsByStatus: Record<string, number> = {};
  state.guests.forEach((g) => {
    guestsByStatus[g.status] = (guestsByStatus[g.status] ?? 0) + 1;
  });

  const blastsSent = state.broadcasts.filter((b) => b.status === 'sent').length;
  const fbs = state.feedbacks ?? [];
  const avg = (arr: number[]) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);

  return {
    eventName: state.event.name,
    eventDate: state.event.date,
    attendance,
    checkInsByHour,
    ticketsTotal: nonSafetyTickets.length,
    ticketsByCommittee,
    ticketsByStatus,
    incidentsCount: incidents.length,
    safetyCategoryCounts,
    safetyTotal: safetyTickets.length,
    medianTimeToClaimMin: medianClaimMin,
    blastsSent,
    guestsByStatus,
    feedbackUrl: state.event.feedbackUrl,
    feedbackSummary: {
      count: fbs.length,
      overallAvg: avg(fbs.map((f) => f.overall)),
      sessionsAvg: avg(fbs.map((f) => f.sessions)),
      venueAvg: avg(fbs.map((f) => f.venue)),
    },
    // Strictly anonymized CSVs — ZERO names, ZERO emails, ZERO safety report rows
    ticketsCsv: buildCsv(
      ['ticket_number', 'problem_id', 'priority', 'committee', 'status', 'created_at', 'claimed_at', 'completed_at'],
      nonSafetyTickets.map((t) => [
        t.number,
        t.problemId,
        t.priority,
        t.ownerCommittee || 'UNASSIGNED',
        t.status,
        t.createdAt,
        t.claimedAt ?? '',
        t.completedAt ?? '',
      ]),
    ),
    incidentsCsv: buildCsv(
      ['ticket_number', 'problem_id', 'priority', 'committee', 'status', 'escalation_level', 'created_at', 'claimed_at'],
      incidents.map((t) => [
        t.number,
        t.problemId,
        t.priority,
        t.ownerCommittee || 'UNASSIGNED',
        t.status,
        t.escalationLevel,
        t.createdAt,
        t.claimedAt ?? '',
      ]),
    ),
    safetySummaryCsv: buildCsv(
      ['category', 'count'],
      Object.entries(safetyCategoryCounts).map(([cat, count]) => [cat, String(count)]),
    ),
  };
}

// --- Event Setup Update (Overall Head only) ---
export function updateEventSetup(
  actor: Person,
  updatedEvent: EventInfo,
  opts?: { source?: EventUpdate['source']; skipNotification?: boolean },
): {
  ok: boolean;
  errors?: string[];
  updatesCreated?: number;
  updatesMerged?: number;
  notifiedCount?: number;
  summary?: string;
} {
  if (actor.role !== 'overall_head') {
    return { ok: false, errors: ['Only Overall Heads can edit Event Setup.'] };
  }
  const errors = validateEventSetup(updatedEvent);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const state = loadState();
  const prevEvent = state.event;
  const next: AppState = { ...state, event: updatedEvent };
  let meta = { updatesCreated: 0, updatesMerged: 0, notifiedCount: 0, summary: '' };
  if (!opts?.skipNotification) {
    meta = recordEventChangesIntoState(next, actor, prevEvent, updatedEvent, opts?.source ?? 'event_setup');
  }
  pushAudit(next, actor, 'EVENT_SETUP_UPDATED', `Updated event configuration for "${updatedEvent.name}".`);
  persistState(next);
  return { ok: true, ...meta };
}

// --- Undoable Segment Delete (Check #26: deleting then Undo restores with ZERO notifications) ---
export function deleteScheduleSegment(
  actor: Person,
  segmentId: string,
): { ok: boolean; deleted?: ScheduleSegment; error?: string } {
  if (actor.role !== 'overall_head') {
    return { ok: false, error: 'Only Overall Heads can remove schedule segments.' };
  }
  const state = loadState();
  const idx = state.event.segments.findIndex((s) => s.id === segmentId);
  if (idx === -1) return { ok: false, error: 'Segment not found.' };
  if (state.event.segments.length <= 1) {
    return { ok: false, error: 'At least one schedule segment is required.' };
  }
  const seg = state.event.segments[idx];
  const next: AppState = {
    ...state,
    event: {
      ...state.event,
      segments: state.event.segments.filter((s) => s.id !== segmentId),
    },
    pendingDeletedSegment: {
      segment: seg,
      index: idx,
      deletedAt: getDemoNowIso(state),
      deletedById: actor.id,
      deletedByName: actor.fullName,
    },
  };
  persistState(next);
  return { ok: true, deleted: seg };
}

export function undoDeleteScheduleSegment(actor: Person): { ok: boolean; restored?: ScheduleSegment; error?: string } {
  if (actor.role !== 'overall_head') {
    return { ok: false, error: 'Only Overall Heads can undo a schedule deletion.' };
  }
  const state = loadState();
  const pending = state.pendingDeletedSegment;
  if (!pending) return { ok: false, error: 'Nothing to undo.' };
  const nextSegments = [...state.event.segments];
  const insertAt = Math.min(Math.max(0, pending.index), nextSegments.length);
  nextSegments.splice(insertAt, 0, pending.segment);
  const next: AppState = {
    ...state,
    event: { ...state.event, segments: nextSegments },
    pendingDeletedSegment: null,
  };
  persistState(next);
  return { ok: true, restored: pending.segment };
}

export function commitPendingSegmentDelete(actor: Person): { ok: boolean; notifiedCount?: number; error?: string } {
  if (actor.role !== 'overall_head') {
    return { ok: false, error: 'Only Overall Heads can finalize a segment deletion.' };
  }
  const state = loadState();
  const pending = state.pendingDeletedSegment;
  if (!pending) return { ok: true, notifiedCount: 0 };
  // Reconstruct pre-delete event so diffing emits a proper cancellation event update + email!
  const prevSegments = [...state.event.segments];
  prevSegments.splice(Math.min(Math.max(0, pending.index), prevSegments.length), 0, pending.segment);
  const prevEvent: EventInfo = { ...state.event, segments: prevSegments };
  const next: AppState = { ...state, pendingDeletedSegment: null };
  const meta = recordEventChangesIntoState(next, actor, prevEvent, next.event, 'event_setup');
  pushAudit(next, actor, 'SEGMENT_DELETED', `Confirmed removal of segment "${pending.segment.title}".`);
  persistState(next);
  return { ok: true, notifiedCount: meta.notifiedCount };
}

// --- Version Restore (always creates an Event Update for affected audiences) ---
export function restoreEventVersion(
  actor: Person,
  snapshotId: string,
): { ok: boolean; notifiedCount?: number; summary?: string; error?: string } {
  if (actor.role !== 'overall_head') {
    return { ok: false, error: 'Only Overall Heads can restore event versions.' };
  }
  const state = loadState();
  const snap = (state.eventVersions ?? []).find((v) => v.id === snapshotId);
  if (!snap) return { ok: false, error: 'Version snapshot not found.' };
  const prevEvent = state.event;
  const restored: EventInfo = JSON.parse(JSON.stringify(snap.event));
  const next: AppState = { ...state, event: restored, pendingDeletedSegment: null };
  const meta = recordEventChangesIntoState(next, actor, prevEvent, restored, 'version_restore');
  pushAudit(next, actor, 'EVENT_VERSION_RESTORED', `Restored version from ${formatManilaDateTime(snap.at)}.`);
  persistState(next);
  return { ok: true, notifiedCount: meta.notifiedCount, summary: meta.summary };
}

// --- Role-Gated Schedule Change Request / Apply (Checks #24 & #25) ---
export function requestOrApplyScheduleChange(
  actor: Person,
  input: {
    segmentId: string;
    newStartTime?: string;
    newEndTime?: string;
    newRoom?: string;
    newTitle?: string;
    reason: string;
    source?: 'assistant' | 'event_setup';
  },
): {
  ok: boolean;
  applied: boolean;
  approvalCreated?: boolean;
  needsRequestOption?: boolean;
  ticket?: Ticket;
  notifiedCount?: number;
  summary?: string;
  error?: string;
} {
  // Participants can NEVER change the schedule in code — offer request option only
  if (actor.role === 'participant') {
    return {
      ok: false,
      applied: false,
      needsRequestOption: true,
      error: 'Only organizers can change the schedule. You can submit a request to the Programs team instead.',
    };
  }

  const state = loadState();
  const seg = state.event.segments.find((s) => s.id === input.segmentId);
  if (!seg) {
    return { ok: false, applied: false, error: 'Schedule segment not found.' };
  }

  const nextStart = input.newStartTime?.trim() || seg.startTime;
  const nextEnd = input.newEndTime?.trim() || seg.endTime;
  const nextRoom = input.newRoom?.trim() || seg.room;
  const nextTitle = input.newTitle?.trim() || seg.title;

  if (nextStart === seg.startTime && nextEnd === seg.endTime && nextRoom === seg.room && nextTitle === seg.title) {
    return { ok: false, applied: false, error: 'No schedule changes were specified.' };
  }

  // Overall Head applies immediately
  if (actor.role === 'overall_head') {
    const updatedEvent: EventInfo = {
      ...state.event,
      segments: state.event.segments.map((s) =>
        s.id === seg.id
          ? { ...s, startTime: nextStart, endTime: nextEnd, room: nextRoom, title: nextTitle }
          : s,
      ),
    };
    const res = updateEventSetup(actor, updatedEvent, { source: input.source ?? 'assistant' });
    if (!res.ok) {
      return { ok: false, applied: false, error: res.errors?.join(' ') || 'Invalid schedule change.' };
    }
    return {
      ok: true,
      applied: true,
      notifiedCount: res.notifiedCount ?? 0,
      summary: res.summary,
    };
  }

  // Officers & Committee Heads (including PRG Head): create an APPROVAL ticket for Overall Head ONLY
  const seq = state.nextTicketSeq;
  const nowIso = getDemoNowIso(state);
  const diffParts: string[] = [];
  if (nextStart !== seg.startTime || nextEnd !== seg.endTime) {
    diffParts.push(`Time: ${seg.startTime}–${seg.endTime} → ${nextStart}–${nextEnd}`);
  }
  if (nextRoom !== seg.room) {
    diffParts.push(`Room: ${seg.room} → ${nextRoom}`);
  }
  if (nextTitle !== seg.title) {
    diffParts.push(`Title: ${seg.title} → ${nextTitle}`);
  }
  const ticket: Ticket = {
    id: `t-${seq}`,
    number: `T-${seq}`,
    problemId: 'PRG-CHANGE',
    title: `Schedule change approval: ${seg.title}`,
    description: `${diffParts.join('\n')}\nReason: ${input.reason.trim() || 'Requested by organizer.'}`,
    actionType: 'APPROVAL',
    priority: 'P2',
    ownerCommittee: 'PRG',
    alsoCommittees: ['LOG', 'TEC', 'PUB'],
    approverRole: 'overall_head',
    reporterId: actor.id,
    reporterName: actor.fullName,
    status: 'NEW',
    escalationLevel: 0,
    approvalPayload: {
      segmentId: seg.id,
      segmentTitle: seg.title,
      oldStartTime: seg.startTime,
      oldEndTime: seg.endTime,
      oldRoom: seg.room,
      newStartTime: nextStart,
      newEndTime: nextEnd,
      newRoom: nextRoom,
      newTitle: nextTitle,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
    events: [
      {
        id: makeId('te'),
        at: nowIso,
        actorId: actor.id,
        actorName: actor.fullName,
        kind: 'created',
        message: 'Submitted schedule change request for Overall Head approval.',
      },
    ],
  };

  const next: AppState = {
    ...state,
    nextTicketSeq: seq + 1,
    tickets: [ticket, ...state.tickets],
  };
  getOverallHeadIds(next).forEach((uid) =>
    pushNotification(
      next,
      uid,
      `Approval needed: ${ticket.number}`,
      `Schedule change requested for ${seg.title} (${diffParts.join(', ')}).`,
      { linkScreen: 'approvals', linkEntityId: ticket.id, urgent: true },
    ),
  );
  pushAudit(next, actor, 'SCHEDULE_CHANGE_REQUESTED', `Requested schedule change ${ticket.number} for ${seg.title}.`);
  persistState(next);

  return {
    ok: true,
    applied: false,
    approvalCreated: true,
    ticket,
    summary: `Approval request ${ticket.number} sent to Overall Head. The live schedule has not changed yet.`,
  };
}

// --- Event Update Seen / Banner Dismiss / Resend / Manual Adjustment Composer ---
export function markEventUpdateSeen(userId: string, updateId: string): void {
  const state = loadState();
  const next: AppState = {
    ...state,
    eventUpdates: (state.eventUpdates ?? []).map((u) => {
      if (u.id !== updateId) return u;
      if (u.seenByIds.includes(userId)) return u;
      return { ...u, seenByIds: [...u.seenByIds, userId] };
    }),
    notifications: state.notifications.map((n) =>
      n.userId === userId && n.eventUpdateId === updateId ? { ...n, read: true } : n,
    ),
  };
  persistState(next);
}

export function dismissEventUpdateBanner(userId: string, updateId: string): void {
  const state = loadState();
  const next: AppState = {
    ...state,
    eventUpdates: (state.eventUpdates ?? []).map((u) => {
      if (u.id !== updateId) return u;
      if (u.dismissedBannerByIds.includes(userId)) return u;
      return { ...u, dismissedBannerByIds: [...u.dismissedBannerByIds, userId] };
    }),
  };
  persistState(next);
}

export function resendEventUpdateToUnseen(
  actor: Person,
  updateId: string,
): { ok: boolean; resentCount?: number; emailCount?: number; error?: string } {
  if (actor.role !== 'overall_head') {
    return { ok: false, error: 'Only Overall Heads can resend event updates.' };
  }
  const state = loadState();
  const idx = (state.eventUpdates ?? []).findIndex((u) => u.id === updateId);
  if (idx === -1) return { ok: false, error: 'Event update not found.' };
  const next: AppState = {
    ...state,
    eventUpdates: state.eventUpdates!.map((u) => ({ ...u })),
  };
  const target = next.eventUpdates![idx];
  const unseenIds = target.recipientIds.filter((uid) => !target.seenByIds.includes(uid));
  if (unseenIds.length === 0) {
    return { ok: true, resentCount: 0, emailCount: 0 };
  }
  const res = deliverEventUpdateIntoState(next, target, {
    onlyRecipientIds: unseenIds,
    emailReason: 'resend',
  });
  pushAudit(next, actor, 'EVENT_UPDATE_RESENT', `Resent update ${target.id} to ${unseenIds.length} unseen recipient(s).`);
  persistState(next);
  return { ok: true, resentCount: res.notifiedCount, emailCount: res.emailCount };
}

export function createManualEventUpdate(
  actor: Person,
  input: {
    type: EventUpdateType;
    summary: string;
    audience: EventUpdateAudience;
    audienceCommittee?: CommitteeCode;
    channels: EventUpdateChannel[];
    scheduledFor?: string;
    urgent?: boolean;
  },
): {
  ok: boolean;
  update?: EventUpdate;
  needsApproval?: boolean;
  notifiedCount?: number;
  error?: string;
} {
  if (ROLE_RANK[actor.role] < ROLE_RANK.head) {
    return { ok: false, error: 'Only Heads and Overall Heads can announce event adjustments.' };
  }
  if (!input.summary.trim()) {
    return { ok: false, error: 'Enter a clear message for the announcement.' };
  }
  if (input.channels.length === 0) {
    return { ok: false, error: 'Select at least one channel.' };
  }

  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const nowMs = getDemoNowMs(state);
  const isOh = actor.role === 'overall_head';
  const isMajor =
    input.type === 'advisory' || input.type === 'cancellation' || Boolean(input.urgent);
  const scheduledMs = input.scheduledFor ? new Date(input.scheduledFor).getTime() : NaN;
  const isScheduled = isOh && !Number.isNaN(scheduledMs) && scheduledMs > nowMs && !(input.urgent && input.type === 'advisory');

  const update: EventUpdate = {
    id: makeId('upd'),
    type: input.type,
    summary: input.summary.trim(),
    changes: [],
    audience: input.audience,
    audienceCommittee: input.audience === 'committee' ? input.audienceCommittee : undefined,
    source: 'manual',
    createdById: actor.id,
    createdByName: actor.fullName,
    createdAt: nowIso,
    updatedAt: nowIso,
    scheduledFor: isScheduled ? new Date(scheduledMs).toISOString() : undefined,
    status: !isOh ? 'pending_approval' : isScheduled ? 'scheduled' : 'sent',
    channels: isMajor ? Array.from(new Set([...input.channels, 'email'])) : input.channels,
    isMajor,
    recipientIds: [],
    seenByIds: [],
    dismissedBannerByIds: [],
    emailSentToIds: [],
  };

  const next: AppState = {
    ...state,
    eventUpdates: [update, ...(state.eventUpdates ?? [])],
  };

  if (isOh && !isScheduled) {
    const res = deliverEventUpdateIntoState(next, update);
    pushAudit(next, actor, 'EVENT_UPDATE_SENT', `Sent manual ${update.type} to ${res.notifiedCount} recipient(s).`);
    persistState(next);
    return { ok: true, update, notifiedCount: res.notifiedCount };
  }

  if (isOh && isScheduled) {
    pushAudit(next, actor, 'EVENT_UPDATE_SCHEDULED', `Scheduled manual ${update.type} for ${update.scheduledFor}.`);
    persistState(next);
    return { ok: true, update, notifiedCount: 0 };
  }

  // Heads MUST receive Overall Head approval via the existing blast approval flow
  const seq = next.nextTicketSeq;
  next.nextTicketSeq += 1;
  const ticketId = `t-${seq}`;
  update.linkedTicketId = ticketId;
  next.eventUpdates![0] = update;

  const approvalTicket: Ticket = {
    id: ticketId,
    number: `T-${seq}`,
    problemId: 'PRG-MOVED',
    title: `Adjustment approval: ${update.summary.slice(0, 60)}`,
    description: `${update.summary}\n\nType: ${update.type} · Audience: ${update.audience}${update.audienceCommittee ? ` (${update.audienceCommittee})` : ''} · Channels: ${update.channels.join(', ')}`,
    actionType: 'BROADCAST',
    priority: isMajor ? 'P2' : 'P3',
    ownerCommittee: 'PUB',
    alsoCommittees: ['PRG'],
    approverRole: 'overall_head',
    reporterId: actor.id,
    reporterName: actor.fullName,
    status: 'NEW',
    escalationLevel: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    events: [
      {
        id: makeId('te'),
        at: nowIso,
        actorId: actor.id,
        actorName: actor.fullName,
        kind: 'created',
        message: 'Submitted manual event adjustment for Overall Head approval.',
      },
    ],
  };
  next.tickets = [approvalTicket, ...next.tickets];
  getOverallHeadIds(next).forEach((uid) =>
    pushNotification(next, uid, `Approval needed: ${approvalTicket.number}`, `Manual adjustment drafted by ${actor.fullName}.`, {
      linkScreen: 'approvals',
      linkEntityId: ticketId,
      urgent: isMajor,
    }),
  );
  persistState(next);
  return { ok: true, update, needsApproval: true };
}

// --- Notifications ---
export function markNotificationRead(userId: string, notifId: string): void {
  const state = loadState();
  const next: AppState = {
    ...state,
    notifications: state.notifications.map((n) =>
      n.id === notifId && n.userId === userId ? { ...n, read: true } : n,
    ),
  };
  persistState(next);
}

export function markAllNotificationsRead(userId: string): void {
  const state = loadState();
  const next: AppState = {
    ...state,
    notifications: state.notifications.map((n) => (n.userId === userId ? { ...n, read: true } : n)),
  };
  persistState(next);
}

// --- AI Rate Limiting (20 AI-handled messages / hour; emergencies never limited) ---
export function checkAndRecordAiRateLimit(personId: string): { allowed: boolean; remaining: number } {
  const state = loadState();
  const nowMs = getDemoNowMs(state);
  const oneHourAgo = nowMs - 3600000;
  const recent = (state.aiRateLog[personId] ?? []).filter((iso) => new Date(iso).getTime() >= oneHourAgo);
  if (recent.length >= 20) {
    return { allowed: false, remaining: 0 };
  }
  const next: AppState = {
    ...state,
    aiRateLog: {
      ...state.aiRateLog,
      [personId]: [...recent, new Date(nowMs).toISOString()],
    },
  };
  persistState(next);
  return { allowed: true, remaining: 19 - recent.length };
}

// --- Chat History Persistence ---
export function appendChatMessage(userId: string, message: ChatMessage): void {
  const state = loadState();
  const existing = state.chatByUser[userId] ?? [];
  const next: AppState = {
    ...state,
    chatByUser: {
      ...state.chatByUser,
      [userId]: [...existing, message],
    },
  };
  persistState(next);
}

export function updateChatMessage(
  userId: string,
  messageId: string,
  updater: (msg: ChatMessage) => ChatMessage,
): void {
  const state = loadState();
  const existing = state.chatByUser[userId] ?? [];
  const next: AppState = {
    ...state,
    chatByUser: {
      ...state.chatByUser,
      [userId]: existing.map((m) => (m.id === messageId ? updater(m) : m)),
    },
  };
  persistState(next);
}

// --- Feedback & Language ---
export function submitEventFeedback(
  actor: Person,
  input: { overall: number; sessions: number; venue: number; comment?: string },
): { ok: boolean; error?: string } {
  const state = loadState();
  const list = state.feedbacks ?? [];
  if (list.some((f) => f.userId === actor.id)) {
    return { ok: false, error: 'You have already submitted event feedback. Thank you!' };
  }
  const entry = {
    id: makeId('fb'),
    userId: actor.id,
    overall: Math.max(1, Math.min(5, Math.round(input.overall))),
    sessions: Math.max(1, Math.min(5, Math.round(input.sessions))),
    venue: Math.max(1, Math.min(5, Math.round(input.venue))),
    comment: input.comment?.trim() || undefined,
    createdAt: getDemoNowIso(state),
  };
  const next: AppState = { ...state, feedbacks: [entry, ...list] };
  persistState(next);
  return { ok: true };
}

export function setAppLanguage(language: 'en' | 'tl'): void {
  const state = loadState();
  persistState({ ...state, language });
}

// --- Privacy, Consent, Data Subject Rights, Data Incidents & Retention Storage Helpers ---
export function saveUserConsent(
  actor: Person,
  version: string,
  optional: { mediaPhotos: boolean; emailAnnouncements: boolean; improveAnswers: boolean },
): { ok: boolean; error?: string } {
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    people: state.people.map((p) =>
      p.id === actor.id
        ? {
            ...p,
            consent: {
              version,
              agreedAt: nowIso,
              mediaPhotos: Boolean(optional.mediaPhotos),
              emailAnnouncements: Boolean(optional.emailAnnouncements),
              improveAnswers: Boolean(optional.improveAnswers),
            },
          }
        : p,
    ),
  };
  pushAudit(next, actor, 'CONSENT_GIVEN', `Accepted privacy notice v${version}.`);
  persistState(next);
  return { ok: true };
}

export function updateUserOptionalConsents(
  actor: Person,
  optional: { mediaPhotos: boolean; emailAnnouncements: boolean; improveAnswers: boolean },
  fallbackVersion: string,
): { ok: boolean } {
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    people: state.people.map((p) =>
      p.id === actor.id
        ? {
            ...p,
            consent: {
              version: p.consent?.version ?? fallbackVersion,
              agreedAt: p.consent?.agreedAt ?? nowIso,
              mediaPhotos: Boolean(optional.mediaPhotos),
              emailAnnouncements: Boolean(optional.emailAnnouncements),
              improveAnswers: Boolean(optional.improveAnswers),
            },
          }
        : p,
    ),
  };
  pushAudit(next, actor, 'CONSENT_UPDATED', `Updated optional consent preferences.`);
  persistState(next);
  return { ok: true };
}

export function deleteUserChatHistory(actor: Person): { ok: boolean; deletedCount: number } {
  const state = loadState();
  const prevCount = (state.chatByUser[actor.id] ?? []).length;
  const nextChatByUser = { ...state.chatByUser };
  delete nextChatByUser[actor.id];
  const next: AppState = { ...state, chatByUser: nextChatByUser };
  pushAudit(next, actor, 'CHAT_DELETED', `Deleted ${prevCount} own chat message(s).`);
  persistState(next);
  return { ok: true, deletedCount: prevCount };
}

export function requestUserAccountDeletion(actor: Person): { ok: boolean; scheduledFor: string } {
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const retentionDays = state.event.retentionPolicy?.ticketsDays ?? 90;
  const scheduledFor = new Date(getDemoNowMs(state) + retentionDays * 86400000).toISOString();
  const next: AppState = {
    ...state,
    people: state.people.map((p) =>
      p.id === actor.id
        ? {
            ...p,
            registrationStatus: 'cancelled',
            cancelledAt: p.cancelledAt ?? nowIso,
            deletionRequestedAt: nowIso,
            deletionScheduledFor: scheduledFor,
          }
        : p,
    ),
  };
  pushAudit(next, actor, 'ACCOUNT_DELETION_REQUESTED', `Requested account deletion for ${actor.id}.`);
  pushNotification(
    next,
    actor.id,
    'Deletion request recorded',
    'Your QR pass is deactivated and your personal data is scheduled for erasure. Anonymous event counts and de-identified safety reports are retained as required for accountability.',
  );
  persistState(next);
  return { ok: true, scheduledFor };
}

export function createDataIncidentRecord(
  actor: Person,
  input: { summary: string; affectedScope: string; discoveredAt: string; immediateAction?: string },
): { ok: boolean; ticket?: Ticket; error?: string } {
  if (ROLE_RANK[actor.role] < ROLE_RANK.head) {
    return { ok: false, error: 'Only Heads and Overall Heads can report a data incident.' };
  }
  if (!input.summary.trim() || !input.affectedScope.trim()) {
    return { ok: false, error: 'Include a brief summary and affected scope (no leaked personal data).' };
  }
  const state = loadState();
  const nowIso = getDemoNowIso(state);
  const seq = state.nextTicketSeq;
  const ticket: Ticket = {
    id: `t-${seq}`,
    number: `T-${seq}`,
    problemId: 'CORE-SAFETY',
    title: 'Data Privacy Incident (RA 10173)',
    description: `${input.summary.trim()}\n\nAffected scope: ${input.affectedScope.trim()}\nDiscovered: ${input.discoveredAt || nowIso}${input.immediateAction?.trim() ? `\nImmediate action: ${input.immediateAction.trim()}` : ''}`,
    actionType: 'INCIDENT',
    priority: 'P1',
    alsoCommittees: [],
    overallHeadOnly: true,
    isDataIncident: true,
    breachChecklist: {
      contain: false,
      assess: false,
      notify_dpo: false,
      notify_npc: false,
      record_actions: false,
    },
    reporterId: actor.id,
    reporterName: actor.fullName,
    status: 'NEW',
    escalationLevel: 2,
    lastAlertAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
    events: [
      {
        id: makeId('te'),
        at: nowIso,
        actorId: actor.id,
        actorName: actor.fullName,
        kind: 'created',
        message: 'Confidential data incident escalated to Overall Heads.',
      },
    ],
  };

  const next: AppState = {
    ...state,
    nextTicketSeq: seq + 1,
    tickets: [ticket, ...state.tickets],
  };
  getOverallHeadIds(next).forEach((id) =>
    pushNotification(next, id, 'Confidential alert', 'New confidential report — open the app', {
      linkScreen: 'dashboard',
      linkEntityId: ticket.id,
      urgent: true,
    }),
  );
  pushAudit(next, actor, 'DATA_INCIDENT_REPORTED', `Reported data incident ${ticket.number}.`);
  persistState(next);
  return { ok: true, ticket };
}

export function updateDataIncidentChecklist(
  actor: Person,
  ticketId: string,
  key: string,
  checked: boolean,
): { ok: boolean; error?: string } {
  if (actor.role !== 'overall_head') {
    return { ok: false, error: 'Only Overall Heads can update the breach response checklist.' };
  }
  const state = loadState();
  const ticket = state.tickets.find((t) => t.id === ticketId && t.isDataIncident);
  if (!ticket) return { ok: false, error: 'Data incident ticket not found.' };
  const nowIso = getDemoNowIso(state);
  const next: AppState = {
    ...state,
    tickets: state.tickets.map((t) =>
      t.id === ticketId
        ? {
            ...t,
            updatedAt: nowIso,
            breachChecklist: {
              ...(t.breachChecklist ?? {}),
              [key]: checked,
            },
          }
        : t,
    ),
  };
  pushAudit(next, actor, 'BREACH_CHECKLIST_UPDATED', `Updated ${key}=${checked ? 'done' : 'open'} on ${ticket.number}.`);
  persistState(next);
  return { ok: true };
}

export interface RetentionPurgeSummary {
  purgedChats: number;
  purgedTickets: number;
  deidentifiedSafety: number;
  purgedCheckIns: number;
  purgedDocs: number;
  purgedAudit: number;
  deidentifiedAccounts: number;
  ranAt: string;
}

export function runRetentionPurge(actor?: Person): RetentionPurgeSummary {
  const state = loadState();
  const nowMs = getDemoNowMs(state);
  const nowIso = new Date(nowMs).toISOString();
  const policy = state.event.retentionPolicy ?? {
    chatDays: 30,
    ticketsDays: 90,
    docsDays: 365,
    auditDays: 365,
  };
  const eventEndMs = getEventEndTimeMs(state.event);
  const dayMs = 86400000;

  let purgedChats = 0;
  const nextChatByUser: Record<string, ChatMessage[]> = {};
  for (const [uid, msgs] of Object.entries(state.chatByUser)) {
    const kept = msgs.filter((m) => {
      const refMs = Math.max(eventEndMs, new Date(m.createdAt).getTime());
      const expired = nowMs - refMs >= policy.chatDays * dayMs;
      if (expired) purgedChats += 1;
      return !expired;
    });
    if (kept.length > 0) nextChatByUser[uid] = kept;
  }

  let purgedTickets = 0;
  let deidentifiedSafety = 0;
  const nextTickets: Ticket[] = [];
  for (const t of state.tickets) {
    const ageMs = nowMs - new Date(t.createdAt).getTime();
    if (t.overallHeadOnly || t.problemId === 'CORE-SAFETY') {
      if (ageMs >= policy.ticketsDays * dayMs && t.reporterName !== 'De-identified') {
        deidentifiedSafety += 1;
        nextTickets.push({
          ...t,
          reporterId: 'deidentified',
          reporterName: 'De-identified',
          location: t.location ? 'Redacted (retention)' : undefined,
          description: '[De-identified under retention policy — category retained for accountability]',
          events: t.events.map((e) => ({ ...e, actorName: 'De-identified' })),
        });
      } else {
        nextTickets.push(t);
      }
    } else if (ageMs >= policy.ticketsDays * dayMs) {
      purgedTickets += 1;
    } else {
      nextTickets.push(t);
    }
  }

  const prevCheckIns = state.checkIns.length;
  const nextCheckIns = state.checkIns.filter((ci) => nowMs - new Date(ci.checkedInAt).getTime() < policy.docsDays * dayMs);
  const purgedCheckIns = prevCheckIns - nextCheckIns.length;

  const prevDocs = state.documents.length;
  const nextDocs = state.documents.filter((d) => nowMs - new Date(d.issuedAt).getTime() < policy.docsDays * dayMs);
  const purgedDocs = prevDocs - nextDocs.length;

  let deidentifiedAccounts = 0;
  const nextPeople = state.people.map((p) => {
    if (p.deletionScheduledFor && !p.deidentified && nowMs >= new Date(p.deletionScheduledFor).getTime()) {
      deidentifiedAccounts += 1;
      return {
        ...p,
        fullName: 'Deleted User',
        email: `deleted-${p.id}@redacted.invalid`,
        studentId: undefined,
        yearCourse: undefined,
        notes: undefined,
        consent: undefined,
        deidentified: true,
      };
    }
    return p;
  });

  const prevAudit = state.auditLog.length;
  const nextAudit = state.auditLog.filter((a) => nowMs - new Date(a.at).getTime() < policy.auditDays * dayMs);
  const purgedAudit = prevAudit - nextAudit.length;

  const next: AppState = {
    ...state,
    people: nextPeople,
    chatByUser: nextChatByUser,
    tickets: nextTickets,
    checkIns: nextCheckIns,
    documents: nextDocs,
    auditLog: nextAudit,
    lastRetentionPurgeAt: nowIso,
  };

  pushAudit(
    next,
    actor ? { id: actor.id, fullName: actor.fullName } : { id: 'system', fullName: 'Retention Job' },
    'RETENTION_PURGE',
    `Counts: chats=${purgedChats}, tickets=${purgedTickets}, safety_deid=${deidentifiedSafety}, checkIns=${purgedCheckIns}, docs=${purgedDocs}, audit=${purgedAudit}, accounts=${deidentifiedAccounts}.`,
  );
  persistState(next);

  return {
    purgedChats,
    purgedTickets,
    deidentifiedSafety,
    purgedCheckIns,
    purgedDocs,
    purgedAudit,
    deidentifiedAccounts,
    ranAt: nowIso,
  };
}

// Isolated snapshot helper used strictly by the live Privacy Self-Test runner & unit tests
export function runWithIsolatedState<T>(fn: () => Promise<T>): Promise<T> {
  const prevMemory = memoryState ? JSON.parse(JSON.stringify(memoryState)) : null;
  const prevIsolated = isIsolatedSandbox;
  isIsolatedSandbox = true;
  memoryState = createSeedState();
  return fn().finally(() => {
    memoryState = prevMemory;
    isIsolatedSandbox = prevIsolated;
  });
}

// Reset helper strictly for unit tests
export function __resetMemoryStateForTests(custom?: AppState): void {
  memoryState = custom ?? createSeedState();
}
