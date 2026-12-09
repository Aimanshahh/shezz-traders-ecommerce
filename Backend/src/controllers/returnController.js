import mongoose from 'mongoose'
import ReturnCase, { CASE_REASONS, CASE_TYPES, CASE_RESOLUTIONS, DEVICE_OUTCOMES } from '../models/ReturnCase.js'
import Sale, { PAYMENT_METHODS } from '../models/Sale.js'
import SaleItem from '../models/SaleItem.js'
import Warranty from '../models/Warranty.js'
import Device from '../models/Device.js'
import Box from '../models/Box.js'
import DeviceHistory from '../models/DeviceHistory.js'
import Customer from '../models/Customer.js'
import Counter from '../models/Counter.js'
import { validateImei } from '../utils/Imei.js'
import { normalizeBoxCode } from '../utils/boxCode.js'
import { warrantyState } from '../utils/saleInfo.js'
import { cashRefundLimit, outstandingOf } from '../utils/Ledger.js'
import { isSalespersonRole } from '../utils/roles.js'
import { caseItems, discountedLineValue, round2 } from '../utils/returnItems.js'

const MAX_DEVICES_PER_CASE = 300
const MAX_CODES_PER_LOOKUP = 500

// Salespeople log and track claims but never settle them, so no money leaves the server
// for their account (the same rule the stock screens follow).
const hidesMoney = (req) => isSalespersonRole(req.admin?.role)
const withoutMoney = (doc, keys) => {
  if (!doc) return doc
  keys.forEach((key) => { delete doc[key] })
  return doc
}
const CASE_MONEY_KEYS = ['itemValue', 'creditAmount', 'refundAmount', 'refunds']
const ITEM_MONEY_KEYS = ['itemValue', 'creditAmount', 'deduction']
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const adminName = (req) => req.admin?.name || req.admin?.username || req.admin?.email || ''
const hasValue = (v) => v !== undefined && v !== null && v !== ''

class CaseError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

let collectionsReady = false
async function ensureCollections() {
  if (collectionsReady) return
  await Promise.all([ReturnCase, Counter, DeviceHistory, Warranty].map((model) => model.createCollection().catch(() => {})))
  collectionsReady = true
}

async function latestSaleForDevice(deviceId, session) {
  const item = await SaleItem.findOne({ device: deviceId }).sort({ createdAt: -1 }).session(session).lean()
  if (item) {
    const sale = await Sale.findOne({ _id: item.sale, status: 'completed' }).session(session)
    if (sale) return { item, sale }
  }
  const replacementCase = await ReturnCase.findOne({
    $or: [{ replacementDevice: deviceId }, { 'items.replacementDevice': deviceId }],
    status: 'resolved',
  }).sort({ resolvedAt: -1 }).session(session).lean()
  if (!replacementCase) return null
  // The invoice line the replacement stands in for.
  const original = caseItems(replacementCase).find((i) => String(i.replacementDevice) === String(deviceId) && i.resolution === 'replacement')
  if (!original) return null
  const sale = await Sale.findOne({ _id: replacementCase.sale, status: 'completed' }).session(session)
  const replacementItem = await SaleItem.findById(original.saleItem).session(session).lean()
  return sale && replacementItem ? { item: replacementItem, sale } : null
}

// Can this device start a return, and against which invoice? Used by the lookup screen.
async function inspectDevice(device) {
  if (device.status !== 'sold') {
    if (device.status === 'returned') {
      const openCase = await ReturnCase.findOne({
        status: 'open',
        $or: [{ 'items.device': device._id }, { device: device._id }],
      }).select('caseNumber').lean()
      return {
        error: openCase ? `Already in open case ${openCase.caseNumber}` : 'Already marked as returned',
        openCase,
      }
    }
    return { error: `Only sold devices can be returned (current status: ${device.status})` }
  }
  const info = await latestSaleForDevice(device._id)
  if (!info) return { error: 'This device has no active invoice to return against' }
  const warranty = await Warranty.findOne({ device: device._id, sale: info.sale._id }).sort({ createdAt: -1 }).lean()
  return { info, warranty }
}

function invoiceSummary(sale) {
  return {
    _id: sale._id,
    invoiceNumber: sale.invoiceNumber,
    customer: sale.customer,
    customerSnapshot: sale.customerSnapshot,
    total: sale.total,
    subtotal: sale.subtotal,
    amountPaid: sale.amountPaid,
    paidLater: sale.paidLater,
    returnedAmount: sale.returnedAmount || 0,
    refundedAmount: sale.refundedAmount || 0,
  }
}

// POST /api/returns/lookup  { codes: [IMEI or box/carton code, ...], saleId? }
// Turns pasted or scanned codes into returnable devices. Every device in one case must
// come from the same invoice: the first device found fixes the invoice (or `saleId` does,
// when devices are already on the screen) and devices from other invoices are refused.
export async function lookupReturnDevices(req, res, next) {
  try {
    const raw = Array.isArray(req.body?.codes) ? req.body.codes : []
    const codes = [...new Set(raw.map((c) => String(c ?? '').trim()).filter(Boolean))]
    if (!codes.length) return res.status(400).json({ ok: false, message: 'Enter at least one IMEI or box code' })
    if (codes.length > MAX_CODES_PER_LOOKUP) {
      return res.status(400).json({ ok: false, message: `Add at most ${MAX_CODES_PER_LOOKUP} codes at a time` })
    }

    let saleId = mongoose.isValidObjectId(req.body?.saleId) ? String(req.body.saleId) : null
    const saleDocs = new Map()
    const results = []

    const entryFor = ({ device, info, warranty }) => ({
      device: { _id: device._id, imei: device.imei, status: device.status, holder: device.holder || null },
      productName: info.item.productName || '',
      saleItem: { _id: info.item._id, unitPrice: info.item.unitPrice },
      itemValue: discountedLineValue(info.sale, info.item),
      warranty: warrantyState(warranty),
      invoiceNumber: info.sale.invoiceNumber,
      saleId: String(info.sale._id),
    })

    for (const code of codes) {
      const result = { input: code, kind: 'imei', label: code, ok: false, message: '', openCase: null, devices: [] }
      results.push(result)

      // ── a single IMEI ─────────────────────────────────────
      if (/^\d+$/.test(code)) {
        const checked = validateImei(code)
        if (!checked.valid) { result.message = checked.reason; continue }
        const device = await Device.findOne({ imei: checked.imei }).populate('holder', 'name phone').lean()
        if (!device) { result.message = 'Device not found in inventory'; continue }
        result.label = device.imei
        const found = await inspectDevice(device)
        if (found.error) { result.message = found.error; result.openCase = found.openCase || null; continue }
        if (saleId && String(found.info.sale._id) !== saleId) {
          result.message = `On invoice ${found.info.sale.invoiceNumber}, which is not the invoice of this case`
          continue
        }
        saleId = String(found.info.sale._id)
        saleDocs.set(saleId, found.info.sale)
        result.ok = true
        result.devices.push(entryFor({ device, ...found }))
        continue
      }

      // ── a box or a master carton ──────────────────────────
      const box = await Box.findOne({ code: normalizeBoxCode(code) }).lean()
      if (!box) { result.message = 'No device, box or carton has this code'; continue }
      result.kind = box.type
      result.label = box.code
      let boxIds = [box._id]
      if (box.type === 'carton') {
        const kids = await Box.find({ parent: box._id }).select('_id').lean()
        boxIds = kids.map((k) => k._id)
      }
      const inBox = await Device.find({ box: { $in: boxIds } }).populate('holder', 'name phone').sort({ imei: 1 }).lean()
      if (!inBox.length) { result.message = 'This box has no devices registered'; continue }

      const usable = []
      for (const device of inBox) {
        if (device.status !== 'sold') continue
        const found = await inspectDevice(device)
        if (!found.error) usable.push({ device, ...found })
      }
      if (!usable.length) { result.message = `None of the ${inBox.length} devices in ${box.code} can be returned (they are unsold, already returned or have no invoice)`; continue }

      let chosen = usable
      if (saleId) {
        chosen = usable.filter((u) => String(u.info.sale._id) === saleId)
      } else {
        const bySale = new Map()
        usable.forEach((u) => {
          const key = String(u.info.sale._id)
          if (!bySale.has(key)) bySale.set(key, [])
          bySale.get(key).push(u)
        })
        if (bySale.size > 1) {
          const parts = [...bySale.values()].map((g) => `${g[0].info.sale.invoiceNumber}: ${g.length}`)
          result.message = `The devices in ${box.code} are on several invoices (${parts.join(', ')}). Add one device from the invoice you want first, then add the box again.`
          continue
        }
        saleId = String(usable[0].info.sale._id)
        saleDocs.set(saleId, usable[0].info.sale)
      }
      if (!chosen.length) { result.message = `None of the returnable devices in ${box.code} are on this case's invoice`; continue }
      result.ok = true
      result.devices = chosen.map(entryFor)
      if (chosen.length < inBox.length) {
        result.message = `Added ${chosen.length} of ${inBox.length} devices from ${box.code}. The rest are unsold, already returned or on another invoice.`
      }
    }

    let invoice = null
    if (saleId) {
      const saleDoc = saleDocs.get(saleId) || (await Sale.findById(saleId).lean())
      if (saleDoc) invoice = invoiceSummary(saleDoc)
    }
    if (hidesMoney(req)) {
      withoutMoney(invoice, ['total', 'subtotal', 'amountPaid', 'paidLater', 'returnedAmount', 'refundedAmount'])
      results.forEach((r) => r.devices.forEach((d) => {
        withoutMoney(d, ['itemValue'])
        withoutMoney(d.saleItem, ['unitPrice'])
      }))
    }
    res.json({ ok: true, invoice, results })
  } catch (err) {
    next(err)
  }
}

export async function listReturnCases(req, res, next) {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1)
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 100)
    const filter = {}
    if (['open', 'resolved', 'cancelled'].includes(req.query.status)) filter.status = req.query.status
    if (req.query.q) {
      const rx = { $regex: escapeRegex(String(req.query.q).trim()), $options: 'i' }
      filter.$or = [{ caseNumber: rx }, { imei: rx }, { 'items.imei': rx }, { invoiceNumber: rx }, { holderName: rx }]
    }
    const [cases, total, openCount] = await Promise.all([
      ReturnCase.find(filter).select('-items').populate('customer', 'name phone').sort({ openedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ReturnCase.countDocuments(filter),
      ReturnCase.countDocuments({ status: 'open' }),
    ])
    if (hidesMoney(req)) cases.forEach((row) => withoutMoney(row, CASE_MONEY_KEYS))
    res.json({ ok: true, cases, total, openCount, page, pages: Math.ceil(total / limit) })
  } catch (err) {
    next(err)
  }
}

export async function getReturnCase(req, res, next) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ ok: false, message: 'Invalid case id' })
    const returnCase = await ReturnCase.findById(req.params.id)
      .populate('customer', 'name phone city')
      .populate('holder', 'name phone')
      .populate('replacementDevice', 'imei status')
      .populate('items.replacementDevice', 'imei status')
      .lean()
    if (!returnCase) return res.status(404).json({ ok: false, message: 'Return case not found' })
    returnCase.items = caseItems(returnCase)
    const sale = await Sale.findById(returnCase.sale)
      .select('amountPaid paidLater refundedAmount returnedAmount discountLater total')
      .lean()
    const refundableLimit = sale
      ? Math.max(0, round2(sale.amountPaid + (sale.paidLater || 0) - (sale.refundedAmount || 0)))
      : 0
    const saleSummary = sale
      ? {
          total: sale.total,
          returnedAmount: sale.returnedAmount || 0,
          refundedAmount: sale.refundedAmount || 0,
          collected: refundableLimit,
          // What the customer still owes on the invoice right now (negative = overpaid).
          outstanding: outstandingOf(sale),
          remainingValue: Math.max(0, round2(sale.total - (sale.returnedAmount || 0))),
        }
      : null
    if (hidesMoney(req)) {
      withoutMoney(returnCase, CASE_MONEY_KEYS)
      returnCase.items.forEach((item) => withoutMoney(item, ITEM_MONEY_KEYS))
      return res.json({ ok: true, returnCase, refundableLimit: 0, saleSummary: null })
    }
    res.json({ ok: true, returnCase, refundableLimit, saleSummary })
  } catch (err) {
    next(err)
  }
}

// POST /api/returns  { imeis: [...], type, reason, notes }
// Opens one case for many devices. All of them must be sold and on the same invoice.
export async function openReturnCase(req, res, next) {
  const session = await mongoose.startSession()
  try {
    await ensureCollections()
    const rawList = Array.isArray(req.body.imeis) ? req.body.imeis : req.body.imei ? [req.body.imei] : []
    if (!rawList.length) return res.status(400).json({ ok: false, message: 'Add at least one device to the case' })
    const imeis = []
    const seen = new Set()
    for (const raw of rawList) {
      const checked = validateImei(raw)
      if (!checked.valid) return res.status(400).json({ ok: false, message: `${String(raw).trim() || 'Empty value'}: ${checked.reason}` })
      if (!seen.has(checked.imei)) { seen.add(checked.imei); imeis.push(checked.imei) }
    }
    if (imeis.length > MAX_DEVICES_PER_CASE) {
      return res.status(400).json({ ok: false, message: `A case can hold at most ${MAX_DEVICES_PER_CASE} devices` })
    }
    const type = req.body.type || 'warranty_claim'
    const reason = req.body.reason || 'not_working'
    if (!CASE_TYPES.includes(type)) return res.status(400).json({ ok: false, message: 'Invalid case type' })
    if (!CASE_REASONS.includes(reason)) return res.status(400).json({ ok: false, message: 'Invalid case reason' })

    let created
    await session.withTransaction(async () => {
      const found = await Device.find({ imei: { $in: imeis } }).session(session)
      const byImei = new Map(found.map((d) => [d.imei, d]))
      const missing = imeis.filter((imei) => !byImei.has(imei))
      if (missing.length) throw new CaseError(`Not found in inventory: ${missing.join(', ')}`, 404)
      const devices = imeis.map((imei) => byImei.get(imei))

      const notSold = devices.filter((d) => d.status !== 'sold')
      if (notSold.length) {
        throw new CaseError(`Only sold devices can be returned. Not sold: ${notSold.map((d) => `${d.imei} (${d.status})`).join(', ')}`)
      }
      const inOpenCase = await ReturnCase.findOne({
        status: 'open',
        $or: [{ 'items.device': { $in: devices.map((d) => d._id) } }, { device: { $in: devices.map((d) => d._id) } }],
      }).session(session).select('caseNumber')
      if (inOpenCase) throw new CaseError(`A device in this list is already in open case ${inOpenCase.caseNumber}`, 409)

      // Every device must trace back to the same invoice.
      const infos = []
      for (const device of devices) {
        const info = await latestSaleForDevice(device._id, session)
        if (!info) throw new CaseError(`${device.imei} has no active invoice to return against`)
        infos.push(info)
      }
      const bySale = new Map()
      infos.forEach((info) => {
        const key = String(info.sale._id)
        if (!bySale.has(key)) bySale.set(key, { invoice: info.sale.invoiceNumber, count: 0 })
        bySale.get(key).count += 1
      })
      if (bySale.size > 1) {
        const parts = [...bySale.values()].map((g) => `${g.invoice} (${g.count})`)
        throw new CaseError(`All devices in one case must come from the same invoice. These are on: ${parts.join(', ')}`)
      }
      const sale = infos[0].sale

      const warranties = await Promise.all(devices.map((d) => Warranty.findOne({ device: d._id, sale: sale._id }).sort({ createdAt: -1 }).session(session).lean()))
      const states = warranties.map((w) => warrantyState(w))
      if (type === 'warranty_claim') {
        const outside = devices.filter((_, i) => states[i]?.state !== 'active' && states[i]?.state !== 'expiring_soon')
        if (outside.length) {
          throw new CaseError(`These devices are outside their warranty: ${outside.map((d) => d.imei).join(', ')}. Open them as a return instead`)
        }
      }

      const holderIds = devices.map((d, i) => d.holder || infos[i].sale.customer)
      const customers = await Customer.find({ _id: { $in: holderIds } }).session(session).select('name').lean()
      const nameOf = new Map(customers.map((c) => [String(c._id), c.name]))
      const items = devices.map((device, i) => ({
        device: device._id,
        imei: device.imei,
        productName: infos[i].item.productName || '',
        saleItem: infos[i].item._id,
        itemValue: discountedLineValue(sale, infos[i].item),
        holder: holderIds[i],
        holderName: nameOf.get(String(holderIds[i])) || sale.customerSnapshot?.name || '',
        warranty: {
          status: states[i]?.state || 'expired',
          startDate: warranties[i]?.startDate || null,
          endDate: warranties[i]?.endDate || null,
          months: warranties[i]?.months || 0,
        },
      }))
      const distinctHolders = [...new Set(items.map((i) => String(i.holder)))]

      const counter = await Counter.findOneAndUpdate(
        { _id: 'return-case' },
        { $inc: { seq: 1 } },
        { new: true, upsert: true, session }
      )
      ;[created] = await ReturnCase.create([{
        caseNumber: `RET-${1000 + counter.seq}`,
        type,
        reason,
        notes: String(req.body.notes ?? '').slice(0, 1000),
        items,
        itemCount: items.length,
        // First-device mirrors for older screens and searches; itemValue is the whole case.
        device: items[0].device,
        imei: items[0].imei,
        productName: items[0].productName,
        saleItem: items[0].saleItem,
        itemValue: round2(items.reduce((sum, i) => sum + i.itemValue, 0)),
        sale: sale._id,
        invoiceNumber: sale.invoiceNumber,
        customer: sale.customer,
        holder: distinctHolders.length === 1 ? items[0].holder : null,
        holderName: distinctHolders.length === 1 ? items[0].holderName : 'Several holders',
        warranty: items[0].warranty,
        createdBy: req.admin?._id || null,
        createdByName: adminName(req),
      }], { session })

      const changed = await Device.updateMany(
        { _id: { $in: devices.map((d) => d._id) }, status: 'sold' },
        { $set: { status: 'returned' } },
        { session }
      )
      if (changed.modifiedCount !== devices.length) throw new CaseError('A device status changed. Refresh and try again', 409)
      await DeviceHistory.create(devices.map((device) => ({
        device: device._id,
        imei: device.imei,
        action: 'return_opened',
        fromStatus: 'sold',
        toStatus: 'returned',
        note: `${created.caseNumber} opened against ${sale.invoiceNumber}`,
        meta: { returnCase: String(created._id), invoice: sale.invoiceNumber },
        performedBy: req.admin?._id || null,
        performedByName: adminName(req),
      })), { session, ordered: true })
    })
    res.status(201).json({ ok: true, returnCase: created })
  } catch (err) {
    if (err instanceof CaseError) return res.status(err.status).json({ ok: false, message: err.message })
    if (err.code === 11000) return res.status(409).json({ ok: false, message: 'A device in this list is already in an open case' })
    next(err)
  } finally {
    session.endSession()
  }
}

// What the admin chose for each device. New screens send one row per device; an older
// client sends a single resolution that applies to every device in the case.
function readInstructions(body, items) {
  const map = new Map()
  if (Array.isArray(body.items)) {
    body.items.forEach((row) => { if (row?.itemId) map.set(String(row.itemId), row) })
    return map
  }
  if (body.resolution) {
    items.forEach((item) => map.set(String(item._id), {
      resolution: body.resolution,
      deviceOutcome: body.deviceOutcome,
      replacementImei: body.replacementImei,
      creditAmount: body.creditAmount,
      deduction: body.deduction,
    }))
  }
  return map
}

// Cash paid back, as one or more lines (e.g. part cash, part bank transfer).
function readRefunds(body) {
  let lines = Array.isArray(body.refunds) ? body.refunds : null
  if (!lines) lines = Number(body.refundAmount) > 0 ? [{ method: body.refundMethod || 'cash', amount: body.refundAmount }] : []
  const out = []
  for (const line of lines) {
    const amount = round2(Number(line?.amount))
    if (!amount) continue
    if (amount < 0) throw new CaseError('Refund amounts cannot be negative')
    const method = line.method || 'cash'
    if (!PAYMENT_METHODS.includes(method)) throw new CaseError('Choose a valid refund method')
    out.push({ method, amount })
  }
  return out
}

// PATCH /api/returns/:id/resolve
// { items: [{ itemId, resolution, deviceOutcome, replacementImei, deduction }],
//   refunds: [{ method, amount }], resolutionNote, adjustmentNote }
export async function resolveReturnCase(req, res, next) {
  const session = await mongoose.startSession()
  try {
    await ensureCollections()
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ ok: false, message: 'Invalid case id' })
    const body = req.body || {}
    let updated
    await session.withTransaction(async () => {
      const returnCase = await ReturnCase.findById(req.params.id).session(session)
      if (!returnCase) throw new CaseError('Return case not found', 404)
      if (returnCase.status !== 'open') throw new CaseError('This case is no longer open', 409)
      if (!returnCase.items.length) throw new CaseError('This case has no devices. Restart the server once to upgrade older cases', 409)
      const sale = await Sale.findById(returnCase.sale).session(session)
      if (!sale) throw new CaseError('The original invoice is missing', 409)

      const deviceDocs = await Device.find({ _id: { $in: returnCase.items.map((i) => i.device) } }).session(session)
      const deviceOf = new Map(deviceDocs.map((d) => [String(d._id), d]))
      const saleItemDocs = await SaleItem.find({ _id: { $in: returnCase.items.map((i) => i.saleItem) } }).session(session).lean()
      const saleItemOf = new Map(saleItemDocs.map((s) => [String(s._id), s]))

      const instructions = readInstructions(body, returnCase.items)
      const refundLinesIn = readRefunds(body)
      const returnedImeis = new Set(returnCase.items.map((i) => i.imei))
      const usedReplacements = new Set()
      const resolutions = new Set()
      const historyRows = []
      const now = new Date()
      let totalCredit = 0

      for (const item of returnCase.items) {
        const device = deviceOf.get(String(item.device))
        const saleItem = saleItemOf.get(String(item.saleItem))
        if (!device || !saleItem) throw new CaseError(`The original device or invoice line for ${item.imei} is missing`, 409)
        const ins = instructions.get(String(item._id))
        if (!ins || !CASE_RESOLUTIONS.includes(ins.resolution)) throw new CaseError(`Choose how ${item.imei} was resolved`)
        const resolution = ins.resolution
        const outcome = ins.deviceOutcome || (resolution === 'refund' ? 'available' : 'faulty')
        if (!DEVICE_OUTCOMES.includes(outcome)) throw new CaseError(`Choose a valid condition for ${item.imei}`)

        let credit = 0
        let deduction = 0
        let replacement = null

        if (resolution === 'refund') {
          const lineValue = discountedLineValue(sale, saleItem)
          if (hasValue(ins.creditAmount) && !hasValue(ins.deduction)) {
            credit = round2(Number(ins.creditAmount))
            deduction = round2(lineValue - credit)
          } else {
            deduction = hasValue(ins.deduction) ? round2(Number(ins.deduction)) : 0
            credit = round2(lineValue - deduction)
          }
          if (!Number.isFinite(credit) || !Number.isFinite(deduction)) throw new CaseError(`Enter a valid deduction for ${item.imei}`)
          if (deduction < 0) throw new CaseError(`The deduction for ${item.imei} cannot be negative`)
          if (credit <= 0) throw new CaseError(`Nothing is left to credit for ${item.imei}. Lower the deduction or choose "Claim rejected"`)
          if (credit > lineValue + 0.01) throw new CaseError(`The credit for ${item.imei} exceeds its invoice value (${lineValue})`)
          totalCredit = round2(totalCredit + credit)
        }

        const originalWarranty = await Warranty.findOne({ device: device._id, sale: sale._id }).sort({ createdAt: -1 }).session(session)

        if (resolution === 'replacement') {
          const checked = validateImei(ins.replacementImei)
          if (!checked.valid) throw new CaseError(`Replacement for ${item.imei}: ${checked.reason}`)
          if (returnedImeis.has(checked.imei)) throw new CaseError('A replacement must be a different device from the ones being returned')
          if (usedReplacements.has(checked.imei)) throw new CaseError(`${checked.imei} is used as a replacement more than once`)
          usedReplacements.add(checked.imei)
          replacement = await Device.findOne({ imei: checked.imei, status: 'available' }).session(session)
          if (!replacement) throw new CaseError(`Replacement ${checked.imei} is not available in inventory`, 409)
          const claimed = await Device.updateOne(
            { _id: replacement._id, status: 'available' },
            { $set: { status: 'sold', holder: item.holder || returnCase.customer, replaces: device._id } },
            { session }
          )
          if (claimed.modifiedCount !== 1) throw new CaseError(`Replacement ${checked.imei} was just assigned. Scan another`, 409)
          device.replacedBy = replacement._id
          if (originalWarranty) {
            await Warranty.create([{
              device: replacement._id,
              sale: sale._id,
              customer: sale.customer,
              startDate: now,
              endDate: originalWarranty.endDate,
              months: originalWarranty.months,
              status: 'active',
              policy: originalWarranty.policy,
            }], { session })
          }
          historyRows.push({
            device: replacement._id,
            imei: replacement.imei,
            action: 'replacement_issued',
            fromStatus: 'available',
            toStatus: 'sold',
            note: `Issued as replacement for ${device.imei} under ${returnCase.caseNumber}`,
            meta: { returnCase: String(returnCase._id), replaces: String(device._id) },
            performedBy: req.admin?._id || null,
            performedByName: adminName(req),
          })
        }

        const returnedToCustomer = resolution === 'repaired' || resolution === 'rejected'
        device.status = returnedToCustomer ? 'sold' : outcome
        if (!returnedToCustomer) device.holder = null
        await device.save({ session })
        if (originalWarranty && (resolution === 'refund' || resolution === 'replacement')) {
          originalWarranty.status = 'void'
          await originalWarranty.save({ session })
        }

        item.resolution = resolution
        item.deviceOutcome = outcome
        item.replacementDevice = replacement?._id || null
        item.deduction = deduction
        item.creditAmount = credit
        resolutions.add(resolution)
        historyRows.push({
          device: device._id,
          imei: device.imei,
          action: 'return_resolved',
          fromStatus: 'returned',
          toStatus: device.status,
          note: `${returnCase.caseNumber} resolved: ${resolution}${replacement ? ` with ${replacement.imei}` : ''}`,
          meta: { returnCase: String(returnCase._id), resolution, replacement: replacement?.imei || null, creditAmount: credit, deduction },
          performedBy: req.admin?._id || null,
          performedByName: adminName(req),
        })
      }

      // ── money: credit on the invoice first, then the cash that actually goes back ──
      const remainingValue = round2(sale.total - (sale.returnedAmount || 0))
      if (totalCredit > remainingValue + 0.001) {
        throw new CaseError(`The return credit (${totalCredit}) exceeds what is left on the invoice (${remainingValue})`)
      }
      const refundTotal = round2(refundLinesIn.reduce((sum, line) => sum + line.amount, 0))
      if (refundTotal > 0 && totalCredit <= 0) throw new CaseError('A cash refund needs at least one device resolved as a refund')
      const cashLimit = cashRefundLimit(sale, totalCredit)
      if (refundTotal > cashLimit + 0.001) {
        throw new CaseError(`The cash refund cannot exceed ${cashLimit}. The return credit (${totalCredit}) first reduces what the customer still owes on ${sale.invoiceNumber}; only what they have overpaid can go back as cash`)
      }
      if (totalCredit > 0) {
        sale.returnedAmount = round2((sale.returnedAmount || 0) + totalCredit)
        sale.refundedAmount = round2((sale.refundedAmount || 0) + refundTotal)
        sale.paymentStatus = outstandingOf(sale) <= 0.001
          ? 'paid'
          : sale.amountPaid + (sale.paidLater || 0) - sale.refundedAmount <= 0 ? 'unpaid' : 'partial'
        await sale.save({ session })
      }

      const single = returnCase.items.length === 1 ? returnCase.items[0] : null
      returnCase.status = 'resolved'
      returnCase.resolution = resolutions.size === 1 ? [...resolutions][0] : 'mixed'
      returnCase.deviceOutcome = single ? single.deviceOutcome : null
      returnCase.replacementDevice = single ? single.replacementDevice : null
      returnCase.creditAmount = totalCredit
      returnCase.refundAmount = refundTotal
      returnCase.refunds = refundLinesIn
      returnCase.refundMethod = refundLinesIn[0]?.method || 'cash'
      returnCase.adjustmentNote = String(body.adjustmentNote ?? '').slice(0, 1000)
      returnCase.resolutionNote = String(body.resolutionNote ?? '').slice(0, 1000)
      returnCase.resolvedAt = now
      returnCase.resolvedBy = req.admin?._id || null
      returnCase.resolvedByName = adminName(req)
      await returnCase.save({ session })
      await DeviceHistory.create(historyRows, { session, ordered: true })
      updated = returnCase
    })
    res.json({ ok: true, returnCase: updated })
  } catch (err) {
    if (err instanceof CaseError) return res.status(err.status).json({ ok: false, message: err.message })
    next(err)
  } finally {
    session.endSession()
  }
}

export async function cancelReturnCase(req, res, next) {
  const session = await mongoose.startSession()
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ ok: false, message: 'Invalid case id' })
    let updated
    await session.withTransaction(async () => {
      const returnCase = await ReturnCase.findById(req.params.id).session(session)
      if (!returnCase) throw new CaseError('Return case not found', 404)
      if (returnCase.status !== 'open') throw new CaseError('Only open cases can be cancelled', 409)
      if (!returnCase.items.length) throw new CaseError('This case has no devices. Restart the server once to upgrade older cases', 409)
      const devices = await Device.find({ _id: { $in: returnCase.items.map((i) => i.device) } }).session(session)
      if (devices.length !== returnCase.items.length || devices.some((d) => d.status !== 'returned')) {
        throw new CaseError('A device status changed; cannot cancel this case', 409)
      }
      const imeiOf = new Map(devices.map((d) => [String(d._id), d.imei]))
      for (const item of returnCase.items) {
        const result = await Device.updateOne(
          { _id: item.device, status: 'returned' },
          { $set: { status: 'sold', holder: item.holder || returnCase.holder } },
          { session }
        )
        if (result.modifiedCount !== 1) throw new CaseError('A device status changed; cannot cancel this case', 409)
      }
      returnCase.status = 'cancelled'
      returnCase.cancelledAt = new Date()
      returnCase.cancelledByName = adminName(req)
      await returnCase.save({ session })
      await DeviceHistory.create(returnCase.items.map((item) => ({
        device: item.device,
        imei: imeiOf.get(String(item.device)) || item.imei,
        action: 'return_cancelled',
        fromStatus: 'returned',
        toStatus: 'sold',
        note: `${returnCase.caseNumber} cancelled; returned to ${item.holderName || returnCase.holderName}`,
        meta: { returnCase: String(returnCase._id) },
        performedBy: req.admin?._id || null,
        performedByName: adminName(req),
      })), { session, ordered: true })
      updated = returnCase
    })
    res.json({ ok: true, returnCase: updated })
  } catch (err) {
    if (err instanceof CaseError) return res.status(err.status).json({ ok: false, message: err.message })
    next(err)
  } finally {
    session.endSession()
  }
}
