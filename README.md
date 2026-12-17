# PACCO Infrastructure Audit

An Express and PostgreSQL register for the [Lean MVP](MVP_SPEC.md). The application runs on the office LAN. Excel remains the official working record during the parallel pilot.

## Run locally

Use Node.js 22 or newer and a dedicated UTF-8 database on an ICU-enabled PostgreSQL server. Set `DATABASE_URL` to the connection string for the database owner.

```sh
npm ci
npm run migrate
npm run accounts -- create intake-a intake "Intake Staff"
npm run accounts -- create auditor-a auditor "Auditor A"
PACCO_DEVELOPMENT_FIXTURES=1 npm start
```

The account command prompts for a four-digit PIN. Account roles are `intake`, `auditor`, `supervisor`, and `system-admin`. Use `npm run accounts -- set-role <username> <role>` to change a role and `npm run accounts -- deactivate <username>` to deactivate an account. These commands end existing sessions for the affected account.

By default the app listens at `http://127.0.0.1:3000`. On the office host, set `PACCO_HOST` to its office LAN address and restrict access to the office network. Set `PORT` to change the port.

If a reverse proxy terminates HTTPS, set `PACCO_ORIGIN` to the browser-facing origin, such as `https://audit.example.org`. The app uses that origin for form submissions and marks session cookies as secure when the origin uses HTTPS.

## Live development preview

With Node.js 22.9 or newer, set `PACCO_DEV_DATABASE_URL` in your shell or `.env` to a dedicated PostgreSQL database for development. Migrate it and create a development account with the commands above using the same URL as `DATABASE_URL`.

```sh
npm run dev
```

The dev server uses development fixtures, restarts on server code changes, and refreshes open pages when the code changes. In GitHub Codespaces, open the printed preview URL or the link for port `3000` in the **Ports** panel.

To share a development preview from GitHub Codespaces, run `npm run dev:public`. It starts the same dev server, uses GitHub CLI to make the app port public, and prints the public URL. Use a development database with fixture data for the shared preview.

When `PACCO_DEV_DATABASE_URL` points to the local `pacco_preview` database on port `55432`, `npm run dev:public` starts the existing Docker container `pacco-infra-audit-preview-db` if PostgreSQL is unavailable and waits for a database connection before launching the app.

The public preview prints a terminal keep-alive every four minutes so GitHub Codespaces counts it as activity. The preview shuts down after 20 minutes of app inactivity. Loading the app, interacting with it in the browser, or making an API request resets the app timer. Background live-reload checks leave the timer unchanged. Run `npm run dev:public` again to reopen the preview.

## Checklists and slips

New BAC documentation transactions start with the 62 requirements in [the supplied CSV](docs/BAC%20Documentation.csv). Each requirement begins as **Not Complied** and can be marked **Complied** or **N/A**. OBR has optional **Reference number** and **Amount (₱)** fields in its **Add details** dialog. Notice of Award, Performance Security, Duly notarized contract, Notice to Proceed, and CARI also have optional document fields. All requirements support optional remarks. Confirm dialog edits with **OK** or **Enter**.

Checklist selections and confirmed details are kept in a browser draft for the signed-in user and transaction. While the checklist is open, the app checks every minute and saves changed items to the shared record. Use **Save** in the transaction action row to save immediately or add a transaction-specific requirement. If the shared record changed while you were editing, load the latest checklist for review, compare it with your draft, and save manually.

When upgrading, stop the running app, run `npm run migrate`, then start the updated app. The migration removes the retired **Other Appropriate Licenses and Permits required by law and stated in the PBD** requirement from existing standard BAC checklists. It records the removal in the transaction’s audit history and preserves previously issued suspension slips.

Retention claims default to **Letter Request**, **Certificate of Final Acceptance**, and **Warranty Bond**. The retired standard **Contractor's request** is excluded from existing checklists and compliance counts. Previously issued slips are unchanged. Enter the certificate's issuance date and the bond's effectivity date, surety name, amount covered, and reference number in **Add details**.

New advance payment transactions default to **Letter Request**, **COA Received Contract**, **Billboard Photo**, and **Advance Payment Bond**. The bond has the same optional **Add details** fields as Performance Security.

A project can have any number of Progress Billings without a duplicate warning, even with the same received date and obligation request reference. Progress and Final Billing both include an **Amendments** checklist row. The row's **+** opens checklist details with the optional amendment fields alongside remarks. **OK** records a completed order and confirms the remarks into the checklist draft. The order's badge appears on the billing where it was entered, and the order also appears on the project's Amendments page.

Use **Add details** to enter the Progress Billing document fields for Verified SWA, AIR, Time Elapsed & Work Accomplished, Certificate of Payment, Materials Test Report, Certificate of Material Testing, and Quality Control Assurance. In the **Certificate of Payment** for Progress or Final Billing, enter **Gross Amount** and any applicable **Liquidated Damages**, **Recoupment**, and **Accounts Payable**. Adjusted Gross Amount is Gross Amount less Liquidated Damages. The form calculates VAT and EWT from Adjusted Gross Amount divided by 1.12, and retention at 10% of Adjusted Gross Amount. Each deduction rounds half up to two decimal places. The form subtracts all deductions from Gross Amount to calculate Net Amount.

Use the pencil beside any calculated amount to override it. Other calculations use the overridden amount where applicable. Use the circular arrow to restore the formula. Older manual certificate amounts are preserved as overrides where needed.

The database migration adds an **Amendments** row marked **N/A** to existing Progress Billing checklists that need one. Amendments saved before transaction tracking began remain available on the project's Amendments page.

Final Billing opens on **Progress**. It includes the Progress Billing requirements and fields, with **VSWA as of Expiry** immediately above **Verified SWA** for Final Billing only. These two rows each save their own date, start date, end date, progress percentage and amount. **AIR as of Expiry** and **Statement of Time Elapsed as of Expiry** appear directly above AIR and Time Elapsed & Work Accomplished respectively. Each uses the same fields as its counterpart and saves separate values. **Completion** contains the 13 closing documents, from Request for Final Inspection through Certificate of Turnover. Each tab shows its own count of outstanding requirements. The browser draft, **Save**, autosave, suspension slips and certification checks cover both tabs together. Transaction-specific additions appear on **Progress**.

On **Completion**, enter dates for the acceptance and completion certificates, both affidavits and both slippage certificates. **Warranty after Completion** uses the Performance Security fields. Enter a non-negative quantity for **PTO Certification on Aggregates Paid** and peso amounts for **Computation of Liquidated Damages** and **BIR Tax Clearance for Final Settlement**. Checking **Certificate of Completion/Provisional Acceptance** marks the project Complete.

When an auditor or supervisor first opens an older, unfinished Final Billing, the app adds missing requirements as **N/A** and records the additions in audit history. It preserves saved details, custom rows and previously issued slips. Untouched development sample rows are excluded from the checklist and counts. Audited and voided billings receive no new rows on opening.

Set `PACCO_CHECKLIST_FILE` to a local JSON file that maps transaction types to arrays of approved requirement labels. The keys are `bac`, `advance`, `progress`, `final`, and `retention`. Configured lists replace the supplied BAC CSV and the advance, progress and retention defaults before the app applies required checklist rules. The `progress` list applies to both billings. Additional `final` labels appear on the Progress tab after the shared requirements. Advance Payment, Progress Billing, Final Billing, and Retention Claim checklists start with one **Letter Request** with an optional **Date Received** field in **Add details**. BAC checklists omit Letter Request and the retired BAC requirement. The migration adds missing Letter Request rows as **N/A** on existing active transactions and records any duplicate or inapplicable rows it removes in the audit history. Validate the checklist against PACCO's approved reference before the official pilot.

Set `PACCO_SLIP_TEMPLATE_FILE` to a local HTML template prepared from the approved specimen. Use `{{requirements}}` for the item list and place `{{project}}`, `{{projectreference}}`, `{{transaction}}`, `{{type}}`, `{{date}}`, `{{issuer}}`, and `{{remarks}}` wherever the form calls for those values. Include print styles in the template so the saved slip retains its layout. Open a slip from audit history and use the browser's Print command.

### BAC letter of transmittal

Auditors and supervisors can select **Print transmittal** on a saved, non-voided BAC transaction after **Mark Audited**. Review the date, procurement mode, addressee, office and signatories, then choose **Generate transmittal** and **Print / Save PDF**. Use A4 portrait with browser headers and footers off. The form remembers details per account and transaction in this browser. New transactions reuse the last names, titles, office and date.

Page 2 is **Annex A**. It lists the full document names from the Technical, Financial and Others tabs in checklist order, including custom items and items marked N/A or unchecked. The bidder and reference come from the same project as the letter.

The letter uses the current saved project and BAC checklist. Save a PDF for an exact copy. Generating the letter makes no database changes. Enter the approved budget under **ABC → Add details** or enter it for this letter when ABC has no amount. The BAC contract amount and duration take precedence over project values. The OBR reference takes precedence over the transaction's obligation request reference.

The 27 COA rows represent standard checklist items. For grouped rows, any unchecked applicable item gives **NO**. All applicable items must be checked for **YES**. A wholly inapplicable group shows **N/A** in Remarks. Missing mappings leave the mark blank. Check the grouped rows before printing, particularly the financial and technical components and the post-qualification requirements (latest income tax return, SEC/DTI/CDA and business permit).

## Backup and restore

Install PostgreSQL client tools whose major version supports the server. Run the commands as the designated administrator using the app database connection settings.

- Set `PACCO_BACKUP_DIR` to an existing directory on separate external or network storage mounted on the office host. Set `PACCO_BACKUP_LOG` to an administrator-readable local log path. It defaults to `.pacco-backup.log` in the working directory.
- Run `npm run backup` to take a consistent backup. The command writes a custom-format dump and its verification manifest, logs the result, and removes scheduled backups older than 30 days.
- On a systemd host, adapt the user, paths, and environment file in [the backup service](ops/systemd/pacco-backup.service). Install the service and [timer](ops/systemd/pacco-backup.timer) together and enable the timer with `systemctl enable --now pacco-backup.timer`. It runs at noon and 4:30 p.m. Asia/Manila.
- To rehearse a restore, point `DATABASE_URL` at an isolated test instance. Run `npm run restore -- /path/to/backup.dump` with the corresponding `.dump.json` beside the archive. The command gates writes, takes a safety copy, restores the selected archive, verifies the restored records, applies the current schema, and clears restored sessions. The log records the result.
- For a live restore, run the command with the same database and maintenance file settings as the app. The maintenance file defaults to `.pacco-maintenance` in the working directory. Set an absolute `PACCO_MAINTENANCE_FILE` in both environments if their working directories differ. A failed restore leaves maintenance active. Review the log and rerun with a verified backup or safety copy to reopen access.

## Verification

```sh
PACCO_TEST_DATABASE_URL='postgresql://user:password@127.0.0.1/pacco_test' npm test
```

The integration suite creates and removes a uniquely named schema in the test database. See [MVP verification evidence](docs/mvp-verification.md) for the development results and the remaining office pilot evidence.

## Deploy to Dev

[Infra Audit Dev](https://infra-audit-dev.garciano-eman.workers.dev/) is restricted
to Cloudflare account members. Sign in with the same PACCO account as Main.
**Dev reads and writes live records.** Both Workers use Hyperdrive `infra-audit`
and the Neon database `infra_audit`. The Dev header shows **Dev · Live data**.
Changes, including autosaves and login lockouts, affect Main. The Dev browser
keeps old Preview drafts separate from live drafts. Preview still uses
`infra_audit_worker_test`. Never run automated write tests against either database.

1. In a clean Codex checkout, run `git fetch origin development`, switch to
   `development` and fast-forward to the fetched commit with `git merge --ff-only FETCH_HEAD`.
   Check that any Cloudflare build triggers for this repository exclude
   `development`. A push alone does not deploy Dev.
2. Use Node 24 and `npm ci`. For new work, implement the change and run
   `npm test` with `PACCO_TEST_DATABASE_URL` set to a disposable local PostgreSQL
   test database. Commit and push normally with `git push origin HEAD:development`.
   For a deployment alone, test the latest pushed revision and skip the commit and push.
3. Run `npm run prepare:dev`. It verifies a clean checkout and the GitHub branch tip
   before and after a local Wrangler dry run with `wrangler.dev.jsonc`. It bundles the
   Worker and BAC CSV, packages the static assets, and prints the commit and SHA-256.
   No Workers Builds, deploy hooks or hosted compilation are involved.
4. Check that `git ls-remote origin refs/heads/development` still matches HEAD.
   If it changed, sync and prepare again. Review `scripts/upload-dev.mjs` and pass the
   entire generated `.cloudflare/infra-audit-dev-upload.js` as Cloudflare connector
   `execute` code for account `32fe69220226747e4ca255112089a0c1`. The program checks
   the digest, Access application and Hyperdrive target, uploads missing assets,
   then publishes the Worker with its modules and bindings. It enables the Dev
   hostname with version preview URLs off. It runs no migrations.
5. Check the Worker's latest deployment for a single active version at 100%.
   Compare its `workers/message` annotation to the commit and digest, and verify
   the Dev bindings. Run `node ops/worker-dev-smoke.js --preflight` for anonymous
   redirects. With an authorized Dev Access service token in `PACCO_DEV_SMOKE_ID`
   and `PACCO_DEV_SMOKE_SECRET`, omit `--preflight` to compare live static content
   with the checkout and verify the session API reaches PostgreSQL. Without a
   token, sign in through Access and check the same paths manually. The expected
   response from `/api/session` before PACCO sign-in is HTTP 401 with a JSON
   sign-in prompt after the database transaction begins. Never commit credentials
   or weaken the Access policy to perform checks.
