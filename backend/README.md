> Atualiza??o 2026-09-15: `/auth/register` foi desativado (HTTP 410), pois aceitava cadastro sem autentica??o usando service_role. O app agora usa Supabase Auth e a RPC `register_catalog_profile`; consulte o README principal e aplique a migra??o antes de distribuir. Rotas `/admin/*` continuam exigindo `X-Admin-Token`. As descri??es de cadastro abaixo s?o hist?ricas.

# Backend (FastAPI) para Auth/Cadastro

## Administração de usuários e autenticação via suporte

A tela fica em **Ferramentas (dev) > Administração de usuários** no aplicativo em desenvolvimento.
O `ADMIN_TOKEN` é informado uma vez ao entrar no painel, validado por `/admin/session` e
reenviado a cada chamada. O novo painel guarda o token apenas em memória e apaga os dados
ao sair ou receber HTTP 401. A aba de suporte compartilha esse acesso.
Execute o backend somente na interface local: `uv run uvicorn main:app --host 127.0.0.1 --port 8000`.
Configure `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` e `ADMIN_TOKEN` em `.env`, usando o mesmo
projeto do frontend. A chave privilegiada permanece no backend.

- `GET /admin/session`: valida o token sem consultar usuários.
- `GET /admin/users`: lista fichas com busca literal por nome/e-mail (`search`), filtro `status`,
  `page` e `page_size` (1–100; a tela usa 25). Retorna `items`, `total`, `page`, `page_size`.
- `GET /admin/users/{profile_id}`: retorna `profile`, `devices`, `auth`, `auth_error`.
  Os dispositivos pertencem somente ao `user_id` vinculado à ficha selecionada.
- `POST /admin/users/{profile_id}/status`: recebe `status` (`approved` ou `block`) e
  `expected_status`; aplica a alteração somente se a situação ainda corresponde à tela.
- `POST /admin/users/{profile_id}/devices/remove`: recebe `user_id`, `fingerprint` e
  `legacy` (padrão `false`); remove somente o vínculo exato. Para um fingerprint legado
  sem conta vinculada, envie `user_id: null` e `legacy: true`. Não exclui perfis ou contas Auth.

- `POST /admin/support/lookup`: recebe `{ "email": "usuario@empresa.com.br" }`; consulta Auth
  e o status da ficha, sem enviar mensagens ou criar contas.
- `POST /admin/support/otp`: recebe o mesmo `email` e o `user_id` retornado pela consulta;
  gera um OTP administrativo, sem enviar e-mail. A resposta contém `email`, `code`, `generated_at`.

Todas essas rotas exigem `X-Admin-Token` e retornam `Cache-Control: no-store`. A geração recusa contas
bloqueadas, cadastros duplicados e vínculos incompatíveis, e exige uma conta Auth existente.
Não altera status, confirmação de e-mail ou dispositivos. O usuário conclui a autenticação
digitando o código no aplicativo. O limite de geração é uma vez por minuto por conta,
em memória no processo; use um único worker local. Não registre o corpo das respostas
em ferramentas de diagnóstico, pois contém credencial temporária.

Testes com Auth e banco simulados: `.venv/Scripts/python.exe -B -m unittest test_support_auth test_admin_users -v`.
Testes do cliente e da sessão, a partir da raiz: `node --test tests/admin-api.test.mjs tests/registration.test.mjs`.
O README principal descreve o teste de interação da interface com dados simulados.

## Configuração existente

1. Configure as variáveis no `.env` (copiar `.env.example`):
   - `SUPABASE_URL=https://<projeto>.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY=<service-role>` (não expor ao front)
   - `ADMIN_TOKEN=<token-forte>` (exigido no painel e rotas `/admin*`)
   - `ADMIN_CORS_ORIGINS=http://localhost:8000` (opcional, lista separada por vírgula)
2. Instale dependências:
   ```bash
   uv sync --locked
   ```
3. Rode o servidor local:
   ```bash
   uv run uvicorn main:app --reload --host 0.0.0.0 --port 8000
   ```

### Endpoints
- `GET /health` – teste.
- `POST /auth/register` – cria/atualiza usuário no Supabase Auth (via service role) e faz upsert na tabela `profiles` com status `approved`.

### Tabelas/policies esperadas
- Tabela `profiles` com colunas: `id (uuid PK)`, `status text`, `person_type`, `country`, `state`, `city`, `cpf_cnpj`, `full_name`, `phone_area`, `phone_number`, `email`, `device_fingerprint`, `created_at timestamp`.
- Habilitar RLS:
  - Usuário pode ler/escrever apenas sua linha (`id = auth.uid()`).
  - Admin (role) pode ler todas.

Use o `SERVICE_ROLE_KEY` somente no backend. O front usa apenas `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY`. Não exponha o `ADMIN_TOKEN` fora do ambiente administrativo.
