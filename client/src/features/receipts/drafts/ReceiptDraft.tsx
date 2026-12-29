import { type Bill } from "@share-tally/domain/contracts/bills";
import { ArrowLeft, ArrowRight, Check, ChevronLeft, Trash2, Users } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { memberName } from "../../../shared/member-name";
import { money } from "../../../shared/money";
import { Button } from "../../../shared/ui/Button";
import { Notification } from "../../../shared/ui/Notification";
import { useNotePhotoApi } from "../../../shared/api/note-photos";
import { NotePhotoEditor } from "../../../shared/ui/note-photos/NotePhotos";
import { useNotePhotos } from "../../../shared/ui/note-photos/use-note-photos";
import { type GroupDetail } from "../../groups/api";
import { ReceiptCrop } from "../photos/ReceiptCrop";
import { unassignedReceiptTaxMessage } from "../pricing/receipt-pricing";
import { ReceiptReconciliation, ReceiptSummary } from "../review/ReceiptReview";
import { DeleteDraftDialog } from './DeleteDraftDialog';
import { DiscardChangesDialog } from "./DiscardChangesDialog";
import { type EditorState, type Operation, type Step, canOpenStep, opened, itemsComplete, paidCents, shareable, stepAvailable } from './draft-model';
import { ReceiptItemsStep } from "./ReceiptItemsStep";
import { ReceiptSharingStep } from './ReceiptSharingStep';
import { ReceiptSourceStep } from './ReceiptSourceStep';
import { useDraftEditor } from "./use-draft-editor";

const activityLabels: Partial<Record<Operation, string>> = {
  saving: "Saving draft…",
  scanning: "Reading receipt…",
  confirming: "Confirming item…",
  reloading: "Reloading…",
  deleting: "Deleting…",
  initiating: "Sharing…",
};

const itemSteps = [[0, "Receipt"], [1, "Items"], [2, "People"]] as const satisfies readonly [Step, string][];
const amountSteps = [[0, "Total"], [2, "People"]] as const satisfies readonly [Step, string][];

function recipients(state: EditorState, members: GroupDetail["members"], ownId: string) {
  const { participantIds } = state.local.data;
  const includesMe = participantIds.includes(ownId);
  const others = members.filter(m => m.id !== ownId && participantIds.includes(m.id));
  const solo = includesMe && participantIds.length === 1;
  const names = [...(includesMe ? ["You"] : []), ...others.map(m => memberName(m))];
  const justMe = solo && !!(state.soloChosen || state.local.initializationRevision);
  const complete = names.length === participantIds.length;
  const ready = !!state.local.initializationRevision || (complete && includesMe && (!solo || justMe));
  const hint = ready ? "" : !complete ? "Someone left the group. Choose the participants again."
    : !includesMe ? "Select yourself as the person who paid."
    : "Choose a friend or select “Just me”.";
  const summary = justMe ? "Just you" : solo ? "You so far" : names.join(", ") || "Nobody yet";
  return { summary, justMe, hint, ready };
}

export function ReceiptDraftForm({
  group,
  groupStale,
  id,
  close,
  created,
}: {
  group: GroupDetail;
  /** The page already shows that live updates were interrupted. */
  groupStale: boolean;
  id?: string;
  close: () => void;
  created: (bill: Bill) => void;
}) {
  const me = group.members.find((m) => m.isCurrentUser)!;
  const [file, setFile] = useState<File | null>(null);
  // The note photo editor below reports its uploads; the exit guards read them when someone leaves.
  const uploading = useRef(false);
  const editor = useDraftEditor({ userId: me.id, groupId: group.id, id, photoSelected: !!file, uploading: () => uploading.current, close, created });
  const { state } = editor;
  const draft = state.local;
  const step = state.step;
  const opening = state.operation === "opening";
  const running = state.operation !== "idle";
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Split by item, an empty total paid follows the items; this shows its input anyway.
  const [enteringTotal, setEnteringTotal] = useState(false);
  const [replace, setReplace] = useState(false);
  // The first step restarts its view of the draft when the editor adopts a newer
  // saved one, or when Reload discards local edits without a newer revision.
  const [reloads, setReloads] = useState(0);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (opening) return;
    window.scrollTo({ top: 0 });
    stepHeading.current?.focus({ preventScroll: true });
  }, [step, opening]);
  const scan = () => void editor.scan().then((scanned) => { if (scanned) setReplace(false); });
  const data = draft.data;
  const processing = draft.processingStatus === "processing";
  const notePhotoApi = useNotePhotoApi();
  // Uploads run beside the editor's own requests: they change no draft revision.
  const notePhotos = useNotePhotos({
    photos: state.server?.notePhotos ?? [],
    prepare: editor.persist,
    upload: (base64) => notePhotoApi.addToDraft(draft.id, base64),
    remove: notePhotoApi.remove,
  });
  useEffect(() => { uploading.current = notePhotos.busy; });
  // Leaving, deleting or sharing mid-upload could drop a photo on its way.
  const locked = running || !!draft.initializationRevision || processing || notePhotos.busy;
  const unassignedTaxMessage = unassignedReceiptTaxMessage(data);
  const mode = state.previewMode ?? data.mode;
  const steps = mode === "manual" ? amountSteps : itemSteps;
  const enteringAmount = step === 0 && mode === "manual";
  const amountReady = data.mode === "manual" && (data.totalCents ?? 0) > 0;
  const people = recipients(state, group.members, me.id);
  const paid = paidCents(data);
  const canShare = !running && !notePhotos.busy && people.ready && shareable(state);
  const shareReviewId = useId();
  const pageTitle = id ? "Continue your draft" : "New bill";
  const unavailable = state.operation === "ended" && !!state.error;
  const actions = useRef<HTMLDivElement>(null);
  const showingForm = !opening && !unavailable && opened(state);
  useLayoutEffect(() => {
    const bar = actions.current;
    const form = bar?.closest("form");
    if (!bar || !form) return;
    const observer = new ResizeObserver(() => {
      form.style.setProperty("--draft-actions-height", `${bar.offsetHeight}px`);
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [showingForm]);
  const back = (
    <Button variant="text" disabled={locked} onClick={() => editor.chooseStep(step === 2 && mode === "items" ? 1 : 0)}>
      <ArrowLeft size={16} aria-hidden="true" /> Back
    </Button>
  );
  const save = <Button variant="text" disabled={locked} onClick={() => void editor.saveAndClose()}>Save draft &amp; close</Button>;
  const form = (
    <div className="receipt-wizard">
      <header className="receipt-page-heading">
        <button type="button" aria-label={`Back to group · ${group.name}`} onClick={() => editor.requestClose()}>
          <ChevronLeft size={16} aria-hidden="true" /> {group.name}
        </button>
        <h1 aria-label={`${pageTitle} · ${group.name}`}>{pageTitle}</h1>
      </header>
      {opening ? (
        <p>Opening draft…</p>
      ) : unavailable ? (
        <Notification tone="error" title="Draft unavailable">
          <p>{state.error}</p>
        </Notification>
      ) : !opened(state) ? (
        <Notification tone="error" title="Could not open this draft">
          <p>{state.error}</p>
          <Button variant="text" onClick={editor.retryOpen}>Try again</Button>
        </Notification>
      ) : (
        <form
          className="bill-form"
          noValidate
          onFocus={(event) => {
            const target: HTMLElement = event.target;
            if (target === stepHeading.current || actions.current?.contains(target) || target.closest("dialog")) return;
            target.scrollIntoView({ block: "nearest" });
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (enteringAmount && amountReady && !locked) editor.chooseStep(2);
            else if (canShare && event.currentTarget.reportValidity()) void editor.share();
          }}
        >
          <nav aria-label="New bill steps" className="receipt-steps">
            {steps.map(([target, label], index) => (
              <button
                type="button"
                key={label}
                aria-current={step === target ? "step" : undefined}
                disabled={!stepAvailable(state, target) ||
                  (target !== 0 && (mode !== data.mode || (enteringAmount && !amountReady)))}
                onClick={() => { if (target !== step) editor.chooseStep(target); }}
              >
                <span>{target < step ? <Check size={16} aria-hidden="true" /> : index + 1}</span>
                {label}
              </button>
            ))}
          </nav>
          <h2 className="receipt-step-title" ref={stepHeading} tabIndex={-1}>
            {["How do you want to split it?", "Check your items", "Who’s sharing this bill?"][step]}
          </h2>
          {step > 0 && <p className="receipt-step-description">
            {step === 1 ? "Check the names and final prices before sharing."
              : mode === "items" ? "You paid. Each person picks the items they bought."
              : "You paid. Each person enters their own share."}
          </p>}
          {editor.syncError && !groupStale && <p role="status">{editor.syncError}</p>}
          <fieldset disabled={running || !!draft.initializationRevision || (processing && step !== 1)}>
            {step === 0 && (
              <ReceiptSourceStep key={`${reloads}:${state.baseline?.revision ?? 0}`} draft={draft} setFile={setFile} replace={replace} setReplace={setReplace}
                mode={mode} setMode={editor.previewMode} scan={scan} update={editor.edit} setStep={editor.chooseStep} importBill={editor.importBill} />
            )}
            {step === 1 && data.mode === "items" && (
              <ReceiptItemsStep draft={draft} unassignedTaxMessage={unassignedTaxMessage} replace={replace}
                setReplace={setReplace} scan={scan} update={editor.edit} confirmItem={editor.confirmItem}
                openReceipt={() => editor.chooseStep(0)} />
            )}
            {step === 2 && (
              <ReceiptSharingStep data={data} group={group} ownId={me.id} update={editor.edit} setStep={editor.chooseStep}
                chooseParticipants={editor.chooseParticipants} participantHint={people.hint}
                showNotes={!!(data.notes || notePhotos.shown.length || notePhotos.error || notePhotos.pending.some(photo => photo.error))}
                enteringTotal={enteringTotal} setEnteringTotal={setEnteringTotal}
                notePhotos={<NotePhotoEditor photos={notePhotos} disabled={running || !!draft.initializationRevision || processing} />} />
            )}
          </fieldset>
          {/* The crop is a modal dialog; outside the fieldset its controls stay
              enabled whatever state disables the step form behind it. */}
          {file && (
            <ReceiptCrop
              key={`${file.name}:${file.lastModified}`}
              file={file}
              cancel={() => setFile(null)}
              save={async (base64) => {
                setFile(null);
                // A receipt photo is split by item, and its scan saves the draft first.
                editor.edit({ mode: "items" });
                // As with the scan buttons, a completed scan leaves the replacement choice.
                void editor.cropPhoto(base64).then((scanned) => { if (scanned) setReplace(false); });
              }}
            />
          )}
          {step === 2 && unassignedTaxMessage && (
            <Notification tone="error" title="Receipt tax needs an item">
              <p>{unassignedTaxMessage}</p>
              <Button variant="text" onClick={() => editor.chooseStep(1)} disabled={running || processing}>
                Edit items <ArrowRight size={16} aria-hidden="true" />
              </Button>
            </Notification>
          )}
          {state.warnings.map((w, i) => (
            <Notification tone="warning" title="Check the receipt" key={i}>
              {w}
            </Notification>
          ))}
          {state.error && (
            <Notification tone="error" title="Draft needs attention">
              <p>{state.error}</p>
              <Button
                variant="text"
                onClick={() => void editor.reload().then((reloaded) => {
                  if (!reloaded) return;
                  setFile(null);
                  setReloads((count) => count + 1);
                })}
              >
                Reload saved draft, discarding local edits
              </Button>
            </Notification>
          )}
          <p role="status">{activityLabels[state.operation] ?? state.notice}</p>
          {draft.initializationRevision && (
            <p>We didn't hear back. Retrying sends the same bill.</p>
          )}

          {step === 1 && !processing && !canOpenStep(data, 2) && (
            <p className="receipt-step-description">
              {!data.items.length
                ? "Add at least one item to continue."
                : !itemsComplete(data)
                  ? "Give every item a name and a price to continue."
                  : "Assign the receipt tax to an item to continue."}
            </p>
          )}
          {step > 0 && <div className="draft-management">
            {step === 1 ? back : save}
          </div>}
          <div ref={actions} className={`receipt-wizard-actions${step === 1 ? " receipt-review-footer" : ""}`}>
            {step === 1 && <ReceiptReconciliation data={data} processing={processing} openSummary={() => setSummaryOpen(true)} />}
            {step === 2 && <div id={shareReviewId} className="sharing-review" aria-live="polite">
              <Users size={20} aria-hidden="true" />
              <div><small>Sharing with</small><b>{people.summary}</b></div>
              {paid !== null && paid > 0 && <strong>{money(paid)}</strong>}
              <span className="sharing-invalid-amount">Enter a valid total.</span>
              {!data.title.trim() && <p>Enter a bill title to share.</p>}
            </div>}
            <div className="draft-action-buttons">
              {enteringAmount && (
                <Button type="submit" disabled={locked || !amountReady}>
                  Continue to people <ArrowRight size={16} aria-hidden="true" />
                </Button>
              )}
              {step === 2 ? back : save}
              {step === 1 && (
                <Button onClick={() => editor.chooseStep(2)} disabled={running || processing || !canOpenStep(data, 2)}>
                  Continue to sharing <ArrowRight size={16} aria-hidden="true" />
                </Button>
              )}
              {step === 2 && (
                <Button type="submit" disabled={!canShare} describedBy={shareReviewId}>
                  {draft.initializationRevision ? "Retry sharing" : people.justMe ? "Share with just me" : "Share bill"}
                  <ArrowRight size={16} aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>
          {id && <Button variant="text" className="draft-delete-text" disabled={locked} onClick={() => setConfirmDelete(true)}>
            <Trash2 size={16} aria-hidden="true" /> Delete draft
          </Button>}
        </form>
      )}
    </div>
  );
  return (
    <>
      {form}
      {summaryOpen && <ReceiptSummary data={data} disabled={locked} change={editor.edit} close={() => setSummaryOpen(false)} />}
      {editor.leavingTo && (
        <DiscardChangesDialog saved={draft.revision > 0} keepEditing={editor.keepEditing} discard={editor.discard} />
      )}
      {confirmDelete && (
        <DeleteDraftDialog
          title={draft.data.title || ""}
          busy={running}
          cancel={() => setConfirmDelete(false)}
          remove={() => void editor.remove().then((deleted) => { if (!deleted) setConfirmDelete(false); })}
        />
      )}
    </>
  );
}
