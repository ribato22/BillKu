#!/bin/sh
set -eu

name="billku-offline-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
trap 'exit 1' INT TERM
docker run -d --name "$name" --network none -e DATABASE_URL=file:/app/data/billku.db \
  -e PORT=4000 -e JWT_SECRET="$(openssl rand -hex 32)" "$1" >/dev/null

attempt=0
until docker exec "$name" node -e 'fetch("http://127.0.0.1:4000/health").then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })' 2>/dev/null; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ] || [ "$(docker inspect -f '{{.State.Running}}' "$name")" != true ]; then
    docker logs "$name"
    exit 1
  fi
  sleep 1
done
echo 'BillKu started from an empty SQLite database without network access.'

docker exec -i "$name" node --input-type=commonjs <<'NODE'
const assert = require('node:assert/strict');
const { documentHtml } = require('./dist/src/pdf/document');
const { PdfService } = require('./dist/src/pdf/pdf.service');

async function checkOfflinePdf() {
  const service = new PdfService();
  try {
    const html = documentHtml({
      title: 'Faktur', number: 'INV-TEST', businessName: 'Studio Sela',
      body: '<section class="highlight"><strong>Rp750.000</strong></section>',
    });
    const pdf = await service.generatePdf(html);
    assert.equal(pdf.toString('ascii', 0, 5), '%PDF-');
    assert.ok(pdf.includes('InstrumentSerif'), 'The PDF must embed the bundled title font');
    console.log('BillKu rendered an invoice with bundled fonts without network access.');
  } finally {
    await service.onModuleDestroy();
  }
}
checkOfflinePdf().catch(error => { console.error(error); process.exitCode = 1; });
NODE
