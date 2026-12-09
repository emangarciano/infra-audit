# Show contract expiry and the latest transaction milestone

Status: resolved

## Acceptance criteria

- On the Project page, label the existing revised deadline **Contract Expiry**. Use the same date and keep the expired indicator.
- Beside the project reference, show the latest qualifying transaction in the project's existing transaction order. Use **BAC Docs Audited** for audited BAC documentation, **Adv Payment Claimed** for an advance payment transaction, **1st Billing Audited** for audited progress billing, **Final Billing Audited** for audited final billing, and **Retention Claimed** for a retention claim.
- Skip voided transactions. A BAC or billing transaction that has yet to reach Audited must not appear as audited. When no transaction qualifies, omit the badge.
- Apply these display changes on the Project page. Keep the existing status and terminology in the other views that share its summary data.

## Answer

The Project page labels the revised deadline **Contract Expiry** and retains the expired indicator. Its reference shows the first qualifying milestone in the existing transaction order. Voided transactions and BAC or billing transactions awaiting audit are skipped. The transaction and registration pages retain the existing project status and deadline label.

Verified all five milestones, the empty state, and the deadline labels and indicators in Chromium with fixture data. All 28 tests passed with PostgreSQL enabled.
