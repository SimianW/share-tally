import type { BillItem } from '@share-tally/domain/contracts/receipts';
import { one, parse, shortText, subtract, sum, zero } from '../../../shared/fractions';

export function claimedByOthers(item: BillItem, ownId: string | undefined) {
  return sum(item.claims.filter(claim => claim.userId !== ownId));
}

/** Confirmed portions and reservations both occupy an item. Own portions remain editable. */
export function roomFor(item: BillItem, ownId: string | undefined) {
  return subtract(one, claimedByOthers(item, ownId));
}

function savedPortion(item: BillItem, ownId: string | undefined) {
  const claim = item.claims.find(entry => entry.userId === ownId);
  return claim ? shortText(sum([claim])) : "";
}

export function mergeSavedClaims(items: BillItem[], ownId: string | undefined, previous: BillItem[] = [], selection: Record<string, string> = {}) {
  const next = { ...selection };
  const prior = new Map(previous.map(item => [item.id, savedPortion(item, ownId)]));
  for (const item of items) {
    const editedHere = (selection[item.id] ?? "") !== (prior.get(item.id) ?? "");
    if (!editedHere) next[item.id] = savedPortion(item, ownId);
  }
  return next;
}

export function itemPicks(items: BillItem[], ownId: string | undefined, selection: Record<string, string>) {
  return Object.fromEntries(items.map(item => {
    const saved = savedPortion(item, ownId);
    const selected = parse(selection[item.id] ?? "");
    const room = roomFor(item, ownId);
    const remaining = selected ? subtract(room, selected) : room;
    const free = remaining.n > 0n ? remaining : zero;
    const pending = (selection[item.id] ?? "") !== saved;
    return [item.id, { saved, selected, room, free, pending, removing: pending && !selected }];
  }));
}
