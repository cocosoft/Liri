import { newId } from './crypto';
import { HttpError } from './errors';
import { hasTenantPermission, type TenantPermission } from './policy';
import type { QuotaService } from './quotaService';
import type { CloudAuthStore } from './store';
import type {
  BillingInvoiceRecord,
  BillingRefundRecord,
  MembershipRole,
} from './types';

export class BillingService {
  constructor(
    private readonly store: CloudAuthStore,
    private readonly quotaService: QuotaService,
    private readonly now: () => number
  ) {}

  private assertPermission(
    role: MembershipRole,
    permission: TenantPermission
  ): void {
    if (!hasTenantPermission(role, permission)) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
  }

  issueInvoice(
    tenantId: string,
    actorId: string,
    role: MembershipRole,
    input: { periodStart: number; periodEnd: number },
    requestId?: string
  ): BillingInvoiceRecord {
    this.assertPermission(role, 'manageQuota');
    if (
      !Number.isFinite(input.periodStart) ||
      !Number.isFinite(input.periodEnd) ||
      input.periodStart >= input.periodEnd
    ) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Invalid billing period'
      );
    }
    const summary = this.quotaService.summarizeUsage(tenantId, role, {
      from: input.periodStart,
      to: input.periodEnd,
    });
    const now = this.now();
    const invoice: BillingInvoiceRecord = {
      id: newId('invoice'),
      tenantId,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      totalQuantity: summary.totalQuantity,
      totalCostMicros: summary.totalCostMicros,
      status: 'issued',
      issuedBy: actorId,
      createdAt: now,
      paidAt: null,
    };
    this.store.insertBillingInvoice(invoice);
    this.store.insertAuditEvent({
      id: newId('audit'),
      occurredAt: now,
      actorType: 'user',
      actorId,
      tenantId,
      action: 'billing.invoice.issue',
      resourceType: 'billing_invoice',
      resourceId: invoice.id,
      result: 'success',
      requestId: requestId ?? null,
      clientId: null,
      reasonCode: null,
    });
    return invoice;
  }

  listInvoices(
    tenantId: string,
    role: MembershipRole,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): BillingInvoiceRecord[] {
    this.assertPermission(role, 'viewQuota');
    return this.store.listBillingInvoicesPage(tenantId, limit, cursor);
  }

  refundInvoice(
    tenantId: string,
    invoiceId: string,
    actorId: string,
    role: MembershipRole,
    input: { amountMicros: number; reason?: string },
    requestId?: string
  ): {
    refund: BillingRefundRecord;
    refundedMicros: number;
    remainingRefundableMicros: number;
  } {
    this.assertPermission(role, 'manageQuota');
    if (
      !Number.isInteger(input.amountMicros) ||
      input.amountMicros <= 0
    ) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Refund amount must be a positive integer'
      );
    }
    const invoice = this.store.findBillingInvoiceById(invoiceId);
    if (!invoice || invoice.tenantId !== tenantId) {
      throw new HttpError(404, 'NOT_FOUND', 'Invoice not found');
    }
    if (invoice.status !== 'paid') {
      throw new HttpError(
        409,
        'INVALID_INVOICE_STATE',
        'Only paid invoices can be refunded'
      );
    }
    const alreadyRefunded = this.store.sumBillingRefunds(invoiceId);
    const remaining = invoice.totalCostMicros - alreadyRefunded;
    if (input.amountMicros > remaining) {
      throw new HttpError(
        400,
        'REFUND_EXCEEDS_INVOICE',
        'Refund exceeds remaining refundable amount'
      );
    }
    const reason = input.reason?.trim();
    if (reason && reason.length > 200) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Refund reason must be at most 200 characters'
      );
    }
    const now = this.now();
    const refund: BillingRefundRecord = {
      id: newId('refund'),
      invoiceId,
      tenantId,
      amountMicros: input.amountMicros,
      reason: reason || null,
      createdBy: actorId,
      createdAt: now,
    };
    this.store.transaction(() => {
      this.store.insertBillingRefund(refund);
      this.store.insertAuditEvent({
        id: newId('audit'),
        occurredAt: now,
        actorType: 'user',
        actorId,
        tenantId,
        action: 'billing.invoice.refund',
        resourceType: 'billing_invoice',
        resourceId: invoiceId,
        result: 'success',
        requestId: requestId ?? null,
        clientId: null,
        reasonCode: null,
      });
    });
    const refundedMicros = alreadyRefunded + input.amountMicros;
    return {
      refund,
      refundedMicros,
      remainingRefundableMicros:
        invoice.totalCostMicros - refundedMicros,
    };
  }

  listRefunds(
    tenantId: string,
    invoiceId: string,
    role: MembershipRole,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): BillingRefundRecord[] {
    this.assertPermission(role, 'viewQuota');
    const invoice = this.store.findBillingInvoiceById(invoiceId);
    if (!invoice || invoice.tenantId !== tenantId) {
      throw new HttpError(404, 'NOT_FOUND', 'Invoice not found');
    }
    return this.store.listBillingRefundsPage(
      tenantId,
      invoiceId,
      limit,
      cursor
    );
  }

  voidInvoice(
    tenantId: string,
    invoiceId: string,
    actorId: string,
    role: MembershipRole,
    requestId?: string
  ): BillingInvoiceRecord {
    this.assertPermission(role, 'manageQuota');
    const invoice = this.store.findBillingInvoiceById(invoiceId);
    if (!invoice || invoice.tenantId !== tenantId) {
      throw new HttpError(404, 'NOT_FOUND', 'Invoice not found');
    }
    if (invoice.status === 'void') return invoice;
    if (invoice.status !== 'issued') {
      throw new HttpError(
        409,
        'INVALID_INVOICE_STATE',
        'Invoice cannot be voided'
      );
    }
    if (!this.store.voidBillingInvoice(invoiceId, tenantId)) {
      throw new HttpError(
        409,
        'INVALID_INVOICE_STATE',
        'Invoice cannot be voided'
      );
    }
    const now = this.now();
    this.store.insertAuditEvent({
      id: newId('audit'),
      occurredAt: now,
      actorType: 'user',
      actorId,
      tenantId,
      action: 'billing.invoice.void',
      resourceType: 'billing_invoice',
      resourceId: invoiceId,
      result: 'success',
      requestId: requestId ?? null,
      clientId: null,
      reasonCode: null,
    });
    return this.store.findBillingInvoiceById(invoiceId) as BillingInvoiceRecord;
  }

  markPaid(
    tenantId: string,
    invoiceId: string,
    actorId: string,
    role: MembershipRole,
    requestId?: string
  ): BillingInvoiceRecord {
    this.assertPermission(role, 'manageQuota');
    const invoice = this.store.findBillingInvoiceById(invoiceId);
    if (!invoice || invoice.tenantId !== tenantId) {
      throw new HttpError(404, 'NOT_FOUND', 'Invoice not found');
    }
    if (invoice.status === 'paid') return invoice;
    if (invoice.status !== 'issued') {
      throw new HttpError(409, 'INVALID_INVOICE_STATE', 'Invoice cannot be paid');
    }
    const now = this.now();
    if (!this.store.markBillingInvoicePaid(invoiceId, tenantId, now)) {
      throw new HttpError(409, 'INVALID_INVOICE_STATE', 'Invoice cannot be paid');
    }
    this.store.insertAuditEvent({
      id: newId('audit'),
      occurredAt: now,
      actorType: 'user',
      actorId,
      tenantId,
      action: 'billing.invoice.paid',
      resourceType: 'billing_invoice',
      resourceId: invoiceId,
      result: 'success',
      requestId: requestId ?? null,
      clientId: null,
      reasonCode: null,
    });
    return this.store.findBillingInvoiceById(invoiceId) as BillingInvoiceRecord;
  }
}
