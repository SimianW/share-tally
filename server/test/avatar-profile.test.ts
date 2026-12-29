import assert from 'node:assert/strict';
import { test } from 'node:test';
import { profileAvatarLookup, profileAvatars } from '../src/identity/avatar-profile.js';

test('Clerk Google provider image precedes a different Clerk profile image', () => {
  assert.deepEqual(profileAvatars({
    externalAccounts: [{ provider: 'google', imageUrl: 'https://google.example/avatar' }],
    hasImage: true, imageUrl: 'https://clerk.example/avatar',
  }), { imageUrl: 'https://google.example/avatar', fallbackImageUrl: 'https://clerk.example/avatar' });
});
test('other Clerk avatars are used when Google has no image', () => {
  assert.deepEqual(profileAvatars({
    externalAccounts: [{ provider: 'google' }], hasImage: true, imageUrl: 'https://clerk.example/avatar',
  }), { imageUrl: 'https://clerk.example/avatar', fallbackImageUrl: null });
});
test('Clerk generated initials do not replace the local fallback', () => {
  assert.deepEqual(profileAvatars({ externalAccounts: [], hasImage: false, imageUrl: 'https://clerk.example/initials' }),
    { imageUrl: null, fallbackImageUrl: null });
});
test('the same image is not retried as a fallback', () => {
  assert.deepEqual(profileAvatars({
    externalAccounts: [{ provider: 'google', imageUrl: 'https://example.com/avatar' }],
    hasImage: true, imageUrl: 'https://example.com/avatar',
  }), { imageUrl: 'https://example.com/avatar', fallbackImageUrl: null });
});
test('a user Clerk does not have has no images; other failures are not an answer', async () => {
  // As the Clerk SDK throws them: a response body it cannot read leaves errors empty.
  const failure = (status: number, codes: string[]) => Object.assign(new Error('Clerk'), { status, errors: codes.map(code => ({ code })) });
  const lookup = (error: Error) => profileAvatarLookup(() => Promise.reject(error))('user_test');
  assert.equal(await lookup(failure(404, ['resource_not_found'])), null);
  for (const error of [failure(404, []), failure(503, []), failure(429, ['rate_limit_exceeded']), new Error('connection reset')])
    await assert.rejects(lookup(error), error);
});
