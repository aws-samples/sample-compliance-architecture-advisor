import { useState } from 'react';
import type {
  DispositionAction,
  FindingEdit,
  ReviewFinding,
} from '../../../../shared/src/types/review';
import {
  ACTION_SPECS,
  UNFLAG_SPEC,
  type ActionKey,
  actionRequiresJustification,
  applyTargets,
  buildDispositionBody,
  canSubmitAction,
  dispositionLabel,
} from '@/lib/review-actions';
import { Badge } from '@/components/ui/badge';
import {
  CheckCircle,
  ShieldAlert,
  Ban,
  Layers,
  XCircle,
  Flag,
  FlagOff,
  Pencil,
} from 'lucide-react';

interface FindingActionControlsProps {
  finding: ReviewFinding;
  /** findingIds linked to this one across other frameworks (Req 5.8). */
  linkedIds: string[];
  /** Labels of the frameworks the linked findings belong to, for the prompt. */
  linkedFrameworks: string[];
  /**
   * Fire an action against a single finding. Called once for the finding, and
   * again per linked finding when the reviewer confirms the multi-framework
   * prompt.
   */
  onAction: (findingId: string, body: DispositionAction) => void;
  disabled?: boolean;
}

/** The primary action buttons, in the design's order. */
const PRIMARY_ACTIONS: Array<Exclude<ActionKey, 'flag' | 'unflag' | 'edit'>> = [
  'accept',
  'risk_accepted',
  'not_applicable',
  'compensating_control',
  'dismiss',
];

const ACTION_ICON: Record<string, typeof CheckCircle> = {
  accept: CheckCircle,
  risk_accepted: ShieldAlert,
  not_applicable: Ban,
  compensating_control: Layers,
  dismiss: XCircle,
  flag: Flag,
  edit: Pencil,
};

export function FindingActionControls({
  finding,
  linkedIds,
  linkedFrameworks,
  onAction,
  disabled = false,
}: FindingActionControlsProps) {
  // Which action's form (justification / risk fields / edit) is open. Only
  // form-requiring actions land here — never flag/unflag (those fire inline).
  type FormAction = Exclude<ActionKey, 'flag' | 'unflag'>;
  const [pending, setPending] = useState<FormAction | null>(null);
  const [justification, setJustification] = useState('');
  const [authorityRef, setAuthorityRef] = useState('');
  const [expiry, setExpiry] = useState('');
  const [edit, setEdit] = useState<FindingEdit>({});
  // A built body awaiting the multi-framework "apply to linked?" decision.
  const [linkPrompt, setLinkPrompt] = useState<DispositionAction | null>(null);

  const isFlagged = finding.disposition?.followUp === true;

  const reset = () => {
    setPending(null);
    setJustification('');
    setAuthorityRef('');
    setExpiry('');
    setEdit({});
  };

  // Dispatch a built body: either prompt for linked findings first, or fire now.
  const dispatch = (body: DispositionAction) => {
    if (linkedIds.length > 0) {
      setLinkPrompt(body);
    } else {
      onAction(finding.findingId, body);
    }
    reset();
  };

  // Only ever called for form-requiring actions and edit (never flag/unflag).
  const handleImmediate = (key: FormAction) => {
    if (actionRequiresJustification(key) || key === 'edit') {
      // Needs a form — open it instead of firing immediately.
      setPending(key);
      return;
    }
    dispatch(buildDispositionBody(key));
  };

  const handleSubmitForm = () => {
    if (!pending) return;
    const body = buildDispositionBody(pending, {
      justification,
      authorityRef,
      expiry,
      edit,
    });
    dispatch(body);
  };

  const confirmLinked = () => {
    if (!linkPrompt) return;
    for (const id of applyTargets(finding.findingId, linkedIds)) {
      onAction(id, linkPrompt);
    }
    setLinkPrompt(null);
  };

  const applyToThisOnly = () => {
    if (!linkPrompt) return;
    onAction(finding.findingId, linkPrompt);
    setLinkPrompt(null);
  };

  return (
    <div className="mt-3 border-t border-white/10 pt-3">
      {/* Current disposition state */}
      <div className="mb-2 flex items-center gap-2 text-xs">
        <span className="text-white/50">Disposition:</span>
        {finding.disposition ? (
          <span className="font-medium text-white/80">
            {dispositionLabel(finding.disposition.state)}
          </span>
        ) : (
          <span className="italic text-white/40">not yet reviewed</span>
        )}
        {isFlagged && (
          <Badge variant="partial" className="gap-1">
            <Flag className="h-3 w-3" />
            Flagged for follow-up
          </Badge>
        )}
      </div>

      {/* Read-only disposition justification for non-`open` dispositions, so
          "what the selection and its reason were" is visible without opening
          the audit-trail download. The reviewer's stored justification is the
          record of why the finding was excluded from the verdict. */}
      {finding.disposition &&
        finding.disposition.state !== 'open' &&
        finding.disposition.justification && (
          <div className="mb-2 rounded border border-white/10 bg-black/20 p-2">
            <p className="text-[11px] font-medium uppercase tracking-wide text-white/40">
              Justification
            </p>
            <p className="mt-0.5 whitespace-pre-wrap text-xs leading-relaxed text-white/75">
              {finding.disposition.justification}
            </p>
            {finding.disposition.authorityRef && (
              <p className="mt-1 text-[11px] text-white/50">
                Authority: {finding.disposition.authorityRef}
              </p>
            )}
            {finding.disposition.expiry && (
              <p className="mt-0.5 text-[11px] text-white/50">
                Expires: {finding.disposition.expiry}
              </p>
            )}
          </div>
        )}

      {/* Primary action buttons */}
      <div className="flex flex-wrap gap-1.5">
        {PRIMARY_ACTIONS.map((key) => {
          const spec = ACTION_SPECS[key];
          const Icon = ACTION_ICON[key];
          return (
            <button
              key={key}
              type="button"
              disabled={disabled}
              title={spec.tooltip}
              onClick={() => handleImmediate(key)}
              className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-1 text-xs font-medium text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40"
            >
              <Icon className="h-3.5 w-3.5" />
              {spec.label}
            </button>
          );
        })}

        {/* Edit */}
        <button
          type="button"
          disabled={disabled}
          title={ACTION_SPECS.edit.tooltip}
          onClick={() => handleImmediate('edit')}
          className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-1 text-xs font-medium text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40"
        >
          <Pencil className="h-3.5 w-3.5" />
          {ACTION_SPECS.edit.label}
        </button>

        {/* Flag / Resolve flag */}
        {isFlagged ? (
          <button
            type="button"
            disabled={disabled}
            title={UNFLAG_SPEC.tooltip}
            onClick={() => dispatch(buildDispositionBody('unflag'))}
            className="inline-flex items-center gap-1 rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-1 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-400/20 disabled:opacity-40"
          >
            <FlagOff className="h-3.5 w-3.5" />
            {UNFLAG_SPEC.label}
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            title={ACTION_SPECS.flag.tooltip}
            onClick={() => dispatch(buildDispositionBody('flag'))}
            className="inline-flex items-center gap-1 rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-1 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-400/20 disabled:opacity-40"
          >
            <Flag className="h-3.5 w-3.5" />
            {ACTION_SPECS.flag.label}
          </button>
        )}
      </div>

      {/* Justification / risk / edit form for the pending action */}
      {pending && (
        <div className="mt-3 rounded-lg border border-white/10 bg-black/20 p-3">
          <p className="mb-2 text-xs font-medium text-white/70">
            {ACTION_SPECS[pending].label}
            {actionRequiresJustification(pending) && (
              <span className="ml-1 text-red-400">*</span>
            )}
          </p>

          {pending === 'edit' && (
            <div className="mb-2 grid gap-2">
              <input
                type="text"
                placeholder="Finding wording"
                defaultValue={finding.finding}
                onChange={(e) => setEdit((p) => ({ ...p, finding: e.target.value }))}
                className="w-full rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
              />
              <div className="flex gap-2">
                <select
                  defaultValue={finding.severity}
                  onChange={(e) =>
                    setEdit((p) => ({
                      ...p,
                      severity: e.target.value as FindingEdit['severity'],
                    }))
                  }
                  className="rounded border border-white/10 bg-[#1a2b4a] px-2 py-1 text-xs text-white"
                >
                  <option value="critical">critical</option>
                  <option value="high">high</option>
                  <option value="medium">medium</option>
                  <option value="low">low</option>
                </select>
                <input
                  type="text"
                  placeholder="Framework"
                  defaultValue={finding.framework}
                  onChange={(e) =>
                    setEdit((p) => ({ ...p, framework: e.target.value }))
                  }
                  className="flex-1 rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
                />
              </div>
              <input
                type="text"
                placeholder="Policy citation"
                defaultValue={finding.policyCitation}
                onChange={(e) =>
                  setEdit((p) => ({ ...p, policyCitation: e.target.value }))
                }
                className="w-full rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
              />
              <label className="flex items-center gap-2 text-xs text-white/70">
                <input
                  type="checkbox"
                  defaultChecked={finding.isMitigatable !== false}
                  onChange={(e) =>
                    setEdit((p) => ({ ...p, isMitigatable: e.target.checked }))
                  }
                />
                Mitigatable
              </label>
            </div>
          )}

          {/* Justification is required for all disposition actions except accept/flag/edit */}
          {(actionRequiresJustification(pending) || pending === 'edit') && (
            <textarea
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
              placeholder={
                pending === 'compensating_control'
                  ? 'Describe the compensating control…'
                  : 'Justification…'
              }
              rows={2}
              className="w-full rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
            />
          )}

          {pending === 'risk_accepted' && (
            <div className="mt-2 flex gap-2">
              <input
                type="text"
                value={authorityRef}
                onChange={(e) => setAuthorityRef(e.target.value)}
                placeholder="Authority reference (required)"
                required
                className="flex-1 rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white placeholder:text-white/40"
              />
              <input
                type="date"
                value={expiry}
                onChange={(e) => setExpiry(e.target.value)}
                title="Expiry (required)"
                required
                className="rounded border border-white/10 bg-white/5 px-2 py-1 text-xs text-white"
              />
            </div>
          )}

          <div className="mt-2 flex justify-end gap-2">
            <button
              type="button"
              onClick={reset}
              className="rounded-md px-2 py-1 text-xs text-white/60 hover:text-white/90"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={
                disabled ||
                !canSubmitAction(pending, justification, {
                  authorityRef,
                  expiry,
                })
              }
              onClick={handleSubmitForm}
              className="rounded-md bg-[#f5b400] px-3 py-1 text-xs font-medium text-[#0b1f3a] transition-colors hover:bg-[#f5b400]/90 disabled:opacity-40"
            >
              Apply
            </button>
          </div>
        </div>
      )}

      {/* Multi-framework / overlap prompt (Req 5.8) */}
      {linkPrompt && (
        <div className="mt-3 rounded-lg border border-sky-400/30 bg-sky-400/10 p-3">
          <p className="flex items-center gap-1.5 text-xs font-medium text-sky-200">
            <Layers className="h-3.5 w-3.5" />
            This finding also appears under {linkedFrameworks.join(', ')} — apply
            this decision there too?
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <button
              type="button"
              onClick={applyToThisOnly}
              className="rounded-md px-2 py-1 text-xs text-white/70 hover:text-white/90"
            >
              This framework only
            </button>
            <button
              type="button"
              onClick={confirmLinked}
              className="rounded-md bg-sky-400 px-3 py-1 text-xs font-medium text-[#0b1f3a] transition-colors hover:bg-sky-300"
            >
              Apply to all {linkedIds.length + 1}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
