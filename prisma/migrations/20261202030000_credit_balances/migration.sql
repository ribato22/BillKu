ALTER TABLE "credit_notes" ADD COLUMN "currency_code" TEXT NOT NULL DEFAULT 'IDR';
ALTER TABLE "credit_notes" ADD COLUMN "applied_at" DATETIME;
ALTER TABLE "credit_notes" ADD COLUMN "cancelled_at" DATETIME;

-- Prior releases used minor units but did not store the currency on the note.
UPDATE "credit_notes" AS cn
SET "currency_code" = COALESCE(
  (SELECT i.currency_code FROM invoices i WHERE i.id = cn.invoice_id
    AND i.business_id = cn.business_id AND i.customer_id = cn.customer_id),
  (SELECT b.default_currency_code FROM businesses b WHERE b.id = cn.business_id)
);

-- Reconcile only open invoices with a recorded applied credit. Historical
-- paid invoices without sufficient evidence require an owner's review.
WITH credits AS (
  SELECT i.id, COALESCE(SUM(cn.applied_amount), 0) AS credited
  FROM invoices i
  JOIN credit_notes cn ON cn.invoice_id = i.id AND cn.business_id = i.business_id
    AND cn.customer_id = i.customer_id AND cn.currency_code = i.currency_code
    AND cn.status = 'applied' AND cn.applied_amount > 0
  WHERE i.status IN ('draft', 'sent', 'partial')
  GROUP BY i.id
)
UPDATE invoices AS i
SET status = CASE WHEN (SELECT credited FROM credits WHERE id = i.id) +
  COALESCE((SELECT SUM(amount) FROM payments p WHERE p.invoice_id = i.id
    AND p.currency_code = i.currency_code), 0) >= i.total THEN 'paid' ELSE 'partial' END
WHERE i.id IN (SELECT id FROM credits);
