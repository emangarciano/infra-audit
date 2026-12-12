# Update transaction entry and summary

Status: resolved

## Acceptance criteria

- Include **Letter Request** in the requirements checklist for every transaction type except **BAC Documentation**. Add a **Date Received** field to the requirement and persist its value. Reuse the existing Letter Request on Advance Payment so it appears only once and retains its saved details.
- Display the transaction's voucher amounts in the third column of the top summary panel. Reuse the existing voucher calculation and financial visibility rules. Show recorded amounts for the transaction being viewed.
- Let authorized users edit and save transaction notes after registration. Show the updated notes when the transaction is reopened and allow users to clear them.

## Answer

PostgreSQL and Chromium verified Letter Request dates, the transaction-specific voucher summary, and editing and clearing notes while preserving checklist drafts.
