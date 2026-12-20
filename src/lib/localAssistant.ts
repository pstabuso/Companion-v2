/**
 * LOCAL, ROLE-AWARE ASSISTANT LAYER
 *
 * Answers common requests on the device, from data the current role is already
 * allowed to see, so the chat stays useful when the AI service is unavailable
 * (no GEMINI_API_KEY, offline, rate-limited) and never sends those requests out.
 * Every tool still goes through canUseTool + dataAccess, so "View as" roles get
 * exactly the access of the person they act as.
 */
import { canUseTool, getSuggestionChipsForPerson } from './capabilities';
import { getCurrentAndNextSegment } from './rules';
import type { EventInfo, Person } from './types';

/** Tools that only read data the actor may already see. Safe to run without a confirm card. */
export const READ_ONLY_TOOLS = new Set([
  'getSchedule',
  'getEventInfo',
  'getMyRegistration',
  'listMyTickets',
  'getContacts',
  'getFeedbackLink',
  'listCommitteeTickets',
  'listApprovals',
  'getAttendanceStats',
  'listGuests',
  'getBudget',
  'buildEventReport',
  'whatChanged',
]);

export function isReadOnlyToolCall(toolName: string, args: Record<string, unknown> = {}): boolean {
  if (toolName === 'getAttendanceStats' && args.openScan) return false; // opens the scanner screen
  return READ_ONLY_TOOLS.has(toolName);
}

export function roleLabel(person: Person): string {
  switch (person.role) {
    case 'participant':
      return 'Participant';
    case 'overall_head':
      return 'Overall Head';
    case 'head':
      return `${person.committee ?? ''} Head`.trim();
    default:
      return `${person.committee ?? ''} Officer`.trim();
  }
}

function chipList(person: Person): string {
  return getSuggestionChipsForPerson(person)
    .filter((c) => c !== 'Open dashboard')
    .map((c) => `• ${c}`)
    .join('\n');
}

export function isGreetingOrHelp(text: string): boolean {
  const q = text.toLowerCase().trim().replace(/[!.?]+$/, '');
  return (
    /^(hi|hello|hey|yo|good (morning|afternoon|evening)|kumusta|musta)\b/.test(q) && q.split(/\s+/).length <= 4
  ) || /\b(help|what can you do|what can i ask|how do i use|commands|menu)\b/.test(q);
}

export function helpReply(person: Person): string {
  const first = person.fullName.split(' ')[0];
  return `Hi ${first}! You're using Companion as ${roleLabel(person)}. Here's what I can help you with:\n${chipList(person)}\n\nYou can also ask about the schedule, rooms, the clinic, Wi-Fi, or report a problem.`;
}

export function isWhatsNextQuestion(text: string): boolean {
  return /\b(what'?s next|whats next|what is next|next session|next segment|up next|what'?s happening|happening now|what'?s on now|what is on now|current session)\b/i.test(
    text,
  );
}

export function whatsNextReply(event: EventInfo, nowMs: number): string {
  const { current, next } = getCurrentAndNextSegment(event.segments, nowMs, event.date);
  const fmt = (s: { startTime: string; endTime: string; title: string; room: string }) =>
    `${s.title} · ${s.startTime}–${s.endTime} · ${s.room}`;
  if (!current && !next) {
    return `${event.name} has no more sessions today. Thanks for joining!`;
  }
  const parts: string[] = [];
  if (current) parts.push(`Happening now: ${fmt(current)}`);
  if (next) parts.push(`Up next: ${fmt(next)}`);
  return `${parts.join('\n')}\n\nOpen Schedule for the full day.`;
}

export function roleRefusalReply(person: Person): string {
  return `That isn't available for your role (${roleLabel(person)}), so nothing was shown or changed. Here's what I can help you with:\n${chipList(person)}`;
}

export function unsureReply(person: Person, base: string): string {
  return `${base}\n\nTry one of these:\n${chipList(person)}`;
}

/** True when this person may run the tool, using the app's own role rules. */
export function mayUseTool(person: Person, toolName: string): boolean {
  return canUseTool(person, toolName);
}
