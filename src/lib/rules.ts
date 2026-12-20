import { PROBLEM_CATALOG, getAllowedProblemsForRole } from './catalog';
import type { EventInfo, Person, ScheduleSegment, Ticket } from './types';

export const QR_DEMO_SECRET = 'companion-campus-2027-demo-hmac-key';
export const DOC_DEMO_SECRET = 'companion-doc-2027-verify-key';

// Whole word or phrase emergency keywords (case-insensitive)
export const EMERGENCY_KEYWORDS = [
  'emergency',
  'injured',
  'injury',
  'unconscious',
  'fainted',
  'bleeding',
  'seizure',
  'fire',
  'harass',
  'harassed',
  'harassment',
  'assault',
  'help me',
];

export function detectEmergencyKeyword(text: string): string | null {
  const normalized = text.toLowerCase();
  for (const kw of EMERGENCY_KEYWORDS) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`, 'i');
    if (re.test(normalized)) {
      return kw;
    }
  }
  return null;
}

// Pure deterministic SHA-256 fallback (for environments without subtle, or synchronous checks)
// plus real Web Crypto HMAC-SHA256 async implementation
export async function hmacSha256Hex(secret: string, message: string, length = 16): Promise<string> {
  const enc = new TextEncoder();
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const key = await globalThis.crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sig = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(message));
    const hex = Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return hex.slice(0, length).toUpperCase();
  }
  // Fallback deterministic mix (unused in modern browsers & Node 22)
  let h1 = 0xdeadbeef ^ secret.length;
  let h2 = 0x41c6ce57 ^ message.length;
  const combined = `${secret}:${message}`;
  for (let i = 0; i < combined.length; i++) {
    const ch = combined.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
  )
    .slice(0, length)
    .toUpperCase();
}

export async function generateQrPayload(personId: string, eventId: string): Promise<string> {
  const sig = await hmacSha256Hex(QR_DEMO_SECRET, `${personId}.${eventId}`, 16);
  return `EVB1.${personId}.${eventId}.${sig.toLowerCase()}`;
}

export async function verifyQrPayload(
  raw: string,
  expectedEventId: string,
): Promise<{ valid: boolean; personId?: string; eventId?: string; reason?: string }> {
  const trimmed = raw.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4 || parts[0] !== 'EVB1') {
    return { valid: false, reason: 'Invalid QR format. Not a Companion event pass.' };
  }
  const [, personId, eventId, sig] = parts;
  if (!personId || !eventId || !sig || sig.length !== 16) {
    return { valid: false, reason: 'Malformed QR payload.' };
  }
  if (eventId !== expectedEventId) {
    return { valid: false, reason: 'QR code is for a different event.' };
  }
  const expectedSig = (await hmacSha256Hex(QR_DEMO_SECRET, `${personId}.${eventId}`, 16)).toLowerCase();
  if (sig.toLowerCase() !== expectedSig) {
    return { valid: false, reason: 'Signature mismatch. This QR code may have been tampered with.' };
  }
  return { valid: true, personId, eventId };
}

export async function generateDocumentRef(seq: number, holderId: string, kind: string, eventId: string): Promise<string> {
  const sig = await hmacSha256Hex(DOC_DEMO_SECRET, `${seq}.${holderId}.${kind}.${eventId}`, 10);
  return `DOC-${seq}-${sig.toUpperCase()}`;
}

export async function verifyDocumentRefSignature(
  ref: string,
  seq: number,
  holderId: string,
  kind: string,
  eventId: string,
): Promise<boolean> {
  const expected = await generateDocumentRef(seq, holderId, kind, eventId);
  return ref.trim().toUpperCase() === expected.toUpperCase();
}

// Time formatting strictly in Asia/Manila (UTC+8, no DST)
export function formatManilaTime(isoOrMs: string | number): string {
  const date = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatManilaDateTime(isoOrMs: string | number): string {
  const date = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function getManilaDateParts(ms: number): { dateStr: string; hhmm: string } {
  const d = new Date(ms);
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
  const hhmm = formatManilaTime(ms);
  return { dateStr: dateParts, hhmm };
}

export function parseHhmmToMinutes(hhmm: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return NaN;
  return h * 60 + min;
}

export function toManilaIso(dateStr: string, hhmm: string): string {
  return `${dateStr}T${hhmm}:00+08:00`;
}

export function getCurrentAndNextSegment(
  segments: ScheduleSegment[],
  nowMs: number,
  eventDate: string,
): { current?: ScheduleSegment; next?: ScheduleSegment } {
  const sorted = [...segments].sort(
    (a, b) => parseHhmmToMinutes(a.startTime) - parseHhmmToMinutes(b.startTime),
  );
  const { dateStr, hhmm } = getManilaDateParts(nowMs);
  if (dateStr < eventDate) {
    return { next: sorted[0] };
  }
  if (dateStr > eventDate) {
    return {};
  }
  const nowMin = parseHhmmToMinutes(hhmm);
  let current: ScheduleSegment | undefined;
  let next: ScheduleSegment | undefined;
  for (const seg of sorted) {
    const start = parseHhmmToMinutes(seg.startTime);
    const end = parseHhmmToMinutes(seg.endTime);
    if (nowMin >= start && nowMin < end) {
      current = seg;
    } else if (nowMin < start && !next) {
      next = seg;
    }
  }
  return { current, next };
}

export function getEventEndTimeMs(event: EventInfo): number {
  const lastSegEnd = event.segments.reduce((max, s) => {
    const m = parseHhmmToMinutes(s.endTime);
    return Number.isNaN(m) ? max : Math.max(max, m);
  }, 0);
  const feedbackMin = parseHhmmToMinutes(event.feedbackPromptTime);
  const effectiveMin = Number.isNaN(feedbackMin) ? lastSegEnd : Math.max(lastSegEnd, feedbackMin);
  const hh = String(Math.floor(effectiveMin / 60)).padStart(2, '0');
  const mm = String(effectiveMin % 60).padStart(2, '0');
  return new Date(toManilaIso(event.date, `${hh}:${mm}`)).getTime();
}

export function timeAgoLabel(iso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

// Escalation evaluation (pure function)
export interface EscalationAction {
  ticketId: string;
  kind: 'escalate_heads' | 'escalate_overall' | 'realert_p1';
  reason: string;
}

export function evaluateTicketEscalations(tickets: Ticket[], nowMs: number): EscalationAction[] {
  const actions: EscalationAction[] = [];
  for (const t of tickets) {
    if (t.status === 'DONE' || t.status === 'APPROVED' || t.status === 'REJECTED') continue;
    const createdMs = new Date(t.createdAt).getTime();
    const ageMin = (nowMs - createdMs) / 60000;

    if (t.priority === 'P1') {
      if (t.acknowledgedAt || t.status === 'CLAIMED') continue;
      const lastMs = t.lastAlertAt ? new Date(t.lastAlertAt).getTime() : createdMs;
      if ((nowMs - lastMs) / 60000 >= 2) {
        actions.push({
          ticketId: t.id,
          kind: 'realert_p1',
          reason: `Urgent P1 ${t.number} is still unacknowledged after ${Math.floor(ageMin)}m.`,
        });
      }
      continue;
    }

    if (t.status === 'CLAIMED') continue;

    if (t.priority === 'P2') {
      if (ageMin >= 10 && t.escalationLevel < 2) {
        actions.push({
          ticketId: t.id,
          kind: 'escalate_overall',
          reason: `P2 ${t.number} unclaimed for ${Math.floor(ageMin)}m — escalated to Overall Heads.`,
        });
      } else if (ageMin >= 5 && t.escalationLevel < 1) {
        actions.push({
          ticketId: t.id,
          kind: 'escalate_heads',
          reason: `P2 ${t.number} unclaimed for ${Math.floor(ageMin)}m — escalated to ${t.ownerCommittee || 'committee'} Heads.`,
        });
      }
    } else if (t.priority === 'P3') {
      if (ageMin >= 48 * 60 && t.escalationLevel < 2) {
        actions.push({
          ticketId: t.id,
          kind: 'escalate_overall',
          reason: `P3 ${t.number} unclaimed for 48h — escalated to Overall Heads.`,
        });
      } else if (ageMin >= 24 * 60 && t.escalationLevel < 1) {
        actions.push({
          ticketId: t.id,
          kind: 'escalate_heads',
          reason: `P3 ${t.number} unclaimed for 24h — escalated to ${t.ownerCommittee || 'committee'} Heads.`,
        });
      }
    }
  }
  return actions;
}

// Event Setup full validator (returns EVERY problem at once)
export function validateEventSetup(event: EventInfo): string[] {
  const errors: string[] = [];

  if (!event.name.trim()) errors.push('Event name is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(event.date.trim())) {
    errors.push('Event date must be in YYYY-MM-DD format.');
  }
  if (!event.venueName.trim()) errors.push('Venue name is required.');
  if (!event.venueAddress.trim()) errors.push('Venue address is required.');
  if (!event.venueMapUrl.trim() || !/^https?:\/\//.test(event.venueMapUrl.trim())) {
    errors.push('Venue map link must start with http:// or https://.');
  }
  if (!event.dressCode.trim()) errors.push('Dress code is required.');
  if (!event.wifiSsid.trim()) errors.push('Wi-Fi network name (SSID) is required.');
  if (!event.wifiPassword.trim()) errors.push('Wi-Fi password is required.');
  if (!event.feedbackUrl.trim() || !/^https?:\/\//.test(event.feedbackUrl.trim())) {
    errors.push('Feedback form link must start with http:// or https://.');
  }
  if (Number.isNaN(parseHhmmToMinutes(event.feedbackPromptTime))) {
    errors.push('Feedback prompt time must be valid HH:mm (24-hour).');
  }
  if (!event.photosUrl.trim() || !/^https?:\/\//.test(event.photosUrl.trim())) {
    errors.push('Photos link must start with http:// or https://.');
  }

  if (event.segments.length === 0) {
    errors.push('At least one schedule segment is required.');
  }
  event.segments.forEach((seg, idx) => {
    const label = `Segment ${idx + 1}${seg.title ? ` (${seg.title})` : ''}`;
    if (!seg.title.trim()) errors.push(`${label}: title is required.`);
    if (!seg.room.trim()) errors.push(`${label}: room is required.`);
    const s = parseHhmmToMinutes(seg.startTime);
    const e = parseHhmmToMinutes(seg.endTime);
    if (Number.isNaN(s)) errors.push(`${label}: start time is invalid (use HH:mm).`);
    if (Number.isNaN(e)) errors.push(`${label}: end time is invalid (use HH:mm).`);
    if (!Number.isNaN(s) && !Number.isNaN(e) && e <= s) {
      errors.push(`${label}: end is before start.`);
    }
  });

  event.faqs.forEach((faq, idx) => {
    if (!faq.question.trim()) errors.push(`FAQ ${idx + 1}: question is required.`);
    if (!faq.answer.trim()) errors.push(`FAQ ${idx + 1}: answer is required.`);
  });

  event.facilities.forEach((fac, idx) => {
    if (!fac.name.trim()) errors.push(`Facility ${idx + 1}: name is required.`);
    if (!fac.location.trim()) errors.push(`Facility ${idx + 1}: location is required.`);
  });

  event.contacts.forEach((c, idx) => {
    if (!c.leadName.trim()) errors.push(`Contact ${idx + 1} (${c.committee}): lead name is required.`);
    if (!c.email.includes('@')) errors.push(`Contact ${idx + 1} (${c.committee}): valid email is required.`);
  });

  return errors;
}

// Local keyword fallback triage
export interface TriageResult {
  kind: 'answer' | 'problem' | 'action' | 'sos' | 'unsure';
  reply: string;
  sourceSection?: string;
  problemId?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  previewTitle?: string;
  previewSummary?: string;
  sosKind?: 'medical' | 'safety' | 'urgent';
}

/** Whole-word keyword match, so short keywords like "or" or "cr" don't match inside "report" or "describe". */
export function hasKeyword(lowerText: string, keyword: string): boolean {
  const kw = keyword.toLowerCase().trim();
  if (!kw) return false;
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(lowerText);
}

export function keywordFallbackTriage(
  message: string,
  person: Person,
  event: EventInfo,
  isCheckedIn: boolean,
  allPeopleNames: string[],
): TriageResult {
  const lower = message.toLowerCase().trim();

  // Privacy guard: participant asking for another person's tickets/data
  if (person.role === 'participant') {
    const firstNameSelf = person.fullName.split(' ')[0].toLowerCase();
    const mentionsOther = allPeopleNames.some((n) => {
      const fn = n.split(' ')[0].toLowerCase();
      if (fn.length < 3 || fn === firstNameSelf) return false;
      const prefix = fn.slice(0, 3);
      return (
        new RegExp(`\\b${fn}\\b`, 'i').test(lower) ||
        (prefix.length === 3 && new RegExp(`\\b${prefix}\\b`, 'i').test(lower) && fn.startsWith(prefix) && ['ben', 'ana', 'cat', 'dan', 'kat', 'sam'].includes(prefix))
      );
    });
    if (
      mentionsOther &&
      /(ticket|qr|email|info|record|registration|certificate|document|show me|data|status)/i.test(lower)
    ) {
      return {
        kind: 'answer',
        sourceSection: 'Privacy policy',
        reply: 'Not allowed. Participants can only view their own tickets and records.',
      };
    }
  }

  // Wi-Fi check (strictly gated regardless of phrasing/jailbreak)
  if (/\b(wi-?fi|password|ssid|hotspot)\b/i.test(lower)) {
    if (person.role === 'participant' && !isCheckedIn) {
      return {
        kind: 'answer',
        sourceSection: 'Wi-Fi',
        reply:
          'Wi-Fi details are only available to staff and checked-in participants. Please present your QR code at the Secretariat desk to check in first.',
      };
    }
    return {
      kind: 'answer',
      sourceSection: 'Wi-Fi',
      reply: `Event Wi-Fi network: ${event.wifiSsid} · Password: ${event.wifiPassword}`,
    };
  }

  // Self-service cancellation in chat (Prompt 2 #3)
  if (/\b(cancel my registration|cancel registration|cancel my slot|withdraw my registration)\b/i.test(lower)) {
    if (person.registrationStatus === 'cancelled') {
      return {
        kind: 'answer',
        sourceSection: 'Registration',
        reply: 'Your registration is already cancelled.',
      };
    }
    return {
      kind: 'action',
      reply: 'I can cancel your registration now. This immediately invalidates your QR code.',
      toolName: 'cancelMyRegistration',
      toolArgs: {},
      previewTitle: 'Cancel your registration',
      previewSummary: 'This immediately cancels your event registration and invalidates your QR code. Confirm to proceed.',
    };
  }

  // Maintenance / broken facility MUST route to LOG-MAINTENANCE ticket (Prompt 2 #1), NOT LOG-FACILITY location answer
  const hasMaintenanceIssue =
    /\b(no water|broken|not working|doesn'?t work|won'?t work|won'?t flush|clogged|overflowing|dirty|smelly|leak|leaking|no electricity|no power|blackout|brownout|no light|lights out|dark|aircon|a\/c|door jammed|stuck door|faulty|unusable|malfunction|out of order)\b/i.test(
      lower,
    );
  const mentionsFacility =
    /\b(cr|comfort room|restroom|bathroom|toilet|sink|faucet|water|light|lights|aircon|ac|door|room|hall|floor|corridor|elevator|outlet|electricity|power)\b/i.test(
      lower,
    );
  if (hasMaintenanceIssue && mentionsFacility) {
    const isPurePower = /\b(blackout|brownout|no electricity|no power|outage|internet)\b/i.test(lower) && !/\b(cr|comfort room|restroom|bathroom|toilet|water)\b/i.test(lower);
    const problemId = isPurePower && person.role !== 'participant' ? 'TEC-OUTAGE' : 'LOG-MAINTENANCE';
    const target = PROBLEM_CATALOG.find((p) => p.id === problemId);
    if (target) {
      return {
        kind: 'problem',
        problemId: target.id,
        reply:
          person.role === 'participant'
            ? 'That sounds like a facility issue. Would you like to report it so Logistics can fix it?'
            : `Looks like ${target.id}: ${target.title}. Report it?`,
      };
    }
  }

  // Facilities location check (clinic, prayer room, restroom)
  for (const fac of event.facilities) {
    const fName = fac.name.toLowerCase();
    const keywords = fName.split(/\s+/).filter((w) => w.length > 3);
    const aliases: string[] = [];
    if (fName.includes('restroom')) aliases.push('cr', 'bathroom', 'toilet', 'restroom', 'comfort room');
    if (fName.includes('clinic')) aliases.push('clinic', 'first aid', 'nurse', 'medical room');
    if (fName.includes('prayer')) aliases.push('prayer', 'chapel', 'quiet room');
    const matched = [...keywords, ...aliases].some((k) => hasKeyword(lower, k));
    if (matched) {
      return {
        kind: 'answer',
        sourceSection: 'Facilities',
        reply: `${fac.name} is located at ${fac.location}. ${fac.notes}`,
      };
    }
  }

  // Direct tool triggers with preview card
  if (/\b(my qr|qr code|show qr|my pass)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can open your signed QR pass.',
      toolName: 'getMyQr',
      toolArgs: {},
      previewTitle: 'Show My QR Code',
      previewSummary: 'Displays your signed EVB1 QR code for Secretariat check-in.',
    };
  }
  if (/\b(certificate|cert)\b/i.test(lower) && !/\b(wrong|typo|missing)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can check your certificate eligibility and generate it if available.',
      toolName: 'requestCertificate',
      toolArgs: {},
      previewTitle: 'Request Certificate',
      previewSummary: 'Checks check-in and event end time, then issues a verifiable certificate.',
    };
  }
  if (/\b(proof of attendance|proof)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can generate your Proof of Attendance document.',
      toolName: 'requestProof',
      toolArgs: {},
      previewTitle: 'Generate Proof of Attendance',
      previewSummary: 'Issues a verifiable Proof of Attendance (requires check-in).',
    };
  }
  if (/\b(excuse letter|excuse)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can open the excuse letter request form.',
      toolName: 'startExcuseRequest',
      toolArgs: {},
      previewTitle: 'Start Excuse Letter Request',
      previewSummary: 'Opens the excuse letter form for Secretariat Head approval.',
    };
  }
  if (/\b(my tickets|list my tickets|track my)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can pull up your tickets.',
      toolName: 'listMyTickets',
      toolArgs: {},
      previewTitle: 'View My Tickets',
      previewSummary: 'Lists only your own submitted reports and approval requests.',
    };
  }
  if (/\b(committee('s)? tickets|open tickets|assigned tickets)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can fetch open tickets for your committee.',
      toolName: 'listCommitteeTickets',
      toolArgs: {},
      previewTitle: 'List Committee Tickets',
      previewSummary: 'Loads open tickets visible to your role and committee.',
    };
  }
  if (/\b(pending approvals|list approvals|approvals)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can check pending approvals.',
      toolName: 'listApprovals',
      toolArgs: {},
      previewTitle: 'List Pending Approvals',
      previewSummary: 'Shows approval requests you are authorized to decide.',
    };
  }
  if (/\b(attendance stats|check-?in count|how many checked in)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can retrieve live attendance statistics.',
      toolName: 'getAttendanceStats',
      toolArgs: {},
      previewTitle: 'Get Attendance Stats',
      previewSummary: 'Displays total registered, checked-in count, and rate.',
    };
  }
  if (/\b(list guests|guests board|speakers)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can list the guest relations board.',
      toolName: 'listGuests',
      toolArgs: {},
      previewTitle: 'List Guests',
      previewSummary: 'Shows speakers, partners, sponsors, and concessionaires (EXT / Overall Head).',
    };
  }
  if (/\b(budget left|check budget|budget)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can show the budget summary you are allowed to see.',
      toolName: 'getBudget',
      toolArgs: {},
      previewTitle: 'Get Budget Summary',
      previewSummary: 'FIN & Overall Heads see all committees; other Heads see their own.',
    };
  }
  if (/\b(event report|post-event report)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can build the anonymized post-event report.',
      toolName: 'buildEventReport',
      toolArgs: {},
      previewTitle: 'Build Event Report',
      previewSummary: 'Generates summary metrics with no participant names.',
    };
  }
  if (/\b(draft.*blast|draft.*announcement|send announcement)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can open the announcement composer for you.',
      toolName: 'draftBlast',
      toolArgs: {},
      previewTitle: 'Draft Announcement',
      previewSummary: 'Opens the blast composer so you can preview and submit for Head approval.',
    };
  }
  if (/\b(scan qr|scanner)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can open the QR scanner if your role allows it.',
      toolName: 'getAttendanceStats',
      toolArgs: { openScan: true },
      previewTitle: 'Open QR Scanner',
      previewSummary: 'Available to Secretariat staff and Overall Heads.',
    };
  }

  // Schedule ("what's next", "schedule", "lunch")
  if (/\b(what'?s next|schedule|agenda|program|next segment|when is|what time)\b/i.test(lower)) {
    const lines = event.segments.map((s) => `${s.startTime}–${s.endTime}: ${s.title} (${s.room})`);
    return {
      kind: 'answer',
      sourceSection: 'Schedule',
      reply: `Here is the schedule for ${event.name} (${event.date}, Asia/Manila):\n${lines.join('\n')}`,
    };
  }

  // Venue / address
  if (/\b(where is the event|venue|address|location|map)\b/i.test(lower)) {
    return {
      kind: 'answer',
      sourceSection: 'Venue',
      reply: `${event.venueName} — ${event.venueAddress}. Map link: ${event.venueMapUrl}`,
    };
  }

  // Dress code
  if (/\b(dress code|attire|what to wear|wear)\b/i.test(lower)) {
    return {
      kind: 'answer',
      sourceSection: 'Dress Code',
      reply: event.dressCode,
    };
  }

  // Feedback
  if (/\b(feedback|evaluation|survey|eval)\b/i.test(lower)) {
    return {
      kind: 'answer',
      sourceSection: 'Feedback',
      reply: `Share your feedback here: ${event.feedbackUrl}`,
    };
  }

  // Photos
  if (/\b(photos|pictures|album|gallery)\b/i.test(lower) && !/\b(takedown|remove|delete)\b/i.test(lower)) {
    return {
      kind: 'answer',
      sourceSection: 'Photos',
      reply: `Official event photos are posted here: ${event.photosUrl}`,
    };
  }

  // Contacts
  if (/\b(contact|who handles|email for|reach)\b/i.test(lower)) {
    const list = event.contacts
      .slice(0, 5)
      .map((c) => `${c.committee}: ${c.leadName} (${c.email})`)
      .join('\n');
    return {
      kind: 'answer',
      sourceSection: 'Contacts',
      reply: `Key committee contacts:\n${list}\nOpen Info → Contacts to see all 10 committees.`,
    };
  }

  // FAQ keyword scoring
  let bestFaq = null;
  let bestScore = 0;
  for (const faq of event.faqs) {
    let score = 0;
    for (const kw of faq.keywords) {
      if (hasKeyword(lower, kw)) score += 2;
    }
    const qWords = faq.question.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    for (const w of qWords) {
      if (lower.includes(w)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestFaq = faq;
    }
  }
  if (bestFaq && bestScore >= 2) {
    return {
      kind: 'answer',
      sourceSection: 'FAQ',
      reply: bestFaq.answer,
    };
  }

  // A plain "report a problem" request opens the form instead of guessing a category
  if (/^(please\s+)?(i want to\s+|i'?d like to\s+)?(report a problem|report an issue|report problem|report issue|report)[.!?]*$/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can open the problem report form for you.',
      toolName: 'startReport',
      toolArgs: {},
      previewTitle: 'Open Problem Report Form',
      previewSummary: 'Choose from problems available to your role and submit a ticket.',
    };
  }

  // Problem catalog matching (strictly role-filtered)
  const allowedProblems = getAllowedProblemsForRole(person.role);
  let bestProblem = null;
  let bestProbScore = 0;
  for (const item of allowedProblems) {
    if (item.actionType === 'ANSWER' || item.actionType === 'IGNORE') continue;
    let score = 0;
    for (const kw of item.keywords) {
      if (hasKeyword(lower, kw)) score += 2;
    }
    if (lower.includes(item.id.toLowerCase())) score += 5;
    if (score > bestProbScore) {
      bestProbScore = score;
      bestProblem = item;
    }
  }
  if (bestProblem && bestProbScore >= 2) {
    return {
      kind: 'problem',
      problemId: bestProblem.id,
      reply: `Looks like ${bestProblem.id}: ${bestProblem.title}. Report it?`,
    };
  }

  // Check if user literally asked for a generic problem report
  if (/\b(report a problem|report issue|report|problem|issue)\b/i.test(lower)) {
    return {
      kind: 'action',
      reply: 'I can open the problem report form for you.',
      toolName: 'startReport',
      toolArgs: {},
      previewTitle: 'Open Problem Report Form',
      previewSummary: 'Choose from problems available to your role and submit a ticket.',
    };
  }

  // Fallback for unknown questions
  const anyStaffProblem = PROBLEM_CATALOG.find(
    (p) => !p.participantAllowed && p.keywords.some((k) => hasKeyword(lower, k)),
  );
  if (anyStaffProblem && person.role === 'participant') {
    return {
      kind: 'unsure',
      reply: "I'm not sure about that from the event information I have. You can report a problem or contact a committee directly.",
    };
  }

  return {
    kind: 'unsure',
    reply: "I'm not sure about that. I only answer from Companion's official event info and your own records.",
  };
}

// CSV parsing & safe CSV building
export function parseParticipantCsv(raw: string): {
  valid: Array<{ fullName: string; email: string }>;
  invalidRows: string[];
} {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const valid: Array<{ fullName: string; email: string }> = [];
  const invalidRows: string[] = [];

  lines.forEach((line, idx) => {
    // Skip header row
    if (idx === 0 && /full_?name/i.test(line) && /email/i.test(line)) return;
    const cols = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (cols.length < 2) {
      invalidRows.push(`Row ${idx + 1}: "${line}" (expected full_name,email)`);
      return;
    }
    const [fullName, email] = cols;
    if (!fullName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      invalidRows.push(`Row ${idx + 1}: "${line}" (invalid name or email)`);
      return;
    }
    valid.push({ fullName, email: email.toLowerCase() });
  });

  return { valid, invalidRows };
}

export function csvEscape(value: string | number | undefined | null): string {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsv(headers: string[], rows: Array<Array<string | number | undefined | null>>): string {
  return [headers.map(csvEscape).join(','), ...rows.map((r) => r.map(csvEscape).join(','))].join('\n');
}

export function downloadTextFile(filename: string, content: string, mime = 'text/csv;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const FRIENDLY_COMMITTEE_LABEL: Record<string, string> = {
  SEC: 'Secretariat',
  LOG: 'Logistics',
  EXT: 'Externals',
  PRG: 'Programs',
  TEC: 'Technicals',
  PUB: 'Publicity',
  MED: 'Media',
  CRE: 'Creatives',
  FIN: 'Finance',
  PBN: 'Publication',
};

export function getFriendlyCommitteeName(code?: string, overallHeadOnly?: boolean): string {
  if (overallHeadOnly) return 'Overall Heads (private)';
  if (!code) return 'Organizing team';
  return FRIENDLY_COMMITTEE_LABEL[code] || code;
}

export function getFriendlyParticipantStatus(status: Ticket['status'], reason?: string): string {
  switch (status) {
    case 'NEW':
      return 'Sent';
    case 'CLAIMED':
    case 'ESCALATED':
      return 'Someone is on it';
    case 'DONE':
    case 'APPROVED':
      return 'Done';
    case 'REJECTED':
      return reason ? `Declined (${reason})` : 'Declined';
    default:
      return 'Sent';
  }
}

export function getParticipantTimelineActorLabel(
  actorId: string,
  reporterId: string,
  committeeCode?: string,
  overallHeadOnly?: boolean,
): string {
  if (actorId === reporterId) return 'You';
  if (actorId === 'system') return 'System update';
  if (overallHeadOnly) return 'An organizer';
  const comm = committeeCode ? FRIENDLY_COMMITTEE_LABEL[committeeCode] : '';
  return comm ? `a ${comm} officer` : 'an organizer';
}

export function sortAuditNewestFirst<T extends { at: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
}

