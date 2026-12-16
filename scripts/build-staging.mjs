import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';

const output = new URL('../dist-staging/', import.meta.url);
const source = new URL('../', import.meta.url);
const origin = 'https://humanagain-api-staging.humanagain-one.workers.dev';
const wrangler = await readFile(new URL('wrangler.toml', source), 'utf8');
const stagingConfig = wrangler.split('[env.staging]')[1]?.split('[env.development]')[0] || '';
const checkoutEnabled = /PAYMENTS_ENABLED\s*=\s*"true"/.test(stagingConfig);
const files = [
  'index.html', 'styles.css', 'app.js', 'account.css',
  'auth.html', 'auth.js', 'booking.html', 'host.html', 'host.js', 'price.mjs', 'host-profile.html', 'host-profile.js',
  'admin.html', 'admin.js', 'ticket.html', 'ticket.js',
];

await mkdir(output, { recursive: true });
for (const file of files) {
  const body = await readFile(new URL(file, source), 'utf8');
  let staging = body.replaceAll('https://api.humanagain.one', origin);
  if (file.endsWith('.html')) {
    staging = staging.replace('<body>', `<body><div style="background:#234c3c;color:#fff;text-align:center;padding:8px;font:600 14px system-ui">HUMAN AGAIN STAGING · SANDBOX CHECKOUT ${checkoutEnabled ? 'ENABLED' : 'DISABLED'}</div>`);
  }
  await writeFile(new URL(file, output), staging);
}
await cp(new URL('assets/', source), new URL('assets/', output), { recursive: true });
console.log(`Built ${files.length} staging files and static images for ${origin}`);
