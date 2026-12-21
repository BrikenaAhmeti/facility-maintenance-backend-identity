import { NotFoundException } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { dateStart } from './billing-calendar';
import type { InvoiceDetails } from './billing-queries';

const money = new Intl.NumberFormat('en-IE', {
  style: 'currency',
  currency: 'EUR',
  currencyDisplay: 'code',
});
const dateLabel = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  timeZone: 'UTC',
});

export async function receiptPdf(invoice: InvoiceDetails) {
  const { receipt, cash, paidThrough } = invoice;
  if (invoice.status !== 'paid' || !receipt) {
    throw new NotFoundException('Receipt not found');
  }
  const document = new PDFDocument({
    size: 'A4',
    margin: 54,
    info: {
      Title: 'Mandat pagese / Payment receipt',
      Author: 'DomusCare',
      CreationDate: receipt.issuedAt,
    },
  });
  const chunks: Buffer[] = [];
  const contents = new Promise<Buffer>((resolve, reject) => {
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    document.once('error', reject);
    document.once('end', () => resolve(Buffer.concat(chunks)));
  });

  document.fillColor('#384238').font('Helvetica-Bold').fontSize(12).text('DomusCare');
  document.moveDown(0.6).fontSize(24).text('Mandat pagese / Payment receipt');
  document
    .moveDown()
    .fontSize(28)
    .text(money.format(invoice.totalCents / 100));
  document.moveDown(0.8);
  document
    .strokeColor('#A38D5A')
    .moveTo(54, document.y)
    .lineTo(document.page.width - 54, document.y)
    .stroke();
  document.moveDown(0.8);
  const rows = [
    ['Klienti / Client', invoice.clientName.replace(/\s+/g, ' ')],
    ['Fatura / Invoice', invoice.id],
    ['Mandati / Receipt', receipt.id],
    [
      'Mënyra e pagesës / Payment method',
      cash ? 'Para në dorë / Cash' : 'Pagesë provë / Test payment',
    ],
    [
      'Data e pagesës / Payment date',
      dateLabel.format(cash ? dateStart(cash.collectedOn) : receipt.issuedAt),
    ],
  ];
  if (paidThrough)
    rows.push(['Paguar deri më / Paid through', dateLabel.format(dateStart(paidThrough))]);
  if (cash) rows.push(['Referenca / Reference', cash.reference.replace(/\s+/g, ' ')]);
  for (const [label, value] of rows) {
    document.font('Helvetica-Bold').fontSize(10).text(label);
    document.font('Helvetica').fontSize(12).text(value).moveDown(0.65);
  }
  document.end();
  return { data: await contents, id: receipt.id };
}
