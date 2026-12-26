import { useSyncExternalStore } from 'react';

type NavigationGuard = "busy" | ((destination: string) => boolean);
const blockers = new Set<{ guard: NavigationGuard }>();
let currentHash = window.location.hash;

// A blocked browser-back hash change must be restored before subscribers unmount
// the editor. The editor can then ask whether to discard its unsaved work.
export function blockRouteNavigation(guard: NavigationGuard) {
  const registration = { guard };
  blockers.add(registration);
  return () => { blockers.delete(registration); };
}

function navigationBlocked(destination: string) {
  for (const { guard } of blockers) if (guard === "busy") return true;
  for (const { guard } of blockers) if (typeof guard === "function" && guard(destination)) return true;
  return false;
}

export function replaceRoute(destination: string) {
  window.history.replaceState(null, '', destination || window.location.pathname + window.location.search);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

// A deleted group's unsaved editor cannot be revisited or saved. Do not let its
// navigation guard keep the user on a now-inaccessible route.
export function leaveDeletedGroup() {
  blockers.clear();
  window.location.hash = '';
}

export function routeBelongsToDeletedGroup(route: string, groupId: string, billGroupId?: string) {
  if (route.match(/^#\/(?:groups|group-bills)\/([^/?#]+)/)?.[1] === groupId) return true;
  const newBillGroupId = route.match(/^#\/new-bill\/([^/?#]+)/)?.[1];
  if (newBillGroupId === groupId) return true;
  const billId = route.match(/^#\/bills\/([^/?#]+)/)?.[1];
  return !!billId && (billGroupId === undefined || billGroupId === groupId);
}

function subscribe(onChange: () => void) {
  function changed() {
    const destination = window.location.hash;
    if (destination !== currentHash && navigationBlocked(destination)) {
      window.history.pushState(null, '', currentHash || '#/');
      return;
    }
    currentHash = destination;
    onChange();
  }
  currentHash = window.location.hash;
  window.addEventListener('hashchange', changed);
  return () => window.removeEventListener('hashchange', changed);
}
// Render only routes the guard has seen: another update can re-render before the
// hashchange event, and the editor shown early would then take it for leaving.
const snapshot = () => currentHash;
export function useRoute() { return useSyncExternalStore(subscribe, snapshot); }
