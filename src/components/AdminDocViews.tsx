import { useEffect, useRef, useState } from 'react';
import { Clock, Copy, Download, Eye, EyeOff, FileCheck, Globe, PlayCircle, Plus, Printer, RotateCcw, ShieldCheck, Trash2, UserPlus, X } from 'lucide-react';
import {
  advanceDemoClockDays,
  advanceDemoClockMinutes,
  cancelMyRegistration,
  commitPendingSegmentDelete,
  createInvite,
  createTicket,
  deleteMyChat,
  deleteScheduleSegment,
  downloadMyPersonalDataJson,
  getAuditLog,
  getCheckInForPerson,
  getDemoNowMs,
  getEventPublicInfo,
  getEventSetupForOh,
  getEventVersionsForOh,
  getMyDocuments,
  getMyPersonalDataSummary,
  getPendingDeletedSegment,
  getSessionSnapshot,
  getVisibleInvites,
  getVisibleMembers,
  issueCertificate,
  issueProofOfAttendance,
  logoutUser,
  removeMember,
  requestMyAccountDeletion,
  resetDemoData,
  restoreEventVersion,
  revokeInvite,
  runRetentionPurge,
  setAppLanguage,
  setDemoClockSpeed,
  setDemoClockTime,
  undoDeleteScheduleSegment,
  updateEventSetup,
  updateOptionalConsent,
  verifyDocumentReference,
  type RetentionPurgeSummary,
} from '../lib/dataAccess';
import { DEFAULT_RETENTION_POLICY, PROTOTYPE_DISCLAIMER } from '../lib/privacy';
import {
  downloadTextFile,
  formatManilaDateTime,
  formatManilaTime,
  getEventEndTimeMs,
  getManilaDateParts,
  sortAuditNewestFirst,
  toManilaIso,
} from '../lib/rules';
import { PWAInstallButton } from './PWAInstall';
import { buildCalendarSyncPayload, getLastCalendarSyncResult, sendCalendarSync } from '../lib/calendarSync';
import {
  COMMITTEES,
  ROLE_LABEL,
  type AuditEntry,
  type CommitteeCode,
  type EventInfo,
  type FieldVisibility,
  type IssuedDocument,
  type Person,
  type Role,
  type ScreenId,
  type Ticket,
} from '../lib/types';

export function DocumentsView({
  currentUser,
  onOpenTicket,
  onNavigateToVerify,
}: {
  currentUser: Person;
  onOpenTicket?: (ticketId: string) => void;
  onNavigateToVerify?: (ref: string) => void;
}) {
  const publicEvent = getEventPublicInfo();
  const myDocs = getMyDocuments(currentUser);
  const checkIn = getCheckInForPerson(currentUser.id);
  const isCheckedIn = Boolean(checkIn);
  const nowMs = getDemoNowMs();
  const certUnlockMs = getEventEndTimeMs(publicEvent);
  const certUnlocked = nowMs >= certUnlockMs;

  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [existingTicket, setExistingTicket] = useState<Ticket | null>(null);
  const [printingDoc, setPrintingDoc] = useState<IssuedDocument | null>(null);
  const [className, setClassName] = useState('');
  const excuseDate = publicEvent.date;
  const [professor, setProfessor] = useState('');

  // "Something wrong with it?" modal state
  const [certIssueOpen, setCertIssueOpen] = useState(false);
  const [certIssueType, setCertIssueType] = useState<'Name spelling' | 'Missing certificate' | 'Other'>('Name spelling');
  const [certIssueNote, setCertIssueNote] = useState('');

  const handleExcuse = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMsg('');
    setExistingTicket(null);
    const res = createTicket(currentUser, {
      problemId: 'SEC-EXCUSE',
      description: `Excuse letter request for ${className} on ${excuseDate} under ${professor}.`,
      approvalPayload: { className, date: excuseDate, professor },
    });
    if (!res.ok) {
      setError(res.error || 'Could not submit request.');
      if (res.existingTicket) setExistingTicket(res.existingTicket);
      return;
    }
    setMsg(`Excuse letter request ${res.ticket?.number} sent to Secretariat Head for approval.`);
    setClassName('');
    setProfessor('');
  };

  const handleCertIssueSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setMsg('');
    setExistingTicket(null);
    const desc = `Document: Certificate of Participation. Issue: ${certIssueType}.${certIssueNote.trim() ? ` Note: ${certIssueNote.trim()}` : ''}`;
    const res = createTicket(currentUser, {
      problemId: 'SEC-CERT',
      description: desc,
    });
    setCertIssueOpen(false);
    setCertIssueNote('');
    if (!res.ok) {
      setError(res.error || 'Could not open ticket.');
      if (res.existingTicket) setExistingTicket(res.existingTicket);
      return;
    }
    setMsg(`Opened ${res.ticket?.number} for Secretariat (+Creatives).`);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Documents
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Generate verifiable documents or request an excuse letter. Use Print → Save as PDF.
        </p>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-800 space-y-2">
          <p>{error}</p>
          {existingTicket && onOpenTicket && (
            <button
              type="button"
              onClick={() => onOpenTicket(existingTicket.id)}
              className="min-h-[36px] rounded-md border border-red-300 bg-white px-3 text-xs font-semibold text-red-900 hover:bg-red-100"
            >
              Track {existingTicket.number}
            </button>
          )}
        </div>
      )}
      {msg && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900">{msg}</div>}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
          <h2 className="font-display text-lg font-bold text-slate-900">Proof of attendance</h2>
          <p className="text-sm text-slate-600">Available immediately after check-in.</p>
          <button
            type="button"
            disabled={!isCheckedIn}
            onClick={async () => {
              setError('');
              setMsg('');
              const res = await issueProofOfAttendance(currentUser);
              if (!res.ok) setError(res.error || '');
              else setMsg(`Issued ${res.doc?.ref}.`);
            }}
            className="min-h-[44px] rounded-lg bg-blue-700 px-4 text-sm font-medium text-white hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed"
          >
            {isCheckedIn ? 'Generate Proof' : 'Check in required'}
          </button>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
          <h2 className="font-display text-lg font-bold text-slate-900">Certificate</h2>
          <p className="text-sm text-slate-600">
            Unlocks after {publicEvent.date} {publicEvent.feedbackPromptTime} (Asia/Manila) for checked-in participants.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!isCheckedIn || !certUnlocked}
              onClick={async () => {
                setError('');
                setMsg('');
                const res = await issueCertificate(currentUser);
                if (!res.ok) setError(res.error || '');
                else setMsg(`Issued ${res.doc?.ref}.`);
              }}
              className="min-h-[44px] rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed"
            >
              {!isCheckedIn
                ? 'Check in required'
                : !certUnlocked
                  ? `Available ${publicEvent.date}, ${publicEvent.feedbackPromptTime}`
                  : 'Generate Certificate'}
            </button>
            <button
              type="button"
              onClick={() => setCertIssueOpen(true)}
              className="min-h-[44px] rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Something wrong with it?
            </button>
          </div>
        </div>
      </div>

      <form onSubmit={handleExcuse} className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3 max-w-xl">
        <h2 className="font-display text-lg font-bold text-slate-900">Request excuse letter</h2>
        <p className="text-xs text-slate-500">Sent to Secretariat Head for approval only (hidden from officers). Appears below once approved.</p>
        {!isCheckedIn && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            You must check in at the Secretariat desk before requesting an excuse letter.
          </div>
        )}
        <input
          required
          value={className}
          onChange={(e) => setClassName(e.target.value)}
          placeholder="Class name & section (e.g. CS 120 - A)"
          className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3.5 text-sm"
        />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="excuse-date" className="sr-only">Event date</label>
            <input
              id="excuse-date"
              type="date"
              value={excuseDate}
              readOnly
              min={publicEvent.date}
              max={publicEvent.date}
              title="Excuse letters are only valid for the event day"
              className="w-full min-h-[44px] rounded-lg border border-slate-200 bg-slate-50 px-3.5 text-sm text-slate-600 cursor-not-allowed"
            />
          </div>
          <input
            required
            value={professor}
            onChange={(e) => setProfessor(e.target.value)}
            placeholder="Professor name"
            className="min-h-[44px] rounded-lg border border-slate-300 px-3.5 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={!isCheckedIn}
          className="min-h-[44px] rounded-lg bg-blue-700 px-4 text-sm font-medium text-white hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed"
        >
          {isCheckedIn ? 'Submit for approval' : 'Check in required'}
        </button>
      </form>

      <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
        <div className="px-5 py-3 font-semibold text-sm text-slate-900">Issued documents ({myDocs.length})</div>
        {myDocs.length === 0 ? (
          <div className="p-6 text-sm text-slate-500">No documents issued yet.</div>
        ) : (
          myDocs.map((d) => (
            <div key={d.id} className="p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm font-semibold text-slate-900 capitalize">
                  {d.kind === 'proof' ? 'Proof of attendance' : d.kind === 'excuse' ? 'Official Excuse Letter' : 'Certificate'}
                </div>
                <div className="font-mono text-xs text-slate-600">{d.ref}</div>
                <div className="text-xs text-slate-500">Issued {formatManilaDateTime(d.issuedAt)}</div>
              </div>
              <div className="flex gap-2">
                {onNavigateToVerify && (
                  <button
                    type="button"
                    onClick={() => onNavigateToVerify(d.ref)}
                    className="min-h-[40px] inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                    Verify
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPrintingDoc(d)}
                  className="min-h-[40px] inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium hover:bg-slate-50"
                >
                  <Printer className="w-4 h-4" aria-hidden="true" />
                  View / Print PDF
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Certificate Issue Modal */}
      {certIssueOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Report certificate issue"
        >
          <form onSubmit={handleCertIssueSubmit} className="w-full max-w-md rounded-2xl bg-white p-6 space-y-4 shadow-2xl border border-slate-200">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-bold text-slate-900">What’s wrong with your certificate?</h2>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setCertIssueOpen(false)}
                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-2">
              {(['Name spelling', 'Missing certificate', 'Other'] as const).map((opt) => (
                <label
                  key={opt}
                  className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-3 text-sm cursor-pointer ${
                    certIssueType === opt ? 'border-blue-400 bg-blue-50 text-blue-900 font-medium' : 'border-slate-200 text-slate-700'
                  }`}
                >
                  <input
                    type="radio"
                    name="certIssue"
                    checked={certIssueType === opt}
                    onChange={() => setCertIssueType(opt)}
                  />
                  {opt}
                </label>
              ))}
            </div>
            <div>
              <label htmlFor="cert-issue-note" className="block text-xs font-medium text-slate-700 mb-1">
                Optional note
              </label>
              <textarea
                id="cert-issue-note"
                rows={3}
                value={certIssueNote}
                onChange={(e) => setCertIssueNote(e.target.value)}
                placeholder="e.g. Please spell my middle initial as M."
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="flex gap-2">
              <button type="submit" className="flex-1 min-h-[44px] rounded-lg bg-blue-700 text-sm font-semibold text-white hover:bg-blue-800">
                Send
              </button>
              <button
                type="button"
                onClick={() => setCertIssueOpen(false)}
                className="min-h-[44px] rounded-lg border border-slate-300 px-4 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {printingDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Printable document">
          <div className="print-doc w-full max-w-lg rounded-2xl bg-white p-8 shadow-2xl border border-slate-300 space-y-5">
            <div className="border-b border-slate-200 pb-4">
              <div className="text-xs font-semibold uppercase tracking-wide text-blue-700">{printingDoc.eventName}</div>
              <h2 className="mt-1 font-display text-2xl font-bold text-slate-900 capitalize">
                {printingDoc.kind === 'proof' ? 'Proof of Attendance' : printingDoc.kind === 'excuse' ? 'Official Excuse Letter' : 'Certificate of Participation'}
              </h2>
            </div>
            <p className="text-sm leading-relaxed text-slate-800">
              This certifies that <strong>{printingDoc.holderName}</strong> ({printingDoc.holderEmail}) attended{' '}
              <strong>{printingDoc.eventName}</strong> on {publicEvent.date}.
            </p>
            {printingDoc.excuseDetails && (
              <p className="text-sm leading-relaxed text-slate-800">
                Please excuse their absence from <strong>{printingDoc.excuseDetails.className}</strong> on{' '}
                <strong>{printingDoc.excuseDetails.date}</strong> under <strong>{printingDoc.excuseDetails.professor}</strong>.
                Approved by <strong>{printingDoc.approvedByName}</strong> ({printingDoc.approvedByRole}).
              </p>
            )}
            <div className="pt-4 border-t border-slate-200 flex items-center justify-between text-xs font-mono text-slate-600">
              <span>Ref: {printingDoc.ref}</span>
              <span>{formatManilaDateTime(printingDoc.issuedAt)}</span>
            </div>
            <div className="no-print flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="min-h-[44px] flex-1 rounded-lg bg-blue-700 text-sm font-medium text-white hover:bg-blue-800"
              >
                Print / Save as PDF
              </button>
              <button
                type="button"
                onClick={() => setPrintingDoc(null)}
                className="min-h-[44px] rounded-lg border border-slate-300 px-4 text-sm font-medium"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function VerifyDocView({ initialRef }: { initialRef?: string }) {
  const [ref, setRef] = useState(initialRef ?? '');
  const [res, setRes] = useState<Awaited<ReturnType<typeof verifyDocumentReference>> | null>(null);

  useEffect(() => {
    if (initialRef) {
      setRef(initialRef);
      void verifyDocumentReference(initialRef).then(setRes);
    }
  }, [initialRef]);

  return (
    <div className="max-w-lg space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Verify Document
        </h1>
        <p className="mt-1 text-sm text-slate-600">Enter a Companion reference code to verify authenticity.</p>
      </div>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setRes(await verifyDocumentReference(ref));
        }}
        className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3"
      >
        <input
          required
          value={ref}
          onChange={(e) => setRef(e.target.value)}
          placeholder="DOC-1-3F9A1C0B7E"
          className="w-full min-h-[46px] rounded-lg border border-slate-300 px-3.5 font-mono text-sm uppercase"
        />
        <button type="submit" className="min-h-[44px] w-full rounded-lg bg-blue-700 text-sm font-medium text-white hover:bg-blue-800">
          Verify reference
        </button>
      </form>
      {res && (
        <div
          className={`rounded-2xl border p-5 text-sm ${
            res.valid ? 'border-emerald-200 bg-emerald-50 text-emerald-950' : 'border-red-200 bg-red-50 text-red-900'
          }`}
        >
          {res.valid && res.doc ? (
            <div className="space-y-1">
              <div className="font-semibold flex items-center gap-2">
                <FileCheck className="w-5 h-5" aria-hidden="true" />
                Authentic document
              </div>
              <div>Event: <strong>{res.doc.eventName}</strong></div>
              <div>Holder (as printed): <strong>{res.doc.holderName}</strong></div>
              <div className="capitalize">Type: {res.doc.kind === 'proof' ? 'Proof of attendance' : res.doc.kind === 'excuse' ? 'Excuse letter' : 'Certificate'}</div>
              <div>Issued: {formatManilaDateTime(res.doc.issuedAt)}</div>
              <div className="font-mono text-xs">{res.doc.ref}</div>
              <p className="pt-1 text-xs text-emerald-800/80">
                Verification hides email, student ID, check-in time, and ticket history.
              </p>
            </div>
          ) : (
            <div className="font-medium">{res.reason}</div>
          )}
        </div>
      )}
    </div>
  );
}

export function MembersView({ currentUser }: { currentUser: Person }) {
  const isOh = currentUser.role === 'overall_head';
  const [role, setRole] = useState<Exclude<Role, 'participant'>>('officer');
  const [comm, setComm] = useState<CommitteeCode>(currentUser.committee ?? 'SEC');
  const [msg, setMsg] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const nowMs = getDemoNowMs();

  const members = getVisibleMembers(currentUser);
  const activeInvites = getVisibleInvites(currentUser).filter((inv) => {
    if (inv.usedAt || inv.revokedAt) return false;
    return new Date(inv.expiresAt).getTime() > nowMs;
  });

  const handleInvite = (e: React.FormEvent) => {
    e.preventDefault();
    const res = createInvite(currentUser, isOh ? role : 'officer', isOh ? comm : currentUser.committee);
    if (res.ok && res.invite) {
      setMsg(`Created 72h invite code: ${res.invite.token}`);
    } else setMsg(res.error || '');
  };

  const copyToken = (id: string, token: string) => {
    void navigator.clipboard?.writeText(token);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Members & Invites
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          {isOh ? 'Overall Heads can invite any staff role and remove non-owner members.' : `Manage officers in ${currentUser.committee}.`}
        </p>
      </div>
      {msg && <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm font-mono text-blue-900">{msg}</div>}

      <form onSubmit={handleInvite} className="rounded-2xl border border-slate-200 bg-white p-5 flex flex-wrap gap-3 items-end">
        {isOh && (
          <div>
            <label htmlFor="inv-role" className="block text-xs font-medium text-slate-700 mb-1">Role</label>
            <select id="inv-role" value={role} onChange={(e) => setRole(e.target.value as Exclude<Role, 'participant'>)} className="min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm bg-white">
              <option value="officer">Officer</option>
              <option value="head">Head</option>
              <option value="overall_head">Overall Head</option>
            </select>
          </div>
        )}
        {isOh && role !== 'overall_head' && (
          <div>
            <label htmlFor="inv-comm" className="block text-xs font-medium text-slate-700 mb-1">Committee</label>
            <select id="inv-comm" value={comm} onChange={(e) => setComm(e.target.value as CommitteeCode)} className="min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm bg-white">
              {COMMITTEES.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
          </div>
        )}
        <button type="submit" className="min-h-[44px] inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 text-sm font-medium text-white hover:bg-blue-800">
          <UserPlus className="w-4 h-4" aria-hidden="true" />
          Generate 72h invite
        </button>
      </form>

      {/* Active invites list with Copy & Revoke */}
      <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
        <div className="px-4 py-3 font-semibold text-sm text-slate-900">
          Active invites ({activeInvites.length})
        </div>
        {activeInvites.length === 0 ? (
          <div className="px-4 py-5 text-xs text-slate-500">No active invite codes.</div>
        ) : (
          activeInvites.map((inv) => (
            <div key={inv.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="font-mono text-sm font-semibold text-slate-900">{inv.token}</div>
                <div className="text-xs text-slate-500">
                  {ROLE_LABEL[inv.role]}{inv.committee ? ` · ${inv.committee}` : ''} · Expires {formatManilaDateTime(inv.expiresAt)}
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => copyToken(inv.id, inv.token)}
                  className="min-h-[38px] inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  {copiedId === inv.id ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const res = revokeInvite(currentUser, inv.id);
                    setMsg(res.ok ? `Revoked invite ${inv.token}.` : res.error || 'Could not revoke.');
                  }}
                  className="min-h-[38px] rounded-lg border border-red-200 bg-white px-3 text-xs font-medium text-red-700 hover:bg-red-50"
                >
                  Revoke
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
        <div className="px-4 py-3 font-semibold text-sm text-slate-900">Members ({members.length})</div>
        {members.map((m) => (
          <div key={m.id} className="px-4 py-3 flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-slate-900">
                {m.fullName} {m.isOwner ? '(Owner)' : ''}
              </div>
              <div className="text-xs text-slate-500">
                {ROLE_LABEL[m.role]}{m.committee ? ` · ${m.committee}` : ''} · {m.email}
              </div>
            </div>
            {!m.isOwner && m.id !== currentUser.id && (
              <button
                type="button"
                aria-label={`Remove ${m.fullName}`}
                onClick={() => {
                  const res = removeMember(currentUser, m.id);
                  setMsg(res.ok ? `Removed ${m.fullName}.` : res.error || '');
                }}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-red-200 text-red-700 hover:bg-red-50"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function EventSetupView({ currentUser }: { currentUser: Person }) {
  const initial = getEventSetupForOh(currentUser);
  const session = getSessionSnapshot();
  const [draft, setDraft] = useState<EventInfo | null>(() => (initial ? JSON.parse(JSON.stringify(initial)) : null));
  const [showWifiPw, setShowWifiPw] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [savedMsg, setSavedMsg] = useState('');
  const [purgeMsg, setPurgeMsg] = useState('');
  const [lastPurge, setLastPurge] = useState<RetentionPurgeSummary | null>(null);
  const [calSyncBusy, setCalSyncBusy] = useState(false);
  const [calSyncMsg, setCalSyncMsg] = useState('');

  const pendingDelete = getPendingDeletedSegment(currentUser);
  const versions = getEventVersionsForOh(currentUser);

  if (!draft) {
    return (
      <div className="max-w-lg rounded-2xl border border-red-200 bg-red-50 p-6 text-sm text-red-900">
        Not allowed. Only Overall Heads can access Event Setup and Retention settings.
      </div>
    );
  }

  const retention = draft.retentionPolicy ?? DEFAULT_RETENTION_POLICY;
  const customFields = draft.customFields ?? [];

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setSavedMsg('');
    const res = updateEventSetup(currentUser, draft);
    if (!res.ok) {
      setErrors(res.errors ?? ['Validation failed.']);
      return;
    }
    setErrors([]);
    if (res.summary) {
      setSavedMsg(`Event setup saved. ${res.summary}`);
    } else if (res.notifiedCount && res.notifiedCount > 0) {
      setSavedMsg(`Event setup saved. Notified ${res.notifiedCount} recipient(s).`);
    } else {
      setSavedMsg('Event setup saved.');
    }
  };

  const handleAddSeg = () => {
    const last = draft.segments[draft.segments.length - 1];
    let defaultStart = '10:00';
    let defaultEnd = '10:30';
    if (last && /^\d{2}:\d{2}$/.test(last.endTime)) {
      const [h, m] = last.endTime.split(':').map(Number);
      const startMin = h * 60 + m;
      if (startMin < 23 * 60 + 30) {
        const endMin = Math.min(startMin + 30, 23 * 60 + 59);
        const fmt = (mins: number) =>
          `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
        defaultStart = fmt(startMin);
        defaultEnd = fmt(endMin);
      }
    }
    setDraft({
      ...draft,
      segments: [
        ...draft.segments,
        {
          id: `seg-${Date.now()}`,
          title: '',
          startTime: defaultStart,
          endTime: defaultEnd,
          room: '',
          speaker: '',
          techNotes: '',
        },
      ],
    });
  };

  const handleDeleteSeg = (segId: string) => {
    const saved = getEventSetupForOh(currentUser);
    const isPersisted = Boolean(saved?.segments.some((s) => s.id === segId));
    if (!isPersisted) {
      setDraft({
        ...draft,
        segments: draft.segments.filter((s) => s.id !== segId),
      });
      return;
    }
    const res = deleteScheduleSegment(currentUser, segId);
    if (res.ok) {
      const refreshed = getEventSetupForOh(currentUser);
      if (refreshed) setDraft(JSON.parse(JSON.stringify(refreshed)));
      setSavedMsg('Segment removed temporarily. Tap Undo below to restore without notifying anyone.');
    }
  };

  const handleUndoDelete = () => {
    const res = undoDeleteScheduleSegment(currentUser);
    if (res.ok) {
      const refreshed = getEventSetupForOh(currentUser);
      if (refreshed) setDraft(JSON.parse(JSON.stringify(refreshed)));
      setSavedMsg('Restored deleted segment. No notification was sent.');
    }
  };

  const handleCommitDelete = () => {
    const res = commitPendingSegmentDelete(currentUser);
    if (res.ok) {
      setSavedMsg(`Deletion finalized and notified ${res.notifiedCount ?? 0} recipient(s).`);
    }
  };

  const handleRestoreVersion = (versionId: string) => {
    const res = restoreEventVersion(currentUser, versionId);
    if (res.ok) {
      const refreshed = getEventSetupForOh(currentUser);
      if (refreshed) setDraft(JSON.parse(JSON.stringify(refreshed)));
      setSavedMsg(`Version restored. ${res.summary || `Notified ${res.notifiedCount ?? 0} recipient(s).`}`);
    }
  };

  const triggerPurge = (label: string) => {
    const summary = runRetentionPurge(currentUser);
    setLastPurge(summary);
    setPurgeMsg(
      `${label}: purged ${summary.purgedChats} chat(s), ${summary.purgedTickets} ticket(s), de-identified ${summary.deidentifiedSafety} safety report(s), ${summary.purgedCheckIns} check-in(s), ${summary.purgedDocs} doc(s), ${summary.purgedAudit} audit row(s), ${summary.deidentifiedAccounts} scheduled account deletion(s).`,
    );
  };

  return (
    <form onSubmit={handleSave} className="space-y-6 max-w-3xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Event Setup
          </h1>
          <p className="mt-1 text-sm text-slate-600">Validates every field and lists all errors at once.</p>
        </div>
        <button type="submit" className="min-h-[44px] rounded-lg bg-blue-700 px-5 text-sm font-medium text-white hover:bg-blue-800">
          Save changes
        </button>
      </div>

      {errors.length > 0 && (
        <div className="rounded-xl border border-red-300 bg-red-50 p-4 space-y-1 text-sm text-red-900" role="alert">
          <div className="font-bold">Please fix {errors.length} issue{errors.length === 1 ? '' : 's'}:</div>
          <ul className="list-disc pl-5 space-y-0.5 text-xs">
            {errors.map((err, i) => <li key={i}>{err}</li>)}
          </ul>
        </div>
      )}
      {savedMsg && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-900">{savedMsg}</div>}

      {pendingDelete && (
        <div role="status" className="rounded-xl border border-amber-300 bg-amber-50 p-4 flex flex-wrap items-center justify-between gap-3 text-sm text-amber-950">
          <div>
            Removed <strong>{pendingDelete.segment.title}</strong>. No notification has been sent yet.
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleUndoDelete}
              className="min-h-[38px] rounded-lg bg-white border border-amber-300 px-3 text-xs font-bold text-amber-950 hover:bg-amber-100"
            >
              Undo
            </button>
            <button
              type="button"
              onClick={handleCommitDelete}
              className="min-h-[38px] rounded-lg bg-amber-900 px-3 text-xs font-semibold text-white hover:bg-amber-950"
            >
              Confirm delete &amp; notify
            </button>
          </div>
        </div>
      )}

      <div className="rounded-2xl border border-slate-200 bg-white p-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label className="block text-xs font-medium text-slate-700 mb-1">Event name</label>
          <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm" />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Event date</label>
          <input value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm font-mono" />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Feedback prompt time</label>
          <input value={draft.feedbackPromptTime} onChange={(e) => setDraft({ ...draft, feedbackPromptTime: e.target.value })} className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm font-mono" />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Venue name</label>
          <input value={draft.venueName} onChange={(e) => setDraft({ ...draft, venueName: e.target.value })} className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm" />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Venue map link</label>
          <input value={draft.venueMapUrl} onChange={(e) => setDraft({ ...draft, venueMapUrl: e.target.value })} className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm" />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">Wi-Fi SSID</label>
          <input value={draft.wifiSsid} onChange={(e) => setDraft({ ...draft, wifiSsid: e.target.value })} className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm font-mono" />
        </div>
        <div>
          <label htmlFor="setup-wifi-pw" className="block text-xs font-medium text-slate-700 mb-1">Wi-Fi password</label>
          <div className="flex gap-1.5">
            <input
              id="setup-wifi-pw"
              type={showWifiPw ? 'text' : 'password'}
              value={draft.wifiPassword}
              onChange={(e) => setDraft({ ...draft, wifiPassword: e.target.value })}
              className="flex-1 min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm font-mono"
            />
            <button
              type="button"
              onClick={() => setShowWifiPw((v) => !v)}
              aria-label={showWifiPw ? 'Hide Wi-Fi password' : 'Show Wi-Fi password'}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-600 hover:bg-slate-50"
            >
              {showWifiPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>
        </div>
        <div className="sm:col-span-2">
          <label className="block text-xs font-medium text-slate-700 mb-1">Campus security hotline</label>
          <input
            value={draft.securityPhone ?? ''}
            onChange={(e) => setDraft({ ...draft, securityPhone: e.target.value })}
            placeholder="0917-555-0199"
            className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm font-mono"
          />
        </div>
        <div className="sm:col-span-2">
          <label className="block text-xs font-medium text-slate-700 mb-1">Dress code</label>
          <input value={draft.dressCode} onChange={(e) => setDraft({ ...draft, dressCode: e.target.value })} className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm" />
        </div>
        <div className="sm:col-span-2">
          <label className="block text-xs font-medium text-slate-700 mb-1">Privacy contact (DPO email)</label>
          <input
            type="email"
            value={draft.privacyContactEmail ?? ''}
            onChange={(e) => setDraft({ ...draft, privacyContactEmail: e.target.value })}
            placeholder="dpo@example.edu"
            className="w-full min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm font-mono"
          />
        </div>
      </div>

      {/* Data Retention Policy & Purge Panel (RA 10173 Section F) */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900">Data Retention &amp; Purge (RA 10173)</h2>
            <p className="text-xs text-slate-500">
              Safety reports are de-identified instead of erased to preserve accountability. Last purge:{' '}
              {session.lastRetentionPurgeAt ? formatManilaDateTime(session.lastRetentionPurgeAt) : 'Not run yet'}.
            </p>
          </div>
          <button
            type="button"
            onClick={() => triggerPurge('Manual purge')}
            className="min-h-[40px] rounded-lg bg-slate-900 px-3.5 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Run purge now
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Chats (days)</label>
            <input
              type="number"
              min={1}
              value={retention.chatDays}
              onChange={(e) =>
                setDraft({ ...draft, retentionPolicy: { ...retention, chatDays: Math.max(1, Number(e.target.value) || 30) } })
              }
              className="w-full min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Tickets (days)</label>
            <input
              type="number"
              min={1}
              value={retention.ticketsDays}
              onChange={(e) =>
                setDraft({ ...draft, retentionPolicy: { ...retention, ticketsDays: Math.max(1, Number(e.target.value) || 90) } })
              }
              className="w-full min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Check-ins &amp; docs (days)</label>
            <input
              type="number"
              min={1}
              value={retention.docsDays}
              onChange={(e) =>
                setDraft({ ...draft, retentionPolicy: { ...retention, docsDays: Math.max(1, Number(e.target.value) || 365) } })
              }
              className="w-full min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Audit log (days)</label>
            <input
              type="number"
              min={1}
              value={retention.auditDays}
              onChange={(e) =>
                setDraft({ ...draft, retentionPolicy: { ...retention, auditDays: Math.max(1, Number(e.target.value) || 365) } })
              }
              className="w-full min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <span className="text-xs font-medium text-slate-600">Demo retention test:</span>
          <button
            type="button"
            onClick={() => {
              advanceDemoClockDays(31);
              triggerPurge('Jumped +31 days');
            }}
            className="min-h-[36px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium hover:bg-slate-50"
          >
            Jump +31d &amp; purge
          </button>
          <button
            type="button"
            onClick={() => {
              advanceDemoClockDays(91);
              triggerPurge('Jumped +91 days');
            }}
            className="min-h-[36px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium hover:bg-slate-50"
          >
            Jump +91d &amp; purge
          </button>
          <button
            type="button"
            onClick={() => {
              advanceDemoClockDays(366);
              triggerPurge('Jumped +366 days');
            }}
            className="min-h-[36px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium hover:bg-slate-50"
          >
            Jump +366d &amp; purge
          </button>
        </div>

        {purgeMsg && (
          <div role="status" className="rounded-xl border border-teal-200 bg-teal-50 px-3.5 py-2.5 text-xs text-teal-950">
            {purgeMsg}
            {lastPurge && <span className="block mt-0.5 text-teal-800">Executed at {formatManilaDateTime(lastPurge.ranAt)}.</span>}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-lg font-bold text-slate-900">Custom event fields</h2>
          <button
            type="button"
            onClick={() =>
              setDraft({
                ...draft,
                customFields: [
                  ...customFields,
                  { id: `cf-${Date.now()}`, label: 'New note', value: '', visibility: 'everyone' },
                ],
              })
            }
            className="min-h-[36px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Add field
          </button>
        </div>
        <p className="text-xs text-slate-500">
          Visibility controls who sees each field and who gets notified when it changes.
        </p>
        <div className="space-y-2.5">
          {customFields.map((cf, i) => (
            <div key={cf.id} className="grid grid-cols-1 sm:grid-cols-12 gap-2 pb-2.5 border-b border-slate-100 last:border-0">
              <input
                aria-label={`Custom field ${i + 1} label`}
                value={cf.label}
                onChange={(e) => {
                  const next = [...customFields];
                  next[i] = { ...cf, label: e.target.value };
                  setDraft({ ...draft, customFields: next });
                }}
                className="sm:col-span-3 min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs font-medium"
              />
              <input
                aria-label={`Custom field ${i + 1} value`}
                value={cf.value}
                onChange={(e) => {
                  const next = [...customFields];
                  next[i] = { ...cf, value: e.target.value };
                  setDraft({ ...draft, customFields: next });
                }}
                className="sm:col-span-5 min-h-[40px] rounded-lg border border-slate-300 px-2.5 text-xs"
              />
              <select
                aria-label={`Custom field ${i + 1} visibility`}
                value={cf.visibility}
                onChange={(e) => {
                  const next = [...customFields];
                  next[i] = { ...cf, visibility: e.target.value as FieldVisibility };
                  setDraft({ ...draft, customFields: next });
                }}
                className="sm:col-span-3 min-h-[40px] rounded-lg border border-slate-300 bg-white px-2 text-xs"
              >
                <option value="everyone">Everyone</option>
                <option value="checked_in">Checked-in only</option>
                <option value="staff">Staff only</option>
              </select>
              <button
                type="button"
                aria-label={`Remove ${cf.label}`}
                onClick={() => {
                  setDraft({ ...draft, customFields: customFields.filter((x) => x.id !== cf.id) });
                }}
                className="sm:col-span-1 min-h-[40px] flex items-center justify-center rounded-lg border border-red-200 text-red-700 hover:bg-red-50"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900">Schedule segments</h2>
            <p className="text-xs text-slate-500">
              Add, edit, or remove sessions. Saving changes notifies affected attendees automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddSeg}
            className="min-h-[36px] inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 shrink-0"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Add segment
          </button>
        </div>
        {draft.segments.map((seg, i) => (
          <div key={seg.id} className="grid grid-cols-1 sm:grid-cols-12 gap-2 pb-3 border-b border-slate-100 last:border-0">
            <input
              aria-label={`Segment ${i + 1} title`}
              placeholder="Session title"
              value={seg.title}
              onChange={(e) => {
                const next = [...draft.segments];
                next[i] = { ...seg, title: e.target.value };
                setDraft({ ...draft, segments: next });
              }}
              className="sm:col-span-4 min-h-[42px] rounded-lg border border-slate-300 px-3 text-xs"
            />
            <input
              aria-label={`Segment ${i + 1} start time`}
              placeholder="HH:mm"
              value={seg.startTime}
              onChange={(e) => {
                const next = [...draft.segments];
                next[i] = { ...seg, startTime: e.target.value };
                setDraft({ ...draft, segments: next });
              }}
              className="sm:col-span-2 min-h-[42px] rounded-lg border border-slate-300 px-2 font-mono text-xs"
            />
            <input
              aria-label={`Segment ${i + 1} end time`}
              placeholder="HH:mm"
              value={seg.endTime}
              onChange={(e) => {
                const next = [...draft.segments];
                next[i] = { ...seg, endTime: e.target.value };
                setDraft({ ...draft, segments: next });
              }}
              className="sm:col-span-2 min-h-[42px] rounded-lg border border-slate-300 px-2 font-mono text-xs"
            />
            <input
              aria-label={`Segment ${i + 1} room`}
              placeholder="Room / Hall"
              value={seg.room}
              onChange={(e) => {
                const next = [...draft.segments];
                next[i] = { ...seg, room: e.target.value };
                setDraft({ ...draft, segments: next });
              }}
              className="sm:col-span-3 min-h-[42px] rounded-lg border border-slate-300 px-3 text-xs"
            />
            <button
              type="button"
              aria-label={`Delete ${seg.title || `segment ${i + 1}`}`}
              onClick={() => handleDeleteSeg(seg.id)}
              className="sm:col-span-1 min-h-[42px] flex items-center justify-center rounded-lg border border-red-200 text-red-700 hover:bg-red-50"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ))}
      </div>

      {/* Google Calendar sync (Activepieces) */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <h2 className="font-display text-lg font-bold text-slate-900">Google Calendar sync</h2>
        <p className="text-xs text-slate-500">
          Every saved schedule change is sent to the event's Google Calendar automatically. Only public schedule
          details are sent (title, time, room, speaker, venue), never tech notes, Wi-Fi or anyone's personal data.
          Use this button for the first sync, or to resend the whole saved schedule.
        </p>
        <button
          type="button"
          disabled={calSyncBusy}
          onClick={async () => {
            const saved = getEventSetupForOh(currentUser);
            const payload = saved ? buildCalendarSyncPayload(null, saved) : null;
            if (!payload) {
              setCalSyncMsg('Nothing to sync.');
              return;
            }
            setCalSyncBusy(true);
            setCalSyncMsg('');
            const res = await sendCalendarSync(payload);
            setCalSyncBusy(false);
            setCalSyncMsg(res.message);
          }}
          className="min-h-[44px] inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
        >
          <RotateCcw className="w-4 h-4" />
          {calSyncBusy ? 'Syncing…' : 'Sync whole schedule now'}
        </button>
        {(calSyncMsg || getLastCalendarSyncResult()) && (
          <p className="text-xs text-slate-700" role="status">
            {calSyncMsg || `Last automatic sync: ${getLastCalendarSyncResult()?.message}`}
          </p>
        )}
      </div>

      {/* Version history with Restore */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <h2 className="font-display text-lg font-bold text-slate-900">Version history ({versions.length})</h2>
        {versions.length === 0 ? (
          <p className="text-xs text-slate-500">Previous versions appear automatically each time you save a change.</p>
        ) : (
          <div className="divide-y divide-slate-100">
            {versions.slice(0, 8).map((v) => (
              <div key={v.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                  <div className="font-semibold text-slate-900">{v.label}</div>
                  <div className="text-slate-500">
                    Saved by {v.actorName} · {formatManilaDateTime(v.at)}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleRestoreVersion(v.id)}
                  className="min-h-[36px] inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 font-medium text-slate-700 hover:bg-slate-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  Restore
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </form>
  );
}

export function AuditLogView({ currentUser }: { currentUser: Person }) {
  const [query, setQuery] = useState('');
  const [actionFilter, setActionFilter] = useState('all');
  const [actorFilter, setActorFilter] = useState('all');
  const [showDemoSwitches, setShowDemoSwitches] = useState(false);
  const loggedViewRef = useRef(false);
  const [logEntries, setLogEntries] = useState<AuditEntry[]>(() =>
    getAuditLog(currentUser, { recordView: false }),
  );

  useEffect(() => {
    if (currentUser.role !== 'overall_head') return;
    if (!loggedViewRef.current) {
      loggedViewRef.current = true;
      setLogEntries(getAuditLog(currentUser, { recordView: true }));
    } else {
      setLogEntries(getAuditLog(currentUser, { recordView: false }));
    }
  }, [currentUser]);

  if (currentUser.role !== 'overall_head') {
    return (
      <div className="max-w-lg rounded-2xl border border-red-200 bg-red-50 p-6 text-sm text-red-900">
        Not allowed. The Audit Log is restricted to Overall Heads only.
      </div>
    );
  }

  const sorted = sortAuditNewestFirst(logEntries);
  const actions = Array.from(new Set(sorted.map((e) => e.action))).sort();
  const actors = Array.from(new Set(sorted.map((e) => e.actorName))).sort();

  const entries = sorted.filter((e) => {
    if (!showDemoSwitches && e.action === 'DEMO_SWITCH_USER') return false;
    if (actionFilter !== 'all' && e.action !== actionFilter) return false;
    if (actorFilter !== 'all' && e.actorName !== actorFilter) return false;
    if (!query.trim()) return true;
    return `${e.actorName} ${e.action} ${e.details}`.toLowerCase().includes(query.toLowerCase());
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Audit Log
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            {entries.length} entries · newest first (Asia/Manila) · Metadata only (WHO/WHAT/WHICH/WHEN). Viewing is audited.
          </p>
        </div>
        <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer min-h-[38px]">
          <input
            type="checkbox"
            checked={showDemoSwitches}
            onChange={(e) => setShowDemoSwitches(e.target.checked)}
          />
          Show demo switches
        </label>
      </div>

      <div className="flex flex-wrap gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search details…"
          className="flex-1 min-w-[180px] min-h-[42px] rounded-lg border border-slate-300 bg-white px-3 text-sm"
        />
        <select
          aria-label="Filter by action type"
          value={actionFilter}
          onChange={(e) => setActionFilter(e.target.value)}
          className="min-h-[42px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium"
        >
          <option value="all">All actions</option>
          {actions.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
        <select
          aria-label="Filter by actor"
          value={actorFilter}
          onChange={(e) => setActorFilter(e.target.value)}
          className="min-h-[42px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium"
        >
          <option value="all">All actors</option>
          {actors.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
        {entries.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">No audit entries match your filters.</div>
        ) : (
          entries.map((e) => (
            <div key={e.id} className="px-4 py-3 text-xs space-y-0.5">
              <div className="flex justify-between gap-2">
                <span className="font-semibold text-slate-900">{e.action}</span>
                <span className="font-mono text-slate-500 tabular-nums">{formatManilaDateTime(e.at)}</span>
              </div>
              <div className="text-slate-700">{e.details}</div>
              <div className="text-slate-500">Actor: {e.actorName}</div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function ProfileView({
  currentUser,
  onLoggedOut,
  onStartTour,
  onNavigate,
}: {
  currentUser: Person;
  onLoggedOut: () => void;
  onStartTour?: () => void;
  onNavigate?: (s: ScreenId) => void;
}) {
  const session = getSessionSnapshot();
  const nowMs = getDemoNowMs();
  const { dateStr, hhmm } = getManilaDateParts(nowMs);
  const [newName, setNewName] = useState(currentUser.fullName);
  const [clockDate, setClockDate] = useState(dateStr);
  const [clockTime, setClockTime] = useState(hhmm);
  const [msg, setMsg] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmDeleteChat, setConfirmDeleteChat] = useState(false);
  const [confirmDeleteAccount, setConfirmDeleteAccount] = useState(false);
  const [dataSummary, setDataSummary] = useState<ReturnType<typeof getMyPersonalDataSummary> | null>(null);
  const lang = session.language;
  const opt = currentUser.consent
    ? {
        mediaPhotos: currentUser.consent.mediaPhotos,
        emailAnnouncements: currentUser.consent.emailAnnouncements,
        improveAnswers: currentUser.consent.improveAnswers,
      }
    : {
        mediaPhotos: false,
        emailAnnouncements: false,
        improveAnswers: false,
      };

  const toggleOptional = (key: keyof typeof opt) => {
    const next = { ...opt, [key]: !opt[key] };
    updateOptionalConsent(currentUser, next);
    setMsg('Updated optional consent preference.');
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
          Profile &amp; Settings
        </h1>
        <p className="mt-1 text-sm text-slate-600">{currentUser.fullName} · {currentUser.email}</p>
      </div>

      {/* Clear prototype disclaimer (RA 10173 Section A.5) */}
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-950">
        <strong>{PROTOTYPE_DISCLAIMER}</strong> Role switching, tickets, documents, and audit entries live locally and are never sent to an external database.
      </div>

      {msg && <div role="status" className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-900">{msg}</div>}

      <div className="rounded-2xl border border-slate-200 bg-white p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-sm font-semibold text-slate-900">
            Role: {ROLE_LABEL[currentUser.role]}
            {currentUser.committee ? ` (${currentUser.committee})` : ''}
          </div>
          <div className="text-xs text-slate-500 mt-0.5">
            Registration status: {currentUser.registrationStatus}
            {currentUser.cancelledAt ? ` (${formatManilaDateTime(currentUser.cancelledAt)})` : ''}
          </div>
          {currentUser.deletionScheduledFor && (
            <div className="text-xs text-rose-700 mt-1 font-medium">
              Account deletion scheduled for {formatManilaDateTime(currentUser.deletionScheduledFor)}.
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <PWAInstallButton />
          <button
            type="button"
            onClick={() => { logoutUser(); onLoggedOut(); }}
            className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 hover:bg-slate-50"
          >
            Log out
          </button>
        </div>
      </div>

      {/* Optional Consents (RA 10173 Section B.7) */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900">Optional consents</h2>
            <p className="text-xs text-slate-500">All default OFF. You can withdraw consent anytime.</p>
          </div>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('privacy')}
              className="text-xs font-semibold text-teal-700 hover:underline shrink-0"
            >
              Privacy notice
            </button>
          )}
        </div>
        <div className="space-y-2.5 text-sm text-slate-700">
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input type="checkbox" checked={opt.mediaPhotos} onChange={() => toggleOptional('mediaPhotos')} className="mt-1" />
            <span>Appear in official event photos or videos published by Media.</span>
          </label>
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input type="checkbox" checked={opt.emailAnnouncements} onChange={() => toggleOptional('emailAnnouncements')} className="mt-1" />
            <span>Receive optional event announcement emails.</span>
          </label>
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input type="checkbox" checked={opt.improveAnswers} onChange={() => toggleOptional('improveAnswers')} className="mt-1" />
            <span>Allow de-identified question topics to improve future event FAQs.</span>
          </label>
        </div>
      </div>

      {/* My Data (RA 10173 Section B.8 — Data Subject Rights) */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div>
          <h2 className="font-display text-lg font-bold text-slate-900">My data</h2>
          <p className="text-xs text-slate-500">Access, download, delete chat history, or request account deletion.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setDataSummary(getMyPersonalDataSummary(currentUser))}
            className="min-h-[42px] inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
          >
            <Eye className="w-4 h-4" aria-hidden="true" />
            View my data
          </button>
          <button
            type="button"
            onClick={() => {
              const json = downloadMyPersonalDataJson(currentUser);
              downloadTextFile(`companion-my-data-${currentUser.id}.json`, json, 'application/json;charset=utf-8');
              setMsg('Downloaded your data copy (JSON).');
            }}
            className="min-h-[42px] inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            Download my data (JSON)
          </button>
          <button
            type="button"
            onClick={() => setConfirmDeleteChat(true)}
            className="min-h-[42px] inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
          >
            <Trash2 className="w-4 h-4" aria-hidden="true" />
            Delete my chat history
          </button>
          <button
            type="button"
            onClick={() => setConfirmDeleteAccount(true)}
            className="min-h-[42px] inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-3.5 text-xs font-semibold text-rose-900 hover:bg-rose-100"
          >
            Request account deletion
          </button>
        </div>

        {confirmDeleteChat && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950">
            <span>Permanently delete your saved chat messages in this browser?</span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  const res = deleteMyChat(currentUser);
                  setConfirmDeleteChat(false);
                  setMsg(`Deleted ${res.deletedCount} chat message${res.deletedCount === 1 ? '' : 's'}.`);
                }}
                className="min-h-[36px] rounded-lg bg-amber-700 px-3 font-semibold text-white"
              >
                Confirm delete
              </button>
              <button type="button" onClick={() => setConfirmDeleteChat(false)} className="min-h-[36px] rounded-lg border border-amber-300 bg-white px-3">
                Cancel
              </button>
            </div>
          </div>
        )}

        {confirmDeleteAccount && (
          <div className="rounded-xl border border-rose-300 bg-rose-50 p-3.5 space-y-2 text-xs text-rose-950">
            <p>
              Requesting deletion removes your personal profile after the retention window and cancels your QR pass.
              <strong> Anonymous aggregate counts and de-identified safety reports are retained</strong> for event accountability and legal compliance.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  const res = requestMyAccountDeletion(currentUser);
                  setConfirmDeleteAccount(false);
                  setMsg(res.ok ? `Account deletion requested for ${res.scheduledFor ? formatManilaDateTime(res.scheduledFor) : 'processing'}.` : 'Could not schedule deletion.');
                }}
                className="min-h-[36px] rounded-lg bg-rose-700 px-3 font-semibold text-white"
              >
                Confirm deletion request
              </button>
              <button type="button" onClick={() => setConfirmDeleteAccount(false)} className="min-h-[36px] rounded-lg border border-rose-300 bg-white px-3">
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* View My Data Modal */}
      {dataSummary && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="My personal data summary">
          <div className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-bold text-slate-900">Data stored about you</h2>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setDataSummary(null)}
                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs text-slate-700">
              <div className="rounded-xl bg-slate-50 p-3 space-y-1">
                <div className="font-bold text-slate-900">Profile</div>
                <div>Name: {dataSummary.profile.fullName}</div>
                <div>Email: {dataSummary.profile.email}</div>
                <div>Student ID: {dataSummary.profile.studentId || '—'}</div>
                <div>Registration: {dataSummary.profile.registrationStatus}</div>
              </div>
              <div className="rounded-xl bg-slate-50 p-3">
                <div className="font-bold text-slate-900">Check-in</div>
                <div>{dataSummary.checkIn ? `${formatManilaDateTime(dataSummary.checkIn.checkedInAt)} (${dataSummary.checkIn.method})` : 'Not checked in'}</div>
              </div>
              <div className="rounded-xl bg-slate-50 p-3">
                <div className="font-bold text-slate-900">Counts</div>
                <div>Documents: {dataSummary.documents.length} · Tickets: {dataSummary.tickets.length} · Chat messages: {dataSummary.chatMessageCount} · Notifications: {dataSummary.notificationCount}</div>
              </div>
              {dataSummary.tickets.length > 0 && (
                <div className="rounded-xl bg-slate-50 p-3 space-y-1">
                  <div className="font-bold text-slate-900">Your tickets</div>
                  {dataSummary.tickets.map((t) => (
                    <div key={t.number}>{t.number} · {t.title} ({t.status})</div>
                  ))}
                </div>
              )}
            </div>
            <button type="button" onClick={() => setDataSummary(null)} className="w-full min-h-[42px] rounded-lg bg-slate-900 text-sm font-medium text-white">
              Close
            </button>
          </div>
        </div>
      )}

      {/* Language & Guided Tour */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
          <div className="flex items-center gap-2 font-display text-base font-bold text-slate-900">
            <Globe className="w-4 h-4 text-blue-700" aria-hidden="true" />
            Language / Wika
          </div>
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => setAppLanguage('en')}
              className={`min-h-[40px] rounded-md text-xs font-semibold ${
                lang === 'en' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              English
            </button>
            <button
              type="button"
              onClick={() => setAppLanguage('tl')}
              className={`min-h-[40px] rounded-md text-xs font-semibold ${
                lang === 'tl' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Filipino
            </button>
          </div>
        </div>

        {onStartTour && (
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex items-center gap-2 font-display text-base font-bold text-slate-900">
              <PlayCircle className="w-4 h-4 text-blue-700" aria-hidden="true" />
              Guided demo tour
            </div>
            <p className="text-xs text-slate-500">4 quick steps across Participant, Officer, Head, and Overall Head.</p>
            <button
              type="button"
              onClick={onStartTour}
              className="w-full min-h-[40px] rounded-lg bg-blue-700 px-3 text-xs font-semibold text-white hover:bg-blue-800"
            >
              Start Guided Tour
            </button>
          </div>
        )}
      </div>

      {/* Fix my details (goes to SEC approval) */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const res = createTicket(currentUser, {
            problemId: 'SEC-DETAILS',
            description: `Request to update display name from "${currentUser.fullName}" to "${newName}".`,
            approvalPayload: { fullName: newName, field: 'Full Name' },
          });
          setMsg(res.ok ? `Submitted ${res.ticket?.number} for Secretariat Head approval.` : res.error || '');
        }}
        className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3"
      >
        <h2 className="font-display text-lg font-bold text-slate-900">Fix my details</h2>
        <div className="flex gap-2">
          <input value={newName} onChange={(e) => setNewName(e.target.value)} className="flex-1 min-h-[44px] rounded-lg border border-slate-300 px-3 text-sm" />
          <button type="submit" className="min-h-[44px] rounded-lg bg-slate-900 px-4 text-sm font-medium text-white">Request fix</button>
        </div>
      </form>

      {/* Cancel registration */}
      {currentUser.role === 'participant' && currentUser.registrationStatus === 'active' && (
        <div className="rounded-2xl border border-red-200 bg-white p-5 space-y-3">
          <h2 className="font-display text-lg font-bold text-red-900">Cancel registration</h2>
          <p className="text-sm text-slate-600">Cancelling immediately invalidates your QR pass and schedules your personal data for deletion.</p>
          {!confirmCancel ? (
            <button
              type="button"
              onClick={() => setConfirmCancel(true)}
              className="min-h-[44px] rounded-lg border border-red-300 bg-red-50 px-4 text-sm font-medium text-red-800"
            >
              Cancel registration
            </button>
          ) : (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  const res = cancelMyRegistration(currentUser);
                  setMsg(res.ok ? 'Registration cancelled. QR pass is now invalid and deletion is scheduled.' : res.error || '');
                  setConfirmCancel(false);
                }}
                className="min-h-[44px] rounded-lg bg-red-600 px-4 text-sm font-medium text-white"
              >
                Confirm cancel
              </button>
              <button type="button" onClick={() => setConfirmCancel(false)} className="min-h-[44px] rounded-lg border border-slate-300 px-4 text-sm">
                Keep active
              </button>
            </div>
          )}
        </div>
      )}

      {/* Demo clock control */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-display text-lg font-bold text-slate-900">
            <Clock className="w-5 h-5 text-blue-700" aria-hidden="true" />
            Demo clock (Asia/Manila)
          </div>
          <span className="font-mono text-sm font-semibold tabular-nums text-blue-700">
            {dateStr} {formatManilaTime(nowMs)} · {session.demoClock.speed}×
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {([1, 10, 60] as const).map((spd) => (
            <button
              key={spd}
              type="button"
              onClick={() => setDemoClockSpeed(spd)}
              className={`min-h-[40px] rounded-lg px-4 text-xs font-semibold ${
                session.demoClock.speed === spd ? 'bg-blue-700 text-white' : 'border border-slate-300 bg-white text-slate-700'
              }`}
            >
              {spd}× speed
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              advanceDemoClockMinutes(6);
              setMsg('Advanced demo clock +6 min (check P2 escalations & P1 re-alerts).');
            }}
            className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium hover:bg-slate-50"
          >
            +6 min
          </button>
          <button
            type="button"
            onClick={() => {
              setDemoClockTime(new Date(toManilaIso(session.event.date, '17:05')).getTime());
              setMsg('Moved demo clock to 17:05 (certificates & feedback unlocked!).');
            }}
            className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium hover:bg-slate-50"
          >
            Jump to 17:05
          </button>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <input type="date" aria-label="Demo date" value={clockDate} onChange={(e) => setClockDate(e.target.value)} className="min-h-[42px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono" />
          <input type="time" aria-label="Demo time" value={clockTime} onChange={(e) => setClockTime(e.target.value)} className="min-h-[42px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono" />
          <button
            type="button"
            onClick={() => {
              setDemoClockTime(new Date(toManilaIso(clockDate, clockTime)).getTime());
              setMsg(`Demo clock set to ${clockDate} ${clockTime}.`);
            }}
            className="min-h-[42px] rounded-lg bg-slate-900 px-4 text-xs font-medium text-white"
          >
            Set time
          </button>
        </div>
      </div>

      {/* Reset demo data */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 flex items-center justify-between gap-4">
        <div>
          <div className="text-sm font-semibold text-slate-900">Reset demo data</div>
          <div className="text-xs text-slate-500">Restore all seeded accounts, tickets, guests, and clock.</div>
        </div>
        <button
          type="button"
          onClick={() => {
            resetDemoData(currentUser);
            setMsg('Demo data restored.');
          }}
          className="min-h-[44px] inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium hover:bg-slate-50 shrink-0"
        >
          <RotateCcw className="w-4 h-4" aria-hidden="true" />
          Reset
        </button>
      </div>
    </div>
  );
}
