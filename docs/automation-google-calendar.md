# Automation: schedule changes → Google Calendar (Activepieces)

When an Overall Head saves a schedule change in **Event Setup**, or an approved Head change, an assistant preview card or a version restore is applied, Companion updates a Google Calendar. Participants can subscribe to that calendar and always see the current room and time.

```
Companion (browser) ──POST /api/automation/calendar-sync──▶ Companion API on Vercel
   public schedule fields only            validates, redacts, builds Calendar events
                                                         │
                                                         ▼
                                    Activepieces webhook flow ──▶ Google Calendar API
```

## What is sent, and what is not

| Sent | Never sent |
|---|---|
| Segment title, start and end time, room, speaker | Tech notes, Wi-Fi, budgets, any internal field |
| Event name, date, venue | Participants, staff, tickets, emails, student IDs |

The server also redacts any email, phone number, student ID or QR code that someone typed into a title, room or speaker field. The Activepieces webhook URL lives only in Vercel's environment variables, never in the browser.

Each schedule segment gets a fixed Google Calendar event ID, so sending the same segment twice updates the same calendar entry instead of making a duplicate.

## Setup (about 15 minutes)

### 1. Make the calendar

1. In Google Calendar: **Settings → Add calendar → Create new calendar**. Name it after the event, e.g. *Companion Demo Week 2027*.
2. Open the new calendar's settings → **Integrate calendar** → copy the **Calendar ID** (looks like `…@group.calendar.google.com`).
3. To let participants see it: **Access permissions for events → Make available to public**, then share the public URL or iCal link. (Only the schedule is in it.)

### 2. Build the Activepieces flow

In Activepieces, create a new flow:

1. **Trigger: Webhook → Catch Webhook.** Copy the webhook URL it shows. Use the live URL, not the one ending in `/test`.
2. **Add step: Loop on Items.** Items: the trigger's `body.upserts` (pick it from the data selector: `{{trigger.body.upserts}}`).
3. **Inside that loop, add: Google Calendar → Custom API Call.** Connect your Google account when asked.
   - Method: `POST`
   - URL: the loop item's `insertUrl` (data selector, e.g. `{{step_1.item.insertUrl}}`; the step name may differ)
   - Body (JSON): the loop item's `resource`
   - Step settings: turn on **Continue on failure**. (This call fails with 409 when the event already exists. That's expected, and the next step updates it.)
4. **Still inside the loop, add a second Google Calendar → Custom API Call.**
   - Method: `PUT`
   - URL: the loop item's `updateUrl`
   - Body (JSON): the loop item's `resource`
5. **After the loop (outside it), add another Loop on Items.** Items: `{{trigger.body.deletes}}`.
6. **Inside it, add Google Calendar → Custom API Call.**
   - Method: `DELETE`
   - URL: the loop item's `deleteUrl`
   - Turn on **Continue on failure** (deleting an already-deleted event returns 410).
7. **Publish** the flow.

Tip: before publishing, press **Sync whole schedule now** once (step 4 below) while the trigger is in test mode. Activepieces then has a real sample to pick fields from.

### 3. Tell Companion where the flow is

In Vercel: **companion-v2 → Settings → Environment Variables**, add for Production (and Preview if you want):

| Name | Value |
|---|---|
| `ACTIVEPIECES_CALENDAR_WEBHOOK_URL` | The webhook URL from step 2.1 |
| `GOOGLE_CALENDAR_ID` | The Calendar ID from step 1.2 (leave unset to use your main calendar) |

Then **Deployments → latest → Redeploy** so the function picks them up. Treat the webhook URL like a password: anyone who has it can post to your flow.

### 4. First sync and test

1. Open Companion, **View as → Andrea (Overall Head) → Event Setup**.
2. In **Google Calendar sync**, press **Sync whole schedule now**. You should see `Sent to Google Calendar: 8 updated, 0 removed.`, and the 8 segments appear in the calendar.
3. Change one segment's room and **Save**. The calendar entry updates within a few seconds.
4. Delete a segment and save (wait out the 10-second Undo). It disappears from the calendar.

If the sync card says *Google Calendar sync is not set up*, the Vercel variable is missing or the app wasn't redeployed.

## Limits of the prototype

- Companion's data lives in each browser. Changes sync from whichever browser makes them, and a **Reset demo data** does not clear the calendar. Press **Sync whole schedule now** after a reset; segments that no longer exist must be deleted by hand.
- The API has no server-side sign-in yet. Anyone who finds `/api/automation/calendar-sync` could post schedule entries to your calendar. Inputs are validated, capped at 60 segments and rate-limited, but production must require an Overall Head session on this endpoint.
- Times are Asia/Manila, matching the app.
