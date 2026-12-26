import { type ReceiptData } from "@share-tally/domain/contracts/receipts";
import { useEffect, useId, useRef, type ReactNode } from "react";
import {
  ArrowRight,
  ChevronDown,
  CircleDollarSign,
  Info,
  ListChecks,
  PencilLine,
} from "lucide-react";
import { localToday } from "../../../shared/browser/date";
import { money } from "../../../shared/money";
import { Button } from "../../../shared/ui/Button";
import { MoneyField } from "../../../shared/ui/fields/MoneyField";
import { ParticipantPicker } from "../../../shared/ui/ParticipantPicker";
import { SegmentedControl } from "../../../shared/ui/SegmentedControl";
import { type GroupDetail } from "../../groups/api";
import { type Step, itemsReady } from "./draft-model";

export function ReceiptSharingStep({
  data,
  group,
  ownId,
  update,
  setStep,
  chooseParticipants,
  participantHint,
  showNotes,
  enteringTotal,
  setEnteringTotal,
  notePhotos,
}: {
  data: ReceiptData;
  group: GroupDetail;
  ownId: string;
  update: (patch: Partial<ReceiptData>) => void;
  setStep: (step: Step) => void;
  chooseParticipants: (ids: string[], justMe: boolean) => void;
  participantHint: string;
  showNotes: boolean;
  enteringTotal: boolean;
  setEnteringTotal: (value: boolean) => void;
  /** The Notes block's photo editor. */
  notePhotos: ReactNode;
}) {
  const itemTotal = data.items.reduce(
    (sum, item) => sum + (item.finalCents ?? 0),
    0,
  );
  const splitLegendId = useId();
  const titleHintId = useId();
  const notes = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (showNotes && notes.current) notes.current.open = true;
  }, [showNotes]);
  const canSplitByItem = itemsReady({ ...data, mode: "items" });
  const amount = (data.mode === "manual" || data.totalCents !== null || enteringTotal) && (
    <MoneyField
      label="Total paid (CAD)"
      value={data.totalCents}
      change={(totalCents) => update({ totalCents })}
      required={data.mode === "manual"}
      autoFocus={data.mode === "items" && enteringTotal}
    />
  );
  return (
    <div className="receipt-sharing">
      <ParticipantPicker
        members={group.members}
        selected={data.participantIds}
        lockedId={ownId}
        lockSelectedOnly
        change={chooseParticipants}
        shortcuts
      />
      {participantHint && <p className="sharing-hint">
        <Info size={16} aria-hidden="true" /> {participantHint}
      </p>}
      <div className="sharing-title">
        <label>
          Bill title
          <input
            required
            maxLength={120}
            value={data.title}
            placeholder="e.g. Weekend groceries"
            aria-describedby={!data.title.trim() ? titleHintId : undefined}
            onChange={(e) => update({ title: e.target.value })}
          />
        </label>
        {!data.title.trim() && <p id={titleHintId}>Give this purchase a name your friends will recognize.</p>}
      </div>
      <div className="sharing-details">
        <label>
          Purchase date
          <input
            required
            type="date"
            max={localToday()}
            value={data.purchaseDate}
            onChange={(e) => update({ purchaseDate: e.target.value })}
          />
        </label>
        {!data.items.length && amount}
      </div>
      {data.items.length > 0 && (
        <fieldset className="sharing-split">
          <legend id={splitLegendId} className="sharing-section-title">
            Split
          </legend>
          <SegmentedControl
            labelledBy={splitLegendId}
            value={data.mode}
            onChange={(mode) => {
              setEnteringTotal(false);
              update({ mode });
            }}
            options={[
              {
                value: "items",
                content: (
                  <>
                    <ListChecks aria-hidden="true" /> By item
                  </>
                ),
                disabled: data.mode !== "items" && !canSplitByItem,
              },
              {
                value: "manual",
                content: (
                  <>
                    <CircleDollarSign aria-hidden="true" /> By amount
                  </>
                ),
              },
            ]}
          />
          {amount}
          {data.mode === "items" && (
            <div className="split-items">
              {data.totalCents === null ? (
                <p>
                  Total paid <strong>{money(itemTotal)}</strong> · from items
                </p>
              ) : (
                <p>
                  {/* Claims round per person, so the final initiator adjustment
                              can differ from this draft-time difference by a few cents. */}
                  Items add up to {money(itemTotal)}
                  {data.totalCents !== null &&
                    data.totalCents > itemTotal &&
                    ` (${money(data.totalCents - itemTotal)} under the total paid)`}
                  {data.totalCents !== null &&
                    data.totalCents < itemTotal &&
                    ` (${money(itemTotal - data.totalCents)} over the total paid)`}
                  .
                  {data.totalCents !== null &&
                    data.totalCents !== itemTotal &&
                    " Any difference left after everyone claims goes to you."}
                </p>
              )}
              <div className="split-items-actions">
                {/* One button swaps its action, so focus stays put when the input goes away. */}
                <Button
                  variant="text"
                  onClick={() => {
                    if (data.totalCents === null && !enteringTotal) {
                      setEnteringTotal(true);
                      return;
                    }
                    setEnteringTotal(false);
                    update({ totalCents: null });
                  }}
                >
                  {data.totalCents === null && !enteringTotal
                    ? "Paid a different amount?"
                    : "Use item total"}
                </Button>
                <Button variant="text" onClick={() => setStep(1)}>
                  Edit {data.items.length}{" "}
                  {data.items.length === 1 ? "item" : "items"}{" "}
                  <ArrowRight size={16} aria-hidden="true" />
                </Button>
              </div>
            </div>
          )}
        </fieldset>
      )}
      <details className="sharing-notes" ref={notes}>
        <summary><PencilLine size={16} aria-hidden="true" /> Notes &amp; photos <ChevronDown size={16} aria-hidden="true" /></summary>
        <label>
          Notes
          <textarea
            maxLength={2000}
            value={data.notes}
            placeholder="Add a note"
            onChange={(e) => update({ notes: e.target.value })}
          />
        </label>
        {notePhotos}
      </details>
    </div>
  );
}
