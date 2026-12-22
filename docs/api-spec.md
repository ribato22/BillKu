# API Specification (v1)

**Base URL**
- `/api/v1`

**Auth**
- Header: `Authorization: Bearer <access_token>`
- Refresh token: HttpOnly cookie `refresh_token`

**Response Envelope**
- Success: `{ "data": ..., "meta": ... }`
- Error: `{ "error": { "code": "...", "message": "...", "details": ... } }`

**Conventions**
- `amount` fields are integer minor units.
- `tax_rate_bps`: basis points, 10000 = 100%.
- `discount_type` values: `percent` or `amount`.
- If `discount_type=percent`, `discount_value` is in basis points.
- If `discount_type=amount`, `discount_value` is in minor units.
- `issue_date` and `due_date` use `YYYY-MM-DD`.

**Pagination**
- Query: `page`, `page_size`, `q`, `sort`, `order`.
- Meta: `{ "page": 1, "page_size": 20, "total": 123 }`.

## Auth

`POST /auth/register`
- Request: `email`, `password`, `business_name`
- Response: `user`, `business`, `access_token`, `refresh_token`

`POST /auth/login`
- Request: `email`, `password`
- Response: `access_token`, `refresh_token`, `user`, `business`

`POST /auth/refresh`
- Uses refresh cookie
- Response: `access_token`

`POST /auth/logout`
- Clears refresh cookie
- Response: `{ "success": true }`

`GET /auth/me`
- Response: `user`, `business`

## Business

`GET /business`
- Response: business profile

`PATCH /business`
- Request: `name`, `address`, `logo_url`, `bank_name`, `bank_account_number`, `bank_account_name`, `default_currency_code`
- Response: updated business

Owners can also read and update `taxId`, `defaultTaxEnabled` and `defaultTaxRateBps` on this profile. Rates use whole basis points from 0 to 10000 (for example, 825 represents 8.25%). Omitted fields keep their current values. Setting `taxId` to `null` clears the business tax ID.

When creating an invoice, `POST /invoices` uses the business defaults for omitted `taxEnabled` and `taxRateBps` fields. Explicit values take precedence. Each invoice stores the applied settings, so changing the business defaults only affects subsequent invoices.

## Settings

`GET /settings/currencies`
- Response: list of `{ code, name, symbol, minor_unit, symbol_position }`

`GET /settings/invoice-numbering`
- Response: `{ pattern, reset_period, next_number_preview }`

`PUT /settings/invoice-numbering`
- Request: `pattern`, `reset_period`
- Response: updated rule + preview

`POST /invoices/preview-number`
- Request: `issue_date` (optional)
- Response: `{ next_number }`

## Customers

`GET /customers`
- Query: `page`, `pageSize`, `search`, optional owner-only `archived=true`
- Response: list customers

`POST /customers`
- Request: `name`, `phone`, `email`, `address`
- Response: customer

`GET /customers/:id`
- Response: customer

`PATCH /customers/:id`
- Request: `name`, `phone`, `email`, `address`
- Response: customer

`DELETE /customers/:id`
- Legacy owner-only archive with link revocation and schedule suspension.

### Archive and restore

Owners use `GET /customers/:id/archive-preview` to review receivables and credit by currency, active links and schedules. Send its `version` as `expectedVersion` to either action. Refresh on 409.

- `POST /customers/:id/archive` requires `revokeLinks` (boolean). Statement access always ends. Other links can be retained and revoked from the archive. Automatic reminders and scheduled drafts pause.
- `POST /customers/:id/restore` requires `resumeIds` (array of eligible schedule IDs). Use an empty array to keep schedules paused. Selected schedules may generate missed periods. Revoked links stay closed.

### Refund account correction

For corrections, `POST /customer-balances/:invoiceId/uses/:useId/change/preview` accepts an optional `cashAccountId` alongside the method. Omit it to keep the existing account. The response includes `accountImpacts` for assigned accounts. Send the same selection, `reviewVersion` and `confirmed: true` to the corresponding change endpoint. An account switch checks the full debit against the new source.

### Shareable customer statements

The business owner manages a single active statement link per customer. These routes use the same API base as the customer routes above.

| Method and path | Result |
| --- | --- |
| `GET /customers/:id/statement-link` | Returns `{ "data": { "publicId": null } }` before sharing, or the current token. |
| `POST /customers/:id/statement-link` | Returns the active token, creating one if needed. The customer can open `/s/<publicId>` on the web app. |
| `DELETE /customers/:id/statement-link` | Revokes the current statement link. A newly issued link has a new token. Individual invoice links retain their own URLs. |
| `GET /statements/public/:publicId` | Anyone holding the active token can read the current statement without signing in. A revoked token or an archived customer returns HTTP 404. |

The public response contains `data.businessName`, `data.customerName` and `data.groups`. Each group has a `currencyCode`, `currencyMinorUnit`, `remaining` and an array of `invoices`. Each invoice exposes its public ID, number, issue and due dates, total, payments, credits and remaining balance. Amounts use the group's minor unit and large integers can be decimal strings. A new request includes newly issued invoices and reflects payments and credit notes. Fully settled invoices and drafts are omitted. A customer with no open invoices has an empty `groups` array.

## Products

`GET /products`
- Query: `page`, `page_size`, `q`
- Response: list products

`POST /products`
- Request: `name`, `price`, `unit`
- Response: product

`GET /products/:id`
- Response: product

`PATCH /products/:id`
- Request: `name`, `price`, `unit`
- Response: product

From v2.32.0, owners setting or clearing `unitCost` on an existing product must include the product's latest `costVersion` as `expectedCostVersion` and a new UUID v4 as `costRequestId`. Retry an interrupted save using the identical body and ID. Compare `appliedCostVersion` with the current version before a subsequent edit. Missing or stale cost context returns HTTP 409 with `code: "PRODUCT_COST_CHANGED"` and `current`. Keep the proposal locally and review the current quantity and valuation before submitting a new request. Omit cost fields for ordinary catalog edits.

On create or update, `unitCost` is the optional acquisition cost per unit, expressed as a nonnegative integer in the currency's minor unit. Zero records a known zero cost. Send `null` to clear the cost or omit it on update to keep the stored value. Send `unitCostCurrencyCode` with the amount when saving offline. The server keeps that currency even if the business changes its default before synchronization. An amount sent without a currency uses the current business default.

`GET /reports/balance-sheet` values positive tracked stock using the stored unit cost in the business's default currency. The response includes `inventoryValuation` with `basis: "unitCost"`, `applicable` and `missingCostCount`. When the count is positive, inventory, total assets and equity are subtotals for the known amounts. A report in another currency omits inventory and sets `applicable` to false.

`DELETE /products/:id`
- Response: `{ "success": true }`

### Import a customer directory or product catalog

Owners and admins can preview a UTF-8 spreadsheet export before adding it to the current business. Use a comma or semicolon separator. A file can contain up to 200 data records and 60,000 characters. Quote fields containing the separator, quotes, or newlines. Use two consecutive quotes to represent one literal quote.

| Request | Result |
| --- | --- |
| `POST /customers/import/preview` or `POST /products/import/preview` | Send `{csv}`. Returns row numbers, statuses, normalized details and totals without writing records. |
| `POST /customers/import/confirm` | Send the same `{csv}`. The server checks it again and saves eligible rows. |
| `POST /products/import/confirm` | Send `{csv, currencyCode, currencyMinorUnit}` using the currency from the preview. A change to the business currency requires a fresh preview. |

For customers, start with `name,email,phone,address`. For products, use `name,price,unit`. Put selling prices in the business currency's **major units** without thousands separators, for example `12500` for IDR 12,500 or `12.50` for USD 12.50. The result in `data.summary` counts ready, duplicate, invalid and imported rows. Existing records are preserved. The original `POST /customers/import` route remains available for existing clients.

When individual records fail validation, preview and confirmation return their original column names in `data.correctionColumns`. Each invalid row includes `correction.sourceRow` and `correction.cells` for a spreadsheet download. BillKu exports those rows with two leading columns, **Source row** and **Correction reason** (or **Baris asal** and **Alasan perbaikan**). Keep these columns when editing and upload the file through the same catalog import. The server revalidates the edited data and checks for duplicates on confirmation.

## Invoices

`GET /invoices`
- Query: `page`, `page_size`, `status`, `customer_id`, `overdue`, `issue_date_from`, `issue_date_to`, `due_date_from`, `due_date_to`, `currency_code`, `q`
- Response: list invoices + totals

`POST /invoices`
- Send `customerId`, `issueDate`, `dueDate` and `items`. Optional fields include `currencyCode`, `discountType`, `discountValue`, `taxEnabled`, `taxRateBps` and `notes`.
- Each item contains `description`, a numeric `qty`, an integer `unitPrice` in minor units and an optional `productId`. A line with `"qty": 1.15, "unitPrice": 50` has a total of 58 minor units. Two such lines have a subtotal of 116. BillKu applies the invoice discount and VAT after summing the rounded lines.
- Response: invoice + items

`GET /invoices/:id`
- Response: invoice + items + payments

`PATCH /invoices/:id`
- Edits a draft invoice. Pass the invoice fields that need updating.
- Sending `items` replaces the full list and recalculates each line. Omit `items` when updating notes, dates or tax settings to retain the draft's recorded line amounts.
- Response: invoice + items

`PATCH /invoices/:id/status`

- Send `{ "status": "sent" }` to issue a draft.
- Send `{ "status": "paid" }` to close a zero-total draft or sent invoice. For a positive total, record a payment below.

`GET /invoices/:id/pdf`
- Response: `application/pdf`

`GET /invoices/:id/csv`
- Response: `text/csv`

`GET /invoices/export`
- Query: `format=csv`, `status`, `from`, `to`
- Response: file

## Payments

Owner-only manual corrections use `/invoices/:invoiceId/payments/:id/correction` as their base path.

- `GET /candidates?q=&page=1&pageSize=20` lists eligible destination invoices. For an amount change, keep the original invoice ID.
- `POST /preview` accepts `targetInvoiceId` and a positive integer `amount` in minor units. Confirm by posting to the base path with the same fields, the returned `reviewVersion`, a private `reason` (1–500 characters) and a fresh UUID v4 `requestId`.
- `GET /requests/:requestId` checks the outcome without posting a payment. A saved replacement returns `saved`, an absent request returns `missing` and a subsequently removed replacement returns `deleted`. Keep the request ID on retries.

From v2.35.0, the preview and confirmation also accept `date` (Jakarta calendar date, `YYYY-MM-DD`), `method` (`cash`, `transfer`, `qris`, `ewallet` or `other`) and `cashAccountId` (account ID or `null` to unassign). Omitted fields keep the original values. Use the same payload in both steps. A changed date must be no later than today in Jakarta. Both periods must be open and the account must be valid on the target date and in the invoice currency. Check `cashBefore`, `cashAfter` and the invoice balances again if the preview expires. Bank matches, gateway payments and dependent balances or returns have separate safeguards.

`POST /invoices/:id/payments`

- Supply `date`, a positive integer `amount` in the invoice currency's minor units, `method` and optional `note`. The amount must fit within the remaining balance.
- Supply the same optional UUID v4 `idempotencyKey` on every retry of one payment. A matching retry returns the original payment and receipt. Reusing the key for a different amount, date, method or note, or after reversing the payment, returns HTTP 409.
- Returns `{ "data": payment }`, including `receiptPublicId`. The payment, receipt snapshot and invoice status are saved in one transaction. The customer URL is `/r/{receiptPublicId}`.

`GET /invoices/:id/payments`
- Response: list payments

`GET /invoices/:id/payments/summary`

- Returns `data` with `total`, `totalPaid`, `totalCredited`, `remaining`, `overpaid`, `isPaid`, `paymentCount` and `invoiceId`. For a total of 1,000,000 IDR and a payment of 400,000 IDR, `remaining` is 600,000. If verified receipts exceed the invoice total, `remaining` is zero and `overpaid` shows the excess.

`POST /invoices/:id/payments/:paymentId/cancel`

- The business owner supplies `{ "reason": "Incorrect amount entered" }` to cancel a manual payment. The archive records the original payment, the operator, the reason and the cancellation time. The invoice balance and status are recalculated in the same transaction. Send the request again after an interrupted response to confirm the same cancellation. Provider-confirmed payments cannot be cancelled here.
- The previous `DELETE /invoices/:id/payments/:paymentId` route accepts requests from older clients and keeps the public cancellation notice. Older clients do not supply a reason.

`GET /payments?includeCancelled=true`

- The owner's history includes active and cancelled entries with their invoice and customer. Cancelled entries carry the original amount, `cancelledAt`, `cancelledBy` and `cancellationReason`. The default list and invoice payment totals continue to count active payments.

`GET /receipts/public/:publicId`

- Anyone holding the receipt link can open it without signing in. The response includes the amount, currency, payment date and method, invoice and receipt numbers, and the names of the business and customer.
- `remainingAfter` is the invoice balance immediately after posting that payment. Older payments have a link and return `null` for this field when the historical balance was not recorded. `currentRemaining` is recalculated from the current invoice ledger.
- The public invoice lists active receipts. A settled checkout includes `receiptPublicId` when a recorded provider payment matches that checkout. After a cancellation, the original receipt link returns `status: "cancelled"`, the cancellation date, document references and the current invoice balance. The reason and operator are private. Records deleted before the cancellation archive was introduced cannot be reconstructed from the archive.

### Bank statement reconciliation

For a lost import response, send only `requestId` and the original `reviewVersion` to `POST /bank-reconciliation/import/status`. A saved response includes the imported, duplicate and excluded counts under `data.result`. For a move or cancellation, send the exact original change payload to `POST /bank-reconciliation/imports/:id/change/status`. Both checks are read-only and owner-only. Only retry a missing request after explicit confirmation. A changed or deleted batch requires a new review.

After a lost write response, owners can append `/status` to `POST /bank-reconciliation/:id/confirm`, `correction`, `allocations`, `receipts`, `record`, `unlink-record` or `expense`. Send the exact original body. These read-only checks return `data.status`. A `saved` result requires no further write. Only retry `missing` after explicit confirmation. For `changed` or `deleted`, review the statement and history instead. Keep the pending request in the original browser until the result is known.

The owner can import incoming transfers from a UTF-8 CSV. Use a stable alias for each bank account and reuse that alias for every import from the same account. The following sample uses major currency units and a decimal point.

```csv
date,reference,description,amount,currency
2026-12-02,TRX-001,Invoice INV-001,250000,IDR
2026-12-02,TRX-002,Installment,20.05,USD
```

| Method and path | Operation |
| --- | --- |
| `POST /bank-reconciliation/columns` | Send `{csv}` to inspect the header and get suggested columns. |
| `POST /bank-reconciliation/preview` | Send `{account, csv, mapping}` to inspect parsed dates, references, amounts and import status before saving. |
| `POST /bank-reconciliation/import` | Send the same `{account, csv, mapping}` to save the incoming entries. Existing clients can send `{account, csv}` for the five-column format above. Importing leaves invoice balances and receipts unchanged. |
| `GET /bank-reconciliation` | List the business's imported transactions and their reconciliation status. Use `?status=unmatched` for the outstanding queue. `meta.unmatched` gives the count across all accounts and pages of this business. |
| `GET /bank-reconciliation/:id/candidates` | Review eligible invoices and existing bank-transfer payments. The owner chooses the match. |
| `GET /bank-reconciliation/:id/history` | Owners can read the entry's matching and correction events, newest first, including after unlinking. Pass `page` and `pageSize` for pagination. Returns `data` and `meta` containing the page, page size and total event count. |
| `POST /bank-reconciliation/:id/confirm` | Send `{invoiceId}` to record the incoming transfer on the selected invoice, or `{invoiceId, paymentId}` to link a transfer that was already posted. |
| `GET /bank-reconciliation/:id/candidates?correction=move` | Find a different eligible invoice or a matching payment for a correction. Use `correction=relink` to see existing payments only. |
| `GET /bank-reconciliation/:id/receipt-candidates?q=&page=1&pageSize=20` | List eligible existing transfer receipts for a combined deposit. |
| `POST /bank-reconciliation/:id/receipts/preview` | Supply `expectedVersion` and `paymentIds` for 2–20 distinct invoices of one customer, or an empty array to unlink the whole set. The account, currency and exact sum must match within three Jakarta calendar days of the deposit. |
| `POST /bank-reconciliation/:id/receipts` | Repeat the selection with `reviewVersion` from the preview. Unlinking requires a private `reason` (1–500 characters). Linking and unlinking leave the payments intact. |
| `GET /bank-reconciliation/:id/records` | On an outgoing entry, find eligible noncash register refunds (`posRefund`) on this registered bank or with no assigned account. The amount and currency must match exactly within three WIB calendar days. |
| `POST /bank-reconciliation/:id/record` | Use `kind: "posRefund"`, refund `id` and `expectedVersion` to link an existing refund without creating an expense. To release it, send `expectedVersion` and a private `reason` to `POST /bank-reconciliation/:id/unlink-record`. |
| `GET /bank-reconciliation/pos-fee-review?page=1` | Owners can review possible historical fee errors. Suggestions use unmatched refunds on the same bank or unassigned in the settlement window. A suggestion never changes an expense. |
| `GET /bank-reconciliation/qris-pending?page=1&pageSize=20` | Owners can list unmatched sales and refunds, oldest first, with their assigned account, age in Jakarta days and totals per currency across all pages. |
| `GET /bank-reconciliation/:id/pos-candidates?q=&page=1&pageSize=20` | List unlinked noncash receipts on the registered bank account or with no account. Each must be in the same currency, within three Jakarta calendar days of the incoming entry, and eligible for reconciliation. |
| `GET /bank-reconciliation/:id/pos-candidates?qrisFrom=YYYY-MM-DD&qrisTo=YYYY-MM-DD&pageSize=500` | List eligible QRIS receipts and refunds in an inclusive Jakarta date range from at most 31 days before the deposit through the deposit day. Narrow the range or receipt search if there are more than 500 results. |
| `POST /bank-reconciliation/:id/pos/preview` | Supply `expectedVersion`, 1–20 distinct `transactionIds` and integer `fee` in statement minor units, including zero. Set `qrisBatch: true` to use 1–500 QRIS receipts in the extended window. For a bulk settlement, choose up to 500 distinct `refundIds` from `refunds` as documented below. Review `gross`, `refunded`, `fee` and `net`. The deposit must equal gross receipts less selected refunds and the actual fee. |
| `POST /bank-reconciliation/:id/pos` | Repeat the selection with the preview's `reviewVersion` and a fresh UUID v4 `requestId`. A positive fee creates one operating expense on the bank date. Retry the identical request on a lost reply. |
| `GET /bank-reconciliation/:id/pos` | Read the linked receipts, refund deductions, fee, period lock status and current review version. |
| `POST /bank-reconciliation/:id/pos/status` and `POST /bank-reconciliation/:id/pos/unlink/status` | Read-only, owner only. Send the complete original confirmation or unlink body. HTTP 200 returns `data.status`. An exact latest audit match is `saved`. Only `missing` permits an explicit retry of that same body. If `changed` or `deleted`, refresh the statement and review again. After any uncertain response preserve the local attempt and check again before retrying. |
| `POST /bank-reconciliation/:id/pos/unlink` | Send current `expectedVersion`, `reviewVersion` from the linked detail, a fresh UUID v4 `requestId` and private `reason`. The bank period and each source period must be open, except for QRIS items explicitly carried forward as pending. Removing the link also removes its fee expense and preserves the original receipts and inventory movements. |
| `POST /bank-reconciliation/:id/correction/preview` | Send the listed entry's `expectedVersion`, the `mode`, and target identifiers when required. Returns the before/after balances, receipt effects and a `reviewVersion`. |
| `POST /bank-reconciliation/:id/correction` | Send the same selection with the returned `reviewVersion` and a private `reason` of up to 500 characters. Returns the updated bank entry. |

Both candidate modes return `hasEligibleRefunds` across the full settlement window, even with a narrower search. The QRIS list also returns `refundTotal` as a count. If the flag is true and a QRIS selection has a positive fee, use bulk mode for QRIS-only payouts. For a mixed payout, verify that the deposit has no refund deductions. Send `reviewedRefunds: true` for both preview and confirmation after checking the provider statement. The original sale may belong to another payout. Each refund must be active, paid by QRIS, in the same currency, within the eligible date range and either unassigned or on this bank. One refund can match a debit or a settlement deduction exactly once. Release the link before changing or cancelling that refund. Unlinking releases the receipts and refunds and removes only the fee expense.

When QRIS items remain unmatched, monthly close returns `pendingQris` and `pendingQrisTotals` and requires warning acknowledgement. Bulk matching can include a locked source marked `archived: true` if its identity, date, currency, amount and account still agree with the latest locked month's pending list. The 31-day limit still applies. The deposit must be open. The fee posts on the bank date and the archived figures remain unchanged.

Before recording a new customer payment from a bank entry, check `sourceWarning` for possible internal transfers or supplier refunds. Only after confirming a separate payment, include its `version` as `sourceVersion` for that selection. This also applies to splits and corrections that create payments. Refresh the selection on HTTP 409. A possible fee never posts automatically.

Each history event includes the recorded action and time, actor email, available source and destination invoice numbers, receipt effects and the private correction reason. Fields that are unavailable for older records are null. An entry with no recorded matches has an empty history.

For a mapped file, adapt the suggested `mapping.columns` to the exact headers and choose `signed` amounts or `split` credit/debit columns. Set the date format (`iso`, `dmy`, `mdy`), number format (`plain`, `id`, `en`) and fallback currency. An incoming row without a bank reference is skipped unless the owner supplies one. Include an optional `references` object, such as `{"2":"TRANSFER-001"}`, on both preview and import. Its keys are the record numbers returned in the preview. Use the same reference on subsequent imports. The web app retains column and format choices for the business and account in the current browser.

Use a unique bank transaction reference within each account. Reusing the same transaction reference and data does not create another transaction. When a transfer has already been entered on an invoice, linking the existing payment retains its original receipt, including on a fully paid invoice. Recording a new transfer applies the full incoming amount to one invoice in the same currency and supports installments. The server rechecks the invoice and payment when confirming the selection.

Only the business owner can correct a match. For a wrongly posted transfer, choose `move` and supply the destination `invoiceId`. Supply `paymentId` when choosing an existing eligible transfer on the destination. Moving cancels the old payment if still active and uses one active receipt on the destination. The previous customer can open the original receipt link to see the cancellation.

Amounts in the correction preview and public invoice and receipt documents use integer minor units. Values outside the safe integer range are encoded as decimal strings so historical balances can be displayed exactly.

When the original manual payment is correct and only its bank link is wrong, use `unlink` without target identifiers or `relink` with both destination identifiers. Both preserve the original payment. After unlinking, use the returned entry's `version` as `expectedVersion` when confirming its next match. A changed selection or balance can return HTTP 409 and requires a fresh preview. A retry of the same completed correction while the entry is still at the resulting version is safe.

### Invoice margin

The optional `deliveryCost` object compares the issued and actual inventory costs of verified deliveries net of restocked quantities. It contains `issued`, `actual`, signed `difference` and `unverifiedCount`. The difference is already included in total cost. Unverified lines retain their issued cost. No catalog repricing is applied.

Owners can request `GET /invoices/:id/margin`. Net sales reflect discounts, returns and applied manual credits before tax. The optional `manualCreditAmount` excludes return credits. Price reductions keep the original cost of retained goods. Payments determine when costs appear in cash-basis profit, including the proportional release of costs on installments. Fully credited goods require confirmed delivery. Monetary amounts use the invoice currency's minor unit. A margin percentage of 30 means 30%.

Issued invoices with known costs return `complete`. A missing cost or a cost in a different currency returns `incomplete`. An invoice issued before cost snapshots were introduced returns `historical`. The response uses null for unavailable costs and profit, and `out_of_range` for an amount that cannot be displayed with integer precision. Customer documents omit this information.

### Credit notes

Create a draft with `POST /credit-notes` and the invoice ID, customer ID, issue date, reason and line items. Send prices in integer minor units of the invoice currency. Apply the draft with `POST /credit-notes/:id/apply/:invoiceId`. The full credit must fit within the remaining balance for the same business, customer and currency. To reverse it, send `PATCH /credit-notes/:id` with `{"status":"cancelled"}`. Repeating a completed apply or reversal leaves the balance intact.

Invoice details expose `creditNotes`. The invoice list, detail and payment summary expose `totalPaid`, `totalCredited`, `remaining` and `overpaid`. A credit reduces the amount to collect. Cash reports count receipts. `PATCH /invoices/:id/status` with `{"status":"sent"}` issues a draft and includes it in receivables. Draft invoices support optional `notes` of up to 4,000 characters.

### Midtrans Snap

Set the merchant's Midtrans notification URL to the installation's public HTTPS origin followed by `/api/v1/webhooks/midtrans`. For an isolated Sandbox pilot, set `MIDTRANS_SANDBOX_NOTIFICATION_ORIGIN` on the API to the pilot's public HTTPS origin. BillKu then sends that callback destination with each Sandbox checkout. See [Midtrans notification webhooks](https://docs.midtrans.com/docs/https-notification-webhooks).

On an IDR invoice, **Create payment link** calls `POST /invoices/:id/payment-link` for the outstanding amount. Share the BillKu customer page at `/pay/:linkId`. BillKu verifies the notification's signature, retrieves the order's status from Midtrans and posts a confirmed payment once. Review `overpaid` if the customer also made a manual payment.

Under **Settings → Payment gateway**, enter the Server Key for API access and the Signature Secret Key from the same Midtrans environment for webhook verification. Legacy configurations that still use the same value for both can leave the signature field blank. Each secret is write-only. Omitting it or leaving it blank on update preserves the stored value. See [Midtrans access keys](https://docs.midtrans.com/docs/access-keys).

## POS

Owners can use all register operations. A business owner may invite or assign a `cashier` or `supervisor` via the team endpoints. Both roles can open and close their own shift, sell catalog items at the current price without discounts, recover their own requests and retrieve their own receipts. Supervisors can also search across shifts, void sales and record returns. Owners alone can edit barcodes, sale amounts, prior returns and costs, and can close a staff shift. Admin and staff permissions remain unchanged. Transfer and QRIS are manual payment records. Check that funds have arrived before recording the sale.

Open a register with `POST /pos/sessions/open`. The session captures the business currency and precision. Optionally pass a cash `drawerAccountId` from `GET /pos/drawer-accounts?currencyCode=IDR`. Only one active shift may use the account. Linked shifts route cash sales and cash refunds to their own drawer. Close pre-upgrade sessions with `POST /pos/sessions/:id/close` and open a new session before making new sales.

Before opening a linked drawer, read `GET /pos/sessions/handover?drawerAccountId=...`. For a first shift with an `openingCount`, use its count and later entries to review `expectedOpeningCash`. Send `handoverVersion` even for an empty entry list and omit `previousSessionId`. If a previous shift exists, send its `id` as `previousSessionId`, the new physical `openingCash` and an `openingReason` for any difference. When `handoverEntries` are present, compare the physical count to `expectedOpeningCash`. Review the entries with the cashier, then include the returned `handoverVersion` on open. The reference uses transfers, outgoing transfer fees, expenses, invoice receipts, supplier payments and refunds, sales refunds and customer balance refunds assigned to this cash account and recorded after closing whose business dates fall between the closing day and today (WIB). A transfer recorded from a different active register carries `interDrawer: true` for the closed drawer. The stored snapshot preserves the original counts without posting money. Refresh on HTTP 409 if the preceding shift or any of these entries changed. An unlinked shift has no preceding count.

For a cash-to-cash top-up (`kind: in`), post the movement body to `POST /pos/sessions/:sessionId/drawer/preview` first. Submit the same body plus the returned `sourceVersion`. The server checks funds even for older clients. Owners see `counterBalances` with the account, before and after amounts. Supervisors receive only the review token. A shortfall returns 409 with `INSUFFICIENT_SOURCE_CASH`. Owners can also see the balance impact when reviewing corrections and cancellations. A physical count supersedes older postings. Before the first count the source uses the cash account ledger.

Read `GET /pos/sessions/active` for receipts and live totals by method. `expectedCash` equals opening cash plus net cash sales after change and `cashIn`, less `refundCash`, `cashOut`, `cashExpense` and `cashDeposit`. Opening cash does not create a posting. Close with `closingCash` and the reviewed `expectedTotalTx` to detect a subsequent sale. The result includes the signed `difference`. Browse shifts at `GET /pos/sessions?page=1&limit=20` and retrieve tickets at `GET /pos/sessions/:sessionId/transactions`.

Provide a `closingReason` when the physical closing count differs from expected cash. For closed shifts with `needsReview`, owners can send `POST /pos/sessions/:id/review` with the latest `expectedVersion` (the shift's `shiftVersion`), a UUID v4 `requestId` and a `reason`. Reasons are limited to 500 characters. A changed balance may require another review. Reviewing adds a note without posting to the ledger. Monthly close blocks shifts still open through the cutoff and unresolved differences from shifts closed through that month. The optional `shifts` section separates opening and closing differences by cashier, currency and precision.

Use `GET /pos/sessions/:sessionId/drawer` to inspect movements. Owners and supervisors can submit `POST` on the same path for their own linked shift. Include a UUID v4 `requestId`, `expectedVersion` from the shift, a positive integer `amount` in minor units, a `reason` of up to 500 characters and a `kind`. Use `in` from cash or bank, `out` to cash, or `deposit` to a bank with a `counterAccountId`. These create one internal transfer. Use `expense` without a counter account for a single operating expense. An exact retry returns the original result even after closing. Verify a lost response using the movement list before resubmitting.

Owners can preview a drawer change at `POST /pos/sessions/:sessionId/drawer/:id/change/preview`. Send `revision` and `action` (`cancel` or `correct`). For a correction, include the new `amount`, `description` and appropriate `counterAccountId` for a transfer. Keep the original date and movement kind. Repeat the body at `.../change` with the returned `reviewVersion`, a reason and a UUID v4 `requestId`. Check the movement history after an interrupted request. A stale revision, locked period, matched bank posting or insufficient cash blocks the change.

Use `GET /pos/products/search?q=...` for active products. An exact barcode match comes first. `POST /pos/products/:id/barcode` accepts `barcode` and `expectedBarcode` as strings or null. Preserve leading zeros. Use null to clear a code. Codes must be unique within a business, including archived products.

`POST /pos/sessions/:sessionId/transactions` accepts a UUID `requestId` and 1–100 `items` with `productName`, `unitPrice` and optional `productId`, `qty` and `discount`. Send amounts as nonnegative integers in minor units. Optional sale fields include `customerName`, `paymentMethod`, `cashReceived`, `cashAccountId`, `discount` and integer `taxPercent` (0–100). Use a receiving account in the register currency that is open on the sale date. Retry an interrupted sale with the identical request and ID, including after closing the session.

New sales apply item discounts, then the cart discount, then tax rounded half up. Cash reports use the receipt total after change. Profit excludes collected tax and uses the recorded cost at sale time. Unknown costs leave profit provisional. Older receipts with incomplete currency information are flagged and excluded from totals. POS sales do not create invoices or appear as invoice CSV rows.

If the connection drops, query `GET /pos/requests/:requestId` before sending the sale again. A saved result includes the original receipt. A missing result permits an explicit retry with the same payload.

### Corrections, voids and refunds

Read `GET /pos/transactions/search?q=RCP-` to find up to 50 receipts across shifts. Read `GET /pos/transactions/:id/adjustments` for the receipt, saleVersion, quantities already returned, history and locks. Supervisors can see receipt details and their own adjustment events. Cashiers can only search their own receipts.

Preview with `POST /pos/transactions/:id/adjustments/preview`. Include the current `saleVersion` and select one mode.

- `correct` accepts a payment method, cash account, cash received, tax percent, cart discount or item prices. Use `items: [{id,unitPrice}]` in minor units. Quantities and product identities stay fixed. Unlink a matched bank payout first.
- `void` reverses an erroneous receipt and restores stock. Use this before reissuing a sale with different products or quantities. Neither correction nor void is allowed after a return or after the sale period closes.
- `return` accepts `items: [{id,qty,restock}]`, `paymentMethod` and an optional `cashAccountId`. Complete missing costs first. A positive cash refund requires an active shift in the same currency. The original sale and linked payout stay on their original dates. The refund is a separate posting today and never instructs a payment provider. Damaged items retain their cost and do not increase stock.

- `reviseReturn` accepts the latest active `returnId` and replacement `items` in the same format as a return. `cancelReturn` takes the same ID without items. Both preserve the original refund date, method, account and shift. Only the stock difference is posted. Closed periods, missing stock or stale previews block changes. Confirm any real cash difference separately.

Repeat the body at `POST /pos/transactions/:id/adjustments` with a private `reason`, the preview's `reviewVersion` and a UUID v4 `requestId`. Preserve the full body and ID on retry. Insufficient cash at preview or confirmation returns HTTP 409 with code `INSUFFICIENT_CASH` and the permitted drawer's `available`, `required` and `shortage` amounts. When increasing a prior cash refund, only the additional amount is needed. Do not pay a customer a second time on a lost response. When closing a shift send its latest `shiftVersion` as `expectedVersion` alongside `expectedTotalTx`. The expected drawer balance deducts cash refunds from the active shift, even when the original sale was in a previous shift.

### POS cost reviews

Use `GET /pos/costs?currencyCode=IDR&from=2026-12-01&to=2026-12-31&page=1` with the profit report's Jakarta date range. Use `missing=1` for incomplete receipts or `missing=0` for manually completed receipts. Inventory-derived amounts cannot be edited. For each receipt, `costAmount` is the whole line cost.

Submit `reviewVersion` and `items` with `id` and nonnegative integer `unitCost` in the receipt's original minor units to `POST /pos/costs/:id/preview`. Include every missing line. Check `costAfter` and `grossAfter` and repeat the submission to `POST /pos/costs/:id` with a private `reason` and UUID v4 `requestId`. Preserve the entire body on retries. After a conflict reload the receipt and review again. Costs are private and affect profit without changing the receipt, cash, tax or inventory.

## Cash book and physical counts

Owners can read `GET /reports/cash-counts/:id/available`. A cash account returns `kind`, `currencyCode`, `currencyMinorUnit` and `available`. A bank returns only `kind`. The server verifies cash availability again inside the posting transaction. Insufficient funds return HTTP 409 with `INSUFFICIENT_SOURCE_CASH`.

All operations below require the owner. Use integer amounts in the currency catalog's minor units. Reuse the original UUID v4 request ID and payload when recovering a write.

| Endpoint | Use |
| --- | --- |
| `POST /reports/internal-transfers/preview` | For a manual cash withdrawal, send the transfer body with `sourceId`, `targetId`, `date`, `amount`, `fee` and `requestId`. Review `cashChecks` and include the returned `sourceVersion` when posting to `/reports/internal-transfers`. The server rechecks funds including the fee. A movement dated before the last physical count only changes the book. |
| `POST /reports/internal-transfers/:id/correction/preview` | Check the net cash effect on each affected account. Pass the returned `reviewVersion` with the confirmed correction or cancellation. |
| `GET /reports/cash-counts/:id` | Use the cash account ID. Read `book`, `expected`, `lastShift`, `canChange` and history. Close any active shift for the account first. |
| `POST /reports/cash-counts/:id/preview` | Send `action` and nonnegative `actual` for a count. For `correct` also include the latest `priorId`. For `cancel` include only `action` and `priorId`. Review `after`, `expectedAfter` and the signed book `delta`. |
| `POST /reports/cash-counts/:id` | Add `reviewVersion`, `requestId` and a nonblank `reason` of up to 500 characters. Conflicts require a fresh preview. Corrections and cancellations require the latest eligible count, unchanged balances and no later shift in the same open WIB month. |
| `GET /reports/cash-counts/:id/requests/:key` | Check the original request ID without writing. Returns `saved` or `missing` in `data.status`. |

## Receivables

`GET /receivables/summary`
- Returns `data` with `totalOutstanding`, `totalOverdue`, `totalCurrent`, `invoiceCount`, `overdueCount`, `customerCount`, `topDebtors` and `currencyCode`. Open invoices contribute their remaining balance.

`GET /receivables/aging` returns four overdue buckets with `label`, `count`, `totalAmount` and `invoiceIds`.

Owners can add `details=true` to include five `groups` for the requested currency. The keys are `current` (due today or later), `days1_6`, `days7_14`, `days15_30` and `days31_plus`. Ages follow the Jakarta calendar. Each group includes its count, total outstanding and an `invoices` array sorted by due date, oldest first. Each row contains the invoice ID, invoice number, customer name, due date, days overdue and remaining balance after active payments and credits. Fully covered invoices and drafts are excluded. Empty groups have a zero total and an empty array.

Supply the optional `currencyCode` query parameter on receivables and report endpoints to select one currency. The default is the business currency. Report amounts use integer minor units. Extended aging groups encode balances and subtotals beyond JavaScript's safe integer range as decimal strings. Top debtors with such a balance include an additional `remainingAmountExact` string in the summary. Profit and loss recognizes receipts by payment date after their proportional tax, and expenses by expense date.

The `reconciliation` list in the receivables summary contains previously paid invoices with insufficient recorded receipts or applied credits. After checking the original records, the owner can reopen an invoice using `POST /receivables/reconciliation/:id/reopen`. This action records an audit entry and returns the uncovered amount to collection.

## Reminders

`GET /reminders/templates`
- Response: list templates

`PUT /reminders/templates/:type`
- Request: `template`
- Response: template

## Public Invoice

The seller can copy the customer link from an issued invoice. Its web address is `/i/:publicId`.

`GET /invoices/public/:publicId` returns the issued document, customer display name, line items, currency precision and current totals in minor units. The `totalPaid`, `totalCredited` and `remaining` fields reflect the latest recorded receipts and applied credits. Drafts and unknown IDs return HTTP 404.

For a collectible invoice, `bankTransfer` contains the seller's transfer instructions when configured. A non-null `paymentLinkId` opens `/pay/:linkId` for an active checkout matching the current balance. The payment page checks `GET /pay/:linkId` again before forwarding the customer. With `FRONTEND_URL` set, new Midtrans checkouts return to that payment page for verified status. The gateway webhook records settlement.
