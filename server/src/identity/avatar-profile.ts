import type { AvatarImages, AvatarLookup } from './avatar-cache.js';

type ProfileImages = {
  externalAccounts: { provider: string; imageUrl?: string }[];
  hasImage: boolean;
  imageUrl: string;
};

export function profileAvatars(user: ProfileImages): AvatarImages {
  const googleImage = user.externalAccounts.find(account => account.provider === 'google')?.imageUrl;
  const clerkImage = user.hasImage ? user.imageUrl : null;
  return {
    imageUrl: googleImage || clerkImage,
    fallbackImageUrl: googleImage && googleImage !== clerkImage ? clerkImage : null,
  };
}

// Clerk's answer for a user it does not have. Any other failure, including a 404
// from something in front of Clerk, says nothing about the user.
function isUserNotFound(error: unknown) {
  const { status, errors } = error as { status?: unknown; errors?: { code?: unknown }[] };
  return status === 404 && !!errors?.some(({ code }) => code === 'resource_not_found');
}

export function profileAvatarLookup(getUser: (clerkUserId: string) => Promise<ProfileImages>): AvatarLookup {
  return async id => {
    try { return profileAvatars(await getUser(id)); }
    catch (error) {
      if (isUserNotFound(error)) return null;
      throw error;
    }
  };
}
