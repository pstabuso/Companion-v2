import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Eye, X } from 'lucide-react';
import { getDemoAccountChoices, isPersonCheckedIn, switchDemoUser } from '../lib/dataAccess';
import { COMMITTEE_MAP, ROLE_LABEL, type Person } from '../lib/types';

interface DemoSwitcherProps {
  currentUser: Person;
  compact?: boolean;
  onSwitched: () => void;
}

const ROLE_TAGS: Record<string, string> = {
  'u-p-1': 'Checked-in Participant',
  'u-p-10': 'Not Checked-in Participant',
  'u-off-sec-1': 'SEC Officer (Scanner)',
  'u-head-sec': 'SEC Head (Approvals)',
  'u-off-log-1': 'LOG Officer (Lost & Found)',
  'u-head-log': 'LOG Head (Budget Scope)',
  'u-off-ext-1': 'EXT Officer (Guests)',
  'u-off-pub-1': 'PUB Officer (Draft Blast)',
  'u-head-pub': 'PUB Head (Approve Blast)',
  'u-head-fin': 'FIN Head (All Budgets)',
  'u-head-pbn': 'PBN Head (Event Report)',
  'u-head-cre': 'CRE Head (Brand Assets)',
  'u-oh-1': 'Overall Head (Owner)',
};

export function DemoSwitcher({ currentUser, compact, onSwitched }: DemoSwitcherProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) {
      closeRef.current?.focus();
    }
  }, [open]);

  const handleClose = () => {
    setOpen(false);
    setTimeout(() => triggerRef.current?.focus(), 0);
  };

  const handleSwitch = (id: string) => {
    const res = switchDemoUser(id);
    if (res.ok) {
      setOpen(false);
      onSwitched();
    }
  };

  const accounts = getDemoAccountChoices();

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Demo: View as another role"
        className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 ${
          compact ? 'px-2 text-[11px]' : 'px-3'
        }`}
      >
        <Eye className="w-3.5 h-3.5 text-blue-700 shrink-0" aria-hidden="true" />
        <span>{compact ? 'View as' : 'Demo: View as'}</span>
      </button>

      {open && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-end lg:items-center justify-center bg-black/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-label="Demo role switcher"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleClose();
          }}
        >
          <div className="w-full max-w-lg max-h-[85dvh] flex flex-col rounded-t-3xl lg:rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
              <div>
                <h2 className="font-display text-lg font-bold text-slate-900">View as…</h2>
                <p className="text-xs text-slate-500">Demo tool · Switch between synthetic roles without signing out</p>
              </div>
              <button
                ref={closeRef}
                type="button"
                aria-label="Close demo switcher"
                onClick={handleClose}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="overflow-y-auto divide-y divide-slate-100 px-3 py-2">
              {accounts.map((p) => {
                const tag = ROLE_TAGS[p.id] ?? ROLE_LABEL[p.role];
                const active = p.id === currentUser.id;
                const checkedIn = p.role === 'participant' && isPersonCheckedIn(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSwitch(p.id)}
                    className={`w-full min-h-[56px] flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                      active ? 'bg-blue-50 text-blue-950' : 'hover:bg-slate-50 text-slate-900'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold truncate">{p.fullName}</div>
                      <div className="text-xs text-slate-500 truncate">
                        {tag} · {ROLE_LABEL[p.role]}
                        {p.committee ? ` (${COMMITTEE_MAP[p.committee].code})` : ''}
                        {checkedIn ? ' · Checked in' : ''}
                      </div>
                    </div>
                    {active && (
                      <span className="text-xs font-semibold text-blue-700 shrink-0">Active</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
