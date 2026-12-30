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

Métodos suportados: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`

### REST

```
GET    /functions/v1/ai-gateway/v1/campaign
GET    /functions/v1/ai-gateway/v1/maps
GET    /functions/v1/ai-gateway/v1/maps/:id
GET    /functions/v1/ai-gateway/v1/combat
GET    /functions/v1/ai-gateway/v1/characters
GET    /functions/v1/ai-gateway/v1/presets

POST   /functions/v1/ai-gateway/v1/tokens                        → create_token     (escopo write)
POST   /functions/v1/ai-gateway/v1/tokens/:id/move               → move_token       (escopo write)
PATCH  /functions/v1/ai-gateway/v1/tokens/:id                    → update_token     (escopo write)
DELETE /functions/v1/ai-gateway/v1/tokens/:id                    → delete_token     (escopo write)
POST   /functions/v1/ai-gateway/v1/maps                          → create_map   (escopo write)
POST   /functions/v1/ai-gateway/v1/maps/:id/publish              → publish_map      (escopo write)
POST   /functions/v1/ai-gateway/v1/maps/:id/fog                  → set_fog          (escopo write)
POST   /functions/v1/ai-gateway/v1/combat/start                  → start_combat     (escopo write)
POST   /functions/v1/ai-gateway/v1/combat/end                    → end_combat       (escopo write)
POST   /functions/v1/ai-gateway/v1/combat/next-turn              → next_turn        (escopo write)
POST   /functions/v1/ai-gateway/v1/combat/prev-turn              → prev_turn        (escopo write)
POST   /functions/v1/ai-gateway/v1/combat/combatants             → add_combatant    (escopo write)
DELETE /functions/v1/ai-gateway/v1/combat/combatants/:id         → remove_combatant (escopo write)
PATCH  /functions/v1/ai-gateway/v1/combat/combatants/:id/hp      → set_combatant_hp (escopo write)
POST   /functions/v1/ai-gateway/v1/presets/:id/place             → place_preset     (escopo write)
POST   /functions/v1/ai-gateway/v1/characters/:id/place          → place_character  (escopo write)
POST   /functions/v1/ai-gateway/v1/tokens/:id/image              → upload_token_image (escopo write)
POST   /functions/v1/ai-gateway/v1/maps/:id/areas                → create_area    (escopo write)
PATCH  /functions/v1/ai-gateway/v1/areas/:id                     → update_area    (escopo write)
DELETE /functions/v1/ai-gateway/v1/areas/:id                     → delete_area    (escopo write)
DELETE /functions/v1/ai-gateway/v1/maps/:id/areas                → clear_areas    (escopo write)
```

### Health

```
GET /functions/v1/ai-gateway/health
```

Não requer token. Resposta: `{"ok":true,"service":"ai-gateway"}`

## Ferramentas MCP

| Ferramenta          | Escopo  | Descrição |
|---------------------|---------|-----------|
| `get_campaign`      | `read`  | Nome, descrição, número de membros e mapas, mapa publicado ativo |
| `list_maps`         | `read`  | Todos os mapas da campanha (id, nome, publicado, dimensões, grade) |
| `get_map`           | `read`  | Mapa específico + tokens, áreas, marcadores, contagem de células de névoa reveladas |
| `get_combat`        | `read`  | Tracker de iniciativa: combatentes, HP, turno ativo, rodada |
| `list_characters`   | `read`  | Personagens vinculados à campanha |
| `create_token`      | `write` | Coloca um novo token no mapa (`map_id`, `x`, `y`; opcional: `label`, `color`, `size`, `character_id`) |
| `move_token`        | `write` | Move token existente (`token_id`, `x`, `y`) |
| `update_token`      | `write` | Atualiza atributos do token (`token_id`, `patch`: label/color/size/conditions/characterId/hpMax) |
| `delete_token`      | `write` | Remove token do mapa (`token_id`) e apaga a imagem dele do bucket `campaign-maps`; retorna `{deleted, id, imagePath, imageRemoved}` (+ `imageRemovalError` se a remoção falhar — o token já foi deletado, sem rollback) |
| `publish_map`       | `write` | Publica ou esconde um mapa (`map_id`, `published: boolean`) — efeito imediato para todos os viewers |
| `set_fog`           | `write` | Controla fog of war de um mapa (`map_id`; opcional: `enabled: boolean`, `reveal: "all"\|"none"`) |
| `start_combat`      | `write` | Inicia o combate: ordena combatentes por iniciativa (decrescente), round=1, ativa o de maior iniciativa |
| `end_combat`        | `write` | Encerra o combate: limpa combatente ativo e reseta round para 1; mantém a lista de combatentes |
| `next_turn`         | `write` | Avança para o próximo combatente em ordem de iniciativa. No fim da lista, volta ao primeiro e incrementa o round |
| `prev_turn`         | `write` | Volta ao combatente anterior em ordem de iniciativa. No início da lista, vai ao último e decrementa o round (mínimo 1) |
| `add_combatant`     | `write` | Adiciona um combatente ao tracker (`name`, `initiative`; opcional: `hp_current`, `hp_max`, `character_id`, `token_id`) |
| `remove_combatant`  | `write` | Remove um combatente pelo id (`combatant_id`). Se era o ativo, ancora no próximo em ordem |
| `set_combatant_hp`  | `write` | Define o HP de um combatente (`combatant_id`, `current`; opcional: `max`) |
| `list_presets`      | `read`  | Lista os presets de token da campanha (id, label, color, size, hasImage, defaultHp) |
| `place_preset`      | `write` | Coloca um preset no mapa com a arte dele (`map_id`, `preset_id`, `x`, `y`). Cria o token e copia a imagem do preset |
| `place_character`   | `write` | Coloca um personagem vinculado no mapa (`map_id`, `character_id`, `x`, `y`; opcional: `color`, `size`). Token vinculado, label = nome do personagem e retrato copiado para a imagem do token quando existe. Erro se o personagem já tiver token nesse mapa |
| `upload_token_image` | `write` | Sobe uma imagem para um token existente (`token_id`, `image_base64`; `content_type` quando base64 puro). Aceita data URL (`data:image/png;base64,...`) ou base64 puro + `content_type` (`image/png`, `image/jpeg`, `image/webp`); URL externa não é aceita. Limite de **2 MiB** decodificados e magic bytes conferidos contra o tipo declarado. Substitui a imagem atual removendo o objeto antigo quando a extensão muda; retorna `{id, imagePath, previousImagePath, previousImageRemoved}` (+ `previousImageRemovalError` se a remoção do antigo falhar) |
| `create_area` | `write` | Cria uma área no mapa (`map_id`, `shape`: `circle`/`square`/`line`/`cone`, `x`, `y`, `radius`; `x2`/`y2` obrigatórios em line/cone e proibidos em circle/square; `color` hex opcional, default `#E0562D` da UI). Coordenadas dentro dos limites do mapa e `radius` > 0 até a diagonal do mapa. Retorna a área criada |
| `update_area` | `write` | Atualiza uma área (`area_id`, `patch`: x/y/radius/x2/y2/color). Shape não muda (como na UI — apagar e recriar); a geometria final é revalidada inteira. Retorna a área atualizada |
| `delete_area` | `write` | Apaga uma área (`area_id`); retorna `{deleted, id, mapId}` |
| `clear_areas` | `write` | Apaga todas as áreas de um mapa (`map_id`), espelhando o clear da UI; retorna `{mapId, deletedCount}` |
| `create_map` | `write` | Cria um mapa novo a partir de uma imagem (`name`, `image_base64`; `content_type` quando base64 puro; opcionais: `published`, `grid_enabled`, `grid_size`, `grid_offset_x`, `grid_offset_y`, `grid_color`). Aceita data URL ou base64 puro (`image/png`, `image/jpeg`, `image/webp`); URL externa não é aceita. Limite de **5 MiB** decodificados (a UI aceita 10 MB) e magic bytes conferidos; `width`/`height` são lidos do header da imagem. Nasce **oculto** (`published=false`) salvo pedido explícito; defaults de grid são os da tabela (grade desligada, sem tamanho, offsets 0, cor `#5DCAA5`). Limite de 20 mapas por campanha, como na UI. Retorna o mapa criado |

> **Nota sobre auditoria:** cada operação de combate (write) gera **2 linhas de auditoria**:
> uma de leitura (`read/get_combat`) e uma de escrita (`write/<op>`). Isso é intencional e
> correto — não é o bug de auditoria dupla da Fatia 1 (que gerava 2 writes para 1 op).
> O propagação para o mestre e jogadores ocorre via polling de 5s já existente, sem nenhuma
> subscrição nova ao Supabase Realtime.
>
> **Nota sobre `place_preset`:** gera **até ~5 linhas de auditoria**: 1 leitura `get_preset`,
> 1 leitura `get_map` (para auto-numeração), 1 escrita opcional `update_token` (renomeia o token
> anterior quando é o 2º de uma família, ex.: "Goblin" → "Goblin 1"), 1 escrita `create_token`,
> 1 escrita opcional `set_token_image`. Cada token recebe uma cópia própria da imagem do preset
> (`{campaignId}/tokens/{tokenId}.ext`) — apagar o token remove só a imagem dele, sem afetar o preset.
> O token aparece no mapa em ~1s (realtime existente) para o mestre e em ~5s (poll) para os jogadores.
>
> **Nota sobre `place_character`:** gera **até 4 linhas de auditoria**: 1 leitura `get_character`,
> 1 leitura `get_map` (checagem de duplicidade — a paleta da UI desabilita personagem já presente
> no mapa, e a ferramenta espelha isso com erro `TBT_VALIDATION`), 1 escrita `create_token`,
> 1 escrita opcional `set_token_image`. O retrato fica no bucket `character-images`
> (`{ownerUserId}/{characterId}/character.ext`) e a imagem do token em `campaign-maps`
> (`{campaignId}/tokens/{tokenId}.ext`); como a cópia de storage é intra-bucket, o handler faz
> download + upload. Personagem sem retrato entra só com o nome, sem erro. Requer a RPC
> `ai_get_character` (`supabase/sql/ai_agent_place_character.sql`).

> **Nota sobre `upload_token_image`:** gera **2 linhas de auditoria** de escrita:
> `upload_token_image` (pré-checagem `ai_get_token_for_image`, que exige escopo write e
> valida a campanha **antes** de qualquer escrita no Storage) e `set_token_image`.
> O limite de 2 MiB é bem menor que os 10 MB da UI de propósito: imagem de token é
> exibida numa célula da grade, o bucket é gratuito e o payload base64 (~2,7 MB de
> texto) precisa caber numa chamada MCP. A imagem vai para o mesmo path da UI
> (`{campaignId}/tokens/{tokenId}.ext`); trocar a extensão remove o objeto antigo e
> falha no `ai_set_token_image` após o upload remove o objeto novo — sem órfãos.
> Requer as RPCs de `supabase/sql/ai_agent_upload_token_image.sql`.
>
> **Nota sobre áreas:** `create_area`/`update_area`/`delete_area`/`clear_areas`
> espelham `src/services/campaign-map-areas.ts` (inclusive o `clearMapAreas`).
> Validação em duas camadas: o handler rejeita shape inválido, números não
> finitos, `radius <= 0`, `x2`/`y2` fora da regra do shape (obrigatórios em
> line/cone, proibidos em circle/square — erro explícito em vez de descartar
> em silêncio) e cor não-hex; as RPCs repetem tudo e somam os limites do mapa
> (coordenadas em `[0,width]×[0,height]`, como os tokens; `radius` no máximo a
> diagonal do mapa). `update_area` é patch parcial sem shape e revalida a
> geometria final; limpar a ponta (`x2: null`) de line/cone é rejeitado.
> Uma linha de auditoria por operação. Requer as RPCs de
> `supabase/sql/ai_agent_map_areas.sql`.
>
> **Nota sobre `create_map`:** gera **2 linhas de auditoria**: 1 leitura
> `get_campaign` (resolve o `campaignId` do path — a campanha sempre vem do
> token, nunca do corpo) e 1 escrita `create_map` (`ai_create_map`, que exige
> escopo write, confere a quota de 20 mapas e valida nome/dimensões/grid).
> A imagem vai para o mesmo path da UI (`{campaignId}/{mapId}.ext`) e é
> subida **antes** da RPC: falha de upload não cria nada, e falha da RPC
> (quota, token só-leitura, validação) remove o objeto — sem órfãos, como o
> rollback do `uploadCampaignMap`. O limite de 5 MiB é menor que os 10 MB da
> UI porque o bucket é gratuito e o payload base64 (~6,7 MB de texto) precisa
> caber numa chamada MCP. Requer a RPC de
> `supabase/sql/ai_agent_create_map.sql`.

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

# REST — leitura
curl $BASE/v1/campaign -H "Authorization: Bearer $TOKEN"
curl $BASE/v1/maps     -H "Authorization: Bearer $TOKEN"
curl $BASE/v1/combat   -H "Authorization: Bearer $TOKEN"

# REST — escrita (token com escopo write)
curl -X POST $BASE/v1/tokens \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"map_id":"<uuid>","x":100,"y":200,"label":"Goblin 1","color":"#c0392b","size":1}'

curl -X POST $BASE/v1/tokens/<token_id>/move \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"x":150,"y":250}'

curl -X PATCH $BASE/v1/tokens/<token_id> \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"label":"Goblin 1","color":"#8e44ad","conditions":["poisoned"]}'

curl -X DELETE $BASE/v1/tokens/<token_id> \
  -H "Authorization: Bearer $TOKEN"

# REST — publicar/esconder mapa (token com escopo write)
curl -X POST $BASE/v1/maps/<map_id>/publish \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"published":true}'

# REST — controlar fog of war (token com escopo write)
# Habilitar fog e cobrir todas as células:
curl -X POST $BASE/v1/maps/<map_id>/fog \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true,"reveal":"none"}'

# Revelar todas as células (mantém enabled atual):
curl -X POST $BASE/v1/maps/<map_id>/fog \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reveal":"all"}'

# REST — combate (token com escopo write)
curl -X POST $BASE/v1/combat/start \
  -H "Authorization: Bearer $TOKEN"

curl -X POST $BASE/v1/combat/end \
  -H "Authorization: Bearer $TOKEN"

curl -X POST $BASE/v1/combat/next-turn \
  -H "Authorization: Bearer $TOKEN"

curl -X POST $BASE/v1/combat/prev-turn \
  -H "Authorization: Bearer $TOKEN"

# Adicionar combatente (nome + iniciativa obrigatórios; HP opcional)
curl -X POST $BASE/v1/combat/combatants \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Goblin","initiative":14,"hp_current":7,"hp_max":7}'

# Remover combatente
curl -X DELETE $BASE/v1/combat/combatants/<combatant_id> \
  -H "Authorization: Bearer $TOKEN"

# Atualizar HP de um combatente
curl -X PATCH $BASE/v1/combat/combatants/<combatant_id>/hp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"current":4}'

# REST — presets (Fatia 4)
# Listar presets da campanha
curl $BASE/v1/presets -H "Authorization: Bearer $TOKEN"

# Colocar preset no mapa com arte (token com escopo write)
curl -X POST $BASE/v1/presets/<preset_id>/place \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"map_id":"<uuid>","x":300,"y":250}'

# Subir imagem para um token existente (data URL ou base64 puro + content_type)
curl -X POST $BASE/v1/tokens/<token_id>/image \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"image_base64":"data:image/png;base64,iVBORw0KGgo..."}'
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
- Dois escopos: `read` (padrão) e `read+write` — selecionados na criação do token.
- Ferramentas `write` retornam **403 `TBT_FORBIDDEN_SCOPE`** quando chamadas com token `read`-only.
- Token da campanha A que tenta operar em recurso da campanha B recebe **403 `TBT_FORBIDDEN`**.
- `campaign_id` e `user_id` vêm **do token**, nunca do corpo da requisição.
- Revalida mestria a cada chamada — rebaixamento tem efeito imediato.
- Audit log sem token e sem payload; retenção 90 dias.

## Notas de aceite completo

Testar isolamento entre campanhas e usuários requer o ambiente publicado:

1. Criar dois tokens, um por campanha, com o mesmo ou diferente usuário.
2. Verificar que o token da campanha A não lê dados da campanha B.
3. Revogar um token e confirmar que requisições falham com 401.
4. Rebaixar um co-mestre e confirmar que o token para de funcionar.
