# KIPIS RULES — read before ANY KIPIS automation

These rules are absolute. They apply to every KIPIS document type (PRK, PVZ, BDK, VZT and any
other), to every skill in this folder, to every automated run, and to every AI check.
Read this file **before** driving KIPIS. If a rule conflicts with an instruction, the rule wins.

---

## RULE 1 — Never press "Pateikti". Humans only.

**The machine must never click the `Pateikti` (submit) button.** Not in automation, not in a
skill, not in a "just this once" run, not when a task says the order is ready.

`Pateikti` is the final, legally-binding submission of a customs document. Only a human may
press it, after reviewing the document on screen.

Automation may go **up to and including `Saugoti`** (save), which creates a reviewable draft.
That is the hard boundary:

```
fill form  →  Saugoti (save draft)   ✅ automation allowed up to here
           →  Pateikti (submit)      ❌ HUMAN ONLY — never automate
```

Concretely this means:
- Never write a selector, click, keypress, or script that targets `Pateikti`.
- Never instruct a sub-agent or skill to "submit", "confirm", or "finalise" a KIPIS document.
- If a flow appears to require `Pateikti`, stop and hand back to the human instead.
- Run every KIPIS automation inside `withAutomation()` (`safePage.js`): the in-page guard that
  cancels Pateikti clicks is armed only then. Outside a run the operator can press `Pateikti`
  in the automation's own browser window (operator, 2026-11-10 — the always-on guard blocked
  the human too).

*Direction set by the operator 2026-11-10 (not yet in force):* move step by step towards the
machine pressing `Pateikti`, with the human check moving to the dispatch email — the email is
what lets the terminal load a truck. Until the operator explicitly changes this rule, Rule 1
stands as written.

## RULE 1a — PTA `Patvirtinti`: only on the operator's dashboard click

*Owner decision 2026-12-08 ("Automation, on your click"), for the container Smeltė → Ro-Ro workflow
(`workflows/container-smelte-to-roro.md`).* Accepting a carrier's PTA (Pavedimai konteinerių
perdavimui → tick → `Patvirtinti`) is the one confirmation automation may press, and **only**
when the operator presses "Accept PTA … in KIPIS" on the Containers page (with its confirm box).
Never on a timer, never from the mail check, never chained after another step, never for a PTA
the operator did not pick. Code: `KIPIS_skills/Container/containerKipis.js` `acceptPta`, called
only from `POST /containers/:id/pta/:number/accept`. It runs inside `withAutomation()`; the
Pateikti guard stays armed, and `Pateikti` / `Anuliuoti` stay human-only (Rules 1 and 7).

## RULE 2 — Saugoti is the automation boundary

`Saugoti` saves a draft the operator can open, check, submit and print. Saving is safe and
reversible: a wrong draft can be deleted. Treat reaching a correctly-filled, saved draft as
"done" for automation purposes.

## RULE 3 — Verify before you save

Before pressing `Saugoti`, the filled form must be checked against the source order data
(plate, cargo, weight, instructions, payer, terminal). Report mismatches; do not silently
save a form you could not verify.

## RULE 4 — Never invent data

Every value typed into KIPIS must come from a real source: the orders Excel, the source email,
`cargo.xlsx`, `Instructions.xlsx`, or the live BPA stock API. If a required value is missing,
stop and raise it as a human task. Never guess a plate, weight, cargo or document number.

## RULE 5 — Record every step

While filling a document, record each step taken (page, selector, action, value) so the run can
be replayed and turned into a deterministic, non-AI algorithm. Steps go in the document type's
`steps.md`.

## RULE 6 — One document at a time, idempotent

Never double-file. Before creating a document for a truck, check whether one already exists
(local `doneTracker` and, once available, the KIPIS document ledger). Skip rather than duplicate.
In KIPIS's Kroviniai table a truck already filed shows as `Autotransportas <plate>` with a recent
last document of **any** type — PRK, or VZT/KDA once it is submitted and loaded.

**Earlier trips do not count (operator, 2026-11-11).** A document dated *before the order's own
day* that shows the truck already loaded — a VZT/KDA, or a PRK that is Atliktas / Užbaigtas /
Anuliuotas — belongs to the truck's earlier trip and does not block a newer order. A document
from the order's own day, and an earlier-day PRK that is still Ruošiamas / Pateiktas /
Patvirtintas (pre-made for this truck), still block. Accepted cost: an order re-sent the day
after loading gets an unneeded `Ruošiamas` draft, which a person sees before Pateikti and the
2-day cleanup deletes.

## RULE 7 — Deleting documents: `Šalinti` yes, `Anuliuoti` never

Removing a document is destructive and gets its own boundary, mirroring Rule 1:

```
Ruošiamas (never submitted)  →  Šalinti (delete)    ✅ automation allowed, under the limits below
Submitted / Pateiktas        →  Anuliuoti (annul)   ❌ HUMAN ONLY — a live customs document
```

`Šalinti` may only be used when **all** of the following hold:

1. The document is in **`Ruošiamas`** status — never one that has been submitted. Checked in the
   PRK list **and** on the opened document's header right before the click.
2. **PortSystem created it** — its PRK number is on an order whose history shows PortSystem
   saved it ("PRK draft saved"). A PRK merely found in KIPIS and recorded on an order was made by
   a person: never delete a document a human made by hand.
3. **Automatic daily run:** the order it belongs to is **2 or more working days old** (Mon–Fri;
   and at most 30 calendar days). A PRK is always for today or tomorrow, so a draft whose order
   is two working days old and still Ruošiamas was not used; the daily run never touches today's
   or yesterday's drafts, and a Friday draft stays until Tuesday (owner, 2026-11-16: Friday's
   drafts for Monday's trucks were deleted on Monday morning).
   **The operator's "Delete all now" button** also takes today's and yesterday's unsubmitted
   drafts (operator, 2026-11-10) — its confirmation says so, including that drafts for trucks
   still waiting for Pateikti go too.
   **The operator's "Delete these" button for finished trucks** (operator, 2026-11-11) takes a
   draft of any age, today's included, only when its order is `done` **and** the truck's
   dispatch email is known to have gone out (sent from the dashboard, or the terminal's copy
   closed the order). This is the case where a colleague filed their own PRK for a truck
   PortSystem had already drafted. The order stays `done`; the KIPIS reason says the cargo was
   filed on another PRK.
   **Automatic, a colleague's PRK for the same truck** (owner, 2026-11-12, S41: "If you see the
   same plates with status after Pateikti was pressed — delete our own draft and move the truck
   in the dashboard to the next stage"). The KIPIS sync (every 10 min in the shift) takes a draft
   of any age, today's included, when KIPIS lists **another** PRK for the same plates, created on
   or after the order's day, with a status after Pateikti (Pateiktas, Patvirtintas, Atliktas,
   Užbaigtas). The order then carries the colleague's PRK. An open truck moves on: to Email, or
   Print for bulk, or done / to print if already loaded. A done truck stays done. The sync also
   deletes the finished-trucks button's drafts by itself. Our draft is still re-checked as
   Ruošiamas right before `Šalinti`. The colleague's PRK is never touched.
4. **Approved in advance by the operator** (2026-11-10): the server runs this cleanup by itself
   once a day — no button to forget. The dashboard's *Run cleanup now* runs the same rule. Only
   this cleanup, the finished-trucks button (`POST /prk/cleanup-finished`, 2026-11-11), the KIPIS
   sync's sweep of the same drafts (S41, 2026-11-12) and `POST /prk/delete` (one draft, by
   number) may click `Šalinti`.
5. Every deletion is written to the audit log `data/prk_deletions.jsonl` (document, plate, order
   id, status before/after, timestamp); failures too.

The click itself follows steps.md "Safe selection procedure": derive the `:1:` sibling of the
visible `Pateikti` and click it only if its label is exactly `Šalinti` — same in the
confirmation dialog.

If any of the five cannot be established, do not delete — leave it and raise a human task.
Never click `Anuliuoti` under any circumstances.

## RULE 8 — Amending: drafts yes, submitted documents never

```
Ruošiamas (never submitted)  →  amend + Saugoti   ✅ automation allowed
Submitted / Pateiktas        →  any edit          ❌ HUMAN ONLY
```

Automation may change a document (e.g. correct the plates when the driver arrives with a
different trailer) only while it is in **`Ruošiamas`** status. Check the status on screen
before editing. If the document is already submitted, do not touch it — raise a human task
naming the document, the plates on it and the plates the driver gave. (Operator decision
2026-11-09.)
