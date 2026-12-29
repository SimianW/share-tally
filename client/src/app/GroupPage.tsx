import { memberName } from '../shared/member-name';
import { routes } from '../shared/browser/paths';
import { Fragment, useId, useState, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { AnimatedMoney } from '../shared/ui/AnimatedMoney';
import { GroupBalances } from '../features/ledger/GroupBalances';
import { money } from "../shared/money";
import { type ListedBill } from "@share-tally/domain/contracts/bills";
import { type BillApi } from "../features/bills/api";
import { type RepaymentPrefill } from "@share-tally/domain/contracts/repayments";
import { groupView, type DashboardRow, type GroupPageData, type GroupView, type OpenBill } from '../features/ledger/group-view';
import { RecordRepayment } from "../features/repayments/RecordRepayment";
import { Repayments } from "../features/repayments/Repayments";
import { Avatar } from "../shared/ui/Avatar";
import { Button } from "../shared/ui/Button";
import { Icon } from "../shared/ui/Icon";

// `group` is undefined until the group page loads.
export function GroupPageHeading({ group, title, openMembers }: {
  group: GroupPageData['group'] | undefined;
  title: ReactNode;
  openMembers: () => void;
}) {
  return <header className="group-page-heading">
    <div className="group-page-title">{title}
      {group && <p className="group-member-count">
        <span className="group-member-faces" aria-hidden="true">
          {group.members.slice(0, 5).map(member => <Avatar key={member.id} name={member.displayName} username={member.username} imageUrl={member.imageUrl} fallbackImageUrl={member.fallbackImageUrl} small />)}
          {group.memberCount > 5 && <span className="group-member-more">+{group.memberCount - 5}</span>}
        </span>
        {group.memberCount} {group.memberCount === 1 ? 'member' : 'members'}
      </p>}
    </div>
    {group && <div className="group-actions">
      <Button variant="secondary" onClick={openMembers}><Icon name="people" /> Members &amp; invites</Button>
      <Button onClick={() => { window.location.hash = routes.newBill(group.id); }}><Icon name="plus" /> New bill</Button>
    </div>}
  </header>;
}

export function GroupPage({ data, drafts, api, refresh, selectedRepaymentId }: {
  data: GroupPageData;
  drafts: ReactNode;
  api: BillApi;
  refresh: () => void;
  selectedRepaymentId?: string;
}) {
  const view = groupView(data);
  const [prefill, setPrefill] = useState<RepaymentPrefill | null>(null);
  const review = (id: string) => { window.location.hash = routes.groupBills(data.group.id, encodeURIComponent(id)); };
  const tone = view.netCents > 0 ? 'owed' : view.netCents < 0 ? 'owe' : 'settled';
  return <>
    <section className="group-card group-dashboard" aria-label="Where you stand">
      <h2 className={`group-net group-tone-${tone}`}>
        <span>{view.netCents > 0 ? "You're owed" : view.netCents < 0 ? 'You owe' : "You're settled up"}{view.netCents === 0 && <span aria-hidden="true"> ✓</span>}</span>
        {view.netCents !== 0 && <> <strong><AnimatedMoney cents={view.netCents} /></strong></>}
      </h2>
      {view.rows.length > 0 && <ul className="group-dashboard-rows">
        {view.rows.map(row => <DashboardPerson key={row.member.id} row={row} record={setPrefill} review={review} />)}
      </ul>}
      {view.uncountedBills > 0 && <p className="group-open-note"><Icon name="clock" size={14} />{view.uncountedBills} open {view.uncountedBills === 1 ? "bill isn't" : "bills aren't"} counted yet.</p>}
    </section>

    <section aria-label="Open bills">
      <h2 className="group-section-heading">Open bills <span className="count">{view.open.length}</span></h2>
      <div className="group-card group-bill-list">
        {view.open.length ? view.open.map(entry => <GroupBill key={entry.bill.id} bill={entry.bill} view={view} entry={entry} />)
          : <p className="group-empty"><Icon name="check" size={16} />No open bills. Everything here is settled into history.</p>}
      </div>
    </section>

    <div className="group-drafts">{drafts}</div>

    {view.history.length > 0 && <History view={view} />}

    <section className="group-card group-audit" aria-label="Group balances and repayments">
      <h2>Group balances &amp; repayments</h2>
      <GroupBalances data={data} view={view} />
      <Repayments key={`${data.group.id}:${selectedRepaymentId ?? ''}`} selectedId={selectedRepaymentId} group={data.group} records={view.repayments} ledger={data.ledger} api={api} refresh={refresh} />
    </section>
    {prefill && <RecordRepayment group={data.group} api={api} initial={prefill} close={() => setPrefill(null)} saved={() => { setPrefill(null); refresh(); }} />}
  </>;
}

function DashboardPerson({ row, record, review }: {
  row: DashboardRow;
  record: (initial: RepaymentPrefill) => void;
  review: (id: string) => void;
}) {
  const { member, suggestion, incoming, outgoing } = row;
  return <li>
    <Avatar name={member.displayName} username={member.username} imageUrl={member.imageUrl} fallbackImageUrl={member.fallbackImageUrl} small />
    <div className="group-dashboard-person">
      {incoming.map(pending => <div className="group-transfer-line" key={pending.id}>
        <span><b>{memberName(member)}</b> says they sent {money(pending.amountCents)}
          {incoming.length > 1 && <small>Recorded {new Date(pending.createdAt).toLocaleString()}</small>}
        </span>
        <strong className="group-tone-pending">{money(pending.amountCents)}</strong>
        <Button className="small" onClick={() => review(pending.id)}>Review</Button>
      </div>)}
      {suggestion && (incoming.length && suggestion.direction === 'receive'
        ? <p className="group-transfer-note">Suggested: {memberName(member)} pays you {money(suggestion.amountCents)}</p>
        : <div className="group-transfer-line">
          <span>{suggestion.direction === 'pay' ? <>You pay <b>{memberName(member)}</b></> : <><b>{memberName(member)}</b> pays you</>}
            <small>Suggested transfer</small>
          </span>
          <strong className={`group-tone-${suggestion.direction === 'pay' ? 'owe' : 'owed'}`}>{money(suggestion.amountCents)}</strong>
          {suggestion.direction === 'pay' && !outgoing.length && <Button className="small" variant="secondary" onClick={() => record({ recipientId: member.id, amountCents: suggestion.amountCents })}>I sent this</Button>}
        </div>)}
      {outgoing.map(pending => <p className="group-transfer-note" key={pending.id}>
        You recorded {money(pending.amountCents)} · waiting for {memberName(member)} to confirm
        {outgoing.length > 1 && <small>Recorded {new Date(pending.createdAt).toLocaleString()}</small>}
      </p>)}
    </div>
  </li>;
}

// Canceled bills are retained but hidden until a member reveals them (#201). The
// filter applies before the latest-five preview, and the state lives with this
// group page: live refreshes keep it, while a reload or another group starts hidden.
function History({ view }: { view: GroupView }) {
  const [showCanceled, setShowCanceled] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  const canceled = view.history.filter(bill => bill.canceledAt).length;
  const bills = showCanceled ? view.history : view.history.filter(bill => !bill.canceledAt);
  return <section aria-label="History">
    <div className="group-history-heading">
      <h2 className="group-section-heading">History <span className="count">{bills.length}</span></h2>
      {canceled > 0 && <Button className="small" variant="secondary" expanded={showCanceled} controls={listId}
        onClick={() => { setShowCanceled(shown => !shown); setShowAll(false); }}>
        {showCanceled ? <><EyeOff aria-hidden="true" /> Hide canceled</> : <><Eye aria-hidden="true" /> Show canceled · {canceled}</>}
      </Button>}
    </div>
    <div className="group-history-list" id={listId}>
      {bills.length ? (showAll ? bills : bills.slice(0, 5)).map(bill => <GroupBill key={bill.id} bill={bill} view={view} />)
        : <p className="group-empty">No completed bills yet.</p>}
    </div>
    {!showAll && bills.length > 5 && <Button className="small group-show-history" variant="secondary" onClick={() => setShowAll(true)}>Show all {bills.length}</Button>}
  </section>;
}

function GroupBill({ bill, view, entry }: { bill: ListedBill; view: GroupView; entry?: OpenBill }) {
  const initiator = view.name(bill.initiatorId);
  return <a href={routes.bill(bill.id)} className={`group-bill${entry?.todo ? ' group-bill-todo' : ''}${bill.canceledAt ? ' group-bill-canceled' : ''}`}>
    <span className="group-bill-icon" aria-hidden="true"><Icon name="basket" /></span>
    <span className="group-bill-text">
      <strong>{bill.title}</strong>
      <small>{bill.purchaseDate} · paid by {initiator === 'You' ? 'you' : initiator} · {bill.confirmedCount}/{bill.participants.length} confirmed</small>
    </span>
    <span className="group-bill-end">
      <b>{money(bill.totalCents)}</b>
      {!entry ? <small>{bill.canceledAt ? 'Canceled' : 'Complete'}</small>
        : entry.todo ? <span className="group-badge group-badge-todo">{entry.todo}</span>
        : entry.waitingFor.length ? <Waiting people={entry.waitingFor} />
        : <span className="group-badge group-badge-waiting">Waiting for completion</span>}
    </span>
  </a>;
}

// Faces first, then every name in bold, so a glance shows who still has to act.
function Waiting({ people }: { people: OpenBill['waitingFor'] }) {
  return <span className="group-waiting">
    <span className="group-waiting-faces" aria-hidden="true">
      {people.slice(0, 4).map(person => <Avatar key={person.userId} name={person.displayName} username={person.username}
        imageUrl={person.imageUrl} fallbackImageUrl={person.fallbackImageUrl} small />)}
    </span>
    <span className="group-waiting-names">Waiting for {people.map((person, index) => <Fragment key={person.userId}>
      {index === 0 ? '' : index === people.length - 1 ? ' and ' : ', '}<b>{person.name}</b>
    </Fragment>)}</span>
  </span>;
}
