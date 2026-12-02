ALTER TABLE "payments" ADD COLUMN "gateway_link_id" TEXT
  REFERENCES "payment_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Earlier gateway receipts identify the settled order in their note. Link only
-- unambiguous matches with the recorded invoice, amount, time and order reference.
WITH candidates AS (
  SELECT p.id AS payment_id, l.id AS link_id,
         count(*) OVER (PARTITION BY p.id) AS link_count,
         count(*) OVER (PARTITION BY l.id) AS receipt_count
  FROM payments p
  JOIN payment_links l ON l.invoice_id = p.invoice_id AND l.amount = p.amount
                       AND l.paid_at = p.date AND l.external_id IS NOT NULL
  WHERE l.status = 'PAID' AND p.currency_code = 'IDR' AND p.note LIKE 'Paid via MIDTRANS - %'
    AND substr(p.note, -length(l.external_id)-2) = '(' || l.external_id || ')'
)
UPDATE payments SET gateway_link_id = c.link_id
FROM candidates c WHERE c.payment_id = payments.id AND c.link_count = 1 AND c.receipt_count = 1;

CREATE UNIQUE INDEX "payments_gateway_link_id_key" ON "payments"("gateway_link_id");
