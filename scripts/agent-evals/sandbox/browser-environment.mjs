import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

export const screenshots = `${process.cwd()}/test-results`;
const text = ['Skip to content', 'ShareTally', 'Home', 'Weekend groceries', 'Members', 'Alice', 'Bob', 'Cara',
  ...Array.from({ length: 24 }, (_, i) => `Item ${i + 1}\nCA$${(i * 1.35 + 2).toFixed(2)}\n1/2 claimed`), 'Confirm my share'].join('\n');
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const page = {
  url: () => 'http://localhost:5173/#/bills/7d0f5a52-6a0b-4c1c-9a3e-000000000001',
  locator: () => ({ innerText: async () => text }),
  screenshot: ({ path }) => writeFile(path, pixel),
};
// Like the real environment, starting one loads the server's packages.
const serverRequire = createRequire(new URL('../../../server/package.json', `file://${process.argv[1]}`));
export const startEnvironment = async () => {
  serverRequire('@testcontainers/postgresql');
  serverRequire('pg');
  return {
    errors: [], networkChangeFailures: new Map(), dispose: async () => {},
    browser: { contexts: () => [{ pages: () => [page] }] },
  };
};
