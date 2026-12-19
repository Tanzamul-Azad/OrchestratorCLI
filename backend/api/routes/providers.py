"""
Provider management API routes.
Handles provider listing, configuration, and credential management.
"""

from typing import List, Optional, Dict, Any
from fastapi import APIRouter, Depends, HTTPException, Query, status
from datetime import datetime
from urllib.parse import urlparse
import asyncio
import ipaddress
import socket
import aiosqlite
import json
from pydantic import BaseModel, Field


from backend.utils import utc_now

from backend.database.models import (
    Provider, ProviderUpdate, ProviderListResponse,
    ProviderCredential, ProviderType
)
from backend.api.dependencies import (
    get_db, get_current_user_id, verify_provider_exists
)

router = APIRouter(prefix="/providers", tags=["providers"])


class CredentialSubmit(BaseModel):
    """Body for POST /providers/{id}/credentials (user/provider ids come from auth + path)."""

    credential_name: str = "default"
    api_key: str = Field(..., min_length=1)
    api_secret: Optional[str] = None
    additional_config: Optional[Dict[str, Any]] = None
    is_active: bool = True
    quota_limit: Optional[int] = None


from backend.utils.credentials import decrypt_credential, encrypt_credential, get_encryption_key, is_masked_credential


_BLOCKED_METADATA_HOSTS = frozenset({
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
})


def _is_forbidden_ip(ip_obj: ipaddress._BaseAddress) -> bool:
    return (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


def _validate_provider_base_url(base_url: str, provider_name: str) -> str:
    """Validate provider base_url against SSRF / private / metadata targets."""
    cleaned = base_url.strip()
    if not cleaned:
        return ""
    try:
        parsed = urlparse(cleaned)
        port = parsed.port
    except ValueError as exc:
        raise HTTPException(400, "Enter a valid provider URL and port.") from exc
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="base_url must include a valid hostname",
        )
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="base_url cannot contain credentials, query parameters or fragments",
        )

    is_ollama_local = (
        provider_name.lower() == "ollama"
        and scheme in ("http", "https")
        and host in ("localhost", "127.0.0.1", "::1")
    )
    if is_ollama_local:
        return cleaned

    if scheme != "https":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="base_url must use https:// (http://localhost is only permitted for ollama)",
        )

    if host in _BLOCKED_METADATA_HOSTS or host in ("localhost", "0.0.0.0") or host.endswith((".local", ".internal")):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="base_url host is not allowed",
        )

    # Reject literal private / loopback / link-local / metadata IP addresses.
    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None
    if ip_obj is not None:
        if _is_forbidden_ip(ip_obj):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="base_url must not target private, loopback, or link-local IP addresses",
            )
        return cleaned

    # Best-effort DNS check to catch hostnames resolving to private/metadata IPs.
    try:
        infos = socket.getaddrinfo(host, port or 443, type=socket.SOCK_STREAM)
    except OSError:
        infos = []
    for info in infos:
        addr = info[4][0]
        try:
            resolved_ip = ipaddress.ip_address(addr.split("%", 1)[0])
        except ValueError:
            continue
        if _is_forbidden_ip(resolved_ip):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="base_url resolves to a forbidden private or link-local address",
            )
    return cleaned


@router.get("", response_model=ProviderListResponse)
async def list_providers(
    provider_type: Optional[ProviderType] = None,
    enabled_only: bool = False,
    db: aiosqlite.Connection = Depends(get_db),
    _user_id: int = Depends(get_current_user_id),
) -> ProviderListResponse:
    """
    List all providers with optional filtering.

    Query `enabled_only=true` to restrict to agents the user activated during onboarding.
    """
    where_clauses = []
    params = []
    
    if provider_type:
        where_clauses.append("provider_type = ?")
        params.append(provider_type.value)
    
    if enabled_only:
        where_clauses.append("is_enabled = 1")
    
    where_clause = " AND ".join(where_clauses) if where_clauses else "1=1"
    
    query = f"SELECT * FROM providers WHERE {where_clause} ORDER BY display_name"
    cursor = await db.execute(query, params)
    rows = await cursor.fetchall()
    
    providers = []
    for row in rows:
        providers.append(Provider(
            id=row["id"],
            name=row["name"],
            display_name=row["display_name"],
            provider_type=ProviderType(row["provider_type"]),
            base_url=row["base_url"],
            is_enabled=bool(row["is_enabled"]),
            supports_streaming=bool(row["supports_streaming"]),
            supports_function_calling=bool(row["supports_function_calling"]),
            max_tokens=row["max_tokens"],
            default_model=row["default_model"],
            config_schema=json.loads(row["config_schema"]) if row["config_schema"] else None,
            created_at=datetime.fromisoformat(row["created_at"]),
            updated_at=datetime.fromisoformat(row["updated_at"])
        ))
    
    return ProviderListResponse(
        providers=providers,
        total=len(providers)
    )


@router.get("/{provider_id}", response_model=Provider)
async def get_provider(
    provider_id: int = Depends(verify_provider_exists),
    db: aiosqlite.Connection = Depends(get_db),
    _user_id: int = Depends(get_current_user_id),
) -> Provider:
    """
    Get provider details by ID.
    
    Args:
        provider_id: Provider ID
        db: Database connection
        
    Returns:
        Provider details
    """
    cursor = await db.execute(
        "SELECT * FROM providers WHERE id = ?",
        (provider_id,)
    )
    row = await cursor.fetchone()
    
    return Provider(
        id=row["id"],
        name=row["name"],
        display_name=row["display_name"],
        provider_type=ProviderType(row["provider_type"]),
        base_url=row["base_url"],
        is_enabled=bool(row["is_enabled"]),
        supports_streaming=bool(row["supports_streaming"]),
        supports_function_calling=bool(row["supports_function_calling"]),
        max_tokens=row["max_tokens"],
        default_model=row["default_model"],
        config_schema=json.loads(row["config_schema"]) if row["config_schema"] else None,
        created_at=datetime.fromisoformat(row["created_at"]),
        updated_at=datetime.fromisoformat(row["updated_at"])
    )


@router.put("/{provider_id}", response_model=Provider)
async def update_provider(
    provider_update: ProviderUpdate,
    provider_id: int = Depends(verify_provider_exists),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> Provider:
    """
    Update provider configuration.
    
    Args:
        provider_id: Provider ID
        provider_update: Provider update data
        db: Database connection
        
    Returns:
        Updated provider
    """
    # Build update query dynamically
    update_fields = []
    params = []
    
    if provider_update.display_name is not None:
        update_fields.append("display_name = ?")
        params.append(provider_update.display_name)
    
    if provider_update.base_url is not None:
        cur = await db.execute("SELECT name FROM providers WHERE id = ?", (provider_id,))
        prow = await cur.fetchone()
        pname = str(prow["name"]) if prow else ""
        validated_url = await asyncio.to_thread(_validate_provider_base_url, provider_update.base_url, pname)
        update_fields.append("base_url = ?")
        params.append(validated_url)
    
    if provider_update.is_enabled is not None:
        update_fields.append("is_enabled = ?")
        params.append(int(provider_update.is_enabled))
    
    if provider_update.supports_streaming is not None:
        update_fields.append("supports_streaming = ?")
        params.append(int(provider_update.supports_streaming))
    
    if provider_update.supports_function_calling is not None:
        update_fields.append("supports_function_calling = ?")
        params.append(int(provider_update.supports_function_calling))
    
    if provider_update.max_tokens is not None:
        update_fields.append("max_tokens = ?")
        params.append(provider_update.max_tokens)
    
    if provider_update.default_model is not None:
        update_fields.append("default_model = ?")
        params.append(provider_update.default_model)
    
    if provider_update.config_schema is not None:
        update_fields.append("config_schema = ?")
        params.append(json.dumps(provider_update.config_schema))
    
    if not update_fields:
        # No fields to update, just return current provider
        return await get_provider(provider_id, db, user_id)
    
    # Add updated_at
    update_fields.append("updated_at = ?")
    params.append(utc_now().isoformat())
    
    # Add provider_id for WHERE clause
    params.append(provider_id)
    
    await db.execute(
        f"UPDATE providers SET {', '.join(update_fields)} WHERE id = ?",
        params
    )
    await db.commit()
    
    # Return updated provider
    return await get_provider(provider_id, db, user_id)


@router.post("/{provider_id}/credentials", response_model=ProviderCredential, status_code=status.HTTP_201_CREATED)
async def store_credentials(
    credential_data: CredentialSubmit,
    provider_id: int = Depends(verify_provider_exists),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
) -> ProviderCredential:
    """
    Store provider credentials for the current user.
    Credentials are encrypted before storage.
    
    Args:
        provider_id: Provider ID
        credential_data: Credential data
        db: Database connection
        user_id: Current user ID
        
    Returns:
        Created credential (with encrypted values)
    """
    now = utc_now()
    
    # Check if credentials already exist for this (user_id, provider_id, credential_name)
    cursor = await db.execute(
        """
        SELECT id, api_key, api_secret
        FROM provider_credentials
        WHERE user_id = ? AND provider_id = ? AND credential_name = ?
        ORDER BY id DESC
        LIMIT 1
        """,
        (user_id, provider_id, credential_data.credential_name)
    )
    existing = await cursor.fetchone()

    if is_masked_credential(credential_data.api_key):
        if not existing:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cannot save masked credential placeholder for new credential; provide a real API key",
            )
        encrypted_api_key = existing["api_key"]
    else:
        encrypted_api_key = encrypt_credential(credential_data.api_key)

    if credential_data.api_secret and is_masked_credential(credential_data.api_secret):
        if existing:
            encrypted_api_secret = existing["api_secret"]
        else:
            encrypted_api_secret = None
    elif credential_data.api_secret:
        encrypted_api_secret = encrypt_credential(credential_data.api_secret)
    else:
        encrypted_api_secret = None
    
    if existing:
        # Update existing credentials
        await db.execute(
            """
            UPDATE provider_credentials
            SET credential_name = ?, api_key = ?, api_secret = ?,
                additional_config = ?, is_active = ?, quota_limit = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (
                credential_data.credential_name,
                encrypted_api_key,
                encrypted_api_secret,
                json.dumps(credential_data.additional_config) if credential_data.additional_config else None,
                int(credential_data.is_active),
                credential_data.quota_limit,
                now.isoformat(),
                existing["id"]
            )
        )
        credential_id = existing["id"]
    else:
        # Insert new credentials
        cursor = await db.execute(
            """
            INSERT INTO provider_credentials (
                user_id, provider_id, credential_name, api_key, api_secret,
                additional_config, is_active, quota_limit, quota_used,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                user_id,
                provider_id,
                credential_data.credential_name,
                encrypted_api_key,
                encrypted_api_secret,
                json.dumps(credential_data.additional_config) if credential_data.additional_config else None,
                int(credential_data.is_active),
                credential_data.quota_limit,
                0,
                now.isoformat(),
                now.isoformat()
            )
        )
        credential_id = cursor.lastrowid
        if credential_id is None:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="Failed to create credential"
            )
    
    await db.commit()
    
    # Fetch and return the created/updated credential
    cursor = await db.execute(
        "SELECT * FROM provider_credentials WHERE id = ?",
        (credential_id,)
    )
    row = await cursor.fetchone()
    
    # Return with masked credentials
    return ProviderCredential(
        id=row["id"],
        user_id=row["user_id"],
        provider_id=row["provider_id"],
        credential_name=row["credential_name"],
        api_key="***" + credential_data.api_key[-4:] if len(credential_data.api_key) > 4 else "***",
        api_secret="***" if row["api_secret"] else None,
        additional_config=json.loads(row["additional_config"]) if row["additional_config"] else None,
        is_active=bool(row["is_active"]),
        quota_limit=row["quota_limit"],
        quota_used=row["quota_used"],
        quota_reset_at=datetime.fromisoformat(row["quota_reset_at"]) if row["quota_reset_at"] else None,
        has_credentials=True,
        created_at=datetime.fromisoformat(row["created_at"]),
        updated_at=datetime.fromisoformat(row["updated_at"])
    )


@router.get("/{provider_id}/credentials", response_model=ProviderCredential)
async def get_credentials(
    provider_id: int = Depends(verify_provider_exists),
    credential_name: Optional[str] = Query(default=None),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
) -> ProviderCredential:
    """
    Get provider credentials for the current user.
    Returns masked credentials for security.
    
    Args:
        provider_id: Provider ID
        credential_name: Optional credential name filter
        db: Database connection
        user_id: Current user ID
        
    Returns:
        Provider credentials (masked)
        
    Raises:
        HTTPException: If credentials not found
    """
    if credential_name is not None:
        cursor = await db.execute(
            """
            SELECT * FROM provider_credentials
            WHERE user_id = ? AND provider_id = ? AND credential_name = ?
            ORDER BY id DESC
            LIMIT 1
            """,
            (user_id, provider_id, credential_name),
        )
    else:
        cursor = await db.execute(
            """
            SELECT * FROM provider_credentials
            WHERE user_id = ? AND provider_id = ?
            ORDER BY (credential_name = 'default') DESC, id DESC
            LIMIT 1
            """,
            (user_id, provider_id),
        )
    row = await cursor.fetchone()
    
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Credentials for provider {provider_id} not found"
        )
    
    # Return with masked credentials
    return ProviderCredential(
        id=row["id"],
        user_id=row["user_id"],
        provider_id=row["provider_id"],
        credential_name=row["credential_name"],
        api_key="***",  # Masked
        api_secret="***" if row["api_secret"] else None,
        additional_config=json.loads(row["additional_config"]) if row["additional_config"] else None,
        is_active=bool(row["is_active"]),
        quota_limit=row["quota_limit"],
        quota_used=row["quota_used"],
        quota_reset_at=datetime.fromisoformat(row["quota_reset_at"]) if row["quota_reset_at"] else None,
        has_credentials=bool(row["api_key"]),
        created_at=datetime.fromisoformat(row["created_at"]),
        updated_at=datetime.fromisoformat(row["updated_at"])
    )


@router.delete("/{provider_id}/credentials", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_credentials(
    provider_id: int = Depends(verify_provider_exists),
    credential_name: Optional[str] = Query(default=None),
    db: aiosqlite.Connection = Depends(get_db),
    user_id: int = Depends(get_current_user_id)
):
    """
    Revoke (delete) provider credentials for the current user.
    
    Args:
        provider_id: Provider ID
        credential_name: Optional credential name to target
        db: Database connection
        user_id: Current user ID
        
    Raises:
        HTTPException: If credentials not found
    """
    if credential_name is not None:
        cursor = await db.execute(
            "DELETE FROM provider_credentials WHERE user_id = ? AND provider_id = ? AND credential_name = ?",
            (user_id, provider_id, credential_name),
        )
    else:
        cursor = await db.execute(
            "DELETE FROM provider_credentials WHERE user_id = ? AND provider_id = ?",
            (user_id, provider_id),
        )
    await db.commit()
    
    if cursor.rowcount == 0:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Credentials for provider {provider_id} not found"
        )

