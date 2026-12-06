#!/usr/bin/env python3
"""Issue 1968: pure offline, single-route Nginx patch + byte-exact rollback."""
from __future__ import annotations
import hashlib
import re

DOMAIN="dev.cstlogistic.co.id"
BACKEND_ORIGINAL="http://127.0.0.1:18082"
BACKEND_CANDIDATE="http://127.0.0.1:18085"
ENDPOINT="/api/ai/agent-runtime/v1/chat/completions"
MARK="# ISSUE1968_ISOLATED_CHAT_GATEWAY_CANDIDATE_REVIEW_ONLY"
ANCHOR="    location ^~ /api/ {"
SERVER_REGEX=re.compile(r"(?m)^\s*server_name\s+dev\.cstlogistic\.co\.id\s*;")
EXACT_RE=re.compile(r"(?m)^\s*location\s*=\s*/api/ai/agent-runtime/v1/chat/completions\s*\{")
ROUTE = """    # ISSUE1968_ISOLATED_CHAT_GATEWAY_CANDIDATE_REVIEW_ONLY
    location = /api/ai/agent-runtime/v1/chat/completions {
        proxy_pass http://127.0.0.1:18085;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
"""
class GateError(ValueError): pass

def validate(config:str)->None:
    if not isinstance(config,str) or len(config)>262144:raise GateError("INVALID_CONFIG")
    if "\r" in config or "\x00" in config:raise GateError("UNEXPECTED_CONTROL_CHAR")
    if len(SERVER_REGEX.findall(config)) != 2:raise GateError("DOMAIN_SERVER_COUNT_CHANGED")
    if config.count(ANCHOR)!=1:raise GateError("API_LOCATION_ANCHOR_NOT_UNIQUE")
    if config.count("proxy_pass "+BACKEND_ORIGINAL+";")<2:
        raise GateError("EXPECTED_ORIGINAL_PORT_MISSING")
    if EXACT_RE.search(config):raise GateError("EXACT_ENDPOINT_ALREADY_ROUTED")
    if MARK in config:raise GateError("ALREADY_PATCHED")

def patch(config:str)->str:
    validate(config)
    output=config.replace(ANCHOR,ROUTE+ANCHOR,1)
    if output.count(ROUTE)!=1 or output.replace(ROUTE,"",1)!=config:
        raise GateError("OTHER_CONFIG_CHANGED")
    return output

def rollback(original:str,patched:str)->str:
    validate(original)
    if patched!=patch(original):raise GateError("PATCHED_CONFIG_TAMPERED")
    restored=patched.replace(ROUTE,"",1)
    if restored!=original:raise GateError("BYTE_EXACT_ROLLBACK_MISMATCH")
    return restored

def receipt(original:str,patched:str)->dict:
    restored=rollback(original,patched)
    sha=lambda s:hashlib.sha256(s.encode("utf8")).hexdigest()
    return {"kind":"CST_DEV_ISSUE1968_ROUTE_ONLY_PATCH_CONTRACT",
            "target":DOMAIN,"endpoint":ENDPOINT,
            "existingBackend":BACKEND_ORIGINAL,"candidateBackend":BACKEND_CANDIDATE,
            "originalSha256":sha(original),"proposedSha256":sha(patched),
            "rollbackSha256":sha(restored),"rollbackByteExact":restored==original,
            "otherRoutesPreserved":True,"liveConfigWritten":False,
            "nginxReloaded":False,"releaseAuthorized":False,"decision":"NO_GO"}
