import os
import hmac
from uuid import UUID
from typing import Literal
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, EmailStr, Field, field_validator
from supabase import Client, create_client
from support_auth import generate_support_code, lookup_support_account
from admin_users import get_admin_user, list_admin_users, remove_admin_device, update_admin_status

app = FastAPI(title="Catálogo IPS - API de autenticação")


@app.middleware("http")
async def protect_support_responses(request: Request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/admin/"):
        response.headers["Cache-Control"] = "no-store"
        response.headers["Pragma"] = "no-cache"
    return response

load_dotenv()

allowed_origins = [
    origin.strip()
    for origin in os.getenv("ADMIN_CORS_ORIGINS", "http://localhost:8000").split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_methods=["*"],
    allow_headers=["*"],
)


def get_supabase() -> Client:
    url = os.getenv("SUPABASE_URL")
    key = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        raise HTTPException(status_code=500, detail="Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY")
    return create_client(url, key)


def verify_admin(x_admin_token: str | None = Header(default=None, alias="X-Admin-Token")):
    token = os.getenv("ADMIN_TOKEN")
    if not token:
        raise HTTPException(status_code=500, detail="Configure ADMIN_TOKEN para usar o painel admin.")
    if not x_admin_token or not hmac.compare_digest(x_admin_token.encode(), token.encode()):
        raise HTTPException(status_code=401, detail="Token admin inválido.")


class Registration(BaseModel):
    email: EmailStr
    full_name: str
    person_type: str
    country: str | None = None
    state: str | None = None
    city: str | None = None
    cpf_cnpj: str | None = None
    phone_area: str | None = None
    phone_number: str | None = None
    device_fingerprint: str


class ApproveRequest(BaseModel):
    id: str | None = None
    email: EmailStr | None = None


class BlockRequest(BaseModel):
    id: str | None = None
    email: EmailStr | None = None


class DeleteRequest(BaseModel):
    id: str | None = None
    email: EmailStr | None = None


class SupportLookupRequest(BaseModel):
    email: EmailStr

    @field_validator("email", mode="before")
    @classmethod
    def normalize_email(cls, value):
        return value.strip().lower() if isinstance(value, str) else value


class SupportCodeRequest(SupportLookupRequest):
    user_id: UUID


class UserStatusRequest(BaseModel):
    status: Literal["approved", "block"]
    expected_status: str = Field(min_length=1, max_length=40)


class DeviceRemovalRequest(BaseModel):
    user_id: UUID | None
    fingerprint: str = Field(min_length=1, max_length=200)
    legacy: bool = False


@app.get("/admin/session")
def admin_session(_admin: None = Depends(verify_admin)):
    return {"ok": True}


@app.get("/admin/users")
def admin_users(
    search: str = Query(default="", max_length=254),
    status: Literal["all", "approved", "pending", "block", "cancelled", "canceled"] = "all",
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    _admin: None = Depends(verify_admin),
    supabase: Client = Depends(get_supabase),
):
    try:
        return list_admin_users(supabase, search.strip(), status, page, page_size)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(502, "Não foi possível listar os usuários. Verifique a conexão do backend.") from None


@app.get("/admin/users/{profile_id}")
def admin_user_details(profile_id: UUID, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    try:
        return get_admin_user(supabase, str(profile_id))
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(502, "Não foi possível consultar o cadastro e os dispositivos.") from None


@app.post("/admin/users/{profile_id}/status")
def admin_user_status(profile_id: UUID, payload: UserStatusRequest, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    try:
        return update_admin_status(supabase, str(profile_id), payload.status, payload.expected_status)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(502, "Não foi possível alterar a situação do cadastro. Atualize os dados antes de tentar novamente.") from None


@app.post("/admin/users/{profile_id}/devices/remove")
def admin_user_remove_device(profile_id: UUID, payload: DeviceRemovalRequest, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    try:
        return remove_admin_device(supabase, str(profile_id), str(payload.user_id) if payload.user_id else None, payload.fingerprint, payload.legacy)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(502, "Não foi possível remover o dispositivo. Atualize os dados antes de tentar novamente.") from None


@app.post("/admin/support/lookup")
def support_lookup(payload: SupportLookupRequest, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    try:
        return lookup_support_account(supabase, str(payload.email).lower())
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(502, "Não foi possível consultar a autenticação. Verifique a configuração e a conexão do backend.") from None


@app.post("/admin/support/otp")
def support_code(payload: SupportCodeRequest, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    try:
        return generate_support_code(supabase, str(payload.email).lower(), str(payload.user_id))
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(502, "Não foi possível gerar o código. Aguarde um minuto e consulte o e-mail novamente.") from None


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/auth/register")
def register():
    # Legacy unauthenticated endpoint used service_role and bypassed ownership checks.
    raise HTTPException(
        status_code=410,
        detail="Atualize o aplicativo e confirme seu e-mail para realizar o cadastro.",
    )


@app.get("/admin/profiles")
def list_profiles(
    status: str | None = None,
    search: str | None = None,
    _admin: None = Depends(verify_admin),
    supabase: Client = Depends(get_supabase),
):
    try:
        query = supabase.table("profiles").select("*").order("created_at", desc=False)
        if status and status.lower() != "all":
            query = query.eq("status", status)
        if search:
            like = f"%{search}%"
            query = query.or_(
                f"full_name.ilike.{like},email.ilike.{like},cpf_cnpj.ilike.{like},city.ilike.{like}"
            )
        res = query.execute()
        return {"items": res.data or []}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/admin/approve")
def approve(payload: ApproveRequest, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    if not payload.id and not payload.email:
        raise HTTPException(status_code=400, detail="Informe ID ou e-mail para aprovar.")
    try:
        query = supabase.table("profiles").update({"status": "approved"})
        if payload.id:
            query = query.eq("id", payload.id)
        if payload.email:
            query = query.eq("email", payload.email)
        res = query.execute()
        return {"ok": True, "updated": res.data}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/admin/block")
def block(payload: BlockRequest, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    if not payload.id and not payload.email:
        raise HTTPException(status_code=400, detail="Informe ID ou e-mail para bloquear.")
    try:
        query = supabase.table("profiles").update({"status": "block"})
        if payload.id:
            query = query.eq("id", payload.id)
        if payload.email:
            query = query.eq("email", payload.email)
        res = query.execute()
        return {"ok": True, "updated": res.data}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/admin/delete")
def delete_profile(payload: DeleteRequest, _admin: None = Depends(verify_admin), supabase: Client = Depends(get_supabase)):
    if not payload.id and not payload.email:
        raise HTTPException(status_code=400, detail="Informe ID ou e-mail para excluir.")
    try:
        user_id = payload.id
        if not user_id and payload.email:
            lookup = supabase.table("profiles").select("id").eq("email", payload.email).maybe_single().execute()
            if lookup.data and lookup.data.get("id"):
                user_id = lookup.data["id"]

        query = supabase.table("profiles").delete()
        if payload.id:
            query = query.eq("id", payload.id)
        if payload.email:
            query = query.eq("email", payload.email)
        res = query.execute()

        if user_id:
            try:
                supabase.auth.admin.delete_user(user_id)
            except Exception:
                pass

        return {"ok": True, "deleted": res.data}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/admin", response_class=HTMLResponse)
def admin_ui():
    return """
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8" />
      <title>Admin - Gestão de cadastros</title>
      <style>
        body { font-family: Arial, sans-serif; padding: 16px; background: #f5f6fa; }
        h1 { margin-bottom: 8px; }
        .status { margin: 8px 0; }
        table { width: 100%; border-collapse: collapse; margin-top: 12px; }
        th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
        th { background: #0b4d91; color: #fff; }
        tr:nth-child(even) { background: #f9f9f9; }
        button { padding: 6px 10px; background: #0b4d91; color: #fff; border: none; border-radius: 4px; cursor: pointer; }
        button:hover { background: #093f76; }
        .tag { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 12px; text-transform: capitalize; }
        .pending { background: #fff4e5; color: #8a4b00; }
        .approved { background: #e8fff5; color: #0b6b3a; }
        .block { background: #ffecec; color: #a81b1b; }
        .filters { display: flex; gap: 8px; align-items: center; margin: 8px 0; }
        .auth { display: flex; gap: 8px; align-items: center; margin: 10px 0 14px; }
        .auth input { min-width: 280px; }
        .auth .ghost { background: #5a5a5a; }
        input, select { padding: 6px 8px; border-radius: 6px; border: 1px solid #ccc; }
        .actions { display: flex; gap: 6px; flex-wrap: wrap; }
        .btn-block { background: #c62828; }
        .btn-delete { background: #5a5a5a; }
      </style>
    </head>
    <body>
      <h1>Gestão de cadastros</h1>
      <div class="auth">
        <label>Token admin:
          <input id="admin-token" type="password" autocomplete="current-password" placeholder="Informe o ADMIN_TOKEN" />
        </label>
        <button id="save-token" type="button">Entrar</button>
        <button id="clear-token" type="button" class="ghost">Sair</button>
      </div>
      <div class="filters">
        <label>Status:
          <select id="filter-status">
            <option value="all">Todos</option>
            <option value="pending">Pendentes</option>
            <option value="approved">Aprovados</option>
            <option value="block">Bloqueados</option>
          </select>
        </label>
        <input id="filter-search" placeholder="Buscar (nome, e-mail, CPF/CNPJ, cidade)" />
        <button onclick="load()">Filtrar</button>
      </div>
      <div class="status" id="status">Carregando...</div>
      <table id="tbl">
        <thead>
          <tr>
            <th>Nome</th><th>E-mail</th><th>CPF/CNPJ</th><th>Cidade</th><th>Status</th><th>Ações</th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
      <script>
        const tokenInput = document.getElementById('admin-token');
        const savedToken = sessionStorage.getItem('adminToken') || '';
        tokenInput.value = savedToken;

        function getToken() {
          return tokenInput.value.trim() || sessionStorage.getItem('adminToken') || '';
        }

        function setStatus(message) {
          document.getElementById('status').textContent = message;
        }

        function clearRows() {
          document.querySelector('#tbl tbody').innerHTML = '';
        }

        document.getElementById('save-token').addEventListener('click', () => {
          const token = tokenInput.value.trim();
          if (!token) {
            setStatus('Informe o token admin.');
            clearRows();
            return;
          }
          sessionStorage.setItem('adminToken', token);
          load();
        });

        document.getElementById('clear-token').addEventListener('click', () => {
          sessionStorage.removeItem('adminToken');
          tokenInput.value = '';
          clearRows();
          setStatus('Token removido.');
        });

        tokenInput.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            document.getElementById('save-token').click();
          }
        });

        document.getElementById('filter-search').addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            load();
          }
        });

        async function load() {
          try {
            const token = getToken();
            if (!token) {
              clearRows();
              setStatus('Informe o token admin para carregar os cadastros.');
              return;
            }
            sessionStorage.setItem('adminToken', token);
            const status = document.getElementById('filter-status').value;
            const search = document.getElementById('filter-search').value;
            const params = new URLSearchParams();
            if (status && status !== 'all') params.set('status', status);
            if (search) params.set('search', search);
            const res = await fetch('/admin/profiles?' + params.toString(), { headers: { 'X-Admin-Token': token } });
            const json = await res.json();
            if (res.status === 401) {
              sessionStorage.removeItem('adminToken');
              throw new Error('Token admin inválido.');
            }
            if (!res.ok) throw new Error(json.detail || res.statusText);
            setStatus('Total: ' + (json.items?.length || 0));
            const tbody = document.querySelector('#tbl tbody');
            tbody.innerHTML = '';
            (json.items || []).forEach(p => {
              const tr = document.createElement('tr');
              const fields = [p.full_name, p.email, p.cpf_cnpj, p.city];
              fields.forEach(value => {
                const td = document.createElement('td');
                td.textContent = value || '-';
                tr.appendChild(td);
              });
              const statusTd = document.createElement('td');
              const tag = document.createElement('span');
              tag.className = 'tag ' + (p.status || '');
              tag.textContent = p.status || '';
              statusTd.appendChild(tag);
              tr.appendChild(statusTd);
              const actionsTd = document.createElement('td');
              actionsTd.className = 'actions';
              [
                ['approve', 'Aprovar', ''],
                ['block', 'Bloquear', 'btn-block'],
                ['delete', 'Excluir', 'btn-delete']
              ].forEach(([action, label, className]) => {
                const btn = document.createElement('button');
                btn.dataset.id = p.id;
                btn.dataset.action = action;
                btn.textContent = label;
                if (className) btn.className = className;
                btn.onclick = async () => {
                  const action = btn.getAttribute('data-action');
                  const endpoint = action === 'approve' ? '/admin/approve' : action === 'block' ? '/admin/block' : '/admin/delete';
                  if (action === 'delete' && !confirm('Confirmar exclusão?')) return;
                  const r = await fetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-Admin-Token': token },
                    body: JSON.stringify({ id: p.id })
                  });
                  if (r.ok) { load(); } else { alert('Erro na ação: ' + action); }
                };
                actionsTd.appendChild(btn);
              });
              tr.appendChild(actionsTd);
              tbody.appendChild(tr);
            });
          } catch (e) {
            setStatus('Erro: ' + e.message);
            console.error(e);
          }
        }
        load();
      </script>
    </body>
    </html>
    """
