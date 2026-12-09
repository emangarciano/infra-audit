# Show voucher calculations on the Project page

Status: resolved

## Acceptance criteria

- Add a column at the upper right of the Project page with **Gross Amount**, **Deductions**, and **Net Amount**. Keep the content readable at narrow widths. Use the existing roles for financial details.
- Provide an unfilled, borderless **See details** button that opens a dismissible dialog. Show **Gross Amount**, **Liquidated Damages**, **Adjusted Gross Amount**, **Recoupment of Advance Payment**, **Retention**, **5% VAT**, **2% EWT**, **Gravel & Sand Taxes**, **Others**, and **Net Amount** in that order.
- Use the most recently registered non-voided Progress Billing or Final Billing transaction with amounts entered in an applicable Certificate of Payment. A blank newer certificate should not hide a populated older one. Show unset values as unset.
- Reuse the Certificate of Payment calculation and honor existing overrides. Support recording Gravel & Sand Taxes and Others in the certificate. Include both in the calculated deductions and net. Continue to account for previously recorded Accounts Payable in the voucher's Others line. Use exact peso cents for totals.

## Answer

The Project page shows the voucher summary and a dismissible breakdown for auditors and supervisors. The voucher uses the latest registered eligible certificate and totals the recorded deductions in centavos. The existing checklist supports the two additional deductions and the voucher combines Accounts Payable with Others.

All 29 tests passed against PostgreSQL. The voucher test covers registration order, blank and inapplicable certificates, voids, financial roles, overrides, and cents. Chromium checks covered the desktop and narrow layouts, all ten detail rows, and keyboard dismissal with focus returning to See details.
