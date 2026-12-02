const $ = (id) => document.getElementById(id)
const framesEl = $("frames")
const frames = [] // {dir, url, ts, text?, bytes?}
let root = null
let allTypes = []

// --- schema loading ---
const FIELD_INDEX = new Map() // field id -> name, for schema-less decode

function useRoot(newRoot, label) {
  root = newRoot
  const types = []
  ;(function walk(ns) {
    for (const n of ns.nestedArray || []) {
      if (n instanceof protobuf.Type) types.push(n.fullName.slice(1))
      if (n.nestedArray) walk(n)
    }
  })(root)
  allTypes = types.map((t) => root.lookupType(t))
  for (const t of allTypes)
    for (const f of t.fieldsArray)
      if (!FIELD_INDEX.has(f.id)) FIELD_INDEX.set(f.id, f.name)
  for (const sel of [$("sendType"), $("recvType")]) {
    sel.innerHTML = '<option value="">raw</option><option value="auto" selected>auto</option>' +
      types.map((t) => `<option>${t}</option>`).join("")
  }
  $("status").textContent = `v1.5 · ${types.length} types (${label})`
  renderAll()
}

useRoot(protobuf.Root.fromJSON(BAKED_SCHEMA), "baked rithmic 0.89")

for (const id of ["sendType", "recvType", "showSend", "showRecv"])
  $(id).addEventListener("change", renderAll)
$("q").addEventListener("input", renderAll)
$("clear").addEventListener("click", () => {
  frames.length = 0
  framesEl.innerHTML = ""
})

// --- filter & download ---
function matches(f, d) {
  if (!$(f.dir === "send" ? "showSend" : "showRecv").checked) return false
  const q = $("q").value.trim().toLowerCase()
  if (!q) return true
  return (d.type || "").toLowerCase().includes(q) ||
    d.body.toLowerCase().includes(q) || f.url.toLowerCase().includes(q)
}

$("dl").addEventListener("click", () => {
  const out = []
  for (const f of frames) {
    const d = decode(f)
    if (!matches(f, d)) continue
    let message
    try { message = JSON.parse(d.body) } catch { message = d.body }
    out.push({ time: new Date(f.ts).toISOString(), dir: f.dir, url: f.url, type: d.type, message })
  }
  const a = document.createElement("a")
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }))
  a.download = "ws-frames.json"
  a.click()
  URL.revokeObjectURL(a.href)
})

// --- frame intake ---
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg.__wsproto || !sender.tab || sender.tab.id !== chrome.devtools.inspectedWindow.tabId) return
  const f = { dir: msg.dir, url: msg.url, ts: msg.ts, text: msg.text }
  if (msg.b64) {
    const bin = atob(msg.b64)
    f.bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) f.bytes[i] = bin.charCodeAt(i)
  }
  frames.push(f)
  const d = decode(f)
  if (matches(f, d)) framesEl.appendChild(render(f, d))
})

// --- rendering / decoding ---
// Reflection-based wire decoder. Type.decode() is unusable here: protobufjs
// codegens decoders with new Function(), which MV3 extension CSP forbids.
const PACKABLE = new Set(["double", "float", "int32", "uint32", "sint32", "fixed32",
  "sfixed32", "bool", "int64", "uint64", "sint64", "fixed64", "sfixed64"])

function readValue(f, r) {
  switch (f.type) {
    case "double": return r.double()
    case "float": return r.float()
    case "int32": return r.int32()
    case "uint32": return r.uint32()
    case "sint32": return r.sint32()
    case "fixed32": return r.fixed32()
    case "sfixed32": return r.sfixed32()
    case "bool": return r.bool()
    case "string": return r.string()
    case "bytes": return Array.from(r.bytes(), (b) => b.toString(16).padStart(2, "0")).join("")
    case "int64": case "uint64": case "sint64": case "fixed64": case "sfixed64":
      return String(f.type[0] === "u" ? r.uint64() : r.int64())
    default: {
      // NOT f.resolve(): it touches the lazy ctor getter, which codegens via
      // new Function() and trips MV3 CSP. Plain namespace lookup is eval-free.
      const rt = f._rt || (f._rt = f.parent.lookup(f.type, [protobuf.Type, protobuf.Enum]))
      if (rt instanceof protobuf.Enum) { const v = r.int32(); return rt.valuesById[v] ?? v }
      const len = r.uint32()
      return readMsg(rt, r, r.pos + len)
    }
  }
}

function readMsg(Type, r, end) {
  const obj = {}
  while (r.pos < end) {
    const key = r.uint32(), wt = key & 7, f = Type.fieldsById[key >>> 3]
    if (!f) { r.skipType(wt); continue }
    if (f.repeated && wt === 2 && PACKABLE.has(f.type)) {
      const plen = r.uint32(), pend = r.pos + plen
      const arr = obj[f.name] || (obj[f.name] = [])
      while (r.pos < pend) arr.push(readValue(f, r))
    } else if (f.repeated) {
      ;(obj[f.name] || (obj[f.name] = [])).push(readValue(f, r))
    } else {
      obj[f.name] = readValue(f, r)
    }
  }
  return obj
}

function toJson(Type, bytes) {
  const r = protobuf.Reader.create(bytes)
  return JSON.stringify(readMsg(Type, r, r.len), null, 2)
}

// Schema-less decode for template ids not in the SDK (vendor extensions):
// walk the wire, name fields via FIELD_INDEX where the id is known.
function readUnknown(bytes) {
  const r = protobuf.Reader.create(bytes)
  const obj = {}
  while (r.pos < r.len) {
    const key = r.uint32(), id = key >>> 3, wt = key & 7
    let v
    if (wt === 0) v = String(r.uint64())
    else if (wt === 1) v = r.double()
    else if (wt === 5) v = r.float()
    else if (wt === 2) {
      const b = r.bytes()
      const s = new TextDecoder().decode(b)
      v = /^[\x20-\x7e]*$/.test(s) ? s : "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")
    } else { r.skipType(wt); continue }
    const name = FIELD_INDEX.get(id) || `field_${id}`
    if (obj[name] === undefined) obj[name] = v
    else if (Array.isArray(obj[name])) obj[name].push(v)
    else obj[name] = [obj[name], v]
  }
  return obj
}

// Strip a 4-byte length prefix (RTI et al. frame proto messages this way)
// when the header exactly matches the remaining payload size.
function unwrap(u8) {
  if (u8.length > 4) {
    const be = ((u8[0] << 24) | (u8[1] << 16) | (u8[2] << 8) | u8[3]) >>> 0
    const le = ((u8[3] << 24) | (u8[2] << 16) | (u8[1] << 8) | u8[0]) >>> 0
    if (be === u8.length - 4 || le === u8.length - 4) return u8.subarray(4)
  }
  return u8
}

// Walk the wire format for template_id (field 154467, varint) without a schema.
function peekTemplateId(bytes) {
  try {
    const r = protobuf.Reader.create(bytes)
    while (r.pos < r.len) {
      const key = r.uint32()
      if (key >>> 3 === 154467 && (key & 7) === 0) return r.uint32()
      r.skipType(key & 7)
    }
  } catch {}
  return 0
}

// Look up a message type by bare name in any package (schema may not be "rti").
function lookupByName(name) {
  const hit = allTypes.find((t) => t.name === name)
  return hit || null
}

function decode(f) {
  if (f.text !== undefined) return { ok: true, body: f.text }
  const typeName = $(f.dir === "send" ? "sendType" : "recvType").value
  const bytes = unwrap(f.bytes)
  if (root && typeName === "auto") {
    const tid = peekTemplateId(bytes)
    const Type = tid && TEMPLATE_MAP[tid] ? lookupByName(TEMPLATE_MAP[tid]) : null
    if (!Type) {
      try {
        return { ok: true, type: `unknown #${tid}`, body: JSON.stringify(readUnknown(bytes), null, 2) }
      } catch (err) {
        return { ok: false, body: `unknown template_id ${tid}: ${err.message}\n\n${hex(f.bytes)}` }
      }
    }
    try {
      return { ok: true, type: `${Type.name} #${tid}`, body: toJson(Type, bytes) }
    } catch (err) {
      return { ok: false, body: `decode error (${Type.name} #${tid}): ${err.message}\n\n${hex(f.bytes)}` }
    }
  }
  if (root && typeName) {
    try {
      const Type = root.lookupType(typeName)
      return { ok: true, type: typeName, body: toJson(Type, bytes) }
    } catch (err) {
      return { ok: false, body: `decode error (${typeName}): ${err.message}\n\n${hex(f.bytes)}` }
    }
  }
  return { ok: true, body: hex(f.bytes) }
}

function hex(u8) {
  let out = ""
  for (let i = 0; i < u8.length; i += 16) {
    const row = u8.subarray(i, i + 16)
    const hx = Array.from(row, (b) => b.toString(16).padStart(2, "0")).join(" ")
    const ascii = Array.from(row, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("")
    out += i.toString(16).padStart(6, "0") + "  " + hx.padEnd(48) + "  " + ascii + "\n"
  }
  return out || "(empty)"
}

function render(f, d) {
  const el = document.createElement("details")
  el.className = "frame"
  const time = new Date(f.ts).toTimeString().slice(0, 8)
  const size = f.text !== undefined ? f.text.length : f.bytes.length
  const preview = d.body.replace(/\s+/g, " ").slice(0, 120)
  el.innerHTML =
    `<summary><span class="${f.dir}">${f.dir === "send" ? "↑" : "↓"}</span>` +
    ` <span class="meta">${time} ${size}B</span>` +
    (d.type ? ` <b>${escapeHtml(d.type)}</b>` : "") +
    ` <span class="${d.ok ? "" : "err"}">${escapeHtml(preview)}</span></summary>` +
    `<pre class="${d.ok ? "" : "err"}">${escapeHtml(d.body)}</pre>` +
    `<pre class="meta">${escapeHtml(f.url)}</pre>`
  return el
}

function escapeHtml(s) {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]))
}

function renderAll() {
  framesEl.innerHTML = ""
  for (const f of frames) {
    const d = decode(f)
    if (matches(f, d)) framesEl.appendChild(render(f, d))
  }
}
