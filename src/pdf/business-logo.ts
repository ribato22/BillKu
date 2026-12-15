import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

type BrandedDocument = { businessId: string; business: { logoUrl: string | null } };

// Puppeteer's HTML has no origin. Embed this business's upload without fetching a user-provided URL.
export async function uploadedLogo(document: BrandedDocument): Promise<string | null> {
  const match = document.business.logoUrl?.match(/^\/api\/v1\/business\/logo\/([\w-]+)\.(png|jpe?g|webp|gif)$/i);
  if (!match || match[1] !== document.businessId) return null;
  const file = join(process.cwd(), 'data', 'logos', `${match[1]}.${match[2]}`);
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 5 * 1024 * 1024) return null;
    const mime = match[2].toLowerCase().replace(/^jpg$/, 'jpeg');
    return `data:image/${mime};base64,${await readFile(file, 'base64')}`;
  } catch {
    // Old backups can retain the logo reference without the file.
    return null;
  }
}

// Visual templates contain a logo slot and a currency prefix on each price.
// Line values already include the currency, in the correct prefix or suffix position.
export async function prepareTemplate(template: string, document: BrandedDocument): Promise<string> {
  const logo = template.includes('{{businessLogo}}') ? await uploadedLogo(document) : null;
  const img = logo ? `<img src="${logo}" alt="" style="max-width:100%;max-height:100%;object-fit:contain">` : '';
  return template
    .replaceAll('{{businessLogo}}', () => img)
    .replace(/\{\{currencySymbol\}\}\s*(\{\{(?:unitPrice|total)\}\})/g, '$1');
}
