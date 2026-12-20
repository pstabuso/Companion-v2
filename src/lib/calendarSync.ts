// Google Calendar sync (via Activepieces) for schedule changes.
//
// PRIVACY: only PUBLIC schedule fields leave the browser — segment title, times,
// room, speaker, plus the event name/date/venue. Never techNotes, Wi-Fi, people,
// tickets or anything personal. The server (/api/automation/calendar-sync)
// re-validates the payload and holds the Activepieces webhook URL; the browser
// never sees it.

import type { EventInfo, ScheduleSegment } from './types';

export const CALENDAR_SYNC_ENDPOINT = '/api/automation/calendar-sync';

export interface CalendarSegmentPayload {
  segmentId: string;
  title: string;
  startTime: string; // HH:mm, Asia/Manila
  endTime: string; // HH:mm, Asia/Manila
  room: string;
  speaker?: string;
}

export interface CalendarSyncPayload {
  mode: 'changes' | 'full';
  eventId: string;
  eventName: string;
  date: string; // YYYY-MM-DD, Asia/Manila
  venueName: string;
  upserts: CalendarSegmentPayload[];
  deletes: string[]; // segment ids removed from the schedule
}

export interface CalendarSyncResult {
  ok: boolean;
  configured: boolean;
  message: string;
  upserted?: number;
  deleted?: number;
}

function toPublicSegment(seg: ScheduleSegment): CalendarSegmentPayload {
  const out: CalendarSegmentPayload = {
    segmentId: seg.id,
    title: seg.title,
    startTime: seg.startTime,
    endTime: seg.endTime,
    room: seg.room,
  };
  if (seg.speaker && seg.speaker.trim()) out.speaker = seg.speaker.trim();
  return out;
}

function publicFieldsDiffer(a: ScheduleSegment, b: ScheduleSegment): boolean {
  return (
    a.title !== b.title ||
    a.startTime !== b.startTime ||
    a.endTime !== b.endTime ||
    a.room !== b.room ||
    (a.speaker ?? '') !== (b.speaker ?? '')
  );
}

/**
 * Builds the calendar payload for a change from `prev` to `next`.
 * mode "full" (prev = null) sends every segment, for the first sync or a resync.
 * Returns null when nothing calendar-relevant changed.
 */
export function buildCalendarSyncPayload(prev: EventInfo | null, next: EventInfo): CalendarSyncPayload | null {
  const base = {
    eventId: next.id,
    eventName: next.name,
    date: next.date,
    venueName: next.venueName,
  };

  if (!prev) {
    return { mode: 'full', ...base, upserts: next.segments.map(toPublicSegment), deletes: [] };
  }

  // A new date or venue changes every calendar entry.
  const everyEntryChanged = prev.date !== next.date || prev.venueName !== next.venueName || prev.name !== next.name;
  const prevById = new Map(prev.segments.map((s) => [s.id, s]));
  const nextIds = new Set(next.segments.map((s) => s.id));

  const upserts = next.segments
    .filter((s) => {
      const old = prevById.get(s.id);
      return everyEntryChanged || !old || publicFieldsDiffer(old, s);
    })
    .map(toPublicSegment);
  const deletes = prev.segments.filter((s) => !nextIds.has(s.id)).map((s) => s.id);

  if (upserts.length === 0 && deletes.length === 0) return null;
  return { mode: 'changes', ...base, upserts, deletes };
}

/** Sends the payload to Companion's server. Never throws. */
export async function sendCalendarSync(
  payload: CalendarSyncPayload,
  fetchFn: typeof fetch | undefined = typeof fetch === 'function' ? fetch : undefined,
): Promise<CalendarSyncResult> {
  if (!fetchFn || typeof window === 'undefined') {
    return { ok: false, configured: false, message: 'Calendar sync only runs in the browser.' };
  }
  try {
    const resp = await fetchFn(CALENDAR_SYNC_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    });
    const data = (await resp.json().catch(() => ({}))) as Partial<CalendarSyncResult> & { error?: string };
    if (resp.ok && data.ok) {
      return {
        ok: true,
        configured: true,
        message: `Sent to Google Calendar: ${data.upserted ?? 0} updated, ${data.deleted ?? 0} removed.`,
        upserted: data.upserted,
        deleted: data.deleted,
      };
    }
    return {
      ok: false,
      configured: data.configured !== false,
      message: data.error ?? `Calendar sync failed (HTTP ${resp.status}).`,
    };
  } catch {
    return { ok: false, configured: true, message: 'Calendar sync could not reach the server.' };
  }
}

let lastResult: CalendarSyncResult | null = null;

/** Fire-and-forget sync used after an event change is applied. */
export function queueCalendarSync(prev: EventInfo, next: EventInfo): void {
  const payload = buildCalendarSyncPayload(prev, next);
  if (!payload) return;
  void sendCalendarSync(payload).then((res) => {
    lastResult = res;
  });
}

export function getLastCalendarSyncResult(): CalendarSyncResult | null {
  return lastResult;
}
