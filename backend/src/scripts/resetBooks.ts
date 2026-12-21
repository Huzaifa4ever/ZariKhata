/**
 * Clear the books and start the shop again from zero.
 *
 * What survives: the business, its users, farmers, suppliers, products,
 * categories, expense categories, cash/bank accounts, tasks, and the stock
 * physically on the shelf - with its per-batch cost and expiry dates intact.
 *
 * What goes: every transaction. Sales, purchases, their returns and
 * deliveries, farmer and supplier payments, expenses, salary payments,
 * employee advances, supplier adjustments, and every ledger, cash-book and
 * stock-movement row behind them.
 *
 * Afterwards nobody owes anything, no company is owed anything, every cash
 * and bank account reads zero, and invoice numbering restarts at 1.
 *
 * ── on keeping the stock ────────────────────────────────────────────────
 * Stock is not a stored number; it is the sum of StockMovement rows, and all
 * of those are about to be deleted. So the quantity on hand is measured
 * first, and re-laid as a single OPENING_STOCK movement per batch once the
 * history is gone. Batches are reused rather than recreated, which is what
 * keeps each lot's purchase cost and - for an agrochemical shop, the
 * important one - its expiry date attached to the right goods.
 *
 * ── on being careful ────────────────────────────────────────────────────
 * This is not reversible. It takes a backup before it touches anything, does
 * all its work in one transaction, and refuses to run without --confirm.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { Prisma, StockMovementReason } from '@prisma/client';
import { prisma } from '../db/prisma';
import { recordStockMovement } from '../lib/stock';

const Decimal = Prisma.Decimal;

const CONFIRM_FLAG = '--confirm';
/** Also required, so a stray --confirm in someone's shell history is not enough. */
const PHRASE_FLAG = '--i-understand-this-deletes-every-transaction';

async function main() {
  const args = process.argv.slice(2);
  const confirmed = args.includes(CONFIRM_FLAG) && args.includes(PHRASE_FLAG);
  const keepStock = !args.includes('--zero-stock');

  const business = await prisma.business.findFirst();
  if (!business) throw new Error('No business row found - nothing to reset.');

  // ---- what is about to go -------------------------------------------------
  const before = await counts(business.id);
  const stockOnHand = await prisma.productBatch.findMany({
    where: { product: { businessId: business.id }, quantityRemaining: { gt: 0 } },
    select: { id: true, productId: true, quantityRemaining: true },
  });

  console.log(`\nBusiness: ${business.name} (#${business.id})`);
  console.log('\nAbout to delete:');
  for (const [label, n] of Object.entries(before)) {
    if (n > 0) console.log(`  ${String(n).padStart(6)}  ${label}`);
  }
  console.log('\nKeeping:');
  console.log(`  ${String(await prisma.farmer.count({ where: { businessId: business.id } })).padStart(6)}  farmers`);
  console.log(`  ${String(await prisma.supplier.count({ where: { businessId: business.id } })).padStart(6)}  companies / suppliers`);
  console.log(`  ${String(await prisma.product.count({ where: { businessId: business.id } })).padStart(6)}  products`);
  console.log(`  ${String(await prisma.user.count({ where: { businessId: business.id } })).padStart(6)}  users`);
  console.log(`  ${String(await prisma.account.count({ where: { businessId: business.id } })).padStart(6)}  cash / bank accounts`);
  console.log(
    keepStock
      ? `  ${String(stockOnHand.length).padStart(6)}  stock batches, re-laid as opening stock`
      : '       0  stock - every shelf will read empty',
  );
  console.log('\nAfter this: every balance reads zero and invoice numbers restart at 1.');

  if (!confirmed) {
    console.log(
      `\nNothing was changed. To actually do it, re-run with:\n` +
        `  npm run reset:books --workspace backend -- ${CONFIRM_FLAG} ${PHRASE_FLAG}\n`,
    );
    return;
  }

  // ---- backup first, always ------------------------------------------------
  // Run the project's own backup script rather than reimplementing it, so the
  // file this points at is the same shape `npm run restore` expects.
  console.log('\nTaking a backup before touching anything...');
  execFileSync('npx', ['tsx', path.resolve(__dirname, '../backup/createBackup.ts')], {
    cwd: path.resolve(__dirname, '../..'),
    stdio: 'inherit',
  });
  const latest = await prisma.backupRecord.findFirst({
    where: { businessId: business.id, status: 'SUCCESS' },
    orderBy: { startedAt: 'desc' },
  });
  if (!latest) throw new Error('Backup did not record a success - refusing to touch the books.');
  const backup = { filename: latest.filename };
  console.log(`Backup: ${backup.filename}`);

  // ---- the reset, in one transaction --------------------------------------
  await prisma.$transaction(
    async (tx) => {
      const businessId = business.id;

      // Expense and SalaryPayment point at each other, so the link has to be
      // broken before either can go.
      await tx.expense.updateMany({ where: { businessId }, data: { settledBySalaryPaymentId: null } });

      await tx.farmerPaymentAllocation.deleteMany({ where: { farmerPayment: { businessId } } });
      await tx.supplierPaymentAllocation.deleteMany({ where: { supplierPayment: { businessId } } });

      await tx.saleReturnItem.deleteMany({ where: { saleReturn: { businessId } } });
      await tx.saleReturn.deleteMany({ where: { businessId } });
      await tx.purchaseReturnItem.deleteMany({ where: { purchaseReturn: { businessId } } });
      await tx.purchaseReturn.deleteMany({ where: { businessId } });
      await tx.purchaseReceiptItem.deleteMany({ where: { receipt: { businessId } } });
      await tx.purchaseReceipt.deleteMany({ where: { businessId } });

      await tx.saleItem.deleteMany({ where: { sale: { businessId } } });
      await tx.purchaseItem.deleteMany({ where: { purchase: { businessId } } });
      await tx.sale.deleteMany({ where: { businessId } });
      await tx.purchase.deleteMany({ where: { businessId } });

      await tx.farmerPayment.deleteMany({ where: { businessId } });
      await tx.supplierPayment.deleteMany({ where: { businessId } });
      await tx.salaryPayment.deleteMany({ where: { businessId } });
      await tx.employeeAdvance.deleteMany({ where: { businessId } });
      await tx.expense.deleteMany({ where: { businessId } });
      await tx.supplierAdjustment.deleteMany({ where: { businessId } });

      await tx.ledgerEntry.deleteMany({ where: { businessId } });
      await tx.accountTransaction.deleteMany({ where: { businessId } });
      await tx.stockMovement.deleteMany({ where: { businessId } });

      // Batches are kept only where they still hold goods; an empty one is
      // pure history now that the movements behind it are gone.
      await tx.productBatch.deleteMany({
        where: { product: { businessId }, quantityRemaining: { lte: 0 } },
      });

      // ---- every balance to zero ----
      await tx.farmer.updateMany({ where: { businessId }, data: { openingBalance: '0' } });
      await tx.supplier.updateMany({ where: { businessId }, data: { openingBalance: '0' } });
      await tx.account.updateMany({ where: { businessId }, data: { openingBalance: '0' } });

      // ---- the shelf, re-laid ----
      if (keepStock) {
        for (const batch of stockOnHand) {
          const quantity = new Decimal(batch.quantityRemaining.toString());
          // recordStockMovement is the only writer of quantityRemaining, so the
          // counter is zeroed and then brought back up by the movement itself -
          // the same rule the rest of the app follows.
          await tx.productBatch.update({
            where: { id: batch.id },
            data: { quantityReceived: quantity.toString(), quantityRemaining: '0' },
          });
          await recordStockMovement(tx, {
            businessId,
            productId: batch.productId,
            batchId: batch.id,
            reason: StockMovementReason.OPENING_STOCK,
            quantityChange: quantity.toString(),
            relatedType: 'BooksReset',
            relatedId: 0,
            notes: 'Opening stock carried over when the books were reset',
          });
        }
      } else {
        await tx.productBatch.deleteMany({ where: { product: { businessId } } });
      }

      // ---- numbering restarts ----
      await tx.invoiceSequence.updateMany({ where: { businessId }, data: { currentNumber: 0 } });

      // The audit log is deliberately kept and written to: the one thing that
      // should survive wiping the books is the record that they were wiped.
      await tx.auditLog.create({
        data: {
          businessId,
          action: 'RESET_BOOKS',
          entityType: 'Business',
          entityId: businessId,
          beforeData: before as unknown as Prisma.InputJsonValue,
          afterData: {
            backup: backup.filename,
            stockKept: keepStock,
            batchesCarried: keepStock ? stockOnHand.length : 0,
          },
        },
      });
    },
    { timeout: 120_000 },
  );

  const after = await counts(business.id);
  console.log('\nDone. Remaining transaction rows:');
  for (const [label, n] of Object.entries(after)) console.log(`  ${String(n).padStart(6)}  ${label}`);
  console.log(`\nRestore from ${backup.filename} if this was a mistake.`);
  console.log('Run `npm run reconcile --workspace backend` to confirm every balance reads zero.\n');
}

async function counts(businessId: number) {
  const [
    sales, purchases, farmerPayments, supplierPayments, expenses,
    salaryPayments, employeeAdvances, supplierAdjustments,
    ledgerEntries, accountTransactions, stockMovements,
    saleReturns, purchaseReturns, purchaseReceipts,
  ] = await Promise.all([
    prisma.sale.count({ where: { businessId } }),
    prisma.purchase.count({ where: { businessId } }),
    prisma.farmerPayment.count({ where: { businessId } }),
    prisma.supplierPayment.count({ where: { businessId } }),
    prisma.expense.count({ where: { businessId } }),
    prisma.salaryPayment.count({ where: { businessId } }),
    prisma.employeeAdvance.count({ where: { businessId } }),
    prisma.supplierAdjustment.count({ where: { businessId } }),
    prisma.ledgerEntry.count({ where: { businessId } }),
    prisma.accountTransaction.count({ where: { businessId } }),
    prisma.stockMovement.count({ where: { businessId } }),
    prisma.saleReturn.count({ where: { businessId } }),
    prisma.purchaseReturn.count({ where: { businessId } }),
    prisma.purchaseReceipt.count({ where: { businessId } }),
  ]);
  return {
    sales, purchases, 'farmer payments': farmerPayments, 'supplier payments': supplierPayments,
    expenses, 'salary payments': salaryPayments, 'employee advances': employeeAdvances,
    'supplier adjustments': supplierAdjustments, 'ledger entries': ledgerEntries,
    'cash & bank movements': accountTransactions, 'stock movements': stockMovements,
    'sale returns': saleReturns, 'purchase returns': purchaseReturns, deliveries: purchaseReceipts,
  };
}

main()
  .catch((err) => {
    console.error('\nReset FAILED - nothing was committed.\n', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
