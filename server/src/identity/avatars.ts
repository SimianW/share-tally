import { inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { createAvatarCache, type AvatarImages, type AvatarLookup } from './avatar-cache.js';

// Call only with user IDs from records the caller is authorized to view.
export function createAvatarReader(lookup: AvatarLookup) {
  const avatar = createAvatarCache(lookup);
  return async (ids: string[]) => {
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return new Map<string, AvatarImages | null>();
    const rows = await db.select({ id: users.id, clerkId: users.clerkUserId })
      .from(users).where(inArray(users.id, uniqueIds));
    return new Map(await Promise.all(rows.map(async user => [user.id, await avatar(user.clerkId)] as const)));
  };
}
export type AvatarReader = ReturnType<typeof createAvatarReader>;
