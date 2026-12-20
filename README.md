# Companion — Privacy & Safe GenAI Prototype Notes

Companion is a phone-first campus event assistant prototype built with **React**, **TypeScript**, **Tailwind CSS**, **Express**, and **@google/genai**, designed to **Philippine Data Privacy Act of 2012 (RA 10173)** principles: transparency, legitimate purpose, and proportionality.

> **Prototype Disclaimer:** Data in this demo is stored in browser `localStorage` with synthetic accounts (`@example.edu`, `DEMO-2027-XXXX`). Do **not** enter real personal data.

## What Must Move Server-Side in Production

1. **Authentication & Authorization (`src/lib/dataAccess.ts`)**
   - In production, replace `src/lib/db.ts` (`localStorage`) with a server-side database (e.g., PostgreSQL or Firestore) with authenticated sessions (HTTP-only cookies / JWT) and row-level security.
   - Re-verify caller role, committee ownership, check-in status, and `overallHeadOnly` restrictions on the server for every API request.

2. **Server-Side AI Proxy (`server.ts` → `/api/assistant/triage`)**
   - Keep `GEMINI_API_KEY` strictly server-side (`process.env.GEMINI_API_KEY`).
   - Run PII redaction, message length caps (500 chars), rate limiting, and prompt-injection delimiters server-side before forwarding to Gemini.
   - Keep `store: false` on Gemini calls and log **metadata only** (timestamp, status code, latency) — never user chat messages, PII, or safety report content.

3. **Audit Log & Retention Jobs**
   - Write immutable metadata-only audit entries (`WHO / WHAT / WHICH / WHEN`) in server storage.
   - Schedule `runRetentionPurge` as a daily cron job (chat 30 days, tickets 90 days, check-ins & docs 1 year, safety reports de-identified, audit log 1 year).

4. **Verifiable Document & QR Signing**
   - Replace the demo signing key with a server-held secret HMAC key stored in environment secrets.

## Automations

- **Schedule changes → Google Calendar** (Activepieces): see [`docs/automation-google-calendar.md`](docs/automation-google-calendar.md).
