import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '../../../lib/prisma'
import { simpleParser } from 'mailparser'
import { firstEmail, storeInboundEmail } from '../../../lib/inbound/store'

// Cloudflare Email Routing webhook (Mark's own domains). Seller domains on our own MX servers
// arrive via /api/mail/ingest instead. Replies to OzStorehouse commission emails are passed on
// to OzStorehouse (see forwardCommissionReply) instead of being stored here.

// Disable body parsing - we need the raw email payload
export const config = { api: { bodyParser: false } }

async function getRawBody(req: NextApiRequest): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const COMMISSION_REPLY_RE = /^c-[a-z0-9]+-[bs]-[0-9a-f]{16}@ozstorehouse\.com$/i

function addressesOf(field: any): string[] {
  const list = Array.isArray(field) ? field : field ? [field] : []
  return list.flatMap((a: any) => (a?.value || []).map((v: any) => String(v?.address || '')))
}

/**
 * If this mail is a reply to an OzStorehouse commission email, POST it to OzStorehouse and
 * return its answer; otherwise null. Throws on a failed handoff so the webhook 500s and the
 * sender retries rather than the reply being lost.
 */
async function forwardCommissionReply(parsed: any): Promise<Record<string, unknown> | null> {
  const headerAddrs = ['delivered-to', 'x-original-to', 'x-forwarded-to']
    .map(h => parsed.headers?.get?.(h))
    .flatMap((v: any) => (typeof v === 'string' ? [v] : v?.value ? v.value.map((x: any) => x.address) : []))
  const recipients = [...addressesOf(parsed.to), ...addressesOf(parsed.cc), ...headerAddrs]
    .map(a => String(a || '').trim().toLowerCase())
    .filter(a => COMMISSION_REPLY_RE.test(a))
  if (!recipients.length) return null

  const secret = process.env.COMMISSION_INBOUND_SECRET
  if (!secret) throw new Error('COMMISSION_INBOUND_SECRET not set')

  const autoHeader = String(parsed.headers?.get?.('auto-submitted') || '').toLowerCase()
  const precedence = String(parsed.headers?.get?.('precedence') || '').toLowerCase()
  const autoSubmitted = (!!autoHeader && autoHeader !== 'no')
    || ['auto_reply', 'bulk', 'junk', 'list'].includes(precedence)
    || !!parsed.headers?.get?.('x-autoreply') || !!parsed.headers?.get?.('x-autorespond')

  const text = parsed.text || String(parsed.html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '')
  const from = parsed.from?.value?.[0]?.address || parsed.from?.text || ''

  const r = await fetch('https://www.ozstorehouse.com/api/inbound/commission-reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-inbound-secret': secret },
    body: JSON.stringify({ recipients, from, text, messageId: parsed.messageId || null, autoSubmitted }),
  })
  if (!r.ok) throw new Error(`commission-reply handoff failed: ${r.status}`)
  return { commissionReply: await r.json().catch(() => ({})) }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).end()
  }

  // Verify webhook secret to prevent spoofing
  const secret = req.headers['x-webhook-secret']
  if (secret !== process.env.INBOUND_WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  try {
    const rawBody = await getRawBody(req)
    const parsed = await simpleParser(rawBody)

    // OzStorehouse commission replies (c-<id>-<b|s>-<sig>@ozstorehouse.com) aren't a mailbox:
    // hand them to OzStorehouse, which records them on the commission thread.
    const commissionReply = await forwardCommissionReply(parsed)
    if (commissionReply) return res.status(200).json({ ok: true, ...commissionReply })

    // Match the "to" address to an identity
    const to = parsed.to ? (Array.isArray(parsed.to) ? parsed.to[0] : parsed.to).text : ''
    const toEmail = firstEmail(to)
    if (!toEmail) return res.status(400).json({ error: 'Could not parse To address' })

    const identity = await prisma.identity.findUnique({ where: { email: toEmail } })
    if (!identity) {
      // Unknown alias - store anyway under a catch-all log, or just drop
      console.warn('Inbound email to unknown alias:', toEmail)
      return res.status(200).json({ ok: true, note: 'unknown alias, dropped' })
    }

    const { threadId } = await storeInboundEmail({ req, res, parsed, identity })
    return res.status(200).json({ ok: true, threadId })
  } catch (err) {
    console.error('Inbound parse error:', err)
    return res.status(500).json({ error: 'Failed to process inbound email' })
  }
}
