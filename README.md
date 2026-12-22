<div align="center">

<img src="frontend/public/logo.png" alt="BillKu Logo" width="200" />

# BillKu

### Open-Source Billing & Business Management Platform

[![MIT License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![NestJS](https://img.shields.io/badge/NestJS-10-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)](https://nextjs.org)
[![Prisma](https://img.shields.io/badge/Prisma-6-2D3748?logo=prisma&logoColor=white)](https://prisma.io)
[![Docker](https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white)](https://hub.docker.com/r/ribato/billku)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://typescriptlang.org)
[![Sponsor](https://img.shields.io/badge/Sponsor-%E2%9D%A4-ea4aaa?logo=github-sponsors&logoColor=white)](https://github.com/sponsors/ribato22)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/ribato)

**Free & Open Source • Self-Hosted • Offline-Ready • WhatsApp Integrated**

[Official website](https://billku.id/) · [Panduan instalasi mandiri](https://billku.id/panduan/) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md) · [Sponsor 💖](https://github.com/sponsors/ribato22) · [Report Bug](https://github.com/ribato22/BillKu/issues)

</div>

---

## Overview

BillKu is a comprehensive, self-hosted billing and business management platform designed for small and medium enterprises (SMEs). Built with modern technologies, it provides enterprise-grade features including invoicing, CRM, POS, HR & payroll, inventory management, and financial reporting — all in a single, unified platform.

## Use BillKu online or host it yourself

**Online.** Create a business account, send a customer an invoice link, record an installment and share the receipt. Customers can open their documents on a phone without signing in. From the dashboard you can see overdue invoices and the balance still due. [Use BillKu online](https://billku.id/register)

The public pilot stores business records on BillKu's server. It runs on Railway Free and may pause if the hosting allowance runs out. Encrypted database backups are scheduled daily. If you forget your password, select **Forgot password** on the sign-in page to receive a recovery link by email. [Sign in to BillKu](https://billku.id/login)

**Your own server.** Install BillKu with Docker to manage your own data, availability and backups. [Self-hosting instructions](#quick-start) · [Backup and restore guide](docs/pemulihan-cadangan.md)

---

## Features

### 📋 Invoicing & Billing
- Full invoice lifecycle management (Draft → Sent → Partial → Paid → Overdue)
- Customer links retry temporary loading failures while the server wakes up
- Quotations with customer approval, revocable links and conversion to invoices
- Cash and credit purchases with partial deliveries, supplier installments and outstanding balances by currency
- Audited supplier installment corrections and cancellations
- Partial and full sales returns with optional restocking, credit notes, manual refund records and customer receipts
- Reports reconcile legacy invoices and purchases with different decimal precision in the same currency
- Owners can complete missing historical costs and correct only manual entries with a margin preview and audit history
- Sales return corrections and cancellations retain customer proof and reconcile stock, credits and confirmed refunds
- Purchase returns reduce payables and support partial refunds, deliveries in stages and returns of defective replacements
- Stock cards with physical counts, delivery corrections and moving weighted average costs
- Customer link management for invoices, receipts, statements, quotations and BillKu checkout pages
- Sales orders
- Credit notes and delivery notes
- Recurring invoices with automated generation (cron-based)
- Customizable invoice templates with PDF export
- Invoices and outstanding balances grouped by currency
- Flexible invoice numbering with customizable patterns

### 📊 Financial Reporting
- Real-time dashboard with KPI widgets
- Cash-basis Profit & Loss with historical cost of goods sold, gross and net margins and incomplete cost warnings
- Balance sheets for today or a selected WIB date, with prior month comparison and per-currency snapshots in new month-end archives. A warning identifies incomplete inventory history.
- Opening cash and bank balances by account, currency and effective date. Compare book cash with actual funds and each bank statement with imported movements. Enter only starting funds that are not already recorded.
- Cash flow statement
- General ledger
- Receivables aging report
- VAT summary and two e-Faktur CSV layouts by currency and WIB issue date. Review issued amounts before returns and validate the export against your filing requirements.

### 🤝 CRM (Customer Relationship Management)
- Deal pipeline with 5 configurable stages
- Activity tracking (calls, emails, meetings)
- Customer tagging and segmentation
- Contact management with transaction history

### 🛒 POS (Point of Sale)
- Mobile and desktop register with separate cashier and supervisor invitations
- Owners can correct or cancel the latest active return with a stock and cash preview and a private audit trail
- Optional linked drawer per shift, transfers, deposits, operating expenses and closing differences
- Product search, barcode assignment and manual or camera scanning on compatible browsers
- Cash, transfer and manual QRIS recording with stock deduction and interrupted sale recovery
- Share receipts or print at 58 or 80 mm
- Complete missing historical costs and reconcile noncash payouts with bank deposits

### 👥 HR & Payroll
- Employee records (tax ID, social security, bank details)
- Automated payroll generation (base salary + allowances + deductions)
- Attendance tracking (clock in/out)
- Payroll approval workflow

### 🔌 Integrations
- **WhatsApp** — Send invoices and payment reminders automatically
- **Payment gateway** — Midtrans Snap checkout for IDR invoices.
- **Late settlements** — Owners can reopen closed periods and reverify queued Midtrans payments before posting the original dates and issuing receipts.
- **Bank reconciliation** — Split one incoming transfer across 2–20 issued invoices for one customer in the same currency. Assign a surplus to one fully covered invoice with explicit consent. Moving a transfer to a smaller debt also requires consent to save the excess. Review the balances and receipt changes before confirming.
- **E-commerce** — Tokopedia, Shopee, Lazada, Bukalapak marketplace sync
- **Email** — SMTP-based notifications
- **PDF** — Server-side PDF generation via Puppeteer

### 🛡️ Platform & Security
- Staff can read the active business's invoice archive, individual invoice PDFs, payments and balances, customers, and product catalog.
- Admins can also add or edit customers and products and invite staff. Owners manage financial transactions, sender and gateway settings, team roles, and other business operations.
- In **Team**, enter the recipient's email and copy their private invitation link. It is valid for three days and can be accepted once. Reissue pending invitations created before this release. An existing user signs in with their own password and can switch businesses from the dashboard header. A new user sets a password when accepting.
- Comprehensive audit logging
- Data deletion requests and legal holds
- Custom fields for extensible data models
- Interactive API documentation (Swagger/OpenAPI)
- Docker-ready deployment

---

## Tech Stack

| Layer | Technology | Version |
|-------|-----------|---------|
| **Backend** | NestJS + TypeScript | 10.x / 5.x |
| **Frontend** | Next.js + React | 16.x / 19.x |
| **Database** | SQLite on a persistent volume in the Docker installation | — |
| **ORM** | Prisma | 6.x |
| **Authentication** | JWT (access + refresh tokens) | — |
| **PDF Engine** | Puppeteer + Chromium | — |
| **Containerization** | Docker (multi-stage builds) | — |

---

## Quick Start

### Option 1: Docker (Recommended)

Install Git and Docker with Compose v2. Start Docker, then clone BillKu and open its directory. The installer generates a signing key on the first run and starts the web app and API. [Panduan lengkap dalam bahasa Indonesia](docs/instalasi-mandiri.md)

```bash
git clone https://github.com/ribato22/BillKu.git
cd BillKu
```

On Linux or macOS, run:

```sh
sh ./install.sh
```

On Windows, run in PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1
```

Open [BillKu on this computer](http://localhost:4001/register) to create the owner account. For customer links that open from a phone, use your own HTTPS address as described in the [installation guide](docs/instalasi-mandiri.md). For an existing v1.1.1 SQLite volume, follow the [upgrade procedure](#upgrading-a-v111-sqlite-volume) first.

**Access the application:**

| Service | URL |
|---------|-----|
| Frontend | http://localhost:4001 |
| Backend API | http://localhost:4000 |
| API Documentation | http://localhost:4000/api/docs |

### Option 2: Local Development

For source development, install Node.js 22.16 or later in the Node.js 22 line and npm.

```bash
# Clone the repository
git clone https://github.com/ribato22/BillKu.git
cd BillKu

# Install backend dependencies
npm install

# Configure environment
cp .env.example .env
# Generate a secret and set JWT_SECRET in .env to the output
node -p "require('node:crypto').randomBytes(32).toString('hex')"

# Initialize database
npx prisma generate
npx prisma db push
npx prisma db seed

# Start backend (port 4000)
npm run start:dev -- --env-file .env
```

In a separate terminal:

```bash
# Install frontend dependencies
cd frontend
npm install

# Start frontend (port 4001)
npm run dev -- --port 4001
```

---

## Project Structure

```
BillKu/
├── src/                        # Backend source (NestJS)
│   ├── auth/                   # Authentication & RBAC
│   ├── customers/              # Customer management
│   ├── products/               # Product & inventory
│   ├── invoices/               # Invoice lifecycle
│   ├── payments/               # Payment processing
│   ├── quotations/             # Quotation management
│   ├── crm/                    # CRM module
│   ├── pos/                    # Point of Sale
│   ├── hr/                     # HR & Payroll
│   ├── reports/                # Financial reports
│   ├── settings/               # Application settings
│   └── ...                     # Additional modules
├── frontend/                   # Frontend source (Next.js)
│   ├── src/
│   │   ├── app/                # App router pages
│   │   ├── components/         # Reusable UI components
│   │   ├── hooks/              # Custom React hooks
│   │   └── lib/                # Utility functions
│   └── public/                 # Static assets
├── prisma/                     # Database schema & seeds
├── docs/                       # Technical documentation
├── docker-compose.yaml         # Container orchestration
├── Dockerfile                  # Backend container
└── frontend/Dockerfile         # Frontend container
```

---

## Configuration

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `DATABASE_URL` | Database connection string | `file:./dev.db` |
| `JWT_SECRET` | Secret key for JWT signing | — (required) |
| `JWT_ACCESS_EXPIRES_IN` | Access token TTL | `15m` |
| `JWT_REFRESH_EXPIRES_IN` | Refresh token TTL | `7d` |
| `PORT` | Backend server port | `3000` (`4000` in the example file) |
| `NODE_ENV` | Environment mode | `development` |
| `FRONTEND_URL` | Public browser origin for customer invoices, checkout returns, and account recovery | `http://localhost:4001` in the example file |
| `WHATSAPP_SESSION_DIR` | Private device credentials directory. The Railway pilot uses `/app/data/.wa-sessions` on its mounted volume. | `.wa-sessions` in the API working directory |
| `BILLKU_BACKUP_DRILL` | Set to `1` for a deployment to verify a temporary restoration of the mounted SQLite database during startup. | `0` |
| `SMTP_HOST` | SMTP server host | — (optional) |
| `SMTP_PORT` | SMTP server port | `587` |
| `SMTP_USER`, `SMTP_PASS` | Server SMTP credentials for account recovery | — |
| `SMTP_FROM` | Sender address authorized by your SMTP provider | `SMTP_USER` |
| `RESEND_API_KEY`, `RECOVERY_EMAIL_FROM` | HTTPS delivery for password recovery. Use a Resend sending key and verified sender address on Railway Free or Trial. When configured, recovery uses this provider. | — |
| `WA_ENABLED` | Enable WhatsApp integration | `false` |

See [`.env.example`](.env.example) for the complete configuration reference.

### Password recovery

Set `FRONTEND_URL` in the backend environment to the public HTTPS origin users visit, such as `https://billing.example.com`. Use the origin alone. The API adds the reset page and one-time token to each link.

On Railway Free or Trial, set `RESEND_API_KEY` and `RECOVERY_EMAIL_FROM` on the API service for HTTPS delivery. The sender must be authorized by your Resend account. See [Railway outbound networking](https://docs.railway.com/networking/outbound-networking).

For a public installation, add a dedicated sending subdomain in Resend. In your DNS zone, enter the DKIM and return-path records shown for that subdomain. Once Resend reports **Verified**, create a **Sending access** key restricted to the verified domain and set the sender to an address on it. The BillKu deployment uses the application’s HTTPS origin for reset links. A separate static website can link to the app. [Resend DNS setup on Cloudflare](https://resend.com/docs/guides/dns/cloudflare) · [Resend API key permissions](https://resend.com/docs/dashboard/api-keys/introduction)

After redeploying the API, check `/api/v1/auth/password-recovery/status` on the application. An `available: true` response confirms the settings are present. To verify delivery, request a reset for a dedicated test account, open the email, change the password and sign in with the new password.

For SMTP installations, set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` and `SMTP_PASS` on the API. Use STARTTLS on port 587 or implicit TLS on port 465. Store credentials in the deployment's secret settings or the untracked root `.env`. After editing the file, run `docker compose up -d api` to apply the settings.

Recovery links expire after 15 minutes. Users can request a replacement after one minute, including after a mail delivery failure. The latest link replaces the previous one. After a successful reset, sign in again on each device. Users with recovery links issued before this upgrade should request a new link.

For local testing, set `FRONTEND_URL=http://localhost:4001` explicitly and use a development SMTP mailbox. This loopback address also works with the local Compose setup when you open the email on the same machine. The form shows the same acknowledgement for every submitted email. Check the test mailbox to confirm delivery.

---

## Deployment

### Public website on Cloudflare Pages

From the repository root, run `npm --prefix frontend ci --legacy-peer-deps` and `npm --prefix frontend run build:site`. The directory `frontend/site/out` contains the Indonesian and English homepages and the installation guide at `/panduan/`. Upload the contents of that directory to the Pages project. When using a ZIP, `index.html` must be at its root. After the Pages preview works, add `billku.id` under **Custom domains** in the Cloudflare account that manages the DNS zone. [Cloudflare Pages direct upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) · [Custom domains](https://developers.cloudflare.com/pages/configuration/custom-domains/)

### Production with Docker

Use a generated `JWT_SECRET` unique to the installation and keep it stable across restarts. Production startup requires a configured secret and rejects the public example values. When upgrading a deployment that used an example value, replace it in the API environment and have users sign in again.

The API includes a command for online SQLite snapshots, checksum verification and recovery into an empty volume. The operator guide covers Railway and Docker Compose. [Panduan cadangan dan pemulihan](docs/pemulihan-cadangan.md)

To use the v2.65.0 API and web images, combine `docker-compose.yaml` with `compose.release.yaml`. Keep your volumes and environment. Verify a SQLite backup before updating the API, then the web service. This release keeps the v2.62.0 database schema. Check uncertain bank imports from the dashboard in the original browser before submitting anything again. In the cash book, owners can review available funds including transfer fees and reconcile physical cash after closing the register. Adjustments stay separate from sales and expenses. Check the source drawer before withdrawing cash and review payments and refunds at handover. After a lost bank reconciliation response, check its status in the original browser before retrying. Review pending QRIS receipts and refunds before closing a month. Bulk QRIS can match an archived pending item to an open deposit within 31 Jakarta calendar days. The fee is dated on the bank deposit. Existing handovers, payouts and fees stay intact. Review any historical QRIS fee that may include a refund before matching the refund elsewhere. Close any sessions opened before v2.35.0 and open new ones. Reload open tabs. Keep browser storage until you resolve any pending transactions.

In **Bank reconciliation**, check existing receipts and records up to three Jakarta calendar days either side of the bank date. Review possible internal transfers and supplier refunds before confirming a separate customer payment. For a combined deposit, select 2–20 existing transfer receipts from different invoices for one customer. The amounts must add up exactly. Linking and unlinking preserve cash balances and receipts.

In **Overview**, follow pending cost changes to **Products** and compare them with the latest stock valuation. Month-end closing waits for relevant edits in this browser to sync. Check each device for offline changes before closing. Integrations that edit or clear costs need the [updated product API](docs/api-spec.md#products).

In **Payments**, owners can correct a manual payment's date, method, receiving account, amount or target invoice. Check the cash movements and invoice balances before confirming. Share the replacement receipt after the correction.

Give each operator a separate account through **Team**. Cashiers can sell from the catalog at the listed price and reprint their own receipts. Supervisors can also void receipts, process customer returns across shifts and record cash movements on their own shift. Owners can close a departed cashier's shift after counting the drawer.

Link a dedicated cash account when opening a shift to record movements. Opening cash is a physical count. Record a new float transfer only when money actually moves. Deposits create internal transfers and drawer expenses create expense records. Avoid entering these a second time in the cash book. Record any real money movement separately with the bank or customer.

Open **Sales → Point of sale** or use the [POS API](docs/api-spec.md#pos). Confirm that funds have arrived before recording a transfer or QRIS sale. These buttons record a payment manually. If a reply is lost, check the existing sale from Overview. Complete missing costs in **Profit and loss** using evidence from the sale date. In **History**, search for a receipt across shifts. Review the change, record a private reason and confirm. Void a mistaken sale or record an item return for an actual customer refund. Return records do not transfer money. Select **Bulk QRIS** in bank reconciliation to check a deposit against up to 500 QRIS receipts. Review older receipts with missing currency details separately as their amounts are excluded from totals.

In **Bank reconciliation**, link a deposit to existing noncash receipts from the same bank account or unassigned receipts within three Jakarta calendar days. Enter any withheld fee explicitly. The deposit must equal the receipt total less the fee. Unlink from the bank entry to remove the fee and return the receipts to their original assignments.

For internal transfers, review the debit, credit and booking dates and any fee. Both bank entries and the booking must fall within three Jakarta calendar days of each other in open periods. Matching reuses a recorded transfer. A new transfer posts on the debit date. Month-end checks explain transfers crossing the cutoff without changing book or bank dates.

In **Products**, archive a discontinued item to hide it from new orders while keeping inventory, historical documents and return access. Archive and restore require an online owner session and a synchronized item. Existing quotations and recurring schedules keep their original terms.

In **Purchase orders**, review the stock, payable and outstanding claim before correcting the return quantity. To cancel, select **Cancel return** and give a reason. An active refund or replacement blocks changes. Corrections preserve the original record, require open periods and never post a cash refund.

In **Overview → Needs review**, check interrupted payments, customer balances and refunds, expenses, transfers, purchases, credit notes, delivery notes, sales returns, stock changes and month closes or reopenings. Use the same browser, business and owner account. Checking reads the status only. Open the original form to confirm the result or review a missing record before resending. Never repeat a cash refund when checking a return. Review quotations and recurring invoices on their own pages.

For an interrupted stock count or adjustment, check the current stock card before entering another change. Month close warns about unresolved local references through the selected month in Jakarta, including undated actions. If a close or reopen request is missing, **Review again** rechecks the reference and loads a fresh report. Re-enter the confirmation details and review the latest warnings before submitting another request.

For collection lists, use **Collectible** in the invoice CSV. Amounts are in the minor units of each row's currency. **Book Remaining** is the posted balance. When **Pending Posting** is yes, **Collectible** is zero, the legacy **Remaining** field is blank and the invoice stays out of open and overdue collection lists. Re-export after posting. **Refunded** and **Net Paid** keep their original column positions.

[Install or upgrade using the release images](docs/instalasi-mandiri.md#image-docker-v2260)

#### Upgrading a v1.1.1 SQLite volume

v1.1.1 created the SQLite schema without recording Prisma migrations. Before upgrading an existing volume, stop BillKu and take a backup of the SQLite database. Keep the same Compose project and volume. From the updated checkout, with the existing `.env` in place:

```bash
docker compose stop
# Take and verify a backup of the stopped SQLite volume before continuing.
docker compose build api
docker compose run --rm --no-deps api baseline-v1.1.1
docker compose up -d --build
```

The baseline command compares the existing schema to the v1.1.1 migration history and records only that history. If it reports a difference or unfinished migration, stop and review the database before proceeding. Fresh volumes can start directly with `docker compose up -d`. Startup stops if a migration fails.

#### New installation

```bash
# Clone and configure
git clone https://github.com/ribato22/BillKu.git
cd BillKu
cp .env.example .env

# Set production values
# - Generate a strong JWT_SECRET
# - Set NODE_ENV=production
# - Configure FRONTEND_URL

# Deploy
docker compose up -d --build

# Verify
docker compose ps
curl http://localhost:4000/health
```

### Pilot with Cloudflare Tunnel

Run both Compose services on an always-on PC, mini PC or VPS with persistent storage. SQLite and WhatsApp sessions live in Docker volumes on that host. If the machine loses power or Internet access, the public application is unavailable.

1. On the host, follow the Docker installation steps above. Set `BILLKU_BIND_ADDRESS=127.0.0.1` and `FRONTEND_URL` to your public HTTPS address in the root `.env`. For example, use `https://pilot.billku.id` if you control that hostname.
2. Start both services with `docker compose up -d --build`. Check the API at `http://127.0.0.1:4000/health` and the frontend at `http://127.0.0.1:4001/login` from the host.
3. Install `cloudflared` as a service on that same host. In Cloudflare, create a named tunnel and publish the pilot hostname with service URL `http://127.0.0.1:4001`. The frontend already forwards `/api/*` to the API over the Compose network. [Cloudflare Tunnel setup](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)
4. Verify sign-in, create a test invoice, record a partial payment and check the balance through the public hostname before directing customers there. Back up the database to a separate device and verify a restore before relying on it for customer records.

### Cloudflare Workers frontend

Build the Next.js frontend from `frontend/`. For the `billku` Worker, set the Cloudflare build root to `frontend`, the build command to `npm run build:workers`, and the deploy command to `npx wrangler deploy`. Set the Worker's runtime variable `BACKEND_URL` to a separate HTTPS origin that Cloudflare can reach and that routes to the Docker API. Use the origin alone, for example `https://api.example.com`. Browser requests to `/api/*` stay on the frontend domain and are forwarded to the backend, including the authentication cookie.

To test locally, start the Docker API with a disposable database and expose it on `127.0.0.1:4400`. Then run the frontend from `frontend/`:

```bash
npm ci
npm run build:workers
npm run preview:workers -- --ip 127.0.0.1 --port 4401 --var BACKEND_URL:http://127.0.0.1:4400
```

With Chromium installed for Playwright, run the browser regression in a separate terminal from `frontend/`:

```bash
BILLKU_TEST_BASE_URL=http://127.0.0.1:4401 npm run test:registration
```

### Production with Nginx (Recommended)

For production deployments, use Nginx as a reverse proxy with SSL:

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location /api {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:4001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

---

## Documentation

| Document | Description |
|----------|-------------|
| [API Specification](docs/api-spec.md) | REST API endpoints and request/response formats |
| [Technical Design](docs/technical-design.md) | Architecture decisions and system design |
| [Invoice Numbering](docs/invoice-numbering-spec.md) | Customizable invoice number pattern specification |
| [Deletion & Retention](docs/deletion-retention-policy.md) | Draft retention and deletion policy |
| [Testing Guide](TESTING_GUIDE.md) | How to run and write tests |
| [Changelog](CHANGELOG.md) | Version history and release notes |

---

## Contributing

We welcome contributions from the community! Please read our [Contributing Guide](CONTRIBUTING.md) for details on our development process, coding standards, and how to submit pull requests.

See also:
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Security Policy](SECURITY.md)

---

## Support

If BillKu helps your business, consider supporting the project:

<a href="https://github.com/sponsors/ribato22">
  <img src="https://img.shields.io/badge/Sponsor_on_GitHub-%E2%9D%A4-ea4aaa?style=for-the-badge&logo=github-sponsors&logoColor=white" alt="Sponsor on GitHub" />
</a>
<a href="https://buymeacoffee.com/ribato">
  <img src="https://img.shields.io/badge/Buy_Me_a_Coffee-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Buy Me a Coffee" />
</a>

Your support helps us maintain the project and build new features.

---

## License

This project is licensed under the [MIT License](LICENSE) — free for personal and commercial use.

---

<div align="center">

**Built with ❤️ for small businesses everywhere**

[Open BillKu](https://billku.id/) · [Report Bug](https://github.com/ribato22/BillKu/issues) · [Request Feature](https://github.com/ribato22/BillKu/issues)

</div>
