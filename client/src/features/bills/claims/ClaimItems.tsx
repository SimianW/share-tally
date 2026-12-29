import { memberName } from '../../../shared/member-name';
import { type Bill } from "@share-tally/domain/contracts/bills";
import type { BillItem } from "@share-tally/domain/contracts/receipts";
import { fraction, type Fraction } from '@share-tally/domain/fractions';
import { ArrowRight, Check, CircleAlert, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { claimable, cost, one, parse, shortText, subtract, text } from "../../../shared/fractions";
import { money } from "../../../shared/money";
import { Avatar } from "../../../shared/ui/Avatar";
import { Button } from "../../../shared/ui/Button";
import Dialog from "../../../shared/ui/Dialog";
import { Icon } from "../../../shared/ui/Icon";
import { amountChoices } from "../../../shared/ui/portions/amount-portion";
import { PortionChoices } from "../../../shared/ui/portions/PortionPicker";
import { ReceiptLinePhoto } from "../../receipts/photos/ReceiptLinePhoto";
import { ReceiptPhoto } from "../../receipts/photos/ReceiptPhoto";
import { ReceiptItemRow } from "../../receipts/review/ReceiptItemRow";
import type { itemPicks } from './claim-availability';
import { useClaimChanges } from "./claim-changes";
import { signed } from "./claim-fractions";
import { needsReview, type Blocker, type ClaimReview, type ItemAttention, type RemovedItem } from "./claim-review";
import { ClaimDetail } from "./ClaimDetail";
import { ClaimPortion, ItemPortionBar } from "./ClaimPortion";

// Long enough to see the chosen portion fill the bar before the sheet moves on.
const ADVANCE_DELAY_MS = 600;

const plural = (count: number, singular: string, many: string) => `${count} ${count === 1 ? singular : many}`;

const itemChoices = (count: number) => amountChoices(count, "All of it");

const desktopQuery = window.matchMedia("(min-width: 1100px)");
const subscribeDesktop = (notify: () => void) => {
  desktopQuery.addEventListener("change", notify);
  return () => desktopQuery.removeEventListener("change", notify);
};

export function ClaimItems({ bill, picks, review, change, acknowledge, dismissRemoved, busy, reviewing, confirmAction, error }: {
  bill: Bill; picks: ReturnType<typeof itemPicks>; review: ClaimReview;
  change: (id: string, fraction: string) => void;
  /** Marks an item seen at its current version, price and name. */
  acknowledge: (item: BillItem) => void;
  dismissRemoved: (id: string) => void;
  busy: boolean; reviewing: boolean; confirmAction: ReactNode; error: string;
}) {
  const desktop = useSyncExternalStore(subscribeDesktop, () => desktopQuery.matches);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [popoverId, setPopoverId] = useState<string | null>(null);
  const table = useRef<HTMLTableElement>(null);
  const items = bill.items ?? [];
  const choices = itemChoices(bill.participants.length);
  const own = bill.participants.find((p) => p.isCurrentUser);
  const changes = useClaimChanges(items, own?.userId);
  // Attention only applies to a participant who can still confirm.
  const attention = reviewing ? review.attention : {};
  const blockers = reviewing ? review.blockers : [];
  const initiatorName = own?.userId === bill.initiatorId ? "You" : memberName(bill.participants.find((p) => p.userId === bill.initiatorId));
  const [chosenFilter, setFilter] = useState<"unclaimed" | "mine" | "all" | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  // The list the sheet was opened from, so Previous and Next follow what was on screen.
  const [order, setOrder] = useState<string[]>([]);
  const advance = useRef<number | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  // Previous and Next keep focus on themselves, so the new item is announced instead.
  const [announcement, setAnnouncement] = useState("");
  const [summary, setSummary] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [customChoices, setCustomChoices] = useState<Record<string, string>>({});
  const [selectedCustom, setSelectedCustom] = useState<Record<string, boolean>>({});
  // What the open sheet needed when it opened, so its notices can say what was resolved.
  const [opened, setOpened] = useState<{ id: string; isNew: boolean; attention: boolean } | null>(null);
  const [reviewedHere, setReviewedHere] = useState<string | null>(null);
  const active = items.find((i) => i.id === activeId);
  const region = active?.receiptRegion;
  const page = bill.photo && !bill.photo.expired ? bill.photo.pages?.find((entry) => entry.pageNumber === region?.pageNumber) : undefined;
  const unclaimed = items.filter(item => picks[item.id].free.n > 0n);
  const myItems = items.filter(item => picks[item.id].selected || picks[item.id].removing);
  const startWithAvailable = !desktop && reviewing && !own?.confirmedAt && !myItems.length &&
    !blockers.length && unclaimed.length > 0 && unclaimed.length < items.length;
  const filter = chosenFilter ?? (startWithAvailable ? "unclaimed" : "all");
  const displayed = filter === "unclaimed" ? unclaimed : filter === "mine" ? myItems : items;
  const sequence = order.filter((id) => items.some((item) => item.id === id));
  const position = active ? sequence.indexOf(active.id) : -1;
  // Located in the opening list, so a pending advance still finds the next item if this one was removed.
  const index = activeId ? order.indexOf(activeId) : -1;
  const before = index < 0 ? [] : order.slice(0, index).reverse();
  const after = index < 0 ? [] : order.slice(index + 1);
  const itemFor = (id: string) => items.find((item) => item.id === id);
  const previousId = before.find(itemFor) ?? null;
  const nextId = after.find(itemFor) ?? null;
  // Auto-advance passes over items others already hold in full; Previous and Next still visit every item.
  const nextOpenId = after.find((id) => {
    const item = itemFor(id);
    return item && picks[id].room.n > 0n;
  }) ?? null;
  // A pending advance reads these when it fires, so a bill refresh during the pause is respected.
  // Updated during commit, so a timer that fires between a render and its effects still sees that render.
  // The item and its attention let a pending advance notice that the item changed or ran out meanwhile.
  const latest = useRef({ activeId, nextOpenId, reviewing, items, attention, blockers });
  useLayoutEffect(() => { latest.current = { activeId, nextOpenId, reviewing, items, attention, blockers }; });
  useEffect(() => () => window.clearTimeout(advance.current), []);
  // Moving to another item replaces the sheet content; if focus was in it, the heading takes over.
  useEffect(() => {
    const container = heading.current?.closest(desktop ? ".claim-detail" : "dialog");
    if (activeId && container && (desktop ? document.activeElement === document.body : !container.contains(document.activeElement)))
      heading.current?.focus({ preventScroll: true });
  }, [activeId, desktop]);
  // Shows an item's sheet, or closes it with null, cancelling any pending advance. Seeing an item
  // acknowledges it if it is new or changed without a pick on it; a changed pick needs its own confirmation.
  // A pending advance passes the latest bill; handlers use the one on screen.
  function showItem(id: string | null, { items: current, attention: now, blockers: pending } = { items, attention, blockers }) {
    window.clearTimeout(advance.current);
    setActiveId(id);
    setAnnouncement(desktop && id ? `${current.find((entry) => entry.id === id)?.name ?? "Item"}` : "");
    heading.current?.closest(".claim-detail")?.scrollTo({ top: 0 });
    setReviewedHere(null);
    setCustomOpen(false);
    setPopoverId(null);
    const item = id ? current.find((entry) => entry.id === id) : undefined;
    const state = id ? now[id] : undefined;
    setOpened(id ? { id, isNew: !!state?.isNew, attention: pending.length > 0 } : null);
    if (item && state && (state.isNew || state.updated)) acknowledge(item);
  }
  function focusRow(id: string, scroll = false) {
    const button = table.current?.querySelector<HTMLButtonElement>(`[data-item="${CSS.escape(id)}"] .claim-table-open`);
    button?.focus({ preventScroll: true });
    if (scroll) button?.scrollIntoView({ block: "nearest" });
  }
  function closeItem() {
    showItem(null);
    if (desktop && activeId && displayed.length) {
      focusRow(displayed.some(item => item.id === activeId) ? activeId : displayed[0].id);
    }
  }
  function open(item: BillItem) {
    setOrder(displayed.map((entry) => entry.id));
    showItem(item.id);
    if (desktop) {
      setFocusedId(item.id);
      focusRow(item.id);
      setAnnouncement(`${item.name}, item ${displayed.indexOf(item) + 1} of ${displayed.length}`);
    }
  }
  // At either end of the list there is nowhere to go, but the press still cancels a pending advance.
  function navigateToItem(id: string | null, now?: Parameters<typeof showItem>[1]) {
    window.clearTimeout(advance.current);
    if (!id) return;
    if (desktop) setFocusedId(id);
    showItem(id, now);
    const item = itemFor(id);
    if (item) setAnnouncement(`${item.name}, item ${sequence.indexOf(id) + 1} of ${sequence.length}`);
    heading.current?.closest("dialog")?.scrollTo({ top: 0 });
  }
  // Moves on to the next item with room after a short pause; after the last one the list and its Confirm button return.
  function advanceFrom(item: BillItem) {
    window.clearTimeout(advance.current);
    if (desktop) return;
    advance.current = window.setTimeout(() => {
      const { activeId: current, nextOpenId: next, reviewing: editable, items: now, attention: state, blockers: pending } = latest.current;
      // A bill that completed or was canceled during the pause stays on the item just picked,
      // and so does an item whose price or name changed or that ran out meanwhile.
      if (current !== item.id || !editable || desktopQuery.matches) return;
      const live = now.find((entry) => entry.id === item.id);
      if (live && (live.version !== item.version || state[item.id]?.over)) return;
      if (next) navigateToItem(next, { items: now, attention: state, blockers: pending }); else showItem(null);
    }, ADVANCE_DELAY_MS);
  }
  // Picking a portion, or removing one, also counts as having seen the item's current price.
  function choose(item: BillItem, value: string, custom = false) {
    change(item.id, value);
    acknowledge(item);
    if (attention[item.id]?.changed) setReviewedHere(item.id);
    if (custom) setCustomChoices((previous) => ({ ...previous, [item.id]: value }));
    setSelectedCustom((previous) => ({ ...previous, [item.id]: custom }));
    setCustomOpen(false);
    setPopoverId(null);
    window.clearTimeout(advance.current);
    if (value) advanceFrom(item);
  }
  function seenNewPrice(item: BillItem) {
    acknowledge(item);
    setReviewedHere(item.id);
    advanceFrom(item);
  }
  // Opens what a chip or Next to review points at. A removed item has no sheet, so its row takes focus instead.
  function goTo(blocker: Blocker | undefined) {
    if (!blocker) return;
    if (blocker.kind === "removed") {
      showItem(null);
      requestAnimationFrame(() => {
        const row = document.querySelector<HTMLElement>(`[data-removed="${CSS.escape(blocker.itemId)}"]`);
        row?.scrollIntoView({ block: "center" });
        row?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
      });
      return;
    }
    const inView = activeId ? sequence.includes(blocker.itemId) : displayed.some((item) => item.id === blocker.itemId);
    if (!inView) {
      setFilter("all");
      setOrder(items.map((item) => item.id));
    } else if (!activeId) setOrder(displayed.map((item) => item.id));
    const item = itemFor(blocker.itemId);
    showItem(blocker.itemId);
    if (desktop) {
      setFocusedId(blocker.itemId);
      requestAnimationFrame(() => {
        const panel = heading.current?.closest(".claim-detail");
        if (panel && !panel.contains(document.activeElement)) heading.current?.focus();
      });
    }
    if (activeId && item) {
      setAnnouncement(item.name);
      heading.current?.closest("dialog")?.scrollTo({ top: 0 });
    }
  }
  // The next thing needing attention after this item in list order, wrapping around.
  function nextToReview() {
    const position = (blocker: Blocker) => blocker.kind === "item" ? items.findIndex((item) => item.id === blocker.itemId)
      : (review.removed.find((entry) => entry.itemId === blocker.itemId)?.index ?? items.length) - 0.5;
    const others = blockers.filter((blocker) => !(blocker.kind === "item" && blocker.itemId === activeId));
    const here = items.findIndex((item) => item.id === activeId);
    goTo(others.find((blocker) => position(blocker) > here) ?? others[0]);
  }
  useEffect(() => {
    if (!activeId || desktop) return;
    function arrows(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const target = event.target instanceof Element ? event.target : null;
      // Only this sheet, not a photo viewer opened over it, and never while editing text.
      if (!target || target.closest("dialog") !== heading.current?.closest("dialog") || target.closest("input, textarea, select, [contenteditable]")) return;
      const id = event.key === "ArrowLeft" ? previousId : nextId;
      if (id) event.preventDefault();
      navigateToItem(id);
    }
    // Any other tap, click or key press in the sheet, header included, means the user is not done with this item.
    // Click catches activations that send nothing else, as some assistive technology does. A portion pick still
    // schedules its advance, because its React click handler runs after this capture listener.
    const dialog = heading.current?.closest("dialog");
    const stay = () => window.clearTimeout(advance.current);
    dialog?.addEventListener("pointerdown", stay, true);
    dialog?.addEventListener("keydown", stay, true);
    dialog?.addEventListener("click", stay, true);
    document.addEventListener("keydown", arrows);
    return () => {
      dialog?.removeEventListener("pointerdown", stay, true);
      dialog?.removeEventListener("keydown", stay, true);
      dialog?.removeEventListener("click", stay, true);
      document.removeEventListener("keydown", arrows);
    };
  });
  // Desktop shortcuts stay local to the claim workspace, away from dialogs and text entry.
  useEffect(() => {
    if (!desktop) return;
    function keys(event: KeyboardEvent) {
      const target = event.target instanceof Element ? event.target : null;
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
        (event.shiftKey && !["J", "K"].includes(event.key)) || !target?.closest(".claim-workspace") || target.closest("dialog, [popover], input, textarea, select, [contenteditable]")) return;
      const focused = displayed.find((item) => item.id === focusedId);
      const move = ["ArrowDown", "j", "J", "ArrowUp", "k", "K"].includes(event.key);
      if (move && displayed.length) {
        event.preventDefault();
        const delta = event.key === "ArrowDown" || event.key.toLowerCase() === "j" ? 1 : -1;
        const next = displayed[Math.max(0, Math.min(displayed.length - 1, focused ? displayed.indexOf(focused) + delta : 0))];
        setFocusedId(next.id);
        focusRow(next.id, true);
      } else if (event.key === "Escape" && active) {
        event.preventDefault();
        closeItem();
      } else if (active && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        event.preventDefault();
        navigateToItem(event.key === "ArrowLeft" ? previousId : nextId);
      } else if (focused && event.key === "Enter" && target.classList.contains("claim-table-open")) {
        event.preventDefault();
        open(focused);
      } else if (/^[1-7]$/.test(event.key) && reviewing) {
        event.preventDefault();
        const picker = target.closest(".claim-detail") ?? (focused && table.current?.querySelector(`[data-item="${CSS.escape(focused.id)}"]`));
        picker?.querySelector<HTMLButtonElement>(`.claim-portion-choices button:nth-child(${event.key})`)?.click();
      }
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  });
  function portionChoices(item: BillItem, inline = false) {
    const picked = picks[item.id].selected;
    const preset = choices.find(choice => picked?.n === choice.fraction.n && picked.d === choice.fraction.d);
    const lastCustom = customChoices[item.id];
    const custom = picked && (!preset || (preset.key !== "even" && selectedCustom[item.id] && lastCustom === shortText(picked))) ? picked : null;
    const pressed = custom ? "custom" : preset?.key ?? null;
    const over = attention[item.id]?.over;
    const remainder = over && claimable(over.left) ? over.left : null;
    return <PortionChoices label="Your portion" totalCents={item.finalCents} choices={choices} pressed={pressed}
      custom={custom ?? parse(lastCustom ?? "")}
      customStart={custom ? shortText(custom) : lastCustom || (picked ? shortText(picked) : "")}
      customOpen={inline ? popoverId === item.id : customOpen}
      setCustomOpen={inline ? (value) => setPopoverId(value ? item.id : null) : setCustomOpen}
      inline={inline} cap={picks[item.id].room} disabled={busy}
      takeLeft={!inline && remainder ? { fraction: remainder, label: `Take the ${shortText(remainder)} left · ${money(cost(item.finalCents, remainder))}` } : null}
      onPick={(value, custom) => choose(item, shortText(value), custom)} />;
  }
  // When a pick no longer fits, the sheet offers whatever is still left in one tap, but only if
  // that remainder is itself a claimable fraction. It is never rounded to make it one.
  const activeOver = active ? attention[active.id]?.over : null;
  const kicker = reviewing ? "CLAIM AN ITEM" : "ITEM DETAILS";
  function freeLabel(item: BillItem) {
    const { free, pending } = picks[item.id];
    if (free.n === 0n) return pending || item.claims.some(claim => !claim.confirmedAt) ? "None left" : "Fully claimed";
    if (!reviewing) return free.n === free.d ? "Unclaimed" : `${shortText(free)} unclaimed`;
    return free.n === free.d ? "All available" : `${shortText(free)} left`;
  }
  function undo(item: BillItem) {
    return <button type="button" className="claim-undo" disabled={busy}
      onClick={() => change(item.id, picks[item.id].saved)}>Undo<span className="sr-only"> removal of {item.name}</span></button>;
  }
  return <>
    <div className="claim-heading">
      <h2>Items &amp; claims</h2>
      <button type="button" className="claim-summary-trigger" aria-haspopup="dialog" onClick={() => setSummary(true)}>Receipt<span className="bill-action-full"> summary</span></button>
      <div className="claim-filters" aria-label="Filter items">
        {([ ["unclaimed", `Unclaimed (${unclaimed.length})`], ["mine", `Mine (${myItems.length})`], ["all", `All (${items.length})`] ] as const).map(([key, label]) =>
          <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}
      </div>
    </div>
    <div className={`claim-workspace${desktop && active ? " has-detail" : ""}`}>
    {desktop ? <div className="claim-table-wrap"><table ref={table} className={`claim-table${reviewing ? "" : " is-readonly"}`} aria-label="Items & claims">
      <thead><tr><th>Item / original receipt text</th><th>Final cost</th>{!active && <th>Everyone's portions</th>}{reviewing && <th>Your portion</th>}<th>Your amount</th></tr></thead>
      <tbody>{(() => {
        const rows: ReactNode[] = [];
        const removedAt = (index: number) => (reviewing ? review.removed : []).filter((entry) => index < 0 ? entry.index >= items.length : entry.index === index)
          .forEach((entry) => rows.push(<tr key={`removed-${entry.itemId}`}><td colSpan={(active ? 3 : 4) + Number(reviewing)}><RemovedRow removed={entry} dismiss={() => dismissRemoved(entry.itemId)} /></td></tr>));
        items.forEach((item, index) => {
          removedAt(index);
          if (!displayed.includes(item)) return;
          const { selected, room, free, pending, removing } = picks[item.id];
          const myClaim = item.claims.find((claim) => claim.userId === own?.userId);
          const state = attention[item.id];
          rows.push(<tr key={item.id} data-item={item.id} aria-label={item.name} aria-current={activeId === item.id ? "true" : undefined}
            className={state?.over || state?.invalid ? "is-over" : state && needsReview(state) ? "is-review" : undefined}
            onFocus={() => setFocusedId(item.id)} onClick={(event) => {
              if (event.target instanceof Element && event.target.closest(".claim-table-left")) open(item);
            }}>
            <td className="claim-table-left"><button type="button" className="claim-table-open" aria-label={`View ${item.name} · ${money(item.finalCents)}`}
              aria-describedby={`claim-status-${item.id}`} aria-expanded={activeId === item.id} tabIndex={item.id === (displayed.some((entry) => entry.id === focusedId) ? focusedId : displayed[0]?.id) ? 0 : -1}>
              <Icon name="right" size={16} /><span><strong>{item.name}</strong>{!active && item.originalText && <small>{item.originalText}</small>}
                <span id={`claim-status-${item.id}`} className="receipt-row-badges">{state && <AttentionBadges attention={state} initiatorName={initiatorName} />}{state?.over && <span className="sr-only">Over by {shortText(state.over.by)}</span>}</span>
                {state?.over && <span className="claim-left is-over">Over by {shortText(state.over.by)}</span>}
              </span></button></td>
            <td className="claim-table-left claim-table-cost">{money(item.finalCents)}</td>
            {!active && <td className="claim-table-left"><span role="img" aria-label={`${item.name}: ${text(subtract(one, room))} claimed by others${selected ? `; ${text(selected)} picked by you` : ""}; ${text(free)} free`}>
              <ItemPortionBar item={item} participants={bill.participants} ownId={own?.userId} mine={selected} changes={changes} /></span>
              <span className="claim-table-legend"><span className="claim-avatars">{item.claims.map((claim) => {
                const person = bill.participants.find((p) => p.userId === claim.userId);
                return person && <span key={claim.userId} title={`${memberName(person)}: ${claim.numerator}/${claim.denominator}${claim.confirmedAt ? "" : " · reserved"}`}><Avatar name={person.displayName} username={person.username} imageUrl={person.imageUrl} fallbackImageUrl={person.fallbackImageUrl} small /></span>;
              })}</span>{freeLabel(item)}</span>
            </td>}
            {reviewing && <td className="claim-inline-options">{portionChoices(item, true)}</td>}
            <td className="claim-table-amount"><strong>{selected ? money(cost(item.finalCents, selected)) : "—"}</strong>{selected && <span className="sr-only">Your portion {text(selected)}</span>}
              {state?.over ? <small className="claim-left is-over">Over by {shortText(state.over.by)}</small>
                : removing ? <><small>Removal pending</small>{undo(item)}</>
                : pending ? <small>not submitted</small> : myClaim && !myClaim.confirmedAt ? <small>{reviewing ? "reserved · reconfirm" : "reserved"}</small> : null}
              {reviewing && selected && <button type="button" className="claim-table-remove" disabled={busy} onClick={() => choose(item, "")}>Remove<span className="sr-only"> claim for {item.name}</span></button>}
            </td>
          </tr>);
        });
        removedAt(-1);
        return rows;
      })()}</tbody>
    </table>{!displayed.length && <p className="receipt-list-empty">No items in this filter.</p>}
      <p className="claim-table-help">↑ / ↓ or J / K to focus a row · {reviewing && "1–7 to pick a portion · "}Enter for details · Esc to close</p>
    </div> : <div className="receipt-item-list claim-list">
      {(() => {
        const rows: ReactNode[] = [];
        const removedAt = (index: number) => (reviewing ? review.removed : []).filter((entry) => index < 0 ? entry.index >= items.length : entry.index === index)
          .forEach((entry) => rows.push(<RemovedRow key={`removed-${entry.itemId}`} removed={entry} dismiss={() => dismissRemoved(entry.itemId)} />));
        items.forEach((item, index) => {
          removedAt(index);
          if (!displayed.includes(item)) return;
          const myClaim = item.claims.find((c) => c.userId === own?.userId);
          const { selected, room, free, pending, removing } = picks[item.id];
          const state = attention[item.id];
          const tone = state?.over || state?.invalid ? " is-over" : state && needsReview(state) ? " is-review" : "";
          rows.push(<ReceiptItemRow key={item.id} item={item} mode="claim" selected={activeId === item.id} onOpen={() => open(item)} className={tone}
            accessibleLabel={`View ${item.name} · ${money(item.finalCents)}`}
            badges={<>
              {state && <AttentionBadges attention={state} initiatorName={initiatorName} />}
              {removing ? <span className="receipt-badge receipt-badge-warning">Removal pending</span>
                : pending ? <span className="receipt-badge">Selected</span>
                : myClaim && <span className={`receipt-badge${myClaim.confirmedAt ? "" : " receipt-badge-warning"}`}>{myClaim.confirmedAt ? "Your claim" : reviewing ? "Your reservation · reconfirm" : "Your reservation"}</span>}
              {item.claims.some((claim) => !claim.confirmedAt && claim.userId !== own?.userId) && <span className="receipt-badge receipt-badge-warning">Reserved</span>}
            </>}
            actions={removing && undo(item)}
            secondary={<span className="claim-row-details">
              <span className="claim-avatars">{item.claims.map((claim) => {
                const participant = bill.participants.find((p) => p.userId === claim.userId);
                return participant && <span key={claim.userId} className={claim.confirmedAt ? "" : "claim-reserved-avatar"} title={`${memberName(participant)}: ${text(fraction(BigInt(claim.numerator), BigInt(claim.denominator)))} · ${claim.confirmedAt ? "confirmed" : "reserved"}`}><Avatar name={participant.displayName} username={participant.username} imageUrl={participant.imageUrl} fallbackImageUrl={participant.fallbackImageUrl} small /></span>;
              })}</span>
              <span className="claim-meter" role="img" aria-label={`${text(subtract(one, room))} claimed by others${selected ? `; ${text(selected)} picked by you` : ""}; ${text(free)} free`}>
                <ItemPortionBar item={item} participants={bill.participants} ownId={own?.userId} mine={selected} changes={changes} />
              </span>
              {state?.over ? <span className="claim-left is-over">Over by {shortText(state.over.by)}</span> : <span className="claim-left">{freeLabel(item)}</span>}
              {selected && <strong className="claim-mine">Your portion {text(selected)}{pending ? ` · ${money(cost(item.finalCents, selected))} · not submitted` : myClaim && !myClaim.confirmedAt ? " · reserved" : ""}</strong>}
            </span>} />);
        });
        removedAt(-1);
        return rows;
      })()}
      {!displayed.length && !(reviewing && review.removed.length) && <p className="receipt-list-empty">No items in this filter.</p>}
    </div>}
    {active && <ClaimDetail desktop={desktop} title={active.name} kicker={sequence.length > 1 && position >= 0 ? `${kicker} · ${position + 1} OF ${sequence.length}` : kicker}
      className="receipt-sheet claim-sheet" closeLabel={reviewing ? "Close claim" : "Close item"} close={closeItem} headingRef={heading}
      actions={sequence.length > 1 && <div className="claim-sheet-nav">
        <button type="button" className="icon-button" aria-label="Previous item" aria-keyshortcuts="ArrowLeft" aria-disabled={!previousId} onClick={() => navigateToItem(previousId)}><Icon name="left" size={18} /></button>
        <button type="button" className="icon-button" aria-label="Next item" aria-keyshortcuts="ArrowRight" aria-disabled={!nextId} onClick={() => navigateToItem(nextId)}><Icon name="right" size={18} /></button>
      </div>}>
      <p className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>
      <div className="receipt-sheet-content" key={active.id}>
        {reviewing && <SheetNotices item={active} attention={attention[active.id]} mine={picks[active.id].selected}
          isNew={opened?.id === active.id && opened.isNew} reviewed={reviewedHere === active.id}
          initiatorName={initiatorName} seen={() => seenNewPrice(active)} />}
        <div className="claim-price">
          <span>{money(active.amountCents)} printed
            {!active.manualFinal && active.allocatedTaxCents != null && (bill.receipt?.pricesIncludeTax
              ? " · Tax included" : active.allocatedTaxCents ? ` · ${money(active.allocatedTaxCents)} tax` : " · No tax")}
          </span>
          <strong>{money(active.finalCents)} final</strong>
        </div>
        {bill.photo && page && region && region.pageNumber === 1 && <ReceiptLinePhoto id={bill.photo.draftId} version={bill.photo.expiresAt} page={page} polygon={region.polygon} subject={active.name}
          fallback={<ReceiptPhoto id={bill.photo.draftId} version={bill.photo.expiresAt} subject={active.name} />} />}
        {reviewing && own ? <div className="claim-options">
          <strong className="claim-availability">{availability(picks[active.id].room)}</strong>
          <ClaimPortion item={active} participants={bill.participants} ownId={own.userId} mine={picks[active.id].selected}
            changes={changes} over={activeOver ?? null} />
          {portionChoices(active)}
          {picks[active.id].removing ? <div className="claim-removal">
            <span>Removal pending. Your saved portion stays in place until you confirm.</span>
            <Button variant="secondary" disabled={busy} onClick={() => change(active.id, picks[active.id].saved)}>Undo</Button>
          </div> : picks[active.id].selected && <Button variant="text" className="claim-remove" disabled={busy} onClick={() => choose(active, "")}>Remove my claim</Button>}
        </div> : <SavedPortions bill={bill} item={active} />}
        <details className="claim-calculation" open={!reviewing}>
          <summary>How the price was calculated</summary>
          {active.manualFinal === true ? <p>Set manually by {memberName(bill.participants.find((p) => p.userId === bill.initiatorId))}</p>
            : !bill.receipt || active.manualFinal == null || active.allocatedDiscountCents == null || active.allocatedTaxCents == null || active.allocatedExtraCents == null ? <p>Cost calculation not available for this older bill.</p>
              : <dl className="receipt-cost-breakdown">
                <div><dt>Printed price</dt><dd>{money(active.amountCents)}</dd></div>
                <div><dt>Own discount</dt><dd>{signed(0 - active.discountCents)}</dd></div>
                <div><dt>Receipt discount share</dt><dd>{signed(0 - active.allocatedDiscountCents)}</dd></div>
                <div><dt>Tax share</dt><dd>{money(active.allocatedTaxCents)}</dd></div>
                <div><dt>Other adjustments share</dt><dd>{signed(active.allocatedExtraCents)}</dd></div>
                <div className="receipt-final-cost"><dt>Final cost</dt><dd>{money(active.finalCents)}</dd></div>
              </dl>}
        </details>
        <div className="receipt-original-text"><span className="eyebrow">ON THE RECEIPT</span><p>{active.originalText || "Manually added item"}</p></div>
        {bill.photo && !(page && region?.pageNumber === 1) && <ReceiptPhoto id={bill.photo.draftId} version={bill.photo.expiresAt} expired={bill.photo.expired} subject={active.name} />}
        {!reviewing && <Button onClick={closeItem}>Done</Button>}
      </div>
      {reviewing && (blockers.length > 0 || (opened?.id === active.id && opened.attention)) && (() => {
        const remaining = blockers.filter((blocker) => !(blocker.kind === "item" && blocker.itemId === active.id)).length;
        const here = blockers.length > remaining;
        return <div className="claim-sheet-footer">
          <span className={remaining || here ? "" : "is-clear"}>
            {remaining ? <><CircleAlert size={16} aria-hidden="true" />Confirm is locked: {plural(remaining, "other item needs", "other items need")} you</>
              : here ? <><CircleAlert size={16} aria-hidden="true" />Resolve this item to unlock Confirm</>
                : <><Check size={16} aria-hidden="true" />Nothing else needs review</>}
          </span>
          {remaining ? <Button variant="secondary" onClick={nextToReview}>Next to review<ArrowRight size={16} aria-hidden="true" /></Button>
            : !here && <Button onClick={closeItem}>Done</Button>}
        </div>;
      })()}
    </ClaimDetail>}
    </div>
    {summary && <Dialog title="Receipt summary" kicker="PRINTED TOTALS · CAD" className="receipt-sheet" closeLabel="Close summary" close={() => setSummary(false)}>
      <div className="receipt-sheet-content"><p className="receipt-field-help">Read-only receipt totals from the initiated bill.</p>
        {bill.receipt ? <dl className="receipt-cost-breakdown">
          <div><dt>Subtotal</dt><dd>{bill.receipt.subtotalCents == null ? "Not available" : money(bill.receipt.subtotalCents)}</dd></div>
          <div><dt>Discount</dt><dd>{money(bill.receipt.discountCents)}</dd></div>
          <div><dt>Tax{bill.receipt.taxLabel ? ` · ${bill.receipt.taxLabel}` : ""}</dt><dd>{money(bill.receipt.taxCents)}</dd></div>
          <div><dt>Other adjustments</dt><dd>{signed(bill.receipt.extraCents)}</dd></div>
          <div><dt>Printed prices include tax</dt><dd>{bill.receipt.pricesIncludeTax ? "Yes" : "No"}</dd></div>
          <div className="receipt-final-cost"><dt>Receipt total</dt><dd>{money(bill.receipt.totalCents)}</dd></div>
        </dl> : <p>Receipt summary not available for this older bill.</p>}
        <Button onClick={() => setSummary(false)}>Done</Button>
      </div>
    </Dialog>}
    {reviewing && <div className="claim-sticky-footer">
      {error && <p role="alert" className="claim-footer-error">{error}</p>}
      {(review.reviewCount > 0 || review.overCount > 0) && <div className="claim-attention-chips">
        {review.reviewCount > 0 && <button type="button" className="claim-attention-chip is-review"
          onClick={() => goTo(blockers.find((blocker) => blocker.kind === "removed" || blocker.review))}>
          <CircleAlert size={16} aria-hidden="true" />{plural(review.reviewCount, "item changed", "items changed")} — review<ArrowRight size={15} aria-hidden="true" />
        </button>}
        {review.overCount > 0 && <button type="button" className="claim-attention-chip is-over"
          onClick={() => goTo(blockers.find((blocker) => blocker.kind === "item" && blocker.over))}>
          <CircleAlert size={16} aria-hidden="true" />{plural(review.overCount, "item exceeds", "items exceed")} what's left<ArrowRight size={15} aria-hidden="true" />
        </button>}
      </div>}
      {confirmAction}
    </div>}
  </>;
}

function availability(room: Fraction) {
  if (room.n === 0n) return "None available";
  return room.n === room.d ? "All available" : `${shortText(room)} available to you`;
}

function SavedPortions({ item, bill }: { item: BillItem; bill: Bill }) {
  return <div className="claim-saved">
    <h3>{bill.completedAt ? "Confirmed portions" : bill.canceledAt ? "Portions at cancellation" : "Saved portions"}</h3>
    {item.claims.length ? <dl className="receipt-cost-breakdown">
      {item.claims.map(claim => {
        const person = bill.participants.find(p => p.userId === claim.userId);
        const portion = fraction(BigInt(claim.numerator), BigInt(claim.denominator));
        return <div key={claim.userId}>
          <dt>{memberName(person)}{person?.isCurrentUser && " (you)"} · {shortText(portion)}{!claim.confirmedAt && " · reserved"}</dt>
          <dd>{money(cost(item.finalCents, portion))}</dd>
        </div>;
      })}
    </dl> : <p>No portions saved.</p>}
  </div>;
}

function PriceChange({ from, to }: { from: number; to: number }) {
  return <span className="claim-price-change"><s>{money(from)}</s> → <b>{money(to)}</b></span>;
}

function AttentionBadges({ attention, initiatorName }: { attention: ItemAttention; initiatorName: string }) {
  const change = attention.changed;
  return <>
    {attention.isNew && <span className="claim-attention-badge is-new"><Sparkles size={12} aria-hidden="true" />New</span>}
    {change && change.from.finalCents !== change.to.finalCents &&
      <span className="claim-attention-badge is-changed">Price <PriceChange from={change.from.finalCents} to={change.to.finalCents} /></span>}
    {change && change.from.name !== change.to.name &&
      <span className="claim-attention-badge is-changed">Renamed from “{change.from.name}”</span>}
    {change && change.from.name === change.to.name && change.from.finalCents === change.to.finalCents &&
      <span className="claim-attention-badge is-changed">Item changed — review</span>}
    {attention.invalid && <span className="claim-attention-badge is-over">Pick your portion again</span>}
    {attention.conflict && attention.over && <span className="claim-attention-badge is-over">Someone just updated this</span>}
    {attention.updated && <span className="receipt-badge">{initiatorName === "You" ? "Updated" : `Updated by ${initiatorName}`}</span>}
  </>;
}

// A picked item the initiator removed. It has no sheet, so the row itself explains and dismisses it.
function RemovedRow({ removed, dismiss }: { removed: RemovedItem; dismiss: () => void }) {
  const id = useId();
  return <div className="claim-removed-row" data-removed={removed.itemId}>
    <Trash2 size={18} aria-hidden="true" />
    <span id={id}><s>{removed.name}</s>
      <small>Removed — your {removed.portion ? `${text(removed.portion)} (${money(cost(removed.finalCents, removed.portion))})` : "pick"} was dropped</small></span>
    <Button variant="secondary" className="small" onClick={dismiss} describedBy={id}>Got it</Button>
  </div>;
}

// Why this item needs attention, at the top of its sheet.
function SheetNotices({ item, attention, mine, isNew, reviewed, initiatorName, seen }: {
  item: BillItem; attention: ItemAttention | undefined; mine: Fraction | null; isNew: boolean; reviewed: boolean;
  initiatorName: string; seen: () => void;
}) {
  const change = attention?.changed;
  return <>
    {change && <div className="claim-notice is-review" role="alert">
      <strong>{initiatorName} changed this item since you picked it</strong>
      {change.from.finalCents !== change.to.finalCents && <p>Price <PriceChange from={change.from.finalCents} to={change.to.finalCents} />.
        {mine && <> Your {text(mine)} is now <b>{money(cost(change.to.finalCents, mine))}</b> (was {money(cost(change.from.finalCents, mine))}).</>}</p>}
      {change.from.name !== change.to.name && <p>Renamed from “{change.from.name}”.</p>}
      {change.from.name === change.to.name && change.from.finalCents === change.to.finalCents &&
        <p>It was edited, but its name and price of <b>{money(change.to.finalCents)}</b> are what you saw before.</p>}
      <Button onClick={seen}>I've seen the new price</Button>
      <small>Or pick a different portion below.</small>
    </div>}
    {!change && reviewed && <p className="claim-resolved" role="status"><Check size={16} aria-hidden="true" />Reviewed. You're claiming {item.name} at its current price.</p>}
    {isNew && <div className="claim-notice is-new">
      <strong><Sparkles size={15} aria-hidden="true" />New item</strong>
      <p>{initiatorName} added this after you started. Pick a portion if some of it is yours; otherwise leave it.</p>
    </div>}
    {attention?.conflict && attention.over && <div className="claim-notice is-over" role="alert">
      <strong>Someone just updated this item — {attention.over.left.n > 0n ? `only ${shortText(attention.over.left)} left` : "nothing is left"}</strong>
      <p>Your Confirm didn't go through. Your picks are kept; lower this one to continue.</p>
    </div>}
  </>;
}
