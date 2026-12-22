# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.65.0] - 2026-12-22

- Correct a customer credit refund's method and funding account together. Review both balances and check the full withdrawal when moving to another cash account. Recheck account availability, period locks and bank matches on confirmation.
- Reconcile issued costs with the stock value of confirmed deliveries. Keep provisional costs on undelivered units and account for corrections, restocked returns and damaged goods at the applicable Jakarta cutoff. Existing cost snapshots and month-end archives stay intact.
- Review outstanding invoices, credits, public links and schedules before archiving customers. Pause recurring drafts and reminders, retire the statement link and optionally revoke the other links. Restore selected schedules without reopening revoked links.
- No schema change from v2.62.0. Verify a SQLite backup before upgrading the API, then the web service.

## [2.62.0] - 2026-12-22

- Deduct applied manual credits from invoice sales and allocate original costs over the remaining price. Recognize fully credited goods on confirmed delivery and credit, whichever comes later. Use the effective WIB period for reversals and keep return credits separate.
- Check physical cash inside the transaction before recording an expense, supplier payment or refund. Compare net changes on corrections. Base the first shift on the latest valid physical count and later movements when available.
- Check interrupted bank statement imports, moves and cancellations without resubmitting them. Show unresolved operations on the dashboard and at month end. Keep statement contents out of browser recovery storage.
- Back up SQLite and update the API before the web client. The database schema is unchanged from v2.59.0.

## [2.59.0] - 2026-12-22

- Review available cash including fees before making an internal transfer. Recheck funds when saving and apply the net effect of corrections and cancellations to each cash account.
- Recover interrupted bank matches, corrections, allocations, combined receipts, expense entries and record links from the original browser. Check the saved result from the dashboard before retrying.
- Reconcile physical cash against the cash book and last drawer count. Preview adjustments, keep reasons and history, and correct or cancel the latest eligible count. Show adjustments in cash flow, the balance sheet, general ledger and shift handover separately from sales and expenses.
- Back up SQLite and verify the restore. Upgrade the API first to add the cash_counts table, then the web client. Resolve pending transactions before clearing browser storage.

## [2.56.0] - 2026-12-22

- Check available cash before a register draws from another cash account. Recheck inside the write transaction, including the net effect of corrections and cancellations. Owners see the balance impact. Supervisors can check availability without receiving private balances.
- Reconcile the last physical count with attributed invoice payments, supplier payments and refunds, sales refunds and customer balance refunds between shifts. Keep the handover breakdown with the opening count.
- Recover interrupted register settlement matches and unlinks, including bulk QRIS, from bank reconciliation or the dashboard. A read-only status check verifies the original request before a manual retry. Changes to the statement or review block obsolete retries.
- Back up SQLite and update the API before the web client. No schema changes from v2.53.0. Resolve pending requests on the same device and browser before clearing site data.

## [2.53.0] - 2026-12-21

- Regular matching now checks for possible QRIS refund deductions before accepting a fee. Review QRIS receipts in bulk, or confirm the provider breakdown for a mixed payout. Owners can inspect previous fees that may include an unmatched refund.
- Opening a drawer now includes money transferred to or from a second register while the first drawer was closed. Correcting or cancelling the transfer invalidates an outdated handover preview.
- Review outstanding QRIS receipts and refunds by date, account and currency in bank reconciliation and at monthly close. A later deposit in an open period can settle items listed in the closing archive within 31 Jakarta calendar days. The original archive stays intact and the fee posts on the deposit date.
- Back up SQLite and update the API before the web client. No schema changes from v2.50.0. Existing closed periods without a pending QRIS list stay locked. Review possible historical fee errors before making corrections.

## [2.50.0] - 2026-12-21

- Compare opening cash with the previous physical count adjusted for verified transfers, transfer fees and expenses between shifts. Review the entries first. A change before opening requires another review.
- Owners can reconcile an existing noncash register refund with a bank debit. Matching locks the refund against revisions and cancellation. Unlink with a reason to make a correction.
- Separate refunds from fees on bulk QRIS settlements. Individual refunds can be linked only once across debits and settlements. The cash book retains the original refund date and records only the actual fee as an expense.
- Back up SQLite and update the API before the web app. Two additive migrations preserve all previous counts, refunds, and payouts without inferring historical matches.

## [2.47.0] - 2026-12-21

- Cash refunds check available cash at preview and confirmation. An increased refund only needs the extra amount. The register shows any shortage.
- Owners can preview, correct or cancel a drawer movement with a reason. The linked transfer or expense changes atomically. An interrupted confirmation can be checked without submitting it again.
- A linked drawer compares the next opening count with the previous physical closing count. Cash differences need an explanation and owner review. Monthly close blocks open shifts and unresolved differences and archives signed and absolute totals per cashier and currency.

## [2.44.0] - 2026-12-21

- Owners can revise or cancel the last active register return. A preview and recorded reason keep the original refund date, drawer, tax, cost, stock and reports traceable.
- Link a cash account when opening a shift. Record cash in, cash out, bank deposits and expenses once. Recover interrupted movements and compare the expected cash with the closing count.
- Invite a cashier for catalog sales and receipt reprints, or a supervisor for voids, returns and drawer movements. Owners can close another cashier's shift after revocation. Neither new role grants access to costs, reports or business settings.
- Back up SQLite first. Apply both additive migrations from v2.41.0 with the API, then upgrade the web client. Preserve pending transactions in browser storage. Reopen older shifts to link a drawer.

## [2.41.0] - 2026-12-21

- Search register history by receipt number across shifts. Correct a price, payment method, account, tax or discount with a preview and a private reason. Voiding a mistake restores tracked stock and removes that sale from reports. Closed periods and linked settlements protect the original.
- Record full or partial refunds on the return date. Only saleable goods go back into inventory. Split refunds preserve the original discount, tax and cost totals. Cash refunds reduce the active drawer. BillKu records the refund after the merchant pays the customer separately.
- Match one deposit to up to 500 QRIS receipts with an explicit date range up to 31 days before the deposit in Jakarta time. Review the withheld fee and exact net amount. Unlinking releases all receipts and reverses only the fee expense.
- Back up SQLite before upgrading from v2.38.0. Deploy the API first for two additive migrations, then update the web client. Finish pending register actions before clearing browser data.

## [2.38.0] - 2026-12-21

- Open **Sales → Point of sale** as an owner. Look up products by name or barcode, apply a discount and tax, record cash, transfer or manually confirmed QRIS, share a receipt or print at 58/80 mm. Check interrupted sales before resending. Compare actual cash with the expected drawer balance when closing a shift.
- Complete missing POS item costs in Profit and loss. Review the impact, document the evidence and correct earlier manual entries in open periods. Inventory-derived costs stay fixed. The balance sheet description now explicitly includes POS sales.
- Reconcile one incoming bank statement entry with 1–20 noncash receipts. An explicit withheld fee is recorded once as an operating expense. Unlinking reverses the assignment and fee while preserving sales, stock and costs. Exact POS transfers are flagged when recording a new invoice payment.
- Verify a backup before upgrading from v2.35.0. The two additive migrations add per-business barcodes and POS bank matches. Update the API first and then the web client. Keep local browser data while any sale is pending.

## [2.35.0] - 2026-12-21

- Correct a manual receipt's Jakarta date, payment method or receiving account alongside the amount and invoice. Review the cash movements and invoice balances before confirming. An interrupted correction can be checked and retried without issuing another receipt.
- Review offline cost changes from Overview. Month-end closing waits for relevant cost conflicts and pending synchronizations in the current browser. Resolve pending edits on each device before closing.
- Include POS sales in Overview, cash reports, profit, the balance sheet and month-end archives. Each new receipt captures the register currency and precision, an optional account and the cost of the goods sold. Missing costs make profit provisional. Tax on new sales is rounded half up after line and cart discounts.
- Back up SQLite and close old register sessions before upgrading from v2.32.0. The migration adds nullable POS fields. Update the API first, then the web app and reopen register sessions. Receipts without reliable currency details are flagged and excluded from totals. Existing receipt amounts and archived months are unchanged.

## [2.32.0] - 2026-12-21

- Review possible internal transfers and supplier refunds before posting a customer deposit. Link one deposit to 2–20 existing receipts from the same customer without counting the cash twice.
- Protect inventory valuation when an offline cost edit meets a stock change. Owners can compare the latest valuation with their proposal and decide which cost to keep. API clients editing a product cost must now send `expectedCostVersion` and `costRequestId`.
- Correct a manual payment amount or move it to another invoice. Review balances, replace the receipt once and recover the outcome after an interrupted connection.
- No database schema change from v2.29.0. Update the API and web together and reload open tabs without clearing browser storage.

## [2.29.0] - 2026-12-20

- Reconcile internal transfers across up to three Jakarta calendar days. Check both bank dates, reuse the original booking and fee, and review transfers crossing month-end in the closing archive.
- Archive and restore products while retaining their value, stock card, existing orders and returns. Protect products in use from deletion and stale offline updates.
- Preview, correct or cancel supplier returns. Restore stock and supplier balances together, retain the original history and recover interrupted confirmations without posting twice. Reverse active settlements first.
- Verify and restore-test a SQLite backup before upgrading the API. The two additive migrations introduce product archive dates and purchase return corrections. Update the web service next and reload tabs without clearing storage.

## [2.26.0] - 2026-12-20

- Match bank entries to existing transfers, expenses, supplier payments and refunds up to three Jakarta calendar days apart. Review the original dates and receipts. Confirm a distinct payment or expense separately when a nearby record may match.
- Recover interrupted stock counts and adjustments from Overview. Check the original movement, review current stock and resend a missing request only after explicit confirmation.
- Check interrupted month closes and reopenings without changing the lock or posting again. Return to the current report, review new warnings and confirm separately if the original request was missing.
- Verify a SQLite backup and update the API before the web service. No schema change from v2.23.0. Reload existing tabs and use the same browser, owner account and business for recovery.

## [2.23.0] - 2026-12-20

- Use Collectible in invoice CSV exports for collection lists. Book Remaining preserves the ledger balance. Pending Posting flags verified payments awaiting posting, with zero collectible and a blank legacy Remaining field.
- Recover sales returns, corrections and cancellations after a lost response or closed tab. Check the original result before retrying, without repeating a cash refund, credit or stock movement.
- Review eight types of interrupted transaction in Overview. Check statuses without resending and follow each item to its original form. Month close warns about outstanding local reviews through the selected month.
- Verify a SQLite backup and update the API before the web service. No schema change from v2.20.0. Reload the app in the original browser, business and owner account. Keep browser data until checks are complete.

## [2.20.0] - 2026-12-20

- Recover customer balance applications, refunds, corrections and cancellations after closing a tab. Check the saved result without posting again and review the original proof.
- Prevent duplicate credit notes when a response is lost. Recover the draft, application or reversal on the original invoice. A deleted draft stays deleted.
- Recover delivery notes, confirmations and quantity corrections. Retries keep the original reference. Separate partial shipments remain possible and stock moves once per confirmed action.
- Verify a SQLite backup and update the API before the web service. No schema change from v2.17.0. Reload existing tabs for duplicate protection and retain browser storage until outstanding requests are resolved.

## [2.17.0] - 2026-12-20

- Recover internal transfers, corrections and cancellations after closing the tab. Check the original request without posting another transfer or fee.
- Recover purchase orders, receipts, supplier payments, returns and corrections in the original browser. Review the action before resending a missing request or discarding its local draft.
- Show active cash refunds and net payments on invoice details and customer payment links. Corrections replace the prior refund. Cancellations remove it. The original receipt and outstanding balance stay intact.
- Verify a SQLite backup and update the API before the web service. No schema change from v2.14.0. Reload tabs and retain browser storage while saves are unresolved.

## [2.14.0] - 2026-12-20

- Recover an unconfirmed expense after closing a tab. Check the original request without writing and resend a missing expense only on explicit confirmation. A deleted expense stays deleted.
- Reconcile cash refunds and net payments across invoice PDFs and both CSV exports. The invoice list appends Refunded and Net Paid in minor units. Corrections replace the original refund, cancellations remove it and credit notes only reduce the balance.
- Refresh customer statements, quotations and return proofs when customers return to a tab. Recheck before submitting a decision or printing a return. Changed documents require review.
- Verify a SQLite backup and update the API before the web service. No schema change from v2.11.0. Reload existing tabs and keep browser storage until pending saves are resolved.

## [2.11.0] - 2026-12-20

- Refresh checkout when a customer returns from a bank app or browser history. Hide the previous balance and payment action until a fresh read succeeds. Automatic refresh never repeats a Midtrans check.
- Return confirmed deliveries on zero-total invoices without a cash refund or credit note. Track restocks, damage, corrections and cancellations. Count free goods once in cost of goods sold on delivery, using the issued costs and WIB dates.
- Download filtered invoice CSVs from the invoice list. The new Discount and Subtotal After Discount columns follow Subtotal. Amounts in this report remain integer minor units per row. Standard invoices, PDF, individual CSV and checkout show the stored discounts and tax breakdown.
- Verify a SQLite backup, upgrade the API and web, then refresh existing tabs. No schema migration is needed from v2.8.0. Previously saved month-end archives remain unchanged.

## [2.8.0] - 2026-12-15

- Set a whole percentage or a fixed discount on invoices, quotations and recurring schedules. Preview tax on the discounted subtotal. Approval, PDF and invoice conversion use the agreed amounts.
- Retain invoice discounts through offline sync. Keep existing quotations and recurring schedules on their stored terms when business defaults change.
- Recover a new quotation or schedule in the same browser, account and business after a lost reply. Retry a missing document only on request. Preserve payment recovery when the page reloads during confirmation.
- Refresh customer invoices on return from a banking app or browser history. Hide payment and transfer details during verification and after settlement, revocation or a failed check.
- Verify a SQLite backup, deploy the API with both additive migrations, then update the web service and reload open tabs. Keep browser storage until outstanding attempts are resolved.

## [2.5.0] - 2026-12-15

- Recover interrupted manual payments on the same browser. BillKu checks the original reference, opens the existing receipt, or restores the form for an explicit retry. A status check never posts money.
- Restore unsaved edits to a draft by user, business and invoice. Check the revision on save, issue and zero-balance settlement so another device's changes require review.
- Recheck public receipts on return and before printing. Review a changed balance before printing. Inactive links and cancelled receipts cannot print an active proof through BillKu.
- Show refunds and net payments on customer invoice PDFs. Credits and cash refunds are listed separately without applying the same return twice.
- No schema change from v2.2.0. Verify a backup and update the API before the web service. Reload older tabs to use the new revision checks and payment recovery.

## [2.2.0] - 2026-12-15

- Recover an unfinished invoice on the same browser per user and business. Retrying a save after a lost response reuses the original invoice and number.
- See invoice totals and remaining balances together on the dashboard. Owners can record an installment and return to the same currency.
- Download invoice and quotation PDFs without signing in through active customer links. The API rechecks the public data before delivering the file.
- Print payment receipts on A4 or 58 mm and 80 mm thermal rolls. Each receipt distinguishes its payment amount from the current invoice balance.
- Back up SQLite and verify a restore before updating the API, then the web service. A new table tracks invoice creation requests. Older clients remain compatible.

## [2.1.0] - 2026-12-15

- Align the Indonesian and English homepages with BillKu v2. The interactive example pairs each installment with its receipt and shows the outstanding invoice balance.
- Share an A4 layout, bundled DM Sans and Instrument Serif fonts, and repeated line-item headers across standard invoice and quotation PDFs. Invoices distinguish amounts received, credits, overpayments, and the collectible balance.
- Keep saved templates and correct quotation numbers, uploaded logo slots, and duplicate currency symbols in the visual template editor's output. Standard documents use the business's local logo upload. External logo URLs are omitted.
- Use Jakarta dates for PDF documents and the quotation validity date in email and WhatsApp messages. No database migration is required.

## [2.0.0] - 2026-12-15

- Introduce a ledger-style dashboard, a searchable sidebar with clearer active sections, and light and dark themes selectable from the business menu.
- Put the outstanding amount and next action first on mobile invoices and checkout. Keep the sandbox label when printing a simulated checkout.
- Distinguish each payment from the current balance on receipt-style proofs. An earlier installment keeps its received stamp when a later payment settles the invoice.
- Update transaction, inventory and financial report layouts with aligned figures and more legible totals.
- Web-only upgrade from v1.53.1. No API contract changes, new database migrations or changes to existing custom invoice templates.

## [1.53.1] - 2026-12-15

- The web proxy waits for the API to wake up before forwarding requests. Only the anonymous health check is retried. Concurrent requests can share that check, with no polling when idle.
- If the API is still unavailable after the bounded wait, the web service returns a non-cacheable 503 with a retry hint. Application errors and authentication responses pass through unchanged.
- Web-only update from v1.53.0. No database changes. The standalone web server uses the configured backend origin for both readiness and forwarding.

## [1.53.0] - 2026-12-15

- Compare each bank's actual ending balance with the account book and imported statements at month-end. Missing or different balances require review. Closing archives the comparison without posting adjustments.
- Follow account links to the statement ledger and filter by bank, WIB dates, amount, direction, reference, description, unmatched status or potential duplicates across accounts.
- Preview and record an expense directly from an unmatched debit. The expense and statement match are saved together. BillKu checks existing records, changed previews and closed periods, and reuses the same result after a lost response.
- No new SQLite migrations from v1.50.0. Back up and verify a restore before updating both API and web.

## [1.50.0] - 2026-12-15

- Preserve older supplier payments without individual records when new installments, corrections and returns arrive. Use the order date for undated payments. Monthly closing now compares prior cash, new opening balances and net cash flow with the closing balance sheet in each currency.
- Reconcile equal installments on the same WIB day at different banks, including split deposits. Reuse existing receipts on the same account or when the account has not been assigned.
- Choose an existing bank account during CSV import and review possible duplicates across accounts. Owners can inspect, move and cancel eligible imports with a reason. Linked entries and closed periods are protected, and imports with previous matches retain their history.
- A SQLite migration after v1.47.0 preserves prior statement entries individually because their original upload boundaries are unknown. Verify a backup before upgrading both services.

## [1.47.0] - 2026-12-15

- Select a cash or bank account for cash purchases, supplier payments, supplier refunds and customer refunds. A partial reversal of a sales refund unwinds the most recent payout first.
- Owners can move an existing cash entry to the right account after checking both balances. The original receipt, invoice and aggregate cash stay unchanged. Use the account book to correct the account of an existing expense.
- Review and correct or cancel internal transfers with a reason and an audit history. Transfer fees follow the source account. Unlink matched bank entries and any separately matched fee first. Closed months remain locked.
- Two additive migrations after v1.44.0 retain existing transactions and initialize transfer revisions. Verify a SQLite backup before upgrading the API and web.

## [1.44.0] - 2026-12-15

- Choose a cash or bank account when collecting an invoice or recording an expense. The account book shows running balances, statement differences and unallocated transactions. Matching a statement assigns existing cash movements without duplicating them.
- Record a transfer between accounts in the same currency. Owners can review suggested statement pairs, link an earlier transfer and record one administration fee. Only the fee reduces total cash and profit. BillKu does not execute bank transfers.
- Check account differences, physical cash counts, unmatched bank entries and incomplete stock valuations at month-end. Acknowledge warnings before closing. New archives keep the review as it appeared at closing, including any physical cash counts.
- Two additive migrations after v1.41.0 add optional account references and internal transfers. Test a SQLite backup before upgrading both services.

## [1.41.0] - 2026-12-15

- Owners can review and save surplus credit when splitting a bank transfer or moving one to an invoice with a smaller balance. Retries reuse the original receipts. Corrections keep unchanged receipts and protect credit already used.
- Set opening balances for cash and bank accounts by currency and effective date. Opening funds are additive and excluded from revenue and operating flows. Review the book total, reconcile imported statements, and correct a balance with a recorded reason in an open period.
- View a balance sheet at the end of a WIB day and compare it with the prior month. New month-end archives include these positions by currency. Older archives remain unchanged. Inventory uses stock movement dates and indicates gaps in the history.
- Test restoring an encrypted SQLite backup before updating the API and web together. One migration after v1.38.0 creates an empty opening balances table.

## [1.38.0] - 2026-12-14

- Owners can explicitly allocate excess from a manual payment or a single incoming bank match to customer credit. Receipts preserve the original split and customer statements show available balances separately by currency.
- Correct an application, move it to another eligible invoice, or correct or cancel a recorded refund. Review the effect first. The original proof stays in history, the old receipt shows cancellation and the accounting date stays fixed. Unlink matched refunds before correction.
- Recover missing Midtrans notifications using authenticated status checks on customer return, by owner request and in bounded batches after startup and every 15 minutes while running. The same settlement can post only once. Closed periods still require owner review.
- Test restoring a SQLite backup before upgrading API and web together. Three additive migrations after v1.35.0 store receipt splits, balance reversals and checkout verification metadata.

## [1.35.0] - 2026-12-14

- Track excess payments as liabilities per customer and currency. Owners can apply a balance to another invoice or record a refund already paid, with a preview, proof and history. Applying credit does not create another cash inflow.
- Exclude invoices waiting for verified Midtrans payments from collection totals and reminders. Show their pending status and resume collection of any unpaid remainder after posting.
- Check missed WhatsApp reminders on API startup, sender reconnection and hourly from 09:00 through 17:00 WIB. Recover the latest relevant occurrence up to seven days late and show uncertain deliveries for review.
- Verify a backup before upgrading. One additive migration after v1.32.0 records balance uses. Existing invoices and payments stay in place.

## [1.32.0] - 2026-12-14

- VAT previews and both CSV exports now share issued invoices, currency precision and WIB date boundaries. The export checks for changes since preview and escapes customer and line text.
- Verified Midtrans payments in closed periods wait for owner review. Reopen the affected months and reverify to post once on the original payment date. Collection and closing through the affected period are paused while the payment is pending.
- Split an incoming transfer between 2–20 invoices for one customer and currency. Review balances, keep unchanged receipts, and correct or cancel a split with a reason and audit history.
- Verify a backup before upgrading. Two additive migrations after v1.29.0 preserve existing matches and month locks.

## [1.29.0] - 2026-12-14

- Owners can correct or cancel a supplier refund or replacement receipt with a reason. Only the difference affects cash or stock. The outstanding claim, stock card and audit trail stay in sync.
- Bank imports can include outgoing transfers. Match expenses, supplier payments and refunds, and customer refunds to existing records by direction, WIB day, currency and exact amount. Unlink a mistake with a reason before correcting a matched transaction.
- Month-end closing archives Profit and Loss, Cash Flow and the full ledger by currency. Owners review missing costs, drafts and unmatched bank entries before closing. Only the latest close can be reopened, with a reason. Earlier snapshots remain available.
- Back up and test a restore before upgrading. Three additive migrations after v1.26.0 leave existing businesses open and preserve incoming bank matches.

## [1.26.0] - 2026-12-14

- Currency totals align the decimal precision of older and newer documents across the dashboard, receivables, payables, cash flow, balance sheet, ledger and Profit and Loss. Original document amounts stay unchanged.
- Owners can correct a manually entered historical unit cost. Each correction requires a reason and retains the previous amount. Invoice margins, installments and return costs are recalculated. Costs captured on issue stay locked.
- Each supplier refund or replacement shipment reduces the pending claim by the amount or quantity actually received. Damaged replacements can be returned against their own delivery. Retrying a saved receipt cannot duplicate money or stock.
- Verify a SQLite backup before upgrading from v1.23.0. One migration carries completed claims forward without posting stock or cash movements again.

## [1.23.0] - 2026-12-14

- Owners can enter missing historical unit costs in invoice currency, preview the margin and record the source. Profit and Loss recalculates costs across installments and returns. Existing costs remain locked.
- Owners can correct or cancel a sales return with a reason. BillKu reconciles credit notes, confirmed refund differences and returned stock. Previous receipts retain their access controls and show their new status.
- Purchase returns can reduce an unpaid balance, create a claim for a supplier refund, or request a replacement. Cash or stock is restored once receipt is recorded. Pending claims are visible on the balance sheet.
- Back up SQLite and verify recovery before upgrading from v1.20.0. Two migrations add return revisions and supplier claims. No historical costs or supplier claims are inferred.

## [1.20.0] - 2026-12-14

- Profit and Loss now uses the costs stored when invoices were issued. It recognises cost in proportion to collections, shows gross and net margins, and flags incomplete costs. Paying a supplier affects cash flow separately.
- Owners can correct or cancel an installment on a credit purchase. The original payment, dated adjustment, reason and actor stay in the history. Replaying a saved request leaves cash and payables unchanged.
- Owners can return individual quantities or entire invoices. The preview separates the credit against the open balance from money already refunded to the customer. BillKu records confirmed refunds without initiating a transfer. Only eligible delivered goods marked for restocking go back into inventory.
- Customers can open a return receipt without signing in. Owners can rotate, expire and revoke its link. Linked credits and refunded amounts are protected against conflicting reversals.
- Verify a SQLite backup before upgrading from v1.17.0. Two migrations add installment revisions and return records. Existing invoice costs, stock balances, payments and document links are preserved.

## [1.17.0] - 2026-12-14

- Cash purchases record a payment on receipt. Credit purchases create supplier balances as goods arrive. Owners can record installments and review amounts due in each currency. The balance sheet, cash flow and ledger include supplier payments.
- Stock cards track movements, corrections, physical counts and moving weighted average costs. BillKu preserves the full inventory value before rounding unit costs and freezes invoice costs on issue.
- Owners can review customer links, set expiry times, revoke individual links or revoke all listed links. Replacement URLs preserve invoice balances, receipt numbers and quotation decisions. Checkout access controls apply to BillKu pages. Payments already processing at a provider can still settle.
- Upgrade from v1.14.0 with a verified SQLite backup. Existing stock becomes the opening balance and previous deliveries create no inferred debt or payments. Previously shared links retain their addresses. Check earlier quotation versions without a known customer ID under Quotations.
- Update tracked quantities via stock count or adjustment instead of overwriting them in a product edit. POS integrations must send a UUID `requestId` on each sale and reuse it for retries. The authenticated owner identifies the cashier. Cash reports cover invoice payments, expenses and supplier payments. POS sales remain separate.

## [1.14.0] - 2026-12-14

- Customer invoices, receipts, statements, quotations and checkout pages retry temporary loading failures while the API wakes up. Customers can retry manually if the service remains unavailable. Automatic retries are limited to reading data.
- Owners can record partial or full deliveries against a purchase order and correct quantities with a reason. Tracked stock increases on receipt. BillKu uses the unit price from the latest receipt with a positive quantity after corrections.
- Owners can review the first and last recorded opening of each quotation link, revoke access to any version and replace the current version's link. Anyone with the link can open it, so these timestamps cannot establish the reader's identity.
- Before upgrading, verify a database backup. Two migrations add purchase receipt history and quotation link controls. Existing completed orders keep their stock levels, and previously shared quotation links retain their URLs and decisions.

## [1.12.1] - 2026-12-07

- The API defaults to one SQLite connection per process so concurrent saves can finish on a single-core server. This fixes a timeout observed when retrying an expense and preserves explicit connection limits on self-hosted installations.

## [1.12.0] - 2026-12-07

- Owners can correct the quantity on a confirmed delivery line and retain the original handover. The correction restores tracked stock and updates the quantity left to deliver.
- The expense form can retry a save after a lost connection. Retrying the same entry records one expense, including when the original save reached the server before the connection dropped.
- Customers can review a shared quotation and accept or decline its specific version from their phone. The decision records the time, respects the validity date in Jakarta, and keeps superseded versions available to read.

## [1.11.0] - 2026-12-07

- Approval locks the quotation's terms and amounts. Owners can create a linked revision, record its approval and convert it to an invoice while keeping the original agreement.
- Expenses can be entered and reviewed in the selected currency. The expense list, category totals and financial reports use that currency's minor units and the same Jakarta date range.
- Confirming a delivery note deducts tracked stock once and supports partial deliveries. Existing notes keep their original quantities and stock levels on upgrade. When confirming an older note, the operator can match its lines to the invoice.

## [1.10.1] - 2026-12-07

- The dashboard's recent invoices follow the selected business currency. Receivables keeps that currency when opening unpaid invoices or recording a payment.
- Scheduled and manual generation share one draft per recurring template and billing date. Monthly schedules retain their original day after shorter months. The API checks for missed periods at startup and at 06:00 Jakarta time.
- Dashboard and financial reports group transactions by Jakarta time. Invoice, payment and expense forms use the same business date. A payment received at 00:00 WIB on the first day of the month is included in the new month.

## [1.10.0] - 2026-12-07

- Owners can open the matching history on a bank statement entry, including after unlinking it, to see the recorded actor, invoices, receipt changes and reason for a correction.
- Customer and product CSV imports let users download the rows that need correction, edit them and upload them again. The download includes the original record number and the reason each row failed validation.
- Stock costs saved during an ongoing sync are sent when the connection returns. The balance sheet refreshes its inventory value after the pending changes reach the server.

## [1.9.1] - 2026-12-07

- Invoices and quotations now round each fractional quantity times its unit price to the nearest minor unit, with halves rounded up. For example, two lines of 1.15 units at Rp50 each total Rp116. Existing customer invoices, receipts and accepted quotation prices retain their recorded amounts.
- The invoice editor accepts fractional quantities. Quotation exports, recurring invoice previews and e-Faktur line details reflect the same line totals used for billing.

## [1.9.0] - 2026-12-07

- Owners can save their business tax ID, enable VAT and set the default rate in Settings → Tax. New invoices use those settings and can override the rate individually. Existing invoices retain their original tax and total.
- Upgrading an existing business keeps VAT off until the owner enables it. The invoice form supports percentage rates with two decimal places.

## [1.8.0] - 2026-12-05

- Owners can correct a bank match, review both invoice balances and record a private reason. Moving a payment archives the original receipt under its existing link and creates or reuses the receipt on the correct invoice. Releasing an incorrect link to a manual payment preserves that payment.
- Existing bank statement records acquire a match version during the SQLite upgrade.

## [1.7.0] - 2026-12-04

- Import customers and products from a CSV on the corresponding catalog page. Preview names, contact details and selling prices, review invalid or duplicate rows, then save eligible records and select them on an invoice.
- Match bank statement columns to BillKu, choose date and number formats, and review incoming transfers before importing. The browser remembers the column settings for that business and bank account.

## [1.6.0] - 2026-12-04

- Open any receivables aging group to see its outstanding invoices in the selected currency. Owners can preview a reminder or record an installment and return to the same group with updated balances.
- The dashboard, invoice list and receivables groups now agree at midnight Jakarta time. Extended aging data preserves exact balances when totals exceed the safe integer range.
- Self-hosted installations upgrading from v1.5.0 use the same SQLite schema.

## [1.5.0] - 2026-12-04

- Stock shows inventory at acquisition cost and potential sales at catalog selling prices in the business currency. Owners can identify products missing a cost.
- Payment history totals and CSV downloads follow the selected customer or invoice search, dates and currency. Cancelled rows contribute zero to receipts.
- Owners can view net sales, cost of sales and gross profit at invoice issuance. The original costs survive later catalog edits and payments. Previously issued invoices have no historical cost snapshot.

## [1.4.0] - 2026-12-04

- Owners can cancel a manual payment with a private reason. The invoice balance is recalculated and the original customer link shows a cancellation notice. Payments previously deleted by older releases have no cancellation archive.
- On mobile, find a payment by customer, invoice number and payment date, then open or share its receipt. History distinguishes offline data, an empty result and a failed request.
- Open the missing-cost count on the balance sheet to review just the stocked products that need a cost in the business currency. Fill in costs and return to the report.

## [1.3.0] - 2026-12-04

- The public website offers online invoicing and installation on your own server, with the hosted pilot's limits explained before registration.
- The release includes the encrypted Google Drive backup service, the private Apps Script schedule, Railway usage monitoring and their verification tests. Operators can set them up with the [cloud backup guide](docs/cadangan-google-drive.md).
- Products can record a unit acquisition cost. The balance sheet uses that cost for stocked products and identifies incomplete valuations. Existing products start with an unknown cost so owners can enter the actual amount.

## [1.2.0] - 2026-12-03

### Billing

- Save an invoice draft, issue it and share its customer link from the same screen. On phones, customers see the checkout amount and payment action before the invoice items.
- Each recorded payment, including an installment, has its own customer receipt. The receipt shows the amount received and the current invoice balance.
- Review customer statements, find overdue invoices from the dashboard and match incoming bank transfers from a CSV to invoice payments.
- Add a customer to the customer list using just their name, or clear a saved email address when editing the customer.

### Self-hosting

- Install with Docker Compose on Windows, Linux or macOS. Versioned API and web images are available as a pair.
- Verify and restore SQLite backups, configure password recovery by email and invite staff to the business invoice archive.
- Existing v1.1.1 SQLite installations require a backup and a one-time migration baseline. Keep the original volumes and a private copy of the configuration. [Upgrade guide](docs/instalasi-mandiri.md#upgrade-dari-v111-ke-v120)

## [1.1.1] - 2026-02-17

### Fixed
- CD workflow health check now uses retry loop (up to 5 minutes) instead of single 30s sleep
- Quotation-to-invoice conversion now correctly calculates `subtotal` and `total` from items

### Added
- Docker Hub auto-publish workflow (`.github/workflows/docker-publish.yml`)
- Docker Hub images: `ribato/billku` and `ribato/billku-frontend`
- GitHub Actions CD workflow for automated production deployments

### Improved
- CD workflow builds all services (not just API) and prunes old images
- Updated `package.json` with proper metadata (name, version, repository, license, keywords)
- README updated with Docker Hub pull instructions
- Enhanced social preview image for GitHub repository

## [1.0.0] - 2026-02-17

### Added

**Core Billing**
- Customer management with CRUD operations, search, and tax ID support
- Product & inventory management with stock tracking
- Full invoice lifecycle (Draft → Sent → Partial → Paid → Overdue)
- Payment recording with multiple methods and partial payment support
- Quotation management with email/WhatsApp delivery and invoice conversion
- Delivery notes with auto-fill from invoices
- Credit notes with invoice application
- Purchase orders and sales orders
- Recurring invoices with daily automated generation (cron)
- e-Meterai integration (PERURI-ready)
- Multi-currency support (10+ currencies)
- Customizable invoice numbering patterns

**Financial Reports**
- Real-time dashboard with KPI widgets
- Profit & Loss statement
- Balance Sheet
- Cash Flow statement
- General Ledger
- Receivables aging report
- Revenue reports with chart data
- CSV export and e-Faktur tax export

**CRM**
- Deal pipeline with 5 configurable stages
- Activity tracking (calls, emails, meetings)
- Customer tagging and segmentation

**Business Tools**
- POS (Point of Sale) with session management and receipt generation
- HR & Payroll (employees, attendance, salary calculation, social security)
- E-commerce marketplace sync (Tokopedia, Shopee, Lazada, Bukalapak)
- Custom fields for extensible data models
- WhatsApp automated invoice reminders
- Payment gateway integration (Midtrans, Xendit, DOKU, iPaymu, Tripay)
- Payment links with public payment page

**Platform**
- Multi-user with role-based access control (Owner, Admin, Staff, Viewer)
- Comprehensive audit logging
- GDPR compliance (data deletion requests, legal holds)
- JWT authentication (access + refresh tokens)
- Customizable invoice templates with PDF export
- Email & WhatsApp notifications
- Interactive API documentation (Swagger/OpenAPI)
- Docker deployment with multi-stage builds
- Offline-first PWA architecture
- SQLite (development) and PostgreSQL (production) support
