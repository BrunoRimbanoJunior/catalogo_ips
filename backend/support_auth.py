"""Administrative OTP support. Never persist or log generated credentials."""

import logging
import math
import threading
import time
from datetime import datetime, timezone

from fastapi import HTTPException

logger = logging.getLogger(__name__)
_issued_at: dict[str, float] = {}
_issue_lock = threading.Lock()
COOLDOWN_SECONDS = 60


def _profile(client, email):
    pattern = email.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    rows = client.table("profiles").select("user_id,status").ilike("email", pattern).execute().data or []
    if len(rows) > 1:
        raise HTTPException(409, "Há cadastros duplicados para este e-mail. Revise antes de gerar o código.")
    return rows[0] if rows else None


def _state(email, user, profile):
    # Some Auth SDK versions omit this optional field. Auth still enforces its
    # own bans when the user verifies the code.
    banned_until = getattr(user, "banned_until", None)
    reason = None
    if not user:
        reason = "Não há tentativa de autenticação para este e-mail. Peça ao usuário para solicitar o código no aplicativo primeiro."
    elif banned_until and banned_until > datetime.now(timezone.utc):
        reason = "Conta de autenticação bloqueada."
    elif profile and profile.get("status") not in ("approved", "pending"):
        reason = "Cadastro bloqueado ou sem autorização para este atendimento."
    elif profile and profile.get("user_id") and profile["user_id"] != user.id:
        reason = "Cadastro vinculado a outra conta. Revise o vínculo antes de continuar."
    return {
        "email": email,
        "user_id": user.id if user else None,
        "auth_exists": user is not None,
        "email_confirmed": bool(user and user.email_confirmed_at),
        "confirmation_sent_at": user.confirmation_sent_at if user else None,
        "last_sign_in_at": user.last_sign_in_at if user else None,
        "profile_status": profile.get("status") if profile else None,
        "can_generate": reason is None,
        "reason": reason,
    }


def lookup_support_account(client, email):
    user = None
    for page in range(1, 101):
        users = client.auth.admin.list_users(page=page, per_page=200)
        user = next((item for item in users if (item.email or "").lower() == email), None)
        if user or len(users) < 200:
            break
    else:
        raise HTTPException(503, "Consulta excedeu o limite. Consulte o administrador do serviço.")
    return _state(email, user, _profile(client, email))


def generate_support_code(client, email, user_id):
    # Use the identity selected by the lookup; do not let generate_link create users.
    user = client.auth.admin.get_user_by_id(user_id).user
    if not user or (user.email or "").lower() != email:
        raise HTTPException(409, "Conta alterada. Consulte o e-mail novamente.")
    state = _state(email, user, _profile(client, email))
    if not state["can_generate"]:
        raise HTTPException(403, state["reason"])

    with _issue_lock:
        now = time.monotonic()
        expired = [key for key, value in _issued_at.items() if now - value >= COOLDOWN_SECONDS]
        for key in expired:
            del _issued_at[key]
        remaining = COOLDOWN_SECONDS - (now - _issued_at.get(user.id, -COOLDOWN_SECONDS))
        if remaining > 0:
            raise HTTPException(429, "Aguarde antes de gerar outro código.", headers={"Retry-After": str(math.ceil(remaining))})
        _issued_at[user.id] = now

    # Do not retry an ambiguous upstream failure: a code may already have been issued.
    result = client.auth.admin.generate_link({"type": "magiclink", "email": email})
    if not result.user or result.user.id != user.id or not result.properties.email_otp:
        raise HTTPException(502, "O serviço não retornou um código para a conta consultada.")
    logger.info("Support OTP generated for auth user %s", user.id)
    return {
        "email": email,
        "code": result.properties.email_otp,
        "generated_at": datetime.now(timezone.utc),
    }
