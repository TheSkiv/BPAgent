# PortSystem — handoff (written 2026-11-12, about 09:20)

For the next session working on `C:\PortSystem`. Read `C:\BPA\CLAUDE.md`, `CLAUDE.md`,
`SECURITY.md` and `KIPIS_skills\RULES.md` first; they are binding. This file only says where the
work stands. `ROADMAP.md` has the detail of every item named here (S9, S22–S32).

## The goal

The owner (one user, often remote on a phone) wants PortSystem to run with as little
interaction as possible. Target: the operator only presses **Pateikti** in KIPIS, presses
**Send** and **Print documents** on the dashboard, and types the KIPIS **MFA code** when asked.
The direction set on 2026-11-11 is a browser-based truck desk that also replaces Avilda for CMRs
and keeps a year of truck logs.

Hard limits that do not change:
- Automation goes up to `Saugoti`. `Pateikti` and `Anuliuoti` are human-only, always.
- `Šalinti` only for PortSystem's own `Ruošiamas` drafts, through the routes Rule 7 lists (daily
  cleanup, "Delete all now", the finished-trucks button S25, `POST /prk/delete`).
- Mail is sent only on the operator's Send (D11). No PRK PDF copies on disk (D10); CMRs and
  stamped waybills are made in memory too (the CMR register keeps the data to redraw them).
- Never print or commit `.env` or `credentials\`. No new npm packages without asking.
- Push only when the owner says "merge and push".

## State right now (2026-11-12 09:20)

- **Branch:** `prk-autonomy`, **25 commits ahead** of `origin/prk-autonomy` (`d0df426`). Latest
  `d13e4fa`. **Nothing is pushed.**
- **Uncommitted, leave alone:** `config/cargo.xlsx`, `config/confirmed_senders.json`,
  `config/owners.json`, `config/senders.xlsx` (the running system edits these), untracked
  `config/lots.json`, `config/lot_marks.json`, `.claude/worktrees/`, and this file.
  `config/cmr.json` IS tracked (seeded from the owner's CMRs; printing updates it — commit those
  changes only with the owner's OK).
- **Server:** running on port 3001 under the restart loop (`start-portsystem.cmd`).
- **KIPIS needs the MFA code:** at 08:00 the server opened KIPIS and typed the login; KIPIS asked
  for the code and nobody has entered it — session `error` since 06:01 UTC. Six of today's trucks
  are `ready` and wait for it (MOB412, MLL365, KRE376, EZV710, MOB153; JCV034 was cancelled — its
  važtaraštis was cancelled by Linas Agro). Only the owner
  can type the code, in the KIPIS window on the office PC.
- **Desk at 09:15:** the six above, KPN387//NH791 (new sender `ops1@balticfert.com` to confirm),
  MML743//SN216 (draft, waits for Pateikti), LLE718 (submitted, waiting to load) and four trucks
  "from KIPIS" (colleagues' PRKs: AC0878IB, LOZ024, JML150, BO9077ET).

## How to run and restart

- The server runs under `start-portsystem.cmd`: `node --use-system-ca src/server.js`, restarted 10 s
  after it stops. Output: `server.log`, `server.err` (appended, no timestamps except start/stop).
- **To load new code:** stop only the node process and let the loop restart it:
  `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'src/server.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`
  then wait until `GET /kipis/status` says `main` (about 20–75 s).
- **If the loop itself is not running:** start it through Explorer so it does not belong to the
  Claude session (a loop started with `Start-Process` from a session died with the session on
  2026-11-11 and looked like a crash):
  `& explorer.exe "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\PortSystem.cmd"`
- A restart closes the KIPIS window; during 08:00–18:00 the server reopens it and types the login
  (`KIPIS_AUTO_OPEN=false` disables). Usually no MFA code; today it asked.
- **Do not restart while a truck is `filing` or a submitted truck waits for Send** (check the day
  files for `"state": "filing"` first).
- The KIPIS sync (S32) runs on the first shift tick after a start — expect a burst of status
  updates in the log right after a restart.
- Stop everything on purpose: `stop-portsystem.cmd`.

## What was built 2026-11-11 (all committed; detail in ROADMAP.md)

| Item | What |
|---|---|
| S22 | Dispatch-email window shows the text at once; PDF + inbox check follow, Send waits |
| S23 | Dark theme + Lithuanian UI, corner switch (`public/i18n.js`, English text is the key) |
| S24 | Updated order tables no longer double a closed truck; same sender + same subject = same truck |
| S25 | "Delete these": our leftover drafts for trucks finished on a colleague's PRK (Rule 7 amended) |
| S26 | Dispatch emails carry the BPA signature + logo (HTML + text, logo inline) |
| S27 | Release number stamped on the važtaraštis PDF (new dep **pdf-lib**); Helm "Release N", Yara "Inv. / DL / Kont." |
| S28 | **CMRs printed by PortSystem instead of Avilda** (new dep **@pdf-lib/fontkit**): `src/core/cmr.js`, `cmrPdf.js`, `config/cmr.json`, register `data/cmr_register.jsonl`, page `/cmr.html` |
| S29 | Print pack (CMR/VZT × Ro-Ro 5 / KKT 1, PRK × 1 / bulk 2), CMR attached to KKT emails, **truck log** `/log.html` (a year, CSV) |
| S30 | **Print step**: Email → Print → Done; automatic closes stop at `to_print` (trucks created ≥ 2026-11-11 14:00 UTC) |
| S9  | **Bulk**: Order → Gate pass → **Weight** → PRK → Print → Done; `POST /order/loaded-weight`, `orderStore.isFileable` |
| S31 | **Cancel** button for trucks that are not real orders |
| S32 | **Desk matches KIPIS** (`src/core/kipisSync.js`, every 10 min 08–18) + **truck swap** on an updated LAV…PackSlip |

Seen live: S22, S23, S26 (look approved), S25 (owner pressed it), S28 (TEST CMRs, removed), S29
pack, S32 sync (157 PRKs, desk = KIPIS). **Not yet seen with a real truck:** a CMR printed for real,
the Print step closing a truck, a bulk weight entered → PRK, a KKT email with the CMR attached,
the truck-swap rule on a real updated waybill.

## Open — next in order

0. **Release book (S34, built and committed 2026-11-12 as `12b72b9`; branch 27 ahead).** Helm's
   release emails feed `config/releases.json`; Balticfert works through it. Waiting on the owner:
   confirm lot 260723-001481-L (ADAROSE, MAP 11-52) as Helm's, then "Try again" on KPN387//NH791.
   Note each restart closes KIPIS and may need the MFA code again — restart only when needed.
   S35 (same day): KPN387's "Try again" now asks to confirm Helm for that lot and files; failed
   trucks show only Try again + Cancel; every truck opens its own email (by message id).
   Committed as `e9b475c`. S36 (same day): a reply withdrawing an order ("laiškas ne jums", …)
   cancels its truck — committed as `6844cbb`; branch 29 ahead of origin, nothing pushed.
   S37 (same day, owner): **no truck is made from a KIPIS PRK without an order email** (the 12
   "from KIPIS" trucks were cancelled); a truck closed while our own PRK is still a draft is done,
   not "to print". The "Desk at 09:15" list above is out of date on this point. Committed as
   `2fe3491`; branch 30 ahead of origin, nothing pushed. Then (owner): the "waiting for the truck
   to load" rows are gone from the desk — a done truck stays in Done. Committed as `626b3b4`;
   branch 31 ahead of origin, nothing pushed.

1. **Email intent, steps 2–3 (S33).** Step 1 (fixed rule: Linas Agro's cancelled važtaraštis
   cancels the truck) is built and committed (`fd58388`; branch now 26 ahead). Next: an evaluation set
   of labelled real emails from the stored mail; then one-email-per-call extraction (today
   gpt-4o-mini, 10 emails per call) with an intent field, a stronger model and an evidence quote;
   automatic only when safe, else a card. A different provider would be a new disclosure — the
   owner's decision.
2. **A KIPIS session cookie is written to `server.err`** (a Playwright error dump includes the
   request headers). SECURITY.md §1: no session data in logs. Find which error path prints the
   request (`server.err` near "user-agent / cookie") and strip headers before logging. The cookie
   expires with its KIPIS session; tell the owner, do not repeat its value.
3. **S12. Driver check-in and plate change (A16 + A20).** Needs daytime testing with real trucks.
4. **S17.** A hand-filed PRK that is submitted but not loaded closed the order — now largely covered
   by S32 (it stays on the desk as "waiting to load"); confirm with the owner and close the item.
5. **S13. Trust a whole company domain** — owner's decision (senders can be forged).
6. **S14 remainder.** File from the order record instead of the Excel row (`findRowByPlate`) — also
   what blocks a bulk truck ordered yesterday from getting its weight today (S9 limit).
7. **S15 / D5. Browser login for staff.** The server listens on the LAN with no login.
8. **Backup:** everything lives on this PC's disk (about 50–100 MB a year); the owner was offered a
   nightly copy to `Y:` and has not answered.
9. **npm audit** lists high/critical issues in packages that were already installed (express's
   body-parser/proxy-addr, mailparser/nodemailer, xlsx, …) — none from pdf-lib. Not looked at.

## Waiting on the owner

- Type the KIPIS MFA code (today, 2026-11-12, since 08:01).
- Confirm sender
  `ops1@balticfert.com` (KPN387//NH791, "Release 293226 MAP 11-52") if it is a real client.
- Helm's CMR sender details (box 1) — type once on the first Helm CMR.
- Ro-Ro loading place on the CMR was set equal to KKT's (Minijos 180) from his LNV103 example —
  correct it once in the CMR window if Ro-Ro loads elsewhere.
- Nightly backup to `Y:` — yes/no.
- "Merge and push" when he wants the 25 commits on GitHub.

## Things that bit me — avoid repeating

- **2026-11-11 11:38 outage was not a crash:** the restart loop had been started with
  `Start-Process` from a Claude session's shell and died with the session. Start it via Explorer.
- **Times are UTC in the data, local (UTC+2) on screen.** `PRINT_STEP_FROM` was first set to 15:00
  UTC thinking local time — the Print step did not apply; caught by a test.
- **Test state rules on a throwaway copy:** `DATA_DIR=<scratch dir>` makes `orderStore` use another
  folder (`print-step-test.js`, `bulk-weight-test.js`, `sync-dryrun.js` patterns). The KIPIS sync
  was dry-run on a copy of the day files before running live — it found two bugs.
- **Commit messages with double quotes break in Windows PowerShell 5.1** (`git commit -m @'…'@`
  splits at the quotes). Write the message to a scratch file and use `git commit -F <file>`.
- **Backticks and backslashes in `node -e "…"` under the Bash tool get eaten**, and `return` is not
  allowed at the top level of `node -e`. Write a script file in the scratchpad.
- Never rewrite files with PowerShell `Set-Content` (Lithuanian characters break). `server.log`
  read through PowerShell needs `-Encoding UTF8`.
- Files have mixed line endings; edit scripts normalise `\r\n` → `\n` and write back as found.
- **Test data you create in real files must be removed:** TEST CMRs went into
  `data/cmr_register.jsonl` (removed after each test) — use `remember: false` so `config/cmr.json`
  is not touched.
- **pdfjs-dist** (via pdf-parse) needs `standardFontDataUrl` with forward slashes and a trailing
  `/` on Windows; it is ESM — load it with `import()`.
- **The built-in browser pane is ~446 px wide** — use Claude in Chrome (the owner's Chrome) for
  dashboard checks; resize to 1366 px to check Lithuanian text fits (it is longer than English).
- Each order id starts with its day (`2026-11-11-015`); order-store functions that take an id find
  the right day file; `listOrders` takes a date. `emailCache.getEmailData(plate, date)` reads a
  given day.
- An automatic job is skipped while the operator has clicked in the KIPIS window in the last
  3 minutes (`autoBlocked`).
- The owner's standing instructions: drive tests yourself, ask only for the MFA code; when unsure
  whether a draft is needed, leave it for the 2-day cleanup; update `ROADMAP.md` in the same turn
  as a change; ask before changing anything that is a rule or a decision of his; commit after each
  finished piece when he says so.

### 2026-11-12 (later)

- **S38 committed** as `d295891` (urea: Lithuanian case endings in the release match; 500 kg bags).
- **S39, new bagged-cargo loading instructions** (owner's wording, with diacritics), in
  `DEFAULT_INSTRUCTIONS` and the BB rows of `Instructions/Instructions.xlsx`. The lookup now picks
  the row whose Cargo Type fits (bagged GMOP got the Bulk row's blank text). The xlsx rows take
  effect at once; the code default needs a server restart.
- **S39 committed** as `5d6d1b3`; the server was restarted for it (KIPIS logged back in with no MFA).
- **S40, the "Check by hand" list removed** (box, toast, button, `/gmail/missed/clear`). The
  one-at-a-time re-read stays; an email still not read is only a `server.log` warning. The
  dashboard part works on a page refresh. The server part (it stops writing
  `data/mail_missed_<date>.json`) takes effect at the next restart; the running server still
  writes that file, which nothing reads now.
- **S41, our draft goes by itself when a colleague submits their own PRK** (owner). The KIPIS sync
  (`kipisSync.applyKipisList`) hands the truck the colleague's PRK (`orderStore.supersedeDraft`;
  ours kept in `order.ourDraft`) and moves an open truck on to Email (Print for bulk). Then it runs
  `prkDelete.sweepFinished` by itself. A replaced draft never moves or cancels its truck.
  Rule 7 is amended. Live 12:12: four trucks matched; their drafts had already been deleted by
  people (recorded "not in KIPIS"). Server restarted twice (no MFA needed). Dry-run script:
  `s41-test.js` in the session scratchpad.
- **S40 and S41 committed** as `0324815` and `f9f5a6c`.
- **S42, the PRK as its own PDF in the Print step.** Two buttons, Važtaraštis / CMR and PRK
  (`/order/print-pack?part=…`). Done once every part is opened (`order.printedParts`; bulk needs
  the PRK only). Server restarted; not committed yet.
- **S42 committed** as `3342d39`.
- **S43, one KIPIS check.** "Spotting your Pateikti" merged into the KIPIS sync: the sync now moves
  Pateiktas → submitted and annulled → cancelled. It runs after a Pateikti and every 5 min. The
  dashboard row is "Following KIPIS". `prkWatch.js` is unused. Server restarted; not committed.
