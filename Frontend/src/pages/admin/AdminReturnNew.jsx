import { useCallback, useEffect, useRef, useState } from 'react'
import { Link as RouterLink, Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import {
  Alert, Box, Button, CircularProgress, IconButton, MenuItem, Stack, TextField, Tooltip, Typography,
} from '@mui/material'
import ArrowBackIcon from '@mui/icons-material/ArrowBack'
import CloseIcon from '@mui/icons-material/Close'
import IMEIScanner from './IMEIScanner.jsx'
import { ADMIN_SHELL } from '../../lib/stockShell.js'
import { lookupReturnDevices, openReturnCase } from '../../services/api.js'
import { fmtDate, money } from '../../components/admin/format.js'

const card = { p: { xs: 2.5, md: 3 }, bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1 }

// IMEIs and box codes can be pasted separated by new lines, spaces, commas or semicolons.
const splitCodes = (text) => String(text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)
const warrantyOk = (d) => ['active', 'expiring_soon'].includes(d.warranty?.state)

export default function AdminReturnNew({ shell = ADMIN_SHELL }) {
  const { Layout, base, isLoggedIn, loginTo, canSeeMoney } = shell
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const initialImei = searchParams.get('imei') || ''

  const [devices, setDevices] = useState([])
  const [invoice, setInvoice] = useState(null)
  const [issues, setIssues] = useState([])
  const [pasted, setPasted] = useState('')
  const [type, setType] = useState('warranty_claim')
  const [reason, setReason] = useState('not_working')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // Lookups run one after another, so quick back-to-back scans can never race each other
  // or mix devices from two invoices into the same case.
  const devicesRef = useRef([])
  const invoiceRef = useRef(null)
  const queueRef = useRef(Promise.resolve())
  const startedRef = useRef(false)

  const commit = (nextDevices, nextInvoice) => {
    devicesRef.current = nextDevices
    invoiceRef.current = nextInvoice
    setDevices(nextDevices)
    setInvoice(nextInvoice)
  }

  const runLookup = useCallback(async (codes) => {
    const fresh = []
    const problems = []
    codes.forEach((code) => {
      const known = devicesRef.current.some((d) => d.device.imei === code) || fresh.includes(code)
      if (known) problems.push({ input: code, message: 'Already added to this case', ok: true })
      else fresh.push(code)
    })
    if (fresh.length) {
      setLoading(true)
      try {
        const data = await lookupReturnDevices(fresh, invoiceRef.current?._id)
        const added = []
        data.results.forEach((r) => {
          if (r.message) problems.push({ input: r.label || r.input, message: r.message, ok: r.ok, openCase: r.openCase })
          r.devices.forEach((d) => {
            const dup = [...devicesRef.current, ...added].some((x) => x.device._id === d.device._id)
            if (!dup) added.push(d)
          })
        })
        if (added.length) commit([...devicesRef.current, ...added], invoiceRef.current || data.invoice)
        setError('')
      } catch (err) {
        setError(err?.message || 'Could not look up these codes.')
      } finally {
        setLoading(false)
      }
    }
    if (problems.length) setIssues((prev) => [...problems, ...prev].slice(0, 30))
  }, [])

  const addCodes = useCallback((codes) => {
    const list = Array.isArray(codes) ? codes : splitCodes(codes)
    if (!list.length) return Promise.resolve()
    queueRef.current = queueRef.current.then(() => runLookup(list)).catch(() => {})
    return queueRef.current
  }, [runLookup])

  useEffect(() => {
    if (!initialImei || startedRef.current) return
    startedRef.current = true
    addCodes([initialImei])
  }, [initialImei, addCodes])

  if (!isLoggedIn()) return <Navigate to={loginTo} replace />

  const removeDevice = (id) => {
    const next = devices.filter((d) => d.device._id !== id)
    commit(next, next.length ? invoice : null)
  }
  const clearAll = () => { commit([], null); setIssues([]) }
  const addPasted = () => { const text = pasted; setPasted(''); addCodes(text) }

  const outside = devices.filter((d) => !warrantyOk(d))
  const blockedByWarranty = type === 'warranty_claim' && outside.length > 0
  const totalValue = devices.reduce((sum, d) => sum + (d.itemValue || 0), 0)

  const handleOpen = async () => {
    if (!devices.length) return
    setSaving(true)
    setError('')
    try {
      const created = await openReturnCase({ imeis: devices.map((d) => d.device.imei), type, reason, notes })
      navigate(`${base}/returns/${created._id}`)
    } catch (err) {
      setError(err?.message || 'Could not open this case.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Layout title="Open return case">
      <Box sx={{ maxWidth: 960, mx: 'auto' }}>
        <Button component={RouterLink} to={`${base}/returns`} startIcon={<ArrowBackIcon />} sx={{ mb: 2, textTransform: 'none', color: 'text.secondary' }}>Back to cases</Button>
        <Typography sx={{ fontFamily: 'inherit', fontWeight: 800, fontSize: '1.8rem', mb: 0.5 }}>Open a return or warranty case</Typography>
        <Typography sx={{ color: 'text.secondary', fontSize: '0.86rem', mb: 3 }}>
          Add one or many sold devices from the same invoice. Scan them one by one, paste a list of IMEIs, or add a whole box or carton by its code.
        </Typography>

        <Stack spacing={2.5}>
          <Box sx={card}>
            <Typography sx={{ fontWeight: 700, mb: 1.5 }}>Add devices</Typography>
            <IMEIScanner onScan={(code) => addCodes([code])} buttonLabel="Add" placeholder="Scan or enter an IMEI or box code" />
            <TextField
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              label="Paste a list of IMEIs or box codes"
              placeholder={'354735370448691\n354735370448709\nA-233'}
              helperText="One per line, or separated by spaces or commas. Up to 500 at a time."
              multiline
              minRows={3}
              fullWidth
              sx={{ mt: 2 }}
              inputProps={{ style: { fontFamily: 'monospace' } }}
            />
            <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mt: 1.5 }}>
              <Button onClick={addPasted} disabled={loading || !splitCodes(pasted).length} variant="outlined" sx={{ borderRadius: 1, fontWeight: 700, textTransform: 'none' }}>
                Add {splitCodes(pasted).length > 1 ? `${splitCodes(pasted).length} pasted codes` : 'pasted code'}
              </Button>
              {loading && <CircularProgress size={20} />}
            </Stack>
          </Box>

          {error && <Alert severity="error">{error}</Alert>}
          {issues.length > 0 && (
            <Stack spacing={1}>
              {issues.slice(0, 8).map((issue, i) => (
                <Alert
                  key={`${issue.input}-${i}`}
                  severity={issue.ok ? 'info' : 'warning'}
                  onClose={() => setIssues((prev) => prev.filter((_, idx) => idx !== i))}
                  action={issue.openCase ? <Button component={RouterLink} to={`${base}/returns/${issue.openCase._id}`} size="small">Open {issue.openCase.caseNumber}</Button> : undefined}
                >
                  <b style={{ fontFamily: 'monospace' }}>{issue.input}</b>: {issue.message}
                </Alert>
              ))}
              {issues.length > 8 && <Typography sx={{ fontSize: '0.78rem', color: 'text.secondary' }}>and {issues.length - 8} more notices</Typography>}
            </Stack>
          )}

          {devices.length > 0 && (
            <Box sx={card}>
              <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1} sx={{ mb: 2 }}>
                <Box>
                  <Typography sx={{ fontWeight: 800, fontSize: '1.15rem' }}>{devices.length} {devices.length === 1 ? 'device' : 'devices'} in this case</Typography>
                  <Typography sx={{ color: 'text.secondary', fontSize: '0.82rem' }}>
                    Invoice {invoice?.invoiceNumber}{invoice?.customerSnapshot?.name ? ` · ${invoice.customerSnapshot.name}` : ''}
                    {canSeeMoney && totalValue > 0 ? ` · total value ${money(totalValue)}` : ''}
                  </Typography>
                </Box>
                <Button onClick={clearAll} color="inherit" size="small" sx={{ textTransform: 'none', alignSelf: { sm: 'center' } }}>Clear all</Button>
              </Stack>

              <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, maxHeight: 360, overflowY: 'auto' }}>
                {devices.map((d, index) => (
                  <Stack
                    key={d.device._id}
                    direction="row"
                    alignItems="center"
                    spacing={1.5}
                    sx={{ px: 1.5, py: 1, borderTop: index ? '1px solid' : 'none', borderColor: 'divider' }}
                  >
                    <Typography sx={{ width: 28, color: 'text.secondary', fontSize: '0.76rem' }}>{index + 1}</Typography>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography sx={{ fontFamily: 'monospace', fontWeight: 700, fontSize: '0.92rem' }}>{d.device.imei}</Typography>
                      <Typography sx={{ color: 'text.secondary', fontSize: '0.76rem' }} noWrap>
                        {d.productName || 'Device'} · {d.device.holder?.name || invoice?.customerSnapshot?.name || 'Customer'}
                      </Typography>
                    </Box>
                    <Typography sx={{ fontSize: '0.76rem', color: warrantyOk(d) ? 'success.main' : 'warning.main', textAlign: 'right', display: { xs: 'none', sm: 'block' } }}>
                      {d.warranty ? `${d.warranty.state.replace('_', ' ')} · until ${fmtDate(d.warranty.endDate)}` : 'No warranty record'}
                    </Typography>
                    {canSeeMoney && <Typography sx={{ fontSize: '0.84rem', fontWeight: 700, minWidth: 80, textAlign: 'right' }}>{money(d.itemValue)}</Typography>}
                    <Tooltip title="Remove from case">
                      <IconButton size="small" onClick={() => removeDevice(d.device._id)}><CloseIcon fontSize="small" /></IconButton>
                    </Tooltip>
                  </Stack>
                ))}
              </Box>

              <Stack spacing={2} sx={{ mt: 2.5 }}>
                <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 2 }}>
                  <TextField select label="Case type" value={type} onChange={(e) => setType(e.target.value)}>
                    <MenuItem value="warranty_claim">Warranty claim</MenuItem>
                    <MenuItem value="return">Return</MenuItem>
                  </TextField>
                  <TextField select label="Reason" value={reason} onChange={(e) => setReason(e.target.value)}>
                    <MenuItem value="not_working">Not working</MenuItem>
                    <MenuItem value="defective">Defective from the start</MenuItem>
                    <MenuItem value="damaged">Damaged</MenuItem>
                    <MenuItem value="wrong_item">Wrong item</MenuItem>
                    <MenuItem value="changed_mind">Customer changed mind</MenuItem>
                    <MenuItem value="other">Other</MenuItem>
                  </TextField>
                </Box>
                <TextField label="Intake notes" value={notes} onChange={(e) => setNotes(e.target.value)} multiline minRows={3} />
                {type === 'return' && outside.length > 0 && (
                  <Alert severity="info">{outside.length} of these devices {outside.length === 1 ? 'is' : 'are'} outside warranty. They can still be opened as a regular return.</Alert>
                )}
                {blockedByWarranty && (
                  <Alert severity="error">
                    A warranty claim needs an active warranty. {outside.length === 1 ? '1 device is' : `${outside.length} devices are`} outside warranty ({outside.slice(0, 3).map((d) => d.device.imei).join(', ')}{outside.length > 3 ? '…' : ''}). Switch the type to Return, or remove {outside.length === 1 ? 'it' : 'them'}.
                  </Alert>
                )}
                <Button onClick={handleOpen} disabled={saving || blockedByWarranty} variant="contained" color="info" sx={{ alignSelf: 'flex-start', borderRadius: 1, fontWeight: 700, px: 3 }}>
                  {saving ? <CircularProgress size={18} color="inherit" /> : `Open case for ${devices.length} ${devices.length === 1 ? 'device' : 'devices'}`}
                </Button>
              </Stack>
            </Box>
          )}
        </Stack>
      </Box>
    </Layout>
  )
}
