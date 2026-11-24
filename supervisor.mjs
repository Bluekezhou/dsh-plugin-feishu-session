// A private, verified grant is the sole source of authority. Never fall back
// to the CLI's current account if a user disables or revokes their binding.
export function supervise({ load, start, sessions, interval = 1000, report = () => {} }) {
  let running, stopped = false
  const current = () => { try { return load() } catch { return null } }
  function matches(a,b) {
    return !!a && !!b && a.revision === b.revision && a.openId === b.openId && a.appId === b.appId && a.appSecret === b.appSecret
  }
  function stopCurrent() {
    const previous = running; running = undefined
    previous?.handle?.stop()
  }
  function refresh() {
    if (stopped) return
    const binding = current()
    if (running && matches(binding,running.binding)) {
      if (running.handle?.status?.() !== 'failed' || Date.now() < running.retryAfter) return
    }
    stopCurrent()
    if (!binding) return
    const attempt = running = {binding, retryAfter:Date.now()+60000}
    try {
      attempt.handle = start({ sessions, binding, isCurrent: () => running === attempt && !stopped && matches(current(),binding) })
    } catch {
      attempt.handle = {status: () => 'failed', stop() {}}; report('无法启动飞书长连接，请检查会话绑定。')
    }
  }
  refresh(); const timer = setInterval(refresh, interval); timer.unref()
  async function sendOwnerText(text, uuid) {
    if (!running?.handle?.sendOwnerText || !matches(current(), running.binding)) throw Error('飞书绑定不可用')
    await running.handle.sendOwnerText(text, uuid)
  }
  return { refresh, sendOwnerText, stop() { stopped = true; clearInterval(timer); stopCurrent() } }
}
