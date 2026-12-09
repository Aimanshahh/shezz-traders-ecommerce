export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100

// The devices of a case. Cases created before multi-device support store one device in
// the top-level fields; this returns them in the same shape as the new `items` list.
export function caseItems(c) {
  if (!c) return []
  if (Array.isArray(c.items) && c.items.length) return c.items
  if (!c.device && !c.imei) return []
  return [{
    _id: c._id,
    device: c.device,
    imei: c.imei,
    productName: c.productName || '',
    saleItem: c.saleItem,
    itemValue: c.itemValue || 0,
    holder: c.holder || null,
    holderName: c.holderName || '',
    warranty: c.warranty || {},
    resolution: c.resolution && c.resolution !== 'mixed' ? c.resolution : null,
    deviceOutcome: c.deviceOutcome || null,
    replacementDevice: c.replacementDevice || null,
    deduction: 0,
    creditAmount: c.creditAmount || 0,
  }]
}

// What one device was worth on its invoice after the invoice-wide discount.
export function discountedLineValue(sale, saleItem) {
  if (!sale || !saleItem || !(sale.subtotal > 0)) return 0
  return round2(saleItem.unitPrice * (sale.total / sale.subtotal))
}

// The cash refund lines of a case, whether it is new (refunds[]) or old (one amount).
export function refundLines(c) {
  if (Array.isArray(c?.refunds) && c.refunds.length) return c.refunds
  if (c?.refundAmount > 0) return [{ method: c.refundMethod || 'cash', amount: c.refundAmount }]
  return []
}
