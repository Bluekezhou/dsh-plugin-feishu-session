// A private, verified grant is the sole source of authority. Never fall back
// to the CLI's current account if a user disables or revokes their binding.
export function supervise({ load, start, sessions, interval = 1000, report = () => {} }) {
  let running, stopped = false, failures = 0, announced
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
      const status = running.handle?.status?.()
      if (status === 'connected') failures = 0
      if (status !== 'failed' || Date.now() < running.retryAfter) return
      failures += 1
    } else failures = 0
    stopCurrent()
    // An absent binding is the normal disabled state; say so once, so a
    // silent "not online" after a restart is distinguishable in the log.
    if (!binding) {
      if (announced !== 'none') { announced = 'none'; report('未绑定飞书机器人，长连接未启动；请在 设置 → 飞书机器人 扫码绑定。') }
      return
    }
    announced = 'bound'
    // Retries double from 2 s up to a minute: a handshake that stalls right
    // after a restart is retried quickly without hammering bad credentials.
    const attempt = running = {binding, retryAfter:Date.now()+Math.min(60000, 2000 * 2 ** Math.min(failures, 5))}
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
