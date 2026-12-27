import json
import os
import time
from mitmproxy import http

from mitm_capture import redact_url

_path = os.environ.get("MITM_JSONL_PATH") or os.environ.get("MITMX_JSONL_PATH")

def _write(event):
    if not _path:
        return
    for field in ("url", "path"):
        if field in event:
            event[field] = redact_url(event[field])
    for field in ("target", "original_url", "original_path"):
        if field in event.get("egress", {}):
            event["egress"][field] = redact_url(event["egress"][field])
    event.setdefault("ts", time.time())
    try:
        with open(_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")
    except Exception:
        pass

def _length(headers, raw):
    try:
        value = headers.get("content-length")
        if value:
            return int(value)
    except Exception:
        pass
    if raw is None:
        return None
    try:
        return len(raw)
    except Exception:
        return None

def _egress(flow: http.HTTPFlow):
    return {
        key[len("egress_"):]: value
        for key, value in flow.metadata.items()
        if key.startswith("egress_")
    }


def _original(flow: http.HTTPFlow, field, default):
    return flow.metadata.get(f"egress_original_{field}", default)


def request(flow: http.HTTPFlow):
    req = flow.request
    _write({
        "event": "request",
        "id": flow.id,
        "method": req.method,
        "url": req.pretty_url,
        "host": req.pretty_host,
        "path": req.path,
        "http_version": req.http_version,
        "content_type": req.headers.get("content-type"),
        "request_bytes": _length(req.headers, req.raw_content),
    })

def responseheaders(flow: http.HTTPFlow):
    if flow.response is None or not flow.metadata.get("egress_stream"):
        return
    req = flow.request
    res = flow.response
    flow.metadata["jsonl_response_start"] = time.time()
    _write({
        "event": "response_start",
        "id": flow.id,
        "method": req.method,
        "url": _original(flow, "url", req.pretty_url),
        "host": _original(flow, "host", req.pretty_host),
        "path": _original(flow, "path", req.path),
        "status_code": res.status_code,
        "content_type": res.headers.get("content-type"),
    })


def response(flow: http.HTTPFlow):
    if flow.response is None:
        return
    res = flow.response
    req = flow.request
    event = {
        "event": "response",
        "id": flow.id,
        "method": req.method,
        "url": _original(flow, "url", req.pretty_url),
        "host": _original(flow, "host", req.pretty_host),
        "path": _original(flow, "path", req.path),
        "status_code": res.status_code,
        "reason": res.reason,
        "content_type": res.headers.get("content-type"),
        "response_bytes": _length(res.headers, res.raw_content),
    }
    started = flow.metadata.get("jsonl_response_start")
    if started is not None:
        event["streamed"] = True
        event["duration_ms"] = round((time.time() - started) * 1000)
        req_start = getattr(req, "timestamp_start", None)
        if req_start:
            event["time_to_first_byte_ms"] = round((started - req_start) * 1000)
    egress = _egress(flow)
    if egress:
        event["egress"] = egress
    _write(event)

def error(flow: http.HTTPFlow):
    if flow.error is None:
        return
    request = flow.request
    event = {
        "event": "error",
        "id": flow.id,
        "url": _original(flow, "url", request.pretty_url) if request else None,
        "host": _original(flow, "host", request.pretty_host) if request else None,
        "path": _original(flow, "path", request.path) if request else None,
        "error": "proxy error (see the private mitmdump.log for details)",
    }
    if flow.metadata.get("egress_stream") and flow.metadata.get("jsonl_response_start"):
        event["streamed"] = True
        event["stream_truncated"] = True
    egress = _egress(flow)
    if egress:
        event["egress"] = egress
    _write(event)
