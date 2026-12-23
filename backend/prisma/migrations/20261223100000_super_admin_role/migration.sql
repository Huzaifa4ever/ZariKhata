-- A third role, for the maintainer of the installation as distinct from the
-- shopkeeper who owns the business.
--
-- Purely additive: the enum gains a value, the default is unchanged, and no
-- existing row is rewritten. Every current user keeps the role it had.
ALTER TABLE `User` MODIFY COLUMN `role` ENUM('OWNER', 'EMPLOYEE', 'SUPER_ADMIN') NOT NULL DEFAULT 'EMPLOYEE';
