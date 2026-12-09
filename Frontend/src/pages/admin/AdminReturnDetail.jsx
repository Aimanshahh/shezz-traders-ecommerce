import { useEffect, useMemo, useState } from 'react'
import { Link as RouterLink, Navigate, useParams } from 'react-router-dom'
import {
  Alert, Box, Button, CircularProgress, Divider, IconButton, MenuItem, Stack, TextField, Tooltip, Typography,
} from '@mui/material'
import ArrowBackIcon from '@mui/icons-material/ArrowBack'
import CloseIcon from '@mui/icons-material/Close'
import { ADMIN_SHELL } from '../../lib/stockShell.js'
import { cancelReturnCase, getReturnCase, resolveReturnCase } from '../../services/api.js'
import { fmtDate, money } from '../../components/admin/format.js'

const card = { p: { xs: 2.5, md: 3 }, bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1 }

const RESOLUTIONS = [
  { value: 'refund', label: 'Refund / credit' },
  { value: 'replacement', label: 'Replace with another device' },
  { value: 'repaired', label: 'Repaired, returned to customer' },
  { value: 'rejected', label: 'Claim rejected, device returned' },
]
const RESOLUTION_LABEL = { ...Object.fromEntries(RESOLUTIONS.map((r) => [r.value, r.label])), mixed: 'Mixed (different per device)' }
const METHODS = [
  { value: 'cash', label: 'Cash' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'jazzcash', label: 'JazzCash' },
  { value: 'easypaisa', label: 'EasyPaisa' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'other', label: 'Other' },
]
const METHOD_LABEL = Object.fromEntries(METHODS.map((m) => [m.value, m.label]))
const OUTCOME_LABEL = { available: 'Back to stock', faulty: 'Faulty', deactivated: 'Deactivated' }

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const round2 = (n) => Math.round(n * 100) / 100
const splitCodes = (text) => String(text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)

export default function AdminReturnDetail({ shell = ADMIN_SHELL }) {
  const { Layout, base, isLoggedIn, loginTo, canResolveReturns, canSeeMoney } = shell
  const { id } = useParams()
  const [item, setItem] = useState(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [rows, setRows] = useState({})
  const [refunds, setRefunds] = useState([])
  const [refundsTouched, setRefundsTouched] = useState(false)
  const [replacementPaste, setReplacementPaste] = useState('')
  const [resolutionNote, setResolutionNote] = useState('')
  const [adjustmentNote, setAdjustmentNote] = useState('')

  const load = async () => {
    const result = await getReturnCase(id)
    setItem(result)
    setRows(Object.fromEntries((result.items || []).map((i) => [i._id, { resolution: '', deviceOutcome: '', replacementImei: '', deduction: '' }])))
    setRefunds([])
    setRefundsTouched(false)
    setError('')
  }

  useEffect(() => {
    let alive = true
    getReturnCase(id)
      .then((result) => {
        if (!alive) return
        setItem(result)
        setRows(Object.fromEntries((result.items || []).map((i) => [i._id, { resolution: '', deviceOutcome: '', replacementImei: '', deduction: '' }])))
        setError('')
      })
      .catch((err) => { if (alive) setError(err?.message || 'Could not load this case.') })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [id])

  const items = item?.items || []
  const summary = item?.saleSummary

  // Credit per device = its invoice value minus any deduction the admin enters.
  const credits = useMemo(() => {
    const out = {}
    items.forEach((i) => {
      const row = rows[i._id]
      if (row?.resolution !== 'refund') return
      out[i._id] = round2((i.itemValue || 0) - num(row.deduction))
    })
    return out
  }, [items, rows])
  const totalCredit = round2(Object.values(credits).reduce((sum, v) => sum + Math.max(0, v), 0))

  // The credit first reduces what the customer still owes; only an overpayment goes back as cash.
  const collected = summary?.collected || 0
  const outstanding = summary?.outstanding || 0
  const cashLimit = Math.max(0, round2(Math.min(totalCredit, collected, totalCredit - outstanding)))
  const refundTotal = round2(refunds.reduce((sum, l) => sum + num(l.amount), 0))
  const balanceAfter = round2(outstanding - totalCredit + refundTotal)

  // Until the admin edits the refund lines, keep one line that matches the maximum cash refund.
  useEffect(() => {
    if (refundsTouched) return
    setRefunds(cashLimit > 0 ? [{ method: 'cash', amount: String(cashLimit) }] : [])
  }, [cashLimit, refundsTouched])

  if (!isLoggedIn()) return <Navigate to={loginTo} replace />

  const setRow = (itemId, patch) => setRows((prev) => ({ ...prev, [itemId]: { ...prev[itemId], ...patch } }))
  const applyToAll = (resolution) => {
    if (!resolution) return
    setRows((prev) => Object.fromEntries(Object.entries(prev).map(([key, row]) => [key, {
      ...row,
      resolution,
      deviceOutcome: resolution === 'refund' ? 'available' : resolution === 'replacement' ? 'faulty' : '',
    }])))
  }
  const onResolutionChange = (itemId, resolution) => setRow(itemId, {
    resolution,
    deviceOutcome: resolution === 'refund' ? 'available' : resolution === 'replacement' ? 'faulty' : '',
  })
  const fillReplacements = () => {
    const codes = splitCodes(replacementPaste)
    const targets = items.filter((i) => rows[i._id]?.resolution === 'replacement')
    targets.forEach((i, index) => { if (codes[index]) setRow(i._id, { replacementImei: codes[index] }) })
    setReplacementPaste('')
  }
  const editRefund = (index, patch) => {
    setRefundsTouched(true)
    setRefunds((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)))
  }
  const addRefundLine = () => {
    setRefundsTouched(true)
    const used = new Set(refunds.map((l) => l.method))
    const method = METHODS.find((m) => !used.has(m.value))?.value || 'cash'
    setRefunds((prev) => [...prev, { method, amount: String(Math.max(0, round2(cashLimit - refundTotal))) }])
  }
  const removeRefundLine = (index) => { setRefundsTouched(true); setRefunds((prev) => prev.filter((_, i) => i !== index)) }
  const useMaximum = () => { setRefundsTouched(true); setRefunds(cashLimit > 0 ? [{ method: refunds[0]?.method || 'cash', amount: String(cashLimit) }] : []) }

  const problem = () => {
    if (!items.length) return 'This case has no devices.'
    for (const i of items) {
      const row = rows[i._id]
      if (!row?.resolution) return `Choose how ${i.imei} is resolved.`
      if (row.resolution === 'replacement' && !row.replacementImei.trim()) return `Enter the replacement IMEI for ${i.imei}.`
      if (row.resolution === 'refund') {
        if (num(row.deduction) < 0) return `The deduction for ${i.imei} cannot be negative.`
        if (credits[i._id] <= 0) return `Nothing is left to credit for ${i.imei}. Lower the deduction or reject the claim for it.`
      }
    }
    const replacements = items.map((i) => rows[i._id]).filter((r) => r.resolution === 'replacement').map((r) => r.replacementImei.trim())
    if (new Set(replacements).size !== replacements.length) return 'The same replacement IMEI is used twice.'
    if (refunds.some((l) => num(l.amount) < 0)) return 'Refund amounts cannot be negative.'
    if (refundTotal > cashLimit + 0.001) return `The cash refund cannot exceed ${money(cashLimit)}.`
    if (refundTotal > 0 && totalCredit <= 0) return 'A cash refund needs at least one device resolved as refund.'
    return ''
  }

  const doResolve = async () => {
    const issue = problem()
    if (issue) return setError(issue)
    setSaving(true)
    setError('')
    try {
      await resolveReturnCase(id, {
        items: items.map((i) => {
          const row = rows[i._id]
          return {
            itemId: i._id,
            resolution: row.resolution,
            deviceOutcome: row.deviceOutcome || undefined,
            replacementImei: row.resolution === 'replacement' ? row.replacementImei.trim() : undefined,
            deduction: row.resolution === 'refund' ? num(row.deduction) : undefined,
          }
        }),
        refunds: refunds.filter((l) => num(l.amount) > 0).map((l) => ({ method: l.method, amount: num(l.amount) })),
        resolutionNote,
        adjustmentNote,
      })
      await load()
    } catch (err) {
      setError(err?.message || 'Could not resolve this case.')
    } finally {
      setSaving(false)
    }
  }

  const doCancel = async () => {
    if (!window.confirm(`Cancel ${item.caseNumber} and return ${items.length === 1 ? 'the device' : `all ${items.length} devices`} to the customer?`)) return
    setSaving(true)
    setError('')
    try {
      await cancelReturnCase(id)
      await load()
    } catch (err) {
      setError(err?.message || 'Could not cancel this case.')
    } finally {
      setSaving(false)
    }
  }

  const anyDeduction = items.some((i) => rows[i._id]?.resolution === 'refund' && num(rows[i._id]?.deduction) > 0)
  const replacementCount = items.filter((i) => rows[i._id]?.resolution === 'replacement').length
  const caseValue = items.reduce((sum, i) => sum + (i.itemValue || 0), 0)

  return (
    <Layout title={item?.caseNumber || 'Return case'}>
      <Box sx={{ maxWidth: 1000, mx: 'auto' }}>
        <Button component={RouterLink} to={`${base}/returns`} startIcon={<ArrowBackIcon />} sx={{ mb: 2, textTransform: 'none', color: 'text.secondary' }}>Back to cases</Button>
        {loading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}><CircularProgress /></Box>
        ) : error && !item ? (
          <Alert severity="error">{error}</Alert>
        ) : item && (
          <Stack spacing={2.5}>
            <Box sx={card}>
              <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={2}>
                <Box>
                  <Typography sx={{ fontFamily: 'inherit', fontWeight: 800, fontSize: '1.85rem', lineHeight: 1.1 }}>{item.caseNumber}</Typography>
                  <Typography sx={{ mt: 0.5, color: 'text.secondary', fontSize: '0.86rem' }}>{item.type === 'warranty_claim' ? 'Warranty claim' : 'Return'} · {item.reason.replaceAll('_', ' ')} · opened {fmtDate(item.openedAt)}</Typography>
                </Box>
                <Box sx={{ alignSelf: { sm: 'center' }, px: 1.25, py: 0.6, borderRadius: 1, bgcolor: item.status === 'open' ? 'warning.100' : 'action.hover', color: item.status === 'open' ? 'warning.dark' : 'text.secondary', fontSize: '0.78rem', fontWeight: 700, textTransform: 'capitalize' }}>{item.status}</Box>
              </Stack>
              <Divider sx={{ my: 2.5 }} />
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', md: 'repeat(4, 1fr)' }, gap: 2 }}>
                <Info label="Devices" value={items.length === 1 ? items[0].imei : `${items.length} devices`} mono={items.length === 1} />
                <Info label="Invoice" value={item.invoiceNumber} />
                {canSeeMoney && <Info label="Invoice value of devices" value={money(caseValue)} />}
                <Info label="Invoice customer" value={item.customer?.name} />
                <Info label="Device holder" value={item.holderName} />
                <Info label="Opened by" value={item.createdByName} />
              </Box>
              {item.notes && <Typography sx={{ mt: 2, fontSize: '0.86rem' }}>Intake notes: {item.notes}</Typography>}
            </Box>

            {error && <Alert severity="error">{error}</Alert>}

            {item.status === 'open' && !canResolveReturns ? (
              <>
                <DeviceList items={items} canSeeMoney={canSeeMoney} />
                <Box sx={card}>
                  <Typography sx={{ fontWeight: 700, fontSize: '1.05rem', mb: 1 }}>Waiting for a manager</Typography>
                  <Typography sx={{ color: 'text.secondary', fontSize: '0.88rem' }}>
                    The claim is logged and {items.length === 1 ? 'the device is' : 'the devices are'} held. An administrator settles each device by refund, replacement or repair.
                  </Typography>
                </Box>
              </>
            ) : item.status === 'open' ? (
              <>
                <Box sx={card}>
                  <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={1.5} sx={{ mb: 2 }}>
                    <Box>
                      <Typography sx={{ fontWeight: 700, fontSize: '1.05rem' }}>Resolve each device</Typography>
                      <Typography sx={{ color: 'text.secondary', fontSize: '0.82rem' }}>Some can be refunded and others replaced in the same case.</Typography>
                    </Box>
                    {items.length > 1 && (
                      <TextField select size="small" label="Apply to all devices" value="" onChange={(e) => applyToAll(e.target.value)} sx={{ minWidth: 230 }}>
                        {RESOLUTIONS.map((r) => <MenuItem key={r.value} value={r.value}>{r.label}</MenuItem>)}
                      </TextField>
                    )}
                  </Stack>

                  <Stack spacing={1.5}>
                    {items.map((i, index) => {
                      const row = rows[i._id] || {}
                      return (
                        <Box key={i._id} sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 1.75 }}>
                          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} alignItems={{ md: 'center' }}>
                            <Box sx={{ minWidth: 0, flex: 1 }}>
                              <Typography sx={{ fontFamily: 'monospace', fontWeight: 700 }}>{index + 1}. {i.imei}</Typography>
                              <Typography sx={{ color: 'text.secondary', fontSize: '0.76rem' }} noWrap>
                                {i.productName || 'Device'}{canSeeMoney ? ` · invoice value ${money(i.itemValue)}` : ''}
                              </Typography>
                            </Box>
                            <TextField select size="small" label="Resolution" value={row.resolution || ''} onChange={(e) => onResolutionChange(i._id, e.target.value)} sx={{ minWidth: 230 }}>
                              {RESOLUTIONS.map((r) => <MenuItem key={r.value} value={r.value}>{r.label}</MenuItem>)}
                            </TextField>
                          </Stack>

                          {row.resolution === 'replacement' && (
                            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1.4fr 1fr' }, gap: 1.5, mt: 1.5 }}>
                              <TextField size="small" label="Replacement device IMEI" value={row.replacementImei} onChange={(e) => setRow(i._id, { replacementImei: e.target.value })} inputProps={{ style: { fontFamily: 'monospace' } }} />
                              <ConditionSelect value={row.deviceOutcome} onChange={(v) => setRow(i._id, { deviceOutcome: v })} />
                            </Box>
                          )}

                          {row.resolution === 'refund' && (
                            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr 1fr' }, gap: 1.5, mt: 1.5 }}>
                              <TextField size="small" type="number" label="Deduction (optional)" value={row.deduction} onChange={(e) => setRow(i._id, { deduction: e.target.value })} inputProps={{ min: 0, step: '0.01' }} helperText="Leave empty for a full-price refund" />
                              <TextField size="small" label="Credit for this device" value={money(Math.max(0, credits[i._id] || 0))} InputProps={{ readOnly: true }} />
                              <ConditionSelect value={row.deviceOutcome} onChange={(v) => setRow(i._id, { deviceOutcome: v })} />
                            </Box>
                          )}
                        </Box>
                      )
                    })}
                  </Stack>

                  {replacementCount > 1 && (
                    <Box sx={{ mt: 2 }}>
                      <TextField
                        label={`Paste ${replacementCount} replacement IMEIs`}
                        value={replacementPaste}
                        onChange={(e) => setReplacementPaste(e.target.value)}
                        helperText="Filled in order into the devices marked Replace, from top to bottom."
                        multiline minRows={2} fullWidth
                        inputProps={{ style: { fontFamily: 'monospace' } }}
                      />
                      <Button onClick={fillReplacements} disabled={!splitCodes(replacementPaste).length} sx={{ mt: 1, textTransform: 'none', fontWeight: 700 }}>Fill in order</Button>
                    </Box>
                  )}
                </Box>

                {totalCredit > 0 && (
                  <Box sx={card}>
                    <Typography sx={{ fontWeight: 700, fontSize: '1.05rem', mb: 0.5 }}>Money</Typography>
                    <Typography sx={{ color: 'text.secondary', fontSize: '0.82rem', mb: 2 }}>
                      The credit first reduces what the customer still owes on {item.invoiceNumber}. Only an overpayment can be paid back, and never more than was collected.
                    </Typography>
                    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', md: 'repeat(4, 1fr)' }, gap: 2, mb: 2.5 }}>
                      <Info label="Total credit" value={money(totalCredit)} />
                      <Info label="Collected so far" value={money(collected)} />
                      <Info label="Customer owes now" value={money(Math.max(0, outstanding))} />
                      <Info label="Max cash refund" value={money(cashLimit)} />
                    </Box>

                    {anyDeduction && (
                      <TextField label="Reason for deduction" value={adjustmentNote} onChange={(e) => setAdjustmentNote(e.target.value)} placeholder="e.g. cracked screen, missing charger" fullWidth sx={{ mb: 2.5 }} />
                    )}

                    <Typography sx={{ fontWeight: 700, fontSize: '0.9rem', mb: 1 }}>Cash refund</Typography>
                    {cashLimit <= 0 ? (
                      <Alert severity="info">No cash goes back for this case. The credit is applied to the invoice balance.</Alert>
                    ) : (
                      <Stack spacing={1.25}>
                        {refunds.map((line, index) => (
                          <Stack key={index} direction="row" spacing={1.25} alignItems="center">
                            <TextField select size="small" label="Method" value={line.method} onChange={(e) => editRefund(index, { method: e.target.value })} sx={{ minWidth: 160 }}>
                              {METHODS.map((m) => <MenuItem key={m.value} value={m.value}>{m.label}</MenuItem>)}
                            </TextField>
                            <TextField size="small" type="number" label="Amount" value={line.amount} onChange={(e) => editRefund(index, { amount: e.target.value })} inputProps={{ min: 0, step: '0.01' }} sx={{ flex: 1 }} />
                            <Tooltip title="Remove this line"><IconButton size="small" onClick={() => removeRefundLine(index)}><CloseIcon fontSize="small" /></IconButton></Tooltip>
                          </Stack>
                        ))}
                        <Stack direction="row" spacing={1.5} alignItems="center" flexWrap="wrap">
                          <Button onClick={addRefundLine} size="small" sx={{ textTransform: 'none', fontWeight: 700 }}>+ Add another method</Button>
                          <Button onClick={useMaximum} size="small" color="inherit" sx={{ textTransform: 'none' }}>Use maximum ({money(cashLimit)})</Button>
                          <Typography sx={{ fontSize: '0.82rem', color: refundTotal > cashLimit + 0.001 ? 'error.main' : 'text.secondary' }}>Refunding {money(refundTotal)}</Typography>
                        </Stack>
                      </Stack>
                    )}

                    <Alert severity="info" sx={{ mt: 2.5 }}>
                      {balanceAfter > 0.001
                        ? `After this case the customer still owes ${money(balanceAfter)} on ${item.invoiceNumber}.`
                        : balanceAfter < -0.001
                          ? `After this case ${money(-balanceAfter)} stays as credit on the customer account.`
                          : `After this case ${item.invoiceNumber} is fully settled.`}
                    </Alert>
                  </Box>
                )}

                <Box sx={card}>
                  <TextField label="Resolution note" value={resolutionNote} onChange={(e) => setResolutionNote(e.target.value)} multiline minRows={2} fullWidth />
                  <Stack direction="row" justifyContent="space-between" spacing={2} sx={{ mt: 2 }}>
                    <Button onClick={doCancel} disabled={saving} color="error" sx={{ textTransform: 'none' }}>Cancel case</Button>
                    <Button onClick={doResolve} disabled={saving} variant="contained" color="info" sx={{ borderRadius: 1, fontWeight: 700, px: 3 }}>
                      {saving ? <CircularProgress size={18} color="inherit" /> : `Save resolution for ${items.length} ${items.length === 1 ? 'device' : 'devices'}`}
                    </Button>
                  </Stack>
                </Box>
              </>
            ) : (
              <>
                <DeviceList items={items} canSeeMoney={canSeeMoney} settled={item.status === 'resolved'} />
                <Box sx={card}>
                  <Typography sx={{ fontWeight: 700, mb: 1 }}>Case {item.status}</Typography>
                  {item.resolution && <Typography sx={{ fontSize: '0.88rem' }}>Resolution: {RESOLUTION_LABEL[item.resolution] || item.resolution} · settled {fmtDate(item.resolvedAt)}{item.resolvedByName ? ` by ${item.resolvedByName}` : ''}</Typography>}
                  {canSeeMoney && item.creditAmount > 0 && <Typography sx={{ fontSize: '0.88rem', mt: 0.5 }}>Invoice credit: {money(item.creditAmount)} · cash refund: {money(item.refundAmount)}</Typography>}
                  {canSeeMoney && (item.refunds || []).length > 0 && (
                    <Typography sx={{ fontSize: '0.86rem', mt: 0.5, color: 'text.secondary' }}>
                      Paid back by: {item.refunds.map((l) => `${METHOD_LABEL[l.method] || l.method} ${money(l.amount)}`).join(' + ')}
                    </Typography>
                  )}
                  {item.adjustmentNote && <Typography sx={{ fontSize: '0.86rem', mt: 1 }}>Deduction reason: {item.adjustmentNote}</Typography>}
                  {item.resolutionNote && <Typography sx={{ fontSize: '0.86rem', mt: 1, color: 'text.secondary' }}>{item.resolutionNote}</Typography>}
                </Box>
              </>
            )}
          </Stack>
        )}
      </Box>
    </Layout>
  )
}

function ConditionSelect({ value, onChange }) {
  return (
    <TextField select size="small" label="Returned device condition" value={value || 'faulty'} onChange={(e) => onChange(e.target.value)}>
      <MenuItem value="available">Back to stock</MenuItem>
      <MenuItem value="faulty">Faulty</MenuItem>
      <MenuItem value="deactivated">Deactivate</MenuItem>
    </TextField>
  )
}

function DeviceList({ items, canSeeMoney, settled }) {
  return (
    <Box sx={card}>
      <Typography sx={{ fontWeight: 700, fontSize: '1.05rem', mb: 1.5 }}>{items.length === 1 ? 'Device' : `Devices (${items.length})`}</Typography>
      <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, maxHeight: 420, overflowY: 'auto' }}>
        {items.map((i, index) => (
          <Box key={i._id} sx={{ px: 1.75, py: 1.25, borderTop: index ? '1px solid' : 'none', borderColor: 'divider' }}>
            <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={0.5}>
              <Box>
                <Typography sx={{ fontFamily: 'monospace', fontWeight: 700, fontSize: '0.9rem' }}>{i.imei}</Typography>
                <Typography sx={{ color: 'text.secondary', fontSize: '0.76rem' }}>
                  {i.productName || 'Device'}{i.holderName ? ` · ${i.holderName}` : ''}
                  {i.warranty?.status ? ` · warranty ${i.warranty.status.replace('_', ' ')}${i.warranty.endDate ? ` until ${fmtDate(i.warranty.endDate)}` : ''}` : ''}
                </Typography>
              </Box>
              {settled && i.resolution && (
                <Box sx={{ textAlign: { sm: 'right' } }}>
                  <Typography sx={{ fontSize: '0.84rem', fontWeight: 700 }}>{RESOLUTION_LABEL[i.resolution] || i.resolution}</Typography>
                  <Typography sx={{ color: 'text.secondary', fontSize: '0.76rem' }}>
                    {[
                      i.deviceOutcome ? OUTCOME_LABEL[i.deviceOutcome] : '',
                      i.replacementDevice ? `replaced by ${i.replacementDevice.imei || i.replacementDevice}` : '',
                      canSeeMoney && i.resolution === 'refund' ? `credit ${money(i.creditAmount)}${i.deduction > 0 ? ` (deduction ${money(i.deduction)})` : ''}` : '',
                    ].filter(Boolean).join(' · ')}
                  </Typography>
                </Box>
              )}
              {!settled && canSeeMoney && <Typography sx={{ fontSize: '0.84rem', fontWeight: 700 }}>{money(i.itemValue)}</Typography>}
            </Stack>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

function Info({ label, value, mono }) {
  return <Box><Typography sx={{ fontSize: '0.68rem', color: 'text.secondary', textTransform: 'uppercase', fontWeight: 700 }}>{label}</Typography><Typography sx={{ fontSize: '0.84rem', mt: 0.4, fontFamily: mono ? 'monospace' : 'inherit' }}>{value || '—'}</Typography></Box>
}
