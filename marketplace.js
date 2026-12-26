#!/usr/bin/env node
/**
 * Facebook Marketplace: Provides functions to copy one of YOUR listings, then repost it.
 *
 *   node marketplace.js login
 *   node marketplace.js copy   <listing id or url>
 *   node marketplace.js repost <listing id or url> [--publish]
 */
const { chromium } = require('playwright');
const fs = require('fs/promises');
const path = require('path');
const readline = require('readline/promises');

const PROFILE_DIR = path.join(__dirname, '.fb-profile'); // holds your session: keep private
const DATA_DIR = path.join(__dirname, 'listings');

// Used on vehicle listings when copy didn't capture a value
const VEHICLE_DEFAULTS = [
  { name: 'Exterior color', type: 'dropdown', value: 'Black' },
  { name: 'Interior color', type: 'dropdown', value: 'Black' },
  { name: 'Clean title', type: 'cleanTitle', value: true },
];

// ───────────────────────── SHARED HELPERS ─────────────────────────

const openBrowser = () =>
  chromium.launchPersistentContext(PROFILE_DIR, { headless: false, viewport: null });

const isLoggedIn = async (context) =>
  (await context.cookies('https://www.facebook.com')).some((c) => c.name === 'c_user');

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer;
}

function parseId(input = '') {
  const match = input.match(/(?:item\/|listing_id=|^)(\d{8,})/);
  if (!match) throw new Error('Give a listing id or a marketplace item URL.');
  return match[1];
}

// A form field, found by its visible label
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const field = (page, name) =>
  page.locator(`label[aria-label="${name}"]`)
    .or(page.locator('label, [role="combobox"]').filter({ hasText: new RegExp(`^\\s*${escapeRegex(name)}`) }))
    .first();

const textInput = (page, name) => field(page, name).locator('input, textarea').first();

async function expandMoreDetails(page) {
  const more = page.getByText('More details', { exact: true }).first();
  if (await more.isVisible().catch(() => false)) await more.click();
}

// The clean title box isn't inside its own label, so find it from the text beside it
const cleanTitleBox = (page) => page.getByText(/this vehicle has a clean title/i).first()
  .locator('xpath=ancestor::*[.//input[@type="checkbox"]][1]')
  .locator('input[type="checkbox"]').first();

// Mileage from Facebook's page data, otherwise from the description ("175,000 kms", "175k km")
function findMileage(raw, description = '') {
  const fromData = raw?.vehicle_odometer_data?.value;
  if (fromData) return String(fromData);
  const matches = description.matchAll(/(\d{1,3}(?:[, ]\d{3})+|\d+(?:\.\d+)?)\s*(k)?\s*(?:kms?|kilomet(?:re|er)s?)\b(?!\/)/gi);
  const values = [...matches]
    .map(([, number, thousands]) => Number(number.replace(/[, ]/g, '')) * (thousands ? 1000 : 1))
    .filter((value) => value >= 1000);
  // Descriptions can mention service intervals too, so take the largest figure
  return values.length ? String(Math.round(Math.max(...values))) : '';
}

function addMileage(fields, raw) {
  const saved = fields.find((f) => f.name === 'Mileage');
  if (saved?.value) return;
  const description = fields.find((f) => f.name === 'Description')?.value;
  const value = findMileage(raw, description);
  if (!value) return console.warn('No mileage found. Add it to listing.json or type it into the form.');
  if (saved) saved.value = value;
  else fields.push({ name: 'Mileage', type: 'text', value });
  console.log(`Mileage filled in as ${value}: check it is right.`);
}

// ───────────────────────────── AUTH ───────────────────────────────

async function login() {
  const context = await openBrowser();
  const page = context.pages()[0] || (await context.newPage());
  await page.goto('https://www.facebook.com/');
  console.log('Log in in the browser window (including any 2FA). Waiting up to 10 minutes...');
  const deadline = Date.now() + 10 * 60_000;
  while (!(await isLoggedIn(context))) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for login.');
    await page.waitForTimeout(2000);
  }
  await ask('Logged in. Finish any remaining prompts, then press Enter to save... ');
  await context.close();
}

// ───────────────────────────── COPY ───────────────────────────────

// Collect every JSON object on the page that describes this listing
function findListing(blobs, id) {
  const result = {};
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.id === id) {
      for (const [key, value] of Object.entries(node)) {
        const empty = value == null || (Array.isArray(value) && !value.length);
        if (!empty && result[key] === undefined) result[key] = value;
      }
    }
    Object.values(node).forEach(walk);
  };
  for (const blob of blobs) {
    try { walk(JSON.parse(blob)); } catch { /* not JSON */ }
  }
  return result;
}

// Read every field on the form, so items and vehicles (and their different fields) both work
async function readFields(page) {
  const found = await page.locator('label, [role="combobox"]:not(input)').evaluateAll((elements) =>
    elements.map((el) => {
      const lines = el.innerText.split('\n').map((s) => s.replace(/\u200b/g, '').trim()).filter(Boolean);
      const input = el.querySelector('input:not([type=file]), textarea');
      const name = el.getAttribute('aria-label') || lines[0] || '';
      if (input?.type === 'checkbox') return { name, type: 'checkbox', value: input.checked };
      if (input) {
        const type = input.getAttribute('role') === 'combobox' ? 'typeahead' : 'text';
        return { name, type, value: input.value };
      }
      if (el.getAttribute('role') === 'combobox') {
        return { name, type: 'dropdown', value: lines.find((line) => line !== name) || '' };
      }
      return null;
    }));
  const seen = new Set();
  const fields = found.filter((f) => f && f.name && !/clean title/i.test(f.name)
    && !seen.has(f.name) && seen.add(f.name));
  const box = cleanTitleBox(page);
  if (await box.count()) {
    fields.push({ name: 'Clean title', type: 'cleanTitle', value: await box.isChecked() });
  }
  return fields;
}

// The edit page is only filled in for your own listings
async function readEditForm(page, id) {
  await page.goto(`https://www.facebook.com/marketplace/edit/?listing_id=${id}`);
  const price = textInput(page, 'Price');
  try {
    await price.waitFor({ state: 'attached', timeout: 30_000 });
  } catch {
    const shot = path.join(__dirname, 'debug-edit.png');
    await page.screenshot({ path: shot });
    throw new Error(`Could not find a Price field on the edit page. Screenshot saved to ${shot}`);
  }
  await page.waitForTimeout(3000);
  if (!(await price.inputValue())) throw new Error('Edit form is empty. Is this your listing?');
  await expandMoreDetails(page);
  await page.waitForTimeout(1000);
  return readFields(page);
}

async function copyListing(context, id) {
  const page = context.pages()[0] || (await context.newPage());

  console.log('[copy] Reading listing page...');
  await page.goto(`https://www.facebook.com/marketplace/item/${id}/`);
  await page.waitForTimeout(4000);
  const blobs = await page.locator('script[type="application/json"]').allTextContents();
  const raw = findListing(blobs, id);

  console.log('[copy] Reading edit form...');
  const fields = await readEditForm(page, id);
  if (fields.some((f) => f.name === 'Vehicle type')) addMileage(fields, raw);

  const dir = path.join(DATA_DIR, id);
  await fs.mkdir(dir, { recursive: true });

  console.log('[copy] Downloading photos...');
  const urls = (raw.listing_photos || []).map((p) => p.image?.uri).filter(Boolean);
  const photos = [];
  for (const [i, url] of urls.entries()) {
    const response = await context.request.get(url);
    if (!response.ok()) throw new Error(`Photo ${i + 1} failed to download (${response.status()}).`);
    const name = `photo-${String(i + 1).padStart(2, '0')}.jpg`;
    await fs.writeFile(path.join(dir, name), await response.body());
    photos.push(name);
  }

  const listing = {
    id,
    kind: fields.some((f) => f.name === 'Vehicle type') ? 'vehicle' : 'item',
    sourceUrl: `https://www.facebook.com/marketplace/item/${id}/`,
    copiedAt: new Date().toISOString(),
    fields,
    photos,
  };
  await fs.writeFile(path.join(dir, 'listing.json'), JSON.stringify(listing, null, 2));
  await fs.writeFile(path.join(dir, 'raw.json'), JSON.stringify(raw, null, 2));

  console.log(`[copy] Saved to ${dir}`);
  console.table(fields);
  console.log(`[copy] ${photos.length} photos saved.`);
  if (!photos.length) console.warn('[copy] WARNING: no photos found. Add them to the folder and listing.json by hand.');
}

// ──────────────────────────── REPOST ──────────────────────────────

// If a step fails, say so and carry on, so you can finish that field by hand
async function step(label, action, problems) {
  try {
    await action();
    console.log(`[repost] ✓ ${label}`);
  } catch (error) {
    console.warn(`[repost] ✗ ${label}: ${error.message.split('\n')[0]}`);
    problems.push(label);
  }
}

async function choose(page, name, value) {
  const dropdown = field(page, name);
  for (let attempt = 0; attempt < 2; attempt++) {
    await dropdown.click({ timeout: 10_000 });
    const option = page.getByRole('option', { name: value, exact: true }).first();
    const target = await option.waitFor({ timeout: 5000 }).then(() => option).catch(() =>
      page.getByText(value, { exact: true }).filter({ visible: true }).last());
    await target.click({ timeout: 10_000 });
    await page.waitForTimeout(800);
    if ((await dropdown.innerText()).includes(value)) return;
  }
  throw new Error(`dropdown did not change to "${value}"`);
}

async function fillField(page, { name, type, value }) {
  if (type === 'dropdown') return choose(page, name, value);
  if (type === 'cleanTitle') return cleanTitleBox(page).setChecked(value, { timeout: 10_000 });
  if (type === 'checkbox') return field(page, name).locator('input').setChecked(value, { timeout: 10_000 });

  const numeric = /^(price|mileage|odometer|kilomet)/i.test(name);
  const text = numeric ? value.replace(/[^\d.]/g, '').replace(/\.00$/, '') : value;
  await textInput(page, name).fill(text, { timeout: 10_000 });
  if (type === 'typeahead') await page.getByRole('option').first().click({ timeout: 10_000 });
}

// Re-read the filled form and list anything that differs from the saved copy
async function verify(page, saved) {
  const now = await readFields(page);
  const clean = (name, value) => {
    const text = String(value).replace(/\r/g, '').trim();
    return /^(price|mileage|odometer|kilomet)/i.test(name)
      ? text.replace(/[^\d.]/g, '').replace(/\.00$/, '') : text;
  };
  return saved.filter((f) => f.value !== '' && f.value !== false).flatMap((f) => {
    const actual = now.find((n) => n.name === f.name)?.value ?? '';
    const want = clean(f.name, f.value);
    const got = clean(f.name, actual);
    // Location suggestions can be worded slightly differently, so compare the suburb only
    const ok = f.type === 'typeahead'
      ? got.toLowerCase().includes(want.split(',')[0].toLowerCase())
      : want === got;
    return ok ? [] : [`${f.name}: saved "${want}", form has "${got}"`];
  });
}

async function repostListing(context, id, publish) {
  const dir = path.join(DATA_DIR, id);
  const listing = JSON.parse(await fs.readFile(path.join(dir, 'listing.json'), 'utf8'));
  const page = context.pages()[0] || (await context.newPage());
  const problems = [];

  for (const fallback of listing.kind === 'vehicle' ? VEHICLE_DEFAULTS : []) {
    const saved = listing.fields.find((f) => f.name === fallback.name);
    if (saved?.value) continue;
    if (saved) Object.assign(saved, fallback);
    else listing.fields.push({ ...fallback });
    console.log(`[repost] ${fallback.name} wasn't copied, using default: ${fallback.value}`);
  }

  if (listing.kind === 'vehicle') {
    const raw = await fs.readFile(path.join(dir, 'raw.json'), 'utf8').then(JSON.parse).catch(() => ({}));
    addMileage(listing.fields, raw);
  }

  await page.goto(`https://www.facebook.com/marketplace/create/${listing.kind}`);
  await field(page, 'Price').or(field(page, 'Vehicle type')).first().waitFor({ timeout: 30_000 });

  // Vehicle type goes first because it controls which other fields appear
  const fields = [...listing.fields].sort((a, b) => (b.name === 'Vehicle type') - (a.name === 'Vehicle type'));
  for (const f of fields) {
    if (f.value === '' || f.value === false) continue;
    // "More details" can be a toggle, so only click it when the field is hidden
    if (f.type !== 'cleanTitle' && !(await field(page, f.name).isVisible())) await expandMoreDetails(page);
    await step(f.name, () => fillField(page, f), problems);
    await page.waitForTimeout(500);
  }

  await step('photos', async () => {
    if (!listing.photos.length) throw new Error('no photos saved');
    await page.locator('input[type="file"][accept*="image"]').first()
      .setInputFiles(listing.photos.map((name) => path.join(dir, name)));
    await page.waitForTimeout(3000);
  }, problems);

  const mismatches = await verify(page, listing.fields);
  if (mismatches.length) console.warn(`[repost] CHECK THESE:\n  ${mismatches.join('\n  ')}`);
  else console.log('[repost] All saved fields match the form.');
  const empty = (await readFields(page)).filter((f) => f.value === '').map((f) => f.name);
  if (empty.length) console.warn(`[repost] Still empty on the form: ${empty.join(', ')}`);
  console.log(`[repost] Count the photos in the browser: there should be ${listing.photos.length}.`);

  if (publish && !problems.length && !mismatches.length) {
    const next = page.getByRole('button', { name: 'Next', exact: true });
    if (await next.isVisible().catch(() => false)) await next.click();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.waitForTimeout(8000);
    console.log('[repost] Publish clicked. Check "Your listings" to confirm it went up.');
  } else {
    if (problems.length) console.log(`[repost] Fill in by hand: ${problems.join(', ')}`);
    await ask('Review the form and click Publish yourself, then press Enter to close... ');
  }
}

// ───────────────────────────── MAIN ───────────────────────────────

async function main() {
  const [command, target, ...flags] = process.argv.slice(2);
  if (command === 'login') return login();
  if (!['copy', 'repost'].includes(command)) {
    console.log('Usage: node marketplace.js login | copy <id|url> | repost <id|url> [--publish]');
    return;
  }

  const id = parseId(target);
  const context = await openBrowser();
  try {
    if (!(await isLoggedIn(context))) throw new Error('Not logged in. Run: node marketplace.js login');
    if (command === 'copy') await copyListing(context, id);
    else await repostListing(context, id, flags.includes('--publish'));
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
