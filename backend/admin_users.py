"""User administration for the local support backend."""

from fastapi import HTTPException

from support_auth import lookup_support_account

LIST_COLUMNS = "id,email,full_name,status,created_at"
DETAIL_COLUMNS = LIST_COLUMNS + ",user_id,person_type,cpf_cnpj,country,state,city,phone_area,phone_number,device_fingerprint"


def list_admin_users(client, search, status, page, page_size):
    query = client.table("profiles").select(LIST_COLUMNS, count="exact")
    if status != "all":
        query = query.eq("status", status)
    if search:
        # Quote PostgREST filter values and escape SQL LIKE wildcards so names
        # containing commas, parentheses, underscores or quotes remain literal.
        literal = search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        value = ('%' + literal + '%').replace("\\", "\\\\").replace('"', '\\"')
        query = query.or_(f'full_name.ilike."{value}",email.ilike."{value}"')
    offset = (page - 1) * page_size
    result = query.order("created_at", desc=True).order("id").range(offset, offset + page_size - 1).execute()
    return {"items": result.data or [], "total": result.count or 0, "page": page, "page_size": page_size}


def _get_profile(client, profile_id):
    rows = client.table("profiles").select(DETAIL_COLUMNS).eq("id", profile_id).limit(1).execute().data or []
    if not rows:
        raise HTTPException(404, "Cadastro não encontrado. Atualize a lista.")
    return rows[0]


def get_admin_user(client, profile_id):
    profile = _get_profile(client, profile_id)
    devices = []
    if profile.get("user_id"):
        devices = client.table("profile_devices").select("fingerprint,created_at").eq(
            "user_id", profile["user_id"]
        ).order("created_at").execute().data or []
    # A failed Auth lookup must not conceal a profile or its registered devices.
    try:
        auth = lookup_support_account(client, profile["email"].strip().lower())
        auth_error = None
    except Exception:
        auth = None
        auth_error = "Não foi possível consultar a autenticação. Tente novamente na aba de suporte."
    return {"profile": profile, "devices": devices, "auth": auth, "auth_error": auth_error}


def update_admin_status(client, profile_id, status, expected_status):
    # Optimistic comparison prevents a stale screen from overwriting a change
    # made by another administrator.
    result = client.table("profiles").update({"status": status}).eq("id", profile_id).eq(
        "status", expected_status
    ).execute()
    if not result.data:
        raise HTTPException(409, "O cadastro foi alterado ou removido. Atualize os dados antes de continuar.")
    return {"ok": True}


def remove_admin_device(client, profile_id, user_id, fingerprint, legacy):
    profile = _get_profile(client, profile_id)
    if profile.get("user_id") != user_id:
        raise HTTPException(409, "O vínculo da conta mudou. Atualize os dados antes de continuar.")
    if legacy:
        if user_id or profile.get("device_fingerprint") != fingerprint:
            raise HTTPException(409, "O dispositivo antigo mudou ou já foi migrado. Atualize os dados.")
        result = client.table("profiles").update({"device_fingerprint": None}).eq("id", profile_id).is_(
            "user_id", "null"
        ).eq("device_fingerprint", fingerprint).execute()
    else:
        if not user_id:
            raise HTTPException(409, "A ficha ainda não está vinculada a uma conta autenticada.")
        if profile.get("device_fingerprint") == fingerprint:
            raise HTTPException(409, "Este vínculo antigo precisa ser migrado antes da remoção. Contate o suporte técnico.")
        result = client.table("profile_devices").delete().eq("user_id", user_id).eq(
            "fingerprint", fingerprint
        ).execute()
    if not result.data:
        raise HTTPException(404, "Dispositivo não encontrado. Atualize os dados.")
    return {"ok": True}
