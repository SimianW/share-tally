// Every browser scenario, by the aggregate command that runs it. Each scenario
// creates its own users, group and records, so any one can run alone.
import { scenarios as renewal } from './groups/renewal.mjs';
import { scenarios as avatar } from './avatar.mjs';
import { scenarios as amountPortion } from './groups/amount-portion.mjs';
import { scenarios as appearance } from './groups/appearance.mjs';
import { scenarios as bills } from './groups/bills.mjs';
import { scenarios as groupPage } from './groups/group-page.mjs';
import { scenarios as ledger } from './groups/ledger.mjs';
import { scenarios as membership } from './groups/membership.mjs';
import { scenarios as names } from './groups/names.mjs';
import { scenarios as navigation } from './groups/navigation.mjs';
import { scenarios as provisional } from './groups/provisional-display.mjs';
import { scenarios as desktopClaiming } from './receipts/desktop-claiming.mjs';
import { scenarios as claiming } from './receipts/claiming.mjs';
import { scenarios as corrections } from './receipts/corrections.mjs';
import { scenarios as drafts } from './receipts/drafts.mjs';
import { scenarios as editor } from './receipts/editor.mjs';
import { scenarios as billFiles } from './receipts/bill-files.mjs';
import { scenarios as newBill } from './receipts/new-bill.mjs';
import { scenarios as notePhotos } from './receipts/note-photos.mjs';
import { scenarios as processing } from './receipts/processing.mjs';

const ordered = (scenarios, names) => names.map(name => {
  const scenario = scenarios.find(candidate => candidate.name === name);
  if (!scenario) throw new Error(`No browser scenario named ${name}`);
  return scenario;
});

const groupScenarios = [...membership, ...appearance, ...bills, ...navigation, ...ledger, ...groupPage, ...amountPortion, ...names, ...renewal, ...provisional];
const receiptScenarios = [...billFiles, ...newBill, ...notePhotos, ...drafts, ...editor, ...claiming, ...desktopClaiming, ...corrections, ...processing];

export const suites = {
  groups: ordered(groupScenarios, [
    'group-refresh', 'group-invitations', 'group-self-departure', 'group-owner-removal',
    'group-ownership-succession', 'group-departure-blockers', 'appearance', 'bill-sharing', 'navigation-and-account-isolation',
    'manual-share-nothing', 'manual-share-cleared', 'bill-corrections', 'repayments', 'group-capacity', 'bill-live-updates', 'attention',
    'group-page-ledger', 'amount-portion', 'group-deletion', 'member-renames', 'same-named-members', 'shared-sse-renewal', 'sse-candidate-recovery', 'sse-read-handoff', 'sse-token-background', 'sse-attempt-deadline', 'sse-token-failure', 'sse-nginx-soak-one', 'sse-nginx-soak-twenty', 'sse-deletion-during-renewal', 'sse-removal-during-renewal', 'sse-removed-while-disconnected', 'sse-authentication-loss', 'sse-token-deadline', 'sse-initial-failure', 'sse-denied-bill-read', 'sse-expired-credentials', 'sse-command-authentication-loss', 'sse-obsolete-command',
    'sse-post-command-authentication-loss', 'sse-cancelled-authentication-body', 'sse-server-restart', 'sse-deleted-snapshot-before-event', 'sse-deleted-bill-snapshot-before-event', 'sse-deleted-direct-bill-before-event', 'sse-deleted-bill-before-ready', 'sse-denied-new-bill-retry', 'sse-denied-member-refresh', 'sse-missing-bill-with-existing-group',
    'provisional-bill-from-group', 'provisional-direct-bill', 'provisional-new-bill-from-group', 'provisional-new-bill-pre-ready-read', 'provisional-new-bill-direct', 'provisional-new-bill-denied',
  ]),
  receipts: ordered(receiptScenarios, [
    'bill-file-import', 'bill-file-replace', 'bill-file-keeps-photo', 'bill-file-invalid', 'bill-file-large', 'bill-file-type', 'bill-file-busy', 'bill-file-save-failure', 'scan-retry', 'split-method-entry', 'new-bill-during-refresh', 'new-bill-late-route-event', 'receipt-crop', 'draft-save-and-recovery', 'item-claims', 'claim-controls',
    'desktop-claim-table', 'correction-races', 'claim-auto-advance', 'claiming-conflicts', 'claim-review', 'processing-recovery',
    'scanned-draft-editing', 'compact-review', 'claim-receipt-photo', 'unassigned-tax',
    'legacy-price-correction', 'price-correction', 'scan-fallback', 'low-confidence-hints', 'manual-split-fallback',
    'editor-recovery', 'editor-scan-reordering', 'editor-repeated-initiation', 'editor-storage-failure',
    'editor-group-deletion', 'editor-membership-ended', 'editor-reconnect-404', 'editor-inactive-recovery', 'editor-removed-draft', 'editor-failed-reads', 'editor-rescan', 'note-photos',
  ]),
  avatar,
};
for (const [suite, scenarios] of Object.entries({ groups: groupScenarios, receipts: receiptScenarios }))
  if (scenarios.length !== suites[suite].length) throw new Error(`Every ${suite} scenario must be listed in its suite`);
