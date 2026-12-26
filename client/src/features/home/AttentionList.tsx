import { memberName } from "../../shared/member-name";
import { routes } from '../../shared/browser/paths';
import { ArrowRight } from 'lucide-react';
import { Notification } from '../../shared/ui/Notification';
import { money } from "../../shared/money";
import type { Attention } from './attention';
import { Icon } from "../../shared/ui/Icon";

export function AttentionList({ attention: { actions, error, loading, refresh } }: { attention: Attention }) {
  if (!loading && !error && actions?.length === 0) return null;
  // A background reload keeps the current list in place instead of flashing a loading state.
  const firstRead = loading && !actions;

  return <section className="attention-card" aria-labelledby="attention-heading" aria-busy={loading}>
    <h2 className="sr-only" id="attention-heading">Needs your attention</h2>
    {firstRead && <div className="attention-skeleton" role="status" aria-label="Checking your actions">
      {[0, 1].map(row => <div key={row}><span /><span><span /><span /></span></div>)}
    </div>}
    {error && !loading && <Notification>Could not load your actions. {error} Use Refresh actions to try again.</Notification>}
    {actions && actions.length > 0 && <ul className="attention-list">
      {actions.map(action => {
        const repayment = action.kind === 'review-repayment';
        const draft = action.kind === 'review-draft';
        const label = draft ? 'Review draft' : repayment ? 'Review incoming transfer'
          : action.mode === 'items' ? action.kind === 'missing-share' ? 'Claim your items' : 'Confirm your items'
          : action.kind === 'missing-share' ? 'Enter your share' : 'Confirm your share';
        const href = draft ? routes.newBill(action.groupId, action.draftId)
          : repayment ? routes.groupBills(action.groupId, action.repaymentId)
          : routes.bill(action.billId);
        const detail = repayment ? `From ${memberName({ displayName: action.senderName, username: action.senderUsername })}` : action.title;
        const key = draft ? `draft:${action.draftId}` : repayment ? `repayment:${action.repaymentId}` : `share:${action.billId}`;
        const type = draft ? 'draft' : repayment ? 'repayment' : 'share';
        return <li key={key}>
          <a href={href}>
            <span className={`attention-type-icon ${type}`}><Icon name={draft ? 'receipt' : repayment ? 'arrows' : 'basket'} /></span>
            <div className="attention-action-text"><strong>{label}</strong><span>{detail}</span><span>{action.groupName}</span></div>
            {action.amountCents !== null && <span className="attention-action-amount">{money(action.amountCents)} <small>CAD</small></span>}
            <ArrowRight className="attention-arrow" size={20} aria-hidden="true" />
          </a>
        </li>;
      })}
    </ul>}
    <button type="button" className="text-action" disabled={loading} onClick={refresh}>Refresh actions</button>
  </section>;
}
