const LIMIT = 3, SETTLED = ['idle', 'verified', 'waiting', 'suspended'];

// The one notice that is due now, with the journal entry that records it.
// A held account is told once the switch has settled, or after five minutes.
export function due(s, doc, outcome, t, language) {
  const active = doc.active_profile, { name, mention } = doc.runtime_failover?.notifications ?? {};
  const english = language === 'en', tag = !name ? '' : english ? `[${name}] ` : `【${name}】`;
  const say = (zh, en) => (mention ? mention + ' ' : '') + tag + (english ? en : zh);
  const open = entry => entry && !entry.told && (entry.tries ?? 0) < LIMIT;
  const settled = SETTLED.includes(outcome);
  for (const [id, entry] of Object.entries(s.held ?? {})) {
    if (!open(entry) || !(settled || t - entry.since > 300000)) continue;
    const link = entry.url ? '\n' + entry.url : '';
    if (!entry.left) return { entry, text: say(`备用账号 ${id} 被 Anthropic 要求验证身份，已跳过它。请本人完成验证：`, `Backup account ${id} is held until its owner verifies their identity with Anthropic. It is being skipped.`) + link };
    if (active === id) {
      if (s.stuck) s.stuck.told = true;
      return { entry, text: say(`账号 ${id} 被 Anthropic 要求验证身份，现在也没有别的账号能接上，暂时无法回复消息。请本人完成验证：`, `Account ${id} is held until its owner verifies their identity with Anthropic. No other account can take over, so messages are not being answered.`) + link };
    }
    return { entry, text: say(`账号 ${id} 被 Anthropic 要求验证身份，已自动换到 ${active}，可以正常使用。请本人完成验证，完成后会自动换回：`, `Account ${id} is held until its owner verifies their identity with Anthropic. Switched to ${active}; it returns by itself afterwards.`) + link };
  }
  if (['waiting', 'suspended'].includes(outcome) && open(s.stuck) && t - s.stuck.since >= 120000) {
    return { entry: s.stuck, text: say(`账号 ${s.stuck.id} 用不了，也没有别的账号能接上，暂时无法回复消息。会继续自动重试。`, `Account ${s.stuck.id} cannot be used and no other account can take over, so messages are not being answered. Retrying automatically.`) };
  }
}
