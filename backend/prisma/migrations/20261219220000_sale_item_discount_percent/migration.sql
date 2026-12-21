-- A sale's discount is given per product line, not against the whole invoice:
-- it is something the shop gives the customer on a particular item. This
-- records the percentage that produced the line's `discount` amount, so the
-- invoice can print "10%" rather than an unexplained figure.
--
-- Nullable with no default change, so every existing SaleItem keeps the exact
-- discount amount and line total it already had.
ALTER TABLE `SaleItem` ADD COLUMN `discountPercent` DECIMAL(6,3) NULL;
