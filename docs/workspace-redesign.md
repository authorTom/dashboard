# Interface design

Homebase is a launcher. The job is to find a service and leave, so the links are
the page, and their icons are the main thing on it.

## Principles

- **Icons first.** Each service has a panel in its own colour with a large
  app-style icon on it. The interface around them stays neutral; green only
  marks focus, the current filter, search matches and drops.
- **Any icon looks deliberate.** App icons and photos fill the icon shape. Bare
  logos sit on a white or dark plate, whichever contrasts. Tiny favicons get
  their own background extended. Anything without an icon gets a lettermark.
- **Balanced colour.** Only hue and chroma come from the icon. Lightness is fixed
  per theme in the stylesheet, so no panel shouts over the rest.
- **Two views.** The grid is for launching; the list is compact and adds
  addresses.
- **Nothing depends on hover or dragging.** Every drag has a Position field
  equivalent.

## Implementation

- `public/styles.css` is the only stylesheet. Colours are declared once, as
  `light-dark()` pairs, so it needs a browser from mid-2024 or later
  (Chrome 123, Firefox 120, Safari 17.5).
- Icon analysis is `analyse()` in `public/app.js`: one 40px canvas sample per
  icon, remembered in `localStorage`. Bump `LOOKS_KEY` if its output changes.
- `public/theme.js` runs before first paint so a saved theme never flashes.
- `/api/state` is preloaded from the HTML, in parallel with the script.
- Search toggles `hidden` on existing elements and marks matches with the CSS
  Custom Highlight API, so typing never rebuilds the page.
- Hanken Grotesk is self-hosted (SIL Open Font License). The version is part of
  the filename because fonts are cached for a year; rename the files to update.

## Verification

```sh
npm ci
npx playwright install chromium
npm test
```

Tests start an isolated server on loopback port 3101 with a temporary datastore
and a random password. They never touch real data. On a fresh Linux runner use
`npx playwright install --with-deps chromium`.
