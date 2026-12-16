export function formatCadPrice(minor) {
  if (!Number.isInteger(minor) || minor < 0) throw new Error('Invalid ticket price');
  return `$${(minor / 100).toFixed(2)}`;
}

export function parseCadPrice(value) {
  const match = String(value).trim().match(/^\$?(0|[1-9]\d{0,5})(?:\.(\d{1,2}))?$/);
  if (!match) throw new Error('Enter a ticket price in CAD, such as $20.00, with at most two decimal places.');
  const minor = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
  if (minor > 10_000_000) throw new Error('Ticket price cannot exceed $100000.00.');
  return minor;
}
