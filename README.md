# Brethren FC app

A small web app (PWA) for Brethren Football Club, a registered club in Abuja that plays a 6- or 7-a-side match every Sunday. One shareable link: players join once, say In / Maybe / Out for Sunday with one tap, and get push notifications for confirmations, cancellations and reminders. Admins run everything from `/admin.html`.

Runs free on Cloudflare: one Worker serves the pages and API, a D1 database stores the data, and an hourly cron sends the automatic reminders. All times are Abuja time (Africa/Lagos, UTC+1).

## What it does

**Players** (`/`)
- Join with name and phone number, as a club member or guest. The device is remembered, so voting afterwards is one tap.
- Optional SMS code check of the phone number, switched on by adding an SMS account (see below).
- Step-by-step guide for adding the app to the home screen and turning on notifications, for iPhone (iOS 16.4+) and Android.
- Next game, live headcount (refreshes every 20 seconds), In / Maybe / Out buttons, and a "Bringing guests?" counter (0 to 10 unnamed plus-ones, counted in the headcount and fees).
- When the game is confirmed: the match fee, the club account to pay into, and directions to the pitch.
- Latest announcements, a "send me a test notification" button, and Instagram / X links.

**Admins** (`/admin.html`, PIN protected, works on phone and desktop)
- **Dashboard**: next match with headcount, Maybes, who hasn't voted (and who has no notifications), players still needed, notification reach, the money estimate against pitch cost, who still owes match fees (with a WhatsApp reminder), no-show strikes this quarter (limit 3; players see their own count), charts of headcount and fees per match (hover or tap a column for details, or view as a table), season stats with most appearances and most no-shows, and recent admin activity.
- **Activity**: a log of every admin action (who confirmed, who marked paid, who changed settings) and every automatic reminder, plus all notifications sent and how many were delivered.
- **Game**: headcount, money estimate (In × fee, and with Maybes) against the pitch price for 1, 1.5 and 2 hours, confirm or cancel with a push (every push first shows an "Are you sure?" preview of the message and how many players it reaches), and "Share on WhatsApp" with the status ready to send.
- **Players**: search, filters (members, guests, not voted, no notifications, unverified), edit name and phone, download as CSV. Everyone who joined, their vote and guests, member or guest, phone verified, notifications on or off. Admins can record a vote for someone who answered on WhatsApp.
- **Match day**: tick who played and who paid, per game, with the total collected. Marking paid charges the fee for the player plus their guests.
- **History** (downloadable as CSV): actual attendance (ticked on match day), no-shows (voted In but didn't come), walk-ins, votes, guests brought and payments per player, and per past game.
- **Announce**: preview, then push a message to everyone, In + Maybe, In only, or people who haven't voted.
- **Settings**: kick-off time, venue, fee, pitch price per hour, payment account, Google Maps link, reminder times, players needed for 1 hour (12) and 1 hour 30 (16), drop-out alerts, and admin accounts.

**Admin roles**
- **Owner**: the `ADMIN_PIN` secret. Can do everything, including adding and removing admins.
- **Admin**: everything except managing admins.
- **Accountant**: Dashboard, Players (without phone numbers), Match day and History only. No pushes, settings or activity log.

**Automatic notifications** (times can be changed in Settings)
- Saturday 3pm: "Sunday match: are you in?" to everyone who hasn't voted.
- Sunday 9am: second reminder to everyone who still hasn't voted.
- Sunday 2pm final check: voting closes. If at least the minimum number (default 12) are In, players who aren't Out hear that the admins are booking the pitch, and admin phones get "Book the pitch, then confirm". If not, players get "we need X more" and admins get "decide today's game". The match is never confirmed automatically, because it depends on the pitch being available; the confirmation (with payment details) goes out when an admin taps Confirm.
- Answers lock as soon as an admin confirms the match, and at the latest at the final check (2pm Sunday by default, follows the "final check" setting). After that players can't change their answer in the app; admins can still change anyone's vote on the Players tab.
- Any time someone changes from In or Maybe to Out, admin phones get an alert.
- Admin phones opt in from Settings → "Turn on admin alerts".

## Setting it up (about 15 minutes, no coding)

1. **Cloudflare account**: sign up free at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up).
2. **Deploy from GitHub**: in Cloudflare go to **Workers & Pages → Create → Import a repository**, connect GitHub, pick `brethren-fc`, and click **Deploy** (leave the build settings as they are). The database is created automatically on the first deploy, and every later push to GitHub redeploys.
3. **Set the owner PIN**: in the Worker go to **Settings → Variables and Secrets → Add**, type **Secret**, name `ADMIN_PIN`, value: a PIN only you know (6+ digits recommended). Save, then redeploy.
4. **Open the app**: the link is shown on the Worker page, like `https://brethren-fc.<your-name>.workers.dev`. Open `/admin.html`, unlock with your PIN, and in **Settings** fill in the match fee, pitch price per hour, payment account and Google Maps link. Under **Admins**, add the other admins (for example the accountant) with their own PINs.
5. **Turn on admin alerts** on your own phone (Settings tab, after adding the app to your home screen).
6. **Share the link** in the WhatsApp group and with guests.

Optional: under **Settings → Domains & Routes** you can add a custom domain (for example `play.brethrenfc.com`) if the club owns one.

### SMS phone verification (optional, small cost)

Until this is set up, people join without a code. To make everyone confirm their number with an SMS code:

1. Create an account at [Termii](https://termii.com) (Nigerian SMS provider) and fund the wallet. Each code is one SMS, a few naira each (check Termii's current price).
2. In Termii, request a Sender ID (for example `BrethrenFC`), or use their default.
3. In the Cloudflare Worker, add a **Secret** `TERMII_API_KEY` with your Termii API key. If your Termii dashboard shows a different base URL from `https://v3.api.termii.com`, or you got your own Sender ID, change `TERMII_BASE_URL` / `TERMII_SENDER_ID` in `wrangler.jsonc`.

Limits are built in: 3 codes per number per hour and 10 per device per hour, so nobody can run up the SMS bill.

## Good to know

- **iPhone**: notifications only work from the home-screen app, and the home-screen app has separate storage from Safari. So iPhone users join again inside the home-screen app with the same phone number, and it links to the same player. The guide explains this.
- **WhatsApp in-app browser**: links opened inside WhatsApp can't install the app. The guide tells people to open in Safari or Chrome.
- **Push sending**: the free plan allows 50 outgoing requests per run, so pushes are sent in batches of 40 through the Worker's link to itself (`SELF` in `wrangler.jsonc`). If Cloudflare ever refuses the first deploy because of that link, delete the `services` block, deploy once, then put it back and deploy again.
- **Privacy**: only signed-up players see who's coming. Phone numbers are visible to the owner and admins, not accountants.
- **Data for a future member site**: players, votes (with guests), attendance, payments and announcements are separate tables keyed by player and game date, so a later member login can use the same database.

## Later

- **WhatsApp bot ("Brethren bot")** for people who never turn on notifications: possible with the WhatsApp Business Cloud API. It needs a Meta Business account, a dedicated phone number, and approved message templates, and Meta charges per message. Until then, admins use the "Share on WhatsApp" buttons.
- Email fallback, member login, club documents.

## For developers

```bash
npm install
echo 'ADMIN_PIN=2468' > .dev.vars
npm run dev        # http://localhost:8787
npm test           # unit tests, including push encryption checked against http_ece
```

- `src/worker.js`: API, admin, reminders (hourly cron, settings decide which hour does what).
- `src/webpush.js`: Web Push sending with Web Crypto only (RFC 8291 aes128gcm + RFC 8292 VAPID). VAPID keys are generated on first use and stored in the database, so there are no push secrets to manage.
- `src/util.js`: phone normalisation and game-date helpers.
- `public/`: the player app, admin page, service worker and icons. No build step.
