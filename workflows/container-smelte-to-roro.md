# Workflow — containers from Smeltė to the Ro-Ro terminal (non-EU cargo, on a flatrack)

*Set by the owner 2026-12-08. Recordings: `data/recordings/2026-12-07T15-05-31_Konteinerio-pergabenimas`
and `2026-12-08T08-07-02_Konteinerio-pergabenimas-pabaiga`. Dashboard: **Containers** page
(`public/containers.html`). Code: `src/core/containerFiles.js`, `src/routes/containerRoute.js`,
`KIPIS_skills/Container/containerKipis.js`, the `/containers/...` KIPIS endpoints in `src/server.js`.*

A sea container (usually Yara fertiliser on MSC, sometimes Hapag-Lloyd) arrives at the Smeltė
container terminal. A truck carries it on a flatrack to our Ro-Ro terminal, where it is emptied
**without taking it off the flatrack**. The goods go into the Ro-Ro warehouse and the empty
container goes back.

## One file per BL

- The mail check (the dashboard's mail button, `gmailRoute`) also runs `containerFiles.scan()`
  on terminal@bpa.lt. The scan is read-only.
- An email of the last 7 days whose subject names a carrier BL (MEDU…, HLCU…, MAEU…) shows up
  under **"Found in mail"**. Nothing runs for it until the operator presses **Track this BL**
  (or **Not ours**). Typing the BL in the page opens a tracked file directly.
- For every open file, each email that names the BL or one of its containers is read once,
  oldest first:
  - **Containers:** taken only from an email that names the BL, from the carrier's Arrival
    Notice, or from the BL scan.
  - **Truck plates:** a line like `MEDU5906388: volvo/NEM941/UM277, Name (+370…)`. A later
    email's plates win, but plates typed by hand are kept.
  - **PTA numbers:** `NNNNNN-NNNNNN-PTA`.
  - **Attachments:** every named document is saved to the file and opens or downloads from
    the page.
  - **BL scan:** a PDF named after the BL, or containing "BL" / "waybill", is OCR'd for the
    shipper, consignee, containers, pallets and kg. A shipper or consignee is taken only from
    a line that names a company (AS, UAB, OY, NV/SA …); otherwise it is left empty for the
    operator.
  - **Arrival Notice** (MSC `ArrivalNotice_<BL>.pdf`): gives the ETA, the vessel and voyage,
    and each container's kg. A typed ETA is kept.
- **ETA:** the carrier's sites were checked on 2026-12-08:
  - MSC's API needs company onboarding.
  - msc.com answers an automated browser with 403.
  - Hapag-Lloyd's API needs registration.
  - Neither carrier has an MCP.

  So the ETA comes from the Arrival Notice, or the operator types it. **Track this BL** (owner,
  2026-12-08): Playwright opens the carrier's tracking page in a tab of PortSystem's browser,
  rejects the cookies, pastes the BL, presses Enter and reads the result. That is "Discharged from
  Vessel" at Klaipėda if the vessel has arrived, otherwise the POD ETA. Verified on MEDUJW175452:
  discharged 2026-12-06. A typed ETA is kept. If the site refuses or the read fails, the ETA field
  is focused for typing. MSC only for now; Hapag-Lloyd's page is not built.
- **Red:** a container with no plates once the ETA date has come.

## Per container (one by one), the page's "Next" column

| # | Step | Who |
|---|---|---|
| 1 | Plates arrive by email (or typed) | mail check |
| 2 | PTA arrives from the carrier | mail check |
| 3 | **Accept PTA in KIPIS**: tick, then `Patvirtinti`, then save the print to the file, then read each container's BDK number `<carrier's BDK>/<Eilės Nr>` (PTA → Susiję dokumentai → BDK → Kroviniai, read-only). There is no button of its own (owner, 2026-12-08) | operator's click → automation (RULES.md **Rule 1a**) |
| 4 | **Make Title Page**: one per BL, listing every container with its BDK number (owner, 2026-12-08). Copy of the Nitrabor template (`titlePage.renderContainerTitlePage`). It is refused while a container has no BDK number (type it in the row if the read failed). A container added later shows "Not on the Title Page — make it again" | operator's click on the BL |
| 5 | Loading PRK (Autotransportas pergabenimui, PVZ draft generated), up to `Saugoti` | shift timer, or "Fill now" |
| 6 | Operator checks it in KIPIS and presses **Pateikti** | human only |
| 7 | **Email customs** (lub0@lrmuitine.lt) with the PRK numbers | operator's Send |
| 8 | **Email Ro-Ro**: which container on which truck, "iškrauti nenuimant nuo platformos" | operator's Send |
| 9 | **Make CMR** per truck: sender and consignee from the BL, Klaipėda Smeltė → Ro-Ro | operator's click |
| 10 | Container at Ro-Ro (confirmed by phone) → **Unloading PRK (Iškrovimo PRK)**, up to `Saugoti` | operator's click → automation |
| 11 | Operator presses **Pateikti** | human only |
| 12 | **Email dispatch** with the unloading PRK and the container number | operator's Send |

- **Work done outside PortSystem** (owner, 2026-12-08): the stage picker in each container's
  "Next" cell moves it to its real stage, for example "On the way → Unloading PRK" or "Done". Every
  stage before it counts as done: no KIPIS job runs for it and no email offers it again. Moving
  past "Accept PTA" marks the BL's PTA accepted. For the Unloading PRK, type the loading PRK
  number in the row, because the unloading PRK is found from it.
- Every generated file (Title Page, PTA print, PRK PDF, CMR) and every mail attachment opens
  from the BL's file list.
- Every send goes only to recipients from `terminals.js` (Cc terminal@bpa.lt), is logged to
  `data/dispatch_sent.jsonl`, and needs the operator's Send (SECURITY.md §5).
