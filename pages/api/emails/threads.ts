import type { NextApiRequest, NextApiResponse } from 'next'
import { Prisma } from '@prisma/client'
import { prisma } from '../../../lib/prisma'
import { getUser } from '../../../lib/supabase-server'

const PAGE_SIZE = 30

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).end()
  }

  const authUser = await getUser(req, res)
  if (!authUser) return res.status(401).json({ error: 'Not authenticated' })

  const dbUser = await prisma.user.findUnique({ where: { supabaseId: authUser.id } })
  if (!dbUser) return res.status(404).json({ error: 'User not found' })

  const { identityId, cursor, q, status } = req.query

  const where = {
    userId: dbUser.id,
    status: status === 'archived' ? 'archived' : status === 'spam' ? 'spam' : 'open',
    ...(identityId ? { identityId: String(identityId) } : {}),
    ...(q ? {
      OR: [
        { subject: { contains: String(q), mode: 'insensitive' as const } },
        { participants: { has: String(q) } },
      ],
    } : {}),
  }

  const threads = await prisma.thread.findMany({
    where,
    include: {
      identity: { select: { id: true, name: true, email: true, color: true } },
    },
    orderBy: { lastAt: 'desc' },
    take: PAGE_SIZE + 1,
    ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {}),
  })

  const hasMore = threads.length > PAGE_SIZE
  const page = hasMore ? threads.slice(0, PAGE_SIZE) : threads
  const nextCursor = hasMore ? page[page.length - 1].id : null

  // The list row only shows the latest message's sender, direction, a short snippet and
  // a paperclip. This used to be a Prisma `messages: { take: 1 }` include, which loads
  // EVERY message of every listed thread (full HTML bodies) and trims in memory - polled
  // every 30s that was ~59 GB/month of Supabase egress. One short row per thread instead.
  type Preview = { id: string; threadId: string; direction: string; fromAddress: string; createdAt: Date; bodyText: string; attachmentCount: number }
  const ids = page.map(t => t.id)
  const previews = ids.length === 0 ? [] : await prisma.$queryRaw<Preview[]>`
    SELECT DISTINCT ON (m."threadId")
      m.id, m."threadId", m.direction, m."fromAddress", m."createdAt",
      left(m."bodyText", 200) AS "bodyText",
      (SELECT count(*)::int FROM "Attachment" a WHERE a."messageId" = m.id) AS "attachmentCount"
    FROM "Message" m
    WHERE m."threadId" IN (${Prisma.join(ids)})
    ORDER BY m."threadId", m."createdAt" DESC`
  const byThread = new Map(previews.map(p => [p.threadId, p]))

  const out = page.map(t => {
    const p = byThread.get(t.id)
    return {
      ...t,
      messages: p ? [{
        id: p.id, threadId: p.threadId, direction: p.direction, fromAddress: p.fromAddress,
        createdAt: p.createdAt, bodyText: p.bodyText,
        _count: { attachments: p.attachmentCount },
      }] : [],
    }
  })

  return res.json({ threads: out, nextCursor })
}
