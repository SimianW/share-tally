import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { screenshots } from '../environment.mjs';
import { expectSegmentSlide } from '../ui.mjs';
import { aliceBill, costcoFriends } from './fixtures.mjs';

export const scenarios = [
  { name: 'appearance', run: appearance },
];

// The palette and mode pickers, the Your share ticket in every palette, then field sizes on touch screens.
async function appearance(env) {
  const { pageFor, base } = env;
  const { group, ids } = await costcoFriends(env);
  const appearancePage = await pageFor('alice-token', { width: 1280, height: 900 });
  await appearancePage.goto(base);
  await checkAppearance(appearancePage, base, `${base}#/group-bills/${group.id}`);
  await appearancePage.context().close();
  // Alice has confirmed her $40.00 share of a $100.00 bill that waits on Bob.
  const bill = await aliceBill(env, group.id, 'Weekend groceries', 10000, [ids.Alice, ids.Bob], [['alice-token', 4000]]);
  const alice = await pageFor('alice-token', { width: 1280, height: 900 });
  await alice.goto(`${base}#/bills/${bill.id}`);
  await checkShareTicketPalettes(alice, screenshots);
  const phone = await pageFor('alice-token', { width: 390, height: 844 }, { hasTouch: true });
  await phone.goto(`${base}#/bills/${bill.id}`);
  await checkTouchFieldSize(phone);
}

// iOS zooms into a focused field under 16px. Bill fields inherit smaller text,
// so on a touch screen only the global (pointer: coarse) rule keeps them at 16px.
async function checkTouchFieldSize(phone) {
  assert.ok(await phone.evaluate(() => matchMedia('(pointer: coarse)').matches), 'Touch emulation must match (pointer: coarse)');
  await phone.getByRole('button', { name: 'Edit details & participants' }).click();
  for (const name of ['Title', 'Notes']) {
    const size = await phone.getByRole('dialog').getByLabel(name, { exact: true })
      .evaluate(field => parseFloat(getComputedStyle(field).fontSize));
    assert.ok(size >= 16, `${name} is ${size}px on a touch screen`);
  }
}

const storageKey = 'share-tally-palette';

async function checkAppearance(page, base, groupUrl) {
  await page.getByRole('button', { name: 'Account menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Account', exact: true }).click();
  await expect(page).toHaveURL(`${base}#/account`);

  const appearance = page.getByRole('radiogroup', { name: 'Appearance' });
  await expect(appearance.getByRole('radio')).toHaveCount(6);
  await expect(appearance.getByRole('radio', { name: /Classic/ })).toBeChecked();
  await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
  await appearance.getByRole('radio', { name: /Raspberry/ }).check();
  await expect(appearance.getByRole('radio', { name: /Raspberry/ })).toBeChecked();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'raspberry');
  assert.equal(await page.evaluate(key => localStorage.getItem(key), storageKey), 'raspberry');
  const scopedActions = await page.evaluate(() => {
    // Query the cards, not [data-palette], which also matches <html> once a palette is applied.
    const marigold = document.querySelector('.appearance-option[data-palette="marigold"]');
    const raspberry = document.querySelector('.appearance-option[data-palette="raspberry"]');
    return [getComputedStyle(marigold).getPropertyValue('--action').trim(), getComputedStyle(raspberry).getPropertyValue('--action').trim(), getComputedStyle(document.documentElement).getPropertyValue('--action').trim()];
  });
  assert.notEqual(scopedActions[0], scopedActions[1], 'Each palette card resolves its own action token');
  assert.equal(scopedActions[1], scopedActions[2], 'The selected card matches the app palette token');
  // Each card previews its own body font, even when the app palette differs.
  const cardFonts = await page.evaluate(() => Object.fromEntries(['classic', 'raspberry', 'lagoon', 'blueberry'].map(key =>
    [key, getComputedStyle(document.querySelector(`.appearance-option[data-palette="${key}"] small`)).fontFamily])));
  assert.match(cardFonts.classic, /DM Sans/, 'Classic card keeps its own body font under Raspberry');
  assert.match(cardFonts.raspberry, /Figtree/, 'Raspberry card previews Figtree');
  assert.match(cardFonts.lagoon, /Instrument Sans/, 'Lagoon card previews Instrument Sans');
  assert.match(cardFonts.blueberry, /Figtree/, 'Blueberry card previews Figtree');

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Account overflows at 390px');

  await page.addInitScript(() => {
    // "interactive" fires before deferred module scripts run, so the palette
    // must already be set by the parser-blocking bootstrap in index.html.
    document.addEventListener('readystatechange', () => {
      if (document.readyState === 'interactive') {
        window.__paletteBeforeModules = document.documentElement.dataset.palette ?? null;
        window.__schemeBeforeModules = document.documentElement.dataset.scheme ?? null;
      }
    });
    document.addEventListener('DOMContentLoaded', () => {
      window.__paletteAtDOMContentLoaded = document.documentElement.dataset.palette ?? null;
    }, { once: true });
  });
  await page.reload();
  await expect(page.getByRole('radiogroup', { name: 'Appearance' }).getByRole('radio', { name: /Raspberry/ })).toBeChecked();
  assert.equal(await page.evaluate(() => window.__paletteBeforeModules), 'raspberry', 'Palette must apply before any module script, so styles never paint Classic first');
  assert.equal(await page.evaluate(() => window.__paletteAtDOMContentLoaded), 'raspberry', 'Palette must apply by DOMContentLoaded before hydration');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'raspberry', 'Palette remains applied after hydration');

  // Mode is independent of palette: "Match device" follows the OS live, and
  // an explicit choice is applied before any module script on reload.
  const mode = page.getByRole('radiogroup', { name: 'Mode' });
  const scheme = () => page.evaluate(() => document.documentElement.dataset.scheme);
  await expect(mode.getByRole('radio', { name: 'Match device' })).toBeChecked();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(scheme).toBe('dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(scheme).toBe('light');
  // Mode is the shared segmented control: its indicator slides, jumps under
  // reduced motion, and the arrow keys choose as they do for any radio group.
  await expectSegmentSlide(mode, 'Light');
  assert.equal(await scheme(), 'light');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expectSegmentSlide(mode, 'Dark', { reduced: true });
  assert.equal(await scheme(), 'dark');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.keyboard.press('ArrowLeft');
  await expect(mode.getByRole('radio', { name: 'Light' })).toBeChecked();
  assert.equal(await scheme(), 'light');
  // Tab stops once on a radio group, at its checked radio.
  await appearance.getByRole('radio', { name: /Raspberry/ }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(mode.getByRole('radio', { name: 'Light' })).toBeFocused();
  await mode.getByRole('radio', { name: 'Dark' }).check();
  assert.equal(await scheme(), 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('share-tally-scheme')), 'dark');
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark', 'The dark palette block applies');
  await page.reload();
  assert.equal(await page.evaluate(() => window.__paletteBeforeModules), 'raspberry');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'raspberry', 'Changing mode keeps the palette');
  assert.equal(await page.evaluate(() => window.__schemeBeforeModules), 'dark', 'Saved dark mode must apply before any module script, even on a light device');
  assert.equal(await scheme(), 'dark', 'Dark mode survives a reload while the device is light');
  await page.evaluate(() => localStorage.setItem('share-tally-scheme', 'not-a-mode'));
  await page.reload();
  assert.equal(await page.evaluate(() => window.__schemeBeforeModules), 'light', 'An invalid stored mode follows the device');
  await expect(page.getByRole('radiogroup', { name: 'Mode' }).getByRole('radio', { name: 'Match device' })).toBeChecked();
  assert.equal(await scheme(), 'light');
  // The radio is already checked, so clear the invalid value directly.
  await page.evaluate(() => localStorage.removeItem('share-tally-scheme'));

  await page.goto(base);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'raspberry', 'Palette persists on Home');
  await page.goto(groupUrl);
  await expect(page.locator('#main-content')).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'raspberry', 'Palette persists on the group page');

  await page.evaluate(key => localStorage.setItem(key, 'not-a-palette'), storageKey);
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'classic', 'Invalid stored palette falls back to Classic');
  await page.getByRole('button', { name: 'Account menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Appearance' }).getByRole('radio', { name: /Classic/ })).toBeChecked();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'classic', 'Invalid stored palette falls back to Classic');

  await page.addInitScript(key => {
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.getItem = function (name) {
      if (name === key) throw new Error('Storage access is blocked');
      return getItem.call(this, name);
    };
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new Error('Storage access is blocked');
      return setItem.call(this, name, value);
    };
  }, storageKey);
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'classic', 'Blocked palette reads fall back to Classic');
  await expect(page.getByText('Could not read the saved palette. Your changes may not persist.', { exact: true })).toBeVisible();
  await page.getByRole('radio', { name: /Marigold/ }).check();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'marigold', 'A selection still applies when writes are blocked');
  await expect(page.getByText('Palette applied for this session, but could not be saved on this device.', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'ShareTally home', exact: true }).click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), 'marigold', 'A session-only choice stays applied after navigation');
  await page.getByRole('button', { name: 'Account menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Account', exact: true }).click();
  await expect(page.getByRole('radio', { name: /Marigold/ })).toBeChecked();
  console.log('Appearance smoke passed: picker, immediate application, pre-hydration reload, navigation persistence, invalid-value fallback, and blocked-storage recovery.');
}

// The Your share ticket takes each palette's own hue (#158): its stub mixes the
// palette's accent tint into the card surface and its "done" stamp uses the
// palette's accent ink. Screenshots of every palette, light and dark, go to
// test-results. Expects a viewer whose share is confirmed.
async function checkShareTicketPalettes(page, screenshots) {
  const palettes = ['classic', 'marigold', 'raspberry', 'plum-butter', 'lagoon', 'blueberry'];
  const ticket = page.getByRole('region', { name: 'Your share', exact: true });
  await expect(ticket.getByText('Confirmed', { exact: true })).toBeVisible();
  const fills = {};
  const scheme = await page.evaluate(() => document.documentElement.dataset.scheme);
  for (const palette of palettes) {
    const colors = await page.evaluate(key => {
      document.documentElement.dataset.palette = key;
      const probe = document.createElement('div');
      document.body.append(probe);
      const resolve = value => { probe.style.color = value; return getComputedStyle(probe).color; };
      const expected = {
        stub: resolve('color-mix(in srgb, var(--surface-selected) 58%, var(--surface))'),
        ink: resolve('var(--accent-ink)'),
      };
      probe.remove();
      const card = document.querySelector('[aria-label="Your share"]');
      return {
        ...expected,
        stubFill: getComputedStyle(card.querySelector('.share-ticket-stub')).backgroundColor,
        stampInk: getComputedStyle(card.querySelector('.share-ticket-stamp')).color,
      };
    }, palette);
    assert.equal(colors.stubFill, colors.stub, `${palette} ticket stub mixes its accent tint into the surface`);
    assert.equal(colors.stampInk, colors.ink, `${palette} done stamp uses its accent ink`);
    fills[palette] = colors.stubFill;
    for (const shot of ['light', 'dark']) {
      await page.evaluate(value => { document.documentElement.dataset.scheme = value; }, shot);
      const contrast = await page.evaluate(billTextContrast);
      for (const [label, ratio] of Object.entries(contrast)) {
        assert.ok(ratio >= 4.5, `${palette} ${shot} ${label} contrast ${ratio.toFixed(2)}:1 is below 4.5:1`);
      }
      await ticket.screenshot({ path: `${screenshots}/bill-ticket-${palette}-${shot}.png`, animations: 'disabled' });
      await page.screenshot({ path: `${screenshots}/bill-page-${palette}-${shot}.png`, fullPage: true, animations: 'disabled' });
    }
    await page.evaluate(value => { document.documentElement.dataset.scheme = value; }, scheme);
  }
  assert.equal(new Set(Object.values(fills)).size, palettes.length, 'Every palette has its own ticket stub fill');
  await page.evaluate(() => { document.documentElement.dataset.palette = 'classic'; });
}

function billTextContrast() {
  // Canvas converts CSS color-mix results, including OKLab, to sRGB bytes.
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  function luminance(color) {
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, byte => {
      const channel = byte / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function ratio(text, surface) {
    const ink = luminance(getComputedStyle(document.querySelector(text)).color);
    const fill = luminance(getComputedStyle(document.querySelector(surface)).backgroundColor);
    return (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05);
  }
  return {
    'share label': ratio('.share-ticket-label', '.share-ticket-stub'),
    'participant status': ratio('.bill-person-name small', '.bill-panel'),
  };
}
