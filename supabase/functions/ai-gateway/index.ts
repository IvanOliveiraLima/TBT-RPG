// index.ts — TBT-RPG AI Gateway (Deno / Supabase Edge Function)
// Configurar verify_jwt = false em supabase/config.toml (gateway tem auth própria).

import { createClient } from 'jsr:@supabase/supabase-js@2'
import { handleRequest } from './handler.ts'

const supabaseUrl     = Deno.env.get('SUPABASE_URL')!
const serviceRoleKey  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

// Cliente com service_role: bypassa RLS (necessário para as RPCs ai_* restritas a service_role).
const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
})

Deno.serve(async (req: Request) => {
  // CORS pré-flight (clientes MCP podem enviar OPTIONS)
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    })
  }

  // Limite de tamanho do corpo (64 KiB)
  const MAX_BODY = 64 * 1024
  const contentLength = parseInt(req.headers.get('Content-Length') ?? '0', 10)
  if (contentLength > MAX_BODY) {
    return new Response(JSON.stringify({ error: 'Payload too large' }), {
      status: 413,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  try {
    return await handleRequest(req, supabase)
  } catch (err) {
    console.error('[ai-gateway] unhandled error', err)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }
})
