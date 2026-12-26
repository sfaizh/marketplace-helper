# Marketplace Relister

A Playwright script that saves one of your own Facebook Marketplace listings to a local folder, then fills in a new listing from that copy.

> **Note:** Facebook’s terms restrict automated access. This is intended only as a helper function to populate data followed by manual submission. Duplicate listings are a particular risk, so don’t run it in bulk. Use it at your own risk.

## Requirements

- Node.js 18 or later
- Playwright 1.51 or later

## Setup

```bash
npm install playwright
npx playwright install chromium
```

## Usage

### 1. Log in (once)

```bash
node marketplace.js login
```

Log in by hand in the browser window, including any 2FA, then press Enter in the terminal. The session is saved in `.fb-profile/`.

### 2. Copy a listing

```bash
node marketplace.js copy <listing id or url>
```

This saves the listing to `listings/<id>/`:

| File | Contents |
|---|---|
| `listing.json` | Fields used to repost (safe to edit) |
| `photo-01.jpg`, … | Downloaded photos |
| `raw.json` | Data read from the listing page |

It works only on your own listings. Running it again overwrites your edits to `listing.json`.

### 3. Repost

```bash
node marketplace.js repost <listing id or url>
```

This fills in the form and waits for you to click **Publish**. Before you do:

1. Check every field and the photos, even if no errors were reported.
2. Delete the old listing in another tab.
3. Click **Publish**, then press Enter in the terminal.

Adding `--publish` clicks Publish automatically if no problems are detected.

## Editing `listing.json`

`kind` is `item` or `vehicle` and decides which form is used. Each entry in `fields` has a `name` matching the form label, a `type` (`text`, `dropdown`, `typeahead`, `checkbox` or `cleanTitle`) and a `value`.

```json
{ "name": "Exterior color", "type": "dropdown", "value": "Blue" }
```

Empty values are skipped, apart from the vehicle fallbacks below.

## Vehicle fallbacks

| Missing field | Fallback |
|---|---|
| Exterior color | Black |
| Interior color | Black |
| Clean title | Ticked (also applied if saved as `false`) |
| Mileage | Listing page data, then the description |

**Check these before publishing.** The clean title box states that the vehicle has no significant damage or persistent problems. Change the colour and title defaults in `VEHICLE_DEFAULTS` in `marketplace.js`.

## Troubleshooting

Facebook changes its page layout often, and copy or repost may miss some fields. Vehicle colours, the clean title box, mileage and descriptions are worth checking closely.

| Message | What to do |
|---|---|
| `✗ <field>` | Fill that field by hand |
| `CHECK THESE` | Compare the listed values with the form |
| `Still empty on the form` | Fill in any that you need |
| `Not logged in` | Run `login` again |

