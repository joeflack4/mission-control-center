/**
 * Some things take a signed-in person: giving access that stays, changing who may sign in,
 * reading or changing secrets, changing the app's setup, installing software, opening a
 * terminal, and deleting data in bulk. Agent work stays open to keys.
 */

import { NextResponse } from 'next/server'
import type { User } from '@/lib/auth'

/** A 403 for the global API key and agent keys, null for a signed-in person. */
export function denyKeys(user: User): NextResponse | null {
  // A signed-in person has a positive ID; the global API key has 0 and agent keys are negative.
  if (!user.agent_name && !user.agent_id && user.id > 0) return null
  return NextResponse.json({ error: 'Sign in as an admin. API and agent keys cannot do this.' }, { status: 403 })
}
