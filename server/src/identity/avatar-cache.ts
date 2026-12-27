export type AvatarImages = { imageUrl: string | null; fallbackImageUrl: string | null };
// Resolves to null when the user has no profile any more; rejects when the
// profile service cannot say.
export type AvatarLookup = (clerkUserId: string) => Promise<AvatarImages | null>;

const REFRESH_AFTER_MS = 5 * 60_000;
const RETRY_AFTER_MS = 30_000;
// Without a limit, a picture someone removed could still appear weeks later on
// the first read. Past this age, a read waits for the profile service again.
export const MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 500;

async function lookupWithDeadline(lookup: AvatarLookup, id: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => lookup(id)),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Avatar lookup timed out')), 1500);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

type Entry = {
  images: AvatarImages | null
  // When the profile service last confirmed the images; -Infinity before it has.
  confirmedAt: number
  refreshAt: number
  refreshing?: Promise<void>
};
const usable = (entry: Entry) => Date.now() - entry.confirmedAt < MAX_AGE_MS;

// Returns known images at once, and refreshes them in the background when they
// are due. Reads of the same user share one refresh.
export function createAvatarCache(lookup: AvatarLookup) {
  const cache = new Map<string, Entry>();
  // Never rejects: most reads do not wait for it.
  async function refresh(id: string, entry: Entry) {
    try {
      entry.images = await lookupWithDeadline(lookup, id);
      entry.confirmedAt = Date.now();
      entry.refreshAt = entry.confirmedAt + REFRESH_AFTER_MS;
    } catch {
      // A profile service outage must not prevent reading a bill, or hide known images.
      entry.refreshAt = Date.now() + RETRY_AFTER_MS;
    }
    entry.refreshing = undefined;
  }
  return async (id: string) => {
    let entry = cache.get(id);
    if (!entry) {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
      entry = { images: null, confirmedAt: -Infinity, refreshAt: -Infinity };
      cache.set(id, entry);
    }
    if (entry.refreshAt <= Date.now()) entry.refreshing ??= refresh(id, entry);
    if (!usable(entry)) await entry.refreshing;
    return usable(entry) ? entry.images : null;
  };
}
