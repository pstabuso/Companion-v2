import { useEffect, useRef, useState } from 'react';
import { AlertOctagon, ArrowRight, CheckCircle2, Flag, Lock, Megaphone, Send, Star, X } from 'lucide-react';
import { PROBLEM_MAP } from '../lib/catalog';
import { getSuggestionChipsForPerson } from '../lib/capabilities';
import { runSafeChatPipeline } from '../lib/chatPipeline';
import {
  appendChatMessage,
  dismissEventUpdateBanner,
  getActiveBannerUpdate,
  getAttendanceStats,
  getDemoNowIso,
  getDemoNowMs,
  getEventPublicInfo,
  getMyChatHistory,
  getMyOwnTickets,
  getPendingApprovals,
  getSessionSnapshot,
  getVisibleTickets,
  isPersonCheckedIn,
  reportAiAnswerToTec,
  submitEventFeedback,
  updateChatMessage,
} from '../lib/dataAccess';
import { MAX_CHAT_LENGTH } from '../lib/privacy';
import { getCurrentAndNextSegment, getEventEndTimeMs } from '../lib/rules';
import { executeAssistantTool } from '../lib/tools';
import type { ChatMessage, Person, ScreenId } from '../lib/types';

interface ChatViewProps {
  currentUser: Person;
  onNavigate: (
    screen: ScreenId,
    prefill?: { problemId?: string; description?: string; openExcuse?: boolean; ticketId?: string },
  ) => void;
  onOpenSos: (kind?: 'medical' | 'safety' | 'urgent') => void;
}

function RatingRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs font-medium text-slate-700">{label}</span>
      <div className="flex gap-1" role="radiogroup" aria-label={label}>
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            onClick={() => onChange(n)}
            aria-label={`${label} ${n} out of 5`}
            className={`min-h-[34px] min-w-[34px] rounded-lg border text-xs font-bold transition-colors ${
              value >= n
                ? 'border-blue-600 bg-blue-700 text-white'
                : 'border-slate-200 bg-white text-slate-500 hover:border-blue-300'
            }`}
          >
            {n}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ChatView({ currentUser, onNavigate, onOpenSos }: ChatViewProps) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const [reportedMsgIds, setReportedMsgIds] = useState<Set<string>>(new Set());
  const processingRef = useRef(false);
  const queueRef = useRef<string[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Feedback card state (shown to participants after event end)
  const [fbOverall, setFbOverall] = useState(5);
  const [fbSessions, setFbSessions] = useState(5);
  const [fbVenue, setFbVenue] = useState(5);
  const [fbComment, setFbComment] = useState('');
  const [fbMsg, setFbMsg] = useState('');
  const [fbSubmittedLocal, setFbSubmittedLocal] = useState(false);

  const snapshot = getSessionSnapshot();
  const publicEvent = getEventPublicInfo();
  const messages = getMyChatHistory(currentUser);
  const chips = getSuggestionChipsForPerson(currentUser);
  const checkedIn = isPersonCheckedIn(currentUser.id);
  const isParticipant = currentUser.role === 'participant';
  const lang = snapshot.language;
  const nowMs = getDemoNowMs();
  const bannerUpdate = getActiveBannerUpdate(currentUser);

  const showFeedbackPrompt =
    isParticipant && !fbSubmittedLocal && nowMs >= getEventEndTimeMs(publicEvent);

  useEffect(() => {
    if (messages.length === 0 && !busy && queuedCount === 0) return;
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, busy, queuedCount]);

  // Role-aware Today card metrics (strictly read through dataAccess)
  const { current: curSeg, next: nextSeg } = getCurrentAndNextSegment(
    publicEvent.segments,
    nowMs,
    publicEvent.date,
  );
  const myOpenTickets = getMyOwnTickets(currentUser).filter(
    (t) => t.status !== 'DONE' && t.status !== 'APPROVED' && t.status !== 'REJECTED',
  );
  const visibleOpen = getVisibleTickets(currentUser).filter(
    (t) => t.status !== 'DONE' && t.status !== 'APPROVED' && t.status !== 'REJECTED',
  );
  const unclaimedVisible = visibleOpen.filter((t) => t.status === 'NEW' || t.status === 'ESCALATED');
  const escalatedVisible = visibleOpen.filter((t) => t.status === 'ESCALATED');
  const pendingApprovals =
    currentUser.role === 'head' || currentUser.role === 'overall_head'
      ? getPendingApprovals(currentUser)
      : [];
  const unackSafety =
    currentUser.role === 'overall_head'
      ? visibleOpen.filter((t) => t.priority === 'P1' && !t.acknowledgedAt)
      : [];
  const attStats = currentUser.role === 'overall_head' ? getAttendanceStats() : null;

  const processOneMessage = async (rawText: string) => {
    const text = rawText.trim();
    if (!text) return;

    appendChatMessage(currentUser, {
      id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-u`,
      role: 'user',
      text: text.slice(0, MAX_CHAT_LENGTH),
      createdAt: getDemoNowIso(),
      kind: 'text',
    });

    const outcome = await runSafeChatPipeline(currentUser, text);

    if (outcome.kind === 'sos_prompt') {
      appendChatMessage(currentUser, {
        id: `m-${Date.now()}-a`,
        role: 'assistant',
        text: outcome.reply,
        sourceTag: outcome.sourceTag,
        notSentToAi: true,
        aiGenerated: false,
        createdAt: getDemoNowIso(),
        kind: 'sos_prompt',
      });
      return;
    }

    if (outcome.kind === 'problem_confirm' && outcome.problemId && PROBLEM_MAP[outcome.problemId]) {
      const prob = PROBLEM_MAP[outcome.problemId];
      if (isParticipant && !prob.participantAllowed) {
        appendChatMessage(currentUser, {
          id: `m-${Date.now()}-a`,
          role: 'assistant',
          text: "I don't know, ask the Secretariat desk.",
          createdAt: getDemoNowIso(),
          kind: 'unsure',
        });
        return;
      }
      appendChatMessage(currentUser, {
        id: `m-${Date.now()}-a`,
        role: 'assistant',
        text: isParticipant
          ? `Looks like ${prob.title}. Report it?`
          : `Looks like ${prob.id}: ${prob.title}. Report it?`,
        aiGenerated: outcome.aiGenerated,
        redactedCount: outcome.redactedCount,
        createdAt: getDemoNowIso(),
        kind: 'problem_confirm',
        problemSuggestion: {
          problemId: prob.id,
          title: prob.title,
          prefillDescription: text.slice(0, MAX_CHAT_LENGTH),
        },
      });
      return;
    }

    if (outcome.kind === 'action_preview' && outcome.toolName) {
      appendChatMessage(currentUser, {
        id: `m-${Date.now()}-a`,
        role: 'assistant',
        text: outcome.reply,
        aiGenerated: outcome.aiGenerated,
        redactedCount: outcome.redactedCount,
        createdAt: getDemoNowIso(),
        kind: 'action_preview',
        actionPreview: {
          id: `act-${Date.now()}`,
          toolName: outcome.toolName,
          toolArgs: outcome.toolArgs ?? {},
          title: outcome.previewTitle || `Run ${outcome.toolName}`,
          summary: outcome.previewSummary || 'Tap Confirm to proceed.',
        },
      });
      return;
    }

    appendChatMessage(currentUser, {
      id: `m-${Date.now()}-a`,
      role: 'assistant',
      text: outcome.reply,
      sourceTag: outcome.sourceTag,
      aiGenerated: outcome.aiGenerated,
      notSentToAi: !outcome.sentToAi && Boolean(outcome.notSentToAiReason),
      redactedCount: outcome.redactedCount,
      outputBlocked: outcome.outputBlocked,
      createdAt: getDemoNowIso(),
      kind: outcome.kind === 'unsure' ? 'unsure' : 'text',
    });
  };

  const drainQueue = async () => {
    if (processingRef.current) return;
    processingRef.current = true;
    setBusy(true);
    try {
      while (queueRef.current.length > 0) {
        const nextText = queueRef.current.shift()!;
        setQueuedCount(queueRef.current.length);
        await processOneMessage(nextText);
      }
    } finally {
      processingRef.current = false;
      setBusy(false);
      setQueuedCount(queueRef.current.length);
    }
  };

  const enqueueMessage = (rawText: string) => {
    const text = rawText.trim().slice(0, MAX_CHAT_LENGTH);
    if (!text) return;
    setInput('');
    queueRef.current.push(text);
    setQueuedCount(queueRef.current.length);
    void drainQueue();
  };

  const handleConfirmAction = async (msg: ChatMessage) => {
    if (!msg.actionPreview) return;
    const res = await executeAssistantTool(
      currentUser,
      msg.actionPreview.toolName,
      msg.actionPreview.toolArgs,
    );
    updateChatMessage(currentUser, msg.id, (m) => ({
      ...m,
      actionPreview: m.actionPreview
        ? { ...m.actionPreview, executed: true, resultText: res.summary }
        : undefined,
    }));
    if (res.navigateTo) {
      onNavigate(res.navigateTo, res.prefill);
    } else if (res.prefill?.sosKind) {
      onOpenSos(res.prefill.sosKind);
    }
  };

  const handleCancelAction = (msg: ChatMessage) => {
    updateChatMessage(currentUser, msg.id, (m) => ({
      ...m,
      actionPreview: m.actionPreview ? { ...m.actionPreview, cancelled: true } : undefined,
    }));
  };

  const handleReportAnswer = (msg: ChatMessage) => {
    if (reportedMsgIds.has(msg.id)) return;
    const res = reportAiAnswerToTec(currentUser, msg.text);
    if (res.ok) {
      setReportedMsgIds((prev) => new Set(prev).add(msg.id));
    }
  };

  const handleChip = (label: string) => {
    if (label === 'Open dashboard') {
      onNavigate('dashboard');
      return;
    }
    enqueueMessage(label);
  };

  return (
    <div className="flex flex-col min-h-[calc(100vh-148px)] max-w-3xl mx-auto">
      <div className="flex-1 space-y-4 pb-4">
        {/* Dismissible Event Update banner */}
        {bannerUpdate && (
          <div
            role="status"
            className={`rounded-2xl border p-4 flex items-start gap-3 ${
              bannerUpdate.type === 'advisory' || bannerUpdate.isMajor
                ? 'border-red-300 bg-red-50 text-red-950'
                : 'border-amber-300 bg-amber-50 text-amber-950'
            }`}
          >
            <Megaphone
              className={`w-5 h-5 shrink-0 mt-0.5 ${
                bannerUpdate.type === 'advisory' || bannerUpdate.isMajor ? 'text-red-700' : 'text-amber-700'
              }`}
              aria-hidden="true"
            />
            <div className="flex-1 min-w-0 space-y-1.5">
              <div className="text-xs font-bold uppercase tracking-wide">
                {bannerUpdate.type === 'advisory' ? 'Urgent advisory' : bannerUpdate.isMajor ? 'Major event update' : 'Event update'}
              </div>
              <p className="text-sm font-medium leading-snug">{bannerUpdate.summary}</p>
              {bannerUpdate.changes.length > 0 && (
                <div className="text-xs opacity-90 space-y-0.5">
                  {bannerUpdate.changes.slice(0, 3).map((c, idx) => (
                    <div key={idx} className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold">{c.label}:</span>
                      {c.isSecret ? (
                        <span>{c.newValue}</span>
                      ) : (
                        <>
                          <span className="line-through">{c.oldValue}</span>
                          <ArrowRight className="w-3 h-3" aria-hidden="true" />
                          <span className="font-semibold">{c.newValue}</span>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => onNavigate('schedule')}
                  className="text-xs font-bold underline hover:opacity-80"
                >
                  Open schedule
                </button>
                <button
                  type="button"
                  onClick={() => dismissEventUpdateBanner(currentUser, bannerUpdate.id)}
                  className="text-xs font-medium underline opacity-80 hover:opacity-100"
                >
                  Dismiss
                </button>
              </div>
            </div>
            <button
              type="button"
              aria-label="Dismiss event update banner"
              onClick={() => dismissEventUpdateBanner(currentUser, bannerUpdate.id)}
              className="min-h-[32px] min-w-[32px] flex items-center justify-center rounded-lg hover:bg-black/5 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Role-aware Today card & Greeting */}
        {messages.length === 0 && (
          <div className="space-y-4 pt-1">
            <div>
              <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
                {lang === 'tl' ? 'Kumusta,' : 'Hi,'} {currentUser.fullName.split(' ')[0]}
              </h1>
              <p className="mt-1 text-sm text-slate-600 max-w-lg">
                {lang === 'tl'
                  ? 'Magtanong tungkol sa iskedyul, kwarto, o iyong mga ticket. Laging hihingi ng kumpirmasyon bago magbago ng rekord.'
                  : 'Ask about the schedule, rooms, facilities, or your event records. I will always ask you to confirm before creating or changing anything.'}
              </p>
              <button
                type="button"
                onClick={() => onNavigate('privacy')}
                className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:underline"
              >
                <Lock className="h-3 w-3" aria-hidden="true" />
                How is my data used?
              </button>
            </div>

            {/* Today Card */}
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between gap-2 mb-3">
                <span className="text-[11px] font-bold uppercase tracking-wider text-blue-700">
                  {lang === 'tl' ? 'Ngayon' : 'Today'} · {publicEvent.name}
                </span>
                <button
                  type="button"
                  onClick={() => onNavigate('schedule')}
                  className="text-xs font-medium text-slate-500 hover:text-blue-700 whitespace-nowrap shrink-0"
                >
                  {lang === 'tl' ? 'Iskedyul' : 'Full schedule'}
                </button>
              </div>

              {isParticipant && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-slate-500">{lang === 'tl' ? 'Susunod na sesyon' : 'Next session'}</div>
                    <div className="mt-0.5 font-semibold text-slate-900">
                      {nextSeg ? nextSeg.title : curSeg ? curSeg.title : 'Event wrapped up'}
                    </div>
                    <div className="text-slate-500 mt-0.5">
                      {nextSeg ? `${nextSeg.startTime} · ${nextSeg.room}` : curSeg ? `${curSeg.room}` : 'Thank you for coming'}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-slate-500">Check-in</div>
                    <div className={`mt-0.5 font-semibold ${checkedIn ? 'text-emerald-700' : 'text-amber-800'}`}>
                      {checkedIn ? 'Checked in' : 'Not checked in'}
                    </div>
                    <button
                      type="button"
                      onClick={() => onNavigate('qr')}
                      className="mt-0.5 text-blue-700 font-medium hover:underline"
                    >
                      {lang === 'tl' ? 'Buksan ang QR' : 'Open My QR'}
                    </button>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-slate-500">{lang === 'tl' ? 'Bukas na ticket' : 'Open tickets'}</div>
                    <div className="mt-0.5 font-display text-lg font-bold tabular-nums text-slate-900">
                      {myOpenTickets.length}
                    </div>
                    <button
                      type="button"
                      onClick={() => onNavigate('my_tickets')}
                      className="text-blue-700 font-medium hover:underline"
                    >
                      {lang === 'tl' ? 'Tingnan ang tickets' : 'View tickets'}
                    </button>
                  </div>
                </div>
              )}

              {currentUser.role === 'officer' && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-slate-500">{currentUser.committee} open tickets</div>
                    <div className="mt-0.5 font-display text-xl font-bold tabular-nums text-slate-900">
                      {visibleOpen.length}
                    </div>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-3">
                    <div className="text-slate-500">Unclaimed / escalated</div>
                    <div className={`mt-0.5 font-display text-xl font-bold tabular-nums ${unclaimedVisible.length > 0 ? 'text-amber-800' : 'text-slate-900'}`}>
                      {unclaimedVisible.length}
                    </div>
                  </div>
                  <div className="col-span-2 sm:col-span-1 rounded-xl bg-slate-50 p-3 flex flex-col justify-between">
                    <span className="text-slate-500">Quick action</span>
                    <button
                      type="button"
                      onClick={() => onNavigate(currentUser.committee === 'SEC' ? 'scan' : 'tickets')}
                      className="mt-1 min-h-[36px] rounded-lg bg-blue-700 px-3 text-xs font-semibold text-white hover:bg-blue-800"
                    >
                      {currentUser.committee === 'SEC' ? 'Scan QR' : 'Open tickets'}
                    </button>
                  </div>
                </div>
              )}

              {currentUser.role === 'head' && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  <button
                    type="button"
                    onClick={() => onNavigate('approvals')}
                    className="rounded-xl bg-slate-50 p-3 text-left hover:bg-blue-50 transition-colors"
                  >
                    <div className="text-slate-500">Pending approvals</div>
                    <div className="mt-0.5 font-display text-xl font-bold tabular-nums text-slate-900">
                      {pendingApprovals.length}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigate('tickets')}
                    className="rounded-xl bg-slate-50 p-3 text-left hover:bg-amber-50 transition-colors"
                  >
                    <div className="text-slate-500">Escalated in {currentUser.committee}</div>
                    <div className={`mt-0.5 font-display text-xl font-bold tabular-nums ${escalatedVisible.length > 0 ? 'text-red-700' : 'text-slate-900'}`}>
                      {escalatedVisible.length}
                    </div>
                  </button>
                  <div className="col-span-2 sm:col-span-1 rounded-xl bg-slate-50 p-3">
                    <div className="text-slate-500">Committee open</div>
                    <div className="mt-0.5 font-display text-xl font-bold tabular-nums text-slate-900">
                      {visibleOpen.length}
                    </div>
                  </div>
                </div>
              )}

              {currentUser.role === 'overall_head' && (
                <div className="grid grid-cols-3 gap-3 text-xs">
                  <button
                    type="button"
                    onClick={() => onNavigate('dashboard')}
                    className={`rounded-xl p-3 text-left ${unackSafety.length > 0 ? 'bg-red-50 border border-red-200' : 'bg-slate-50'}`}
                  >
                    <div className={unackSafety.length > 0 ? 'text-red-800 font-medium' : 'text-slate-500'}>
                      Urgent P1 alerts
                    </div>
                    <div className={`mt-0.5 font-display text-xl font-bold tabular-nums ${unackSafety.length > 0 ? 'text-red-700' : 'text-slate-900'}`}>
                      {unackSafety.length}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigate('dashboard')}
                    className="rounded-xl bg-slate-50 p-3 text-left"
                  >
                    <div className="text-slate-500">Escalations</div>
                    <div className={`mt-0.5 font-display text-xl font-bold tabular-nums ${escalatedVisible.length > 0 ? 'text-amber-800' : 'text-slate-900'}`}>
                      {escalatedVisible.length}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigate('event_report')}
                    className="rounded-xl bg-slate-50 p-3 text-left"
                  >
                    <div className="text-slate-500">Attendance</div>
                    <div className="mt-0.5 font-display text-xl font-bold tabular-nums text-slate-900">
                      {attStats?.rate ?? 0}%
                    </div>
                  </button>
                </div>
              )}
            </div>

            {/* End-of-event 3-question feedback card */}
            {showFeedbackPrompt && (
              <div className="rounded-2xl border border-blue-200 bg-blue-50/60 p-4 space-y-3">
                <div className="flex items-center gap-2 text-sm font-bold text-blue-950">
                  <Star className="w-4 h-4 text-blue-700" aria-hidden="true" />
                  How was {publicEvent.name}? (Quick feedback)
                </div>
                <div className="space-y-2">
                  <RatingRow label="Overall event" value={fbOverall} onChange={setFbOverall} />
                  <RatingRow label="Sessions" value={fbSessions} onChange={setFbSessions} />
                  <RatingRow label="Venue & logistics" value={fbVenue} onChange={setFbVenue} />
                </div>
                <textarea
                  rows={2}
                  value={fbComment}
                  onChange={(e) => setFbComment(e.target.value)}
                  placeholder="Optional comment for the organizers…"
                  className="w-full rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs"
                />
                {fbMsg && <p className="text-xs text-red-700">{fbMsg}</p>}
                <button
                  type="button"
                  onClick={() => {
                    const res = submitEventFeedback(currentUser, {
                      overall: fbOverall,
                      sessions: fbSessions,
                      venue: fbVenue,
                      comment: fbComment,
                    });
                    if (!res.ok) setFbMsg(res.error || '');
                    else setFbSubmittedLocal(true);
                  }}
                  className="min-h-[40px] rounded-lg bg-blue-700 px-4 text-xs font-semibold text-white hover:bg-blue-800"
                >
                  Submit feedback
                </button>
              </div>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              {chips.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => handleChip(chip)}
                  className="min-h-[42px] rounded-full border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-800 transition-colors"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            {msg.role === 'user' ? (
              <div className="max-w-[85%] rounded-2xl rounded-br-md bg-blue-700 px-4 py-3 text-sm text-white whitespace-pre-wrap">
                {msg.text}
              </div>
            ) : (
              <div className="w-full max-w-[92%] space-y-2">
                {msg.kind === 'sos_prompt' ? (
                  <div className="rounded-2xl border-2 border-red-600 bg-red-50 p-4 space-y-3">
                    <div className="flex items-center gap-2 text-red-900 font-bold text-base">
                      <AlertOctagon className="w-5 h-5 text-red-600 shrink-0" aria-hidden="true" />
                      Emergency SOS
                    </div>
                    <p className="text-sm text-red-800">{msg.text}</p>
                    {!msg.text.includes('This was not sent to the AI.') && (
                      <p className="text-[11px] font-semibold text-red-700">
                        This was not sent to the AI.
                      </p>
                    )}
                    <div className="grid grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenSos('medical')}
                        className="min-h-[46px] rounded-lg bg-red-600 px-2 text-xs font-bold text-white hover:bg-red-700"
                      >
                        Medical
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenSos('safety')}
                        className="min-h-[46px] rounded-lg bg-red-700 px-2 text-xs font-bold text-white hover:bg-red-800"
                      >
                        Safety
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenSos('urgent')}
                        className="min-h-[46px] rounded-lg border border-red-400 bg-white px-2 text-xs font-bold text-red-800 hover:bg-red-100"
                      >
                        Other urgent
                      </button>
                    </div>
                  </div>
                ) : msg.kind === 'problem_confirm' && msg.problemSuggestion ? (
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
                    <p className="text-sm text-slate-900 font-medium">
                      {isParticipant ? (
                        <>
                          Looks like <strong>{msg.problemSuggestion.title}</strong>. Report it?
                        </>
                      ) : (
                        <>
                          Looks like <strong>{msg.problemSuggestion.problemId}</strong>: {msg.problemSuggestion.title}. Report it?
                        </>
                      )}
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          onNavigate('report', {
                            problemId: msg.problemSuggestion!.problemId,
                            description: msg.problemSuggestion!.prefillDescription,
                          })
                        }
                        className="min-h-[44px] flex-1 rounded-lg bg-blue-700 px-4 text-sm font-medium text-white hover:bg-blue-800"
                      >
                        Yes, report
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          appendChatMessage(currentUser, {
                            id: `m-${Date.now()}-no`,
                            role: 'assistant',
                            text: 'Okay, no ticket was created.',
                            createdAt: getDemoNowIso(),
                            kind: 'text',
                          })
                        }
                        className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50"
                      >
                        No
                      </button>
                    </div>
                  </div>
                ) : msg.kind === 'action_preview' && msg.actionPreview ? (
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
                    <div className="text-xs font-medium text-slate-500">Action preview · Confirmation required</div>
                    <div>
                      <div className="text-sm font-semibold text-slate-900">{msg.actionPreview.title}</div>
                      <p className="mt-0.5 text-sm text-slate-600">{msg.actionPreview.summary}</p>
                    </div>
                    {msg.actionPreview.executed ? (
                      <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-sm text-emerald-900 flex items-start gap-2">
                        <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-emerald-700" aria-hidden="true" />
                        <span className="whitespace-pre-wrap">{msg.actionPreview.resultText}</span>
                      </div>
                    ) : msg.actionPreview.cancelled ? (
                      <p className="text-xs text-slate-500">Cancelled. Nothing was changed.</p>
                    ) : (
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => void handleConfirmAction(msg)}
                          className="min-h-[44px] flex-1 rounded-lg bg-blue-700 px-4 text-sm font-medium text-white hover:bg-blue-800"
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCancelAction(msg)}
                          className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                ) : msg.kind === 'unsure' ? (
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
                    <p className="text-sm text-slate-800">{msg.text}</p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => onNavigate('report')}
                        className="min-h-[44px] rounded-lg bg-blue-700 px-4 text-sm font-medium text-white hover:bg-blue-800"
                      >
                        Report a problem
                      </button>
                      <button
                        type="button"
                        onClick={() => onNavigate('info')}
                        className="min-h-[44px] rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Contacts
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-2xl rounded-bl-md border border-slate-200 bg-white px-4 py-3 text-sm text-slate-800">
                    <p className="whitespace-pre-wrap leading-relaxed">{msg.text}</p>
                    <div className="mt-2 pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                      <div className="flex flex-wrap items-center gap-2">
                        {msg.sourceTag && <span>From: {msg.sourceTag}</span>}
                        {msg.aiGenerated && (
                          <span className="font-medium text-slate-600">AI-generated, may be wrong</span>
                        )}
                        {msg.notSentToAi && (
                          <span className="font-medium text-teal-700">Answered locally · not sent to AI</span>
                        )}
                        {msg.redactedCount && msg.redactedCount > 0 ? (
                          <span className="text-teal-700">
                            {msg.redactedCount} personal item(s) redacted before AI
                          </span>
                        ) : null}
                        {msg.outputBlocked && (
                          <span className="text-amber-700 font-medium">
                            Potential personal data masked
                          </span>
                        )}
                      </div>
                      {msg.aiGenerated && (
                        <button
                          type="button"
                          onClick={() => handleReportAnswer(msg)}
                          disabled={reportedMsgIds.has(msg.id)}
                          className="inline-flex items-center gap-1 text-slate-500 hover:text-rose-700 disabled:text-emerald-700"
                        >
                          <Flag className="h-3 w-3" aria-hidden="true" />
                          {reportedMsgIds.has(msg.id) ? 'Reported to TEC' : 'Report this answer'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {/* Animated typing indicator */}
        {busy && (
          <div className="flex items-center gap-2 px-1" aria-live="polite">
            <div className="inline-flex items-center gap-1 rounded-2xl rounded-bl-md border border-slate-200 bg-white px-4 py-3">
              <span className="w-1.5 h-1.5 rounded-full bg-slate-400 animate-bounce" style={{ animationDelay: '0ms' }} />
              <span className="w-1.5 h-1.5 rounded-full bg-slate-400 animate-bounce" style={{ animationDelay: '150ms' }} />
              <span className="w-1.5 h-1.5 rounded-full bg-slate-400 animate-bounce" style={{ animationDelay: '300ms' }} />
              <span className="ml-2 text-xs text-slate-500">Companion is thinking…</span>
            </div>
            {queuedCount > 0 && (
              <span className="text-[11px] font-medium text-blue-700">
                Queued ({queuedCount}) — will send next
              </span>
            )}
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Quick chips bar when conversation is active */}
      {messages.length > 0 && (
        <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar">
          {chips.slice(0, 4).map((chip) => (
            <button
              key={chip}
              type="button"
              onClick={() => handleChip(chip)}
              className="min-h-[38px] rounded-full border border-slate-200 bg-white px-3.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {chip}
            </button>
          ))}
        </div>
      )}

      {/* Message input — capped at 500 chars for RA 10173 data minimization */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          enqueueMessage(input);
        }}
        className="sticky bottom-16 md:bottom-0 bg-[#F8F9FA]/95 backdrop-blur-sm pt-2.5 pb-2 space-y-1 z-10"
      >
        <div className="flex items-center gap-2">
          <label htmlFor="chat-input" className="sr-only">
            Ask Companion
          </label>
          <input
            id="chat-input"
            type="text"
            maxLength={MAX_CHAT_LENGTH}
            value={input}
            onChange={(e) => setInput(e.target.value.slice(0, MAX_CHAT_LENGTH))}
            placeholder={
              busy
                ? 'Type another message to queue it…'
                : lang === 'tl'
                  ? 'Magtanong tungkol sa iskedyul, clinic, o mag-report…'
                  : 'Ask about schedule, clinic, or report an issue…'
            }
            className="flex-1 min-h-[48px] rounded-xl border border-slate-300 bg-white px-4 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-700/15"
          />
          <button
            type="submit"
            disabled={!input.trim()}
            aria-label="Send message"
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-xl bg-blue-700 text-white hover:bg-blue-800 disabled:opacity-40 transition-colors shrink-0"
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
        <div className="flex items-center justify-between px-1 text-[11px] text-slate-500">
          <button
            type="button"
            onClick={() => onNavigate('privacy')}
            className="hover:text-teal-700 hover:underline"
          >
            How is my data used?
          </button>
          <span className="tabular-nums">{input.length}/{MAX_CHAT_LENGTH}</span>
        </div>
      </form>
    </div>
  );
}
