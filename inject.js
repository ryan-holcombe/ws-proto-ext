// Runs in the page's MAIN world: wraps WebSocket, posts frames to relay.js.
(() => {
  const toB64 = (u8) => {
    let s = ""
    for (let i = 0; i < u8.length; i += 0x8000)
      s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000))
    return btoa(s)
  }

  const post = (dir, url, data) => {
    const msg = { __wsproto: true, dir, url, ts: Date.now() }
    if (typeof data === "string") {
      msg.text = data
    } else if (data instanceof Blob) {
      data.arrayBuffer().then((ab) => post(dir, url, ab))
      return
    } else {
      const u8 =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      msg.b64 = toB64(u8)
    }
    window.postMessage(msg, "*")
  }

  window.WebSocket = new Proxy(window.WebSocket, {
    construct(Target, args) {
      const ws = new Target(...args)
      const url = ws.url
      ws.addEventListener("message", (e) => post("recv", url, e.data))
      const send = ws.send
      ws.send = function (data) {
        try { post("send", url, data) } catch {}
        return send.call(this, data)
      }
      return ws
    },
  })
})()
