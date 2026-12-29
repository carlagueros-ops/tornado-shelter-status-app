# Tornado shelter check

A dark page that finds your location and shows, in big letters, whether a National Weather Service warning is in effect there: **no weather warning**, **weather warning**, **tornado watch** or **shelter in place**. It can also send a phone notification when a shelter warning is issued.

It is a backup, not your only alert. Keep your phone's emergency alerts on. US and its territories only.

## Files

- `index.html`, `alerts.js`: the page and its warning rules
- `notify.js`, `sw.js`: turning notifications on, and showing them
- `worker/`: the Cloudflare service that checks the weather every minute and sends notifications
- `wrangler.jsonc`: Cloudflare settings

## Turning notifications on

Notifications need the Cloudflare service; on GitHub Pages the page works without them. In the Cloudflare dashboard, create a Worker by importing this repository, keep the name `tornado-shelter-status-app`, and deploy. No keys or settings are needed. Then open the `workers.dev` address it gives you. On iPhone, add it to the Home Screen first.

The service stores, for each phone that signs up, its push address, its last location (to about 100 m) and the nearest town. "Turn off" deletes them. Up to 20 phones can sign up.

## Development

`npm install`, `npm test`, `npm run dev`. Add `?test=shelter` (or `warning`, `watch`, `clear`) to the address to preview a screen.
