# Optimus Pair

WhatsApp pairing page for Optimus Bot, in the style of knight-bot-paircode.onrender.com.

## Flow

1. Open the page, enter a WhatsApp number with country code, pick Pair Code or QR.
2. The server opens a Baileys socket with a throwaway session dir and requests a pairing code (or shows the QR).
3. Link in WhatsApp, Settings, Linked Devices, Link a Device.
4. On link, the server sends `creds.json` as a document to the linked number itself (your own DM), and also offers it as a download on the page for 10 minutes.
5. Upload that `creds.json` into the bot `session/` folder and start the bot. It connects with no phone number needed.
6. The throwaway session dir is deleted from the server after 10 minutes.

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000

## Deploy on Render (free)

New Web Service from this repo, or from a repo containing this folder with Root Directory set to this folder. Build `npm install`, Start `npm start`. Render sets `PORT` itself.

## Notes that matter

- Browser is `['Chrome', 'Android', '15']`, matching `index.js` after the 2026-12-08 view-once fix. A desktop identity would link fine but WhatsApp would only send view-once stubs to it, so `.vv` would fail.
- Numbers are NOT rejected by libphonenumber. +923701609799 is real but its 370 prefix fails validators. WhatsApp decides.
- Security: `creds.json` IS the account login. Host this on your own Render account, for your own number only. The server never logs creds, keeps them only in the throwaway dir, and deletes that dir.
