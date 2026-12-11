// Shared domain types for the POS module.
// All hooks and the orchestrator component import from here.

export type ProductRow = {
  id: string;
  sku: string;
  barcode: string | null;
  // prompt-codigos-y-duplicados.md Fase 1 — todos los códigos del producto
  // (principal + secundarios: otro proveedor, empaque nuevo). `barcode`
  // sigue siendo el principal — este es el set completo para resolver un
  // escaneo de cualquiera de ellos sin pedir de vuelta al servidor.
  barcodes?: string[];
  name: string;
  categoryName?: string | null;
  /** Medida ("2MM") y grupo de medidas: las de un mismo producto comparten sizeGroupId y Vender las muestra en una sola tarjeta. */
  size?: string | null;
  sizeGroupId?: string | null;
  standardSalePrice: string;
  branchPrice?: string | null;
  effectivePrice?: string | null;
  priceSource?: "BRANCH" | "STANDARD" | "MISSING" | "FUSION_DERIVED";
  sellability?: "OK" | "BELOW_COST" | "NO_COST";
  unit: string;
  stockOnHand?: number;
  availableStock?: number;
  availableBaseStock?: number;
  availableSaleStock?: number;
  baseUnit?: string;
  saleUnit?: string;
  stockConversion?: {
    stockGroupId: string;
    stockGroupCode: string;
    stockGroupName: string;
    baseUnit: string;
    packageUnit?: string | null;
    saleUnit: string;
    conversionFactor: string | number;
    conversionFactorToBase?: string | number | null;
    tracksPackages?: boolean;
    isPackagePresentation?: boolean;
    isCanonical: boolean;
  } | null;
  sharedStock?: {
    baseQuantity: number;
    saleQuantity: number;
    baseUnit: string;
    saleUnit: string;
    packageStock?: {
      closedPackageQuantity: number;
      looseUnitQuantity: number;
      autoOpenablePackages?: number;
      autoOpenableUnitsTotal?: number;
      equivalentBaseQuantity: number;
      conversionFactor: number;
      packageUnit: string;
      baseUnit: string;
    } | null;
  } | null;
};

export type TicketLine = {
  id: string;
  productId: string;
  quantity: string;
  unitPrice: string;
  discountAmount: string;
  lineSubtotal: string;
  /** Marca que se lleva el cliente; brandOptions = marcas registradas del producto. */
  brand?: string | null;
  product?: { name?: string; sku?: string; brandOptions?: Array<{ brand: string }> };
};

export type TicketOrder = {
  id: string;
  orderNumber: string;
  status: string;
  grandTotal: string;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  transportAmount?: string;
  cuttingAmount?: string;
  notes?: string | null;
  lines?: TicketLine[];
};

export type InventoryBalanceRow = {
  productId: string;
  quantityOnHand: string;
  availableSaleStock?: number;
  sharedStock?: { saleQuantity: number } | null;
};

export type CashSessionProblem =
  | "NO_OPERATIONAL_DAY"
  | "NO_OPEN_CASH_SESSION"
  | "USER_NOT_ASSIGNED_TO_OPEN_SESSION"
  | "SESSION_RECONCILING"
  | "SESSION_PENDING_REVIEW"
  | "CASH_SESSION_PENDING_REVIEW"
  | "CASH_SESSION_RECONCILING"
  | "CASH_SESSION_AUTO_CLOSED_PENDING_REVIEW"
  | "CASH_BOX_REQUIRES_SELECTION"
  | "OPERATIONAL_DAY_CLOSED";

export type PosV2Context = {
  workflow: {
    enableCashier: boolean;
    enableDispatch: boolean;
    paymentWorkflowMode: "QUEUE_ONLY" | "DIRECT_ONLY" | "HYBRID";
    dispatchWorkflowMode: "DISABLED" | "ENABLED";
  };
  permissions: {
    canSendToCashier: boolean;
    canCollectHere: boolean;
    canCollectByRole: boolean;
    canUseCashSession: boolean;
    canCloseCash?: boolean;
  };
  /** Cierre automático de hoy (ISO) si el usuario tiene una caja abierta; null si hoy no cierra solo. */
  cashAutoCloseAt?: string | null;
  /** Desde cuándo se avisa y se cuenta a ciegas (20 min antes del cierre). */
  cashCountFrom?: string | null;
  assignedSessions: Array<{ id: string; physicalCashBox?: { code: string; description?: string | null } }>;
  hasOpenCashSession: boolean;
  activeCashSessionId: string | null;
  cashSessionProblem: CashSessionProblem | null;
  messages?: {
    noCashBoxes?: string | null;
    noAssignedSession?: string | null;
    cashSessionProblem?: string | null;
  };
};
