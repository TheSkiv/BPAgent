# KIPIS steps — containers Smeltė → Ro-Ro (`containerKipis.js`)

*From the recordings of 2026-12-07 and 2026-12-08. Workflow: `workflows/container-smelte-to-roro.md`.
The menus are clicked, not reached by URL, because KIPIS is stateful JSF. Every click goes through
`assertNotPateikti()`, and every run happens inside `withAutomation()`.*

## acceptPta — only on the operator's click (RULES.md Rule 1a)
1. Menu **Pavedimai konteinerių perdavimui**. Filter `fKipisNumeris` = the PTA number.
2. Tick the row(s) in `prasymaiTarpininkavimui_table`. Press **Patvirtinti**, then **Patvirtinti**
   again in the dialog.
3. Print: open the document, **Spausdinti**, and save the download to the BL file. *(The print
   path is not yet verified live.)*

## readBdkRefs — BDK numbers for the Title Page (read-only, verified live 2026-12-08)
Run right after acceptPta and the print, in the same click (server.js `readContainerBdk`), only
when a container has no BDK number yet. It has no button of its own (owner, 2026-12-08).
1. Open the PTA (universal search). Go to **Susiję dokumentai** and open the one `…-BDK` there,
   which is the carrier's Laikinojo saugojimo deklaracija.
2. **Kroviniai** tab. Press "Rodyti visą sąrašą" if it is shown, so a long list is not paged.
3. Each goods row reads `<Eilės Nr> <Siuntos nr …-L> <Konteineris> <Prekių kodas> …`. The
   container's Title Page number is `<BDK>/<Eilės Nr>`. Example from MEDUJW175452:
   `MSBU3139559 → 261204-004140-BDK/81`. Nothing is saved.

## fillLoadPrk — container onto the truck, up to Saugoti
1. Menu **Konteineriai**. Filter `fNumeris` = the container. There must be exactly one row in
   `knt_table`. Press **Krauti**.
2. Set `paskirtiesVieta` = *Autotransportas pergabenimui* and `krovosImone` =
   LKAB "Klaipėdos smeltė", then submit with **Krauti**.
3. Fill the form:
   - `kitaProcedura` = BDK.
   - Transport: **Pridėti**, Markė, numeris = the plates, then **Saugoti** in the row.
   - Tick `patvirtintiKda` and `generuotiVaztarasti`.
   - Sender and receiver country: Lietuva.
4. **Konteineriai** tab: tick the containers, choose *Iškrovimo uosto keitimas*, port LTKLS.
5. **Pergabenimo ruošinys** tab:
   - Press **Pridėti** and tick *Generuoti prašymą krovai automatiškai*.
   - Set `krovosImone` = Klaipėdos konteinerių terminalas.
   - Set the arrival storage place to Ro-Ro aikštelė.
6. **Saugoti**. Read the PRK number from the header and stop. **Pateikti** is human-only.

## fillUnloadPrk — at Ro-Ro, up to Saugoti
1. Menu **Pergabenimo važtaraščiai**. Filter `fKontNr`. Take the newest PVZ dated on or after
   the loading PRK.
2. Open **Susiję dokumentai** and take the one PRK there that is not the loading PRK.
3. **Kroviniai** tab:
   - Tick the rows and press **Krauti**. Set `paskirtiesVieta` = Saugojimo vieta, then submit.
   - Set `kitaProcedura` = BDK, the storage place = Ro-Ro sandėlis, and tick `patvirtintiKda`.
   - Fill the instructions.
4. **Konteineriai** tab: tick the container and choose *Iškrauti krovinius, konteinerį grąžinti*.
   **Saugoti**.
5. **Kroviniai** tab: put the pallet count in the "Vietų" column of row 0, then **Saugoti**. If
   there is no such column, the run stops. *(Not yet verified live.)*

## Not verified live yet (first real run: MSMU1494481 / MSBU1886869)
- The PTA print download.
- The "Vietų" column.
- The exact menu labels under the top menus.
