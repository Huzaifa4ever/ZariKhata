import { apiRequest } from './client';
import type {
  Account,
  AccountStatement,
  Business,
  CompanyLedger,
  CompanySummaryRow,
  DashboardSnapshot,
  Expense,
  HeadlineFigures,
  ExpenseCategory,
  Farmer,
  Product,
  Purchase,
  Sale,
  Supplier,
  Task,
  User,
} from './types';

// --- auth ---
export const login = (username: string, password: string) =>
  apiRequest<{ token: string; user: User }>('/api/auth/login', { method: 'POST', body: { username, password } });
export const logout = () => apiRequest('/api/auth/logout', { method: 'POST' });
export const me = () => apiRequest<User>('/api/auth/me');

// --- business ---
export const getBusiness = () => apiRequest<Business>('/api/business');
export const updateBusiness = (data: Partial<Business>) =>
  apiRequest<Business>('/api/business', { method: 'PATCH', body: data });

// --- users ---
export const listUsers = () => apiRequest<User[]>('/api/users');
export const createUser = (data: { name: string; username: string; password: string; role?: string; monthlySalary?: number }) =>
  apiRequest<User>('/api/users', { method: 'POST', body: data });
export const updateUser = (id: number, data: Record<string, unknown>) =>
  apiRequest<User>(`/api/users/${id}`, { method: 'PATCH', body: data });
export const getMyProfile = () => apiRequest<User>('/api/users/me');
export const updateMyProfile = (data: {
  name?: string;
  username?: string;
  email?: string | null;
  currentPassword?: string;
  newPassword?: string;
}) => apiRequest<{ user: User; mustSignInAgain: boolean }>('/api/users/me', { method: 'PATCH', body: data });

// --- suppliers ---
export const listSuppliers = (q?: string) => apiRequest<Supplier[]>('/api/suppliers', { query: { q } });
export const getSupplier = (id: number) => apiRequest<Supplier>(`/api/suppliers/${id}`);
export const createSupplier = (data: Record<string, unknown>) =>
  apiRequest<Supplier>('/api/suppliers', { method: 'POST', body: data });
export const updateSupplier = (id: number, data: Record<string, unknown>) =>
  apiRequest<Supplier>(`/api/suppliers/${id}`, { method: 'PATCH', body: data });
export const getSupplierLedger = (id: number) => apiRequest(`/api/suppliers/${id}/ledger`);
export interface SupplierCatalogueRow {
  productId: number; name: string; sku: string; unit: string;
  lastCost: string; sellingPrice: string; profit: string; marginPercent: string;
  lastOrdered: string; lastInvoice: string; totalQuantity: string; timesOrdered: number;
}
export const getSupplierCatalogue = (id: number) =>
  apiRequest<{ count: number; rows: SupplierCatalogueRow[] }>(`/api/suppliers/${id}/catalogue`);

// --- farmers ---
export const listFarmers = (q?: string) => apiRequest<Farmer[]>('/api/farmers', { query: { q } });
export const getFarmer = (id: number) => apiRequest<Farmer>(`/api/farmers/${id}`);
export const createFarmer = (data: Record<string, unknown>) =>
  apiRequest<Farmer>('/api/farmers', { method: 'POST', body: data });
export const updateFarmer = (id: number, data: Record<string, unknown>) =>
  apiRequest<Farmer>(`/api/farmers/${id}`, { method: 'PATCH', body: data });
export const getFarmerLedger = (id: number) => apiRequest(`/api/farmers/${id}/ledger`);
export interface FarmerProductRow {
  productId: number; name: string; sku: string; unit: string;
  lastPrice: string; currentPrice: string; lastBought: string; lastInvoice: string;
  totalQuantity: string; totalValue: string; timesBought: number;
}
export const getFarmerProducts = (id: number) =>
  apiRequest<{ farmer: { name: string }; count: number; rows: FarmerProductRow[] }>(
    `/api/farmers/${id}/products`,
  );

// --- categories ---
export const listCategories = () => apiRequest<{ id: number; name: string }[]>('/api/categories');
export const createCategory = (name: string) =>
  apiRequest<{ id: number; name: string }>('/api/categories', { method: 'POST', body: { name } });

// --- products ---
export interface ProductFilters {
  q?: string;
  categoryId?: number;
  supplierId?: number;
  activeOnly?: boolean;
  lowStock?: boolean;
  outOfStock?: boolean;
  expiringSoon?: boolean;
  expired?: boolean;
}
export const listProducts = (filters: ProductFilters = {}) =>
  apiRequest<Product[]>('/api/products', { query: filters as Record<string, string | number | boolean | undefined> });
export const getProduct = (id: number) => apiRequest<Product>(`/api/products/${id}`);
export const createProduct = (data: Record<string, unknown>) =>
  apiRequest<Product>('/api/products', { method: 'POST', body: data });
export const updateProduct = (id: number, data: Record<string, unknown>) =>
  apiRequest<Product>(`/api/products/${id}`, { method: 'PATCH', body: data });
export const adjustStock = (
  id: number,
  data: { quantityChange: number; reason?: string; batchId?: number; expiryDate?: string; batchNumber?: string },
) =>
  apiRequest(`/api/products/${id}/adjust-stock`, { method: 'POST', body: data });

// --- purchases ---
export const listPurchases = (filters: Record<string, string | number | undefined> = {}) =>
  apiRequest<Purchase[]>('/api/purchases', { query: filters });
export const getPurchase = (id: number) => apiRequest<Purchase>(`/api/purchases/${id}`);
export const createPurchase = (data: Record<string, unknown>) =>
  apiRequest<Purchase>('/api/purchases', { method: 'POST', body: data });
/** Confirm an order has physically arrived. The only path that stocks ordered goods. */
export const receivePurchase = (id: number, data: Record<string, unknown>) =>
  apiRequest<Purchase>(`/api/purchases/${id}/receive`, { method: 'POST', body: data });
export interface PurchaseReceiptRow {
  id: number;
  receivedDate: string;
  notes: string | null;
  closedOrder: boolean;
  items: Array<{
    id: number;
    quantityAccepted: string;
    quantityRejected: string;
    quantityCancelled: string;
    purchaseItem: { product?: { name: string; unit: string } };
  }>;
}
export const listPurchaseReceipts = (id: number) =>
  apiRequest<PurchaseReceiptRow[]>(`/api/purchases/${id}/receipts`);
export const createPurchaseReturn = (data: Record<string, unknown>) =>
  apiRequest('/api/purchase-returns', { method: 'POST', body: data });

// --- sales ---
export const listSales = (filters: Record<string, string | number | undefined> = {}) =>
  apiRequest<Sale[]>('/api/sales', { query: filters });
export const getSale = (id: number) => apiRequest<Sale>(`/api/sales/${id}`);
export const createSale = (data: Record<string, unknown>) =>
  apiRequest<Sale>('/api/sales', { method: 'POST', body: data });
export const createSaleReturn = (data: Record<string, unknown>) =>
  apiRequest('/api/sale-returns', { method: 'POST', body: data });

// --- payments ---
export const listFarmerPayments = (farmerId?: number) =>
  apiRequest('/api/farmer-payments', { query: { farmerId } });
export const createFarmerPayment = (data: Record<string, unknown>) =>
  apiRequest('/api/farmer-payments', { method: 'POST', body: data });
export const listSupplierPayments = (supplierId?: number) =>
  apiRequest('/api/supplier-payments', { query: { supplierId } });
export const createSupplierPayment = (data: Record<string, unknown>) =>
  apiRequest('/api/supplier-payments', { method: 'POST', body: data });

// --- company ledger ---
export const listLedgerCompanies = (q?: string) =>
  apiRequest<CompanySummaryRow[]>('/api/company-ledger/companies', { query: { q } });
export interface CompanyLedgerFilters {
  from?: string;
  to?: string;
  /** A LedgerRowType, or 'ALL'. */
  type?: string;
  /** A DocumentStatus, or 'ALL'. Narrows to purchases in that state. */
  paymentStatus?: string;
}
export interface CompanyPosition {
  id: number;
  name: string;
  outstanding: string;
  creditBalance: string;
  unappliedPayments: string;
}
/** The four figures alone - for a form that only needs to know about credit. */
export const getCompanyPosition = (supplierId: number) =>
  apiRequest<CompanyPosition>(`/api/company-ledger/${supplierId}/position`);
export const getCompanyLedger = (supplierId: number, filters: CompanyLedgerFilters = {}) =>
  apiRequest<CompanyLedger>(`/api/company-ledger/${supplierId}`, {
    query: filters as Record<string, string | undefined>,
  });
/** Pay a company. `advance: true` holds the whole amount as credit instead of settling invoices. */
export const recordCompanyPayment = (supplierId: number, data: Record<string, unknown>) =>
  apiRequest(`/api/company-ledger/${supplierId}/payments`, { method: 'POST', body: data });
/** Put money already paid towards an open invoice. Moves no cash. */
export const applyCompanyCredit = (supplierId: number, data: { purchaseId: number; amount?: number }) =>
  apiRequest<{ applied: string; creditBalance: string; unappliedPayments: string; outstanding: string }>(
    `/api/company-ledger/${supplierId}/apply-credit`,
    { method: 'POST', body: data },
  );
/** A correction with no money behind it: a credit note, an agreed write-down. */
export const recordCompanyAdjustment = (
  supplierId: number,
  data: { direction: 'DEBIT' | 'CREDIT'; amount: number; reason: string; adjustmentDate?: string },
) => apiRequest(`/api/company-ledger/${supplierId}/adjustments`, { method: 'POST', body: data });

// --- expenses ---
export const listExpenseCategories = () => apiRequest<ExpenseCategory[]>('/api/expenses/categories');
export const createExpenseCategory = (name: string) =>
  apiRequest<ExpenseCategory>('/api/expenses/categories', { method: 'POST', body: { name } });
export const listExpenses = (filters: Record<string, string | number | undefined> = {}) =>
  apiRequest<Expense[]>('/api/expenses', { query: filters });
export const createExpense = (data: Record<string, unknown>) =>
  apiRequest<Expense>('/api/expenses', { method: 'POST', body: data });

// --- accounts ---
export const listAccounts = () => apiRequest<Account[]>('/api/accounts');
export const createAccount = (data: { name: string; type: string; openingBalance?: number }) =>
  apiRequest<Account>('/api/accounts', { method: 'POST', body: data });
export const getAccountStatement = (id: number, params: { from?: string; to?: string } = {}) =>
  apiRequest<AccountStatement>(`/api/accounts/${id}/statement`, { query: params });
export const adjustAccount = (
  id: number,
  data: { direction: 'IN' | 'OUT'; amount: number; reason: string; date?: string },
) => apiRequest(`/api/accounts/${id}/adjust`, { method: 'POST', body: data });

// --- tasks ---
export const listTasks = (filters: Record<string, string | number | undefined> = {}) =>
  apiRequest<Task[]>('/api/tasks', { query: filters });
export const createTask = (data: Record<string, unknown>) =>
  apiRequest<Task>('/api/tasks', { method: 'POST', body: data });
export const updateTask = (id: number, data: Record<string, unknown>) =>
  apiRequest<Task>(`/api/tasks/${id}`, { method: 'PATCH', body: data });

// --- reports ---
export const getReport = (key: string, params: Record<string, string | number | undefined> = {}) =>
  apiRequest(`/api/reports/${key}`, { query: params });

export interface FarmerStatement {
  farmer: { id: number; name: string; phone?: string | null; village?: string | null };
  summary: {
    openingBalance: string; charged: string; paid: string; closingBalance: string;
    invoiceCount: number; paymentCount: number;
  };
  sales: Array<Record<string, string | number>>;
  payments: Array<Record<string, string | number>>;
  entries: Array<{ date: string; description: string; debit: string; credit: string; balance: string }>;
}
export const getFarmerStatement = (farmerId: number, params: { from?: string; to?: string } = {}) =>
  apiRequest<FarmerStatement>(`/api/reports/farmer-statement/${farmerId}`, { query: params });

export interface PartyStatement {
  farmer?: { id: number; name: string; phone?: string | null; village?: string | null };
  supplier?: { id: number; name: string; phone?: string | null; address?: string | null };
  summary: {
    openingBalance: string; charged?: string; billed?: string; paid: string;
    closingBalance: string; invoiceCount: number; paymentCount: number;
  };
  sales?: Array<Record<string, string | number>>;
  purchases?: Array<Record<string, string | number>>;
  lines?: Array<Record<string, string>>;
  payments: Array<Record<string, string | number>>;
  entries: Array<{ date: string; description: string; debit: string; credit: string; balance: string }>;
}
export const getSupplierStatement = (supplierId: number, params: { from?: string; to?: string } = {}) =>
  apiRequest<PartyStatement>(`/api/reports/supplier-statement/${supplierId}`, { query: params });

export interface InvoiceLookup {
  kind: 'SALE' | 'PURCHASE';
  invoiceNumber: string; supplierInvoiceNumber?: string; date: string; dueDate: string;
  party: { id: number; kind: 'FARMER' | 'SUPPLIER'; name: string; phone: string; village: string };
  lines: Array<{
    product: string; sku: string; quantity: string; unitPrice: string; discount: string; lineTotal: string;
    /** The percentage behind this line's `discount`. Blank for a flat figure or none. */
    discountPercent?: string;
    /** What is in one unit ("800 ml"). Blank when the product has none. */
    packSize?: string; unit?: string;
  }>;
  subtotal: string; discount: string;
  /** The percentage behind `discount`, blank when a flat amount was entered. */
  discountPercent?: string;
  total: string; amountPaid: string; balance: string;
  status: string; notes: string;
  payments: Array<{ date: string; amount: string; method: string; account: string }>;
}
export const lookupInvoice = (invoiceNumber: string) =>
  apiRequest<InvoiceLookup>(`/api/reports/invoice/${encodeURIComponent(invoiceNumber)}`);

// --- employee salaries ---
export interface PayrollRow {
  userId: number; name: string; username: string; role: string;
  monthlySalary: string; status: 'PAID' | 'UNPAID';
  paidAmount: string; paidDate: string; account: string; outstanding: string;
  advanceOutstanding: string; netPayable: string; arrears: string[];
  expenseDeduction: string;
  deductions: Array<{ date: string; label: string; amount: string }>;
  salaryPaymentId: number | null;
}
export interface Payroll {
  year: number; month: number; rows: PayrollRow[];
  totals: { payroll: string; paid: string; outstanding: string; advances: string; deductions: string; unpaidCount: number; arrearsCount: number };
}
export const getPayroll = (params: { year?: number; month?: number } = {}) =>
  apiRequest<Payroll>('/api/salaries', { query: params });
export const paySalary = (data: Record<string, unknown>) =>
  apiRequest<{ id: number; employee: string; amount: string; paidDate: string; account: string; period: string }>(
    '/api/salaries/pay',
    { method: 'POST', body: data },
  );
export const getSalaryHistory = (userId: number) =>
  apiRequest<{
    employee: { id: number; name: string; username: string; role: string; monthlySalary: string };
    totalPaid: string;
    rows: Array<{ period: string; paidDate: string; amount: string; account: string; notes: string }>;
  }>(`/api/salaries/history/${userId}`);
export const payAdvance = (data: Record<string, unknown>) =>
  apiRequest<{ id: number; amount: string }>('/api/salaries/advance', { method: 'POST', body: data });
export const getAdvances = (userId: number) =>
  apiRequest<{ outstanding: string; rows: Array<{ id: number; date: string; amount: string; account: string; notes: string; settled: boolean }> }>(
    `/api/salaries/advances/${userId}`,
  );
export const deleteAdvance = (id: number) =>
  apiRequest<{ deleted: boolean }>(`/api/salaries/advance/${id}`, { method: 'DELETE' });
export const deleteSalaryPayment = (id: number) =>
  apiRequest<{ deleted: boolean }>(`/api/salaries/${id}`, { method: 'DELETE' });

// --- admin mode (owner-only destructive actions) ---
export type AdminResource =
  | 'expenses' | 'sales' | 'purchases' | 'users'
  | 'farmer-payments' | 'supplier-payments'
  | 'farmers' | 'suppliers' | 'products' | 'purchase-receipts' | 'sale-returns';
export const adminUpdateExpense = (id: number, data: Record<string, unknown>) =>
  apiRequest(`/api/admin/expenses/${id}`, { method: 'PATCH', body: data });
export const adminUpdateSale = (id: number, data: Record<string, unknown>) =>
  apiRequest(`/api/admin/sales/${id}`, { method: 'PATCH', body: data });
export const adminUpdatePurchase = (id: number, data: Record<string, unknown>) =>
  apiRequest(`/api/admin/purchases/${id}`, { method: 'PATCH', body: data });
export const adminUpdateFarmerPayment = (id: number, data: Record<string, unknown>) =>
  apiRequest(`/api/admin/farmer-payments/${id}`, { method: 'PATCH', body: data });
export const adminUpdateSupplierPayment = (id: number, data: Record<string, unknown>) =>
  apiRequest(`/api/admin/supplier-payments/${id}`, { method: 'PATCH', body: data });
export const adminDelete = (resource: AdminResource, id: number) =>
  apiRequest<{ deleted: boolean }>(`/api/admin/${resource}/${id}`, { method: 'DELETE' });

// --- dashboard ---
export const getDashboard = () => apiRequest<DashboardSnapshot>('/api/dashboard');
export type KpiPeriod = 'today' | 'month' | 'year' | 'all';
export const getDashboardKpis = (params: { period?: KpiPeriod; from?: string; to?: string } = {}) =>
  apiRequest<HeadlineFigures>('/api/dashboard/kpis', { query: params });
export interface TrendPoint { date: string; sales: string; expenses: string }
export const getDashboardTrend = (params: { from: string; to: string; bucket?: 'day' | 'month' }) =>
  apiRequest<{ bucket: 'day' | 'month'; points: TrendPoint[] }>('/api/dashboard/trend', { query: params });

// --- first-run setup ---
export const getSetupStatus = () => apiRequest<{ needsSetup: boolean }>('/api/setup/status');
export const performSetup = (data: { shopName: string; ownerName: string; username: string; password: string }) =>
  apiRequest<{ token: string; user: User }>('/api/setup', { method: 'POST', body: data });

// --- system (owner and super admin: how the installation itself is doing) ---
export interface SystemSnapshot {
  database: {
    sizeBytes: number | null;
    allowanceBytes: number;
    tableCount: number | null;
    records: {
      sales: number; purchases: number; products: number; farmers: number;
      suppliers: number; expenses: number; payments: number;
      ledgerEntries: number; stockMovements: number;
      accountTransactions: number; auditEntries: number;
    };
    totalRecords: number;
    growthBytesPerDay: number | null;
  };
  backups: {
    lastSuccessAt: string | null;
    lastSuccessLabel: string | null;
    hoursSinceLastSuccess: number | null;
    lastAttempt: { at: string; status: 'SUCCESS' | 'FAILED'; error: string | null } | null;
    health: 'healthy' | 'stale' | 'failing' | 'none';
    nextRunAt: string;
    nextRunLabel: string;
    successCount: number;
    failureCount: number;
    onDisk: { fileCount: number; bytes: number } | null;
    diskFreeBytes: number | null;
    latestSizeBytes: number | null;
    retentionDays: number;
    recent: Array<{
      id: number; startedAt: string; label: string;
      status: 'SUCCESS' | 'FAILED';
      sizeBytes: number | null; durationMs: number | null; error: string | null;
    }>;
  };
  server: {
    uptimeSeconds: number; startedAt: string; nodeVersion: string;
    processMemoryBytes: number; systemMemoryBytes: number; systemMemoryFreeBytes: number;
    loadAverage1m: number; cpuCount: number;
    disk: { totalBytes: number; freeBytes: number } | null;
    version: { commit: string | null; subject: string | null; committedAt: string | null };
    rateLimitPerMinute: number;
  };
  api: {
    since: string;
    totalSinceStart: number;
    last24h: { total: number; ok: number; clientError: number; serverError: number; avgMs: number };
    perHour: Array<{ hour: string; total: number; refused: number; failed: number }>;
    topRoutes: Array<{ route: string; count: number; errors: number; avgMs: number; p95Ms: number }>;
    slowestRoutes: Array<{ route: string; count: number; avgMs: number; p95Ms: number }>;
  };
  allowances: Array<{
    name: string;
    usedBytes: number | null;
    limitLabel: string;
    percentUsed: number | null;
    note: string;
  }>;
  generatedAt: string;
}

export interface SystemActivity {
  sessions: Array<{
    id: number;
    userName: string;
    userRole: string;
    device: string;
    ipAddress: string | null;
    signedInAt: string;
    expiresAt: string;
    isCurrent: boolean;
  }>;
  audit: {
    total: number;
    rows: Array<{
      id: number;
      at: string;
      label: string;
      action: string;
      entityType: string;
      reference: string | null;
      userName: string;
      ipAddress: string | null;
    }>;
  };
}

export interface FrontendAnalytics {
  available: boolean;
  reason: string | null;
  source: string;
  periodDays: number;
  pageViews: number | null;
  visits: number | null;
  perDay: Array<{ date: string; pageViews: number; visits: number }>;
  fetchedAt: string | null;
}

export const getSystemSnapshot = () => apiRequest<SystemSnapshot>('/api/system');
export const getFrontendAnalytics = () => apiRequest<FrontendAnalytics>('/api/system/frontend');
export const getSystemActivity = () => apiRequest<SystemActivity>('/api/system/activity');
export const revokeSession = (id: number) =>
  apiRequest<{ revoked: boolean }>(`/api/system/sessions/${id}`, { method: 'DELETE' });
