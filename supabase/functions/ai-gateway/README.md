# ai-gateway — TBT-RPG Edge Function

Gateway de IA para o mestre: expõe o estado da campanha via **MCP Streamable HTTP** e **REST**.

## Autenticação

Token por campanha, gerado na UI (Ajustes da campanha → Integração com IA).

```
Authorization: Bearer tbt_<token>
```

O token é gerado uma única vez e mostrado ao usuário; apenas o hash SHA-256 é armazenado.

## Transportes

### MCP Streamable HTTP (stateless)

```
POST https://<project>.supabase.co/functions/v1/ai-gateway/mcp
Content-Type: application/json
Authorization: Bearer tbt_...
```

Métodos suportados: `initialize`, `ping`, `tools/list`, `tools/call`

### REST

```
GET /functions/v1/ai-gateway/v1/campaign
GET /functions/v1/ai-gateway/v1/maps
GET /functions/v1/ai-gateway/v1/maps/:id
GET /functions/v1/ai-gateway/v1/combat
GET /functions/v1/ai-gateway/v1/characters
```

### Health

```
GET /functions/v1/ai-gateway/health
```

Não requer token. Resposta: `{"ok":true,"service":"ai-gateway"}`

## Ferramentas MCP

| Ferramenta        | Descrição |
|-------------------|-----------|
| `get_campaign`    | Nome, descrição, número de membros e mapas, mapa publicado ativo |
| `list_maps`       | Todos os mapas da campanha (id, nome, publicado, dimensões, grade) |
| `get_map`         | Mapa específico + tokens, áreas, marcadores, contagem de células de névoa reveladas |
| `get_combat`      | Tracker de iniciativa: combatentes, HP, turno ativo, rodada |
| `list_characters` | Personagens vinculados à campanha |

## Deploy

```bash
supabase functions deploy ai-gateway
```

A flag `verify_jwt = false` está configurada em `supabase/config.toml` — o gateway usa autenticação própria por token.

## Teste com curl

```bash
BASE=https://<project>.supabase.co/functions/v1/ai-gateway
TOKEN=tbt_<seu_token>

# Health
curl $BASE/health

# MCP — initialize
curl -X POST $BASE/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"initialize","id":1}'

# MCP — listar ferramentas
curl -X POST $BASE/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":2}'

# MCP — chamar get_campaign
curl -X POST $BASE/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"get_campaign","arguments":{}},"id":3}'

# REST
curl $BASE/v1/campaign -H "Authorization: Bearer $TOKEN"
curl $BASE/v1/maps     -H "Authorization: Bearer $TOKEN"
curl $BASE/v1/combat   -H "Authorization: Bearer $TOKEN"
```

## Configuração de cliente MCP (exemplo genérico)

```json
{
  "mcpServers": {
    "tbt-rpg": {
      "type": "http",
      "url": "https://<project>.supabase.co/functions/v1/ai-gateway/mcp",
      "headers": {
        "Authorization": "Bearer tbt_<seu_token>"
      }
    }
  }
}
```

## Segurança

- Token `tbt_` + 32 bytes base64url; banco armazena apenas SHA-256.
- Mostrado uma única vez; depois só o prefixo identifica (`tbt_XXXXXXXX`).
- Revogação imediata — revalidada a cada chamada.
- Rate limit: 60/min · 1000/dia por token.
- Escopo mínimo (`read`); `campaign_id` e `user_id` vêm **do token**, nunca do corpo da requisição.
- Revalida mestria a cada chamada — rebaixamento tem efeito imediato.
- Audit log sem token e sem payload; retenção 90 dias.

## Notas de aceite completo

Testar isolamento entre campanhas e usuários requer o ambiente publicado:

1. Criar dois tokens, um por campanha, com o mesmo ou diferente usuário.
2. Verificar que o token da campanha A não lê dados da campanha B.
3. Revogar um token e confirmar que requisições falham com 401.
4. Rebaixar um co-mestre e confirmar que o token para de funcionar.
