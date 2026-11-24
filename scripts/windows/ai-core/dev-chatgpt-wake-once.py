"""DEV-only, model-free ChatGPT wake sender with signed assistant attestation."""
import base64
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

PATTERN_V1 = re.compile(
    r"\ADEV_CHATGPT_WAKE_V1 conversation=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) "
    r"event=([0-9a-f]{64}) challenge=([0-9a-f]{64})\Z", re.I)
PATTERN_V2 = re.compile(
    r"\ADEV_CHATGPT_WAKE_V2 conversation=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}) "
    r"event=([0-9a-f]{64}) challenge=([0-9a-f]{64}) task=([A-Za-z0-9_-]{1,4096})\Z", re.I)
BROWSER_PROFILE = os.environ.get("AI_CORE_DEV_WAKE_BROWSER_PROFILE", "chrome")
CLI = [os.environ.get("AI_CORE_OPENCLAW_CMD", "openclaw.cmd" if os.name == "nt" else "openclaw"), "browser", "--browser-profile", BROWSER_PROFILE]
WORKER = os.environ.get("AI_CORE_DEV_WAKE_WORKER_ID", "openclaw-travelintrips-dev")
KEY_ID = os.environ.get("AI_CORE_DEV_WAKE_KEY_ID", "openclaw-travelintrips-dev-ed25519-v1")
ALLOWLIST_FILE = os.environ.get("AI_CORE_DEV_WAKE_ALLOWLIST_FILE", "chatgpt-wake-dev-allowlist.json")
PRIVATE_KEY_FILE = os.environ.get("AI_CORE_DEV_WAKE_PRIVATE_KEY_FILE", "dev-assistant-attestation-ed25519.pem")
DELL_WORKER = "openclaw-dell-chatgpt-wake-dev"
TRAVELINTRIPS_WORKER = "openclaw-travelintrips-dev"
PC2_WORKER = "openclaw-pc-worker-2"
VMSC_WORKER = "openclaw-vmsc-chatgpt-wake-dev"
BOUND_WORKERS = {DELL_WORKER, TRAVELINTRIPS_WORKER, PC2_WORKER, VMSC_WORKER}
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
DIGEST = re.compile(r"[a-f0-9]{64}")
OWNER = re.compile(r"ai-engine-oauth:[a-f0-9]{64}")
PROFILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
ALIAS = re.compile(r"GPT[0-9]{2,4}")


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def binding_fingerprint(binding):
    return hashlib.sha256("|".join([
        "dev-chatgpt-account-binding/v2", binding["accountAlias"], binding["ownerChannel"],
        binding["targetConversationId"],
    ]).encode("utf-8")).hexdigest()


def _valid_binding(value):
    return (isinstance(value, dict) and value.get("version") == 1 and
            type(value.get("version")) is int and _matches(ALIAS, value.get("accountAlias")) and
            _matches(OWNER, value.get("ownerChannel")) and _matches(UUID, value.get("targetConversationId")) and
            value.get("workerId") in BOUND_WORKERS and _matches(PROFILE, value.get("browserProfile")) and
            ("bindingFingerprint" not in value or value["bindingFingerprint"] == binding_fingerprint(value)))


def local_bindings(data):
    if not isinstance(data, dict) or data.get("enabled") is not True or not isinstance(data.get("bindings", []), list):
        raise RuntimeError("DEV wake pairing disabled or malformed")
    entries = []
    singular_legacy, plural_legacy = "legacyBinding" in data, "legacyBindings" in data
    if singular_legacy and plural_legacy:
        raise RuntimeError("Ambiguous GPT01 legacy registry")
    legacy_entries = [data["legacyBinding"]] if singular_legacy else data.get("legacyBindings", [])
    if not isinstance(legacy_entries, list) or (plural_legacy and not legacy_entries):
        raise RuntimeError("Explicit GPT01 legacy pairing required")
    for legacy in legacy_entries:
        if (not _valid_binding(legacy) or type(legacy.get("enabled")) is not bool or
                legacy["accountAlias"] != "GPT01" or legacy["browserProfile"] != "openclaw" or
                data.get("allowedConversationIds") != [legacy["targetConversationId"]]):
            raise RuntimeError("Explicit GPT01 legacy pairing required")
        entries.append({**legacy, "legacy": True})
    for value in data.get("bindings", []):
        if not _valid_binding(value) or type(value.get("enabled")) is not bool or value["accountAlias"] == "GPT01":
            raise RuntimeError("Invalid additional DEV wake binding")
        entries.append({**value, "legacy": False})
    legacy_rows = [entry for entry in entries if entry["legacy"]]
    if len({entry["ownerChannel"] for entry in legacy_rows}) != len(legacy_rows):
        raise RuntimeError("Conflicting DEV wake bindings")
    additional = [entry for entry in entries if not entry["legacy"]]
    by_alias = {}
    owner_to_alias = {}
    target_to_alias = {}
    session_keys = set()
    for entry in additional:
        if any(entry["ownerChannel"] == legacy["ownerChannel"] or
               entry["targetConversationId"] == legacy["targetConversationId"] for legacy in legacy_rows):
            raise RuntimeError("Conflicting DEV wake bindings with GPT01")
        if entry["browserProfile"].lower() == "openclaw":
            raise RuntimeError("Additional binding cannot use legacy profile")

        identity = (entry["ownerChannel"], entry["targetConversationId"])
        previous = by_alias.get(entry["accountAlias"])
        if previous is not None and previous != identity:
            raise RuntimeError("Account identity conflict")
        by_alias[entry["accountAlias"]] = identity

        owner_alias = owner_to_alias.get(entry["ownerChannel"])
        target_alias = target_to_alias.get(entry["targetConversationId"])
        if ((owner_alias is not None and owner_alias != entry["accountAlias"]) or
                (target_alias is not None and target_alias != entry["accountAlias"])):
            raise RuntimeError("Conflicting DEV wake bindings")
        owner_to_alias[entry["ownerChannel"]] = entry["accountAlias"]
        target_to_alias[entry["targetConversationId"]] = entry["accountAlias"]

        session_key = entry["workerId"] + "|" + entry["browserProfile"].lower()
        if session_key in session_keys:
            raise RuntimeError("Duplicate DEV wake session")
        session_keys.add(session_key)
    return entries


def assistant_challenge(metadata, fingerprint=None):
    watch, job, revision = (metadata.get("watchCommandId"), metadata.get("jobId"), metadata.get("checkpointRevision"))
    has_watch = any(key in metadata for key in ("watchCommandId", "jobId", "checkpointRevision"))
    if (not _matches(OWNER, metadata.get("conversationId")) or not _matches(UUID, metadata.get("targetConversationId")) or
            not _matches(DIGEST, metadata.get("eventId")) or (has_watch and
            (not isinstance(watch, str) or not _matches(UUID, watch.lower()) or
             not isinstance(job, str) or not _matches(UUID, job.lower()) or type(revision) is not int or
             not 1 <= revision <= 9007199254740991))):
        raise RuntimeError("Invalid DEV wake challenge context")
    fields = [
        "dev-chatgpt-assistant-attestation/v" + ("2" if fingerprint else "1"),
        metadata["conversationId"], metadata["targetConversationId"], metadata["eventId"],
        watch.lower() if watch else "", job.lower() if job else "", "" if revision is None else str(revision),
    ]
    if fingerprint:
        fields.append(fingerprint)
    return hashlib.sha256("|".join(fields).encode("utf-8")).hexdigest()


def resolve_dell_binding(metadata, data, conversation, event, challenge):
    if (not isinstance(metadata, dict) or metadata.get("assignedClientId") != WORKER or
            metadata.get("targetConversationId") != conversation or metadata.get("eventId") != event or
            metadata.get("assistantAttestationChallenge") != challenge or metadata.get("capability") != "chatgpt:wake" or
            metadata.get("explicitWorkerTarget") is not True or metadata.get("devOnly") is not True or
            metadata.get("source") != "authorized-dev-browser-wake" or not _matches(OWNER, metadata.get("conversationId"))):
        raise RuntimeError("Wake binding mismatch")
    entries = local_bindings(data)
    bound = "wakeBinding" in metadata
    binding = metadata.get("wakeBinding")
    if bound:
        if (not _valid_binding(binding) or not _matches(DIGEST, binding.get("bindingFingerprint")) or
                binding["accountAlias"] == "GPT01" or binding["workerId"] != WORKER or
                binding["ownerChannel"] != metadata["conversationId"] or
                binding["targetConversationId"] != conversation):
            raise RuntimeError("Invalid command wake binding")
        selected = next((entry for entry in entries if not entry["legacy"] and entry["enabled"] and
                         all(entry[field] == binding[field] for field in
                             ("accountAlias", "ownerChannel", "targetConversationId", "workerId", "browserProfile"))), None)
    else:
        selected = next((entry for entry in entries if entry["legacy"] and entry["enabled"] and
                         entry["workerId"] == WORKER and entry["ownerChannel"] == metadata["conversationId"] and
                         entry["targetConversationId"] == conversation), None)
    if selected is None:
        raise RuntimeError("Exact local DEV wake binding not enabled")
    if selected["browserProfile"] != BROWSER_PROFILE:
        raise RuntimeError("Selected browser profile does not match local binding")
    if assistant_challenge(metadata, binding["bindingFingerprint"] if bound else None) != challenge:
        raise RuntimeError("Wake challenge does not match binding")
    return binding if bound else None


def browser(*args, timeout=55):
    read_only = bool(args) and args[0] in {"tabs", "snapshot", "evaluate"}
    attempts = 3 if read_only else 1
    last_error = None
    for attempt in range(attempts):
        try:
            result = subprocess.run(CLI + list(args), capture_output=True, text=True, shell=False, timeout=timeout)
        except subprocess.TimeoutExpired as err:
            last_error = err
            if attempt + 1 < attempts:
                time.sleep(2)
                continue
            raise
        if result.returncode == 0:
            return result.stdout
        last_error = RuntimeError("Browser controller failed (" + args[0] + ")")
        if attempt + 1 < attempts:
            time.sleep(2)
            continue
    raise last_error or RuntimeError("Browser controller failed")


def config(base=None):
    root = Path(base or (Path(os.environ["LOCALAPPDATA"]) / "AI-Core"))
    p = root / ALLOWLIST_FILE
    data = json.loads(p.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("enabled") is not True:
        raise RuntimeError("DEV ChatGPT wake pairing disabled")
    return root, data


def find_tab(url):
    value = json.loads(browser("tabs", "--json"))
    matching = [t for t in value.get("tabs", []) if t.get("type") == "page" and t.get("url") == url]
    if len(matching) != 1:
        raise RuntimeError("Expected exactly one paired ChatGPT browser tab")
    stable = matching[0].get("suggestedTargetId") or matching[0].get("tabId")
    if not stable:
        raise RuntimeError("Paired ChatGPT tab has no stable OpenClaw handle")
    return stable


def inspect(tab, marker, expected_url):
    # Stable OpenClaw handles are resolved from the exact allowlisted URL.
    # A snapshot may omit the composer value. Omission and a placeholder are
    # unknown state, never proof that the draft is empty.
    if find_tab(expected_url) != tab:
        raise RuntimeError("Exact authenticated browser pairing cannot be verified")
    snapshot = browser("snapshot", "--target-id", tab, timeout=55)
    # Match an exact accessibility role/name, never arbitrary textboxes or a
    # mention of a composer inside conversation text. Both locales share the
    # same pairing and draft checks; ambiguous rows cannot select a first match.
    composers = re.findall(r'^[ \t]*- textbox "(?:Ask ChatGPT|Tanya ChatGPT)"([^\r\n]*)$', snapshot, re.M)
    if not composers:
        raise RuntimeError("Authenticated ChatGPT composer not available")
    if len(composers) != 1:
        raise RuntimeError("Authenticated ChatGPT composer is ambiguous")
    m = re.fullmatch(r'(?: \[(?!ref=)[^\]\r\n]+\])* \[ref=((?:f\d+)?e\d+)\](?: value=("(?:[^"\\]|\\.)*"))?:?', composers[0])
    if not m:
        raise RuntimeError("ChatGPT composer state cannot be verified")
    raw_draft = m.group(2)
    if raw_draft is not None:
        try:
            draft = json.loads(raw_draft)
        except ValueError:
            raise RuntimeError("ChatGPT composer draft cannot be verified") from None
    else:
        raise RuntimeError("ChatGPT composer draft value is unavailable")
    if not isinstance(draft, str):
        raise RuntimeError("ChatGPT composer state invalid")
    responding = bool(re.search(r'button "Stop(?: generating)?"', snapshot, re.I))
    return {"ref": m.group(1), "empty": draft == "",
            "responding": responding, "markerVisible": marker in snapshot}

def _iso_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _private_key(root):
    path = root / PRIVATE_KEY_FILE
    if not path.is_file():
        return None
    key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise RuntimeError("DEV assistant attestation key type invalid")
    return key


def _assistant_probe(tab, expected_url, marker, challenge):
    # Legacy implementation only. Bound accounts must never inherit this page
    # script probe, even if a caller reaches this helper directly by mistake.
    if WORKER == DELL_WORKER and BROWSER_PROFILE != "openclaw":
        raise RuntimeError("Legacy assistant probe is not permitted for this DELL profile")
    ack = "AI_CORE_ATTEST_ACK:" + challenge
    snapshot = browser("snapshot", "--target-id", tab, timeout=55)
    responding = bool(re.search(r'button "Stop(?: generating)?"', snapshot, re.I))
    user_found = marker in snapshot and ("AI_CORE_ATTEST:" + challenge) in snapshot
    ack_visible = ack in snapshot
    if not user_found or not ack_visible:
        return {"url": expected_url, "responding": responding,
                "userFound": user_found, "assistantFound": False,
                "ackVisible": ack_visible}
    fn = (
        "() => { const ack=" + json.dumps(ack) + "; "
        "const units=Array.from(document.querySelectorAll('[data-chatgpt-search-unit-key]')); "
        "const assistant=units.find(e=>{const key=e.getAttribute('data-chatgpt-search-unit-key')||'';"
        "const text=e.innerText||'';return key.endsWith(':assistant')&&text.includes(ack);}); "
        "if(!assistant)return {url:location.href,found:false}; "
        "const selected=assistant.querySelector('[data-chatgpt-selection-message-id]'); "
        "const selectionId=selected?(selected.getAttribute('data-chatgpt-selection-message-id')||''):''; "
        "const ids=(assistant.getAttribute('data-chatgpt-search-message-ids')||'')+' '+selectionId; "
        "const textNode=assistant.querySelector('[data-markdown-text-style]'); "
        "const text=(textNode?textNode.innerText:(assistant.innerText||'')).trim(); "
        "return {url:location.href,found:true,ids:ids,text:text}; }"
    )
    value = json.loads(browser("evaluate", "--target-id", tab, "--fn", fn, timeout=45))
    if not isinstance(value, dict) or value.get("url") != expected_url:
        raise RuntimeError("Assistant attestation browser pairing lost")
    ids = str(value.get("ids") or "")
    id_match = re.search(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", ids, re.I)
    text = str(value.get("text") or "").strip()
    return {"url": expected_url, "responding": responding, "userFound": True,
            "assistantFound": bool(value.get("found") and id_match and text),
            "assistantMessageId": id_match.group(0).lower() if id_match else None,
            "assistantText": text, "ackVisible": ack_visible}


def _wake_message(event, challenge, task_instruction, command_id=None, correlation_id=None):
    job_text = ("Kerjakan job AI Core berikut (JSON-escaped UTF-8, interpretasikan isi string setelah decoding): " + json.dumps(task_instruction, ensure_ascii=True) + ". " if task_instruction else
                "Lanjutkan pekerjaan sebelumnya. Periksa checkpoint AI Core DEV dan kerjakan sampai hasil terverifikasi. ")
    if (task_instruction and '"SOP_CHECKPOINT"' in task_instruction and command_id and correlation_id):
        job_text += (
            " Khusus checkpoint DEV ini, jika dan hanya jika langkah pertama memang PAUSED, "
            "balas SATU objek JSON mentah (tanpa Markdown, tag escape, atau teks di luar JSON). "
            "Gunakan commandId=" + json.dumps(command_id) + " dan correlationId=" + json.dumps(correlation_id) +
            " sebagai properti JSON. Tempatkan token attestation ACK yang diwajibkan "
            "SATU kali di properti string JSON attestationAck, bukan setelah objek. "
            "Pertahankan kind=SOP_CHECKPOINT, status=PAUSED, jobId, checkpointId, sopVersion, nextStepId "
            "dari SOP; jangan mengarang tanda tangan, checkpointReceipt, atau ACK akhir. "
        )
    return ("[AI_CORE_WAKE:" + event + "] [AI_CORE_ATTEST:" + challenge + "] " + job_text +
            "Jangan melewati persetujuan keamanan, jangan mengubah PROD. "
            "Pada balasan pertama setelah wake ini, sertakan token [AI_CORE_ATTEST_ACK:" + challenge + "] satu kali.")


def _attest_bound_observation(root, binding, conversation, event, challenge, observed, authorize=None):
    # The transport has already correlated the current visible final response
    # with the original native Send timestamp. Never trim or truncate this text.
    if (not isinstance(observed, dict) or observed.get("userFound") is not True or
            observed.get("assistantFound") is not True or observed.get("ackVisible") is not True or
            observed.get("responding") is not False or not _matches(UUID, observed.get("assistantMessageId"))):
        raise RuntimeError("Native assistant proof is incomplete")
    text = observed.get("assistantText")
    if not isinstance(text, str) or not text or len(text.encode("utf-16-le")) // 2 > 4000:
        raise RuntimeError("Native assistant text exceeds the exact receipt contract")
    response_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
    if observed.get("assistantResponseHash") != response_hash:
        raise RuntimeError("Native assistant text hash mismatch")
    if authorize is not None:
        authorize()
    key = _private_key(root)
    if key is None:
        raise RuntimeError("Native assistant attestation key is unavailable")
    observed_at = _iso_now()
    payload = _attestation_payload(conversation, event, challenge, observed["assistantMessageId"], response_hash, observed_at, binding)
    if authorize is not None:
        authorize()
    signature = base64.b64encode(key.sign(payload.encode("utf-8"))).decode("ascii")
    if authorize is not None:
        authorize()
    return {"version": 2, "algorithm": "Ed25519", "keyId": KEY_ID, "workerId": WORKER,
            "conversationId": conversation, "eventId": event, "challenge": challenge,
            "assistantMessageId": observed["assistantMessageId"], "assistantResponseHash": response_hash,
            "assistantResponseText": text, "observedAt": observed_at,
            "signature": signature,
            "bindingFingerprint": binding["bindingFingerprint"], "browserProfile": binding["browserProfile"]}


def _submit_bound_native_once(root, binding, conversation, event, challenge, task_instruction, data, metadata,
                              lease_guard=None, command_id=None):
    from dev_chatgpt_native_transport import NativeTransport, native_options
    options = native_options(data, binding)  # Inactive by default; no UI or receipt writes.

    def authorize():
        if lease_guard is not None:
            lease_guard.authorize()
        _, current = config(root)
        if (resolve_dell_binding(metadata, current, conversation, event, challenge) != binding or
                native_options(current, binding) != options):
            raise RuntimeError("Native binding or activation changed during execution")
        if lease_guard is not None:
            lease_guard.authorize()

    receipt_context = {"conversationId": conversation, "eventId": event, "challenge": challenge,
                       "browserProfile": binding["browserProfile"], "bindingFingerprint": binding["bindingFingerprint"],
                       "ownerChannel": binding["ownerChannel"], "accountAlias": binding["accountAlias"]}
    receipt = root / "chatgpt-wake-dev-receipts" / (binding["bindingFingerprint"] + "-" + event + ".json")
    if receipt.exists():
        if receipt.stat().st_size > 64000:
            raise RuntimeError("Wake receipt exceeds the context limit")
        previous = json.loads(receipt.read_text(encoding="utf-8"))
        if not isinstance(previous, dict) or any(previous.get(key) != value for key, value in receipt_context.items()):
            raise RuntimeError("Wake event receipt context mismatch; reconciliation required")
    transport = NativeTransport(root, binding, event, challenge, options, authorize, lease_guard=lease_guard)
    observed = transport.run(_wake_message(event, challenge, task_instruction,
                                           command_id, metadata.get("correlationId")))
    authorize()  # Revocation also fences key access and callback proof production.
    attestation = _attest_bound_observation(root, binding, conversation, event, challenge, observed, authorize)
    fingerprint = hashlib.sha256("|".join([binding["bindingFingerprint"], conversation, event, challenge,
                                           observed["rawTargetId"], attestation["assistantMessageId"],
                                           attestation["assistantResponseHash"]]).encode("utf-8")).hexdigest()
    result = {"chatgptSubmitted": True, "browserConfirmed": True, "browserPairingVerified": True,
              "verifiedAssistantReply": True, "alreadyVisible": observed["alreadyVisible"],
              "attestation": attestation, "assistantResponseText": attestation["assistantResponseText"],
              "evidenceFingerprint": fingerprint, **receipt_context}
    temporary = receipt.with_suffix(".pending")
    authorize()
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump({**result, "status": "ASSISTANT_ATTESTED", "sendAttemptedAt": observed["sendAttemptedAt"]}, stream)
        stream.flush()
        os.fsync(stream.fileno())
    authorize()
    os.replace(temporary, receipt)
    authorize()
    return result

def _attestation_payload(conversation, event, challenge, message_id, response_hash, observed_at, binding=None):
    fields = [
        "dev-chatgpt-assistant-attestation/v" + ("2" if binding else "1"),
        "keyId=" + KEY_ID,
        "workerId=" + WORKER,
        "conversationId=" + conversation,
        "eventId=" + event,
        "challenge=" + challenge,
        "assistantMessageId=" + message_id,
        "assistantResponseHash=" + response_hash,
        "observedAt=" + observed_at,
    ]
    if binding:
        fields.extend(["bindingFingerprint=" + binding["bindingFingerprint"], "browserProfile=" + binding["browserProfile"]])
    return "\n".join(fields)


def wait_for_assistant_attestation(root, tab, expected_url, conversation, event, challenge, binding=None):
    if binding is not None:
        raise RuntimeError("Native assistant identity reader requires the bound transport context")
    # This polling loop is legacy only. Native transport performs one bounded
    # passive capture and never falls back to the page-script probe.
    key = _private_key(root)
    if key is None:
        return None
    marker = "AI_CORE_WAKE:" + event
    for _ in range(65):
        observed = _assistant_probe(tab, expected_url, marker, challenge)
        if observed.get("assistantFound") and observed.get("ackVisible") and not observed.get("responding"):
            message_id = str(observed["assistantMessageId"]).lower()
            text = str(observed["assistantText"])
            if not re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", message_id, re.I) or not text:
                raise RuntimeError("Assistant response identity invalid")
            response_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
            observed_at = _iso_now()
            payload = _attestation_payload(conversation, event, challenge, message_id, response_hash, observed_at)
            signature = base64.b64encode(key.sign(payload.encode("utf-8"))).decode("ascii")
            return {
                "version": 1, "algorithm": "Ed25519", "keyId": KEY_ID, "workerId": WORKER,
                "conversationId": conversation, "eventId": event, "challenge": challenge,
                "assistantMessageId": message_id, "assistantResponseHash": response_hash,
                "assistantResponseText": text[:4000],
                "observedAt": observed_at, "signature": signature,
            }
        time.sleep(2)
    return None


def submit_once(instruction, worker_id, base=None, metadata=None, lease_guard=None, command_id=None):
    if lease_guard is not None:
        lease_guard.authorize()
    raw = str(instruction).strip()
    match = PATTERN_V2.fullmatch(raw)
    task_instruction = None
    if match:
        encoded = match.group(4)
        try:
            padding = "=" * ((4 - len(encoded) % 4) % 4)
            task_instruction = base64.urlsafe_b64decode(encoded + padding).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            raise RuntimeError("Invalid DEV wake task encoding") from None
        if not task_instruction or len(task_instruction) > 2000 or any((ord(ch) < 32 and ch not in "\r\n\t") or ord(ch) == 127 for ch in task_instruction):
            raise RuntimeError("Invalid DEV wake task instruction")
    else:
        match = PATTERN_V1.fullmatch(raw)
    if not match or worker_id != WORKER:
        raise RuntimeError("Unauthorized DEV browser wake command or worker")
    conversation, event, challenge = (match.group(1).lower(), match.group(2).lower(), match.group(3).lower())
    root, data = config(base)
    binding = None
    if isinstance(metadata, dict) and "wakeBinding" in metadata:
        binding = resolve_dell_binding(metadata, data, conversation, event, challenge)
        if binding is None:
            raise RuntimeError("Bound account session is not active")
        return _submit_bound_native_once(root, binding, conversation, event, challenge, task_instruction, data, metadata,
                                          lease_guard=lease_guard, command_id=command_id)
    if WORKER == DELL_WORKER:
        binding = resolve_dell_binding(metadata, data, conversation, event, challenge)
    else:
        # Preserve GPT01's original allowlist path. Bound additional accounts
        # must use the signed wakeBinding path above.
        allowed = data.get("allowedConversationIds")
        if metadata is not None or not isinstance(allowed, list) or not all(
                isinstance(value, str) and re.fullmatch(r"[0-9a-f-]{36}", value, re.I) for value in allowed):
            raise RuntimeError("Invalid DEV wake pairing allowlist")
        if conversation not in {value.lower() for value in allowed}:
            raise RuntimeError("ChatGPT conversation is not paired/allowlisted")
    if lease_guard is not None:
        raise RuntimeError("Lease-controlled helper requires an exact additional binding")
    url = "https://chatgpt.com/c/" + conversation
    marker = "AI_CORE_WAKE:" + event
    tab = find_tab(url)
    state = inspect(tab, marker, url)
    if not state["empty"]:
        raise RuntimeError("ChatGPT has a draft; preserving it")
    if state["responding"]:
        raise RuntimeError("ChatGPT is still responding; cannot wake now")
    receipt_dir = root / "chatgpt-wake-dev-receipts"
    receipt_dir.mkdir(parents=True, exist_ok=True)
    receipt = receipt_dir / ((binding["bindingFingerprint"] + "-" if binding else "") + event + ".json")
    receipt_context = {"conversationId": conversation, "eventId": event, "challenge": challenge,
                       "browserProfile": BROWSER_PROFILE,
                       **({"bindingFingerprint": binding["bindingFingerprint"]} if binding else {})}
    if binding and receipt.exists():
        previous = json.loads(receipt.read_text(encoding="utf-8"))
        if not isinstance(previous, dict) or any(previous.get(key) != value for key, value in receipt_context.items()):
            raise RuntimeError("Wake event receipt context mismatch; reconciliation required")
    if state["markerVisible"]:
        # Reconcile an existing wake without submitting a duplicate message.
        attestation = wait_for_assistant_attestation(root, tab, url, conversation, event, challenge, binding)
        fingerprint = hashlib.sha256((conversation + "|" + event + "|" + challenge + "|" + tab).encode()).hexdigest()
        with receipt.open("w", encoding="utf-8") as f:
            json.dump({**receipt_context, "status": "ASSISTANT_ATTESTED" if attestation else "BROWSER_CONFIRMED",
                       "evidenceFingerprint": fingerprint, "attestation": attestation}, f)
        return {"chatgptSubmitted": True, "browserConfirmed": True,
                "alreadyVisible": True, "browserPairingVerified": True,
                "verifiedAssistantReply": attestation is not None,
                "attestation": attestation, "evidenceFingerprint": fingerprint,
                **receipt_context}
    try:
        with receipt.open("x", encoding="utf-8") as f:
            json.dump({**receipt_context, "status": "ATTEMPTING"}, f)
            f.flush()
            os.fsync(f.fileno())
    except FileExistsError:
        raise RuntimeError("Wake event already attempted; reconciliation required") from None
    attest_marker = "AI_CORE_ATTEST:" + challenge
    ack_marker = "AI_CORE_ATTEST_ACK:" + challenge
    job_text = (
        "Kerjakan job AI Core berikut: " + task_instruction + ". "
        if task_instruction else
        "Lanjutkan pekerjaan sebelumnya. Periksa checkpoint AI Core DEV dan kerjakan sampai hasil terverifikasi. "
    )
    message = (
        "[" + marker + "] [" + attest_marker + "] " + job_text +
        "Jangan melewati persetujuan keamanan, jangan mengubah PROD. "
        "Pada balasan pertama setelah wake ini, sertakan token [" + ack_marker + "] satu kali."
    )
    browser("type", "--target-id", tab, "--submit", state["ref"], message, timeout=65)
    visible = False
    for _ in range(3):
        time.sleep(2)
        checked = inspect(tab, marker, url)
        if checked["markerVisible"] and checked["empty"]:
            visible = True
            break
    if not visible:
        raise RuntimeError("ChatGPT message delivery not visibly verified")
    fingerprint = hashlib.sha256((conversation + "|" + event + "|" + challenge + "|" + tab).encode()).hexdigest()
    attestation = wait_for_assistant_attestation(root, tab, url, conversation, event, challenge, binding)
    with receipt.open("w", encoding="utf-8") as f:
        json.dump({**receipt_context, "status": "ASSISTANT_ATTESTED" if attestation else "BROWSER_CONFIRMED",
                   "evidenceFingerprint": fingerprint, "attestation": attestation}, f)
    return {"chatgptSubmitted": True, "browserConfirmed": True,
            "alreadyVisible": False, "browserPairingVerified": True,
            "verifiedAssistantReply": attestation is not None,
            "attestation": attestation, "evidenceFingerprint": fingerprint,
            "assistantResponseText": attestation.get("assistantResponseText") if isinstance(attestation, dict) else None,
            **receipt_context}


def main():
    guard = None
    exit_code = 0
    try:
        if sys.argv[1:] == ["--bound-lease-v1"]:
            from dev_chatgpt_native_lease import NativeLease
            guard, payload = NativeLease.from_stdin(sys.stdin.buffer)
        else:
            if sys.argv[1:]:
                raise RuntimeError("Unsupported DEV wake helper arguments")
            payload = json.load(sys.stdin)
            if (isinstance(payload, dict) and isinstance(payload.get("metadata"), dict)
                    and "wakeBinding" in payload["metadata"]):
                raise RuntimeError("Bound DEV wake requires the guarded lease protocol")
        if not isinstance(payload, dict):
            raise RuntimeError("Invalid DEV wake helper payload")
        result = submit_once(payload.get("instruction", ""), payload.get("workerId", ""),
                             metadata=payload.get("metadata"), lease_guard=guard,
                             command_id=payload.get("commandId"))
        if guard is not None:
            guard.authorize()
        print(json.dumps({"ok": True, **result}, separators=(",", ":")), flush=True)
        if guard is not None:
            guard.authorize()
    except (KeyError, OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as err:
        print(json.dumps({"ok": False, "reason": type(err).__name__,
                          "message": str(err)[:160]}, separators=(",", ":")), flush=True)
        exit_code = 1
    if guard is not None:
        # Closing the Job explicitly would terminate this member before its
        # result was flushed. OS teardown closes the sole private Job handle
        # and terminates all remaining owned descendants, including orphans.
        os._exit(exit_code)
    if exit_code:
        sys.exit(exit_code)


if __name__ == "__main__":
    main()

