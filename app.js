from __future__ import annotations

from contextlib import asynccontextmanager
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = Path(os.getenv("VTT_DB_PATH", str(BASE_DIR / "vtt.db")))
SESSION_TTL_DAYS = int(os.getenv("VTT_SESSION_TTL_DAYS", "14"))

DEFAULT_ORIGINS = [
    "http://localhost:5500",
    "http://127.0.0.1:5500",
    "http://192.168.1.103:5500",
    "http://192.168.1.103:8080",
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]

env_origins = [
    o.strip()
    for o in os.getenv("VTT_CORS_ORIGINS", "").split(",")
    if o.strip()
]
allow_origin_regex = os.getenv(
    "VTT_CORS_ORIGIN_REGEX",
    r"^https://[a-zA-Z0-9-]+\.github\.io$|^http://(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$",
)


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(title="Mesa VTT Local Backend", version="1.0.1", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(dict.fromkeys(DEFAULT_ORIGINS + env_origins)),
    allow_origin_regex=allow_origin_regex if allow_origin_regex else None,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.exception_handler(HTTPException)
async def http_exception_handler(request: Request, exc: HTTPException):
    return JSONResponse(
        status_code=exc.status_code,
        content={"error": exc.detail, "code": exc.status_code},
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    return JSONResponse(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        content={"error": "Erro interno no servidor Python.", "detail": str(exc)},
    )


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_now() -> str:
    return utc_now().isoformat()


def get_conn() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    return conn


def hash_password(password: str, salt_hex: str | None = None) -> tuple[str, str]:
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 210_000)
    return dk.hex(), salt.hex()


def verify_password(password: str, password_hash: str, salt_hex: str) -> bool:
    computed, _ = hash_password(password, salt_hex)
    return hmac.compare_digest(computed, password_hash)


def init_db() -> None:
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL CHECK (role IN ('gm', 'player')),
                password_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS campaigns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                map_url TEXT NOT NULL DEFAULT '',
                grid_size INTEGER NOT NULL DEFAULT 56,
                fog_enabled INTEGER NOT NULL DEFAULT 0,
                fog_cells_json TEXT NOT NULL DEFAULT '[]',
                notice TEXT NOT NULL DEFAULT '',
                session_diary TEXT NOT NULL DEFAULT '',
                lore TEXT NOT NULL DEFAULT '',
                gm_secret_notes TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                x REAL NOT NULL DEFAULT 120,
                y REAL NOT NULL DEFAULT 120,
                color TEXT NOT NULL DEFAULT '#38bdf8',
                size INTEGER NOT NULL DEFAULT 42,
                owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                is_visible_to_players INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sheets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
                user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                character_name TEXT NOT NULL,
                is_npc INTEGER NOT NULL DEFAULT 0,
                class_role TEXT NOT NULL DEFAULT '',
                level INTEGER NOT NULL DEFAULT 1,
                hp_current INTEGER NOT NULL DEFAULT 20,
                hp_max INTEGER NOT NULL DEFAULT 20,
                mp_current INTEGER NOT NULL DEFAULT 10,
                mp_max INTEGER NOT NULL DEFAULT 10,
                stats_json TEXT NOT NULL DEFAULT '{"FOR":10,"DES":10,"CON":10,"INT":10,"SAB":10,"CAR":10}',
                inventory_json TEXT NOT NULL DEFAULT '[]',
                notes TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
                user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
                author_name TEXT NOT NULL,
                author_role TEXT NOT NULL,
                kind TEXT NOT NULL DEFAULT 'chat',
                content TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """
        )

        count = conn.execute("SELECT COUNT(*) AS c FROM users").fetchone()["c"]
        if count == 0:
            now = iso_now()
            gm_hash, gm_salt = hash_password("mestre123")
            p_hash, p_salt = hash_password("jogador123")
            conn.execute(
                "INSERT INTO users (username, display_name, role, password_hash, salt, created_at) VALUES (?, ?, 'gm', ?, ?, ?)",
                ("mestre", "Mestre Supremo", gm_hash, gm_salt, now),
            )
            conn.execute(
                "INSERT INTO users (username, display_name, role, password_hash, salt, created_at) VALUES (?, ?, 'player', ?, ?, ?)",
                ("jogador1", "Lyra (Jogador)", p_hash, p_salt, now),
            )
            gm_id = conn.execute("SELECT id FROM users WHERE username = 'mestre'").fetchone()["id"]
            p_id = conn.execute("SELECT id FROM users WHERE username = 'jogador1'").fetchone()["id"]

            cur = conn.execute(
                """
                INSERT INTO campaigns (
                    name, owner_id, map_url, grid_size, fog_enabled, fog_cells_json,
                    notice, session_diary, lore, gm_secret_notes, created_at, updated_at
                ) VALUES (?, ?, '', 56, 0, '[]', 'Bem-vindos à taverna!',
                    'Sessão 01: O grupo aceitou o contrato nas ruínas.',
                    'As Terras Cinzentas guardam relíquias antigas.',
                    'O taverneiro trabalha para o Sindicato das Sombras.', ?, ?)
                """,
                ("Crônicas de Valoria", gm_id, now, now),
            )
            camp_id = cur.lastrowid

            conn.execute(
                """
                INSERT INTO tokens (campaign_id, name, x, y, color, size, owner_user_id, is_visible_to_players, updated_at)
                VALUES (?, 'Lyra', 168, 168, '#22c55e', 44, ?, 1, ?)
                """,
                (camp_id, p_id, now),
            )
            conn.execute(
                """
                INSERT INTO tokens (campaign_id, name, x, y, color, size, owner_user_id, is_visible_to_players, updated_at)
                VALUES (?, 'Goblin Sentinela', 392, 224, '#ef4444', 44, NULL, 0, ?)
                """,
                (camp_id, now),
            )
            conn.execute(
                """
                INSERT INTO sheets (
                    campaign_id, user_id, character_name, is_npc, class_role, level,
                    hp_current, hp_max, mp_current, mp_max, stats_json, inventory_json, notes, updated_at
                ) VALUES (?, ?, 'Lyra Vento-Lâmina', 0, 'Patrulheira', 3, 28, 28, 12, 12,
                    '{"FOR":12,"DES":17,"CON":14,"INT":11,"SAB":15,"CAR":10}',
                    '["Arco longo","20 flechas","Poção de cura"]', 'Olhos atentos na floresta.', ?)
                """,
                (camp_id, p_id, now),
            )
            conn.execute(
                """
                INSERT INTO sheets (
                    campaign_id, user_id, character_name, is_npc, class_role, level,
                    hp_current, hp_max, mp_current, mp_max, stats_json, inventory_json, notes, updated_at
                ) VALUES (?, NULL, 'Vaelen (NPC)', 1, 'Informante', 5, 35, 35, 0, 0,
                    '{"FOR":10,"DES":14,"CON":12,"INT":16,"SAB":13,"CAR":15}',
                    '["Adaga oculta","Chave de bronze"]', 'Só fala mediante ouro.', ?)
                """,
                (camp_id, now),
            )
            conn.execute(
                """
                INSERT INTO chat_messages (campaign_id, user_id, author_name, author_role, kind, content, created_at)
                VALUES (?, ?, 'Mestre Supremo', 'gm', 'system', 'Campanha inicial criada.', ?)
                """,
                (camp_id, gm_id, now),
            )


def issue_session(conn: sqlite3.Connection, user_id: int) -> str:
    raw_token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
    now = utc_now()
    expires = (now + timedelta(days=SESSION_TTL_DAYS)).isoformat()
    conn.execute(
        "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (token_hash, user_id, expires, now.isoformat()),
    )
    return raw_token


def get_current_user(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Token de autenticação ausente.")
    raw_token = authorization.split(" ", 1)[1].strip()
    token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()

    with get_conn() as conn:
        row = conn.execute(
            """
            SELECT s.expires_at, u.id, u.username, u.display_name, u.role
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            """,
            (token_hash,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=401, detail="Sessão inválida ou expirada.")
        if datetime.fromisoformat(row["expires_at"]) < utc_now():
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
            raise HTTPException(status_code=401, detail="Sessão expirada.")
        return {
            "id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "role": row["role"],
        }


# ---------- Schemas ----------
class RegisterRequest(BaseModel):
    username: str = Field(min_length=3, max_length=32)
    display_name: str = Field(min_length=2, max_length=60)
    password: str = Field(min_length=6, max_length=128)
    role: Literal["gm", "player"] = "player"


class LoginRequest(BaseModel):
    username: str
    password: str


class CampaignCreateRequest(BaseModel):
    name: str = Field(min_length=2, max_length=100)


class CampaignUpdateRequest(BaseModel):
    name: str | None = None
    map_url: str | None = None
    grid_size: int | None = Field(default=None, ge=24, le=140)
    fog_enabled: bool | None = None
    fog_cells: list[str] | None = None
    notice: str | None = None
    session_diary: str | None = None
    lore: str | None = None
    gm_secret_notes: str | None = None


class TokenCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=50)
    x: float = 168
    y: float = 168
    color: str = "#38bdf8"
    size: int = Field(default=44, ge=20, le=140)
    owner_user_id: int | None = None
    is_visible_to_players: bool = True


class TokenUpdateRequest(BaseModel):
    name: str | None = None
    x: float | None = None
    y: float | None = None
    color: str | None = None
    size: int | None = Field(default=None, ge=20, le=140)
    owner_user_id: int | None = None
    is_visible_to_players: bool | None = None


class SheetCreateRequest(BaseModel):
    character_name: str = Field(min_length=1, max_length=80)
    user_id: int | None = None
    is_npc: bool = False
    class_role: str = ""
    level: int = Field(default=1, ge=1, le=30)
    hp_current: int = 20
    hp_max: int = 20
    mp_current: int = 10
    mp_max: int = 10
    stats: dict[str, int] = Field(
        default_factory=lambda: {"FOR": 10, "DES": 10, "CON": 10, "INT": 10, "SAB": 10, "CAR": 10}
    )
    inventory: list[str] = Field(default_factory=list)
    notes: str = ""


class SheetUpdateRequest(BaseModel):
    character_name: str | None = None
    user_id: int | None = None
    is_npc: bool | None = None
    class_role: str | None = None
    level: int | None = Field(default=None, ge=1, le=30)
    hp_current: int | None = None
    hp_max: int | None = None
    mp_current: int | None = None
    mp_max: int | None = None
    stats: dict[str, int] | None = None
    inventory: list[str] | None = None
    notes: str | None = None


class RollRequest(BaseModel):
    sides: int
    count: int = Field(default=1, ge=1, le=20)
    modifier: int = Field(default=0, ge=-50, le=50)
    label: str = ""


class ChatRequest(BaseModel):
    content: str = Field(min_length=1, max_length=1000)
    kind: Literal["chat", "notice"] = "chat"


# ---------- Rotas ----------
@app.get("/health")
def health():
    return {"status": "ok", "timestamp": iso_now()}


@app.post("/auth/register", status_code=201)
def register(payload: RegisterRequest):
    username = payload.username.strip().lower()
    with get_conn() as conn:
        exists = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
        if exists:
            raise HTTPException(status_code=409, detail="Nome de usuário já existe.")
        pw_hash, salt = hash_password(payload.password)
        now = iso_now()
        cur = conn.execute(
            "INSERT INTO users (username, display_name, role, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (username, payload.display_name.strip(), payload.role, pw_hash, salt, now),
        )
        user_id = cur.lastrowid
        token = issue_session(conn, user_id)

        camp = conn.execute("SELECT id FROM campaigns ORDER BY id ASC LIMIT 1").fetchone()
        if camp and payload.role == "player":
            conn.execute(
                """
                INSERT INTO sheets (campaign_id, user_id, character_name, is_npc, class_role, level,
                    hp_current, hp_max, mp_current, mp_max, stats_json, inventory_json, notes, updated_at)
                VALUES (?, ?, ?, 0, 'Aventureiro', 1, 20, 20, 10, 10,
                    '{"FOR":10,"DES":10,"CON":10,"INT":10,"SAB":10,"CAR":10}', '[]', '', ?)
                """,
                (camp["id"], user_id, payload.display_name.strip(), now),
            )

    return {
        "token": token,
        "user": {
            "id": user_id,
            "username": username,
            "display_name": payload.display_name.strip(),
            "role": payload.role,
        },
    }


@app.post("/auth/login")
def login(payload: LoginRequest):
    username = payload.username.strip().lower()
    with get_conn() as conn:
        row = conn.execute(
            "SELECT id, username, display_name, role, password_hash, salt FROM users WHERE username = ?",
            (username,),
        ).fetchone()
        if not row or not verify_password(payload.password, row["password_hash"], row["salt"]):
            raise HTTPException(status_code=401, detail="Usuário ou senha inválidos.")
        token = issue_session(conn, row["id"])

    return {
        "token": token,
        "user": {
            "id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "role": row["role"],
        },
    }


@app.post("/auth/logout")
def logout(authorization: str | None = Header(default=None), user: dict = Depends(get_current_user)):
    if authorization and authorization.lower().startswith("bearer "):
        raw_token = authorization.split(" ", 1)[1].strip()
        token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
        with get_conn() as conn:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
    return {"ok": True}


@app.get("/users")
def list_users(user: dict = Depends(get_current_user)):
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, username, display_name, role FROM users ORDER BY display_name ASC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/campaigns")
def list_campaigns(user: dict = Depends(get_current_user)):
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, name, owner_id, updated_at FROM campaigns ORDER BY id DESC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/campaigns", status_code=201)
def create_campaign(payload: CampaignCreateRequest, user: dict = Depends(get_current_user)):
    if user["role"] != "gm":
        raise HTTPException(status_code=403, detail="Apenas o Mestre pode criar campanhas.")
    now = iso_now()
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO campaigns (name, owner_id, created_at, updated_at)
            VALUES (?, ?, ?, ?)
            """,
            (payload.name.strip(), user["id"], now, now),
        )
        camp_id = cur.lastrowid
    return {"id": camp_id, "name": payload.name.strip()}


def serialize_campaign(conn: sqlite3.Connection, camp_id: int, user: dict) -> dict[str, Any]:
    camp = conn.execute("SELECT * FROM campaigns WHERE id = ?", (camp_id,)).fetchone()
    if not camp:
        raise HTTPException(status_code=404, detail="Campanha não encontrada.")

    is_gm = user["role"] == "gm"
    token_query = (
        "SELECT * FROM tokens WHERE campaign_id = ? ORDER BY id ASC"
        if is_gm
        else "SELECT * FROM tokens WHERE campaign_id = ? AND is_visible_to_players = 1 ORDER BY id ASC"
    )
    tokens = [
        {
            "id": r["id"],
            "campaign_id": r["campaign_id"],
            "name": r["name"],
            "x": r["x"],
            "y": r["y"],
            "color": r["color"],
            "size": r["size"],
            "owner_user_id": r["owner_user_id"],
            "is_visible_to_players": bool(r["is_visible_to_players"]),
            "updated_at": r["updated_at"],
        }
        for r in conn.execute(token_query, (camp_id,)).fetchall()
    ]

    if is_gm:
        sheet_rows = conn.execute(
            "SELECT * FROM sheets WHERE campaign_id = ? ORDER BY is_npc ASC, id ASC", (camp_id,)
        ).fetchall()
    else:
        sheet_rows = conn.execute(
            "SELECT * FROM sheets WHERE campaign_id = ? AND user_id = ? ORDER BY id ASC",
            (camp_id, user["id"]),
        ).fetchall()

    sheets = [
        {
            "id": r["id"],
            "campaign_id": r["campaign_id"],
            "user_id": r["user_id"],
            "character_name": r["character_name"],
            "is_npc": bool(r["is_npc"]),
            "class_role": r["class_role"],
            "level": r["level"],
            "hp_current": r["hp_current"],
            "hp_max": r["hp_max"],
            "mp_current": r["mp_current"],
            "mp_max": r["mp_max"],
            "stats": json.loads(r["stats_json"] or "{}"),
            "inventory": json.loads(r["inventory_json"] or "[]"),
            "notes": r["notes"],
            "updated_at": r["updated_at"],
        }
        for r in sheet_rows
    ]

    messages = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM chat_messages WHERE campaign_id = ? ORDER BY id DESC LIMIT 80",
            (camp_id,),
        ).fetchall()
    ]
    messages.reverse()

    return {
        "id": camp["id"],
        "name": camp["name"],
        "owner_id": camp["owner_id"],
        "map_url": camp["map_url"],
        "grid_size": camp["grid_size"],
        "fog_enabled": bool(camp["fog_enabled"]),
        "fog_cells": json.loads(camp["fog_cells_json"] or "[]"),
        "notice": camp["notice"],
        "session_diary": camp["session_diary"],
        "lore": camp["lore"],
        "gm_secret_notes": camp["gm_secret_notes"] if is_gm else None,
        "updated_at": camp["updated_at"],
        "tokens": tokens,
        "sheets": sheets,
        "messages": messages,
    }


@app.get("/campaigns/{campaign_id}/state")
def get_campaign_state(campaign_id: int, user: dict = Depends(get_current_user)):
    with get_conn() as conn:
        return serialize_campaign(conn, campaign_id, user)


@app.put("/campaigns/{campaign_id}")
def update_campaign(campaign_id: int, payload: CampaignUpdateRequest, user: dict = Depends(get_current_user)):
    if user["role"] != "gm":
        raise HTTPException(status_code=403, detail="Apenas o Mestre pode alterar a campanha.")

    with get_conn() as conn:
        camp = conn.execute("SELECT * FROM campaigns WHERE id = ?", (campaign_id,)).fetchone()
        if not camp:
            raise HTTPException(status_code=404, detail="Campanha não encontrada.")

        updates: list[str] = []
        params: list[Any] = []

        fields = {
            "name": payload.name.strip() if payload.name is not None else None,
            "map_url": payload.map_url.strip() if payload.map_url is not None else None,
            "grid_size": payload.grid_size,
            "fog_enabled": int(payload.fog_enabled) if payload.fog_enabled is not None else None,
            "fog_cells_json": json.dumps(payload.fog_cells) if payload.fog_cells is not None else None,
            "notice": payload.notice,
            "session_diary": payload.session_diary,
            "lore": payload.lore,
            "gm_secret_notes": payload.gm_secret_notes,
        }
        for col, val in fields.items():
            if val is not None:
                updates.append(f"{col} = ?")
                params.append(val)

        now = iso_now()
        updates.append("updated_at = ?")
        params.append(now)
        params.append(campaign_id)

        conn.execute(f"UPDATE campaigns SET {', '.join(updates)} WHERE id = ?", params)

        if payload.notice is not None and payload.notice.strip():
            conn.execute(
                """
                INSERT INTO chat_messages (campaign_id, user_id, author_name, author_role, kind, content, created_at)
                VALUES (?, ?, ?, 'gm', 'notice', ?, ?)
                """,
                (campaign_id, user["id"], user["display_name"], payload.notice.strip(), now),
            )

        return serialize_campaign(conn, campaign_id, user)


@app.post("/campaigns/{campaign_id}/tokens", status_code=201)
def create_token(campaign_id: int, payload: TokenCreateRequest, user: dict = Depends(get_current_user)):
    if user["role"] != "gm":
        raise HTTPException(status_code=403, detail="Apenas o Mestre pode criar tokens.")
    now = iso_now()
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO tokens (campaign_id, name, x, y, color, size, owner_user_id, is_visible_to_players, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                campaign_id,
                payload.name.strip(),
                payload.x,
                payload.y,
                payload.color,
                payload.size,
                payload.owner_user_id,
                int(payload.is_visible_to_players),
                now,
            ),
        )
        conn.execute("UPDATE campaigns SET updated_at = ? WHERE id = ?", (now, campaign_id))
        row = conn.execute("SELECT * FROM tokens WHERE id = ?", (cur.lastrowid,)).fetchone()
    return dict(row)


@app.put("/campaigns/{campaign_id}/tokens/{token_id}")
def update_token(campaign_id: int, token_id: int, payload: TokenUpdateRequest, user: dict = Depends(get_current_user)):
    with get_conn() as conn:
        tok = conn.execute(
            "SELECT * FROM tokens WHERE id = ? AND campaign_id = ?", (token_id, campaign_id)
        ).fetchone()
        if not tok:
            raise HTTPException(status_code=404, detail="Token não encontrado.")

        is_gm = user["role"] == "gm"
        is_owner = tok["owner_user_id"] == user["id"]
        if not is_gm and not is_owner:
            raise HTTPException(status_code=403, detail="Você não tem permissão para mover este token.")

        updates: list[str] = []
        params: list[Any] = []

        if payload.x is not None:
            updates.append("x = ?")
            params.append(payload.x)
        if payload.y is not None:
            updates.append("y = ?")
            params.append(payload.y)

        if is_gm:
            gm_map = {
                "name": payload.name.strip() if payload.name is not None else None,
                "color": payload.color,
                "size": payload.size,
                "owner_user_id": payload.owner_user_id,
                "is_visible_to_players": int(payload.is_visible_to_players)
                if payload.is_visible_to_players is not None
                else None,
            }
            for col, val in gm_map.items():
                if val is not None:
                    updates.append(f"{col} = ?")
                    params.append(val)

        now = iso_now()
        updates.append("updated_at = ?")
        params.append(now)
        params.extend([token_id, campaign_id])

        conn.execute(f"UPDATE tokens SET {', '.join(updates)} WHERE id = ? AND campaign_id = ?", params)
        conn.execute("UPDATE campaigns SET updated_at = ? WHERE id = ?", (now, campaign_id))
        row = conn.execute("SELECT * FROM tokens WHERE id = ?", (token_id,)).fetchone()
    return dict(row)


@app.delete("/campaigns/{campaign_id}/tokens/{token_id}")
def delete_token(campaign_id: int, token_id: int, user: dict = Depends(get_current_user)):
    if user["role"] != "gm":
        raise HTTPException(status_code=403, detail="Apenas o Mestre pode remover tokens.")
    now = iso_now()
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM tokens WHERE id = ? AND campaign_id = ?", (token_id, campaign_id))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Token não encontrado.")
        conn.execute("UPDATE campaigns SET updated_at = ? WHERE id = ?", (now, campaign_id))
    return {"ok": True}


@app.post("/campaigns/{campaign_id}/sheets", status_code=201)
def create_sheet(campaign_id: int, payload: SheetCreateRequest, user: dict = Depends(get_current_user)):
    if user["role"] != "gm":
        raise HTTPException(status_code=403, detail="Apenas o Mestre pode criar fichas de NPC/jogadores.")
    now = iso_now()
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO sheets (
                campaign_id, user_id, character_name, is_npc, class_role, level,
                hp_current, hp_max, mp_current, mp_max, stats_json, inventory_json, notes, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                campaign_id,
                payload.user_id,
                payload.character_name.strip(),
                int(payload.is_npc),
                payload.class_role.strip(),
                payload.level,
                payload.hp_current,
                payload.hp_max,
                payload.mp_current,
                payload.mp_max,
                json.dumps(payload.stats),
                json.dumps(payload.inventory),
                payload.notes,
                now,
            ),
        )
        conn.execute("UPDATE campaigns SET updated_at = ? WHERE id = ?", (now, campaign_id))
        sheet_id = cur.lastrowid
    return {"id": sheet_id}


@app.put("/campaigns/{campaign_id}/sheets/{sheet_id}")
def update_sheet(campaign_id: int, sheet_id: int, payload: SheetUpdateRequest, user: dict = Depends(get_current_user)):
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM sheets WHERE id = ? AND campaign_id = ?", (sheet_id, campaign_id)
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Ficha não encontrada.")

        is_gm = user["role"] == "gm"
        if not is_gm and row["user_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Você só pode editar sua própria ficha.")

        updates: list[str] = []
        params: list[Any] = []

        if payload.character_name is not None:
            updates.append("character_name = ?")
            params.append(payload.character_name.strip())
        if payload.class_role is not None:
            updates.append("class_role = ?")
            params.append(payload.class_role.strip())
        if payload.level is not None:
            updates.append("level = ?")
            params.append(payload.level)
        if payload.hp_current is not None:
            updates.append("hp_current = ?")
            params.append(payload.hp_current)
        if payload.hp_max is not None:
            updates.append("hp_max = ?")
            params.append(payload.hp_max)
        if payload.mp_current is not None:
            updates.append("mp_current = ?")
            params.append(payload.mp_current)
        if payload.mp_max is not None:
            updates.append("mp_max = ?")
            params.append(payload.mp_max)
        if payload.stats is not None:
            updates.append("stats_json = ?")
            params.append(json.dumps(payload.stats))
        if payload.inventory is not None:
            updates.append("inventory_json = ?")
            params.append(json.dumps(payload.inventory))
        if payload.notes is not None:
            updates.append("notes = ?")
            params.append(payload.notes)
        if is_gm and payload.is_npc is not None:
            updates.append("is_npc = ?")
            params.append(int(payload.is_npc))
        if is_gm and "user_id" in payload.model_fields_set:
            updates.append("user_id = ?")
            params.append(payload.user_id)

        now = iso_now()
        updates.append("updated_at = ?")
        params.append(now)
        params.extend([sheet_id, campaign_id])

        conn.execute(f"UPDATE sheets SET {', '.join(updates)} WHERE id = ? AND campaign_id = ?", params)
        conn.execute("UPDATE campaigns SET updated_at = ? WHERE id = ?", (now, campaign_id))
    return {"ok": True}


@app.post("/campaigns/{campaign_id}/rolls", status_code=201)
def roll_dice(campaign_id: int, payload: RollRequest, user: dict = Depends(get_current_user)):
    if payload.sides not in (4, 6, 8, 10, 12, 20, 100):
        raise HTTPException(status_code=400, detail="Dado inválido.")
    rolls = [secrets.randbelow(payload.sides) + 1 for _ in range(payload.count)]
    total = sum(rolls) + payload.modifier
    mod_txt = f"{payload.modifier:+d}" if payload.modifier else ""
    label_txt = f" ({payload.label})" if payload.label.strip() else ""
    text = f"{payload.count}d{payload.sides}{mod_txt}{label_txt} = {total} {rolls}"

    now = iso_now()
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO chat_messages (campaign_id, user_id, author_name, author_role, kind, content, created_at)
            VALUES (?, ?, ?, ?, 'roll', ?, ?)
            """,
            (campaign_id, user["id"], user["display_name"], user["role"], text, now),
        )
        conn.execute("UPDATE campaigns SET updated_at = ? WHERE id = ?", (now, campaign_id))
    return {"rolls": rolls, "modifier": payload.modifier, "total": total, "text": text}


@app.post("/campaigns/{campaign_id}/chat", status_code=201)
def post_chat(campaign_id: int, payload: ChatRequest, user: dict = Depends(get_current_user)):
    kind = "notice" if (payload.kind == "notice" and user["role"] == "gm") else "chat"
    now = iso_now()
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO chat_messages (campaign_id, user_id, author_name, author_role, kind, content, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (campaign_id, user["id"], user["display_name"], user["role"], kind, payload.content.strip(), now),
        )
        if kind == "notice":
            conn.execute(
                "UPDATE campaigns SET notice = ?, updated_at = ? WHERE id = ?",
                (payload.content.strip(), now, campaign_id),
            )
        else:
            conn.execute("UPDATE campaigns SET updated_at = ? WHERE id = ?", (now, campaign_id))
    return {"ok": True}
