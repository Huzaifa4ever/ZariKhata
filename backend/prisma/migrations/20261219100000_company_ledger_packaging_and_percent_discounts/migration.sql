-- Company Ledger, product packaging and percentage discounts.
--
-- Every column added here is NULLable with no default change, so existing
-- rows keep exactly the values they had and every balance recomputes to the
-- same figure it did before. No data is rewritten by this migration.

-- Product packaging / unit size ("800 ml", "50 kg"). What is inside one unit,
-- never how many units moved.
ALTER TABLE `Product` ADD COLUMN `packSize` VARCHAR(191) NULL;

-- How an invoice discount was entered. `discount` stays the money figure that
-- every total and report is built from; this only records the percentage so
-- the invoice can print "10% (Rs 1,000)".
ALTER TABLE `Sale` ADD COLUMN `discountPercent` DECIMAL(6,3) NULL;
ALTER TABLE `Purchase` ADD COLUMN `discountPercent` DECIMAL(6,3) NULL;

-- An operating expense can name the company it relates to (freight, loading).
-- It stays an expense: no ledger entry, no effect on the payable.
ALTER TABLE `Expense` ADD COLUMN `supplierId` INTEGER NULL;
CREATE INDEX `Expense_businessId_supplierId_idx` ON `Expense`(`businessId`, `supplierId`);
ALTER TABLE `Expense` ADD CONSTRAINT `Expense_supplierId_fkey`
  FOREIGN KEY (`supplierId`) REFERENCES `Supplier`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- Corrections to a company account that move no money (credit notes, agreed
-- write-downs, a wrong opening balance). Posts an ordinary LedgerEntry; this
-- table carries the reason and the author.
CREATE TABLE `SupplierAdjustment` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `businessId` INTEGER NOT NULL,
  `supplierId` INTEGER NOT NULL,
  `direction` ENUM('DEBIT', 'CREDIT') NOT NULL,
  `amount` DECIMAL(14,2) NOT NULL,
  `adjustmentDate` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `reason` VARCHAR(191) NOT NULL,
  `createdByUserId` INTEGER NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `SupplierAdjustment_businessId_supplierId_idx`(`businessId`, `supplierId`),
  INDEX `SupplierAdjustment_businessId_adjustmentDate_idx`(`businessId`, `adjustmentDate`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `SupplierAdjustment` ADD CONSTRAINT `SupplierAdjustment_businessId_fkey`
  FOREIGN KEY (`businessId`) REFERENCES `Business`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `SupplierAdjustment` ADD CONSTRAINT `SupplierAdjustment_supplierId_fkey`
  FOREIGN KEY (`supplierId`) REFERENCES `Supplier`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
