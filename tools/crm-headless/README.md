# Sales CRM headless sync harness

Used by the scheduled task **Sales CRM event refresh** (Riley, 12-14-2026: "I want every update to be event based and to replace any watchdog type scheduled data syncs").
Power Automate flows fire that task when the SharePoint Work Log, yard Calendar, Bids and RFPs list or the Job Analysis WIP dashboard changes, and at 7 AM Pacific for the Renewals reach-out email.

`harness.js` opens one CRM copy's own published `index.html` in headless Chromium and runs the page's own sync code once (`window.__crmHeadless`).

- **Network:** every request except the page itself is aborted, so the page cannot reach the internet.
- **Database:** the page's database is an in-memory copy loaded from `db_list` dumps. Writes are only recorded. The task then applies them with `db_write_files` and `ifVersion`, and only for leads, activity, snapshots and config/bids|booked|drydock|yard.
- **Connectors:** Maton calls the page makes are listed as NEED. The task makes those exact GET calls itself, and the harness reads the saved answers. The only non-GET call allowed is Outlook `sendMail`, and only on the real CRM.
- **User:** the stand-in user is the artifact owner with edit rights. That is the same role the page has in Riley's own browser, where these syncs used to run every 10 to 30 minutes.

Usage: `node /home/user/Sales-CRM/tools/crm-headless/harness.js <run.json>`. Output is `NEED n`, `WRITE n`, `NOCHANGE`, `NOHOOK` or `ERROR msg`, with details in `<work>/result.json`.
