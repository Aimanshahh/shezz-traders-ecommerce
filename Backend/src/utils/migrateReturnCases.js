import mongoose from 'mongoose'
import ReturnCase from '../models/ReturnCase.js'

// One-time, safe-to-repeat upgrade. Return cases used to hold a single device in
// top-level fields. This copies that device into the new `items` list (and the single
// refund into `refunds`) so every case, old or new, has the same shape. It only touches
// cases that have no `items` yet and never changes any money or device record.
export async function migrateReturnCases() {
  const filter = { $or: [{ items: { $exists: false } }, { items: { $size: 0 } }] }
  const cursor = ReturnCase.collection.find(filter)
  let migrated = 0
  for await (const doc of cursor) {
    if (!doc.device && !doc.imei) continue
    const item = {
      _id: new mongoose.Types.ObjectId(),
      device: doc.device,
      imei: doc.imei,
      productName: doc.productName || '',
      saleItem: doc.saleItem,
      itemValue: doc.itemValue || 0,
      holder: doc.holder || null,
      holderName: doc.holderName || '',
      warranty: doc.warranty || {},
      resolution: doc.resolution || null,
      deviceOutcome: doc.deviceOutcome || null,
      replacementDevice: doc.replacementDevice || null,
      deduction: 0,
      creditAmount: doc.creditAmount || 0,
    }
    const refunds = doc.refundAmount > 0
      ? [{ method: doc.refundMethod || 'cash', amount: doc.refundAmount }]
      : []
    await ReturnCase.collection.updateOne(
      { _id: doc._id },
      { $set: { items: [item], itemCount: 1, refunds } }
    )
    migrated += 1
  }
  if (migrated) console.log(`✅ Upgraded ${migrated} return case(s) to the multi-device format`)
  return migrated
}
