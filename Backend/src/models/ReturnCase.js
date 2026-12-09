import mongoose from 'mongoose'
import { PAYMENT_METHODS } from './Sale.js'

export const CASE_TYPES = ['warranty_claim', 'return']
export const CASE_REASONS = ['not_working', 'defective', 'damaged', 'wrong_item', 'changed_mind', 'other']
export const CASE_RESOLUTIONS = ['replacement', 'refund', 'repaired', 'rejected']
export const DEVICE_OUTCOMES = ['faulty', 'available', 'deactivated']

// One device inside a case. A case belongs to a single invoice but can hold many
// devices, and each device is settled on its own (one refunded, another replaced...).
const caseItemSchema = new mongoose.Schema({
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true },
  imei: { type: String, required: true },
  productName: { type: String, default: '' },
  saleItem: { type: mongoose.Schema.Types.ObjectId, ref: 'SaleItem', required: true },
  // The device's price on the invoice after the invoice discount.
  itemValue: { type: Number, default: 0, min: 0 },
  holder: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
  holderName: { type: String, default: '' },
  warranty: {
    status: { type: String, default: 'expired' },
    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },
    months: { type: Number, default: 0 },
  },
  resolution: { type: String, enum: [...CASE_RESOLUTIONS, null], default: null },
  deviceOutcome: { type: String, enum: [...DEVICE_OUTCOMES, null], default: null },
  replacementDevice: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
  // Money kept back from a refund (damage, missing accessories...). Credit = value - deduction.
  deduction: { type: Number, default: 0, min: 0 },
  creditAmount: { type: Number, default: 0, min: 0 },
})

const returnCaseSchema = new mongoose.Schema(
  {
    caseNumber: { type: String, required: true, unique: true, index: true },
    status: { type: String, enum: ['open', 'resolved', 'cancelled'], default: 'open', index: true },
    type: { type: String, enum: CASE_TYPES, default: 'warranty_claim' },
    reason: { type: String, enum: CASE_REASONS, default: 'not_working' },
    notes: { type: String, default: '' },
    openedAt: { type: Date, default: Date.now, index: true },
    resolvedAt: { type: Date, default: null, index: true },

    items: { type: [caseItemSchema], default: [] },
    itemCount: { type: Number, default: 1, min: 1 },

    // Mirrors of the first device (itemValue is the value of the whole case), kept so
    // older screens, searches and reports that know one device per case keep working.
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
    imei: { type: String, default: '', index: true },
    productName: { type: String, default: '' },
    saleItem: { type: mongoose.Schema.Types.ObjectId, ref: 'SaleItem', default: null },
    itemValue: { type: Number, default: 0, min: 0 },

    sale: { type: mongoose.Schema.Types.ObjectId, ref: 'Sale', required: true, index: true },
    invoiceNumber: { type: String, default: '' },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    holder: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    holderName: { type: String, default: '' },
    warranty: {
      status: { type: String, default: 'expired' },
      startDate: { type: Date, default: null },
      endDate: { type: Date, default: null },
      months: { type: Number, default: 0 },
    },

    // 'mixed' when the devices in the case were settled in different ways.
    resolution: { type: String, enum: [...CASE_RESOLUTIONS, 'mixed', null], default: null },
    deviceOutcome: { type: String, enum: [...DEVICE_OUTCOMES, null], default: null },
    replacementDevice: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
    creditAmount: { type: Number, default: 0, min: 0 }, // total over all refunded devices
    refundAmount: { type: Number, default: 0, min: 0 }, // total cash paid back (sum of refunds)
    refunds: {
      type: [{
        _id: false,
        method: { type: String, enum: PAYMENT_METHODS, default: 'cash' },
        amount: { type: Number, required: true, min: 0.01 },
      }],
      default: [],
    },
    refundMethod: { type: String, enum: PAYMENT_METHODS, default: 'cash' },
    adjustmentNote: { type: String, default: '' },
    resolutionNote: { type: String, default: '' },
    cancelledAt: { type: Date, default: null },
    cancelledByName: { type: String, default: '' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    createdByName: { type: String, default: '' },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    resolvedByName: { type: String, default: '' },
  },
  { timestamps: true }
)

// A device can sit in only one open case at a time. The first index guards the
// first-device mirror (older cases); the second guards every device in the list.
returnCaseSchema.index(
  { device: 1 },
  { unique: true, partialFilterExpression: { status: 'open' } }
)
returnCaseSchema.index(
  { 'items.device': 1 },
  { unique: true, partialFilterExpression: { status: 'open' } }
)

export default mongoose.model('ReturnCase', returnCaseSchema)
