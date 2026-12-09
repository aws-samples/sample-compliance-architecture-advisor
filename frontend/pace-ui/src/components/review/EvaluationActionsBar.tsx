import { useState } from 'react';
import type { ApproveGate } from '@/lib/review-actions';
import { CheckCircle, Loader2, Undo2, Gavel, StickyNote, Download } from 'lucide-react';

interface EvaluationActionsBarProps {
  gate: ApproveGate;
  busy?: boolean;
  /**
   * True when the review is a finalized read-only record (published/rejected).
   * The mutating actions (Publish / Send Back / Override / Add note) are hidden
   * and the approve-gate hint is suppressed; only the read-only Audit-trail
   * download remains.
   */
  readOnly?: boolean;
  /** True while the async publish is in flight (poll to terminal). */
  publishing?: boolean;
  downloading?: boolean;
  onApprove: () => void;
  onSendBack: (reason: string) => void;
  onOverride: (verdict: string, justification: string) => void;
  onAddNote: (note: string) => void;
  onAuditTrail: () => void;
}

type PanelKey = 'sendBack' | 'override' | 'note' | null;

export function EvaluationActionsBar({
  gate,
  busy = false,
  readOnly = false,
  publishing = false,
  downloading = false,
  onApprove,
  onSendBack,
  onOverride,
  onAddNote,
  onAuditTrail,
}: EvaluationActionsBarProps) {
  const [panel, setPanel] = useState<PanelKey>(null);
  const [reason, setReason] = useState('');
  const [overrideVerdict, setOverrideVerdict] = useState('not_approved');
  const [overrideJustification, setOverrideJustification] = useState('');
  const [note, setNote] = useState('');

  const closePanel = () => {
    setPanel(null);
    setReason('');
    setOverrideJustification('');
    setNote('');
  };

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex flex-wrap items-center gap-2">
        {/* Mutating actions are hidden on a finalized read-only record; only
            the read-only Audit-trail download below remains. */}
        {!readOnly && (
        <>
        {/* Publish — the gate. Disabled + explained while blocked (Req 6.1).
            "Publish" is reviewer-action copy; the per-framework compliance
            verdict's "Approved/Not Approved" is a different meaning and stays. */}
        <div className="group relative">
          <button
            type="button"
            disabled={!gate.canApprove || busy || publishing}
            onClick={onApprove}
            title={
              gate.canApprove
                ? 'Publish: remediate the open gaps and publish the adjudicated result'
                : gate.reason ?? ''
            }
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 px-3 py-2 text-sm font-medium text-[#05231a] transition-colors hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {publishing ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <CheckCircle className="h-4 w-4" />
            )}
            {publishing ? 'Publishing…' : 'Publish'}
          </button>
          {!gate.canApprove && gate.reason && (
            <div className="pointer-events-none absolute left-0 top-full z-20 mt-1 hidden w-max max-w-xs rounded-md border border-white/15 bg-[hsl(218_67%_14%)] px-2.5 py-1.5 text-xs text-white/80 shadow-lg group-hover:block">
              {gate.reason}
            </div>
          )}
        </div>

        <button
          type="button"
          disabled={busy}
          onClick={() => setPanel(panel === 'sendBack' ? null : 'sendBack')}
          className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40"
        >
          <Undo2 className="h-4 w-4" />
          Send Back
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => setPanel(panel === 'override' ? null : 'override')}
          className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40"
        >
          <Gavel className="h-4 w-4" />
          Override
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => setPanel(panel === 'note' ? null : 'note')}
          className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40"
        >
          <StickyNote className="h-4 w-4" />
          Add note
        </button>
        </>
        )}

        <button
          type="button"
          disabled={downloading}
          onClick={onAuditTrail}
          className="ml-auto inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Download className="h-4 w-4" />
          {downloading ? 'Preparing…' : 'Audit trail'}
        </button>
      </div>

      {/* Blocked reason, always visible (not just on hover) for clarity.
          Suppressed on a read-only record — there is no publish to gate. */}
      {!readOnly && !gate.canApprove && gate.reason && (
        <p className="mt-2 text-xs text-amber-300/90">{gate.reason}</p>
      )}

      {/* Send Back panel */}
      {panel === 'sendBack' && (
        <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3">
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason (optional)…"
            rows={2}
            className="w-full rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
          />
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={closePanel} className="rounded-md px-2 py-1 text-xs text-white/60 hover:text-white/90">
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                onSendBack(reason);
                closePanel();
              }}
              className="rounded-md bg-[#f5b400] px-3 py-1 text-xs font-medium text-[#0b1f3a] hover:bg-[#f5b400]/90 disabled:opacity-40"
            >
              Send Back
            </button>
          </div>
        </div>
      )}

      {/* Override panel */}
      {panel === 'override' && (
        <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3">
          <div className="flex gap-2">
            <select
              value={overrideVerdict}
              onChange={(e) => setOverrideVerdict(e.target.value)}
              className="rounded border border-white/10 bg-[#1a2b4a] px-2 py-1 text-xs text-white"
            >
              <option value="approved">approved</option>
              <option value="conditionally_approved">conditionally_approved</option>
              <option value="not_approved">not_approved</option>
            </select>
            <textarea
              value={overrideJustification}
              onChange={(e) => setOverrideJustification(e.target.value)}
              placeholder="Justification (required)…"
              rows={2}
              className="flex-1 rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
            />
          </div>
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={closePanel} className="rounded-md px-2 py-1 text-xs text-white/60 hover:text-white/90">
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || overrideJustification.trim().length === 0}
              onClick={() => {
                onOverride(overrideVerdict, overrideJustification);
                closePanel();
              }}
              className="rounded-md bg-[#f5b400] px-3 py-1 text-xs font-medium text-[#0b1f3a] hover:bg-[#f5b400]/90 disabled:opacity-40"
            >
              Override
            </button>
          </div>
        </div>
      )}

      {/* Add note panel */}
      {panel === 'note' && (
        <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Review note…"
            rows={2}
            className="w-full rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
          />
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={closePanel} className="rounded-md px-2 py-1 text-xs text-white/60 hover:text-white/90">
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || note.trim().length === 0}
              onClick={() => {
                onAddNote(note);
                closePanel();
              }}
              className="rounded-md bg-[#f5b400] px-3 py-1 text-xs font-medium text-[#0b1f3a] hover:bg-[#f5b400]/90 disabled:opacity-40"
            >
              Add note
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
